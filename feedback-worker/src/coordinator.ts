import type { RateLimitBucketRequest, RateLimitDecision } from "./types.ts";

type StoredRateLimitBucket = {
  readonly count: number;
  readonly expiresAtMs: number;
};

type StoredSignoffLock = {
  readonly leaseToken: string;
  readonly sequence: number;
  readonly expiresAtMs: number;
};

type LockWaiter = {
  readonly wake: () => void;
};

const DEFAULT_LOCK_TTL_MS = 45_000;
const DEFAULT_LOCK_WAIT_MS = 15_000;
const MIN_LOCK_TTL_MS = 100;
const MAX_LOCK_TTL_MS = 60_000;
const MAX_LOCK_WAIT_MS = 30_000;
const STORAGE_PRUNE_INTERVAL_MS = 60_000;
const STORAGE_DELETE_BATCH_SIZE = 128;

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

function lockSequenceStorageKey(key: string): string {
  return `lockseq:${key}`;
}

function readRequestedLeaseToken(raw: Record<string, unknown>): string | null {
  if (typeof raw.leaseToken === "string" && raw.leaseToken.trim()) {
    return raw.leaseToken.trim();
  }
  if (typeof raw.token === "string" && raw.token.trim()) {
    return raw.token.trim();
  }
  return null;
}

export class FeedbackCoordinator implements DurableObject {
  private readonly state: DurableObjectState;
  private readonly counters = new Map<string, StoredRateLimitBucket>();
  private readonly locks = new Map<string, StoredSignoffLock>();
  private readonly lockSequences = new Map<string, number>();
  private readonly lockWaiters = new Map<string, LockWaiter[]>();
  private rateLimitTail: Promise<unknown> = Promise.resolve();
  private readonly lockTails = new Map<string, Promise<unknown>>();
  private hasPrunedStorage = false;
  private lastStoragePruneMs = 0;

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
    if (request.method === "POST" && url.pathname === "/signoff-lock/verify") {
      return this.handleVerifySignoffLock(request);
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
    const storageKey = counterStorageKey(key);
    const cached = this.counters.get(key);
    if (cached !== undefined) {
      if (cached.expiresAtMs > nowMs) {
        return cached.count;
      }
      this.counters.delete(key);
      await this.state.storage.delete(storageKey);
      return 0;
    }
    const stored = await this.state.storage.get<StoredRateLimitBucket>(storageKey);
    if (stored !== undefined) {
      if (stored.expiresAtMs > nowMs && Number.isSafeInteger(stored.count) && stored.count > 0) {
        this.counters.set(key, stored);
        return stored.count;
      }
      await this.state.storage.delete(storageKey);
    }
    return 0;
  }

  private async pruneExpiredCounters(nowMs: number): Promise<void> {
    const expiredStorageKeys = new Set<string>();
    for (const [key, entry] of this.counters) {
      if (entry.expiresAtMs <= nowMs) {
        this.counters.delete(key);
        expiredStorageKeys.add(counterStorageKey(key));
      }
    }

    if (
      (!this.hasPrunedStorage || nowMs - this.lastStoragePruneMs >= STORAGE_PRUNE_INTERVAL_MS) &&
      typeof this.state.storage.list === "function"
    ) {
      this.hasPrunedStorage = true;
      this.lastStoragePruneMs = nowMs;
      const stored = await this.state.storage.list<StoredRateLimitBucket>({ prefix: "rl:" });
      for (const [storageKey, entry] of stored) {
        if (!entry || typeof entry.expiresAtMs !== "number" || entry.expiresAtMs <= nowMs) {
          expiredStorageKeys.add(storageKey);
          if (storageKey.startsWith("rl:")) {
            this.counters.delete(storageKey.slice(3));
          }
        }
      }
    }

    if (expiredStorageKeys.size > 0) {
      const keys = Array.from(expiredStorageKeys);
      for (let offset = 0; offset < keys.length; offset += STORAGE_DELETE_BATCH_SIZE) {
        await this.state.storage.delete(keys.slice(offset, offset + STORAGE_DELETE_BATCH_SIZE));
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
      await this.pruneExpiredCounters(nowMs);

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
    const stored = await this.state.storage.get<Record<string, unknown>>(lockStorageKey(key));
    if (stored && typeof stored.expiresAtMs === "number") {
      const leaseToken =
        typeof stored.leaseToken === "string"
          ? stored.leaseToken
          : typeof stored.token === "string"
            ? stored.token
            : null;
      if (leaseToken) {
        const normalized: StoredSignoffLock = {
          leaseToken,
          sequence:
            typeof stored.sequence === "number" && Number.isSafeInteger(stored.sequence)
              ? stored.sequence
              : 0,
          expiresAtMs: stored.expiresAtMs,
        };
        this.locks.set(key, normalized);
        return normalized;
      }
    }
    return null;
  }

  private async nextLockSequence(key: string): Promise<number> {
    let current = this.lockSequences.get(key);
    if (current === undefined) {
      const stored = await this.state.storage.get<number>(lockSequenceStorageKey(key));
      current = typeof stored === "number" && Number.isSafeInteger(stored) && stored > 0 ? stored : 0;
    }
    const next = current + 1;
    this.lockSequences.set(key, next);
    return next;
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
    const ttlMs = Math.max(MIN_LOCK_TTL_MS, Math.min(MAX_LOCK_TTL_MS, Math.floor(rawTtl)));
    const waitMs = Math.max(0, Math.min(MAX_LOCK_WAIT_MS, Math.floor(rawWait)));
    const renewToken = readRequestedLeaseToken(raw);

    if (renewToken !== null) {
      const renewed = await this.runLockCritical(key, async () => {
        const now = Date.now();
        const existing = await this.readLock(key);
        if (!existing || existing.leaseToken !== renewToken || existing.expiresAtMs <= now) {
          return null;
        }
        const next: StoredSignoffLock = {
          leaseToken: existing.leaseToken,
          sequence: existing.sequence,
          expiresAtMs: now + ttlMs,
        };
        this.locks.set(key, next);
        await this.state.storage.put(lockStorageKey(key), next);
        return next;
      });
      if (!renewed) {
        return jsonResponse({ acquired: false, error: "Signoff lock lease expired or superseded" }, 409);
      }
      return jsonResponse(
        {
          acquired: true,
          token: renewed.leaseToken,
          leaseToken: renewed.leaseToken,
          sequence: renewed.sequence,
          expiresAtMs: renewed.expiresAtMs,
        },
        200,
      );
    }

    const deadline = Date.now() + waitMs;
    for (;;) {
      const step = await this.runLockCritical(key, async () => {
        const now = Date.now();
        const existing = await this.readLock(key);
        if (!existing || existing.expiresAtMs <= now) {
          const sequence = await this.nextLockSequence(key);
          const leaseToken = `${sequence}:${randomHex(16)}`;
          const next: StoredSignoffLock = {
            leaseToken,
            sequence,
            expiresAtMs: now + ttlMs,
          };
          this.locks.set(key, next);
          await this.state.storage.put({
            [lockStorageKey(key)]: next,
            [lockSequenceStorageKey(key)]: sequence,
          });
          return { acquired: true as const, lock: next };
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
        return jsonResponse(
          {
            acquired: true,
            token: step.lock.leaseToken,
            leaseToken: step.lock.leaseToken,
            sequence: step.lock.sequence,
            expiresAtMs: step.lock.expiresAtMs,
          },
          200,
        );
      }
      if (!step.waitPromise) {
        return jsonResponse({ acquired: false, error: "Signoff lock timeout" }, 409);
      }
      await step.waitPromise;
    }
  }

  private async handleVerifySignoffLock(request: Request): Promise<Response> {
    let raw: unknown;
    try {
      raw = await request.json();
    } catch {
      return jsonResponse({ error: "Invalid JSON body" }, 400);
    }
    if (!isRecord(raw) || typeof raw.key !== "string" || !raw.key.trim()) {
      return jsonResponse({ error: "key and leaseToken are required" }, 400);
    }
    const key = raw.key.trim();
    const leaseToken = readRequestedLeaseToken(raw);
    if (!leaseToken) {
      return jsonResponse({ error: "key and leaseToken are required" }, 400);
    }

    const verification = await this.runLockCritical(key, async () => {
      const now = Date.now();
      const existing = await this.readLock(key);
      if (!existing || existing.leaseToken !== leaseToken || existing.expiresAtMs <= now) {
        return { valid: false, expiresAtMs: 0 };
      }
      return { valid: true, expiresAtMs: existing.expiresAtMs };
    });

    return jsonResponse(verification, 200);
  }

  private async handleReleaseSignoffLock(request: Request): Promise<Response> {
    let raw: unknown;
    try {
      raw = await request.json();
    } catch {
      return jsonResponse({ error: "Invalid JSON body" }, 400);
    }
    if (!isRecord(raw) || typeof raw.key !== "string" || !raw.key.trim()) {
      return jsonResponse({ error: "key and leaseToken are required" }, 400);
    }
    const key = raw.key.trim();
    const leaseToken = readRequestedLeaseToken(raw);
    if (!leaseToken) {
      return jsonResponse({ error: "key and leaseToken are required" }, 400);
    }

    const released = await this.runLockCritical(key, async () => {
      const now = Date.now();
      const existing = await this.readLock(key);
      if (!existing || existing.leaseToken !== leaseToken) {
        return false;
      }
      const wasActive = existing.expiresAtMs > now;
      this.locks.delete(key);
      await this.state.storage.delete(lockStorageKey(key));
      this.notifyWaiters(key);
      return wasActive;
    });

    return jsonResponse({ released }, 200);
  }
}
