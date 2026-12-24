import { EnvironmentId, ProviderInstanceId, RunId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  advanceWorkingShelfRevealState,
  applyManualWorkingShelfToggle,
  createInitialWorkingShelfRevealState,
  type AdvanceWorkingShelfRevealInput,
  type WorkingShelfRevealThread,
  type WorkingShelfShellSyncToken,
} from "./workingShelfAutoReveal";

const LOCAL = EnvironmentId.make("local");
const CHIEF_ROUTE = `${LOCAL}:xtwork-leader-chief-1`;
const LIVE_TOKENS: ReadonlyMap<string, WorkingShelfShellSyncToken> = new Map([
  [LOCAL, { status: "live", generation: 1 }],
]);

function thread(
  id: string,
  mode: "running" | "unstarted" | "idle" | "settled" = "running",
): WorkingShelfRevealThread {
  return {
    id: ThreadId.make(id),
    environmentId: LOCAL,
    runtime:
      mode === "running"
        ? {
            status: "running",
            activeRunId: RunId.make(`run-${id}`),
            providerInstanceId: ProviderInstanceId.make("codex"),
            providerName: null,
            lastError: null,
            updatedAt: "2026-01-01T00:05:00.000Z",
          }
        : null,
    latestRun:
      mode === "unstarted"
        ? null
        : {
            runId: RunId.make(`run-${id}`),
            status: mode === "running" ? "running" : "completed",
            requestedAt: "2026-01-01T00:05:00.000Z",
            startedAt: "2026-01-01T00:05:00.000Z",
            completedAt: mode === "running" ? null : "2026-01-01T00:05:30.000Z",
            assistantMessageId: null,
          },
    archivedAt: null,
    settledOverride: mode === "settled" ? "settled" : null,
    snoozedAt: null,
  };
}

function stepInput(
  overrides: Partial<AdvanceWorkingShelfRevealInput> &
    Pick<AdvanceWorkingShelfRevealInput, "threads" | "workingThreads">,
): AdvanceWorkingShelfRevealInput {
  return {
    workingShelfEnabled: true,
    storedExpanded: false,
    isSearching: false,
    routeRowThreadKey: CHIEF_ROUTE,
    connectedEnvironmentIds: [LOCAL],
    shellSyncTokens: LIVE_TOKENS,
    ...overrides,
  };
}

describe("workingShelfAutoReveal", () => {
  it("reveals genuinely new direct and two-step top-level running threads once, and resets after manual collapse or drain", () => {
    const existing = thread("thr-1", "running");
    const oldIdle = thread("thr-old", "idle");
    const s0 = createInitialWorkingShelfRevealState({
      threads: [existing, oldIdle],
      storedExpanded: true,
      connectedEnvironmentIds: [LOCAL],
      shellSyncTokens: LIVE_TOKENS,
    });
    expect(s0.knownThreadKeys.size).toBe(0);

    const collapsed = applyManualWorkingShelfToggle(s0, false, [existing, oldIdle]);
    const directNew = thread("thr-create-threads", "running");
    const s1 = advanceWorkingShelfRevealState(
      collapsed,
      stepInput({ threads: [existing, oldIdle, directNew], workingThreads: [directNew, existing] }),
    );
    expect(s1.autoExpanded).toBe(true);
    expect(
      advanceWorkingShelfRevealState(
        s1,
        stepInput({ threads: [existing, oldIdle, directNew], workingThreads: [directNew, existing] }),
      ),
    ).toBe(s1);

    const recollapsed = applyManualWorkingShelfToggle(s1, false, [existing, oldIdle, directNew]);
    const twoStepCreated = thread("thr-launch-2", "unstarted");
    const sPending = advanceWorkingShelfRevealState(
      recollapsed,
      stepInput({
        threads: [existing, oldIdle, directNew, twoStepCreated],
        workingThreads: [directNew, existing],
      }),
    );
    expect(sPending.autoExpanded).toBe(false);

    const twoStepRunning = thread("thr-launch-2", "running");
    const sRevealed = advanceWorkingShelfRevealState(
      sPending,
      stepInput({
        threads: [existing, oldIdle, directNew, twoStepRunning],
        workingThreads: [twoStepRunning, directNew, existing],
      }),
    );
    expect(sRevealed.autoExpanded).toBe(true);

    const sDrained = advanceWorkingShelfRevealState(
      sRevealed,
      stepInput({
        threads: [thread("thr-1", "settled"), oldIdle, thread("thr-create-threads", "settled"), thread("thr-launch-2", "settled")],
        workingThreads: [],
      }),
    );
    expect(sDrained.autoExpanded).toBe(false);

    const oldReflow = thread("thr-old", "running");
    const sReflow = advanceWorkingShelfRevealState(
      sDrained,
      stepInput({ threads: [oldReflow], workingThreads: [oldReflow] }),
    );
    expect(sReflow.autoExpanded).toBe(false);
    expect(sReflow.knownThreadKeys.size).toBe(1);
  });

  it("never re-expands on same-task updates, reorder, reconnect resync, filter toggle, route thread, search, or disabled shelf", () => {
    const t1 = thread("thr-1", "running");
    const t2 = thread("thr-2", "running");
    let state = createInitialWorkingShelfRevealState({
      threads: [t1, t2],
      storedExpanded: false,
      connectedEnvironmentIds: [LOCAL],
      shellSyncTokens: LIVE_TOKENS,
    });

    state = advanceWorkingShelfRevealState(
      state,
      stepInput({ threads: [t2, t1], workingThreads: [t2, t1] }),
    );
    expect(state.autoExpanded).toBe(false);

    const reconnectedTokens: ReadonlyMap<string, WorkingShelfShellSyncToken> = new Map([
      [LOCAL, { status: "live", generation: 2 }],
    ]);
    const fromReconnect = thread("thr-reconnected", "running");
    state = advanceWorkingShelfRevealState(
      state,
      stepInput({
        threads: [t1, t2, fromReconnect],
        workingThreads: [fromReconnect, t1, t2],
        shellSyncTokens: reconnectedTokens,
      }),
    );
    expect(state.autoExpanded).toBe(false);

    const outOfScope = thread("thr-other-project", "running");
    state = advanceWorkingShelfRevealState(
      state,
      stepInput({
        threads: [t1, t2, fromReconnect, outOfScope],
        workingThreads: [],
        shellSyncTokens: reconnectedTokens,
      }),
    );
    state = advanceWorkingShelfRevealState(
      state,
      stepInput({
        threads: [t1, t2, fromReconnect, outOfScope],
        workingThreads: [outOfScope, fromReconnect, t1, t2],
        shellSyncTokens: reconnectedTokens,
      }),
    );
    expect(state.autoExpanded).toBe(false);

    const ownRoute = thread("thr-own", "running");
    const duringSearch = thread("thr-search", "running");
    state = advanceWorkingShelfRevealState(
      state,
      stepInput({
        threads: [t1, t2, fromReconnect, outOfScope, ownRoute],
        workingThreads: [ownRoute],
        routeRowThreadKey: `${LOCAL}:thr-own`,
        shellSyncTokens: reconnectedTokens,
      }),
    );
    state = advanceWorkingShelfRevealState(
      state,
      stepInput({
        threads: [t1, t2, fromReconnect, outOfScope, ownRoute, duringSearch],
        workingThreads: [duringSearch],
        isSearching: true,
        shellSyncTokens: reconnectedTokens,
      }),
    );
    state = advanceWorkingShelfRevealState(
      state,
      stepInput({
        threads: [t1, t2, fromReconnect, outOfScope, ownRoute, duringSearch, thread("thr-off", "running")],
        workingThreads: [],
        workingShelfEnabled: false,
        shellSyncTokens: reconnectedTokens,
      }),
    );
    expect(state.autoExpanded).toBe(false);
  });

  it("does not re-open a manually collapsed shelf when a leader reset unpins an existing running thread", () => {
    const pinnedOld = thread("thr-leader-old", "running");
    const visibleExisting = thread("thr-visible-1", "idle");
    let state = createInitialWorkingShelfRevealState({
      threads: [visibleExisting],
      allThreads: [visibleExisting, pinnedOld],
      storedExpanded: false,
      connectedEnvironmentIds: [LOCAL],
      shellSyncTokens: LIVE_TOKENS,
    });

    const newPinned = thread("thr-leader-new", "idle");
    state = advanceWorkingShelfRevealState(
      state,
      stepInput({
        threads: [visibleExisting, pinnedOld],
        allThreads: [visibleExisting, pinnedOld, newPinned],
        workingThreads: [pinnedOld],
      }),
    );
    expect(state.autoExpanded).toBe(false);

    const genuinelyNew = thread("thr-spawned-new", "running");
    state = advanceWorkingShelfRevealState(
      state,
      stepInput({
        threads: [visibleExisting, pinnedOld, genuinelyNew],
        allThreads: [visibleExisting, pinnedOld, newPinned, genuinelyNew],
        workingThreads: [genuinelyNew, pinnedOld],
      }),
    );
    expect(state.autoExpanded).toBe(true);
  });
});
