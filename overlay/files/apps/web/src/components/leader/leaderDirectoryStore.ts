import { useSyncExternalStore } from "react";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { leaderRequest, type LeaderListItem, type LeaderProfile } from "./leaderTypes";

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

interface LeaderDirectorySnapshot {
  readonly items: readonly LeaderListItem[];
  readonly leaders: readonly LeaderProfile[];
  readonly pinnedThreadIds: ReadonlySet<string>;
  readonly leaderByPinnedThreadId: ReadonlyMap<string, LeaderProfile>;
  readonly loaded: boolean;
}

const EMPTY_SNAPSHOT: LeaderDirectorySnapshot = {
  items: [],
  leaders: [],
  pinnedThreadIds: new Set(),
  leaderByPinnedThreadId: new Map(),
  loaded: false,
};

let directorySnapshot: LeaderDirectorySnapshot = EMPTY_SNAPSHOT;
let promoteDialogTarget: PromoteNavigatorTarget | null = null;
let assignTaskDialogTarget: AssignTaskDialogTarget | null = null;
let loadPromise: Promise<void> | null = null;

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

export function setLeaderDirectorySnapshot(items: readonly LeaderListItem[]): void {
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
    items,
    leaders,
    pinnedThreadIds,
    leaderByPinnedThreadId,
    loaded: true,
  };
  notifyDirectory();
}

export function resetLeaderDirectorySnapshotForTests(): void {
  directorySnapshot = EMPTY_SNAPSHOT;
  promoteDialogTarget = null;
  assignTaskDialogTarget = null;
  loadPromise = null;
  notifyDirectory();
  notifyPromote();
  notifyAssignTask();
}

export function readLeaderDirectorySnapshot(): LeaderDirectorySnapshot {
  return directorySnapshot;
}

export function isLeaderPinnedThreadId(threadId: string | null | undefined): boolean {
  if (!threadId) return false;
  return directorySnapshot.pinnedThreadIds.has(threadId) || threadId.startsWith("xtwork-leader-");
}

export function getLeaderByPinnedThreadId(threadId: string | null | undefined): LeaderProfile | null {
  if (!threadId) return null;
  return directorySnapshot.leaderByPinnedThreadId.get(threadId) ?? null;
}

export function ensureLeaderDirectoryLoaded(): void {
  if (typeof window === "undefined" || !window.desktopBridge) return;
  if (directorySnapshot.loaded || loadPromise) return;
  loadPromise = leaderRequest<{ leaders?: LeaderListItem[] }>("leaders")
    .then((res) => {
      if (Array.isArray(res.leaders)) {
        setLeaderDirectorySnapshot(res.leaders);
      }
    })
    .catch(() => {})
    .finally(() => {
      loadPromise = null;
    });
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
