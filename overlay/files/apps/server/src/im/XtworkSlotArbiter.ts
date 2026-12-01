// @effect-diagnostics nodeBuiltinImport:off globalTimers:off globalDate:off globalDateInEffect:off globalJsonInEffect:off effectTryWithoutCatch:off globalErrorInEffectCatch:off globalErrorInEffectFailure:off effectFnOpportunity:off deterministicKeys:off matchBooleanToIsSuccess:off
import { EnvironmentId } from "@t3tools/contracts";
import { projectThreadAwarenessV2 } from "@t3tools/shared/agentAwareness";
import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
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

type ArbiterCrewRow = {
  readonly crewId: string;
  readonly threadId: string;
  readonly projectId: string;
  readonly state: string;
  readonly leaseExpiresAt: number | null;
};

type ArbiterHandoffRow = {
  readonly handoffId: string;
  readonly targetThreadId: string | null;
  readonly projectId: string | null;
  readonly state: string;
  readonly leaseExpiresAt: number | null;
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

  const computeUsageInTxn = Effect.fnUntraced(function* (input: {
    readonly nowMs: number;
    readonly snapshotByThread: ReadonlyMap<string, AgentAwarenessThread>;
    readonly hasProjection: boolean;
  }): Effect.fn.Return<CombinedSlotUsage, never> {
    const activeByProject: Record<string, number> = {};
    const activeCrewIds: string[] = [];
    const activeHandoffIds: string[] = [];
    let queuedCrewCount = 0;
    let queuedHandoffCount = 0;

    const hasCrewTable = yield* tableExists("xtwork_crew_runs").pipe(Effect.orElseSucceed(() => false));
    if (hasCrewTable) {
      const crewRows = yield* sql<ArbiterCrewRow>`
        SELECT crew_id AS "crewId", thread_id AS "threadId", project_id AS "projectId",
          state, lease_expires_at AS "leaseExpiresAt"
        FROM xtwork_crew_runs
        WHERE state IN ('launching', 'running', 'queued')
      `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<ArbiterCrewRow>));
      for (const row of crewRows) {
        if (row.state === "queued") {
          queuedCrewCount += 1;
          continue;
        }
        const leaseExpiresAt =
          row.leaseExpiresAt === null || row.leaseExpiresAt === undefined ? null : Number(row.leaseExpiresAt);
        const activeFromLease =
          row.state === "launching" && leaseExpiresAt !== null && leaseExpiresAt > input.nowMs;
        if (row.state === "running" || activeFromLease) {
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
      const handoffRows = hasEffectiveProject
        ? yield* sql<ArbiterHandoffRow>`
            SELECT handoff_id AS "handoffId", target_thread_id AS "targetThreadId",
              COALESCE(effective_project_id, project_id) AS "projectId", state, lease_expires_at AS "leaseExpiresAt"
            FROM xtwork_squad_handoffs
            WHERE state IN ('launching', 'running', 'queued')
          `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<ArbiterHandoffRow>))
        : yield* sql<ArbiterHandoffRow>`
            SELECT handoff_id AS "handoffId", target_thread_id AS "targetThreadId",
              project_id AS "projectId", state, lease_expires_at AS "leaseExpiresAt"
            FROM xtwork_squad_handoffs
            WHERE state IN ('launching', 'running', 'queued')
          `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<ArbiterHandoffRow>));
      for (const row of handoffRows) {
        if (row.state === "queued") {
          queuedHandoffCount += 1;
          continue;
        }
        const leaseExpiresAt =
          row.leaseExpiresAt === null || row.leaseExpiresAt === undefined ? null : Number(row.leaseExpiresAt);
        const activeFromLease =
          row.state === "launching" && leaseExpiresAt !== null && leaseExpiresAt > input.nowMs;
        if (row.state === "running" || activeFromLease) {
          activeHandoffIds.push(row.handoffId);
          const effectiveProjectId = row.projectId || "proj-scratch";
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
  }): Effect.Effect<CrewSlotBudgetView> =>
    withReservationTxn(
      computeUsageInTxn({
        nowMs: input.nowMs ?? Date.now(),
        snapshotByThread: input.snapshotByThread ?? new Map(),
        hasProjection: input.hasProjection ?? false,
      }),
    ).pipe(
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
