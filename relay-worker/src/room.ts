import {
  DEFAULT_HTTP_TIMEOUT_MS,
  DEFAULT_RATE_LIMIT_PER_MINUTE,
  HTTP_CHUNK_BYTES,
  MAX_HTTP_REQUEST_BODY_BYTES,
  MAX_INFLIGHT_REQUEST_BYTES,
  MAX_LEGACY_REQUEST_BODY_BYTES,
  RATE_LIMIT_WINDOW_MS,
  RELAY_PROTOCOL_VERSION,
  WS_CLOSE_FORBIDDEN,
  WS_CLOSE_HOST_REPLACED,
  WS_CLOSE_NORMAL,
  WS_CLOSE_SERVICE_RESTART,
  WS_CLOSE_UNAUTHORIZED,
  WS_CLOSE_UNSUPPORTED_PROTOCOL,
  base64ToBytes,
  bytesToBase64,
  mapErrorStatusToCloseCode,
  normalizeCloseCode,
  normalizeTokenHash,
  parseRelayControlFrame,
  relayRoomProof,
  sha256Hex,
  timingSafeStringEqual,
  truncateCloseReason,
  type RelayControlFrame,
} from "./protocol.ts";

export interface RelayEnv {
  readonly TEAM_RELAY_ROOM: DurableObjectNamespace;
  readonly RELAY_REGISTRATION_KEY?: string;
  readonly RELAY_RATE_LIMIT_PER_MINUTE?: string;
  readonly RELAY_HTTP_TIMEOUT_MS?: string;
  readonly ALLOWED_ORIGINS?: string;
}

export interface RelayRoomRuntime {
  readonly createWebSocketPair: () => { readonly 0: WebSocket; readonly 1: WebSocket };
  readonly createAutoResponsePair: (request: string, response: string) => WebSocketRequestResponsePair;
  readonly createUpgradeResponse: (webSocket: WebSocket) => Response;
  readonly now: () => number;
  readonly generateId: () => string;
}

export interface RateLimitResult {
  readonly allowed: boolean;
  readonly limit: number;
  readonly remaining: number;
  readonly retryAfterSeconds: number;
}

type HostAttachment = {
  readonly role: "host";
  readonly tokenHash: string;
  readonly registered: boolean;
  readonly hostKeyHash?: string;
  readonly roomProof?: string;
  readonly supportsRequestStreaming?: boolean;
  readonly replaced: boolean;
  readonly name?: string;
  readonly proto?: number;
};

type MemberAttachment = {
  readonly role: "member";
  readonly connId: string;
  readonly closedByHost?: boolean;
};

type SocketAttachment = HostAttachment | MemberAttachment;

interface PendingHttpRequest {
  readonly id: string;
  readonly method: string;
  readonly hostWs: WebSocket;
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
  onAbort?: () => void;
  cancelUpload?: () => void;
  bytesReserved: number;
  headersSent: boolean;
  settled: boolean;
  timer: ReturnType<typeof setTimeout> | null;
  resolveResponse: (response: Response) => void;
  streamController: ReadableStreamDefaultController<Uint8Array> | null;
}

const HOST_TAG = "host";
const MEMBER_TAG = "member";
const MEMBER_TAG_PREFIX = "member:";
const MIN_RATE_LIMIT = 1;
const MAX_RATE_LIMIT = 10_000;
const MIN_HTTP_TIMEOUT_MS = 50;
const MAX_HTTP_TIMEOUT_MS = 120_000;
const READY_STATE_CLOSING = 2;

const HOP_BY_HOP_REQUEST_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailers",
  "transfer-encoding",
  "upgrade",
  "host",
]);

const WS_HANDSHAKE_HEADERS = new Set([
  "sec-websocket-key",
  "sec-websocket-version",
  "sec-websocket-extensions",
  "sec-websocket-accept",
]);

const HOP_BY_HOP_RESPONSE_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailers",
  "transfer-encoding",
  "upgrade",
]);

const NULL_BODY_STATUSES = new Set([204, 205, 304]);

export class SlidingWindowRateLimiter {
  private readonly limit: number;
  private readonly windowMs: number;
  private readonly timestamps: number[] = [];

  constructor(limit: number = DEFAULT_RATE_LIMIT_PER_MINUTE, windowMs: number = RATE_LIMIT_WINDOW_MS) {
    this.limit = Math.max(1, Math.floor(limit));
    this.windowMs = Math.max(1, Math.floor(windowMs));
  }

  consume(nowMs: number): RateLimitResult {
    const cutoff = nowMs - this.windowMs;
    let firstValid = 0;
    while (firstValid < this.timestamps.length && (this.timestamps[firstValid] ?? 0) <= cutoff) {
      firstValid += 1;
    }
    if (firstValid > 0) {
      this.timestamps.splice(0, firstValid);
    }

    if (this.timestamps.length >= this.limit) {
      const oldest = this.timestamps[0] ?? nowMs;
      const retryAfterMs = Math.max(1, oldest + this.windowMs - nowMs);
      return {
        allowed: false,
        limit: this.limit,
        remaining: 0,
        retryAfterSeconds: Math.max(1, Math.ceil(retryAfterMs / 1000)),
      };
    }

    this.timestamps.push(nowMs);
    return {
      allowed: true,
      limit: this.limit,
      remaining: Math.max(0, this.limit - this.timestamps.length),
      retryAfterSeconds: 0,
    };
  }
}

export function extractForwardedHttpHeaders(headers: Headers): Record<string, string> {
  const connectionTokens = new Set<string>();
  const rawConnection = headers.get("connection");
  if (rawConnection) {
    for (const part of rawConnection.split(",")) {
      const token = part.trim().toLowerCase();
      if (token) connectionTokens.add(token);
    }
  }

  const output: Record<string, string> = {};
  headers.forEach((value, key) => {
    const lower = key.toLowerCase();
    if (HOP_BY_HOP_REQUEST_HEADERS.has(lower) || connectionTokens.has(lower)) {
      return;
    }
    output[lower] = value;
  });
  return output;
}

export function extractForwardedWsHeaders(headers: Headers): Record<string, string> {
  const base = extractForwardedHttpHeaders(headers);
  const output: Record<string, string> = {};
  for (const [key, value] of Object.entries(base)) {
    if (WS_HANDSHAKE_HEADERS.has(key)) continue;
    output[key] = value;
  }
  return output;
}

export function buildForwardedResponseHeaders(rawHeaders: Record<string, string>): Headers {
  const headers = new Headers();
  for (const [key, value] of Object.entries(rawHeaders)) {
    const lower = key.toLowerCase();
    if (HOP_BY_HOP_RESPONSE_HEADERS.has(lower)) continue;
    try {
      headers.append(key, value);
    } catch {
      continue;
    }
  }
  return headers;
}

function jsonResponse(
  body: unknown,
  status: number,
  extraHeaders: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "X-Content-Type-Options": "nosniff",
      ...extraHeaders,
    },
  });
}

function resolveRateLimitPerMinute(env: RelayEnv): number {
  const parsed = Number.parseInt(env.RELAY_RATE_LIMIT_PER_MINUTE ?? "", 10);
  if (Number.isFinite(parsed) && parsed >= MIN_RATE_LIMIT && parsed <= MAX_RATE_LIMIT) {
    return parsed;
  }
  return DEFAULT_RATE_LIMIT_PER_MINUTE;
}

function resolveHttpTimeoutMs(env: RelayEnv): number {
  const parsed = Number.parseInt(env.RELAY_HTTP_TIMEOUT_MS ?? "", 10);
  if (Number.isFinite(parsed) && parsed >= MIN_HTTP_TIMEOUT_MS && parsed <= MAX_HTTP_TIMEOUT_MS) {
    return parsed;
  }
  return DEFAULT_HTTP_TIMEOUT_MS;
}

function isWebSocketUpgradeRequest(request: Request): boolean {
  return request.headers.get("Upgrade")?.toLowerCase() === "websocket";
}

function isSocketOpen(ws: WebSocket): boolean {
  const state = (ws as { readonly readyState?: number }).readyState;
  if (typeof state === "number" && state >= READY_STATE_CLOSING) {
    return false;
  }
  return true;
}

function parseSocketAttachment(value: unknown): SocketAttachment | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }
  const record = value as Record<string, unknown>;
  if (
    record.role === "host" &&
    typeof record.tokenHash === "string" &&
    typeof record.registered === "boolean" &&
    typeof record.replaced === "boolean"
  ) {
    return {
      role: "host",
      tokenHash: record.tokenHash,
      registered: record.registered,
      supportsRequestStreaming: record.supportsRequestStreaming === true,
      ...(typeof record.roomProof === "string" ? { roomProof: record.roomProof } : {}),
      ...(typeof record.hostKeyHash === "string" ? { hostKeyHash: record.hostKeyHash } : {}),
      replaced: record.replaced,
      ...(typeof record.name === "string" ? { name: record.name } : {}),
      ...(typeof record.proto === "number" ? { proto: record.proto } : {}),
    };
  }
  if (record.role === "member" && typeof record.connId === "string" && record.connId.length > 0) {
    return {
      role: "member",
      connId: record.connId,
      ...(typeof record.closedByHost === "boolean" ? { closedByHost: record.closedByHost } : {}),
    };
  }
  return null;
}

function toUint8Array(value: ArrayBuffer | ArrayBufferView): Uint8Array {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
}

export class TeamRelayRoom implements DurableObject {
  private readonly ctx: DurableObjectState;
  private readonly env: RelayEnv;
  private readonly runtime: RelayRoomRuntime;
  private readonly rateLimiter: SlidingWindowRateLimiter;
  private readonly attachments = new WeakMap<WebSocket, SocketAttachment>();
  private readonly pendingHttp = new Map<string, PendingHttpRequest>();
  private inflightRequestBytes = 0;

  constructor(
    ctx: DurableObjectState,
    env: RelayEnv,
    runtime: Partial<RelayRoomRuntime> = {},
  ) {
    this.ctx = ctx;
    this.env = env;
    this.runtime = {
      createWebSocketPair: runtime.createWebSocketPair ?? (() => new WebSocketPair()),
      createAutoResponsePair:
        runtime.createAutoResponsePair ??
        ((request, response) => new WebSocketRequestResponsePair(request, response)),
      createUpgradeResponse:
        runtime.createUpgradeResponse ??
        ((webSocket) => new Response(null, { status: 101, webSocket })),
      now: runtime.now ?? (() => Date.now()),
      generateId: runtime.generateId ?? (() => crypto.randomUUID()),
    };
    this.rateLimiter = new SlidingWindowRateLimiter(
      resolveRateLimitPerMinute(env),
      RATE_LIMIT_WINDOW_MS,
    );
    if (typeof this.ctx.setWebSocketAutoResponse === "function") {
      this.ctx.setWebSocketAutoResponse(this.runtime.createAutoResponsePair("ping", "pong"));
    }
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/agent") {
      return this.handleHostConnect(request, url);
    }
    if (isWebSocketUpgradeRequest(request)) {
      return this.handleMemberWebSocketUpgrade(request, url);
    }
    return this.handleMemberHttpRequest(request, url);
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    if (message === "ping") {
      this.trySendRaw(ws, "pong");
      return;
    }
    if (this.isHostSocket(ws)) {
      await this.handleHostMessage(ws, message);
      return;
    }
    const connId = this.resolveMemberConnId(ws);
    if (connId) {
      this.handleMemberMessage(ws, connId, message);
    }
  }

  async webSocketClose(
    ws: WebSocket,
    code: number,
    reason: string,
    _wasClean: boolean,
  ): Promise<void> {
    this.handleSocketTermination(ws, code, reason);
  }

  async webSocketError(ws: WebSocket, _error: unknown): Promise<void> {
    this.handleSocketTermination(ws, WS_CLOSE_SERVICE_RESTART, "WebSocket error");
  }

  private setAttachment(ws: WebSocket, value: SocketAttachment): void {
    this.attachments.set(ws, value);
    if (typeof ws.serializeAttachment === "function") {
      ws.serializeAttachment(value);
    }
  }

  private getAttachment(ws: WebSocket): SocketAttachment | null {
    const cached = this.attachments.get(ws);
    if (cached) return cached;
    if (typeof ws.deserializeAttachment === "function") {
      const parsed = parseSocketAttachment(ws.deserializeAttachment());
      if (parsed) {
        this.attachments.set(ws, parsed);
        return parsed;
      }
    }
    return null;
  }

  private getTagsSafe(ws: WebSocket): string[] {
    if (typeof this.ctx.getTags === "function") {
      return this.ctx.getTags(ws);
    }
    return [];
  }

  private isHostSocket(ws: WebSocket): boolean {
    if (this.getTagsSafe(ws).includes(HOST_TAG)) return true;
    const attachment = this.getAttachment(ws);
    return attachment?.role === "host";
  }

  private resolveMemberConnId(ws: WebSocket): string | null {
    for (const tag of this.getTagsSafe(ws)) {
      if (tag.startsWith(MEMBER_TAG_PREFIX)) {
        const connId = tag.slice(MEMBER_TAG_PREFIX.length);
        if (connId.length > 0) return connId;
      }
    }
    const attachment = this.getAttachment(ws);
    return attachment?.role === "member" ? attachment.connId : null;
  }

  private findRegisteredHost(exclude?: WebSocket): WebSocket | null {
    const sockets = this.ctx.getWebSockets(HOST_TAG);
    for (const ws of sockets) {
      if (ws === exclude) continue;
      if (!isSocketOpen(ws)) continue;
      const attachment = this.getAttachment(ws);
      if (attachment?.role === "host" && attachment.registered && !attachment.replaced) {
        return ws;
      }
    }
    return null;
  }

  private findMemberSocket(connId: string): WebSocket | null {
    const sockets = this.ctx.getWebSockets(`${MEMBER_TAG_PREFIX}${connId}`);
    for (const ws of sockets) {
      if (isSocketOpen(ws)) return ws;
    }
    return null;
  }

  private trySendFrame(ws: WebSocket, frame: RelayControlFrame): boolean {
    return this.trySendRaw(ws, JSON.stringify(frame));
  }

  private trySendRaw(ws: WebSocket, payload: string | Uint8Array): boolean {
    try {
      ws.send(payload);
      return true;
    } catch {
      return false;
    }
  }

  private tryCloseSocket(ws: WebSocket, code: number, reason: string): void {
    try {
      ws.close(normalizeCloseCode(code, WS_CLOSE_NORMAL), truncateCloseReason(reason));
    } catch {
      return;
    }
  }

  private async handleHostConnect(request: Request, url: URL): Promise<Response> {
    if (request.method !== "GET") {
      return jsonResponse({ error: "Method not allowed" }, 405);
    }
    if (!isWebSocketUpgradeRequest(request)) {
      return jsonResponse({ error: "Expected WebSocket upgrade" }, 426, { Upgrade: "websocket" });
    }
    const route = url.searchParams.get("th");
    const roomProof = relayRoomProof(route);
    const tokenHash = roomProof ? await sha256Hex(`r2_${roomProof}`) : normalizeTokenHash(route);
    if (!tokenHash) {
      return jsonResponse({ error: "Invalid or missing th parameter" }, 400);
    }
    const pair = this.runtime.createWebSocketPair();
    const client = pair[0];
    const server = pair[1];
    this.ctx.acceptWebSocket(server, [HOST_TAG]);
    this.setAttachment(server, {
      role: "host",
      tokenHash,
      ...(roomProof ? { roomProof } : {}),
      registered: false,
      replaced: false,
    });
    return this.runtime.createUpgradeResponse(client);
  }

  private async handleHostMessage(ws: WebSocket, raw: string | ArrayBuffer): Promise<void> {
    const frame = parseRelayControlFrame(raw);
    if (!frame) {
      this.trySendFrame(ws, {
        t: "error",
        code: "invalid_frame",
        message: "Invalid relay control frame",
      });
      return;
    }

    if (frame.t === "register") {
      await this.handleHostRegister(ws, frame);
      return;
    }

    const attachment = this.getAttachment(ws);
    if (!attachment || attachment.role !== "host" || !attachment.registered || attachment.replaced) {
      this.trySendFrame(ws, {
        t: "error",
        code: "not_registered",
        message: "Host must register before sending frames",
      });
      this.tryCloseSocket(ws, WS_CLOSE_UNAUTHORIZED, "Host not registered");
      return;
    }

    switch (frame.t) {
      case "hres":
        this.handleHostHttpResponse(ws, frame);
        return;
      case "hchunk":
        this.handleHostHttpChunk(ws, frame);
        return;
      case "hend":
        this.handleHostHttpEnd(ws, frame);
        return;
      case "herr":
        this.handleHostHttpError(ws, frame);
        return;
      case "wopened":
        return;
      case "wmsg":
        this.handleHostWsMessage(ws, frame);
        return;
      case "wclose":
        this.handleHostWsClose(frame);
        return;
      case "werr":
        this.handleHostWsError(frame);
        return;
      default:
        this.trySendFrame(ws, {
          t: "error",
          code: "unexpected_frame",
          message: `Unexpected frame type: ${frame.t}`,
        });
    }
  }

  private async handleHostRegister(
    ws: WebSocket,
    frame: Extract<RelayControlFrame, { readonly t: "register" }>,
  ): Promise<void> {
    const attachment = this.getAttachment(ws);
    if (!attachment || attachment.role !== "host" || attachment.replaced) {
      this.trySendFrame(ws, {
        t: "error",
        code: "invalid_host_state",
        message: "Host socket metadata missing",
      });
      this.tryCloseSocket(ws, WS_CLOSE_FORBIDDEN, "Invalid host state");
      return;
    }

    if (frame.proto !== RELAY_PROTOCOL_VERSION) {
      this.trySendFrame(ws, {
        t: "error",
        code: "unsupported_protocol",
        message: `Unsupported protocol version: ${frame.proto}`,
      });
      this.tryCloseSocket(ws, WS_CLOSE_UNSUPPORTED_PROTOCOL, "Unsupported protocol version");
      return;
    }

    if (frame.tokenHash !== attachment.tokenHash) {
      this.trySendFrame(ws, {
        t: "error",
        code: "token_hash_mismatch",
        message: "Registration tokenHash does not match room",
      });
      this.tryCloseSocket(ws, WS_CLOSE_FORBIDDEN, "Token hash mismatch");
      return;
    }

    const forbid = () => {
      this.trySendFrame(ws, { t: "error", code: "unauthorized", message: "Invalid relay registration key" });
      this.tryCloseSocket(ws, WS_CLOSE_FORBIDDEN, "Invalid registration key");
    };
    const expectedKey = this.env.RELAY_REGISTRATION_KEY?.trim();
    if (expectedKey && (!frame.key || !(await timingSafeStringEqual(frame.key, expectedKey)))) {
      return forbid();
    }
    if (attachment.roomProof) {
      if (!frame.hostKey) return forbid();
      const proof = (await sha256Hex("xtwork-relay-v2:" + frame.hostKey)).slice(0, 32);
      if (!(await timingSafeStringEqual(proof, attachment.roomProof))) return forbid();
    }
    const hostKeyHash = frame.hostKey ? await sha256Hex(frame.hostKey) : undefined;
    let settled = false;
    for (let attempt = 0; attempt < 8; attempt++) {
      const active = this.findRegisteredHost();
      const owner = active && this.getAttachment(active);
      const ownerHash = owner?.role === "host" ? owner.hostKeyHash : undefined;
      if (!expectedKey && ownerHash && (!hostKeyHash || !(await timingSafeStringEqual(ownerHash, hostKeyHash)))) {
        return forbid();
      }
      if (!isSocketOpen(ws) || attachment !== this.getAttachment(ws)) return;
      if (active === this.findRegisteredHost()) {
        settled = true;
        break;
      }
    }
    if (!settled) {
      this.trySendFrame(ws, { t: "error", code: "register_retry", message: "Host changed during registration" });
      this.tryCloseSocket(ws, WS_CLOSE_SERVICE_RESTART, "Host changed during registration");
      return;
    }
    const registered: HostAttachment = {
      role: "host",
      tokenHash: attachment.tokenHash,
      ...(attachment.roomProof ? { roomProof: attachment.roomProof } : {}),
      registered: true,
      supportsRequestStreaming: frame.capabilities?.includes("hreq_stream") === true,
      replaced: false,
      name: frame.name,
      proto: frame.proto,
      ...(hostKeyHash ? { hostKeyHash } : {}),
    };
    if (attachment.registered && !attachment.replaced) {
      this.setAttachment(ws, registered);
      this.trySendFrame(ws, { t: "registered", proto: RELAY_PROTOCOL_VERSION });
      return;
    }

    let replacedActiveHost = false;
    for (const existing of this.ctx.getWebSockets(HOST_TAG)) {
      if (existing === ws) continue;
      const existingAttachment = this.getAttachment(existing);
      if (existingAttachment?.role === "host" && existingAttachment.registered && !existingAttachment.replaced) {
        replacedActiveHost = true;
      }
      this.setAttachment(existing, {
        role: "host",
        tokenHash: existingAttachment?.role === "host" ? existingAttachment.tokenHash : attachment.tokenHash,
        registered: false,
        replaced: true,
      });
      this.failPendingHttpForHost(existing, 503, "Team host replaced");
      this.tryCloseSocket(existing, WS_CLOSE_HOST_REPLACED, "Replaced by newer host");
    }

    if (replacedActiveHost) {
      this.closeAllMemberSockets(WS_CLOSE_SERVICE_RESTART, "Team host replaced");
    }

    this.setAttachment(ws, registered);
    this.trySendFrame(ws, { t: "registered", proto: RELAY_PROTOCOL_VERSION });
  }

  private async handleMemberHttpRequest(request: Request, url: URL): Promise<Response> {
    const hostWs = this.findRegisteredHost();
    if (!hostWs) {
      return jsonResponse({ error: "Team host is offline" }, 503);
    }

    const rate = this.rateLimiter.consume(this.runtime.now());
    if (!rate.allowed) {
      return jsonResponse(
        { error: "Rate limit exceeded", retryAfterSeconds: rate.retryAfterSeconds },
        429,
        { "Retry-After": String(rate.retryAfterSeconds) },
      );
    }

    const rawLength = request.headers.get("content-length");
    const length = rawLength === null ? null : Number(rawLength);
    if (length !== null && (!Number.isSafeInteger(length) || length < 0)) {
      return jsonResponse({ error: "Invalid Content-Length" }, 400);
    }
    const attachment = this.getAttachment(hostWs);
    const canStream = attachment?.role === "host" && attachment.supportsRequestStreaming === true;
    const maxBytes = canStream ? MAX_HTTP_REQUEST_BODY_BYTES : MAX_LEGACY_REQUEST_BODY_BYTES;
    if (length !== null && length > maxBytes) {
      return jsonResponse({ error: "Request body exceeds maximum allowed size" }, 413);
    }

    if (request.signal?.aborted) {
      return jsonResponse({ error: "Request cancelled" }, 499);
    }

    const reqId = this.runtime.generateId();
    const headers = extractForwardedHttpHeaders(request.headers);
    const timeoutMs = resolveHttpTimeoutMs(this.env);

    return new Promise<Response>((resolveResponse) => {
      const entry: PendingHttpRequest = {
        id: reqId,
        method: request.method.toUpperCase(),
        hostWs,
        timeoutMs,
        signal: request.signal,
        bytesReserved: 0,
        headersSent: false,
        settled: false,
        timer: null,
        resolveResponse,
        streamController: null,
      };

      if (request.signal) {
        const onAbort = () => {
          this.handleHttpClientCancel(reqId);
        };
        entry.onAbort = onAbort;
        request.signal.addEventListener("abort", onAbort, { once: true });
      }

      this.pendingHttp.set(reqId, entry);
      this.armPendingTimeout(entry);

      const frame = {
        t: "hreq",
        id: reqId,
        method: entry.method,
        path: `${url.pathname}${url.search}`,
        headers,
      } as const;
      const streamed = canStream && (length === null || length > HTTP_CHUNK_BYTES);
      void this.forwardRequestBody(entry, frame, request.body, length, maxBytes, streamed).catch(() => {
        if (entry.settled) return;
        this.trySendFrame(hostWs, { t: "hcancel", id: reqId });
        this.failPendingHttp(reqId, 400, "Request body could not be read");
      });
    });
  }

  private async forwardRequestBody(
    entry: PendingHttpRequest,
    frame: Extract<RelayControlFrame, { t: "hreq" }>,
    body: ReadableStream<Uint8Array> | null,
    length: number | null,
    maxBytes: number,
    streamed: boolean,
  ): Promise<void> {
    const { id, hostWs } = entry;
    const fail = (status: number, message: string) => {
      this.trySendFrame(hostWs, { t: "hcancel", id });
      this.failPendingHttp(id, status, message);
    };
    const send = (part: RelayControlFrame) => {
      if (this.trySendFrame(hostWs, part)) return true;
      fail(503, "Team host is offline");
      return false;
    };
    if (!body) {
      send(frame);
      return;
    }

    const reader = body.getReader();
    entry.cancelUpload = () => { void reader.cancel().catch(() => {}); };
    const reserve = (bytes: number) => {
      if (this.inflightRequestBytes + bytes > MAX_INFLIGHT_REQUEST_BYTES) {
        fail(429, "Too many simultaneous upload bytes");
        return false;
      }
      this.inflightRequestBytes += bytes;
      entry.bytesReserved += bytes;
      return true;
    };
    try {
      if (length !== null && !reserve(length)) return;
      let buffer = streamed ? null : new Uint8Array(length ?? 0);
      if (streamed && !send({ ...frame, streamed: true })) return;
      let size = 0;
      for (;;) {
        const step = await reader.read();
        if (entry.settled) return;
        if (step.done) break;
        const bytes = step.value;
        if (size + bytes.byteLength > maxBytes) {
          return fail(413, "Request body exceeds maximum allowed size");
        }
        if (length !== null && size + bytes.byteLength > length) {
          return fail(400, "Content-Length mismatch");
        }
        if (length === null && !reserve(bytes.byteLength)) return;
        if (buffer) {
          if (size + bytes.byteLength > buffer.length) {
            const capacity = Math.min(maxBytes, Math.max(buffer.length * 2, size + bytes.byteLength));
            const expanded = new Uint8Array(capacity);
            expanded.set(buffer);
            buffer = expanded;
          }
          buffer.set(bytes, size);
        } else {
          for (let offset = 0; offset < bytes.byteLength; offset += HTTP_CHUNK_BYTES) {
            const b = bytesToBase64(bytes.subarray(offset, offset + HTTP_CHUNK_BYTES));
            if (!send({ t: "hreq_chunk", id, b })) return;
          }
        }
        size += bytes.byteLength;
      }
      if (length !== null && size !== length) return fail(400, "Content-Length mismatch");
      if (buffer) send(size ? { ...frame, b: bytesToBase64(buffer.subarray(0, size)) } : frame);
      else send({ t: "hreq_end", id });
    } finally {
      entry.cancelUpload = undefined;
      reader.releaseLock();
    }
  }

  private handleMemberWebSocketUpgrade(request: Request, url: URL): Response {
    if (request.method !== "GET") {
      return jsonResponse({ error: "Method not allowed" }, 405);
    }
    const hostWs = this.findRegisteredHost();
    if (!hostWs) {
      return jsonResponse({ error: "Team host is offline" }, 503);
    }

    const rate = this.rateLimiter.consume(this.runtime.now());
    if (!rate.allowed) {
      return jsonResponse(
        { error: "Rate limit exceeded", retryAfterSeconds: rate.retryAfterSeconds },
        429,
        { "Retry-After": String(rate.retryAfterSeconds) },
      );
    }

    const connId = this.runtime.generateId();
    const pair = this.runtime.createWebSocketPair();
    const client = pair[0];
    const server = pair[1];
    this.ctx.acceptWebSocket(server, [`${MEMBER_TAG_PREFIX}${connId}`, MEMBER_TAG]);
    this.setAttachment(server, { role: "member", connId });

    const headers = extractForwardedWsHeaders(request.headers);
    const opened = this.trySendFrame(hostWs, {
      t: "wopen",
      id: connId,
      path: `${url.pathname}${url.search}`,
      headers,
    });
    if (!opened) {
      this.setAttachment(server, { role: "member", connId, closedByHost: true });
      this.tryCloseSocket(server, WS_CLOSE_SERVICE_RESTART, "Team host disconnected");
      return jsonResponse({ error: "Team host is offline" }, 503);
    }

    return this.runtime.createUpgradeResponse(client);
  }

  private handleMemberMessage(
    ws: WebSocket,
    connId: string,
    message: string | ArrayBuffer,
  ): void {
    const hostWs = this.findRegisteredHost();
    if (!hostWs) {
      this.setAttachment(ws, { role: "member", connId, closedByHost: true });
      this.tryCloseSocket(ws, WS_CLOSE_SERVICE_RESTART, "Team host disconnected");
      return;
    }

    const frame: RelayControlFrame =
      typeof message === "string"
        ? { t: "wmsg", id: connId, s: message }
        : {
            t: "wmsg",
            id: connId,
            b: bytesToBase64(toUint8Array(message)),
          };

    if (!this.trySendFrame(hostWs, frame)) {
      this.setAttachment(ws, { role: "member", connId, closedByHost: true });
      this.tryCloseSocket(ws, WS_CLOSE_SERVICE_RESTART, "Team host disconnected");
    }
  }

  private handleHostHttpResponse(
    ws: WebSocket,
    frame: Extract<RelayControlFrame, { readonly t: "hres" }>,
  ): void {
    const entry = this.pendingHttp.get(frame.id);
    if (!entry || entry.hostWs !== ws || entry.settled || entry.headersSent) {
      return;
    }
    if (frame.status < 200 || frame.status > 599) {
      this.failPendingHttp(entry.id, 502, "Invalid upstream HTTP status");
      return;
    }
    entry.headersSent = true;
    const headers = buildForwardedResponseHeaders(frame.headers);

    if (NULL_BODY_STATUSES.has(frame.status) || entry.method === "HEAD") {
      this.cleanupPendingEntry(entry);
      entry.resolveResponse(new Response(null, { status: frame.status, headers }));
      return;
    }

    const stream = new ReadableStream<Uint8Array>({
      start: (controller) => {
        entry.streamController = controller;
      },
      cancel: () => {
        this.handleHttpClientCancel(entry.id);
      },
    });

    this.armPendingTimeout(entry);
    entry.resolveResponse(new Response(stream, { status: frame.status, headers }));
  }

  private handleHostHttpChunk(
    ws: WebSocket,
    frame: Extract<RelayControlFrame, { readonly t: "hchunk" }>,
  ): void {
    const entry = this.pendingHttp.get(frame.id);
    if (!entry || entry.hostWs !== ws || entry.settled || !entry.headersSent || !entry.streamController) {
      return;
    }
    const bytes = base64ToBytes(frame.b);
    if (!bytes) {
      this.trySendFrame(ws, { t: "hcancel", id: entry.id });
      this.failPendingHttp(entry.id, 502, "Invalid base64 response chunk");
      return;
    }
    this.armPendingTimeout(entry);
    if (bytes.byteLength === 0) return;
    try {
      entry.streamController.enqueue(bytes);
    } catch {
      this.handleHttpClientCancel(entry.id);
    }
  }

  private handleHostHttpEnd(
    ws: WebSocket,
    frame: Extract<RelayControlFrame, { readonly t: "hend" }>,
  ): void {
    const entry = this.pendingHttp.get(frame.id);
    if (!entry || entry.hostWs !== ws || entry.settled) {
      return;
    }
    if (!entry.headersSent) {
      this.failPendingHttp(entry.id, 502, "Host ended response without headers");
      return;
    }
    const controller = entry.streamController;
    this.cleanupPendingEntry(entry);
    try {
      controller?.close();
    } catch {
      return;
    }
  }

  private handleHostHttpError(
    ws: WebSocket,
    frame: Extract<RelayControlFrame, { readonly t: "herr" }>,
  ): void {
    const entry = this.pendingHttp.get(frame.id);
    if (!entry || entry.hostWs !== ws || entry.settled) {
      return;
    }
    const status =
      frame.status !== undefined && frame.status >= 400 && frame.status <= 599
        ? frame.status
        : 502;
    this.failPendingHttp(entry.id, status, frame.message || "Team host request error");
  }

  private handleHostWsMessage(
    hostWs: WebSocket,
    frame: Extract<RelayControlFrame, { readonly t: "wmsg" }>,
  ): void {
    const memberWs = this.findMemberSocket(frame.id);
    if (!memberWs) return;

    let payload: string | Uint8Array;
    if (frame.s !== undefined) {
      payload = frame.s;
    } else if (frame.b !== undefined) {
      const decoded = base64ToBytes(frame.b);
      if (!decoded) {
        this.trySendFrame(hostWs, {
          t: "error",
          code: "invalid_payload",
          message: "Invalid base64 payload in wmsg",
        });
        return;
      }
      payload = decoded;
    } else {
      return;
    }

    if (!this.trySendRaw(memberWs, payload)) {
      this.setAttachment(memberWs, { role: "member", connId: frame.id, closedByHost: true });
      this.tryCloseSocket(memberWs, WS_CLOSE_SERVICE_RESTART, "Member delivery failed");
      this.trySendFrame(hostWs, {
        t: "wclose",
        id: frame.id,
        code: WS_CLOSE_SERVICE_RESTART,
        reason: "Member delivery failed",
      });
    }
  }

  private handleHostWsClose(frame: Extract<RelayControlFrame, { readonly t: "wclose" }>): void {
    const memberWs = this.findMemberSocket(frame.id);
    if (!memberWs) return;
    this.setAttachment(memberWs, { role: "member", connId: frame.id, closedByHost: true });
    const code = normalizeCloseCode(frame.code, WS_CLOSE_NORMAL);
    this.tryCloseSocket(memberWs, code, frame.reason ?? "");
  }

  private handleHostWsError(frame: Extract<RelayControlFrame, { readonly t: "werr" }>): void {
    const memberWs = this.findMemberSocket(frame.id);
    if (!memberWs) return;
    this.setAttachment(memberWs, { role: "member", connId: frame.id, closedByHost: true });
    const code = mapErrorStatusToCloseCode(frame.status);
    this.tryCloseSocket(memberWs, code, frame.message || "Team host rejected connection");
  }

  private handleSocketTermination(ws: WebSocket, code: number, reason: string): void {
    if (this.isHostSocket(ws)) {
      const attachment = this.getAttachment(ws);
      const wasActiveRegistered = Boolean(
        attachment?.role === "host" && attachment.registered && !attachment.replaced,
      );
      if (attachment?.role === "host") {
        this.setAttachment(ws, {
          role: "host",
          tokenHash: attachment.tokenHash,
          registered: false,
          replaced: attachment.replaced,
        });
      }
      this.failPendingHttpForHost(ws, 503, "Team host disconnected");
      if (wasActiveRegistered && !this.findRegisteredHost(ws)) {
        this.closeAllMemberSockets(WS_CLOSE_SERVICE_RESTART, "Team host disconnected");
        this.failAllPendingHttp(503, "Team host disconnected");
      }
      return;
    }

    const connId = this.resolveMemberConnId(ws);
    if (!connId) return;
    const attachment = this.getAttachment(ws);
    if (attachment?.role === "member" && attachment.closedByHost) {
      return;
    }
    const hostWs = this.findRegisteredHost();
    if (!hostWs) return;
    const normalizedCode = normalizeCloseCode(code, WS_CLOSE_NORMAL);
    this.trySendFrame(hostWs, {
      t: "wclose",
      id: connId,
      code: normalizedCode,
      ...(reason ? { reason: truncateCloseReason(reason) } : {}),
    });
  }

  private closeAllMemberSockets(code: number, reason: string): void {
    const members = this.ctx.getWebSockets(MEMBER_TAG);
    for (const memberWs of members) {
      const connId = this.resolveMemberConnId(memberWs);
      if (connId) {
        this.setAttachment(memberWs, { role: "member", connId, closedByHost: true });
      }
      this.tryCloseSocket(memberWs, code, reason);
    }
  }

  private armPendingTimeout(entry: PendingHttpRequest): void {
    if (entry.timer !== null) {
      clearTimeout(entry.timer);
    }
    entry.timer = setTimeout(() => {
      this.handleHttpTimeout(entry.id);
    }, entry.timeoutMs);
  }

  private releaseBudget(entry: PendingHttpRequest): void {
    this.inflightRequestBytes -= entry.bytesReserved;
    entry.bytesReserved = 0;
  }

  private cleanupPendingEntry(entry: PendingHttpRequest): void {
    entry.settled = true;
    this.releaseBudget(entry);
    entry.cancelUpload?.();
    if (entry.timer !== null) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
    if (entry.signal && entry.onAbort) {
      entry.signal.removeEventListener("abort", entry.onAbort);
      entry.onAbort = undefined;
    }
    this.pendingHttp.delete(entry.id);
  }

  private handleHttpTimeout(id: string): void {
    const entry = this.pendingHttp.get(id);
    if (!entry || entry.settled) return;
    this.trySendFrame(entry.hostWs, { t: "hcancel", id });
    this.failPendingHttp(id, 504, "Team host timed out");
  }

  private handleHttpClientCancel(id: string): void {
    const entry = this.pendingHttp.get(id);
    if (!entry || entry.settled) return;
    const hadHeaders = entry.headersSent;
    const hostWs = entry.hostWs;
    const resolveResponse = entry.resolveResponse;
    this.cleanupPendingEntry(entry);
    this.trySendFrame(hostWs, { t: "hcancel", id });
    if (!hadHeaders) {
      resolveResponse(jsonResponse({ error: "Request cancelled" }, 499));
    }
  }

  private failPendingHttp(id: string, status: number, message: string): void {
    const entry = this.pendingHttp.get(id);
    if (!entry || entry.settled) return;
    const hadHeaders = entry.headersSent;
    const controller = entry.streamController;
    const resolveResponse = entry.resolveResponse;
    this.cleanupPendingEntry(entry);
    if (!hadHeaders) {
      resolveResponse(jsonResponse({ error: message }, status));
      return;
    }
    try {
      controller?.error(new Error(message));
    } catch {
      return;
    }
  }

  private failPendingHttpForHost(hostWs: WebSocket, status: number, message: string): void {
    const matchingIds: string[] = [];
    for (const [id, entry] of this.pendingHttp) {
      if (entry.hostWs === hostWs) {
        matchingIds.push(id);
      }
    }
    for (const id of matchingIds) {
      this.failPendingHttp(id, status, message);
    }
  }

  private failAllPendingHttp(status: number, message: string): void {
    const allIds = Array.from(this.pendingHttp.keys());
    for (const id of allIds) {
      this.failPendingHttp(id, status, message);
    }
  }
}
