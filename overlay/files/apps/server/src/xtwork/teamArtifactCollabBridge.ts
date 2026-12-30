// @effect-diagnostics nodeBuiltinImport:off globalDate:off globalTimers:off globalFetch:off cryptoRandomUUID:off
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { createReadStream, existsSync, realpathSync, statSync } from "node:fs";
import { extname, join, normalize, resolve, sep } from "node:path";
import type { Duplex } from "node:stream";
import {
  ARTIFACT_COLLAB_MAX_UPLOAD_BYTES,
  DEFAULT_ARTIFACT_COLLAB_MODE,
  isArtifactCollabSupportedType,
  TEAM_MAX_RELAY_BODY_BYTES,
  type ArtifactCollabMode,
  type ArtifactCollabSessionInfo,
  type OpenArtifactType,
  type TeamChannel,
  type TeamMember,
} from "../../../../packages/shared/src/xtworkTeam.ts";
import { acceptTeamWsUpgrade, rejectWsUpgrade, type TeamWsConnection } from "./teamWs.ts";

export const COLLAB_WS_CLOSE_REVOKED = 4001;
export const COLLAB_WS_CLOSE_CHANNEL_POLICY = 4003;
export const COLLAB_PROXY_ERROR_CODE = "COLLAB_UPSTREAM_UNAVAILABLE";

const BLOCKED_HOST_ACTION_PREFIXES = [
  "/_api/download",
  "/_api/open-folder",
  "/_api/host",
  "/_api/mcp",
  "/_api/chrome",
  "/_api/browser",
  "/_api/share",
  "/_api/lan",
] as const;

const BLOCKED_HOST_ACTION_EXACT = new Set([
  "/_api/agent/send",
  "/_api/comments/send",
  "/_api/data/refresh",
]);

const COMMENTER_WRITE_PREFIXES = ["/_api/comments", "/_api/presence", "/_api/room/emit"] as const;

const SPOOFED_HEADER_NAMES = new Set([
  "x-forwarded-for",
  "x-forwarded-host",
  "x-forwarded-proto",
  "x-real-ip",
  "x-oa-owner",
  "x-oa-guest",
  "x-oa-viewer-id",
  "x-oa-viewer-name",
  "x-oa-viewer-role",
  "cookie",
]);

const HOP_BY_HOP_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "trailers",
  "transfer-encoding",
  "upgrade",
  "host",
  "content-length",
]);

const STATIC_CONTENT_TYPES: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".cjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".wasm": "application/wasm",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".avif": "image/avif",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".mp3": "audio/mpeg",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".map": "application/json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
};

export interface CollabViewerIdentity {
  readonly id: string;
  readonly name: string;
  readonly role: "editor" | "commenter" | "viewer";
}

export type CollabModeRole = CollabViewerIdentity["role"];

export function mapCollabModeToRole(mode: ArtifactCollabMode): CollabModeRole {
  if (mode === "editor") return "editor";
  if (mode === "readonly") return "viewer";
  return "commenter";
}

export function resolveCollabViewerFromMember(
  member: TeamMember,
  mode: ArtifactCollabMode,
): CollabViewerIdentity {
  return {
    id: member.id,
    name: member.name,
    role: mapCollabModeToRole(mode),
  };
}

export type CollabWriteGate =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly status: number; readonly code: string; readonly error: string };

export function isHostLocalActionBlocked(apiPath: string): boolean {
  const lower = apiPath.toLowerCase();
  if (BLOCKED_HOST_ACTION_EXACT.has(lower)) return true;
  for (const prefix of BLOCKED_HOST_ACTION_PREFIXES) {
    if (lower === prefix || lower.startsWith(`${prefix}/`) || lower.startsWith(`${prefix}?`)) {
      return true;
    }
  }
  return false;
}

function collabApiPathFor(pathname: string): string {
  const collabApiMatch = /^\/api\/team\/artifacts\/[^/]+\/collab\/(.*)$/u.exec(pathname);
  const suffix = collabApiMatch?.[1] ?? "";
  return `/${suffix}`.replace(/\/{2,}/gu, "/");
}

export function extractCollabActionPath(fullPath: string): string {
  const apiIndex = fullPath.indexOf("/_api");
  if (apiIndex >= 0) {
    const rest = fullPath.slice(apiIndex);
    if (rest === "/_api" || rest.startsWith("/_api/")) return rest;
  }
  return fullPath;
}

export function classifyCollabWrite(input: {
  readonly method: string;
  readonly artifactType: OpenArtifactType;
  readonly role: CollabModeRole;
  readonly apiPath: string;
}): CollabWriteGate {
  const method = input.method.toUpperCase();
  if (!isArtifactCollabSupportedType(input.artifactType)) {
    return {
      allowed: false,
      status: 403,
      code: "COLLAB_PAGE_READONLY",
      error: "Interactive pages are read-only sandboxes in team channels",
    };
  }
  if (isHostLocalActionBlocked(input.apiPath)) {
    return {
      allowed: false,
      status: 403,
      code: "COLLAB_HOST_ACTION_FORBIDDEN",
      error: "Host-local actions are disabled for collaborative members",
    };
  }
  if (method === "GET" || method === "HEAD" || method === "OPTIONS") {
    return { allowed: true };
  }
  if (input.role === "editor") {
    return { allowed: true };
  }
  const lowerPath = input.apiPath.toLowerCase();
  if (input.role === "commenter") {
    for (const prefix of COMMENTER_WRITE_PREFIXES) {
      if (lowerPath === prefix || lowerPath.startsWith(`${prefix}/`)) {
        return { allowed: true };
      }
    }
    return {
      allowed: false,
      status: 403,
      code: "COLLAB_COMMENTER_ONLY",
      error: "This channel allows read access and comments only",
    };
  }
  return {
    allowed: false,
    status: 403,
    code: "COLLAB_READ_ONLY",
    error: "This channel is read-only for team members",
  };
}

export function sanitizeCollabForwardHeaders(
  headers: IncomingMessage["headers"],
  viewer: CollabViewerIdentity,
  contentLength?: number,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, raw] of Object.entries(headers)) {
    const lower = key.toLowerCase();
    if (HOP_BY_HOP_HEADERS.has(lower) || SPOOFED_HEADER_NAMES.has(lower)) continue;
    if (raw === undefined) continue;
    const value = Array.isArray(raw) ? raw.join(", ") : raw;
    if (lower === "authorization") continue;
    out[lower] = value;
  }
  out["x-oa-viewer-id"] = encodeURIComponent(viewer.id);
  out["x-oa-viewer-name"] = encodeURIComponent(viewer.name);
  out["x-oa-viewer-role"] = viewer.role;
  if (contentLength !== undefined) {
    out["content-length"] = String(contentLength);
  }
  return out;
}

export interface CollabUpstreamHttpRequest {
  readonly method: string;
  readonly path: string;
  readonly headers: Record<string, string>;
  readonly body: Buffer | null;
}

export interface CollabUpstreamHttpResult {
  readonly status: number;
  readonly headers: Record<string, string>;
  readonly body: Buffer;
}

export interface CollabUpstreamWs {
  send(data: string | Buffer): void;
  close(code?: number, reason?: string): void;
  onMessage(handler: (data: string | Buffer, isBinary: boolean) => void): void;
  onClose(handler: (code: number, reason: string) => void): void;
}

export interface TeamArtifactCollabHostOptions {
  readonly maxUploadBytes?: number | undefined;
  readonly onHttp?: ((input: {
    readonly viewer: CollabViewerIdentity;
    readonly artifactId: string;
    readonly artifactType: OpenArtifactType;
    readonly method: string;
    readonly upstreamPath: string;
    readonly headers: Record<string, string>;
    readonly body: Buffer | null;
  }) => Promise<CollabUpstreamHttpResult | null>) | undefined;
  readonly onWs?: ((input: {
    readonly viewer: CollabViewerIdentity;
    readonly artifactId: string;
    readonly artifactType: OpenArtifactType;
    readonly upstreamPath: string;
  }) => CollabUpstreamWs | null) | undefined;
  readonly resolveChannel?: ((artifactId: string) => {
    readonly channelId: string;
    readonly artifactType: OpenArtifactType;
    readonly title: string;
    readonly artifactUrl: string;
  } | null) | undefined;
  readonly getChannel?: ((channelId: string) => TeamChannel | null) | undefined;
  readonly isMemberAllowedInChannel?: ((member: TeamMember, channelId: string) => boolean) | undefined;
}

export interface CollabHttpDeny {
  readonly ok: false;
  readonly status: number;
  readonly error: string;
  readonly code: string;
}

export interface CollabHttpAuthSuccess {
  readonly ok: true;
  readonly member: TeamMember;
  readonly viewer: CollabViewerIdentity;
  readonly artifactType: OpenArtifactType;
  readonly channelId: string;
  readonly title: string;
  readonly artifactUrl: string;
  readonly mode: ArtifactCollabMode;
}

export type CollabHttpAuthResult = CollabHttpAuthSuccess | CollabHttpDeny;

function writeCollabError(res: ServerResponse, deny: CollabHttpDeny): void {
  const body = JSON.stringify({ error: deny.error, code: deny.code });
  res.writeHead(deny.status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Content-Length": String(Buffer.byteLength(body, "utf8")),
  });
  res.end(body);
}

function extractBearerToken(req: IncomingMessage): string | null {
  const raw = req.headers.authorization;
  if (typeof raw !== "string") return null;
  const match = /^Bearer\s+(.+)$/iu.exec(raw.trim());
  return match?.[1]?.trim() || null;
}

interface CollabStoreLike {
  inspectMemberTokenStatus(
    token: string,
    onlineIds?: ReadonlySet<string>,
  ):
    | { readonly status: "active"; readonly member: TeamMember }
    | { readonly status: "revoked"; readonly memberId: string }
    | { readonly status: "unknown" };
  findMessageArtifact(artifactId: string): {
    readonly channelId: string;
    readonly artifact: { readonly artifactType: OpenArtifactType; readonly title: string; readonly artifactUrl: string };
  } | null;
  getChannel(channelId: string): TeamChannel | null;
  touchMemberSeen(memberId: string): void;
}

export class TeamArtifactCollabHost {
  private readonly maxUploadBytes: number;
  private readonly onHttp: TeamArtifactCollabHostOptions["onHttp"];
  private readonly onWs: TeamArtifactCollabHostOptions["onWs"];
  private readonly resolveChannel: TeamArtifactCollabHostOptions["resolveChannel"];
  private readonly getChannel: TeamArtifactCollabHostOptions["getChannel"];
  private readonly isMemberAllowedInChannel: TeamArtifactCollabHostOptions["isMemberAllowedInChannel"];
  private readonly collabSocketsByMember = new Map<string, Set<TeamWsConnection>>();

  constructor(options: TeamArtifactCollabHostOptions = {}) {
    this.maxUploadBytes = options.maxUploadBytes ?? ARTIFACT_COLLAB_MAX_UPLOAD_BYTES;
    this.onHttp = options.onHttp;
    this.onWs = options.onWs;
    this.resolveChannel = options.resolveChannel;
    this.getChannel = options.getChannel;
    this.isMemberAllowedInChannel = options.isMemberAllowedInChannel;
  }

  authenticate(
    store: CollabStoreLike,
    req: IncomingMessage,
    artifactId: string,
  ): CollabHttpAuthResult {
    const token = extractBearerToken(req);
    if (!token) {
      return { ok: false, status: 401, error: "Unauthorized", code: "MISSING_TOKEN" };
    }
    const tokenStatus = store.inspectMemberTokenStatus(token);
    if (tokenStatus.status === "revoked") {
      return { ok: false, status: 403, error: "Member access revoked", code: "MEMBER_REVOKED" };
    }
    if (tokenStatus.status === "unknown") {
      return { ok: false, status: 403, error: "Not a team member", code: "NOT_A_MEMBER" };
    }
    const member = tokenStatus.member;
    const resolved =
      this.resolveChannel?.(artifactId) ??
      (() => {
        const found = store.findMessageArtifact(artifactId);
        if (!found) return null;
        return {
          channelId: found.channelId,
          artifactType: found.artifact.artifactType,
          title: found.artifact.title,
          artifactUrl: found.artifact.artifactUrl,
        };
      })();
    if (!resolved) {
      return { ok: false, status: 403, error: "Artifact is not accessible in this team", code: "ARTIFACT_CHANNEL_FORBIDDEN" };
    }
    const channel = this.getChannel?.(resolved.channelId) ?? store.getChannel(resolved.channelId);
    if (!channel) {
      return { ok: false, status: 404, error: "Channel not found", code: "CHANNEL_NOT_FOUND" };
    }
    if (this.isMemberAllowedInChannel && !this.isMemberAllowedInChannel(member, resolved.channelId)) {
      return { ok: false, status: 403, error: "Channel membership required", code: "CHANNEL_FORBIDDEN" };
    }
    const mode: ArtifactCollabMode = channel.artifactCollabMode ?? DEFAULT_ARTIFACT_COLLAB_MODE;
    const viewer = resolveCollabViewerFromMember(member, mode);
    return {
      ok: true,
      member,
      viewer,
      artifactType: resolved.artifactType,
      channelId: resolved.channelId,
      title: resolved.title,
      artifactUrl: resolved.artifactUrl,
      mode,
    };
  }

  buildSessionInfo(input: {
    readonly artifactId: string;
    readonly artifactUrl: string;
    readonly artifactType: OpenArtifactType;
    readonly title: string;
    readonly channelId: string;
    readonly mode: ArtifactCollabMode;
    readonly transport: "lan" | "relay";
  }): ArtifactCollabSessionInfo {
    const pageSandbox = input.artifactType === "page";
    if (pageSandbox) {
      return {
        artifactId: input.artifactId,
        artifactUrl: input.artifactUrl,
        artifactType: input.artifactType,
        title: input.title,
        channelId: input.channelId,
        mode: input.mode,
        role: "viewer",
        collaborative: false,
        transport: input.transport,
        bridgeUrl: null,
        snapshotUrl: `/api/team/artifacts/${encodeURIComponent(input.artifactId)}/snapshot`,
        maxUploadBytes: this.maxUploadBytes,
        pageReadOnlySandbox: true,
        reason: "page_readonly_sandbox",
      };
    }
    return {
      artifactId: input.artifactId,
      artifactUrl: input.artifactUrl,
      artifactType: input.artifactType,
      title: input.title,
      channelId: input.channelId,
      mode: input.mode,
      role: mapCollabModeToRole(input.mode),
      collaborative: true,
      transport: input.transport,
      bridgeUrl: null,
      snapshotUrl: `/api/team/artifacts/${encodeURIComponent(input.artifactId)}/snapshot`,
      maxUploadBytes: this.maxUploadBytes,
      pageReadOnlySandbox: false,
    };
  }

  getConnectedCollabMemberIds(): ReadonlyArray<string> {
    const ids: string[] = [];
    for (const [memberId, sockets] of this.collabSocketsByMember.entries()) {
      if (sockets.size > 0) ids.push(memberId);
    }
    return ids;
  }

  disconnectMember(memberId: string, code = COLLAB_WS_CLOSE_REVOKED, reason = "Membership revoked"): void {
    const sockets = this.collabSocketsByMember.get(memberId);
    if (!sockets) return;
    this.collabSocketsByMember.delete(memberId);
    for (const ws of [...sockets]) {
      ws.close(code, reason);
    }
  }

  disconnectAll(code = 1001, reason = "Host shutting down"): void {
    for (const [memberId] of [...this.collabSocketsByMember.entries()]) {
      this.disconnectMember(memberId, code, reason);
    }
  }

  private registerSocket(memberId: string, ws: TeamWsConnection): void {
    let set = this.collabSocketsByMember.get(memberId);
    if (!set) {
      set = new Set<TeamWsConnection>();
      this.collabSocketsByMember.set(memberId, set);
    }
    set.add(ws);
    ws.onClose(() => {
      const current = this.collabSocketsByMember.get(memberId);
      if (!current) return;
      current.delete(ws);
      if (current.size === 0) this.collabSocketsByMember.delete(memberId);
    });
  }

  private readBodyWithCap(req: IncomingMessage): Promise<
    | { readonly ok: true; readonly body: Buffer }
    | { readonly ok: false; readonly status: number; readonly error: string; readonly code: string }
  > {
    return new Promise((resolvePromise) => {
      const declared = req.headers["content-length"];
      if (declared !== undefined) {
        const parsed = Number(declared);
        if (Number.isFinite(parsed) && parsed > this.maxUploadBytes) {
          resolvePromise({
            ok: false,
            status: 413,
            error: "Upload exceeds the 20 MiB collaborative limit",
            code: "COLLAB_UPLOAD_TOO_LARGE",
          });
          req.destroy();
          return;
        }
      }
      const chunks: Buffer[] = [];
      let total = 0;
      let settled = false;
      req.on("data", (chunk: Buffer | string) => {
        if (settled) return;
        const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
        total += buf.length;
        if (total > this.maxUploadBytes) {
          settled = true;
          req.destroy();
          resolvePromise({
            ok: false,
            status: 413,
            error: "Upload exceeds the 20 MiB collaborative limit",
            code: "COLLAB_UPLOAD_TOO_LARGE",
          });
          return;
        }
        chunks.push(buf);
      });
      req.on("end", () => {
        if (settled) return;
        settled = true;
        resolvePromise({ ok: true, body: Buffer.concat(chunks, total) });
      });
      req.on("error", () => {
        if (settled) return;
        settled = true;
        resolvePromise({
          ok: false,
          status: 400,
          error: "Failed to read request body",
          code: "COLLAB_BODY_READ_FAILED",
        });
      });
    });
  }

  async handleHttp(
    store: CollabStoreLike,
    req: IncomingMessage,
    res: ServerResponse,
    artifactId: string,
  ): Promise<boolean> {
    const auth = this.authenticate(store, req, artifactId);
    if (!auth.ok) {
      writeCollabError(res, auth);
      return true;
    }
    const method = (req.method ?? "GET").toUpperCase();
    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
    const fullPath = collabApiPathFor(url.pathname);
    const apiPath = extractCollabActionPath(fullPath);
    const gate = classifyCollabWrite({
      method,
      artifactType: auth.artifactType,
      role: auth.viewer.role,
      apiPath,
    });
    if (!gate.allowed) {
      writeCollabError(res, {
        ok: false,
        status: gate.status,
        code: gate.code,
        error: gate.error,
      });
      return true;
    }
    if (!this.onHttp) {
      writeCollabError(res, {
        ok: false,
        status: 503,
        error: "Artifact collaboration upstream is unavailable",
        code: COLLAB_PROXY_ERROR_CODE,
      });
      return true;
    }
    const bodyResult = await this.readBodyWithCap(req);
    if (!bodyResult.ok) {
      writeCollabError(res, bodyResult);
      return true;
    }
    store.touchMemberSeen(auth.member.id);
    const headers = sanitizeCollabForwardHeaders(
      req.headers,
      auth.viewer,
      bodyResult.body.length > 0 ? bodyResult.body.length : undefined,
    );
    const upstreamPath = `${fullPath === "/" ? "" : fullPath}${url.search}`;
    try {
      const result = await this.onHttp({
        viewer: auth.viewer,
        artifactId,
        artifactType: auth.artifactType,
        method,
        upstreamPath: upstreamPath === "" ? "/" : upstreamPath,
        headers,
        body: bodyResult.body.length > 0 ? bodyResult.body : null,
      });
      if (!result) {
        writeCollabError(res, {
          ok: false,
          status: 503,
          error: "Artifact collaboration upstream is unavailable",
          code: COLLAB_PROXY_ERROR_CODE,
        });
        return true;
      }
      const responseHeaders: Record<string, string> = {
        "Cache-Control": "private, no-store",
        "X-Content-Type-Options": "nosniff",
      };
      for (const [key, value] of Object.entries(result.headers)) {
        const lower = key.toLowerCase();
        if (HOP_BY_HOP_HEADERS.has(lower)) continue;
        responseHeaders[lower] = value;
      }
      responseHeaders["content-length"] = String(result.body.length);
      res.writeHead(result.status, responseHeaders);
      res.end(method === "HEAD" ? undefined : result.body);
      return true;
    } catch (error) {
      writeCollabError(res, {
        ok: false,
        status: 502,
        error: error instanceof Error ? error.message : "Upstream collaboration request failed",
        code: COLLAB_PROXY_ERROR_CODE,
      });
      return true;
    }
  }

  handleWsUpgrade(
    store: CollabStoreLike,
    req: IncomingMessage,
    socket: Duplex,
    head: Buffer,
    artifactId: string,
  ): void {
    const token = extractBearerToken(req) ?? (() => {
      const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
      return url.searchParams.get("token");
    })();
    const authReq = { headers: { ...req.headers, authorization: `Bearer ${token ?? ""}` } } as IncomingMessage;
    const auth = this.authenticate(store, authReq, artifactId);
    if (!auth.ok) {
      rejectWsUpgrade(socket, auth.status, auth.error);
      return;
    }
    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
    const fullPath = collabApiPathFor(url.pathname);
    if (!isArtifactCollabSupportedType(auth.artifactType)) {
      rejectWsUpgrade(socket, 403, "Interactive pages are read-only sandboxes in team channels");
      return;
    }
    const ws = acceptTeamWsUpgrade(req, socket, head);
    if (!ws) return;
    this.registerSocket(auth.member.id, ws);
    store.touchMemberSeen(auth.member.id);
    const onWs = this.onWs;
    if (!onWs) {
      ws.close(1011, "Collaboration upstream unavailable");
      return;
    }
    let upstream: CollabUpstreamWs | null = null;
    try {
      upstream = onWs({
        viewer: auth.viewer,
        artifactId,
        artifactType: auth.artifactType,
        upstreamPath: `${fullPath}${url.search}`,
      });
    } catch {
      upstream = null;
    }
    if (!upstream) {
      ws.close(1011, "Collaboration upstream unavailable");
      return;
    }
    const liveUpstream = upstream;
    ws.onMessage((data, isBinary) => {
      try {
        if (isBinary && Buffer.isBuffer(data)) {
          liveUpstream.send(data);
        } else if (typeof data === "string") {
          liveUpstream.send(data);
        }
      } catch {}
    });
    ws.onClose((code, reason) => {
      try {
        liveUpstream.close(code, reason);
      } catch {}
    });
    liveUpstream.onMessage((data) => {
      if (typeof data === "string") {
        ws.sendText(data);
      } else {
        ws.sendBinary(data);
      }
    });
    liveUpstream.onClose((code, reason) => {
      ws.close(code, reason);
    });
  }
}

export interface RelayPresenceThrottlerOptions {
  readonly windowMs?: number | undefined;
  readonly maxPerMinute?: number | undefined;
  readonly now?: (() => number) | undefined;
  readonly setTimer?: ((fn: () => void, ms: number) => unknown) | undefined;
  readonly clearTimer?: ((handle: unknown) => void) | undefined;
  readonly send: (input: { readonly path: string; readonly body: Buffer }) => Promise<unknown> | unknown;
}

export class RelayPresenceThrottler {
  private readonly windowMs: number;
  private readonly maxPerMinute: number;
  private readonly now: () => number;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly clearTimer: (handle: unknown) => void;
  private readonly send: RelayPresenceThrottlerOptions["send"];
  private readonly pending = new Map<string, { readonly body: Buffer }>();
  private readonly timers = new Map<string, unknown>();
  private readonly sentAt: number[] = [];
  private closed = false;
  private sendCountInternal = 0;

  constructor(options: RelayPresenceThrottlerOptions) {
    this.windowMs = Math.max(1, options.windowMs ?? 350);
    this.maxPerMinute = Math.max(1, options.maxPerMinute ?? 120);
    this.now = options.now ?? (() => Date.now());
    this.setTimer =
      options.setTimer ??
      ((fn, ms) => {
        const timer = setTimeout(fn, ms);
        if (typeof timer === "object" && timer !== null && "unref" in timer) {
          (timer as { unref(): void }).unref();
        }
        return timer;
      });
    this.clearTimer =
      options.clearTimer ??
      ((handle) => {
        clearTimeout(handle as ReturnType<typeof setTimeout>);
      });
    this.send = options.send;
  }

  get sentCount(): number {
    return this.sendCountInternal;
  }

  private pruneSentLog(nowMs: number): void {
    while (this.sentAt.length > 0 && nowMs - this.sentAt[0]! >= 60_000) {
      this.sentAt.shift();
    }
  }

  private canSendNow(nowMs: number): boolean {
    this.pruneSentLog(nowMs);
    return this.sentAt.length < this.maxPerMinute;
  }

  private flush(key: string): void {
    this.timers.delete(key);
    if (this.closed) return;
    const entry = this.pending.get(key);
    if (!entry) return;
    const nowMs = this.now();
    if (!this.canSendNow(nowMs)) {
      const wait = Math.max(1, 60_000 - (nowMs - this.sentAt[0]!));
      this.timers.set(key, this.setTimer(() => this.flush(key), wait));
      return;
    }
    this.pending.delete(key);
    this.sentAt.push(nowMs);
    this.sendCountInternal += 1;
    try {
      void Promise.resolve(this.send({ path: key, body: entry.body })).catch(() => undefined);
    } catch {}
  }

  submit(path: string, body: Buffer): { readonly coalesced: boolean } {
    if (this.closed) return { coalesced: false };
    const had = this.pending.has(path) || this.timers.has(path);
    this.pending.set(path, { body });
    if (!this.timers.has(path)) {
      this.timers.set(path, this.setTimer(() => this.flush(path), this.windowMs));
    }
    return { coalesced: had };
  }

  pendingCount(): number {
    return this.pending.size;
  }

  close(): void {
    this.closed = true;
    for (const handle of this.timers.values()) {
      this.clearTimer(handle);
    }
    this.timers.clear();
    this.pending.clear();
  }
}

export interface CollabBridgeForwarder {
  readonly transport: () => "lan" | "relay";
  readonly forwardHttp: (input: {
    readonly method: string;
    readonly path: string;
    readonly headers: Record<string, string>;
    readonly body: Buffer | null;
  }) => Promise<CollabUpstreamHttpResult>;
  readonly openWebSocket?: ((input: { readonly path: string }) => CollabUpstreamWs) | undefined;
}

export interface MemberArtifactCollabBridgeOptions {
  readonly forwarder: CollabBridgeForwarder;
  readonly staticAssetsDir?: string | undefined;
  readonly presenceWindowMs?: number | undefined;
  readonly presenceMaxPerMinute?: number | undefined;
  readonly onError?: ((error: Error) => void) | undefined;
}

const PRESENCE_THROTTLE_PATTERNS = ["/_api/presence", "/_api/room/emit"] as const;

function isPresenceLikePath(pathname: string): boolean {
  for (const suffix of PRESENCE_THROTTLE_PATTERNS) {
    if (pathname.endsWith(suffix)) return true;
  }
  return false;
}

function isLoopbackAddress(address: string | undefined): boolean {
  if (!address) return false;
  return (
    address === "127.0.0.1" ||
    address === "::1" ||
    address === "::ffff:127.0.0.1" ||
    address === "localhost"
  );
}

function resolveStaticAsset(rootDir: string, requestPath: string): string | null {
  const rootResolved = resolve(rootDir);
  let rootReal = rootResolved;
  try {
    rootReal = realpathSync(rootResolved);
  } catch {
    return null;
  }
  const rawSegments = requestPath.split("/").filter((segment) => segment.length > 0);
  const decodedSegments: string[] = [];
  for (const segment of rawSegments) {
    let decoded: string;
    try {
      decoded = decodeURIComponent(segment);
    } catch {
      return null;
    }
    if (
      decoded === "." ||
      decoded === ".." ||
      decoded.includes("\0") ||
      decoded.includes("/") ||
      decoded.includes("\\")
    ) {
      return null;
    }
    decodedSegments.push(decoded);
  }
  const candidate = normalize(join(rootReal, ...decodedSegments));
  if (candidate !== rootReal && !candidate.startsWith(rootReal + sep)) return null;
  if (!existsSync(candidate)) return null;
  let stats;
  try {
    stats = statSync(candidate);
  } catch {
    return null;
  }
  if (!stats.isFile()) return null;
  let realCandidate: string;
  try {
    realCandidate = realpathSync(candidate);
  } catch {
    return null;
  }
  if (realCandidate !== rootReal && !realCandidate.startsWith(rootReal + sep)) return null;
  return realCandidate;
}

export class MemberArtifactCollabBridge {
  private readonly forwarder: CollabBridgeForwarder;
  private readonly staticAssetsDir: string | undefined;
  private readonly presenceWindowMs: number;
  private readonly presenceMaxPerMinute: number;
  private readonly onError: ((error: Error) => void) | undefined;
  private server: Server | null = null;
  private starting: Promise<number> | null = null;
  private boundPort = 0;
  private throttler: RelayPresenceThrottler | null = null;
  private readonly clientSockets = new Set<TeamWsConnection>();
  private closed = false;

  constructor(options: MemberArtifactCollabBridgeOptions) {
    this.forwarder = options.forwarder;
    this.staticAssetsDir =
      typeof options.staticAssetsDir === "string" && options.staticAssetsDir.trim().length > 0
        ? options.staticAssetsDir
        : undefined;
    this.presenceWindowMs = options.presenceWindowMs ?? 350;
    this.presenceMaxPerMinute = options.presenceMaxPerMinute ?? 120;
    this.onError = options.onError;
  }

  getPort(): number {
    return this.boundPort;
  }

  baseUrl(): string | null {
    return this.boundPort > 0 ? `http://127.0.0.1:${this.boundPort}` : null;
  }

  private getThrottler(): RelayPresenceThrottler {
    if (!this.throttler) {
      this.throttler = new RelayPresenceThrottler({
        windowMs: this.presenceWindowMs,
        maxPerMinute: this.presenceMaxPerMinute,
        send: ({ path, body }) =>
          this.forwarder.forwardHttp({
            method: "POST",
            path,
            headers: { "content-type": "application/octet-stream" },
            body,
          }),
      });
    }
    return this.throttler;
  }

  async start(): Promise<number> {
    if (this.closed) throw new Error("Bridge is closed");
    if (this.server) return this.boundPort;
    if (this.starting) return this.starting;
    const promise = (async () => {
      const server = createServer((req, res) => {
        void this.handleHttp(req, res).catch((error) => {
          this.reportError(error);
          if (!res.headersSent) {
            res.writeHead(502, { "Content-Type": "application/json; charset=utf-8" });
          }
          res.end(JSON.stringify({ error: "Collaboration bridge failure" }));
        });
      });
      server.on("upgrade", (req, socket, head) => {
        this.handleUpgrade(req, socket, head);
      });
      await new Promise<void>((resolvePromise, rejectPromise) => {
        server.once("error", rejectPromise);
        server.listen(0, "127.0.0.1", () => resolvePromise());
      });
      const address = server.address() as AddressInfo | null;
      this.boundPort = address?.port ?? 0;
      this.server = server;
      return this.boundPort;
    })();
    this.starting = promise;
    try {
      return await promise;
    } finally {
      if (this.starting === promise) this.starting = null;
    }
  }

  private reportError(error: unknown): void {
    if (!this.onError) return;
    try {
      this.onError(error instanceof Error ? error : new Error(String(error)));
    } catch {}
  }

  private serveStaticAsset(pathname: string, res: ServerResponse, method: string): boolean {
    if (!this.staticAssetsDir) return false;
    if (!pathname.startsWith("/_open-artifacts/")) return false;
    const relative = pathname.slice("/_open-artifacts/".length);
    const filePath = resolveStaticAsset(this.staticAssetsDir, relative);
    if (!filePath) {
      res.writeHead(404, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: "Static asset not found" }));
      return true;
    }
    const size = statSync(filePath).size;
    const contentType = STATIC_CONTENT_TYPES[extname(filePath).toLowerCase()] ?? "application/octet-stream";
    res.writeHead(200, {
      "Content-Type": contentType,
      "Cache-Control": "private, max-age=300",
      "X-Content-Type-Options": "nosniff",
      "Content-Length": String(size),
    });
    if (method === "HEAD") {
      res.end();
      return true;
    }
    createReadStream(filePath).pipe(res);
    return true;
  }

  private async readBody(req: IncomingMessage): Promise<Buffer> {
    return new Promise((resolvePromise, rejectPromise) => {
      const chunks: Buffer[] = [];
      let total = 0;
      req.on("data", (chunk: Buffer | string) => {
        const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
        total += buf.length;
        if (total > TEAM_MAX_RELAY_BODY_BYTES) {
          rejectPromise(new Error("Body too large"));
          req.destroy();
          return;
        }
        chunks.push(buf);
      });
      req.on("end", () => resolvePromise(Buffer.concat(chunks, total)));
      req.on("error", () => rejectPromise(new Error("Failed to read body")));
    });
  }

  private async handleHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!isLoopbackAddress(req.socket.remoteAddress)) {
      res.writeHead(403, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: "Collaboration bridge accepts loopback requests only" }));
      return;
    }
    const method = (req.method ?? "GET").toUpperCase();
    const rawUrl = req.url ?? "/";
    const rawPathname = rawUrl.split("?", 1)[0] ?? "/";
    if ((method === "GET" || method === "HEAD") && rawPathname.startsWith("/_open-artifacts/")) {
      if (this.serveStaticAsset(rawPathname, res, method)) return;
    }
    const url = new URL(rawUrl, "http://127.0.0.1");
    if ((method === "GET" || method === "HEAD") && url.pathname.startsWith("/_open-artifacts/")) {
      if (this.serveStaticAsset(url.pathname, res, method)) return;
    }
    const body = await this.readBody(req);
    if (method === "POST" && this.forwarder.transport() === "relay" && isPresenceLikePath(url.pathname)) {
      this.getThrottler().submit(`${url.pathname}${url.search}`, body);
      res.writeHead(202, {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
        "Content-Length": "2",
      });
      res.end("{}");
      return;
    }
    const headers: Record<string, string> = {};
    for (const [key, raw] of Object.entries(req.headers)) {
      const lower = key.toLowerCase();
      if (HOP_BY_HOP_HEADERS.has(lower) || lower === "authorization" || lower === "cookie") continue;
      if (raw === undefined) continue;
      headers[lower] = Array.isArray(raw) ? raw.join(", ") : raw;
    }
    const result = await this.forwarder.forwardHttp({
      method,
      path: `${url.pathname}${url.search}`,
      headers,
      body: body.length > 0 ? body : null,
    });
    const responseHeaders: Record<string, string> = {};
    for (const [key, value] of Object.entries(result.headers)) {
      const lower = key.toLowerCase();
      if (HOP_BY_HOP_HEADERS.has(lower)) continue;
      responseHeaders[lower] = value;
    }
    responseHeaders["content-length"] = String(result.body.length);
    res.writeHead(result.status, responseHeaders);
    res.end(method === "HEAD" ? undefined : result.body);
  }

  private handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    if (!isLoopbackAddress(req.socket.remoteAddress)) {
      rejectWsUpgrade(socket, 403, "Loopback only");
      return;
    }
    const openWebSocket = this.forwarder.openWebSocket;
    if (!openWebSocket) {
      rejectWsUpgrade(socket, 503, "WebSocket forwarding unavailable");
      return;
    }
    const ws = acceptTeamWsUpgrade(req, socket, head);
    if (!ws) return;
    this.clientSockets.add(ws);
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    let upstream: CollabUpstreamWs;
    try {
      upstream = openWebSocket({ path: `${url.pathname}${url.search}` });
    } catch (error) {
      this.clientSockets.delete(ws);
      ws.close(1011, "Upstream WebSocket unavailable");
      this.reportError(error);
      return;
    }
    ws.onClose((code, reason) => {
      this.clientSockets.delete(ws);
      try {
        upstream.close(code, reason);
      } catch {}
    });
    ws.onMessage((data) => {
      try {
        upstream.send(data);
      } catch {}
    });
    upstream.onMessage((data) => {
      if (typeof data === "string") {
        ws.sendText(data);
      } else {
        ws.sendBinary(data);
      }
    });
    upstream.onClose((code, reason) => {
      this.clientSockets.delete(ws);
      ws.close(code, reason);
    });
  }

  async close(): Promise<void> {
    this.closed = true;
    this.throttler?.close();
    this.throttler = null;
    for (const ws of [...this.clientSockets]) {
      ws.close(1001, "Bridge closing");
    }
    this.clientSockets.clear();
    const server = this.server;
    this.server = null;
    this.boundPort = 0;
    if (!server) return;
    await new Promise<void>((resolvePromise) => {
      try {
        server.close(() => resolvePromise());
        server.closeAllConnections();
      } catch {
        resolvePromise();
      }
    });
  }
}

export function resolveBundledEditorAssetsDir(runtimeDir: string | null | undefined): string | undefined {
  if (typeof runtimeDir !== "string" || runtimeDir.trim().length === 0) return undefined;
  const candidates = [
    runtimeDir,
    join(runtimeDir, "assets"),
    join(runtimeDir, "public"),
    join(runtimeDir, "resources"),
    join(runtimeDir, "packages"),
  ];
  for (const candidate of candidates) {
    try {
      const editorsDir = join(candidate, "editors");
      if (existsSync(editorsDir) && statSync(editorsDir).isDirectory()) {
        return candidate;
      }
    } catch {
      continue;
    }
  }
  return undefined;
}

export const COLLAB_RELAY_RATE_LIMIT_PER_MINUTE = 240;
export const COLLAB_RELAY_PRESENCE_BUDGET_PER_MINUTE = 120;
