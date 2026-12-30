import type {
  ArtifactDoctorReport,
  ArtifactEvent,
  ArtifactRecord,
  ArtifactStorageStatus,
  OpenArtifactType,
} from "@t3tools/shared/xtworkArtifacts";
import { create } from "zustand";

export interface ArtifactOpenRequest {
  readonly artifactId: string;
  readonly artifactUrl: string;
  readonly viewUrl: string;
  readonly title: string;
  readonly artifactType: OpenArtifactType;
  readonly nonce: number;
}

interface ArtifactsStoreState {
  readonly artifactsById: Record<string, ArtifactRecord>;
  readonly artifactIdsByThread: Record<string, readonly string[]>;
  readonly liveArrivedIds: Record<string, true>;
  readonly settingsStatus: ArtifactStorageStatus | null;
  readonly doctorReport: ArtifactDoctorReport | null;
  readonly placeByArtifactId: Record<string, string>;
  readonly unsavedByArtifactId: Record<string, boolean>;
  readonly openRequestsByThread: Record<string, readonly ArtifactOpenRequest[]>;
  readonly hydrateThreadArtifacts: (threadId: string, list: ReadonlyArray<ArtifactRecord>) => void;
  readonly hydrateLibraryArtifacts: (list: ReadonlyArray<ArtifactRecord>) => void;
  readonly upsertArtifact: (artifact: ArtifactRecord) => void;
  readonly applyEvent: (event: ArtifactEvent) => void;
  readonly setPlace: (artifactId: string, hash: string) => void;
  readonly setUnsaved: (artifactId: string, unsaved: boolean) => void;
  readonly setSettingsStatus: (status: ArtifactStorageStatus) => void;
  readonly setDoctorReport: (report: ArtifactDoctorReport | null) => void;
  readonly consumeLiveReveal: (artifactId: string) => void;
  readonly consumeOpenRequest: (threadId: string) => ArtifactOpenRequest | null;
}

let openRequestNonce = 0;

function upsertArtifact(
  state: Pick<
    ArtifactsStoreState,
    "artifactsById" | "artifactIdsByThread" | "liveArrivedIds"
  >,
  artifact: ArtifactRecord,
  live: boolean,
): Pick<
  ArtifactsStoreState,
  "artifactsById" | "artifactIdsByThread" | "liveArrivedIds"
> | null {
  const threadId = artifact.threadId;
  if (typeof threadId !== "string" || threadId.length === 0) return null;
  const previous = state.artifactsById[artifact.artifactId];
  const isNew = previous === undefined;
  const artifactsById = { ...state.artifactsById, [artifact.artifactId]: artifact };
  let artifactIdsByThread = state.artifactIdsByThread;
  if (isNew) {
    const existing = state.artifactIdsByThread[threadId] ?? [];
    artifactIdsByThread = {
      ...state.artifactIdsByThread,
      [threadId]: existing.includes(artifact.artifactId)
        ? existing
        : [...existing, artifact.artifactId],
    };
  }
  const liveArrivedIds =
    live && isNew ? { ...state.liveArrivedIds, [artifact.artifactId]: true as const } : state.liveArrivedIds;
  return { artifactsById, artifactIdsByThread, liveArrivedIds };
}

export const useArtifactsStore = create<ArtifactsStoreState>()((set, get) => ({
  artifactsById: {},
  artifactIdsByThread: {},
  liveArrivedIds: {},
  settingsStatus: null,
  doctorReport: null,
  placeByArtifactId: {},
  unsavedByArtifactId: {},
  openRequestsByThread: {},

  hydrateThreadArtifacts: (threadId, list) =>
    set((state) => {
      const artifactsById = { ...state.artifactsById };
      const ids: string[] = [];
      for (const artifact of list) {
        if (typeof artifact?.artifactId !== "string") continue;
        artifactsById[artifact.artifactId] = artifact;
        if (!ids.includes(artifact.artifactId)) ids.push(artifact.artifactId);
      }
      const mergedIds = new Set(ids);
      for (const existingId of state.artifactIdsByThread[threadId] ?? []) {
        if (!mergedIds.has(existingId) && artifactsById[existingId]) mergedIds.add(existingId);
      }
      return {
        artifactsById,
        artifactIdsByThread: { ...state.artifactIdsByThread, [threadId]: [...mergedIds] },
      };
    }),

  hydrateLibraryArtifacts: (list) =>
    set((state) => {
      const artifactsById = { ...state.artifactsById };
      const artifactIdsByThread = { ...state.artifactIdsByThread };
      for (const artifact of list) {
        if (typeof artifact?.artifactId !== "string" || artifact.artifactId.length === 0) continue;
        artifactsById[artifact.artifactId] = artifact;
        if (typeof artifact.threadId === "string" && artifact.threadId.length > 0) {
          const existing = artifactIdsByThread[artifact.threadId] ?? [];
          if (!existing.includes(artifact.artifactId)) {
            artifactIdsByThread[artifact.threadId] = [...existing, artifact.artifactId];
          }
        }
      }
      return { artifactsById, artifactIdsByThread };
    }),

  upsertArtifact: (artifact) =>
    set((state) => {
      const next = upsertArtifact(state, artifact, false);
      return next ?? {};
    }),

  applyEvent: (event) =>
    set((state) => {
      switch (event.type) {
        case "artifact_upserted": {
          const next = upsertArtifact(state, event.artifact, true);
          return next ?? {};
        }
        case "artifact_removed": {
          if (!(event.artifactId in state.artifactsById)) return {};
          const { [event.artifactId]: _removedArtifact, ...artifactsById } = state.artifactsById;
          const { [event.artifactId]: _removedLive, ...liveArrivedIds } = state.liveArrivedIds;
          const { [event.artifactId]: _removedPlace, ...placeByArtifactId } = state.placeByArtifactId;
          const { [event.artifactId]: _removedUnsaved, ...unsavedByArtifactId } =
            state.unsavedByArtifactId;
          const threadIds = new Set<string>();
          const recordThreadId = event.threadId;
          if (typeof recordThreadId === "string" && recordThreadId.length > 0) {
            threadIds.add(recordThreadId);
          }
          for (const [threadId, ids] of Object.entries(state.artifactIdsByThread)) {
            if (ids.includes(event.artifactId)) threadIds.add(threadId);
          }
          const artifactIdsByThread = { ...state.artifactIdsByThread };
          for (const threadId of threadIds) {
            const filtered = (artifactIdsByThread[threadId] ?? []).filter(
              (id) => id !== event.artifactId,
            );
            if (filtered.length === 0) {
              delete artifactIdsByThread[threadId];
            } else {
              artifactIdsByThread[threadId] = filtered;
            }
          }
          return {
            artifactsById,
            artifactIdsByThread,
            liveArrivedIds,
            placeByArtifactId,
            unsavedByArtifactId,
          };
        }
        case "artifact_open_requested": {
          if (typeof event.threadId !== "string" || event.threadId.length === 0) return {};
          openRequestNonce += 1;
          const request: ArtifactOpenRequest = {
            artifactId: event.artifactId,
            artifactUrl: event.artifactUrl,
            viewUrl: event.viewUrl,
            title: event.title,
            artifactType: event.artifactType,
            nonce: openRequestNonce,
          };
          return {
            openRequestsByThread: {
              ...state.openRequestsByThread,
              [event.threadId]: [...(state.openRequestsByThread[event.threadId] ?? []), request],
            },
          };
        }
        case "settings_updated":
          return { settingsStatus: event.status };
        default:
          return {};
      }
    }),

  setPlace: (artifactId, hash) =>
    set((state) => {
      if (hash.length === 0) {
        if (!(artifactId in state.placeByArtifactId)) return {};
        const { [artifactId]: _removed, ...placeByArtifactId } = state.placeByArtifactId;
        return { placeByArtifactId };
      }
      if (state.placeByArtifactId[artifactId] === hash) return {};
      return { placeByArtifactId: { ...state.placeByArtifactId, [artifactId]: hash } };
    }),

  setUnsaved: (artifactId, unsaved) =>
    set((state) => {
      if ((state.unsavedByArtifactId[artifactId] ?? false) === unsaved) return {};
      if (!unsaved) {
        const { [artifactId]: _removed, ...unsavedByArtifactId } = state.unsavedByArtifactId;
        return { unsavedByArtifactId };
      }
      return { unsavedByArtifactId: { ...state.unsavedByArtifactId, [artifactId]: true } };
    }),

  setSettingsStatus: (status) => set({ settingsStatus: status }),

  setDoctorReport: (report) => set({ doctorReport: report }),

  consumeLiveReveal: (artifactId) =>
    set((state) => {
      if (!(artifactId in state.liveArrivedIds)) return {};
      const { [artifactId]: _consumed, ...liveArrivedIds } = state.liveArrivedIds;
      return { liveArrivedIds };
    }),

  consumeOpenRequest: (threadId) => {
    const pending = get().openRequestsByThread[threadId] ?? [];
    if (pending.length === 0) return null;
    const [first, ...rest] = pending;
    set((state) => ({
      openRequestsByThread: {
        ...state.openRequestsByThread,
        [threadId]: rest,
      },
    }));
    return first ?? null;
  },
}));

export function selectArtifactsForThread(
  state: Pick<ArtifactsStoreState, "artifactsById" | "artifactIdsByThread">,
  threadId: string,
): ReadonlyArray<ArtifactRecord> {
  const ids = state.artifactIdsByThread[threadId] ?? [];
  const records: ArtifactRecord[] = [];
  for (const id of ids) {
    const record = state.artifactsById[id];
    if (record) records.push(record);
  }
  return [...records].sort((left, right) => left.createdAt - right.createdAt);
}

export function selectArtifactsForRun(
  state: Pick<ArtifactsStoreState, "artifactsById" | "artifactIdsByThread">,
  threadId: string,
  runId: string | null,
): ReadonlyArray<ArtifactRecord> {
  return selectArtifactsForThread(state, threadId).filter(
    (artifact) => artifact.runId != null && artifact.runId === runId,
  );
}

export interface ArtifactLibraryFilter {
  readonly artifactType?: OpenArtifactType | "all" | null | undefined;
  readonly q?: string | undefined;
}

export function filterLibraryArtifacts(
  artifacts: ReadonlyArray<ArtifactRecord>,
  filter: ArtifactLibraryFilter = {},
): ReadonlyArray<ArtifactRecord> {
  const activeType =
    filter.artifactType && filter.artifactType !== "all" ? filter.artifactType : null;
  const query = typeof filter.q === "string" ? filter.q.trim().toLowerCase() : "";
  const matched = artifacts.filter((artifact) => {
    if (activeType !== null && artifact.artifactType !== activeType) return false;
    if (query.length === 0) return true;
    const haystack = `${artifact.title}\n${artifact.artifactType}\n${artifact.artifactId}`.toLowerCase();
    return haystack.includes(query);
  });
  return [...matched].sort((left, right) => right.updatedAt - left.updatedAt);
}
