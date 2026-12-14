import "~/index.css";
import { useState } from "react";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { render } from "../../../test/render";
import { ToastProvider } from "../ui/toast";
import { TooltipProvider } from "../ui/tooltip";
import { buildThreadActionMenuItems } from "../threadActionMenu.logic";
import { ChiefNavigatorOnboardingGate } from "./ChiefNavigatorOnboardingGate";
import { LeaderInlineWorkCards } from "./LeaderInlineWorkCards";
import { LeaderReplyQuoteBar } from "./LeaderReplyQuoteBar";
import { LeaderSidebarSlot } from "./LeaderSidebarSlot";
import { LeaderWorkCardsProvider } from "./LeaderWorkCardsContext";
import {
  LeaderDispatchedCollapseToggle,
  LeaderWorkThreadBadge,
  MAX_VISIBLE_DISPATCHED_PER_PROJECT,
  partitionProjectDispatchedThreads,
} from "./leaderSidebarWorkThreads";
import {
  isDispatchedWorkThread,
  resetLeaderDirectorySnapshotForTests,
  setLeaderDirectorySnapshot,
  setPrimaryLeaderState,
  upsertWorkThreadMeta,
} from "./leaderDirectoryStore";
import {
  DEFAULT_IM_DELEGATION_POLICY,
  type LeaderListItem,
  type WorkCard,
} from "./leaderTypes";
import {
  applyWorkCardSseEvent,
  getActiveReplyQuote,
  resetWorkCardsStoreForTests,
  setReplyQuote,
} from "./leaderWorkCardsStore";
import {
  interceptWorkCardReplyQuoteSend,
  resetWorkCardReplyAttemptsForTests,
} from "./useLeaderComposerIntercept";

vi.mock("../../environments/primary/desktopAuth", () => ({
  readDesktopPrimaryBearerToken: async () => "test-desktop-bearer",
}));

vi.mock("../../state/environments", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../state/environments")>();
  return {
    ...actual,
    usePrimaryEnvironmentId: () => EnvironmentId.make("local"),
  };
});

vi.mock("../../state/entities", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../state/entities")>();
  return {
    ...actual,
    useProjects: () => [
      {
        id: ProjectId.make("proj-web"),
        environmentId: EnvironmentId.make("local"),
        title: "官网项目",
        isScratch: false,
        archivedAt: null,
      },
      {
        id: ProjectId.make("proj-scratch"),
        environmentId: EnvironmentId.make("local"),
        title: "无项目",
        isScratch: true,
        archivedAt: null,
      },
    ],
    useQuietThreadShells: () => [],
  };
});

function stubDesktopBridge() {
  vi.stubGlobal("desktopBridge", {
    xtwork: true,
    getLocalEnvironmentEnabled: () => true,
    getLocalEnvironmentBootstraps: () => [],
  });
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function makeCard(overrides: Partial<WorkCard> = {}): WorkCard {
  return {
    taskId: "task-home",
    threadId: "thr-work-home",
    originMessageId: "msg-req-1",
    dispatchGroupId: "grp-1",
    assigneeLeaderId: "leader-design",
    assigneeName: "设计领航员",
    title: "首页改版",
    projectId: "proj-web",
    projectTitle: "官网项目",
    isNoProject: false,
    workspaceMode: "write",
    status: "in_progress",
    outcomeKind: null,
    waitingReason: null,
    resultSummary: "正在调整首屏布局",
    blockedReason: null,
    deliverables: [],
    reportState: null,
    revision: 1,
    ...overrides,
  };
}

function makeLeaderListItem(
  id: string,
  name: string,
  pinnedThreadId: string,
  defaultProjectId: string | null = null,
): LeaderListItem {
  return {
    leader: {
      id,
      name,
      avatar: "wf:v1:doodles:sprout",
      role: "领航员",
      status: "active",
      pinnedThreadId,
      defaultProjectId,
      awarenessScope: { kind: "all_local", projectIds: [] },
      ownerDmDesktopGrants: [],
      imPolicy: DEFAULT_IM_DELEGATION_POLICY,
      createdAt: 1,
      updatedAt: 1,
    },
    bindings: [],
    connections: [],
    needsYouCount: 0,
    runningCount: 0,
    pendingApprovalCount: 0,
    pausedPendingCount: 0,
  };
}

afterEach(() => {
  resetWorkCardsStoreForTests();
  resetLeaderDirectorySnapshotForTests();
  resetWorkCardReplyAttemptsForTests();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("gates fresh installs with Chief Navigator onboarding, preserves idempotent clientRequestId across retry, and skips existing users without flash", async () => {
  stubDesktopBridge();
  await page.viewport(1280, 860);

  const postBodies: Array<Record<string, unknown>> = [];
  let completedResult: { threadId: string; primaryLeaderId: string } | null = null;
  let postAttempt = 0;

  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/api/xtwork/im/leaders/primary") && (!init?.method || init.method === "GET")) {
        return jsonResponse({
          primaryLeaderId: null,
          leader: null,
          onboardingRequired: true,
        });
      }
      if (url.endsWith("/api/xtwork/im/leaders/primary") && init?.method === "POST") {
        postAttempt += 1;
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        postBodies.push(body);
        if (postAttempt === 1) {
          return jsonResponse({ error: "线程初始化超时，请重试。" }, 503);
        }
        return jsonResponse({
          primaryLeaderId: "leader-default",
          leader: {
            id: "leader-default",
            name: String(body.name),
            avatar: String(body.avatar),
            role: String(body.role),
            status: "active",
            pinnedThreadId: "xtwork-leader-leader-default-new",
            defaultProjectId: body.defaultProjectId ?? null,
            awarenessScope: { kind: "all_local", projectIds: [] },
            ownerDmDesktopGrants: [],
            createdAt: 1,
            updatedAt: 1,
          },
          threadId: "xtwork-leader-leader-default-new",
        });
      }
      return jsonResponse({});
    }),
  );

  {
    await using _screen = await render(
      <ChiefNavigatorOnboardingGate
        enabled
        onCompleted={(res) => {
          completedResult = { threadId: res.threadId, primaryLeaderId: res.primaryLeaderId };
        }}
      >
        <div data-testid="app-shell-ready">APP_SHELL_READY</div>
      </ChiefNavigatorOnboardingGate>,
      { router: "/" },
    );

    await expect.element(page.getByTestId("chief-navigator-onboarding")).toBeVisible();
    expect(page.getByTestId("app-shell-ready").query()).toBeNull();

    const projectSelect = page.getByTestId("chief-onboarding-project").element() as HTMLSelectElement;
    expect(Array.from(projectSelect.options).map((o) => o.textContent)).toEqual(["无项目", "官网项目"]);

    await page.getByTestId("chief-onboarding-name").fill("阿星总主管");
    await page.getByTestId("chief-onboarding-preset-engineering").click();
    await page.getByTestId("chief-onboarding-project").selectOptions("proj-web");

    await page.getByTestId("chief-onboarding-submit").click();
    await expect.element(page.getByTestId("chief-onboarding-error")).toBeVisible();
    expect(postBodies).toHaveLength(1);

    await page.getByTestId("chief-onboarding-submit").click();
    await expect.element(page.getByTestId("app-shell-ready")).toBeVisible();
    expect(postBodies).toHaveLength(2);
    expect(postBodies[1]?.clientRequestId).toBe(postBodies[0]?.clientRequestId);
    expect(postBodies[1]?.name).toBe("阿星总主管");
    expect(postBodies[1]?.defaultProjectId).toBe("proj-web");
    expect(completedResult).toEqual({
      threadId: "xtwork-leader-leader-default-new",
      primaryLeaderId: "leader-default",
    });
  }

  resetLeaderDirectorySnapshotForTests();
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/api/xtwork/im/leaders/primary")) {
        return jsonResponse({
          primaryLeaderId: "leader-default",
          leader: makeLeaderListItem("leader-default", "小瞳", "xtwork-leader-leader-default-1").leader,
          onboardingRequired: false,
        });
      }
      return jsonResponse({});
    }),
  );

  await using _existingScreen = await render(
    <ChiefNavigatorOnboardingGate enabled>
      <div data-testid="existing-user-app-shell">EXISTING_APP_SHELL</div>
    </ChiefNavigatorOnboardingGate>,
    { router: "/" },
  );

  await expect.element(page.getByTestId("existing-user-app-shell")).toBeVisible();
  expect(page.getByTestId("chief-navigator-onboarding").query()).toBeNull();
});

it("streams inline WorkCards via SSE, supports two-phase anchor migration, stop, promote, open, and remove", async () => {
  stubDesktopBridge();
  await page.viewport(1280, 900);

  const envId = EnvironmentId.make("local");
  const originThreadId = "xtwork-leader-leader-default-main";
  const openedThreads: string[] = [];
  const calledPaths: string[] = [];

  let sseController: ReadableStreamDefaultController<Uint8Array> | null = null;
  const encoder = new TextEncoder();
  const pushSse = (eventName: string, payload: unknown) => {
    sseController?.enqueue(encoder.encode(`event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`));
  };

  const cardWaiting = makeCard({
    taskId: "task-1",
    threadId: "thr-work-1",
    originMessageId: "msg-req-1",
    title: "代码审查",
    workspaceMode: "read",
    waitingReason: "checkout_busy",
    status: "in_progress",
    revision: 1,
  });
  const cardScratchDone = makeCard({
    taskId: "task-scratch",
    threadId: "thr-scratch-1",
    originMessageId: "msg-final-1",
    title: "整理竞品资料",
    projectId: null,
    projectTitle: "无项目",
    isNoProject: true,
    status: "done",
    outcomeKind: "completed",
    resultSummary: "已生成竞品分析.md",
    deliverables: [{ path: "竞品分析.md", title: "竞品分析报告" }],
    reportState: "delivered",
    revision: 2,
  });

  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      calledPaths.push(url);
      if (url.endsWith("/navigator-cards/events")) {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            sseController = controller;
            controller.enqueue(
              encoder.encode(
                `event: snapshot\ndata: ${JSON.stringify({ tasks: [cardWaiting, cardScratchDone] })}\n\n`,
              ),
            );
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { "Content-Type": "text/event-stream" },
        });
      }
      if (url.endsWith("/tasks/task-1/stop")) {
        return jsonResponse({ stop: { status: "stopping" } });
      }
      if (url.endsWith("/tasks/task-scratch/promote")) {
        return jsonResponse({
          projectId: "proj-new-1",
          threadId: "thr-scratch-1",
          card: {
            ...cardScratchDone,
            projectId: "proj-new-1",
            projectTitle: "竞品项目",
            isNoProject: false,
            revision: 3,
          },
        });
      }
      return jsonResponse({});
    }),
  );

  await using _screen = await render(
    <ToastProvider position="bottom-right" timeout={0}>
      <LeaderWorkCardsProvider
        environmentId={envId}
        threadId={originThreadId}
        enabled
        onOpenThread={(tid) => {
          openedThreads.push(tid);
        }}
      >
        <div data-testid="row-req">
          <LeaderInlineWorkCards messageId="msg-req-1" />
        </div>
        <div data-testid="row-final">
          <LeaderInlineWorkCards messageId="msg-final-1" />
        </div>
        <div data-testid="row-plain">
          <LeaderInlineWorkCards messageId="msg-plain-2" />
        </div>
      </LeaderWorkCardsProvider>
    </ToastProvider>,
    { router: "/" },
  );

  await expect.element(page.getByTestId("leader-work-card-task-1")).toBeVisible();
  await expect.element(page.getByTestId("work-card-status-task-1")).toHaveTextContent("等待同目录写入");
  await expect.element(page.getByTestId("work-card-readonly-task-1")).toBeVisible();
  expect(page.getByTestId("row-plain").element().children.length).toBe(0);

  await expect.element(page.getByTestId("leader-work-card-task-scratch")).toBeVisible();
  await expect.element(page.getByTestId("work-card-project-task-scratch")).toHaveTextContent("无项目");
  await expect.element(page.getByTestId("work-card-report-state-task-scratch")).toHaveTextContent("已汇报");
  await expect.element(page.getByTestId("work-card-deliverables-task-scratch")).toHaveTextContent("竞品分析报告");

  pushSse("upsert", {
    task: {
      ...cardWaiting,
      originMessageId: "msg-final-1",
      waitingReason: null,
      status: "in_progress",
      revision: 2,
    },
  });

  await vi.waitFor(() => {
    expect(page.getByTestId("row-req").element().children.length).toBe(0);
    expect(page.getByTestId("row-final").element().querySelector('[data-testid="leader-work-card-task-1"]')).not.toBeNull();
  });
  await expect.element(page.getByTestId("work-card-status-task-1")).toHaveTextContent("进行中");

  await page.getByTestId("work-card-open-task-1").click();
  expect(openedThreads).toEqual(["thr-work-1"]);

  await page.getByTestId("work-card-stop-task-1").click();
  await vi.waitFor(() => {
    expect(calledPaths.some((p) => p.endsWith("/tasks/task-1/stop"))).toBe(true);
  });

  await page.getByTestId("work-card-promote-task-scratch").click();
  await expect.element(page.getByTestId("work-card-project-task-scratch")).toHaveTextContent("竞品项目");
  expect(page.getByTestId("work-card-promote-task-scratch").query()).toBeNull();

  pushSse("remove", { taskId: "task-1", revision: 2 });
  await vi.waitFor(() => {
    expect(page.getByTestId("leader-work-card-task-1").query()).toBeNull();
  });
});

it("handles reply-quote lifecycle, Escape/close/thread-switch clearing, plain-text continue, approval 409 preservation, and attachment guard", async () => {
  stubDesktopBridge();
  await page.viewport(1280, 900);

  const envId = EnvironmentId.make("local");
  let focusCalls = 0;
  const continueCalls: Array<{ text: string; clientRequestId: string }> = [];

  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/navigator-cards/events")) {
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(
                new TextEncoder().encode(
                  `event: snapshot\ndata: ${JSON.stringify({ tasks: [] })}\n\n`,
                ),
              );
            },
          }),
          { status: 200, headers: { "Content-Type": "text/event-stream" } },
        );
      }
      if (url.endsWith("/tasks/task-home/continue")) {
        const body = JSON.parse(String(init?.body)) as { text: string; clientRequestId: string };
        continueCalls.push(body);
        if (body.text === "触发审批阻塞") {
          return jsonResponse(
            {
              error: "需要先审批",
              code: "WORK_THREAD_APPROVAL_REQUIRED",
            },
            409,
          );
        }
        return jsonResponse({
          continuation: {
            taskId: "task-home",
            threadId: "thr-work-home",
            runId: "run-next",
            delivery: "started",
          },
          card: makeCard({ status: "in_progress", revision: 2 }),
        });
      }
      return jsonResponse({});
    }),
  );

  function Harness() {
    const [activeThreadId, setActiveThreadId] = useState("thr-chief-1");
    return (
      <ToastProvider position="bottom-right" timeout={0}>
        <button
          type="button"
          data-testid="switch-thread-btn"
          onClick={() => setActiveThreadId("thr-chief-2")}
        >
          Switch
        </button>
        <LeaderWorkCardsProvider
          environmentId={envId}
          threadId={activeThreadId}
          enabled
          onFocusComposer={() => {
            focusCalls += 1;
          }}
        >
          <LeaderInlineWorkCards messageId="msg-1" />
          <LeaderReplyQuoteBar activeThreadId={activeThreadId} />
        </LeaderWorkCardsProvider>
      </ToastProvider>
    );
  }

  await using _screen = await render(<Harness />, { router: "/" });

  applyWorkCardSseEvent(envId, "thr-chief-1", {
    type: "snapshot",
    tasks: [makeCard({ originMessageId: "msg-1" })],
  });

  await expect.element(page.getByTestId("work-card-reply-task-home")).toBeVisible();
  await page.getByTestId("work-card-reply-task-home").click();
  await expect.element(page.getByTestId("leader-reply-quote-bar")).toBeVisible();
  await expect.element(page.getByTestId("leader-reply-quote-label")).toHaveTextContent(
    "回复「首页改版」 · 设计领航员",
  );
  expect(focusCalls).toBeGreaterThanOrEqual(1);

  window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  await vi.waitFor(() => {
    expect(page.getByTestId("leader-reply-quote-bar").query()).toBeNull();
  });

  await page.getByTestId("work-card-reply-task-home").click();
  await expect.element(page.getByTestId("leader-reply-quote-bar")).toBeVisible();
  await page.getByTestId("leader-reply-quote-close").click();
  await vi.waitFor(() => {
    expect(page.getByTestId("leader-reply-quote-bar").query()).toBeNull();
  });

  await page.getByTestId("work-card-reply-task-home").click();
  await expect.element(page.getByTestId("leader-reply-quote-bar")).toBeVisible();

  const attachmentGuard = await interceptWorkCardReplyQuoteSend({
    prompt: "带图片回复",
    activeThreadId: "thr-chief-1",
    environmentId: envId,
    hasAttachments: true,
    isServerThread: true,
    isEn: false,
  });
  expect(attachmentGuard).toEqual({ handled: true, clearComposer: false });
  expect(continueCalls).toHaveLength(0);
  await expect.element(page.getByTestId("leader-reply-quote-error")).toBeVisible();
  expect(page.getByTestId("leader-reply-quote-error").element().textContent).toContain("纯文本");

  const approvalBlocked1 = await interceptWorkCardReplyQuoteSend({
    prompt: "触发审批阻塞",
    activeThreadId: "thr-chief-1",
    environmentId: envId,
    hasAttachments: false,
    isServerThread: true,
    isEn: false,
  });
  expect(approvalBlocked1).toEqual({ handled: true, clearComposer: false });
  expect(getActiveReplyQuote("thr-chief-1")?.taskId).toBe("task-home");
  await expect.element(page.getByTestId("leader-reply-quote-error")).toBeVisible();
  expect(page.getByTestId("leader-reply-quote-error").element().textContent).toContain("原生审批");

  const approvalBlocked2 = await interceptWorkCardReplyQuoteSend({
    prompt: "触发审批阻塞",
    activeThreadId: "thr-chief-1",
    environmentId: envId,
    hasAttachments: false,
    isServerThread: true,
    isEn: false,
  });
  expect(approvalBlocked2).toEqual({ handled: true, clearComposer: false });
  expect(continueCalls).toHaveLength(2);
  expect(continueCalls[1]?.clientRequestId).toBe(continueCalls[0]?.clientRequestId);

  const succeeded = await interceptWorkCardReplyQuoteSend({
    prompt: "首屏标题再短一点",
    activeThreadId: "thr-chief-1",
    environmentId: envId,
    hasAttachments: false,
    isServerThread: true,
    isEn: false,
  });
  expect(succeeded).toEqual({ handled: true, clearComposer: true });
  expect(continueCalls[2]?.text).toBe("首屏标题再短一点");
  expect(continueCalls[2]?.clientRequestId).not.toBe(continueCalls[0]?.clientRequestId);
  await vi.waitFor(() => {
    expect(page.getByTestId("leader-reply-quote-bar").query()).toBeNull();
  });

  setReplyQuote({
    taskId: "task-home",
    threadId: "thr-work-home",
    title: "首页改版",
    assigneeName: "设计领航员",
    originThreadId: "thr-chief-1",
  });
  await expect.element(page.getByTestId("leader-reply-quote-bar")).toBeVisible();
  await page.getByTestId("switch-thread-btn").click();
  await vi.waitFor(() => {
    expect(getActiveReplyQuote("thr-chief-1")).toBeNull();
    expect(page.getByTestId("leader-reply-quote-bar").query()).toBeNull();
  });
});

it("pins primary Chief in sidebar, switches primary, patches defaultProjectId, renders work-thread badge, collapses >3 dispatched threads, and disables promote-to-navigator on work threads", async () => {
  stubDesktopBridge();
  await page.viewport(1280, 900);

  let currentPrimaryId = "leader-chief";
  const patchCalls: Array<{ url: string; body: Record<string, unknown> }> = [];
  const specialistItem = makeLeaderListItem("leader-design", "设计领航员", "xtwork-leader-design-1", null);
  const chiefItem = makeLeaderListItem("leader-chief", "小瞳", "xtwork-leader-chief-1", "proj-web");

  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;
      if (url.endsWith("/api/xtwork/im/leaders/primary") && init?.method === "PATCH") {
        patchCalls.push({ url, body: body ?? {} });
        currentPrimaryId = String(body?.primaryLeaderId ?? currentPrimaryId);
        return jsonResponse({ primaryLeaderId: currentPrimaryId });
      }
      if (url.endsWith("/api/xtwork/im/leaders/primary")) {
        return jsonResponse({
          primaryLeaderId: currentPrimaryId,
          leader: currentPrimaryId === "leader-chief" ? chiefItem.leader : specialistItem.leader,
          onboardingRequired: false,
        });
      }
      if (url.endsWith("/api/xtwork/im/leaders/leader-design") && init?.method === "PATCH") {
        patchCalls.push({ url, body: body ?? {} });
        return jsonResponse({
          leader: { ...specialistItem.leader, defaultProjectId: body?.defaultProjectId ?? null },
        });
      }
      if (url.endsWith("/api/xtwork/im/leaders")) {
        return jsonResponse({ leaders: [specialistItem, chiefItem] });
      }
      if (url.endsWith("/api/xtwork/im/tasks")) {
        return jsonResponse({ tasks: [] });
      }
      return jsonResponse({});
    }),
  );

  setLeaderDirectorySnapshot([specialistItem, chiefItem]);
  setPrimaryLeaderState({ primaryLeaderId: "leader-chief", onboardingRequired: false });
  for (let idx = 1; idx <= 5; idx += 1) {
    upsertWorkThreadMeta({
      taskId: `wt-${idx}`,
      threadId: `thr-dispatched-${idx}`,
      title: `派发任务 ${idx}`,
      assigneeLeaderId: "leader-design",
      assigneeName: "设计领航员",
      originLeaderId: "leader-chief",
      originThreadId: "xtwork-leader-chief-1",
      projectId: "proj-web",
      status: "in_progress",
      workspaceMode: idx === 1 ? "read" : "write",
      waitingReason: null,
      outcomeKind: null,
      revision: 1,
    });
  }

  function SidebarWorkThreadsHarness() {
    const [expanded, setExpanded] = useState(false);
    const projectThreads = [
      { id: "thr-normal-1", title: "普通对话" },
      { id: "thr-dispatched-1", title: "派发任务 1" },
      { id: "thr-dispatched-2", title: "派发任务 2" },
      { id: "thr-dispatched-3", title: "派发任务 3" },
      { id: "thr-dispatched-4", title: "派发任务 4" },
      { id: "thr-dispatched-5", title: "派发任务 5" },
    ];
    const workMap = new Map(
      [1, 2, 3, 4, 5].map((idx) => [
        `thr-dispatched-${idx}`,
        {
          taskId: `wt-${idx}`,
          threadId: `thr-dispatched-${idx}`,
          title: `派发任务 ${idx}`,
          assigneeLeaderId: "leader-design",
          assigneeName: "设计领航员",
          originLeaderId: "leader-chief",
          originThreadId: "xtwork-leader-chief-1",
          projectId: "proj-web",
          status: "in_progress" as const,
          workspaceMode: "write" as const,
          waitingReason: null,
          outcomeKind: null,
          revision: 1,
        },
      ]),
    );
    const partitioned = partitionProjectDispatchedThreads(projectThreads, workMap, expanded);
    return (
      <TooltipProvider>
        <LeaderSidebarSlot />
        <ul data-testid="project-thread-list">
          {partitioned.visibleThreads.map((t) => (
            <li key={t.id} data-testid={`sidebar-item-${t.id}`}>
              <LeaderWorkThreadBadge threadId={t.id} />
              <span>{t.title}</span>
            </li>
          ))}
          {partitioned.totalDispatchedCount > MAX_VISIBLE_DISPATCHED_PER_PROJECT ? (
            <LeaderDispatchedCollapseToggle
              projectKey="proj-web"
              hiddenCount={partitioned.hiddenDispatchedCount}
              expanded={expanded}
              onToggle={() => setExpanded((prev) => !prev)}
            />
          ) : null}
        </ul>
      </TooltipProvider>
    );
  }

  await using _screen = await render(<SidebarWorkThreadsHarness />, { router: "/" });

  await expect.element(page.getByTestId("leader-primary-badge-leader-chief")).toHaveTextContent("总主管");
  const rows = Array.from(document.querySelectorAll('[data-testid^="leader-row-"]'));
  expect(rows[0]?.getAttribute("data-testid")).toBe("leader-row-leader-chief");

  await page.getByTestId("leader-row-actions-leader-design").click();
  await page.getByTestId("leader-edit-default-project-leader-design").click();
  await page.getByTestId("leader-default-project-select-leader-design").selectOptions("proj-web");
  await page.getByTestId("leader-default-project-save-leader-design").click();
  await vi.waitFor(() => {
    expect(patchCalls.some((c) => c.url.endsWith("/leaders/leader-design") && c.body.defaultProjectId === "proj-web")).toBe(true);
  });

  await page.getByTestId("leader-row-actions-leader-design").click();
  await page.getByTestId("leader-set-primary-leader-design").click();
  await expect.element(page.getByTestId("leader-primary-badge-leader-design")).toHaveTextContent("总主管");
  const rowsAfterSwitch = Array.from(document.querySelectorAll('[data-testid^="leader-row-"]'));
  expect(rowsAfterSwitch[0]?.getAttribute("data-testid")).toBe("leader-row-leader-design");

  const badgeEl = page.getByTestId("sidebar-work-thread-badge-thr-dispatched-1").element();
  expect(badgeEl.getAttribute("data-assignee-name")).toBe("设计领航员");
  expect(badgeEl.getAttribute("title")).toContain("设计领航员");
  expect(page.getByTestId("sidebar-work-thread-badge-thr-normal-1").query()).toBeNull();

  await expect.element(page.getByTestId("sidebar-dispatched-toggle-proj-web")).toHaveTextContent("+2 更多派发对话");
  expect(page.getByTestId("sidebar-item-thr-dispatched-4").query()).toBeNull();
  expect(page.getByTestId("sidebar-item-thr-dispatched-5").query()).toBeNull();

  await page.getByTestId("sidebar-dispatched-toggle-proj-web").click();
  await expect.element(page.getByTestId("sidebar-item-thr-dispatched-4")).toBeVisible();
  await expect.element(page.getByTestId("sidebar-item-thr-dispatched-5")).toBeVisible();
  await expect.element(page.getByTestId("sidebar-dispatched-toggle-proj-web")).toHaveTextContent("收起派发对话");

  const menuBase = {
    canOperate: true,
    canFind: false,
    branch: null,
    projectFilter: null,
    isPinned: false,
    isSettled: false,
    autoSettleEnabled: true,
    isSnoozed: false,
    canSnoozeNow: false,
    isRegeneratingTitle: false,
    isRunning: false,
    supports: {
      settlement: true,
      autoSettleOptOut: false,
      snooze: false,
      pinning: false,
      titleRegeneration: false,
    },
    snoozePresets: [],
    turnIntoNavigatorLabel: "转为领航员",
  };

  expect(isDispatchedWorkThread("thr-dispatched-1")).toBe(true);
  expect(isDispatchedWorkThread("thr-normal-1")).toBe(false);

  const workThreadMenu = buildThreadActionMenuItems({
    ...menuBase,
    canTurnIntoNavigator: !isDispatchedWorkThread("thr-dispatched-1"),
  });
  expect(workThreadMenu.some((item) => item.id === "turn-into-navigator")).toBe(false);

  const normalThreadMenu = buildThreadActionMenuItems({
    ...menuBase,
    canTurnIntoNavigator: !isDispatchedWorkThread("thr-normal-1"),
  });
  expect(normalThreadMenu.some((item) => item.id === "turn-into-navigator")).toBe(true);
});
