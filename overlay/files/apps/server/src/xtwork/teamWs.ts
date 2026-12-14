// @effect-diagnostics nodeBuiltinImport:off globalTimers:off
import { createHash } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const DEFAULT_MAX_PAYLOAD_BYTES = 16 * 1024 * 1024;
const MAX_BUFFERED_WRITE_BYTES = 32 * 1024 * 1024;
const CLOSE_FORCE_DESTROY_MS = 500;

const OPCODE_CONTINUATION = 0x0;
const OPCODE_TEXT = 0x1;
const OPCODE_BINARY = 0x2;
const OPCODE_CLOSE = 0x8;
const OPCODE_PING = 0x9;
const OPCODE_PONG = 0xa;

export type TeamWsReadyState = "open" | "closing" | "closed";
export type TeamWsMessageHandler = (data: string | Buffer, isBinary: boolean) => void;
export type TeamWsCloseHandler = (code: number, reason: string) => void;
export type TeamWsPongHandler = () => void;

export interface TeamWsOptions {
  readonly maxPayloadBytes?: number | undefined;
}

export function encodeServerFrame(opcode: number, payload: Buffer): Buffer {
  const len = payload.length;
  let header: Buffer;
  if (len < 126) {
    header = Buffer.allocUnsafe(2);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = len;
  } else if (len <= 0xffff) {
    header = Buffer.allocUnsafe(4);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return len === 0 ? header : Buffer.concat([header, payload]);
}

function encodeClosePayload(code?: number, reason?: string): Buffer {
  if (code === undefined) return Buffer.alloc(0);
  const reasonBytes = reason ? Buffer.from(reason, "utf8").subarray(0, 123) : Buffer.alloc(0);
  const out = Buffer.allocUnsafe(2 + reasonBytes.length);
  out.writeUInt16BE(code, 0);
  if (reasonBytes.length > 0) {
    reasonBytes.copy(out, 2);
  }
  return out;
}

function decodeClosePayload(payload: Buffer): { readonly code: number; readonly reason: string } {
  if (payload.length < 2) {
    return { code: 1005, reason: "" };
  }
  const code = payload.readUInt16BE(0);
  const reason = payload.length > 2 ? payload.subarray(2).toString("utf8") : "";
  return { code, reason };
}

export function computeWebSocketAccept(secWebSocketKey: string): string {
  return createHash("sha1").update(`${secWebSocketKey}${WS_GUID}`).digest("base64");
}

export function rejectWsUpgrade(socket: Duplex, status: number, message: string): void {
  const statusText =
    status === 400
      ? "Bad Request"
      : status === 401
        ? "Unauthorized"
        : status === 403
          ? "Forbidden"
          : status === 404
            ? "Not Found"
            : status === 426
              ? "Upgrade Required"
              : "Error";
  const body = JSON.stringify({ error: message });
  const response = [
    `HTTP/1.1 ${status} ${statusText}`,
    "Content-Type: application/json; charset=utf-8",
    `Content-Length: ${Buffer.byteLength(body, "utf8")}`,
    "Connection: close",
    "",
    body,
  ].join("\r\n");
  try {
    socket.end(response);
  } catch {
    socket.destroy();
  }
}

export class TeamWsConnection {
  private readonly socket: Duplex;
  private readonly maxPayloadBytes: number;
  private readonly messageHandlers = new Set<TeamWsMessageHandler>();
  private readonly closeHandlers = new Set<TeamWsCloseHandler>();
  private readonly pongHandlers = new Set<TeamWsPongHandler>();
  private buffer: Buffer = Buffer.alloc(0);
  private bufferStorage: Buffer = Buffer.alloc(0);
  private fragOpcode: number | null = null;
  private fragChunks: Array<Buffer> = [];
  private fragLength = 0;
  private state: TeamWsReadyState = "open";
  private closeSent = false;
  private closeEmitted = false;
  private lastCloseCode = 1006;
  private lastCloseReason = "";
  private destroyTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(socket: Duplex, initialHead?: Buffer, options?: TeamWsOptions) {
    this.socket = socket;
    this.maxPayloadBytes = options?.maxPayloadBytes ?? DEFAULT_MAX_PAYLOAD_BYTES;

    this.socket.on("data", (chunk: Buffer | string) => {
      const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      this.handleChunk(buf);
    });
    this.socket.on("error", () => {
      this.finalizeClosed(1006, "");
    });
    this.socket.on("close", () => {
      this.finalizeClosed(this.lastCloseCode, this.lastCloseReason);
    });
    this.socket.on("end", () => {
      this.finalizeClosed(this.lastCloseCode, this.lastCloseReason);
    });

    if (initialHead && initialHead.length > 0) {
      this.handleChunk(initialHead);
    }
  }

  get readyState(): TeamWsReadyState {
    return this.state;
  }

  onMessage(handler: TeamWsMessageHandler): () => void {
    this.messageHandlers.add(handler);
    return () => {
      this.messageHandlers.delete(handler);
    };
  }

  onClose(handler: TeamWsCloseHandler): () => void {
    this.closeHandlers.add(handler);
    return () => {
      this.closeHandlers.delete(handler);
    };
  }

  onPong(handler: TeamWsPongHandler): () => void {
    this.pongHandlers.add(handler);
    return () => {
      this.pongHandlers.delete(handler);
    };
  }

  sendText(text: string): boolean {
    if (this.state !== "open") return false;
    return this.writeFrame(OPCODE_TEXT, Buffer.from(text, "utf8"));
  }

  sendBinary(data: Buffer | Uint8Array): boolean {
    if (this.state !== "open") return false;
    const payload = Buffer.isBuffer(data) ? data : Buffer.from(data.buffer, data.byteOffset, data.byteLength);
    return this.writeFrame(OPCODE_BINARY, payload);
  }

  ping(data?: Buffer | Uint8Array): boolean {
    if (this.state !== "open") return false;
    const payload =
      data === undefined
        ? Buffer.alloc(0)
        : Buffer.isBuffer(data)
          ? data.subarray(0, 125)
          : Buffer.from(data.buffer, data.byteOffset, Math.min(data.byteLength, 125));
    return this.writeFrame(OPCODE_PING, payload);
  }

  close(code = 1000, reason = ""): void {
    if (this.state === "closed") return;
    this.lastCloseCode = code;
    this.lastCloseReason = reason;
    this.state = "closing";
    if (!this.closeSent) {
      this.closeSent = true;
      this.writeFrame(OPCODE_CLOSE, encodeClosePayload(code, reason));
    }
    try {
      this.socket.end();
    } catch {}
    if (this.destroyTimer === null) {
      this.destroyTimer = setTimeout(() => {
        this.destroyTimer = null;
        try {
          this.socket.destroy();
        } catch {}
        this.finalizeClosed(code, reason);
      }, CLOSE_FORCE_DESTROY_MS);
      this.destroyTimer.unref();
    }
  }

  terminate(): void {
    if (this.destroyTimer !== null) {
      clearTimeout(this.destroyTimer);
      this.destroyTimer = null;
    }
    try {
      this.socket.destroy();
    } catch {}
    this.finalizeClosed(this.lastCloseCode, this.lastCloseReason);
  }

  private writeFrame(opcode: number, payload: Buffer): boolean {
    if (this.socket.destroyed || !this.socket.writable) return false;
    if (this.socket.writableLength + payload.length + 10 > MAX_BUFFERED_WRITE_BYTES) {
      this.lastCloseCode = 1013;
      this.lastCloseReason = "Client is not consuming messages";
      this.terminate();
      return false;
    }
    try {
      this.socket.write(encodeServerFrame(opcode, payload));
      return true;
    } catch {
      return false;
    }
  }

  private finalizeClosed(code: number, reason: string): void {
    if (this.destroyTimer !== null) {
      clearTimeout(this.destroyTimer);
      this.destroyTimer = null;
    }
    this.state = "closed";
    if (this.closeEmitted) return;
    this.closeEmitted = true;
    this.buffer = Buffer.alloc(0);
    this.bufferStorage = Buffer.alloc(0);
    this.fragChunks = [];
    this.fragLength = 0;
    this.fragOpcode = null;
    for (const handler of [...this.closeHandlers]) {
      try {
        handler(code, reason);
      } catch {}
    }
  }

  private handleChunk(chunk: Buffer): void {
    if (this.state !== "open") return;
    if (this.buffer.length === 0) {
      this.bufferStorage = chunk;
      this.buffer = chunk;
    } else {
      const length = this.buffer.length + chunk.length;
      let start = this.buffer.byteOffset - this.bufferStorage.byteOffset;
      if (start + length > this.bufferStorage.length) {
        if (length > this.bufferStorage.length) {
          const storage = Buffer.allocUnsafe(Math.max(length, this.bufferStorage.length * 2));
          this.buffer.copy(storage);
          this.bufferStorage = storage;
        } else {
          this.buffer.copy(this.bufferStorage);
        }
        start = 0;
      }
      this.bufferStorage.set(chunk, start + this.buffer.length);
      this.buffer = this.bufferStorage.subarray(start, start + length);
    }
    this.parseFrames();
    if (this.buffer.length === 0) {
      this.buffer = Buffer.alloc(0);
      this.bufferStorage = Buffer.alloc(0);
    }
  }

  private parseFrames(): void {
    while (this.buffer.length >= 2 && this.state === "open") {
      const b0 = this.buffer[0] ?? 0;
      const b1 = this.buffer[1] ?? 0;
      const fin = (b0 & 0x80) !== 0;
      const rsv = b0 & 0x70;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;
      let offset = 2;

      if (rsv !== 0) {
        this.close(1002, "Unsupported RSV bits");
        return;
      }

      if (payloadLen === 126) {
        if (this.buffer.length < 4) return;
        payloadLen = this.buffer.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (this.buffer.length < 10) return;
        const bigLen = this.buffer.readBigUInt64BE(2);
        if (bigLen > BigInt(this.maxPayloadBytes)) {
          this.close(1009, "Message too big");
          return;
        }
        payloadLen = Number(bigLen);
        offset = 10;
      }

      if (payloadLen > this.maxPayloadBytes) {
        this.close(1009, "Message too big");
        return;
      }

      const maskLen = masked ? 4 : 0;
      const totalFrameLen = offset + maskLen + payloadLen;
      if (this.buffer.length < totalFrameLen) return;

      const maskKey = masked ? this.buffer.subarray(offset, offset + 4) : null;
      const rawPayload = this.buffer.subarray(offset + maskLen, totalFrameLen);
      const payload = Buffer.allocUnsafe(payloadLen);
      rawPayload.copy(payload);
      if (maskKey) {
        for (let i = 0; i < payload.length; i += 1) {
          payload[i] = (payload[i] ?? 0) ^ (maskKey[i & 3] ?? 0);
        }
      }

      this.buffer = this.buffer.subarray(totalFrameLen);
      this.dispatchFrame(fin, opcode, payload);
    }
  }

  private dispatchFrame(fin: boolean, opcode: number, payload: Buffer): void {
    const isControl = (opcode & 0x8) !== 0;
    if (isControl) {
      if (!fin || payload.length > 125) {
        this.close(1002, "Invalid control frame");
        return;
      }
      if (opcode === OPCODE_PING) {
        this.writeFrame(OPCODE_PONG, payload);
        return;
      }
      if (opcode === OPCODE_PONG) {
        for (const handler of [...this.pongHandlers]) {
          try {
            handler();
          } catch {}
        }
        return;
      }
      if (opcode === OPCODE_CLOSE) {
        const { code, reason } = decodeClosePayload(payload);
        this.lastCloseCode = code;
        this.lastCloseReason = reason;
        if (!this.closeSent) {
          this.closeSent = true;
          this.writeFrame(OPCODE_CLOSE, encodeClosePayload(code === 1005 ? 1000 : code, reason));
        }
        this.state = "closing";
        try {
          this.socket.end();
        } catch {}
        this.finalizeClosed(code, reason);
        return;
      }
      this.close(1002, "Unsupported control opcode");
      return;
    }

    if (opcode === OPCODE_TEXT || opcode === OPCODE_BINARY) {
      if (this.fragOpcode !== null) {
        this.close(1002, "Unexpected data frame during fragmentation");
        return;
      }
      if (fin) {
        this.emitMessage(opcode, payload);
      } else {
        this.fragOpcode = opcode;
        this.fragChunks = [payload];
        this.fragLength = payload.length;
      }
      return;
    }

    if (opcode === OPCODE_CONTINUATION) {
      if (this.fragOpcode === null) {
        this.close(1002, "Unexpected continuation frame");
        return;
      }
      this.fragLength += payload.length;
      if (this.fragLength > this.maxPayloadBytes) {
        this.close(1009, "Fragmented message too big");
        return;
      }
      this.fragChunks.push(payload);
      if (fin) {
        const full = Buffer.concat(this.fragChunks, this.fragLength);
        const origOpcode = this.fragOpcode;
        this.fragOpcode = null;
        this.fragChunks = [];
        this.fragLength = 0;
        this.emitMessage(origOpcode, full);
      }
      return;
    }

    this.close(1002, "Unsupported opcode");
  }

  private emitMessage(opcode: number, payload: Buffer): void {
    const isBinary = opcode === OPCODE_BINARY;
    const data: string | Buffer = isBinary ? payload : payload.toString("utf8");
    for (const handler of [...this.messageHandlers]) {
      try {
        handler(data, isBinary);
      } catch {}
    }
  }
}

export function acceptTeamWsUpgrade(
  req: IncomingMessage,
  socket: Duplex,
  head?: Buffer,
  options?: TeamWsOptions,
): TeamWsConnection | null {
  const upgrade = String(req.headers.upgrade ?? "").toLowerCase();
  const key = req.headers["sec-websocket-key"];
  const version = String(req.headers["sec-websocket-version"] ?? "");
  if (upgrade !== "websocket" || typeof key !== "string" || key.trim().length === 0 || version !== "13") {
    rejectWsUpgrade(socket, 400, "Invalid WebSocket upgrade request");
    return null;
  }

  const accept = computeWebSocketAccept(key.trim());
  const response = [
    "HTTP/1.1 101 Switching Protocols",
    "Upgrade: websocket",
    "Connection: Upgrade",
    `Sec-WebSocket-Accept: ${accept}`,
    "",
    "",
  ].join("\r\n");

  const netSocket = socket as Duplex & { setNoDelay?: (noDelay?: boolean) => void };
  if (typeof netSocket.setNoDelay === "function") {
    netSocket.setNoDelay(true);
  }
  socket.write(response);
  return new TeamWsConnection(socket, head, options);
}
