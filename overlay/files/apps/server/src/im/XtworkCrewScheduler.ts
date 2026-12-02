// @effect-diagnostics nodeBuiltinImport:off globalTimers:off globalDate:off globalDateInEffect:off globalJsonInEffect:off effectTryWithoutCatch:off globalErrorInEffectCatch:off globalErrorInEffectFailure:off effectFnOpportunity:off deterministicKeys:off matchBooleanToIsSuccess:off
import {
  CommandId,
  MessageId,
  ProjectId,
  RunId,
  ThreadId,
  type ModelSelection,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import { createHash, randomUUID } from "node:crypto";
import type { OrchestratorV2 } from "../orchestration-v2/Orchestrator.ts";
import type { ProjectStoreV2 } from "../orchestration-v2/ProjectStore.ts";
import type { AgentAwarenessThread, ProjectionStoreV2 } from "../orchestration-v2/ProjectionStore.ts";
import type { ServerSettingsService } from "../serverSettings.ts";
import {
  desktopContext,
  effectiveCapabilityTierForOrigin,
  imError,
  isLeaderDesktopThread,
  parseAwarenessScopeStrict,
  sanitizeCapabilityTier,
  sanitizeDispatchProjectIds,
  type TriggerOrigin,
} from "./XtworkImSecurity.ts";
import {
  registerLaunchCommitGuard,
  unregisterLaunchCommitGuard,
} from "./XtworkImService.ts";
import type { LeaderRecord, LeaderStore } from "./XtworkLeaderStore.ts";
import type { NavigatorInquiriesStore } from "./XtworkNavigatorInquiries.ts";
import type { NavigatorItemsStore } from "./XtworkNavigatorItems.ts";
import { resolveDefaultXiaotongModelSelection } from "./XtworkNavigatorScope.ts";
import {
  ACTIVE_ORCHESTRATOR_RUN_STATUSES,
  ACTIVE_SNAPSHOT_PHASES,
  DEFAULT_CREW_BUDGET,
  cancelOrInterruptOrchestratorRun,
  deriveThreadLivePhase,
  getOrCreateSharedSlotArbiter,
  isSnapshotThreadActive,
  isThreadNotFoundError,
  mapTerminalOrchestratorRunStatus,
  type CrewSlotBudgetView,
  type ExecutionBudget,
  type SlotArbiter,
} from "./XtworkSlotArbiter.ts";

export { DEFAULT_CREW_BUDGET, type CrewSlotBudgetView, type ExecutionBudget } from "./XtworkSlotArbiter.ts";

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
    clientRequestId?: string | null | undefined,
    dispatchKey?: string | null | undefined,
  ) => Effect.Effect<{ readonly allowed: true } | { readonly allowed: false; readonly message: string }>;
  readonly withAutoDelegation: <A, E, R>(
    threadId: string | undefined,
    runId: string | null | undefined,
    effect: Effect.Effect<A, E, R>,
    onDenied?: (message: string) => E,
    clientRequestId?: string | null | undefined,
    dispatchKey?: string | null | undefined,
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
  clientRequestId?: string | null | undefined,
  dispatchKey?: string | null | undefined,
): Effect.Effect<{ readonly allowed: true } | { readonly allowed: false; readonly message: string }> {
  if (!activeCrewHookController) {
    if (threadId && (threadId.startsWith("xtwork-crew-") || isLeaderDesktopThread(threadId))) {
      return Effect.succeed({
        allowed: false as const,
        message: "Crew 委派控制面未就绪，已安全拒绝执行。",
      });
    }
    return Effect.succeed({ allowed: true });
  }
  return activeCrewHookController
    .checkDelegationAllowed(threadId, runId, clientRequestId, dispatchKey)
    .pipe(
      Effect.catchCauseIf(
        (cause) => !Cause.hasInterruptsOnly(cause),
        () =>
          Effect.succeed({
            allowed: false as const,
            message: "无法验证外部编码委派配额，已安全拒绝执行。",
          }),
      ),
    );
}

export function withCrewAutoDelegationHook<A, E, R>(
  threadId: string | undefined,
  runId: string | null | undefined,
  effect: Effect.Effect<A, E, R>,
  onDenied?: (message: string) => E,
  clientRequestId?: string | null | undefined,
  dispatchKey?: string | null | undefined,
): Effect.Effect<A, E, R> {
  if (!activeCrewHookController) {
    if (threadId && (threadId.startsWith("xtwork-crew-") || isLeaderDesktopThread(threadId))) {
      const msg = "Crew 委派控制面未就绪，已安全拒绝执行。";
      return Effect.fail(onDenied ? onDenied(msg) : (imError(msg) as unknown as E));
    }
    return effect;
  }
  return activeCrewHookController.withAutoDelegation(
    threadId,
    runId,
    effect,
    onDenied,
    clientRequestId,
    dispatchKey,
  );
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
  const approvalGrant: CrewApprovalGrant = row.approvalGrant === "explicit" ? "explicit" : "whitelist";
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

function isLeaderSqlAuthorizedForCrew(
  row: {
    readonly status: string;
    readonly capabilityTier: string;
    readonly dispatchProjectIdsJson: string;
    readonly awarenessScopeJson: string;
  },
  projectId: string,
  approvalGrant: CrewApprovalGrant,
): boolean {
  if (row.status !== "active") return false;
  const tier = sanitizeCapabilityTier(row.capabilityTier, "propose");
  if (tier === "observe") return false;
  let scopeRaw: unknown;
  let dispatchRaw: unknown;
  try {
    scopeRaw = JSON.parse(row.awarenessScopeJson);
    dispatchRaw = JSON.parse(row.dispatchProjectIdsJson);
  } catch {
    return false;
  }
  const parsedScope = parseAwarenessScopeStrict(scopeRaw);
  if (!parsedScope.ok) return false;
  const inScope =
    parsedScope.value.kind === "all_local" ||
    (parsedScope.value.kind === "projects" && parsedScope.value.projectIds.includes(projectId));
  if (!inScope) return false;
  if (approvalGrant === "explicit") return true;
  if (tier !== "scoped_dispatch" && tier !== "full_crew") return false;
  return sanitizeDispatchProjectIds(dispatchRaw).includes(projectId);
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
  readonly slotArbiter?: SlotArbiter;
  readonly projection?: ProjectionStoreV2["Service"];
  readonly projectStore?: ProjectStoreV2["Service"];
  readonly orchestrator?: OrchestratorV2["Service"];
  readonly settings?: ServerSettingsService["Service"];
  readonly resolveTriggerOrigin?: (threadId: string, runId?: string | null) => TriggerOrigin | null;
  readonly getExternalActiveSlots?: (nowMs: number) => Effect.Effect<ExternalSlotUsage>;
  readonly budget?: Partial<ExecutionBudget>;
}) {
  const sql = yield* SqlClient.SqlClient;
  const slotArbiter =
    deps.slotArbiter ??
    (yield* getOrCreateSharedSlotArbiter(
      deps.budget !== undefined ? { budget: deps.budget } : undefined,
    ));
  const budget: ExecutionBudget = { ...slotArbiter.budget, ...(deps.budget ?? {}) };
  const promoteLock = Semaphore.makeUnsafe(1);
  const inFlightLaunches = new Set<string>();
  const crewByThreadCache = new Map<string, CrewRunRecord>();
  const setCrewCache = (record: CrewRunRecord | undefined) => {
    if (!record) return;
    crewByThreadCache.set(record.threadId, record);
  };

  yield* sql`CREATE TABLE IF NOT EXISTS xtwork_crew_runs (
    crew_id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL UNIQUE,
    leader_id TEXT NOT NULL,
    item_id TEXT,
    project_id TEXT NOT NULL,
    parent_thread_id TEXT NOT NULL,
    parent_run_id TEXT,
    client_request_id TEXT NOT NULL,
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
    dispatched_run_id TEXT,
    interrupt_pending INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    UNIQUE(leader_id, client_request_id)
  )`;
  const [crewTableMeta] = yield* sql<{ readonly sql: string | null }>`
    SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'xtwork_crew_runs' LIMIT 1
  `;
  if (
    crewTableMeta?.sql &&
    /client_request_id\s+TEXT\s+NOT\s+NULL\s+UNIQUE\b/iu.test(crewTableMeta.sql)
  ) {
    yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* sql`DROP INDEX IF EXISTS idx_xtwork_crew_leader_client_req`;
        yield* sql`DROP INDEX IF EXISTS idx_xtwork_crew_leader_state`;
        yield* sql`DROP INDEX IF EXISTS idx_xtwork_crew_digest`;
        yield* sql`ALTER TABLE xtwork_crew_runs RENAME TO xtwork_crew_runs_legacy`;
        yield* sql`CREATE TABLE xtwork_crew_runs (
          crew_id TEXT PRIMARY KEY,
          thread_id TEXT NOT NULL UNIQUE,
          leader_id TEXT NOT NULL,
          item_id TEXT,
          project_id TEXT NOT NULL,
          parent_thread_id TEXT NOT NULL,
          parent_run_id TEXT,
          client_request_id TEXT NOT NULL,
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
          dispatched_run_id TEXT,
          interrupt_pending INTEGER NOT NULL DEFAULT 0,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          UNIQUE(leader_id, client_request_id)
        )`;
        yield* sql`
          INSERT INTO xtwork_crew_runs (
            crew_id, thread_id, leader_id, item_id, project_id, parent_thread_id, parent_run_id,
            client_request_id, title, prompt, state, approval_grant, lease_epoch, lease_expires_at,
            auto_coding_used, terminal_outcome, digest_state, digest_due_at, last_error, created_at, updated_at
          )
          SELECT crew_id, thread_id, leader_id, item_id, project_id, parent_thread_id, parent_run_id,
            client_request_id, title, prompt, state, approval_grant, lease_epoch, lease_expires_at,
            auto_coding_used, terminal_outcome, digest_state, digest_due_at, last_error, created_at, updated_at
          FROM xtwork_crew_runs_legacy
        `;
        yield* sql`DROP TABLE xtwork_crew_runs_legacy`;
      }),
    );
  }
  const crewCols = yield* sql<{ readonly name: string }>`PRAGMA table_info(xtwork_crew_runs)`;
  if (!crewCols.some((c) => c.name === "dispatched_run_id")) {
    yield* sql`ALTER TABLE xtwork_crew_runs ADD COLUMN dispatched_run_id TEXT`;
  }
  if (!crewCols.some((c) => c.name === "interrupt_pending")) {
    yield* sql`ALTER TABLE xtwork_crew_runs ADD COLUMN interrupt_pending INTEGER NOT NULL DEFAULT 0`;
  }
  yield* sql`CREATE UNIQUE INDEX IF NOT EXISTS idx_xtwork_crew_leader_client_req
    ON xtwork_crew_runs(leader_id, client_request_id)`;
  yield* sql`CREATE INDEX IF NOT EXISTS idx_xtwork_crew_leader_state
    ON xtwork_crew_runs(leader_id, state, created_at ASC)`;
  yield* sql`CREATE INDEX IF NOT EXISTS idx_xtwork_crew_digest
    ON xtwork_crew_runs(digest_state, digest_due_at)`;
  yield* sql`CREATE TABLE IF NOT EXISTS xtwork_crew_delegations (
    crew_id TEXT NOT NULL,
    client_request_id TEXT NOT NULL,
    dispatch_fingerprint TEXT NOT NULL DEFAULT '',
    dispatched INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (crew_id, client_request_id)
  )`;
  const delegationCols = yield* sql<{ readonly name: string }>`PRAGMA table_info(xtwork_crew_delegations)`;
  if (!delegationCols.some((c) => c.name === "dispatch_fingerprint")) {
    yield* sql`ALTER TABLE xtwork_crew_delegations ADD COLUMN dispatch_fingerprint TEXT NOT NULL DEFAULT ''`;
  }
  if (!delegationCols.some((c) => c.name === "dispatched")) {
    yield* sql`ALTER TABLE xtwork_crew_delegations ADD COLUMN dispatched INTEGER NOT NULL DEFAULT 0`;
  }
  const delegationKeyLocks = new Map<string, Semaphore.Semaphore>();
  const getDelegationKeyLock = (key: string) => {
    let lock = delegationKeyLocks.get(key);
    if (!lock) {
      lock = Semaphore.makeUnsafe(1);
      delegationKeyLocks.set(key, lock);
    }
    return lock;
  };

  const existingRows = yield* sql<CrewRow>`
    SELECT crew_id AS "crewId", thread_id AS "threadId", leader_id AS "leaderId", item_id AS "itemId",
      project_id AS "projectId", parent_thread_id AS "parentThreadId", parent_run_id AS "parentRunId",
      client_request_id AS "clientRequestId", title, prompt, state, approval_grant AS "approvalGrant",
      lease_epoch AS "leaseEpoch", lease_expires_at AS "leaseExpiresAt",
      auto_coding_used AS "autoCodingUsed", terminal_outcome AS "terminalOutcome",
      digest_state AS "digestState", digest_due_at AS "digestDueAt", last_error AS "lastError",
      created_at AS "createdAt", updated_at AS "updatedAt"
    FROM xtwork_crew_runs
  `;
  for (const row of existingRows) {
    setCrewCache(rowToCrew(row));
  }

  const getCrew = (crewId: string, options?: { readonly skipCacheUpdate?: boolean }) =>
    sql<CrewRow>`
      SELECT crew_id AS "crewId", thread_id AS "threadId", leader_id AS "leaderId", item_id AS "itemId",
        project_id AS "projectId", parent_thread_id AS "parentThreadId", parent_run_id AS "parentRunId",
        client_request_id AS "clientRequestId", title, prompt, state, approval_grant AS "approvalGrant",
        lease_epoch AS "leaseEpoch", lease_expires_at AS "leaseExpiresAt",
        auto_coding_used AS "autoCodingUsed", terminal_outcome AS "terminalOutcome",
        digest_state AS "digestState", digest_due_at AS "digestDueAt", last_error AS "lastError",
        created_at AS "createdAt", updated_at AS "updatedAt"
      FROM xtwork_crew_runs WHERE crew_id = ${crewId} LIMIT 1
    `.pipe(
      Effect.map(([row]) => {
        const rec = row ? rowToCrew(row) : undefined;
        if (!options?.skipCacheUpdate) {
          setCrewCache(rec);
        }
        return rec;
      }),
    );

  const refreshCrewCache = (crewId: string) => getCrew(crewId);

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
    `.pipe(
      Effect.map(([row]) => {
        const rec = row ? rowToCrew(row) : undefined;
        setCrewCache(rec);
        return rec;
      }),
    );

  const getCrewByThreadIdSync = (threadId: string): CrewRunRecord | undefined =>
    crewByThreadCache.get(threadId);

  const getCrewByClientRequestId = (
    leaderId: string,
    clientRequestId: string,
    options?: { readonly skipCacheUpdate?: boolean },
  ) =>
    sql<CrewRow>`
      SELECT crew_id AS "crewId", thread_id AS "threadId", leader_id AS "leaderId", item_id AS "itemId",
        project_id AS "projectId", parent_thread_id AS "parentThreadId", parent_run_id AS "parentRunId",
        client_request_id AS "clientRequestId", title, prompt, state, approval_grant AS "approvalGrant",
        lease_epoch AS "leaseEpoch", lease_expires_at AS "leaseExpiresAt",
        auto_coding_used AS "autoCodingUsed", terminal_outcome AS "terminalOutcome",
        digest_state AS "digestState", digest_due_at AS "digestDueAt", last_error AS "lastError",
        created_at AS "createdAt", updated_at AS "updatedAt"
      FROM xtwork_crew_runs WHERE leader_id = ${leaderId} AND client_request_id = ${clientRequestId} LIMIT 1
    `.pipe(
      Effect.map(([row]) => {
        const rec = row ? rowToCrew(row) : undefined;
        if (!options?.skipCacheUpdate) {
          setCrewCache(rec);
        }
        return rec;
      }),
    );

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

  const loadSnapshotWithStatus = () =>
    deps.projection
      ? deps.projection.getAgentAwarenessSnapshot().pipe(
          Effect.map((snap) => ({
            snapshotByThread: new Map(snap.threads.map((t) => [t.id as string, t])),
            snapshotFailed: false,
          })),
          Effect.orElseSucceed(() => ({
            snapshotByThread: new Map<string, AgentAwarenessThread>(),
            snapshotFailed: true,
          })),
        )
      : Effect.succeed({
          snapshotByThread: new Map<string, AgentAwarenessThread>(),
          snapshotFailed: false,
        });

  const loadSnapshotMap = () =>
    loadSnapshotWithStatus().pipe(Effect.map((res) => res.snapshotByThread));

  const getSlotBudget = Effect.fnUntraced(function* (nowMs = Date.now()) {
    const snapshotByThread = yield* loadSnapshotMap();
    const getThreadShellForArbiter =
      deps.projection && typeof deps.projection.getThreadShell === "function"
        ? (tid: ThreadId) =>
            deps.projection!.getThreadShell(tid).pipe(Effect.orElseSucceed(() => null))
        : deps.orchestrator && typeof deps.orchestrator.getThreadShell === "function"
          ? (tid: ThreadId) =>
              deps.orchestrator!.getThreadShell(tid).pipe(Effect.orElseSucceed(() => null))
          : undefined;
    return yield* slotArbiter.getBudgetView({
      nowMs,
      snapshotByThread,
      hasProjection: deps.projection !== undefined,
      ...(getThreadShellForArbiter ? { getThreadShell: getThreadShellForArbiter } : {}),
    });
  });

  const recordCrewTerminal = Effect.fnUntraced(function* (input: {
    readonly crew: CrewRunRecord;
    readonly nextState: "completed" | "failed" | "cancelled";
    readonly outcome: string;
    readonly lastError?: string | null;
    readonly expectedLeaseEpoch?: number;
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
        digest_due_at = ${dueAt},
        updated_at = ${input.nowMs}
      WHERE crew_id = ${input.crew.crewId}
        AND state IN ('launching', 'running')
        ${input.expectedLeaseEpoch !== undefined ? sql`AND lease_epoch = ${input.expectedLeaseEpoch}` : sql``}
      RETURNING crew_id AS "crewId"
    `;
    if (updated.length > 0) {
      yield* sql`
        UPDATE xtwork_crew_runs
        SET digest_due_at = ${dueAt}
        WHERE leader_id = ${input.crew.leaderId} AND digest_state = 'pending'
      `;
      yield* getCrew(input.crew.crewId);
      if (input.crew.itemId) {
        yield* deps.items
          .appendFlagEvent({
            leaderId: input.crew.leaderId,
            itemId: input.crew.itemId,
            summary: `Crew「${input.crew.title}」已${input.nextState === "completed" ? "完成" : input.nextState === "cancelled" ? "取消" : "失败"}：${input.outcome}`,
            action: "crew_finished",
            actorKind: "system",
            mail: input.nextState === "failed" ? "owed" : "none",
            ...(input.nextState === "completed" ? { preserveStatus: true } : {}),
          })
          .pipe(Effect.ignore);
      }
    }
  });

  const hasRunRecordReader =
    deps.orchestrator !== undefined ||
    typeof deps.projection?.getThreadRecords === "function";

  const readThreadRuns = (threadId: ThreadId) =>
    deps.orchestrator
      ? deps.orchestrator.getThreadRecords(threadId, ["runs"]).pipe(Effect.result)
      : deps.projection!.getThreadRecords(threadId, ["runs"]).pipe(Effect.result);

  const flushPendingInterrupts = Effect.fnUntraced(function* (nowMs = Date.now()) {
    if (!hasRunRecordReader) return;
    const pendingRows = yield* sql<{
      readonly crewId: string;
      readonly threadId: string;
      readonly dispatchedRunId: string | null;
      readonly terminalOutcome: string | null;
      readonly lastError: string | null;
      readonly updatedAt: number;
    }>`
      SELECT crew_id AS "crewId", thread_id AS "threadId",
        dispatched_run_id AS "dispatchedRunId",
        terminal_outcome AS "terminalOutcome",
        last_error AS "lastError",
        updated_at AS "updatedAt"
      FROM xtwork_crew_runs
      WHERE interrupt_pending = 1
    `;
    for (const row of pendingRows) {
      const runsRes = yield* readThreadRuns(ThreadId.make(row.threadId));
      if (runsRes._tag === "Failure") {
        if (isThreadNotFoundError(runsRes.failure)) {
          yield* sql`
            UPDATE xtwork_crew_runs SET interrupt_pending = 0 WHERE crew_id = ${row.crewId}
          `;
        } else if (row.dispatchedRunId && deps.orchestrator) {
          const attempt = yield* cancelOrInterruptOrchestratorRun({
            orchestrator: deps.orchestrator,
            threadId: row.threadId,
            runId: row.dispatchedRunId,
            commandIdPrefix: `crew-int:${row.crewId}`,
            reason: row.terminalOutcome ?? row.lastError ?? "Crew authorization revoked.",
          });
          if (attempt.confirmedTerminal) {
            yield* sql`
              UPDATE xtwork_crew_runs SET interrupt_pending = 0 WHERE crew_id = ${row.crewId}
            `;
          }
        }
        continue;
      }
      const matchedDispatched =
        row.dispatchedRunId !== null
          ? runsRes.success.runs.find((r) => r.id === row.dispatchedRunId)
          : undefined;
      if (
        matchedDispatched !== undefined &&
        !ACTIVE_ORCHESTRATOR_RUN_STATUSES.has(matchedDispatched.status)
      ) {
        yield* sql`
          UPDATE xtwork_crew_runs SET interrupt_pending = 0 WHERE crew_id = ${row.crewId}
        `;
        continue;
      }
      const activeRuns =
        row.dispatchedRunId !== null
          ? matchedDispatched !== undefined
            ? [matchedDispatched]
            : []
          : runsRes.success.runs.filter((r) => ACTIVE_ORCHESTRATOR_RUN_STATUSES.has(r.status));
      const dispatchedStillUnknown =
        row.dispatchedRunId !== null && matchedDispatched === undefined;
      if (activeRuns.length === 0 && !dispatchedStillUnknown) {
        yield* sql`
          UPDATE xtwork_crew_runs SET interrupt_pending = 0 WHERE crew_id = ${row.crewId}
        `;
        continue;
      }
      if (!deps.orchestrator) {
        if (dispatchedStillUnknown && nowMs - row.updatedAt >= 90_000) {
          yield* sql`
            UPDATE xtwork_crew_runs SET interrupt_pending = 0 WHERE crew_id = ${row.crewId}
          `;
        }
        continue;
      }
      let anyRejected = false;
      let allConfirmedTerminal = true;
      let dispatchedConfirmedTerminal = false;
      for (const run of activeRuns) {
        const attempt = yield* cancelOrInterruptOrchestratorRun({
          orchestrator: deps.orchestrator,
          threadId: row.threadId,
          runId: run.id,
          runStatus: run.status,
          commandIdPrefix: `crew-int:${row.crewId}`,
          reason: row.terminalOutcome ?? row.lastError ?? "Crew authorization revoked.",
        });
        if (!attempt.accepted) {
          anyRejected = true;
        }
        if (attempt.confirmedTerminal) {
          if (row.dispatchedRunId !== null && run.id === row.dispatchedRunId) {
            dispatchedConfirmedTerminal = true;
          }
        } else {
          allConfirmedTerminal = false;
        }
      }
      if (dispatchedStillUnknown && row.dispatchedRunId) {
        const attempt = yield* cancelOrInterruptOrchestratorRun({
          orchestrator: deps.orchestrator,
          threadId: row.threadId,
          runId: row.dispatchedRunId,
          commandIdPrefix: `crew-int:${row.crewId}`,
          reason: row.terminalOutcome ?? row.lastError ?? "Crew authorization revoked.",
        });
        if (!attempt.accepted) {
          anyRejected = true;
        }
        if (attempt.confirmedTerminal) {
          dispatchedConfirmedTerminal = true;
        } else {
          allConfirmedTerminal = false;
        }
      }
      if (allConfirmedTerminal) {
        yield* sql`
          UPDATE xtwork_crew_runs SET interrupt_pending = 0 WHERE crew_id = ${row.crewId}
        `;
        continue;
      }
      const missingTimedOut = dispatchedStillUnknown && nowMs - row.updatedAt >= 90_000;
      if (!anyRejected || missingTimedOut) {
        const verifyRes = yield* deps.orchestrator
          .getThreadRecords(ThreadId.make(row.threadId), ["runs"])
          .pipe(Effect.result);
        if (verifyRes._tag === "Failure") {
          if (isThreadNotFoundError(verifyRes.failure)) {
            yield* sql`
              UPDATE xtwork_crew_runs SET interrupt_pending = 0 WHERE crew_id = ${row.crewId}
            `;
          }
        } else {
          const matchedVerified =
            row.dispatchedRunId !== null
              ? verifyRes.success.runs.find((r) => r.id === row.dispatchedRunId)
              : undefined;
          if (row.dispatchedRunId !== null) {
            if (
              (matchedVerified !== undefined &&
                !ACTIVE_ORCHESTRATOR_RUN_STATUSES.has(matchedVerified.status)) ||
              (matchedVerified === undefined && (dispatchedConfirmedTerminal || missingTimedOut))
            ) {
              yield* sql`
                UPDATE xtwork_crew_runs SET interrupt_pending = 0 WHERE crew_id = ${row.crewId}
              `;
            }
          } else if (!anyRejected) {
            const stillActive = verifyRes.success.runs.some((r) =>
              ACTIVE_ORCHESTRATOR_RUN_STATUSES.has(r.status),
            );
            if (!stillActive) {
              yield* sql`
                UPDATE xtwork_crew_runs SET interrupt_pending = 0 WHERE crew_id = ${row.crewId}
              `;
            }
          }
        }
      }
    }
  });

  const launchReservedCrew = Effect.fnUntraced(function* (
    crew: CrewRunRecord,
    leaseEpoch: number,
    nowMs = Date.now(),
  ) {
    const inFlightKey = `${crew.crewId}:${leaseEpoch}`;
    inFlightLaunches.add(inFlightKey);
    return yield* Effect.gen(function* () {
      if (!deps.orchestrator) {
        const msg = "编排器不可用，无法启动 Crew 执行。";
        yield* recordCrewTerminal({
          crew,
          nextState: "failed",
          outcome: msg,
          lastError: "Orchestrator unavailable.",
          expectedLeaseEpoch: leaseEpoch,
          nowMs,
        });
        return (yield* getCrew(crew.crewId))!;
      }
      const modelSelection: ModelSelection = yield* resolveDefaultXiaotongModelSelection(deps.settings);
      const commandId = CommandId.make(`crew-launch:${crew.crewId}:e${leaseEpoch}`);
      const persistedPolicy = yield* deps.leaders
        .persistPolicyBeforeLaunch({
          commandId,
          threadId: crew.threadId,
          context: {
            ...desktopContext,
            leaderId: crew.leaderId,
            triggerOrigin: "desktop_user",
          },
        })
        .pipe(Effect.result);
      if (persistedPolicy._tag === "Failure") {
        const msg =
          persistedPolicy.failure instanceof Error
            ? persistedPolicy.failure.message
            : "Failed to persist Crew execution policy.";
        yield* recordCrewTerminal({
          crew,
          nextState: "failed",
          outcome: msg,
          lastError: msg,
          expectedLeaseEpoch: leaseEpoch,
          nowMs: Date.now(),
        });
        return (yield* getCrew(crew.crewId))!;
      }
      const preAuthorized = yield* sql.withTransaction(
        Effect.gen(function* () {
          const [preDispatchLease] = yield* sql<{ readonly crewId: string }>`
            SELECT crew_id AS "crewId" FROM xtwork_crew_runs
            WHERE crew_id = ${crew.crewId} AND lease_epoch = ${leaseEpoch} AND state = 'launching'
            LIMIT 1
          `;
          if (!preDispatchLease) {
            return false;
          }
          const [leaderRow] = yield* sql<{
            readonly status: string;
            readonly capabilityTier: string;
            readonly dispatchProjectIdsJson: string;
            readonly awarenessScopeJson: string;
          }>`
            SELECT status, capability_tier AS "capabilityTier",
              dispatch_project_ids_json AS "dispatchProjectIdsJson",
              awareness_scope_json AS "awarenessScopeJson"
            FROM xtwork_leaders WHERE id = ${crew.leaderId} LIMIT 1
          `;
          const authorized =
            leaderRow !== undefined &&
            isLeaderSqlAuthorizedForCrew(leaderRow, crew.projectId, crew.approvalGrant);
          if (!authorized) {
            yield* sql`
              UPDATE xtwork_crew_runs
              SET state = 'cancelled',
                lease_expires_at = NULL,
                terminal_outcome = '派发前领航员权限或派单白名单已收紧，工单已取消',
                digest_state = 'skipped',
                updated_at = ${Date.now()}
              WHERE crew_id = ${crew.crewId} AND lease_epoch = ${leaseEpoch} AND state = 'launching'
            `;
            return false;
          }
          return true;
        }),
      );
      if (!preAuthorized) {
        return (yield* getCrew(crew.crewId))!;
      }
      let commitGuardRejection:
        | { readonly kind: "cancelled_already" | "revoked"; readonly reason: string }
        | null = null;
      let guardCommittedRunning = false;
      registerLaunchCommitGuard(commandId, ({ runId }) =>
        Effect.gen(function* () {
          const [guardCrew] = yield* sql<{ readonly state: string; readonly leaseEpoch: number }>`
            SELECT state, lease_epoch AS "leaseEpoch"
            FROM xtwork_crew_runs
            WHERE crew_id = ${crew.crewId} LIMIT 1
          `;
          if (!guardCrew || guardCrew.state !== "launching" || Number(guardCrew.leaseEpoch) !== leaseEpoch) {
            commitGuardRejection = {
              kind: "cancelled_already",
              reason: "Crew launch superseded or cancelled before commit.",
            };
            return yield* imError(commitGuardRejection.reason);
          }
          const [guardLeader] = yield* sql<{
            readonly status: string;
            readonly capabilityTier: string;
            readonly dispatchProjectIdsJson: string;
            readonly awarenessScopeJson: string;
          }>`
            SELECT status, capability_tier AS "capabilityTier",
              dispatch_project_ids_json AS "dispatchProjectIdsJson",
              awareness_scope_json AS "awarenessScopeJson"
            FROM xtwork_leaders WHERE id = ${crew.leaderId} LIMIT 1
          `;
          const guardAuthorized =
            guardLeader !== undefined &&
            isLeaderSqlAuthorizedForCrew(guardLeader, crew.projectId, crew.approvalGrant);
          if (!guardAuthorized) {
            commitGuardRejection = {
              kind: "revoked",
              reason: "派发提交前领航员权限或派单白名单已收紧，工单已取消",
            };
            return yield* imError(commitGuardRejection.reason);
          }
          const [promoted] = yield* sql<{ readonly crewId: string }>`
            UPDATE xtwork_crew_runs
            SET state = 'running',
              lease_expires_at = NULL,
              dispatched_run_id = COALESCE(${runId}, dispatched_run_id),
              updated_at = ${Date.now()}
            WHERE crew_id = ${crew.crewId} AND lease_epoch = ${leaseEpoch} AND state = 'launching'
            RETURNING crew_id AS "crewId"
          `;
          if (!promoted) {
            commitGuardRejection = {
              kind: "cancelled_already",
              reason: "Crew launch superseded or cancelled before commit.",
            };
            return yield* imError(commitGuardRejection.reason);
          }
          guardCommittedRunning = true;
        }).pipe(
          Effect.asVoid,
          Effect.catchTag("SqlError", (err) => imError(err)),
        ),
      );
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
        .pipe(
          Effect.ensuring(
            Effect.sync(() => {
              unregisterLaunchCommitGuard(commandId);
            }),
          ),
          Effect.result,
        );

      if (dispatched._tag === "Failure") {
        const rejection = commitGuardRejection as
          | { readonly kind: "cancelled_already" | "revoked"; readonly reason: string }
          | null;
        if (rejection?.kind === "revoked") {
          yield* sql`
            UPDATE xtwork_crew_runs
            SET state = 'cancelled',
              lease_expires_at = NULL,
              terminal_outcome = ${rejection.reason},
              digest_state = 'skipped',
              updated_at = ${Date.now()}
            WHERE crew_id = ${crew.crewId} AND lease_epoch = ${leaseEpoch} AND state = 'launching'
          `;
        } else if (rejection?.kind !== "cancelled_already") {
          yield* recordCrewTerminal({
            crew,
            nextState: "failed",
            outcome: dispatched.failure instanceof Error ? dispatched.failure.message : "Crew launch failed.",
            lastError: dispatched.failure instanceof Error ? dispatched.failure.message : "Crew launch failed.",
            expectedLeaseEpoch: leaseEpoch,
            nowMs: Date.now(),
          });
        }
        yield* flushPendingInterrupts();
        return (yield* getCrew(crew.crewId))!;
      }

      const createdEvt = dispatched.success.storedEvents.find((e) => e.event.type === "run.created")?.event;
      const dispatchedRunId = createdEvt?.type === "run.created" ? createdEvt.payload.id : null;
      if (dispatchedRunId !== null) {
        yield* deps.leaders.attachRunId(commandId, dispatchedRunId).pipe(Effect.ignore);
      }

      const latestLeader = yield* deps.leaders.getLeader(crew.leaderId);
      const stillAuthorized =
        latestLeader !== undefined &&
        latestLeader.status === "active" &&
        latestLeader.capabilityTier !== "observe" &&
        isProjectInAwarenessScope(latestLeader, crew.projectId) &&
        (crew.approvalGrant === "explicit" ||
          ((latestLeader.capabilityTier === "scoped_dispatch" ||
            latestLeader.capabilityTier === "full_crew") &&
            latestLeader.dispatchProjectIds.includes(crew.projectId)));

      let claimed = guardCommittedRunning;
      if (stillAuthorized) {
        if (!claimed) {
          const updatedRows = yield* sql<{ readonly crewId: string }>`
            UPDATE xtwork_crew_runs
            SET state = 'running',
              lease_expires_at = NULL,
              dispatched_run_id = COALESCE(${dispatchedRunId}, dispatched_run_id),
              updated_at = ${Date.now()}
            WHERE crew_id = ${crew.crewId} AND lease_epoch = ${leaseEpoch} AND state = 'launching'
            RETURNING crew_id AS "crewId"
          `;
          claimed = updatedRows.length > 0;
          if (!claimed) {
            const [currentRow] = yield* sql<{ readonly state: string; readonly leaseEpoch: number }>`
              SELECT state, lease_epoch AS "leaseEpoch"
              FROM xtwork_crew_runs
              WHERE crew_id = ${crew.crewId} LIMIT 1
            `;
            if (currentRow && currentRow.state === "running" && Number(currentRow.leaseEpoch) === leaseEpoch) {
              if (dispatchedRunId !== null) {
                yield* sql`
                  UPDATE xtwork_crew_runs
                  SET dispatched_run_id = COALESCE(${dispatchedRunId}, dispatched_run_id)
                  WHERE crew_id = ${crew.crewId}
                `;
              }
              claimed = true;
            }
          }
        }
      } else {
        yield* sql`
          UPDATE xtwork_crew_runs
          SET state = 'cancelled',
            lease_expires_at = NULL,
            dispatched_run_id = COALESCE(${dispatchedRunId}, dispatched_run_id),
            interrupt_pending = 1,
            terminal_outcome = '启动期间领航员权限或派单白名单已收紧，工单已取消',
            digest_state = 'skipped',
            updated_at = ${Date.now()}
          WHERE crew_id = ${crew.crewId} AND lease_epoch = ${leaseEpoch} AND state IN ('launching', 'running')
        `;
        claimed = false;
      }
      if (!claimed) {
        yield* sql`
          UPDATE xtwork_crew_runs
          SET dispatched_run_id = COALESCE(${dispatchedRunId}, dispatched_run_id),
            interrupt_pending = 1
          WHERE crew_id = ${crew.crewId}
        `;
        yield* flushPendingInterrupts();
      }
      return (yield* getCrew(crew.crewId))!;
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          inFlightLaunches.delete(inFlightKey);
        }),
      ),
    );
  });

  const reconcileCrewRuns = Effect.fnUntraced(function* (nowMs = Date.now()) {
    const reservedToLaunch: Array<{ readonly crew: CrewRunRecord; readonly leaseEpoch: number }> = [];
    return yield* Effect.gen(function* () {
      yield* promoteLock.withPermit(
        Effect.gen(function* () {
          yield* flushPendingInterrupts(nowMs);
          yield* slotArbiter.withReservationLock(
            Effect.gen(function* () {
              const { snapshotByThread, snapshotFailed } = yield* loadSnapshotWithStatus();
              const snapshotFetchedAt = Date.now();
              const activeRows = yield* sql<CrewRow & { readonly dispatchedRunId: string | null }>`
                SELECT crew_id AS "crewId", thread_id AS "threadId", leader_id AS "leaderId", item_id AS "itemId",
                  project_id AS "projectId", parent_thread_id AS "parentThreadId", parent_run_id AS "parentRunId",
                  client_request_id AS "clientRequestId", title, prompt, state, approval_grant AS "approvalGrant",
                  lease_epoch AS "leaseEpoch", lease_expires_at AS "leaseExpiresAt",
                  dispatched_run_id AS "dispatchedRunId",
                  auto_coding_used AS "autoCodingUsed", terminal_outcome AS "terminalOutcome",
                  digest_state AS "digestState", digest_due_at AS "digestDueAt", last_error AS "lastError",
                  created_at AS "createdAt", updated_at AS "updatedAt"
                FROM xtwork_crew_runs
                WHERE state IN ('launching', 'running')
                ORDER BY created_at ASC
              `;

              for (const raw of activeRows) {
                const crew = rowToCrew(raw);
                setCrewCache(crew);
                const snapThread = snapshotByThread.get(crew.threadId);
                const snapActiveRunId =
                  typeof snapThread?.activeRunId === "string" && snapThread.activeRunId.length > 0
                    ? snapThread.activeRunId
                    : null;
                const snapLatestRunId =
                  typeof snapThread?.latestRunId === "string" && snapThread.latestRunId.length > 0
                    ? snapThread.latestRunId
                    : null;
                const snapShowsDifferentRun =
                  snapThread !== undefined &&
                  raw.dispatchedRunId !== null &&
                  ((snapActiveRunId !== null && snapActiveRunId !== raw.dispatchedRunId) ||
                    (snapLatestRunId !== null && snapLatestRunId !== raw.dispatchedRunId));
                const effectiveSnapThread = snapShowsDifferentRun ? undefined : snapThread;
                const livePhase = effectiveSnapThread ? deriveThreadLivePhase(effectiveSnapThread) : null;
                if (crew.state === "launching") {
                  if (inFlightLaunches.has(`${crew.crewId}:${crew.leaseEpoch}`)) {
                    continue;
                  }
                  if (effectiveSnapThread && isSnapshotThreadActive(effectiveSnapThread)) {
                  yield* sql.withTransaction(
                    Effect.gen(function* () {
                      const [leaderRow] = yield* sql<{
                        readonly status: string;
                        readonly capabilityTier: string;
                        readonly dispatchProjectIdsJson: string;
                        readonly awarenessScopeJson: string;
                      }>`
                        SELECT status, capability_tier AS "capabilityTier",
                          dispatch_project_ids_json AS "dispatchProjectIdsJson",
                          awareness_scope_json AS "awarenessScopeJson"
                        FROM xtwork_leaders WHERE id = ${crew.leaderId} LIMIT 1
                      `;
                      const [freshCrew] = yield* sql<{ readonly state: string }>`
                        SELECT state FROM xtwork_crew_runs WHERE crew_id = ${crew.crewId} LIMIT 1
                      `;
                      if (!freshCrew || freshCrew.state !== "launching") {
                        return;
                      }
                      const stillAllowed =
                        leaderRow !== undefined &&
                        isLeaderSqlAuthorizedForCrew(leaderRow, crew.projectId, crew.approvalGrant);
                      if (!stillAllowed) {
                        yield* sql`
                          UPDATE xtwork_crew_runs
                          SET state = 'cancelled',
                            lease_expires_at = NULL,
                            interrupt_pending = 1,
                            terminal_outcome = '恢复期间领航员权限或派单白名单已收紧，工单已取消',
                            digest_state = 'skipped',
                            updated_at = ${nowMs}
                          WHERE crew_id = ${crew.crewId} AND state = 'launching'
                        `;
                        return;
                      }
                      yield* sql`
                        UPDATE xtwork_crew_runs
                        SET state = 'running', lease_expires_at = NULL, updated_at = ${nowMs}
                        WHERE crew_id = ${crew.crewId} AND state = 'launching'
                      `;
                    }),
                  );
                  yield* getCrew(crew.crewId);
                  continue;
                }
                const snapRawActivity = effectiveSnapThread?.activityRunStatus as string | null | undefined;
                if (
                  livePhase === "completed" ||
                  livePhase === "failed" ||
                  livePhase === "cancelled" ||
                  snapRawActivity === "cancelled" ||
                  snapRawActivity === "interrupted"
                ) {
                  const mapped = mapTerminalOrchestratorRunStatus(
                    snapRawActivity === "cancelled" || snapRawActivity === "interrupted"
                      ? snapRawActivity
                      : (livePhase ?? "failed"),
                  );
                  yield* recordCrewTerminal({
                    crew,
                    nextState: mapped,
                    outcome: mapped === "completed" ? "已完成" : mapped === "cancelled" ? "已取消" : "执行失败",
                    lastError: mapped === "failed" ? "Crew run failed." : null,
                    nowMs,
                  });
                  continue;
                }
                const leaseExpired = crew.leaseExpiresAt !== null && crew.leaseExpiresAt <= nowMs;
                if (snapShowsDifferentRun || leaseExpired) {
                  if (inFlightLaunches.has(`${crew.crewId}:${crew.leaseEpoch}`)) {
                    continue;
                  }
                  if (hasRunRecordReader) {
                    const recordsRes = yield* readThreadRuns(ThreadId.make(crew.threadId));
                    if (recordsRes._tag === "Success") {
                      const matchedLaunchRun =
                        raw.dispatchedRunId !== null
                          ? recordsRes.success.runs.find((r) => r.id === raw.dispatchedRunId)
                          : undefined;
                      const activeRun =
                        raw.dispatchedRunId !== null
                          ? matchedLaunchRun && ACTIVE_ORCHESTRATOR_RUN_STATUSES.has(matchedLaunchRun.status)
                            ? matchedLaunchRun
                            : undefined
                          : leaseExpired
                            ? recordsRes.success.runs.find((r) =>
                                ACTIVE_ORCHESTRATOR_RUN_STATUSES.has(r.status),
                              )
                            : undefined;
                      if (activeRun) {
                        yield* sql.withTransaction(
                          Effect.gen(function* () {
                            const [leaderRow] = yield* sql<{
                              readonly status: string;
                              readonly capabilityTier: string;
                              readonly dispatchProjectIdsJson: string;
                              readonly awarenessScopeJson: string;
                            }>`
                              SELECT status, capability_tier AS "capabilityTier",
                                dispatch_project_ids_json AS "dispatchProjectIdsJson",
                                awareness_scope_json AS "awarenessScopeJson"
                              FROM xtwork_leaders WHERE id = ${crew.leaderId} LIMIT 1
                            `;
                            const [freshCrew] = yield* sql<{ readonly state: string }>`
                              SELECT state FROM xtwork_crew_runs WHERE crew_id = ${crew.crewId} LIMIT 1
                            `;
                            if (!freshCrew || freshCrew.state !== "launching") {
                              return;
                            }
                            const stillAllowed =
                              leaderRow !== undefined &&
                              isLeaderSqlAuthorizedForCrew(leaderRow, crew.projectId, crew.approvalGrant);
                            if (!stillAllowed) {
                              yield* sql`
                                UPDATE xtwork_crew_runs
                                SET state = 'cancelled',
                                  lease_expires_at = NULL,
                                  dispatched_run_id = COALESCE(dispatched_run_id, ${activeRun.id}),
                                  interrupt_pending = 1,
                                  terminal_outcome = '恢复期间领航员权限或派单白名单已收紧，工单已取消',
                                  digest_state = 'skipped',
                                  updated_at = ${nowMs}
                                WHERE crew_id = ${crew.crewId} AND state = 'launching'
                              `;
                              return;
                            }
                            yield* sql`
                              UPDATE xtwork_crew_runs
                              SET state = 'running',
                                lease_expires_at = NULL,
                                dispatched_run_id = COALESCE(dispatched_run_id, ${activeRun.id}),
                                updated_at = ${nowMs}
                              WHERE crew_id = ${crew.crewId} AND state = 'launching'
                            `;
                          }),
                        );
                        yield* getCrew(crew.crewId);
                        continue;
                      }
                      const terminalLaunchRun =
                        raw.dispatchedRunId !== null
                          ? matchedLaunchRun
                          : leaseExpired
                            ? recordsRes.success.runs.at(-1)
                            : undefined;
                      if (terminalLaunchRun) {
                        const mapped = mapTerminalOrchestratorRunStatus(terminalLaunchRun.status);
                        yield* recordCrewTerminal({
                          crew,
                          nextState: mapped,
                          outcome:
                            mapped === "completed"
                              ? "已完成"
                              : mapped === "cancelled"
                                ? "已取消"
                                : "执行失败",
                          lastError: mapped === "failed" ? "Crew run failed." : null,
                          nowMs,
                        });
                        continue;
                      }
                    } else if (!isThreadNotFoundError(recordsRes.failure)) {
                      continue;
                    }
                  }
                  if (leaseExpired) {
                    yield* recordCrewTerminal({
                      crew,
                      nextState: "failed",
                      outcome: "启动租约已过期（30s 超时自动释放槽位）",
                      lastError: "Launch lease expired after 30s.",
                      nowMs,
                    });
                  }
                }
                continue;
              }
              if (crew.updatedAt > snapshotFetchedAt) {
                continue;
              }
              if (effectiveSnapThread && !isSnapshotThreadActive(effectiveSnapThread)) {
                const rawStatus = effectiveSnapThread.activityRunStatus ?? effectiveSnapThread.status;
                let terminalStatus: string = livePhase === "failed" ? "failed" : rawStatus;
                if (terminalStatus !== "completed" && terminalStatus !== "failed" && hasRunRecordReader) {
                  const runsRes = yield* readThreadRuns(ThreadId.make(crew.threadId));
                  if (runsRes._tag === "Success") {
                    if (raw.dispatchedRunId !== null) {
                      const matchedRun = runsRes.success.runs.find((r) => r.id === raw.dispatchedRunId);
                      if (matchedRun) {
                        if (ACTIVE_ORCHESTRATOR_RUN_STATUSES.has(matchedRun.status)) {
                          continue;
                        }
                        terminalStatus = matchedRun.status;
                      } else {
                        const hasLiveRun = runsRes.success.runs.some((r) =>
                          ACTIVE_ORCHESTRATOR_RUN_STATUSES.has(r.status),
                        );
                        if (hasLiveRun) {
                          continue;
                        }
                      }
                    } else {
                      const hasLiveRun = runsRes.success.runs.some((r) =>
                        ACTIVE_ORCHESTRATOR_RUN_STATUSES.has(r.status),
                      );
                      if (hasLiveRun) {
                        continue;
                      }
                      const lastRun = runsRes.success.runs.at(-1);
                      if (lastRun) {
                        terminalStatus = lastRun.status;
                      }
                    }
                  } else if (!isThreadNotFoundError(runsRes.failure)) {
                    continue;
                  }
                }
                if (terminalStatus === "queued") {
                  continue;
                }
                const mappedState =
                  terminalStatus === "idle" && livePhase === "completed"
                    ? "completed"
                    : mapTerminalOrchestratorRunStatus(terminalStatus);
                yield* recordCrewTerminal({
                  crew,
                  nextState: mappedState,
                  outcome:
                    mappedState === "completed"
                      ? "已完成"
                      : mappedState === "cancelled"
                        ? "已取消"
                        : "执行失败",
                  lastError: mappedState === "failed" ? "Crew run failed." : null,
                  nowMs,
                });
                continue;
              }
              if (!effectiveSnapThread && hasRunRecordReader) {
                const recordsRes = yield* readThreadRuns(ThreadId.make(crew.threadId));
                if (recordsRes._tag === "Success") {
                  const runs = recordsRes.success.runs;
                  if (raw.dispatchedRunId !== null) {
                    const matchedRun = runs.find((r) => r.id === raw.dispatchedRunId);
                    if (matchedRun) {
                      if (!ACTIVE_ORCHESTRATOR_RUN_STATUSES.has(matchedRun.status)) {
                        const mappedState = mapTerminalOrchestratorRunStatus(matchedRun.status);
                        yield* recordCrewTerminal({
                          crew,
                          nextState: mappedState,
                          outcome:
                            mappedState === "completed"
                              ? "已完成"
                              : mappedState === "cancelled"
                                ? "已取消"
                                : "执行失败",
                          lastError: mappedState === "failed" ? "Crew run failed." : null,
                          nowMs,
                        });
                      }
                    } else if (nowMs - crew.updatedAt >= 90_000) {
                      yield* recordCrewTerminal({
                        crew,
                        nextState: "failed",
                        outcome: "Crew 执行记录丢失，90s 超时自动释放槽位",
                        lastError: "Crew dispatched run disappeared without trace.",
                        nowMs,
                      });
                    }
                  } else {
                    const activeRun = runs.findLast((r) => ACTIVE_ORCHESTRATOR_RUN_STATUSES.has(r.status));
                    if (activeRun) {
                      yield* sql`
                        UPDATE xtwork_crew_runs
                        SET dispatched_run_id = ${activeRun.id}
                        WHERE crew_id = ${crew.crewId} AND dispatched_run_id IS NULL
                      `.pipe(Effect.ignore);
                    }
                    const hasLiveRun = activeRun !== undefined;
                    const lastRun = runs.at(-1);
                    if (!hasLiveRun && lastRun) {
                      const mappedState = mapTerminalOrchestratorRunStatus(lastRun.status);
                      yield* recordCrewTerminal({
                        crew,
                        nextState: mappedState,
                        outcome:
                          mappedState === "completed"
                            ? "已完成"
                            : mappedState === "cancelled"
                              ? "已取消"
                              : "执行失败",
                        lastError: mappedState === "failed" ? "Crew run failed." : null,
                        nowMs,
                      });
                    } else if (!hasLiveRun && runs.length === 0 && nowMs - crew.updatedAt >= 90_000) {
                      yield* recordCrewTerminal({
                        crew,
                        nextState: "failed",
                        outcome: "Crew 执行记录丢失，90s 超时自动释放槽位",
                        lastError: "Crew run disappeared without trace.",
                        nowMs,
                      });
                    }
                  }
                } else if (isThreadNotFoundError(recordsRes.failure) && nowMs - crew.updatedAt >= 90_000) {
                  yield* recordCrewTerminal({
                    crew,
                    nextState: "failed",
                    outcome: "Crew 线程已不存在，90s 超时自动释放槽位",
                    lastError: "Crew thread no longer exists.",
                    nowMs,
                  });
                }
              } else if (
                !effectiveSnapThread &&
                !hasRunRecordReader &&
                raw.dispatchedRunId === null &&
                crew.leaseExpiresAt === null &&
                nowMs - crew.updatedAt >= 90_000
              ) {
                yield* recordCrewTerminal({
                  crew,
                  nextState: "failed",
                  outcome: "Crew 执行器不可用且无运行记录，90s 超时自动释放槽位",
                  lastError: "Legacy Crew run has no dispatchedRunId while orchestrator is unavailable.",
                  nowMs,
                });
              }
            }

            const getThreadShellForArbiter =
              deps.projection && typeof deps.projection.getThreadShell === "function"
                ? (tid: ThreadId) =>
                    deps.projection!.getThreadShell(tid).pipe(Effect.orElseSucceed(() => null))
                : deps.orchestrator && typeof deps.orchestrator.getThreadShell === "function"
                  ? (tid: ThreadId) =>
                      deps.orchestrator!.getThreadShell(tid).pipe(Effect.orElseSucceed(() => null))
                  : undefined;
            const handoffProjectByHandoffId = yield* slotArbiter.resolveLegacyHandoffProjects({
              snapshotByThread,
              ...(getThreadShellForArbiter ? { getThreadShell: getThreadShellForArbiter } : {}),
            });

            yield* sql.withTransaction(
              Effect.gen(function* () {
                const usage = yield* slotArbiter.computeUsageInTxn({
                  nowMs,
                  snapshotByThread,
                  hasProjection: deps.projection !== undefined,
                  snapshotFailed,
                  handoffProjectByHandoffId,
                });
                if (usage.hasUnresolvedLegacyProject) {
                  return;
                }
                let activeGlobal = usage.activeGlobal;
                const activeByProject: Record<string, number> = { ...usage.activeByProject };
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

                for (const raw of queuedRows) {
                  const crew = rowToCrew(raw);
                  const ownerLeader = yield* deps.leaders.getLeader(crew.leaderId);
                  if (ownerLeader?.status === "paused") {
                    continue;
                  }
                  const authorized =
                    ownerLeader !== undefined &&
                    ownerLeader.status === "active" &&
                    ownerLeader.capabilityTier !== "observe" &&
                    isProjectInAwarenessScope(ownerLeader, crew.projectId) &&
                    (crew.approvalGrant === "explicit" ||
                      ((ownerLeader.capabilityTier === "scoped_dispatch" ||
                        ownerLeader.capabilityTier === "full_crew") &&
                        ownerLeader.dispatchProjectIds.includes(crew.projectId)));
                  if (!authorized) {
                    yield* sql`
                      UPDATE xtwork_crew_runs
                      SET state = 'cancelled',
                        lease_expires_at = NULL,
                        terminal_outcome = '领航员权限或派单白名单已收紧，排队工单已取消',
                        digest_state = 'skipped',
                        updated_at = ${nowMs}
                      WHERE crew_id = ${crew.crewId} AND state = 'queued'
                    `;
                    setCrewCache({ ...crew, state: "cancelled", leaseExpiresAt: null });
                    continue;
                  }
                  if (activeGlobal >= usage.maxGlobal) break;
                  const projectActive = activeByProject[crew.projectId] ?? 0;
                  if (projectActive >= usage.maxPerProject) continue;

                  const leaseExpiresAt = nowMs + budget.launchLeaseTtlMs;
                  const nextEpoch = crew.leaseEpoch + 1;
                  const [reserved] = yield* sql<{ readonly crewId: string }>`
                    UPDATE xtwork_crew_runs
                    SET state = 'launching', lease_epoch = ${nextEpoch}, lease_expires_at = ${leaseExpiresAt}, updated_at = ${nowMs}
                    WHERE crew_id = ${crew.crewId} AND state = 'queued' AND lease_epoch = ${crew.leaseEpoch}
                    RETURNING crew_id AS "crewId"
                  `;
                  if (!reserved) continue;
                  const updatedRec: CrewRunRecord = {
                    ...crew,
                    state: "launching",
                    leaseEpoch: nextEpoch,
                    leaseExpiresAt,
                    updatedAt: nowMs,
                  };
                  setCrewCache(updatedRec);
                  activeGlobal += 1;
                  activeByProject[crew.projectId] = projectActive + 1;
                  inFlightLaunches.add(`${updatedRec.crewId}:${nextEpoch}`);
                  reservedToLaunch.push({ crew: updatedRec, leaseEpoch: nextEpoch });
                }
              }),
            );
          }),
        );

        yield* flushPendingInterrupts();
      }),
    );

      yield* Effect.forEach(
        reservedToLaunch,
        (entry) => launchReservedCrew(entry.crew, entry.leaseEpoch, nowMs).pipe(Effect.result),
        { concurrency: "unbounded" },
      );

      return yield* getSlotBudget(Date.now());
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          for (const entry of reservedToLaunch) {
            inFlightLaunches.delete(`${entry.crew.crewId}:${entry.leaseEpoch}`);
          }
        }),
      ),
    );
  });

  const mapCrewDispatchStatus = (state: CrewRunState) => {
    if (state === "pending_approval") return "pending_approval" as const;
    if (state === "queued") return "queued" as const;
    if (state === "launching") return "launching" as const;
    if (state === "failed") return "failed" as const;
    if (state === "cancelled") return "cancelled" as const;
    return "launched" as const;
  };

  const requestCrewDispatch = Effect.fnUntraced(function* (input: {
    readonly leaderId: string;
    readonly projectId: string;
    readonly title: string;
    readonly prompt: string;
    readonly itemId?: string | null;
    readonly parentThreadId?: string;
    readonly parentRunId?: string | null;
    readonly clientRequestId: string;
    readonly callerOrigin?: TriggerOrigin;
    readonly triggerOrigin?: TriggerOrigin;
    readonly bypassWhitelist?: boolean;
    readonly deferLaunch?: boolean;
    readonly skipCacheUpdate?: boolean;
  }) {
    const effectiveOrigin = input.callerOrigin ?? input.triggerOrigin ?? "desktop_user";
    if (effectiveOrigin === "auto" || effectiveOrigin === "im_inbound") {
      return yield* imError("自动巡检与 IM 入站回合不可直接派发 Crew 工单。");
    }
    const existing = yield* getCrewByClientRequestId(input.leaderId, input.clientRequestId, {
      skipCacheUpdate: input.skipCacheUpdate === true,
    });
    if (existing) {
      return {
        status: mapCrewDispatchStatus(existing.state),
        crew: existing,
      };
    }

    const leader = yield* deps.leaders.getLeader(input.leaderId);
    if (!leader || leader.status !== "active") {
      return yield* imError("目标领航员不存在或处于暂停/归档状态。");
    }
    if (!input.bypassWhitelist && !isProjectInAwarenessScope(leader, input.projectId)) {
      return yield* imError("目标文件夹不在该领航员的授权感知范围内。");
    }

    const effectiveTier = effectiveCapabilityTierForOrigin(leader.capabilityTier, effectiveOrigin);
    if (!input.bypassWhitelist && effectiveTier === "observe") {
      return yield* imError("当前领航员处于只读观察档位（observe），不允许派发 Crew 工单。");
    }

    const title = input.title.trim();
    const prompt = input.prompt.trim();
    if (!title || !prompt) {
      return yield* imError("Crew 工单标题与执行指令不能为空。");
    }

    let validatedItemId: string | null = null;
    let validatedItemVersion: number | undefined;
    if (input.itemId && input.itemId.trim()) {
      const trimmedItemId = input.itemId.trim();
      const ownedItem = yield* deps.items.getItem(trimmedItemId);
      if (!ownedItem || ownedItem.leaderId !== leader.id) {
        return yield* imError("指定的事项不存在或不属于当前领航员。");
      }
      validatedItemId = ownedItem.id;
      validatedItemVersion = ownedItem.version;
    }

    const isWhitelisted =
      input.bypassWhitelist === true ||
      ((effectiveTier === "scoped_dispatch" || effectiveTier === "full_crew") &&
        leader.dispatchProjectIds.includes(input.projectId));
    const approvalGrant: CrewApprovalGrant =
      input.bypassWhitelist === true ? "explicit" : isWhitelisted ? "whitelist" : "explicit";
    const initialState: CrewRunState = isWhitelisted ? "queued" : "pending_approval";

    const now = Date.now();
    const crewId = `crew-${randomUUID().slice(0, 10)}`;
    const threadId = `xtwork-crew-${leader.id}-${randomUUID().slice(0, 8)}`;
    const parentThreadId = input.parentThreadId ?? leader.pinnedThreadId ?? `xtwork-leader-${leader.id}`;

    let inquiryId: string | undefined;
    const insertResult = yield* sql
      .withTransaction(
        Effect.gen(function* () {
          yield* sql`
            INSERT INTO xtwork_crew_runs (
              crew_id, thread_id, leader_id, item_id, project_id, parent_thread_id, parent_run_id,
              client_request_id, title, prompt, state, approval_grant, lease_epoch, lease_expires_at,
              auto_coding_used, terminal_outcome, digest_state, digest_due_at, last_error, created_at, updated_at
            ) VALUES (
              ${crewId}, ${threadId}, ${leader.id}, ${validatedItemId}, ${input.projectId},
              ${parentThreadId}, ${input.parentRunId ?? null}, ${input.clientRequestId},
              ${title}, ${prompt}, ${initialState}, ${approvalGrant}, 0, ${null},
              0, ${null}, 'none', ${null}, ${null}, ${now}, ${now}
            )
          `;

          if (validatedItemId && validatedItemVersion !== undefined) {
            yield* deps.items.addItemLink({
              itemId: validatedItemId,
              leaderId: leader.id,
              expectedVersion: validatedItemVersion,
              linkKind: "crew",
              targetId: crewId,
              label: title,
              actorKind: "navigator",
              actorRunId: input.parentRunId ?? null,
            });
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
              threadId: parentThreadId,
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
                ...(validatedItemId ? { itemId: validatedItemId } : {}),
              },
              idempotencyKey: `crew_dispatch:${crewId}`,
              itemId: validatedItemId,
            });
            inquiryId = inquiry.id;
          }
        }),
      )
      .pipe(Effect.result);
    if (insertResult._tag === "Failure") {
      const concurrentExisting = yield* getCrewByClientRequestId(
        input.leaderId,
        input.clientRequestId,
        { skipCacheUpdate: input.skipCacheUpdate === true },
      );
      if (concurrentExisting) {
        return {
          status: mapCrewDispatchStatus(concurrentExisting.state),
          crew: concurrentExisting,
        };
      }
      return yield* insertResult.failure;
    }

    const inserted = (yield* getCrew(crewId, { skipCacheUpdate: input.skipCacheUpdate === true }))!;
    if (!isWhitelisted) {
      return {
        status: "pending_approval" as const,
        crew: inserted,
        inquiryId,
      };
    }

    if (input.deferLaunch) {
      return {
        status: "queued" as const,
        crew: inserted,
      };
    }

    yield* reconcileCrewRuns(now);
    const after = (yield* getCrew(crewId))!;
    return {
      status: mapCrewDispatchStatus(after.state),
      crew: after,
    };
  });

  const approvePendingCrew = Effect.fnUntraced(function* (input: {
    readonly crewId: string;
    readonly leaderId: string;
    readonly addProjectToWhitelist?: boolean;
    readonly deferLaunch?: boolean;
    readonly skipCacheUpdate?: boolean;
  }) {
    const crew = yield* getCrew(input.crewId);
    if (!crew || crew.leaderId !== input.leaderId) {
      return yield* imError("找不到对应的待批 Crew 工单。");
    }
    if (input.addProjectToWhitelist) {
      const leader = yield* deps.leaders.getLeader(input.leaderId);
      if (leader && !leader.dispatchProjectIds.includes(crew.projectId)) {
        yield* deps.leaders.updateLeader(
          leader.id,
          {
            dispatchProjectIds: [...leader.dispatchProjectIds, crew.projectId],
          },
          { skipCacheUpdate: input.skipCacheUpdate === true },
        );
      }
    }
    const now = Date.now();
    yield* sql`
      UPDATE xtwork_crew_runs
      SET state = 'queued', approval_grant = 'explicit', updated_at = ${now}
      WHERE crew_id = ${input.crewId} AND leader_id = ${input.leaderId} AND state = 'pending_approval'
    `;
    const queued = (yield* getCrew(input.crewId, { skipCacheUpdate: input.skipCacheUpdate === true }))!;
    if (input.deferLaunch) {
      return queued;
    }
    yield* reconcileCrewRuns(now);
    return (yield* getCrew(input.crewId, { skipCacheUpdate: input.skipCacheUpdate === true }))!;
  });

  const rejectPendingCrew = Effect.fnUntraced(function* (input: {
    readonly crewId: string;
    readonly leaderId: string;
    readonly reason?: string;
    readonly skipCacheUpdate?: boolean;
  }) {
    const now = Date.now();
    yield* sql`
      UPDATE xtwork_crew_runs
      SET state = 'cancelled',
        lease_expires_at = NULL,
        terminal_outcome = ${input.reason ?? "Owner 拒绝了派单请求"},
        digest_state = 'skipped',
        updated_at = ${now}
      WHERE crew_id = ${input.crewId} AND leader_id = ${input.leaderId} AND state = 'pending_approval'
    `;
    return yield* getCrew(input.crewId, { skipCacheUpdate: input.skipCacheUpdate === true });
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
    const prevState = crew.state;
    yield* sql`
      UPDATE xtwork_navigator_inquiries
      SET status = 'cancelled', updated_at = ${now}, decided_at = ${now}
      WHERE leader_id = ${input.leaderId} AND idempotency_key = ${`crew_dispatch:${crew.crewId}`} AND status = 'pending'
    `;
    yield* sql`
      UPDATE xtwork_crew_runs
      SET state = 'cancelled',
        lease_expires_at = NULL,
        interrupt_pending = CASE WHEN state IN ('launching', 'running') THEN 1 ELSE interrupt_pending END,
        terminal_outcome = ${input.reason ?? "已取消"},
        digest_state = 'skipped',
        updated_at = ${now}
      WHERE crew_id = ${crew.crewId} AND state IN ('pending_approval', 'queued', 'launching', 'running')
    `;
    const cancelled = (yield* getCrew(crew.crewId))!;
    if (prevState === "launching" || prevState === "running") {
      yield* flushPendingInterrupts();
    }
    yield* reconcileCrewRuns(now);
    return cancelled;
  });

  const prepareArchiveForLeader = Effect.fnUntraced(function* (leaderId: string) {
    const blockingRows = yield* sql<CrewRow>`
      SELECT crew_id AS "crewId", thread_id AS "threadId", leader_id AS "leaderId", item_id AS "itemId",
        project_id AS "projectId", parent_thread_id AS "parentThreadId", parent_run_id AS "parentRunId",
        client_request_id AS "clientRequestId", title, prompt, state, approval_grant AS "approvalGrant",
        lease_epoch AS "leaseEpoch", lease_expires_at AS "leaseExpiresAt",
        auto_coding_used AS "autoCodingUsed", terminal_outcome AS "terminalOutcome",
        digest_state AS "digestState", digest_due_at AS "digestDueAt", last_error AS "lastError",
        created_at AS "createdAt", updated_at AS "updatedAt"
      FROM xtwork_crew_runs
      WHERE leader_id = ${leaderId}
        AND (state IN ('launching', 'running', 'queued') OR interrupt_pending = 1)
      ORDER BY created_at DESC
    `;
    const blocking = blockingRows.map(rowToCrew);
    if (blocking.length > 0) {
      return {
        blocked: true as const,
        activeCrews: blocking,
        reason: `该领航员仍有 ${blocking.length} 个运行或排队中的 Crew 工单，请等待或手动取消后再归档。`,
      };
    }
    return {
      blocked: false as const,
      cancelledCrewIds: [] as readonly string[],
    };
  });

  const cleanupArchivedLeader = Effect.fnUntraced(function* (leaderId: string) {
    const now = Date.now();
    yield* sql`
      UPDATE xtwork_navigator_inquiries
      SET status = 'cancelled', updated_at = ${now}, decided_at = ${now}
      WHERE leader_id = ${leaderId} AND kind = 'crew_dispatch' AND status = 'pending'
    `;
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
    for (const row of cancelled) {
      yield* getCrew(row.crewId);
    }
    return cancelled.map((r) => r.crewId);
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

      if (!deps.orchestrator) {
        continue;
      }
      const digestKey = createHash("sha256")
        .update([...crewIds].sort().join(","))
        .digest("hex")
        .slice(0, 16);
      const commandId = CommandId.make(`crew-digest:${leaderId}:${digestKey}`);
      yield* deps.leaders
        .persistPolicyBeforeLaunch({
          commandId,
          threadId: leader.pinnedThreadId,
          context: { ...desktopContext, leaderId, triggerOrigin: "auto" },
        })
        .pipe(Effect.ignore);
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
      const dispatched = yield* deps.orchestrator
        .dispatch({
          type: "message.dispatch",
          commandId,
          threadId: ThreadId.make(leader.pinnedThreadId),
          messageId: MessageId.make(`crew-digest-msg:${leaderId}:${digestKey}`),
          text: summaryPrompt,
          attachments: [],
          modelSelection,
          createdBy: "user",
          creationSource: "server",
          dispatchMode: { type: "queue_after_active" },
        })
        .pipe(Effect.result);
      if (dispatched._tag === "Failure") {
        const nextDue = Date.now() + budget.digestDebounceMs;
        yield* sql`
          UPDATE xtwork_crew_runs
          SET digest_due_at = ${nextDue}, updated_at = ${Date.now()}
          WHERE ${sql.in("crew_id", crewIds)} AND digest_state = 'pending'
        `;
        continue;
      }

      const marked = yield* sql<{ readonly crewId: string }>`
        UPDATE xtwork_crew_runs
        SET digest_state = 'dispatched', updated_at = ${nowMs}
        WHERE ${sql.in("crew_id", crewIds)} AND digest_state = 'pending'
        RETURNING crew_id AS "crewId"
      `;
      if (marked.length > 0) {
        dispatchedCount += 1;
      }
    }
    return dispatchedCount;
  });

  const checkDelegationAllowed = Effect.fnUntraced(function* (
    threadId: string | undefined,
    runId?: string | null | undefined,
    clientRequestId?: string | null | undefined,
    dispatchKey?: string | null | undefined,
  ): Effect.fn.Return<{ readonly allowed: true } | { readonly allowed: false; readonly message: string }> {
    if (!threadId) return { allowed: true as const };
    const origin = deps.resolveTriggerOrigin?.(threadId, runId) ?? null;
    if (origin === "auto") {
      return {
        allowed: false as const,
        message: "自动汇总/巡检回合（auto）禁止发起外部编码委派。",
      };
    }
    const crewRes = yield* getCrewByThreadId(threadId).pipe(Effect.result);
    if (crewRes._tag === "Failure") {
      return {
        allowed: false as const,
        message: "无法读取 Crew 委派额度状态，已安全拒绝执行。",
      };
    }
    const crew = crewRes.success;
    if (!crew) {
      if (threadId.startsWith("xtwork-crew-")) {
        return {
          allowed: false as const,
          message: "未找到对应的活跃 Crew 工单，已安全拒绝编码委派。",
        };
      }
      return { allowed: true as const };
    }
    if (crew.state !== "launching" && crew.state !== "running") {
      return {
        allowed: false as const,
        message: "Crew 工单已结束或已取消，禁止继续发起编码委派。",
      };
    }
    const crewLeader = yield* deps.leaders.getLeader(crew.leaderId).pipe(
      Effect.orElseSucceed(() => undefined),
    );
    if (!crewLeader || crewLeader.status !== "active") {
      return {
        allowed: false as const,
        message: "Crew 所属领航员未激活或已归档，禁止发起编码委派。",
      };
    }
    const cleanClientReqId =
      typeof clientRequestId === "string" && clientRequestId.trim() ? clientRequestId.trim() : undefined;
    const cleanDispatchKey =
      typeof dispatchKey === "string" && dispatchKey.trim()
        ? dispatchKey.trim()
        : cleanClientReqId
          ? `client:${cleanClientReqId}`
          : "";
    if (cleanClientReqId) {
      const existingDelRes = yield* sql<{
        readonly clientRequestId: string;
        readonly dispatchFingerprint: string;
      }>`
        SELECT client_request_id AS "clientRequestId", dispatch_fingerprint AS "dispatchFingerprint"
        FROM xtwork_crew_delegations
        WHERE crew_id = ${crew.crewId} AND client_request_id = ${cleanClientReqId}
        LIMIT 1
      `.pipe(Effect.result);
      if (existingDelRes._tag === "Failure") {
        return {
          allowed: false as const,
          message: "无法校对幂等委派记录，已安全拒绝执行。",
        };
      }
      if (existingDelRes.success.length > 0) {
        const existingFingerprint = existingDelRes.success[0]!.dispatchFingerprint;
        if (cleanDispatchKey && existingFingerprint === cleanDispatchKey) {
          return { allowed: true as const };
        }
        return {
          allowed: false as const,
          message: "相同的 clientRequestId 不能用于不同的委派目标或会话。",
        };
      }
    }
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
    clientRequestId?: string | null | undefined,
    dispatchKey?: string | null | undefined,
  ): Effect.Effect<A, E, R> => {
    if (!threadId) return effect;
    const deniedFailure = (message: string) =>
      Effect.fail(onDenied ? onDenied(message) : (imError(message) as unknown as E));
    return Effect.gen(function* () {
      const cleanClientReqId =
        typeof clientRequestId === "string" && clientRequestId.trim() ? clientRequestId.trim() : undefined;
      const cleanDispatchKey =
        typeof dispatchKey === "string" && dispatchKey.trim()
          ? dispatchKey.trim()
          : cleanClientReqId
            ? `client:${cleanClientReqId}`
            : "";
      const gate = yield* checkDelegationAllowed(threadId, runId, cleanClientReqId, cleanDispatchKey);
      if (!gate.allowed) {
        return yield* deniedFailure(gate.message);
      }
      const crewRes = yield* getCrewByThreadId(threadId).pipe(Effect.result);
      if (crewRes._tag === "Failure") {
        return yield* deniedFailure("无法读取 Crew 委派状态，已拒绝执行。");
      }
      const crew = crewRes.success;
      if (!crew) {
        if (threadId.startsWith("xtwork-crew-")) {
          return yield* deniedFailure("未找到对应的活跃 Crew 工单，已安全拒绝编码委派。");
        }
        return yield* effect;
      }
      if (crew.state !== "launching" && crew.state !== "running") {
        return yield* deniedFailure("Crew 工单已结束或已取消，禁止继续发起编码委派。");
      }
      const crewLeader = yield* deps.leaders.getLeader(crew.leaderId).pipe(
        Effect.orElseSucceed(() => undefined),
      );
      if (!crewLeader || crewLeader.status !== "active") {
        return yield* deniedFailure("Crew 所属领航员未激活或已归档，禁止发起编码委派。");
      }
      const executeCrewDelegation = Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const now = Date.now();
          const reserveRes = yield* sql
          .withTransaction(
            Effect.gen(function* () {
              const [leaderRow] = yield* sql<{ readonly status: string }>`
                SELECT status FROM xtwork_leaders WHERE id = ${crew.leaderId} LIMIT 1
              `;
              if (!leaderRow || leaderRow.status !== "active") {
                return {
                  reserved: false as const,
                  reusedIdempotent: false as const,
                  fingerprintMismatch: false as const,
                  inactiveCrew: false as const,
                  inactiveLeader: true as const,
                };
              }
              const latestCrewRows = yield* sql<{ readonly state: string }>`
                SELECT state FROM xtwork_crew_runs WHERE crew_id = ${crew.crewId} LIMIT 1
              `;
              const latestState = latestCrewRows[0]?.state;
              if (latestState !== "launching" && latestState !== "running") {
                return {
                  reserved: false as const,
                  reusedIdempotent: false as const,
                  fingerprintMismatch: false as const,
                  inactiveCrew: true as const,
                  inactiveLeader: false as const,
                };
              }
              if (cleanClientReqId) {
                const existingDel = yield* sql<{
                  readonly clientRequestId: string;
                  readonly dispatchFingerprint: string;
                }>`
                  SELECT client_request_id AS "clientRequestId", dispatch_fingerprint AS "dispatchFingerprint"
                  FROM xtwork_crew_delegations
                  WHERE crew_id = ${crew.crewId} AND client_request_id = ${cleanClientReqId}
                  LIMIT 1
                `;
                if (existingDel.length > 0) {
                  if (cleanDispatchKey && existingDel[0]!.dispatchFingerprint === cleanDispatchKey) {
                    return {
                      reserved: true as const,
                      reusedIdempotent: true as const,
                      fingerprintMismatch: false as const,
                      inactiveCrew: false as const,
                      inactiveLeader: false as const,
                    };
                  }
                  return {
                    reserved: false as const,
                    reusedIdempotent: false as const,
                    fingerprintMismatch: true as const,
                    inactiveCrew: false as const,
                    inactiveLeader: false as const,
                  };
                }
              }
              const reservedRows = yield* sql<{ readonly crewId: string }>`
                UPDATE xtwork_crew_runs
                SET auto_coding_used = auto_coding_used + 1, updated_at = ${now}
                WHERE crew_id = ${crew.crewId}
                  AND state IN ('launching', 'running')
                  AND auto_coding_used < ${budget.maxAutoDelegationsPerCrew}
                RETURNING crew_id AS "crewId"
              `;
              if (reservedRows.length === 0) {
                return {
                  reserved: false as const,
                  reusedIdempotent: false as const,
                  fingerprintMismatch: false as const,
                  inactiveCrew: false as const,
                  inactiveLeader: false as const,
                };
              }
              if (cleanClientReqId) {
                yield* sql`
                  INSERT INTO xtwork_crew_delegations (crew_id, client_request_id, dispatch_fingerprint, dispatched, created_at)
                  VALUES (${crew.crewId}, ${cleanClientReqId}, ${cleanDispatchKey}, 0, ${now})
                `;
              }
              return {
                reserved: true as const,
                reusedIdempotent: false as const,
                fingerprintMismatch: false as const,
                inactiveCrew: false as const,
                inactiveLeader: false as const,
              };
            }),
          )
          .pipe(Effect.result);
        if (reserveRes._tag === "Failure") {
          return yield* deniedFailure("预占 Crew 编码委派名额失败，已拒绝执行。");
        }
        if (reserveRes.success.inactiveLeader) {
          return yield* deniedFailure("Crew 所属领航员未激活或已归档，禁止发起编码委派。");
        }
        if (reserveRes.success.inactiveCrew) {
          return yield* deniedFailure("Crew 工单已结束或已取消，禁止继续发起编码委派。");
        }
        if (reserveRes.success.fingerprintMismatch) {
          return yield* deniedFailure("相同的 clientRequestId 不能用于不同的委派目标或会话。");
        }
        if (!reserveRes.success.reserved) {
          return yield* deniedFailure(
            `每个 Crew 工单最多自动委派 ${budget.maxAutoDelegationsPerCrew} 次外部编码任务。`,
          );
        }
        const reusedIdempotent = reserveRes.success.reusedIdempotent;
        const tracker = RemoteLaunchDispatchTracker.make();
        const releaseReservation = Effect.uninterruptible(
          sql
            .withTransaction(
              Effect.gen(function* () {
                if (cleanClientReqId) {
                  const deletedRows = yield* sql<{ readonly clientRequestId: string }>`
                    DELETE FROM xtwork_crew_delegations
                    WHERE crew_id = ${crew.crewId} AND client_request_id = ${cleanClientReqId} AND dispatched = 0
                    RETURNING client_request_id AS "clientRequestId"
                  `;
                  if (deletedRows.length > 0) {
                    yield* sql`
                      UPDATE xtwork_crew_runs
                      SET auto_coding_used = CASE WHEN auto_coding_used > 0 THEN auto_coding_used - 1 ELSE 0 END,
                        updated_at = ${Date.now()}
                      WHERE crew_id = ${crew.crewId}
                    `;
                  }
                } else {
                  yield* sql`
                    UPDATE xtwork_crew_runs
                    SET auto_coding_used = CASE WHEN auto_coding_used > 0 THEN auto_coding_used - 1 ELSE 0 END,
                      updated_at = ${Date.now()}
                    WHERE crew_id = ${crew.crewId}
                  `;
                }
              }),
            )
            .pipe(Effect.ignore),
        );
        return yield* restore(effect).pipe(
          Effect.provideService(RemoteLaunchDispatchTracker, tracker),
          Effect.tap(() =>
            cleanClientReqId
              ? Effect.uninterruptible(
                  sql`
                    UPDATE xtwork_crew_delegations
                    SET dispatched = 1
                    WHERE crew_id = ${crew.crewId} AND client_request_id = ${cleanClientReqId}
                  `.pipe(Effect.ignore),
                )
              : Effect.void,
          ),
          Effect.onExit((exit) => {
            if (Exit.isSuccess(exit)) {
              return Effect.void;
            }
            return Effect.gen(function* () {
              if (tracker.wasDispatched()) {
                if (cleanClientReqId) {
                  yield* Effect.uninterruptible(
                    sql`
                      UPDATE xtwork_crew_delegations
                      SET dispatched = 1
                      WHERE crew_id = ${crew.crewId} AND client_request_id = ${cleanClientReqId}
                    `.pipe(Effect.ignore),
                  );
                }
              } else if (!reusedIdempotent) {
                yield* releaseReservation;
              }
              if (!Cause.hasInterruptsOnly(exit.cause)) {
                yield* Effect.uninterruptible(
                  deps.inquiries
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
                    .pipe(Effect.ignore),
                );
              }
            });
          }),
        );
      }));
      if (cleanClientReqId) {
        return yield* getDelegationKeyLock(`${crew.crewId}:${cleanClientReqId}`).withPermit(
          executeCrewDelegation,
        );
      }
      return yield* executeCrewDelegation;
    });
  };

  return {
    budget,
    getCrew,
    getCrewById: getCrew,
    refreshCrewCache,
    getCrewByThreadId,
    getCrewByThreadIdSync,
    listCrews,
    getSlotBudget,
    reconcileCrewRuns,
    requestCrewDispatch,
    approvePendingCrew,
    rejectPendingCrew,
    cancelCrew,
    prepareArchiveForLeader,
    cleanupArchivedLeader,
    flushPendingDigests,
    checkDelegationAllowed,
    withAutoDelegation,
  };
});

export type CrewScheduler = Effect.Success<ReturnType<typeof makeCrewScheduler>>;
