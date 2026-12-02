// @effect-diagnostics nodeBuiltinImport:off globalTimers:off globalDate:off globalDateInEffect:off globalJsonInEffect:off effectTryWithoutCatch:off globalErrorInEffectCatch:off globalErrorInEffectFailure:off effectFnOpportunity:off deterministicKeys:off matchBooleanToIsSuccess:off
import { CommandId, MessageId, ProjectId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { randomUUID } from "node:crypto";
import type { OrchestratorV2 } from "../orchestration-v2/Orchestrator.ts";
import type { ProjectStoreV2 } from "../orchestration-v2/ProjectStore.ts";
import type { AgentAwarenessThread, ProjectionStoreV2 } from "../orchestration-v2/ProjectionStore.ts";
import type { ManagedProjectFolders } from "../project/ManagedProjectFolders.ts";
import type { ServerSettingsService } from "../serverSettings.ts";
import type { CrewScheduler, ExternalSlotUsage } from "./XtworkCrewScheduler.ts";
import { isRecord } from "./XtworkImBridgeHost.ts";
import {
  desktopContext,
  hashArgs,
  imError,
  isLeaderDesktopThread,
  type CapabilityTier,
  type NavigatorPluginToolPolicy,
  type TriggerOrigin,
} from "./XtworkImSecurity.ts";
import {
  registerLaunchCommitGuard,
  unregisterLaunchCommitGuard,
} from "./XtworkImService.ts";
import type { LeaderRecord, LeaderStore } from "./XtworkLeaderStore.ts";
import type { NavigatorInquiriesStore, NavigatorInquiryRecord } from "./XtworkNavigatorInquiries.ts";
import type { NavigatorItemsStore } from "./XtworkNavigatorItems.ts";
import { resolveDefaultXiaotongModelSelection } from "./XtworkNavigatorScope.ts";
import {
  ACTIVE_ORCHESTRATOR_RUN_STATUSES,
  ACTIVE_SNAPSHOT_PHASES,
  cancelOrInterruptOrchestratorRun,
  deriveThreadLivePhase,
  getOrCreateSharedSlotArbiter,
  isSnapshotThreadActive,
  isThreadNotFoundError,
  mapTerminalOrchestratorRunStatus,
  type SlotArbiter,
} from "./XtworkSlotArbiter.ts";

export type SquadTopology = "hub_only" | "bounded_handoff";
export type SquadStatus = "active" | "archived";
export type SquadMemberStatus = "active" | "stopped";
export type SquadHandoffAction = "consult" | "review" | "dispatch";
export type SquadHandoffState =
  | "pending_approval"
  | "queued"
  | "launching"
  | "running"
  | "completed"
  | "failed"
  | "cancelled"
  | "rejected";

export const SQUAD_HARD_MAX_HOPS = 1;
export const SQUAD_LAUNCH_LEASE_TTL_MS = 30_000;

export interface SquadMemberRecord {
  readonly squadId: string;
  readonly leaderId: string;
  readonly roleLabel: string;
  readonly status: SquadMemberStatus;
  readonly stoppedThroughSequence: number;
  readonly frozenItems: readonly string[];
  readonly joinedAt: number;
  readonly updatedAt: number;
}

export interface SquadHandoffRecord {
  readonly handoffId: string;
  readonly squadId: string;
  readonly squadSequence: number;
  readonly fromLeaderId: string;
  readonly toLeaderId: string;
  readonly parentHandoffId: string | null;
  readonly hopCount: number;
  readonly itemId: string | null;
  readonly projectId: string | null;
  readonly effectiveProjectId: string | null;
  readonly title: string;
  readonly message: string;
  readonly requestedAction: SquadHandoffAction;
  readonly escalationReasons: readonly string[];
  readonly inquiryId: string | null;
  readonly approvalGrant: string;
  readonly approvedScopeHash: string | null;
  readonly state: SquadHandoffState;
  readonly targetThreadId: string | null;
  readonly targetRunId: string | null;
  readonly leaseEpoch: number;
  readonly leaseExpiresAt: number | null;
  readonly outcome: string | null;
  readonly lastError: string | null;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface SquadRecord {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly topology: SquadTopology;
  readonly hubLeaderId: string;
  readonly maxHops: number;
  readonly sequence: number;
  readonly frozenItems: readonly string[];
  readonly status: SquadStatus;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly members: readonly SquadMemberRecord[];
  readonly handoffs: readonly SquadHandoffRecord[];
}

export interface SquadHandoffEscalationResult {
  readonly requiresApproval: boolean;
  readonly reasons: readonly string[];
}

export type SquadHandoffRequestOutcome =
  | {
      readonly status: "pending_approval";
      readonly handoff: SquadHandoffRecord;
      readonly inquiry: NavigatorInquiryRecord;
      readonly escalationReasons: readonly string[];
    }
  | {
      readonly status: "queued" | "launching" | "launched" | "cancelled" | "failed";
      readonly handoff: SquadHandoffRecord;
      readonly escalationReasons: readonly string[];
    };

type SquadRow = {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly topology: string;
  readonly hubLeaderId: string;
  readonly maxHops: number;
  readonly sequence: number;
  readonly frozenItemsJson: string;
  readonly status: string;
  readonly createdAt: number;
  readonly updatedAt: number;
};

type SquadMemberRow = {
  readonly squadId: string;
  readonly leaderId: string;
  readonly roleLabel: string;
  readonly status: string;
  readonly stoppedThroughSequence: number;
  readonly frozenItemsJson: string;
  readonly joinedAt: number;
  readonly updatedAt: number;
};

type SquadHandoffRow = {
  readonly handoffId: string;
  readonly squadId: string;
  readonly squadSequence: number;
  readonly fromLeaderId: string;
  readonly toLeaderId: string;
  readonly parentHandoffId: string | null;
  readonly hopCount: number;
  readonly itemId: string | null;
  readonly projectId: string | null;
  readonly effectiveProjectId?: string | null;
  readonly title: string;
  readonly message: string;
  readonly requestedAction: string;
  readonly escalationReasonsJson: string;
  readonly inquiryId: string | null;
  readonly approvalGrant: string;
  readonly approvedScopeHash?: string | null;
  readonly state: string;
  readonly targetThreadId: string | null;
  readonly targetRunId: string | null;
  readonly leaseEpoch: number;
  readonly leaseExpiresAt: number | null;
  readonly outcome: string | null;
  readonly lastError: string | null;
  readonly createdAt: number;
  readonly updatedAt: number;
};

function tierRank(tier: CapabilityTier): number {
  switch (tier) {
    case "observe":
      return 0;
    case "propose":
      return 1;
    case "scoped_dispatch":
      return 2;
    case "full_crew":
      return 3;
  }
}

export function sanitizeSquadTopology(raw: unknown): SquadTopology | null {
  if (raw === "hub_only" || raw === "bounded_handoff") return raw;
  return null;
}

export function sanitizeSquadHandoffAction(raw: unknown): SquadHandoffAction {
  if (raw === "consult" || raw === "review" || raw === "dispatch") return raw;
  return "consult";
}

function parseStringArrayJson(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return [...new Set(parsed.filter((item): item is string => typeof item === "string" && item.trim().length > 0))];
  } catch {
    return [];
  }
}

function rowToMember(row: SquadMemberRow): SquadMemberRecord {
  return {
    squadId: row.squadId,
    leaderId: row.leaderId,
    roleLabel: row.roleLabel,
    status: row.status === "stopped" ? "stopped" : "active",
    stoppedThroughSequence: Number(row.stoppedThroughSequence ?? 0),
    frozenItems: parseStringArrayJson(row.frozenItemsJson),
    joinedAt: Number(row.joinedAt),
    updatedAt: Number(row.updatedAt),
  };
}

function rowToHandoff(row: SquadHandoffRow): SquadHandoffRecord {
  const validStates: ReadonlySet<SquadHandoffState> = new Set([
    "pending_approval",
    "queued",
    "launching",
    "running",
    "completed",
    "failed",
    "cancelled",
    "rejected",
  ]);
  const state = validStates.has(row.state as SquadHandoffState)
    ? (row.state as SquadHandoffState)
    : "failed";
  return {
    handoffId: row.handoffId,
    squadId: row.squadId,
    squadSequence: Number(row.squadSequence),
    fromLeaderId: row.fromLeaderId,
    toLeaderId: row.toLeaderId,
    parentHandoffId: row.parentHandoffId ?? null,
    hopCount: Number(row.hopCount ?? 1),
    itemId: row.itemId ?? null,
    projectId: row.projectId ?? null,
    effectiveProjectId: row.effectiveProjectId ?? null,
    title: row.title,
    message: row.message,
    requestedAction: sanitizeSquadHandoffAction(row.requestedAction),
    escalationReasons: parseStringArrayJson(row.escalationReasonsJson),
    inquiryId: row.inquiryId ?? null,
    approvalGrant: row.approvalGrant || "none",
    approvedScopeHash: row.approvedScopeHash ?? null,
    state,
    targetThreadId: row.targetThreadId ?? null,
    targetRunId: row.targetRunId ?? null,
    leaseEpoch: Number(row.leaseEpoch ?? 0),
    leaseExpiresAt: row.leaseExpiresAt === null || row.leaseExpiresAt === undefined ? null : Number(row.leaseExpiresAt),
    outcome: row.outcome ?? null,
    lastError: row.lastError ?? null,
    createdAt: Number(row.createdAt),
    updatedAt: Number(row.updatedAt),
  };
}

function leaderScopeAllowsProject(leader: LeaderRecord, projectId: string): boolean {
  if (leader.awarenessScope.kind === "all_local") return true;
  if (leader.awarenessScope.kind === "projects") {
    return leader.awarenessScope.projectIds.includes(projectId);
  }
  return false;
}

function pluginToolPatternCovered(targetTool: string, senderTools: readonly string[]): boolean {
  if (senderTools.includes(targetTool)) return true;
  if (targetTool.endsWith("__*")) return false;
  const idx = targetTool.indexOf("__");
  if (idx <= 0) return false;
  const wildcard = `${targetTool.slice(0, idx)}__*`;
  return senderTools.includes(wildcard);
}

function isPluginToolPolicySubset(
  sender: NavigatorPluginToolPolicy,
  target: NavigatorPluginToolPolicy,
): boolean {
  if (target.mode === "none") return true;
  if (sender.mode === "inherit") return true;
  if (sender.mode === "none") return false;
  if (target.mode === "inherit") return false;
  return target.tools.every((tool) => pluginToolPatternCovered(tool, sender.tools));
}

function evaluateHandoffScopeValidity(input: {
  readonly topology: SquadTopology;
  readonly handoff: SquadHandoffRecord;
  readonly fromLeader: LeaderRecord;
  readonly toLeader: LeaderRecord;
}): { readonly valid: boolean; readonly cancelReason: string | null } {
  const currentEscalation = evaluateSquadHandoffEscalation({
    fromLeader: input.fromLeader,
    toLeader: input.toLeader,
    projectId: input.handoff.projectId,
    requestedAction: input.handoff.requestedAction,
  });
  const expectedHash = computeHandoffScopeHash({
    topology: input.topology,
    fromLeader: input.fromLeader,
    toLeader: input.toLeader,
    requestedAction: input.handoff.requestedAction,
    projectId: input.handoff.projectId,
  });
  const hashMatches =
    input.handoff.approvalGrant === "owner_once"
      ? input.handoff.approvedScopeHash !== null && input.handoff.approvedScopeHash === expectedHash
      : input.handoff.approvedScopeHash === null || input.handoff.approvedScopeHash === expectedHash;
  const escalationStillValid =
    hashMatches &&
    (input.handoff.approvalGrant === "owner_once"
      ? !currentEscalation.reasons.some((reason) => !input.handoff.escalationReasons.includes(reason))
      : !currentEscalation.requiresApproval);
  return {
    valid: escalationStillValid,
    cancelReason: escalationStillValid ? null : "成员权限或跨权条件已收紧，未批准排队交接已取消",
  };
}

export function evaluateSquadHandoffEscalation(input: {
  readonly fromLeader: LeaderRecord;
  readonly toLeader: LeaderRecord;
  readonly projectId?: string | null;
  readonly requestedAction: SquadHandoffAction;
}): SquadHandoffEscalationResult {
  const reasons: string[] = [];
  const { fromLeader, toLeader, projectId, requestedAction } = input;

  if (tierRank(toLeader.capabilityTier) > tierRank(fromLeader.capabilityTier)) {
    reasons.push("capability_tier_upgrade");
  }

  if (toLeader.awarenessScope.kind === "all_local" && fromLeader.awarenessScope.kind !== "all_local") {
    reasons.push("broader_awareness_scope");
  } else if (toLeader.awarenessScope.kind === "projects") {
    const hasUnsharedProject = toLeader.awarenessScope.projectIds.some(
      (projId) => !leaderScopeAllowsProject(fromLeader, projId),
    );
    if (hasUnsharedProject) {
      reasons.push("cross_project_awareness_gap");
    }
  }

  if (toLeader.dispatchProjectIds.some((projId) => !fromLeader.dispatchProjectIds.includes(projId))) {
    reasons.push("cross_project_dispatch_gap");
  }

  const trimmedProjectId = projectId?.trim();
  if (trimmedProjectId) {
    if (!leaderScopeAllowsProject(fromLeader, trimmedProjectId)) {
      reasons.push("project_outside_sender_awareness");
    }
    if (requestedAction === "dispatch" && !fromLeader.dispatchProjectIds.includes(trimmedProjectId)) {
      reasons.push("project_outside_sender_dispatch");
    }
    if (!leaderScopeAllowsProject(toLeader, trimmedProjectId)) {
      reasons.push("project_outside_target_awareness");
    }
    if (requestedAction === "dispatch" && !toLeader.dispatchProjectIds.includes(trimmedProjectId)) {
      reasons.push("project_outside_target_dispatch");
    }
  }

  if (!isPluginToolPolicySubset(fromLeader.pluginToolPolicy, toLeader.pluginToolPolicy)) {
    reasons.push("cross_plugin_tool");
  }

  const deduped = [...new Set(reasons)];
  return {
    requiresApproval: deduped.length > 0,
    reasons: deduped,
  };
}

function computeHandoffScopeHash(input: {
  readonly topology: SquadTopology;
  readonly fromLeader: LeaderRecord;
  readonly toLeader: LeaderRecord;
  readonly requestedAction: SquadHandoffAction;
  readonly projectId: string | null;
}): string {
  return hashArgs({
    topology: input.topology,
    fromTier: input.fromLeader.capabilityTier,
    fromAwareness: input.fromLeader.awarenessScope,
    fromDispatchProjects: [...input.fromLeader.dispatchProjectIds].sort(),
    fromPluginPolicy: input.fromLeader.pluginToolPolicy,
    toTier: input.toLeader.capabilityTier,
    toAwareness: input.toLeader.awarenessScope,
    toDispatchProjects: [...input.toLeader.dispatchProjectIds].sort(),
    toPluginPolicy: input.toLeader.pluginToolPolicy,
    requestedAction: input.requestedAction,
    projectId: input.projectId,
  });
}

function codedError(code: string, message: string) {
  const err = new Error(message);
  Object.assign(err, { code });
  return imError(err);
}

export const makeSquadStore = Effect.fnUntraced(function* (deps: {
  readonly leaders: LeaderStore;
  readonly items: NavigatorItemsStore;
  readonly inquiries: NavigatorInquiriesStore;
  readonly crewScheduler: CrewScheduler;
  readonly slotArbiter?: SlotArbiter;
  readonly projection?: ProjectionStoreV2["Service"];
  readonly projectStore?: ProjectStoreV2["Service"];
  readonly orchestrator?: OrchestratorV2["Service"];
  readonly projects?: ManagedProjectFolders["Service"];
  readonly settings?: ServerSettingsService["Service"];
}) {
  const sql = yield* SqlClient.SqlClient;
  const slotArbiter = deps.slotArbiter ?? (yield* getOrCreateSharedSlotArbiter());

  yield* sql`CREATE TABLE IF NOT EXISTS xtwork_squads (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    topology TEXT NOT NULL DEFAULT 'hub_only',
    hub_leader_id TEXT NOT NULL,
    max_hops INTEGER NOT NULL DEFAULT 1,
    sequence INTEGER NOT NULL DEFAULT 0,
    frozen_items_json TEXT NOT NULL DEFAULT '[]',
    status TEXT NOT NULL DEFAULT 'active',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`;
  yield* sql`CREATE TABLE IF NOT EXISTS xtwork_squad_members (
    squad_id TEXT NOT NULL,
    leader_id TEXT NOT NULL,
    role_label TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'active',
    stopped_through_sequence INTEGER NOT NULL DEFAULT 0,
    frozen_items_json TEXT NOT NULL DEFAULT '[]',
    joined_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (squad_id, leader_id)
  )`;
  yield* sql`CREATE TABLE IF NOT EXISTS xtwork_squad_handoffs (
    handoff_id TEXT PRIMARY KEY,
    squad_id TEXT NOT NULL,
    squad_sequence INTEGER NOT NULL,
    from_leader_id TEXT NOT NULL,
    to_leader_id TEXT NOT NULL,
    parent_handoff_id TEXT,
    hop_count INTEGER NOT NULL DEFAULT 1,
    item_id TEXT,
    project_id TEXT,
    effective_project_id TEXT,
    title TEXT NOT NULL,
    message TEXT NOT NULL,
    requested_action TEXT NOT NULL DEFAULT 'consult',
    escalation_reasons_json TEXT NOT NULL DEFAULT '[]',
    inquiry_id TEXT,
    approval_grant TEXT NOT NULL DEFAULT 'none',
    approved_scope_hash TEXT,
    state TEXT NOT NULL,
    target_thread_id TEXT,
    target_run_id TEXT,
    interrupt_pending INTEGER NOT NULL DEFAULT 0,
    interrupt_thread_id TEXT,
    lease_epoch INTEGER NOT NULL DEFAULT 0,
    lease_expires_at INTEGER,
    outcome TEXT,
    last_error TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`;
  const handoffCols = yield* sql<{ readonly name: string }>`PRAGMA table_info(xtwork_squad_handoffs)`;
  if (!handoffCols.some((c) => c.name === "project_id")) {
    yield* sql`ALTER TABLE xtwork_squad_handoffs ADD COLUMN project_id TEXT`;
  }
  if (!handoffCols.some((c) => c.name === "effective_project_id")) {
    yield* sql`ALTER TABLE xtwork_squad_handoffs ADD COLUMN effective_project_id TEXT`;
  }
  if (!handoffCols.some((c) => c.name === "approved_scope_hash")) {
    yield* sql`ALTER TABLE xtwork_squad_handoffs ADD COLUMN approved_scope_hash TEXT`;
  }
  if (!handoffCols.some((c) => c.name === "interrupt_pending")) {
    yield* sql`ALTER TABLE xtwork_squad_handoffs ADD COLUMN interrupt_pending INTEGER NOT NULL DEFAULT 0`;
  }
  if (!handoffCols.some((c) => c.name === "interrupt_thread_id")) {
    yield* sql`ALTER TABLE xtwork_squad_handoffs ADD COLUMN interrupt_thread_id TEXT`;
  }
  yield* sql`CREATE INDEX IF NOT EXISTS idx_xtwork_squad_handoffs_seq
    ON xtwork_squad_handoffs(squad_id, squad_sequence DESC)`;
  yield* sql`CREATE INDEX IF NOT EXISTS idx_xtwork_squad_handoffs_state
    ON xtwork_squad_handoffs(state, created_at ASC)`;
  yield* sql`CREATE INDEX IF NOT EXISTS idx_xtwork_squad_handoffs_target
    ON xtwork_squad_handoffs(to_leader_id, state)`;

  const loadSquadRow = (squadId: string) =>
    sql<SquadRow>`
      SELECT id, name, description, topology, hub_leader_id AS "hubLeaderId",
        max_hops AS "maxHops", sequence, frozen_items_json AS "frozenItemsJson",
        status, created_at AS "createdAt", updated_at AS "updatedAt"
      FROM xtwork_squads WHERE id = ${squadId} LIMIT 1
    `.pipe(Effect.map(([row]) => row));

  const loadMembers = (squadId: string) =>
    sql<SquadMemberRow>`
      SELECT squad_id AS "squadId", leader_id AS "leaderId", role_label AS "roleLabel",
        status, stopped_through_sequence AS "stoppedThroughSequence",
        frozen_items_json AS "frozenItemsJson", joined_at AS "joinedAt", updated_at AS "updatedAt"
      FROM xtwork_squad_members
      WHERE squad_id = ${squadId}
      ORDER BY joined_at ASC
    `.pipe(Effect.map((rows) => rows.map(rowToMember)));

  const loadHandoffs = (squadId: string, limit = 50) =>
    sql<SquadHandoffRow>`
      SELECT handoff_id AS "handoffId", squad_id AS "squadId", squad_sequence AS "squadSequence",
        from_leader_id AS "fromLeaderId", to_leader_id AS "toLeaderId",
        parent_handoff_id AS "parentHandoffId", hop_count AS "hopCount",
        item_id AS "itemId", project_id AS "projectId", effective_project_id AS "effectiveProjectId",
        title, message, requested_action AS "requestedAction",
        escalation_reasons_json AS "escalationReasonsJson", inquiry_id AS "inquiryId",
        approval_grant AS "approvalGrant", approved_scope_hash AS "approvedScopeHash",
        state, target_thread_id AS "targetThreadId", target_run_id AS "targetRunId",
        lease_epoch AS "leaseEpoch", lease_expires_at AS "leaseExpiresAt",
        outcome, last_error AS "lastError", created_at AS "createdAt", updated_at AS "updatedAt"
      FROM xtwork_squad_handoffs
      WHERE squad_id = ${squadId}
      ORDER BY squad_sequence DESC, created_at DESC
      LIMIT ${limit}
    `.pipe(Effect.map((rows) => rows.map(rowToHandoff)));

  const getHandoff = (handoffId: string) =>
    sql<SquadHandoffRow>`
      SELECT handoff_id AS "handoffId", squad_id AS "squadId", squad_sequence AS "squadSequence",
        from_leader_id AS "fromLeaderId", to_leader_id AS "toLeaderId",
        parent_handoff_id AS "parentHandoffId", hop_count AS "hopCount",
        item_id AS "itemId", project_id AS "projectId", effective_project_id AS "effectiveProjectId",
        title, message, requested_action AS "requestedAction",
        escalation_reasons_json AS "escalationReasonsJson", inquiry_id AS "inquiryId",
        approval_grant AS "approvalGrant", approved_scope_hash AS "approvedScopeHash",
        state, target_thread_id AS "targetThreadId", target_run_id AS "targetRunId",
        lease_epoch AS "leaseEpoch", lease_expires_at AS "leaseExpiresAt",
        outcome, last_error AS "lastError", created_at AS "createdAt", updated_at AS "updatedAt"
      FROM xtwork_squad_handoffs WHERE handoff_id = ${handoffId} LIMIT 1
    `.pipe(Effect.map(([row]) => (row ? rowToHandoff(row) : undefined)));

  const inFlightHandoffLaunches = new Set<string>();

  const flushPendingInterrupts = Effect.fnUntraced(function* () {
    if (!deps.orchestrator) return;
    const pendingRows = yield* sql<{
      readonly handoffId: string;
      readonly threadId: string | null;
      readonly targetRunId: string | null;
      readonly outcome: string | null;
      readonly lastError: string | null;
    }>`
      SELECT handoff_id AS "handoffId",
        COALESCE(target_thread_id, interrupt_thread_id) AS "threadId",
        target_run_id AS "targetRunId",
        outcome,
        last_error AS "lastError"
      FROM xtwork_squad_handoffs
      WHERE interrupt_pending = 1
    `;
    for (const row of pendingRows) {
      let resolvedThreadId = row.threadId;
      let resolvedRunId = row.targetRunId;
      if (!resolvedThreadId || !resolvedRunId) {
        let recoveredPolicy: { readonly threadId: string | null; readonly runId: string | null } | undefined;
        if (resolvedRunId) {
          const [byRun] = yield* sql<{ readonly threadId: string | null; readonly runId: string | null }>`
            SELECT thread_id AS "threadId", run_id AS "runId"
            FROM xtwork_run_policies
            WHERE run_id = ${resolvedRunId}
            LIMIT 1
          `;
          recoveredPolicy = byRun;
        }
        if (!recoveredPolicy) {
          const cmdPrefix = `squad-handoff:${row.handoffId}:%`;
          const [byCmd] = yield* sql<{ readonly threadId: string | null; readonly runId: string | null }>`
            SELECT thread_id AS "threadId", run_id AS "runId"
            FROM xtwork_run_policies
            WHERE command_id LIKE ${cmdPrefix}
            ORDER BY (run_id IS NOT NULL) DESC, created_at DESC
            LIMIT 1
          `;
          recoveredPolicy = byCmd;
        }
        if (recoveredPolicy?.threadId && !resolvedThreadId) {
          resolvedThreadId = recoveredPolicy.threadId;
        }
        if (recoveredPolicy?.runId && !resolvedRunId) {
          resolvedRunId = recoveredPolicy.runId;
        }
        if ((resolvedThreadId && !row.threadId) || (resolvedRunId && !row.targetRunId)) {
          yield* sql`
            UPDATE xtwork_squad_handoffs
            SET interrupt_thread_id = COALESCE(interrupt_thread_id, ${resolvedThreadId}),
              target_thread_id = CASE WHEN ${resolvedRunId ? 1 : 0} = 1 OR state = 'running' THEN COALESCE(target_thread_id, ${resolvedThreadId}) ELSE target_thread_id END,
              target_run_id = COALESCE(target_run_id, ${resolvedRunId})
            WHERE handoff_id = ${row.handoffId}
          `.pipe(Effect.ignore);
        }
      }
      if (!resolvedThreadId) {
        continue;
      }
      const recordsRes = yield* deps.orchestrator
        .getThreadRecords(ThreadId.make(resolvedThreadId), ["runs"])
        .pipe(Effect.result);
      if (recordsRes._tag === "Failure") {
        if (isThreadNotFoundError(recordsRes.failure)) {
          yield* sql`
            UPDATE xtwork_squad_handoffs
            SET interrupt_pending = 0, interrupt_thread_id = NULL
            WHERE handoff_id = ${row.handoffId}
          `;
        } else if (resolvedRunId) {
          const attempt = yield* cancelOrInterruptOrchestratorRun({
            orchestrator: deps.orchestrator,
            threadId: resolvedThreadId,
            runId: resolvedRunId,
            commandIdPrefix: `squad-int:${row.handoffId}`,
            reason: row.outcome ?? row.lastError ?? "Squad handoff cancelled.",
          });
          if (attempt.confirmedTerminal) {
            yield* sql`
              UPDATE xtwork_squad_handoffs
              SET interrupt_pending = 0, interrupt_thread_id = NULL
              WHERE handoff_id = ${row.handoffId}
            `;
          }
        }
        continue;
      }
      const runs = recordsRes.success.runs;
      let activeRunId: string | null = resolvedRunId;
      let activeRunStatus: string | undefined = activeRunId
        ? runs.find((r) => r.id === activeRunId)?.status
        : undefined;
      if (
        activeRunId &&
        activeRunStatus !== undefined &&
        !ACTIVE_ORCHESTRATOR_RUN_STATUSES.has(activeRunStatus)
      ) {
        yield* sql`
          UPDATE xtwork_squad_handoffs
          SET interrupt_pending = 0, interrupt_thread_id = NULL
          WHERE handoff_id = ${row.handoffId}
        `;
        continue;
      }
      if (!activeRunId) {
        const matchedRun = runs.findLast(
          (r) =>
            typeof r.userMessageId === "string" &&
            r.userMessageId.startsWith(`squad-msg:${row.handoffId}:`),
        );
        if (matchedRun) {
          if (!ACTIVE_ORCHESTRATOR_RUN_STATUSES.has(matchedRun.status)) {
            yield* sql`
              UPDATE xtwork_squad_handoffs
              SET interrupt_pending = 0, interrupt_thread_id = NULL,
                target_run_id = COALESCE(target_run_id, ${matchedRun.id})
              WHERE handoff_id = ${row.handoffId}
            `;
            continue;
          }
          activeRunId = matchedRun.id;
          activeRunStatus = matchedRun.status;
        } else if (!isLeaderDesktopThread(resolvedThreadId)) {
          const activeRun = runs.findLast((r) => ACTIVE_ORCHESTRATOR_RUN_STATUSES.has(r.status));
          activeRunId = activeRun?.id ?? null;
          activeRunStatus = activeRun?.status;
        }
      }
      if (!activeRunId) {
        if (!resolvedRunId || runs.length > 0 || isLeaderDesktopThread(resolvedThreadId)) {
          yield* sql`
            UPDATE xtwork_squad_handoffs
            SET interrupt_pending = 0, interrupt_thread_id = NULL
            WHERE handoff_id = ${row.handoffId}
          `;
        }
        continue;
      }
      const attempt = yield* cancelOrInterruptOrchestratorRun({
        orchestrator: deps.orchestrator,
        threadId: resolvedThreadId,
        runId: activeRunId,
        runStatus: activeRunStatus,
        commandIdPrefix: `squad-int:${row.handoffId}`,
        reason: row.outcome ?? row.lastError ?? "Squad handoff cancelled.",
      });
      if (attempt.confirmedTerminal) {
        yield* sql`
          UPDATE xtwork_squad_handoffs
          SET interrupt_pending = 0, interrupt_thread_id = NULL
          WHERE handoff_id = ${row.handoffId}
        `;
        continue;
      }
      if (attempt.accepted) {
        const verifyRes = yield* deps.orchestrator
          .getThreadRecords(ThreadId.make(resolvedThreadId), ["runs"])
          .pipe(Effect.result);
        if (verifyRes._tag === "Failure") {
          if (isThreadNotFoundError(verifyRes.failure)) {
            yield* sql`
              UPDATE xtwork_squad_handoffs
              SET interrupt_pending = 0, interrupt_thread_id = NULL
              WHERE handoff_id = ${row.handoffId}
            `;
          }
        } else {
          const verifiedRun = verifyRes.success.runs.find((r) => r.id === activeRunId);
          const isTerminal =
            (verifiedRun !== undefined && !ACTIVE_ORCHESTRATOR_RUN_STATUSES.has(verifiedRun.status)) ||
            (verifiedRun === undefined &&
              !resolvedRunId &&
              !isLeaderDesktopThread(resolvedThreadId) &&
              !verifyRes.success.runs.some((r) => ACTIVE_ORCHESTRATOR_RUN_STATUSES.has(r.status)));
          if (isTerminal) {
            yield* sql`
              UPDATE xtwork_squad_handoffs
              SET interrupt_pending = 0, interrupt_thread_id = NULL
              WHERE handoff_id = ${row.handoffId}
            `;
          }
        }
      }
    }
  });

  const hydrateSquad = Effect.fnUntraced(function* (row: SquadRow) {
    const [members, handoffs] = yield* Effect.all([loadMembers(row.id), loadHandoffs(row.id)]);
    return {
      id: row.id,
      name: row.name,
      description: row.description,
      topology: sanitizeSquadTopology(row.topology) ?? "hub_only",
      hubLeaderId: row.hubLeaderId,
      maxHops: SQUAD_HARD_MAX_HOPS,
      sequence: Number(row.sequence ?? 0),
      frozenItems: parseStringArrayJson(row.frozenItemsJson),
      status: row.status === "archived" ? "archived" : "active",
      createdAt: Number(row.createdAt),
      updatedAt: Number(row.updatedAt),
      members,
      handoffs,
    } satisfies SquadRecord;
  });

  const getSquad = Effect.fnUntraced(function* (squadId: string) {
    const row = yield* loadSquadRow(squadId);
    if (!row) return undefined;
    return yield* hydrateSquad(row);
  });

  const listSquads = Effect.fnUntraced(function* (input?: {
    readonly leaderId?: string;
    readonly includeArchived?: boolean;
  }) {
    const rows = yield* sql<SquadRow>`
      SELECT DISTINCT s.id, s.name, s.description, s.topology, s.hub_leader_id AS "hubLeaderId",
        s.max_hops AS "maxHops", s.sequence, s.frozen_items_json AS "frozenItemsJson",
        s.status, s.created_at AS "createdAt", s.updated_at AS "updatedAt"
      FROM xtwork_squads s
      ${input?.leaderId ? sql`INNER JOIN xtwork_squad_members m ON m.squad_id = s.id` : sql``}
      WHERE ${sql.and([
        sql`1 = 1`,
        ...(input?.includeArchived ? [] : [sql`s.status = 'active'`]),
        ...(input?.leaderId ? [sql`m.leader_id = ${input.leaderId}`] : []),
      ])}
      ORDER BY s.updated_at DESC, s.created_at DESC
    `;
    const hydrated: SquadRecord[] = [];
    for (const row of rows) {
      hydrated.push(yield* hydrateSquad(row));
    }
    return hydrated;
  });

  const createSquad = Effect.fnUntraced(function* (input: {
    readonly id?: string;
    readonly name: string;
    readonly description?: string;
    readonly topology?: SquadTopology;
    readonly hubLeaderId?: string;
    readonly memberLeaderIds?: readonly string[];
    readonly memberRoles?: Readonly<Record<string, string>>;
  }) {
    const name = input.name.trim();
    if (!name) return yield* imError("Squad 名称不能为空。");
    const topology = input.topology !== undefined ? sanitizeSquadTopology(input.topology) : "hub_only";
    if (!topology) return yield* imError("无效的 Squad 协作拓扑（仅支持 hub_only 或 bounded_handoff）。");
    const defaultLeader = yield* deps.leaders.ensureDefaultLeader();
    const hubLeaderId = input.hubLeaderId?.trim() || defaultLeader.id;
    const hubLeader = yield* deps.leaders.getLeader(hubLeaderId);
    if (!hubLeader || hubLeader.status === "archived") {
      return yield* imError("找不到对应的 Hub 领航员或该领航员已归档。");
    }

    const rawMemberIds = input.memberLeaderIds ?? [];
    const memberIds = [...new Set([hubLeaderId, ...rawMemberIds.map((id) => id.trim()).filter(Boolean)])];
    for (const memberId of memberIds) {
      const memberLeader = yield* deps.leaders.getLeader(memberId);
      if (!memberLeader || memberLeader.status === "archived") {
        return yield* imError(`找不到成员领航员 ${memberId} 或其已归档。`);
      }
    }

    const now = Date.now();
    const squadId = input.id?.trim() || `squad-${randomUUID().slice(0, 10)}`;
    const description = (input.description ?? "").trim();

    yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* sql`
          INSERT INTO xtwork_squads (
            id, name, description, topology, hub_leader_id, max_hops, sequence, frozen_items_json, status, created_at, updated_at
          ) VALUES (
            ${squadId}, ${name}, ${description}, ${topology}, ${hubLeaderId}, ${SQUAD_HARD_MAX_HOPS},
            0, '[]', 'active', ${now}, ${now}
          )
        `;
        for (const memberId of memberIds) {
          const roleLabel = (input.memberRoles?.[memberId] ?? "").trim();
          yield* sql`
            INSERT INTO xtwork_squad_members (
              squad_id, leader_id, role_label, status, stopped_through_sequence, frozen_items_json, joined_at, updated_at
            ) VALUES (
              ${squadId}, ${memberId}, ${roleLabel}, 'active', 0, '[]', ${now}, ${now}
            )
          `;
        }
      }),
    );
    return (yield* getSquad(squadId))!;
  });

  const updateSquad = Effect.fnUntraced(function* (
    squadId: string,
    patch: {
      readonly name?: string;
      readonly description?: string;
      readonly topology?: SquadTopology;
      readonly hubLeaderId?: string;
    },
  ) {
    const existing = yield* getSquad(squadId);
    if (!existing || existing.status === "archived") {
      return yield* codedError("NOT_FOUND", "找不到对应的 Squad 小队。");
    }
    const nextName = patch.name !== undefined ? patch.name.trim() : existing.name;
    if (!nextName) return yield* imError("Squad 名称不能为空。");
    const nextDesc = patch.description !== undefined ? patch.description.trim() : existing.description;
    const nextTopology =
      patch.topology !== undefined ? sanitizeSquadTopology(patch.topology) : existing.topology;
    if (!nextTopology) return yield* imError("无效的 Squad 协作拓扑（仅支持 hub_only 或 bounded_handoff）。");
    const nextHubId = patch.hubLeaderId?.trim() || existing.hubLeaderId;
    if (nextHubId !== existing.hubLeaderId) {
      const hubLeader = yield* deps.leaders.getLeader(nextHubId);
      if (!hubLeader || hubLeader.status === "archived") {
        return yield* imError("指定的 Hub 领航员不存在或已归档。");
      }
    }

    const now = Date.now();
    yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* sql`
          UPDATE xtwork_squads
          SET name = ${nextName}, description = ${nextDesc}, topology = ${nextTopology},
            hub_leader_id = ${nextHubId}, max_hops = ${SQUAD_HARD_MAX_HOPS}, updated_at = ${now}
          WHERE id = ${squadId}
        `;
        const alreadyMember = existing.members.some((m) => m.leaderId === nextHubId);
        if (!alreadyMember) {
          yield* sql`
            INSERT INTO xtwork_squad_members (
              squad_id, leader_id, role_label, status, stopped_through_sequence, frozen_items_json, joined_at, updated_at
            ) VALUES (
              ${squadId}, ${nextHubId}, 'hub', 'active', 0, '[]', ${now}, ${now}
            ) ON CONFLICT(squad_id, leader_id) DO UPDATE SET status = 'active', updated_at = ${now}
          `;
        }
      }),
    );
    return (yield* getSquad(squadId))!;
  });

  const upsertMember = Effect.fnUntraced(function* (
    squadId: string,
    input: {
      readonly leaderId: string;
      readonly roleLabel?: string;
      readonly resume?: boolean;
    },
  ) {
    const squad = yield* getSquad(squadId);
    if (!squad || squad.status === "archived") {
      return yield* codedError("NOT_FOUND", "找不到对应的 Squad 小队。");
    }
    const leader = yield* deps.leaders.getLeader(input.leaderId);
    if (!leader || leader.status === "archived") {
      return yield* imError("成员领航员不存在或已归档。");
    }
    const now = Date.now();
    const roleLabel = (input.roleLabel ?? "").trim();
    const existingMember = squad.members.find((m) => m.leaderId === input.leaderId);
    if (!existingMember) {
      yield* sql`
        INSERT INTO xtwork_squad_members (
          squad_id, leader_id, role_label, status, stopped_through_sequence, frozen_items_json, joined_at, updated_at
        ) VALUES (
          ${squadId}, ${input.leaderId}, ${roleLabel}, 'active', 0, '[]', ${now}, ${now}
        )
      `;
    } else {
      const nextStatus = input.resume === true ? "active" : existingMember.status;
      yield* sql`
        UPDATE xtwork_squad_members
        SET role_label = ${input.roleLabel !== undefined ? roleLabel : existingMember.roleLabel},
          status = ${nextStatus},
          updated_at = ${now}
        WHERE squad_id = ${squadId} AND leader_id = ${input.leaderId}
      `;
    }
    return (yield* getSquad(squadId))!;
  });

  const removeMember = Effect.fnUntraced(function* (squadId: string, leaderId: string) {
    const squad = yield* getSquad(squadId);
    if (!squad || squad.status === "archived") {
      return yield* codedError("NOT_FOUND", "找不到对应的 Squad 小队。");
    }
    if (squad.hubLeaderId === leaderId) {
      return yield* imError("不能从 Squad 移除 Hub 主管领航员。");
    }
    const activeForMember = yield* sql<{ readonly handoffId: string }>`
      SELECT handoff_id AS "handoffId" FROM xtwork_squad_handoffs
      WHERE squad_id = ${squadId} AND to_leader_id = ${leaderId} AND state IN ('launching', 'running')
      LIMIT 1
    `;
    if (activeForMember.length > 0) {
      return yield* codedError("ACTIVE_HANDOFF", "该成员仍有运行中 Squad 交接任务，请先停止该成员或等待完成后再移除。");
    }
    const now = Date.now();
    const pendingInqRows = yield* sql<{ readonly inquiryId: string | null }>`
      SELECT inquiry_id AS "inquiryId" FROM xtwork_squad_handoffs
      WHERE squad_id = ${squadId} AND (to_leader_id = ${leaderId} OR from_leader_id = ${leaderId})
        AND state IN ('pending_approval', 'queued')
    `;
    const inqIds = pendingInqRows.map((r) => r.inquiryId).filter((id): id is string => Boolean(id));
    if (inqIds.length > 0) {
      yield* sql`
        UPDATE xtwork_navigator_inquiries
        SET status = 'cancelled', updated_at = ${now}, decided_at = ${now}
        WHERE ${sql.in("id", inqIds)} AND status = 'pending'
      `;
    }
    yield* sql`
      UPDATE xtwork_squad_handoffs
      SET state = 'cancelled',
        approval_grant = CASE WHEN target_thread_id IS NULL OR target_run_id IS NULL THEN 'none' ELSE approval_grant END,
        lease_expires_at = NULL,
        outcome = '成员移出小队已取消',
        updated_at = ${now}
      WHERE squad_id = ${squadId} AND (to_leader_id = ${leaderId} OR from_leader_id = ${leaderId})
        AND state IN ('pending_approval', 'queued')
    `;
    yield* sql`DELETE FROM xtwork_squad_members WHERE squad_id = ${squadId} AND leader_id = ${leaderId}`;
    return (yield* getSquad(squadId))!;
  });

  const cancelHandoffRowInTxn = Effect.fnUntraced(function* (
    existing: SquadHandoffRecord,
    cancelOutcome: string,
    now: number,
  ) {
    const needsInterrupt = existing.state === "launching" || existing.state === "running";
    let policyThreadId: string | null = null;
    let policyRunId: string | null = null;
    if (needsInterrupt && (!existing.targetThreadId || !existing.targetRunId)) {
      let boundPolicy: { readonly threadId: string | null; readonly runId: string | null } | undefined;
      if (existing.targetRunId) {
        const [byRun] = yield* sql<{
          readonly threadId: string | null;
          readonly runId: string | null;
        }>`
          SELECT thread_id AS "threadId", run_id AS "runId"
          FROM xtwork_run_policies
          WHERE run_id = ${existing.targetRunId}
          LIMIT 1
        `;
        boundPolicy = byRun;
      }
      if (!boundPolicy) {
        const expectedCmdId = `squad-handoff:${existing.handoffId}:e${existing.leaseEpoch}`;
        const [byExact] = yield* sql<{
          readonly threadId: string | null;
          readonly runId: string | null;
        }>`
          SELECT thread_id AS "threadId", run_id AS "runId"
          FROM xtwork_run_policies
          WHERE command_id = ${expectedCmdId}
          LIMIT 1
        `;
        boundPolicy = byExact;
      }
      if (!boundPolicy) {
        const cmdPrefix = `squad-handoff:${existing.handoffId}:%`;
        const [byPrefix] = yield* sql<{
          readonly threadId: string | null;
          readonly runId: string | null;
        }>`
          SELECT thread_id AS "threadId", run_id AS "runId"
          FROM xtwork_run_policies
          WHERE command_id LIKE ${cmdPrefix}
          ORDER BY (run_id IS NOT NULL) DESC, created_at DESC
          LIMIT 1
        `;
        boundPolicy = byPrefix;
      }
      if (boundPolicy) {
        policyThreadId = boundPolicy.threadId;
        policyRunId = boundPolicy.runId;
      }
    }
    const effectiveThreadId = existing.targetThreadId ?? policyThreadId;
    const effectiveRunId = existing.targetRunId ?? policyRunId;
    const hasDispatchedRun =
      effectiveRunId !== null || (existing.state === "running" && effectiveThreadId !== null);
    const shouldMarkInterruptPending =
      needsInterrupt &&
      (effectiveThreadId !== null || effectiveRunId !== null || existing.state === "running");
    yield* sql`
      UPDATE xtwork_squad_handoffs
      SET state = 'cancelled',
        approval_grant = CASE WHEN ${hasDispatchedRun ? 0 : 1} = 1 OR state IN ('pending_approval', 'queued', 'launching') THEN 'none' ELSE approval_grant END,
        target_thread_id = CASE WHEN ${hasDispatchedRun ? 1 : 0} = 1 THEN COALESCE(target_thread_id, ${policyThreadId}) ELSE NULL END,
        target_run_id = COALESCE(target_run_id, ${policyRunId}),
        interrupt_thread_id = CASE WHEN ${needsInterrupt ? 1 : 0} = 1 THEN COALESCE(target_thread_id, interrupt_thread_id, ${policyThreadId}) ELSE interrupt_thread_id END,
        lease_epoch = lease_epoch + 1,
        lease_expires_at = NULL,
        interrupt_pending = CASE WHEN ${shouldMarkInterruptPending ? 1 : 0} = 1 THEN 1 ELSE interrupt_pending END,
        outcome = ${cancelOutcome},
        updated_at = ${now}
      WHERE handoff_id = ${existing.handoffId} AND state IN ('pending_approval', 'queued', 'launching', 'running')
    `;
  });

  const stopMember = Effect.fnUntraced(function* (input: {
    readonly squadId: string;
    readonly leaderId: string;
    readonly reason?: string;
  }) {
    const squad = yield* getSquad(input.squadId);
    if (!squad || squad.status === "archived") {
      return yield* codedError("NOT_FOUND", "找不到对应的 Squad 小队。");
    }
    const member = squad.members.find((m) => m.leaderId === input.leaderId);
    if (!member) {
      return yield* codedError("NOT_FOUND", "该领航员不在当前 Squad 中。");
    }
    const now = Date.now();
    const cancelOutcome = input.reason?.trim() || "成员已局部停止（未取消兄弟成员工单）";
    const toInterrupt: SquadHandoffRecord[] = [];

    yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* sql`
          UPDATE xtwork_squads SET sequence = sequence + 1, updated_at = ${now} WHERE id = ${input.squadId}
        `;
        const [seqRow] = yield* sql<{ readonly sequence: number }>`
          SELECT sequence FROM xtwork_squads WHERE id = ${input.squadId} LIMIT 1
        `;
        const nextSeq = Number(seqRow?.sequence ?? squad.sequence + 1);
        yield* sql`
          UPDATE xtwork_squad_members
          SET status = 'stopped', stopped_through_sequence = ${nextSeq}, updated_at = ${now}
          WHERE squad_id = ${input.squadId} AND leader_id = ${input.leaderId}
        `;
        const affectedRows = yield* sql<SquadHandoffRow>`
          SELECT handoff_id AS "handoffId", squad_id AS "squadId", squad_sequence AS "squadSequence",
            from_leader_id AS "fromLeaderId", to_leader_id AS "toLeaderId",
            parent_handoff_id AS "parentHandoffId", hop_count AS "hopCount",
            item_id AS "itemId", project_id AS "projectId", effective_project_id AS "effectiveProjectId",
            title, message, requested_action AS "requestedAction",
            escalation_reasons_json AS "escalationReasonsJson", inquiry_id AS "inquiryId",
            approval_grant AS "approvalGrant", approved_scope_hash AS "approvedScopeHash",
            state, target_thread_id AS "targetThreadId", target_run_id AS "targetRunId",
            lease_epoch AS "leaseEpoch", lease_expires_at AS "leaseExpiresAt",
            outcome, last_error AS "lastError", created_at AS "createdAt", updated_at AS "updatedAt"
          FROM xtwork_squad_handoffs
          WHERE squad_id = ${input.squadId}
            AND to_leader_id = ${input.leaderId}
            AND squad_sequence <= ${nextSeq}
            AND state IN ('pending_approval', 'queued', 'launching', 'running')
        `;
        const inqIds = affectedRows
          .map((row) => row.inquiryId)
          .filter((id): id is string => Boolean(id));
        if (inqIds.length > 0) {
          yield* sql`
            UPDATE xtwork_navigator_inquiries
            SET status = 'cancelled', updated_at = ${now}, decided_at = ${now}
            WHERE ${sql.in("id", inqIds)} AND status = 'pending'
          `;
        }
        for (const affected of affectedRows) {
          yield* cancelHandoffRowInTxn(rowToHandoff(affected), cancelOutcome, now);
        }
      }),
    );

    yield* flushPendingInterrupts();

    return (yield* getSquad(input.squadId))!;
  });

  const resumeMember = Effect.fnUntraced(function* (squadId: string, leaderId: string) {
    return yield* upsertMember(squadId, { leaderId, resume: true });
  });

  const setItemFrozen = Effect.fnUntraced(function* (input: {
    readonly squadId: string;
    readonly itemId: string;
    readonly frozen: boolean;
    readonly leaderId?: string;
  }) {
    const itemId = input.itemId.trim();
    if (!itemId) return yield* imError("请提供有效事项 ID（itemId）。");
    const squad = yield* getSquad(input.squadId);
    if (!squad || squad.status === "archived") {
      return yield* codedError("NOT_FOUND", "找不到对应的 Squad 小队。");
    }
    const now = Date.now();

    yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* sql`
          UPDATE xtwork_squads SET sequence = sequence + 1, updated_at = ${now} WHERE id = ${input.squadId}
        `;
        if (input.leaderId) {
          const [memberRow] = yield* sql<{ readonly frozenItemsJson: string }>`
            SELECT frozen_items_json AS "frozenItemsJson"
            FROM xtwork_squad_members
            WHERE squad_id = ${input.squadId} AND leader_id = ${input.leaderId}
            LIMIT 1
          `;
          if (!memberRow) {
            return yield* codedError("NOT_FOUND", "指定领航员不在当前 Squad 中。");
          }
          const currentMemberFrozen = parseStringArrayJson(memberRow.frozenItemsJson);
          const nextMemberFrozen = input.frozen
            ? [...new Set([...currentMemberFrozen, itemId])]
            : currentMemberFrozen.filter((id) => id !== itemId);
          yield* sql`
            UPDATE xtwork_squad_members
            SET frozen_items_json = ${JSON.stringify(nextMemberFrozen)}, updated_at = ${now}
            WHERE squad_id = ${input.squadId} AND leader_id = ${input.leaderId}
          `;
        } else {
          const [squadRow] = yield* sql<{ readonly frozenItemsJson: string }>`
            SELECT frozen_items_json AS "frozenItemsJson"
            FROM xtwork_squads
            WHERE id = ${input.squadId}
            LIMIT 1
          `;
          if (!squadRow) {
            return yield* codedError("NOT_FOUND", "找不到对应的 Squad 小队。");
          }
          const currentSquadFrozen = parseStringArrayJson(squadRow.frozenItemsJson);
          const nextSquadFrozen = input.frozen
            ? [...new Set([...currentSquadFrozen, itemId])]
            : currentSquadFrozen.filter((id) => id !== itemId);
          yield* sql`
            UPDATE xtwork_squads
            SET frozen_items_json = ${JSON.stringify(nextSquadFrozen)}, updated_at = ${now}
            WHERE id = ${input.squadId}
          `;
        }

        if (input.frozen) {
          const affectedRows = yield* sql<SquadHandoffRow>`
            SELECT handoff_id AS "handoffId", squad_id AS "squadId", squad_sequence AS "squadSequence",
              from_leader_id AS "fromLeaderId", to_leader_id AS "toLeaderId",
              parent_handoff_id AS "parentHandoffId", hop_count AS "hopCount",
              item_id AS "itemId", project_id AS "projectId", effective_project_id AS "effectiveProjectId",
              title, message, requested_action AS "requestedAction",
              escalation_reasons_json AS "escalationReasonsJson", inquiry_id AS "inquiryId",
              approval_grant AS "approvalGrant", approved_scope_hash AS "approvedScopeHash",
              state, target_thread_id AS "targetThreadId", target_run_id AS "targetRunId",
              lease_epoch AS "leaseEpoch", lease_expires_at AS "leaseExpiresAt",
              outcome, last_error AS "lastError", created_at AS "createdAt", updated_at AS "updatedAt"
            FROM xtwork_squad_handoffs
            WHERE squad_id = ${input.squadId}
              AND item_id = ${itemId}
              ${input.leaderId ? sql`AND to_leader_id = ${input.leaderId}` : sql``}
              AND state IN ('pending_approval', 'queued', 'launching', 'running')
          `;
          const inqIds = affectedRows
            .map((row) => row.inquiryId)
            .filter((id): id is string => Boolean(id));
          if (inqIds.length > 0) {
            yield* sql`
              UPDATE xtwork_navigator_inquiries
              SET status = 'cancelled', updated_at = ${now}, decided_at = ${now}
              WHERE ${sql.in("id", inqIds)} AND status = 'pending'
            `;
          }
          for (const affected of affectedRows) {
            yield* cancelHandoffRowInTxn(
              rowToHandoff(affected),
              "关联事项已冻结，交接排队取消",
              now,
            );
          }
        }
      }),
    );

    yield* flushPendingInterrupts();

    return (yield* getSquad(input.squadId))!;
  });

  const isItemFrozenForMember = (squad: SquadRecord, member: SquadMemberRecord, itemId: string | null) => {
    if (!itemId) return false;
    return squad.frozenItems.includes(itemId) || member.frozenItems.includes(itemId);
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

  const resolveEffectiveHandoffProjectId = Effect.fnUntraced(function* (
    toLeader: LeaderRecord | undefined,
    explicitProjectId: string | null,
  ) {
    if (explicitProjectId) {
      return explicitProjectId;
    }
    if (toLeader?.pinnedThreadId) {
      const pinnedId = ThreadId.make(toLeader.pinnedThreadId);
      let transientError = false;
      if (typeof deps.orchestrator?.getThreadShell === "function") {
        const res = yield* deps.orchestrator.getThreadShell(pinnedId).pipe(Effect.result);
        if (res._tag === "Success") {
          if (res.success?.projectId) {
            return res.success.projectId as string;
          }
        } else if (!isThreadNotFoundError(res.failure)) {
          transientError = true;
        }
      }
      if (typeof deps.projection?.getThreadShell === "function") {
        const res = yield* deps.projection.getThreadShell(pinnedId).pipe(Effect.result);
        if (res._tag === "Success") {
          if (res.success?.projectId) {
            return res.success.projectId as string;
          }
        } else if (!isThreadNotFoundError(res.failure)) {
          transientError = true;
        }
      }
      if (transientError) {
        return yield* imError("暂时无法解析目标领航员主会话所属项目，请稍后重试。");
      }
    }
    if (deps.projects) {
      return yield* deps.projects.ensureScratchProject.pipe(
        Effect.map((res) => res.projectId as string),
        Effect.orElseSucceed(() => "proj-scratch"),
      );
    }
    if (deps.projectStore) {
      return yield* deps.projectStore.listShells().pipe(
        Effect.map((shells) => (shells[0]?.id as string | undefined) ?? "proj-scratch"),
        Effect.orElseSucceed(() => "proj-scratch"),
      );
    }
    return "proj-scratch";
  });

  const getThreadShellForArbiter =
    deps.projection && typeof deps.projection.getThreadShell === "function"
      ? (tid: ThreadId) =>
          deps.projection!.getThreadShell(tid).pipe(Effect.orElseSucceed(() => null))
      : deps.orchestrator && typeof deps.orchestrator.getThreadShell === "function"
        ? (tid: ThreadId) =>
            deps.orchestrator!.getThreadShell(tid).pipe(Effect.orElseSucceed(() => null))
        : undefined;

  const getActiveSlotUsage = Effect.fnUntraced(function* (_nowMs = Date.now()) {
    const [snapshotByThread, rows] = yield* Effect.all([
      loadSnapshotMap(),
      sql<SquadHandoffRow & { readonly interruptPending: number }>`
        SELECT handoff_id AS "handoffId", squad_id AS "squadId", squad_sequence AS "squadSequence",
          from_leader_id AS "fromLeaderId", to_leader_id AS "toLeaderId",
          parent_handoff_id AS "parentHandoffId", hop_count AS "hopCount",
          item_id AS "itemId", project_id AS "projectId", effective_project_id AS "effectiveProjectId",
          title, message, requested_action AS "requestedAction",
          escalation_reasons_json AS "escalationReasonsJson", inquiry_id AS "inquiryId",
          approval_grant AS "approvalGrant", approved_scope_hash AS "approvedScopeHash",
          state, target_thread_id AS "targetThreadId", target_run_id AS "targetRunId",
          interrupt_pending AS "interruptPending",
          lease_epoch AS "leaseEpoch", lease_expires_at AS "leaseExpiresAt",
          outcome, last_error AS "lastError", created_at AS "createdAt", updated_at AS "updatedAt"
        FROM xtwork_squad_handoffs
        WHERE state IN ('launching', 'running', 'queued') OR interrupt_pending = 1
      `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<SquadHandoffRow & { readonly interruptPending: number }>)),
    ]);
    const handoffProjectByHandoffId = yield* slotArbiter.resolveLegacyHandoffProjects({
      snapshotByThread,
      ...(getThreadShellForArbiter ? { getThreadShell: getThreadShellForArbiter } : {}),
    });
    const activeByProject: Record<string, number> = {};
    const activeIds: string[] = [];
    let queuedCount = 0;

    for (const raw of rows) {
      const handoff = rowToHandoff(raw);
      const interrupting = Number(raw.interruptPending ?? 0) === 1;
      if (handoff.state === "queued" && !interrupting) {
        queuedCount += 1;
        continue;
      }
      if (interrupting || handoff.state === "running" || handoff.state === "launching") {
        activeIds.push(handoff.handoffId);
        const snap = handoff.targetThreadId ? snapshotByThread.get(handoff.targetThreadId) : undefined;
        const effProjId =
          handoff.effectiveProjectId ??
          handoff.projectId ??
          handoffProjectByHandoffId.get(handoff.handoffId) ??
          (snap?.projectId ? String(snap.projectId) : undefined);
        if (effProjId) {
          activeByProject[effProjId] = (activeByProject[effProjId] ?? 0) + 1;
        }
      }
    }

    return {
      activeCount: activeIds.length,
      activeByProject,
      activeIds,
      queuedCount,
    } satisfies ExternalSlotUsage;
  });

  const launchReservedHandoff = Effect.fnUntraced(function* (
    handoff: SquadHandoffRecord,
    leaseEpoch: number,
    nowMs = Date.now(),
    plannedTarget?: {
      readonly targetThreadId: string;
      readonly useExistingPinned: boolean;
      readonly effectiveProjectId: string;
    },
  ) {
    const inFlightKey = `${handoff.handoffId}:${leaseEpoch}`;
    inFlightHandoffLaunches.add(inFlightKey);
    return yield* Effect.gen(function* () {
      const toLeader = yield* deps.leaders.getLeader(handoff.toLeaderId);
      const fromLeader = yield* deps.leaders.getLeader(handoff.fromLeaderId);
      if (!toLeader || toLeader.status !== "active") {
        yield* sql`
          UPDATE xtwork_squad_handoffs
          SET state = 'failed',
            approval_grant = CASE WHEN target_thread_id IS NULL OR target_run_id IS NULL THEN 'none' ELSE approval_grant END,
            lease_expires_at = NULL,
            last_error = 'Target Navigator is unavailable.',
            updated_at = ${nowMs}
          WHERE handoff_id = ${handoff.handoffId} AND lease_epoch = ${leaseEpoch} AND state = 'launching'
        `;
        return (yield* getHandoff(handoff.handoffId))!;
      }

      if (plannedTarget && !handoff.projectId) {
        const expectedPinned = plannedTarget.useExistingPinned ? plannedTarget.targetThreadId : null;
        if ((toLeader.pinnedThreadId ?? null) !== expectedPinned) {
          yield* sql`
            UPDATE xtwork_squad_handoffs
            SET state = 'queued',
              effective_project_id = NULL,
              lease_expires_at = NULL,
              updated_at = ${nowMs}
            WHERE handoff_id = ${handoff.handoffId} AND lease_epoch = ${leaseEpoch} AND state = 'launching'
          `;
          return (yield* getHandoff(handoff.handoffId))!;
        }
      }

      const useExistingPinned = plannedTarget ? plannedTarget.useExistingPinned : Boolean(toLeader.pinnedThreadId);
      const targetThreadId =
        plannedTarget?.targetThreadId ??
        toLeader.pinnedThreadId ??
        `xtwork-leader-${toLeader.id}-${hashArgs(`squad:${handoff.handoffId}`).slice(0, 8)}`;
      const expectedPinnedForNullProject: string | null | undefined = !handoff.projectId
        ? useExistingPinned
          ? targetThreadId
          : null
        : undefined;
      const resolvedProjectIdString =
        plannedTarget?.effectiveProjectId ??
        handoff.effectiveProjectId ??
        (yield* resolveEffectiveHandoffProjectId(toLeader, handoff.projectId));

      const [claimedPreDispatch] = yield* sql<{ readonly handoffId: string }>`
        UPDATE xtwork_squad_handoffs
        SET effective_project_id = ${resolvedProjectIdString},
          updated_at = ${nowMs}
        WHERE handoff_id = ${handoff.handoffId} AND lease_epoch = ${leaseEpoch} AND state = 'launching'
        RETURNING handoff_id AS "handoffId"
      `;
      if (!claimedPreDispatch) {
        return (yield* getHandoff(handoff.handoffId))!;
      }

      if (!deps.orchestrator) {
        yield* sql`
          UPDATE xtwork_squad_handoffs
          SET state = 'failed',
            approval_grant = 'none',
            lease_expires_at = NULL,
            last_error = 'Orchestrator is unavailable for Squad handoff dispatch.',
            outcome = '调度器不可用，无法派发 Squad 交接',
            updated_at = ${nowMs}
          WHERE handoff_id = ${handoff.handoffId} AND lease_epoch = ${leaseEpoch} AND state = 'launching'
        `;
        return (yield* getHandoff(handoff.handoffId))!;
      }

      const resolvedProjectId = ProjectId.make(resolvedProjectIdString);

      const commandId = CommandId.make(`squad-handoff:${handoff.handoffId}:e${leaseEpoch}`);
      const messageId = MessageId.make(`squad-msg:${handoff.handoffId}:e${leaseEpoch}`);
      const persisted = yield* deps.leaders
        .persistPolicyBeforeLaunch({
          commandId,
          threadId: targetThreadId,
          context: {
            ...desktopContext,
            leaderId: toLeader.id,
            triggerOrigin: "auto",
          },
        })
        .pipe(Effect.result);

      if (persisted._tag === "Failure") {
        const msg =
          persisted.failure instanceof Error ? persisted.failure.message : "Failed to persist handoff auto policy.";
        yield* sql`
          UPDATE xtwork_squad_handoffs
          SET state = 'failed', approval_grant = 'none', lease_expires_at = NULL, last_error = ${msg}, updated_at = ${nowMs}
          WHERE handoff_id = ${handoff.handoffId} AND lease_epoch = ${leaseEpoch} AND state = 'launching'
        `;
        return (yield* getHandoff(handoff.handoffId))!;
      }

      const modelSelection = yield* resolveDefaultXiaotongModelSelection(deps.settings);
      const promptBody = [
        `<squad_handoff_auto squadId="${handoff.squadId}" handoffId="${handoff.handoffId}" hop="${handoff.hopCount}" maxHops="${SQUAD_HARD_MAX_HOPS}" fromLeaderId="${handoff.fromLeaderId}" fromLeaderName="${fromLeader?.name ?? handoff.fromLeaderId}" requestedAction="${handoff.requestedAction}">`,
        handoff.projectId ? `<project id="${handoff.projectId}" />` : "",
        handoff.itemId ? `<item id="${handoff.itemId}" />` : "",
        `[${handoff.title}] ${handoff.message}`,
        `本交接已到达 hop 1/${SQUAD_HARD_MAX_HOPS} 上限且处于严格只读 auto 档位，禁止再次转交其他 Squad 成员或写文件。`,
        `</squad_handoff_auto>`,
      ]
        .filter(Boolean)
        .join("\n");

      const checkHandoffAuthorizedInTxn = () =>
        Effect.gen(function* () {
          const [row] = yield* sql<{ readonly state: string; readonly leaseEpoch: number }>`
            SELECT state, lease_epoch AS "leaseEpoch"
            FROM xtwork_squad_handoffs
            WHERE handoff_id = ${handoff.handoffId} LIMIT 1
          `;
          if (!row || row.state !== "launching" || Number(row.leaseEpoch) !== leaseEpoch) {
            return { proceed: false as const, kind: "cancelled_already" as const, cancelReason: null as string | null };
          }
          const squad = yield* getSquad(handoff.squadId);
          if (!squad || squad.status !== "active") {
            return { proceed: false as const, kind: "revoked" as const, cancelReason: "派发前 Squad 小队已归档，交接已取消" };
          }
          const fromMember = squad.members.find((m) => m.leaderId === handoff.fromLeaderId);
          const toMember = squad.members.find((m) => m.leaderId === handoff.toLeaderId);
          if (
            !fromMember ||
            fromMember.status !== "active" ||
            !toMember ||
            toMember.status !== "active" ||
            (squad.topology === "hub_only" && handoff.fromLeaderId !== squad.hubLeaderId) ||
            handoff.squadSequence <= toMember.stoppedThroughSequence ||
            isItemFrozenForMember(squad, toMember, handoff.itemId)
          ) {
            return {
              proceed: false as const,
              kind: "revoked" as const,
              cancelReason: "派发前小队成员已停用、移出或事项已冻结，交接已取消",
            };
          }
          const preFromLeader = yield* deps.leaders.getLeader(handoff.fromLeaderId);
          const preToLeader = yield* deps.leaders.getLeader(handoff.toLeaderId);
          if (
            !preFromLeader ||
            preFromLeader.status !== "active" ||
            !preToLeader ||
            preToLeader.status !== "active"
          ) {
            return {
              proceed: false as const,
              kind: "revoked" as const,
              cancelReason: "派发前相关领航员已停用或归档，交接已取消",
            };
          }
          if (
            expectedPinnedForNullProject !== undefined &&
            (preToLeader.pinnedThreadId ?? null) !== expectedPinnedForNullProject
          ) {
            return {
              proceed: false as const,
              kind: "requeue_pinned_changed" as const,
              cancelReason: null as string | null,
            };
          }
          const scopeCheck = evaluateHandoffScopeValidity({
            topology: squad.topology,
            handoff,
            fromLeader: preFromLeader,
            toLeader: preToLeader,
          });
          if (!scopeCheck.valid) {
            return {
              proceed: false as const,
              kind: "revoked" as const,
              cancelReason: scopeCheck.cancelReason ?? "派发前权限范围已收紧，交接已取消",
            };
          }
          return { proceed: true as const, kind: null, cancelReason: null as string | null };
        });

      const preDispatchCheck = yield* sql.withTransaction(checkHandoffAuthorizedInTxn());
      if (!preDispatchCheck.proceed) {
        if (preDispatchCheck.kind === "requeue_pinned_changed") {
          yield* sql`
            UPDATE xtwork_squad_handoffs
            SET state = 'queued',
              effective_project_id = NULL,
              lease_expires_at = NULL,
              updated_at = ${Date.now()}
            WHERE handoff_id = ${handoff.handoffId} AND lease_epoch = ${leaseEpoch} AND state = 'launching'
          `;
        } else if (preDispatchCheck.cancelReason) {
          yield* sql`
            UPDATE xtwork_squad_handoffs
            SET state = 'cancelled',
              approval_grant = CASE WHEN target_thread_id IS NULL OR target_run_id IS NULL THEN 'none' ELSE approval_grant END,
              lease_expires_at = NULL,
              outcome = ${preDispatchCheck.cancelReason},
              updated_at = ${Date.now()}
            WHERE handoff_id = ${handoff.handoffId} AND lease_epoch = ${leaseEpoch} AND state = 'launching'
          `;
        }
        return (yield* getHandoff(handoff.handoffId))!;
      }

      let commitGuardRejection:
        | { readonly kind: "cancelled_already" | "revoked" | "requeue_pinned_changed"; readonly reason: string }
        | null = null;
      let guardCommittedRunning = false;
      registerLaunchCommitGuard(commandId, ({ threadId: committedThreadId, runId: committedRunId }) =>
        Effect.gen(function* () {
          const check = yield* checkHandoffAuthorizedInTxn();
          if (!check.proceed) {
            commitGuardRejection = {
              kind: check.kind,
              reason:
                check.kind === "requeue_pinned_changed"
                  ? "Target Navigator pinned thread changed before commit."
                  : (check.cancelReason ?? "Squad handoff cancelled or superseded before commit."),
            };
            return yield* imError(commitGuardRejection.reason);
          }
          const [promoted] = yield* sql<{ readonly handoffId: string }>`
            UPDATE xtwork_squad_handoffs
            SET state = 'running',
              target_thread_id = ${committedThreadId},
              target_run_id = ${committedRunId},
              interrupt_thread_id = NULL,
              lease_expires_at = NULL,
              updated_at = ${Date.now()}
            WHERE handoff_id = ${handoff.handoffId} AND lease_epoch = ${leaseEpoch} AND state = 'launching'
            RETURNING handoff_id AS "handoffId"
          `;
          if (!promoted) {
            commitGuardRejection = {
              kind: "cancelled_already",
              reason: "Squad handoff cancelled or superseded before commit.",
            };
            return yield* imError(commitGuardRejection.reason);
          }
          guardCommittedRunning = true;
        }).pipe(
          Effect.asVoid,
          Effect.catchTag("SqlError", (err) => imError(err)),
        ),
      );

      const dispatchEffect = useExistingPinned
        ? deps.orchestrator.dispatch({
            type: "message.dispatch",
            commandId,
            threadId: ThreadId.make(targetThreadId),
            messageId,
            text: promptBody,
            attachments: [],
            modelSelection,
            createdBy: "user",
            creationSource: "server",
            dispatchMode: { type: "queue_after_active" },
          })
        : deps.orchestrator.dispatch({
            type: "thread.create",
            commandId,
            threadId: ThreadId.make(targetThreadId),
            projectId: resolvedProjectId,
            title: `${toLeader.name} · ${handoff.title}`,
            modelSelection,
            worktreePath: null,
            branch: null,
            runtimeMode: "approval-required",
            interactionMode: "default",
            createdBy: "user",
            creationSource: "server",
            initialMessage: {
              messageId,
              text: promptBody,
              attachments: [],
            },
          });

      const dispatched = yield* dispatchEffect.pipe(
        Effect.ensuring(
          Effect.sync(() => {
            unregisterLaunchCommitGuard(commandId);
          }),
        ),
        Effect.result,
      );

      if (dispatched._tag === "Failure") {
        const rejection = commitGuardRejection as
          | { readonly kind: "cancelled_already" | "revoked" | "requeue_pinned_changed"; readonly reason: string }
          | null;
        if (rejection?.kind === "requeue_pinned_changed") {
          yield* sql`
            UPDATE xtwork_squad_handoffs
            SET state = 'queued',
              effective_project_id = NULL,
              lease_expires_at = NULL,
              updated_at = ${Date.now()}
            WHERE handoff_id = ${handoff.handoffId} AND lease_epoch = ${leaseEpoch} AND state = 'launching'
          `;
        } else if (rejection?.kind === "revoked") {
          yield* sql`
            UPDATE xtwork_squad_handoffs
            SET state = 'cancelled',
              approval_grant = CASE WHEN target_thread_id IS NULL OR target_run_id IS NULL THEN 'none' ELSE approval_grant END,
              lease_expires_at = NULL,
              outcome = ${rejection.reason},
              updated_at = ${Date.now()}
            WHERE handoff_id = ${handoff.handoffId} AND lease_epoch = ${leaseEpoch} AND state = 'launching'
          `;
        } else if (rejection?.kind !== "cancelled_already") {
          const msg =
            dispatched.failure instanceof Error ? dispatched.failure.message : "Squad handoff dispatch failed.";
          yield* sql`
            UPDATE xtwork_squad_handoffs
            SET state = 'failed',
              approval_grant = CASE WHEN target_thread_id IS NULL OR target_run_id IS NULL THEN 'none' ELSE approval_grant END,
              lease_expires_at = NULL,
              last_error = ${msg},
              updated_at = ${Date.now()}
            WHERE handoff_id = ${handoff.handoffId} AND lease_epoch = ${leaseEpoch} AND state = 'launching'
          `;
        }
        yield* flushPendingInterrupts();
        return (yield* getHandoff(handoff.handoffId))!;
      }

      const createdEvt = dispatched.success.storedEvents.find((e) => e.event.type === "run.created")?.event;
      let resolvedRunId: string | null =
        createdEvt?.type === "run.created" ? createdEvt.payload.id : null;
      if (!resolvedRunId) {
        const { runs } = yield* deps.orchestrator
          .getThreadRecords(ThreadId.make(targetThreadId), ["runs"])
          .pipe(Effect.orElseSucceed(() => ({ runs: [] })));
        resolvedRunId = runs.findLast((r) => r.userMessageId === messageId)?.id ?? null;
      }
      if (resolvedRunId) {
        yield* deps.leaders.attachRunId(commandId, resolvedRunId).pipe(Effect.ignore);
      }

      if (!guardCommittedRunning) {
        const claimedRunning = yield* sql<{ readonly handoffId: string }>`
          UPDATE xtwork_squad_handoffs
          SET state = 'running',
            target_thread_id = ${targetThreadId},
            target_run_id = ${resolvedRunId},
            interrupt_thread_id = NULL,
            lease_expires_at = NULL,
            updated_at = ${Date.now()}
          WHERE handoff_id = ${handoff.handoffId} AND lease_epoch = ${leaseEpoch} AND state = 'launching'
          RETURNING handoff_id AS "handoffId"
        `;
        if (claimedRunning.length === 0) {
          const [currentRow] = yield* sql<{ readonly state: string; readonly leaseEpoch: number }>`
            SELECT state, lease_epoch AS "leaseEpoch"
            FROM xtwork_squad_handoffs
            WHERE handoff_id = ${handoff.handoffId} LIMIT 1
          `;
          if (currentRow && currentRow.state === "running" && Number(currentRow.leaseEpoch) === leaseEpoch) {
            yield* sql`
              UPDATE xtwork_squad_handoffs
              SET target_thread_id = COALESCE(target_thread_id, ${targetThreadId}),
                target_run_id = COALESCE(target_run_id, ${resolvedRunId})
              WHERE handoff_id = ${handoff.handoffId}
            `.pipe(Effect.ignore);
          } else {
            yield* sql`
              UPDATE xtwork_squad_handoffs
              SET approval_grant = CASE WHEN target_thread_id IS NULL OR target_run_id IS NULL THEN 'none' ELSE approval_grant END,
                target_run_id = COALESCE(target_run_id, ${resolvedRunId}),
                interrupt_thread_id = COALESCE(target_thread_id, interrupt_thread_id, ${targetThreadId}),
                interrupt_pending = 1
              WHERE handoff_id = ${handoff.handoffId}
            `.pipe(Effect.ignore);
            yield* flushPendingInterrupts();
          }
        }
      }
      return (yield* getHandoff(handoff.handoffId))!;
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          inFlightHandoffLaunches.delete(inFlightKey);
        }),
      ),
    );
  });

  const reconcileHandoffs = Effect.fnUntraced(function* (
    nowMs = Date.now(),
    options?: { readonly settleOnly?: boolean },
  ) {
    yield* flushPendingInterrupts();
    const reservedToLaunch: Array<{
      readonly handoff: SquadHandoffRecord;
      readonly leaseEpoch: number;
      readonly plannedTarget: {
        readonly targetThreadId: string;
        readonly useExistingPinned: boolean;
        readonly effectiveProjectId: string;
      };
    }> = [];
    return yield* Effect.gen(function* () {
      yield* slotArbiter.withReservationLock(
        Effect.gen(function* () {
          const { snapshotByThread, snapshotFailed } = yield* loadSnapshotWithStatus();
          const snapshotFetchedAt = Date.now();
          const hasRunRecordReader =
            deps.orchestrator !== undefined ||
            typeof deps.projection?.getThreadRecords === "function";
          const readThreadRuns = (threadId: ThreadId) =>
            deps.orchestrator
              ? deps.orchestrator.getThreadRecords(threadId, ["runs"]).pipe(Effect.result)
              : deps.projection!.getThreadRecords(threadId, ["runs"]).pipe(Effect.result);
          const activeRows = yield* sql<SquadHandoffRow>`
            SELECT handoff_id AS "handoffId", squad_id AS "squadId", squad_sequence AS "squadSequence",
              from_leader_id AS "fromLeaderId", to_leader_id AS "toLeaderId",
              parent_handoff_id AS "parentHandoffId", hop_count AS "hopCount",
              item_id AS "itemId", project_id AS "projectId", effective_project_id AS "effectiveProjectId",
              title, message, requested_action AS "requestedAction",
              escalation_reasons_json AS "escalationReasonsJson", inquiry_id AS "inquiryId",
              approval_grant AS "approvalGrant", approved_scope_hash AS "approvedScopeHash",
              state, target_thread_id AS "targetThreadId", target_run_id AS "targetRunId",
              lease_epoch AS "leaseEpoch", lease_expires_at AS "leaseExpiresAt",
              outcome, last_error AS "lastError", created_at AS "createdAt", updated_at AS "updatedAt"
            FROM xtwork_squad_handoffs
            WHERE state IN ('launching', 'running')
            ORDER BY created_at ASC
          `;

          for (const raw of activeRows) {
            const handoff = rowToHandoff(raw);
            if (handoff.state === "launching") {
              if (handoff.leaseExpiresAt !== null && handoff.leaseExpiresAt <= nowMs) {
                if (inFlightHandoffLaunches.has(`${handoff.handoffId}:${handoff.leaseEpoch}`)) {
                  continue;
                }
                let recoveryThreadId = handoff.targetThreadId;
                let recoveryRunId = handoff.targetRunId;
                if (!recoveryThreadId || !recoveryRunId) {
                  const expectedCmdId = `squad-handoff:${handoff.handoffId}:e${handoff.leaseEpoch}`;
                  const [boundPolicy] = yield* sql<{
                    readonly threadId: string | null;
                    readonly runId: string | null;
                  }>`
                    SELECT thread_id AS "threadId", run_id AS "runId"
                    FROM xtwork_run_policies
                    WHERE command_id = ${expectedCmdId}
                    LIMIT 1
                  `;
                  if (boundPolicy?.threadId) recoveryThreadId = boundPolicy.threadId;
                  if (boundPolicy?.runId) recoveryRunId = boundPolicy.runId;
                }
                if (recoveryThreadId && hasRunRecordReader) {
                  const recordsRes = yield* readThreadRuns(ThreadId.make(recoveryThreadId));
                  if (recordsRes._tag === "Failure") {
                    if (!isThreadNotFoundError(recordsRes.failure)) {
                      continue;
                    }
                  } else {
                    const expectedMsgId = `squad-msg:${handoff.handoffId}:e${handoff.leaseEpoch}`;
                    const matchedRun =
                      (recoveryRunId
                        ? recordsRes.success.runs.find((r) => r.id === recoveryRunId)
                        : undefined) ??
                      recordsRes.success.runs.findLast((r) => r.userMessageId === expectedMsgId);
                    if (matchedRun) {
                      if (ACTIVE_ORCHESTRATOR_RUN_STATUSES.has(matchedRun.status)) {
                        const squad = yield* getSquad(handoff.squadId);
                        const fromMember = squad?.members.find((m) => m.leaderId === handoff.fromLeaderId);
                        const toMember = squad?.members.find((m) => m.leaderId === handoff.toLeaderId);
                        const fromLdr = yield* deps.leaders.getLeader(handoff.fromLeaderId);
                        const toLdr = yield* deps.leaders.getLeader(handoff.toLeaderId);
                        const scopeOk =
                          squad !== undefined &&
                          squad.status === "active" &&
                          fromMember !== undefined &&
                          fromMember.status === "active" &&
                          toMember !== undefined &&
                          toMember.status === "active" &&
                          (squad.topology !== "hub_only" || handoff.fromLeaderId === squad.hubLeaderId) &&
                          handoff.squadSequence > toMember.stoppedThroughSequence &&
                          !isItemFrozenForMember(squad, toMember, handoff.itemId) &&
                          fromLdr !== undefined &&
                          fromLdr.status === "active" &&
                          toLdr !== undefined &&
                          toLdr.status === "active" &&
                          evaluateHandoffScopeValidity({
                            topology: squad.topology,
                            handoff,
                            fromLeader: fromLdr,
                            toLeader: toLdr,
                          }).valid;
                        if (scopeOk) {
                          yield* sql`
                            UPDATE xtwork_squad_handoffs
                            SET state = 'running',
                              target_thread_id = COALESCE(target_thread_id, ${recoveryThreadId}),
                              target_run_id = COALESCE(target_run_id, ${matchedRun.id}),
                              lease_expires_at = NULL,
                              updated_at = ${nowMs}
                            WHERE handoff_id = ${handoff.handoffId} AND state = 'launching' AND lease_epoch = ${handoff.leaseEpoch}
                          `;
                        } else {
                          yield* sql`
                            UPDATE xtwork_squad_handoffs
                            SET state = 'cancelled',
                              target_thread_id = COALESCE(target_thread_id, ${recoveryThreadId}),
                              target_run_id = COALESCE(target_run_id, ${matchedRun.id}),
                              interrupt_thread_id = COALESCE(target_thread_id, interrupt_thread_id, ${recoveryThreadId}),
                              interrupt_pending = 1,
                              lease_expires_at = NULL,
                              outcome = '恢复期间小队授权已变更，交接已取消',
                              updated_at = ${nowMs}
                            WHERE handoff_id = ${handoff.handoffId} AND state = 'launching' AND lease_epoch = ${handoff.leaseEpoch}
                          `;
                        }
                        continue;
                      }
                      const mapped = mapTerminalOrchestratorRunStatus(matchedRun.status);
                      yield* sql`
                        UPDATE xtwork_squad_handoffs
                        SET state = ${mapped},
                          target_thread_id = COALESCE(target_thread_id, ${recoveryThreadId}),
                          target_run_id = COALESCE(target_run_id, ${matchedRun.id}),
                          lease_expires_at = NULL,
                          outcome = ${mapped === "completed" ? "已完成" : mapped === "cancelled" ? "已取消" : "执行失败"},
                          last_error = ${mapped === "failed" ? "Squad handoff failed." : null},
                          updated_at = ${nowMs}
                        WHERE handoff_id = ${handoff.handoffId} AND state = 'launching' AND lease_epoch = ${handoff.leaseEpoch}
                      `;
                      continue;
                    }
                  }
                }
              yield* sql`
                UPDATE xtwork_squad_handoffs
                SET state = 'failed',
                  approval_grant = CASE WHEN target_run_id IS NULL THEN 'none' ELSE approval_grant END,
                  target_thread_id = CASE WHEN target_run_id IS NULL THEN NULL ELSE target_thread_id END,
                  lease_expires_at = NULL,
                  outcome = '启动租约已过期（30s 超时释放槽位）',
                  last_error = 'Launch lease expired after 30s.',
                  updated_at = ${nowMs}
                WHERE handoff_id = ${handoff.handoffId} AND state = 'launching' AND lease_epoch = ${handoff.leaseEpoch}
              `;
            }
            continue;
          }

          let runningThreadId = handoff.targetThreadId;
          let runningRunId = handoff.targetRunId;
          if (!runningThreadId || !runningRunId) {
            let recoveredPolicy: { readonly threadId: string | null; readonly runId: string | null } | undefined;
            if (runningRunId) {
              const [byRun] = yield* sql<{
                readonly threadId: string | null;
                readonly runId: string | null;
              }>`
                SELECT thread_id AS "threadId", run_id AS "runId"
                FROM xtwork_run_policies
                WHERE run_id = ${runningRunId}
                LIMIT 1
              `;
              recoveredPolicy = byRun;
            }
            if (!recoveredPolicy) {
              const cmdPrefix = `squad-handoff:${handoff.handoffId}:%`;
              const [byCmd] = yield* sql<{
                readonly threadId: string | null;
                readonly runId: string | null;
              }>`
                SELECT thread_id AS "threadId", run_id AS "runId"
                FROM xtwork_run_policies
                WHERE command_id LIKE ${cmdPrefix}
                ORDER BY created_at DESC
                LIMIT 1
              `;
              recoveredPolicy = byCmd;
            }
            if (recoveredPolicy?.threadId && !runningThreadId) {
              runningThreadId = recoveredPolicy.threadId;
            }
            if (recoveredPolicy?.runId && !runningRunId) {
              runningRunId = recoveredPolicy.runId;
            }
            if (
              (runningThreadId && !handoff.targetThreadId) ||
              (runningRunId && !handoff.targetRunId)
            ) {
              yield* sql`
                UPDATE xtwork_squad_handoffs
                SET target_thread_id = COALESCE(target_thread_id, ${runningThreadId}),
                  target_run_id = COALESCE(target_run_id, ${runningRunId})
                WHERE handoff_id = ${handoff.handoffId} AND state = 'running'
              `.pipe(Effect.ignore);
            }
          }

          if (runningRunId && runningThreadId && hasRunRecordReader) {
            const recordsRes = yield* readThreadRuns(ThreadId.make(runningThreadId));
            if (recordsRes._tag === "Success") {
              const run = recordsRes.success.runs.find((r) => r.id === runningRunId);
              if (run && !ACTIVE_ORCHESTRATOR_RUN_STATUSES.has(run.status)) {
                const mapped = mapTerminalOrchestratorRunStatus(run.status);
                yield* sql`
                  UPDATE xtwork_squad_handoffs
                  SET state = ${mapped},
                    outcome = ${mapped === "completed" ? "已完成" : mapped === "cancelled" ? "已取消" : "执行失败"},
                    last_error = ${mapped === "failed" ? "Squad handoff failed." : null},
                    updated_at = ${nowMs}
                  WHERE handoff_id = ${handoff.handoffId} AND state = 'running'
                `;
              } else if (!run && handoff.updatedAt <= snapshotFetchedAt && nowMs - handoff.updatedAt >= 90_000) {
                yield* sql`
                  UPDATE xtwork_squad_handoffs
                  SET state = 'failed',
                    outcome = '交接运行记录丢失，90s 超时释放槽位',
                    last_error = 'Squad handoff run disappeared without trace.',
                    updated_at = ${nowMs}
                  WHERE handoff_id = ${handoff.handoffId} AND state = 'running'
                `;
              }
            } else if (
              isThreadNotFoundError(recordsRes.failure) &&
              handoff.updatedAt <= snapshotFetchedAt &&
              nowMs - handoff.updatedAt >= 90_000
            ) {
              yield* sql`
                UPDATE xtwork_squad_handoffs
                SET state = 'failed',
                  outcome = '交接目标线程已不存在，90s 超时释放槽位',
                  last_error = 'Squad handoff thread no longer exists.',
                  updated_at = ${nowMs}
                WHERE handoff_id = ${handoff.handoffId} AND state = 'running'
              `;
            }
            continue;
          }

          if (!runningRunId && runningThreadId && hasRunRecordReader) {
            const recordsRes = yield* readThreadRuns(ThreadId.make(runningThreadId));
            if (recordsRes._tag === "Success") {
              const runs = recordsRes.success.runs;
              const expectedExactMsgId = `squad-msg:${handoff.handoffId}:e${handoff.leaseEpoch}`;
              const expectedPrefix = `squad-msg:${handoff.handoffId}:`;
              const matchedRun =
                runs.findLast((r) => r.userMessageId === expectedExactMsgId) ??
                runs.findLast(
                  (r) => typeof r.userMessageId === "string" && r.userMessageId.startsWith(expectedPrefix),
                );
              if (matchedRun) {
                yield* sql`
                  UPDATE xtwork_squad_handoffs
                  SET target_run_id = COALESCE(target_run_id, ${matchedRun.id})
                  WHERE handoff_id = ${handoff.handoffId} AND state = 'running'
                `.pipe(Effect.ignore);
                if (!ACTIVE_ORCHESTRATOR_RUN_STATUSES.has(matchedRun.status)) {
                  const mapped = mapTerminalOrchestratorRunStatus(matchedRun.status);
                  yield* sql`
                    UPDATE xtwork_squad_handoffs
                    SET state = ${mapped},
                      outcome = ${mapped === "completed" ? "已完成" : mapped === "cancelled" ? "已取消" : "执行失败"},
                      last_error = ${mapped === "failed" ? "Squad handoff failed." : null},
                      updated_at = ${nowMs}
                    WHERE handoff_id = ${handoff.handoffId} AND state = 'running'
                  `;
                }
                continue;
              }
              if (handoff.updatedAt <= snapshotFetchedAt && nowMs - handoff.updatedAt >= 90_000) {
                yield* sql`
                  UPDATE xtwork_squad_handoffs
                  SET state = 'failed',
                    outcome = '交接运行记录丢失，90s 超时释放槽位',
                    last_error = 'Squad handoff run disappeared without trace.',
                    updated_at = ${nowMs}
                  WHERE handoff_id = ${handoff.handoffId} AND state = 'running'
                `;
              }
            } else if (
              isThreadNotFoundError(recordsRes.failure) &&
              handoff.updatedAt <= snapshotFetchedAt &&
              nowMs - handoff.updatedAt >= 90_000
            ) {
              yield* sql`
                UPDATE xtwork_squad_handoffs
                SET state = 'failed',
                  outcome = '交接目标线程已不存在，90s 超时释放槽位',
                  last_error = 'Squad handoff thread no longer exists.',
                  updated_at = ${nowMs}
                WHERE handoff_id = ${handoff.handoffId} AND state = 'running'
              `;
            }
            continue;
          }

          if (handoff.updatedAt > snapshotFetchedAt) {
            continue;
          }
          if (!runningRunId) {
            continue;
          }
          const snapThread = runningThreadId ? snapshotByThread.get(runningThreadId) : undefined;
          const livePhase = snapThread ? deriveThreadLivePhase(snapThread) : null;
          if (
            snapThread &&
            snapThread.latestRunId === runningRunId &&
            !isSnapshotThreadActive(snapThread)
          ) {
            const rawStatus = snapThread.activityRunStatus ?? snapThread.status;
            const terminalStatus: string = livePhase === "failed" ? "failed" : rawStatus;
            if (terminalStatus === "queued") {
              continue;
            }
            const mapped =
              terminalStatus === "idle" && livePhase === "completed"
                ? "completed"
                : mapTerminalOrchestratorRunStatus(terminalStatus);
            yield* sql`
              UPDATE xtwork_squad_handoffs
              SET state = ${mapped},
                outcome = ${mapped === "completed" ? "已完成" : mapped === "cancelled" ? "已取消" : "执行失败"},
                last_error = ${mapped === "failed" ? "Squad handoff failed." : null},
                updated_at = ${nowMs}
              WHERE handoff_id = ${handoff.handoffId} AND state = 'running'
            `;
          }
        }

        if (options?.settleOnly === true) {
          return;
        }

        const preQueuedRows = yield* sql<SquadHandoffRow>`
          SELECT handoff_id AS "handoffId", squad_id AS "squadId", squad_sequence AS "squadSequence",
            from_leader_id AS "fromLeaderId", to_leader_id AS "toLeaderId",
            parent_handoff_id AS "parentHandoffId", hop_count AS "hopCount",
            item_id AS "itemId", project_id AS "projectId", effective_project_id AS "effectiveProjectId",
            title, message, requested_action AS "requestedAction",
            escalation_reasons_json AS "escalationReasonsJson", inquiry_id AS "inquiryId",
            approval_grant AS "approvalGrant", approved_scope_hash AS "approvedScopeHash",
            state, target_thread_id AS "targetThreadId", target_run_id AS "targetRunId",
            lease_epoch AS "leaseEpoch", lease_expires_at AS "leaseExpiresAt",
            outcome, last_error AS "lastError", created_at AS "createdAt", updated_at AS "updatedAt"
          FROM xtwork_squad_handoffs
          WHERE state = 'queued'
          ORDER BY created_at ASC
        `;
        const plannedTargetByHandoffId = new Map<
          string,
          {
            readonly targetThreadId: string;
            readonly useExistingPinned: boolean;
            readonly effectiveProjectId: string;
          }
        >();
        for (const raw of preQueuedRows) {
          const targetLeaderRes = yield* deps.leaders.getLeader(raw.toLeaderId).pipe(Effect.result);
          if (targetLeaderRes._tag === "Failure" || !targetLeaderRes.success) {
            continue;
          }
          const targetLeader = targetLeaderRes.success;
          const useExistingPinned = Boolean(targetLeader.pinnedThreadId);
          const targetThreadId =
            targetLeader.pinnedThreadId ??
            `xtwork-leader-${targetLeader.id}-${hashArgs(`squad:${raw.handoffId}`).slice(0, 8)}`;
          let effectiveProjectId: string | undefined;
          if (raw.projectId) {
            effectiveProjectId = raw.projectId;
          } else {
            const effProjRes = yield* resolveEffectiveHandoffProjectId(targetLeader, null).pipe(
              Effect.result,
            );
            if (effProjRes._tag === "Success") {
              effectiveProjectId = effProjRes.success;
            }
          }
          if (effectiveProjectId) {
            plannedTargetByHandoffId.set(raw.handoffId, {
              targetThreadId,
              useExistingPinned,
              effectiveProjectId,
            });
          }
        }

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
            const queuedRows = yield* sql<SquadHandoffRow>`
              SELECT handoff_id AS "handoffId", squad_id AS "squadId", squad_sequence AS "squadSequence",
                from_leader_id AS "fromLeaderId", to_leader_id AS "toLeaderId",
                parent_handoff_id AS "parentHandoffId", hop_count AS "hopCount",
                item_id AS "itemId", project_id AS "projectId", effective_project_id AS "effectiveProjectId",
                title, message, requested_action AS "requestedAction",
                escalation_reasons_json AS "escalationReasonsJson", inquiry_id AS "inquiryId",
                approval_grant AS "approvalGrant", approved_scope_hash AS "approvedScopeHash",
                state, target_thread_id AS "targetThreadId", target_run_id AS "targetRunId",
                lease_epoch AS "leaseEpoch", lease_expires_at AS "leaseExpiresAt",
                outcome, last_error AS "lastError", created_at AS "createdAt", updated_at AS "updatedAt"
              FROM xtwork_squad_handoffs
              WHERE state = 'queued'
              ORDER BY created_at ASC
            `;

            for (const raw of queuedRows) {
              const handoff = rowToHandoff(raw);
              const squad = yield* getSquad(handoff.squadId);
              const fromMember = squad?.members.find((m) => m.leaderId === handoff.fromLeaderId);
              const toMember = squad?.members.find((m) => m.leaderId === handoff.toLeaderId);
              const fromLeader = yield* deps.leaders.getLeader(handoff.fromLeaderId);
              const toLeader = yield* deps.leaders.getLeader(handoff.toLeaderId);
              if (
                !squad ||
                squad.status !== "active" ||
                !fromMember ||
                fromMember.status !== "active" ||
                !toMember ||
                toMember.status !== "active" ||
                (squad.topology === "hub_only" && handoff.fromLeaderId !== squad.hubLeaderId) ||
                handoff.squadSequence <= toMember.stoppedThroughSequence ||
                isItemFrozenForMember(squad, toMember, handoff.itemId) ||
                !fromLeader ||
                fromLeader.status === "archived" ||
                !toLeader ||
                toLeader.status === "archived"
              ) {
                yield* sql`
                  UPDATE xtwork_squad_handoffs
                  SET state = 'cancelled',
                    approval_grant = CASE WHEN target_thread_id IS NULL OR target_run_id IS NULL THEN 'none' ELSE approval_grant END,
                    outcome = '拓扑收紧、成员已停止或事项已冻结',
                    updated_at = ${nowMs}
                  WHERE handoff_id = ${handoff.handoffId} AND state = 'queued'
                `;
                continue;
              }

              if (fromLeader.status === "paused" || toLeader.status === "paused") {
                continue;
              }

              const scopeCheck = evaluateHandoffScopeValidity({
                topology: squad.topology,
                handoff,
                fromLeader,
                toLeader,
              });
              if (!scopeCheck.valid) {
                yield* sql`
                  UPDATE xtwork_squad_handoffs
                  SET state = 'cancelled',
                    approval_grant = CASE WHEN target_thread_id IS NULL OR target_run_id IS NULL THEN 'none' ELSE approval_grant END,
                    outcome = ${scopeCheck.cancelReason ?? "成员权限或跨权条件已收紧，未批准排队交接已取消"},
                    updated_at = ${nowMs}
                  WHERE handoff_id = ${handoff.handoffId} AND state = 'queued'
                `;
                continue;
              }

              const planned = plannedTargetByHandoffId.get(handoff.handoffId);
              if (!planned) continue;
              const expectedPinned = planned.useExistingPinned ? planned.targetThreadId : null;
              if (!handoff.projectId && (toLeader.pinnedThreadId ?? null) !== expectedPinned) {
                continue;
              }
              const effectiveProjId = planned.effectiveProjectId;
              if (activeGlobal >= usage.maxGlobal) break;
              const projUsed = activeByProject[effectiveProjId] ?? 0;
              if (projUsed >= usage.maxPerProject) continue;

              const nextEpoch = handoff.leaseEpoch + 1;
              const leaseExpiresAt = nowMs + SQUAD_LAUNCH_LEASE_TTL_MS;
              const [reserved] = yield* sql<{ readonly handoffId: string }>`
                UPDATE xtwork_squad_handoffs
                SET state = 'launching',
                  effective_project_id = ${effectiveProjId},
                  lease_epoch = ${nextEpoch},
                  lease_expires_at = ${leaseExpiresAt},
                  updated_at = ${nowMs}
                WHERE handoff_id = ${handoff.handoffId} AND state = 'queued' AND lease_epoch = ${handoff.leaseEpoch}
                RETURNING handoff_id AS "handoffId"
              `;
              if (!reserved) continue;
              activeGlobal += 1;
              activeByProject[effectiveProjId] = (activeByProject[effectiveProjId] ?? 0) + 1;
              inFlightHandoffLaunches.add(`${handoff.handoffId}:${nextEpoch}`);
              reservedToLaunch.push({
                handoff: { ...handoff, effectiveProjectId: effectiveProjId },
                leaseEpoch: nextEpoch,
                plannedTarget: planned,
              });
            }
          }),
        );
      }),
    );

      yield* Effect.forEach(
        reservedToLaunch,
        (entry) =>
          launchReservedHandoff(entry.handoff, entry.leaseEpoch, nowMs, entry.plannedTarget).pipe(
            Effect.result,
          ),
        { concurrency: "unbounded" },
      );

      return yield* slotArbiter.getBudgetView({
        nowMs: Date.now(),
        snapshotByThread: yield* loadSnapshotMap(),
        hasProjection: deps.projection !== undefined,
        ...(getThreadShellForArbiter ? { getThreadShell: getThreadShellForArbiter } : {}),
      });
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          for (const entry of reservedToLaunch) {
            inFlightHandoffLaunches.delete(`${entry.handoff.handoffId}:${entry.leaseEpoch}`);
          }
        }),
      ),
    );
  });

  const requestHandoff = Effect.fnUntraced(function* (input: {
    readonly squadId: string;
    readonly fromLeaderId: string;
    readonly toLeaderId: string;
    readonly title: string;
    readonly message: string;
    readonly requestedAction?: SquadHandoffAction;
    readonly itemId?: string | null;
    readonly projectId?: string | null;
    readonly parentHandoffId?: string | null;
    readonly callerOrigin: TriggerOrigin;
    readonly deferLaunch?: boolean;
  }) {
    if (input.callerOrigin === "im_inbound" || input.callerOrigin === "auto") {
      return yield* codedError("FORBIDDEN_ORIGIN", "自动回合与 IM 入站消息严禁发起 Squad 成员间交接（防循环与隔离边界）。");
    }
    if (input.fromLeaderId === input.toLeaderId) {
      return yield* imError("不能向自己发起 Squad 交接。");
    }
    const squad = yield* getSquad(input.squadId);
    if (!squad || squad.status !== "active") {
      return yield* codedError("NOT_FOUND", "找不到活跃的 Squad 小队。");
    }
    const fromMember = squad.members.find((m) => m.leaderId === input.fromLeaderId);
    const toMember = squad.members.find((m) => m.leaderId === input.toLeaderId);
    if (!fromMember || fromMember.status !== "active") {
      return yield* codedError("MEMBER_STOPPED", "发起方不是活跃 Squad 成员。");
    }
    if (!toMember || toMember.status !== "active") {
      return yield* codedError("MEMBER_STOPPED", "目标领航员不是活跃 Squad 成员或已被局部停止。");
    }
    if (squad.topology === "hub_only" && input.fromLeaderId !== squad.hubLeaderId) {
      return yield* codedError(
        "HUB_ONLY_TOPOLOGY",
        "当前 Squad 处于 hub_only 模式，仅 Hub 主管领航员可发起跨成员交接。",
      );
    }

    const fromLeader = yield* deps.leaders.getLeader(input.fromLeaderId);
    const toLeader = yield* deps.leaders.getLeader(input.toLeaderId);
    if (!fromLeader || fromLeader.status !== "active" || !toLeader || toLeader.status !== "active") {
      return yield* imError("发起方或目标领航员当前未处于 active 状态。");
    }

    let hopCount = 1;
    const parentId = input.parentHandoffId?.trim() || null;
    if (parentId) {
      const parent = yield* getHandoff(parentId);
      hopCount = parent ? parent.hopCount + 1 : 2;
    }
    if (hopCount > SQUAD_HARD_MAX_HOPS) {
      return yield* codedError(
        "MAX_HOPS_EXCEEDED",
        `已达到 Squad 交接最大跳数上限（max_hops=${SQUAD_HARD_MAX_HOPS}），严禁链式接力以防乒乓死循环。`,
      );
    }

    const itemId = input.itemId?.trim() || null;
    if (itemId) {
      const ownedItem = yield* deps.items.getItem(itemId);
      if (!ownedItem || ownedItem.leaderId !== input.fromLeaderId) {
        return yield* imError("指定的事项不存在或不属于当前发起领航员。");
      }
    }
    if (itemId && isItemFrozenForMember(squad, toMember, itemId)) {
      return yield* codedError("ITEM_FROZEN", `事项 ${itemId} 已被冻结，禁止在 Squad 内继续转交。`);
    }

    const title = input.title.trim();
    const message = input.message.trim();
    if (!title || !message) {
      return yield* imError("Squad 交接需要非空 title 与 message。");
    }
    const requestedAction = sanitizeSquadHandoffAction(input.requestedAction);
    const projectId = input.projectId?.trim() || null;
    const effectiveProjectId = yield* resolveEffectiveHandoffProjectId(toLeader, projectId);

    const escalation = evaluateSquadHandoffEscalation({
      fromLeader,
      toLeader,
      projectId,
      requestedAction,
    });
    const scopeHash = computeHandoffScopeHash({
      topology: squad.topology,
      fromLeader,
      toLeader,
      requestedAction,
      projectId,
    });

    const now = Date.now();
    const handoffId = `sqh-${randomUUID().slice(0, 10)}`;
    let projectTitle: string | undefined;
    if (escalation.requiresApproval && projectId && deps.projectStore) {
      const shells = yield* deps.projectStore.listShells().pipe(Effect.orElseSucceed(() => []));
      projectTitle = shells.find((s) => (s.id as string) === projectId)?.title;
    }

    let createdInquiry: NavigatorInquiryRecord | undefined;
    let committedEscalation = escalation;
    yield* sql.withTransaction(
      Effect.gen(function* () {
        const freshSquad = yield* getSquad(squad.id);
        if (!freshSquad || freshSquad.status !== "active") {
          return yield* codedError("NOT_FOUND", "找不到活跃的 Squad 小队。");
        }
        const freshFromMember = freshSquad.members.find((m) => m.leaderId === fromLeader.id);
        const freshToMember = freshSquad.members.find((m) => m.leaderId === toLeader.id);
        if (!freshFromMember || freshFromMember.status !== "active") {
          return yield* codedError("MEMBER_STOPPED", "发起方不是活跃 Squad 成员。");
        }
        if (!freshToMember || freshToMember.status !== "active") {
          return yield* codedError("MEMBER_STOPPED", "目标领航员不是活跃 Squad 成员或已被局部停止。");
        }
        if (freshSquad.topology === "hub_only" && fromLeader.id !== freshSquad.hubLeaderId) {
          return yield* codedError(
            "HUB_ONLY_TOPOLOGY",
            "当前 Squad 处于 hub_only 模式，仅 Hub 主管领航员可发起跨成员交接。",
          );
        }
        if (itemId && isItemFrozenForMember(freshSquad, freshToMember, itemId)) {
          return yield* codedError("ITEM_FROZEN", `事项 ${itemId} 已被冻结，禁止在 Squad 内继续转交。`);
        }
        const freshFromLeader = yield* deps.leaders.getLeader(fromLeader.id);
        const freshToLeader = yield* deps.leaders.getLeader(toLeader.id);
        if (
          !freshFromLeader ||
          freshFromLeader.status !== "active" ||
          !freshToLeader ||
          freshToLeader.status !== "active"
        ) {
          return yield* imError("发起方或目标领航员当前未处于 active 状态。");
        }
        const freshEscalation = evaluateSquadHandoffEscalation({
          fromLeader: freshFromLeader,
          toLeader: freshToLeader,
          projectId,
          requestedAction,
        });
        committedEscalation = freshEscalation;
        const freshScopeHash = computeHandoffScopeHash({
          topology: freshSquad.topology,
          fromLeader: freshFromLeader,
          toLeader: freshToLeader,
          requestedAction,
          projectId,
        });
        yield* sql`
          UPDATE xtwork_squads SET sequence = sequence + 1, updated_at = ${now} WHERE id = ${freshSquad.id}
        `;
        const [seqRow] = yield* sql<{ readonly sequence: number }>`
          SELECT sequence FROM xtwork_squads WHERE id = ${freshSquad.id} LIMIT 1
        `;
        const nextSeq = Number(seqRow?.sequence ?? freshSquad.sequence + 1);
        const initialState: SquadHandoffState = freshEscalation.requiresApproval ? "pending_approval" : "queued";
        yield* sql`
          INSERT INTO xtwork_squad_handoffs (
            handoff_id, squad_id, squad_sequence, from_leader_id, to_leader_id,
            parent_handoff_id, hop_count, item_id, project_id, effective_project_id,
            title, message, requested_action, escalation_reasons_json, inquiry_id,
            approval_grant, approved_scope_hash, state, target_thread_id, target_run_id,
            lease_epoch, lease_expires_at, outcome, last_error, created_at, updated_at
          ) VALUES (
            ${handoffId}, ${freshSquad.id}, ${nextSeq}, ${freshFromLeader.id}, ${freshToLeader.id},
            ${parentId}, ${hopCount}, ${itemId}, ${projectId}, ${effectiveProjectId},
            ${title}, ${message}, ${requestedAction}, ${JSON.stringify(freshEscalation.reasons)}, ${null},
            ${freshEscalation.requiresApproval ? "none" : "attenuated"}, ${freshScopeHash},
            ${initialState}, ${null}, ${null}, 0, ${null}, ${null}, ${null}, ${now}, ${now}
          )
        `;

        if (freshEscalation.requiresApproval) {
          createdInquiry = yield* deps.inquiries.createInquiry({
            leaderId: freshFromLeader.id,
            threadId: freshFromLeader.pinnedThreadId ?? `xtwork-leader-${freshFromLeader.id}`,
            kind: "squad_handoff",
            title: `Squad 跨权交接确认 · ${freshToLeader.name}`,
            summary: `${freshFromLeader.name} -> ${freshToLeader.name}（${freshEscalation.reasons.join(", ")}）：${title}`,
            itemId,
            idempotencyKey: `squad_handoff:${handoffId}`,
            payload: {
              handoffId,
              squadId: freshSquad.id,
              squadName: freshSquad.name,
              fromLeaderId: freshFromLeader.id,
              fromLeaderName: freshFromLeader.name,
              toLeaderId: freshToLeader.id,
              toLeaderName: freshToLeader.name,
              title,
              message,
              requestedAction,
              ...(projectId ? { projectId } : {}),
              ...(projectTitle ? { projectTitle } : {}),
              ...(itemId ? { itemId } : {}),
              hopCount,
              escalationReasons: freshEscalation.reasons,
            },
          });
          yield* sql`
            UPDATE xtwork_squad_handoffs SET inquiry_id = ${createdInquiry.id}, updated_at = ${now}
            WHERE handoff_id = ${handoffId}
          `;
        }

        if (itemId) {
          const itemEvent = yield* deps.items.appendFlagEvent({
            leaderId: fromLeader.id,
            itemId,
            summary: `Squad「${squad.name}」发起交接至「${toLeader.name}」(seq=${nextSeq})：${title}`,
            action: "squad_handoff_requested",
            actorKind: "navigator",
            mail: "none",
            preserveStatus: true,
          });
          if (!itemEvent) {
            return yield* imError("事项记录写入失败，交接请求已回滚。");
          }
        }
      }),
    );

    if (committedEscalation.requiresApproval && createdInquiry) {
      const pendingHandoff = (yield* getHandoff(handoffId))!;
      return {
        status: "pending_approval",
        handoff: pendingHandoff,
        inquiry: createdInquiry,
        escalationReasons: committedEscalation.reasons,
      };
    }

    if (!input.deferLaunch) {
      yield* reconcileHandoffs(now);
    }
    const finalHandoff = (yield* getHandoff(handoffId))!;
    const mappedStatus: "queued" | "launching" | "launched" | "cancelled" | "failed" =
      finalHandoff.state === "queued"
        ? "queued"
        : finalHandoff.state === "launching"
          ? "launching"
          : finalHandoff.state === "cancelled" ||
              finalHandoff.state === "rejected" ||
              finalHandoff.state === "pending_approval"
            ? "cancelled"
            : finalHandoff.state === "failed"
              ? "failed"
              : "launched";
    return {
      status: mappedStatus,
      handoff: finalHandoff,
      escalationReasons: finalHandoff.escalationReasons,
    };
  });

  const approvePendingHandoff = Effect.fnUntraced(function* (input: {
    readonly handoffId: string;
    readonly leaderId: string;
    readonly deferLaunch?: boolean;
  }) {
    const existing = yield* getHandoff(input.handoffId);
    if (!existing || existing.fromLeaderId !== input.leaderId) {
      return yield* codedError("NOT_FOUND", "找不到对应的待确认 Squad 交接任务。");
    }
    if (existing.state !== "pending_approval") {
      return yield* codedError("INVALID_STATE", "该 Squad 交接任务不在待确认状态。");
    }
    const squad = yield* getSquad(existing.squadId);
    const fromMember = squad?.members.find((m) => m.leaderId === existing.fromLeaderId);
    const toMember = squad?.members.find((m) => m.leaderId === existing.toLeaderId);
    const fromLeader = yield* deps.leaders.getLeader(existing.fromLeaderId);
    const toLeader = yield* deps.leaders.getLeader(existing.toLeaderId);
    if (
      !squad ||
      squad.status !== "active" ||
      !fromMember ||
      fromMember.status !== "active" ||
      !toMember ||
      toMember.status !== "active" ||
      (squad.topology === "hub_only" && existing.fromLeaderId !== squad.hubLeaderId) ||
      existing.squadSequence <= toMember.stoppedThroughSequence ||
      isItemFrozenForMember(squad, toMember, existing.itemId) ||
      !fromLeader ||
      fromLeader.status !== "active" ||
      !toLeader ||
      toLeader.status !== "active"
    ) {
      yield* sql`
        UPDATE xtwork_squad_handoffs
        SET state = 'cancelled',
          approval_grant = CASE WHEN target_thread_id IS NULL OR target_run_id IS NULL THEN 'none' ELSE approval_grant END,
          outcome = '批准时拓扑收紧、成员已停止或事项已冻结',
          updated_at = ${Date.now()}
        WHERE handoff_id = ${existing.handoffId}
      `;
      return yield* codedError("MEMBER_STOPPED", "目标成员已停止、领航员未激活或拓扑已变更，无法继续执行。");
    }

    const currentEscalation = evaluateSquadHandoffEscalation({
      fromLeader,
      toLeader,
      projectId: existing.projectId,
      requestedAction: existing.requestedAction,
    });
    const scopeHash = computeHandoffScopeHash({
      topology: squad.topology,
      fromLeader,
      toLeader,
      requestedAction: existing.requestedAction,
      projectId: existing.projectId,
    });
    if (
      existing.approvedScopeHash === null ||
      existing.approvedScopeHash !== scopeHash ||
      currentEscalation.reasons.some((reason) => !existing.escalationReasons.includes(reason))
    ) {
      yield* sql`
        UPDATE xtwork_squad_handoffs
        SET state = 'cancelled',
          approval_grant = CASE WHEN target_thread_id IS NULL OR target_run_id IS NULL THEN 'none' ELSE approval_grant END,
          outcome = '发起批准期间发生新增越权变更，已取消并需重新发起确认',
          updated_at = ${Date.now()}
        WHERE handoff_id = ${existing.handoffId}
      `;
      return yield* codedError("ESCALATION_DRIFT", "批准期间权限边界已扩展或变更，请重新提交交接确认。");
    }

    const now = Date.now();
    yield* sql`
      UPDATE xtwork_squad_handoffs
      SET state = 'queued', approval_grant = 'owner_once', approved_scope_hash = ${scopeHash}, updated_at = ${now}
      WHERE handoff_id = ${existing.handoffId} AND state = 'pending_approval'
    `;
    if (!input.deferLaunch) {
      yield* reconcileHandoffs(now);
    }
    return (yield* getHandoff(existing.handoffId))!;
  });

  const rejectPendingHandoff = Effect.fnUntraced(function* (input: {
    readonly handoffId: string;
    readonly leaderId: string;
    readonly reason?: string;
  }) {
    const now = Date.now();
    yield* sql`
      UPDATE xtwork_squad_handoffs
      SET state = 'rejected', outcome = ${input.reason?.trim() || "Owner 拒绝了跨权交接"}, updated_at = ${now}
      WHERE handoff_id = ${input.handoffId} AND from_leader_id = ${input.leaderId} AND state = 'pending_approval'
    `;
    return yield* getHandoff(input.handoffId);
  });

  const cancelHandoff = Effect.fnUntraced(function* (
    handoffId: string,
    reason?: string,
    options?: { readonly skipReconcile?: boolean },
  ) {
    const now = Date.now();
    const msg = reason?.trim() || "已取消 Squad 交接";
    const txRes = yield* sql.withTransaction(
      Effect.gen(function* () {
        const [currentRow] = yield* sql<SquadHandoffRow>`
          SELECT handoff_id AS "handoffId", squad_id AS "squadId", squad_sequence AS "squadSequence",
            from_leader_id AS "fromLeaderId", to_leader_id AS "toLeaderId",
            parent_handoff_id AS "parentHandoffId", hop_count AS "hopCount",
            item_id AS "itemId", project_id AS "projectId", effective_project_id AS "effectiveProjectId",
            title, message, requested_action AS "requestedAction",
            escalation_reasons_json AS "escalationReasonsJson", inquiry_id AS "inquiryId",
            approval_grant AS "approvalGrant", approved_scope_hash AS "approvedScopeHash",
            state, target_thread_id AS "targetThreadId", target_run_id AS "targetRunId",
            lease_epoch AS "leaseEpoch", lease_expires_at AS "leaseExpiresAt",
            outcome, last_error AS "lastError", created_at AS "createdAt", updated_at AS "updatedAt"
          FROM xtwork_squad_handoffs WHERE handoff_id = ${handoffId} LIMIT 1
        `;
        if (!currentRow) {
          return { found: false as const };
        }
        const existing = rowToHandoff(currentRow);
        if (
          existing.state === "completed" ||
          existing.state === "failed" ||
          existing.state === "cancelled" ||
          existing.state === "rejected"
        ) {
          return { found: true as const, alreadyTerminal: existing };
        }
        if (existing.inquiryId) {
          yield* sql`
            UPDATE xtwork_navigator_inquiries
            SET status = 'cancelled', updated_at = ${now}, decided_at = ${now}
            WHERE id = ${existing.inquiryId} AND status = 'pending'
          `;
        }
        yield* cancelHandoffRowInTxn(existing, msg, now);
        return { found: true as const, alreadyTerminal: null };
      }),
    );
    if (!txRes.found) {
      return yield* codedError("NOT_FOUND", "找不到对应的 Squad 交接任务。");
    }
    if (txRes.alreadyTerminal) {
      return txRes.alreadyTerminal;
    }
    yield* flushPendingInterrupts();
    if (options?.skipReconcile !== true) {
      yield* reconcileHandoffs(now);
    }
    return (yield* getHandoff(handoffId))!;
  });

  const archiveSquad = Effect.fnUntraced(function* (squadId: string) {
    yield* reconcileHandoffs(Date.now(), { settleOnly: true });
    const now = Date.now();
    yield* sql.withTransaction(
      Effect.gen(function* () {
        const [squadRow] = yield* sql<{ readonly id: string; readonly status: string }>`
          SELECT id, status FROM xtwork_squads WHERE id = ${squadId} LIMIT 1
        `;
        if (!squadRow || squadRow.status === "archived") {
          return yield* codedError("NOT_FOUND", "找不到对应的 Squad 小队。");
        }
        const active = yield* sql<{ readonly handoffId: string }>`
          SELECT handoff_id AS "handoffId"
          FROM xtwork_squad_handoffs
          WHERE squad_id = ${squadId} AND (state IN ('launching', 'running') OR interrupt_pending = 1)
        `;
        if (active.length > 0) {
          return yield* codedError(
            "ACTIVE_HANDOFF",
            `该 Squad 仍有 ${active.length} 个运行中交接任务，请先取消或等待完成后再归档。`,
          );
        }
        const pendingInqRows = yield* sql<{ readonly inquiryId: string | null }>`
          SELECT inquiry_id AS "inquiryId"
          FROM xtwork_squad_handoffs
          WHERE squad_id = ${squadId} AND state = 'pending_approval' AND inquiry_id IS NOT NULL
        `;
        const pendingInqIds = pendingInqRows
          .map((row) => row.inquiryId)
          .filter((id): id is string => Boolean(id));
        if (pendingInqIds.length > 0) {
          yield* sql`
            UPDATE xtwork_navigator_inquiries
            SET status = 'cancelled', updated_at = ${now}, decided_at = ${now}
            WHERE ${sql.in("id", pendingInqIds)} AND status = 'pending'
          `;
        }
        yield* sql`
          UPDATE xtwork_squad_handoffs
          SET state = 'cancelled',
            approval_grant = CASE WHEN target_thread_id IS NULL OR target_run_id IS NULL THEN 'none' ELSE approval_grant END,
            lease_expires_at = NULL,
            outcome = 'Squad 归档自动取消排队交接',
            updated_at = ${now}
          WHERE squad_id = ${squadId} AND state IN ('pending_approval', 'queued')
        `;
        yield* sql`UPDATE xtwork_squads SET status = 'archived', updated_at = ${now} WHERE id = ${squadId}`;
      }),
    );
    return (yield* getSquad(squadId))!;
  });

  const prepareArchiveForLeader = Effect.fnUntraced(function* (leaderId: string) {
    const [activeRows, activeSquadRows] = yield* Effect.all([
      sql<SquadHandoffRow>`
        SELECT handoff_id AS "handoffId", squad_id AS "squadId", squad_sequence AS "squadSequence",
          from_leader_id AS "fromLeaderId", to_leader_id AS "toLeaderId",
          parent_handoff_id AS "parentHandoffId", hop_count AS "hopCount",
          item_id AS "itemId", project_id AS "projectId", effective_project_id AS "effectiveProjectId",
          title, message, requested_action AS "requestedAction",
          escalation_reasons_json AS "escalationReasonsJson", inquiry_id AS "inquiryId",
          approval_grant AS "approvalGrant", approved_scope_hash AS "approvedScopeHash",
          state, target_thread_id AS "targetThreadId", target_run_id AS "targetRunId",
          lease_epoch AS "leaseEpoch", lease_expires_at AS "leaseExpiresAt",
          outcome, last_error AS "lastError", created_at AS "createdAt", updated_at AS "updatedAt"
        FROM xtwork_squad_handoffs
        WHERE (from_leader_id = ${leaderId} OR to_leader_id = ${leaderId})
          AND (state IN ('pending_approval', 'queued', 'launching', 'running') OR interrupt_pending = 1)
      `,
      sql<{ readonly squadId: string }>`
        SELECT m.squad_id AS "squadId"
        FROM xtwork_squad_members m
        JOIN xtwork_squads s ON s.id = m.squad_id
        WHERE m.leader_id = ${leaderId} AND m.status = 'active' AND s.status != 'archived'
      `,
    ]);
    if (activeRows.length > 0 || activeSquadRows.length > 0) {
      const reasons: string[] = [];
      if (activeRows.length > 0) reasons.push(`${activeRows.length} 个未结束 Squad 交接任务`);
      if (activeSquadRows.length > 0) reasons.push(`${activeSquadRows.length} 个活跃 Squad 小队成员身份`);
      return {
        blocked: true as const,
        activeHandoffs: activeRows.map(rowToHandoff),
        activeSquadIds: activeSquadRows.map((r) => r.squadId),
        reason: `该领航员仍存在${reasons.join("和")}，请先停止/移出成员或取消交接后再归档。`,
      };
    }
    return { blocked: false as const };
  });

  const cleanupArchivedLeader = Effect.fnUntraced(function* (leaderId: string) {
    const now = Date.now();
    const pendingInqRows = yield* sql<{ readonly inquiryId: string | null }>`
      SELECT inquiry_id AS "inquiryId" FROM xtwork_squad_handoffs
      WHERE (from_leader_id = ${leaderId} OR to_leader_id = ${leaderId})
        AND state IN ('pending_approval', 'queued')
    `;
    const inqIds = pendingInqRows.map((r) => r.inquiryId).filter((id): id is string => Boolean(id));
    if (inqIds.length > 0) {
      yield* sql`
        UPDATE xtwork_navigator_inquiries
        SET status = 'cancelled', updated_at = ${now}, decided_at = ${now}
        WHERE ${sql.in("id", inqIds)} AND status = 'pending'
      `;
    }
    yield* sql`
      UPDATE xtwork_squad_handoffs
      SET state = 'cancelled',
        approval_grant = CASE WHEN target_thread_id IS NULL OR target_run_id IS NULL THEN 'none' ELSE approval_grant END,
        lease_expires_at = NULL,
        outcome = '成员归档自动取消交接',
        updated_at = ${now}
      WHERE (from_leader_id = ${leaderId} OR to_leader_id = ${leaderId})
        AND state IN ('pending_approval', 'queued')
    `;
    yield* sql`
      UPDATE xtwork_squad_members
      SET status = 'stopped', updated_at = ${now}
      WHERE leader_id = ${leaderId}
    `;
  });

  const buildPromptSummaryForLeader = Effect.fnUntraced(function* (leaderId: string) {
    const squads = yield* listSquads({ leaderId });
    if (squads.length === 0) return "";
    const lines = squads.map((squad) => {
      const peers = squad.members
        .filter((m) => m.leaderId !== leaderId)
        .map((m) => `${m.leaderId}(${m.status},seq<=${m.stoppedThroughSequence})`)
        .join(", ");
      const frozen = squad.frozenItems.length > 0 ? `; frozen=[${squad.frozenItems.join(",")}]` : "";
      const activeCount = squad.handoffs.filter(
        (h) => h.state === "running" || h.state === "launching" || h.state === "queued",
      ).length;
      return `- [${squad.topology}|max_hops=${squad.maxHops}|hub=${squad.hubLeaderId}] ${squad.name} (id=${squad.id}; peers=[${peers || "none"}]; activeHandoffs=${activeCount}${frozen})`;
    });
    return lines.join("\n");
  });

  const missingEffectiveProjectRows = yield* sql<{
    readonly handoffId: string;
    readonly toLeaderId: string;
    readonly state: string;
    readonly interruptPending: number;
    readonly projectId: string | null;
    readonly targetThreadId: string | null;
    readonly targetRunId: string | null;
  }>`
    SELECT handoff_id AS "handoffId", to_leader_id AS "toLeaderId",
      state, interrupt_pending AS "interruptPending",
      project_id AS "projectId", target_thread_id AS "targetThreadId", target_run_id AS "targetRunId"
    FROM xtwork_squad_handoffs
    WHERE effective_project_id IS NULL
      AND (state IN ('pending_approval', 'queued', 'launching', 'running') OR interrupt_pending = 1)
  `;
  for (const missingRow of missingEffectiveProjectRows) {
    let threadProjectId: string | null = null;
    let transientLookupFailed = false;
    let lookupThreadId = missingRow.targetThreadId;
    if (!missingRow.projectId && !lookupThreadId) {
      if (missingRow.targetRunId) {
        const [byRun] = yield* sql<{ readonly threadId: string }>`
          SELECT thread_id AS "threadId" FROM xtwork_run_policies
          WHERE run_id = ${missingRow.targetRunId} LIMIT 1
        `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<{ readonly threadId: string }>));
        lookupThreadId = byRun?.threadId ?? null;
      }
      if (!lookupThreadId) {
        const prefix = `squad-handoff:${missingRow.handoffId}:%`;
        const [byCmd] = yield* sql<{ readonly threadId: string }>`
          SELECT thread_id AS "threadId" FROM xtwork_run_policies
          WHERE command_id LIKE ${prefix}
          ORDER BY created_at DESC
          LIMIT 1
        `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<{ readonly threadId: string }>));
        lookupThreadId = byCmd?.threadId ?? null;
      }
    }
    if (!missingRow.projectId && lookupThreadId) {
      const tid = ThreadId.make(lookupThreadId);
      if (typeof deps.projection?.getThreadShell === "function") {
        const shellRes = yield* deps.projection.getThreadShell(tid).pipe(Effect.result);
        if (shellRes._tag === "Failure") {
          if (!isThreadNotFoundError(shellRes.failure)) {
            transientLookupFailed = true;
          }
        } else {
          threadProjectId = shellRes.success?.projectId ? String(shellRes.success.projectId) : null;
        }
      } else if (typeof deps.orchestrator?.getThreadShell === "function") {
        const shellRes = yield* deps.orchestrator.getThreadShell(tid).pipe(Effect.result);
        if (shellRes._tag === "Failure") {
          if (!isThreadNotFoundError(shellRes.failure)) {
            transientLookupFailed = true;
          }
        } else {
          threadProjectId = shellRes.success?.projectId ? String(shellRes.success.projectId) : null;
        }
      }
    }
    if (transientLookupFailed) continue;
    const isAlreadyDispatchedOrActive =
      missingRow.state === "launching" ||
      missingRow.state === "running" ||
      Number(missingRow.interruptPending ?? 0) === 1;
    let backfilledProjectId: string | null = missingRow.projectId ?? threadProjectId;
    if (!backfilledProjectId) {
      if (isAlreadyDispatchedOrActive) {
        continue;
      }
      const toLdrRes = yield* deps.leaders.getLeader(missingRow.toLeaderId).pipe(Effect.result);
      if (toLdrRes._tag === "Failure") {
        continue;
      }
      const resolvedRes = yield* resolveEffectiveHandoffProjectId(toLdrRes.success, null).pipe(
        Effect.result,
      );
      if (resolvedRes._tag === "Failure") {
        continue;
      }
      backfilledProjectId = resolvedRes.success;
    }
    yield* sql`
      UPDATE xtwork_squad_handoffs
      SET effective_project_id = ${backfilledProjectId}
      WHERE handoff_id = ${missingRow.handoffId} AND effective_project_id IS NULL
    `;
  }

  return {
    getSquad,
    listSquads,
    createSquad,
    updateSquad,
    upsertMember,
    removeMember,
    stopMember,
    resumeMember,
    setItemFrozen,
    requestHandoff,
    approvePendingHandoff,
    rejectPendingHandoff,
    cancelHandoff,
    getHandoff,
    getActiveSlotUsage,
    reconcileHandoffs,
    archiveSquad,
    prepareArchiveForLeader,
    cleanupArchivedLeader,
    buildPromptSummaryForLeader,
  };
});

export type SquadStore = Effect.Success<ReturnType<typeof makeSquadStore>>;
