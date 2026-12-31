// @effect-diagnostics nodeBuiltinImport:off globalTimers:off globalDate:off globalDateInEffect:off globalJsonInEffect:off effectTryWithoutCatch:off globalErrorInEffectCatch:off globalErrorInEffectFailure:off effectFnOpportunity:off deterministicKeys:off matchBooleanToIsSuccess:off
import { EnvironmentId } from "@t3tools/contracts";
import { projectThreadAwarenessV2, type AgentAwarenessPhase } from "@t3tools/shared/agentAwareness";
import * as DateTime from "effect/DateTime";
import type { AgentAwarenessThread } from "../orchestration-v2/ProjectionStore.ts";
import {
  DEFAULT_LEADER_ID,
  evaluateThreadAccess,
  type ApprovalRequest,
  type ImApprovals,
  type ReplyAudience,
  type TurnExecutionContext,
} from "./XtworkImSecurity.ts";
import type { LeaderRecord, LeaderStore } from "./XtworkLeaderStore.ts";
import {
  deduplicateNeedsYouCount,
  type ProactivePendingTodoRecord,
} from "./XtworkProactiveNavigator.ts";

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

export interface ScopedAwarenessView {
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
  readonly threads: readonly ScopedThreadSummary[];
}

export interface OwnerNeedsYouView {
  readonly awareness: ScopedAwarenessView;
  readonly approvals: readonly ApprovalRequest[];
  readonly proactiveTodos: readonly ProactivePendingTodoRecord[];
}

const NEEDS_YOU_PHASES = new Set<AgentAwarenessPhase>(["waiting_for_input", "waiting_for_approval", "failed"]);

/**
 * Build a strictly audience-filtered cross-session status view from T3's atomic
 * `getAgentAwarenessSnapshot()` plus scoped `ImApprovals` counts.
 *
 * Enforces ADR-013 §3:
 * - Pre-filters threads via `evaluateThreadAccess(..., action: "status_read")` BEFORE counting,
 *   paging, or returning titles/blockers.
 * - Never exposes raw `ImApprovals.details` or approval actions in `status_read` output.
 * - Produces zero "read / delivered" side effects (unlike `thread_read`).
 */
export function buildScopedAwareness(input: {
  readonly caller: TurnExecutionContext;
  readonly leader: LeaderRecord;
  readonly snapshotSequence: number;
  readonly snapshotThreads: readonly AgentAwarenessThread[];
  readonly projectTitleById?: ReadonlyMap<string, string>;
  readonly leaderStore: Pick<LeaderStore, "isProtectedThreadSync" | "getProtectedContextSync">;
  readonly approvals: Pick<ImApprovals, "listStatusSummary">;
  readonly environmentId?: EnvironmentId;
  readonly excludeThreadId?: string | null;
  readonly excludeThreadIds?: ReadonlySet<string>;
}): ScopedAwarenessView {
  const {
    caller,
    leader,
    snapshotSequence,
    snapshotThreads,
    projectTitleById,
    leaderStore,
    approvals,
    excludeThreadId,
    excludeThreadIds,
  } = input;
  const environmentId = input.environmentId ?? EnvironmentId.make("local");
  const ownerDmGrants = new Set(leader.ownerDmDesktopGrants);

  // Step 1: Pre-filter visible threads BEFORE counting, projecting, or querying approval counts.
  const authorizedThreads: Array<{
    readonly thread: AgentAwarenessThread;
    readonly isProtected: boolean;
    readonly replyAudience: ReplyAudience;
  }> = [];
  const allowedThreadIds = new Set<string>();

  for (const thread of snapshotThreads) {
    if (excludeThreadId && thread.id === excludeThreadId) continue;
    if (excludeThreadIds?.has(thread.id)) continue;
    const isProtected = leaderStore.isProtectedThreadSync(thread.id);
    const protectedCtx = isProtected ? leaderStore.getProtectedContextSync(thread.id) : undefined;
    const replyAudience: ReplyAudience = protectedCtx?.replyAudience ?? (isProtected ? "group" : "local_only");

    const decision = evaluateThreadAccess({
      caller,
      callerLeaderId: leader.id,
      awarenessScope: leader.awarenessScope,
      ownerDmDesktopGrants: ownerDmGrants,
      imPolicy: leader.imPolicy,
      action: "status_read",
      target: {
        threadId: thread.id,
        projectId: thread.projectId,
        isProtected,
        replyAudience,
        leaderId: protectedCtx?.leaderId ?? (isProtected ? DEFAULT_LEADER_ID : null),
        connectionId: protectedCtx?.connectionId ?? null,
        chatId: protectedCtx?.chatId ?? null,
      },
    });
    if (!decision.allowed) continue;

    allowedThreadIds.add(thread.id);
    authorizedThreads.push({ thread, isProtected, replyAudience });
  }

  // Step 2: Aggregate IM approval COUNTS strictly over authorized threads (zero raw `details`).
  const approvalSummary = approvals.listStatusSummary(allowedThreadIds);

  // Step 3: Project phase via T3's `projectThreadAwarenessV2` and elevate threads with pending IM approvals.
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
    const pendingForThread = approvalSummary.countByThreadId[thread.id] ?? 0;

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
    pendingApprovalCount: approvalSummary.totalCount,
    latestCompletedKey,
    latestCompletedAtMs,
    threads: summaries,
  };
}

/**
 * Full Needs You payload for verified desktop Owner only: includes scoped awareness plus
 * raw `ImApprovals` entries belonging to this Leader so Owner can inspect args & approve.
 */
export function buildOwnerNeedsYou(input: {
  readonly caller: TurnExecutionContext;
  readonly leader: LeaderRecord;
  readonly snapshotSequence: number;
  readonly snapshotThreads: readonly AgentAwarenessThread[];
  readonly projectTitleById?: ReadonlyMap<string, string>;
  readonly leaderStore: Pick<LeaderStore, "isProtectedThreadSync" | "getProtectedContextSync">;
  readonly approvals: Pick<ImApprovals, "list" | "listStatusSummary">;
  readonly environmentId?: EnvironmentId;
  readonly excludeThreadIds?: ReadonlySet<string>;
  readonly proactiveTodos?: readonly ProactivePendingTodoRecord[];
}): OwnerNeedsYouView {
  const awareness = buildScopedAwareness({
    ...input,
    excludeThreadId: input.leader.pinnedThreadId,
    ...(input.excludeThreadIds ? { excludeThreadIds: input.excludeThreadIds } : {}),
  });
  const isVerifiedDesktopOwner =
    input.caller.source === "desktop" &&
    input.caller.replyAudience === "local_only" &&
    input.caller.senderRole === "owner";
  const approvals = isVerifiedDesktopOwner
    ? input.approvals.list().filter((item) => item.leaderId === input.leader.id)
    : [];
  const proactiveTodos = isVerifiedDesktopOwner
    ? (input.proactiveTodos ?? []).filter(
        (todo) =>
          todo.status === "pending" &&
          (todo.targetLeaderId === null || todo.targetLeaderId === input.leader.id),
      )
    : [];
  return { awareness, approvals, proactiveTodos };
}

export function computeDeduplicatedLeaderNeedsYouCount(input: {
  readonly awareness: Pick<ScopedAwarenessView, "threads">;
  readonly approvals: readonly Pick<ApprovalRequest, "id">[];
  readonly pausedPendingCount?: number;
  readonly blockedTaskIds?: Iterable<string>;
  readonly proactiveTodos?: readonly ProactivePendingTodoRecord[];
}): {
  readonly total: number;
  readonly extraProactiveTodoCount: number;
} {
  const existingNonApprovalNeedsYouThreadIds = new Set(
    input.awareness.threads
      .filter((thread) => thread.pendingApprovalCount === 0 && NEEDS_YOU_PHASES.has(thread.phase))
      .map((thread) => thread.threadId),
  );
  const existingApprovalRequestIds = new Set(input.approvals.map((item) => item.id));
  const existingBlockedTaskIds = new Set(input.blockedTaskIds ?? []);
  return deduplicateNeedsYouCount({
    pendingTodos: input.proactiveTodos ?? [],
    existingApprovalsCount: input.approvals.length,
    existingApprovalRequestIds,
    existingPausedPendingCount: input.pausedPendingCount ?? 0,
    existingNonApprovalNeedsYouThreadIds,
    existingBlockedTaskIds,
  });
}

/**
 * Redact tokens, secrets, and user home paths before exporting diagnostic snapshots (ADR-013 §4).
 */
export function redactDiagnosticText(raw: string): string {
  return raw
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]{8,}/giu, "Bearer [REDACTED]")
    .replace(/("(?:appSecret|secret|botSecret|token|accessToken|apiKey|authorization|password)"\s*:\s*")[^"]*(")/giu, "$1[REDACTED]$2")
    .replace(/\b(?:sk|cli|t3|xoxb|ghp)_[A-Za-z0-9_-]{8,}\b/gu, "[REDACTED_SECRET]")
    .replace(/\/Users\/[^/\s"']+/gu, "/Users/[REDACTED]")
    .replace(/\/home\/[^/\s"']+/gu, "/home/[REDACTED]")
    .replace(/[A-Za-z]:\\Users\\[^\\\s"']+/gu, "C:\\Users\\[REDACTED]");
}
