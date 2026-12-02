import type { RateLimitBucketRequest, RateLimitDecision } from "./types.ts";

type StoredRateLimitBucket = {
  readonly count: number;
  readonly expiresAtMs: number;
};

type StoredSignoffLock = {
  readonly token: string;
  readonly expiresAtMs: number;
};

type LockWaiter = {
  readonly wake: () => void;
};

const DEFAULT_LOCK_TTL_MS = 30_000;
const DEFAULT_LOCK_WAIT_MS = 15_000;
const MAX_LOCK_TTL_MS = 60_000;
const MAX_LOCK_WAIT_MS = 30_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function randomHex(byteLength: number): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  let output = "";
  for (let index = 0; index < bytes.length; index += 1) {
    output += (bytes[index] ?? 0).toString(16).padStart(2, "0");
  }
  return output;
}

function jsonResponse(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8" },
  });
}

function counterStorageKey(key: string): string {
  return `rl:${key}`;
}

function lockStorageKey(key: string): string {
  return `lock:${key}`;
}

export class FeedbackCoordinator implements DurableObject {
  private readonly state: DurableObjectState;
  private readonly counters = new Map<string, StoredRateLimitBucket>();
  private readonly locks = new Map<string, StoredSignoffLock>();
  private readonly lockWaiters = new Map<string, LockWaiter[]>();
  private rateLimitTail: Promise<unknown> = Promise.resolve();
  private readonly lockTails = new Map<string, Promise<unknown>>();

  constructor(state: DurableObjectState) {
    this.state = state;
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === "POST" && url.pathname === "/rate-limit") {
      return this.handleRateLimit(request);
    }
    if (request.method === "POST" && url.pathname === "/signoff-lock") {
      return this.handleAcquireSignoffLock(request);
    }
    if (request.method === "DELETE" && url.pathname === "/signoff-lock") {
      return this.handleReleaseSignoffLock(request);
    }
    return jsonResponse({ error: "Not found" }, 404);
  }

  private async runRateLimitCritical<T>(fn: () => Promise<T>): Promise<T> {
    const previous = this.rateLimitTail;
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.rateLimitTail = previous.then(() => current);
    await previous;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  private async runLockCritical<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.lockTails.get(key) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => current);
    this.lockTails.set(key, tail);
    await previous;
    try {
      return await fn();
    } finally {
      release();
      if (this.lockTails.get(key) === tail) {
        this.lockTails.delete(key);
      }
    }
  }

  private async readCounter(key: string, nowMs: number): Promise<number> {
    const cached = this.counters.get(key);
    if (cached !== undefined) {
      if (cached.expiresAtMs > nowMs) {
        return cached.count;
      }
      this.counters.delete(key);
      return 0;
    }
    const stored = await this.state.storage.get<StoredRateLimitBucket>(counterStorageKey(key));
    if (stored && stored.expiresAtMs > nowMs && Number.isSafeInteger(stored.count) && stored.count > 0) {
      this.counters.set(key, stored);
      return stored.count;
    }
    return 0;
  }

  private pruneExpiredCounters(nowMs: number): void {
    if (this.counters.size <= 1024) return;
    for (const [key, entry] of this.counters) {
      if (entry.expiresAtMs <= nowMs) {
        this.counters.delete(key);
      }
    }
  }

  private async handleRateLimit(request: Request): Promise<Response> {
    let raw: unknown;
    try {
      raw = await request.json();
    } catch {
      return jsonResponse({ error: "Invalid JSON body" }, 400);
    }
    if (!isRecord(raw) || !Array.isArray(raw.keys) || raw.keys.length === 0) {
      return jsonResponse({ error: "keys must be a non-empty array" }, 400);
    }
    const buckets: RateLimitBucketRequest[] = [];
    for (const entry of raw.keys) {
      if (
        !isRecord(entry) ||
        typeof entry.key !== "string" ||
        !entry.key.trim() ||
        typeof entry.limit !== "number" ||
        !Number.isInteger(entry.limit) ||
        entry.limit <= 0 ||
        typeof entry.windowSeconds !== "number" ||
        !Number.isFinite(entry.windowSeconds) ||
        entry.windowSeconds <= 0
      ) {
        return jsonResponse({ error: "Invalid rate-limit bucket" }, 400);
      }
      buckets.push({
        key: entry.key.trim(),
        limit: entry.limit,
        windowSeconds: entry.windowSeconds,
      });
    }
    const nowMs =
      typeof raw.nowMs === "number" && Number.isFinite(raw.nowMs) ? raw.nowMs : Date.now();

    const decision = await this.runRateLimitCritical(async () => {
      const primary = buckets[0]!;
      let limit = primary.limit;
      let maxResetAtMs = 0;
      const currentCounts: Array<{
        readonly bucket: RateLimitBucketRequest;
        readonly count: number;
        readonly resetAtMs: number;
      }> = [];

      for (const bucket of buckets) {
        const windowMs = bucket.windowSeconds * 1000;
        const windowId = Math.floor(nowMs / windowMs);
        const resetAtMs = (windowId + 1) * windowMs;
        if (resetAtMs > maxResetAtMs) {
          maxResetAtMs = resetAtMs;
        }
        if (bucket.limit < limit) {
          limit = bucket.limit;
        }
        const count = await this.readCounter(bucket.key, nowMs);
        currentCounts.push({ bucket, count, resetAtMs });
      }

      const resetAtSeconds = Math.ceil(maxResetAtMs / 1000);
      for (const entry of currentCounts) {
        if (entry.count >= entry.bucket.limit) {
          const retryAfterSeconds = Math.max(1, Math.ceil((entry.resetAtMs - nowMs) / 1000));
          return {
            allowed: false,
            limit: entry.bucket.limit,
            remaining: 0,
            resetAtSeconds: Math.ceil(entry.resetAtMs / 1000),
            retryAfterSeconds,
          } satisfies RateLimitDecision;
        }
      }

      const updates: Record<string, StoredRateLimitBucket> = {};
      let minRemaining = Number.POSITIVE_INFINITY;
      for (const entry of currentCounts) {
        const nextCount = entry.count + 1;
        const record: StoredRateLimitBucket = {
          count: nextCount,
          expiresAtMs: entry.resetAtMs + 60_000,
        };
        this.counters.set(entry.bucket.key, record);
        updates[counterStorageKey(entry.bucket.key)] = record;
        const bucketRemaining = Math.max(0, entry.bucket.limit - nextCount);
        if (bucketRemaining < minRemaining) {
          minRemaining = bucketRemaining;
        }
      }

      await this.state.storage.put(updates);
      this.pruneExpiredCounters(nowMs);

      return {
        allowed: true,
        limit,
        remaining: Number.isFinite(minRemaining) ? minRemaining : 0,
        resetAtSeconds,
        retryAfterSeconds: 0,
      } satisfies RateLimitDecision;
    });

    return jsonResponse(decision, 200);
  }

  private async readLock(key: string): Promise<StoredSignoffLock | null> {
    const cached = this.locks.get(key);
    if (cached !== undefined) {
      return cached;
    }
    const stored = await this.state.storage.get<StoredSignoffLock>(lockStorageKey(key));
    if (stored && typeof stored.token === "string" && typeof stored.expiresAtMs === "number") {
      this.locks.set(key, stored);
      return stored;
    }
    return null;
  }

  private enqueueWaiter(key: string, delayMs: number): Promise<void> {
    return new Promise<void>((resolve) => {
      const queue = this.lockWaiters.get(key) ?? [];
      let settled = false;
      const entry: LockWaiter = {
        wake: () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve();
        },
      };
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        const current = this.lockWaiters.get(key);
        if (current) {
          const index = current.indexOf(entry);
          if (index !== -1) current.splice(index, 1);
          if (current.length === 0) this.lockWaiters.delete(key);
        }
        resolve();
      }, delayMs);
      queue.push(entry);
      this.lockWaiters.set(key, queue);
    });
  }

  private notifyWaiters(key: string): void {
    const queue = this.lockWaiters.get(key);
    if (!queue || queue.length === 0) return;
    const next = queue.shift();
    if (queue.length === 0) {
      this.lockWaiters.delete(key);
    }
    next?.wake();
  }

  private async handleAcquireSignoffLock(request: Request): Promise<Response> {
    let raw: unknown;
    try {
      raw = await request.json();
    } catch {
      return jsonResponse({ error: "Invalid JSON body" }, 400);
    }
    if (!isRecord(raw) || typeof raw.key !== "string" || !raw.key.trim()) {
      return jsonResponse({ error: "key is required" }, 400);
    }
    const key = raw.key.trim();
    const rawTtl = typeof raw.ttlMs === "number" && Number.isFinite(raw.ttlMs) ? raw.ttlMs : DEFAULT_LOCK_TTL_MS;
    const rawWait = typeof raw.waitMs === "number" && Number.isFinite(raw.waitMs) ? raw.waitMs : DEFAULT_LOCK_WAIT_MS;
    const ttlMs = Math.max(1000, Math.min(MAX_LOCK_TTL_MS, Math.floor(rawTtl)));
    const waitMs = Math.max(0, Math.min(MAX_LOCK_WAIT_MS, Math.floor(rawWait)));

    const deadline = Date.now() + waitMs;
    for (;;) {
      const step = await this.runLockCritical(key, async () => {
        const now = Date.now();
        const existing = await this.readLock(key);
        if (!existing || existing.expiresAtMs <= now) {
          const token = randomHex(16);
          const next: StoredSignoffLock = {
            token,
            expiresAtMs: now + ttlMs,
          };
          this.locks.set(key, next);
          await this.state.storage.put(lockStorageKey(key), next);
          return { acquired: true as const, token };
        }
        const remainingWait = deadline - now;
        if (remainingWait <= 0) {
          return { acquired: false as const, waitPromise: null };
        }
        const delayMs = Math.max(1, Math.min(remainingWait, existing.expiresAtMs - now));
        return {
          acquired: false as const,
          waitPromise: this.enqueueWaiter(key, delayMs),
        };
      });

      if (step.acquired) {
        return jsonResponse({ acquired: true, token: step.token }, 200);
      }
      if (!step.waitPromise) {
        return jsonResponse({ acquired: false, error: "Signoff lock timeout" }, 409);
      }
      await step.waitPromise;
    }
  }

  private async handleReleaseSignoffLock(request: Request): Promise<Response> {
    let raw: unknown;
    try {
      raw = await request.json();
    } catch {
      return jsonResponse({ error: "Invalid JSON body" }, 400);
    }
    if (
      !isRecord(raw) ||
      typeof raw.key !== "string" ||
      !raw.key.trim() ||
      typeof raw.token !== "string" ||
      !raw.token.trim()
    ) {
      return jsonResponse({ error: "key and token are required" }, 400);
    }
    const key = raw.key.trim();
    const token = raw.token.trim();

    const released = await this.runLockCritical(key, async () => {
      const existing = await this.readLock(key);
      if (!existing || existing.token !== token) {
        return false;
      }
      this.locks.delete(key);
      await this.state.storage.delete(lockStorageKey(key));
      this.notifyWaiters(key);
      return true;
    });

    return jsonResponse({ released }, 200);
  }
}
