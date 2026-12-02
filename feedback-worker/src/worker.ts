import { FeedbackCoordinator } from "./coordinator.ts";
import {
  GithubApiError,
  computeSignoffSignature,
  createFeedbackIssueOnGithub,
  createIssueCommentOnGithub,
  fetchIssueDetailFromGithub,
  formatReplyComment,
  formatSignoffComment,
  hasGithubAuth,
  readKvSignoff,
  resolveRepositoryConfig,
  syncBoardFromGithub,
  writeKvSignoff,
} from "./github.ts";
import {
  CoordinatorUnavailableError,
  enforceRateLimit,
  extractClientIp,
  rateLimitHeaders,
} from "./rateLimit.ts";

export { FeedbackCoordinator };
import {
  ALLOWED_IMAGE_MIME_TYPES,
  DEFAULT_BOARD_CACHE_TTL_SECONDS,
  DIAGNOSTIC_RETENTION_DAYS,
  FEEDBACK_CATEGORIES,
  MAX_DIAGNOSTIC_BUNDLE_BYTES,
  MAX_FEEDBACK_BODY_LENGTH,
  MAX_FEEDBACK_IMAGE_BYTES,
  MAX_FEEDBACK_IMAGES,
  MAX_FEEDBACK_TITLE_LENGTH,
  type AllowedImageMimeType,
  type CachedBoardPayload,
  type Env,
  type FeedbackBoardSnapshot,
  type FeedbackCategory,
  type FeedbackIssueMetadata,
  type FeedbackItem,
  type FeedbackReply,
  type FeedbackSignoff,
  type InternalFeedbackRecord,
} from "./types.ts";

const MEDIA_KEY_PATTERN = /^[a-zA-Z0-9_-]{8,64}\.(png|jpg|jpeg|webp|gif)$/;
const DIAGNOSTIC_ID_PATTERN = /^[a-zA-Z0-9_-]{8,64}$/;
const DATA_URL_PATTERN = /^data:([a-zA-Z0-9.+/-]+);base64,([A-Za-z0-9+/=\s]+)$/;
const SIGNATURE_HEADER_PATTERN = /^sha256=([0-9a-f]{64})$/i;
const XTWORK_MARKER_COMMENT_PATTERN = /<!--\s*xtwork-[\s\S]*?-->/gi;
const MAX_AUTHOR_NAME_LENGTH = 64;
const MAX_META_FIELD_LENGTH = 64;

export function stripXtworkMarkers(value: string): string {
  let current = value;
  for (;;) {
    const next = current.replace(XTWORK_MARKER_COMMENT_PATTERN, "");
    if (next === current) return next;
    current = next;
  }
}

const EXTENSION_MIME_MAP: Readonly<Record<string, string>> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
};

function bytesToHex(bytes: Uint8Array): string {
  let output = "";
  for (let index = 0; index < bytes.length; index += 1) {
    output += (bytes[index] ?? 0).toString(16).padStart(2, "0");
  }
  return output;
}

function hexToBytes(hex: string): Uint8Array | null {
  if (hex.length % 2 !== 0) return null;
  const output = new Uint8Array(hex.length / 2);
  for (let index = 0; index < output.length; index += 1) {
    const byte = Number.parseInt(hex.slice(index * 2, index * 2 + 2), 16);
    if (!Number.isFinite(byte)) return null;
    output[index] = byte;
  }
  return output;
}

function randomHex(byteLength: number): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return bytesToHex(bytes);
}

function constantTimeEqual(left: Uint8Array, right: Uint8Array): boolean {
  if (left.length !== right.length) return false;
  let diff = 0;
  for (let index = 0; index < left.length; index += 1) {
    diff |= (left[index] ?? 0) ^ (right[index] ?? 0);
  }
  return diff === 0;
}

export async function hashInstallId(installId: string, salt: string): Promise<string> {
  const input = new TextEncoder().encode(`${salt}:${installId}`);
  const digest = await crypto.subtle.digest("SHA-256", input);
  return bytesToHex(new Uint8Array(digest)).slice(0, 24);
}

async function resolveCallerInstallIdHash(
  request: Request,
  env: Env,
): Promise<string | undefined> {
  const raw = request.headers.get("X-Xtwork-Install-Id")?.trim();
  if (!raw) return undefined;
  return hashInstallId(raw, env.INSTALL_ID_SALT ?? "");
}

export async function verifyGithubWebhookSignature(
  secret: string,
  payload: ArrayBuffer,
  signatureHeader: string | null,
): Promise<boolean> {
  if (!signatureHeader) return false;
  const match = SIGNATURE_HEADER_PATTERN.exec(signatureHeader.trim());
  if (!match?.[1]) return false;
  const expectedBytes = hexToBytes(match[1].toLowerCase());
  if (!expectedBytes) return false;
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const actualBuffer = await crypto.subtle.sign("HMAC", key, payload);
  return constantTimeEqual(new Uint8Array(actualBuffer), expectedBytes);
}

function buildCorsHeaders(request: Request, env: Env): Record<string, string> {
  const headers: Record<string, string> = {
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, X-Xtwork-Install-Id, X-Hub-Signature-256",
    "Access-Control-Max-Age": "86400",
  };
  const configured = env.ALLOWED_ORIGINS?.trim();
  if (!configured) {
    headers["Access-Control-Allow-Origin"] = "*";
    return headers;
  }
  const origins = configured
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
  if (origins.includes("*")) {
    headers["Access-Control-Allow-Origin"] = "*";
    return headers;
  }
  const requestOrigin = request.headers.get("Origin")?.trim();
  if (requestOrigin && origins.includes(requestOrigin)) {
    headers["Access-Control-Allow-Origin"] = requestOrigin;
    headers.Vary = "Origin";
  }
  return headers;
}

function jsonResponse(
  body: unknown,
  status: number,
  corsHeaders: Record<string, string>,
  extraHeaders: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "X-Content-Type-Options": "nosniff",
      ...corsHeaders,
      ...extraHeaders,
    },
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isFeedbackCategory(value: unknown): value is FeedbackCategory {
  return typeof value === "string" && (FEEDBACK_CATEGORIES as ReadonlyArray<string>).includes(value);
}

function isAllowedImageMimeType(value: string): value is AllowedImageMimeType {
  return Object.prototype.hasOwnProperty.call(ALLOWED_IMAGE_MIME_TYPES, value);
}

function decodeBase64Strict(
  rawBase64: string,
  maxBytes: number,
): { readonly ok: true; readonly bytes: Uint8Array } | { readonly ok: false; readonly status: 400 | 413; readonly error: string } {
  const cleaned = rawBase64.replace(/\s+/g, "");
  if (cleaned.length === 0 || cleaned.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(cleaned)) {
    return { ok: false, status: 400, error: "Invalid base64 payload" };
  }
  const padding = cleaned.endsWith("==") ? 2 : cleaned.endsWith("=") ? 1 : 0;
  const estimatedBytes = Math.floor((cleaned.length * 3) / 4) - padding;
  if (estimatedBytes > maxBytes) {
    return { ok: false, status: 413, error: "Payload exceeds maximum allowed size" };
  }
  try {
    const binary = atob(cleaned);
    if (binary.length > maxBytes) {
      return { ok: false, status: 413, error: "Payload exceeds maximum allowed size" };
    }
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) {
      bytes[index] = binary.charCodeAt(index);
    }
    return { ok: true, bytes };
  } catch {
    return { ok: false, status: 400, error: "Invalid base64 payload" };
  }
}

function isGzipBytes(bytes: Uint8Array): boolean {
  return bytes.byteLength >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;
}

function boardCacheKey(repository: string): string {
  return `board:v1:${repository}`;
}

async function tryKvWrite(
  kv: KVNamespace,
  key: string,
  value: string,
  options?: KVNamespacePutOptions,
): Promise<boolean> {
  try {
    if (options) {
      await kv.put(key, value, options);
    } else {
      await kv.put(key, value);
    }
    return true;
  } catch {
    return false;
  }
}

async function tryKvDelete(kv: KVNamespace, key: string): Promise<boolean> {
  try {
    await kv.delete(key);
    return true;
  } catch {
    return false;
  }
}

async function tryWriteKvSignoff(kv: KVNamespace, signoff: FeedbackSignoff): Promise<boolean> {
  try {
    await writeKvSignoff(kv, signoff);
    return true;
  } catch {
    return false;
  }
}

function resolveBoardCacheTtl(env: Env): number {
  const parsed = Number.parseInt(env.BOARD_CACHE_TTL_SECONDS ?? "", 10);
  if (Number.isFinite(parsed) && parsed > 0) {
    return Math.max(60, parsed);
  }
  return DEFAULT_BOARD_CACHE_TTL_SECONDS;
}

function personalizeRecord(
  record: InternalFeedbackRecord,
  callerInstallIdHash: string | undefined,
): FeedbackItem {
  const isMine = Boolean(
    callerInstallIdHash &&
      record.ownerInstallIdHash &&
      record.ownerInstallIdHash === callerInstallIdHash,
  );
  return {
    ...record.item,
    author: {
      ...record.item.author,
      isCurrentUser: isMine,
    },
    isMine,
  };
}

function parsePositiveIssueNumber(raw: string): number | null {
  if (!/^\d+$/.test(raw)) return null;
  const parsed = Number.parseInt(raw, 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

function readOptionalShortString(value: unknown, maxLength: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = stripXtworkMarkers(value).trim();
  if (!trimmed) return undefined;
  return trimmed.slice(0, maxLength);
}

async function parseJsonRequestBody(
  request: Request,
): Promise<{ readonly ok: true; readonly data: Record<string, unknown> } | { readonly ok: false }> {
  try {
    const parsed: unknown = await request.json();
    if (!isRecord(parsed)) return { ok: false };
    return { ok: true, data: parsed };
  } catch {
    return { ok: false };
  }
}

async function handleGetBoard(
  request: Request,
  env: Env,
  url: URL,
  corsHeaders: Record<string, string>,
): Promise<Response> {
  const { repository } = resolveRepositoryConfig(env);
  const callerInstallIdHash = await resolveCallerInstallIdHash(request, env);
  const cacheKey = boardCacheKey(repository);
  const wantsRefresh = url.searchParams.get("refresh") === "1";

  let rateHeaders: Record<string, string> = {};
  if (wantsRefresh) {
    const ip = extractClientIp(request);
    const decision = await enforceRateLimit(env, "refresh", ip, callerInstallIdHash);
    rateHeaders = rateLimitHeaders(decision);
    if (!decision.allowed) {
      return jsonResponse(
        { error: "Rate limit exceeded", retryAfterSeconds: decision.retryAfterSeconds },
        429,
        corsHeaders,
        rateHeaders,
      );
    }
  }

  let cachedPayload: CachedBoardPayload | null = null;
  if (!wantsRefresh) {
    let cachedRaw: string | null = null;
    try {
      cachedRaw = await env.FEEDBACK_KV.get(cacheKey);
    } catch {
      cachedRaw = null;
    }
    if (cachedRaw) {
      try {
        cachedPayload = JSON.parse(cachedRaw) as CachedBoardPayload;
      } catch {
        cachedPayload = null;
      }
    }
  }

  if (!cachedPayload) {
    cachedPayload = await syncBoardFromGithub(env);
    await tryKvWrite(env.FEEDBACK_KV, cacheKey, JSON.stringify(cachedPayload), {
      expirationTtl: resolveBoardCacheTtl(env),
    });
  }

  const snapshot: FeedbackBoardSnapshot = {
    source: "remote",
    endpointUrl: cachedPayload.endpointUrl,
    repository: cachedPayload.repository,
    items: cachedPayload.records.map((record) => personalizeRecord(record, callerInstallIdHash)),
    counts: cachedPayload.counts,
    contributors: cachedPayload.contributors,
    changelog: cachedPayload.changelog,
    syncedAt: cachedPayload.syncedAt,
  };

  return jsonResponse(snapshot, 200, corsHeaders, rateHeaders);
}

async function handleGetIssueDetail(
  request: Request,
  env: Env,
  issueNumber: number,
  corsHeaders: Record<string, string>,
): Promise<Response> {
  const callerInstallIdHash = await resolveCallerInstallIdHash(request, env);
  const record = await fetchIssueDetailFromGithub(env, issueNumber);
  if (!record) {
    return jsonResponse({ error: "Feedback item not found" }, 404, corsHeaders);
  }
  return jsonResponse(
    { item: personalizeRecord(record, callerInstallIdHash) },
    200,
    corsHeaders,
  );
}

type DecodedUploadImage = {
  readonly mimeType: AllowedImageMimeType;
  readonly extension: string;
  readonly bytes: Uint8Array;
};

function validateUploadedImages(
  rawImages: unknown,
):
  | { readonly ok: true; readonly images: ReadonlyArray<DecodedUploadImage> }
  | { readonly ok: false; readonly status: 400 | 413; readonly error: string } {
  if (rawImages === undefined || rawImages === null) {
    return { ok: true, images: [] };
  }
  if (!Array.isArray(rawImages)) {
    return { ok: false, status: 400, error: "images must be an array" };
  }
  if (rawImages.length > MAX_FEEDBACK_IMAGES) {
    return {
      ok: false,
      status: 400,
      error: `At most ${MAX_FEEDBACK_IMAGES} images are allowed`,
    };
  }

  const decoded: DecodedUploadImage[] = [];
  for (const entry of rawImages) {
    if (!isRecord(entry) || typeof entry.dataUrl !== "string") {
      return { ok: false, status: 400, error: "Each image must include a valid dataUrl" };
    }
    const dataUrlMatch = DATA_URL_PATTERN.exec(entry.dataUrl.trim());
    if (!dataUrlMatch?.[1] || !dataUrlMatch[2]) {
      return { ok: false, status: 400, error: "Image dataUrl must be a base64 data URI" };
    }
    const dataUrlMime = dataUrlMatch[1].toLowerCase();
    const declaredMime =
      typeof entry.mimeType === "string" && entry.mimeType.trim()
        ? entry.mimeType.trim().toLowerCase()
        : dataUrlMime;
    if (!isAllowedImageMimeType(declaredMime) || !isAllowedImageMimeType(dataUrlMime)) {
      return { ok: false, status: 400, error: "Unsupported image MIME type" };
    }
    if (declaredMime !== dataUrlMime) {
      return { ok: false, status: 400, error: "Image MIME type does not match dataUrl" };
    }
    const base64Result = decodeBase64Strict(dataUrlMatch[2], MAX_FEEDBACK_IMAGE_BYTES);
    if (!base64Result.ok) {
      return base64Result;
    }
    if (base64Result.bytes.byteLength === 0) {
      return { ok: false, status: 400, error: "Image payload cannot be empty" };
    }
    decoded.push({
      mimeType: declaredMime,
      extension: ALLOWED_IMAGE_MIME_TYPES[declaredMime],
      bytes: base64Result.bytes,
    });
  }

  return { ok: true, images: decoded };
}

async function handleCreateFeedback(
  request: Request,
  env: Env,
  corsHeaders: Record<string, string>,
): Promise<Response> {
  const callerInstallIdHash = await resolveCallerInstallIdHash(request, env);
  const ip = extractClientIp(request);
  const decision = await enforceRateLimit(env, "feedback", ip, callerInstallIdHash);
  const rateHeaders = rateLimitHeaders(decision);
  if (!decision.allowed) {
    return jsonResponse(
      { error: "Rate limit exceeded", retryAfterSeconds: decision.retryAfterSeconds },
      429,
      corsHeaders,
      rateHeaders,
    );
  }

  const parsed = await parseJsonRequestBody(request);
  if (!parsed.ok) {
    return jsonResponse({ error: "Invalid JSON body" }, 400, corsHeaders, rateHeaders);
  }

  const data = parsed.data;
  if (!isFeedbackCategory(data.category)) {
    return jsonResponse({ error: "Invalid feedback category" }, 400, corsHeaders, rateHeaders);
  }
  const title = typeof data.title === "string" ? stripXtworkMarkers(data.title).trim() : "";
  if (!title || title.length > MAX_FEEDBACK_TITLE_LENGTH) {
    return jsonResponse(
      { error: `Title must be 1-${MAX_FEEDBACK_TITLE_LENGTH} characters` },
      400,
      corsHeaders,
      rateHeaders,
    );
  }
  const body = typeof data.body === "string" ? stripXtworkMarkers(data.body).trim() : "";
  if (!body || body.length > MAX_FEEDBACK_BODY_LENGTH) {
    return jsonResponse(
      { error: `Body must be 1-${MAX_FEEDBACK_BODY_LENGTH} characters` },
      400,
      corsHeaders,
      rateHeaders,
    );
  }

  let diagnosticId: string | undefined;
  if (data.diagnosticId !== undefined && data.diagnosticId !== null && data.diagnosticId !== "") {
    if (typeof data.diagnosticId !== "string" || !DIAGNOSTIC_ID_PATTERN.test(data.diagnosticId)) {
      return jsonResponse({ error: "Invalid diagnosticId" }, 400, corsHeaders, rateHeaders);
    }
    diagnosticId = data.diagnosticId;
  }

  const imageCheck = validateUploadedImages(data.images);
  if (!imageCheck.ok) {
    return jsonResponse(
      { error: imageCheck.error },
      imageCheck.status,
      corsHeaders,
      rateHeaders,
    );
  }

  const { repository, endpointUrl } = resolveRepositoryConfig(env);
  const uploadedImageUrls: string[] = [];
  for (const image of imageCheck.images) {
    const keyName = `${randomHex(16)}.${image.extension}`;
    await env.FEEDBACK_R2.put(`media/${keyName}`, image.bytes, {
      httpMetadata: {
        contentType: image.mimeType,
        cacheControl: "public, max-age=31536000, immutable",
      },
    });
    uploadedImageUrls.push(`${endpointUrl}/media/${keyName}`);
  }

  const authorName =
    readOptionalShortString(data.nickname, MAX_AUTHOR_NAME_LENGTH) ??
    readOptionalShortString(data.authorName, MAX_AUTHOR_NAME_LENGTH) ??
    "匿名用户";
  const isCompanyMember = false;
  const appVersion = readOptionalShortString(data.appVersion, MAX_META_FIELD_LENGTH);
  const platform = readOptionalShortString(data.platform, MAX_META_FIELD_LENGTH);

  const metadata: FeedbackIssueMetadata = {
    v: 1,
    authorName,
    isCompanyMember,
    images: uploadedImageUrls,
    ...(callerInstallIdHash ? { installIdHash: callerInstallIdHash } : {}),
    ...(diagnosticId ? { diagnosticId } : {}),
    ...(appVersion ? { appVersion } : {}),
    ...(platform ? { platform } : {}),
  };

  const created = await createFeedbackIssueOnGithub(env, {
    title,
    body,
    category: data.category,
    metadata,
  });

  await tryKvDelete(env.FEEDBACK_KV, boardCacheKey(repository));

  return jsonResponse(
    { item: personalizeRecord(created, callerInstallIdHash) },
    201,
    corsHeaders,
    rateHeaders,
  );
}

async function handleCreateReply(
  request: Request,
  env: Env,
  issueNumber: number,
  corsHeaders: Record<string, string>,
): Promise<Response> {
  const callerInstallIdHash = await resolveCallerInstallIdHash(request, env);
  const ip = extractClientIp(request);
  const decision = await enforceRateLimit(env, "replies", ip, callerInstallIdHash);
  const rateHeaders = rateLimitHeaders(decision);
  if (!decision.allowed) {
    return jsonResponse(
      { error: "Rate limit exceeded", retryAfterSeconds: decision.retryAfterSeconds },
      429,
      corsHeaders,
      rateHeaders,
    );
  }

  const parsed = await parseJsonRequestBody(request);
  if (!parsed.ok) {
    return jsonResponse({ error: "Invalid JSON body" }, 400, corsHeaders, rateHeaders);
  }

  const body =
    typeof parsed.data.body === "string" ? stripXtworkMarkers(parsed.data.body).trim() : "";
  if (!body || body.length > MAX_FEEDBACK_BODY_LENGTH) {
    return jsonResponse(
      { error: `Reply body must be 1-${MAX_FEEDBACK_BODY_LENGTH} characters` },
      400,
      corsHeaders,
      rateHeaders,
    );
  }

  const existing = await fetchIssueDetailFromGithub(env, issueNumber);
  if (!existing) {
    return jsonResponse({ error: "Feedback item not found" }, 404, corsHeaders, rateHeaders);
  }

  const authorName =
    readOptionalShortString(parsed.data.nickname, MAX_AUTHOR_NAME_LENGTH) ??
    readOptionalShortString(parsed.data.authorName, MAX_AUTHOR_NAME_LENGTH) ??
    "匿名用户";
  const isCompanyMember = false;
  const formattedComment = formatReplyComment(body, {
    v: 1,
    authorName,
    isCompanyMember,
    ...(callerInstallIdHash ? { installIdHash: callerInstallIdHash } : {}),
  });

  const createdComment = await createIssueCommentOnGithub(env, issueNumber, formattedComment);
  const { repository } = resolveRepositoryConfig(env);
  await tryKvDelete(env.FEEDBACK_KV, boardCacheKey(repository));

  const reply: FeedbackReply = {
    id: String(createdComment.id),
    body,
    authorName,
    isMaintainer: false,
    createdAt: createdComment.created_at,
  };

  const baseItem = personalizeRecord(existing, callerInstallIdHash);
  const nextReplies = [...(baseItem.replies ?? []), reply];
  const updatedItem: FeedbackItem = {
    ...baseItem,
    updatedAt: createdComment.created_at,
    replyCount: nextReplies.length,
    replies: nextReplies,
  };

  return jsonResponse({ reply, item: updatedItem }, 201, corsHeaders, rateHeaders);
}

const DEFAULT_SIGNOFF_LOCK_TTL_MS = 45_000;
const DEFAULT_SIGNOFF_DEADLINE_MS = 15_000;

class SignoffDeadlineError extends Error {
  constructor() {
    super("Signoff deadline exceeded");
    this.name = "SignoffDeadlineError";
  }
}

type SignoffLockContext = {
  readonly signal: AbortSignal;
  readonly ensureLeaseActive: () => Promise<boolean>;
  readonly markWriteStarted: () => void;
};

function resolveSignoffTiming(env: Env): {
  readonly leaseMs: number;
  readonly deadlineMs: number;
  readonly waitMs: number;
} {
  const parsedLease = Number.parseInt(env.SIGNOFF_LOCK_TTL_MS ?? "", 10);
  const leaseMs =
    Number.isFinite(parsedLease) && parsedLease >= 100 && parsedLease <= 60_000
      ? parsedLease
      : DEFAULT_SIGNOFF_LOCK_TTL_MS;
  const maxSafeDeadlineMs = Math.max(20, Math.floor(leaseMs / 2) - 1);
  const parsedDeadline = Number.parseInt(env.SIGNOFF_DEADLINE_MS ?? "", 10);
  const requestedDeadline =
    Number.isFinite(parsedDeadline) && parsedDeadline >= 20
      ? parsedDeadline
      : DEFAULT_SIGNOFF_DEADLINE_MS;
  const deadlineMs = Math.min(requestedDeadline, maxSafeDeadlineMs);
  const waitMs = Math.min(15_000, leaseMs);
  return { leaseMs, deadlineMs, waitMs };
}

const signoffIsolateLocks = new Map<string, Promise<unknown>>();

async function runWithIsolateSignoffLock<T>(lockKey: string, fn: () => Promise<T>): Promise<T> {
  const previous = signoffIsolateLocks.get(lockKey) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.then(() => current);
  signoffIsolateLocks.set(lockKey, tail);

  await previous;
  try {
    return await fn();
  } finally {
    release();
    if (signoffIsolateLocks.get(lockKey) === tail) {
      signoffIsolateLocks.delete(lockKey);
    }
  }
}

async function withSignoffLock(
  env: Env,
  repository: string,
  issueNumber: number,
  onLockUnavailable: () => Response,
  onTimeout: () => Response,
  fn: (lockContext: SignoffLockContext) => Promise<Response>,
): Promise<Response> {
  const lockKey = `${repository}:${issueNumber}`;
  const timing = resolveSignoffTiming(env);

  const executeWithDeadline = async (
    stub: DurableObjectStub | null,
    leaseToken: string | null,
    leaseExpiresAtMs: number | null,
  ): Promise<Response> => {
    const abortController = new AbortController();
    const deadlineTimer = setTimeout(() => {
      abortController.abort(new SignoffDeadlineError());
    }, timing.deadlineMs);

    const leaseSafetyMarginMs = Math.min(1000, Math.floor(timing.leaseMs / 4));

    const ensureLeaseActive = async (): Promise<boolean> => {
      if (abortController.signal.aborted) {
        return false;
      }
      if (leaseExpiresAtMs !== null && Date.now() >= leaseExpiresAtMs - leaseSafetyMarginMs) {
        return false;
      }
      if (!stub || !leaseToken) {
        return true;
      }
      try {
        const verifyResponse = await stub.fetch("https://coordinator.internal/signoff-lock/verify", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ key: lockKey, leaseToken }),
          signal: abortController.signal,
        });
        if (!verifyResponse.ok) {
          return false;
        }
        const verifyBody = (await verifyResponse.json()) as {
          valid?: boolean;
          expiresAtMs?: number;
        };
        if (!verifyBody.valid) {
          return false;
        }
        if (
          typeof verifyBody.expiresAtMs === "number" &&
          Date.now() >= verifyBody.expiresAtMs - leaseSafetyMarginMs
        ) {
          return false;
        }
        return true;
      } catch {
        return false;
      }
    };

    let writeStarted = false;
    let keepLeaseUntilExpiry = false;
    const markWriteStarted = () => {
      writeStarted = true;
    };

    try {
      return await fn({ signal: abortController.signal, ensureLeaseActive, markWriteStarted });
    } catch (error) {
      if (error instanceof SignoffDeadlineError || abortController.signal.aborted) {
        if (writeStarted) {
          keepLeaseUntilExpiry = true;
        }
        return onTimeout();
      }
      throw error;
    } finally {
      clearTimeout(deadlineTimer);
      if (stub && leaseToken && !keepLeaseUntilExpiry) {
        try {
          await stub.fetch("https://coordinator.internal/signoff-lock", {
            method: "DELETE",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ key: lockKey, leaseToken, token: leaseToken }),
          });
        } catch {
        }
      }
    }
  };

  if (!env.FEEDBACK_COORDINATOR) {
    return runWithIsolateSignoffLock(lockKey, () => executeWithDeadline(null, null, null));
  }

  const stubId = env.FEEDBACK_COORDINATOR.idFromName(`signoff:${lockKey}`);
  const stub = env.FEEDBACK_COORDINATOR.get(stubId);
  let leaseToken: string | null = null;
  let leaseExpiresAtMs: number | null = null;
  try {
    const acquireResponse = await stub.fetch("https://coordinator.internal/signoff-lock", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ key: lockKey, ttlMs: timing.leaseMs, waitMs: timing.waitMs }),
    });
    if (!acquireResponse.ok) {
      return onLockUnavailable();
    }
    const acquireBody = (await acquireResponse.json()) as {
      acquired?: boolean;
      leaseToken?: string;
      token?: string;
      expiresAtMs?: number;
    };
    const resolvedToken =
      typeof acquireBody.leaseToken === "string" && acquireBody.leaseToken
        ? acquireBody.leaseToken
        : typeof acquireBody.token === "string" && acquireBody.token
          ? acquireBody.token
          : null;
    if (!acquireBody.acquired || !resolvedToken) {
      return onLockUnavailable();
    }
    leaseToken = resolvedToken;
    leaseExpiresAtMs =
      typeof acquireBody.expiresAtMs === "number" && Number.isFinite(acquireBody.expiresAtMs)
        ? acquireBody.expiresAtMs
        : Date.now() + timing.leaseMs;
  } catch {
    return onLockUnavailable();
  }

  return executeWithDeadline(stub, leaseToken, leaseExpiresAtMs);
}

async function handleSignoff(
  request: Request,
  env: Env,
  issueNumber: number,
  corsHeaders: Record<string, string>,
): Promise<Response> {
  const signoffSecret = env.INSTALL_ID_SALT?.trim();
  if (!signoffSecret) {
    return jsonResponse(
      { error: "Signoff requires INSTALL_ID_SALT to be configured" },
      503,
      corsHeaders,
    );
  }

  const callerInstallIdHash = await resolveCallerInstallIdHash(request, env);
  const ip = extractClientIp(request);
  const decision = await enforceRateLimit(env, "signoff", ip, callerInstallIdHash);
  const rateHeaders = rateLimitHeaders(decision);
  if (!decision.allowed) {
    return jsonResponse(
      { error: "Rate limit exceeded", retryAfterSeconds: decision.retryAfterSeconds },
      429,
      corsHeaders,
      rateHeaders,
    );
  }

  const rawBodyText = await request.text();
  const { repository } = resolveRepositoryConfig(env);

  const lockBusyResponse = () =>
    jsonResponse(
      { error: "Signoff is temporarily busy, please retry" },
      503,
      corsHeaders,
      { ...rateHeaders, "Retry-After": "1" },
    );

  const signoffTimeoutResponse = () =>
    jsonResponse(
      { error: "Signoff timed out, please retry" },
      504,
      corsHeaders,
      { ...rateHeaders, "Retry-After": "1" },
    );

  return withSignoffLock(
    env,
    repository,
    issueNumber,
    lockBusyResponse,
    signoffTimeoutResponse,
    async (lockContext) => {
      const kvSignoff = await readKvSignoff(env.FEEDBACK_KV, issueNumber);
      const existing = await fetchIssueDetailFromGithub(env, issueNumber, {
        signal: lockContext.signal,
        kvSignoff: kvSignoff ?? null,
      });
      if (!existing) {
        return jsonResponse({ error: "Feedback item not found" }, 404, corsHeaders, rateHeaders);
      }

      if (
        !callerInstallIdHash ||
        !existing.ownerInstallIdHash ||
        existing.ownerInstallIdHash !== callerInstallIdHash
      ) {
        return jsonResponse(
          { error: "Only the feedback creator can sign off" },
          403,
          corsHeaders,
          rateHeaders,
        );
      }

      if (existing.item.status !== "resolved") {
        return jsonResponse(
          { error: "Feedback item must be resolved before signoff" },
          409,
          corsHeaders,
          rateHeaders,
        );
      }

      if (existing.item.signoff) {
        if (!kvSignoff) {
          await tryWriteKvSignoff(env.FEEDBACK_KV, existing.item.signoff);
        }
        await tryKvDelete(env.FEEDBACK_KV, boardCacheKey(repository));
        const personalized = personalizeRecord(existing, callerInstallIdHash);
        return jsonResponse(
          {
            signoff: existing.item.signoff,
            item: personalized,
          },
          200,
          corsHeaders,
          rateHeaders,
        );
      }

      let bodyData: Record<string, unknown> = {};
      if (rawBodyText.trim().length > 0) {
        try {
          const parsed: unknown = JSON.parse(rawBodyText);
          if (!isRecord(parsed)) {
            return jsonResponse({ error: "Invalid JSON body" }, 400, corsHeaders, rateHeaders);
          }
          bodyData = parsed;
        } catch {
          return jsonResponse({ error: "Invalid JSON body" }, 400, corsHeaders, rateHeaders);
        }
      }

      const signoff: FeedbackSignoff = {
        signedBy:
          readOptionalShortString(bodyData.signedBy, MAX_AUTHOR_NAME_LENGTH) ??
          readOptionalShortString(bodyData.nickname, MAX_AUTHOR_NAME_LENGTH) ??
          existing.item.author.displayName,
        signedAt: new Date().toISOString(),
        version:
          readOptionalShortString(bodyData.version, MAX_META_FIELD_LENGTH) ??
          existing.item.resolvedVersion ??
          "latest",
        ticketNumber: issueNumber,
      };

      const sig = await computeSignoffSignature(signoff, signoffSecret);
      if (!(await lockContext.ensureLeaseActive())) {
        return lockContext.signal.aborted ? signoffTimeoutResponse() : lockBusyResponse();
      }
      lockContext.markWriteStarted();
      await createIssueCommentOnGithub(env, issueNumber, formatSignoffComment(signoff, sig), {
        signal: lockContext.signal,
      });
      await tryWriteKvSignoff(env.FEEDBACK_KV, signoff);
      await tryKvDelete(env.FEEDBACK_KV, boardCacheKey(repository));

      const personalized = personalizeRecord(existing, callerInstallIdHash);
      return jsonResponse(
        {
          signoff,
          item: {
            ...personalized,
            signoff,
          },
        },
        200,
        corsHeaders,
        rateHeaders,
      );
    },
  );
}

async function handleUploadDiagnostics(
  request: Request,
  env: Env,
  corsHeaders: Record<string, string>,
): Promise<Response> {
  const callerInstallIdHash = await resolveCallerInstallIdHash(request, env);
  const ip = extractClientIp(request);
  const decision = await enforceRateLimit(env, "diagnostics", ip, callerInstallIdHash);
  const rateHeaders = rateLimitHeaders(decision);
  if (!decision.allowed) {
    return jsonResponse(
      { error: "Rate limit exceeded", retryAfterSeconds: decision.retryAfterSeconds },
      429,
      corsHeaders,
      rateHeaders,
    );
  }

  const contentType = request.headers.get("Content-Type")?.toLowerCase() ?? "";
  const contentLengthHeader = request.headers.get("Content-Length");
  const declaredContentLength = contentLengthHeader
    ? Number.parseInt(contentLengthHeader, 10)
    : Number.NaN;

  let gzipBytes: Uint8Array;
  if (contentType.includes("application/json")) {
    if (
      Number.isFinite(declaredContentLength) &&
      declaredContentLength > Math.ceil((MAX_DIAGNOSTIC_BUNDLE_BYTES * 4) / 3) + 4096
    ) {
      return jsonResponse(
        { error: "Diagnostic bundle exceeds 8 MiB limit" },
        413,
        corsHeaders,
        rateHeaders,
      );
    }
    const parsed = await parseJsonRequestBody(request);
    if (!parsed.ok) {
      return jsonResponse({ error: "Invalid JSON body" }, 400, corsHeaders, rateHeaders);
    }
    if (parsed.data.encoding !== "gzip-base64" || typeof parsed.data.payload !== "string") {
      return jsonResponse(
        { error: "Expected JSON body { encoding: 'gzip-base64', payload: string }" },
        400,
        corsHeaders,
        rateHeaders,
      );
    }
    const decoded = decodeBase64Strict(parsed.data.payload, MAX_DIAGNOSTIC_BUNDLE_BYTES);
    if (!decoded.ok) {
      return jsonResponse(
        { error: decoded.error },
        decoded.status,
        corsHeaders,
        rateHeaders,
      );
    }
    gzipBytes = decoded.bytes;
  } else {
    if (
      Number.isFinite(declaredContentLength) &&
      declaredContentLength > MAX_DIAGNOSTIC_BUNDLE_BYTES
    ) {
      return jsonResponse(
        { error: "Diagnostic bundle exceeds 8 MiB limit" },
        413,
        corsHeaders,
        rateHeaders,
      );
    }
    gzipBytes = new Uint8Array(await request.arrayBuffer());
    if (gzipBytes.byteLength > MAX_DIAGNOSTIC_BUNDLE_BYTES) {
      return jsonResponse(
        { error: "Diagnostic bundle exceeds 8 MiB limit" },
        413,
        corsHeaders,
        rateHeaders,
      );
    }
  }

  if (!isGzipBytes(gzipBytes)) {
    return jsonResponse(
      { error: "Diagnostic bundle must be a valid gzip stream" },
      400,
      corsHeaders,
      rateHeaders,
    );
  }

  const diagnosticId = `diag_${randomHex(12)}`;
  await env.FEEDBACK_R2.put(`private-diagnostics/${diagnosticId}.json.gz`, gzipBytes, {
    httpMetadata: {
      contentType: "application/gzip",
    },
    customMetadata: {
      uploadedAt: new Date().toISOString(),
      retentionDays: String(DIAGNOSTIC_RETENTION_DAYS),
      ...(callerInstallIdHash ? { installIdHash: callerInstallIdHash } : {}),
    },
  });

  return jsonResponse(
    {
      diagnosticId,
      bytes: gzipBytes.byteLength,
      expiresInDays: DIAGNOSTIC_RETENTION_DAYS,
    },
    201,
    corsHeaders,
    rateHeaders,
  );
}

async function handleGetMedia(
  request: Request,
  env: Env,
  url: URL,
  corsHeaders: Record<string, string>,
): Promise<Response> {
  const rawUrlPath = request.url.replace(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/?#]*/, "").split(/[?#]/)[0] ?? "";
  if (!rawUrlPath.startsWith("/media/") || !url.pathname.startsWith("/media/")) {
    return jsonResponse({ error: "Not found" }, 404, corsHeaders);
  }
  const rawKeyFromRequest = rawUrlPath.slice("/media/".length);
  const key = url.pathname.slice("/media/".length);
  if (
    rawKeyFromRequest !== key ||
    !MEDIA_KEY_PATTERN.test(key)
  ) {
    return jsonResponse({ error: "Not found" }, 404, corsHeaders);
  }

  const object = await env.FEEDBACK_R2.get(`media/${key}`);
  if (!object) {
    return jsonResponse({ error: "Not found" }, 404, corsHeaders);
  }

  const extension = key.slice(key.lastIndexOf(".") + 1).toLowerCase();
  const contentType =
    object.httpMetadata?.contentType && isAllowedImageMimeType(object.httpMetadata.contentType)
      ? object.httpMetadata.contentType
      : (EXTENSION_MIME_MAP[extension] ?? "application/octet-stream");

  const headers = new Headers({
    "Content-Type": contentType,
    "X-Content-Type-Options": "nosniff",
    "Cache-Control": "public, max-age=31536000, immutable",
    ...corsHeaders,
  });
  if (object.httpEtag) {
    headers.set("ETag", object.httpEtag);
  }

  return new Response(object.body, { status: 200, headers });
}

async function handleGithubWebhook(
  request: Request,
  env: Env,
  corsHeaders: Record<string, string>,
): Promise<Response> {
  const secret = env.GITHUB_WEBHOOK_SECRET?.trim();
  if (!secret) {
    return jsonResponse({ error: "Webhook secret is not configured" }, 503, corsHeaders);
  }

  const rawBody = await request.arrayBuffer();
  const signatureHeader = request.headers.get("X-Hub-Signature-256");
  const valid = await verifyGithubWebhookSignature(secret, rawBody, signatureHeader);
  if (!valid) {
    return jsonResponse({ error: "Invalid webhook signature" }, 401, corsHeaders);
  }

  const { repository } = resolveRepositoryConfig(env);
  const invalidated = await tryKvDelete(env.FEEDBACK_KV, boardCacheKey(repository));
  return jsonResponse({ invalidated }, 200, corsHeaders);
}

const worker: ExportedHandler<Env> = {
  async fetch(request: Request, env: Env): Promise<Response> {
    const corsHeaders = buildCorsHeaders(request, env);

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders });
    }

    const url = new URL(request.url);
    const pathname = url.pathname;

    try {
      if (request.method === "GET" && pathname === "/v1/health") {
        const { repository } = resolveRepositoryConfig(env);
        return jsonResponse(
          {
            ok: true,
            repository,
            hasGithubAuth: hasGithubAuth(env),
            hasR2: Boolean(env.FEEDBACK_R2),
            hasKv: Boolean(env.FEEDBACK_KV),
          },
          200,
          corsHeaders,
        );
      }

      if (request.method === "GET" && pathname === "/v1/feedback") {
        return await handleGetBoard(request, env, url, corsHeaders);
      }

      if (request.method === "POST" && pathname === "/v1/feedback") {
        return await handleCreateFeedback(request, env, corsHeaders);
      }

      if (request.method === "POST" && pathname === "/v1/diagnostics") {
        return await handleUploadDiagnostics(request, env, corsHeaders);
      }

      if (request.method === "POST" && pathname === "/v1/webhooks/github") {
        return await handleGithubWebhook(request, env, corsHeaders);
      }

      if (request.method === "GET" && pathname.startsWith("/media/")) {
        return await handleGetMedia(request, env, url, corsHeaders);
      }

      const detailMatch = /^\/v1\/feedback\/([^/]+)$/.exec(pathname);
      if (request.method === "GET" && detailMatch?.[1]) {
        const issueNumber = parsePositiveIssueNumber(detailMatch[1]);
        if (issueNumber === null) {
          return jsonResponse({ error: "Invalid feedback number" }, 400, corsHeaders);
        }
        return await handleGetIssueDetail(request, env, issueNumber, corsHeaders);
      }

      const replyMatch = /^\/v1\/feedback\/([^/]+)\/replies$/.exec(pathname);
      if (request.method === "POST" && replyMatch?.[1]) {
        const issueNumber = parsePositiveIssueNumber(replyMatch[1]);
        if (issueNumber === null) {
          return jsonResponse({ error: "Invalid feedback number" }, 400, corsHeaders);
        }
        return await handleCreateReply(request, env, issueNumber, corsHeaders);
      }

      const signoffMatch = /^\/v1\/feedback\/([^/]+)\/signoff$/.exec(pathname);
      if (request.method === "POST" && signoffMatch?.[1]) {
        const issueNumber = parsePositiveIssueNumber(signoffMatch[1]);
        if (issueNumber === null) {
          return jsonResponse({ error: "Invalid feedback number" }, 400, corsHeaders);
        }
        return await handleSignoff(request, env, issueNumber, corsHeaders);
      }

      return jsonResponse({ error: "Not found" }, 404, corsHeaders);
    } catch (error) {
      if (error instanceof CoordinatorUnavailableError) {
        return jsonResponse({ error: error.message }, 503, corsHeaders);
      }
      if (error instanceof GithubApiError) {
        const status =
          error.status === 404 || error.status === 503
            ? error.status
            : error.status >= 400 && error.status < 500
              ? 502
              : 502;
        return jsonResponse({ error: error.message }, status, corsHeaders);
      }
      return jsonResponse({ error: "Internal server error" }, 500, corsHeaders);
    }
  },
};

export default worker;
