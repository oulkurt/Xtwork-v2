// @effect-diagnostics nodeBuiltinImport:off globalTimers:off globalDate:off globalDateInEffect:off globalJsonInEffect:off effectTryWithoutCatch:off globalErrorInEffectCatch:off globalErrorInEffectFailure:off effectFnOpportunity:off deterministicKeys:off matchBooleanToIsSuccess:off
import {
  CommandId,
  EnvironmentId,
  MessageId,
  ProjectId,
  ThreadId,
  type ModelSelection,
} from "@t3tools/contracts";
import { projectThreadAwarenessV2 } from "@t3tools/shared/agentAwareness";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import { randomUUID } from "node:crypto";
import type { OrchestratorV2 } from "../orchestration-v2/Orchestrator.ts";
import type { ProjectStoreV2 } from "../orchestration-v2/ProjectStore.ts";
import type { AgentAwarenessThread, ProjectionStoreV2 } from "../orchestration-v2/ProjectionStore.ts";
import type { ServerSettingsService } from "../serverSettings.ts";
import {
  effectiveCapabilityTierForOrigin,
  imError,
  type TriggerOrigin,
} from "./XtworkImSecurity.ts";
import type { LeaderRecord, LeaderStore } from "./XtworkLeaderStore.ts";
import type { NavigatorInquiriesStore } from "./XtworkNavigatorInquiries.ts";
import type { NavigatorItemsStore } from "./XtworkNavigatorItems.ts";
import { resolveDefaultXiaotongModelSelection } from "./XtworkNavigatorScope.ts";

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

export type CrewRunState =
  | "pending_approval"
  | "queued"
  | "launching"
  | "running"
  | "completed"
  | "failed"
  | "cancelled";

export type CrewApprovalGrant = "whitelist" | "explicit";
export type CrewDigestState = "none" | "pending" | "dispatched" | "skipped";

export interface CrewRunRecord {
  readonly crewId: string;
  readonly threadId: string;
  readonly leaderId: string;
  readonly itemId: string | null;
  readonly projectId: string;
  readonly parentThreadId: string;
  readonly parentRunId: string | null;
  readonly clientRequestId: string;
  readonly title: string;
  readonly prompt: string;
  readonly state: CrewRunState;
  readonly approvalGrant: CrewApprovalGrant;
  readonly leaseEpoch: number;
  readonly leaseExpiresAt: number | null;
  readonly autoCodingUsed: number;
  readonly terminalOutcome: string | null;
  readonly digestState: CrewDigestState;
  readonly digestDueAt: number | null;
  readonly lastError: string | null;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface CrewSlotBudgetView {
  readonly activeGlobal: number;
  readonly maxGlobal: number;
  readonly maxPerProject: number;
  readonly activeByProject: Readonly<Record<string, number>>;
  readonly activeCrewIds: readonly string[];
  readonly queuedCount: number;
}

export interface CrewDispatchResult {
  readonly status: "launched" | "queued" | "pending_approval";
  readonly crew: CrewRunRecord;
  readonly inquiryId?: string;
}

export class RemoteLaunchDispatchTracker extends Context.Service<
  RemoteLaunchDispatchTracker,
  {
    readonly markDispatched: () => void;
    readonly wasDispatched: () => boolean;
  }
>()("t3/im/XtworkCrewScheduler/RemoteLaunchDispatchTracker") {
  static readonly make = () => {
    let dispatched = false;
    return RemoteLaunchDispatchTracker.of({
      markDispatched: () => {
        dispatched = true;
      },
      wasDispatched: () => dispatched,
    });
  };
}

export interface CrewHookController {
  readonly checkDelegationAllowed: (
    threadId: string | undefined,
    runId?: string | null | undefined,
  ) => Effect.Effect<{ readonly allowed: true } | { readonly allowed: false; readonly message: string }>;
  readonly withAutoDelegation: <A, E, R>(
    threadId: string | undefined,
    runId: string | null | undefined,
    effect: Effect.Effect<A, E, R>,
    onDenied?: (message: string) => E,
  ) => Effect.Effect<A, E, R>;
  readonly getCrewByThreadId: (threadId: string) => Effect.Effect<CrewRunRecord | undefined>;
}

let activeCrewHookController: CrewHookController | undefined;

export function setActiveCrewHookController(controller: CrewHookController | undefined): void {
  activeCrewHookController = controller;
}

export function checkNavigatorDelegationAllowedHook(
  threadId: string | undefined,
  runId?: string | null | undefined,
): Effect.Effect<{ readonly allowed: true } | { readonly allowed: false; readonly message: string }> {
  if (!activeCrewHookController) return Effect.succeed({ allowed: true });
  return activeCrewHookController
    .checkDelegationAllowed(threadId, runId)
    .pipe(Effect.orElseSucceed(() => ({ allowed: true as const })));
}

export function withCrewAutoDelegationHook<A, E, R>(
  threadId: string | undefined,
  runId: string | null | undefined,
  effect: Effect.Effect<A, E, R>,
  onDenied?: (message: string) => E,
): Effect.Effect<A, E, R> {
  if (!activeCrewHookController) return effect;
  return activeCrewHookController.withAutoDelegation(threadId, runId, effect, onDenied);
}

type CrewRow = {
  readonly crewId: string;
  readonly threadId: string;
  readonly leaderId: string;
  readonly itemId: string | null;
  readonly projectId: string;
  readonly parentThreadId: string;
  readonly parentRunId: string | null;
  readonly clientRequestId: string;
  readonly title: string;
  readonly prompt: string;
  readonly state: string;
  readonly approvalGrant: string;
  readonly leaseEpoch: number;
  readonly leaseExpiresAt: number | null;
  readonly autoCodingUsed: number;
  readonly terminalOutcome: string | null;
  readonly digestState: string;
  readonly digestDueAt: number | null;
  readonly lastError: string | null;
  readonly createdAt: number;
  readonly updatedAt: number;
};

function sanitizeCrewState(raw: string): CrewRunState {
  if (
    raw === "pending_approval" ||
    raw === "queued" ||
    raw === "launching" ||
    raw === "running" ||
    raw === "completed" ||
    raw === "failed" ||
    raw === "cancelled"
  ) {
    return raw;
  }
  return "failed";
}

function rowToCrew(row: CrewRow): CrewRunRecord {
  const approvalGrant: CrewApprovalGrant = row.approvalGrant === "whitelist" ? "whitelist" : "explicit";
  const digestState: CrewDigestState =
    row.digestState === "pending" || row.digestState === "dispatched" || row.digestState === "skipped"
      ? row.digestState
      : "none";
  return {
    crewId: row.crewId,
    threadId: row.threadId,
    leaderId: row.leaderId,
    itemId: row.itemId,
    projectId: row.projectId,
    parentThreadId: row.parentThreadId,
    parentRunId: row.parentRunId,
    clientRequestId: row.clientRequestId,
    title: row.title,
    prompt: row.prompt,
    state: sanitizeCrewState(row.state),
    approvalGrant,
    leaseEpoch: Number(row.leaseEpoch ?? 0),
    leaseExpiresAt: row.leaseExpiresAt === null || row.leaseExpiresAt === undefined ? null : Number(row.leaseExpiresAt),
    autoCodingUsed: Number(row.autoCodingUsed ?? 0),
    terminalOutcome: row.terminalOutcome,
    digestState,
    digestDueAt: row.digestDueAt === null || row.digestDueAt === undefined ? null : Number(row.digestDueAt),
    lastError: row.lastError,
    createdAt: Number(row.createdAt),
    updatedAt: Number(row.updatedAt),
  };
}

function isProjectInAwarenessScope(leader: LeaderRecord, projectId: string): boolean {
  if (leader.awarenessScope.kind === "all_local") return true;
  if (leader.awarenessScope.kind === "projects") {
    return leader.awarenessScope.projectIds.includes(projectId);
  }
  return false;
}

const ACTIVE_SNAPSHOT_PHASES = new Set(["starting", "running", "waiting_for_approval", "waiting_for_input"]);

function deriveThreadLivePhase(thread: AgentAwarenessThread): string | null {
  const view = projectThreadAwarenessV2({
    environmentId: EnvironmentId.make("local"),
    project: { title: "project" },
    thread,
  });
  return view?.phase ?? null;
}

export interface ExternalSlotUsage {
  readonly activeCount: number;
  readonly activeByProject: Readonly<Record<string, number>>;
  readonly activeIds: readonly string[];
  readonly queuedCount: number;
}

export const makeCrewScheduler = Effect.fnUntraced(function* (deps: {
  readonly leaders: LeaderStore;
  readonly items: NavigatorItemsStore;
  readonly inquiries: NavigatorInquiriesStore;
  readonly projection?: ProjectionStoreV2["Service"];
  readonly projectStore?: ProjectStoreV2["Service"];
  readonly orchestrator?: OrchestratorV2["Service"];
  readonly settings?: ServerSettingsService["Service"];
  readonly resolveTriggerOrigin?: (threadId: string, runId?: string | null) => TriggerOrigin | null;
  readonly getExternalActiveSlots?: (nowMs: number) => Effect.Effect<ExternalSlotUsage>;
  readonly budget?: Partial<ExecutionBudget>;
}) {
  const sql = yield* SqlClient.SqlClient;
  const budget: ExecutionBudget = { ...DEFAULT_CREW_BUDGET, ...(deps.budget ?? {}) };
  const promoteLock = Semaphore.makeUnsafe(1);

  yield* sql`CREATE TABLE IF NOT EXISTS xtwork_crew_runs (
    crew_id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL UNIQUE,
    leader_id TEXT NOT NULL,
    item_id TEXT,
    project_id TEXT NOT NULL,
    parent_thread_id TEXT NOT NULL,
    parent_run_id TEXT,
    client_request_id TEXT NOT NULL UNIQUE,
    title TEXT NOT NULL,
    prompt TEXT NOT NULL,
    state TEXT NOT NULL,
    approval_grant TEXT NOT NULL,
    lease_epoch INTEGER NOT NULL DEFAULT 0,
    lease_expires_at INTEGER,
    auto_coding_used INTEGER NOT NULL DEFAULT 0,
    terminal_outcome TEXT,
    digest_state TEXT NOT NULL DEFAULT 'none',
    digest_due_at INTEGER,
    last_error TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`;
  yield* sql`CREATE INDEX IF NOT EXISTS idx_xtwork_crew_leader_state
    ON xtwork_crew_runs(leader_id, state, created_at ASC)`;
  yield* sql`CREATE INDEX IF NOT EXISTS idx_xtwork_crew_digest
    ON xtwork_crew_runs(digest_state, digest_due_at)`;

  const getCrew = (crewId: string) =>
    sql<CrewRow>`
      SELECT crew_id AS "crewId", thread_id AS "threadId", leader_id AS "leaderId", item_id AS "itemId",
        project_id AS "projectId", parent_thread_id AS "parentThreadId", parent_run_id AS "parentRunId",
        client_request_id AS "clientRequestId", title, prompt, state, approval_grant AS "approvalGrant",
        lease_epoch AS "leaseEpoch", lease_expires_at AS "leaseExpiresAt",
        auto_coding_used AS "autoCodingUsed", terminal_outcome AS "terminalOutcome",
        digest_state AS "digestState", digest_due_at AS "digestDueAt", last_error AS "lastError",
        created_at AS "createdAt", updated_at AS "updatedAt"
      FROM xtwork_crew_runs WHERE crew_id = ${crewId} LIMIT 1
    `.pipe(Effect.map(([row]) => (row ? rowToCrew(row) : undefined)));

  const getCrewByThreadId = (threadId: string) =>
    sql<CrewRow>`
      SELECT crew_id AS "crewId", thread_id AS "threadId", leader_id AS "leaderId", item_id AS "itemId",
        project_id AS "projectId", parent_thread_id AS "parentThreadId", parent_run_id AS "parentRunId",
        client_request_id AS "clientRequestId", title, prompt, state, approval_grant AS "approvalGrant",
        lease_epoch AS "leaseEpoch", lease_expires_at AS "leaseExpiresAt",
        auto_coding_used AS "autoCodingUsed", terminal_outcome AS "terminalOutcome",
        digest_state AS "digestState", digest_due_at AS "digestDueAt", last_error AS "lastError",
        created_at AS "createdAt", updated_at AS "updatedAt"
      FROM xtwork_crew_runs WHERE thread_id = ${threadId} LIMIT 1
    `.pipe(Effect.map(([row]) => (row ? rowToCrew(row) : undefined)));

  const getCrewByClientRequestId = (clientRequestId: string) =>
    sql<CrewRow>`
      SELECT crew_id AS "crewId", thread_id AS "threadId", leader_id AS "leaderId", item_id AS "itemId",
        project_id AS "projectId", parent_thread_id AS "parentThreadId", parent_run_id AS "parentRunId",
        client_request_id AS "clientRequestId", title, prompt, state, approval_grant AS "approvalGrant",
        lease_epoch AS "leaseEpoch", lease_expires_at AS "leaseExpiresAt",
        auto_coding_used AS "autoCodingUsed", terminal_outcome AS "terminalOutcome",
        digest_state AS "digestState", digest_due_at AS "digestDueAt", last_error AS "lastError",
        created_at AS "createdAt", updated_at AS "updatedAt"
      FROM xtwork_crew_runs WHERE client_request_id = ${clientRequestId} LIMIT 1
    `.pipe(Effect.map(([row]) => (row ? rowToCrew(row) : undefined)));

  const listCrews = (input?: {
    readonly leaderId?: string;
    readonly states?: readonly CrewRunState[];
    readonly limit?: number;
  }) => {
    const limit = Math.max(1, Math.min(input?.limit ?? 100, 200));
    return sql<CrewRow>`
      SELECT crew_id AS "crewId", thread_id AS "threadId", leader_id AS "leaderId", item_id AS "itemId",
        project_id AS "projectId", parent_thread_id AS "parentThreadId", parent_run_id AS "parentRunId",
        client_request_id AS "clientRequestId", title, prompt, state, approval_grant AS "approvalGrant",
        lease_epoch AS "leaseEpoch", lease_expires_at AS "leaseExpiresAt",
        auto_coding_used AS "autoCodingUsed", terminal_outcome AS "terminalOutcome",
        digest_state AS "digestState", digest_due_at AS "digestDueAt", last_error AS "lastError",
        created_at AS "createdAt", updated_at AS "updatedAt"
      FROM xtwork_crew_runs
      WHERE ${sql.and([
        sql`1 = 1`,
        ...(input?.leaderId ? [sql`leader_id = ${input.leaderId}`] : []),
        ...(input?.states && input.states.length > 0 ? [sql.in("state", input.states)] : []),
      ])}
      ORDER BY created_at DESC
      LIMIT ${limit}
    `.pipe(Effect.map((rows) => rows.map(rowToCrew)));
  };

  const loadSnapshotMap = () =>
    deps.projection
      ? deps.projection.getAgentAwarenessSnapshot().pipe(
          Effect.map((snap) => new Map(snap.threads.map((t) => [t.id as string, t]))),
          Effect.orElseSucceed(() => new Map<string, AgentAwarenessThread>()),
        )
      : Effect.succeed(new Map<string, AgentAwarenessThread>());

  const getSlotBudget = Effect.fnUntraced(function* (nowMs = Date.now()) {
    const emptyExternal: ExternalSlotUsage = {
      activeCount: 0,
      activeByProject: {},
      activeIds: [],
      queuedCount: 0,
    };
    const [snapshotByThread, rows, external] = yield* Effect.all([
      loadSnapshotMap(),
      sql<CrewRow>`
        SELECT crew_id AS "crewId", thread_id AS "threadId", leader_id AS "leaderId", item_id AS "itemId",
          project_id AS "projectId", parent_thread_id AS "parentThreadId", parent_run_id AS "parentRunId",
          client_request_id AS "clientRequestId", title, prompt, state, approval_grant AS "approvalGrant",
          lease_epoch AS "leaseEpoch", lease_expires_at AS "leaseExpiresAt",
          auto_coding_used AS "autoCodingUsed", terminal_outcome AS "terminalOutcome",
          digest_state AS "digestState", digest_due_at AS "digestDueAt", last_error AS "lastError",
          created_at AS "createdAt", updated_at AS "updatedAt"
        FROM xtwork_crew_runs
        WHERE state IN ('launching', 'running', 'queued')
      `,
      deps.getExternalActiveSlots
        ? deps.getExternalActiveSlots(nowMs).pipe(Effect.orElseSucceed(() => emptyExternal))
        : Effect.succeed(emptyExternal),
    ]);
    const activeByProject: Record<string, number> = {};
    const activeCrewIds: string[] = [];
    let queuedCount = external.queuedCount;

    for (const [projId, count] of Object.entries(external.activeByProject)) {
      if (count > 0) {
        activeByProject[projId] = (activeByProject[projId] ?? 0) + count;
      }
    }

    for (const raw of rows) {
      const crew = rowToCrew(raw);
      if (crew.state === "queued") {
        queuedCount += 1;
        continue;
      }
      const snapThread = snapshotByThread.get(crew.threadId);
      const livePhase = snapThread ? deriveThreadLivePhase(snapThread) : null;
      const activeFromSnapshot = livePhase !== null && ACTIVE_SNAPSHOT_PHASES.has(livePhase);
      const activeFromLease =
        crew.state === "launching" &&
        crew.leaseExpiresAt !== null &&
        crew.leaseExpiresAt > nowMs;
      const activeWithoutProjection =
        (deps.projection === undefined || snapThread === undefined) && crew.state === "running";
      if (activeFromSnapshot || activeFromLease || activeWithoutProjection) {
        activeCrewIds.push(crew.crewId);
        activeByProject[crew.projectId] = (activeByProject[crew.projectId] ?? 0) + 1;
      }
    }

    return {
      activeGlobal: activeCrewIds.length + external.activeCount,
      maxGlobal: budget.maxGlobalConcurrentCrew,
      maxPerProject: budget.maxPerProjectConcurrentCrew,
      activeByProject,
      activeCrewIds,
      queuedCount,
    } satisfies CrewSlotBudgetView;
  });

  const recordCrewTerminal = Effect.fnUntraced(function* (input: {
    readonly crew: CrewRunRecord;
    readonly nextState: "completed" | "failed";
    readonly outcome: string;
    readonly lastError?: string | null;
    readonly nowMs: number;
  }) {
    const dueAt = input.nowMs + budget.digestDebounceMs;
    const updated = yield* sql<{ readonly crewId: string }>`
      UPDATE xtwork_crew_runs
      SET state = ${input.nextState},
        terminal_outcome = ${input.outcome},
        last_error = ${input.lastError ?? null},
        lease_expires_at = NULL,
        digest_state = CASE WHEN digest_state = 'none' THEN 'pending' ELSE digest_state END,
        digest_due_at = COALESCE(digest_due_at, ${dueAt}),
        updated_at = ${input.nowMs}
      WHERE crew_id = ${input.crew.crewId} AND state IN ('launching', 'running')
      RETURNING crew_id AS "crewId"
    `;
    if (updated.length > 0 && input.crew.itemId) {
      yield* deps.items
        .appendFlagEvent({
          leaderId: input.crew.leaderId,
          itemId: input.crew.itemId,
          summary: `Crew「${input.crew.title}」已${input.nextState === "completed" ? "完成" : "失败"}：${input.outcome}`,
          action: "crew_finished",
          actorKind: "system",
          mail: input.nextState === "failed" ? "owed" : "none",
        })
        .pipe(Effect.ignore);
    }
  });

  const launchReservedCrew = Effect.fnUntraced(function* (
    crew: CrewRunRecord,
    leaseEpoch: number,
    nowMs = Date.now(),
  ) {
    if (!deps.orchestrator) {
      yield* sql`
        UPDATE xtwork_crew_runs
        SET state = 'running', lease_expires_at = NULL, updated_at = ${nowMs}
        WHERE crew_id = ${crew.crewId} AND lease_epoch = ${leaseEpoch}
      `;
      return (yield* getCrew(crew.crewId))!;
    }
    const modelSelection: ModelSelection = yield* resolveDefaultXiaotongModelSelection(deps.settings);
    const commandId = CommandId.make(`crew-launch:${crew.crewId}:e${leaseEpoch}`);
    const dispatched = yield* deps.orchestrator
      .dispatch({
        type: "thread.create",
        commandId,
        threadId: ThreadId.make(crew.threadId),
        projectId: ProjectId.make(crew.projectId),
        title: crew.title,
        modelSelection,
        worktreePath: null,
        branch: null,
        runtimeMode: "approval-required",
        interactionMode: "default",
        createdBy: "user",
        creationSource: "server",
        initialMessage: {
          messageId: MessageId.make(`crew-msg:${crew.crewId}`),
          text: crew.prompt,
          attachments: [],
        },
      })
      .pipe(Effect.result);

    if (dispatched._tag === "Failure") {
      yield* recordCrewTerminal({
        crew,
        nextState: "failed",
        outcome: dispatched.failure instanceof Error ? dispatched.failure.message : "Crew launch failed.",
        lastError: dispatched.failure instanceof Error ? dispatched.failure.message : "Crew launch failed.",
        nowMs: Date.now(),
      });
      return (yield* getCrew(crew.crewId))!;
    }

    yield* sql`
      UPDATE xtwork_crew_runs
      SET state = 'running', lease_expires_at = NULL, updated_at = ${Date.now()}
      WHERE crew_id = ${crew.crewId} AND lease_epoch = ${leaseEpoch} AND state = 'launching'
    `;
    return (yield* getCrew(crew.crewId))!;
  });

  const reconcileCrewRuns = Effect.fnUntraced(function* (nowMs = Date.now()) {
    return yield* promoteLock.withPermit(
      Effect.gen(function* () {
        const snapshotByThread = yield* loadSnapshotMap();
        const activeRows = yield* sql<CrewRow>`
          SELECT crew_id AS "crewId", thread_id AS "threadId", leader_id AS "leaderId", item_id AS "itemId",
            project_id AS "projectId", parent_thread_id AS "parentThreadId", parent_run_id AS "parentRunId",
            client_request_id AS "clientRequestId", title, prompt, state, approval_grant AS "approvalGrant",
            lease_epoch AS "leaseEpoch", lease_expires_at AS "leaseExpiresAt",
            auto_coding_used AS "autoCodingUsed", terminal_outcome AS "terminalOutcome",
            digest_state AS "digestState", digest_due_at AS "digestDueAt", last_error AS "lastError",
            created_at AS "createdAt", updated_at AS "updatedAt"
          FROM xtwork_crew_runs
          WHERE state IN ('launching', 'running')
          ORDER BY created_at ASC
        `;

        for (const raw of activeRows) {
          const crew = rowToCrew(raw);
          const snapThread = snapshotByThread.get(crew.threadId);
          const livePhase = snapThread ? deriveThreadLivePhase(snapThread) : null;
          if (crew.state === "launching") {
            if (livePhase !== null && ACTIVE_SNAPSHOT_PHASES.has(livePhase)) {
              yield* sql`
                UPDATE xtwork_crew_runs
                SET state = 'running', lease_expires_at = NULL, updated_at = ${nowMs}
                WHERE crew_id = ${crew.crewId} AND state = 'launching'
              `;
              continue;
            }
            if (livePhase === "completed" || livePhase === "failed") {
              yield* recordCrewTerminal({
                crew,
                nextState: livePhase === "completed" ? "completed" : "failed",
                outcome: livePhase === "completed" ? "已完成" : "执行失败",
                lastError: livePhase === "failed" ? "Crew run failed." : null,
                nowMs,
              });
              continue;
            }
            if (crew.leaseExpiresAt !== null && crew.leaseExpiresAt <= nowMs) {
              yield* recordCrewTerminal({
                crew,
                nextState: "failed",
                outcome: "启动租约已过期（30s 超时自动释放槽位）",
                lastError: "Launch lease expired after 30s.",
                nowMs,
              });
            }
            continue;
          }
          if (snapThread && !ACTIVE_SNAPSHOT_PHASES.has(livePhase ?? "")) {
            const failed = livePhase === "failed";
            yield* recordCrewTerminal({
              crew,
              nextState: failed ? "failed" : "completed",
              outcome: failed ? "执行失败" : "已完成",
              lastError: failed ? "Crew run failed." : null,
              nowMs,
            });
          }
        }

        const queuedRows = yield* sql<CrewRow>`
          SELECT crew_id AS "crewId", thread_id AS "threadId", leader_id AS "leaderId", item_id AS "itemId",
            project_id AS "projectId", parent_thread_id AS "parentThreadId", parent_run_id AS "parentRunId",
            client_request_id AS "clientRequestId", title, prompt, state, approval_grant AS "approvalGrant",
            lease_epoch AS "leaseEpoch", lease_expires_at AS "leaseExpiresAt",
            auto_coding_used AS "autoCodingUsed", terminal_outcome AS "terminalOutcome",
            digest_state AS "digestState", digest_due_at AS "digestDueAt", last_error AS "lastError",
            created_at AS "createdAt", updated_at AS "updatedAt"
          FROM xtwork_crew_runs
          WHERE state = 'queued'
          ORDER BY created_at ASC
        `;
        let currentBudget = yield* getSlotBudget(nowMs);
        for (const raw of queuedRows) {
          if (currentBudget.activeGlobal >= budget.maxGlobalConcurrentCrew) break;
          const crew = rowToCrew(raw);
          const ownerLeader = yield* deps.leaders.getLeader(crew.leaderId);
          if (!ownerLeader || ownerLeader.status !== "active") continue;
          const projectActive = currentBudget.activeByProject[crew.projectId] ?? 0;
          if (projectActive >= budget.maxPerProjectConcurrentCrew) continue;

          const leaseExpiresAt = nowMs + budget.launchLeaseTtlMs;
          const nextEpoch = crew.leaseEpoch + 1;
          const [reserved] = yield* sql<{ readonly crewId: string }>`
            UPDATE xtwork_crew_runs
            SET state = 'launching', lease_epoch = ${nextEpoch}, lease_expires_at = ${leaseExpiresAt}, updated_at = ${nowMs}
            WHERE crew_id = ${crew.crewId} AND state = 'queued'
            RETURNING crew_id AS "crewId"
          `;
          if (!reserved) continue;
          yield* launchReservedCrew(crew, nextEpoch, nowMs);
          currentBudget = yield* getSlotBudget(Date.now());
        }
        return currentBudget;
      }),
    );
  });

  const requestCrewDispatch = Effect.fnUntraced(function* (input: {
    readonly leaderId: string;
    readonly projectId: string;
    readonly title: string;
    readonly prompt: string;
    readonly itemId?: string | null;
    readonly parentThreadId: string;
    readonly parentRunId?: string | null;
    readonly clientRequestId: string;
    readonly callerOrigin: TriggerOrigin;
  }) {
    if (input.callerOrigin === "auto" || input.callerOrigin === "im_inbound") {
      return yield* imError("自动巡检与 IM 入站回合不可直接派发 Crew 工单。");
    }
    const existing = yield* getCrewByClientRequestId(input.clientRequestId);
    if (existing) {
      return {
        status:
          existing.state === "pending_approval"
            ? "pending_approval"
            : existing.state === "queued"
              ? "queued"
              : "launched",
        crew: existing,
      };
    }

    const leader = yield* deps.leaders.getLeader(input.leaderId);
    if (!leader || leader.status !== "active") {
      return yield* imError("目标领航员不存在或处于暂停/归档状态。");
    }
    if (!isProjectInAwarenessScope(leader, input.projectId)) {
      return yield* imError("目标文件夹不在该领航员的授权感知范围内。");
    }

    const effectiveTier = effectiveCapabilityTierForOrigin(leader.capabilityTier, input.callerOrigin);
    if (effectiveTier === "observe") {
      return yield* imError("当前领航员处于只读观察档位（observe），不允许派发 Crew 工单。");
    }

    const title = input.title.trim();
    const prompt = input.prompt.trim();
    if (!title || !prompt) {
      return yield* imError("Crew 工单标题与执行指令不能为空。");
    }

    const isWhitelisted =
      (effectiveTier === "scoped_dispatch" && leader.dispatchProjectIds.includes(input.projectId)) ||
      (effectiveTier === "full_crew" &&
        (leader.dispatchProjectIds.includes(input.projectId) || leader.awarenessScope.kind === "all_local"));
    const approvalGrant: CrewApprovalGrant = isWhitelisted ? "whitelist" : "explicit";
    const initialState: CrewRunState = isWhitelisted ? "queued" : "pending_approval";

    const now = Date.now();
    const crewId = `crew-${randomUUID().slice(0, 10)}`;
    const threadId = `xtwork-crew-${leader.id}-${randomUUID().slice(0, 8)}`;

    yield* sql`
      INSERT INTO xtwork_crew_runs (
        crew_id, thread_id, leader_id, item_id, project_id, parent_thread_id, parent_run_id,
        client_request_id, title, prompt, state, approval_grant, lease_epoch, lease_expires_at,
        auto_coding_used, terminal_outcome, digest_state, digest_due_at, last_error, created_at, updated_at
      ) VALUES (
        ${crewId}, ${threadId}, ${leader.id}, ${input.itemId ?? null}, ${input.projectId},
        ${input.parentThreadId}, ${input.parentRunId ?? null}, ${input.clientRequestId},
        ${title}, ${prompt}, ${initialState}, ${approvalGrant}, 0, ${null},
        0, ${null}, 'none', ${null}, ${null}, ${now}, ${now}
      )
    `;

    if (input.itemId) {
      yield* deps.items
        .addItemLink({
          itemId: input.itemId,
          leaderId: leader.id,
          linkKind: "crew",
          targetId: crewId,
          label: title,
          actorKind: "navigator",
          actorRunId: input.parentRunId ?? null,
        })
        .pipe(Effect.ignore);
    }

    if (!isWhitelisted) {
      let projectTitle: string | undefined;
      if (deps.projectStore) {
        const shell = yield* deps.projectStore
          .getShell(ProjectId.make(input.projectId))
          .pipe(Effect.map(Option.getOrUndefined), Effect.orElseSucceed(() => undefined));
        projectTitle = shell?.title;
      }
      const inquiry = yield* deps.inquiries.createInquiry({
        leaderId: leader.id,
        threadId: input.parentThreadId,
        runId: input.parentRunId ?? null,
        kind: "crew_dispatch",
        title: `派单确认：${title}`,
        summary: `目标项目：${projectTitle ?? input.projectId}`,
        payload: {
          crewId,
          projectId: input.projectId,
          ...(projectTitle ? { projectTitle } : {}),
          title,
          prompt,
          ...(input.itemId ? { itemId: input.itemId } : {}),
        },
        idempotencyKey: `crew_dispatch:${crewId}`,
        itemId: input.itemId ?? null,
      });
      return {
        status: "pending_approval" as const,
        crew: (yield* getCrew(crewId))!,
        inquiryId: inquiry.id,
      };
    }

    yield* reconcileCrewRuns(now);
    const after = (yield* getCrew(crewId))!;
    return {
      status: after.state === "queued" ? ("queued" as const) : ("launched" as const),
      crew: after,
    };
  });

  const approvePendingCrew = Effect.fnUntraced(function* (input: {
    readonly crewId: string;
    readonly leaderId: string;
    readonly addProjectToWhitelist?: boolean;
  }) {
    const crew = yield* getCrew(input.crewId);
    if (!crew || crew.leaderId !== input.leaderId) {
      return yield* imError("找不到对应的待批 Crew 工单。");
    }
    if (input.addProjectToWhitelist) {
      const leader = yield* deps.leaders.getLeader(input.leaderId);
      if (leader && !leader.dispatchProjectIds.includes(crew.projectId)) {
        yield* deps.leaders.updateLeader(leader.id, {
          dispatchProjectIds: [...leader.dispatchProjectIds, crew.projectId],
        });
      }
    }
    const now = Date.now();
    yield* sql`
      UPDATE xtwork_crew_runs
      SET state = 'queued', approval_grant = 'explicit', updated_at = ${now}
      WHERE crew_id = ${input.crewId} AND leader_id = ${input.leaderId} AND state = 'pending_approval'
    `;
    yield* reconcileCrewRuns(now);
    return (yield* getCrew(input.crewId))!;
  });

  const rejectPendingCrew = Effect.fnUntraced(function* (input: {
    readonly crewId: string;
    readonly leaderId: string;
    readonly reason?: string;
  }) {
    const now = Date.now();
    yield* sql`
      UPDATE xtwork_crew_runs
      SET state = 'cancelled',
        terminal_outcome = ${input.reason ?? "Owner 拒绝了派单请求"},
        digest_state = 'skipped',
        updated_at = ${now}
      WHERE crew_id = ${input.crewId} AND leader_id = ${input.leaderId} AND state = 'pending_approval'
    `;
    return yield* getCrew(input.crewId);
  });

  const cancelCrew = Effect.fnUntraced(function* (input: {
    readonly crewId: string;
    readonly leaderId: string;
    readonly reason?: string;
  }) {
    const crew = yield* getCrew(input.crewId);
    if (!crew || crew.leaderId !== input.leaderId) {
      return yield* imError("找不到对应的 Crew 工单。");
    }
    if (crew.state === "completed" || crew.state === "failed" || crew.state === "cancelled") {
      return crew;
    }
    const now = Date.now();
    if (crew.state === "running" && deps.orchestrator) {
      const { runs } = yield* deps.orchestrator
        .getThreadRecords(ThreadId.make(crew.threadId), ["runs"])
        .pipe(Effect.orElseSucceed(() => ({ runs: [] })));
      const activeRun = runs.findLast((r) => r.status === "running" || r.status === "starting" || r.status === "queued");
      if (activeRun) {
        yield* deps.orchestrator
          .dispatch({
            type: "run.interrupt",
            threadId: ThreadId.make(crew.threadId),
            runId: activeRun.id,
            commandId: CommandId.make(`crew-cancel:${crew.crewId}:${now}`),
            reason: input.reason ?? "Owner cancelled Crew run.",
          })
          .pipe(Effect.ignore);
      }
    }
    yield* sql`
      UPDATE xtwork_crew_runs
      SET state = 'cancelled',
        lease_expires_at = NULL,
        terminal_outcome = ${input.reason ?? "已取消"},
        digest_state = 'skipped',
        updated_at = ${now}
      WHERE crew_id = ${crew.crewId}
    `;
    yield* reconcileCrewRuns(now);
    return (yield* getCrew(crew.crewId))!;
  });

  const prepareArchiveForLeader = Effect.fnUntraced(function* (leaderId: string) {
    yield* reconcileCrewRuns(Date.now());
    const active = yield* listCrews({
      leaderId,
      states: ["launching", "running"],
    });
    if (active.length > 0) {
      return {
        blocked: true as const,
        activeCrews: active,
      };
    }
    const now = Date.now();
    const cancelled = yield* sql<{ readonly crewId: string }>`
      UPDATE xtwork_crew_runs
      SET state = 'cancelled',
        lease_expires_at = NULL,
        terminal_outcome = '领航员归档自动取消排队工单',
        digest_state = 'skipped',
        updated_at = ${now}
      WHERE leader_id = ${leaderId} AND state IN ('queued', 'pending_approval')
      RETURNING crew_id AS "crewId"
    `;
    return {
      blocked: false as const,
      cancelledCrewIds: cancelled.map((r) => r.crewId),
    };
  });

  const flushPendingDigests = Effect.fnUntraced(function* (nowMs = Date.now()) {
    const dueRows = yield* sql<CrewRow>`
      SELECT crew_id AS "crewId", thread_id AS "threadId", leader_id AS "leaderId", item_id AS "itemId",
        project_id AS "projectId", parent_thread_id AS "parentThreadId", parent_run_id AS "parentRunId",
        client_request_id AS "clientRequestId", title, prompt, state, approval_grant AS "approvalGrant",
        lease_epoch AS "leaseEpoch", lease_expires_at AS "leaseExpiresAt",
        auto_coding_used AS "autoCodingUsed", terminal_outcome AS "terminalOutcome",
        digest_state AS "digestState", digest_due_at AS "digestDueAt", last_error AS "lastError",
        created_at AS "createdAt", updated_at AS "updatedAt"
      FROM xtwork_crew_runs
      WHERE digest_state = 'pending' AND digest_due_at IS NOT NULL AND digest_due_at <= ${nowMs}
      ORDER BY digest_due_at ASC
    `;
    if (dueRows.length === 0) return 0;

    const byLeader = new Map<string, CrewRunRecord[]>();
    for (const raw of dueRows) {
      const crew = rowToCrew(raw);
      const bucket = byLeader.get(crew.leaderId) ?? [];
      bucket.push(crew);
      byLeader.set(crew.leaderId, bucket);
    }

    let dispatchedCount = 0;
    for (const [leaderId, crews] of byLeader.entries()) {
      const leader = yield* deps.leaders.getLeader(leaderId);
      const crewIds = crews.map((c) => c.crewId);
      if (!leader || leader.status !== "active" || !leader.pinnedThreadId) {
        yield* sql`
          UPDATE xtwork_crew_runs
          SET digest_state = 'skipped', updated_at = ${nowMs}
          WHERE ${sql.in("crew_id", crewIds)} AND digest_state = 'pending'
        `;
        continue;
      }

      const claimed = yield* sql<{ readonly crewId: string }>`
        UPDATE xtwork_crew_runs
        SET digest_state = 'dispatched', updated_at = ${nowMs}
        WHERE ${sql.in("crew_id", crewIds)} AND digest_state = 'pending'
        RETURNING crew_id AS "crewId"
      `;
      if (claimed.length === 0) continue;

      if (deps.orchestrator) {
        const modelSelection = yield* resolveDefaultXiaotongModelSelection(deps.settings);
        const lines = crews.map(
          (c) =>
            `- [${c.state}] ${c.title} (crew=${c.crewId}${c.itemId ? `, item=${c.itemId}` : ""}): ${c.terminalOutcome ?? c.lastError ?? "done"}`,
        );
        const summaryPrompt = [
          `<crew_digest_auto count="${crews.length}">`,
          `以下 ${crews.length} 个 Crew 工单已结束。本回合为自动只读汇总（auto），严禁写文件、执行命令或再派单；仅整理结论并用 navigator__item_flag 记入异常事项：`,
          ...lines,
          `</crew_digest_auto>`,
        ].join("\n");
        yield* deps.orchestrator
          .dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(`crew-digest:${leaderId}:${nowMs}:${randomUUID().slice(0, 6)}`),
            threadId: ThreadId.make(leader.pinnedThreadId),
            messageId: MessageId.make(`crew-digest-msg:${nowMs}:${randomUUID().slice(0, 6)}`),
            text: summaryPrompt,
            attachments: [],
            modelSelection,
            createdBy: "user",
            creationSource: "server",
            dispatchMode: { type: "queue_after_active" },
          })
          .pipe(Effect.ignore);
      }
      dispatchedCount += 1;
    }
    return dispatchedCount;
  });

  const checkDelegationAllowed = Effect.fnUntraced(function* (
    threadId: string | undefined,
    runId?: string | null | undefined,
  ): Effect.fn.Return<{ readonly allowed: true } | { readonly allowed: false; readonly message: string }> {
    if (!threadId) return { allowed: true as const };
    const origin = deps.resolveTriggerOrigin?.(threadId, runId) ?? null;
    if (origin === "auto") {
      return {
        allowed: false as const,
        message: "自动汇总/巡检回合（auto）禁止发起外部编码委派。",
      };
    }
    const crew = yield* getCrewByThreadId(threadId).pipe(Effect.orElseSucceed(() => undefined));
    if (!crew) return { allowed: true as const };
    if (crew.autoCodingUsed >= budget.maxAutoDelegationsPerCrew) {
      yield* deps.inquiries
        .createInquiry({
          leaderId: crew.leaderId,
          threadId: crew.parentThreadId,
          runId: crew.parentRunId,
          kind: "offer",
          title: `Crew「${crew.title}」请求第 2 次编码委派`,
          summary: `单工单自动编码委派上限为 ${budget.maxAutoDelegationsPerCrew} 次，请确认是否手工续办。`,
          payload: {
            actionType: "dispatch_crew",
            rationale: "Crew reached its 1-auto-delegation limit and requested human approval.",
            doneMeans: "Owner approves next step or handles manually",
            fields: { crewId: crew.crewId, projectId: crew.projectId, itemId: crew.itemId },
          },
          idempotencyKey: `crew_delegation_cap:${crew.crewId}`,
          itemId: crew.itemId,
        })
        .pipe(Effect.ignore);
      return {
        allowed: false as const,
        message: `每个 Crew 工单最多自动委派 ${budget.maxAutoDelegationsPerCrew} 次外部编码任务，已转入 Needs You 等待确认。`,
      };
    }
    return { allowed: true as const };
  });

  const withAutoDelegation = <A, E, R>(
    threadId: string | undefined,
    runId: string | null | undefined,
    effect: Effect.Effect<A, E, R>,
    onDenied?: (message: string) => E,
  ): Effect.Effect<A, E, R> => {
    if (!threadId) return effect;
    const deniedFailure = (message: string) =>
      Effect.fail(onDenied ? onDenied(message) : (imError(message) as unknown as E));
    return Effect.gen(function* () {
      const gate = yield* checkDelegationAllowed(threadId, runId);
      if (!gate.allowed) {
        return yield* deniedFailure(gate.message);
      }
      const crew = yield* getCrewByThreadId(threadId).pipe(Effect.orElseSucceed(() => undefined));
      if (!crew) {
        return yield* effect;
      }
      const now = Date.now();
      const reservedRows = yield* sql<{ readonly crewId: string }>`
        UPDATE xtwork_crew_runs
        SET auto_coding_used = auto_coding_used + 1, updated_at = ${now}
        WHERE crew_id = ${crew.crewId} AND auto_coding_used < ${budget.maxAutoDelegationsPerCrew}
        RETURNING crew_id AS "crewId"
      `.pipe(Effect.orElseSucceed(() => [] as readonly { readonly crewId: string }[]));
      if (reservedRows.length === 0) {
        return yield* deniedFailure(
          `每个 Crew 工单最多自动委派 ${budget.maxAutoDelegationsPerCrew} 次外部编码任务。`,
        );
      }
      const tracker = RemoteLaunchDispatchTracker.make();
      const res = yield* effect.pipe(
        Effect.provideService(RemoteLaunchDispatchTracker, tracker),
        Effect.result,
      );
      if (res._tag === "Failure") {
        if (!tracker.wasDispatched()) {
          yield* sql`
            UPDATE xtwork_crew_runs
            SET auto_coding_used = CASE WHEN auto_coding_used > 0 THEN auto_coding_used - 1 ELSE 0 END,
              updated_at = ${Date.now()}
            WHERE crew_id = ${crew.crewId}
          `.pipe(Effect.ignore);
        }
        yield* deps.inquiries
          .createInquiry({
            leaderId: crew.leaderId,
            threadId: crew.parentThreadId,
            runId: crew.parentRunId,
            kind: "offer",
            title: `Crew「${crew.title}」编码委派异常`,
            summary: "外部编码委派未成功，请确认处理方式。",
            payload: {
              actionType: "custom",
              rationale: "Delegated coding call failed during Crew execution.",
              fields: { crewId: crew.crewId, itemId: crew.itemId },
            },
            itemId: crew.itemId,
          })
          .pipe(Effect.ignore);
        return yield* Effect.fail(res.failure);
      }
      return res.success;
    });
  };

  return {
    budget,
    getCrew,
    getCrewByThreadId,
    listCrews,
    getSlotBudget,
    reconcileCrewRuns,
    requestCrewDispatch,
    approvePendingCrew,
    rejectPendingCrew,
    cancelCrew,
    prepareArchiveForLeader,
    flushPendingDigests,
    checkDelegationAllowed,
    withAutoDelegation,
  };
});

export type CrewScheduler = Effect.Success<ReturnType<typeof makeCrewScheduler>>;
