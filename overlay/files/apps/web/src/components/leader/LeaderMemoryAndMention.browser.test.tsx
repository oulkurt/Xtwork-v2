import "~/index.css";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { render } from "../../../test/render";
import { ToastProvider } from "../ui/toast";
import { LeaderMemoryPanel } from "./LeaderMemoryPanel";
import { LeaderComposerBanner } from "./LeaderComposerBanner";
import { LeaderThreadCards } from "./LeaderThreadCards";
import { PromoteToNavigatorDialog } from "./PromoteToNavigatorDialog";
import {
  openPromoteNavigatorDialog,
  resetLeaderDirectorySnapshotForTests,
  setLeaderDirectorySnapshot,
} from "./leaderDirectoryStore";
import {
  DEFAULT_IM_DELEGATION_POLICY,
  type LeaderListItem,
  type LeaderMemoryItem,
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
    useProjects: () => [
      {
        id: ProjectId.make("proj-alpha"),
        title: "Alpha",
        isScratch: false,
        archived: false,
      },
    ],
  };
});

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function makeLeaderList(): readonly LeaderListItem[] {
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
      needsYouCount: 0,
      runningCount: 0,
      pendingApprovalCount: 0,
      pausedPendingCount: 0,
    },
    {
      leader: {
        id: "leader-paused",
        name: "评审官",
        avatar: "bot:v1:s2:#222222",
        role: "代码评审",
        status: "paused",
        pinnedThreadId: "xtwork-leader-leader-paused-01",
        awarenessScope: { kind: "none", projectIds: [] },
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

it("renders structured memories, budget bar, dimmed overflow, and supports add/edit/delete", async () => {
  await page.viewport(1280, 800);
  let rows: LeaderMemoryItem[] = [
    {
      id: "mem-user-1",
      leaderId: "leader-default",
      scope: "private",
      owner: "user",
      text: "周五下午不排会",
      source: "manual",
      sourceThreadId: null,
      createdAt: 10,
      updatedAt: 10,
      inContext: true,
    },
    {
      id: "mem-bot-1",
      leaderId: "leader-default",
      scope: "private",
      owner: "bot",
      text: "喜欢直接给结论",
      source: "auto",
      sourceThreadId: "xtwork-leader-leader-default-01",
      createdAt: 20,
      updatedAt: 20,
      inContext: false,
    },
  ];

  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.endsWith("/leaders/leader-default/memories") && (!init?.method || init.method === "GET")) {
      return jsonResponse({
        scope: "private",
        entries: rows,
        usedChars: 11850,
        budgetChars: 11998,
        omittedCount: rows.filter((r) => !r.inContext).length,
      });
    }
    if (url.endsWith("/leaders/leader-default/memories") && init?.method === "POST") {
      const body = JSON.parse(String(init.body)) as { text: string };
      rows = [
        {
          id: "mem-user-2",
          leaderId: "leader-default",
          scope: "private",
          owner: "user",
          text: body.text,
          source: "manual",
          sourceThreadId: null,
          createdAt: 30,
          updatedAt: 30,
          inContext: true,
        },
        ...rows,
      ];
      return jsonResponse({
        entries: rows,
        usedChars: 11900,
        budgetChars: 11998,
        omittedCount: 1,
      });
    }
    if (url.includes("/memories/mem-bot-1/update")) {
      const body = JSON.parse(String(init?.body ?? "{}")) as { text: string };
      rows = rows.map((r) =>
        r.id === "mem-bot-1" ? { ...r, text: body.text, owner: "user", inContext: true } : r,
      );
      return jsonResponse({
        entries: rows,
        usedChars: 11910,
        budgetChars: 11998,
        omittedCount: 0,
      });
    }
    if (url.includes("/memories/mem-user-2/delete")) {
      rows = rows.filter((r) => r.id !== "mem-user-2");
      return jsonResponse({
        entries: rows,
        usedChars: 11850,
        budgetChars: 11998,
        omittedCount: 0,
      });
    }
    return jsonResponse({});
  });

  await using screen = await render(
    <ToastProvider position="bottom-right" timeout={0}>
      <LeaderMemoryPanel leaderId="leader-default" leaderName="小瞳" lang="zh" />
    </ToastProvider>,
  );

  await expect.element(screen.getByTestId("leader-memory-item-mem-user-1")).toBeVisible();
  await expect
    .element(screen.getByTestId("leader-memory-item-mem-bot-1"))
    .toHaveAttribute("data-in-context", "false");
  await expect.element(screen.getByTestId("leader-memory-budget")).toBeVisible();
  expect(screen.getByTestId("leader-memory-budget").element().textContent).toContain("1 条超出预算未注入");

  const addInput = screen.getByTestId("leader-memory-add-input");
  await addInput.fill("代码提交前必须跑完整检查");
  await screen.getByTestId("leader-memory-add-btn").click();
  await expect.element(screen.getByTestId("leader-memory-item-mem-user-2")).toBeVisible();

  await screen.getByTestId("leader-memory-edit-mem-bot-1").click();
  await expect.element(screen.getByText("保存后将自动升级为「用户锁定」记忆。")).toBeVisible();
  await screen.getByTestId("leader-memory-edit-input-mem-bot-1").fill("回复必须简洁直接");
  await screen.getByTestId("leader-memory-save-edit-mem-bot-1").click();
  await expect
    .element(screen.getByTestId("leader-memory-item-mem-bot-1"))
    .toHaveAttribute("data-owner", "user");

  await screen.getByTestId("leader-memory-delete-mem-user-2").click();
  await expect.element(screen.getByTestId("leader-memory-item-mem-user-2")).not.toBeInTheDocument();
});

it("shows leading @navigator routing banner, paused/multi warnings, and Remember banner", async () => {
  await page.viewport(1280, 800);
  setLeaderDirectorySnapshot(makeLeaderList());

  await using screen = await render(
    <LeaderComposerBanner prompt="@小瞳 帮我总结风险" activeThreadId="thread-normal" />,
  );
  await expect.element(screen.getByTestId("leader-mention-banner")).toBeVisible();
  expect(screen.getByTestId("leader-mention-banner").element().textContent).toContain("小瞳");

  await screen.rerender(
    <LeaderComposerBanner prompt="@评审官 看下 PR" activeThreadId="thread-normal" />,
  );
  await expect.element(screen.getByTestId("leader-mention-paused-warning")).toBeVisible();

  await screen.rerender(
    <LeaderComposerBanner prompt="@小瞳 和 @评审官 一起看" activeThreadId="thread-normal" />,
  );
  await expect.element(screen.getByTestId("leader-mention-multiple-warning")).toBeVisible();

  await screen.rerender(
    <LeaderComposerBanner
      prompt="记住：默认输出 Markdown 表格"
      activeThreadId="xtwork-leader-leader-default-01"
    />,
  );
  await expect.element(screen.getByTestId("leader-remember-banner")).toBeVisible();
});

it("renders persistent mention reply cards and saved-memory receipts in thread view", async () => {
  await page.viewport(1280, 800);
  (window as unknown as Record<string, unknown>).desktopBridge = {};
  const opened: string[] = [];

  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.includes("/threads/thread-origin-1/navigator-cards")) {
      return jsonResponse({
        mentions: [
          {
            id: "mnt-1",
            leaderId: "leader-default",
            leaderName: "小瞳",
            leaderAvatar: "bot:v1:s1:#111111",
            originThreadId: "thread-origin-1",
            targetThreadId: "xtwork-leader-leader-default-01",
            targetRunId: "run-1",
            prompt: "整理发布风险",
            replyText: "主要风险在数据库迁移与权限隔离。",
            error: null,
            status: "completed",
            excerptIncluded: true,
            createdAt: 100,
            updatedAt: 120,
            completedAt: 120,
          },
        ],
        memoryReceipts: [
          {
            id: "mem-r1",
            leaderId: "leader-default",
            leaderName: "小瞳",
            leaderAvatar: "bot:v1:s1:#111111",
            scope: "private",
            owner: "bot",
            text: "用户偏好中文总结",
            source: "auto",
            sourceThreadId: "thread-origin-1",
            createdAt: 110,
            updatedAt: 110,
          },
        ],
      });
    }
    return jsonResponse({});
  });

  await using screen = await render(
    <LeaderThreadCards
      threadId="thread-origin-1"
      environmentId={EnvironmentId.make("local")}
      onOpenThread={(_env, tid) => opened.push(tid)}
    />,
    { router: "/local/thread-origin-1" },
  );

  await expect.element(screen.getByTestId("leader-mention-card-mnt-1")).toBeVisible();
  expect(screen.getByTestId("leader-mention-card-mnt-1").element().textContent).toContain(
    "主要风险在数据库迁移与权限隔离。",
  );
  await expect.element(screen.getByTestId("leader-memory-receipt-mem-r1")).toBeVisible();
  expect(screen.getByTestId("leader-memory-receipt-mem-r1").element().textContent).toContain(
    "小瞳 默默记住了：",
  );
  await screen.getByTestId("leader-mention-open-mnt-1").click();
  expect(opened).toEqual(["xtwork-leader-leader-default-01"]);
});

it("displays explicit default all_local notice in PromoteToNavigatorDialog and submits promote API", async () => {
  await page.viewport(1280, 800);
  setLeaderDirectorySnapshot(makeLeaderList());
  let submittedBody: Record<string, unknown> | null = null;

  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.endsWith("/leaders/promote-thread") && init?.method === "POST") {
      submittedBody = JSON.parse(String(init.body)) as Record<string, unknown>;
      return jsonResponse({
        leader: {
          id: "leader-new-1",
          name: submittedBody.name,
          avatar: submittedBody.avatar,
          role: submittedBody.role,
          status: "active",
          pinnedThreadId: submittedBody.threadId,
          awarenessScope: submittedBody.awarenessScope,
          ownerDmDesktopGrants: [],
          createdAt: 1,
          updatedAt: 1,
        },
        threadId: submittedBody.threadId,
      });
    }
    return jsonResponse({});
  });

  openPromoteNavigatorDialog({
    environmentId: EnvironmentId.make("local"),
    threadId: ThreadId.make("thread-normal-42"),
    projectId: ProjectId.make("proj-alpha"),
    title: "设计评审讨论",
  });

  await using _screen = await render(
    <ToastProvider position="bottom-right">
      <PromoteToNavigatorDialog />
    </ToastProvider>,
    {
      router: "/local/thread-normal-42",
    },
  );

  await expect.element(page.getByTestId("promote-navigator-dialog")).toBeVisible();
  await expect.element(page.getByTestId("promote-navigator-scope-notice")).toBeVisible();
  expect(page.getByTestId("promote-navigator-scope-notice").element().textContent).toContain(
    "全部本地对话",
  );
  const templateGroup = page.getByTestId("promote-navigator-template-group").element() as HTMLElement;
  expect(Array.from(templateGroup.querySelectorAll("button")).map((b) => b.textContent?.trim())).toEqual([
    "设计师",
    "产品经理",
    "开发者",
    "研究员",
    "运维",
    "规划师",
    "评审员",
  ]);
  await page.getByTestId("promote-navigator-template-designer").click();
  expect(submittedBody).toBeNull();
  expect((page.getByTestId("promote-navigator-name").element() as HTMLInputElement).value).toBe(
    "设计评审讨论",
  );
  expect((page.getByTestId("promote-navigator-role").element() as HTMLTextAreaElement).value).toContain(
    "你是设计师。",
  );
  await page.getByTestId("promote-navigator-name").fill("设计评审官");
  await page.getByTestId("promote-navigator-confirm").click();

  await expect.poll(() => submittedBody).not.toBeNull();
  expect(submittedBody).toMatchObject({
    threadId: "thread-normal-42",
    name: "设计评审官",
    awarenessScope: { kind: "all_local", projectIds: [] },
  });
  expect(String((submittedBody as Record<string, unknown> | null)?.role ?? "")).toContain(
    "你是设计师。",
  );
});

it("supports optimistic memory delete Undo/rollback, paused mention inline resume, and LeaderThreadCards expand-all & retry", async () => {
  await page.viewport(1280, 800);
  (window as unknown as Record<string, unknown>).desktopBridge = {};
  setLeaderDirectorySnapshot(makeLeaderList());
  let memoryRows: LeaderMemoryItem[] = [
    {
      id: "mem-undo-1",
      leaderId: "leader-default",
      scope: "private",
      owner: "user",
      text: "需要可撤回删除的锁定记忆",
      source: "manual",
      sourceThreadId: null,
      createdAt: 10,
      updatedAt: 10,
      inContext: true,
    },
    {
      id: "mem-err-2",
      leaderId: "leader-default",
      scope: "private",
      owner: "user",
      text: "删除失败应回滚的记忆",
      source: "manual",
      sourceThreadId: null,
      createdAt: 20,
      updatedAt: 20,
      inContext: true,
    },
  ];
  let allowCardsSuccess = false;
  const resumedCalls: string[] = [];

  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.endsWith("/leaders/leader-default/memories") && (!init?.method || init.method === "GET")) {
      return jsonResponse({
        entries: memoryRows,
        usedChars: 200,
        budgetChars: 11998,
        omittedCount: 0,
      });
    }
    if (url.includes("/memories/mem-undo-1/delete")) {
      memoryRows = memoryRows.filter((item) => item.id !== "mem-undo-1");
      return jsonResponse({
        entries: memoryRows,
        usedChars: 100,
        budgetChars: 11998,
        omittedCount: 0,
      });
    }
    if (url.endsWith("/leaders/leader-default/memories") && init?.method === "POST") {
      const body = JSON.parse(String(init.body)) as { text: string };
      memoryRows = [
        {
          id: "mem-restored-1",
          leaderId: "leader-default",
          scope: "private",
          owner: "user",
          text: body.text,
          source: "manual",
          sourceThreadId: null,
          createdAt: 30,
          updatedAt: 30,
          inContext: true,
        },
        ...memoryRows,
      ];
      return jsonResponse({
        entries: memoryRows,
        usedChars: 200,
        budgetChars: 11998,
        omittedCount: 0,
      });
    }
    if (url.includes("/memories/mem-err-2/delete")) {
      return jsonResponse({ error: "delete boom" }, 500);
    }
    if (url.endsWith("/leaders/leader-paused/resume") && init?.method === "POST") {
      resumedCalls.push("leader-paused");
      return jsonResponse({ ok: true });
    }
    if (url.includes("/threads/thread-origin-overflow/navigator-cards")) {
      if (!allowCardsSuccess) {
        return jsonResponse({ error: "cards fetch failed" }, 500);
      }
      return jsonResponse({
        mentions: Array.from({ length: 5 }, (_, idx) => ({
          id: `mnt-over-${idx + 1}`,
          leaderId: "leader-default",
          leaderName: "小瞳",
          leaderAvatar: "bot:v1:s1:#111111",
          originThreadId: "thread-origin-overflow",
          targetThreadId: "xtwork-leader-leader-default-01",
          targetRunId: `run-${idx + 1}`,
          prompt: `问题 ${idx + 1}`,
          replyText: `回复 ${idx + 1}`,
          error: null,
          status: "completed",
          excerptIncluded: false,
          createdAt: 100 + idx,
          updatedAt: 100 + idx,
          completedAt: 100 + idx,
        })),
        memoryReceipts: [],
      });
    }
    return jsonResponse({});
  });

  await using _screen = await render(
    <ToastProvider position="bottom-right" timeout={0}>
      <LeaderMemoryPanel leaderId="leader-default" leaderName="小瞳" lang="zh" />
      <LeaderComposerBanner
        prompt="@评审官 请看这个问题"
        activeThreadId="thread-origin-overflow"
      />
      <LeaderThreadCards
        threadId="thread-origin-overflow"
        environmentId={EnvironmentId.make("local")}
        onOpenThread={() => {}}
      />
    </ToastProvider>,
    { router: "/local/thread-origin-overflow" },
  );

  await expect.element(page.getByTestId("leader-memory-item-mem-undo-1")).toBeVisible();
  await page.getByTestId("leader-memory-delete-mem-undo-1").click();
  await expect.element(page.getByTestId("leader-memory-item-mem-undo-1")).not.toBeInTheDocument();
  await expect.element(page.getByText("已删除锁定记忆")).toBeVisible();
  await page.getByRole("button", { name: "撤销", exact: true }).click();
  await expect.element(page.getByTestId("leader-memory-item-mem-restored-1")).toBeVisible();

  await page.getByTestId("leader-memory-delete-mem-err-2").click();
  await expect.element(page.getByTestId("leader-memory-item-mem-err-2")).toBeVisible();

  await page.getByTestId("leader-mention-resume-btn").click();
  await expect.poll(() => resumedCalls).toEqual(["leader-paused"]);
  await expect.element(page.getByTestId("leader-mention-banner")).toBeVisible();

  await expect.element(page.getByTestId("leader-thread-cards-error")).toBeVisible();
  allowCardsSuccess = true;
  await page.getByTestId("leader-thread-cards-retry").click();
  await expect.element(page.getByTestId("leader-mention-card-mnt-over-1")).toBeVisible();
  await expect.element(page.getByTestId("leader-mention-card-mnt-over-5")).not.toBeInTheDocument();
  await page.getByTestId("leader-thread-cards-expand-all").click();
  await expect.element(page.getByTestId("leader-mention-card-mnt-over-5")).toBeVisible();
});
