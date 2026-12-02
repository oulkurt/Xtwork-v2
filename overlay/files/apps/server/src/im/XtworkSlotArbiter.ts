// @effect-diagnostics nodeBuiltinImport:off globalTimers:off globalDate:off globalDateInEffect:off globalJsonInEffect:off effectTryWithoutCatch:off globalErrorInEffectCatch:off globalErrorInEffectFailure:off effectFnOpportunity:off deterministicKeys:off matchBooleanToIsSuccess:off
import {
  CommandId,
  EnvironmentId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import { projectThreadAwarenessV2 } from "@t3tools/shared/agentAwareness";
import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import { randomUUID } from "node:crypto";
import type { OrchestratorV2 } from "../orchestration-v2/Orchestrator.ts";
import type { AgentAwarenessThread } from "../orchestration-v2/ProjectionStore.ts";

export interface ExecutionBudget {
  readonly maxGlobalConcurrentCrew: number;
  readonly maxPerProjectConcurrentCrew: number;
  readonly maxAutoDelegationsPerCrew: number;
  readonly launchLeaseTtlMs: number;
  readonly digestDebounceMs: number;
}

export const DEFAULT_CREW_BUDGET: ExecutionBudget = Object.freeze({
  maxGlobalConcurrentCrew: 2,
  maxPerProjectConcurrentCrew: 1,
  maxAutoDelegationsPerCrew: 1,
  launchLeaseTtlMs: 30_000,
  digestDebounceMs: 4_000,
});

export interface CrewSlotBudgetView {
  readonly activeGlobal: number;
  readonly maxGlobal: number;
  readonly maxPerProject: number;
  readonly activeByProject: Readonly<Record<string, number>>;
  readonly activeCrewIds: readonly string[];
  readonly queuedCount: number;
}

export interface CombinedSlotUsage {
  readonly activeGlobal: number;
  readonly maxGlobal: number;
  readonly maxPerProject: number;
  readonly activeByProject: Record<string, number>;
  readonly activeCrewIds: string[];
  readonly activeHandoffIds: string[];
  readonly queuedCrewCount: number;
  readonly queuedHandoffCount: number;
  readonly queuedCount: number;
  readonly hasUnresolvedLegacyProject?: boolean;
}

export const ACTIVE_SNAPSHOT_PHASES = new Set([
  "starting",
  "running",
  "waiting_for_approval",
  "waiting_for_input",
]);

export const ACTIVE_ORCHESTRATOR_RUN_STATUSES = new Set([
  "queued",
  "preparing",
  "starting",
  "running",
  "waiting",
]);

export function deriveThreadLivePhase(thread: AgentAwarenessThread): string | null {
  const view = projectThreadAwarenessV2({
    environmentId: EnvironmentId.make("local"),
    project: { title: "project" },
    thread,
  });
  return view?.phase ?? null;
}

export function isSnapshotThreadActive(thread: AgentAwarenessThread): boolean {
  const rawStatus = thread.activityRunStatus ?? thread.status;
  if (ACTIVE_ORCHESTRATOR_RUN_STATUSES.has(rawStatus)) {
    return true;
  }
  const phase = deriveThreadLivePhase(thread);
  return phase !== null && ACTIVE_SNAPSHOT_PHASES.has(phase);
}

export function isThreadNotFoundError(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 8 && current != null; depth++) {
    if (typeof current === "string") {
      return /thread\b[^\n]*not found/iu.test(current);
    }
    if (typeof current === "object") {
      const rec = current as {
        readonly _tag?: unknown;
        readonly name?: unknown;
        readonly code?: unknown;
        readonly message?: unknown;
        readonly cause?: unknown;
      };
      if (
        rec._tag === "ProjectionStoreThreadNotFoundError" ||
        rec.name === "ProjectionStoreThreadNotFoundError" ||
        rec.code === "THREAD_NOT_FOUND"
      ) {
        return true;
      }
      if (typeof rec.message === "string" && /thread\b[^\n]*not found/iu.test(rec.message)) {
        return true;
      }
      current = rec.cause;
      continue;
    }
    break;
  }
  return false;
}

export function mapTerminalOrchestratorRunStatus(
  status: string,
): "completed" | "failed" | "cancelled" {
  if (status === "completed") return "completed";
  if (status === "cancelled" || status === "interrupted" || status === "aborted") {
    return "cancelled";
  }
  return "failed";
}

function storedEventsConfirmTerminal(
  storedEvents: ReadonlyArray<{
    readonly event?: {
      readonly type?: unknown;
      readonly payload?: unknown;
    };
  }>,
  runId: string,
): boolean {
  for (const entry of storedEvents) {
    const ev = entry.event;
    if (!ev || typeof ev.type !== "string" || !ev.payload || typeof ev.payload !== "object") {
      continue;
    }
    const payload = ev.payload as Record<string, unknown>;
    const payloadRunId = payload.id ?? payload.runId;
    if (payloadRunId !== undefined && payloadRunId !== runId) {
      continue;
    }
    if (
      ev.type === "run.cancelled" ||
      ev.type === "run.interrupted" ||
      ev.type === "run.completed" ||
      ev.type === "run.failed"
    ) {
      return true;
    }
    if (
      ev.type === "run.updated" &&
      typeof payload.status === "string" &&
      !ACTIVE_ORCHESTRATOR_RUN_STATUSES.has(payload.status)
    ) {
      return true;
    }
  }
  return false;
}

export const cancelOrInterruptOrchestratorRun = Effect.fnUntraced(function* (input: {
  readonly orchestrator: Pick<OrchestratorV2["Service"], "dispatch">;
  readonly threadId: string;
  readonly runId: string;
  readonly runStatus?: string | null | undefined;
  readonly commandIdPrefix: string;
  readonly reason?: string;
}) {
  const tid = ThreadId.make(input.threadId);
  const rid = RunId.make(input.runId);
  const attemptId = randomUUID().slice(0, 12);
  if (input.runStatus === "queued") {
    const cancelled = yield* input.orchestrator
      .dispatch({
        type: "queued-run.cancel",
        commandId: CommandId.make(`${input.commandIdPrefix}:cancel:${input.runId}:${attemptId}`),
        threadId: tid,
        runId: rid,
      })
      .pipe(Effect.result);
    if (cancelled._tag === "Success") {
      return {
        accepted: true,
        confirmedTerminal: storedEventsConfirmTerminal(cancelled.success.storedEvents, input.runId),
      };
    }
    const fallbackInterrupt = yield* input.orchestrator
      .dispatch({
        type: "run.interrupt",
        commandId: CommandId.make(`${input.commandIdPrefix}:int:${input.runId}:${attemptId}`),
        threadId: tid,
        runId: rid,
        ...(input.reason ? { reason: input.reason } : {}),
      })
      .pipe(Effect.result);
    if (fallbackInterrupt._tag === "Success") {
      return {
        accepted: true,
        confirmedTerminal: storedEventsConfirmTerminal(
          fallbackInterrupt.success.storedEvents,
          input.runId,
        ),
      };
    }
    return { accepted: false, confirmedTerminal: false };
  }
  const interrupted = yield* input.orchestrator
    .dispatch({
      type: "run.interrupt",
      commandId: CommandId.make(`${input.commandIdPrefix}:int:${input.runId}:${attemptId}`),
      threadId: tid,
      runId: rid,
      ...(input.reason ? { reason: input.reason } : {}),
    })
    .pipe(Effect.result);
  if (interrupted._tag === "Success") {
    return {
      accepted: true,
      confirmedTerminal: storedEventsConfirmTerminal(interrupted.success.storedEvents, input.runId),
    };
  }
  const fallbackCancel = yield* input.orchestrator
    .dispatch({
      type: "queued-run.cancel",
      commandId: CommandId.make(`${input.commandIdPrefix}:cancel:${input.runId}:${attemptId}`),
      threadId: tid,
      runId: rid,
    })
    .pipe(Effect.result);
  if (fallbackCancel._tag === "Success") {
    return {
      accepted: true,
      confirmedTerminal: storedEventsConfirmTerminal(
        fallbackCancel.success.storedEvents,
        input.runId,
      ),
    };
  }
  return { accepted: false, confirmedTerminal: false };
});

type ArbiterCrewRow = {
  readonly crewId: string;
  readonly threadId: string;
  readonly projectId: string;
  readonly state: string;
  readonly leaseExpiresAt: number | null;
  readonly interruptPending?: number;
};

type ArbiterHandoffRow = {
  readonly handoffId: string;
  readonly targetThreadId: string | null;
  readonly projectId: string | null;
  readonly state: string;
  readonly leaseExpiresAt: number | null;
  readonly interruptPending?: number;
};

const sharedArbiters = new WeakMap<object, SlotArbiter>();

export const makeSlotArbiter = Effect.fnUntraced(function* (options?: {
  readonly budget?: Partial<ExecutionBudget>;
}) {
  const sql = yield* SqlClient.SqlClient;
  const budget: ExecutionBudget = { ...DEFAULT_CREW_BUDGET, ...(options?.budget ?? {}) };
  const reservationLock = Semaphore.makeUnsafe(1);

  const tableExists = (tableName: string) =>
    sql<{ readonly name: string }>`
      SELECT name FROM sqlite_master WHERE type = 'table' AND name = ${tableName} LIMIT 1
    `.pipe(Effect.map((rows) => rows.length > 0));

  const resolveLegacyHandoffProjects = Effect.fnUntraced(function* (input: {
    readonly snapshotByThread: ReadonlyMap<string, AgentAwarenessThread>;
    readonly getThreadShell?: (
      threadId: ThreadId,
    ) => Effect.Effect<{ readonly projectId?: string | null } | null>;
  }): Effect.fn.Return<ReadonlyMap<string, string>, never> {
    const resolved = new Map<string, string>();
    const hasHandoffTable = yield* tableExists("xtwork_squad_handoffs").pipe(
      Effect.orElseSucceed(() => false),
    );
    if (!hasHandoffTable) return resolved;
    const handoffCols = yield* sql<{ readonly name: string }>`
      PRAGMA table_info(xtwork_squad_handoffs)
    `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<{ readonly name: string }>));
    const hasEffectiveProject = handoffCols.some((c) => c.name === "effective_project_id");
    const hasProjectId = handoffCols.some((c) => c.name === "project_id");
    const hasInterruptPending = handoffCols.some((c) => c.name === "interrupt_pending");
    const hasInterruptThreadId = handoffCols.some((c) => c.name === "interrupt_thread_id");
    const hasTargetRunId = handoffCols.some((c) => c.name === "target_run_id");
    type LegacyRow = {
      readonly handoffId: string;
      readonly targetThreadId: string | null;
      readonly targetRunId: string | null;
      readonly projectId: string | null;
    };
    const projectExpr =
      hasEffectiveProject && hasProjectId
        ? sql`COALESCE(effective_project_id, project_id)`
        : hasEffectiveProject
          ? sql`effective_project_id`
          : hasProjectId
            ? sql`project_id`
            : sql`NULL`;
    const threadExpr = hasInterruptThreadId
      ? sql`COALESCE(target_thread_id, interrupt_thread_id)`
      : sql`target_thread_id`;
    const runExpr = hasTargetRunId ? sql`target_run_id` : sql`NULL`;
    const whereExpr = hasInterruptPending
      ? sql`state IN ('launching', 'running') OR interrupt_pending = 1`
      : sql`state IN ('launching', 'running')`;
    const rows = yield* sql<LegacyRow>`
      SELECT handoff_id AS "handoffId", ${threadExpr} AS "targetThreadId",
        ${runExpr} AS "targetRunId", ${projectExpr} AS "projectId"
      FROM xtwork_squad_handoffs
      WHERE ${whereExpr}
    `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<LegacyRow>));
    const missingRows = rows.filter((r) => !r.projectId);
    if (missingRows.length === 0) return resolved;
    const hasRunPolicies = yield* tableExists("xtwork_run_policies").pipe(
      Effect.orElseSucceed(() => false),
    );
    for (const row of missingRows) {
      let threadId = row.targetThreadId;
      if (!threadId && hasRunPolicies) {
        if (row.targetRunId) {
          const [byRun] = yield* sql<{ readonly threadId: string }>`
            SELECT thread_id AS "threadId" FROM xtwork_run_policies
            WHERE run_id = ${row.targetRunId} LIMIT 1
          `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<{ readonly threadId: string }>));
          threadId = byRun?.threadId ?? null;
        }
        if (!threadId) {
          const prefix = `squad-handoff:${row.handoffId}:%`;
          const [byCmd] = yield* sql<{ readonly threadId: string }>`
            SELECT thread_id AS "threadId" FROM xtwork_run_policies
            WHERE command_id LIKE ${prefix}
            ORDER BY created_at DESC
            LIMIT 1
          `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<{ readonly threadId: string }>));
          threadId = byCmd?.threadId ?? null;
        }
      }
      if (!threadId) continue;
      const fromSnap = input.snapshotByThread.get(threadId)?.projectId;
      if (fromSnap) {
        resolved.set(row.handoffId, String(fromSnap));
        continue;
      }
      if (input.getThreadShell) {
        const shell = yield* input.getThreadShell(ThreadId.make(threadId));
        if (shell?.projectId) {
          resolved.set(row.handoffId, String(shell.projectId));
        }
      }
    }
    return resolved;
  });

  const computeUsageInTxn = Effect.fnUntraced(function* (input: {
    readonly nowMs: number;
    readonly snapshotByThread: ReadonlyMap<string, AgentAwarenessThread>;
    readonly hasProjection: boolean;
    readonly snapshotFailed?: boolean;
    readonly handoffProjectByHandoffId?: ReadonlyMap<string, string>;
  }): Effect.fn.Return<CombinedSlotUsage, never> {
    const activeByProject: Record<string, number> = {};
    const activeCrewIds: string[] = [];
    const activeHandoffIds: string[] = [];
    let queuedCrewCount = 0;
    let queuedHandoffCount = 0;
    let hasUnresolvedLegacyProject = false;

    const hasCrewTable = yield* tableExists("xtwork_crew_runs").pipe(Effect.orElseSucceed(() => false));
    if (hasCrewTable) {
      const crewCols = yield* sql<{ readonly name: string }>`
        PRAGMA table_info(xtwork_crew_runs)
      `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<{ readonly name: string }>));
      const hasCrewInterruptPending = crewCols.some((c) => c.name === "interrupt_pending");
      const crewRows = hasCrewInterruptPending
        ? yield* sql<ArbiterCrewRow>`
            SELECT crew_id AS "crewId", thread_id AS "threadId", project_id AS "projectId",
              state, lease_expires_at AS "leaseExpiresAt", interrupt_pending AS "interruptPending"
            FROM xtwork_crew_runs
            WHERE state IN ('launching', 'running', 'queued') OR interrupt_pending = 1
          `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<ArbiterCrewRow>))
        : yield* sql<ArbiterCrewRow>`
            SELECT crew_id AS "crewId", thread_id AS "threadId", project_id AS "projectId",
              state, lease_expires_at AS "leaseExpiresAt", 0 AS "interruptPending"
            FROM xtwork_crew_runs
            WHERE state IN ('launching', 'running', 'queued')
          `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<ArbiterCrewRow>));
      for (const row of crewRows) {
        const interrupting = Number(row.interruptPending ?? 0) === 1;
        if (!interrupting && row.state === "queued") {
          queuedCrewCount += 1;
          continue;
        }
        const snap = input.snapshotByThread.get(row.threadId);
        const activeFromSnapshot = snap !== undefined && isSnapshotThreadActive(snap);
        if (
          interrupting ||
          row.state === "launching" ||
          row.state === "running" ||
          activeFromSnapshot
        ) {
          activeCrewIds.push(row.crewId);
          activeByProject[row.projectId] = (activeByProject[row.projectId] ?? 0) + 1;
        }
      }
    }

    const hasHandoffTable = yield* tableExists("xtwork_squad_handoffs").pipe(
      Effect.orElseSucceed(() => false),
    );
    if (hasHandoffTable) {
      const handoffCols = yield* sql<{ readonly name: string }>`
        PRAGMA table_info(xtwork_squad_handoffs)
      `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<{ readonly name: string }>));
      const hasEffectiveProject = handoffCols.some((c) => c.name === "effective_project_id");
      const hasProjectId = handoffCols.some((c) => c.name === "project_id");
      const hasHandoffInterruptPending = handoffCols.some((c) => c.name === "interrupt_pending");
      const hasHandoffInterruptThreadId = handoffCols.some((c) => c.name === "interrupt_thread_id");
      const handoffRows =
        hasHandoffInterruptPending
          ? hasEffectiveProject && hasProjectId
            ? yield* sql<ArbiterHandoffRow>`
                SELECT handoff_id AS "handoffId",
                  ${hasHandoffInterruptThreadId ? sql`COALESCE(target_thread_id, interrupt_thread_id)` : sql`target_thread_id`} AS "targetThreadId",
                  COALESCE(effective_project_id, project_id) AS "projectId", state, lease_expires_at AS "leaseExpiresAt",
                  interrupt_pending AS "interruptPending"
                FROM xtwork_squad_handoffs
                WHERE state IN ('launching', 'running', 'queued') OR interrupt_pending = 1
              `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<ArbiterHandoffRow>))
            : hasEffectiveProject
              ? yield* sql<ArbiterHandoffRow>`
                  SELECT handoff_id AS "handoffId",
                    ${hasHandoffInterruptThreadId ? sql`COALESCE(target_thread_id, interrupt_thread_id)` : sql`target_thread_id`} AS "targetThreadId",
                    effective_project_id AS "projectId", state, lease_expires_at AS "leaseExpiresAt",
                    interrupt_pending AS "interruptPending"
                  FROM xtwork_squad_handoffs
                  WHERE state IN ('launching', 'running', 'queued') OR interrupt_pending = 1
                `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<ArbiterHandoffRow>))
              : hasProjectId
                ? yield* sql<ArbiterHandoffRow>`
                    SELECT handoff_id AS "handoffId",
                      ${hasHandoffInterruptThreadId ? sql`COALESCE(target_thread_id, interrupt_thread_id)` : sql`target_thread_id`} AS "targetThreadId",
                      project_id AS "projectId", state, lease_expires_at AS "leaseExpiresAt",
                      interrupt_pending AS "interruptPending"
                    FROM xtwork_squad_handoffs
                    WHERE state IN ('launching', 'running', 'queued') OR interrupt_pending = 1
                  `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<ArbiterHandoffRow>))
                : yield* sql<ArbiterHandoffRow>`
                    SELECT handoff_id AS "handoffId",
                      ${hasHandoffInterruptThreadId ? sql`COALESCE(target_thread_id, interrupt_thread_id)` : sql`target_thread_id`} AS "targetThreadId",
                      NULL AS "projectId", state, lease_expires_at AS "leaseExpiresAt",
                      interrupt_pending AS "interruptPending"
                    FROM xtwork_squad_handoffs
                    WHERE state IN ('launching', 'running', 'queued') OR interrupt_pending = 1
                  `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<ArbiterHandoffRow>))
          : hasEffectiveProject && hasProjectId
            ? yield* sql<ArbiterHandoffRow>`
                SELECT handoff_id AS "handoffId", target_thread_id AS "targetThreadId",
                  COALESCE(effective_project_id, project_id) AS "projectId", state, lease_expires_at AS "leaseExpiresAt",
                  0 AS "interruptPending"
                FROM xtwork_squad_handoffs
                WHERE state IN ('launching', 'running', 'queued')
              `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<ArbiterHandoffRow>))
            : hasEffectiveProject
              ? yield* sql<ArbiterHandoffRow>`
                  SELECT handoff_id AS "handoffId", target_thread_id AS "targetThreadId",
                    effective_project_id AS "projectId", state, lease_expires_at AS "leaseExpiresAt",
                    0 AS "interruptPending"
                  FROM xtwork_squad_handoffs
                  WHERE state IN ('launching', 'running', 'queued')
                `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<ArbiterHandoffRow>))
              : hasProjectId
                ? yield* sql<ArbiterHandoffRow>`
                    SELECT handoff_id AS "handoffId", target_thread_id AS "targetThreadId",
                      project_id AS "projectId", state, lease_expires_at AS "leaseExpiresAt",
                      0 AS "interruptPending"
                    FROM xtwork_squad_handoffs
                    WHERE state IN ('launching', 'running', 'queued')
                  `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<ArbiterHandoffRow>))
                : yield* sql<ArbiterHandoffRow>`
                    SELECT handoff_id AS "handoffId", target_thread_id AS "targetThreadId",
                      NULL AS "projectId", state, lease_expires_at AS "leaseExpiresAt",
                      0 AS "interruptPending"
                    FROM xtwork_squad_handoffs
                    WHERE state IN ('launching', 'running', 'queued')
                  `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<ArbiterHandoffRow>));
      for (const row of handoffRows) {
        const interrupting = Number(row.interruptPending ?? 0) === 1;
        if (!interrupting && row.state === "queued") {
          queuedHandoffCount += 1;
          continue;
        }
        const snap = row.targetThreadId ? input.snapshotByThread.get(row.targetThreadId) : undefined;
        const activeFromSnapshot = snap !== undefined && isSnapshotThreadActive(snap);
        if (
          interrupting ||
          row.state === "launching" ||
          row.state === "running" ||
          activeFromSnapshot
        ) {
          activeHandoffIds.push(row.handoffId);
          const resolvedProjectId =
            row.projectId ||
            input.handoffProjectByHandoffId?.get(row.handoffId) ||
            (snap?.projectId ? String(snap.projectId) : undefined);
          if (!resolvedProjectId) {
            hasUnresolvedLegacyProject = true;
          }
          const effectiveProjectId = resolvedProjectId ?? "proj-scratch";
          activeByProject[effectiveProjectId] = (activeByProject[effectiveProjectId] ?? 0) + 1;
        }
      }
    }

    return {
      activeGlobal: activeCrewIds.length + activeHandoffIds.length,
      maxGlobal: budget.maxGlobalConcurrentCrew,
      maxPerProject: budget.maxPerProjectConcurrentCrew,
      activeByProject,
      activeCrewIds,
      activeHandoffIds,
      queuedCrewCount,
      queuedHandoffCount,
      queuedCount: queuedCrewCount + queuedHandoffCount,
      hasUnresolvedLegacyProject,
    };
  });

  const withReservationLock = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    reservationLock.withPermit(effect);

  const withReservationTxn = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    reservationLock.withPermit(sql.withTransaction(effect));

  const getBudgetView = (input: {
    readonly nowMs?: number;
    readonly snapshotByThread?: ReadonlyMap<string, AgentAwarenessThread>;
    readonly hasProjection?: boolean;
    readonly getThreadShell?: (
      threadId: ThreadId,
    ) => Effect.Effect<{ readonly projectId?: string | null } | null>;
    readonly handoffProjectByHandoffId?: ReadonlyMap<string, string>;
  }): Effect.Effect<CrewSlotBudgetView> =>
    Effect.gen(function* () {
      const snapshotByThread = input.snapshotByThread ?? new Map<string, AgentAwarenessThread>();
      const handoffProjectByHandoffId =
        input.handoffProjectByHandoffId ??
        (yield* resolveLegacyHandoffProjects({
          snapshotByThread,
          ...(input.getThreadShell ? { getThreadShell: input.getThreadShell } : {}),
        }));
      return yield* withReservationTxn(
        computeUsageInTxn({
          nowMs: input.nowMs ?? Date.now(),
          snapshotByThread,
          hasProjection: input.hasProjection ?? false,
          handoffProjectByHandoffId,
        }),
      );
    }).pipe(
      Effect.map((usage) => ({
        activeGlobal: usage.activeGlobal,
        maxGlobal: usage.maxGlobal,
        maxPerProject: usage.maxPerProject,
        activeByProject: usage.activeByProject,
        activeCrewIds: usage.activeCrewIds,
        queuedCount: usage.queuedCount,
      })),
      Effect.orElseSucceed(() => ({
        activeGlobal: 0,
        maxGlobal: budget.maxGlobalConcurrentCrew,
        maxPerProject: budget.maxPerProjectConcurrentCrew,
        activeByProject: {},
        activeCrewIds: [],
        queuedCount: 0,
      })),
    );

  const arbiter = {
    budget,
    withReservationLock,
    withReservationTxn,
    resolveLegacyHandoffProjects,
    computeUsageInTxn,
    getBudgetView,
  };

  if (!sharedArbiters.has(sql)) {
    sharedArbiters.set(sql, arbiter);
  }
  return arbiter;
});

export type SlotArbiter = Effect.Success<ReturnType<typeof makeSlotArbiter>>;

export const getOrCreateSharedSlotArbiter = Effect.fnUntraced(function* (options?: {
  readonly budget?: Partial<ExecutionBudget>;
}) {
  const sql = yield* SqlClient.SqlClient;
  const existing = sharedArbiters.get(sql);
  if (existing && options?.budget === undefined) {
    return existing;
  }
  const created = yield* makeSlotArbiter(options);
  if (options?.budget === undefined) {
    sharedArbiters.set(sql, created);
  }
  return created;
});
