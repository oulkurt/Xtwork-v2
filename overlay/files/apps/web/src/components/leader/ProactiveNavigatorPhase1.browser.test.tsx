import "~/index.css";
import { useState } from "react";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { EnvironmentId } from "@t3tools/contracts";
import { render } from "../../../test/render";
import { ToastProvider } from "../ui/toast";
import { LeaderAutonomyControl } from "./LeaderAutonomyControl";
import { LeaderSupervisoryBar } from "./LeaderSupervisoryBar";
import { LeaderThreadCards } from "./LeaderThreadCards";
import { ProactiveThreadPanel } from "./ProactiveThreadPanel";
import { resetLeaderDirectorySnapshotForTests } from "./leaderDirectoryStore";
import {
  DEFAULT_IM_DELEGATION_POLICY,
  type LeaderListItem,
  type LeaderOverview,
  type NavigatorAutonomyMode,
  type ProactiveJobItem,
  type ProactivePendingTodoItem,
} from "./leaderTypes";

vi.mock("../../environments/primary/desktopAuth", () => ({
  readDesktopPrimaryBearerToken: async () => "test-bearer",
}));

vi.mock("../../state/environments", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../state/environments")>();
  return {
    ...actual,
    usePrimaryEnvironmentId: () => "local" as EnvironmentId,
  };
});

vi.mock("../../state/entities", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../state/entities")>();
  return {
    ...actual,
    useProjects: () => [],
    useQuietThreadShells: () => [],
  };
});

afterEach(() => {
  resetLeaderDirectorySnapshotForTests();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function stubDesktopBridge() {
  vi.stubGlobal("desktopBridge", {
    xtwork: true,
    getLocalEnvironmentEnabled: () => true,
    getLocalEnvironmentBootstraps: () => [],
  });
}

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function makeLeaderListItem(autonomyMode: NavigatorAutonomyMode = "assist"): LeaderListItem {
  return {
    leader: {
      id: "leader-default",
      name: "小瞳",
      avatar: "瞳",
      role: "你的个人与团队领航员",
      status: "active",
      pinnedThreadId: "xtwork-leader-leader-default-proactive",
      awarenessScope: { kind: "all_local", projectIds: [] },
      ownerDmDesktopGrants: [],
      imPolicy: DEFAULT_IM_DELEGATION_POLICY,
      autonomyMode,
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

function makeJob(overrides: Partial<ProactiveJobItem> & { readonly jobId: string; readonly title: string }): ProactiveJobItem {
  return {
    environmentId: "local",
    sourceThreadId: "thread-ordinary-1",
    status: "succeeded",
    resultVersion: 1,
    resultStatus: "passed",
    createdAt: 1700000000000,
    updatedAt: 1700000001000,
    completedAt: 1700000001000,
    ...overrides,
  };
}

function makeTodo(
  overrides: Partial<ProactivePendingTodoItem> & {
    readonly todoKey: string;
    readonly factKind: ProactivePendingTodoItem["factKind"];
    readonly title: string;
  },
): ProactivePendingTodoItem {
  return {
    environmentId: "local",
    sourceThreadId: "thread-work-1",
    stateVersion: 1,
    priority: "P0",
    status: "pending",
    createdAt: 1700000000000,
    updatedAt: 1700000001000,
    ...overrides,
  };
}

it("renders single-thread job receipts on ordinary conversations, guards unverified passes, shows failed details, and plays xtwork-ai-reveal only once on live updates", async () => {
  stubDesktopBridge();
  const encoder = new TextEncoder();
  let sseController: ReadableStreamDefaultController<Uint8Array> | null = null;
  const opened: string[] = [];

  const historyVerifiedPass = makeJob({
    jobId: "job-history-pass",
    title: "单元测试套件",
    resultStatus: "passed",
    resultVersion: 1,
    verifiedPassEvidence: {
      verified: true,
      exitCode: 0,
      evidenceRef: "artifact:unit-report-104",
      checkedAt: 1700000001000,
    },
  });

  const unverifiedPass = makeJob({
    jobId: "job-unverified-pass",
    title: "类型检查任务",
    resultStatus: "passed",
    resultVersion: 1,
    verifiedPassEvidence: null,
  });

  const failedJob = makeJob({
    jobId: "job-failed-1",
    sourceThreadId: "thread-other-origin",
    title: "集成构建校验",
    status: "failed",
    resultStatus: "failed",
    resultVersion: 1,
    failedItems: [
      {
        id: "fail-item-1",
        label: "Auth middleware spec",
        detail: "expected 401 got 500",
        evidenceRef: "auth.test.ts:42",
      },
    ],
    evidenceEntries: [
      {
        label: "Vitest log",
        ref: "logs/vitest-88.log",
      },
    ],
    nextAction: {
      label: "查看失败日志",
      actionKind: "open_evidence",
    },
  });

  let liveJob: ProactiveJobItem = makeJob({
    jobId: "job-live-1",
    title: "实时回归检查",
    status: "running",
    resultStatus: null,
    resultVersion: null,
    completedAt: null,
  });

  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/threads/thread-ordinary-1/navigator-cards")) {
        return jsonResponse({ mentions: [], memoryReceipts: [] });
      }
      if (url.includes("/threads/thread-ordinary-1/proactive/events")) {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            sseController = controller;
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { "Content-Type": "text/event-stream" },
        });
      }
      if (url.includes("/threads/thread-ordinary-1/proactive")) {
        return jsonResponse({
          threadId: "thread-ordinary-1",
          autonomyMode: "assist",
          jobs: [historyVerifiedPass, unverifiedPass, failedJob, liveJob],
          pendingTodos: [],
          chain: null,
        });
      }
      return jsonResponse({});
    }),
  );

  await page.viewport(1280, 900);
  await using _screen = await render(
    <LeaderThreadCards
      threadId="thread-ordinary-1"
      environmentId={EnvironmentId.make("local")}
      onOpenThread={(_envId, tid) => opened.push(tid)}
    />,
    { router: "/local/thread-ordinary-1" },
  );

  await expect.element(page.getByTestId("proactive-thread-panel")).toBeVisible();
  expect(page.getByTestId("leader-thread-cards").query()).toBeNull();

  const historyCard = page.getByTestId("proactive-job-job-history-pass");
  await expect.element(historyCard).toBeVisible();
  expect(historyCard.element().textContent).toContain("已通过");
  await expect.element(page.getByTestId("proactive-job-verified-evidence-job-history-pass")).toHaveTextContent(
    "artifact:unit-report-104",
  );
  expect(historyCard.element().classList.contains("xtwork-ai-reveal")).toBe(false);

  const unverifiedCard = page.getByTestId("proactive-job-job-unverified-pass");
  await expect.element(unverifiedCard).toBeVisible();
  expect(unverifiedCard.element().textContent).toContain("未核验");
  expect(unverifiedCard.element().textContent).not.toContain("已通过");
  expect(page.getByTestId("proactive-job-verified-evidence-job-unverified-pass").query()).toBeNull();

  const failedCard = page.getByTestId("proactive-job-job-failed-1");
  await expect.element(failedCard).toBeVisible();
  expect(failedCard.element().textContent).toContain("失败");
  expect(page.getByTestId("proactive-job-failed-items-job-failed-1").element().textContent).toContain(
    "Auth middleware spec",
  );
  expect(failedCard.element().textContent).toContain("expected 401 got 500");
  expect(failedCard.element().textContent).toContain("auth.test.ts:42");
  expect(failedCard.element().textContent).toContain("Vitest log");
  expect(failedCard.element().textContent).toContain("logs/vitest-88.log");
  await page.getByTestId("proactive-job-next-action-job-failed-1").click();
  expect(opened).toEqual(["thread-other-origin"]);

  const liveCardInitial = page.getByTestId("proactive-job-job-live-1").element();
  expect(liveCardInitial.textContent).toContain("进行中");
  expect(liveCardInitial.classList.contains("xtwork-ai-reveal")).toBe(false);

  liveJob = makeJob({
    jobId: "job-live-1",
    title: "实时回归检查",
    status: "succeeded",
    resultStatus: "passed",
    resultVersion: 1,
    verifiedPassEvidence: {
      verified: true,
      exitCode: 0,
      evidenceRef: "ci:run-991",
      checkedAt: 1700000005000,
    },
  });

  await vi.waitFor(() => {
    expect(sseController).not.toBeNull();
  });
  sseController!.enqueue(encoder.encode('event: update\ndata: {"type":"job_completed"}\n\n'));

  await vi.waitFor(() => {
    const el = page.getByTestId("proactive-job-job-live-1").element();
    expect(el.textContent).toContain("已通过");
    expect(el.textContent).toContain("ci:run-991");
    expect(el.classList.contains("xtwork-ai-reveal")).toBe(true);
  });

  const liveCardAfterReveal = page.getByTestId("proactive-job-job-live-1").element();
  expect(page.getByTestId("proactive-job-job-history-pass").element().classList.contains("xtwork-ai-reveal")).toBe(
    false,
  );

  sseController!.enqueue(encoder.encode('event: update\ndata: {"type":"heartbeat"}\n\n'));
  await new Promise((resolve) => setTimeout(resolve, 220));
  expect(page.getByTestId("proactive-job-job-live-1").element()).toBe(liveCardAfterReveal);
  expect(page.getByTestId("proactive-job-job-history-pass").element().classList.contains("xtwork-ai-reveal")).toBe(
    false,
  );
  (sseController as ReadableStreamDefaultController<Uint8Array> | null)?.close();
});

it("renders distinct per-request P0 todos in ProactiveThreadPanel and LeaderSupervisoryBar, forbids acknowledging approvals, sends expectedStateVersion on failure ack, and deduplicates Needs You count", async () => {
  stubDesktopBridge();
  const calls: Array<{ readonly path: string; readonly body?: Record<string, unknown> }> = [];
  const threadPanelOpened: string[] = [];
  const barOpened: string[] = [];

  const approvalR1 = makeTodo({
    todoKey: "todo-r1",
    requestId: "R1",
    sourceThreadId: "thread-work-1",
    factKind: "approval",
    stateVersion: 2,
    title: "需要批准执行构建命令",
    detail: "pnpm build",
    evidenceRef: "cmd:build-r1",
  });
  const approvalR2 = makeTodo({
    todoKey: "todo-r2",
    requestId: "R2",
    sourceThreadId: "thread-work-1",
    factKind: "approval",
    stateVersion: 3,
    title: "需要批准执行构建命令",
    detail: "pnpm build",
    evidenceRef: "cmd:build-r2",
  });
  const panelFailTodo = makeTodo({
    todoKey: "todo-panel-fail",
    sourceThreadId: "thread-work-1",
    factKind: "job_failed",
    stateVersion: 4,
    title: "单元测试失败",
    detail: "2 个断言失败",
    evidenceRef: "logs/unit-fail.log",
  });
  const overlappingApprovalTodo = makeTodo({
    todoKey: "todo-overlap-apr",
    requestId: "apr-shared",
    sourceThreadId: "thread-shared",
    factKind: "approval",
    stateVersion: 1,
    title: "共享审批项",
  });
  const barFailTodo = makeTodo({
    todoKey: "todo-bar-fail",
    taskId: "task-blocked-9",
    sourceThreadId: "thread-fail-9",
    factKind: "failed",
    stateVersion: 7,
    title: "部署脚本超时",
    detail: "退出码 124",
    evidenceRef: "logs/deploy-timeout.log",
  });

  let panelTodos: ProactivePendingTodoItem[] = [approvalR1, approvalR2, panelFailTodo];
  const leaderItem = makeLeaderListItem("assist");
  let currentOverview: LeaderOverview = {
    leader: leaderItem.leader,
    connections: [],
    pausedPending: [],
    proactiveConsumerStatus: "degraded",
    proactiveTodos: [overlappingApprovalTodo, approvalR1, approvalR2, barFailTodo],
    approvals: [
      {
        id: "apr-shared",
        turnId: "run-shared",
        threadId: "thread-shared",
        leaderId: "leader-default",
        toolName: "im__memory_share",
        replyAudience: "group",
        details: "{}",
      },
    ],
    needsYou: {
      snapshotSequence: 5,
      needsYouCount: 3,
      runningCount: 0,
      completedCount: 0,
      failedCount: 1,
      pendingApprovalCount: 1,
      threads: [
        {
          threadId: "thread-work-1",
          projectId: "proj-1",
          projectTitle: "App",
          title: "工作线程 1",
          phase: "waiting_for_approval",
          headline: "等待批准",
          replyAudience: "local_only",
          isProtected: false,
          updatedAt: new Date().toISOString(),
          pendingApprovalCount: 0,
        },
        {
          threadId: "thread-fail-9",
          projectId: "proj-1",
          projectTitle: "App",
          title: "部署线程 9",
          phase: "failed",
          headline: "失败",
          replyAudience: "local_only",
          isProtected: false,
          updatedAt: new Date().toISOString(),
          pendingApprovalCount: 0,
        },
        {
          threadId: "thread-independent",
          projectId: "proj-1",
          projectTitle: "App",
          title: "独立待输入线程",
          phase: "waiting_for_input",
          headline: "等你决定",
          replyAudience: "local_only",
          isProtected: false,
          updatedAt: new Date().toISOString(),
          pendingApprovalCount: 0,
        },
      ],
    },
    tasks: [
      {
        id: "task-blocked-9",
        leaderId: "leader-default",
        leaderName: "小瞳",
        leaderAvatar: "瞳",
        todoItemId: null,
        title: "部署任务",
        description: "",
        projectId: "proj-1",
        status: "blocked",
        tags: [],
        blockedReason: "timeout",
        resultSummary: null,
        handoffNote: null,
        handoffFromLeaderId: null,
        threadId: "thread-fail-9",
        runId: null,
        attemptCount: 1,
        maxAttempts: 1,
        createdAt: 1,
        updatedAt: 1,
        startedAt: 1,
        completedAt: null,
      },
    ],
  };

  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const idx = url.indexOf("/api/xtwork/im/");
      const path = (idx >= 0 ? url.slice(idx + "/api/xtwork/im/".length) : url).split("?")[0] ?? "";
      const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;
      calls.push(body ? { path, body } : { path });

      if (path === "threads/thread-work-1/proactive/events") {
        return new Response(new ReadableStream<Uint8Array>({ start() {} }), {
          status: 200,
          headers: { "Content-Type": "text/event-stream" },
        });
      }
      if (path === "threads/thread-work-1/proactive") {
        return jsonResponse({
          threadId: "thread-work-1",
          autonomyMode: "assist",
          jobs: [],
          pendingTodos: panelTodos,
          chain: null,
        });
      }
      if (path === "leaders") {
        return jsonResponse({ leaders: [leaderItem] });
      }
      if (path === "leaders/leader-default/overview") {
        return jsonResponse(currentOverview);
      }
      if (path === "proactive/todos/todo-panel-fail/acknowledge") {
        panelTodos = panelTodos.filter((item) => item.todoKey !== "todo-panel-fail");
        return jsonResponse({ todo: { ...panelFailTodo, status: "acknowledged" } });
      }
      if (path === "proactive/todos/todo-bar-fail/acknowledge") {
        currentOverview = {
          ...currentOverview,
          proactiveTodos: (currentOverview.proactiveTodos ?? []).filter((item) => item.todoKey !== "todo-bar-fail"),
          needsYou: {
            ...currentOverview.needsYou,
            threads: currentOverview.needsYou.threads.filter((t) => t.threadId !== "thread-fail-9"),
          },
          tasks: [],
        };
        return jsonResponse({ todo: { ...barFailTodo, status: "acknowledged" } });
      }
      return jsonResponse({});
    }),
  );

  await page.viewport(1280, 900);
  await using _screen = await render(
    <ToastProvider position="bottom-right" timeout={0}>
      <LeaderSupervisoryBar
        threadId="xtwork-leader-leader-default-proactive"
        environmentId={EnvironmentId.make("local")}
        onOpenThread={(tid) => barOpened.push(tid)}
      />
      <ProactiveThreadPanel
        threadId="thread-work-1"
        environmentId={EnvironmentId.make("local")}
        onOpenThread={(_envId, tid) => threadPanelOpened.push(tid)}
      />
    </ToastProvider>,
    { router: "/local/xtwork-leader-leader-default-proactive" },
  );

  await expect.element(page.getByTestId("proactive-todo-todo-r1")).toBeVisible();
  await expect.element(page.getByTestId("proactive-todo-todo-r2")).toBeVisible();
  expect(page.getByTestId("proactive-todo-ack-todo-r1").query()).toBeNull();
  expect(page.getByTestId("proactive-todo-ack-todo-r2").query()).toBeNull();
  await page.getByTestId("proactive-todo-review-todo-r1").click();
  expect(threadPanelOpened).toEqual(["thread-work-1"]);

  await page.getByTestId("proactive-todo-ack-todo-panel-fail").click();
  await vi.waitFor(() => {
    expect(
      calls.some(
        (c) => c.path === "proactive/todos/todo-panel-fail/acknowledge" && c.body?.expectedStateVersion === 4,
      ),
    ).toBe(true);
    expect(page.getByTestId("proactive-todo-todo-panel-fail").query()).toBeNull();
  });

  await expect.element(page.getByRole("button", { name: "待你处理 (5)" })).toBeVisible();
  await page.getByRole("button", { name: "待你处理 (5)" }).click();
  await expect.element(page.getByTestId("leader-needs-you-panel")).toBeVisible();
  await expect.element(page.getByTestId("leader-proactive-degraded-pill")).toHaveTextContent("同步降级");

  await expect.element(page.getByTestId("leader-proactive-todo-todo-r1")).toBeVisible();
  await expect.element(page.getByTestId("leader-proactive-todo-todo-r2")).toBeVisible();
  expect(page.getByTestId("leader-proactive-todo-todo-r1").element().textContent).toContain("R1");
  expect(page.getByTestId("leader-proactive-todo-todo-r2").element().textContent).toContain("R2");
  expect(page.getByTestId("leader-proactive-todo-ack-todo-r1").query()).toBeNull();
  expect(page.getByTestId("leader-proactive-todo-ack-todo-r2").query()).toBeNull();
  await page.getByTestId("leader-proactive-todo-review-todo-r2").click();
  expect(barOpened).toEqual(["thread-work-1"]);

  await expect.element(page.getByTestId("leader-proactive-todo-evidence-todo-bar-fail")).toHaveTextContent(
    "logs/deploy-timeout.log",
  );
  await page.getByTestId("leader-proactive-todo-ack-todo-bar-fail").click();
  await vi.waitFor(() => {
    expect(
      calls.some(
        (c) => c.path === "proactive/todos/todo-bar-fail/acknowledge" && c.body?.expectedStateVersion === 7,
      ),
    ).toBe(true);
  });
  await expect.element(page.getByRole("button", { name: "待你处理 (4)" })).toBeVisible();
});

function AutonomyHarness() {
  const [mode, setMode] = useState<NavigatorAutonomyMode>("observe");
  return (
    <div data-testid="autonomy-narrow-box" className="w-full max-w-full p-2">
      <LeaderAutonomyControl value={mode} onSelect={setMode} />
    </div>
  );
}

it("toggles LeaderAutonomyControl via click and ArrowRight/ArrowLeft, excludes autonomous_scoped, persists via supervisory bar with error handling, and stays overflow-free at 320px/360px with reduced motion safety", async () => {
  await page.viewport(320, 640);
  await using standalone = await render(<AutonomyHarness />);

  const control = page.getByTestId("leader-autonomy-control").element() as HTMLElement;
  const radios = Array.from(control.querySelectorAll<HTMLButtonElement>('[role="radio"]'));
  expect(radios).toHaveLength(2);
  expect(control.querySelector('[data-testid*="autonomous_scoped"]')).toBeNull();
  expect(control.textContent).not.toContain("autonomous_scoped");
  expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(document.documentElement.clientWidth + 1);
  expect(control.scrollWidth).toBeLessThanOrEqual(control.clientWidth + 1);

  const observeBtn = page.getByTestId("leader-autonomy-observe").element() as HTMLButtonElement;
  const assistBtn = page.getByTestId("leader-autonomy-assist").element() as HTMLButtonElement;
  expect(observeBtn.getAttribute("aria-checked")).toBe("true");
  expect(assistBtn.getAttribute("aria-checked")).toBe("false");
  expect(observeBtn.className).not.toContain("transition-all");
  expect(observeBtn.className).not.toContain("transition-shadow");

  observeBtn.focus();
  observeBtn.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
  await vi.waitFor(() => {
    expect(assistBtn.getAttribute("aria-checked")).toBe("true");
    expect(document.activeElement).toBe(assistBtn);
  });

  assistBtn.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }));
  await vi.waitFor(() => {
    expect(observeBtn.getAttribute("aria-checked")).toBe("true");
    expect(document.activeElement).toBe(observeBtn);
  });

  await page.getByTestId("leader-autonomy-assist").click();
  await expect.element(page.getByTestId("leader-autonomy-assist")).toHaveAttribute("aria-checked", "true");

  await page.viewport(360, 640);
  expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(document.documentElement.clientWidth + 1);

  const hasReducedMotionRule = Array.from(document.styleSheets).some((sheet) => {
    try {
      return Array.from(sheet.cssRules).some(
        (rule) =>
          rule instanceof CSSMediaRule && rule.conditionText.includes("prefers-reduced-motion: reduce"),
      );
    } catch {
      return false;
    }
  });
  expect(hasReducedMotionRule).toBe(true);
  await standalone.unmount();

  stubDesktopBridge();
  let failNextAutonomy = false;
  let currentMode: NavigatorAutonomyMode = "assist";
  const calls: Array<{ readonly path: string; readonly body?: Record<string, unknown> }> = [];

  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const idx = url.indexOf("/api/xtwork/im/");
      const path = (idx >= 0 ? url.slice(idx + "/api/xtwork/im/".length) : url).split("?")[0] ?? "";
      const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;
      calls.push(body ? { path, body } : { path });

      const item = makeLeaderListItem(currentMode);
      if (path === "leaders") {
        return jsonResponse({ leaders: [item] });
      }
      if (path === "leaders/leader-default/overview") {
        const overview: LeaderOverview = {
          leader: item.leader,
          connections: [],
          pausedPending: [],
          approvals: [],
          proactiveTodos: [],
          proactiveConsumerStatus: "healthy",
          needsYou: {
            snapshotSequence: 1,
            needsYouCount: 0,
            runningCount: 0,
            completedCount: 0,
            failedCount: 0,
            pendingApprovalCount: 0,
            threads: [],
          },
        };
        return jsonResponse(overview);
      }
      if (path === "leaders/leader-default/memories") {
        return jsonResponse({ scope: "private", entries: [], usedChars: 0, budgetChars: 12000, omittedCount: 0 });
      }
      if (path === "leaders/leader-default/autonomy") {
        if (failNextAutonomy) {
          return jsonResponse({ error: "自治模式更新失败" }, 500);
        }
        currentMode = body?.autonomyMode === "observe" ? "observe" : "assist";
        const updated = makeLeaderListItem(currentMode).leader;
        return jsonResponse({ leader: updated, autonomyMode: currentMode });
      }
      return jsonResponse({});
    }),
  );

  await page.viewport(1280, 900);
  await using _barScreen = await render(
    <ToastProvider position="bottom-right" timeout={0}>
      <LeaderSupervisoryBar
        threadId="xtwork-leader-leader-default-proactive"
        environmentId={EnvironmentId.make("local")}
        rightPanelOpen
      />
    </ToastProvider>,
    { router: "/local/xtwork-leader-leader-default-proactive" },
  );

  await expect.element(page.getByTestId("leader-header-autonomy")).toBeVisible();
  await page.getByTestId("leader-header-autonomy").getByTestId("leader-autonomy-observe").click();

  await vi.waitFor(() => {
    expect(
      calls.some(
        (c) => c.path === "leaders/leader-default/autonomy" && c.body?.autonomyMode === "observe",
      ),
    ).toBe(true);
    expect(
      page
        .getByTestId("leader-header-autonomy")
        .getByTestId("leader-autonomy-observe")
        .element()
        .getAttribute("aria-checked"),
    ).toBe("true");
  });

  await page.viewport(360, 720);
  expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(document.documentElement.clientWidth + 1);

  await page.getByRole("button", { name: "管理", exact: true }).click();
  await expect.element(page.getByTestId("leader-config-autonomy")).toBeVisible();
  const configAutonomyEl = page.getByTestId("leader-config-autonomy").element() as HTMLElement;
  expect(configAutonomyEl.querySelectorAll('[role="radio"]').length).toBe(2);
  expect(configAutonomyEl.scrollWidth).toBeLessThanOrEqual(configAutonomyEl.clientWidth + 1);
  expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(document.documentElement.clientWidth + 1);

  await page.viewport(320, 720);
  expect(configAutonomyEl.scrollWidth).toBeLessThanOrEqual(configAutonomyEl.clientWidth + 1);
  expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(document.documentElement.clientWidth + 1);

  failNextAutonomy = true;
  await page.getByTestId("leader-config-autonomy").getByTestId("leader-autonomy-assist").click();
  await expect.element(page.getByTestId("leader-bar-error")).toBeVisible();
  expect(
    page
      .getByTestId("leader-config-autonomy")
      .getByTestId("leader-autonomy-observe")
      .element()
      .getAttribute("aria-checked"),
  ).toBe("true");
});

it("renders degraded 503 proactive read failures honestly in ProactiveThreadPanel without pretending state is empty and recovers on retry", async () => {
  stubDesktopBridge();
  let returnDegraded = true;

  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/threads/thread-degraded-503/proactive/events")) {
        return new Response(new ReadableStream<Uint8Array>({ start() {} }), {
          status: 200,
          headers: { "Content-Type": "text/event-stream" },
        });
      }
      if (url.includes("/threads/thread-degraded-503/proactive")) {
        if (returnDegraded) {
          return jsonResponse(
            {
              error: "无法读取后台检查回执状态，请稍后重试。",
              code: "PROACTIVE_STATE_UNAVAILABLE",
              degraded: true,
              reason: "PROACTIVE_JOB_LIST_FAILED",
            },
            503,
          );
        }
        return jsonResponse({
          threadId: "thread-degraded-503",
          autonomyMode: "assist",
          jobs: [
            makeJob({
              jobId: "job-recovered-503",
              sourceThreadId: "thread-degraded-503",
              title: "恢复后的检查回执",
              resultStatus: "passed",
              resultVersion: 1,
              workspaceRoot: "/tmp/ws-503",
              workspaceSnapshotVersion: "snap-503",
              verifiedPassEvidence: {
                verified: true,
                exitCode: 0,
                workspaceRoot: "/tmp/ws-503",
                snapshotVersion: "snap-503",
                evidenceRef: "artifact:recovered-503",
                checkedAt: 1700000009000,
              },
            }),
          ],
          pendingTodos: [],
          chain: null,
        });
      }
      return jsonResponse({});
    }),
  );

  await page.viewport(1280, 900);
  await using _screen = await render(
    <ProactiveThreadPanel
      threadId="thread-degraded-503"
      environmentId={EnvironmentId.make("local")}
    />,
    { router: "/local/thread-degraded-503" },
  );

  const errorBanner = page.getByTestId("proactive-thread-error");
  await expect.element(errorBanner).toBeVisible();
  expect(errorBanner.element().getAttribute("role")).toBe("alert");
  expect(errorBanner.element().getAttribute("data-degraded")).toBe("true");
  expect(errorBanner.element().textContent).toContain("无法读取后台检查回执状态");

  returnDegraded = false;
  await page.getByTestId("proactive-thread-retry").click();
  await expect.element(page.getByTestId("proactive-job-job-recovered-503")).toBeVisible();
  expect(page.getByTestId("proactive-thread-error").query()).toBeNull();
  expect(page.getByTestId("proactive-job-job-recovered-503").element().textContent).toContain("已通过");
});

it("Round 2 regressions: fails closed on legacy bad pass receipts at 320px, opens same-thread evidence drawer, renders non-actionable nextAction as plain text, ignores SSE heartbeats, alerts/recovers on SSE drop, and deduplicates evidence refs and todo requestId", async () => {
  stubDesktopBridge();
  const encoder = new TextEncoder();
  let streamOpenCount = 0;
  let stateGetCount = 0;
  let firstController: ReadableStreamDefaultController<Uint8Array> | null = null;
  let secondController: ReadableStreamDefaultController<Uint8Array> | null = null;
  let includeRecoveredJob = false;

  const badWorkspaceJob = makeJob({
    jobId: "job-r2-bad-ws",
    sourceThreadId: "thread-r2-ui",
    title: "错误工作区回执",
    resultStatus: "passed",
    workspaceRoot: "/tmp/ws-a",
    workspaceSnapshotVersion: "snap-1",
    verifiedPassEvidence: {
      verified: true,
      exitCode: 0,
      workspaceRoot: "/tmp/ws-b",
      snapshotVersion: "snap-1",
      evidenceRef: "ci:bad-ws",
      checkedAt: 1700000010000,
    },
  });

  const badConfigJob = makeJob({
    jobId: "job-r2-bad-cfg",
    sourceThreadId: "thread-r2-ui",
    title: "配置版本不匹配回执",
    resultStatus: "passed",
    workspaceRoot: "/tmp/ws-a",
    workspaceSnapshotVersion: "snap-1",
    scope: { check: "unit", checkConfigVersion: "cfg-v2" },
    verifiedPassEvidence: {
      verified: true,
      exitCode: 0,
      workspaceRoot: "/tmp/ws-a",
      snapshotVersion: "snap-1",
      checkConfigVersion: "cfg-v1",
      evidenceRef: "ci:bad-cfg",
      checkedAt: 1700000010000,
    },
  });

  const missingConfigJob = makeJob({
    jobId: "job-r2-missing-cfg",
    sourceThreadId: "thread-r2-ui",
    title: "缺少配置版本回执",
    resultStatus: "passed",
    workspaceRoot: "/tmp/ws-a",
    workspaceSnapshotVersion: "snap-1",
    scope: { check: "unit", checkConfigVersion: "cfg-v2" },
    verifiedPassEvidence: {
      verified: true,
      exitCode: 0,
      workspaceRoot: "/tmp/ws-a",
      snapshotVersion: "snap-1",
      evidenceRef: "ci:missing-cfg",
      checkedAt: 1700000010000,
    },
  });

  const sameThreadFailedJob = makeJob({
    jobId: "job-r2-same-fail",
    sourceThreadId: "thread-r2-ui",
    title: "同线程失败日志",
    status: "failed",
    resultStatus: "failed",
    failedItems: [
      {
        id: "f-402",
        label: "Auth guard spec",
        detail: "status 500 instead of 401",
        evidenceRef: "vitest:run-402",
      },
    ],
    evidenceEntries: [
      {
        label: "Vitest",
        ref: "vitest:run-402",
      },
    ],
    nextAction: {
      label: "查看失败日志",
      actionKind: "open_evidence",
      detail: "检查鉴权中间件回归",
    },
  });

  const nonActionableJob = makeJob({
    jobId: "job-r2-non-actionable",
    sourceThreadId: "thread-r2-ui",
    title: "无证据纯提示任务",
    status: "failed",
    resultStatus: "unknown",
    summary: null,
    failedItems: [],
    evidenceEntries: [],
    nextAction: {
      label: "等待重试",
      actionKind: "rerun_check",
    },
  });

  const recoveredJob = makeJob({
    jobId: "job-r2-recovered",
    sourceThreadId: "thread-r2-ui",
    title: "断线重连后新回执",
    resultStatus: "passed",
    workspaceRoot: "/tmp/ws-a",
    workspaceSnapshotVersion: "snap-2",
    verifiedPassEvidence: {
      verified: true,
      exitCode: 0,
      workspaceRoot: "/tmp/ws-a",
      snapshotVersion: "snap-2",
      evidenceRef: "ci:recovered-2",
      checkedAt: 1700000020000,
    },
  });

  const dupReqTodo = makeTodo({
    todoKey: "todo-r2-dup-req",
    sourceThreadId: "thread-r2-ui",
    factKind: "approval",
    requestKind: "permission",
    requestId: "REQ-77",
    title: "需要批准命令 (REQ-77)",
    priority: "P0",
  });

  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/threads/thread-r2-ui/proactive/events")) {
        streamOpenCount += 1;
        const currentStreamIdx = streamOpenCount;
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            if (currentStreamIdx === 1) firstController = controller;
            else secondController = controller;
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { "Content-Type": "text/event-stream" },
        });
      }
      if (url.includes("/threads/thread-r2-ui/proactive")) {
        stateGetCount += 1;
        return jsonResponse({
          threadId: "thread-r2-ui",
          autonomyMode: "assist",
          jobs: includeRecoveredJob
            ? [recoveredJob, badWorkspaceJob, badConfigJob, missingConfigJob, sameThreadFailedJob, nonActionableJob]
            : [badWorkspaceJob, badConfigJob, missingConfigJob, sameThreadFailedJob, nonActionableJob],
          pendingTodos: [dupReqTodo],
          chain: null,
        });
      }
      return jsonResponse({});
    }),
  );

  await page.viewport(320, 840);
  await using _screen = await render(
    <ProactiveThreadPanel
      threadId="thread-r2-ui"
      environmentId={EnvironmentId.make("local")}
    />,
    { router: "/local/thread-r2-ui" },
  );

  await expect.element(page.getByTestId("proactive-job-job-r2-bad-ws")).toBeVisible();
  for (const badId of ["job-r2-bad-ws", "job-r2-bad-cfg", "job-r2-missing-cfg"]) {
    const el = page.getByTestId(`proactive-job-${badId}`).element();
    expect(el.textContent).toContain("未核验");
    expect(el.textContent).not.toContain("已通过");
    expect(page.getByTestId(`proactive-job-verified-evidence-${badId}`).query()).toBeNull();
  }

  const sameFailEl = page.getByTestId("proactive-job-job-r2-same-fail").element();
  const refMatches = (sameFailEl.textContent ?? "").match(/vitest:run-402/g) ?? [];
  expect(refMatches).toHaveLength(1);

  const todoEl = page.getByTestId("proactive-todo-todo-r2-dup-req").element();
  const reqMatches = (todoEl.textContent ?? "").match(/REQ-77/g) ?? [];
  expect(reqMatches).toHaveLength(1);
  expect(todoEl.textContent).not.toContain("P0");

  expect(page.getByTestId("proactive-job-evidence-drawer-job-r2-same-fail").query()).toBeNull();
  await page.getByTestId("proactive-job-next-action-job-r2-same-fail").click();
  await expect.element(page.getByTestId("proactive-job-evidence-drawer-job-r2-same-fail")).toBeVisible();
  expect(
    page.getByTestId("proactive-job-evidence-drawer-job-r2-same-fail").element().textContent,
  ).toContain("检查鉴权中间件回归");
  await page.getByTestId("proactive-job-next-action-job-r2-same-fail").click();
  expect(page.getByTestId("proactive-job-evidence-drawer-job-r2-same-fail").query()).toBeNull();

  const nonActionableEl = page.getByTestId("proactive-job-next-action-job-r2-non-actionable").element();
  expect(nonActionableEl.tagName.toLowerCase()).not.toBe("button");
  expect(nonActionableEl.textContent).toContain("等待重试");

  await vi.waitFor(() => {
    expect(firstController).not.toBeNull();
  });
  const countBeforeHeartbeat = stateGetCount;
  firstController!.enqueue(encoder.encode("event: heartbeat\ndata: {\"ts\":1}\n\n"));
  firstController!.enqueue(encoder.encode(": keep-alive\n\n"));
  await new Promise((resolve) => setTimeout(resolve, 120));
  expect(stateGetCount).toBe(countBeforeHeartbeat);

  includeRecoveredJob = true;
  firstController!.close();
  await expect.element(page.getByTestId("proactive-stream-disconnected")).toBeVisible();
  expect(page.getByTestId("proactive-stream-disconnected").element().getAttribute("role")).toBe("alert");

  await vi.waitFor(
    () => {
      expect(streamOpenCount).toBeGreaterThanOrEqual(2);
      expect(secondController).not.toBeNull();
      expect(page.getByTestId("proactive-job-job-r2-recovered").query()).not.toBeNull();
    },
    { timeout: 4000 },
  );
  expect(page.getByTestId("proactive-stream-disconnected").query()).toBeNull();
});
