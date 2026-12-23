import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import {
  canPromoteThreadToNavigator,
  fetchDispatchedWorkThreads,
  fetchPrimaryLeaderState,
  getWorkThreadMeta,
  isDispatchedWorkThread,
  readLeaderDirectorySnapshot,
  removeWorkThreadMeta,
  replaceWorkThreadMetaForOrigin,
  resetLeaderDirectorySnapshotForTests,
  setPrimaryLeaderState,
  setWorkTasksLoaded,
  upsertWorkThreadMeta,
  WORK_THREAD_ID_PREFIX,
} from "./leaderDirectoryStore";
import {
  buildFlatDispatchedCollapsePlan,
  partitionProjectDispatchedThreads,
} from "./leaderSidebarWorkThreads";
import { isLeaderApiError, leaderApiRequest, type WorkCard } from "./leaderTypes";
import {
  applyWorkCardSseEvent,
  clearReplyQuote,
  clearReplyQuoteForRouteExit,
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
import {
  formatDeliverableLabel,
  resolveWorkCardStatusPresentation,
} from "./LeaderInlineWorkCards";
import {
  interceptLeaderComposerSend,
  interceptWorkCardReplyQuoteSend,
  resetWorkCardReplyAttemptsForTests,
} from "./useLeaderComposerIntercept";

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
  resetWorkCardReplyAttemptsForTests();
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

  it("manages per-environment and per-thread reply-quote and error state with unique quoteInstanceId", () => {
    const q1 = setReplyQuote({
      environmentId: "local",
      originThreadId: "thr-chief-a",
      taskId: "task-1",
      threadId: "thr-w1",
      title: "首页改版",
      assigneeName: "设计领航员",
    });
    expect(getActiveReplyQuote("local", "thr-chief-a")?.taskId).toBe("task-1");
    expect(getActiveReplyQuote("remote", "thr-chief-a")).toBeNull();
    expect(getActiveReplyQuote("local", "thr-chief-b")).toBeNull();

    setReplyQuoteError("local", "thr-chief-a", "需要先审批", {
      quoteInstanceId: q1.quoteInstanceId,
      taskId: "task-1",
    });
    expect(getReplyQuoteError("local", "thr-chief-a")).toBe("需要先审批");

    const q2 = setReplyQuote({
      environmentId: "local",
      originThreadId: "thr-chief-a",
      taskId: "task-2",
      threadId: "thr-w2",
      title: "检查构建",
      assigneeName: "总主管",
    });
    expect(q2.quoteInstanceId).toBeGreaterThan(q1.quoteInstanceId);
    expect(getActiveReplyQuote("local", "thr-chief-a")?.taskId).toBe("task-2");
    expect(getReplyQuoteError("local", "thr-chief-a")).toBeNull();

    expect(
      clearReplyQuote("local", "thr-chief-a", {
        quoteInstanceId: q1.quoteInstanceId,
        taskId: "task-1",
      }),
    ).toBe(false);
    expect(getActiveReplyQuote("local", "thr-chief-a")?.taskId).toBe("task-2");

    expect(
      setReplyQuoteError("local", "thr-chief-a", "旧错误", {
        quoteInstanceId: q1.quoteInstanceId,
        taskId: "task-1",
      }),
    ).toBe(false);
    expect(getReplyQuoteError("local", "thr-chief-a")).toBeNull();

    expect(
      clearReplyQuote("local", "thr-chief-a", {
        quoteInstanceId: q2.quoteInstanceId,
        taskId: "task-2",
      }),
    ).toBe(true);
    expect(getActiveReplyQuote("local", "thr-chief-a")).toBeNull();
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
    expect(readLeaderDirectorySnapshot().workTasksLoaded).toBe(true);
    expect(isDispatchedWorkThread("thr-dispatched-1")).toBe(true);
    expect(getWorkThreadMeta("thr-dispatched-1")?.assigneeName).toBe("设计领航员");
    expect(getWorkThreadMeta("thr-dispatched-1")?.workspaceMode).toBe("read");
    expect(isDispatchedWorkThread("thr-legacy-1")).toBe(false);
  });

  it("prevents concurrent reply-quote overwrite, blocks in-flight double-send, and keeps deterministic clientRequestId semantics", async () => {
    vi.stubGlobal("window", {
      desktopBridge: { xtwork: true },
      dispatchEvent: () => true,
    });

    const sent: Array<{ taskId: string; text: string; clientRequestId: string }> = [];
    const resolvers: Array<{
      resolve: (value: Response) => void;
      reject: (reason?: unknown) => void;
    }> = [];

    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        const body = JSON.parse(String(init?.body)) as { text: string; clientRequestId: string };
        const taskMatch = url.match(/\/tasks\/([^/]+)\/continue$/);
        sent.push({
          taskId: taskMatch?.[1] ?? "",
          text: body.text,
          clientRequestId: body.clientRequestId,
        });
        return new Promise<Response>((resolve, reject) => {
          resolvers.push({ resolve, reject });
        });
      }),
    );

    setReplyQuote({
      environmentId: "env-local",
      originThreadId: "thr-chief-1",
      taskId: "task-a",
      threadId: "thr-work-a",
      title: "任务 A",
      assigneeName: "研发",
    });

    const sendA1 = interceptWorkCardReplyQuoteSend({
      prompt: "one",
      activeThreadId: "thr-chief-1",
      environmentId: "env-local",
      primaryEnvironmentId: "env-local",
      hasAttachments: false,
      isServerThread: true,
      isEn: false,
    });
    const doubleClickA = await interceptWorkCardReplyQuoteSend({
      prompt: "one",
      activeThreadId: "thr-chief-1",
      environmentId: "env-local",
      primaryEnvironmentId: "env-local",
      hasAttachments: false,
      isServerThread: true,
      isEn: false,
    });
    expect(doubleClickA).toEqual({ handled: true, clearComposer: false });
    await vi.waitFor(() => {
      expect(sent).toHaveLength(1);
    });

    setReplyQuote({
      environmentId: "env-local",
      originThreadId: "thr-chief-1",
      taskId: "task-b",
      threadId: "thr-work-b",
      title: "任务 B",
      assigneeName: "设计",
    });

    resolvers[0]!.resolve(
      new Response(
        JSON.stringify({
          continuation: {
            taskId: "task-a",
            threadId: "thr-work-a",
            runId: "run-1",
            delivery: "started",
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );
    const resA1 = await sendA1;
    expect(resA1).toEqual({ handled: true, clearComposer: false });
    expect(getActiveReplyQuote("env-local", "thr-chief-1")?.taskId).toBe("task-b");
    expect(getReplyQuoteError("env-local", "thr-chief-1")).toBeNull();

    const sendB1 = interceptWorkCardReplyQuoteSend({
      prompt: "fail-b",
      activeThreadId: "thr-chief-1",
      environmentId: "env-local",
      primaryEnvironmentId: "env-local",
      hasAttachments: false,
      isServerThread: true,
      isEn: false,
    });
    await vi.waitFor(() => {
      expect(sent).toHaveLength(2);
    });

    setReplyQuote({
      environmentId: "env-local",
      originThreadId: "thr-chief-1",
      taskId: "task-c",
      threadId: "thr-work-c",
      title: "任务 C",
      assigneeName: "测试",
    });

    resolvers[1]!.resolve(
      new Response(JSON.stringify({ error: "服务器繁忙" }), {
        status: 503,
        headers: { "Content-Type": "application/json" },
      }),
    );
    await sendB1;
    expect(getActiveReplyQuote("env-local", "thr-chief-1")?.taskId).toBe("task-c");
    expect(getReplyQuoteError("env-local", "thr-chief-1")).toBeNull();

    let callMode: "fail" | "ok" = "fail";
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        const body = JSON.parse(String(init?.body)) as { text: string; clientRequestId: string };
        const taskMatch = url.match(/\/tasks\/([^/]+)\/continue$/);
        sent.push({
          taskId: taskMatch?.[1] ?? "",
          text: body.text,
          clientRequestId: body.clientRequestId,
        });
        if (callMode === "fail") {
          return new Response(JSON.stringify({ error: "暂不可用" }), {
            status: 503,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response(
          JSON.stringify({
            continuation: {
              taskId: taskMatch?.[1] ?? "",
              threadId: "thr-work-c",
              runId: "run-next",
              delivery: "started",
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }),
    );

    await interceptWorkCardReplyQuoteSend({
      prompt: "one",
      activeThreadId: "thr-chief-1",
      environmentId: "env-local",
      primaryEnvironmentId: "env-local",
      hasAttachments: false,
      isServerThread: true,
      isEn: false,
    });
    const failedOneId = sent[sent.length - 1]!.clientRequestId;

    callMode = "ok";
    await interceptWorkCardReplyQuoteSend({
      prompt: "one",
      activeThreadId: "thr-chief-1",
      environmentId: "env-local",
      primaryEnvironmentId: "env-local",
      hasAttachments: false,
      isServerThread: true,
      isEn: false,
    });
    const retryOneId = sent[sent.length - 1]!.clientRequestId;
    expect(retryOneId).toBe(failedOneId);

    setReplyQuote({
      environmentId: "env-local",
      originThreadId: "thr-chief-1",
      taskId: "task-c",
      threadId: "thr-work-c",
      title: "任务 C",
      assigneeName: "测试",
    });
    await interceptWorkCardReplyQuoteSend({
      prompt: "two",
      activeThreadId: "thr-chief-1",
      environmentId: "env-local",
      primaryEnvironmentId: "env-local",
      hasAttachments: false,
      isServerThread: true,
      isEn: false,
    });
    const twoId = sent[sent.length - 1]!.clientRequestId;
    expect(twoId).not.toBe(failedOneId);

    setReplyQuote({
      environmentId: "env-local",
      originThreadId: "thr-chief-1",
      taskId: "task-c",
      threadId: "thr-work-c",
      title: "任务 C",
      assigneeName: "测试",
    });
    await interceptWorkCardReplyQuoteSend({
      prompt: "one",
      activeThreadId: "thr-chief-1",
      environmentId: "env-local",
      primaryEnvironmentId: "env-local",
      hasAttachments: false,
      isServerThread: true,
      isEn: false,
    });
    const secondOneId = sent[sent.length - 1]!.clientRequestId;
    expect(secondOneId).not.toBe(failedOneId);
    expect(secondOneId).not.toBe(twoId);
  });

  it("blocks remote environment SSE, work-task mutations, reply-quote intercept, and sidebar collapsing", async () => {
    vi.stubGlobal("window", {
      desktopBridge: { xtwork: true },
      dispatchEvent: () => true,
    });
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);

    const release = retainWorkCardsStream("env-remote", "thr-same", {
      primaryEnvironmentId: "env-local",
    });
    await Promise.resolve();
    expect(fetchSpy).toHaveBeenCalledTimes(0);
    release();

    await expect(
      continueWorkTask({
        originThreadId: "thr-same",
        taskId: "task-1",
        text: "hello",
        clientRequestId: "crq-remote",
        environmentId: "env-remote",
        primaryEnvironmentId: "env-local",
      }),
    ).rejects.toSatisfy((err: unknown) => isLeaderApiError(err) && err.code === "NON_PRIMARY_ENVIRONMENT");

    await expect(
      stopWorkTask({
        originThreadId: "thr-same",
        taskId: "task-1",
        environmentId: "env-remote",
        primaryEnvironmentId: "env-local",
      }),
    ).rejects.toSatisfy((err: unknown) => isLeaderApiError(err) && err.code === "NON_PRIMARY_ENVIRONMENT");

    await expect(
      promoteWorkThread({
        originThreadId: "thr-same",
        taskId: "task-1",
        environmentId: "env-remote",
        primaryEnvironmentId: "env-local",
      }),
    ).rejects.toSatisfy((err: unknown) => isLeaderApiError(err) && err.code === "NON_PRIMARY_ENVIRONMENT");

    setReplyQuote({
      environmentId: "env-local",
      originThreadId: "thr-same",
      taskId: "task-1",
      threadId: "thr-w1",
      title: "本机任务",
      assigneeName: "研发",
    });
    const remoteIntercept = await interceptWorkCardReplyQuoteSend({
      prompt: "hello remote",
      activeThreadId: "thr-same",
      environmentId: "env-remote",
      primaryEnvironmentId: "env-local",
      hasAttachments: false,
      isServerThread: true,
      isEn: false,
    });
    expect(remoteIntercept).toEqual({ handled: false });
    expect(fetchSpy).toHaveBeenCalledTimes(0);

    setWorkTasksLoaded(true);
    expect(
      canPromoteThreadToNavigator({
        environmentId: "env-remote",
        primaryEnvironmentId: "env-local",
        threadId: "thr-normal",
      }),
    ).toBe(false);
    expect(
      canPromoteThreadToNavigator({
        environmentId: "env-local",
        primaryEnvironmentId: "env-local",
        threadId: "thr-normal",
      }),
    ).toBe(true);

    const workMap = new Map(
      [1, 2, 3, 4, 5].map((idx) => [
        `thr-d-${idx}`,
        {
          taskId: `wt-${idx}`,
          threadId: `thr-d-${idx}`,
          title: `任务 ${idx}`,
          assigneeLeaderId: "leader-1",
          assigneeName: "研发",
          originLeaderId: "leader-chief",
          originThreadId: "thr-chief",
          projectId: "proj-1",
          status: "in_progress" as const,
          workspaceMode: "write" as const,
          waitingReason: null,
          outcomeKind: null,
          revision: 1,
        },
      ]),
    );
    const remoteThreads = [1, 2, 3, 4, 5].map((idx) => ({
      id: `thr-d-${idx}`,
      projectId: "proj-1",
      environmentId: "env-remote",
    }));
    const folderPart = partitionProjectDispatchedThreads(
      remoteThreads,
      workMap,
      false,
      null,
      "env-local",
    );
    expect(folderPart.visibleThreads).toHaveLength(5);
    expect(folderPart.showToggle).toBe(false);

    const flatPlan = buildFlatDispatchedCollapsePlan(
      remoteThreads,
      workMap,
      new Set(),
      null,
      "env-local",
    );
    expect(flatPlan.visibleThreads).toHaveLength(5);
    expect(flatPlan.hiddenThreads).toHaveLength(0);
  });

  it("rejects HTTP 200 responses when body stream fails or JSON is truncated, preserving reply quote and draft", async () => {
    vi.stubGlobal("window", {
      desktopBridge: { xtwork: true },
      dispatchEvent: () => true,
    });

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        const brokenStream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.error(new Error("connection reset mid-body"));
          },
        });
        return new Response(brokenStream, {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }),
    );

    setReplyQuote({
      environmentId: "env-local",
      originThreadId: "thr-chief-stream",
      taskId: "task-stream",
      threadId: "thr-w-stream",
      title: "流中断测试",
      assigneeName: "研发",
    });

    const streamFailResult = await interceptWorkCardReplyQuoteSend({
      prompt: "不要丢草稿",
      activeThreadId: "thr-chief-stream",
      environmentId: "env-local",
      primaryEnvironmentId: "env-local",
      hasAttachments: false,
      isServerThread: true,
      isEn: false,
    });
    expect(streamFailResult).toEqual({ handled: true, clearComposer: false });
    expect(getActiveReplyQuote("env-local", "thr-chief-stream")?.taskId).toBe("task-stream");
    expect(getReplyQuoteError("env-local", "thr-chief-stream")).toBeTruthy();

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        return new Response('{"continuation":', {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }),
    );

    await expect(
      continueWorkTask({
        originThreadId: "thr-chief-stream",
        taskId: "task-stream",
        text: "truncated",
        clientRequestId: "crq-trunc",
        environmentId: "env-local",
        primaryEnvironmentId: "env-local",
      }),
    ).rejects.toSatisfy((err: unknown) => isLeaderApiError(err) && err.code === "INVALID_RESPONSE_BODY");

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(null, { status: 204 })),
    );
    await expect(leaderApiRequest("noop", { method: "DELETE" })).resolves.toBeUndefined();
  });

  it("does not leak duplicate SSE connections when released and immediately re-subscribed during reconnect backoff", async () => {
    configureWorkCardsStoreForTests({ initialDelayMs: 180, maxDelayMs: 360, jitterMs: 0 });
    const envId = "local";
    const originId = "thr-chief-reconnect-race";

    const signals: AbortSignal[] = [];
    let fetchCount = 0;
    let resolveFirstFetch!: () => void;
    const firstFetchDone = new Promise<void>((resolve) => {
      resolveFirstFetch = resolve;
    });

    vi.stubGlobal(
      "fetch",
      vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        fetchCount += 1;
        if (init?.signal) {
          signals.push(init.signal);
        }
        if (fetchCount === 1) {
          resolveFirstFetch();
          return new Response(JSON.stringify({ error: "temporary unavailable" }), {
            status: 503,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(
                new TextEncoder().encode(`event: snapshot\ndata: ${JSON.stringify({ tasks: [] })}\n\n`),
              );
            },
          }),
          { status: 200, headers: { "Content-Type": "text/event-stream" } },
        );
      }),
    );

    const release1 = retainWorkCardsStream(envId, originId);
    await firstFetchDone;
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(fetchCount).toBe(1);

    release1();
    const release2 = retainWorkCardsStream(envId, originId);

    await vi.waitFor(() => {
      expect(fetchCount).toBe(2);
      expect(getWorkCardsThreadSnapshot(envId, originId).connected).toBe(true);
    });

    await new Promise((resolve) => setTimeout(resolve, 240));
    expect(fetchCount).toBe(2);
    const activeBeforeFinalRelease = signals.filter((s, idx) => idx > 0 && !s.aborted);
    expect(activeBeforeFinalRelease).toHaveLength(1);

    release2();
    expect(signals.slice(1).every((s) => s.aborted)).toBe(true);
    expect(getWorkCardsThreadSnapshot(envId, originId).connected).toBe(false);
  });

  it("ignores stale directory poll entries after SSE remove tombstone", async () => {
    upsertWorkThreadMeta({
      taskId: "wt-stale-1",
      threadId: "thr-stale-1",
      title: "待移除工作线程",
      assigneeLeaderId: "leader-design",
      assigneeName: "设计领航员",
      originLeaderId: "leader-chief",
      originThreadId: "thr-chief-1",
      projectId: "proj-1",
      status: "in_progress",
      workspaceMode: "write",
      waitingReason: null,
      outcomeKind: null,
      revision: 4,
    });
    expect(isDispatchedWorkThread("thr-stale-1")).toBe(true);

    removeWorkThreadMeta("thr-stale-1", { taskId: "wt-stale-1", revision: 5 });
    expect(isDispatchedWorkThread("thr-stale-1")).toBe(false);

    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(
          JSON.stringify({
            tasks: [
              {
                id: "wt-stale-1",
                leaderId: "leader-design",
                leaderName: "设计领航员",
                leaderAvatar: "",
                todoItemId: null,
                title: "待移除工作线程",
                description: "",
                projectId: "proj-1",
                status: "in_progress",
                tags: [],
                blockedReason: null,
                resultSummary: null,
                handoffNote: null,
                handoffFromLeaderId: null,
                threadId: "thr-stale-1",
                runId: "run-1",
                attemptCount: 1,
                maxAttempts: 5,
                createdAt: 1,
                updatedAt: 1,
                startedAt: 1,
                completedAt: null,
                originLeaderId: "leader-chief",
                originThreadId: "thr-chief-1",
                workspaceMode: "write",
                revision: 4,
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      ),
    );

    await fetchDispatchedWorkThreads();
    expect(isDispatchedWorkThread("thr-stale-1")).toBe(false);
    expect(getWorkThreadMeta("thr-stale-1")).toBeNull();

    upsertWorkThreadMeta({
      taskId: "wt-stale-1",
      threadId: "thr-stale-1",
      title: "重新激活任务",
      assigneeLeaderId: "leader-design",
      assigneeName: "设计领航员",
      originLeaderId: "leader-chief",
      originThreadId: "thr-chief-1",
      projectId: "proj-1",
      status: "in_progress",
      workspaceMode: "write",
      waitingReason: null,
      outcomeKind: null,
      revision: 6,
    });
    expect(isDispatchedWorkThread("thr-stale-1")).toBe(true);
    expect(getWorkThreadMeta("thr-stale-1")?.revision).toBe(6);
  });

  it("recognizes xtwork-work- prefix beyond the 100-task window and avoids snapshot tombstones suppressing same-revision upserts", () => {
    vi.stubGlobal("window", {
      desktopBridge: { xtwork: true },
      dispatchEvent: () => true,
    });
    setWorkTasksLoaded(true);

    const overflowWorkThreadId = `${WORK_THREAD_ID_PREFIX}0123456789abcdef0123`;
    expect(getWorkThreadMeta(overflowWorkThreadId)).toBeNull();
    expect(isDispatchedWorkThread(overflowWorkThreadId)).toBe(true);
    expect(
      canPromoteThreadToNavigator({
        environmentId: "env-local",
        primaryEnvironmentId: "env-local",
        threadId: overflowWorkThreadId,
      }),
    ).toBe(false);
    expect(
      canPromoteThreadToNavigator({
        environmentId: "env-local",
        primaryEnvironmentId: "env-local",
        threadId: "thr-regular-101",
      }),
    ).toBe(true);

    upsertWorkThreadMeta({
      taskId: "wt-snap-1",
      threadId: "thr-snap-1",
      title: "快照覆盖前任务",
      assigneeLeaderId: "leader-design",
      assigneeName: "设计领航员",
      originLeaderId: "leader-chief",
      originThreadId: "thr-chief-snap",
      projectId: "proj-1",
      status: "in_progress",
      workspaceMode: "write",
      waitingReason: null,
      outcomeKind: null,
      revision: 4,
    });
    expect(getWorkThreadMeta("thr-snap-1")?.revision).toBe(4);

    replaceWorkThreadMetaForOrigin("thr-chief-snap", []);
    expect(getWorkThreadMeta("thr-snap-1")).toBeNull();

    upsertWorkThreadMeta({
      taskId: "wt-snap-1",
      threadId: "thr-snap-1",
      title: "同版本重新到达",
      assigneeLeaderId: "leader-design",
      assigneeName: "设计领航员",
      originLeaderId: "leader-chief",
      originThreadId: "thr-chief-snap",
      projectId: "proj-1",
      status: "in_progress",
      workspaceMode: "write",
      waitingReason: null,
      outcomeKind: null,
      revision: 4,
    });
    expect(getWorkThreadMeta("thr-snap-1")?.title).toBe("同版本重新到达");
    expect(getWorkThreadMeta("thr-snap-1")?.revision).toBe(4);

    removeWorkThreadMeta("thr-snap-1", { taskId: "wt-snap-1", revision: 4 });
    expect(getWorkThreadMeta("thr-snap-1")).toBeNull();

    upsertWorkThreadMeta({
      taskId: "wt-snap-1",
      threadId: "thr-snap-1",
      title: "显式删除后旧版本不应复活",
      assigneeLeaderId: "leader-design",
      assigneeName: "设计领航员",
      originLeaderId: "leader-chief",
      originThreadId: "thr-chief-snap",
      projectId: "proj-1",
      status: "in_progress",
      workspaceMode: "write",
      waitingReason: null,
      outcomeKind: null,
      revision: 4,
    });
    expect(getWorkThreadMeta("thr-snap-1")).toBeNull();
  });

  it("distinguishes route-exit quote cleanup from explicit user cancel or quote replacement", async () => {
    vi.stubGlobal("window", {
      desktopBridge: { xtwork: true },
      dispatchEvent: () => true,
    });
    const resolvers: Array<(res: Response) => void> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(
        () =>
          new Promise<Response>((resolve) => {
            resolvers.push(resolve);
          }),
      ),
    );
    const okRes = () =>
      new Response(
        JSON.stringify({
          continuation: {
            taskId: "task-a",
            threadId: "thr-wa",
            runId: "run-1",
            delivery: "started",
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );

    setReplyQuote({
      environmentId: "env-local",
      originThreadId: "thr-origin",
      taskId: "task-a",
      threadId: "thr-wa",
      title: "任务 A",
      assigneeName: "研发",
    });
    const pRouteExit = interceptWorkCardReplyQuoteSend({
      prompt: "继续",
      activeThreadId: "thr-origin",
      environmentId: "env-local",
      primaryEnvironmentId: "env-local",
      hasAttachments: false,
      isServerThread: true,
      isEn: false,
    });
    await vi.waitFor(() => {
      expect(resolvers).toHaveLength(1);
    });
    clearReplyQuoteForRouteExit("env-local", "thr-origin");
    expect(getActiveReplyQuote("env-local", "thr-origin")).toBeNull();
    resolvers[0]!(okRes());
    expect(await pRouteExit).toEqual({ handled: true, clearComposer: true });

    setReplyQuote({
      environmentId: "env-local",
      originThreadId: "thr-origin",
      taskId: "task-a",
      threadId: "thr-wa",
      title: "任务 A",
      assigneeName: "研发",
    });
    const pUserCancelThenExit = interceptWorkCardReplyQuoteSend({
      prompt: "继续",
      activeThreadId: "thr-origin",
      environmentId: "env-local",
      primaryEnvironmentId: "env-local",
      hasAttachments: false,
      isServerThread: true,
      isEn: false,
    });
    await vi.waitFor(() => {
      expect(resolvers).toHaveLength(2);
    });
    clearReplyQuote("env-local", "thr-origin");
    clearReplyQuoteForRouteExit("env-local", "thr-origin");
    resolvers[1]!(okRes());
    expect(await pUserCancelThenExit).toEqual({ handled: true, clearComposer: false });

    setReplyQuote({
      environmentId: "env-local",
      originThreadId: "thr-origin",
      taskId: "task-a",
      threadId: "thr-wa",
      title: "任务 A",
      assigneeName: "研发",
    });
    const pSwitchThenExit = interceptWorkCardReplyQuoteSend({
      prompt: "继续",
      activeThreadId: "thr-origin",
      environmentId: "env-local",
      primaryEnvironmentId: "env-local",
      hasAttachments: false,
      isServerThread: true,
      isEn: false,
    });
    await vi.waitFor(() => {
      expect(resolvers).toHaveLength(3);
    });
    setReplyQuote({
      environmentId: "env-local",
      originThreadId: "thr-origin",
      taskId: "task-b",
      threadId: "thr-wb",
      title: "任务 B",
      assigneeName: "设计",
    });
    clearReplyQuoteForRouteExit("env-local", "thr-origin");
    resolvers[2]!(okRes());
    expect(await pSwitchThenExit).toEqual({ handled: true, clearComposer: false });

    const remoteRemember = await interceptLeaderComposerSend({
      prompt: "记住：不要改远端",
      activeThreadId: "xtwork-leader-leader-default-1",
      environmentId: "env-remote",
      primaryEnvironmentId: "env-local",
      isServerThread: true,
      isEn: false,
    });
    expect(remoteRemember).toEqual({ handled: false });
  });

  it("forwards current composer runtimeMode/interactionMode on cross-thread @mention and preserves draft on 409 refusal", async () => {
    vi.stubGlobal("window", { desktopBridge: {} });
    const sentBodies: Array<Record<string, unknown>> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes("/api/xtwork/im/leaders")) {
          if (init?.method === "POST" && url.includes("/mention")) {
            sentBodies.push(JSON.parse(String(init.body ?? "{}")) as Record<string, unknown>);
            return new Response(
              JSON.stringify({
                error: "这条对话需要审批。请到「小瞳」对话里发送。",
                code: "ORIGIN_MODE_STRICTER_THAN_TARGET",
              }),
              { status: 409, headers: { "Content-Type": "application/json" } },
            );
          }
          return new Response(
            JSON.stringify({
              leaders: [
                {
                  leader: {
                    id: "leader-default",
                    name: "小瞳",
                    avatar: "blue",
                    role: "",
                    status: "active",
                    pinnedThreadId: "xtwork-leader-default-1",
                    awarenessScope: { kind: "all_local" },
                  },
                  bindings: [],
                },
              ],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response("{}", { status: 200 });
      }),
    );
    const dir = await import("./leaderDirectoryStore");
    await dir.fetchLeaderDirectory();
    const res = await interceptLeaderComposerSend({
      prompt: "@小瞳 校验本机命令确认",
      activeThreadId: "thr-origin-full",
      environmentId: "env-local",
      primaryEnvironmentId: "env-local",
      isServerThread: true,
      isEn: false,
      originRuntimeMode: "approval-required",
      originInteractionMode: "default",
    });
    expect(res).toEqual({ handled: true, clearComposer: false });
    expect(sentBodies).toHaveLength(1);
    expect(sentBodies[0]).toMatchObject({
      originThreadId: "thr-origin-full",
      prompt: "校验本机命令确认",
      originRuntimeMode: "approval-required",
      originInteractionMode: "default",
    });
  });

  it("formats long deliverable paths with middle truncation and maps all work-card status states", () => {
    expect(formatDeliverableLabel("竞品分析报告", "/tmp/report.md")).toBe("竞品分析报告");
    const longPath = "apps/server/src/orchestration-v2/auth/oauth2-pkce-callback-validator-v12.test.ts";
    const formattedPath = formatDeliverableLabel("", longPath);
    expect(formattedPath.length).toBeLessThanOrEqual(40);
    expect(formattedPath).toContain("…");
    expect(formattedPath.endsWith(".test.ts")).toBe(true);

    expect(
      resolveWorkCardStatusPresentation(
        { status: "in_progress", outcomeKind: null, waitingReason: "approval" },
        "zh",
      ),
    ).toEqual({ label: "等待审批", tone: "attention" });
    expect(
      resolveWorkCardStatusPresentation(
        { status: "blocked", outcomeKind: "needs_user", waitingReason: null },
        "en",
      ),
    ).toEqual({ label: "Needs you", tone: "attention" });
    expect(
      resolveWorkCardStatusPresentation(
        { status: "done", outcomeKind: "completed", waitingReason: null },
        "zh",
      ),
    ).toEqual({ label: "已完成", tone: "done" });
    expect(
      resolveWorkCardStatusPresentation(
        { status: "cancelled", outcomeKind: "stopped", waitingReason: null },
        "zh",
      ),
    ).toEqual({ label: "已停止", tone: "stopped" });
  });
});
