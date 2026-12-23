import { useEffect, useSyncExternalStore } from "react";
import type { ModelChannelsStateView } from "../settings/XtworkModelChannelsSettings";
import {
  loadModelChannels,
  resolveCompanySyncOutcome,
  syncCompanyModels,
} from "./modelChannelsApi";

export const MODEL_CHANNELS_CHANGED_EVENT = "xtwork:model-channels-changed";

export interface ModelChannelsStoreSnapshot {
  readonly state: ModelChannelsStateView | null;
  readonly loaded: boolean;
  readonly loading: boolean;
  readonly loadError: string | null;
  readonly syncingCompany: boolean;
  readonly lastSyncError: string | null;
  readonly version: number;
}

const INITIAL_SNAPSHOT: ModelChannelsStoreSnapshot = {
  state: null,
  loaded: false,
  loading: false,
  loadError: null,
  syncingCompany: false,
  lastSyncError: null,
  version: 0,
};

let snapshot: ModelChannelsStoreSnapshot = INITIAL_SNAPSHOT;
let activeController: AbortController | null = null;
let fetchSeq = 0;
let windowListenerAttached = false;
const listeners = new Set<() => void>();

function notify() {
  for (const listener of listeners) listener();
}

function setSnapshot(next: ModelChannelsStoreSnapshot) {
  snapshot = next;
  notify();
}

function isDesktopBridgeAvailable(): boolean {
  return typeof window !== "undefined" && Boolean(window.desktopBridge);
}

export function emitModelChannelsChanged(): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent(MODEL_CHANNELS_CHANGED_EVENT));
}

export function readModelChannelsStoreSnapshot(): ModelChannelsStoreSnapshot {
  return snapshot;
}

export function applyModelChannelsState(nextState: ModelChannelsStateView): void {
  activeController?.abort();
  activeController = null;
  fetchSeq += 1;
  setSnapshot({
    ...snapshot,
    state: nextState,
    loaded: true,
    loading: false,
    loadError: null,
    syncingCompany: false,
    lastSyncError: nextState.companyAuth.error?.trim() || null,
    version: snapshot.version + 1,
  });
}

export async function refreshModelChannelsState(): Promise<ModelChannelsStateView | null> {
  if (!isDesktopBridgeAvailable()) return null;
  activeController?.abort();
  const controller = new AbortController();
  activeController = controller;
  const seq = ++fetchSeq;
  setSnapshot({
    ...snapshot,
    loading: true,
    loadError: null,
  });
  try {
    const nextState = await loadModelChannels(controller.signal);
    if (controller.signal.aborted || seq !== fetchSeq) return null;
    setSnapshot({
      ...snapshot,
      state: nextState,
      loaded: true,
      loading: false,
      loadError: null,
      lastSyncError: nextState.companyAuth.error ? nextState.companyAuth.error : null,
      version: snapshot.version + 1,
    });
    return nextState;
  } catch (cause) {
    if (controller.signal.aborted || seq !== fetchSeq) return null;
    const message = cause instanceof Error ? cause.message : "读取模型渠道状态失败";
    setSnapshot({
      ...snapshot,
      loaded: true,
      loading: false,
      loadError: message,
      version: snapshot.version + 1,
    });
    return null;
  }
}

export async function syncCompanyModelsFromClient(): Promise<{
  readonly ok: boolean;
  readonly state: ModelChannelsStateView | null;
  readonly error: string | null;
}> {
  if (!isDesktopBridgeAvailable()) {
    return { ok: false, state: null, error: "仅在桌面客户端可用" };
  }
  if (snapshot.syncingCompany) {
    return { ok: false, state: snapshot.state, error: null };
  }
  setSnapshot({
    ...snapshot,
    syncingCompany: true,
    lastSyncError: null,
  });
  try {
    const result = await syncCompanyModels();
    const nextState = result.state;
    const outcome = resolveCompanySyncOutcome(result);
    const eligible = nextState.companyAccess?.eligible === true;
    setSnapshot({
      ...snapshot,
      state: nextState,
      loaded: true,
      loading: false,
      loadError: null,
      syncingCompany: false,
      lastSyncError: eligible ? outcome.error : null,
      version: snapshot.version + 1,
    });
    emitModelChannelsChanged();
    return { ok: outcome.ok, state: nextState, error: outcome.error };
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : "同步公司模型失败，请稍后重试。";
    const refreshed = await loadModelChannels(new AbortController().signal).catch(() => null);
    const nextState = refreshed ?? snapshot.state;
    const eligible = nextState?.companyAccess?.eligible === true;
    setSnapshot({
      ...snapshot,
      state: nextState,
      loaded: refreshed ? true : snapshot.loaded,
      loading: false,
      syncingCompany: false,
      lastSyncError: eligible ? message : null,
      version: snapshot.version + 1,
    });
    if (refreshed) {
      emitModelChannelsChanged();
    }
    return { ok: false, state: nextState, error: message };
  }
}

export function setModelChannelsStoreForTests(next: Partial<ModelChannelsStoreSnapshot>): void {
  setSnapshot({
    ...snapshot,
    ...next,
    version: snapshot.version + 1,
  });
}

export function resetModelChannelsStoreForTests(): void {
  activeController?.abort();
  activeController = null;
  fetchSeq += 1;
  snapshot = INITIAL_SNAPSHOT;
  notify();
}

function attachWindowListener() {
  if (windowListenerAttached || typeof window === "undefined") return;
  windowListenerAttached = true;
  window.addEventListener(MODEL_CHANNELS_CHANGED_EVENT, () => {
    void refreshModelChannelsState();
  });
}

function subscribe(listener: () => void) {
  attachWindowListener();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useModelChannelsState(
  enabled: boolean,
  refreshTrigger?: string | number | null,
): ModelChannelsStoreSnapshot {
  const current = useSyncExternalStore(subscribe, readModelChannelsStoreSnapshot, () => INITIAL_SNAPSHOT);

  useEffect(() => {
    if (!enabled || !isDesktopBridgeAvailable()) return;
    void refreshModelChannelsState();
  }, [enabled, refreshTrigger]);

  return enabled ? current : INITIAL_SNAPSHOT;
}
