import { describe, expect, it } from "vite-plus/test";
import type { ArtifactRecord } from "@t3tools/shared/xtworkArtifacts";
import {
  detectChromiumMajorVersion,
  isLegacyWebView2Chromium,
} from "./ArtifactPanel";
import {
  selectArtifactsForRun,
  selectArtifactsForThread,
  useArtifactsStore,
} from "./artifactsStore";

function chromiumUserAgent(version: number, extra = ""): string {
  return `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${version}.0.0.0 Safari/537.36${extra}`;
}

function makeArtifact(overrides: Partial<ArtifactRecord> & { readonly artifactId: string }): ArtifactRecord {
  return {
    artifactUrl: `open-artifacts://artifact/${overrides.artifactId}`,
    artifactType: "docs",
    title: "示例产物",
    rootPath: "/artifacts/docs/example",
    workspaceRoot: "/workspace",
    threadId: "thread-1",
    sourceMode: "native_tool",
    validationStatus: "passed",
    createdAt: 1000,
    updatedAt: 1000,
    ...overrides,
  };
}

function resetArtifactsStore(): void {
  useArtifactsStore.setState({
    artifactsById: {},
    artifactIdsByThread: {},
    liveArrivedIds: {},
    settingsStatus: null,
    placeByArtifactId: {},
    unsavedByArtifactId: {},
    openRequestsByThread: {},
  });
}

describe("detectChromiumMajorVersion / isLegacyWebView2Chromium", () => {
  it("detects Chromium 103 WebView2 as legacy", () => {
    const ua = chromiumUserAgent(103, " Edg/103.0.1264.71");
    expect(detectChromiumMajorVersion(ua)).toBe(103);
    expect(isLegacyWebView2Chromium(ua)).toBe(true);
  });

  it("detects Chromium 109 WebView2 as legacy", () => {
    const ua = chromiumUserAgent(109, " Edg/109.0.1518.78");
    expect(detectChromiumMajorVersion(ua)).toBe(109);
    expect(isLegacyWebView2Chromium(ua)).toBe(true);
  });

  it("treats Chromium 110 as modern", () => {
    const ua = chromiumUserAgent(110);
    expect(detectChromiumMajorVersion(ua)).toBe(110);
    expect(isLegacyWebView2Chromium(ua)).toBe(false);
  });

  it("treats Chromium 132 as modern", () => {
    const ua = chromiumUserAgent(132);
    expect(detectChromiumMajorVersion(ua)).toBe(132);
    expect(isLegacyWebView2Chromium(ua)).toBe(false);
  });

  it("returns null for Safari/WebKit without a Chrome token", () => {
    const ua =
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15";
    expect(detectChromiumMajorVersion(ua)).toBe(null);
    expect(isLegacyWebView2Chromium(ua)).toBe(false);
  });
});

describe("useArtifactsStore live reveal semantics", () => {
  it("initial hydration never marks artifacts as live", () => {
    resetArtifactsStore();
    const artifact = makeArtifact({ artifactId: "art-historical" });
    useArtifactsStore.getState().hydrateThreadArtifacts("thread-1", [artifact]);
    expect(useArtifactsStore.getState().liveArrivedIds["art-historical"]).toBeUndefined();
    expect(useArtifactsStore.getState().artifactsById["art-historical"]?.title).toBe("示例产物");
  });

  it("a new SSE artifact is live exactly once until consumed", () => {
    resetArtifactsStore();
    const artifact = makeArtifact({ artifactId: "art-live" });
    useArtifactsStore.getState().applyEvent({ type: "artifact_upserted", artifact });
    expect(useArtifactsStore.getState().liveArrivedIds["art-live"]).toBe(true);
    useArtifactsStore.getState().consumeLiveReveal("art-live");
    expect(useArtifactsStore.getState().liveArrivedIds["art-live"]).toBeUndefined();
  });

  it("duplicate SSE upserts for a known artifact never re-trigger live reveal", () => {
    resetArtifactsStore();
    const artifact = makeArtifact({ artifactId: "art-dup" });
    useArtifactsStore.getState().applyEvent({ type: "artifact_upserted", artifact });
    useArtifactsStore.getState().consumeLiveReveal("art-dup");
    useArtifactsStore.getState().applyEvent({
      type: "artifact_upserted",
      artifact: { ...artifact, validationStatus: "warning", updatedAt: 2000 },
    });
    expect(useArtifactsStore.getState().liveArrivedIds["art-dup"]).toBeUndefined();
    expect(useArtifactsStore.getState().artifactsById["art-dup"]?.validationStatus).toBe("warning");
  });

  it("an SSE upsert re-using a hydrated id stays non-live", () => {
    resetArtifactsStore();
    const artifact = makeArtifact({ artifactId: "art-hydrated" });
    useArtifactsStore.getState().hydrateThreadArtifacts("thread-1", [artifact]);
    useArtifactsStore.getState().applyEvent({
      type: "artifact_upserted",
      artifact: { ...artifact, updatedAt: 3000 },
    });
    expect(useArtifactsStore.getState().liveArrivedIds["art-hydrated"]).toBeUndefined();
  });

  it("artifact_removed cleans up record, thread index, live flag, place and unsaved", () => {
    resetArtifactsStore();
    const artifact = makeArtifact({ artifactId: "art-removed" });
    useArtifactsStore.getState().applyEvent({ type: "artifact_upserted", artifact });
    useArtifactsStore.getState().setPlace("art-removed", "#section/2");
    useArtifactsStore.getState().setUnsaved("art-removed", true);
    useArtifactsStore.getState().applyEvent({
      type: "artifact_removed",
      artifactId: "art-removed",
      threadId: "thread-1",
    });
    const state = useArtifactsStore.getState();
    expect(state.artifactsById["art-removed"]).toBeUndefined();
    expect(state.artifactIdsByThread["thread-1"] ?? []).not.toContain("art-removed");
    expect(state.liveArrivedIds["art-removed"]).toBeUndefined();
    expect(state.placeByArtifactId["art-removed"]).toBeUndefined();
    expect(state.unsavedByArtifactId["art-removed"]).toBeUndefined();
  });

  it("selectors read thread and run scoped artifacts", () => {
    resetArtifactsStore();
    const first = makeArtifact({ artifactId: "art-run", runId: "run-1", createdAt: 1000 });
    const second = makeArtifact({ artifactId: "art-other", runId: "run-2", createdAt: 2000 });
    const unattached = makeArtifact({ artifactId: "art-free", createdAt: 500 });
    useArtifactsStore.getState().hydrateThreadArtifacts("thread-1", [first, second, unattached]);
    const state = useArtifactsStore.getState();
    expect(selectArtifactsForThread(state, "thread-1").map((item) => item.artifactId)).toEqual([
      "art-free",
      "art-run",
      "art-other",
    ]);
    expect(
      selectArtifactsForRun(state, "thread-1", "run-1").map((item) => item.artifactId),
    ).toEqual(["art-run"]);
    expect(selectArtifactsForRun(state, "thread-1", null)).toEqual([]);
    expect(selectArtifactsForThread(state, "missing-thread")).toEqual([]);
  });
});
