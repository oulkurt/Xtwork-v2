import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import {
  fetchDispatchedWorkThreads,
  fetchPrimaryLeaderState,
  getWorkThreadMeta,
  isDispatchedWorkThread,
  readLeaderDirectorySnapshot,
  resetLeaderDirectorySnapshotForTests,
  setPrimaryLeaderState,
} from "./leaderDirectoryStore";
import { isLeaderApiError, type WorkCard } from "./leaderTypes";
import {
  applyWorkCardSseEvent,
  clearReplyQuote,
  configureWorkCardsStoreForTests,
  continueWorkTask,
  getActiveReplyQuote,
  getReplyQuoteError,
  getWorkCardsForMessage,
  getWorkCardsThreadSnapshot,
  parseWorkCardSseChunk,
  parseWorkCardSseFrame,
  promoteWorkThread,
  resetWorkCardsStoreForTests,
  retainWorkCardsStream,
  setReplyQuote,
  setReplyQuoteError,
  stopWorkTask,
  subscribeWorkCardsForMessage,
} from "./leaderWorkCardsStore";

vi.mock("../../environments/primary/desktopAuth", () => ({
  readDesktopPrimaryBearerToken: async () => "desktop-test-token",
}));

function makeCard(overrides: Partial<WorkCard> = {}): WorkCard {
  return {
    taskId: "task-1",
    threadId: "thr-work-1",
    originMessageId: "msg-req-1",
    dispatchGroupId: "grp-1",
    assigneeLeaderId: "leader-eng",
    assigneeName: "研发领航员",
    title: "首页改版",
    projectId: "proj-web",
    projectTitle: "官网项目",
    isNoProject: false,
    workspaceMode: "write",
    status: "in_progress",
    outcomeKind: null,
    waitingReason: null,
    resultSummary: null,
    blockedReason: null,
    deliverables: [],
    reportState: null,
    revision: 1,
    ...overrides,
  };
}

function makeSseResponse(chunks: readonly string[]): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "Content-Type": "text/event-stream" },
  });
}

afterEach(() => {
  resetWorkCardsStoreForTests();
  resetLeaderDirectorySnapshotForTests();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("leaderWorkCardsStore", () => {
  it("parses chunked SSE frames with CRLF normalization, heartbeats, and partial remainders", () => {
    const first = parseWorkCardSseChunk(
      "event: heartbeat\r\ndata: {}\r\n\r\nevent: upsert\r\ndata: {\"task\":{\"taskId\":\"t1\",",
    );
    expect(first.frames).toEqual([{ event: "heartbeat", data: "{}" }]);
    expect(parseWorkCardSseFrame(first.frames[0]!)).toEqual({ type: "heartbeat" });
    expect(first.remainder).toContain("event: upsert");

    const card = makeCard({ taskId: "t1", revision: 2 });
    const second = parseWorkCardSseChunk(
      `event: upsert\ndata: ${JSON.stringify({ task: card })}\n\nevent: remove\ndata: {"taskId":"t1","revision":2}\n\n`,
    );
    expect(second.remainder).toBe("");
    expect(second.frames).toHaveLength(2);
    expect(parseWorkCardSseFrame(second.frames[0]!)).toEqual({ type: "upsert", task: card });
    expect(parseWorkCardSseFrame(second.frames[1]!)).toEqual({
      type: "remove",
      taskId: "t1",
      revision: 2,
    });

    expect(parseWorkCardSseFrame({ event: "upsert", data: "not-json" })).toBeNull();
  });

  it("enforces strict revision monotonicity including same-revision remove after upsert", () => {
    const envId = "local";
    const originId = "thr-chief-1";

    applyWorkCardSseEvent(envId, originId, {
      type: "snapshot",
      tasks: [makeCard({ taskId: "task-1", revision: 3, resultSummary: "v3" })],
    });
    expect(getWorkCardsForMessage(envId, originId, "msg-req-1")[0]?.resultSummary).toBe("v3");

    applyWorkCardSseEvent(envId, originId, {
      type: "upsert",
      task: makeCard({ taskId: "task-1", revision: 2, resultSummary: "stale-v2" }),
    });
    expect(getWorkCardsForMessage(envId, originId, "msg-req-1")[0]?.resultSummary).toBe("v3");

    applyWorkCardSseEvent(envId, originId, {
      type: "remove",
      taskId: "task-1",
      revision: 2,
    });
    expect(getWorkCardsForMessage(envId, originId, "msg-req-1")).toHaveLength(1);

    applyWorkCardSseEvent(envId, originId, {
      type: "remove",
      taskId: "task-1",
      revision: 3,
    });
    expect(getWorkCardsForMessage(envId, originId, "msg-req-1")).toHaveLength(0);
    expect(isDispatchedWorkThread("thr-work-1")).toBe(false);

    applyWorkCardSseEvent(envId, originId, {
      type: "upsert",
      task: makeCard({ taskId: "task-1", revision: 3, resultSummary: "resurrect-same-rev" }),
    });
    expect(getWorkCardsForMessage(envId, originId, "msg-req-1")).toHaveLength(0);

    applyWorkCardSseEvent(envId, originId, {
      type: "upsert",
      task: makeCard({ taskId: "task-1", revision: 4, resultSummary: "reborn-v4" }),
    });
    expect(getWorkCardsForMessage(envId, originId, "msg-req-1")[0]?.resultSummary).toBe("reborn-v4");
    expect(isDispatchedWorkThread("thr-work-1")).toBe(true);
  });

  it("handles two-phase originMessageId migration with referential stability for unrelated messages", () => {
    const envId = "local";
    const originId = "thr-chief-2";

    const reqListener = vi.fn();
    const finalListener = vi.fn();
    const unrelatedListener = vi.fn();
    const unsubReq = subscribeWorkCardsForMessage(envId, originId, "msg-req-1", reqListener);
    const unsubFinal = subscribeWorkCardsForMessage(envId, originId, "msg-final-1", finalListener);
    const unsubOther = subscribeWorkCardsForMessage(envId, originId, "msg-other", unrelatedListener);

    applyWorkCardSseEvent(envId, originId, {
      type: "snapshot",
      tasks: [
        makeCard({ taskId: "task-1", originMessageId: "msg-req-1", revision: 1 }),
        makeCard({ taskId: "task-2", threadId: "thr-work-2", originMessageId: "msg-other", revision: 1 }),
      ],
    });
    const otherRefBefore = getWorkCardsForMessage(envId, originId, "msg-other");
    expect(reqListener).toHaveBeenCalledTimes(1);
    expect(finalListener).toHaveBeenCalledTimes(0);
    expect(unrelatedListener).toHaveBeenCalledTimes(1);

    applyWorkCardSseEvent(envId, originId, {
      type: "upsert",
      task: makeCard({ taskId: "task-1", originMessageId: "msg-final-1", revision: 2 }),
    });
    expect(getWorkCardsForMessage(envId, originId, "msg-req-1")).toEqual([]);
    expect(getWorkCardsForMessage(envId, originId, "msg-final-1").map((c) => c.taskId)).toEqual([
      "task-1",
    ]);
    expect(reqListener).toHaveBeenCalledTimes(2);
    expect(finalListener).toHaveBeenCalledTimes(1);
    expect(unrelatedListener).toHaveBeenCalledTimes(1);
    expect(getWorkCardsForMessage(envId, originId, "msg-other")).toBe(otherRefBefore);

    applyWorkCardSseEvent(envId, originId, {
      type: "upsert",
      task: makeCard({ taskId: "task-1", originMessageId: "msg-final-1", revision: 2 }),
    });
    expect(finalListener).toHaveBeenCalledTimes(1);

    unsubReq();
    unsubFinal();
    unsubOther();
  });

  it("streams authenticated SSE events, syncs directory metadata, and resyncs full snapshot on reconnect", async () => {
    configureWorkCardsStoreForTests({ initialDelayMs: 10, maxDelayMs: 25, jitterMs: 0 });
    const envId = "local";
    const originId = "thr-chief-sse";

    const card1 = makeCard({ taskId: "task-1", threadId: "thr-w1", originMessageId: "msg-1", revision: 1 });
    const card1Done = makeCard({
      taskId: "task-1",
      threadId: "thr-w1",
      originMessageId: "msg-1",
      status: "done",
      outcomeKind: "completed",
      resultSummary: "已完成首屏调整",
      revision: 2,
    });
    const card2 = makeCard({
      taskId: "task-2",
      threadId: "thr-w2",
      originMessageId: "msg-2",
      title: "检查构建",
      waitingReason: "checkout_busy",
      revision: 1,
    });

    let attempt = 0;
    const authHeaders: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        attempt += 1;
        const headers = new Headers(init?.headers);
        authHeaders.push(headers.get("Authorization") ?? "");
        if (attempt === 1) {
          return makeSseResponse([
            `event: snapshot\ndata: ${JSON.stringify({ tasks: [card1] })}\n\n`,
            `event: heartbeat\ndata: {}\n\n`,
            `event: upsert\ndata: ${JSON.stringify({ task: card1Done })}\n\n`,
          ]);
        }
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              const enc = new TextEncoder();
              controller.enqueue(
                enc.encode(`event: snapshot\ndata: ${JSON.stringify({ tasks: [card1Done, card2] })}\n\n`),
              );
            },
          }),
          { status: 200, headers: { "Content-Type": "text/event-stream" } },
        );
      }),
    );

    const release = retainWorkCardsStream(envId, originId);

    await vi.waitFor(() => {
      expect(attempt).toBeGreaterThanOrEqual(2);
      expect(getWorkCardsThreadSnapshot(envId, originId).allCards).toHaveLength(2);
    });

    expect(authHeaders[0]).toBe("Bearer desktop-test-token");
    expect(getWorkCardsForMessage(envId, originId, "msg-1")[0]?.status).toBe("done");
    expect(getWorkCardsForMessage(envId, originId, "msg-2")[0]?.waitingReason).toBe("checkout_busy");
    expect(getWorkThreadMeta("thr-w1")?.status).toBe("done");
    expect(getWorkThreadMeta("thr-w2")?.title).toBe("检查构建");

    release();
    expect(getWorkCardsThreadSnapshot(envId, originId).connected).toBe(false);
  });

  it("manages per-thread reply-quote and error state independently", () => {
    setReplyQuote({
      taskId: "task-1",
      threadId: "thr-w1",
      title: "首页改版",
      assigneeName: "设计领航员",
      originThreadId: "thr-chief-a",
    });
    expect(getActiveReplyQuote("thr-chief-a")?.taskId).toBe("task-1");
    expect(getActiveReplyQuote("thr-chief-b")).toBeNull();

    setReplyQuoteError("thr-chief-a", "需要先审批");
    expect(getReplyQuoteError("thr-chief-a")).toBe("需要先审批");

    setReplyQuote({
      taskId: "task-2",
      threadId: "thr-w2",
      title: "检查构建",
      assigneeName: "总主管",
      originThreadId: "thr-chief-a",
    });
    expect(getActiveReplyQuote("thr-chief-a")?.taskId).toBe("task-2");
    expect(getReplyQuoteError("thr-chief-a")).toBeNull();

    clearReplyQuote("thr-chief-a");
    expect(getActiveReplyQuote("thr-chief-a")).toBeNull();
  });

  it("executes continue, stop, and promote mutations with error code preservation and local updates", async () => {
    const envId = "local";
    const originId = "thr-chief-mut";
    const initialCard = makeCard({
      taskId: "task-scratch",
      threadId: "thr-scratch-1",
      originMessageId: "msg-1",
      projectId: null,
      projectTitle: "无项目",
      isNoProject: true,
      status: "done",
      outcomeKind: "completed",
      revision: 2,
    });
    applyWorkCardSseEvent(envId, originId, { type: "snapshot", tasks: [initialCard] });

    const calls: Array<{ url: string; method: string; body: unknown }> = [];
    const leadersChanged = vi.fn();
    const origWindow = globalThis.window;
    const fakeEventTarget = new EventTarget();
    vi.stubGlobal("window", {
      dispatchEvent: (ev: Event) => {
        if (ev.type === "xtwork:leaders-changed") leadersChanged();
        return fakeEventTarget.dispatchEvent(ev);
      },
    });

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
        calls.push({ url, method: init?.method ?? "GET", body });
        if (url.endsWith("/tasks/task-scratch/continue") && body?.text === "approval-blocked") {
          return new Response(
            JSON.stringify({
              error: "工作线程正在等待原生审批，请打开工作线程完成审批。",
              code: "WORK_THREAD_APPROVAL_REQUIRED",
            }),
            { status: 409, headers: { "Content-Type": "application/json" } },
          );
        }
        if (url.endsWith("/tasks/task-scratch/continue")) {
          return new Response(
            JSON.stringify({
              continuation: {
                taskId: "task-scratch",
                threadId: "thr-scratch-1",
                runId: "run-2",
                delivery: "started",
              },
              card: { ...initialCard, status: "in_progress", outcomeKind: null, revision: 3 },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (url.endsWith("/tasks/task-scratch/stop")) {
          return new Response(JSON.stringify({ stop: { status: "stopping" } }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (url.endsWith("/tasks/task-scratch/promote")) {
          return new Response(
            JSON.stringify({
              projectId: "proj-promoted-1",
              threadId: "thr-scratch-1",
              card: {
                ...initialCard,
                projectId: "proj-promoted-1",
                projectTitle: "竞品分析项目",
                isNoProject: false,
                status: "done",
                outcomeKind: "completed",
                revision: 4,
              },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response("{}", { status: 200 });
      }),
    );

    const contRes = await continueWorkTask({
      originThreadId: originId,
      taskId: "task-scratch",
      text: "补充竞品价格表",
      clientRequestId: "crq-1",
      environmentId: envId,
    });
    expect(contRes.continuation.delivery).toBe("started");
    expect(getWorkCardsForMessage(envId, originId, "msg-1")[0]?.status).toBe("in_progress");
    expect(calls[0]).toEqual({
      url: "/api/xtwork/im/threads/thr-chief-mut/tasks/task-scratch/continue",
      method: "POST",
      body: { text: "补充竞品价格表", clientRequestId: "crq-1" },
    });

    await expect(
      continueWorkTask({
        originThreadId: originId,
        taskId: "task-scratch",
        text: "approval-blocked",
        clientRequestId: "crq-2",
        environmentId: envId,
      }),
    ).rejects.toSatisfy((err: unknown) => {
      return (
        isLeaderApiError(err) &&
        err.status === 409 &&
        err.code === "WORK_THREAD_APPROVAL_REQUIRED"
      );
    });

    await stopWorkTask({ originThreadId: originId, taskId: "task-scratch" });
    expect(calls.some((c) => c.url.endsWith("/tasks/task-scratch/stop"))).toBe(true);

    const promoted = await promoteWorkThread({
      originThreadId: originId,
      taskId: "task-scratch",
      environmentId: envId,
    });
    expect(promoted.projectId).toBe("proj-promoted-1");
    expect(getWorkCardsForMessage(envId, originId, "msg-1")[0]?.isNoProject).toBe(false);
    expect(getWorkCardsForMessage(envId, originId, "msg-1")[0]?.projectTitle).toBe("竞品分析项目");
    expect(leadersChanged).toHaveBeenCalledTimes(1);

    if (origWindow !== undefined) {
      vi.stubGlobal("window", origWindow);
    }
  });

  it("hydrates primary leader state and active dispatched work-thread metadata in leaderDirectoryStore", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.endsWith("/api/xtwork/im/leaders/primary")) {
          return new Response(
            JSON.stringify({
              primaryLeaderId: "leader-default",
              leader: { id: "leader-default", name: "小瞳" },
              onboardingRequired: false,
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (url.endsWith("/api/xtwork/im/tasks")) {
          return new Response(
            JSON.stringify({
              tasks: [
                {
                  id: "wt-1",
                  leaderId: "leader-design",
                  leaderName: "设计领航员",
                  leaderAvatar: "",
                  todoItemId: null,
                  title: "重构着陆页",
                  description: "",
                  projectId: "proj-1",
                  status: "in_progress",
                  tags: [],
                  blockedReason: null,
                  resultSummary: null,
                  handoffNote: null,
                  handoffFromLeaderId: null,
                  threadId: "thr-dispatched-1",
                  runId: "run-1",
                  attemptCount: 1,
                  maxAttempts: 5,
                  createdAt: 1,
                  updatedAt: 1,
                  startedAt: 1,
                  completedAt: null,
                  originLeaderId: "leader-default",
                  originThreadId: "xtwork-leader-leader-default-1",
                  workspaceMode: "read",
                  revision: 5,
                },
                {
                  id: "legacy-1",
                  leaderId: "leader-default",
                  leaderName: "小瞳",
                  leaderAvatar: "",
                  todoItemId: null,
                  title: "旧队列任务",
                  description: "",
                  projectId: null,
                  status: "done",
                  tags: [],
                  blockedReason: null,
                  resultSummary: null,
                  handoffNote: null,
                  handoffFromLeaderId: null,
                  threadId: "thr-legacy-1",
                  runId: null,
                  attemptCount: 1,
                  maxAttempts: 5,
                  createdAt: 1,
                  updatedAt: 1,
                  startedAt: 1,
                  completedAt: 2,
                  originThreadId: null,
                },
              ],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response("{}", { status: 200 });
      }),
    );

    const primary = await fetchPrimaryLeaderState();
    expect(primary?.primaryLeaderId).toBe("leader-default");
    expect(primary?.onboardingRequired).toBe(false);
    expect(readLeaderDirectorySnapshot().primaryLeaderId).toBe("leader-default");

    setPrimaryLeaderState({ primaryLeaderId: "leader-eng", onboardingRequired: false });
    expect(readLeaderDirectorySnapshot().primaryLeaderId).toBe("leader-eng");

    const dispatched = await fetchDispatchedWorkThreads();
    expect(dispatched).toHaveLength(1);
    expect(isDispatchedWorkThread("thr-dispatched-1")).toBe(true);
    expect(getWorkThreadMeta("thr-dispatched-1")?.assigneeName).toBe("设计领航员");
    expect(getWorkThreadMeta("thr-dispatched-1")?.workspaceMode).toBe("read");
    expect(isDispatchedWorkThread("thr-legacy-1")).toBe(false);
  });
});
