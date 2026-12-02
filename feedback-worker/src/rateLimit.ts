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

function parseTimestampList(raw: string | null): number[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const timestamps: number[] = [];
    for (const entry of parsed) {
      if (typeof entry === "number" && Number.isFinite(entry)) {
        timestamps.push(entry);
      }
    }
    return timestamps;
  } catch {
    return [];
  }
}

export async function enforceRateLimit(
  kv: KVNamespace,
  action: RateLimitAction,
  ip: string,
  installIdHash: string | undefined,
  nowMs: number = Date.now(),
): Promise<RateLimitDecision> {
  const limit = RATE_LIMITS[action];
  const key = `rl:v1:${action}:${ip}:${installIdHash ?? "anon"}`;
  const existing = parseTimestampList(await kv.get(key));
  const cutoff = nowMs - WINDOW_MS;
  const active = existing.filter((timestamp) => timestamp > cutoff).sort((a, b) => a - b);

  if (active.length >= limit) {
    const oldest = active[0] ?? nowMs;
    const resetAtMs = oldest + WINDOW_MS;
    const retryAfterSeconds = Math.max(1, Math.ceil((resetAtMs - nowMs) / 1000));
    return {
      allowed: false,
      limit,
      remaining: 0,
      resetAtSeconds: Math.ceil(resetAtMs / 1000),
      retryAfterSeconds,
    };
  }

  const next = [...active, nowMs];
  await kv.put(key, JSON.stringify(next), { expirationTtl: WINDOW_SECONDS + 60 });
  const oldest = next[0] ?? nowMs;
  const resetAtMs = oldest + WINDOW_MS;
  return {
    allowed: true,
    limit,
    remaining: Math.max(0, limit - next.length),
    resetAtSeconds: Math.ceil(resetAtMs / 1000),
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
