import { CommandId, RunId, ThreadId } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import type { EffectOutboxV2 } from "../orchestration-v2/EffectOutbox.ts";
import type { OrchestratorV2 } from "../orchestration-v2/Orchestrator.ts";
import type { ProjectionStoreV2 } from "../orchestration-v2/ProjectionStore.ts";
import type { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import type { ManagedProjectFolders } from "../project/ManagedProjectFolders.ts";
import type { ProjectService } from "../project/ProjectService.ts";
import {
  disableXtworkCheckoutLeaseGate,
  enableXtworkCheckoutLeaseGate,
  isXtworkCheckoutLeaseGateEnabled,
} from "./XtworkCheckoutLeaseGate.ts";
import { ImError, imError } from "./XtworkImSecurity.ts";
import type { LeaderStore } from "./XtworkLeaderStore.ts";
import {
  TASK_ROW_COLUMNS_SQL,
  isCancelledInitialLaunchRun,
  type LeaderTaskQueue,
  type LeaderTaskRecord,
  type TaskRow,
  type TaskThreadBinding,
  type TaskWaitingReason,
  type WorkspaceMode,
} from "./XtworkLeaderTaskQueue.ts";

export const MAX_BACKGROUND_SLOTS = 3;
export const DEFAULT_EXECUTION_TIMEOUT_MS = 15 * 60 * 1000;
export const DEFAULT_FORCE_STOP_GRACE_MS = 5_000;
export const DEFAULT_SWEEP_INTERVAL_MS = 2_000;

export type LeaseState = "waiting" | "held" | "stopping";
export type LeaseStopReason = "timeout" | "user";
export type LeaseKind = "user" | "work_thread" | "proactive_auto";

export interface EnqueueRunLeaseInput {
  readonly threadId: string;
  readonly runId: string;
  readonly initialState?: "waiting" | "held";
  readonly checkoutKeyOverride?: string;
  readonly deferSchedule?: boolean;
  readonly userMessageId?: string | null;
  readonly leaseKind?: LeaseKind;
  readonly workspaceMode?: WorkspaceMode;
}

export interface RunLeaseRecord {
  readonly ticket: number;
  readonly threadId: string;
  readonly runId: string;
  readonly taskId: string | null;
  readonly checkoutKey: string;
  readonly workspaceMode: WorkspaceMode;
  readonly state: LeaseState;
  readonly slot: number | null;
  readonly admittedAt: number | null;
  readonly stopReason: LeaseStopReason | null;
  readonly leaseKind: LeaseKind;
}

export interface RunStopInspection {
  readonly runTerminal: boolean;
  readonly hasRunningProviderTurn: boolean;
  readonly confirmed?: boolean;
}

export interface StopRequestResult {
  readonly found: boolean;
  readonly state: LeaseState | null;
  readonly released: boolean;
  readonly escalated: boolean;
}

type LeaseRow = {
  readonly ticket: number;
  readonly threadId: string;
  readonly runId: string;
  readonly taskId: string | null;
  readonly checkoutKey: string;
  readonly workspaceMode: string;
  readonly state: string;
  readonly slot: number | null;
  readonly admittedAt: number | null;
  readonly stopReason: string | null;
  readonly leaseKind?: string | null;
};

type TaskScheduleRow = {
  readonly id: string;
  readonly leaderId: string;
  readonly status: string;
  readonly outcomeKind: string | null;
  readonly waitingReason: string | null;
  readonly runId: string | null;
  readonly lastSyncedRunId: string | null;
  readonly launchMessageId: string | null;
  readonly launchCancelledAt: number | null;
};

function shouldAutoStopWorkRun(
  task: {
    readonly status: string;
    readonly outcomeKind: string | null;
    readonly waitingReason: string | null;
    readonly runId: string | null;
    readonly lastSyncedRunId: string | null;
    readonly launchMessageId: string | null;
    readonly launchCancelledAt: number | null;
  },
  runId: string,
  userMessageId?: string | null,
  hasPreLaunchStopReport = false,
): boolean {
  if (isCancelledInitialLaunchRun(task, { id: runId, userMessageId }, hasPreLaunchStopReport)) {
    return true;
  }
  const runUserMsgId = userMessageId ?? null;
  const isDistinctNewRunMessage =
    runUserMsgId !== null &&
    (runUserMsgId.startsWith("work-continue-msg:") ||
      (task.launchMessageId !== null && runUserMsgId !== task.launchMessageId));
  if (!isDistinctNewRunMessage) {
    const isPreRunCancel =
      task.runId === null &&
      task.lastSyncedRunId === null &&
      (task.status === "cancelled" || task.outcomeKind === "stopped");
    if (isPreRunCancel) {
      return true;
    }
  }
  return (
    task.runId === runId &&
    (task.status === "cancelled" ||
      task.outcomeKind === "stopped" ||
      task.waitingReason === "stopping")
  );
}

export const UNRESOLVED_CHECKOUT_KEY_PREFIX = "unresolved:";

export {
  disableXtworkCheckoutLeaseGate,
  enableXtworkCheckoutLeaseGate,
  isXtworkCheckoutLeaseGateEnabled,
};

function isUnresolvedCheckoutKey(checkoutKey: string): boolean {
  return checkoutKey.startsWith(UNRESOLVED_CHECKOUT_KEY_PREFIX);
}

function isTerminalRunStatus(status: string): boolean {
  return (
    status === "completed" ||
    status === "failed" ||
    status === "cancelled" ||
    status === "interrupted" ||
    status === "rolled_back"
  );
}

function isTerminalProviderTurnStatus(status: string): boolean {
  return (
    status === "completed" ||
    status === "interrupted" ||
    status === "failed" ||
    status === "cancelled"
  );
}

function isStopConfirmed(inspection: RunStopInspection): boolean {
  return (
    inspection.confirmed !== false &&
    inspection.runTerminal &&
    !inspection.hasRunningProviderTurn
  );
}

const nodeFs = process.getBuiltinModule("node:fs") as {
  readonly existsSync: (path: string) => boolean;
  readonly realpathSync: (path: string) => string;
};
const nodePath = process.getBuiltinModule("node:path") as {
  readonly dirname: (path: string) => string;
  readonly join: (...paths: string[]) => string;
  readonly resolve: (...paths: string[]) => string;
};

function tryRealpath(target: string): string | null {
  try {
    return nodeFs.realpathSync(target);
  } catch {
    return null;
  }
}

type GitTopLevelResult =
  | { readonly kind: "git"; readonly path: string }
  | { readonly kind: "none" }
  | { readonly kind: "error" };

function findGitWorktreeTopLevel(startDir: string): GitTopLevelResult {
  let current = startDir;
  while (true) {
    let hasGit = false;
    try {
      hasGit = nodeFs.existsSync(nodePath.join(current, ".git"));
    } catch {
      return { kind: "error" };
    }
    if (hasGit) {
      const resolved = tryRealpath(current);
      if (resolved === null) {
        return { kind: "error" };
      }
      return { kind: "git", path: resolved };
    }
    const parent = nodePath.dirname(current);
    if (parent === current) {
      return { kind: "none" };
    }
    current = parent;
  }
}

export function resolveCheckoutKeyForPath(
  rawPath: string,
  options?: { readonly isScratch?: boolean },
): string | null {
  const real = tryRealpath(rawPath);
  if (real === null) {
    return null;
  }
  if (options?.isScratch === true) {
    return real;
  }
  const gitResult = findGitWorktreeTopLevel(real);
  if (gitResult.kind === "error") {
    return null;
  }
  return gitResult.kind === "git" ? gitResult.path : real;
}

function normalizeExplicitCheckoutKey(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length === 0 || isUnresolvedCheckoutKey(trimmed)) {
    return trimmed;
  }
  return resolveCheckoutKeyForPath(trimmed) ?? trimmed;
}

function hydrateLeaseRow(row: LeaseRow): RunLeaseRecord {
  const leaseKind: LeaseKind =
    row.leaseKind === "proactive_auto"
      ? "proactive_auto"
      : row.leaseKind === "work_thread"
        ? "work_thread"
        : row.taskId !== null && row.taskId !== undefined
          ? "work_thread"
          : "user";
  return {
    ticket: Number(row.ticket),
    threadId: row.threadId,
    runId: row.runId,
    taskId: row.taskId ?? null,
    checkoutKey: row.checkoutKey,
    workspaceMode: row.workspaceMode === "read" ? "read" : "write",
    state: row.state === "held" || row.state === "stopping" ? row.state : "waiting",
    slot: row.slot === null || row.slot === undefined ? null : Number(row.slot),
    admittedAt: row.admittedAt === null || row.admittedAt === undefined ? null : Number(row.admittedAt),
    stopReason: row.stopReason === "timeout" || row.stopReason === "user" ? row.stopReason : null,
    leaseKind,
  };
}

function nextFreeSlot(usedSlots: ReadonlySet<number>): number | null {
  for (let slot = 1; slot <= MAX_BACKGROUND_SLOTS; slot += 1) {
    if (!usedSlots.has(slot)) return slot;
  }
  return null;
}

function leaseMapKey(threadId: string, runId: string): string {
  return `${threadId}:${runId}`;
}

export interface CheckoutSchedulerDeps {
  readonly leaders: LeaderStore;
  readonly taskQueue: LeaderTaskQueue;
  readonly orchestrator?: Pick<
    OrchestratorV2["Service"],
    "dispatch" | "getThreadRecords" | "streamDomainEvents"
  > &
    Partial<Pick<OrchestratorV2["Service"], "getThreadShell">>;
  readonly projection?: Pick<ProjectionStoreV2["Service"], "findThread"> &
    Partial<Pick<ProjectionStoreV2["Service"], "getThreadSnapshot">>;
  readonly effectOutbox?: Pick<EffectOutboxV2["Service"], "notifyAvailable">;
  readonly managedProjects?: Pick<ManagedProjectFolders["Service"], "isScratchProject">;
  readonly projectService?: Pick<ProjectService["Service"], "getById">;
  readonly threadManagement?: Pick<ThreadManagementService["Service"], "forceStopThread">;
  readonly resolveCheckoutKey?: (
    threadId: string,
    boundTask?: TaskThreadBinding,
  ) => Effect.Effect<string | undefined>;
  readonly resolveProjectTitle?: (projectId: string | null) => Effect.Effect<string>;
  readonly onStopSettledInTxn?: (input: {
    readonly task: LeaderTaskRecord;
    readonly runId: string;
    readonly reportKind: "failed" | "stopped";
    readonly projectTitle?: string;
    readonly now: number;
  }) => Effect.Effect<void, ImError>;
  readonly onTasksChanged?: (
    taskIds: readonly string[],
    options?: { readonly wakeReports?: boolean },
  ) => Effect.Effect<void>;
  readonly inspectRunState?: (threadId: string, runId: string) => Effect.Effect<RunStopInspection>;
  readonly executionTimeoutMs?: number;
  readonly forceStopGraceMs?: number;
  readonly sweepIntervalMs?: number;
  readonly now?: () => number;
}

export interface CheckoutScheduler {
  readonly enqueueRunLease: (
    input: EnqueueRunLeaseInput,
  ) => Effect.Effect<RunLeaseRecord | undefined, ImError>;
  readonly schedule: () => Effect.Effect<number, ImError>;
  readonly onRunSettled: (input: {
    readonly threadId: string;
    readonly runId: string;
    readonly deferSchedule?: boolean;
  }) => Effect.Effect<boolean, ImError>;
  readonly requestStop: (input: {
    readonly threadId: string;
    readonly runId: string;
    readonly reason: LeaseStopReason;
    readonly userMessageId?: string | null;
    readonly createIfMissing?: boolean;
  }) => Effect.Effect<StopRequestResult, ImError>;
  readonly stopTask: (
    taskId: string,
    reason?: LeaseStopReason,
  ) => Effect.Effect<StopRequestResult, ImError>;
  readonly confirmAndSettleStop: (
    threadId: string,
    runId: string,
    options?: { readonly deferSchedule?: boolean },
  ) => Effect.Effect<{ readonly released: boolean; readonly escalated: boolean }, ImError>;
  readonly sweep: () => Effect.Effect<void, ImError>;
  readonly beginStartupRecovery: () => Effect.Effect<void>;
  readonly finishStartupRecovery: () => Effect.Effect<void>;
  readonly recoverActiveUserLeases: (options?: {
    readonly strict?: boolean;
  }) => Effect.Effect<void, ImError>;
  readonly recoverOnStartup: (options?: {
    readonly startBackgroundLoops?: boolean;
    readonly strict?: boolean;
    readonly releaseRecoveryFence?: boolean;
  }) => Effect.Effect<void, ImError>;
  readonly shutdown: () => Effect.Effect<void>;
  readonly listLeases: () => Effect.Effect<readonly RunLeaseRecord[], ImError>;
  readonly getLease: (
    threadId: string,
    runId: string,
  ) => Effect.Effect<RunLeaseRecord | undefined, ImError>;
}

export const makeCheckoutScheduler = Effect.fnUntraced(function* (
  deps: CheckoutSchedulerDeps,
) {
  const sql = yield* SqlClient.SqlClient;
  const scheduleLock = Semaphore.makeUnsafe(1);
  const stopLock = Semaphore.makeUnsafe(1);
  const gateOwner = Symbol("xtwork-checkout-lease-gate");
  const executionTimeoutMs = deps.executionTimeoutMs ?? DEFAULT_EXECUTION_TIMEOUT_MS;
  const forceStopGraceMs = deps.forceStopGraceMs ?? DEFAULT_FORCE_STOP_GRACE_MS;
  const sweepIntervalMs = deps.sweepIntervalMs ?? DEFAULT_SWEEP_INTERVAL_MS;
  const stopRequestedAt = new Map<string, number>();
  const forceStopAttempted = new Set<string>();
  const stopGenerationByTicket = new Map<number, number>();
  let stopReservationSeq = 0;
  const runUserMessageIdCache = new Map<string, string>();
  const backgroundFibers: Array<Fiber.Fiber<unknown, unknown>> = [];
  let loopsStarted = false;
  let recoveryFenceActive = false;

  const nowMs = (): Effect.Effect<number> =>
    deps.now ? Effect.sync(deps.now) : Clock.currentTimeMillis;

  const selectLeaseColumns = sql.unsafe(
    'ticket, thread_id AS "threadId", run_id AS "runId", task_id AS "taskId", checkout_key AS "checkoutKey", workspace_mode AS "workspaceMode", state, slot, admitted_at AS "admittedAt", stop_reason AS "stopReason", lease_kind AS "leaseKind"',
  );
  const selectTaskColumns = sql.unsafe(TASK_ROW_COLUMNS_SQL);

  const allowsProactiveSlotColumn = yield* sql
    .withTransaction(
      Effect.gen(function* () {
        yield* sql`
          CREATE TABLE IF NOT EXISTS xtwork_leader_run_leases (
            ticket INTEGER PRIMARY KEY AUTOINCREMENT,
            thread_id TEXT NOT NULL,
            run_id TEXT NOT NULL,
            task_id TEXT REFERENCES xtwork_leader_tasks(id),
            checkout_key TEXT NOT NULL,
            workspace_mode TEXT NOT NULL CHECK(workspace_mode IN ('read','write')),
            state TEXT NOT NULL CHECK(state IN ('waiting','held','stopping')),
            slot INTEGER CHECK(slot BETWEEN 1 AND 3),
            admitted_at INTEGER,
            stop_reason TEXT CHECK(stop_reason IN ('timeout','user')),
            lease_kind TEXT NOT NULL DEFAULT 'user' CHECK(lease_kind IN ('user','work_thread','proactive_auto')),
            UNIQUE(thread_id, run_id),
            CHECK((slot IS NOT NULL) = ((task_id IS NOT NULL OR lease_kind = 'proactive_auto') AND state != 'waiting'))
          )
        `;
        const leaseCols = yield* sql<{ readonly name: string }>`
          PRAGMA table_info(xtwork_leader_run_leases)
        `;
        const initialDdlRows = yield* sql<{ readonly ddl: string | null }>`
          SELECT sql AS ddl
          FROM sqlite_master
          WHERE type = 'table' AND name = 'xtwork_leader_run_leases'
          LIMIT 1
        `;
        const initialDdl = initialDdlRows[0]?.ddl ?? "";
        const hasLeaseKindCol = leaseCols.some((c) => c.name === "lease_kind");
        const needsTableRebuild =
          !hasLeaseKindCol ||
          !initialDdl.toUpperCase().includes("AUTOINCREMENT") ||
          !initialDdl.includes("lease_kind = 'proactive_auto'");
        if (needsTableRebuild) {
          yield* sql`DROP TABLE IF EXISTS xtwork_leader_run_leases_v2`;
          yield* sql`
            CREATE TABLE xtwork_leader_run_leases_v2 (
              ticket INTEGER PRIMARY KEY AUTOINCREMENT,
              thread_id TEXT NOT NULL,
              run_id TEXT NOT NULL,
              task_id TEXT REFERENCES xtwork_leader_tasks(id),
              checkout_key TEXT NOT NULL,
              workspace_mode TEXT NOT NULL CHECK(workspace_mode IN ('read','write')),
              state TEXT NOT NULL CHECK(state IN ('waiting','held','stopping')),
              slot INTEGER CHECK(slot BETWEEN 1 AND 3),
              admitted_at INTEGER,
              stop_reason TEXT CHECK(stop_reason IN ('timeout','user')),
              lease_kind TEXT NOT NULL DEFAULT 'user' CHECK(lease_kind IN ('user','work_thread','proactive_auto')),
              UNIQUE(thread_id, run_id),
              CHECK((slot IS NOT NULL) = ((task_id IS NOT NULL OR lease_kind = 'proactive_auto') AND state != 'waiting'))
            )
          `;
          if (hasLeaseKindCol) {
            yield* sql`
              INSERT INTO xtwork_leader_run_leases_v2 (
                ticket, thread_id, run_id, task_id, checkout_key, workspace_mode, state, slot, admitted_at, stop_reason, lease_kind
              )
              SELECT
                ticket,
                thread_id,
                run_id,
                task_id,
                checkout_key,
                workspace_mode,
                state,
                slot,
                admitted_at,
                stop_reason,
                CASE
                  WHEN lease_kind IN ('user','work_thread','proactive_auto') THEN lease_kind
                  WHEN task_id IS NOT NULL THEN 'work_thread'
                  ELSE 'user'
                END
              FROM xtwork_leader_run_leases
              ORDER BY ticket ASC
            `;
          } else {
            yield* sql`
              INSERT INTO xtwork_leader_run_leases_v2 (
                ticket, thread_id, run_id, task_id, checkout_key, workspace_mode, state, slot, admitted_at, stop_reason, lease_kind
              )
              SELECT
                ticket,
                thread_id,
                run_id,
                task_id,
                checkout_key,
                workspace_mode,
                state,
                slot,
                admitted_at,
                stop_reason,
                CASE WHEN task_id IS NOT NULL THEN 'work_thread' ELSE 'user' END
              FROM xtwork_leader_run_leases
              ORDER BY ticket ASC
            `;
          }
          const maxRows = yield* sql<{ readonly maxTicket: number }>`
            SELECT COALESCE(MAX(ticket), 0) AS "maxTicket" FROM xtwork_leader_run_leases_v2
          `;
          const maxTicket = Number(maxRows[0]?.maxTicket ?? 0);
          yield* sql`DROP TABLE xtwork_leader_run_leases`;
          yield* sql`ALTER TABLE xtwork_leader_run_leases_v2 RENAME TO xtwork_leader_run_leases`;
          if (maxTicket > 0) {
            const seqUpdated = yield* sql<{ readonly name: string }>`
              UPDATE sqlite_sequence
              SET seq = CASE WHEN seq < ${maxTicket} THEN ${maxTicket} ELSE seq END
              WHERE name = 'xtwork_leader_run_leases'
              RETURNING name
            `;
            if (seqUpdated.length === 0) {
              yield* sql`
                INSERT INTO sqlite_sequence (name, seq)
                VALUES ('xtwork_leader_run_leases', ${maxTicket})
              `;
            }
          }
        }
        yield* sql`
          CREATE UNIQUE INDEX IF NOT EXISTS ux_leader_slot
            ON xtwork_leader_run_leases(slot)
            WHERE slot IS NOT NULL
        `;
        yield* sql`
          CREATE UNIQUE INDEX IF NOT EXISTS ux_leader_writer
            ON xtwork_leader_run_leases(checkout_key)
            WHERE task_id IS NOT NULL AND workspace_mode = 'write' AND state != 'waiting'
        `;
        yield* sql`
          CREATE UNIQUE INDEX IF NOT EXISTS ux_leader_proactive_writer
            ON xtwork_leader_run_leases(checkout_key)
            WHERE lease_kind = 'proactive_auto' AND workspace_mode = 'write' AND state != 'waiting'
        `;
        yield* sql`
          CREATE INDEX IF NOT EXISTS ix_leader_checkout
            ON xtwork_leader_run_leases(checkout_key, state, ticket)
        `;
        const ddlRows = yield* sql<{ readonly ddl: string | null }>`
          SELECT sql AS ddl
          FROM sqlite_master
          WHERE type = 'table' AND name = 'xtwork_leader_run_leases'
          LIMIT 1
        `;
        const tableDdl = ddlRows[0]?.ddl ?? "";
        return tableDdl.includes("lease_kind = 'proactive_auto'");
      }),
    )
    .pipe(Effect.mapError(imError));

  const tableExists = (tableName: string, strict = false): Effect.Effect<boolean, ImError> => {
    const query = sql<{ readonly name: string }>`
      SELECT name FROM sqlite_master WHERE type = 'table' AND name = ${tableName} LIMIT 1
    `.pipe(Effect.map((rows) => rows.length > 0));
    return strict
      ? query.pipe(Effect.mapError(imError))
      : query.pipe(Effect.orElseSucceed(() => false));
  };

  const loadBoundTask = Effect.fnUntraced(function* (
    threadId: string,
    strict = false,
  ) {
    const cached = deps.taskQueue.getTaskBindingByThreadSync(threadId);
    if (cached) return cached;
    const query = deps.taskQueue.getTaskByThreadId(threadId);
    const dbTask = strict
      ? yield* query.pipe(Effect.mapError(imError))
      : yield* query.pipe(Effect.orElseSucceed(() => undefined));
    if (!dbTask) return undefined;
    return {
      taskId: dbTask.id,
      leaderId: dbTask.leaderId,
      originLeaderId: dbTask.originLeaderId,
      originThreadId: dbTask.originThreadId,
      workspaceMode: dbTask.workspaceMode,
      isWorkThread: dbTask.originThreadId !== null,
    };
  });

  const resolveCheckoutKeyForThread = Effect.fnUntraced(function* (
    threadId: string,
    boundTask?: TaskThreadBinding,
  ) {
    if (deps.resolveCheckoutKey) {
      const override = yield* deps
        .resolveCheckoutKey(threadId, boundTask)
        .pipe(Effect.orElseSucceed(() => undefined));
      if (override && override.trim().length > 0) {
        return normalizeExplicitCheckoutKey(override);
      }
    }
    const threadFromProjection = deps.projection
      ? yield* deps.projection
          .findThread(ThreadId.make(threadId))
          .pipe(Effect.orElseSucceed(() => null))
      : null;
    const thread =
      threadFromProjection ??
      (deps.orchestrator?.getThreadShell
        ? yield* deps.orchestrator
            .getThreadShell(ThreadId.make(threadId))
            .pipe(Effect.orElseSucceed(() => null))
        : null);
    if (!thread) {
      return undefined;
    }
    const worktreePath = thread.worktreePath ?? null;
    const projectId = thread.projectId ?? null;
    let isScratchProject = false;
    if (boundTask?.isWorkThread) {
      const taskRes = yield* deps.taskQueue.getTask(boundTask.taskId).pipe(Effect.result);
      if (taskRes._tag === "Failure" || !taskRes.success) {
        return undefined;
      }
      isScratchProject = taskRes.success.projectId === null;
    } else if (projectId !== null && deps.managedProjects) {
      const scratchRes = yield* deps.managedProjects
        .isScratchProject(projectId)
        .pipe(Effect.result);
      if (scratchRes._tag === "Failure") {
        return undefined;
      }
      isScratchProject = scratchRes.success;
    }
    if (isScratchProject) {
      if (worktreePath) {
        return resolveCheckoutKeyForPath(worktreePath, { isScratch: true }) ?? undefined;
      }
      if (boundTask?.isWorkThread) {
        return undefined;
      }
      return `scratch:${threadId}`;
    }
    if (worktreePath) {
      return resolveCheckoutKeyForPath(worktreePath) ?? undefined;
    }
    if (projectId !== null && deps.projectService) {
      const projectRes = yield* deps.projectService.getById(projectId).pipe(Effect.result);
      if (projectRes._tag === "Success" && Option.isSome(projectRes.success)) {
        const workspaceRoot = projectRes.success.value.workspaceRoot;
        if (workspaceRoot) {
          return resolveCheckoutKeyForPath(workspaceRoot) ?? undefined;
        }
      }
    }
    return undefined;
  });

  const inspectRunStopState = Effect.fnUntraced(function* (
    threadId: string,
    runId: string,
  ) {
    if (deps.inspectRunState) {
      return yield* deps.inspectRunState(threadId, runId).pipe(
        Effect.orElseSucceed(() => ({
          runTerminal: false,
          hasRunningProviderTurn: true,
          confirmed: false,
        })),
      );
    }
    if (deps.orchestrator) {
      const recordsRes = yield* deps.orchestrator
        .getThreadRecords(ThreadId.make(threadId), ["runs", "attempts", "providerTurns"])
        .pipe(Effect.result);
      if (recordsRes._tag === "Failure") {
        return { runTerminal: false, hasRunningProviderTurn: true, confirmed: false };
      }
      const records = recordsRes.success;
      const run = records.runs.find((candidate) => candidate.id === runId);
      if (!run) {
        return { runTerminal: false, hasRunningProviderTurn: true, confirmed: false };
      }
      const attemptIds = new Set<string>(
        records.attempts.filter((attempt) => attempt.runId === runId).map((attempt) => attempt.id),
      );
      if (run.activeAttemptId) {
        attemptIds.add(run.activeAttemptId);
      }
      const hasRunningProviderTurn = records.providerTurns.some(
        (turn) =>
          turn.runAttemptId !== null &&
          attemptIds.has(turn.runAttemptId) &&
          !isTerminalProviderTurnStatus(turn.status),
      );
      return {
        runTerminal: isTerminalRunStatus(run.status),
        hasRunningProviderTurn,
        confirmed: true,
      };
    }
    const hasRunsTable = yield* tableExists("orchestration_v2_projection_runs");
    const hasTurnsTable = yield* tableExists("orchestration_v2_projection_provider_turns");
    const hasAttemptsTable = yield* tableExists("orchestration_v2_projection_run_attempts");
    if (!hasRunsTable || !hasTurnsTable || !hasAttemptsTable) {
      return { runTerminal: false, hasRunningProviderTurn: true, confirmed: false };
    }
    const runRowsRes = yield* sql<{ readonly status: string }>`
      SELECT status
      FROM orchestration_v2_projection_runs
      WHERE thread_id = ${threadId} AND run_id = ${runId}
      LIMIT 1
    `.pipe(Effect.result);
    if (runRowsRes._tag === "Failure" || runRowsRes.success.length === 0) {
      return { runTerminal: false, hasRunningProviderTurn: true, confirmed: false };
    }
    const runRow = runRowsRes.success[0]!;
    const turnRowsRes = yield* sql<{ readonly count: number }>`
      SELECT COUNT(*) AS count
      FROM orchestration_v2_projection_provider_turns AS turn
      INNER JOIN orchestration_v2_projection_run_attempts AS attempt
        ON attempt.attempt_id = turn.run_attempt_id
      WHERE attempt.thread_id = ${threadId}
        AND attempt.run_id = ${runId}
        AND turn.status NOT IN ('completed', 'interrupted', 'failed', 'cancelled')
    `.pipe(Effect.result);
    if (turnRowsRes._tag === "Failure" || turnRowsRes.success.length === 0) {
      return { runTerminal: false, hasRunningProviderTurn: true, confirmed: false };
    }
    return {
      runTerminal: isTerminalRunStatus(runRow.status),
      hasRunningProviderTurn: Number(turnRowsRes.success[0]!.count) > 0,
      confirmed: true,
    };
  });

  const isRunAlreadyTerminalInStore = Effect.fnUntraced(function* (
    threadId: string,
    runId: string,
  ): Effect.fn.Return<boolean> {
    if (typeof deps.projection?.getThreadSnapshot === "function") {
      const snapRes = yield* deps.projection
        .getThreadSnapshot(ThreadId.make(threadId))
        .pipe(Effect.exit);
      if (Exit.isSuccess(snapRes)) {
        const proj = snapRes.value.projection;
        const projRuns = Array.isArray(proj.runs) ? proj.runs : [];
        const projAttempts = Array.isArray(proj.attempts) ? proj.attempts : [];
        const projTurns = Array.isArray(proj.providerTurns) ? proj.providerTurns : [];
        const run = projRuns.find((candidate) => candidate.id === runId);
        if (run && isTerminalRunStatus(run.status)) {
          const attemptIds = new Set<string>(
            projAttempts.filter((attempt) => attempt.runId === runId).map((attempt) => attempt.id),
          );
          if (run.activeAttemptId) {
            attemptIds.add(run.activeAttemptId);
          }
          const hasRunningProviderTurn = projTurns.some(
            (turn) =>
              turn.runAttemptId !== null &&
              attemptIds.has(turn.runAttemptId) &&
              !isTerminalProviderTurnStatus(turn.status),
          );
          return !hasRunningProviderTurn;
        }
        if (run) {
          return false;
        }
      }
    }
    if (typeof deps.orchestrator?.getThreadRecords === "function") {
      const recordsRes = yield* deps.orchestrator
        .getThreadRecords(ThreadId.make(threadId), ["runs", "attempts", "providerTurns"])
        .pipe(Effect.exit);
      if (Exit.isSuccess(recordsRes)) {
        const records = recordsRes.value;
        const recRuns = Array.isArray(records.runs) ? records.runs : [];
        const recAttempts = Array.isArray(records.attempts) ? records.attempts : [];
        const recTurns = Array.isArray(records.providerTurns) ? records.providerTurns : [];
        const run = recRuns.find((candidate) => candidate.id === runId);
        if (run && isTerminalRunStatus(run.status)) {
          const attemptIds = new Set<string>(
            recAttempts
              .filter((attempt) => attempt.runId === runId)
              .map((attempt) => attempt.id),
          );
          if (run.activeAttemptId) {
            attemptIds.add(run.activeAttemptId);
          }
          const hasRunningProviderTurn = recTurns.some(
            (turn) =>
              turn.runAttemptId !== null &&
              attemptIds.has(turn.runAttemptId) &&
              !isTerminalProviderTurnStatus(turn.status),
          );
          return !hasRunningProviderTurn;
        }
        if (run) {
          return false;
        }
      }
    }
    const hasRunsTable = yield* tableExists("orchestration_v2_projection_runs").pipe(
      Effect.orElseSucceed(() => false),
    );
    const hasTurnsTable = yield* tableExists("orchestration_v2_projection_provider_turns").pipe(
      Effect.orElseSucceed(() => false),
    );
    const hasAttemptsTable = yield* tableExists("orchestration_v2_projection_run_attempts").pipe(
      Effect.orElseSucceed(() => false),
    );
    if (!hasRunsTable || !hasTurnsTable || !hasAttemptsTable) {
      return false;
    }
    const runRowsRes = yield* sql<{ readonly status: string }>`
      SELECT status
      FROM orchestration_v2_projection_runs
      WHERE thread_id = ${threadId} AND run_id = ${runId}
      LIMIT 1
    `.pipe(Effect.result);
    if (runRowsRes._tag === "Failure" || runRowsRes.success.length === 0) {
      return false;
    }
    const runRow = runRowsRes.success[0]!;
    if (!isTerminalRunStatus(runRow.status)) {
      return false;
    }
    const turnRowsRes = yield* sql<{ readonly count: number }>`
      SELECT COUNT(*) AS count
      FROM orchestration_v2_projection_provider_turns AS turn
      INNER JOIN orchestration_v2_projection_run_attempts AS attempt
        ON attempt.attempt_id = turn.run_attempt_id
      WHERE attempt.thread_id = ${threadId}
        AND attempt.run_id = ${runId}
        AND turn.status NOT IN ('completed', 'interrupted', 'failed', 'cancelled')
    `.pipe(Effect.result);
    if (turnRowsRes._tag === "Failure" || turnRowsRes.success.length === 0) {
      return false;
    }
    return Number(turnRowsRes.success[0]!.count) === 0;
  });

  const getLease = Effect.fnUntraced(function* (
    threadId: string,
    runId: string,
  ) {
    const [row] = yield* sql<LeaseRow>`
      SELECT ${selectLeaseColumns}
      FROM xtwork_leader_run_leases
      WHERE thread_id = ${threadId} AND run_id = ${runId}
      LIMIT 1
    `.pipe(Effect.mapError(imError));
    return row ? hydrateLeaseRow(row) : undefined;
  });

  const listLeases = Effect.fnUntraced(function* () {
    const rows = yield* sql<LeaseRow>`
      SELECT ${selectLeaseColumns}
      FROM xtwork_leader_run_leases
      ORDER BY ticket ASC
    `.pipe(Effect.mapError(imError));
    return rows.map(hydrateLeaseRow);
  });

  const resolveRunUserMessageId = Effect.fnUntraced(function* (
    threadId: string,
    runId: string,
    provided?: string | null,
  ) {
    const cacheKey = leaseMapKey(threadId, runId);
    if (typeof provided === "string" && provided.trim().length > 0) {
      const clean = provided.trim();
      runUserMessageIdCache.set(cacheKey, clean);
      return clean;
    }
    const cached = runUserMessageIdCache.get(cacheKey);
    if (cached !== undefined) {
      return cached;
    }
    if (deps.projection?.getThreadSnapshot) {
      const snapRes = yield* deps.projection
        .getThreadSnapshot(ThreadId.make(threadId))
        .pipe(Effect.exit);
      if (Exit.isSuccess(snapRes)) {
        const matched = snapRes.value.projection.runs.find((candidate) => candidate.id === runId);
        if (matched?.userMessageId) {
          runUserMessageIdCache.set(cacheKey, matched.userMessageId);
          return matched.userMessageId;
        }
      }
    }
    if (deps.orchestrator?.getThreadRecords) {
      const recordsRes = yield* deps.orchestrator
        .getThreadRecords(ThreadId.make(threadId), ["runs"], { runIds: [RunId.make(runId)] })
        .pipe(Effect.exit);
      if (Exit.isSuccess(recordsRes)) {
        const matched = recordsRes.value.runs.find((candidate) => candidate.id === runId);
        if (matched?.userMessageId) {
          runUserMessageIdCache.set(cacheKey, matched.userMessageId);
          return matched.userMessageId;
        }
      }
    }
    if (yield* tableExists("orchestration_v2_projection_runs")) {
      const rowsRes = yield* sql<{ readonly userMessageId: string | null }>`
        SELECT json_extract(payload_json, '$.userMessageId') AS "userMessageId"
        FROM orchestration_v2_projection_runs
        WHERE thread_id = ${threadId} AND run_id = ${runId}
        LIMIT 1
      `.pipe(Effect.result);
      if (rowsRes._tag === "Success" && rowsRes.success[0]?.userMessageId) {
        const msgId = rowsRes.success[0].userMessageId;
        runUserMessageIdCache.set(cacheKey, msgId);
        return msgId;
      }
    }
    return null as string | null;
  });

  const updateTaskWaitingReasonInTxn = Effect.fnUntraced(function* (
    task: TaskScheduleRow,
    runId: string,
    reason: TaskWaitingReason,
    now: number,
    runUserMessageId: string | null,
    hasPreLaunchStopReport = false,
  ) {
    if (shouldAutoStopWorkRun(task, runId, runUserMessageId, hasPreLaunchStopReport)) {
      return false;
    }
    if (task.runId !== null && task.runId !== runId) {
      return false;
    }
    const isNewRun = task.runId !== runId;
    if (!isNewRun && task.status === "in_progress" && task.waitingReason === reason) {
      return false;
    }
    if (isNewRun) {
      const updated = yield* sql<{ readonly id: string }>`
        UPDATE xtwork_leader_tasks
        SET status = 'in_progress',
            waiting_reason = ${reason},
            outcome_kind = NULL,
            result_summary = NULL,
            blocked_reason = NULL,
            deliverables_json = '[]',
            completed_at = NULL,
            run_id = ${runId},
            updated_at = ${now},
            revision = revision + 1
        WHERE id = ${task.id}
          AND (run_id IS NULL OR run_id = ${runId})
        RETURNING id
      `;
      return updated.length > 0;
    }
    const updated = yield* sql<{ readonly id: string }>`
      UPDATE xtwork_leader_tasks
      SET status = 'in_progress',
          waiting_reason = ${reason},
          updated_at = ${now},
          revision = revision + 1
      WHERE id = ${task.id}
        AND run_id = ${runId}
        AND status NOT IN ('cancelled', 'done')
        AND (waiting_reason IS NULL OR waiting_reason != 'stopping')
      RETURNING id
    `;
    return updated.length > 0;
  });

  const retryUnresolvedWaitingLeases = Effect.fnUntraced(function* () {
    const unresolved = yield* sql<LeaseRow>`
      SELECT ${selectLeaseColumns}
      FROM xtwork_leader_run_leases
      WHERE state = 'waiting'
        AND checkout_key LIKE ${`${UNRESOLVED_CHECKOUT_KEY_PREFIX}%`}
      ORDER BY (task_id IS NOT NULL OR lease_kind != 'user') ASC, ticket ASC
    `.pipe(Effect.mapError(imError));
    for (const row of unresolved) {
      const boundTask = yield* loadBoundTask(row.threadId);
      const resolved = yield* resolveCheckoutKeyForThread(row.threadId, boundTask);
      if (resolved && !isUnresolvedCheckoutKey(resolved)) {
        yield* sql`
          UPDATE xtwork_leader_run_leases
          SET checkout_key = ${resolved}
          WHERE ticket = ${row.ticket} AND state = 'waiting'
        `.pipe(Effect.mapError(imError));
      }
    }
  });

  const preloadWaitingLaunchUserMessageIds = Effect.fnUntraced(function* (
    hasReportsTable: boolean,
  ) {
    const rows = hasReportsTable
      ? yield* sql<{
          readonly threadId: string;
          readonly runId: string;
        }>`
          SELECT l.thread_id AS "threadId", l.run_id AS "runId"
          FROM xtwork_leader_run_leases AS l
          INNER JOIN xtwork_leader_tasks AS t ON t.id = l.task_id
          WHERE l.state = 'waiting'
            AND l.stop_reason IS NULL
            AND l.task_id IS NOT NULL
            AND (
              t.launch_cancelled_at IS NOT NULL
              OR t.status = 'cancelled'
              OR t.outcome_kind = 'stopped'
              OR EXISTS (
                SELECT 1
                FROM xtwork_leader_task_reports AS r
                WHERE r.task_id = t.id
                  AND r.run_id = 'launch/stop:' || t.id
                  AND r.report_kind = 'stopped'
              )
            )
        `.pipe(Effect.mapError(imError))
      : yield* sql<{
          readonly threadId: string;
          readonly runId: string;
        }>`
          SELECT l.thread_id AS "threadId", l.run_id AS "runId"
          FROM xtwork_leader_run_leases AS l
          INNER JOIN xtwork_leader_tasks AS t ON t.id = l.task_id
          WHERE l.state = 'waiting'
            AND l.stop_reason IS NULL
            AND l.task_id IS NOT NULL
            AND (t.launch_cancelled_at IS NOT NULL OR t.status = 'cancelled' OR t.outcome_kind = 'stopped')
        `.pipe(Effect.mapError(imError));
    const result = new Map<string, string | null>();
    for (const row of rows) {
      const msgId = yield* resolveRunUserMessageId(row.threadId, row.runId);
      result.set(leaseMapKey(row.threadId, row.runId), msgId);
    }
    return result;
  });

  const schedule: () => Effect.Effect<number, ImError> = Effect.fnUntraced(function* () {
    if (recoveryFenceActive) {
      return 0;
    }
    const outcome = yield* scheduleLock.withPermit(
      Effect.gen(function* () {
        if (recoveryFenceActive) {
          return {
            admittedCount: 0,
            cancelledToStop: [] as Array<{ readonly threadId: string; readonly runId: string }>,
            mutatedTaskIds: [] as string[],
          };
        }
        yield* retryUnresolvedWaitingLeases();
        const hasReportsTable = yield* tableExists("xtwork_leader_task_reports");
        const waitingUserMsgIds = yield* preloadWaitingLaunchUserMessageIds(hasReportsTable);
        const result = yield* sql
          .withTransaction(
            Effect.gen(function* () {
              const now = yield* nowMs();
              const rawLeases = yield* sql<LeaseRow>`
                SELECT ${selectLeaseColumns}
                FROM xtwork_leader_run_leases
                ORDER BY ticket ASC
              `;
              const leases = rawLeases.map(hydrateLeaseRow);
              const usedSlots = new Set<number>();
              let usedProactiveSlots = 0;
              const workWriterCheckouts = new Set<string>();
              const userActiveCheckouts = new Set<string>();
              let hasUnresolvedUserLease = false;
              const cancelledToStop: Array<{
                readonly threadId: string;
                readonly runId: string;
              }> = [];
              const mutatedTaskIds = new Set<string>();
              for (const lease of leases) {
                if (
                  lease.taskId === null &&
                  lease.leaseKind === "user" &&
                  isUnresolvedCheckoutKey(lease.checkoutKey)
                ) {
                  hasUnresolvedUserLease = true;
                }
                if (lease.state === "waiting") continue;
                if (lease.slot !== null) {
                  usedSlots.add(lease.slot);
                } else if (lease.leaseKind === "proactive_auto") {
                  usedProactiveSlots += 1;
                }
                const isBackground =
                  lease.taskId !== null || lease.leaseKind === "proactive_auto";
                if (isBackground && lease.workspaceMode === "write") {
                  workWriterCheckouts.add(lease.checkoutKey);
                } else if (lease.taskId === null && lease.leaseKind === "user") {
                  userActiveCheckouts.add(lease.checkoutKey);
                }
              }
              const hasBackgroundCapacity = (): boolean =>
                usedSlots.size + usedProactiveSlots < MAX_BACKGROUND_SLOTS;
              let admittedCount = 0;
              for (const lease of leases) {
                if (lease.state !== "waiting") continue;
                if (lease.stopReason !== null) continue;
                if (lease.taskId !== null || lease.leaseKind !== "user") continue;
                if (isUnresolvedCheckoutKey(lease.checkoutKey)) {
                  hasUnresolvedUserLease = true;
                  continue;
                }
                if (workWriterCheckouts.has(lease.checkoutKey)) {
                  continue;
                }
                yield* sql`
                  UPDATE xtwork_leader_run_leases
                  SET state = 'held',
                      admitted_at = ${now}
                  WHERE ticket = ${lease.ticket} AND state = 'waiting'
                `;
                userActiveCheckouts.add(lease.checkoutKey);
                admittedCount += 1;
              }
              for (const lease of leases) {
                if (lease.state !== "waiting") continue;
                if (lease.stopReason !== null) continue;
                if (lease.taskId === null && lease.leaseKind !== "proactive_auto") continue;
                if (lease.taskId === null && lease.leaseKind === "proactive_auto") {
                  if (
                    isUnresolvedCheckoutKey(lease.checkoutKey) ||
                    (lease.workspaceMode === "write" && hasUnresolvedUserLease)
                  ) {
                    continue;
                  }
                  if (
                    lease.workspaceMode === "write" &&
                    (workWriterCheckouts.has(lease.checkoutKey) ||
                      userActiveCheckouts.has(lease.checkoutKey))
                  ) {
                    continue;
                  }
                  if (!hasBackgroundCapacity()) {
                    continue;
                  }
                  const proactiveSlot = allowsProactiveSlotColumn ? nextFreeSlot(usedSlots) : null;
                  if (allowsProactiveSlotColumn && proactiveSlot === null) {
                    continue;
                  }
                  if (proactiveSlot !== null) {
                    yield* sql`
                      UPDATE xtwork_leader_run_leases
                      SET state = 'held',
                          slot = ${proactiveSlot},
                          admitted_at = ${now}
                      WHERE ticket = ${lease.ticket} AND state = 'waiting'
                    `;
                    usedSlots.add(proactiveSlot);
                  } else {
                    yield* sql`
                      UPDATE xtwork_leader_run_leases
                      SET state = 'held',
                          admitted_at = ${now}
                      WHERE ticket = ${lease.ticket} AND state = 'waiting'
                    `;
                    usedProactiveSlots += 1;
                  }
                  if (lease.workspaceMode === "write") {
                    workWriterCheckouts.add(lease.checkoutKey);
                  }
                  admittedCount += 1;
                  continue;
                }
                const [task] = yield* sql<TaskScheduleRow>`
                  SELECT id,
                         leader_id AS "leaderId",
                         status,
                         outcome_kind AS "outcomeKind",
                         waiting_reason AS "waitingReason",
                         run_id AS "runId",
                         last_synced_run_id AS "lastSyncedRunId",
                         launch_message_id AS "launchMessageId",
                         launch_cancelled_at AS "launchCancelledAt"
                  FROM xtwork_leader_tasks
                  WHERE id = ${lease.taskId}
                  LIMIT 1
                `;
                if (!task) {
                  yield* sql`DELETE FROM xtwork_leader_run_leases WHERE ticket = ${lease.ticket}`;
                  continue;
                }
                const runUserMessageId =
                  waitingUserMsgIds.get(leaseMapKey(lease.threadId, lease.runId)) ??
                  runUserMessageIdCache.get(leaseMapKey(lease.threadId, lease.runId)) ??
                  null;
                let hasPreLaunchStopReport = false;
                if (hasReportsTable) {
                  const preStopRows = yield* sql<{ readonly reportKind: string }>`
                    SELECT report_kind AS "reportKind"
                    FROM xtwork_leader_task_reports
                    WHERE task_id = ${task.id}
                      AND run_id = ${`launch/stop:${task.id}`}
                      AND report_kind = 'stopped'
                    LIMIT 1
                  `;
                  hasPreLaunchStopReport = preStopRows.length > 0;
                }
                if (
                  shouldAutoStopWorkRun(
                    task,
                    lease.runId,
                    runUserMessageId,
                    hasPreLaunchStopReport,
                  )
                ) {
                  yield* sql`
                    UPDATE xtwork_leader_run_leases
                    SET stop_reason = COALESCE(stop_reason, 'user')
                    WHERE ticket = ${lease.ticket} AND state = 'waiting'
                  `;
                  cancelledToStop.push({ threadId: lease.threadId, runId: lease.runId });
                  continue;
                }
                if (
                  isUnresolvedCheckoutKey(lease.checkoutKey) ||
                  (lease.workspaceMode === "write" && hasUnresolvedUserLease)
                ) {
                  if (
                    yield* updateTaskWaitingReasonInTxn(
                      task,
                      lease.runId,
                      "preparing",
                      now,
                      runUserMessageId,
                      hasPreLaunchStopReport,
                    )
                  ) {
                    mutatedTaskIds.add(task.id);
                  }
                  continue;
                }
                const leader = yield* deps.leaders
                  .getLeader(task.leaderId)
                  .pipe(Effect.orElseSucceed(() => undefined));
                if (!leader || leader.status === "archived") {
                  continue;
                }
                if (leader.status === "paused") {
                  if (
                    yield* updateTaskWaitingReasonInTxn(
                      task,
                      lease.runId,
                      "navigator_paused",
                      now,
                      runUserMessageId,
                      hasPreLaunchStopReport,
                    )
                  ) {
                    mutatedTaskIds.add(task.id);
                  }
                  continue;
                }
                if (
                  lease.workspaceMode === "write" &&
                  (workWriterCheckouts.has(lease.checkoutKey) ||
                    userActiveCheckouts.has(lease.checkoutKey))
                ) {
                  if (
                    yield* updateTaskWaitingReasonInTxn(
                      task,
                      lease.runId,
                      "checkout_busy",
                      now,
                      runUserMessageId,
                      hasPreLaunchStopReport,
                    )
                  ) {
                    mutatedTaskIds.add(task.id);
                  }
                  continue;
                }
                const freeSlot = hasBackgroundCapacity() ? nextFreeSlot(usedSlots) : null;
                if (freeSlot === null) {
                  if (
                    yield* updateTaskWaitingReasonInTxn(
                      task,
                      lease.runId,
                      "capacity",
                      now,
                      runUserMessageId,
                      hasPreLaunchStopReport,
                    )
                  ) {
                    mutatedTaskIds.add(task.id);
                  }
                  continue;
                }
                yield* sql`
                  UPDATE xtwork_leader_run_leases
                  SET state = 'held',
                      slot = ${freeSlot},
                      admitted_at = ${now}
                  WHERE ticket = ${lease.ticket} AND state = 'waiting'
                `;
                usedSlots.add(freeSlot);
                if (lease.workspaceMode === "write") {
                  workWriterCheckouts.add(lease.checkoutKey);
                }
                const isNewRun = task.runId !== lease.runId;
                const admittedTaskRows = isNewRun
                  ? yield* sql<{ readonly id: string }>`
                      UPDATE xtwork_leader_tasks
                      SET status = 'in_progress',
                          waiting_reason = NULL,
                          outcome_kind = NULL,
                          result_summary = NULL,
                          blocked_reason = NULL,
                          deliverables_json = '[]',
                          completed_at = NULL,
                          run_id = ${lease.runId},
                          updated_at = ${now},
                          revision = revision + 1
                      WHERE id = ${lease.taskId}
                        AND (run_id IS NULL OR run_id != ${lease.runId} OR waiting_reason IS NULL OR waiting_reason != 'stopping')
                      RETURNING id
                    `
                  : yield* sql<{ readonly id: string }>`
                      UPDATE xtwork_leader_tasks
                      SET status = 'in_progress',
                          waiting_reason = NULL,
                          outcome_kind = NULL,
                          run_id = ${lease.runId},
                          updated_at = ${now},
                          revision = revision + 1
                      WHERE id = ${lease.taskId}
                        AND (status != 'cancelled' OR run_id IS NULL OR run_id != ${lease.runId})
                        AND (waiting_reason IS NULL OR waiting_reason != 'stopping' OR run_id IS NULL OR run_id != ${lease.runId})
                      RETURNING id
                    `;
                if (admittedTaskRows.length > 0 && lease.taskId !== null) {
                  mutatedTaskIds.add(lease.taskId);
                }
                admittedCount += 1;
              }
              return { admittedCount, cancelledToStop, mutatedTaskIds: [...mutatedTaskIds] };
            }),
          )
          .pipe(Effect.mapError(imError));
        if (result.admittedCount > 0 && deps.effectOutbox) {
          yield* deps.effectOutbox.notifyAvailable(result.admittedCount).pipe(Effect.ignore);
        }
        return result;
      }),
    );
    if (outcome.mutatedTaskIds.length > 0 && deps.onTasksChanged) {
      yield* deps.onTasksChanged(outcome.mutatedTaskIds, { wakeReports: false }).pipe(Effect.ignore);
    }
    for (const item of outcome.cancelledToStop) {
      yield* requestStop({
        threadId: item.threadId,
        runId: item.runId,
        reason: "user",
      }).pipe(Effect.ignore);
    }
    return outcome.admittedCount;
  });

  const enqueueRunLease = Effect.fnUntraced(function* (input: EnqueueRunLeaseInput) {
    if (typeof input.userMessageId === "string" && input.userMessageId.trim().length > 0) {
      runUserMessageIdCache.set(leaseMapKey(input.threadId, input.runId), input.userMessageId.trim());
    }
    const existing = yield* getLease(input.threadId, input.runId);
    if (existing) {
      if (
        input.initialState === "held" &&
        existing.taskId === null &&
        existing.leaseKind === "user" &&
        existing.state === "waiting" &&
        existing.stopReason === null
      ) {
        const overrideKey =
          input.checkoutKeyOverride && input.checkoutKeyOverride.trim().length > 0
            ? normalizeExplicitCheckoutKey(input.checkoutKeyOverride)
            : undefined;
        const nextCheckoutKey =
          overrideKey ??
          (isUnresolvedCheckoutKey(existing.checkoutKey)
            ? yield* resolveCheckoutKeyForThread(input.threadId, undefined)
            : existing.checkoutKey);
        if (nextCheckoutKey && !isUnresolvedCheckoutKey(nextCheckoutKey)) {
          const upgradeNow = yield* nowMs();
          yield* sql`
            UPDATE xtwork_leader_run_leases
            SET checkout_key = ${nextCheckoutKey},
                state = 'held',
                admitted_at = COALESCE(admitted_at, ${upgradeNow})
            WHERE ticket = ${existing.ticket}
              AND task_id IS NULL
              AND lease_kind = 'user'
              AND state = 'waiting'
              AND stop_reason IS NULL
          `.pipe(Effect.mapError(imError));
          return yield* getLease(input.threadId, input.runId);
        }
      }
      if (existing.state === "waiting" && input.deferSchedule !== true) {
        yield* schedule();
        return yield* getLease(input.threadId, input.runId);
      }
      return existing;
    }
    const boundTask = yield* loadBoundTask(input.threadId);
    const isWorkThread = boundTask?.isWorkThread === true;
    const taskId = isWorkThread ? boundTask.taskId : null;
    const leaseKind: LeaseKind = isWorkThread
      ? input.leaseKind === "proactive_auto"
        ? "proactive_auto"
        : "work_thread"
      : input.leaseKind === "proactive_auto"
        ? "proactive_auto"
        : "user";
    const workspaceMode: WorkspaceMode = isWorkThread
      ? boundTask.workspaceMode
      : (input.workspaceMode ?? "write");
    const resolvedCheckoutKey =
      input.checkoutKeyOverride && input.checkoutKeyOverride.trim().length > 0
        ? normalizeExplicitCheckoutKey(input.checkoutKeyOverride)
        : yield* resolveCheckoutKeyForThread(input.threadId, boundTask);
    const checkoutKey =
      resolvedCheckoutKey ?? `${UNRESOLVED_CHECKOUT_KEY_PREFIX}${input.threadId}`;
    const hasReportsTable = yield* tableExists("xtwork_leader_task_reports");
    let runUserMessageId: string | null =
      typeof input.userMessageId === "string" && input.userMessageId.trim().length > 0
        ? input.userMessageId.trim()
        : null;
    if (taskId !== null && runUserMessageId === null) {
      const preTask = yield* deps.taskQueue
        .getTask(taskId)
        .pipe(Effect.orElseSucceed(() => undefined));
      let preHasStopReport = false;
      if (hasReportsTable) {
        const preStop = yield* sql<{ readonly reportKind: string }>`
          SELECT report_kind AS "reportKind"
          FROM xtwork_leader_task_reports
          WHERE task_id = ${taskId}
            AND run_id = ${`launch/stop:${taskId}`}
            AND report_kind = 'stopped'
          LIMIT 1
        `.pipe(Effect.orElseSucceed(() => [] as const));
        preHasStopReport = preStop.length > 0;
      }
      if (
        preTask &&
        (preTask.launchCancelledAt !== null ||
          preHasStopReport ||
          preTask.status === "cancelled" ||
          preTask.outcomeKind === "stopped")
      ) {
        runUserMessageId = yield* resolveRunUserMessageId(input.threadId, input.runId);
      }
    }
    const now = yield* nowMs();
    const insertHeldUser =
      input.initialState === "held" &&
      taskId === null &&
      leaseKind === "user" &&
      !isUnresolvedCheckoutKey(checkoutKey);
    if (!insertHeldUser) {
      const alreadyTerminal = yield* isRunAlreadyTerminalInStore(input.threadId, input.runId);
      if (alreadyTerminal) {
        return yield* getLease(input.threadId, input.runId);
      }
    }
    const enqueueResult = yield* sql
      .withTransaction(
        Effect.gen(function* () {
          if (insertHeldUser) {
            yield* sql`
              INSERT INTO xtwork_leader_run_leases (
                thread_id, run_id, task_id, checkout_key, workspace_mode, state, slot, admitted_at, stop_reason, lease_kind
              )
              VALUES (
                ${input.threadId}, ${input.runId}, NULL, ${checkoutKey}, 'write', 'held', NULL, ${now}, NULL, 'user'
              )
              ON CONFLICT(thread_id, run_id) DO UPDATE SET
                checkout_key = excluded.checkout_key,
                state = 'held',
                admitted_at = COALESCE(xtwork_leader_run_leases.admitted_at, excluded.admitted_at)
              WHERE xtwork_leader_run_leases.task_id IS NULL
                AND xtwork_leader_run_leases.lease_kind = 'user'
                AND xtwork_leader_run_leases.state = 'waiting'
                AND xtwork_leader_run_leases.stop_reason IS NULL
            `;
            return { cancelledOnEnqueue: false, alreadySettledCancelled: false };
          }
          let stopReasonForInsert: LeaseStopReason | null = null;
          if (taskId !== null) {
            const [taskState] = yield* sql<{
              readonly status: string;
              readonly outcomeKind: string | null;
              readonly waitingReason: string | null;
              readonly runId: string | null;
              readonly lastSyncedRunId: string | null;
              readonly launchMessageId: string | null;
              readonly launchCancelledAt: number | null;
            }>`
              SELECT status,
                     outcome_kind AS "outcomeKind",
                     waiting_reason AS "waitingReason",
                     run_id AS "runId",
                     last_synced_run_id AS "lastSyncedRunId",
                     launch_message_id AS "launchMessageId",
                     launch_cancelled_at AS "launchCancelledAt"
              FROM xtwork_leader_tasks
              WHERE id = ${taskId}
              LIMIT 1
            `;
            let hasPreLaunchStopReport = false;
            if (hasReportsTable) {
              const preStopRows = yield* sql<{ readonly reportKind: string }>`
                SELECT report_kind AS "reportKind"
                FROM xtwork_leader_task_reports
                WHERE task_id = ${taskId}
                  AND run_id = ${`launch/stop:${taskId}`}
                  AND report_kind = 'stopped'
                LIMIT 1
              `;
              hasPreLaunchStopReport = preStopRows.length > 0;
            }
            if (
              taskState &&
              shouldAutoStopWorkRun(
                taskState,
                input.runId,
                runUserMessageId,
                hasPreLaunchStopReport,
              )
            ) {
              if (taskState.lastSyncedRunId === input.runId) {
                return { cancelledOnEnqueue: false, alreadySettledCancelled: true };
              }
              stopReasonForInsert = "user";
            }
          }
          yield* sql`
            INSERT INTO xtwork_leader_run_leases (
              thread_id, run_id, task_id, checkout_key, workspace_mode, state, slot, admitted_at, stop_reason, lease_kind
            )
            VALUES (
              ${input.threadId}, ${input.runId}, ${taskId}, ${checkoutKey}, ${workspaceMode}, 'waiting', NULL, NULL, ${stopReasonForInsert}, ${leaseKind}
            )
            ON CONFLICT(thread_id, run_id) DO NOTHING
          `;
          return { cancelledOnEnqueue: stopReasonForInsert !== null, alreadySettledCancelled: false };
        }),
      )
      .pipe(Effect.mapError(imError));
    if (enqueueResult.alreadySettledCancelled) {
      return yield* getLease(input.threadId, input.runId);
    }
    if (enqueueResult.cancelledOnEnqueue) {
      yield* requestStop({
        threadId: input.threadId,
        runId: input.runId,
        reason: "user",
        ...(runUserMessageId !== null ? { userMessageId: runUserMessageId } : {}),
      }).pipe(Effect.ignore);
      return yield* getLease(input.threadId, input.runId);
    }
    if (input.deferSchedule !== true) {
      yield* schedule();
    }
    return yield* getLease(input.threadId, input.runId);
  });

  const finalizeStoppedLease = Effect.fnUntraced(function* (
    threadId: string,
    runId: string,
    options?: { readonly expectedTicket?: number },
  ): Effect.fn.Return<
    {
      readonly released: boolean;
      readonly settledTaskId: string | null;
      readonly reportInserted: boolean;
    },
    ImError
  > {
    const expectedTicket = options?.expectedTicket;
    const preLease = yield* getLease(threadId, runId);
    if (
      !preLease ||
      (expectedTicket !== undefined &&
        (preLease.ticket !== expectedTicket || preLease.stopReason === null))
    ) {
      return { released: false, settledTaskId: null, reportInserted: false };
    }
    const preTask =
      preLease.taskId !== null
        ? yield* deps.taskQueue.getTask(preLease.taskId).pipe(Effect.orElseSucceed(() => undefined))
        : undefined;
    const preProjectTitle =
      preTask && deps.resolveProjectTitle
        ? yield* deps
            .resolveProjectTitle(preTask.projectId)
            .pipe(Effect.orElseSucceed(() => undefined))
        : undefined;
    const runUserMessageId =
      preTask && (preTask.launchCancelledAt !== null || preTask.launchMessageId !== null)
        ? yield* resolveRunUserMessageId(threadId, runId)
        : null;
    const hasReportsTable = yield* tableExists("xtwork_leader_task_reports");
    const txnResult = yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const [row] = yield* sql<LeaseRow>`
            SELECT ${selectLeaseColumns}
            FROM xtwork_leader_run_leases
            WHERE thread_id = ${threadId} AND run_id = ${runId}
            LIMIT 1
          `;
          if (!row) {
            return {
              released: false,
              settledTaskId: null as string | null,
              reportInserted: false,
              releasedTicket: null as number | null,
            };
          }
          const lease = hydrateLeaseRow(row);
          if (
            expectedTicket !== undefined &&
            (lease.ticket !== expectedTicket || lease.stopReason === null)
          ) {
            return {
              released: false,
              settledTaskId: null as string | null,
              reportInserted: false,
              releasedTicket: null as number | null,
            };
          }
          const now = yield* nowMs();
          let settledTaskId: string | null = null;
          let reportInserted = false;
          if (lease.taskId !== null && lease.stopReason !== null) {
            const [currentTaskRow] = yield* sql<TaskRow>`
              SELECT ${selectTaskColumns}
              FROM xtwork_leader_tasks
              WHERE id = ${lease.taskId}
              LIMIT 1
            `;
            const currentTask = currentTaskRow ? deps.taskQueue.hydrateRow(currentTaskRow) : undefined;
            let alreadyTerminallyReported = false;
            let hasPreLaunchStopReport = false;
            if (hasReportsTable) {
              const existingTerminal = yield* sql<{ readonly reportKind: string }>`
                SELECT report_kind AS "reportKind"
                FROM xtwork_leader_task_reports
                WHERE task_id = ${lease.taskId}
                  AND run_id = ${runId}
                  AND report_kind IN ('completed', 'failed', 'stopped')
                LIMIT 1
              `;
              alreadyTerminallyReported = existingTerminal.length > 0;
              if (!alreadyTerminallyReported && lease.stopReason === "user" && currentTask !== undefined) {
                const preLaunchStop = yield* sql<{ readonly reportKind: string }>`
                  SELECT report_kind AS "reportKind"
                  FROM xtwork_leader_task_reports
                  WHERE task_id = ${lease.taskId}
                    AND run_id = ${`launch/stop:${lease.taskId}`}
                    AND report_kind = 'stopped'
                  LIMIT 1
                `;
                if (
                  preLaunchStop.length > 0 &&
                  isCancelledInitialLaunchRun(
                    currentTask,
                    { id: runId, userMessageId: runUserMessageId },
                    true,
                  )
                ) {
                  hasPreLaunchStopReport = true;
                }
              }
            }
            const taskAlreadySettledForRun =
              currentTask !== undefined &&
              currentTask.runId === null &&
              currentTask.lastSyncedRunId === runId &&
              (currentTask.status === "done" ||
                currentTask.status === "blocked" ||
                currentTask.status === "cancelled");
            if (alreadyTerminallyReported || taskAlreadySettledForRun) {
              const clearedRows = yield* sql<{ readonly id: string }>`
                UPDATE xtwork_leader_tasks
                SET waiting_reason = NULL,
                    updated_at = ${now},
                    revision = revision + 1
                WHERE id = ${lease.taskId}
                  AND waiting_reason = 'stopping'
                  AND (run_id = ${runId} OR (run_id IS NULL AND last_synced_run_id = ${runId}))
                RETURNING id
              `;
              if (clearedRows.length > 0) {
                settledTaskId = lease.taskId;
              }
            } else if (hasPreLaunchStopReport) {
              if (hasReportsTable) {
                yield* sql`
                  UPDATE xtwork_leader_task_reports
                  SET superseded_at = ${now}
                  WHERE task_id = ${lease.taskId}
                    AND run_id = ${runId}
                    AND report_kind = 'needs_user'
                    AND delivered_at IS NULL
                    AND superseded_at IS NULL
                `;
              }
              const syncedRows = yield* sql<{ readonly id: string }>`
                UPDATE xtwork_leader_tasks
                SET status = 'cancelled',
                    outcome_kind = 'stopped',
                    waiting_reason = CASE
                      WHEN waiting_reason = 'stopping' THEN NULL
                      ELSE waiting_reason
                    END,
                    last_synced_run_id = COALESCE(last_synced_run_id, ${runId}),
                    run_id = CASE WHEN run_id = ${runId} THEN NULL ELSE run_id END,
                    completed_at = COALESCE(completed_at, ${now}),
                    updated_at = ${now},
                    revision = revision + 1
                WHERE id = ${lease.taskId}
                  AND (run_id IS NULL OR run_id = ${runId})
                  AND (last_synced_run_id IS NULL OR last_synced_run_id = ${runId})
                  AND status NOT IN ('done', 'blocked')
                RETURNING id
              `;
              if (syncedRows.length > 0) {
                settledTaskId = lease.taskId;
              }
            } else {
              const newerLeases = yield* sql<{ readonly ticket: number }>`
                SELECT ticket
                FROM xtwork_leader_run_leases
                WHERE task_id = ${lease.taskId}
                  AND ticket > ${lease.ticket}
                LIMIT 1
              `;
              const hasNewerLease = newerLeases.length > 0;
              if (hasReportsTable) {
                yield* sql`
                  UPDATE xtwork_leader_task_reports
                  SET superseded_at = ${now}
                  WHERE task_id = ${lease.taskId}
                    AND run_id = ${runId}
                    AND report_kind = 'needs_user'
                    AND delivered_at IS NULL
                    AND superseded_at IS NULL
                `;
              }
              if (currentTask) {
                const canUpdateTaskRow =
                  currentTask.runId === runId || (currentTask.runId === null && !hasNewerLease);
                let reportTask = currentTask;
                if (canUpdateTaskRow) {
                  if (lease.stopReason === "timeout") {
                    const [updatedRow] = yield* sql<TaskRow>`
                      UPDATE xtwork_leader_tasks
                      SET status = 'blocked',
                          outcome_kind = 'failed',
                          waiting_reason = NULL,
                          blocked_reason = COALESCE(NULLIF(blocked_reason, ''), '任务执行超时，已停止。'),
                          last_synced_run_id = ${runId},
                          run_id = NULL,
                          updated_at = ${now},
                          revision = revision + 1
                      WHERE id = ${lease.taskId}
                        AND (run_id = ${runId} OR run_id IS NULL)
                      RETURNING ${selectTaskColumns}
                    `;
                    if (updatedRow) {
                      reportTask = deps.taskQueue.hydrateRow(updatedRow);
                      settledTaskId = reportTask.id;
                    }
                  } else {
                    const [updatedRow] = yield* sql<TaskRow>`
                      UPDATE xtwork_leader_tasks
                      SET status = 'cancelled',
                          outcome_kind = 'stopped',
                          waiting_reason = NULL,
                          last_synced_run_id = ${runId},
                          run_id = NULL,
                          completed_at = COALESCE(completed_at, ${now}),
                          updated_at = ${now},
                          revision = revision + 1
                      WHERE id = ${lease.taskId}
                        AND (run_id = ${runId} OR run_id IS NULL)
                      RETURNING ${selectTaskColumns}
                    `;
                    if (updatedRow) {
                      reportTask = deps.taskQueue.hydrateRow(updatedRow);
                      settledTaskId = reportTask.id;
                    }
                  }
                }
                if (reportTask.originThreadId !== null && deps.onStopSettledInTxn) {
                  const taskForReport = canUpdateTaskRow
                    ? reportTask
                    : {
                        ...reportTask,
                        resultSummary: null,
                        deliverables: [],
                        blockedReason:
                          lease.stopReason === "timeout" ? "任务执行超时，已停止。" : null,
                      };
                  yield* deps.onStopSettledInTxn({
                    task: taskForReport,
                    runId,
                    reportKind: lease.stopReason === "timeout" ? "failed" : "stopped",
                    ...(preProjectTitle !== undefined ? { projectTitle: preProjectTitle } : {}),
                    now,
                  });
                  reportInserted = true;
                  if (settledTaskId === null) {
                    settledTaskId = reportTask.id;
                  }
                }
              }
            }
          }
          if (expectedTicket !== undefined) {
            const deleted = yield* sql<{ readonly ticket: number }>`
              DELETE FROM xtwork_leader_run_leases
              WHERE ticket = ${expectedTicket}
                AND thread_id = ${threadId}
                AND run_id = ${runId}
                AND stop_reason IS NOT NULL
              RETURNING ticket
            `;
            if (deleted.length === 0) {
              return {
                released: false,
                settledTaskId: null as string | null,
                reportInserted: false,
                releasedTicket: null as number | null,
              };
            }
          } else {
            yield* sql`
              DELETE FROM xtwork_leader_run_leases
              WHERE thread_id = ${threadId} AND run_id = ${runId}
            `;
          }
          return { released: true, settledTaskId, reportInserted, releasedTicket: lease.ticket };
        }),
      )
      .pipe(Effect.mapError(imError));
    if (txnResult.released) {
      const key = leaseMapKey(threadId, runId);
      stopRequestedAt.delete(key);
      forceStopAttempted.delete(key);
      runUserMessageIdCache.delete(key);
      if (txnResult.releasedTicket !== null) {
        stopGenerationByTicket.delete(txnResult.releasedTicket);
      }
    }
    return {
      released: txnResult.released,
      settledTaskId: txnResult.settledTaskId,
      reportInserted: txnResult.reportInserted,
    };
  });

  const confirmAndSettleStop: (
    threadId: string,
    runId: string,
    options?: { readonly deferSchedule?: boolean },
  ) => Effect.Effect<{ readonly released: boolean; readonly escalated: boolean }, ImError> =
    Effect.fnUntraced(function* (
      threadId: string,
      runId: string,
      options?: { readonly deferSchedule?: boolean },
    ) {
      const key = leaseMapKey(threadId, runId);
      const reserved = yield* stopLock.withPermit(
        Effect.gen(function* () {
          const lease = yield* getLease(threadId, runId);
          if (!lease || lease.stopReason === null) {
            return null;
          }
          const now = yield* nowMs();
          if (!stopRequestedAt.has(key)) {
            stopRequestedAt.set(key, now);
          }
          let generation = stopGenerationByTicket.get(lease.ticket);
          if (generation === undefined) {
            stopReservationSeq += 1;
            generation = stopReservationSeq;
            stopGenerationByTicket.set(lease.ticket, generation);
          }
          return {
            ticket: lease.ticket,
            runId: lease.runId,
            generation,
          };
        }),
      );
      if (!reserved) {
        return { released: false, escalated: false };
      }

      const tryConditionalSettle = (escalated: boolean) =>
        stopLock.withPermit(
          Effect.gen(function* () {
            if (stopGenerationByTicket.get(reserved.ticket) !== reserved.generation) {
              return {
                released: false,
                escalated,
                settledTaskId: null as string | null,
                reportInserted: false,
              };
            }
            const currentLease = yield* getLease(threadId, reserved.runId);
            if (
              !currentLease ||
              currentLease.ticket !== reserved.ticket ||
              currentLease.runId !== reserved.runId ||
              currentLease.stopReason === null
            ) {
              return {
                released: false,
                escalated,
                settledTaskId: null as string | null,
                reportInserted: false,
              };
            }
            const finalized = yield* finalizeStoppedLease(threadId, reserved.runId, {
              expectedTicket: reserved.ticket,
            });
            return {
              released: finalized.released,
              escalated,
              settledTaskId: finalized.settledTaskId,
              reportInserted: finalized.reportInserted,
            };
          }),
        );

      let outcome: {
        readonly released: boolean;
        readonly escalated: boolean;
        readonly settledTaskId: string | null;
        readonly reportInserted: boolean;
      };

      const inspection = yield* inspectRunStopState(threadId, reserved.runId);
      if (isStopConfirmed(inspection)) {
        outcome = yield* tryConditionalSettle(false);
      } else {
        const shouldEscalate = yield* stopLock.withPermit(
          Effect.gen(function* () {
            if (stopGenerationByTicket.get(reserved.ticket) !== reserved.generation) {
              return false;
            }
            const currentLease = yield* getLease(threadId, reserved.runId);
            if (
              !currentLease ||
              currentLease.ticket !== reserved.ticket ||
              currentLease.runId !== reserved.runId ||
              currentLease.stopReason === null
            ) {
              return false;
            }
            const now = yield* nowMs();
            const requestedAt = stopRequestedAt.get(key) ?? now;
            if (!stopRequestedAt.has(key)) {
              stopRequestedAt.set(key, requestedAt);
            }
            if (
              now - requestedAt >= forceStopGraceMs &&
              !forceStopAttempted.has(key) &&
              deps.threadManagement !== undefined
            ) {
              forceStopAttempted.add(key);
              return true;
            }
            return false;
          }),
        );
        if (shouldEscalate && deps.threadManagement) {
          yield* deps.threadManagement
            .forceStopThread({
              threadId: ThreadId.make(threadId),
              runId: RunId.make(reserved.runId),
            })
            .pipe(Effect.ignore);
          const afterForce = yield* inspectRunStopState(threadId, reserved.runId);
          if (isStopConfirmed(afterForce)) {
            outcome = yield* tryConditionalSettle(true);
          } else {
            outcome = {
              released: false,
              escalated: true,
              settledTaskId: null,
              reportInserted: false,
            };
          }
        } else {
          outcome = {
            released: false,
            escalated: false,
            settledTaskId: null,
            reportInserted: false,
          };
        }
      }

      if (outcome.settledTaskId !== null && deps.onTasksChanged) {
        yield* deps
          .onTasksChanged([outcome.settledTaskId], { wakeReports: outcome.reportInserted })
          .pipe(Effect.ignore);
      }
      if (outcome.released && options?.deferSchedule !== true && !recoveryFenceActive) {
        yield* schedule();
      }
      return { released: outcome.released, escalated: outcome.escalated };
    });

  const requestStop: (input: {
    readonly threadId: string;
    readonly runId: string;
    readonly reason: LeaseStopReason;
    readonly userMessageId?: string | null;
    readonly createIfMissing?: boolean;
  }) => Effect.Effect<
    {
      readonly found: boolean;
      readonly state: LeaseState | null;
      readonly released: boolean;
      readonly escalated: boolean;
    },
    ImError
  > = Effect.fnUntraced(function* (input: {
    readonly threadId: string;
    readonly runId: string;
    readonly reason: LeaseStopReason;
    readonly userMessageId?: string | null;
    readonly createIfMissing?: boolean;
  }) {
    if (typeof input.userMessageId === "string" && input.userMessageId.trim().length > 0) {
      runUserMessageIdCache.set(leaseMapKey(input.threadId, input.runId), input.userMessageId.trim());
    }
    let existing = yield* getLease(input.threadId, input.runId);
    if (!existing && input.createIfMissing === true) {
      const boundTask = yield* loadBoundTask(input.threadId);
      if (boundTask?.isWorkThread) {
        yield* sql`
          INSERT INTO xtwork_leader_run_leases (
            thread_id, run_id, task_id, checkout_key, workspace_mode, state, slot, admitted_at, stop_reason, lease_kind
          )
          VALUES (
            ${input.threadId}, ${input.runId}, ${boundTask.taskId},
            ${`${UNRESOLVED_CHECKOUT_KEY_PREFIX}${input.threadId}`},
            ${boundTask.workspaceMode}, 'waiting', NULL, NULL, ${input.reason}, 'work_thread'
          )
          ON CONFLICT(thread_id, run_id) DO NOTHING
        `.pipe(Effect.mapError(imError));
        existing = yield* getLease(input.threadId, input.runId);
      }
    }
    if (!existing) {
      return { found: false, state: null, released: false, escalated: false };
    }
    const now = yield* nowMs();
    const key = leaseMapKey(input.threadId, input.runId);
    if (!stopRequestedAt.has(key)) {
      stopRequestedAt.set(key, now);
    }
    const hasReportsTable = yield* tableExists("xtwork_leader_task_reports");
    const markedStoppingTaskId = yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const [row] = yield* sql<LeaseRow>`
            SELECT ${selectLeaseColumns}
            FROM xtwork_leader_run_leases
            WHERE thread_id = ${input.threadId} AND run_id = ${input.runId}
            LIMIT 1
          `;
          if (!row) return null as string | null;
          const current = hydrateLeaseRow(row);
          if (current.state === "held") {
            yield* sql`
              UPDATE xtwork_leader_run_leases
              SET state = 'stopping',
                  stop_reason = COALESCE(stop_reason, ${input.reason})
              WHERE thread_id = ${input.threadId} AND run_id = ${input.runId} AND state = 'held'
            `;
          } else if (current.state === "waiting") {
            yield* sql`
              UPDATE xtwork_leader_run_leases
              SET stop_reason = COALESCE(stop_reason, ${input.reason})
              WHERE thread_id = ${input.threadId} AND run_id = ${input.runId} AND state = 'waiting'
            `;
          }
          if (current.taskId !== null) {
            let alreadyTerminallyReported = false;
            if (hasReportsTable) {
              const terminalReport = yield* sql<{ readonly reportKind: string }>`
                SELECT report_kind AS "reportKind"
                FROM xtwork_leader_task_reports
                WHERE task_id = ${current.taskId}
                  AND run_id = ${input.runId}
                  AND report_kind IN ('completed', 'failed', 'stopped')
                LIMIT 1
              `;
              alreadyTerminallyReported = terminalReport.length > 0;
            }
            if (!alreadyTerminallyReported) {
              const updatedRows = yield* sql<{ readonly id: string }>`
                UPDATE xtwork_leader_tasks
                SET status = 'in_progress',
                    waiting_reason = 'stopping',
                    updated_at = ${now},
                    revision = revision + 1
                WHERE id = ${current.taskId}
                  AND (
                    run_id = ${input.runId}
                    OR (
                      run_id IS NULL
                      AND (last_synced_run_id IS NULL OR last_synced_run_id != ${input.runId})
                    )
                  )
                  AND status NOT IN ('done', 'blocked', 'cancelled')
                RETURNING id
              `;
              if (updatedRows.length > 0) {
                return current.taskId;
              }
            }
          }
          return null;
        }),
      )
      .pipe(Effect.mapError(imError));
    if (markedStoppingTaskId !== null && deps.onTasksChanged) {
      yield* deps
        .onTasksChanged([markedStoppingTaskId], { wakeReports: false })
        .pipe(Effect.ignore);
    }
    if (deps.orchestrator) {
      yield* deps.orchestrator
        .dispatch({
          type: "run.interrupt",
          commandId: CommandId.make(`xtwork-stop:${input.reason}:${input.threadId}:${input.runId}`),
          threadId: ThreadId.make(input.threadId),
          runId: RunId.make(input.runId),
          reason:
            input.reason === "timeout"
              ? "Work thread execution timed out."
              : "Stopped by user.",
        })
        .pipe(Effect.ignore);
    }
    const settled = yield* confirmAndSettleStop(input.threadId, input.runId);
    const after = yield* getLease(input.threadId, input.runId);
    return {
      found: true,
      state: after?.state ?? null,
      released: settled.released,
      escalated: settled.escalated,
    };
  });

  const stopTask = Effect.fnUntraced(function* (
    taskId: string,
    reason: LeaseStopReason = "user",
  ) {
    const [row] = yield* sql<LeaseRow>`
      SELECT ${selectLeaseColumns}
      FROM xtwork_leader_run_leases
      WHERE task_id = ${taskId}
      ORDER BY ticket DESC
      LIMIT 1
    `.pipe(Effect.mapError(imError));
    if (row) {
      return yield* requestStop({
        threadId: row.threadId,
        runId: row.runId,
        reason,
      });
    }
    const task = yield* deps.taskQueue.getTask(taskId).pipe(Effect.mapError(imError));
    if (!task) {
      return { found: false, state: null, released: false, escalated: false };
    }
    if (task.status === "done" || task.status === "cancelled" || task.status === "blocked") {
      return { found: true, state: null, released: true, escalated: false };
    }
    if (task.threadId && task.runId) {
      yield* enqueueRunLease({
        threadId: task.threadId,
        runId: task.runId,
        deferSchedule: true,
      });
      return yield* requestStop({
        threadId: task.threadId,
        runId: task.runId,
        reason,
      });
    }
    const preProjectTitle = deps.resolveProjectTitle
      ? yield* deps.resolveProjectTitle(task.projectId).pipe(Effect.orElseSucceed(() => undefined))
      : undefined;
    const now = yield* nowMs();
    const noRunStopOutcome = yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const updatedRows = yield* sql<TaskRow>`
            UPDATE xtwork_leader_tasks
            SET status = ${reason === "timeout" ? "blocked" : "cancelled"},
                outcome_kind = ${reason === "timeout" ? "failed" : "stopped"},
                waiting_reason = NULL,
                run_id = NULL,
                launch_cancelled_at = CASE
                  WHEN last_synced_run_id IS NULL THEN COALESCE(launch_cancelled_at, ${now})
                  ELSE launch_cancelled_at
                END,
                completed_at = ${reason === "timeout" ? null : now},
                updated_at = ${now},
                revision = revision + 1
            WHERE id = ${taskId}
              AND run_id IS NULL
              AND status NOT IN ('done', 'blocked', 'cancelled')
            RETURNING ${selectTaskColumns}
          `;
          if (updatedRows.length === 0) {
            return { updated: false, reportInserted: false };
          }
          const updatedTask = deps.taskQueue.hydrateRow(updatedRows[0]!);
          let reportInserted = false;
          if (updatedTask.originThreadId !== null && deps.onStopSettledInTxn) {
            yield* deps.onStopSettledInTxn({
              task: updatedTask,
              runId: `launch/stop:${updatedTask.id}`,
              reportKind: reason === "timeout" ? "failed" : "stopped",
              ...(preProjectTitle !== undefined ? { projectTitle: preProjectTitle } : {}),
              now,
            });
            reportInserted = true;
          }
          return { updated: true, reportInserted };
        }),
      )
      .pipe(Effect.mapError(imError));
    if (noRunStopOutcome.updated && deps.onTasksChanged) {
      yield* deps
        .onTasksChanged([taskId], { wakeReports: noRunStopOutcome.reportInserted })
        .pipe(Effect.ignore);
    }
    if (!noRunStopOutcome.updated) {
      const latest = yield* deps.taskQueue.getTask(taskId).pipe(Effect.mapError(imError));
      if (latest?.threadId && latest.runId) {
        yield* enqueueRunLease({
          threadId: latest.threadId,
          runId: latest.runId,
          deferSchedule: true,
        });
        return yield* requestStop({
          threadId: latest.threadId,
          runId: latest.runId,
          reason,
        });
      }
    }
    return { found: true, state: null, released: true, escalated: false };
  });

  const onRunSettled = Effect.fnUntraced(function* (input: {
    readonly threadId: string;
    readonly runId: string;
    readonly deferSchedule?: boolean;
  }) {
    const lease = yield* getLease(input.threadId, input.runId);
    if (!lease) return false;
    if (lease.stopReason !== null || lease.state === "stopping") {
      const result = yield* confirmAndSettleStop(input.threadId, input.runId, {
        ...(input.deferSchedule !== undefined ? { deferSchedule: input.deferSchedule } : {}),
      });
      return result.released;
    }
    const inspection = yield* inspectRunStopState(input.threadId, input.runId);
    if (!isStopConfirmed(inspection)) {
      return false;
    }
    yield* sql
      .withTransaction(
        sql`
          DELETE FROM xtwork_leader_run_leases
          WHERE thread_id = ${input.threadId}
            AND run_id = ${input.runId}
            AND state != 'stopping'
            AND stop_reason IS NULL
        `,
      )
      .pipe(Effect.mapError(imError));
    runUserMessageIdCache.delete(leaseMapKey(input.threadId, input.runId));
    if (input.deferSchedule !== true && !recoveryFenceActive) {
      yield* schedule();
    }
    return true;
  });

  const reconcilePendingOutboxRuns = Effect.fnUntraced(function* (strict = false) {
    const hasOutbox = yield* tableExists("orchestration_v2_effect_outbox", strict);
    if (!hasOutbox) return;
    const query = sql<{ readonly threadId: string; readonly runId: string }>`
      SELECT DISTINCT
        thread_id AS "threadId",
        json_extract(payload_json, '$.runId') AS "runId"
      FROM orchestration_v2_effect_outbox
      WHERE status = 'pending'
        AND effect_type IN ('provider-turn.start', 'provider-turn.restart')
        AND json_extract(payload_json, '$.runId') IS NOT NULL
    `;
    const rows = strict
      ? yield* query.pipe(Effect.mapError(imError))
      : yield* query.pipe(Effect.orElseSucceed(() => [] as const));
    for (const row of rows) {
      if (!row.threadId || !row.runId) continue;
      const existing = strict
        ? yield* getLease(row.threadId, row.runId)
        : yield* getLease(row.threadId, row.runId).pipe(Effect.orElseSucceed(() => undefined));
      if (!existing) {
        const enqueueEffect = enqueueRunLease({
          threadId: row.threadId,
          runId: row.runId,
          ...(strict ? { deferSchedule: true } : {}),
        });
        if (strict) {
          yield* enqueueEffect;
        } else {
          yield* enqueueEffect.pipe(Effect.ignore);
        }
      }
    }
  });

  const sweep = Effect.fnUntraced(function* () {
    yield* reconcilePendingOutboxRuns();
    const leases = yield* listLeases();
    const now = yield* nowMs();
    for (const lease of leases) {
      if (lease.state === "stopping" || lease.stopReason !== null) {
        yield* confirmAndSettleStop(lease.threadId, lease.runId).pipe(Effect.ignore);
        continue;
      }
      if (lease.state === "held") {
        if (
          (lease.taskId !== null || lease.leaseKind === "proactive_auto") &&
          lease.admittedAt !== null &&
          now - lease.admittedAt >= executionTimeoutMs
        ) {
          yield* requestStop({
            threadId: lease.threadId,
            runId: lease.runId,
            reason: "timeout",
          }).pipe(Effect.ignore);
          continue;
        }
        const inspection = yield* inspectRunStopState(lease.threadId, lease.runId);
        if (isStopConfirmed(inspection)) {
          yield* onRunSettled({ threadId: lease.threadId, runId: lease.runId }).pipe(Effect.ignore);
        }
      }
    }
    yield* schedule();
  });

  const handleDomainEvent = Effect.fnUntraced(function* (event: {
    readonly type: string;
    readonly threadId: string;
    readonly runId?: string | null | undefined;
    readonly payload?: unknown;
  }) {
    const payload =
      event.payload && typeof event.payload === "object"
        ? (event.payload as Record<string, unknown>)
        : undefined;
    const runIdFromPayload =
      typeof payload?.id === "string"
        ? payload.id
        : typeof payload?.runId === "string"
          ? payload.runId
          : undefined;
    const runId = event.runId ?? runIdFromPayload ?? undefined;
    const userMessageId =
      typeof payload?.userMessageId === "string" ? payload.userMessageId : undefined;
    if (event.type === "run.created" && runId) {
      const status = typeof payload?.status === "string" ? payload.status : "starting";
      if (status === "starting" || status === "running" || status === "waiting") {
        yield* enqueueRunLease({
          threadId: event.threadId,
          runId,
          ...(userMessageId !== undefined ? { userMessageId } : {}),
        }).pipe(Effect.ignore);
      }
      return;
    }
    if (event.type === "run.updated" && runId) {
      const status = typeof payload?.status === "string" ? payload.status : "";
      if (status === "starting" || status === "running" || status === "waiting") {
        yield* enqueueRunLease({
          threadId: event.threadId,
          runId,
          ...(userMessageId !== undefined ? { userMessageId } : {}),
        }).pipe(Effect.ignore);
      } else if (
        status === "completed" ||
        status === "failed" ||
        status === "cancelled" ||
        status === "interrupted" ||
        status === "rolled_back"
      ) {
        yield* onRunSettled({ threadId: event.threadId, runId }).pipe(Effect.ignore);
      }
      return;
    }
    if (event.type === "provider-turn.updated") {
      const status = typeof payload?.status === "string" ? payload.status : "";
      if (isTerminalProviderTurnStatus(status)) {
        if (runId) {
          yield* onRunSettled({ threadId: event.threadId, runId }).pipe(Effect.ignore);
        } else {
          const leases = yield* listLeases().pipe(Effect.orElseSucceed(() => []));
          for (const lease of leases) {
            if (lease.threadId === event.threadId) {
              yield* onRunSettled({ threadId: lease.threadId, runId: lease.runId }).pipe(
                Effect.ignore,
              );
            }
          }
        }
      }
      return;
    }
    if (event.type === "thread.archived" || event.type === "thread.deleted") {
      const leases = yield* listLeases().pipe(Effect.orElseSucceed(() => []));
      for (const lease of leases) {
        if (lease.threadId === event.threadId) {
          yield* requestStop({
            threadId: lease.threadId,
            runId: lease.runId,
            reason: "user",
          }).pipe(Effect.ignore);
        }
      }
    }
  });

  const startBackgroundLoops = Effect.fnUntraced(function* () {
    if (loopsStarted) return;
    loopsStarted = true;
    if (deps.orchestrator) {
      const orchestrator = deps.orchestrator;
      const streamFiber = yield* Effect.forkDetach(
        orchestrator.streamDomainEvents.pipe(
          Stream.runForEach((event) =>
            handleDomainEvent({
              type: event.type,
              threadId: event.threadId,
              runId: event.runId,
              payload: event.payload,
            }),
          ),
          Effect.ignore,
          Effect.repeat(Schedule.spaced(Duration.millis(1_000))),
        ),
      );
      backgroundFibers.push(streamFiber);
    }
    const sweeperFiber = yield* Effect.forkDetach(
      Effect.sleep(Duration.millis(sweepIntervalMs)).pipe(
        Effect.andThen(
          sweep().pipe(
            Effect.ignore,
            Effect.repeat(Schedule.spaced(Duration.millis(sweepIntervalMs))),
          ),
        ),
      ),
    );
    backgroundFibers.push(sweeperFiber);
  });

  const beginStartupRecovery = (): Effect.Effect<void> =>
    Effect.sync(() => {
      recoveryFenceActive = true;
    });

  const finishStartupRecovery = (): Effect.Effect<void> =>
    Effect.sync(() => {
      recoveryFenceActive = false;
    });

  const recoverActiveUserLeases = Effect.fnUntraced(function* (options?: {
    readonly strict?: boolean;
  }) {
    const strict = options?.strict === true;
    const hasRunsTable = yield* tableExists("orchestration_v2_projection_runs", strict);
    if (!hasRunsTable) return;
    const activeUserCandidateRuns = yield* sql<{
      readonly threadId: string;
      readonly runId: string;
      readonly status: string;
    }>`
      SELECT thread_id AS "threadId", run_id AS "runId", status
      FROM orchestration_v2_projection_runs
      WHERE status IN ('running', 'waiting')
    `.pipe(Effect.mapError(imError));
    for (const run of activeUserCandidateRuns) {
      const boundTask = yield* loadBoundTask(run.threadId, strict);
      if (!boundTask?.isWorkThread) {
        const resolvedCheckoutKey = yield* resolveCheckoutKeyForThread(run.threadId, boundTask);
        if (!resolvedCheckoutKey || isUnresolvedCheckoutKey(resolvedCheckoutKey)) {
          if (strict) {
            return yield* new ImError({
              message: `活跃用户线程 ${run.threadId} 无法解析工作目录，已阻止开启调度门禁。`,
              code: "USER_CHECKOUT_UNRESOLVED",
            });
          }
          yield* enqueueRunLease({
            threadId: run.threadId,
            runId: run.runId,
            initialState: "waiting",
            deferSchedule: true,
          });
          continue;
        }
        const promoted = yield* enqueueRunLease({
          threadId: run.threadId,
          runId: run.runId,
          initialState: "held",
          checkoutKeyOverride: resolvedCheckoutKey,
          deferSchedule: true,
        });
        if (
          strict &&
          (!promoted ||
            promoted.state !== "held" ||
            isUnresolvedCheckoutKey(promoted.checkoutKey))
        ) {
          return yield* new ImError({
            message: `活跃用户线程 ${run.threadId} 未能持有有效目录租约，已阻止开启调度门禁。`,
            code: "USER_CHECKOUT_UNRESOLVED",
          });
        }
      }
    }
  });

  const recoverOnStartup = Effect.fnUntraced(function* (options?: {
    readonly startBackgroundLoops?: boolean;
    readonly strict?: boolean;
    readonly releaseRecoveryFence?: boolean;
  }) {
    const strict = options?.strict === true;
    const wasFenced = recoveryFenceActive;
    recoveryFenceActive = true;
    return yield* Effect.gen(function* () {
      yield* recoverActiveUserLeases({ strict });
      const existingLeases = yield* listLeases();
      const recoveryNow = yield* nowMs();
      for (const lease of existingLeases) {
        if (lease.state === "stopping" || lease.stopReason !== null) {
          const stopEff = requestStop({
            threadId: lease.threadId,
            runId: lease.runId,
            reason: lease.stopReason ?? "user",
          });
          if (strict) {
            yield* stopEff;
          } else {
            yield* stopEff.pipe(Effect.ignore);
          }
          continue;
        }
        const inspection = yield* inspectRunStopState(lease.threadId, lease.runId);
        if (isStopConfirmed(inspection)) {
          yield* sql`
            DELETE FROM xtwork_leader_run_leases
            WHERE thread_id = ${lease.threadId} AND run_id = ${lease.runId}
          `.pipe(Effect.mapError(imError));
          continue;
        }
        if (
          lease.state === "held" &&
          (lease.taskId !== null || lease.leaseKind === "proactive_auto") &&
          lease.admittedAt !== null &&
          recoveryNow - lease.admittedAt >= executionTimeoutMs
        ) {
          const timeoutEff = requestStop({
            threadId: lease.threadId,
            runId: lease.runId,
            reason: "timeout",
          });
          if (strict) {
            yield* timeoutEff;
          } else {
            yield* timeoutEff.pipe(Effect.ignore);
          }
        }
      }
      const hasRunsTable = yield* tableExists("orchestration_v2_projection_runs", strict);
      if (hasRunsTable) {
        const activeRuns = yield* sql<{
          readonly threadId: string;
          readonly runId: string;
          readonly status: string;
        }>`
          SELECT thread_id AS "threadId", run_id AS "runId", status
          FROM orchestration_v2_projection_runs
          WHERE status IN ('starting', 'running', 'waiting')
        `.pipe(Effect.mapError(imError));
        for (const run of activeRuns) {
          const boundTask = yield* loadBoundTask(run.threadId, strict);
          if (!boundTask?.isWorkThread && (run.status === "running" || run.status === "waiting")) {
            continue;
          }
          yield* enqueueRunLease({
            threadId: run.threadId,
            runId: run.runId,
            initialState: "waiting",
            deferSchedule: true,
          });
        }
      }
      yield* reconcilePendingOutboxRuns(true);
      recoveryFenceActive = false;
      yield* schedule();
      enableXtworkCheckoutLeaseGate(gateOwner);
      if (deps.effectOutbox) {
        yield* deps.effectOutbox.notifyAvailable(MAX_BACKGROUND_SLOTS).pipe(Effect.ignore);
      }
      if (options?.startBackgroundLoops !== false) {
        yield* startBackgroundLoops();
      }
    }).pipe(
      Effect.onError(() =>
        Effect.sync(() => {
          recoveryFenceActive = options?.releaseRecoveryFence === true ? false : wasFenced;
        }),
      ),
    );
  });

  const shutdown = Effect.fnUntraced(function* () {
    recoveryFenceActive = false;
    disableXtworkCheckoutLeaseGate(gateOwner);
    stopRequestedAt.clear();
    forceStopAttempted.clear();
    stopGenerationByTicket.clear();
    runUserMessageIdCache.clear();
    const fibers = backgroundFibers.splice(0, backgroundFibers.length);
    loopsStarted = false;
    yield* Effect.forEach(fibers, (fiber) => Fiber.interrupt(fiber).pipe(Effect.ignore), {
      discard: true,
    });
  });

  const scheduler: CheckoutScheduler = {
    enqueueRunLease,
    schedule,
    onRunSettled,
    requestStop,
    stopTask,
    confirmAndSettleStop,
    sweep,
    beginStartupRecovery,
    finishStartupRecovery,
    recoverActiveUserLeases,
    recoverOnStartup,
    shutdown,
    listLeases,
    getLease,
  };
  return scheduler;
});
