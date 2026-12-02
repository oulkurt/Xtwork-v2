import type { RateLimitAction, RateLimitDecision } from "./types.ts";

const WINDOW_SECONDS = 3600;
const WINDOW_MS = WINDOW_SECONDS * 1000;

export const RATE_LIMITS: Readonly<Record<RateLimitAction, number>> = {
  feedback: 8,
  replies: 20,
  signoff: 20,
  diagnostics: 10,
  refresh: 15,
};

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

export async function enforceRateLimit(
  kv: KVNamespace,
  action: RateLimitAction,
  ip: string,
  installIdHash: string | undefined,
  nowMs: number = Date.now(),
): Promise<RateLimitDecision> {
  const limit = RATE_LIMITS[action];
  const windowId = Math.floor(nowMs / WINDOW_MS);
  const resetAtMs = (windowId + 1) * WINDOW_MS;
  const resetAtSeconds = Math.ceil(resetAtMs / 1000);

  const ipKey = `rl:ip:${action}:${ip}:${windowId}`;
  const installKey = installIdHash ? `rl:install:${action}:${installIdHash}:${windowId}` : null;

  const [ipRaw, installRaw] = await Promise.all([
    kv.get(ipKey),
    installKey ? kv.get(installKey) : Promise.resolve(null),
  ]);

  const ipCount = parseBucketCount(ipRaw);
  const installCount = installKey ? parseBucketCount(installRaw) : 0;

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
  const putOptions = { expirationTtl: WINDOW_SECONDS + 60 };
  await Promise.all([
    kv.put(ipKey, String(nextIpCount), putOptions),
    ...(installKey ? [kv.put(installKey, String(nextInstallCount), putOptions)] : []),
  ]);

  const maxUsed = installKey ? Math.max(nextIpCount, nextInstallCount) : nextIpCount;
  return {
    allowed: true,
    limit,
    remaining: Math.max(0, limit - maxUsed),
    resetAtSeconds,
    retryAfterSeconds: 0,
  };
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
