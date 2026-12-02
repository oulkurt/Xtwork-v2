// @effect-diagnostics nodeBuiltinImport:off globalTimers:off globalDate:off globalDateInEffect:off globalJsonInEffect:off effectTryWithoutCatch:off globalErrorInEffectCatch:off globalErrorInEffectFailure:off effectFnOpportunity:off deterministicKeys:off matchBooleanToIsSuccess:off
import { EnvironmentId } from "@t3tools/contracts";
import { projectThreadAwarenessV2, type AgentAwarenessPhase } from "@t3tools/shared/agentAwareness";
import * as DateTime from "effect/DateTime";
import type { PluginApprovalRequest, XtworkPluginApprovals } from "../mcp/XtworkPluginApprovals.ts";
import type { AgentAwarenessThread } from "../orchestration-v2/ProjectionStore.ts";
import {
  evaluateThreadAccess,
  type ApprovalRequest,
  type ImApprovals,
  type ReplyAudience,
  type TurnExecutionContext,
} from "./XtworkImSecurity.ts";
import type { LeaderRecord, LeaderStore } from "./XtworkLeaderStore.ts";
import {
  classifyNavigatorTargetOwnership,
  resolveSnapshotThreadAncestors,
  type NavigatorTargetThread,
} from "./XtworkNavigatorScope.ts";

export interface ScopedThreadSummary {
  readonly threadId: string;
  readonly projectId: string;
  readonly projectTitle: string;
  readonly title: string;
  readonly phase: AgentAwarenessPhase;
  readonly headline: string;
  readonly detail?: string;
  readonly replyAudience: ReplyAudience;
  readonly isProtected: boolean;
  readonly updatedAt: string;
  readonly pendingApprovalCount: number;
}

export interface CountsOnlyAwarenessView {
  readonly snapshotSequence: number;
  readonly needsYouCount: number;
  readonly startingCount: number;
  readonly runningCount: number;
  readonly waitingCount: number;
  readonly completedCount: number;
  readonly failedCount: number;
  readonly pendingApprovalCount: number;
  readonly latestCompletedKey: string | null;
  readonly latestCompletedAtMs: number | null;
}

export interface ScopedAwarenessView extends CountsOnlyAwarenessView {
  readonly threads: readonly ScopedThreadSummary[];
}

export interface OwnerNeedsYouView {
  readonly awareness: ScopedAwarenessView;
  readonly approvals: readonly ApprovalRequest[];
  readonly pluginApprovals: readonly PluginApprovalRequest[];
}

const NEEDS_YOU_PHASES = new Set<AgentAwarenessPhase>(["waiting_for_input", "waiting_for_approval", "failed"]);

export interface ScopedAwarenessInput {
  readonly caller: TurnExecutionContext;
  readonly leader: LeaderRecord;
  readonly snapshotSequence: number;
  readonly snapshotThreads: readonly AgentAwarenessThread[];
  readonly projectTitleById?: ReadonlyMap<string, string>;
  readonly leaderStore: Pick<LeaderStore, "isProtectedThreadSync" | "getProtectedContextSync">;
  readonly approvals: Pick<ImApprovals, "listStatusSummary">;
  readonly pluginApprovals?: Pick<XtworkPluginApprovals, "list"> | undefined;
  readonly unlistedPluginApprovalTargets?: ReadonlyMap<string, NavigatorTargetThread> | undefined;
  readonly environmentId?: EnvironmentId;
  readonly excludeThreadId?: string | null;
}

function isVerifiedDesktopOwnerCaller(caller: TurnExecutionContext): boolean {
  return caller.source === "desktop" && caller.replyAudience === "local_only" && caller.senderRole === "owner";
}

function resolveAuthorizedThreadIds(input: ScopedAwarenessInput): {
  readonly authorizedThreads: ReadonlyArray<{
    readonly thread: AgentAwarenessThread;
    readonly isProtected: boolean;
    readonly replyAudience: ReplyAudience;
  }>;
  readonly allowedThreadIds: ReadonlySet<string>;
  readonly snapshotThreadIds: ReadonlySet<string>;
} {
  const { caller, leader, snapshotThreads, excludeThreadId } = input;
  const ownerDmGrants = new Set(leader.ownerDmDesktopGrants);
  const threadsById = new Map<string, AgentAwarenessThread>();
  for (const thread of snapshotThreads) {
    threadsById.set(thread.id, thread);
  }
  const authorizedThreads: Array<{
    readonly thread: AgentAwarenessThread;
    readonly isProtected: boolean;
    readonly replyAudience: ReplyAudience;
  }> = [];
  const allowedThreadIds = new Set<string>();
  const snapshotThreadIds = new Set<string>();

  for (const thread of snapshotThreads) {
    snapshotThreadIds.add(thread.id);
    if (excludeThreadId && thread.id === excludeThreadId) continue;
    const resolvedAncestry = resolveSnapshotThreadAncestors(thread, threadsById);
    const ownership = classifyNavigatorTargetOwnership(
      {
        threadId: thread.id,
        projectId: thread.projectId,
        forkedFromThreadId: resolvedAncestry.forkedFromThreadId,
        parentThreadId: resolvedAncestry.parentThreadId,
        rootThreadId: resolvedAncestry.rootThreadId,
        ancestorThreadIds: resolvedAncestry.ancestorThreadIds,
      },
      input.leaderStore,
    );
    const isProtected = ownership.isProtected;
    const replyAudience = ownership.replyAudience;

    const decision = evaluateThreadAccess({
      caller,
      callerLeaderId: leader.id,
      callerThreadId: leader.pinnedThreadId,
      awarenessScope: leader.awarenessScope,
      ownerDmDesktopGrants: ownerDmGrants,
      imPolicy: leader.imPolicy,
      action: "status_read",
      target: {
        threadId: thread.id,
        projectId: thread.projectId,
        isProtected,
        isLeaderDesktop: ownership.isLeaderDesktop,
        replyAudience,
        leaderId: ownership.ownerLeaderId,
        connectionId: ownership.connectionId,
        chatId: ownership.chatId,
        parentThreadId: resolvedAncestry.parentThreadId ?? resolvedAncestry.forkedFromThreadId,
        rootThreadId: resolvedAncestry.rootThreadId,
      },
    });
    if (!decision.allowed) continue;

    allowedThreadIds.add(thread.id);
    authorizedThreads.push({ thread, isProtected, replyAudience });
  }

  return { authorizedThreads, allowedThreadIds, snapshotThreadIds };
}

function filterScopedPluginApprovals(input: {
  readonly caller: TurnExecutionContext;
  readonly leader: LeaderRecord;
  readonly allowedThreadIds: ReadonlySet<string>;
  readonly snapshotThreadIds: ReadonlySet<string>;
  readonly leaderStore: Pick<LeaderStore, "isProtectedThreadSync" | "getProtectedContextSync">;
  readonly pluginApprovals?: Pick<XtworkPluginApprovals, "list"> | undefined;
  readonly unlistedPluginApprovalTargets?: ReadonlyMap<string, NavigatorTargetThread> | undefined;
}): readonly PluginApprovalRequest[] {
  if (!isVerifiedDesktopOwnerCaller(input.caller) || !input.pluginApprovals) {
    return [];
  }
  const all = input.pluginApprovals.list();
  if (all.length === 0) return [];
  const ownerDmGrants = new Set(input.leader.ownerDmDesktopGrants);
  return all.filter((item) => {
    if (input.leader.pinnedThreadId && item.threadId === input.leader.pinnedThreadId) {
      return true;
    }
    if (input.allowedThreadIds.has(item.threadId)) {
      return true;
    }
    if (input.snapshotThreadIds.has(item.threadId)) {
      return false;
    }
    if (input.leaderStore.isProtectedThreadSync(item.threadId)) {
      return false;
    }
    const target = input.unlistedPluginApprovalTargets?.get(item.threadId) ?? {
      threadId: item.threadId,
    };
    const ownership = classifyNavigatorTargetOwnership(target, input.leaderStore);
    if (ownership.isProtected) {
      return false;
    }
    if (ownership.isLeaderDesktop || ownership.ownerLeaderId !== null) {
      return ownership.ownerLeaderId === input.leader.id;
    }
    const decision = evaluateThreadAccess({
      caller: input.caller,
      callerLeaderId: input.leader.id,
      callerThreadId: input.leader.pinnedThreadId,
      awarenessScope: input.leader.awarenessScope,
      ownerDmDesktopGrants: ownerDmGrants,
      imPolicy: input.leader.imPolicy,
      action: "status_read",
      target: {
        threadId: target.threadId,
        projectId: target.projectId ?? null,
        isProtected: ownership.isProtected,
        isLeaderDesktop: ownership.isLeaderDesktop,
        replyAudience: ownership.replyAudience,
        leaderId: ownership.ownerLeaderId,
        connectionId: ownership.connectionId,
        chatId: ownership.chatId,
        parentThreadId: target.parentThreadId ?? target.forkedFromThreadId ?? null,
        rootThreadId: target.rootThreadId ?? null,
      },
    });
    return decision.allowed;
  });
}

export function buildScopedAwareness(input: ScopedAwarenessInput): ScopedAwarenessView {
  const {
    caller,
    leader,
    snapshotSequence,
    projectTitleById,
    leaderStore,
    approvals,
    pluginApprovals,
  } = input;
  const environmentId = input.environmentId ?? EnvironmentId.make("local");

  const { authorizedThreads, allowedThreadIds, snapshotThreadIds } = resolveAuthorizedThreadIds(input);

  const approvalSummary = approvals.listStatusSummary(allowedThreadIds);
  const scopedPluginApprovals = filterScopedPluginApprovals({
    caller,
    leader,
    allowedThreadIds,
    snapshotThreadIds,
    leaderStore,
    pluginApprovals,
    unlistedPluginApprovalTargets: input.unlistedPluginApprovalTargets,
  });
  const pluginCountByThread: Record<string, number> = {};
  let pluginCountInThreads = 0;
  for (const req of scopedPluginApprovals) {
    if (!allowedThreadIds.has(req.threadId)) continue;
    pluginCountByThread[req.threadId] = (pluginCountByThread[req.threadId] ?? 0) + 1;
    pluginCountInThreads += 1;
  }

  const summaries: ScopedThreadSummary[] = [];
  let needsYouCount = 0;
  let startingCount = 0;
  let runningCount = 0;
  let waitingCount = 0;
  let completedCount = 0;
  let failedCount = 0;
  let latestCompletedThreadId: string | null = null;
  let latestCompletedRunId: string | null = null;
  let latestCompletedAtMs: number | null = null;

  for (const { thread, isProtected, replyAudience } of authorizedThreads) {
    const projectTitle = projectTitleById?.get(thread.projectId) ?? "本机对话";
    const projected = projectThreadAwarenessV2({
      environmentId,
      project: { title: projectTitle },
      thread,
    });
    const pendingForThread =
      (approvalSummary.countByThreadId[thread.id] ?? 0) + (pluginCountByThread[thread.id] ?? 0);

    if (!projected && pendingForThread === 0) continue;

    const phase: AgentAwarenessPhase =
      pendingForThread > 0 ? "waiting_for_approval" : (projected?.phase ?? "waiting_for_approval");
    const headline =
      pendingForThread > 0
        ? `等待批准 (${pendingForThread})`
        : (projected?.headline ?? "需要你决定");
    const updatedAt = projected?.updatedAt ?? new Date().toISOString();

    if (NEEDS_YOU_PHASES.has(phase)) needsYouCount += 1;
    if (phase === "starting") startingCount += 1;
    if (phase === "running" || phase === "starting") runningCount += 1;
    if (phase === "waiting_for_approval" || phase === "waiting_for_input") waitingCount += 1;
    if (phase === "completed") {
      completedCount += 1;
      if (thread.latestRunStopRequested !== true && thread.latestRunCompletedAt != null) {
        const completedMs = DateTime.toEpochMillis(thread.latestRunCompletedAt);
        const runId = thread.latestRunId ?? thread.id;
        if (
          latestCompletedAtMs === null ||
          completedMs > latestCompletedAtMs ||
          (completedMs === latestCompletedAtMs &&
            (latestCompletedThreadId === null ||
              thread.id > latestCompletedThreadId ||
              (thread.id === latestCompletedThreadId &&
                latestCompletedRunId !== null &&
                runId > latestCompletedRunId)))
        ) {
          latestCompletedAtMs = completedMs;
          latestCompletedThreadId = thread.id;
          latestCompletedRunId = runId;
        }
      }
    }
    if (phase === "failed") failedCount += 1;

    summaries.push({
      threadId: thread.id,
      projectId: thread.projectId,
      projectTitle,
      title: thread.title,
      phase,
      headline,
      ...(projected?.detail ? { detail: projected.detail } : {}),
      replyAudience,
      isProtected,
      updatedAt,
      pendingApprovalCount: pendingForThread,
    });
  }

  const rank = (phase: AgentAwarenessPhase) =>
    phase === "waiting_for_approval"
      ? 0
      : phase === "waiting_for_input"
        ? 1
        : phase === "failed"
          ? 2
          : phase === "running" || phase === "starting"
            ? 3
            : 4;
  summaries.sort((a, b) => rank(a.phase) - rank(b.phase) || b.updatedAt.localeCompare(a.updatedAt));

  const latestCompletedKey =
    latestCompletedThreadId !== null && latestCompletedRunId !== null && latestCompletedAtMs !== null
      ? `${latestCompletedThreadId}:${latestCompletedRunId}:${latestCompletedAtMs}`
      : null;

  return {
    snapshotSequence,
    needsYouCount,
    startingCount,
    runningCount,
    waitingCount,
    completedCount,
    failedCount,
    pendingApprovalCount: approvalSummary.totalCount + pluginCountInThreads,
    latestCompletedKey,
    latestCompletedAtMs,
    threads: summaries,
  };
}

export function buildCountsOnlyAwareness(input: ScopedAwarenessInput): CountsOnlyAwarenessView {
  const scoped = buildScopedAwareness(input);
  return {
    snapshotSequence: scoped.snapshotSequence,
    needsYouCount: scoped.needsYouCount,
    startingCount: scoped.startingCount,
    runningCount: scoped.runningCount,
    waitingCount: scoped.waitingCount,
    completedCount: scoped.completedCount,
    failedCount: scoped.failedCount,
    pendingApprovalCount: scoped.pendingApprovalCount,
    latestCompletedKey: scoped.latestCompletedKey,
    latestCompletedAtMs: scoped.latestCompletedAtMs,
  };
}

export function buildOwnerNeedsYou(input: {
  readonly caller: TurnExecutionContext;
  readonly leader: LeaderRecord;
  readonly snapshotSequence: number;
  readonly snapshotThreads: readonly AgentAwarenessThread[];
  readonly projectTitleById?: ReadonlyMap<string, string>;
  readonly leaderStore: Pick<LeaderStore, "isProtectedThreadSync" | "getProtectedContextSync">;
  readonly approvals: Pick<ImApprovals, "list" | "listStatusSummary">;
  readonly pluginApprovals?: Pick<XtworkPluginApprovals, "list"> | undefined;
  readonly unlistedPluginApprovalTargets?: ReadonlyMap<string, NavigatorTargetThread> | undefined;
  readonly environmentId?: EnvironmentId;
}): OwnerNeedsYouView {
  const scopedInput: ScopedAwarenessInput = {
    ...input,
    excludeThreadId: input.leader.pinnedThreadId,
  };
  const { allowedThreadIds, snapshotThreadIds } = resolveAuthorizedThreadIds(scopedInput);
  const awareness = buildScopedAwareness(scopedInput);
  const isVerifiedDesktopOwner = isVerifiedDesktopOwnerCaller(input.caller);
  const approvals = isVerifiedDesktopOwner
    ? input.approvals.list().filter((item) => item.leaderId === input.leader.id)
    : [];
  const pluginApprovals = filterScopedPluginApprovals({
    caller: input.caller,
    leader: input.leader,
    allowedThreadIds,
    snapshotThreadIds,
    leaderStore: input.leaderStore,
    pluginApprovals: input.pluginApprovals,
    unlistedPluginApprovalTargets: input.unlistedPluginApprovalTargets,
  });
  return { awareness, approvals, pluginApprovals };
}

export function redactDiagnosticText(raw: string): string {
  return raw
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]{8,}/giu, "Bearer [REDACTED]")
    .replace(/("(?:appSecret|secret|botSecret|token|accessToken|apiKey|authorization|password)"\s*:\s*")[^"]*(")/giu, "$1[REDACTED]$2")
    .replace(/\b(?:sk|cli|t3|xoxb|ghp)_[A-Za-z0-9_-]{8,}\b/gu, "[REDACTED_SECRET]")
    .replace(/\/Users\/[^/\s"']+/gu, "/Users/[REDACTED]")
    .replace(/\/home\/[^/\s"']+/gu, "/home/[REDACTED]")
    .replace(/[A-Za-z]:\\Users\\[^\\\s"']+/gu, "C:\\Users\\[REDACTED]");
}
