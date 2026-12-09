// @effect-diagnostics nodeBuiltinImport:off globalDate:off globalTimers:off cryptoRandomUUID:off
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { networkInterfaces } from "node:os";
import { basename, extname, join } from "node:path";
import type { Duplex } from "node:stream";
import {
  buildTeamInviteLink,
  decodeBase64DataUrlBytes,
  isValidAvatarHash,
  TEAM_HEARTBEAT_INTERVAL_MS,
  TEAM_MAX_IMAGE_BYTES,
  TEAM_MAX_IMAGES_PER_POST,
  TEAM_MAX_MESSAGE_LENGTH,
  TEAM_MAX_QUOTE_LENGTH,
  TEAM_ORGANIZER_ID,
  TEAM_PROTOCOL_VERSION,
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
import { evaluateTeamAiPolicy, type TeamStore } from "./teamStore.ts";
import { acceptTeamWsUpgrade, rejectWsUpgrade, type TeamWsConnection } from "./teamWs.ts";

const VIRTUAL_BRIDGE_PATTERN =
  /^(?:docker\d*|br-[0-9a-f]+|veth|virbr|vmnet|vboxnet|podman|cni|flannel|kube|bridge\d*|awdl\d*|llw\d*|anpi\d*|lo\d*)/iu;
const TUNNEL_IFACE_PATTERN = /^(?:utun\d*|tun\d*|tap\d*|tailscale\d*|wg\d*)/iu;
const SAFE_FILE_NAME_PATTERN = /^[a-zA-Z0-9._-]+$/u;
const MAX_JSON_BODY_BYTES = 128 * 1024;
const MAX_SUBMIT_BODY_BYTES = 72 * 1024 * 1024;

export interface TeamSubmitMessageInput {
  readonly text?: string | undefined;
  readonly files?: ReadonlyArray<TeamImageUploadInput> | undefined;
  readonly images?: ReadonlyArray<TeamImageUploadInput> | undefined;
  readonly attachments?: ReadonlyArray<TeamImageUploadInput> | undefined;
  readonly replyToId?: string | null | undefined;
  readonly quote?: string | null | undefined;
  readonly askTeamAi?: boolean | undefined;
}

export interface TeamHostAiTurnInput {
  readonly channel: TeamChannel;
  readonly triggerMessage: TeamMessage;
  readonly emitDelta: (text: string, messageId: string, done: boolean) => void;
}

export interface TeamHostAiTurnOutput {
  readonly text: string;
  readonly messageId?: string | undefined;
}

export interface TeamHostOptions {
  readonly store: TeamStore;
  readonly filesDir: string;
  readonly port?: number | undefined;
  readonly bindHost?: string | undefined;
  readonly heartbeatIntervalMs?: number | undefined;
  readonly onAskAi?: ((input: TeamHostAiTurnInput) => Promise<TeamHostAiTurnOutput | string | void>) | undefined;
  readonly onEvent?: ((event: TeamWireEvent) => void) | undefined;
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
    case "image/svg+xml":
      return ".svg";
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

function buildInviteLandingHtml(input: {
  readonly teamName: string;
  readonly code: string;
  readonly inviteLink: string;
  readonly deepLink: string;
}): string {
  const safeTeam = escapeHtml(input.teamName);
  const safeCode = escapeHtml(input.code);
  const safeLink = escapeHtml(input.inviteLink);
  const safeDeepLink = escapeHtml(input.deepLink);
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
    safeCode ? `<div class="box" id="invite-link">${safeLink}</div>` : '<div class="box">向团队管理员索取单次邀请链接以加入。</div>',
    '<div class="actions">',
    safeCode ? `<a class="btn primary" href="${safeDeepLink}">在小瞳 Work 中打开</a>` : "",
    safeCode ? '<button class="btn secondary" type="button" id="copy-btn">复制邀请链接</button>' : "",
    "</div>",
    "</main>",
    safeCode
      ? "<script>(function(){var b=document.getElementById('copy-btn');var el=document.getElementById('invite-link');if(!b||!el)return;b.addEventListener('click',function(){if(navigator.clipboard){navigator.clipboard.writeText(el.textContent||'').then(function(){b.textContent='已复制';});}});})();</script>"
      : "",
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

  private server: Server | null = null;
  private boundPort = 0;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private readonly socketsByMember = new Map<string, Set<TeamWsConnection>>();
  private readonly generatingChannels = new Set<string>();
  private readonly channelQueues = new Map<string, Promise<void>>();
  private readonly channelQueueDepth = new Map<string, number>();

  constructor(options: TeamHostOptions) {
    this.store = options.store;
    this.filesDir = options.filesDir;
    this.bindHost = options.bindHost ?? "0.0.0.0";
    this.configuredPort = options.port;
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? TEAM_HEARTBEAT_INTERVAL_MS;
    this.onAskAi = options.onAskAi;
    this.onEvent = options.onEvent;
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
    return new Set(this.generatingChannels);
  }

  isChannelGenerating(channelId: string): boolean {
    return this.generatingChannels.has(channelId);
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
    if (this.server !== null) {
      return { port: this.boundPort, lanUrls: this.getLanUrls() };
    }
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

  async stop(): Promise<void> {
    if (this.heartbeatTimer !== null) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    for (const sockets of this.socketsByMember.values()) {
      for (const ws of [...sockets]) {
        ws.close(1001, "Host shutting down");
      }
    }
    this.socketsByMember.clear();

    const server = this.server;
    this.server = null;
    this.boundPort = 0;
    if (server) {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    }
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
      data: { channels: this.store.listChannels(this.generatingChannels) },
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
    this.notifyMembersChanged();
  }

  readStoredFile(rawName: string): { readonly bytes: Buffer; readonly mimeType: string } | null {
    const safeName = basename(rawName);
    if (
      safeName !== rawName ||
      !SAFE_FILE_NAME_PATTERN.test(safeName) ||
      safeName.includes("..")
    ) {
      return null;
    }
    const fullPath = join(this.filesDir, safeName);
    if (!existsSync(fullPath)) return null;
    const bytes = readFileSync(fullPath);
    return { bytes, mimeType: mimeTypeForFileName(safeName) };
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
    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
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

  private async handleHttpRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const method = (req.method ?? "GET").toUpperCase();
      const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
      const pathname = url.pathname;

      if (method === "GET" && (pathname === "/" || pathname === "/invite")) {
        const config = this.store.getHostConfig();
        const code = (url.searchParams.get("code") ?? "").trim();
        const lanParam = url.searchParams.get("lan") ?? "";
        const lanUrls = lanParam
          ? lanParam.split(",").map((entry) => entry.trim()).filter(Boolean)
          : this.getLanUrls();
        const deepLink = buildTeamInviteLink({ code, lanUrls, relayUrl: null });
        const inviteLink = code
          ? `${url.origin}${pathname}?${url.searchParams.toString()}`
          : url.origin;
        const html = buildInviteLandingHtml({
          teamName: config.teamName,
          code,
          inviteLink,
          deepLink,
        });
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
          member.id,
          {
            ...(name !== undefined ? { name } : {}),
            ...(body.avatar !== undefined ? { avatar: body.avatar as string | null } : {}),
          },
          onlineSet,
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
          channels: this.store.listChannels(this.generatingChannels),
        });
        return;
      }

      const messagesMatch = /^\/api\/team\/channels\/([^/]+)\/messages$/u.exec(pathname);
      if (method === "GET" && messagesMatch) {
        const channelId = decodeURIComponent(messagesMatch[1] ?? "");
        const channel = this.store.getChannel(channelId, this.generatingChannels);
        if (!channel) {
          sendJson(res, 404, { error: "Channel not found" });
          return;
        }
        const rawAfterSeq = url.searchParams.get("afterSeq");
        const rawLimit = url.searchParams.get("limit");
        const afterSeq = rawAfterSeq !== null ? Number.parseInt(rawAfterSeq, 10) : undefined;
        const limit = rawLimit !== null ? Number.parseInt(rawLimit, 10) : undefined;
        const messages = this.store.listMessages(channelId, {
          afterSeq: Number.isInteger(afterSeq) ? afterSeq : undefined,
          limit: Number.isInteger(limit) ? limit : undefined,
        });
        sendJson(res, 200, { channelId, messages });
        return;
      }

      const submitMatch = /^\/api\/team\/channels\/([^/]+)\/submit$/u.exec(pathname);
      if (method === "POST" && submitMatch) {
        const channelId = decodeURIComponent(submitMatch[1] ?? "");
        const body = await readJsonBody(req, MAX_SUBMIT_BODY_BYTES);
        const submitInput = parseSubmitBody(body);
        const author: TeamAuthor = {
          memberId: member.id,
          name: member.name,
          avatar: member.avatar,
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
          "Cache-Control": "private, max-age=86400",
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
    const channel = this.store.getChannel(channelId, this.generatingChannels);
    if (!channel) {
      throw new TeamHostHttpError(404, "Channel not found");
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

    const rawImages = input.files ?? input.images ?? input.attachments ?? [];
    if (rawImages.length > TEAM_MAX_IMAGES_PER_POST) {
      throw new TeamHostHttpError(400, `At most ${TEAM_MAX_IMAGES_PER_POST} images are allowed per message`);
    }

    if (rawText.trim().length === 0 && rawImages.length === 0) {
      throw new TeamHostHttpError(400, "Message text or image attachment is required");
    }

    const storedAttachments: Array<TeamAttachment> = [];
    if (rawImages.length > 0) {
      mkdirSync(this.filesDir, { recursive: true });
      for (const item of rawImages) {
        const decoded = decodeBase64DataUrlBytes(item.dataUrl);
        if (!decoded) {
          throw new TeamHostHttpError(400, "Only base64 image/* data URLs are supported");
        }
        if (decoded.byteLength > TEAM_MAX_IMAGE_BYTES) {
          throw new TeamHostHttpError(413, `Image exceeds maximum size of ${TEAM_MAX_IMAGE_BYTES} bytes`);
        }
        const bytes = Buffer.from(decoded.base64, "base64");
        if (bytes.length === 0 || bytes.length > TEAM_MAX_IMAGE_BYTES) {
          throw new TeamHostHttpError(413, `Image exceeds maximum size of ${TEAM_MAX_IMAGE_BYTES} bytes`);
        }
        const id = `att_${randomBytes(10).toString("hex")}`;
        const ext = extensionForMimeType(decoded.mimeType);
        const fileName = `${id}${ext}`;
        writeFileSync(join(this.filesDir, fileName), bytes);
        const displayName =
          typeof item.filename === "string" && item.filename.trim().length > 0
            ? basename(item.filename.trim()).slice(0, 128)
            : fileName;
        storedAttachments.push({
          id,
          name: displayName,
          mimeType: decoded.mimeType,
          size: bytes.length,
          url: `/api/team/files/${fileName}`,
        });
      }
    }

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
    });

    this.broadcast({
      type: "team_message_added",
      data: savedMessage,
      timestamp: new Date().toISOString(),
    });

    let queued = false;
    if (decision.answer) {
      this.store.recordAiTrigger(author.memberId, channel.id);
      queued = this.enqueueChannelAiTurn(channel, savedMessage);
    }

    return {
      message: savedMessage,
      asked: decision.answer,
      queued,
      reason: decision.reason,
    };
  }

  private enqueueChannelAiTurn(channel: TeamChannel, triggerMessage: TeamMessage): boolean {
    if (!this.onAskAi) {
      return false;
    }
    const prevDepth = this.channelQueueDepth.get(channel.id) ?? 0;
    const queued = prevDepth > 0;
    this.channelQueueDepth.set(channel.id, prevDepth + 1);

    const prevPromise = this.channelQueues.get(channel.id) ?? Promise.resolve();
    const onAskAi = this.onAskAi;

    const nextPromise = prevPromise.then(async () => {
      if (!this.generatingChannels.has(channel.id)) {
        this.generatingChannels.add(channel.id);
        this.broadcast({
          type: "team_channel_generating",
          data: { channelId: channel.id, generating: true },
          timestamp: new Date().toISOString(),
        });
      }
      const defaultAssistantId = `tm_${randomBytes(10).toString("hex")}`;
      try {
        const result = await onAskAi({
          channel,
          triggerMessage,
          emitDelta: (text, messageId, done) => {
            this.broadcast({
              type: "team_message_delta",
              data: {
                channelId: channel.id,
                messageId: messageId || defaultAssistantId,
                text,
                done,
              },
              timestamp: new Date().toISOString(),
            });
          },
        });
        const finalText =
          typeof result === "string"
            ? result.trim()
            : typeof result === "object" && result !== null && typeof result.text === "string"
              ? result.text.trim()
              : "";
        const finalId =
          typeof result === "object" &&
          result !== null &&
          typeof result.messageId === "string" &&
          result.messageId.trim().length > 0
            ? result.messageId.trim()
            : defaultAssistantId;

        if (finalText.length > 0) {
          this.broadcast({
            type: "team_message_delta",
            data: {
              channelId: channel.id,
              messageId: finalId,
              text: finalText,
              done: true,
            },
            timestamp: new Date().toISOString(),
          });
          const assistantMessage = this.store.appendMessage({
            id: finalId,
            channelId: channel.id,
            role: "assistant",
            author: { memberId: "assistant", name: "小瞳", avatar: null },
            text: finalText,
            attachments: [],
            replyToId: triggerMessage.id,
            quote: null,
          });
          this.broadcast({
            type: "team_message_added",
            data: assistantMessage,
            timestamp: new Date().toISOString(),
          });
        }
      } catch (err) {
        const errMessage = err instanceof Error ? err.message : String(err);
        this.store.recordAudit("assistant", "ai_turn_error", {
          channelId: channel.id,
          triggerMessageId: triggerMessage.id,
          error: errMessage,
        });
      } finally {
        const remaining = (this.channelQueueDepth.get(channel.id) ?? 1) - 1;
        if (remaining <= 0) {
          this.channelQueueDepth.delete(channel.id);
          this.generatingChannels.delete(channel.id);
          this.broadcast({
            type: "team_channel_generating",
            data: { channelId: channel.id, generating: false },
            timestamp: new Date().toISOString(),
          });
        } else {
          this.channelQueueDepth.set(channel.id, remaining);
        }
      }
    });

    this.channelQueues.set(channel.id, nextPromise);
    return queued;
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

function parseSubmitBody(body: Record<string, unknown>): TeamSubmitMessageInput {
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
    images,
    replyToId: typeof body.replyToId === "string" ? body.replyToId : null,
    quote: typeof body.quote === "string" ? body.quote : null,
    askTeamAi: body.askTeamAi === true,
  };
}
