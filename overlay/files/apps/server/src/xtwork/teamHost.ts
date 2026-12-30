// @effect-diagnostics nodeBuiltinImport:off globalDate:off globalTimers:off cryptoRandomUUID:off
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { networkInterfaces } from "node:os";
import { basename, extname, join } from "node:path";
import type { Duplex } from "node:stream";
import {
  DEFAULT_ARTIFACT_COLLAB_MODE,
  isArtifactCollabMode,
  parseInlineImageDataUrl,
  isValidAvatarHash,
  TEAM_HEARTBEAT_INTERVAL_MS,
  TEAM_MAX_IMAGE_BYTES,
  TEAM_MAX_IMAGES_PER_POST,
  TEAM_MAX_MESSAGE_LENGTH,
  TEAM_MAX_QUOTE_LENGTH,
  TEAM_ORGANIZER_ID,
  TEAM_PROTOCOL_VERSION,
  type ArtifactCollabMode,
  type TeamArtifactSummary,
  type TeamAttachment,
  type TeamAuthor,
  type TeamChannel,
  type TeamImageUploadInput,
  type TeamMember,
  type TeamMembersView,
  type TeamMessage,
  type TeamPingResponse,
  type TeamPolicy,
  type TeamSubmitResult,
  type TeamWireEvent,
} from "../../../../packages/shared/src/xtworkTeam.ts";
import type { TeamArtifactCollabHost } from "./teamArtifactCollabBridge.ts";
import { evaluateTeamAiPolicy, type TeamStore } from "./teamStore.ts";
import { acceptTeamWsUpgrade, rejectWsUpgrade, type TeamWsConnection } from "./teamWs.ts";

const VIRTUAL_BRIDGE_PATTERN =
  /^(?:docker\d*|br-[0-9a-f]+|veth|virbr|vmnet|vboxnet|podman|cni|flannel|kube|bridge\d*|awdl\d*|llw\d*|anpi\d*|lo\d*)/iu;
const TUNNEL_IFACE_PATTERN = /^(?:utun\d*|tun\d*|tap\d*|tailscale\d*|wg\d*)/iu;
const MAX_JSON_BODY_BYTES = 128 * 1024;
const MAX_SUBMIT_BODY_BYTES = 72 * 1024 * 1024;

export interface TeamSubmitMessageInput {
  readonly text?: string | undefined;
  readonly files?: ReadonlyArray<TeamImageUploadInput> | undefined;
  readonly images?: ReadonlyArray<TeamImageUploadInput> | undefined;
  readonly attachments?: ReadonlyArray<TeamImageUploadInput> | undefined;
  readonly replyToId?: string | null | undefined;
  readonly quote?: string | null | undefined;
  readonly sentAtTimeZone?: string | null | undefined;
  readonly askTeamAi?: boolean | undefined;
}

export interface TeamHostAiTurnInput {
  readonly channel: TeamChannel;
  readonly triggerMessage: TeamMessage;
  readonly signal: AbortSignal;
  readonly emitDelta: (text: string, messageId: string, done: boolean) => void;
}

export interface TeamHostAiTurnOutput {
  readonly text: string;
  readonly messageId?: string | undefined;
  readonly artifacts?: ReadonlyArray<TeamArtifactSummary> | undefined;
}

export interface TeamHostArtifactSnapshotResult {
  readonly contentType: string;
  readonly body: string;
}

export interface TeamHostArtifactExportResult {
  readonly ok: boolean;
  readonly contentType: string;
  readonly body: Buffer | string;
  readonly filename?: string;
  readonly metadata?: Record<string, unknown>;
}

export interface TeamHostOptions {
  readonly store: TeamStore;
  readonly filesDir: string;
  readonly port?: number | undefined;
  readonly bindHost?: string | undefined;
  readonly heartbeatIntervalMs?: number | undefined;
  readonly onAskAi?: ((input: TeamHostAiTurnInput) => Promise<TeamHostAiTurnOutput | string | void>) | undefined;
  readonly onEvent?: ((event: TeamWireEvent) => void) | undefined;
  readonly onReadArtifactSnapshot?: ((input: {
    readonly artifactId: string;
    readonly channelId: string;
    readonly member: TeamMember;
    readonly format: "html" | "json";
  }) => Promise<TeamHostArtifactSnapshotResult | null>) | undefined;
  readonly onExportArtifact?: ((input: {
    readonly artifactId: string;
    readonly channelId: string;
    readonly member: TeamMember;
    readonly format: string;
  }) => Promise<TeamHostArtifactExportResult | null>) | undefined;
  readonly isMemberAllowedInChannel?: ((member: TeamMember, channelId: string) => boolean) | undefined;
  readonly collabHost?: TeamArtifactCollabHost | undefined;
}

export class TeamHostHttpError {
  readonly status: number;
  readonly message: string;
  readonly code?: string | undefined;

  constructor(status: number, message: string, code?: string) {
    this.status = status;
    this.message = message;
    this.code = code;
  }
}

function isRfc1918Ipv4(address: string): boolean {
  return (
    /^10\./u.test(address) ||
    /^192\.168\./u.test(address) ||
    /^172\.(?:1[6-9]|2\d|3[01])\./u.test(address)
  );
}

function isTailnetIpv4(address: string): boolean {
  return /^100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./u.test(address);
}

export function detectLanUrls(port: number): ReadonlyArray<string> {
  const ifaces = networkInterfaces();
  const rfc1918: Array<string> = [];
  const tailnet: Array<string> = [];
  const seen = new Set<string>();

  for (const [ifaceName, entries] of Object.entries(ifaces)) {
    if (!entries || VIRTUAL_BRIDGE_PATTERN.test(ifaceName)) continue;
    const isTunnel = TUNNEL_IFACE_PATTERN.test(ifaceName);
    for (const info of entries) {
      if (info.family !== "IPv4" || info.internal) continue;
      const ip = info.address;
      if (seen.has(ip)) continue;
      if (isTailnetIpv4(ip)) {
        seen.add(ip);
        tailnet.push(`http://${ip}:${port}`);
      } else if (!isTunnel && isRfc1918Ipv4(ip)) {
        seen.add(ip);
        rfc1918.push(`http://${ip}:${port}`);
      }
    }
  }

  return [...rfc1918, ...tailnet];
}

function escapeHtml(raw: string): string {
  return raw
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function extensionForMimeType(mimeType: string): string {
  switch (mimeType.toLowerCase()) {
    case "image/png":
      return ".png";
    case "image/jpeg":
    case "image/jpg":
      return ".jpg";
    case "image/webp":
      return ".webp";
    case "image/gif":
      return ".gif";
    case "image/avif":
      return ".avif";
    default:
      return ".img";
  }
}

function mimeTypeForFileName(fileName: string): string {
  switch (extname(fileName).toLowerCase()) {
    case ".png":
      return "image/png";
    case ".jpg":
    case ".jpeg":
      return "image/jpeg";
    case ".webp":
      return "image/webp";
    case ".gif":
      return "image/gif";
    case ".avif":
      return "image/avif";
    case ".svg":
      return "image/svg+xml";
    default:
      return "application/octet-stream";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function extractBearerToken(req: IncomingMessage): string | null {
  const raw = req.headers.authorization;
  if (typeof raw !== "string") return null;
  const match = /^Bearer\s+(.+)$/iu.exec(raw.trim());
  return match?.[1]?.trim() || null;
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Content-Length": String(Buffer.byteLength(body, "utf8")),
  });
  res.end(body);
}

async function readJsonBody(req: IncomingMessage, maxBytes: number): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Array<Buffer> = [];
    let total = 0;
    let settled = false;

    const fail = (err: TeamHostHttpError) => {
      if (settled) return;
      settled = true;
      reject(err);
    };

    req.on("data", (chunk: Buffer | string) => {
      if (settled) return;
      const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      total += buf.length;
      if (total > maxBytes) {
        req.destroy();
        fail(new TeamHostHttpError(413, "Request body too large"));
        return;
      }
      chunks.push(buf);
    });

    req.on("end", () => {
      if (settled) return;
      settled = true;
      const raw = Buffer.concat(chunks, total).toString("utf8").trim();
      if (raw.length === 0) {
        resolve({});
        return;
      }
      try {
        const parsed = JSON.parse(raw) as unknown;
        if (!isRecord(parsed)) {
          reject(new TeamHostHttpError(400, "JSON object body required"));
          return;
        }
        resolve(parsed);
      } catch {
        reject(new TeamHostHttpError(400, "Invalid JSON body"));
      }
    });

    req.on("error", () => {
      fail(new TeamHostHttpError(400, "Failed to read request body"));
    });
  });
}

function buildInviteLandingHtml(teamName: string): string {
  const safeTeam = escapeHtml(teamName);
  return [
    "<!doctype html>",
    '<html lang="zh-CN">',
    "<head>",
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<title>Join ${safeTeam}</title>`,
    "<style>",
    "body{font-family:-apple-system,BlinkMacSystemFont,Segoe UI,Roboto,sans-serif;background:#f5f5f4;color:#1c1917;margin:0;padding:32px 16px;display:flex;justify-content:center;align-items:center;min-height:100vh;box-sizing:border-box}",
    ".card{background:#fff;border:1px solid #e7e5e4;border-radius:16px;max-width:480px;width:100%;padding:28px;box-shadow:0 8px 24px rgba(0,0,0,0.06)}",
    "h1{margin:0 0 8px;font-size:22px}",
    "p{margin:0 0 16px;color:#57534e;line-height:1.5;font-size:14px}",
    ".box{background:#fafaf9;border:1px solid #d6d3d1;border-radius:10px;padding:12px;font-family:ui-monospace,SFMono-Regular,monospace;font-size:12px;word-break:break-all;margin-bottom:16px}",
    ".actions{display:flex;gap:10px;flex-wrap:wrap}",
    ".btn{display:inline-flex;align-items:center;justify-content:center;border-radius:10px;padding:10px 16px;font-size:14px;font-weight:600;text-decoration:none;cursor:pointer;border:1px solid transparent}",
    ".primary{background:#1c1917;color:#fff}",
    ".secondary{background:#fff;color:#1c1917;border-color:#d6d3d1}",
    "</style>",
    "</head>",
    "<body>",
    '<main class="card">',
    `<h1>${safeTeam}</h1>`,
    "<p>打开小瞳 Work 桌面端，点击下方按钮或复制邀请链接加入团队。</p>",
    '<div class="box" id="invite-link">向团队管理员索取单次邀请链接以加入。</div>',
    '<div class="actions" id="actions" style="display:none">',
    '<a class="btn primary" id="open-btn">在小瞳 Work 中打开</a>',
    '<button class="btn secondary" type="button" id="copy-btn">复制邀请链接</button>',
    "</div>",
    `<script>
      const url = new URL(location.href);
      const [fragment, ...hosts] = url.hash.slice(1).split(",");
      const code = fragment || url.searchParams.get("code");
      if (code) {
        const primary = url.origin + url.pathname.replace(/\\/invite\\/?$/, "");
        const hints = fragment ? hosts.map(host => "http://" + host) : (url.searchParams.get("lan") || "").split(",");
        const urls = [primary, ...hints].filter(Boolean).join(",");
        const link = document.getElementById("invite-link");
        link.textContent = url.href;
        document.getElementById("actions").style.display = "flex";
        document.getElementById("open-btn").href = "xtwork-team://join?" + new URLSearchParams({code, urls});
        const copy = document.getElementById("copy-btn");
        copy.onclick = async () => {
          try {
            await navigator.clipboard.writeText(link.textContent);
            copy.textContent = "已复制";
          } catch {
            window.getSelection().selectAllChildren(link);
            copy.textContent = "已选中，请手动复制";
          }
        };
      }
    </script>`,
    "</body>",
    "</html>",
  ].join("\n");
}

export class TeamHost {
  private readonly store: TeamStore;
  private readonly filesDir: string;
  private readonly bindHost: string;
  private readonly configuredPort: number | undefined;
  private readonly heartbeatIntervalMs: number;
  private readonly onAskAi:
    | ((input: TeamHostAiTurnInput) => Promise<TeamHostAiTurnOutput | string | void>)
    | undefined;
  private readonly onEvent: ((event: TeamWireEvent) => void) | undefined;
  private readonly onReadArtifactSnapshot:
    | ((input: {
        readonly artifactId: string;
        readonly channelId: string;
        readonly member: TeamMember;
        readonly format: "html" | "json";
      }) => Promise<TeamHostArtifactSnapshotResult | null>)
    | undefined;
  private readonly onExportArtifact:
    | ((input: {
        readonly artifactId: string;
        readonly channelId: string;
        readonly member: TeamMember;
        readonly format: string;
      }) => Promise<TeamHostArtifactExportResult | null>)
    | undefined;
  private readonly isMemberAllowedInChannel: ((member: TeamMember, channelId: string) => boolean) | undefined;
  private readonly collabHost: TeamArtifactCollabHost | undefined;

  private server: Server | null = null;
  private starting: Promise<{ readonly port: number; readonly lanUrls: ReadonlyArray<string> }> | null = null;
  private stopping: Promise<void> | null = null;
  private lifecycleGeneration = 0;
  private boundPort = 0;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private readonly socketsByMember = new Map<string, Set<TeamWsConnection>>();
  private readonly activeTurns = new Map<string, { actor: string; controller: AbortController }>();
  private readonly channelQueues = new Map<string, Promise<void>>();

  constructor(options: TeamHostOptions) {
    this.store = options.store;
    this.filesDir = options.filesDir;
    this.bindHost = options.bindHost ?? "0.0.0.0";
    this.configuredPort = options.port;
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? TEAM_HEARTBEAT_INTERVAL_MS;
    this.onAskAi = options.onAskAi;
    this.onEvent = options.onEvent;
    this.onReadArtifactSnapshot = options.onReadArtifactSnapshot;
    this.onExportArtifact = options.onExportArtifact;
    this.isMemberAllowedInChannel = options.isMemberAllowedInChannel;
    this.collabHost = options.collabHost;
  }

  isRunning(): boolean {
    return this.server !== null;
  }

  getPort(): number {
    return this.boundPort || this.configuredPort || this.store.getHostConfig().port;
  }

  getLanUrls(): ReadonlyArray<string> {
    if (!this.isRunning()) return [];
    const port = this.getPort();
    if (this.bindHost === "127.0.0.1" || this.bindHost === "localhost") {
      return [`http://127.0.0.1:${port}`];
    }
    const detected = detectLanUrls(port);
    return detected.length > 0 ? detected : [`http://127.0.0.1:${port}`];
  }

  getConnectedMemberIds(): ReadonlyArray<string> {
    const active: Array<string> = [];
    for (const [memberId, sockets] of this.socketsByMember.entries()) {
      if (sockets.size > 0) active.push(memberId);
    }
    return active;
  }

  getGeneratingChannelIds(): ReadonlySet<string> {
    return new Set(this.activeTurns.keys());
  }

  isChannelGenerating(channelId: string): boolean {
    return this.activeTurns.has(channelId);
  }

  getMembersView(): TeamMembersView {
    const config = this.store.getHostConfig();
    const onlineSet = new Set(this.getConnectedMemberIds());
    return {
      teamName: config.teamName,
      organizer: {
        memberId: TEAM_ORGANIZER_ID,
        name: config.hostName,
        avatar: config.avatarHash,
      },
      members: this.store.listMembers(onlineSet),
    };
  }

  async start(overridePort?: number): Promise<{ readonly port: number; readonly lanUrls: ReadonlyArray<string> }> {
    const startEpoch = this.lifecycleGeneration;
    while (this.stopping || this.starting) {
      if (this.stopping) {
        await this.stopping;
        if (this.lifecycleGeneration !== startEpoch) {
          throw new TeamHostHttpError(503, "Host start aborted by stop", "HOST_STOPPED");
        }
      } else if (this.starting) {
        return await this.starting;
      }
    }
    if (this.server !== null) {
      return { port: this.boundPort, lanUrls: this.getLanUrls() };
    }
    const generation = ++this.lifecycleGeneration;
    const startPromise = this.startInternal(generation, overridePort);
    this.starting = startPromise;
    try {
      return await startPromise;
    } finally {
      if (this.starting === startPromise) {
        this.starting = null;
      }
    }
  }

  private async startInternal(
    generation: number,
    overridePort?: number,
  ): Promise<{ readonly port: number; readonly lanUrls: ReadonlyArray<string> }> {
    mkdirSync(this.filesDir, { recursive: true });
    this.store.ensureDefaultChannel();

    const listenPort =
      overridePort !== undefined
        ? overridePort
        : this.configuredPort !== undefined
          ? this.configuredPort
          : this.store.getHostConfig().port;

    const server = createServer((req, res) => {
      void this.handleHttpRequest(req, res);
    });

    server.on("upgrade", (req, socket, head) => {
      this.handleUpgrade(req, socket, head);
    });

    try {
      await new Promise<void>((resolve, reject) => {
        const onError = (err: Error) => {
          server.off("listening", onListening);
          reject(err);
        };
        const onListening = () => {
          server.off("error", onError);
          resolve();
        };
        server.once("error", onError);
        server.once("listening", onListening);
        server.listen(listenPort, this.bindHost);
      });
    } catch (error) {
      server.closeAllConnections();
      await new Promise<void>((resolve) => {
        try {
          server.close(() => resolve());
        } catch {
          resolve();
        }
      });
      throw error;
    }

    if (this.lifecycleGeneration !== generation) {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
      throw new TeamHostHttpError(503, "Host start aborted by stop", "HOST_STOPPED");
    }

    const address = server.address() as AddressInfo | null;
    this.server = server;
    this.boundPort = address?.port ?? listenPort;

    this.heartbeatTimer = setInterval(() => {
      for (const sockets of this.socketsByMember.values()) {
        for (const ws of sockets) {
          ws.ping();
        }
      }
    }, this.heartbeatIntervalMs);
    this.heartbeatTimer.unref();

    return { port: this.boundPort, lanUrls: this.getLanUrls() };
  }

  stop(): Promise<void> {
    this.lifecycleGeneration += 1;
    if (this.stopping) return this.stopping;
    const pendingStart = this.starting;
    const server = this.server;
    if (!server && !pendingStart) return Promise.resolve();
    this.server = null;
    this.boundPort = 0;
    if (this.heartbeatTimer !== null) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    const stopPromise = (async () => {
      try {
        if (pendingStart) {
          await pendingStart.catch(() => undefined);
        }
        const activeServer = server ?? this.server;
        this.server = null;
        this.boundPort = 0;
        if (this.heartbeatTimer !== null) {
          clearInterval(this.heartbeatTimer);
          this.heartbeatTimer = null;
        }
        for (const { controller } of this.activeTurns.values()) controller.abort();
        try {
          await Promise.all(this.channelQueues.values());
        } finally {
          for (const sockets of this.socketsByMember.values()) {
            for (const ws of [...sockets]) ws.close(1001, "Host shutting down");
          }
          this.socketsByMember.clear();
          this.collabHost?.disconnectAll(1001, "Host shutting down");
          if (activeServer) {
            const closed = new Promise<void>((resolve) => {
              try {
                activeServer.close(() => resolve());
              } catch {
                resolve();
              }
            });
            activeServer.closeAllConnections();
            await closed;
          }
        }
      } finally {
        this.stopping = null;
      }
    })();
    this.stopping = stopPromise;
    return stopPromise;
  }

  broadcast(event: TeamWireEvent): void {
    const serialized = JSON.stringify(event);
    for (const sockets of this.socketsByMember.values()) {
      for (const ws of [...sockets]) {
        ws.sendText(serialized);
      }
    }
    if (this.onEvent) {
      try {
        this.onEvent(event);
      } catch {}
    }
  }

  notifyMembersChanged(): void {
    this.broadcast({
      type: "team_members_changed",
      data: this.getMembersView(),
      timestamp: new Date().toISOString(),
    });
  }

  notifyChannelsChanged(): void {
    this.broadcast({
      type: "team_channels_changed",
      data: { channels: this.store.listChannels(this.getGeneratingChannelIds(), true) },
      timestamp: new Date().toISOString(),
    });
  }

  notifyPolicyChanged(policy: TeamPolicy): void {
    this.broadcast({
      type: "team_policy_changed",
      data: policy,
      timestamp: new Date().toISOString(),
    });
  }

  disconnectMember(memberId: string, code = 4001, reason = "Membership revoked"): void {
    const sockets = this.socketsByMember.get(memberId);
    if (sockets) {
      this.socketsByMember.delete(memberId);
      for (const ws of [...sockets]) {
        ws.close(code, reason);
      }
    }
    this.collabHost?.disconnectMember(memberId, code, reason);
    this.notifyMembersChanged();
  }

  setChannelArtifactCollabMode(channelId: string, mode: ArtifactCollabMode): TeamChannel {
    if (!isArtifactCollabMode(mode)) {
      throw new TeamHostHttpError(400, "Invalid artifact collaboration mode", "INVALID_COLLAB_MODE");
    }
    const channel = this.store.setChannelArtifactCollabMode(channelId, mode);
    if (!channel) {
      throw new TeamHostHttpError(404, "Channel not found", "CHANNEL_NOT_FOUND");
    }
    this.notifyChannelsChanged();
    return channel;
  }

  readStoredFile(rawName: string): { readonly bytes: Buffer; readonly mimeType: string } | null {
    if (!this.store.isActiveTeamAttachmentFile(rawName)) return null;
    const fullPath = join(this.filesDir, rawName);
    if (!existsSync(fullPath)) return null;
    const bytes = readFileSync(fullPath);
    return { bytes, mimeType: mimeTypeForFileName(rawName) };
  }

  async waitForChannelIdle(channelId: string): Promise<void> {
    const pending = this.channelQueues.get(channelId);
    if (pending) {
      await pending;
    }
  }

  submitAsOrganizer(channelId: string, input: TeamSubmitMessageInput): TeamSubmitResult {
    const config = this.store.getHostConfig();
    const author: TeamAuthor = {
      memberId: TEAM_ORGANIZER_ID,
      name: config.hostName,
      avatar: config.avatarHash,
    };
    return this.handleValidatedSubmit(channelId, author, input);
  }

  private handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    if (this.stopping) {
      rejectWsUpgrade(socket, 503, "Host shutting down");
      return;
    }
    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
    const collabWsMatch = /^\/api\/team\/artifacts\/([^/]+)\/collab(?:\/|$)/u.exec(url.pathname);
    if (collabWsMatch) {
      if (!this.collabHost) {
        rejectWsUpgrade(socket, 503, "Artifact collaboration is unavailable");
        return;
      }
      this.collabHost.handleWsUpgrade(
        this.store,
        req,
        socket,
        head,
        decodeURIComponent(collabWsMatch[1] ?? ""),
      );
      return;
    }
    if (url.pathname !== "/ws/team") {
      rejectWsUpgrade(socket, 404, "WebSocket endpoint not found");
      return;
    }

    const versionParam = url.searchParams.get("v");
    if (versionParam !== null && versionParam !== String(TEAM_PROTOCOL_VERSION)) {
      rejectWsUpgrade(socket, 426, `Unsupported team protocol version ${versionParam}`);
      return;
    }

    const token = url.searchParams.get("token") ?? extractBearerToken(req) ?? "";
    const onlineSet = new Set(this.getConnectedMemberIds());
    const member = this.store.authenticateMemberToken(token, onlineSet);
    if (!member) {
      rejectWsUpgrade(socket, 401, "Invalid or revoked member token");
      return;
    }

    const ws = acceptTeamWsUpgrade(req, socket, head);
    if (!ws) return;

    let set = this.socketsByMember.get(member.id);
    if (!set) {
      set = new Set<TeamWsConnection>();
      this.socketsByMember.set(member.id, set);
    }
    set.add(ws);
    this.store.touchMemberSeen(member.id);

    const config = this.store.getHostConfig();
    const helloEvent: TeamWireEvent = {
      type: "team_hello",
      data: {
        protocolVersion: TEAM_PROTOCOL_VERSION,
        member: { ...member, online: true },
        teamName: config.teamName,
      },
      timestamp: new Date().toISOString(),
    };
    ws.sendText(JSON.stringify(helloEvent));
    this.notifyMembersChanged();

    ws.onMessage((data, isBinary) => {
      if (isBinary || typeof data !== "string") return;
      this.store.touchMemberSeen(member.id);
      if (data === "ping") {
        ws.sendText("pong");
        return;
      }
      try {
        const parsed = JSON.parse(data) as { type?: unknown };
        if (parsed.type === "ping") {
          ws.sendText(JSON.stringify({ type: "pong", timestamp: new Date().toISOString() }));
        }
      } catch {}
    });

    ws.onClose(() => {
      if (!this.isRunning()) return;
      const current = this.socketsByMember.get(member.id);
      if (current) {
        current.delete(ws);
        if (current.size === 0) {
          this.socketsByMember.delete(member.id);
        }
      }
      this.store.touchMemberSeen(member.id);
      this.notifyMembersChanged();
    });
  }

  private authenticateArtifactRequest(
    req: IncomingMessage,
  ):
    | { readonly ok: true; readonly member: TeamMember }
    | { readonly ok: false; readonly status: number; readonly error: string; readonly code: string } {
    const token = extractBearerToken(req);
    if (!token) {
      return { ok: false, status: 401, error: "Unauthorized", code: "MISSING_TOKEN" };
    }
    const onlineSet = new Set(this.getConnectedMemberIds());
    const result = this.store.inspectMemberTokenStatus(token, onlineSet);
    if (result.status === "revoked") {
      return { ok: false, status: 403, error: "Member access revoked", code: "MEMBER_REVOKED" };
    }
    if (result.status === "unknown") {
      return { ok: false, status: 403, error: "Not a team member", code: "NOT_A_MEMBER" };
    }
    return { ok: true, member: result.member };
  }

  private async handleHttpRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (this.stopping) {
      sendJson(res, 503, { error: "Host shutting down" });
      return;
    }
    try {
      const method = (req.method ?? "GET").toUpperCase();
      const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
      const pathname = url.pathname;

      if (method === "GET" && (pathname === "/" || pathname === "/invite")) {
        const config = this.store.getHostConfig();
        const html = buildInviteLandingHtml(config.teamName);
        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
          "Content-Length": String(Buffer.byteLength(html, "utf8")),
        });
        res.end(html);
        return;
      }

      if (method === "GET" && pathname === "/api/team/ping") {
        const config = this.store.getHostConfig();
        const ping: TeamPingResponse = {
          ok: true,
          protocolVersion: TEAM_PROTOCOL_VERSION,
          minProtocolVersion: 1,
          teamName: config.teamName,
        };
        sendJson(res, 200, ping);
        return;
      }

      if (method === "POST" && pathname === "/api/team/join") {
        const body = await readJsonBody(req, MAX_JSON_BODY_BYTES);
        const code = typeof body.code === "string" ? body.code.trim() : "";
        const name = typeof body.name === "string" ? body.name.trim() : "";
        const rawAvatar = body.avatar;
        if (code.length === 0 || name.length === 0 || name.length > 64) {
          sendJson(res, 400, { error: "Invite code and display name are required" });
          return;
        }
        if (rawAvatar !== undefined && rawAvatar !== null && !isValidAvatarHash(rawAvatar)) {
          sendJson(res, 400, { error: "Avatar must be a 64-character SHA-256 hex hash" });
          return;
        }
        const result = this.store.redeemInvite({
          code,
          name,
          avatar: rawAvatar ?? null,
        });
        if (!result.ok) {
          const status = result.error === "invalid" ? 401 : 410;
          const message =
            result.error === "expired"
              ? "Invite code has expired"
              : result.error === "used"
                ? "Invite code has already been used"
                : "Invalid invite code";
          sendJson(res, status, { error: message, code: result.error });
          return;
        }
        const config = this.store.getHostConfig();
        this.notifyMembersChanged();
        sendJson(res, 200, {
          token: result.token,
          member: result.member,
          teamName: config.teamName,
          protocolVersion: TEAM_PROTOCOL_VERSION,
        });
        return;
      }

      if (!pathname.startsWith("/api/team/")) {
        sendJson(res, 404, { error: "Not found" });
        return;
      }

      const artifactMatch = /^\/api\/team\/artifacts\/([^/]+)\/(snapshot|export)$/u.exec(pathname);
      if (artifactMatch) {
        const artifactId = decodeURIComponent(artifactMatch[1] ?? "");
        const operation = artifactMatch[2];
        const artifactAuth = this.authenticateArtifactRequest(req);
        if (!artifactAuth.ok) {
          sendJson(res, artifactAuth.status, { error: artifactAuth.error, code: artifactAuth.code });
          return;
        }
        const artifactMember = artifactAuth.member;
        const found = this.store.findMessageArtifact(artifactId);
        if (!found) {
          sendJson(res, 403, { error: "Artifact is not accessible in this team", code: "ARTIFACT_CHANNEL_FORBIDDEN" });
          return;
        }
        let exportBodyPayload: Record<string, unknown> = {};
        if (operation === "export" && method === "POST") {
          exportBodyPayload = await readJsonBody(req, MAX_JSON_BODY_BYTES);
        }
        const requestedChannelId =
          url.searchParams.get("channelId")?.trim() ||
          (typeof exportBodyPayload.channelId === "string" ? exportBodyPayload.channelId.trim() : "");
        if (requestedChannelId && requestedChannelId !== found.channelId) {
          sendJson(res, 403, { error: "Artifact does not belong to channel", code: "ARTIFACT_CHANNEL_FORBIDDEN" });
          return;
        }
        if (this.isMemberAllowedInChannel && !this.isMemberAllowedInChannel(artifactMember, found.channelId)) {
          sendJson(res, 403, { error: "Channel membership required", code: "CHANNEL_FORBIDDEN" });
          return;
        }
        this.store.touchMemberSeen(artifactMember.id);
        if (operation === "snapshot") {
          if (method !== "GET") {
            sendJson(res, 405, { error: "Method not allowed" });
            return;
          }
          const formatParam = (url.searchParams.get("format") ?? "html").trim().toLowerCase();
          if (formatParam !== "html" && formatParam !== "json") {
            sendJson(res, 400, { error: "Snapshot format must be html or json", code: "INVALID_FORMAT" });
            return;
          }
          const onReadArtifactSnapshot = this.onReadArtifactSnapshot;
          if (!onReadArtifactSnapshot) {
            sendJson(res, 503, { error: "Artifact service unavailable", code: "ARTIFACTS_UNAVAILABLE" });
            return;
          }
          const snapshot = await onReadArtifactSnapshot({
            artifactId,
            channelId: found.channelId,
            member: artifactMember,
            format: formatParam,
          });
          if (!snapshot) {
            sendJson(res, 404, { error: "Artifact snapshot not found", code: "ARTIFACT_NOT_FOUND" });
            return;
          }
          const contentType = snapshot.contentType || (formatParam === "json" ? "application/json; charset=utf-8" : "text/html; charset=utf-8");
          const csp = formatParam === "html"
            ? "default-src 'none'; style-src 'unsafe-inline'; img-src data: blob:; sandbox"
            : "default-src 'none'; sandbox";
          const body = snapshot.body;
          res.writeHead(200, {
            "Content-Type": contentType,
            "Cache-Control": "private, no-store",
            "X-Content-Type-Options": "nosniff",
            "Content-Security-Policy": csp,
            "Content-Length": String(Buffer.byteLength(body, "utf8")),
          });
          res.end(body);
          return;
        }
        if (method !== "POST" && method !== "GET") {
          sendJson(res, 405, { error: "Method not allowed" });
          return;
        }
        const rawFormat =
          (typeof exportBodyPayload.format === "string" ? exportBodyPayload.format : "") ||
          url.searchParams.get("format") ||
          "";
        const format = rawFormat.trim().toLowerCase();
        if (!/^[a-z0-9]{1,12}$/u.test(format) || !found.artifact.exportFormats.includes(format)) {
          sendJson(res, 400, { error: "Unsupported export format", code: "INVALID_FORMAT" });
          return;
        }
        const onExportArtifact = this.onExportArtifact;
        if (!onExportArtifact) {
          sendJson(res, 503, { error: "Artifact service unavailable", code: "ARTIFACTS_UNAVAILABLE" });
          return;
        }
        const exportResult = await onExportArtifact({
          artifactId,
          channelId: found.channelId,
          member: artifactMember,
          format,
        });
        if (!exportResult || exportResult.ok !== true) {
          sendJson(res, 404, { error: "Artifact export failed", code: "EXPORT_FAILED" });
          return;
        }
        const exportBody = exportResult.body;
        const exportBuffer = typeof exportBody === "string" ? Buffer.from(exportBody, "utf8") : exportBody;
        const headers: Record<string, string> = {
          "Content-Type": exportResult.contentType || "application/octet-stream",
          "Cache-Control": "private, no-store",
          "X-Content-Type-Options": "nosniff",
          "Content-Security-Policy": "default-src 'none'; sandbox",
          "Content-Length": String(exportBuffer.length),
        };
        if (exportResult.filename) {
          const safeName = exportResult.filename.replaceAll(/[^a-zA-Z0-9._-]/gu, "_").slice(0, 128) || `artifact.${format}`;
          headers["Content-Disposition"] = `attachment; filename="${safeName}"`;
        }
        res.writeHead(200, headers);
        res.end(exportBuffer);
        return;
      }

      const collabSessionMatch = /^\/api\/team\/artifacts\/([^/]+)\/collab-session$/u.exec(pathname);
      if (method === "GET" && collabSessionMatch) {
        const artifactId = decodeURIComponent(collabSessionMatch[1] ?? "");
        const collabHost = this.collabHost;
        if (!collabHost) {
          sendJson(res, 503, { error: "Artifact collaboration is unavailable", code: "COLLAB_UNAVAILABLE" });
          return;
        }
        const artifactAuth = this.authenticateArtifactRequest(req);
        if (!artifactAuth.ok) {
          sendJson(res, artifactAuth.status, { error: artifactAuth.error, code: artifactAuth.code });
          return;
        }
        const found = this.store.findMessageArtifact(artifactId);
        if (!found) {
          sendJson(res, 403, { error: "Artifact is not accessible in this team", code: "ARTIFACT_CHANNEL_FORBIDDEN" });
          return;
        }
        const requestedChannelId = url.searchParams.get("channelId")?.trim() || "";
        if (requestedChannelId && requestedChannelId !== found.channelId) {
          sendJson(res, 403, { error: "Artifact does not belong to channel", code: "ARTIFACT_CHANNEL_FORBIDDEN" });
          return;
        }
        if (this.isMemberAllowedInChannel && !this.isMemberAllowedInChannel(artifactAuth.member, found.channelId)) {
          sendJson(res, 403, { error: "Channel membership required", code: "CHANNEL_FORBIDDEN" });
          return;
        }
        const channel = this.store.getChannel(found.channelId, this.getGeneratingChannelIds());
        if (!channel) {
          sendJson(res, 404, { error: "Channel not found", code: "CHANNEL_NOT_FOUND" });
          return;
        }
        this.store.touchMemberSeen(artifactAuth.member.id);
        const remoteAddress = req.socket.remoteAddress ?? "";
        const loopbackRemote =
          remoteAddress === "127.0.0.1" || remoteAddress === "::1" || remoteAddress === "::ffff:127.0.0.1";
        const bindIsLoopbackOnly = this.bindHost === "127.0.0.1" || this.bindHost === "localhost";
        const transport: "lan" | "relay" = loopbackRemote && !bindIsLoopbackOnly ? "relay" : "lan";
        const info = collabHost.buildSessionInfo({
          artifactId,
          artifactUrl: found.artifact.artifactUrl,
          artifactType: found.artifact.artifactType,
          title: found.artifact.title,
          channelId: found.channelId,
          mode: channel.artifactCollabMode ?? DEFAULT_ARTIFACT_COLLAB_MODE,
          transport,
        });
        sendJson(res, 200, info);
        return;
      }

      const collabProxyMatch = /^\/api\/team\/artifacts\/([^/]+)\/collab(?:\/|$)/u.exec(pathname);
      if (collabProxyMatch) {
        const collabHost = this.collabHost;
        if (!collabHost) {
          sendJson(res, 503, { error: "Artifact collaboration is unavailable", code: "COLLAB_UNAVAILABLE" });
          return;
        }
        await collabHost.handleHttp(
          this.store,
          req,
          res,
          decodeURIComponent(collabProxyMatch[1] ?? ""),
        );
        return;
      }

      const token = extractBearerToken(req);
      const onlineSet = new Set(this.getConnectedMemberIds());
      const member = token ? this.store.authenticateMemberToken(token, onlineSet) : null;
      if (!member) {
        sendJson(res, 401, { error: "Unauthorized" });
        return;
      }
      this.store.touchMemberSeen(member.id);

      if (method === "GET" && pathname === "/api/team/me") {
        const config = this.store.getHostConfig();
        sendJson(res, 200, {
          member,
          teamName: config.teamName,
          protocolVersion: TEAM_PROTOCOL_VERSION,
        });
        return;
      }

      if (method === "POST" && pathname === "/api/team/me") {
        const body = await readJsonBody(req, MAX_JSON_BODY_BYTES);
        const currentOnlineSet = new Set(this.getConnectedMemberIds());
        const activeMember = token ? this.store.authenticateMemberToken(token, currentOnlineSet) : null;
        if (!activeMember) {
          sendJson(res, 401, { error: "Unauthorized" });
          return;
        }
        const name = typeof body.name === "string" ? body.name.trim() : undefined;
        if (name !== undefined && (name.length === 0 || name.length > 64)) {
          sendJson(res, 400, { error: "Display name must be 1 to 64 characters" });
          return;
        }
        if (body.avatar !== undefined && body.avatar !== null && !isValidAvatarHash(body.avatar)) {
          sendJson(res, 400, { error: "Avatar must be a 64-character SHA-256 hex hash" });
          return;
        }
        const updated = this.store.updateMemberProfile(
          activeMember.id,
          {
            ...(name !== undefined ? { name } : {}),
            ...(body.avatar !== undefined ? { avatar: body.avatar as string | null } : {}),
          },
          currentOnlineSet,
        );
        if (!updated) {
          sendJson(res, 404, { error: "Member not found" });
          return;
        }
        this.notifyMembersChanged();
        const config = this.store.getHostConfig();
        sendJson(res, 200, {
          member: updated,
          teamName: config.teamName,
          protocolVersion: TEAM_PROTOCOL_VERSION,
        });
        return;
      }

      if (method === "GET" && pathname === "/api/team/members") {
        sendJson(res, 200, this.getMembersView());
        return;
      }

      if (method === "GET" && pathname === "/api/team/channels") {
        sendJson(res, 200, {
          channels: this.store.listChannels(this.getGeneratingChannelIds(), true),
        });
        return;
      }

      const messagesMatch = /^\/api\/team\/channels\/([^/]+)\/messages$/u.exec(pathname);
      if (method === "GET" && messagesMatch) {
        const channelId = decodeURIComponent(messagesMatch[1] ?? "");
        const channel = this.store.getChannel(channelId, this.getGeneratingChannelIds());
        if (!channel) {
          sendJson(res, 404, { error: "Channel not found" });
          return;
        }
        const query = (key: string) => url.searchParams.has(key) ? Number(url.searchParams.get(key)) : undefined;
        const page = this.store.listMessagesPage(channelId, {
          afterSeq: query("afterSeq"),
          beforeSeq: query("beforeSeq"),
          limit: query("limit"),
        });
        sendJson(res, 200, { channelId, ...page });
        return;
      }

      const stopMatch = /^\/api\/team\/channels\/([^/]+)\/stop$/u.exec(pathname);
      if (method === "POST" && stopMatch) {
        const stopped = this.stopChannelGeneration(decodeURIComponent(stopMatch[1]!), member.id);
        sendJson(res, 200, { stopped });
        return;
      }

      const submitMatch = /^\/api\/team\/channels\/([^/]+)\/submit$/u.exec(pathname);
      if (method === "POST" && submitMatch) {
        const channelId = decodeURIComponent(submitMatch[1] ?? "");
        const body = await readJsonBody(req, MAX_SUBMIT_BODY_BYTES);
        const currentOnlineSet = new Set(this.getConnectedMemberIds());
        const activeMember = token ? this.store.authenticateMemberToken(token, currentOnlineSet) : null;
        if (!activeMember) {
          sendJson(res, 401, { error: "Unauthorized" });
          return;
        }
        const submitInput = parseSubmitBody(body);
        const author: TeamAuthor = {
          memberId: activeMember.id,
          name: activeMember.name,
          avatar: activeMember.avatar,
        };
        const result = this.handleValidatedSubmit(channelId, author, submitInput);
        sendJson(res, 200, result);
        return;
      }

      if (method === "GET" && pathname === "/api/team/search") {
        const q = (url.searchParams.get("q") ?? "").trim();
        const channelId = url.searchParams.get("channelId")?.trim() || undefined;
        const rawLimit = url.searchParams.get("limit");
        const limit = rawLimit !== null ? Number.parseInt(rawLimit, 10) : undefined;
        const messages = this.store.searchMessages(q, {
          channelId,
          limit: Number.isInteger(limit) ? limit : undefined,
        });
        sendJson(res, 200, { query: q, messages });
        return;
      }

      if (method === "GET" && pathname === "/api/team/policy") {
        sendJson(res, 200, { policy: this.store.getPolicy() });
        return;
      }

      const fileMatch = /^\/api\/team\/files\/([^/]+)$/u.exec(pathname);
      if (method === "GET" && fileMatch) {
        const requestedName = decodeURIComponent(fileMatch[1] ?? "");
        const file = this.readStoredFile(requestedName);
        if (!file) {
          sendJson(res, 404, { error: "File not found" });
          return;
        }
        res.writeHead(200, {
          "Content-Type": file.mimeType,
          "Cache-Control": "private, no-store",
          "X-Content-Type-Options": "nosniff",
          "Content-Security-Policy": "default-src 'none'; sandbox",
          "Content-Length": String(file.bytes.length),
        });
        res.end(file.bytes);
        return;
      }

      sendJson(res, 404, { error: "Not found" });
    } catch (error) {
      if (error instanceof TeamHostHttpError) {
        sendJson(res, error.status, {
          error: error.message,
          ...(error.code ? { code: error.code } : {}),
        });
        return;
      }
      const message = error instanceof Error ? error.message : "Internal server error";
      sendJson(res, 500, { error: message });
    }
  }

  private handleValidatedSubmit(
    channelId: string,
    author: TeamAuthor,
    input: TeamSubmitMessageInput,
  ): TeamSubmitResult {
    if (this.stopping) throw new TeamHostHttpError(503, "Host shutting down");
    const channel = this.store.getChannel(channelId, this.getGeneratingChannelIds());
    if (!channel) {
      throw new TeamHostHttpError(404, "Channel not found");
    }

    if (channel.archivedAt) {
      throw new TeamHostHttpError(409, "Channel is archived", "CHANNEL_ARCHIVED");
    }

    const rawText = typeof input.text === "string" ? input.text : "";
    if (rawText.length > TEAM_MAX_MESSAGE_LENGTH) {
      throw new TeamHostHttpError(400, `Message exceeds maximum length of ${TEAM_MAX_MESSAGE_LENGTH}`);
    }

    const rawQuote = typeof input.quote === "string" ? input.quote : null;
    if (rawQuote !== null && rawQuote.length > TEAM_MAX_QUOTE_LENGTH) {
      throw new TeamHostHttpError(400, `Quote exceeds maximum length of ${TEAM_MAX_QUOTE_LENGTH}`);
    }

    const replyToId =
      typeof input.replyToId === "string" && input.replyToId.trim().length > 0
        ? input.replyToId.trim()
        : null;

    if (replyToId && !this.store.getMessageInChannel(channelId, replyToId)) {
      throw new TeamHostHttpError(400, "Reply target is not in this channel", "INVALID_REPLY");
    }

    const rawImages = input.files ?? input.images ?? input.attachments ?? [];
    if (rawImages.length > TEAM_MAX_IMAGES_PER_POST) {
      throw new TeamHostHttpError(400, `At most ${TEAM_MAX_IMAGES_PER_POST} images are allowed per message`);
    }

    if (rawText.trim().length === 0 && rawImages.length === 0) {
      throw new TeamHostHttpError(400, "Message text or image attachment is required");
    }

    const images = rawImages.map((item) => {
      const decoded = parseInlineImageDataUrl(item.dataUrl, TEAM_MAX_IMAGE_BYTES);
      if (!decoded.ok) throw new TeamHostHttpError(decoded.status, decoded.error);
      if (item.mimeType.trim().toLowerCase() !== decoded.mimeType) {
        throw new TeamHostHttpError(400, "Image MIME type does not match the data URL");
      }
      return { decoded, filename: item.filename };
    });
    const storedAttachments = images.map(({ decoded, filename }): TeamAttachment => {
      const id = `att_${randomBytes(10).toString("hex")}`;
      const fileName = id + extensionForMimeType(decoded.mimeType);
      writeFileSync(join(this.filesDir, fileName), decoded.base64, "base64");
      return {
        id,
        name: filename?.trim() ? basename(filename.trim()).slice(0, 128) : fileName,
        mimeType: decoded.mimeType,
        size: decoded.byteLength,
        url: `/api/team/files/${fileName}`,
      };
    });

    const policy = this.store.getPolicy();
    const counts = this.store.getHourlyAiCounts(author.memberId, channel.id);
    const decision = evaluateTeamAiPolicy({
      policy,
      authorMemberId: author.memberId,
      channelId: channel.id,
      text: rawText,
      askTeamAi: input.askTeamAi,
      memberHourlyCount: counts.memberHourlyCount,
      channelHourlyCount: counts.channelHourlyCount,
    });

    const savedMessage = this.store.appendMessage({
      channelId: channel.id,
      role: "user",
      author,
      text: rawText,
      attachments: storedAttachments,
      replyToId,
      quote: rawQuote,
      sentAtTimeZone: input.sentAtTimeZone?.trim().replace(/[\r\n]/gu, "").slice(0, 100) || null,
    });
    if (decision.answer) this.store.recordAiTrigger(author.memberId, channel.id);

    this.broadcast({
      type: "team_message_added",
      data: savedMessage,
      timestamp: new Date().toISOString(),
    });

    let queued = false;
    if (decision.answer) {
      queued = this.enqueueChannelAiTurn(channel, savedMessage);
    }

    return {
      message: savedMessage,
      asked: decision.answer,
      queued,
      reason: decision.reason,
    };
  }

  stopChannelGeneration(channelId: string, actorMemberId: string): boolean {
    const turn = this.activeTurns.get(channelId);
    if (!turn) return false;
    if (actorMemberId !== TEAM_ORGANIZER_ID && actorMemberId !== turn.actor) {
      throw new TeamHostHttpError(403, "Only the organizer or the requesting member can stop this turn", "FORBIDDEN");
    }
    turn.controller.abort();
    this.store.recordAudit(actorMemberId, "ai_stopped", { channelId });
    this.finishGeneration(channelId);
    return true;
  }

  private finishGeneration(channelId: string): void {
    if (!this.activeTurns.delete(channelId)) return;
    this.broadcast({
      type: "team_channel_generating",
      data: { channelId, generating: false },
      timestamp: new Date().toISOString(),
    });
  }

  private enqueueChannelAiTurn(channel: TeamChannel, triggerMessage: TeamMessage): boolean {
    const onAskAi = this.onAskAi;
    if (!onAskAi) return false;
    const channelId = channel.id;
    const pending = this.channelQueues.get(channelId);
    const next = (pending ?? Promise.resolve()).then(async () => {
      if (!this.isRunning() || !this.store.getChannel(channelId)) return;
      const controller = new AbortController();
      const signal = controller.signal;
      this.activeTurns.set(channelId, { actor: triggerMessage.author.memberId, controller });
      this.broadcast({
        type: "team_channel_generating",
        data: { channelId, generating: true },
        timestamp: new Date().toISOString(),
      });
      let assistantId = `tm_${randomBytes(10).toString("hex")}`;
      const emitDelta = (text: string, messageId: string, done: boolean) => {
        if (signal.aborted) return;
        assistantId = messageId || assistantId;
        this.broadcast({
          type: "team_message_delta",
          data: { channelId, messageId: assistantId, text, done },
          timestamp: new Date().toISOString(),
        });
      };
      try {
        let text: string;
        let artifacts: ReadonlyArray<TeamArtifactSummary> | undefined;
        try {
          const result = await onAskAi({ channel, triggerMessage, signal, emitDelta });
          if (signal.aborted) return;
          text = (typeof result === "string" ? result : result?.text ?? "").trim();
          if (typeof result === "object" && result?.messageId) assistantId = result.messageId;
          if (typeof result === "object" && Array.isArray(result?.artifacts) && result.artifacts.length > 0) {
            artifacts = result.artifacts;
          }
        } catch (error) {
          if (signal.aborted) return;
          this.store.recordAudit("assistant", "ai_turn_error", {
            channelId,
            triggerMessageId: triggerMessage.id,
            error: error instanceof Error ? error.message : String(error),
          });
          text = `小瞳未能完成回复，请联系主持人 ${this.store.getHostConfig().hostName} 检查服务后重试。`;
        }
        if (!text) return;
        emitDelta(text, assistantId, true);
        const message = this.store.appendMessage({
          id: assistantId,
          channelId,
          role: "assistant",
          author: { memberId: "assistant", name: "小瞳", avatar: null },
          text,
          ...(artifacts ? { artifacts } : {}),
          replyToId: triggerMessage.id,
        });
        this.broadcast({ type: "team_message_added", data: message, timestamp: new Date().toISOString() });
      } finally {
        this.finishGeneration(channelId);
      }
    }).finally(() => {
      if (this.channelQueues.get(channelId) === next) this.channelQueues.delete(channelId);
    });
    this.channelQueues.set(channelId, next);
    return pending !== undefined;
  }
}

function parseImageUploadList(raw: unknown): ReadonlyArray<TeamImageUploadInput> {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    throw new TeamHostHttpError(400, "Images must be an array");
  }
  const items: Array<TeamImageUploadInput> = [];
  for (const entry of raw) {
    if (!isRecord(entry) || typeof entry.dataUrl !== "string") {
      throw new TeamHostHttpError(400, "Invalid image upload payload");
    }
    items.push({
      ...(typeof entry.filename === "string" ? { filename: entry.filename } : {}),
      mimeType: typeof entry.mimeType === "string" ? entry.mimeType : "",
      dataUrl: entry.dataUrl,
    });
  }
  return items;
}

export function parseSubmitBody(body: Record<string, unknown>): TeamSubmitMessageInput {
  if (body.replyToId != null && typeof body.replyToId !== "string") {
    throw new TeamHostHttpError(400, "Invalid reply target", "INVALID_REPLY");
  }
  const images =
    body.files !== undefined
      ? parseImageUploadList(body.files)
      : body.images !== undefined
        ? parseImageUploadList(body.images)
        : body.attachments !== undefined
          ? parseImageUploadList(body.attachments)
          : [];
  return {
    text: typeof body.text === "string" ? body.text : "",
    files: images,
    sentAtTimeZone: typeof body.sentAtTimeZone === "string" ? body.sentAtTimeZone : null,
    replyToId: typeof body.replyToId === "string" ? body.replyToId : null,
    quote: typeof body.quote === "string" ? body.quote : null,
    askTeamAi: body.askTeamAi === true,
  };
}
