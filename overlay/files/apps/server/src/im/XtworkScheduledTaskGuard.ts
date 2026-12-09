// @effect-diagnostics nodeBuiltinImport:off globalTimers:off globalDate:off globalDateInEffect:off globalJsonInEffect:off effectTryWithoutCatch:off globalErrorInEffectCatch:off globalErrorInEffectFailure:off effectFnOpportunity:off deterministicKeys:off matchBooleanToIsSuccess:off
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export type ScheduledTaskConcurrencyPolicy = "forbid" | "forbid_unarchived" | "allow";

export const DEFAULT_CONCURRENCY_POLICY: ScheduledTaskConcurrencyPolicy = "forbid";
export const DEFAULT_MAX_CONSECUTIVE_FAILURES = 5;
export const MIN_CONSECUTIVE_FAILURES = 1;
export const MAX_CONSECUTIVE_FAILURES = 20;

export const HUMAN_ENABLE_REQUIRED_ERROR =
  "Enabling or re-enabling a scheduled task requires human confirmation in Settings -> Scheduled Tasks.";

export interface ScheduledTaskGuardRecord {
  readonly taskId: string;
  readonly concurrencyPolicy: ScheduledTaskConcurrencyPolicy;
  readonly consecutiveFailures: number;
  readonly maxConsecutiveFailures: number;
  readonly circuitOpen: boolean;
  readonly circuitOpenedAt: string | null;
  readonly circuitReason: string | null;
  readonly lastSpawnedThreadId: string | null;
  readonly lastSkippedAt: string | null;
  readonly lastSkipReason: string | null;
  readonly humanEnableRequired: boolean;
  readonly updatedAt: string;
}

interface GuardRow {
  readonly taskId: string;
  readonly concurrencyPolicy: string;
  readonly consecutiveFailures: number;
  readonly maxConsecutiveFailures: number;
  readonly circuitOpen: number;
  readonly circuitOpenedAt: string | null;
  readonly circuitReason: string | null;
  readonly lastSpawnedThreadId: string | null;
  readonly lastSkippedAt: string | null;
  readonly lastSkipReason: string | null;
  readonly humanEnableRequired: number;
  readonly updatedAt: string;
}

export function normalizeConcurrencyPolicy(raw: unknown): ScheduledTaskConcurrencyPolicy {
  if (raw === "allow" || raw === "forbid" || raw === "forbid_unarchived") {
    return raw;
  }
  return DEFAULT_CONCURRENCY_POLICY;
}

export function sanitizeMaxConsecutiveFailures(raw: unknown): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) {
    return DEFAULT_MAX_CONSECUTIVE_FAILURES;
  }
  const rounded = Math.trunc(raw);
  return Math.max(MIN_CONSECUTIVE_FAILURES, Math.min(MAX_CONSECUTIVE_FAILURES, rounded));
}

export function defaultScheduledTaskGuard(taskId: string, nowIso = ""): ScheduledTaskGuardRecord {
  return {
    taskId,
    concurrencyPolicy: DEFAULT_CONCURRENCY_POLICY,
    consecutiveFailures: 0,
    maxConsecutiveFailures: DEFAULT_MAX_CONSECUTIVE_FAILURES,
    circuitOpen: false,
    circuitOpenedAt: null,
    circuitReason: null,
    lastSpawnedThreadId: null,
    lastSkippedAt: null,
    lastSkipReason: null,
    humanEnableRequired: false,
    updatedAt: nowIso,
  };
}

function rowToGuard(row: GuardRow): ScheduledTaskGuardRecord {
  return {
    taskId: row.taskId,
    concurrencyPolicy: normalizeConcurrencyPolicy(row.concurrencyPolicy),
    consecutiveFailures: Math.max(0, Number(row.consecutiveFailures ?? 0)),
    maxConsecutiveFailures: sanitizeMaxConsecutiveFailures(Number(row.maxConsecutiveFailures ?? 5)),
    circuitOpen: Number(row.circuitOpen ?? 0) === 1,
    circuitOpenedAt: row.circuitOpenedAt ?? null,
    circuitReason: row.circuitReason ?? null,
    lastSpawnedThreadId: row.lastSpawnedThreadId ?? null,
    lastSkippedAt: row.lastSkippedAt ?? null,
    lastSkipReason: row.lastSkipReason ?? null,
    humanEnableRequired: Number(row.humanEnableRequired ?? 0) === 1,
    updatedAt: row.updatedAt,
  };
}

export function evaluateForbidSkip(input: {
  readonly policy: ScheduledTaskConcurrencyPolicy;
  readonly threadShell: {
    readonly deletedAt?: unknown;
    readonly archivedAt?: unknown;
    readonly settledAt?: unknown;
    readonly activeRunId?: unknown;
    readonly status?: string;
    readonly pendingRuntimeRequest?: unknown;
  } | null;
  readonly hasActiveOrQueuedRun: boolean;
}): { readonly skip: boolean; readonly reason: string | null } {
  if (input.policy === "allow") {
    return { skip: false, reason: null };
  }
  const shell = input.threadShell;
  if (!shell || shell.deletedAt != null) {
    return { skip: false, reason: null };
  }
  const running =
    input.hasActiveOrQueuedRun ||
    shell.activeRunId != null ||
    shell.status === "running" ||
    shell.status === "starting";
  if (running) {
    return { skip: true, reason: "Forbid policy skipped run because previous execution is still active." };
  }
  if (shell.pendingRuntimeRequest != null) {
    return {
      skip: true,
      reason: "Forbid policy skipped run because previous execution is awaiting approval or input.",
    };
  }
  if (
    input.policy === "forbid_unarchived" &&
    shell.archivedAt == null &&
    shell.settledAt == null
  ) {
    return {
      skip: true,
      reason: "Forbid policy skipped run because previous spawned thread is still open.",
    };
  }
  return { skip: false, reason: null };
}

export function evaluateCircuitOutcome(input: {
  readonly consecutiveFailures: number;
  readonly maxConsecutiveFailures: number;
  readonly status: "succeeded" | "failed";
  readonly error: string | null;
}): {
  readonly nextConsecutiveFailures: number;
  readonly tripped: boolean;
  readonly circuitReason: string | null;
} {
  if (input.status === "succeeded") {
    return {
      nextConsecutiveFailures: 0,
      tripped: false,
      circuitReason: null,
    };
  }
  const limit = sanitizeMaxConsecutiveFailures(input.maxConsecutiveFailures);
  const nextCount = Math.max(0, Math.trunc(input.consecutiveFailures)) + 1;
  const tripped = nextCount >= limit;
  const detail = input.error?.trim() ? ` (${input.error.trim().slice(0, 200)})` : "";
  return {
    nextConsecutiveFailures: nextCount,
    tripped,
    circuitReason: tripped
      ? `Auto-paused after ${nextCount} consecutive failures${detail}`
      : null,
  };
}

export function evaluateAgentScheduledTaskEnable(input: {
  readonly isCreate: boolean;
  readonly existingEnabled: boolean;
  readonly requestedEnabled: boolean;
  readonly guard: Pick<ScheduledTaskGuardRecord, "circuitOpen" | "humanEnableRequired"> | null;
}): {
  readonly allowed: boolean;
  readonly effectiveEnabled: boolean;
  readonly markHumanEnableRequired: boolean;
  readonly error?: string;
} {
  if (input.isCreate) {
    return {
      allowed: true,
      effectiveEnabled: false,
      markHumanEnableRequired: true,
    };
  }
  if (
    input.requestedEnabled &&
    (!input.existingEnabled || input.guard?.circuitOpen === true || input.guard?.humanEnableRequired === true)
  ) {
    return {
      allowed: false,
      effectiveEnabled: false,
      markHumanEnableRequired: false,
      error: HUMAN_ENABLE_REQUIRED_ERROR,
    };
  }
  return {
    allowed: true,
    effectiveEnabled: input.requestedEnabled,
    markHumanEnableRequired: false,
  };
}

export const makeScheduledTaskGuard = Effect.fnUntraced(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`CREATE TABLE IF NOT EXISTS xtwork_scheduled_task_guards (
    task_id TEXT PRIMARY KEY,
    concurrency_policy TEXT NOT NULL DEFAULT 'forbid',
    consecutive_failures INTEGER NOT NULL DEFAULT 0,
    max_consecutive_failures INTEGER NOT NULL DEFAULT 5,
    circuit_open INTEGER NOT NULL DEFAULT 0,
    circuit_opened_at TEXT,
    circuit_reason TEXT,
    last_spawned_thread_id TEXT,
    last_skipped_at TEXT,
    last_skip_reason TEXT,
    human_enable_required INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL
  )`;

  const getGuard = (taskId: string) =>
    sql<GuardRow>`
      SELECT task_id AS "taskId",
        concurrency_policy AS "concurrencyPolicy",
        consecutive_failures AS "consecutiveFailures",
        max_consecutive_failures AS "maxConsecutiveFailures",
        circuit_open AS "circuitOpen",
        circuit_opened_at AS "circuitOpenedAt",
        circuit_reason AS "circuitReason",
        last_spawned_thread_id AS "lastSpawnedThreadId",
        last_skipped_at AS "lastSkippedAt",
        last_skip_reason AS "lastSkipReason",
        human_enable_required AS "humanEnableRequired",
        updated_at AS "updatedAt"
      FROM xtwork_scheduled_task_guards
      WHERE task_id = ${taskId}
    `.pipe(Effect.map(([row]) => (row ? rowToGuard(row) : null)));

  const getOrDefaultGuard = (taskId: string) =>
    getGuard(taskId).pipe(Effect.map((row) => row ?? defaultScheduledTaskGuard(taskId)));

  const listGuards = () =>
    sql<GuardRow>`
      SELECT task_id AS "taskId",
        concurrency_policy AS "concurrencyPolicy",
        consecutive_failures AS "consecutiveFailures",
        max_consecutive_failures AS "maxConsecutiveFailures",
        circuit_open AS "circuitOpen",
        circuit_opened_at AS "circuitOpenedAt",
        circuit_reason AS "circuitReason",
        last_spawned_thread_id AS "lastSpawnedThreadId",
        last_skipped_at AS "lastSkippedAt",
        last_skip_reason AS "lastSkipReason",
        human_enable_required AS "humanEnableRequired",
        updated_at AS "updatedAt"
      FROM xtwork_scheduled_task_guards
    `.pipe(Effect.map((rows) => rows.map(rowToGuard)));

  const ensureRow = (taskId: string, nowIso: string) =>
    sql`
      INSERT OR IGNORE INTO xtwork_scheduled_task_guards (
        task_id, concurrency_policy, consecutive_failures, max_consecutive_failures,
        circuit_open, human_enable_required, updated_at
      ) VALUES (
        ${taskId}, ${DEFAULT_CONCURRENCY_POLICY}, 0, ${DEFAULT_MAX_CONSECUTIVE_FAILURES},
        0, 0, ${nowIso}
      )
    `.pipe(Effect.asVoid);

  const updateGuardPolicy = Effect.fnUntraced(function* (input: {
    readonly taskId: string;
    readonly concurrencyPolicy?: ScheduledTaskConcurrencyPolicy;
    readonly maxConsecutiveFailures?: number;
  }) {
    const nowIso = new Date().toISOString();
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* ensureRow(input.taskId, nowIso);
        const current = yield* getOrDefaultGuard(input.taskId);
        const nextPolicy =
          input.concurrencyPolicy !== undefined
            ? normalizeConcurrencyPolicy(input.concurrencyPolicy)
            : current.concurrencyPolicy;
        const nextLimit =
          input.maxConsecutiveFailures !== undefined
            ? sanitizeMaxConsecutiveFailures(input.maxConsecutiveFailures)
            : current.maxConsecutiveFailures;
        yield* sql`
          UPDATE xtwork_scheduled_task_guards
          SET concurrency_policy = ${nextPolicy},
              max_consecutive_failures = ${nextLimit},
              updated_at = ${nowIso}
          WHERE task_id = ${input.taskId}
        `;
        return yield* getOrDefaultGuard(input.taskId);
      }),
    );
  });

  const recordSpawnedThread = Effect.fnUntraced(function* (input: {
    readonly taskId: string;
    readonly threadId: string;
  }) {
    const nowIso = new Date().toISOString();
    yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* ensureRow(input.taskId, nowIso);
        yield* sql`
          UPDATE xtwork_scheduled_task_guards
          SET last_spawned_thread_id = ${input.threadId},
              updated_at = ${nowIso}
          WHERE task_id = ${input.taskId}
        `;
      }),
    );
  });

  const recordSkip = Effect.fnUntraced(function* (input: {
    readonly taskId: string;
    readonly reason: string;
  }) {
    const nowIso = new Date().toISOString();
    yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* ensureRow(input.taskId, nowIso);
        yield* sql`
          UPDATE xtwork_scheduled_task_guards
          SET last_skipped_at = ${nowIso},
              last_skip_reason = ${input.reason},
              updated_at = ${nowIso}
          WHERE task_id = ${input.taskId}
        `;
      }),
    );
  });

  const markHumanEnableRequired = Effect.fnUntraced(function* (taskId: string) {
    const nowIso = new Date().toISOString();
    yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* ensureRow(taskId, nowIso);
        yield* sql`
          UPDATE xtwork_scheduled_task_guards
          SET human_enable_required = 1,
              updated_at = ${nowIso}
          WHERE task_id = ${taskId}
        `;
      }),
    );
  });

  const resetCircuitAndClearHumanGate = Effect.fnUntraced(function* (taskId: string) {
    const nowIso = new Date().toISOString();
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* ensureRow(taskId, nowIso);
        yield* sql`
          UPDATE xtwork_scheduled_task_guards
          SET consecutive_failures = 0,
              circuit_open = 0,
              circuit_opened_at = NULL,
              circuit_reason = NULL,
              human_enable_required = 0,
              updated_at = ${nowIso}
          WHERE task_id = ${taskId}
        `;
        return yield* getOrDefaultGuard(taskId);
      }),
    );
  });

  const recordRunResult = Effect.fnUntraced(function* (input: {
    readonly taskId: string;
    readonly status: "succeeded" | "failed";
    readonly error: string | null;
    readonly nowIso?: string;
  }) {
    const nowIso = input.nowIso ?? new Date().toISOString();
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* ensureRow(input.taskId, nowIso);
        const current = yield* getOrDefaultGuard(input.taskId);
        const outcome = evaluateCircuitOutcome({
          consecutiveFailures: current.consecutiveFailures,
          maxConsecutiveFailures: current.maxConsecutiveFailures,
          status: input.status,
          error: input.error,
        });
        if (input.status === "succeeded") {
          yield* sql`
            UPDATE xtwork_scheduled_task_guards
            SET consecutive_failures = 0,
                circuit_open = 0,
                circuit_opened_at = NULL,
                circuit_reason = NULL,
                updated_at = ${nowIso}
            WHERE task_id = ${input.taskId}
          `;
        } else if (outcome.tripped) {
          yield* sql`
            UPDATE xtwork_scheduled_task_guards
            SET consecutive_failures = ${outcome.nextConsecutiveFailures},
                circuit_open = 1,
                circuit_opened_at = COALESCE(circuit_opened_at, ${nowIso}),
                circuit_reason = ${outcome.circuitReason},
                human_enable_required = 1,
                updated_at = ${nowIso}
            WHERE task_id = ${input.taskId}
          `;
          yield* sql`
            UPDATE scheduled_tasks
            SET enabled = 0,
                next_run_at = NULL,
                last_run_error = ${outcome.circuitReason},
                updated_at = ${nowIso}
            WHERE task_id = ${input.taskId}
          `.pipe(Effect.ignore);
        } else {
          yield* sql`
            UPDATE xtwork_scheduled_task_guards
            SET consecutive_failures = ${outcome.nextConsecutiveFailures},
                updated_at = ${nowIso}
            WHERE task_id = ${input.taskId}
          `;
        }
        const guard = yield* getOrDefaultGuard(input.taskId);
        return { guard, tripped: outcome.tripped };
      }),
    );
  });

  const deleteGuard = (taskId: string) =>
    sql`DELETE FROM xtwork_scheduled_task_guards WHERE task_id = ${taskId}`.pipe(Effect.asVoid);

  return {
    getGuard,
    getOrDefaultGuard,
    listGuards,
    updateGuardPolicy,
    recordSpawnedThread,
    recordSkip,
    markHumanEnableRequired,
    resetCircuitAndClearHumanGate,
    recordRunResult,
    deleteGuard,
  };
});

export type ScheduledTaskGuardStore = Effect.Success<ReturnType<typeof makeScheduledTaskGuard>>;
