// @effect-diagnostics nodeBuiltinImport:off globalDate:off globalTimers:off globalRandom:off
import { request as httpRequest, type ClientRequest } from "node:http";
import {
  isLegacyRelayCode,
  normalizeRelayServerUrl,
  TEAM_HEARTBEAT_INTERVAL_MS,
  TEAM_PROTOCOL_VERSION,
  TEAM_MAX_RELAY_BODY_BYTES,
  TEAM_RECONNECT_INITIAL_MS,
  TEAM_RECONNECT_MAX_MS,
  type RelayControlFrame,
  type TeamConnectionState,
  type TeamRelayStatus,
} from "../../../../packages/shared/src/xtworkTeam.ts";
import { sha256Hex } from "./teamStore.ts";

const MAX_CHUNK_BYTES = 48 * 1024;
const MAX_UPLOADS = 4;
const MAX_UPLOAD_BYTES = 32 * 1024 * 1024;
const UPLOAD_TIMEOUT_MS = 30_000;

function decodeRequestBytes(value: unknown): Buffer | null {
  if (typeof value !== "string" || value.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/u.test(value)) {
    return null;
  }
  const bytes = Buffer.from(value, "base64");
  return bytes.toString("base64") === value ? bytes : null;
}

const HOP_BY_HOP_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailers",
  "transfer-encoding",
  "upgrade",
  "host",
]);

export interface TeamWebSocketLike {
  readonly readyState: number;
  readonly bufferedAmount?: number;
  send(data: string | ArrayBuffer | Uint8Array): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: "open", listener: () => void): void;
  addEventListener(type: "message", listener: (event: { readonly data: unknown }) => void): void;
  addEventListener(
    type: "close",
    listener: (event: { readonly code: number; readonly reason: string }) => void,
  ): void;
  addEventListener(type: "error", listener: (event: unknown) => void): void;
}

export type TeamWebSocketConstructor = new (url: string) => TeamWebSocketLike;

export interface TeamRelayClientOptions {
  readonly relayServerUrl: string;
  readonly relayCode: string;
  readonly hostKey?: string;
  readonly relayToken?: string | null | undefined;
  readonly teamName: string;
  readonly localPort: number;
  readonly localHost?: string | undefined;
  readonly WebSocketCtor?: TeamWebSocketConstructor | undefined;
  readonly heartbeatIntervalMs?: number | undefined;
  readonly reconnectInitialMs?: number | undefined;
  readonly reconnectMaxMs?: number | undefined;
  readonly onStatusChange?: ((status: TeamRelayStatus) => void) | undefined;
}

function toWebSocketBase(httpBase: string): string {
  if (httpBase.startsWith("https://")) {
    return `wss://${httpBase.slice("https://".length)}`;
  }
  if (httpBase.startsWith("http://")) {
    return `ws://${httpBase.slice("http://".length)}`;
  }
  return httpBase;
}

function sanitizeWsCloseCode(code?: number): number | undefined {
  if (code === undefined) return undefined;
  if (code === 1000 || (code >= 3000 && code <= 4999)) {
    return code;
  }
  return undefined;
}

function isValidLocalPath(path: string): boolean {
  return path.startsWith("/") && !path.startsWith("//");
}

async function decodeWsDataToTextOrBase64(
  data: unknown,
): Promise<{ readonly s?: string; readonly b?: string } | null> {
  if (typeof data === "string") {
    return { s: data };
  }
  if (Buffer.isBuffer(data)) {
    return { b: data.toString("base64") };
  }
  if (data instanceof ArrayBuffer) {
    return { b: Buffer.from(data).toString("base64") };
  }
  if (ArrayBuffer.isView(data)) {
    return {
      b: Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString("base64"),
    };
  }
  if (typeof Blob !== "undefined" && data instanceof Blob) {
    const ab = await data.arrayBuffer();
    return { b: Buffer.from(ab).toString("base64") };
  }
  return null;
}

export class TeamRelayClient {
  private readonly normalizedServerUrl: string;
  private readonly relayCode: string;
  private readonly hostKey: string | undefined;
  private readonly tokenHash: string;
  private readonly relayToken: string | null;
  private readonly teamName: string;
  private readonly localPort: number;
  private readonly localHost: string;
  private readonly WebSocketCtor: TeamWebSocketConstructor;
  private readonly heartbeatIntervalMs: number;
  private readonly reconnectInitialMs: number;
  private readonly reconnectMaxMs: number;
  private readonly onStatusChange: ((status: TeamRelayStatus) => void) | undefined;

  private ws: TeamWebSocketLike | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempt = 0;
  private stopped = true;
  private state: TeamConnectionState = "idle";
  private lastError: string | null = null;
  private connectedAt: string | null = null;

  private readonly pendingHttp = new Map<string, ClientRequest>();
  private readonly uploads = new Map<string, {
    frame: Extract<RelayControlFrame, { t: "hreq" }>;
    chunks: Buffer[];
    size: number;
    timer: ReturnType<typeof setTimeout>;
  }>();
  private uploadBytes = 0;
  private readonly bridgedSockets = new Map<string, TeamWebSocketLike>();
  private readonly remoteClosedBridges = new Set<string>();

  constructor(options: TeamRelayClientOptions) {
    const normalized = normalizeRelayServerUrl(options.relayServerUrl);
    if (!normalized) {
      throw new Error("Invalid relay server URL");
    }
    this.normalizedServerUrl = normalized;
    this.relayCode = options.relayCode.trim();
    this.hostKey = options.hostKey;
    this.tokenHash = sha256Hex(this.relayCode);
    this.relayToken = options.relayToken?.trim() || null;
    this.teamName = options.teamName;
    this.localPort = options.localPort;
    this.localHost = options.localHost ?? "127.0.0.1";
    this.WebSocketCtor =
      options.WebSocketCtor ?? (globalThis.WebSocket as unknown as TeamWebSocketConstructor);
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? TEAM_HEARTBEAT_INTERVAL_MS;
    this.reconnectInitialMs = options.reconnectInitialMs ?? TEAM_RECONNECT_INITIAL_MS;
    this.reconnectMaxMs = options.reconnectMaxMs ?? TEAM_RECONNECT_MAX_MS;
    this.onStatusChange = options.onStatusChange;
  }

  getPublicUrl(): string {
    return `${this.normalizedServerUrl}/c/${this.relayCode}`;
  }

  getStatus(): TeamRelayStatus {
    return {
      enabled: !this.stopped,
      serverUrl: this.normalizedServerUrl,
      publicUrl: this.relayCode ? this.getPublicUrl() : null,
      state: this.state,
      lastError: this.lastError,
      connectedAt: this.connectedAt,
      hasToken: this.relayToken !== null,
      legacyRelayCode: isLegacyRelayCode(this.relayCode),
    };
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.reconnectAttempt = 0;
    this.connectOnce();
  }

  stop(): void {
    this.stopped = true;
    this.clearTimers();
    this.cleanupPendingStreams();
    const current = this.ws;
    this.ws = null;
    if (current) {
      try {
        current.close(1000, "Relay client stopped");
      } catch {}
    }
    this.setState("idle", null);
  }

  private setState(nextState: TeamConnectionState, nextError: string | null): void {
    this.state = nextState;
    this.lastError = nextError;
    if (nextState !== "connected") {
      this.connectedAt = null;
    }
    if (this.onStatusChange) {
      try {
        this.onStatusChange(this.getStatus());
      } catch {}
    }
  }

  private clearTimers(): void {
    if (this.heartbeatTimer !== null) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private cleanupPendingStreams(): void {
    for (const req of this.pendingHttp.values()) {
      try {
        req.destroy();
      } catch {}
    }
    this.pendingHttp.clear();
    for (const id of this.uploads.keys()) this.clearUpload(id);

    for (const [id, localWs] of this.bridgedSockets.entries()) {
      this.remoteClosedBridges.add(id);
      try {
        localWs.close(1001, "Relay disconnected");
      } catch {}
    }
    this.bridgedSockets.clear();
    this.remoteClosedBridges.clear();
  }

  private sendFrame(frame: RelayControlFrame): void {
    if (!this.ws || this.ws.readyState !== 1) return;
    try {
      this.ws.send(JSON.stringify(frame));
    } catch {}
  }

  private connectOnce(): void {
    if (this.stopped) return;
    this.clearTimers();
    this.setState("connecting", this.lastError);

    const wsBase = toWebSocketBase(this.normalizedServerUrl);
    const route = isLegacyRelayCode(this.relayCode) ? this.tokenHash : this.relayCode;
    const agentUrl = `${wsBase}/agent?th=${encodeURIComponent(route)}`;

    let socket: TeamWebSocketLike;
    try {
      socket = new this.WebSocketCtor(agentUrl);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.setState("offline", msg);
      this.scheduleReconnect();
      return;
    }

    this.ws = socket;

    socket.addEventListener("open", () => {
      if (this.ws !== socket || this.stopped) return;
      this.sendFrame({
        t: "register",
        tokenHash: this.tokenHash,
        name: this.teamName,
        ...(this.hostKey ? { hostKey: this.hostKey } : {}),
        ...(this.relayToken !== null ? { key: this.relayToken } : {}),
        proto: TEAM_PROTOCOL_VERSION,
        capabilities: ["hreq_stream"],
      });
      this.heartbeatTimer = setInterval(() => {
        if (this.ws === socket && socket.readyState === 1) {
          try {
            socket.send("ping");
          } catch {}
        }
      }, this.heartbeatIntervalMs);
      this.heartbeatTimer.unref();
    });

    socket.addEventListener("message", (event) => {
      if (this.ws !== socket || this.stopped) return;
      void this.handleRelayMessage(event.data);
    });

    socket.addEventListener("error", () => {
      if (this.ws !== socket) return;
      if (this.state !== "error") {
        this.lastError = "Relay WebSocket error";
      }
    });

    socket.addEventListener("close", (event) => {
      if (this.ws !== socket) return;
      this.ws = null;
      this.clearTimers();
      this.cleanupPendingStreams();

      if (this.stopped) return;

      if (event.code === 4001 || event.code === 4002 || event.code === 4003 || event.code === 4009) {
        this.stopped = true;
        const fallbackReason =
          event.code === 4009
            ? "Relay connection replaced (4009)"
            : `Relay rejected connection (${event.code})`;
        this.setState("error", event.reason || this.lastError || fallbackReason);
        return;
      }

      this.setState("offline", event.reason || `Relay closed (${event.code})`);
      this.scheduleReconnect();
    });
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer !== null) return;
    const exp = Math.min(this.reconnectMaxMs, this.reconnectInitialMs * 2 ** this.reconnectAttempt);
    this.reconnectAttempt = Math.min(this.reconnectAttempt + 1, 16);
    const delay = Math.max(50, Math.round(exp * (0.75 + Math.random() * 0.5)));
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connectOnce();
    }, delay);
    this.reconnectTimer.unref();
  }

  private async handleRelayMessage(raw: unknown): Promise<void> {
    let text: string;
    if (typeof raw === "string") {
      text = raw;
    } else if (Buffer.isBuffer(raw)) {
      text = raw.toString("utf8");
    } else if (raw instanceof ArrayBuffer) {
      text = Buffer.from(raw).toString("utf8");
    } else if (ArrayBuffer.isView(raw)) {
      text = Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength).toString("utf8");
    } else if (typeof Blob !== "undefined" && raw instanceof Blob) {
      text = await raw.text();
    } else {
      return;
    }

    if (text === "pong" || text === "ping") {
      if (text === "ping" && this.ws?.readyState === 1) {
        this.ws.send("pong");
      }
      return;
    }

    let frame: RelayControlFrame;
    try {
      frame = JSON.parse(text) as RelayControlFrame;
    } catch {
      return;
    }

    if (!frame || typeof frame !== "object") return;
    switch (frame.t) {
      case "registered":
        this.reconnectAttempt = 0;
        this.connectedAt = new Date().toISOString();
        this.setState("connected", null);
        return;
      case "error":
        this.setState("error", frame.message || frame.code);
        return;
      case "hreq":
      case "hreq_chunk":
      case "hreq_end": {
        if (typeof frame.id !== "string" || !frame.id) {
          this.rejectUpload("", 400, "Invalid request id");
          return;
        }
        try {
          this.receiveRequest(frame);
        } catch {
          this.rejectUpload(frame.id, 400, "Invalid HTTP request");
        }
        return;
      }
      case "hcancel":
        this.handleHttpCancel(frame.id);
        return;
      case "wopen":
        this.handleWsBridgeOpen(frame);
        return;
      case "wmsg":
        this.handleWsBridgeMessage(frame);
        return;
      case "wclose":
        this.handleWsBridgeClose(frame);
        return;
      default:
        return;
    }
  }

  private clearUpload(id: string): void {
    const upload = this.uploads.get(id);
    if (!upload) return;
    clearTimeout(upload.timer);
    this.uploadBytes -= upload.size;
    this.uploads.delete(id);
  }

  private rejectUpload(id: string, status: number, message: string): void {
    this.clearUpload(id);
    this.sendFrame({ t: "herr", id, status, message });
  }

  private receiveRequest(frame: Extract<RelayControlFrame, { t: "hreq" | "hreq_chunk" | "hreq_end" }>): void {
    const { id } = frame;
    const upload = this.uploads.get(id);
    if (frame.t === "hreq") {
      if (
        upload || this.pendingHttp.has(id) ||
        typeof frame.method !== "string" || !/^[A-Z]+$/u.test(frame.method) ||
        typeof frame.path !== "string" || !isValidLocalPath(frame.path) ||
        !frame.headers || typeof frame.headers !== "object" || Array.isArray(frame.headers) ||
        Object.values(frame.headers).some((value) => typeof value !== "string") ||
        (frame.streamed !== undefined && typeof frame.streamed !== "boolean") ||
        (frame.streamed && frame.b !== undefined)
      ) return this.rejectUpload(id, 400, "Invalid request frame");
      if (frame.streamed) {
        if (this.uploads.size >= MAX_UPLOADS) return this.rejectUpload(id, 429, "Too many uploads");
        const timer = setTimeout(() => this.rejectUpload(id, 408, "Upload timed out"), UPLOAD_TIMEOUT_MS);
        timer.unref();
        this.uploads.set(id, { frame, chunks: [], size: 0, timer });
        return;
      }
      const body = frame.b === undefined ? null : decodeRequestBytes(frame.b);
      if (frame.b !== undefined && !body) return this.rejectUpload(id, 400, "Invalid request body");
      if (body && body.length > TEAM_MAX_RELAY_BODY_BYTES) return this.rejectUpload(id, 413, "Request too large");
      return this.handleHttpProxyRequest(frame, body);
    }
    if (!upload) return this.rejectUpload(id, 400, "Unknown upload");
    if (frame.t === "hreq_end") {
      if ("b" in frame) return this.rejectUpload(id, 400, "Unexpected upload body");
      this.clearUpload(id);
      return this.handleHttpProxyRequest(upload.frame, Buffer.concat(upload.chunks, upload.size));
    }
    const chunk = decodeRequestBytes(frame.b);
    if (!chunk?.length) return this.rejectUpload(id, 400, "Invalid request chunk");
    if (chunk.length > MAX_CHUNK_BYTES || upload.size + chunk.length > TEAM_MAX_RELAY_BODY_BYTES) {
      return this.rejectUpload(id, 413, "Request too large");
    }
    if (this.uploadBytes + chunk.length > MAX_UPLOAD_BYTES) {
      return this.rejectUpload(id, 429, "Upload buffer full");
    }
    this.uploadBytes += chunk.length;
    for (let offset = 0; offset < chunk.length;) {
      const position = upload.size % MAX_CHUNK_BYTES;
      if (position === 0) upload.chunks.push(Buffer.allocUnsafe(MAX_CHUNK_BYTES));
      const written = chunk.copy(upload.chunks.at(-1)!, position, offset);
      offset += written;
      upload.size += written;
    }
  }

  private handleHttpCancel(id: string): void {
    this.clearUpload(id);
    const req = this.pendingHttp.get(id);
    if (req) {
      this.pendingHttp.delete(id);
      try {
        req.destroy();
      } catch {}
    }
  }

  private handleHttpProxyRequest(
    frame: Extract<RelayControlFrame, { readonly t: "hreq" }>,
    bodyBuffer: Buffer | null,
  ): void {
    const forwardHeaders: Record<string, string> = {};
    for (const [key, value] of Object.entries(frame.headers ?? {})) {
      const lower = key.toLowerCase();
      if (HOP_BY_HOP_HEADERS.has(lower)) continue;
      forwardHeaders[lower] = value;
    }

    delete forwardHeaders["content-length"];
    if (bodyBuffer !== null) {
      forwardHeaders["content-length"] = String(bodyBuffer.length);
    }

    const finish = (error?: unknown) => {
      if (this.pendingHttp.get(frame.id) !== req) return;
      this.pendingHttp.delete(frame.id);
      if (error) {
        this.sendFrame({ t: "herr", id: frame.id, status: 502, message: error instanceof Error ? error.message : String(error) });
      } else {
        this.sendFrame({ t: "hend", id: frame.id });
      }
    };
    const req = httpRequest(
      {
        host: this.localHost,
        port: this.localPort,
        method: frame.method || "GET",
        path: frame.path,
        headers: forwardHeaders,
      },
      async (res) => {
        if (this.pendingHttp.get(frame.id) !== req) {
          res.resume();
          return;
        }
        const respHeaders: Record<string, string> = {};
        for (const [key, val] of Object.entries(res.headers)) {
          const lower = key.toLowerCase();
          if (HOP_BY_HOP_HEADERS.has(lower) || val === undefined) continue;
          respHeaders[lower] = Array.isArray(val) ? val.join(", ") : val;
        }
        this.sendFrame({
          t: "hres",
          id: frame.id,
          status: res.statusCode ?? 200,
          headers: respHeaders,
        });

        try {
          for await (const chunk of res) {
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            for (let offset = 0; offset < buf.length; offset += MAX_CHUNK_BYTES) {
              while (this.pendingHttp.get(frame.id) === req && (this.ws?.bufferedAmount ?? 0) > 512 * 1024) {
                await new Promise((resolve) => setTimeout(resolve, 8));
              }
              if (this.pendingHttp.get(frame.id) !== req) return;
              const slice = buf.subarray(offset, offset + MAX_CHUNK_BYTES);
              this.sendFrame({ t: "hchunk", id: frame.id, b: slice.toString("base64") });
            }
          }
          finish();
        } catch (error) {
          finish(error);
        }
      },
    );
    this.pendingHttp.set(frame.id, req);
    req.on("error", finish);
    req.end(bodyBuffer);
  }

  private handleWsBridgeOpen(
    frame: Extract<RelayControlFrame, { readonly t: "wopen" }>,
  ): void {
    if (!isValidLocalPath(frame.path)) {
      this.sendFrame({
        t: "werr",
        id: frame.id,
        status: 400,
        message: "Invalid WebSocket path",
      });
      return;
    }

    const localUrl = `ws://${this.localHost}:${this.localPort}${frame.path}`;
    let localWs: TeamWebSocketLike;
    try {
      localWs = new this.WebSocketCtor(localUrl);
    } catch (err) {
      this.sendFrame({
        t: "werr",
        id: frame.id,
        status: 502,
        message: err instanceof Error ? err.message : String(err),
      });
      return;
    }

    let opened = false;
    this.bridgedSockets.set(frame.id, localWs);

    localWs.addEventListener("open", () => {
      opened = true;
      if (this.bridgedSockets.get(frame.id) !== localWs) return;
      this.sendFrame({ t: "wopened", id: frame.id });
    });

    localWs.addEventListener("message", (event) => {
      if (this.bridgedSockets.get(frame.id) !== localWs) return;
      void decodeWsDataToTextOrBase64(event.data).then((payload) => {
        if (!payload || this.bridgedSockets.get(frame.id) !== localWs) return;
        this.sendFrame({
          t: "wmsg",
          id: frame.id,
          ...payload,
        });
      });
    });

    localWs.addEventListener("error", () => {
      if (!opened && this.bridgedSockets.get(frame.id) === localWs) {
        this.bridgedSockets.delete(frame.id);
        this.sendFrame({
          t: "werr",
          id: frame.id,
          status: 502,
          message: "Failed to connect to local team host WebSocket",
        });
      }
    });

    localWs.addEventListener("close", (event) => {
      if (this.bridgedSockets.get(frame.id) === localWs) {
        this.bridgedSockets.delete(frame.id);
      }
      if (this.remoteClosedBridges.delete(frame.id)) {
        return;
      }
      if (opened) {
        this.sendFrame({
          t: "wclose",
          id: frame.id,
          code: event.code,
          reason: event.reason,
        });
      }
    });
  }

  private handleWsBridgeMessage(
    frame: Extract<RelayControlFrame, { readonly t: "wmsg" }>,
  ): void {
    const localWs = this.bridgedSockets.get(frame.id);
    if (!localWs || localWs.readyState !== 1) return;
    if (frame.s !== undefined) {
      localWs.send(frame.s);
    } else if (frame.b !== undefined) {
      localWs.send(Buffer.from(frame.b, "base64"));
    }
  }

  private handleWsBridgeClose(
    frame: Extract<RelayControlFrame, { readonly t: "wclose" }>,
  ): void {
    const localWs = this.bridgedSockets.get(frame.id);
    if (!localWs) return;
    this.bridgedSockets.delete(frame.id);
    this.remoteClosedBridges.add(frame.id);
    const safeCode = sanitizeWsCloseCode(frame.code);
    try {
      if (safeCode !== undefined) {
        localWs.close(safeCode, frame.reason ?? "");
      } else {
        localWs.close();
      }
    } catch {}
  }
}
