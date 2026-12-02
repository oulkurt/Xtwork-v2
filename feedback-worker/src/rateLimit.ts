import type {
  Env,
  RateLimitAction,
  RateLimitBucketRequest,
  RateLimitDecision,
} from "./types.ts";

const WINDOW_SECONDS = 3600;
const WINDOW_MS = WINDOW_SECONDS * 1000;

export const RATE_LIMITS: Readonly<Record<RateLimitAction, number>> = {
  feedback: 8,
  replies: 20,
  signoff: 20,
  diagnostics: 10,
  refresh: 15,
};

export class CoordinatorUnavailableError extends Error {
  constructor(message = "Rate limit coordinator temporarily unavailable") {
    super(message);
    this.name = "CoordinatorUnavailableError";
  }
}

type IsolateCounterEntry = {
  readonly count: number;
  readonly expiresAtMs: number;
};

const isolateLocks = new Map<string, Promise<unknown>>();
const isolateCountersByKv = new WeakMap<KVNamespace, Map<string, IsolateCounterEntry>>();

function bytesToHex(bytes: Uint8Array): string {
  let output = "";
  for (let index = 0; index < bytes.length; index += 1) {
    output += (bytes[index] ?? 0).toString(16).padStart(2, "0");
  }
  return output;
}

export async function hashRateLimitKey(raw: string, salt: string): Promise<string> {
  const input = new TextEncoder().encode(`rl:${salt}:${raw}`);
  const digest = await crypto.subtle.digest("SHA-256", input);
  return bytesToHex(new Uint8Array(digest)).slice(0, 24);
}

export function extractClientIp(request: Request): string {
  const cfIp = request.headers.get("CF-Connecting-IP")?.trim();
  if (cfIp) return cfIp;
  const forwarded = request.headers.get("X-Forwarded-For");
  if (forwarded) {
    const first = forwarded.split(",")[0]?.trim();
    if (first) return first;
  }
  return "unknown";
}

function parseBucketCount(raw: string | null): number {
  if (!raw) return 0;
  const parsed = Number.parseInt(raw, 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 0;
}

function getLocalCounterMap(
  kv: KVNamespace,
  nowMs: number,
): Map<string, IsolateCounterEntry> {
  let map = isolateCountersByKv.get(kv);
  if (!map) {
    map = new Map<string, IsolateCounterEntry>();
    isolateCountersByKv.set(kv, map);
  } else if (map.size > 1024) {
    for (const [key, entry] of map) {
      if (entry.expiresAtMs <= nowMs) {
        map.delete(key);
      }
    }
  }
  return map;
}

function readLocalCount(
  map: Map<string, IsolateCounterEntry>,
  key: string,
  nowMs: number,
): number {
  const entry = map.get(key);
  if (!entry) return 0;
  if (entry.expiresAtMs <= nowMs) {
    map.delete(key);
    return 0;
  }
  return entry.count;
}

async function runWithIsolateLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const previous = isolateLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.then(() => current);
  isolateLocks.set(key, tail);

  await previous;
  try {
    return await fn();
  } finally {
    release();
    if (isolateLocks.get(key) === tail) {
      isolateLocks.delete(key);
    }
  }
}

async function safeKvPut(
  kv: KVNamespace,
  key: string,
  value: string,
  options: KVNamespacePutOptions,
): Promise<void> {
  try {
    await kv.put(key, value, options);
  } catch {
  }
}

function isRateLimitDecision(value: unknown): value is RateLimitDecision {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const record = value as Record<string, unknown>;
  return (
    typeof record.allowed === "boolean" &&
    typeof record.limit === "number" &&
    typeof record.remaining === "number" &&
    typeof record.resetAtSeconds === "number" &&
    typeof record.retryAfterSeconds === "number"
  );
}

async function enforceViaCoordinator(
  coordinator: DurableObjectNamespace,
  action: RateLimitAction,
  keys: ReadonlyArray<RateLimitBucketRequest>,
  nowMs: number,
): Promise<RateLimitDecision> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const id = coordinator.idFromName(`rate-limit:${action}`);
      const stub = coordinator.get(id);
      const response = await stub.fetch("https://coordinator.internal/rate-limit", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ keys, nowMs }),
      });
      if (response.ok) {
        const parsed: unknown = await response.json();
        if (isRateLimitDecision(parsed)) {
          return parsed;
        }
      }
    } catch {
    }
  }
  throw new CoordinatorUnavailableError();
}

export async function enforceRateLimit(
  env: Pick<Env, "FEEDBACK_KV" | "FEEDBACK_COORDINATOR" | "INSTALL_ID_SALT">,
  action: RateLimitAction,
  ip: string,
  installIdHash: string | undefined,
  nowMs: number = Date.now(),
): Promise<RateLimitDecision> {
  const limit = RATE_LIMITS[action];
  const windowId = Math.floor(nowMs / WINDOW_MS);
  const resetAtMs = (windowId + 1) * WINDOW_MS;
  const resetAtSeconds = Math.ceil(resetAtMs / 1000);

  const ipHash = await hashRateLimitKey(ip, env.INSTALL_ID_SALT ?? "");
  const ipKey = `rl:ip:${action}:${ipHash}:${windowId}`;
  const installKey = installIdHash ? `rl:install:${action}:${installIdHash}:${windowId}` : null;

  if (env.FEEDBACK_COORDINATOR) {
    const buckets: RateLimitBucketRequest[] = [
      { key: ipKey, limit, windowSeconds: WINDOW_SECONDS },
      ...(installKey ? [{ key: installKey, limit, windowSeconds: WINDOW_SECONDS }] : []),
    ];
    return enforceViaCoordinator(env.FEEDBACK_COORDINATOR, action, buckets, nowMs);
  }

  const lockKey = `${action}:${windowId}`;
  return runWithIsolateLock(lockKey, async () => {
    const kv = env.FEEDBACK_KV;
    const localMap = getLocalCounterMap(kv, nowMs);

    let ipRaw: string | null = null;
    let installRaw: string | null = null;
    try {
      [ipRaw, installRaw] = await Promise.all([
        kv.get(ipKey),
        installKey ? kv.get(installKey) : Promise.resolve(null),
      ]);
    } catch {
    }

    const ipCount = Math.max(parseBucketCount(ipRaw), readLocalCount(localMap, ipKey, nowMs));
    const installCount = installKey
      ? Math.max(parseBucketCount(installRaw), readLocalCount(localMap, installKey, nowMs))
      : 0;

    if (ipCount >= limit || (installKey !== null && installCount >= limit)) {
      const retryAfterSeconds = Math.max(1, Math.ceil((resetAtMs - nowMs) / 1000));
      return {
        allowed: false,
        limit,
        remaining: 0,
        resetAtSeconds,
        retryAfterSeconds,
      };
    }

    const nextIpCount = ipCount + 1;
    const nextInstallCount = installCount + 1;
    const expiresAtMs = resetAtMs + 60_000;
    localMap.set(ipKey, { count: nextIpCount, expiresAtMs });
    if (installKey) {
      localMap.set(installKey, { count: nextInstallCount, expiresAtMs });
    }

    const putOptions: KVNamespacePutOptions = { expirationTtl: WINDOW_SECONDS + 60 };
    await Promise.all([
      safeKvPut(kv, ipKey, String(nextIpCount), putOptions),
      ...(installKey ? [safeKvPut(kv, installKey, String(nextInstallCount), putOptions)] : []),
    ]);

    const maxUsed = installKey ? Math.max(nextIpCount, nextInstallCount) : nextIpCount;
    return {
      allowed: true,
      limit,
      remaining: Math.max(0, limit - maxUsed),
      resetAtSeconds,
      retryAfterSeconds: 0,
    };
  });
}

export function rateLimitHeaders(decision: RateLimitDecision): Record<string, string> {
  const headers: Record<string, string> = {
    "X-RateLimit-Limit": String(decision.limit),
    "X-RateLimit-Remaining": String(decision.remaining),
    "X-RateLimit-Reset": String(decision.resetAtSeconds),
  };
  if (!decision.allowed) {
    headers["Retry-After"] = String(decision.retryAfterSeconds);
  }
  return headers;
}
