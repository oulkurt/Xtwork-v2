export const RELAY_PROTOCOL_VERSION = 1;
export const RELAY_SERVICE_NAME = "xtwork-relay-worker";
export const MAX_INFLIGHT_REQUEST_BYTES = 24 * 1024 * 1024;
export const MAX_HTTP_REQUEST_BODY_BYTES = 24 * 1024 * 1024;
export const MAX_LEGACY_REQUEST_BODY_BYTES = 700 * 1024;
export const HTTP_CHUNK_BYTES = 48 * 1024;
export const DEFAULT_HTTP_TIMEOUT_MS = 30_000;
export const DEFAULT_RATE_LIMIT_PER_MINUTE = 240;
export const RATE_LIMIT_WINDOW_MS = 60_000;

export const WS_CLOSE_NORMAL = 1000;
export const WS_CLOSE_INTERNAL_ERROR = 1011;
export const WS_CLOSE_SERVICE_RESTART = 1012;
export const WS_CLOSE_UNAUTHORIZED = 4001;
export const WS_CLOSE_UNSUPPORTED_PROTOCOL = 4002;
export const WS_CLOSE_FORBIDDEN = 4003;
export const WS_CLOSE_NOT_FOUND = 4004;
export const WS_CLOSE_HOST_REPLACED = 4009;
export const WS_CLOSE_RATE_LIMITED = 4029;

const TOKEN_HASH_PATTERN = /^[0-9a-f]{64}$/i;
const BASE64_PATTERN = /^[A-Za-z0-9+/]*={0,2}$/;
const MAX_CHANNEL_CODE_LENGTH = 256;
const MAX_CLOSE_REASON_BYTES = 123;
const FORBIDDEN_HEADER_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export type RelayControlFrame =
  | { readonly t: "register"; readonly tokenHash: string; readonly name: string; readonly key?: string; readonly hostKey?: string; readonly capabilities?: ReadonlyArray<string>; readonly proto: number }
  | { readonly t: "registered"; readonly proto: number }
  | { readonly t: "error"; readonly code: string; readonly message: string }
  | { readonly t: "hreq"; readonly id: string; readonly method: string; readonly path: string; readonly headers: Record<string, string>; readonly b?: string; readonly streamed?: boolean }
  | { readonly t: "hreq_chunk"; readonly id: string; readonly b: string }
  | { readonly t: "hreq_end"; readonly id: string }
  | { readonly t: "hres"; readonly id: string; readonly status: number; readonly headers: Record<string, string> }
  | { readonly t: "hchunk"; readonly id: string; readonly b: string }
  | { readonly t: "hend"; readonly id: string }
  | { readonly t: "herr"; readonly id: string; readonly status?: number; readonly message: string }
  | { readonly t: "hcancel"; readonly id: string }
  | { readonly t: "wopen"; readonly id: string; readonly path: string; readonly headers?: Record<string, string> }
  | { readonly t: "wopened"; readonly id: string }
  | { readonly t: "wmsg"; readonly id: string; readonly s?: string; readonly b?: string }
  | { readonly t: "wclose"; readonly id: string; readonly code?: number; readonly reason?: string }
  | { readonly t: "werr"; readonly id: string; readonly status?: number; readonly message: string };

export interface ParsedRelayChannelPath {
  readonly code: string;
  readonly innerPath: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function isHttpStatus(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 100 && value <= 599;
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1;
}

function isWebSocketCode(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1000 && value <= 4999;
}

function parseStringRecord(value: unknown): Record<string, string> | null {
  if (!isRecord(value)) return null;
  const result: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (FORBIDDEN_HEADER_KEYS.has(key)) continue;
    if (typeof entry !== "string") return null;
    result[key] = entry;
  }
  return result;
}

function bytesToHex(bytes: Uint8Array): string {
  let output = "";
  for (let index = 0; index < bytes.length; index += 1) {
    output += (bytes[index] ?? 0).toString(16).padStart(2, "0");
  }
  return output;
}

export function relayRoomProof(code: string | null): string | null {
  return code && /^r2_[0-9a-f]{32}$/.test(code) ? code.slice(3) : null;
}

export function normalizeTokenHash(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!TOKEN_HASH_PATTERN.test(trimmed)) return null;
  return trimmed.toLowerCase();
}

export async function sha256Hex(text: string): Promise<string> {
  const input = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest("SHA-256", input);
  return bytesToHex(new Uint8Array(digest));
}

export async function timingSafeStringEqual(left: string, right: string): Promise<boolean> {
  const encoder = new TextEncoder();
  const [leftDigest, rightDigest] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(left)),
    crypto.subtle.digest("SHA-256", encoder.encode(right)),
  ]);
  const leftBytes = new Uint8Array(leftDigest);
  const rightBytes = new Uint8Array(rightDigest);
  let diff = 0;
  for (let index = 0; index < leftBytes.length; index += 1) {
    diff |= (leftBytes[index] ?? 0) ^ (rightBytes[index] ?? 0);
  }
  return diff === 0;
}

export function bytesToBase64(bytes: Uint8Array): string {
  if (bytes.byteLength === 0) return "";
  const chunkSize = 0x4000;
  const chunks: string[] = [];
  for (let offset = 0; offset < bytes.byteLength; offset += chunkSize) {
    const slice = bytes.subarray(offset, Math.min(offset + chunkSize, bytes.byteLength));
    chunks.push(String.fromCharCode(...slice));
  }
  return btoa(chunks.join(""));
}

export function base64ToBytes(encoded: string): Uint8Array | null {
  if (encoded.length === 0) return new Uint8Array(0);
  const cleaned = encoded.replace(/\s+/g, "");
  if (cleaned.length % 4 !== 0 || !BASE64_PATTERN.test(cleaned)) {
    return null;
  }
  try {
    const binary = atob(cleaned);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) {
      bytes[index] = binary.charCodeAt(index);
    }
    return bytes;
  } catch {
    return null;
  }
}

export function normalizeCloseCode(code: number | undefined, fallback: number = WS_CLOSE_NORMAL): number {
  if (code === undefined) return fallback;
  if (!Number.isInteger(code)) return fallback;
  if (
    code === 1000 ||
    (code >= 1001 && code <= 1003) ||
    (code >= 1007 && code <= 1014) ||
    (code >= 3000 && code <= 4999)
  ) {
    return code;
  }
  return fallback;
}

export function truncateCloseReason(reason: string): string {
  if (!reason) return "";
  const encoder = new TextEncoder();
  if (encoder.encode(reason).byteLength <= MAX_CLOSE_REASON_BYTES) {
    return reason;
  }
  let output = "";
  let byteCount = 0;
  for (const ch of reason) {
    const size = encoder.encode(ch).byteLength;
    if (byteCount + size > MAX_CLOSE_REASON_BYTES) break;
    output += ch;
    byteCount += size;
  }
  return output;
}

export function mapErrorStatusToCloseCode(status: number | undefined): number {
  if (status === 401 || status === 403) return WS_CLOSE_UNAUTHORIZED;
  if (status === 404) return WS_CLOSE_NOT_FOUND;
  if (status === 429) return WS_CLOSE_RATE_LIMITED;
  return WS_CLOSE_INTERNAL_ERROR;
}

export function parseRelayChannelPath(pathname: string): ParsedRelayChannelPath | null {
  if (!pathname.startsWith("/c/")) return null;
  const remainder = pathname.slice(3);
  if (remainder.length === 0) return null;
  const slashIndex = remainder.indexOf("/");
  const rawCode = slashIndex === -1 ? remainder : remainder.slice(0, slashIndex);
  if (rawCode.length === 0) return null;
  let code: string;
  try {
    code = decodeURIComponent(rawCode);
  } catch {
    return null;
  }
  if (code.length === 0 || code.length > MAX_CHANNEL_CODE_LENGTH) return null;
  const innerPath = slashIndex === -1 ? "/" : remainder.slice(slashIndex) || "/";
  return { code, innerPath };
}

export function parseRelayControlFrame(raw: unknown): RelayControlFrame | null {
  let value: unknown = raw;
  if (typeof raw === "string") {
    try {
      value = JSON.parse(raw);
    } catch {
      return null;
    }
  } else if (raw instanceof ArrayBuffer) {
    try {
      value = JSON.parse(new TextDecoder().decode(new Uint8Array(raw)));
    } catch {
      return null;
    }
  } else if (ArrayBuffer.isView(raw)) {
    try {
      value = JSON.parse(new TextDecoder().decode(new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength)));
    } catch {
      return null;
    }
  }

  if (!isRecord(value) || typeof value.t !== "string") {
    return null;
  }

  switch (value.t) {
    case "register": {
      const tokenHash = normalizeTokenHash(typeof value.tokenHash === "string" ? value.tokenHash : null);
      if (!tokenHash || typeof value.name !== "string" || !isPositiveInteger(value.proto)) {
        return null;
      }
      if (value.key !== undefined && typeof value.key !== "string") {
        return null;
      }
      if (value.hostKey !== undefined && typeof value.hostKey !== "string") return null;
      const capabilities = value.capabilities;
      if (capabilities !== undefined && (!Array.isArray(capabilities) || !capabilities.every(isNonEmptyString))) return null;
      return {
        t: "register",
        ...(capabilities !== undefined ? { capabilities } : {}),
        ...(value.hostKey !== undefined ? { hostKey: value.hostKey } : {}),
        tokenHash,
        name: value.name,
        ...(value.key !== undefined ? { key: value.key } : {}),
        proto: value.proto,
      };
    }
    case "registered": {
      if (!isPositiveInteger(value.proto)) return null;
      return { t: "registered", proto: value.proto };
    }
    case "error": {
      if (!isNonEmptyString(value.code) || typeof value.message !== "string") return null;
      return { t: "error", code: value.code, message: value.message };
    }
    case "hreq": {
      const headers = parseStringRecord(value.headers);
      if (
        !isNonEmptyString(value.id) ||
        !isNonEmptyString(value.method) ||
        typeof value.path !== "string" ||
        !headers
      ) {
        return null;
      }
      if (value.b !== undefined && typeof value.b !== "string") return null;
      if (value.streamed !== undefined && typeof value.streamed !== "boolean") return null;
      if (value.streamed && value.b !== undefined) return null;
      return {
        t: "hreq",
        ...(value.streamed !== undefined ? { streamed: value.streamed } : {}),
        id: value.id,
        method: value.method,
        path: value.path,
        headers,
        ...(value.b !== undefined ? { b: value.b } : {}),
      };
    }
    case "hres": {
      const headers = parseStringRecord(value.headers);
      if (!isNonEmptyString(value.id) || !isHttpStatus(value.status) || !headers) {
        return null;
      }
      return {
        t: "hres",
        id: value.id,
        status: value.status,
        headers,
      };
    }
    case "hreq_chunk":
    case "hchunk": {
      if (!isNonEmptyString(value.id) || typeof value.b !== "string") return null;
      return { t: value.t, id: value.id, b: value.b };
    }
    case "hreq_end":
    case "hend": {
      if (!isNonEmptyString(value.id)) return null;
      return { t: value.t, id: value.id };
    }
    case "herr": {
      if (!isNonEmptyString(value.id) || typeof value.message !== "string") return null;
      if (value.status !== undefined && !isHttpStatus(value.status)) return null;
      return {
        t: "herr",
        id: value.id,
        ...(value.status !== undefined ? { status: value.status } : {}),
        message: value.message,
      };
    }
    case "hcancel": {
      if (!isNonEmptyString(value.id)) return null;
      return { t: "hcancel", id: value.id };
    }
    case "wopen": {
      if (!isNonEmptyString(value.id) || typeof value.path !== "string") return null;
      let headers: Record<string, string> | undefined;
      if (value.headers !== undefined) {
        const parsedHeaders = parseStringRecord(value.headers);
        if (!parsedHeaders) return null;
        headers = parsedHeaders;
      }
      return {
        t: "wopen",
        id: value.id,
        path: value.path,
        ...(headers !== undefined ? { headers } : {}),
      };
    }
    case "wopened": {
      if (!isNonEmptyString(value.id)) return null;
      return { t: "wopened", id: value.id };
    }
    case "wmsg": {
      if (!isNonEmptyString(value.id)) return null;
      const hasString = value.s !== undefined;
      const hasBinary = value.b !== undefined;
      if (hasString === hasBinary) return null;
      if (hasString && typeof value.s !== "string") return null;
      if (hasBinary && typeof value.b !== "string") return null;
      return {
        t: "wmsg",
        id: value.id,
        ...(hasString ? { s: value.s as string } : { b: value.b as string }),
      };
    }
    case "wclose": {
      if (!isNonEmptyString(value.id)) return null;
      if (value.code !== undefined && !isWebSocketCode(value.code)) return null;
      if (value.reason !== undefined && typeof value.reason !== "string") return null;
      return {
        t: "wclose",
        id: value.id,
        ...(value.code !== undefined ? { code: value.code } : {}),
        ...(value.reason !== undefined ? { reason: value.reason } : {}),
      };
    }
    case "werr": {
      if (!isNonEmptyString(value.id) || typeof value.message !== "string") return null;
      if (value.status !== undefined && !isHttpStatus(value.status)) return null;
      return {
        t: "werr",
        id: value.id,
        ...(value.status !== undefined ? { status: value.status } : {}),
        message: value.message,
      };
    }
    default:
      return null;
  }
}
