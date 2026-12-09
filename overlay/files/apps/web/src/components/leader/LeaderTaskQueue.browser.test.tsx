import "~/index.css";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import { ToastProvider } from "../ui/toast";
import { PluginViewFrame } from "../plugins/PluginViewFrame";
import { AssignTaskDialog } from "./AssignTaskDialog";
import { LeaderTaskQueuePanel } from "./LeaderTaskQueuePanel";
import {
  openAssignTaskDialog,
  resetLeaderDirectorySnapshotForTests,
  setLeaderDirectorySnapshot,
} from "./leaderDirectoryStore";
import {
  DEFAULT_IM_DELEGATION_POLICY,
  type LeaderListItem,
  type LeaderTaskItem,
} from "./leaderTypes";

vi.mock("../../environments/primary/desktopAuth", () => ({
  readDesktopPrimaryBearerToken: async () => "test-bearer",
}));

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function makeLeaders(): readonly LeaderListItem[] {
  return [
    {
      leader: {
        id: "leader-default",
        name: "小瞳",
        avatar: "bot:v1:s1:#111111",
        role: "日常领航员",
        status: "active",
        pinnedThreadId: "xtwork-leader-leader-default-01",
        awarenessScope: { kind: "all_local", projectIds: [] },
        ownerDmDesktopGrants: [],
        imPolicy: DEFAULT_IM_DELEGATION_POLICY,
        createdAt: 1,
        updatedAt: 1,
      },
      bindings: [],
      connections: [],
      needsYouCount: 1,
      runningCount: 0,
      pendingApprovalCount: 0,
      pausedPendingCount: 0,
    },
    {
      leader: {
        id: "leader-eng",
        name: "研发领航员",
        avatar: "bot:v1:s2:#2563eb",
        role: "代码评审与发布",
        status: "active",
        pinnedThreadId: "xtwork-leader-leader-eng-01",
        awarenessScope: { kind: "all_local", projectIds: [] },
        ownerDmDesktopGrants: [],
        imPolicy: DEFAULT_IM_DELEGATION_POLICY,
        createdAt: 2,
        updatedAt: 2,
      },
      bindings: [],
      connections: [],
      needsYouCount: 0,
      runningCount: 0,
      pendingApprovalCount: 0,
      pausedPendingCount: 0,
    },
  ];
}

afterEach(() => {
  vi.restoreAllMocks();
  resetLeaderDirectorySnapshotForTests();
  delete (window as unknown as Record<string, unknown>).desktopBridge;
});

it("renders blocked task wakeup, cross-Navigator handoff, quick dispatch, open chat, and cancel in LeaderTaskQueuePanel", async () => {
  await page.viewport(1280, 800);
  const calls: Array<{ url: string; method: string; body?: unknown }> = [];
  const openedThreads: string[] = [];
  let changedCount = 0;

  const tasks: LeaderTaskItem[] = [
    {
      id: "task-blocked-1",
      leaderId: "leader-default",
      leaderName: "小瞳",
      todoItemId: "todo-1",
      title: "发布前冒烟检查",
      description: "检查所有关键链路",
      status: "blocked",
      tags: ["todo", "release"],
      priority: "high",
      projectId: null,
      threadId: "xtwork-task-task-blocked-1-1",
      runId: "run-1",
      blockedReason: "请确认是否同步推送到预发环境",
      resultSummary: null,
      handoffFromLeaderId: null,
      handoffNote: null,
      attemptCount: 1,
      maxAttempts: 3,
      createdBy: "user",
      createdAt: 100,
      updatedAt: 120,
      startedAt: 105,
      completedAt: null,
    },
    {
      id: "task-queued-2",
      leaderId: "leader-default",
      leaderName: "小瞳",
      todoItemId: null,
      title: "整理周报要点",
      description: "",
      status: "queued",
      tags: ["weekly"],
      priority: "medium",
      projectId: null,
      threadId: null,
      runId: null,
      blockedReason: null,
      resultSummary: null,
      handoffFromLeaderId: null,
      handoffNote: null,
      attemptCount: 0,
      maxAttempts: 3,
      createdBy: "user",
      createdAt: 130,
      updatedAt: 130,
      startedAt: null,
      completedAt: null,
    },
  ];

  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    calls.push({ url, method, body });
    return jsonResponse({ task: tasks[0] });
  });

  await using _screen = await render(
    <LeaderTaskQueuePanel
      leaderId="leader-default"
      leaderName="小瞳"
      tasks={tasks}
      allLeaders={makeLeaders()}
      lang="zh"
      onOpenThread={(tid) => openedThreads.push(tid)}
      onChanged={() => {
        changedCount += 1;
      }}
    />,
  );

  const panel = page.getByTestId("leader-task-queue-panel");
  await expect.element(panel).toBeVisible();
  expect(panel.element().textContent).toContain("发布前冒烟检查");
  expect(panel.element().textContent).toContain("请确认是否同步推送到预发环境");

  await page.getByTestId("leader-task-open-thread-task-blocked-1").click();
  expect(openedThreads).toEqual(["xtwork-task-task-blocked-1-1"]);

  await page.getByTestId("leader-task-wake-input-task-blocked-1").fill("确认推送预发，继续执行");
  await page.getByTestId("leader-task-wake-btn-task-blocked-1").click();
  await expect.poll(() => calls.some((c) => c.url.endsWith("/tasks/task-blocked-1/wake"))).toBe(true);
  const wakeCall = calls.find((c) => c.url.endsWith("/tasks/task-blocked-1/wake"));
  expect(wakeCall?.body).toEqual({ replyText: "确认推送预发，继续执行" });

  await page.getByTestId("leader-task-handoff-btn-task-queued-2").click();
  await page.getByTestId("leader-task-handoff-note-task-queued-2").fill("需要技术细节核对");
  await page.getByTestId("leader-task-handoff-tags-task-queued-2").fill("review, backend");
  await page.getByTestId("leader-task-handoff-confirm-task-queued-2").click();
  await expect.poll(() => calls.some((c) => c.url.endsWith("/tasks/task-queued-2/handoff"))).toBe(true);
  const handoffCall = calls.find((c) => c.url.endsWith("/tasks/task-queued-2/handoff"));
  expect(handoffCall?.body).toEqual({
    targetLeaderId: "leader-eng",
    note: "需要技术细节核对",
    addTags: ["review", "backend"],
  });

  await page.getByTestId("leader-task-quick-input").fill("核查线上告警趋势");
  await page.getByTestId("leader-task-quick-tags").fill("ops, daily");
  await page.getByTestId("leader-task-quick-submit").click();
  await expect.poll(() => calls.some((c) => c.url.endsWith("/leaders/leader-default/tasks"))).toBe(true);
  const createCall = calls.find((c) => c.url.endsWith("/leaders/leader-default/tasks"));
  expect(createCall?.body).toEqual({
    title: "核查线上告警趋势",
    tags: ["ops", "daily"],
  });

  await page.getByTestId("leader-task-cancel-btn-task-queued-2").click();
  await expect.poll(() => calls.some((c) => c.url.endsWith("/tasks/task-queued-2/cancel"))).toBe(
    true,
  );
  expect(changedCount).toBeGreaterThanOrEqual(4);
});

it("opens AssignTaskDialog from store trigger and dispatches todo-linked task to chosen Navigator", async () => {
  await page.viewport(1280, 800);
  setLeaderDirectorySnapshot(makeLeaders());
  const submitted: Array<{ url: string; body: unknown }> = [];

  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.includes("/tasks") && init?.method === "POST") {
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      submitted.push({ url, body });
    }
    return jsonResponse({
      task: {
        id: "task-assigned-1",
        leaderId: "leader-eng",
        leaderName: "研发领航员",
        title: "补全发布前安全审计",
        status: "queued",
      },
      deduped: false,
    });
  });

  await using _screen = await render(
    <ToastProvider position="bottom-right">
      <AssignTaskDialog />
    </ToastProvider>,
  );

  openAssignTaskDialog({
    todoItemId: "todo-42",
    title: "补全发布前安全审计",
    description: "重点检查 IM 群聊权限边界",
    tags: ["todo", "security"],
  });

  const dialog = page.getByTestId("assign-task-dialog");
  await expect.element(dialog).toBeVisible();
  expect(dialog.element().textContent).toContain("派给领航员后台执行");

  await page.getByTestId("assign-task-leader-leader-eng").click();
  await page.getByTestId("assign-task-tags").fill("todo, security, p0");
  await page.getByTestId("assign-task-confirm").click();

  await expect.poll(() => submitted.length).toBe(1);
  expect(submitted[0]?.url).toContain("/leaders/leader-eng/tasks");
  expect(submitted[0]?.body).toEqual({
    todoItemId: "todo-42",
    title: "补全发布前安全审计",
    description: "重点检查 IM 群聊权限边界",
    tags: ["todo", "security", "p0"],
  });
});

it("bridges todo iframe assignTask and listLeaderTasks safely in PluginViewFrame", async () => {
  await page.viewport(1280, 800);
  setLeaderDirectorySnapshot(makeLeaders());
  vi.stubGlobal("desktopBridge", {
    xtwork: true,
    getLocalEnvironmentEnabled: () => true,
    getLocalEnvironmentBootstraps: () => [],
  });

  const iframeHtml = `<!doctype html><html><body><script>
    window.addEventListener("message", (event) => {
      const msg = event.data;
      if (!msg || msg.channel !== "xtwork:plugin-view") return;
      if (msg.id === 1 && msg.value && Array.isArray(msg.value.tasks)) {
        parent.postMessage({
          channel: "xtwork:plugin-view",
          id: 2,
          type: "assignTask",
          todoItemId: "todo-bridge-1",
          title: "来自待办插件的后台任务",
          description: "由 iframe 桥接触发",
          tags: ["todo", "bridge"],
        }, "*");
      }
    });
    parent.postMessage({ channel: "xtwork:plugin-view", id: 1, type: "listLeaderTasks" }, "*");
  </script></body></html>`;

  let listedTasksRequested = false;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.includes("/api/xtwork/plugins/todo/view/")) {
      return new Response(iframeHtml, { status: 200, headers: { "Content-Type": "text/html" } });
    }
    if (url.endsWith("/api/xtwork/im/tasks")) {
      listedTasksRequested = true;
      return jsonResponse({
        tasks: [
          {
            id: "task-1",
            todoItemId: "todo-bridge-1",
            leaderId: "leader-default",
            leaderName: "小瞳",
            status: "in_progress",
            blockedReason: null,
            updatedAt: 200,
          },
        ],
      });
    }
    return jsonResponse({});
  });

  await using _screen = await render(
    <ToastProvider position="bottom-right">
      <AssignTaskDialog />
      <PluginViewFrame pluginId="todo" viewId="main" title="待办" />
    </ToastProvider>,
  );

  await expect.poll(() => listedTasksRequested).toBe(true);
  const dialog = page.getByTestId("assign-task-dialog");
  await expect.element(dialog).toBeVisible();
  expect((page.getByTestId("assign-task-title").element() as HTMLInputElement).value).toBe(
    "来自待办插件的后台任务",
  );
});

it("portals AssignTaskDialog above sibling stacking contexts and keeps long Navigator roles clipped inside the modal", async () => {
  await page.viewport(1280, 800);
  const longRoleLeaders: readonly LeaderListItem[] = makeLeaders().map((item) => ({
    ...item,
    leader: {
      ...item.leader,
      role: "你是我的日常工作领航员。帮我跟进各项任务进展、整理待办与笔记，并在需要我决策时简明直接地提醒我，绝对不能撑破弹窗右边界。",
    },
  }));
  setLeaderDirectorySnapshot(longRoleLeaders);

  await using _screen = await render(
    <div className="relative h-screen w-screen">
      <aside className="relative z-10 isolate w-64">
        <AssignTaskDialog />
      </aside>
      <main
        data-testid="mock-main-chat-pane"
        className="fixed inset-0 z-30 flex items-center justify-center"
      >
        <div>我们来做些什么？</div>
      </main>
    </div>,
  );

  openAssignTaskDialog({
    todoItemId: "todo-overflow-1",
    title: "写 mcp 文档",
    tags: ["todo"],
  });

  const dialog = page.getByTestId("assign-task-dialog");
  await expect.element(dialog).toBeVisible();
  const backdrop = document.querySelector('[data-slot="dialog-backdrop"]');
  expect(backdrop).not.toBeNull();
  expect(document.body.contains(dialog.element())).toBe(true);
  expect(document.querySelector("aside")?.contains(dialog.element())).toBe(false);

  const dialogRect = dialog.element().getBoundingClientRect();
  const hitEl = document.elementFromPoint(
    dialogRect.left + dialogRect.width / 2,
    dialogRect.top + dialogRect.height / 2,
  );
  expect(hitEl && dialog.element().contains(hitEl)).toBe(true);

  const cardRect = page.getByTestId("assign-task-leader-leader-default").element().getBoundingClientRect();
  expect(cardRect.left).toBeGreaterThanOrEqual(dialogRect.left - 1);
  expect(cardRect.right).toBeLessThanOrEqual(dialogRect.right + 1);
});

it("supports roving tablist navigation, IME-safe Enter wake, optimistic cancel Undo, empty navigators, and dirty dialog guard", async () => {
  await page.viewport(1280, 800);
  const calls: Array<{ url: string; method: string; body?: unknown }> = [];
  const tasks: LeaderTaskItem[] = [
    {
      id: "task-blocked-ime",
      leaderId: "leader-default",
      leaderName: "小瞳",
      leaderAvatar: "bot:v1:s1:#111111",
      todoItemId: null,
      title: "需要输入法补充说明的任务",
      description: "",
      status: "blocked",
      tags: ["ime"],
      projectId: null,
      threadId: null,
      runId: null,
      blockedReason: "等待补充环境信息",
      resultSummary: null,
      handoffFromLeaderId: null,
      handoffNote: null,
      attemptCount: 1,
      maxAttempts: 3,
      createdAt: 100,
      updatedAt: 120,
      startedAt: 105,
      completedAt: null,
    },
    {
      id: "task-queued-undo",
      leaderId: "leader-default",
      leaderName: "小瞳",
      leaderAvatar: "bot:v1:s1:#111111",
      todoItemId: null,
      title: "可撤销取消的排队任务",
      description: "",
      status: "queued",
      tags: ["queue"],
      projectId: null,
      threadId: null,
      runId: null,
      blockedReason: null,
      resultSummary: null,
      handoffFromLeaderId: null,
      handoffNote: null,
      attemptCount: 0,
      maxAttempts: 3,
      createdAt: 110,
      updatedAt: 110,
      startedAt: null,
      completedAt: null,
    },
  ];

  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    calls.push({ url, method, body });
    return jsonResponse({ task: tasks[0] });
  });

  await using _screen = await render(
    <ToastProvider position="bottom-right" timeout={0}>
      <LeaderTaskQueuePanel
        leaderId="leader-default"
        leaderName="小瞳"
        tasks={tasks}
        allLeaders={makeLeaders()}
        lang="zh"
        onOpenThread={() => {}}
        onChanged={() => {}}
      />
      <AssignTaskDialog />
    </ToastProvider>,
  );

  const activeTab = page.getByTestId("leader-task-filter-active");
  const blockedTab = page.getByTestId("leader-task-filter-blocked");
  await expect.element(activeTab).toHaveAttribute("role", "tab");
  (activeTab.element() as HTMLElement).focus();
  activeTab.element().dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
  await expect.element(blockedTab).toHaveAttribute("aria-selected", "true");
  expect(document.activeElement).toBe(blockedTab.element());

  const wakeInput = page.getByTestId("leader-task-wake-input-task-blocked-ime");
  await wakeInput.fill("正在组字输入");
  const composingEnter = new KeyboardEvent("keydown", { key: "Enter", isComposing: true, bubbles: true });
  wakeInput.element().dispatchEvent(composingEnter);
  expect(calls.some((c) => c.url.endsWith("/wake"))).toBe(false);

  wakeInput.element().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  await expect.poll(() => calls.some((c) => c.url.endsWith("/tasks/task-blocked-ime/wake"))).toBe(true);

  await page.getByTestId("leader-task-cancel-btn-task-blocked-ime").click();
  await page.getByTestId("leader-task-filter-all").click();
  await expect.element(page.getByTestId("leader-task-item-task-blocked-ime")).toHaveAttribute("data-status", "cancelled");
  await expect.element(page.getByText("已取消任务「需要输入法补充说明的任务」")).toBeVisible();
  expect(document.querySelectorAll('button').length).toBeGreaterThan(0);
  expect(
    Array.from(document.querySelectorAll("button")).some((btn) => btn.textContent?.trim() === "撤销"),
  ).toBe(false);

  await page.getByTestId("leader-task-cancel-btn-task-queued-undo").click();
  await expect.element(page.getByTestId("leader-task-item-task-queued-undo")).toHaveAttribute("data-status", "cancelled");
  await expect.element(page.getByText("已取消任务「可撤销取消的排队任务」")).toBeVisible();
  await page.getByRole("button", { name: "撤销", exact: true }).click();
  await expect.poll(() =>
    calls.some((c) => c.url.endsWith("/tasks/task-queued-undo/update") && (c.body as { status?: string })?.status === "queued"),
  ).toBe(true);

  setLeaderDirectorySnapshot([]);
  openAssignTaskDialog({ title: "空领航员占位检查" });
  await expect.element(page.getByTestId("assign-task-empty-leaders")).toBeVisible();
  await page.getByTestId("assign-task-title").fill("已修改的任务标题");
  await page.getByRole("button", { name: "关闭弹窗", exact: true }).click();
  await expect.element(page.getByTestId("assign-task-discard-guard")).toBeVisible();
  await page.getByTestId("assign-task-keep-editing").click();
  await expect.element(page.getByTestId("assign-task-dialog")).toBeVisible();
  await page.getByRole("button", { name: "关闭弹窗", exact: true }).click();
  await page.getByTestId("assign-task-confirm-discard").click();
  await expect.element(page.getByTestId("assign-task-dialog")).not.toBeInTheDocument();
});
