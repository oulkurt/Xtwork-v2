import { useSyncExternalStore } from "react";
import { readDesktopPrimaryBearerToken } from "../../environments/primary/desktopAuth";
import {
  readLeaderDirectorySnapshot,
  removeWorkThreadMeta,
  replaceWorkThreadMetaForOrigin,
  upsertWorkThreadMeta,
  workCardToDispatchedSummary,
} from "./leaderDirectoryStore";
import {
  createLeaderApiError,
  emitNavigatorsChanged,
  leaderApiRequest,
  type ContinueWorkTaskResponse,
  type PromoteWorkThreadResponse,
  type StopWorkTaskResponse,
  type WorkCard,
  type WorkCardDeliverable,
  type WorkCardOutcomeKind,
  type WorkCardReportState,
  type WorkCardSseEvent,
  type WorkCardWaitingReason,
  type WorkCardWorkspaceMode,
} from "./leaderTypes";

export interface ActiveReplyQuote {
  readonly taskId: string;
  readonly threadId: string;
  readonly title: string;
  readonly assigneeName: string;
  readonly originThreadId: string;
}

export interface ParsedWorkCardSseFrame {
  readonly event: string;
  readonly data: string;
}

export interface WorkCardsThreadSnapshot {
  readonly allCards: readonly WorkCard[];
  readonly connected: boolean;
  readonly initialized: boolean;
  readonly lastError: string | null;
}

interface WorkCardsReconnectConfig {
  readonly initialDelayMs: number;
  readonly maxDelayMs: number;
  readonly jitterMs: number;
}

const DEFAULT_RECONNECT_CONFIG: WorkCardsReconnectConfig = {
  initialDelayMs: 500,
  maxDelayMs: 15_000,
  jitterMs: 200,
};

let reconnectConfig: WorkCardsReconnectConfig = DEFAULT_RECONNECT_CONFIG;

const EMPTY_WORK_CARDS: readonly WorkCard[] = [];
const EMPTY_THREAD_SNAPSHOT: WorkCardsThreadSnapshot = {
  allCards: EMPTY_WORK_CARDS,
  connected: false,
  initialized: false,
  lastError: null,
};

interface ThreadStoreEntry {
  readonly key: string;
  readonly environmentId: string;
  readonly originThreadId: string;
  readonly cardsByTaskId: Map<string, WorkCard>;
  readonly orderByTaskId: Map<string, number>;
  readonly removedRevisionByTaskId: Map<string, number>;
  readonly cardsByMessageId: Map<string, readonly WorkCard[]>;
  readonly listeners: Set<() => void>;
  readonly messageListeners: Map<string, Set<() => void>>;
  nextOrder: number;
  snapshot: WorkCardsThreadSnapshot;
  refCount: number;
  closed: boolean;
  activeController: AbortController | null;
  streamStarted: boolean;
}

const entriesByKey = new Map<string, ThreadStoreEntry>();
const replyQuoteByThreadId = new Map<string, ActiveReplyQuote>();
const replyQuoteErrorByThreadId = new Map<string, string>();
const replyQuoteListenersByThreadId = new Map<string, Set<() => void>>();

function makeStoreKey(environmentId: string, originThreadId: string): string {
  return `${environmentId}\0${originThreadId}`;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function normalizeDeliverables(value: unknown): readonly WorkCardDeliverable[] {
  if (!Array.isArray(value)) return [];
  const out: WorkCardDeliverable[] = [];
  for (const item of value) {
    const rec = asRecord(item);
    if (!rec) continue;
    if (typeof rec.path === "string" && typeof rec.title === "string") {
      out.push({ path: rec.path, title: rec.title });
    }
  }
  return out;
}

function normalizeWorkspaceMode(value: unknown): WorkCardWorkspaceMode {
  return value === "read" ? "read" : "write";
}

function normalizeOutcomeKind(value: unknown): WorkCardOutcomeKind | null {
  if (
    value === "completed" ||
    value === "needs_user" ||
    value === "failed" ||
    value === "stopped"
  ) {
    return value;
  }
  return null;
}

function normalizeWaitingReason(value: unknown): WorkCardWaitingReason | null {
  if (
    value === "checkout_busy" ||
    value === "capacity" ||
    value === "navigator_paused" ||
    value === "preparing" ||
    value === "approval" ||
    value === "user_input" ||
    value === "stopping"
  ) {
    return value;
  }
  return null;
}

function normalizeReportState(value: unknown): WorkCardReportState {
  if (value === "pending" || value === "delivered" || value === "failed") {
    return value;
  }
  return null;
}

function normalizeStatus(value: unknown): WorkCard["status"] {
  if (
    value === "queued" ||
    value === "in_progress" ||
    value === "blocked" ||
    value === "done" ||
    value === "cancelled"
  ) {
    return value;
  }
  return "queued";
}

function parseWorkCard(raw: unknown): WorkCard | null {
  const rec = asRecord(raw);
  if (!rec) return null;
  if (
    typeof rec.taskId !== "string" ||
    rec.taskId.length === 0 ||
    typeof rec.threadId !== "string" ||
    typeof rec.originMessageId !== "string" ||
    typeof rec.title !== "string"
  ) {
    return null;
  }
  return {
    taskId: rec.taskId,
    threadId: rec.threadId,
    originMessageId: rec.originMessageId,
    dispatchGroupId: typeof rec.dispatchGroupId === "string" ? rec.dispatchGroupId : "",
    assigneeLeaderId: typeof rec.assigneeLeaderId === "string" ? rec.assigneeLeaderId : "",
    assigneeName: typeof rec.assigneeName === "string" ? rec.assigneeName : "",
    title: rec.title,
    projectId: typeof rec.projectId === "string" ? rec.projectId : null,
    projectTitle: typeof rec.projectTitle === "string" ? rec.projectTitle : "",
    isNoProject: Boolean(rec.isNoProject),
    workspaceMode: normalizeWorkspaceMode(rec.workspaceMode),
    status: normalizeStatus(rec.status),
    outcomeKind: normalizeOutcomeKind(rec.outcomeKind),
    waitingReason: normalizeWaitingReason(rec.waitingReason),
    resultSummary: typeof rec.resultSummary === "string" ? rec.resultSummary : null,
    blockedReason: typeof rec.blockedReason === "string" ? rec.blockedReason : null,
    deliverables: normalizeDeliverables(rec.deliverables),
    reportState: normalizeReportState(rec.reportState),
    revision: typeof rec.revision === "number" && Number.isFinite(rec.revision) ? rec.revision : 0,
  };
}

function deliverablesEqual(
  a: readonly WorkCardDeliverable[],
  b: readonly WorkCardDeliverable[],
): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i]!.path !== b[i]!.path || a[i]!.title !== b[i]!.title) return false;
  }
  return true;
}

function workCardEquals(a: WorkCard, b: WorkCard): boolean {
  return (
    a.taskId === b.taskId &&
    a.threadId === b.threadId &&
    a.originMessageId === b.originMessageId &&
    a.dispatchGroupId === b.dispatchGroupId &&
    a.assigneeLeaderId === b.assigneeLeaderId &&
    a.assigneeName === b.assigneeName &&
    a.title === b.title &&
    a.projectId === b.projectId &&
    a.projectTitle === b.projectTitle &&
    a.isNoProject === b.isNoProject &&
    a.workspaceMode === b.workspaceMode &&
    a.status === b.status &&
    a.outcomeKind === b.outcomeKind &&
    a.waitingReason === b.waitingReason &&
    a.resultSummary === b.resultSummary &&
    a.blockedReason === b.blockedReason &&
    a.reportState === b.reportState &&
    a.revision === b.revision &&
    deliverablesEqual(a.deliverables, b.deliverables)
  );
}

function workCardListsEqual(
  a: readonly WorkCard[] | undefined,
  b: readonly WorkCard[],
): boolean {
  if (!a) return b.length === 0;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (!workCardEquals(a[i]!, b[i]!)) return false;
  }
  return true;
}

export function parseWorkCardSseChunk(buffer: string): {
  readonly frames: readonly ParsedWorkCardSseFrame[];
  readonly remainder: string;
} {
  const normalized = buffer.replaceAll("\r\n", "\n");
  const blocks = normalized.split("\n\n");
  const remainder = blocks.pop() ?? "";
  const frames: ParsedWorkCardSseFrame[] = [];

  for (const block of blocks) {
    if (block.trim().length === 0) continue;
    let eventName = "message";
    const dataLines: string[] = [];

    for (const rawLine of block.split("\n")) {
      if (rawLine.startsWith(":")) continue;
      const colonIdx = rawLine.indexOf(":");
      const field = colonIdx === -1 ? rawLine : rawLine.slice(0, colonIdx);
      const rawValue = colonIdx === -1 ? "" : rawLine.slice(colonIdx + 1);
      const value = rawValue.startsWith(" ") ? rawValue.slice(1) : rawValue;

      if (field === "event") {
        eventName = value || "message";
      } else if (field === "data") {
        dataLines.push(value);
      }
    }

    if (dataLines.length > 0) {
      frames.push({
        event: eventName,
        data: dataLines.join("\n"),
      });
    }
  }

  return { frames, remainder };
}

export function parseWorkCardSseFrame(
  frame: ParsedWorkCardSseFrame,
): WorkCardSseEvent | null {
  if (frame.event === "heartbeat") {
    return { type: "heartbeat" };
  }
  const trimmed = frame.data.trim();
  if (!trimmed) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  const rec = asRecord(parsed);
  if (!rec) return null;
  if (frame.event === "snapshot" || rec.type === "snapshot") {
    if (!Array.isArray(rec.tasks)) return null;
    const tasks: WorkCard[] = [];
    for (const rawCard of rec.tasks) {
      const card = parseWorkCard(rawCard);
      if (card) tasks.push(card);
    }
    return { type: "snapshot", tasks };
  }
  if (frame.event === "upsert" || rec.type === "upsert") {
    const card = parseWorkCard(rec.task);
    if (!card) return null;
    return { type: "upsert", task: card };
  }
  if (frame.event === "remove" || rec.type === "remove") {
    if (typeof rec.taskId !== "string" || rec.taskId.length === 0) return null;
    const revision =
      typeof rec.revision === "number" && Number.isFinite(rec.revision) ? rec.revision : 0;
    return { type: "remove", taskId: rec.taskId, revision };
  }
  return null;
}

function getOrCreateEntry(environmentId: string, originThreadId: string): ThreadStoreEntry {
  const key = makeStoreKey(environmentId, originThreadId);
  const existing = entriesByKey.get(key);
  if (existing) return existing;
  const created: ThreadStoreEntry = {
    key,
    environmentId,
    originThreadId,
    cardsByTaskId: new Map(),
    orderByTaskId: new Map(),
    removedRevisionByTaskId: new Map(),
    cardsByMessageId: new Map(),
    listeners: new Set(),
    messageListeners: new Map(),
    nextOrder: 0,
    snapshot: EMPTY_THREAD_SNAPSHOT,
    refCount: 0,
    closed: false,
    activeController: null,
    streamStarted: false,
  };
  entriesByKey.set(key, created);
  return created;
}

function compareCardsInEntry(entry: ThreadStoreEntry, a: WorkCard, b: WorkCard): number {
  const orderA = entry.orderByTaskId.get(a.taskId) ?? Number.MAX_SAFE_INTEGER;
  const orderB = entry.orderByTaskId.get(b.taskId) ?? Number.MAX_SAFE_INTEGER;
  if (orderA !== orderB) return orderA - orderB;
  return a.taskId.localeCompare(b.taskId);
}

function notifyThreadListeners(entry: ThreadStoreEntry): void {
  for (const listener of entry.listeners) {
    listener();
  }
}

function notifyMessageListeners(entry: ThreadStoreEntry, messageId: string): void {
  const set = entry.messageListeners.get(messageId);
  if (!set) return;
  for (const listener of set) {
    listener();
  }
}

function rebuildAllCardsSnapshot(entry: ThreadStoreEntry, overrides?: Partial<WorkCardsThreadSnapshot>): void {
  const sorted = Array.from(entry.cardsByTaskId.values()).sort((a, b) =>
    compareCardsInEntry(entry, a, b),
  );
  const allCards = workCardListsEqual(entry.snapshot.allCards, sorted)
    ? entry.snapshot.allCards
    : sorted;
  const nextConnected = overrides?.connected ?? entry.snapshot.connected;
  const nextInitialized = overrides?.initialized ?? entry.snapshot.initialized;
  const nextLastError =
    overrides && "lastError" in overrides ? (overrides.lastError ?? null) : entry.snapshot.lastError;
  if (
    allCards === entry.snapshot.allCards &&
    nextConnected === entry.snapshot.connected &&
    nextInitialized === entry.snapshot.initialized &&
    nextLastError === entry.snapshot.lastError
  ) {
    return;
  }
  entry.snapshot = {
    allCards,
    connected: nextConnected,
    initialized: nextInitialized,
    lastError: nextLastError,
  };
  notifyThreadListeners(entry);
}

function rebuildMessageBucket(entry: ThreadStoreEntry, messageId: string): boolean {
  if (!messageId) return false;
  const nextCards = Array.from(entry.cardsByTaskId.values())
    .filter((card) => card.originMessageId === messageId)
    .sort((a, b) => compareCardsInEntry(entry, a, b));
  const prevCards = entry.cardsByMessageId.get(messageId);
  if (workCardListsEqual(prevCards, nextCards)) {
    return false;
  }
  if (nextCards.length === 0) {
    entry.cardsByMessageId.delete(messageId);
  } else {
    entry.cardsByMessageId.set(messageId, nextCards);
  }
  return true;
}

function applySnapshotEvent(entry: ThreadStoreEntry, tasks: readonly WorkCard[]): void {
  const affectedMessageIds = new Set<string>(entry.cardsByMessageId.keys());
  entry.cardsByTaskId.clear();
  entry.orderByTaskId.clear();
  entry.removedRevisionByTaskId.clear();
  entry.nextOrder = 0;

  for (const card of tasks) {
    entry.cardsByTaskId.set(card.taskId, card);
    entry.orderByTaskId.set(card.taskId, entry.nextOrder);
    entry.nextOrder += 1;
    if (card.originMessageId) {
      affectedMessageIds.add(card.originMessageId);
    }
  }

  const changedMessages: string[] = [];
  for (const messageId of affectedMessageIds) {
    if (rebuildMessageBucket(entry, messageId)) {
      changedMessages.push(messageId);
    }
  }

  replaceWorkThreadMetaForOrigin(entry.originThreadId, tasks);
  rebuildAllCardsSnapshot(entry, { initialized: true, lastError: null });
  for (const messageId of changedMessages) {
    notifyMessageListeners(entry, messageId);
  }
}

function applyUpsertEvent(entry: ThreadStoreEntry, card: WorkCard): void {
  const removedRev = entry.removedRevisionByTaskId.get(card.taskId);
  if (removedRev !== undefined && card.revision <= removedRev) {
    return;
  }
  const existing = entry.cardsByTaskId.get(card.taskId);
  if (existing && card.revision < existing.revision) {
    return;
  }
  if (existing && card.revision === existing.revision && workCardEquals(existing, card)) {
    return;
  }

  const prevMessageId = existing?.originMessageId ?? "";
  if (!entry.orderByTaskId.has(card.taskId)) {
    entry.orderByTaskId.set(card.taskId, entry.nextOrder);
    entry.nextOrder += 1;
  }
  entry.cardsByTaskId.set(card.taskId, card);
  if (removedRev !== undefined && card.revision > removedRev) {
    entry.removedRevisionByTaskId.delete(card.taskId);
  }

  const changedMessages: string[] = [];
  if (prevMessageId && prevMessageId !== card.originMessageId) {
    if (rebuildMessageBucket(entry, prevMessageId)) {
      changedMessages.push(prevMessageId);
    }
  }
  if (card.originMessageId && rebuildMessageBucket(entry, card.originMessageId)) {
    changedMessages.push(card.originMessageId);
  }

  const originLeaderId =
    readLeaderDirectorySnapshot().leaderByPinnedThreadId.get(entry.originThreadId)?.id ?? null;
  if (card.threadId) {
    upsertWorkThreadMeta(workCardToDispatchedSummary(card, entry.originThreadId, originLeaderId));
  }
  rebuildAllCardsSnapshot(entry, { initialized: true });
  for (const messageId of changedMessages) {
    notifyMessageListeners(entry, messageId);
  }
}

function applyRemoveEvent(entry: ThreadStoreEntry, taskId: string, revision: number): void {
  const existing = entry.cardsByTaskId.get(taskId);
  if (existing && revision < existing.revision) {
    return;
  }
  const prevRemovedRev = entry.removedRevisionByTaskId.get(taskId);
  if (prevRemovedRev !== undefined && revision <= prevRemovedRev) {
    return;
  }
  entry.removedRevisionByTaskId.set(taskId, revision);
  if (!existing) {
    return;
  }
  entry.cardsByTaskId.delete(taskId);
  const prevMessageId = existing.originMessageId;
  const bucketChanged = prevMessageId ? rebuildMessageBucket(entry, prevMessageId) : false;
  if (existing.threadId) {
    removeWorkThreadMeta(existing.threadId, { taskId, revision });
  }
  rebuildAllCardsSnapshot(entry);
  if (bucketChanged && prevMessageId) {
    notifyMessageListeners(entry, prevMessageId);
  }
}

export function applyWorkCardSseEvent(
  environmentId: string,
  originThreadId: string,
  event: WorkCardSseEvent,
): void {
  const entry = getOrCreateEntry(environmentId, originThreadId);
  if (event.type === "heartbeat") return;
  if (event.type === "snapshot") {
    applySnapshotEvent(entry, event.tasks);
    return;
  }
  if (event.type === "upsert") {
    applyUpsertEvent(entry, event.task);
    return;
  }
  if (event.type === "remove") {
    applyRemoveEvent(entry, event.taskId, event.revision);
  }
}

function sleepWithAbort(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted || ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = globalThis.setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      globalThis.clearTimeout(timer);
      resolve();
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function startEntryStream(entry: ThreadStoreEntry): void {
  if (entry.streamStarted) return;
  entry.streamStarted = true;
  entry.closed = false;

  const runLoop = async () => {
    let delayMs = reconnectConfig.initialDelayMs;

    while (!entry.closed && entry.refCount > 0) {
      const controller = new AbortController();
      entry.activeController = controller;
      try {
        const token = await readDesktopPrimaryBearerToken();
        if (entry.closed || entry.refCount <= 0) break;

        const headers: Record<string, string> = {
          Accept: "text/event-stream",
        };
        if (token) {
          headers.Authorization = `Bearer ${token}`;
        }

        const response = await fetch(
          `/api/xtwork/im/threads/${encodeURIComponent(entry.originThreadId)}/navigator-cards/events`,
          {
            method: "GET",
            headers,
            cache: "no-store",
            signal: controller.signal,
          },
        );

        if (!response.ok || !response.body) {
          throw createLeaderApiError(
            `工作卡片事件流连接失败 (HTTP ${response.status})`,
            response.status,
          );
        }

        delayMs = reconnectConfig.initialDelayMs;
        rebuildAllCardsSnapshot(entry, { connected: true, lastError: null });

        const reader = response.body.getReader();
        const decoder = new TextDecoder("utf-8");
        let buffer = "";

        while (!entry.closed && entry.refCount > 0) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const parsed = parseWorkCardSseChunk(buffer);
          buffer = parsed.remainder;
          for (const frame of parsed.frames) {
            const event = parseWorkCardSseFrame(frame);
            if (event) {
              applyWorkCardSseEvent(entry.environmentId, entry.originThreadId, event);
            }
          }
        }

        const trailing = `${buffer}${decoder.decode()}`;
        if (trailing.trim().length > 0) {
          const parsed = parseWorkCardSseChunk(`${trailing}\n\n`);
          for (const frame of parsed.frames) {
            const event = parseWorkCardSseFrame(frame);
            if (event) {
              applyWorkCardSseEvent(entry.environmentId, entry.originThreadId, event);
            }
          }
        }
      } catch (cause) {
        if (entry.closed || controller.signal.aborted || entry.refCount <= 0) {
          break;
        }
        const message = cause instanceof Error ? cause.message : "工作卡片实时连接已断开。";
        rebuildAllCardsSnapshot(entry, { connected: false, lastError: message });
      } finally {
        if (entry.activeController === controller) {
          entry.activeController = null;
        }
        if (entry.snapshot.connected) {
          rebuildAllCardsSnapshot(entry, { connected: false });
        }
      }

      if (entry.closed || entry.refCount <= 0) break;
      const waitController = new AbortController();
      entry.activeController = waitController;
      const jitter =
        reconnectConfig.jitterMs > 0
          ? Math.floor(Math.random() * reconnectConfig.jitterMs)
          : 0;
      await sleepWithAbort(delayMs + jitter, waitController.signal);
      if (entry.activeController === waitController) {
        entry.activeController = null;
      }
      delayMs = Math.min(reconnectConfig.maxDelayMs, Math.round(delayMs * 1.8));
    }

    entry.streamStarted = false;
  };

  void runLoop();
}

function stopEntryStream(entry: ThreadStoreEntry): void {
  entry.closed = true;
  entry.activeController?.abort();
  entry.activeController = null;
  entry.streamStarted = false;
  if (entry.snapshot.connected) {
    rebuildAllCardsSnapshot(entry, { connected: false });
  }
}

export function retainWorkCardsStream(
  environmentId: string,
  originThreadId: string,
): () => void {
  const entry = getOrCreateEntry(environmentId, originThreadId);
  entry.refCount += 1;
  if (entry.refCount === 1) {
    startEntryStream(entry);
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    entry.refCount = Math.max(0, entry.refCount - 1);
    if (entry.refCount === 0) {
      stopEntryStream(entry);
    }
  };
}

export function getWorkCardsForMessage(
  environmentId: string | null | undefined,
  originThreadId: string | null | undefined,
  messageId: string | null | undefined,
): readonly WorkCard[] {
  if (!environmentId || !originThreadId || !messageId) return EMPTY_WORK_CARDS;
  const entry = entriesByKey.get(makeStoreKey(environmentId, originThreadId));
  if (!entry) return EMPTY_WORK_CARDS;
  return entry.cardsByMessageId.get(messageId) ?? EMPTY_WORK_CARDS;
}

export function getWorkCardsThreadSnapshot(
  environmentId: string | null | undefined,
  originThreadId: string | null | undefined,
): WorkCardsThreadSnapshot {
  if (!environmentId || !originThreadId) return EMPTY_THREAD_SNAPSHOT;
  return entriesByKey.get(makeStoreKey(environmentId, originThreadId))?.snapshot ?? EMPTY_THREAD_SNAPSHOT;
}

export function subscribeWorkCardsForMessage(
  environmentId: string,
  originThreadId: string,
  messageId: string,
  listener: () => void,
): () => void {
  const entry = getOrCreateEntry(environmentId, originThreadId);
  let set = entry.messageListeners.get(messageId);
  if (!set) {
    set = new Set();
    entry.messageListeners.set(messageId, set);
  }
  set.add(listener);
  return () => {
    const current = entry.messageListeners.get(messageId);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) {
      entry.messageListeners.delete(messageId);
    }
  };
}

export function subscribeWorkCardsThread(
  environmentId: string,
  originThreadId: string,
  listener: () => void,
): () => void {
  const entry = getOrCreateEntry(environmentId, originThreadId);
  entry.listeners.add(listener);
  return () => {
    entry.listeners.delete(listener);
  };
}

export function useMessageWorkCards(
  environmentId: string | null | undefined,
  originThreadId: string | null | undefined,
  messageId: string | null | undefined,
): readonly WorkCard[] {
  return useSyncExternalStore(
    (onStoreChange) => {
      if (!environmentId || !originThreadId || !messageId) {
        return () => {};
      }
      return subscribeWorkCardsForMessage(environmentId, originThreadId, messageId, onStoreChange);
    },
    () => getWorkCardsForMessage(environmentId, originThreadId, messageId),
    () => EMPTY_WORK_CARDS,
  );
}

export function useThreadWorkCardsSnapshot(
  environmentId: string | null | undefined,
  originThreadId: string | null | undefined,
): WorkCardsThreadSnapshot {
  return useSyncExternalStore(
    (onStoreChange) => {
      if (!environmentId || !originThreadId) {
        return () => {};
      }
      return subscribeWorkCardsThread(environmentId, originThreadId, onStoreChange);
    },
    () => getWorkCardsThreadSnapshot(environmentId, originThreadId),
    () => EMPTY_THREAD_SNAPSHOT,
  );
}

function notifyReplyQuoteListeners(originThreadId: string): void {
  const listeners = replyQuoteListenersByThreadId.get(originThreadId);
  if (!listeners) return;
  for (const listener of listeners) {
    listener();
  }
}

export function emitFocusComposerEvent(originThreadId?: string): void {
  if (typeof window !== "undefined") {
    window.dispatchEvent(
      new CustomEvent("xtwork:focus-composer", {
        detail: originThreadId ? { threadId: originThreadId } : undefined,
      }),
    );
  }
}

export function setReplyQuote(quote: ActiveReplyQuote): void {
  const prev = replyQuoteByThreadId.get(quote.originThreadId);
  const hadError = replyQuoteErrorByThreadId.has(quote.originThreadId);
  replyQuoteErrorByThreadId.delete(quote.originThreadId);
  if (
    prev &&
    prev.taskId === quote.taskId &&
    prev.threadId === quote.threadId &&
    prev.title === quote.title &&
    prev.assigneeName === quote.assigneeName &&
    !hadError
  ) {
    emitFocusComposerEvent(quote.originThreadId);
    return;
  }
  replyQuoteByThreadId.set(quote.originThreadId, quote);
  notifyReplyQuoteListeners(quote.originThreadId);
  emitFocusComposerEvent(quote.originThreadId);
}

export function clearReplyQuote(originThreadId: string): void {
  const hadQuote = replyQuoteByThreadId.delete(originThreadId);
  const hadError = replyQuoteErrorByThreadId.delete(originThreadId);
  if (hadQuote || hadError) {
    notifyReplyQuoteListeners(originThreadId);
  }
}

export function setReplyQuoteError(originThreadId: string, error: string | null): void {
  const normalized = error && error.trim().length > 0 ? error.trim() : null;
  const prev = replyQuoteErrorByThreadId.get(originThreadId) ?? null;
  if (prev === normalized) return;
  if (normalized === null) {
    replyQuoteErrorByThreadId.delete(originThreadId);
  } else {
    replyQuoteErrorByThreadId.set(originThreadId, normalized);
  }
  notifyReplyQuoteListeners(originThreadId);
}

export function getActiveReplyQuote(
  originThreadId: string | null | undefined,
): ActiveReplyQuote | null {
  if (!originThreadId) return null;
  return replyQuoteByThreadId.get(originThreadId) ?? null;
}

export function getReplyQuoteError(originThreadId: string | null | undefined): string | null {
  if (!originThreadId) return null;
  return replyQuoteErrorByThreadId.get(originThreadId) ?? null;
}

function subscribeReplyQuote(originThreadId: string, listener: () => void): () => void {
  let set = replyQuoteListenersByThreadId.get(originThreadId);
  if (!set) {
    set = new Set();
    replyQuoteListenersByThreadId.set(originThreadId, set);
  }
  set.add(listener);
  return () => {
    const current = replyQuoteListenersByThreadId.get(originThreadId);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) {
      replyQuoteListenersByThreadId.delete(originThreadId);
    }
  };
}

export function useActiveReplyQuote(
  originThreadId: string | null | undefined,
): ActiveReplyQuote | null {
  return useSyncExternalStore(
    (onStoreChange) =>
      originThreadId ? subscribeReplyQuote(originThreadId, onStoreChange) : () => {},
    () => getActiveReplyQuote(originThreadId),
    () => null,
  );
}

export function useReplyQuoteError(
  originThreadId: string | null | undefined,
): string | null {
  return useSyncExternalStore(
    (onStoreChange) =>
      originThreadId ? subscribeReplyQuote(originThreadId, onStoreChange) : () => {},
    () => getReplyQuoteError(originThreadId),
    () => null,
  );
}

export function createClientRequestId(prefix = "req"): string {
  if (typeof globalThis.crypto !== "undefined" && typeof globalThis.crypto.getRandomValues === "function") {
    const bytes = new Uint8Array(12);
    globalThis.crypto.getRandomValues(bytes);
    let hex = "";
    for (const byte of bytes) {
      hex += byte.toString(16).padStart(2, "0");
    }
    return `${prefix}-${Date.now().toString(36)}-${hex}`;
  }
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function applyCardToMatchingEntries(
  originThreadId: string,
  card: WorkCard,
  environmentId?: string,
): void {
  if (environmentId) {
    applyWorkCardSseEvent(environmentId, originThreadId, { type: "upsert", task: card });
    return;
  }
  let matched = false;
  for (const entry of entriesByKey.values()) {
    if (entry.originThreadId === originThreadId) {
      applyUpsertEvent(entry, card);
      matched = true;
    }
  }
  if (!matched && card.threadId) {
    const originLeaderId =
      readLeaderDirectorySnapshot().leaderByPinnedThreadId.get(originThreadId)?.id ?? null;
    upsertWorkThreadMeta(workCardToDispatchedSummary(card, originThreadId, originLeaderId));
  }
}

export async function continueWorkTask(input: {
  readonly originThreadId: string;
  readonly taskId: string;
  readonly text: string;
  readonly clientRequestId: string;
  readonly environmentId?: string;
  readonly signal?: AbortSignal;
}): Promise<ContinueWorkTaskResponse> {
  const res = await leaderApiRequest<ContinueWorkTaskResponse>(
    `threads/${encodeURIComponent(input.originThreadId)}/tasks/${encodeURIComponent(input.taskId)}/continue`,
    {
      method: "POST",
      body: {
        text: input.text,
        clientRequestId: input.clientRequestId,
      },
      ...(input.signal ? { signal: input.signal } : {}),
    },
  );
  if (res.card) {
    const parsed = parseWorkCard(res.card);
    if (parsed) {
      applyCardToMatchingEntries(input.originThreadId, parsed, input.environmentId);
    }
  }
  return res;
}

export async function stopWorkTask(input: {
  readonly originThreadId: string;
  readonly taskId: string;
  readonly environmentId?: string;
  readonly signal?: AbortSignal;
}): Promise<StopWorkTaskResponse> {
  return leaderApiRequest<StopWorkTaskResponse>(
    `threads/${encodeURIComponent(input.originThreadId)}/tasks/${encodeURIComponent(input.taskId)}/stop`,
    {
      method: "POST",
      body: {},
      ...(input.signal ? { signal: input.signal } : {}),
    },
  );
}

export async function promoteWorkThread(input: {
  readonly originThreadId: string;
  readonly taskId: string;
  readonly environmentId?: string;
  readonly signal?: AbortSignal;
}): Promise<PromoteWorkThreadResponse> {
  const res = await leaderApiRequest<PromoteWorkThreadResponse>(
    `threads/${encodeURIComponent(input.originThreadId)}/tasks/${encodeURIComponent(input.taskId)}/promote`,
    {
      method: "POST",
      body: {},
      ...(input.signal ? { signal: input.signal } : {}),
    },
  );
  if (res.card) {
    const parsed = parseWorkCard(res.card);
    if (parsed) {
      applyCardToMatchingEntries(input.originThreadId, parsed, input.environmentId);
    }
  }
  emitNavigatorsChanged();
  return res;
}

export function configureWorkCardsStoreForTests(
  config: Partial<WorkCardsReconnectConfig>,
): void {
  reconnectConfig = {
    ...DEFAULT_RECONNECT_CONFIG,
    ...config,
  };
}

export function resetWorkCardsStoreForTests(): void {
  for (const entry of entriesByKey.values()) {
    stopEntryStream(entry);
    entry.refCount = 0;
  }
  entriesByKey.clear();
  const threadIds = new Set<string>([
    ...replyQuoteByThreadId.keys(),
    ...replyQuoteErrorByThreadId.keys(),
    ...replyQuoteListenersByThreadId.keys(),
  ]);
  replyQuoteByThreadId.clear();
  replyQuoteErrorByThreadId.clear();
  for (const threadId of threadIds) {
    notifyReplyQuoteListeners(threadId);
  }
  replyQuoteListenersByThreadId.clear();
  reconnectConfig = DEFAULT_RECONNECT_CONFIG;
}
