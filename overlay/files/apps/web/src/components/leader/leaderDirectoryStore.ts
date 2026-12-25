import { useSyncExternalStore } from "react";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import {
  INITIAL_LEADER_COMPLETION_STATE,
  acknowledgeLeaderCompletionState,
  stepLeaderCompletionState,
  type LeaderCompletionSignals,
  type LeaderCompletionState,
} from "./navigatorAvatarModel";
import {
  leaderApiRequest,
  leaderRequest,
  type DispatchedWorkThreadSummary,
  type LeaderListItem,
  type LeaderProfile,
  type LeaderTaskItem,
  type PrimaryLeaderResponse,
  type WorkCard,
} from "./leaderTypes";

export interface PromoteNavigatorTarget {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly projectId: ProjectId | null;
  readonly title: string;
}

export interface AssignTaskDialogTarget {
  readonly todoItemId?: string | null;
  readonly title: string;
  readonly description?: string;
  readonly tags?: readonly string[];
  readonly defaultLeaderId?: string | null;
}

export interface LeaderDirectorySnapshot {
  readonly items: readonly LeaderListItem[];
  readonly leaders: readonly LeaderProfile[];
  readonly pinnedThreadIds: ReadonlySet<string>;
  readonly pendingThreadMatches: readonly ((threadId: string) => boolean)[];
  readonly leaderByPinnedThreadId: ReadonlyMap<string, LeaderProfile>;
  readonly primaryLeaderId: string | null;
  readonly onboardingRequired: boolean | null;
  readonly workTaskByThreadId: ReadonlyMap<string, DispatchedWorkThreadSummary>;
  readonly workTasksLoaded: boolean;
  readonly loaded: boolean;
}

export const WORK_THREAD_ID_PREFIX = "xtwork-work-";
const LEADER_THREAD_ID_PREFIX = "xtwork-leader-";

const EMPTY_SNAPSHOT: LeaderDirectorySnapshot = {
  items: [],
  leaders: [],
  pinnedThreadIds: new Set(),
  pendingThreadMatches: [],
  leaderByPinnedThreadId: new Map(),
  primaryLeaderId: null,
  onboardingRequired: null,
  workTaskByThreadId: new Map(),
  workTasksLoaded: false,
  loaded: false,
};

let directorySnapshot: LeaderDirectorySnapshot = EMPTY_SNAPSHOT;
let directoryRequest = 0;
let appliedDirectoryRequest = 0;
let promoteDialogTarget: PromoteNavigatorTarget | null = null;
let assignTaskDialogTarget: AssignTaskDialogTarget | null = null;
let leadersLoadPromise: Promise<void> | null = null;
let workTasksLoadPromise: Promise<void> | null = null;

const maxRevisionByTaskId = new Map<string, number>();
const removedRevisionByTaskId = new Map<string, number>();
const completionStateByLeaderId = new Map<string, LeaderCompletionState>();
const completionListeners = new Set<() => void>();

function notifyCompletion() {
  for (const listener of completionListeners) listener();
}

export function readLeaderCompletionState(leaderId: string): LeaderCompletionState {
  return completionStateByLeaderId.get(leaderId) ?? INITIAL_LEADER_COMPLETION_STATE;
}

export function syncLeaderCompletionSignals(
  signals: LeaderCompletionSignals,
  nowMs: number = Date.now(),
): LeaderCompletionState {
  const prev = completionStateByLeaderId.get(signals.leaderId) ?? INITIAL_LEADER_COMPLETION_STATE;
  const next = stepLeaderCompletionState(prev, signals, nowMs);
  if (next !== prev || !completionStateByLeaderId.has(signals.leaderId)) {
    completionStateByLeaderId.set(signals.leaderId, next);
    notifyCompletion();
  }
  return next;
}

export function acknowledgeLeaderCompletion(leaderId: string): void {
  const prev = completionStateByLeaderId.get(leaderId);
  if (!prev) return;
  const next = acknowledgeLeaderCompletionState(prev);
  if (next === prev) return;
  completionStateByLeaderId.set(leaderId, next);
  notifyCompletion();
}

export function subscribeLeaderCompletion(listener: () => void): () => void {
  completionListeners.add(listener);
  return () => {
    completionListeners.delete(listener);
  };
}

export function isPrimaryDesktopEnvironment(
  environmentId: string | null | undefined,
  primaryEnvironmentId: string | null | undefined,
): boolean {
  return (
    typeof window !== "undefined" &&
    Boolean(window.desktopBridge) &&
    typeof environmentId === "string" &&
    environmentId.length > 0 &&
    typeof primaryEnvironmentId === "string" &&
    primaryEnvironmentId.length > 0 &&
    environmentId === primaryEnvironmentId
  );
}

const directoryListeners = new Set<() => void>();
const promoteListeners = new Set<() => void>();
const assignTaskListeners = new Set<() => void>();

function notifyDirectory() {
  for (const listener of directoryListeners) listener();
}

function notifyPromote() {
  for (const listener of promoteListeners) listener();
}

function notifyAssignTask() {
  for (const listener of assignTaskListeners) listener();
}

function workThreadSummaryEquals(
  a: DispatchedWorkThreadSummary,
  b: DispatchedWorkThreadSummary,
): boolean {
  return (
    a.taskId === b.taskId &&
    a.threadId === b.threadId &&
    a.title === b.title &&
    a.assigneeLeaderId === b.assigneeLeaderId &&
    a.assigneeName === b.assigneeName &&
    a.originLeaderId === b.originLeaderId &&
    a.originThreadId === b.originThreadId &&
    a.projectId === b.projectId &&
    a.status === b.status &&
    a.workspaceMode === b.workspaceMode &&
    a.waitingReason === b.waitingReason &&
    a.outcomeKind === b.outcomeKind &&
    a.revision === b.revision
  );
}

export function workCardToDispatchedSummary(
  card: WorkCard,
  originThreadId: string,
  originLeaderId: string | null = null,
): DispatchedWorkThreadSummary {
  return {
    taskId: card.taskId,
    threadId: card.threadId,
    title: card.title,
    assigneeLeaderId: card.assigneeLeaderId,
    assigneeName: card.assigneeName,
    originLeaderId,
    originThreadId,
    projectId: card.projectId,
    status: card.status,
    workspaceMode: card.workspaceMode,
    waitingReason: card.waitingReason,
    outcomeKind: card.outcomeKind,
    revision: card.revision,
  };
}

function leaderTaskToDispatchedSummary(
  task: LeaderTaskItem,
): DispatchedWorkThreadSummary | null {
  if (
    typeof task.threadId !== "string" ||
    task.threadId.length === 0 ||
    typeof task.originThreadId !== "string" ||
    task.originThreadId.length === 0
  ) {
    return null;
  }
  return {
    taskId: task.id,
    threadId: task.threadId,
    title: task.title,
    assigneeLeaderId: task.leaderId,
    assigneeName: task.leaderName || task.leaderId,
    originLeaderId: task.originLeaderId ?? null,
    originThreadId: task.originThreadId,
    projectId: task.projectId,
    status: task.status,
    workspaceMode: task.workspaceMode === "read" ? "read" : "write",
    waitingReason: task.waitingReason ?? null,
    outcomeKind: task.outcomeKind ?? null,
    revision: typeof task.revision === "number" && Number.isFinite(task.revision) ? task.revision : 0,
  };
}

export async function fetchLeaderDirectory(signal?: AbortSignal): Promise<readonly LeaderListItem[]> {
  const request = ++directoryRequest;
  const res = await leaderRequest<{ leaders: LeaderListItem[] }>("leaders", undefined, signal);
  if (!signal?.aborted && request > appliedDirectoryRequest && Array.isArray(res.leaders)) {
    setLeaderDirectorySnapshot(res.leaders, request);
  }
  return directorySnapshot.items;
}

export function setLeaderDirectorySnapshot(
  items: readonly LeaderListItem[],
  request = ++directoryRequest,
): void {
  appliedDirectoryRequest = request;
  const leaders = items.map((item) => item.leader);
  const pinnedThreadIds = new Set<string>();
  const leaderByPinnedThreadId = new Map<string, LeaderProfile>();
  for (const leader of leaders) {
    if (leader.status !== "archived" && leader.pinnedThreadId) {
      pinnedThreadIds.add(leader.pinnedThreadId);
      leaderByPinnedThreadId.set(leader.pinnedThreadId, leader);
    }
  }
  directorySnapshot = {
    ...directorySnapshot,
    items,
    leaders,
    pinnedThreadIds,
    leaderByPinnedThreadId,
    loaded: true,
  };
  notifyDirectory();
}

export function upsertDirectoryLeader(leader: LeaderProfile): void {
  const { items } = directorySnapshot;
  const current = items.find((item) => item.leader.id === leader.id);
  if (current) {
    setLeaderDirectorySnapshot(items.map((item) => (item === current ? { ...item, leader } : item)));
    return;
  }
  setLeaderDirectorySnapshot([
    ...items,
    {
      leader,
      bindings: [],
      connections: [],
      needsYouCount: 0,
      runningCount: 0,
      pendingApprovalCount: 0,
      pausedPendingCount: 0,
    },
  ]);
}

export function beginLeaderThreadOpen(leaderId: string | null, existing: ReadonlyMap<string, unknown>) {
  const prefix = leaderId ? `${LEADER_THREAD_ID_PREFIX}${leaderId}-` : LEADER_THREAD_ID_PREFIX;
  const matches = (threadId: string) => threadId.startsWith(prefix) && !existing.has(threadId);
  directorySnapshot = {
    ...directorySnapshot,
    pendingThreadMatches: [...directorySnapshot.pendingThreadMatches, matches],
  };
  notifyDirectory();
  return () => {
    directorySnapshot = {
      ...directorySnapshot,
      pendingThreadMatches: directorySnapshot.pendingThreadMatches.filter((match) => match !== matches),
    };
    notifyDirectory();
  };
}

export function setPrimaryLeaderState(state: {
  readonly primaryLeaderId: string | null;
  readonly onboardingRequired: boolean | null;
}): void {
  if (
    directorySnapshot.primaryLeaderId === state.primaryLeaderId &&
    directorySnapshot.onboardingRequired === state.onboardingRequired
  ) {
    return;
  }
  directorySnapshot = {
    ...directorySnapshot,
    primaryLeaderId: state.primaryLeaderId,
    onboardingRequired: state.onboardingRequired,
  };
  notifyDirectory();
}

export async function fetchPrimaryLeaderState(
  signal?: AbortSignal,
): Promise<PrimaryLeaderResponse | null> {
  const previousId = directorySnapshot.primaryLeaderId;
  const raw = await leaderApiRequest<Partial<PrimaryLeaderResponse>>("leaders/primary", {
    method: "GET",
    ...(signal ? { signal } : {}),
  });
  const hasExplicitPrimary =
    raw.primaryLeaderId === null || typeof raw.primaryLeaderId === "string";
  const hasExplicitOnboarding = typeof raw.onboardingRequired === "boolean";
  if (!hasExplicitPrimary && !hasExplicitOnboarding) {
    return null;
  }
  const primaryLeaderId =
    typeof raw.primaryLeaderId === "string" && raw.primaryLeaderId.trim().length > 0
      ? raw.primaryLeaderId
      : null;
  const onboardingRequired = hasExplicitOnboarding
    ? raw.onboardingRequired!
    : primaryLeaderId === null;
  const normalized: PrimaryLeaderResponse = {
    primaryLeaderId,
    leader: raw.leader ?? null,
    onboardingRequired,
  };
  if (!signal?.aborted && previousId === directorySnapshot.primaryLeaderId) {
    setPrimaryLeaderState({
      primaryLeaderId: normalized.primaryLeaderId,
      onboardingRequired: normalized.onboardingRequired,
    });
  }
  return normalized;
}

export async function fetchDispatchedWorkThreads(
  signal?: AbortSignal,
): Promise<readonly DispatchedWorkThreadSummary[]> {
  const res = await leaderApiRequest<{ readonly tasks?: readonly LeaderTaskItem[] }>("tasks", {
    method: "GET",
    ...(signal ? { signal } : {}),
  });
  const summaries: DispatchedWorkThreadSummary[] = [];
  if (Array.isArray(res.tasks)) {
    for (const task of res.tasks) {
      const summary = leaderTaskToDispatchedSummary(task);
      if (summary) summaries.push(summary);
    }
  }
  if (summaries.length > 0) {
    upsertWorkThreadMetaBatch(summaries);
  }
  if (!directorySnapshot.workTasksLoaded) {
    directorySnapshot = {
      ...directorySnapshot,
      workTasksLoaded: true,
    };
    notifyDirectory();
  }
  return summaries;
}

export function setWorkTasksLoaded(loaded: boolean): void {
  if (directorySnapshot.workTasksLoaded === loaded) return;
  directorySnapshot = {
    ...directorySnapshot,
    workTasksLoaded: loaded,
  };
  notifyDirectory();
}

export function upsertWorkThreadMeta(summary: DispatchedWorkThreadSummary): void {
  upsertWorkThreadMetaBatch([summary]);
}

export function upsertWorkThreadMetaBatch(
  summaries: readonly DispatchedWorkThreadSummary[],
): void {
  if (summaries.length === 0) return;
  let nextMap: Map<string, DispatchedWorkThreadSummary> | null = null;
  for (const summary of summaries) {
    const removedRev = removedRevisionByTaskId.get(summary.taskId);
    if (removedRev !== undefined && summary.revision <= removedRev) {
      continue;
    }
    const maxRev = maxRevisionByTaskId.get(summary.taskId);
    if (maxRev !== undefined && summary.revision < maxRev) {
      continue;
    }
    const currentMap = nextMap ?? directorySnapshot.workTaskByThreadId;
    const existing = currentMap.get(summary.threadId);
    if (
      existing &&
      existing.taskId === summary.taskId &&
      summary.revision < existing.revision
    ) {
      continue;
    }
    maxRevisionByTaskId.set(
      summary.taskId,
      maxRev !== undefined ? Math.max(maxRev, summary.revision) : summary.revision,
    );
    if (removedRev !== undefined && summary.revision > removedRev) {
      removedRevisionByTaskId.delete(summary.taskId);
    }
    const merged: DispatchedWorkThreadSummary =
      existing && existing.taskId === summary.taskId && summary.originLeaderId === null
        ? { ...summary, originLeaderId: existing.originLeaderId }
        : summary;
    if (existing && workThreadSummaryEquals(existing, merged)) {
      continue;
    }
    if (!nextMap) {
      nextMap = new Map(directorySnapshot.workTaskByThreadId);
    }
    nextMap.set(merged.threadId, merged);
  }
  if (!nextMap) return;
  directorySnapshot = {
    ...directorySnapshot,
    workTaskByThreadId: nextMap,
  };
  notifyDirectory();
}

export function removeWorkThreadMeta(
  threadId: string,
  options?: { readonly taskId?: string; readonly revision?: number },
): void {
  let resolvedThreadId = threadId;
  let existing = resolvedThreadId ? directorySnapshot.workTaskByThreadId.get(resolvedThreadId) : undefined;
  if (!existing && options?.taskId) {
    for (const [candidateThreadId, candidate] of directorySnapshot.workTaskByThreadId.entries()) {
      if (candidate.taskId === options.taskId) {
        resolvedThreadId = candidateThreadId;
        existing = candidate;
        break;
      }
    }
  }

  const targetTaskId = options?.taskId ?? existing?.taskId;
  const targetRevision = options?.revision;

  if (targetTaskId && targetRevision !== undefined) {
    const maxRev = maxRevisionByTaskId.get(targetTaskId);
    if (maxRev !== undefined && targetRevision < maxRev) {
      return;
    }
    if (existing && existing.taskId === targetTaskId && targetRevision < existing.revision) {
      return;
    }
    const prevRemoved = removedRevisionByTaskId.get(targetTaskId);
    removedRevisionByTaskId.set(
      targetTaskId,
      prevRemoved !== undefined ? Math.max(prevRemoved, targetRevision) : targetRevision,
    );
    maxRevisionByTaskId.set(
      targetTaskId,
      maxRev !== undefined ? Math.max(maxRev, targetRevision) : targetRevision,
    );
  } else if (existing && targetTaskId) {
    const prevRemoved = removedRevisionByTaskId.get(targetTaskId);
    removedRevisionByTaskId.set(
      targetTaskId,
      prevRemoved !== undefined ? Math.max(prevRemoved, existing.revision) : existing.revision,
    );
    const maxRev = maxRevisionByTaskId.get(targetTaskId);
    maxRevisionByTaskId.set(
      targetTaskId,
      maxRev !== undefined ? Math.max(maxRev, existing.revision) : existing.revision,
    );
  }

  if (!existing || !resolvedThreadId) return;
  if (options?.taskId && existing.taskId !== options.taskId) return;
  if (options?.revision !== undefined && options.revision < existing.revision) return;
  const nextMap = new Map(directorySnapshot.workTaskByThreadId);
  nextMap.delete(resolvedThreadId);
  directorySnapshot = {
    ...directorySnapshot,
    workTaskByThreadId: nextMap,
  };
  notifyDirectory();
}

export function replaceWorkThreadMetaForOrigin(
  originThreadId: string,
  cards: readonly WorkCard[],
): void {
  const originLeaderId =
    directorySnapshot.leaderByPinnedThreadId.get(originThreadId)?.id ?? null;
  const nextByThread = new Map<string, DispatchedWorkThreadSummary>();
  for (const card of cards) {
    if (!card.threadId) continue;
    const prevMax = maxRevisionByTaskId.get(card.taskId);
    maxRevisionByTaskId.set(
      card.taskId,
      prevMax !== undefined ? Math.max(prevMax, card.revision) : card.revision,
    );
    removedRevisionByTaskId.delete(card.taskId);
    nextByThread.set(
      card.threadId,
      workCardToDispatchedSummary(card, originThreadId, originLeaderId),
    );
  }
  let changed = false;
  const nextMap = new Map<string, DispatchedWorkThreadSummary>();
  for (const [threadId, existing] of directorySnapshot.workTaskByThreadId.entries()) {
    if (existing.originThreadId !== originThreadId) {
      nextMap.set(threadId, existing);
      continue;
    }
    const replacement = nextByThread.get(threadId);
    if (!replacement) {
      changed = true;
      continue;
    }
    const merged =
      replacement.originLeaderId === null && existing.originLeaderId !== null
        ? { ...replacement, originLeaderId: existing.originLeaderId }
        : replacement;
    if (workThreadSummaryEquals(existing, merged)) {
      nextMap.set(threadId, existing);
    } else {
      nextMap.set(threadId, merged);
      changed = true;
    }
    nextByThread.delete(threadId);
  }
  for (const [threadId, added] of nextByThread.entries()) {
    nextMap.set(threadId, added);
    changed = true;
  }
  if (!changed) return;
  directorySnapshot = {
    ...directorySnapshot,
    workTaskByThreadId: nextMap,
  };
  notifyDirectory();
}

export function getWorkThreadMeta(
  threadId: string | null | undefined,
): DispatchedWorkThreadSummary | null {
  if (!threadId) return null;
  return directorySnapshot.workTaskByThreadId.get(threadId) ?? null;
}

export function isDispatchedWorkThread(threadId: string | null | undefined): boolean {
  if (!threadId) return false;
  return threadId.startsWith(WORK_THREAD_ID_PREFIX) || getWorkThreadMeta(threadId) !== null;
}

export function canPromoteThreadToNavigator(input: {
  readonly environmentId: string | null | undefined;
  readonly primaryEnvironmentId: string | null | undefined;
  readonly threadId: string | null | undefined;
}): boolean {
  if (!isPrimaryDesktopEnvironment(input.environmentId, input.primaryEnvironmentId)) {
    return false;
  }
  if (!input.threadId) return false;
  if (!directorySnapshot.workTasksLoaded) return false;
  if (isLeaderPinnedThreadId(input.threadId)) return false;
  if (isDispatchedWorkThread(input.threadId)) return false;
  if (input.threadId.startsWith("xtwork-im-")) return false;
  return true;
}

export function resetLeaderDirectorySnapshotForTests(): void {
  appliedDirectoryRequest = ++directoryRequest;
  directorySnapshot = EMPTY_SNAPSHOT;
  promoteDialogTarget = null;
  assignTaskDialogTarget = null;
  leadersLoadPromise = null;
  workTasksLoadPromise = null;
  maxRevisionByTaskId.clear();
  removedRevisionByTaskId.clear();
  completionStateByLeaderId.clear();
  notifyDirectory();
  notifyPromote();
  notifyAssignTask();
  notifyCompletion();
}

export function readLeaderDirectorySnapshot(): LeaderDirectorySnapshot {
  return directorySnapshot;
}

export function isLeaderPinnedThreadId(threadId: string | null | undefined): boolean {
  if (!threadId) return false;
  return directorySnapshot.pinnedThreadIds.has(threadId) || threadId.startsWith(LEADER_THREAD_ID_PREFIX);
}

export function getLeaderByPinnedThreadId(threadId: string | null | undefined): LeaderProfile | null {
  if (!threadId) return null;
  return directorySnapshot.leaderByPinnedThreadId.get(threadId) ?? null;
}

export function ensureLeaderDirectoryLoaded(): void {
  if (typeof window === "undefined" || !window.desktopBridge) return;
  if (!directorySnapshot.loaded && !leadersLoadPromise) {
    leadersLoadPromise = Promise.allSettled([
      fetchLeaderDirectory(),
      fetchPrimaryLeaderState(),
    ])
      .then(() => undefined)
      .finally(() => {
        leadersLoadPromise = null;
      });
  }
  if (!directorySnapshot.workTasksLoaded && !workTasksLoadPromise) {
    workTasksLoadPromise = fetchDispatchedWorkThreads()
      .then(() => undefined)
      .catch(() => undefined)
      .finally(() => {
        workTasksLoadPromise = null;
      });
  }
}

function subscribeDirectory(listener: () => void): () => void {
  directoryListeners.add(listener);
  return () => {
    directoryListeners.delete(listener);
  };
}

export function useLeaderDirectory(): LeaderDirectorySnapshot {
  return useSyncExternalStore(
    subscribeDirectory,
    readLeaderDirectorySnapshot,
    () => EMPTY_SNAPSHOT,
  );
}

export function useDispatchedWorkThreadMeta(
  threadId: string | null | undefined,
): DispatchedWorkThreadSummary | null {
  return useSyncExternalStore(
    subscribeDirectory,
    () => (threadId ? directorySnapshot.workTaskByThreadId.get(threadId) ?? null : null),
    () => null,
  );
}

export function openPromoteNavigatorDialog(target: PromoteNavigatorTarget): void {
  promoteDialogTarget = target;
  notifyPromote();
}

export function closePromoteNavigatorDialog(): void {
  if (promoteDialogTarget === null) return;
  promoteDialogTarget = null;
  notifyPromote();
}

function subscribePromote(listener: () => void): () => void {
  promoteListeners.add(listener);
  return () => {
    promoteListeners.delete(listener);
  };
}

export function usePromoteNavigatorDialogState(): PromoteNavigatorTarget | null {
  return useSyncExternalStore(
    subscribePromote,
    () => promoteDialogTarget,
    () => null,
  );
}

export function openAssignTaskDialog(target: AssignTaskDialogTarget): void {
  assignTaskDialogTarget = target;
  notifyAssignTask();
}

export function closeAssignTaskDialog(): void {
  if (assignTaskDialogTarget === null) return;
  assignTaskDialogTarget = null;
  notifyAssignTask();
}

function subscribeAssignTask(listener: () => void): () => void {
  assignTaskListeners.add(listener);
  return () => {
    assignTaskListeners.delete(listener);
  };
}

export function useAssignTaskDialogState(): AssignTaskDialogTarget | null {
  return useSyncExternalStore(
    subscribeAssignTask,
    () => assignTaskDialogTarget,
    () => null,
  );
}
