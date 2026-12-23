import "~/index.css";
import { useRef, useState } from "react";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import {
  DEFAULT_CLIENT_SETTINGS,
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  RuntimeRequestId,
  ThreadId,
  type ContextMenuItem,
  type LocalApi,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { ThreadPendingApproval } from "@t3tools/client-runtime/state/thread-requests";
import { AsyncResult } from "effect/reactivity";
import { act, render } from "../../../test/render";
import { makeThreadFixture } from "../../test-fixtures";
import { useComposerDraftStore } from "../../composerDraftStore";
import { __setClientSettingsForTests, getClientSettings } from "../../hooks/useSettings";
import { useThreadActionMenu } from "../../hooks/useThreadActionMenu";
import { useThreadSelectionStore } from "../../threadSelectionStore";
import type { Project } from "../../types";
import Sidebar from "../Sidebar";
import { SidebarProvider } from "../ui/sidebar";
import { ToastProvider } from "../ui/toast";
import { TooltipProvider } from "../ui/tooltip";
import { buildThreadActionMenuItems, type ThreadActionMenuId } from "../threadActionMenu.logic";
import { useComposerSend } from "../chat/useComposerSend";
import { ChiefNavigatorOnboardingGate } from "./ChiefNavigatorOnboardingGate";
import { LeaderComposerBanner } from "./LeaderComposerBanner";
import { LeaderInlineWorkCards } from "./LeaderInlineWorkCards";
import { LeaderReplyQuoteBar } from "./LeaderReplyQuoteBar";
import { LeaderSidebarSlot } from "./LeaderSidebarSlot";
import { LeaderSupervisoryBar } from "./LeaderSupervisoryBar";
import { LeaderThreadCards } from "./LeaderThreadCards";
import { LeaderWorkCardsProvider } from "./LeaderWorkCardsContext";
import {
  LeaderDispatchedCollapseToggle,
  LeaderWorkThreadBadge,
  MAX_VISIBLE_DISPATCHED_PER_PROJECT,
  partitionProjectDispatchedThreads,
} from "./leaderSidebarWorkThreads";
import {
  isDispatchedWorkThread,
  readLeaderDirectorySnapshot,
  resetLeaderDirectorySnapshotForTests,
  setLeaderDirectorySnapshot,
  setPrimaryLeaderState,
  setWorkTasksLoaded,
  upsertWorkThreadMeta,
} from "./leaderDirectoryStore";
import {
  DEFAULT_IM_DELEGATION_POLICY,
  type LeaderListItem,
  type WorkCard,
} from "./leaderTypes";
import {
  applyWorkCardSseEvent,
  clearReplyQuote,
  getActiveReplyQuote,
  getReplyQuoteError,
  resetWorkCardsStoreForTests,
  setReplyQuote,
} from "./leaderWorkCardsStore";
import {
  interceptLeaderComposerSend,
  interceptWorkCardReplyQuoteSend,
  resetWorkCardReplyAttemptsForTests,
} from "./useLeaderComposerIntercept";
import { useLeaderMentions } from "./useLeaderMentions";

const testEnvState = vi.hoisted(() => {
  const defaultProjects: Project[] = [
    {
      id: "proj-web" as ProjectId,
      environmentId: "local" as EnvironmentId,
      title: "官网项目",
      workspaceRoot: "/projects/web",
      repositoryIdentity: null,
      defaultModelSelection: null,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      scripts: [],
      isScratch: false,
      archivedAt: null,
    } as unknown as Project,
    {
      id: "proj-scratch" as ProjectId,
      environmentId: "local" as EnvironmentId,
      title: "无项目",
      workspaceRoot: "/projects/scratch",
      repositoryIdentity: null,
      defaultModelSelection: null,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      scripts: [],
      isScratch: true,
      archivedAt: null,
    } as unknown as Project,
  ];
  return {
    primaryEnvironmentId: "local" as EnvironmentId,
    defaultProjects,
    projects: defaultProjects as readonly Project[],
    threads: [] as readonly EnvironmentThreadShell[],
    routeThreadRef: null as ScopedThreadRef | null,
    contextMenuShow: vi.fn<
      (
        items: ReadonlyArray<ContextMenuItem<string>>,
        position: { x: number; y: number },
      ) => Promise<string | null>
    >(async () => null),
  };
});

vi.mock("../../environments/primary/desktopAuth", () => ({
  readDesktopPrimaryBearerToken: async () => "test-desktop-bearer",
}));

vi.mock("../../state/environments", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../state/environments")>();
  return {
    ...actual,
    usePrimaryEnvironmentId: () => testEnvState.primaryEnvironmentId,
    readPrimaryEnvironmentId: () => testEnvState.primaryEnvironmentId,
  };
});

vi.mock("../../state/entities", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../state/entities")>();
  return {
    ...actual,
    useProjects: () => testEnvState.projects,
    useQuietThreadShells: () => testEnvState.threads,
    readThreadShell: (ref: ScopedThreadRef) =>
      testEnvState.threads.find(
        (thread) => thread.environmentId === ref.environmentId && thread.id === ref.threadId,
      ) ?? null,
    readEnvironmentServerConfigLoaded: () => true,
    readEnvironmentSupportsAutoSettleOptOut: () => false,
  };
});

vi.mock("../../state/session", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../state/session")>();
  return {
    ...actual,
    readEnvironmentScope: () => true,
    useEnvironmentScope: () => true,
  };
});

vi.mock("../../state/use-orchestration-command", () => ({
  useOrchestrationCommand: () => async () => AsyncResult.success(undefined),
}));

vi.mock("../../hooks/useThreadRouteTarget", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../hooks/useThreadRouteTarget")>();
  return {
    ...actual,
    useThreadRouteTarget: () =>
      testEnvState.routeThreadRef
        ? { kind: "server" as const, threadRef: testEnvState.routeThreadRef }
        : null,
  };
});

vi.mock("../../hooks/useNowMinute", () => ({
  useNowMinute: () => "2026-01-01T00:00",
}));

vi.mock("../../hooks/useHandleNewThread", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../hooks/useHandleNewThread")>();
  return {
    ...actual,
    useHandleNewThread: () => ({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: testEnvState.projects[0]
        ? {
            environmentId: testEnvState.projects[0].environmentId,
            projectId: testEnvState.projects[0].id,
          }
        : null,
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn().mockResolvedValue(null),
      routeDraftId: null,
      routeThreadRef: testEnvState.routeThreadRef,
    }),
  };
});

vi.mock("../../localApi", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../localApi")>();
  return {
    ...actual,
    readLocalApi: () =>
      ({
        contextMenu: {
          show: testEnvState.contextMenuShow,
          close: () => {},
        },
        dialogs: {
          confirm: async () => false,
        },
      }) as unknown as LocalApi,
  };
});

vi.mock("../sidebar/SidebarChrome", () => ({
  SidebarChromeHeader: () => null,
  SidebarChromeFooter: () => null,
}));

function stubDesktopBridge() {
  vi.stubGlobal("desktopBridge", {
    xtwork: true,
    getLocalEnvironmentEnabled: () => true,
    getLocalEnvironmentBootstraps: () => [],
  });
}

function countLeaderApiCalls(
  spy: { readonly mock: { readonly calls: ReadonlyArray<ReadonlyArray<unknown>> } },
): number {
  return spy.mock.calls.filter(([input]) => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : typeof input === "object" && input !== null && "url" in input
            ? String((input as { url: unknown }).url)
            : "";
    return url.includes("/api/xtwork/im/");
  }).length;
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
  useThreadSelectionStore.getState().clearSelection();
  testEnvState.primaryEnvironmentId = EnvironmentId.make("local");
  testEnvState.projects = testEnvState.defaultProjects;
  testEnvState.threads = [];
  testEnvState.routeThreadRef = null;
  testEnvState.contextMenuShow.mockReset().mockResolvedValue(null);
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

    await page.getByTestId("chief-onboarding-customize-btn").click();
    await expect.element(page.getByTestId("chief-personalize-dialog")).toBeVisible();
    const projectSelect = page.getByTestId("chief-onboarding-project").element() as HTMLSelectElement;
    expect(Array.from(projectSelect.options).map((o) => o.textContent)).toEqual(["无项目", "官网项目"]);

    await page.getByTestId("chief-onboarding-name").fill("阿星总主管");
    await page.getByTestId("chief-onboarding-preset-engineering").click();
    await page.getByTestId("chief-onboarding-project").selectOptions("proj-web");
    await page.getByTestId("chief-personalize-save").click();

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
  expect(getActiveReplyQuote(envId, "thr-chief-1")?.taskId).toBe("task-home");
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
    environmentId: envId,
    originThreadId: "thr-chief-1",
    taskId: "task-home",
    threadId: "thr-work-home",
    title: "首页改版",
    assigneeName: "设计领航员",
  });
  await expect.element(page.getByTestId("leader-reply-quote-bar")).toBeVisible();
  await page.getByTestId("switch-thread-btn").click();
  await vi.waitFor(() => {
    expect(getActiveReplyQuote(envId, "thr-chief-1")).toBeNull();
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

it("routes native approval feedback and decline replies away from reply-quote /continue for both supportsFeedback true and false", async () => {
  stubDesktopBridge();
  const previousSettings = getClientSettings();
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS });

  const envId = EnvironmentId.make("local");
  const threadId = ThreadId.make("thr-approval-1");
  const draftTarget = scopeThreadRef(envId, threadId);
  const routeKey = scopedThreadKey(draftTarget);
  const threadShell = makeThreadFixture({
    environmentId: envId,
    id: threadId,
    projectId: ProjectId.make("proj-web"),
    title: "审批对话",
  });

  const continueSpy = vi.fn();
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/continue")) {
        continueSpy(url);
      }
      return jsonResponse({
        continuation: {
          taskId: "task-home",
          threadId: "thr-work-home",
          runId: "run-1",
          delivery: "started",
        },
      });
    }),
  );

  const approvalCalls: Array<{
    requestId: RuntimeRequestId;
    decision: string;
    feedback?: string;
  }> = [];

  for (const supportsFeedback of [true, false] as const) {
    approvalCalls.length = 0;
    continueSpy.mockClear();
    const requestId = RuntimeRequestId.make(`req-approval-${String(supportsFeedback)}`);
    const approval: ThreadPendingApproval = {
      requestId,
      requestKind: "command",
      createdAt: "2026-01-01T00:00:00.000Z",
      responseCapability: "live",
      ...(supportsFeedback ? { supportsFeedback: true } : {}),
    };

    setReplyQuote({
      environmentId: envId,
      originThreadId: threadId,
      taskId: "task-home",
      threadId: "thr-work-home",
      title: "首页改版",
      assigneeName: "设计领航员",
    });
    useComposerDraftStore.getState().setPrompt(draftTarget, "不要删库，改用只读查询");

    let sendTrigger: (() => Promise<void>) | null = null;
    const resetCursorSpy = vi.fn();

    function ApprovalSendHarness() {
      const promptRef = useRef("不要删库，改用只读查询");
      const currentRouteThreadKeyRef = useRef<string | null>(routeKey);
      const composerImagesRef = useRef([]);
      const composerFilesRef = useRef([]);
      const composerTerminalContextsRef = useRef([]);
      const feedbackUploadsInFlightRef = useRef(new Set<string>());
      const composerRef = useRef({
        getSendContext: () => ({
          answeringPendingUserInput: false,
          shownPendingApprovalIds: [requestId],
          prompt: promptRef.current,
          images: [],
          files: [],
          terminalContexts: [],
          previewAnnotations: [],
          reviewComments: [],
          threadContexts: [],
          environmentContexts: [],
          selectedPromptEffort: null,
          selectedModelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-5.4",
          },
          multipleModelSelections: null,
          providerAvailable: true,
          selectedProvider: "codex",
          selectedModel: "gpt-5.4",
          selectedProviderModels: [],
        }),
        hasPendingAttachments: () => false,
        validateProviderInput: () => true,
        resetCursorState: resetCursorSpy,
      } as never);

      const { onSend } = useComposerSend({
        environmentId: envId,
        routeThreadKey: routeKey,
        currentRouteThreadKeyRef,
        draftId: null,
        draftThread: null,
        activeThread: threadShell,
        activeThreadKey: routeKey,
        activeThreadBranch: null,
        activeProject: testEnvState.defaultProjects[0] ?? null,
        activeProjectIsScratch: false,
        activeProjectDefaultModelSelection: null,
        activeMessageCount: 1,
        isServerThread: true,
        isLocalDraftThread: false,
        isGitRepo: false,
        phase: "idle" as never,
        runtimeMode: "approval-required",
        sendEnvMode: "local",
        startFromOrigin: false,
        localCheckoutBranchMismatch: null,
        logicalProjectEnvironments: [] as never,
        providerInstanceEntries: [],
        composerRef,
        composerDraftTarget: draftTarget,
        promptRef,
        composerImagesRef,
        composerFilesRef,
        composerTerminalContextsRef,
        feedbackUploadsInFlightRef,
        queuedRunEdit: {
          editingRunId: null,
          isEditing: false,
          isSaving: false,
          draftTarget: null,
          editingAttachments: null,
          beginEdit: vi.fn(),
          cancelEdit: vi.fn(),
          removeEditingAttachment: vi.fn(),
          saveEdit: vi.fn(),
        } as never,
        isRevertingCheckpoint: false,
        threadDetailLoading: false,
        activeEnvironmentUnavailable: false,
        isSendBusy: false,
        sendQueuesBehindSetup: false,
        isDraftHeroState: false,
        panelAnimationsActive: false,
        panelAnimationDurationMs: 0,
        keepFullHistory: false,
        freshSessionAvailable: false,
        resumeCompactionTokens: null,
        usageLimitsKey: null,
        usageLimitsOffered: false,
        openUsageLimits: () => false,
        clearUsageLimitsFor: () => {},
        needsLoadBalancing: false,
        loadBalancing: { pending: null } as never,
        refreshBeforeSend: () => null,
        readPendingEnvironmentChange: () => null,
        pendingApprovals: [approval],
        respondingRequestIds: [],
        activePendingUserInput: null,
        onAdvanceActivePendingUserInput: vi.fn(),
        onRespondToApproval: async (reqId, decision, feedback) => {
          approvalCalls.push({
            requestId: reqId,
            decision,
            ...(feedback ? { feedback } : {}),
          });
          return AsyncResult.success({ sequence: 1 });
        },
        beginLocalDispatch: vi.fn(),
        resetLocalDispatch: vi.fn(),
        beginWorktreeSetup: vi.fn(),
        captureDraftHeroComposerRect: vi.fn(),
        setDockedDraftHeroThreadKey: vi.fn(),
        setSetupQueueSendThreadKey: vi.fn(),
        setOptimisticUserMessages: vi.fn(),
        optimisticBlobPreviews: { track: vi.fn(), release: vi.fn() },
        setFeedbackSubmissionsByThreadKey: vi.fn(),
        setThreadError: vi.fn(),
        setKeepFullHistory: vi.fn(),
        anchorNewTurn: vi.fn(),
        acknowledgeActiveThreadWoke: vi.fn(),
        sideChatDisabledReason: null,
        handleNewThreadInActiveProject: vi.fn(),
        persistThreadSettingsForNextTurn: async () => AsyncResult.success(undefined),
        linkCheckoutPullRequest: vi.fn(),
      });

      sendTrigger = () => onSend();
      return <div data-testid="approval-harness-ready">READY</div>;
    }

    await using _screen = await render(
      <ToastProvider position="bottom-right" timeout={0}>
        <ApprovalSendHarness />
      </ToastProvider>,
      { router: "/" },
    );

    await expect.element(page.getByTestId("approval-harness-ready")).toBeVisible();
    await act(async () => {
      await sendTrigger!();
    });

    expect(continueSpy).toHaveBeenCalledTimes(0);
    expect(approvalCalls).toHaveLength(1);
    expect(approvalCalls[0]?.requestId).toBe(requestId);
    expect(approvalCalls[0]?.decision).toBe("decline");
    if (supportsFeedback) {
      expect(approvalCalls[0]?.feedback).toBe("不要删库，改用只读查询");
    }
  }

  __setClientSettingsForTests(previousSettings);
});

it("scopes mid-flight reply-quote draft clearing to the origin thread without clobbering the newly active thread", async () => {
  stubDesktopBridge();
  const previousSettings = getClientSettings();
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS });

  const envId = EnvironmentId.make("local");
  const threadAId = ThreadId.make("thr-origin-a");
  const threadBId = ThreadId.make("thr-other-b");
  const targetA = scopeThreadRef(envId, threadAId);
  const targetB = scopeThreadRef(envId, threadBId);
  const keyA = scopedThreadKey(targetA);
  const keyB = scopedThreadKey(targetB);
  const shellA = makeThreadFixture({
    environmentId: envId,
    id: threadAId,
    projectId: ProjectId.make("proj-web"),
    title: "线程 A",
  });

  for (const scenario of [
    { label: "identical-text", promptA: "相同的草稿内容", promptB: "相同的草稿内容" },
    { label: "different-text", promptA: "发给 A 工作线程", promptB: "线程 B 独立草稿" },
  ] as const) {
    let resolveContinue!: (res: Response) => void;
    let fetchCalled!: () => void;
    const fetchStarted = new Promise<void>((resolve) => {
      fetchCalled = resolve;
    });
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.endsWith("/navigator-cards/events")) {
          return Promise.resolve(
            new Response(
              new ReadableStream<Uint8Array>({
                start(controller) {
                  controller.enqueue(
                    new TextEncoder().encode(`event: snapshot\ndata: ${JSON.stringify({ tasks: [] })}\n\n`),
                  );
                },
              }),
              { status: 200, headers: { "Content-Type": "text/event-stream" } },
            ),
          );
        }
        if (url.endsWith("/leaders") || url.endsWith("/tasks")) {
          return Promise.resolve(jsonResponse({ leaders: [], tasks: [] }));
        }
        if (url.endsWith("/leaders/primary")) {
          return Promise.resolve(
            jsonResponse({ primaryLeaderId: "leader-chief", leader: null, onboardingRequired: false }),
          );
        }
        fetchCalled();
        return new Promise<Response>((resolve) => {
          resolveContinue = resolve;
        });
      }),
    );

    useComposerDraftStore.getState().setPrompt(targetA, scenario.promptA);
    useComposerDraftStore.getState().setPrompt(targetB, scenario.promptB);
    setReplyQuote({
      environmentId: envId,
      originThreadId: threadAId,
      taskId: `task-${scenario.label}`,
      threadId: "thr-work-1",
      title: "派发任务",
      assigneeName: "研发",
    });

    const promptRef: { current: string } = { current: scenario.promptA };
    const currentRouteThreadKeyRef = { current: keyA as string | null };
    const resetCursorSpy = vi.fn();
    let triggerSend!: () => Promise<void>;
    let switchProviderToB!: () => void;

    function MidSendSwitchHarness() {
      const [providerThreadId, setProviderThreadId] = useState<string>(threadAId);
      switchProviderToB = () => setProviderThreadId(threadBId);
      const composerImagesRef = useRef([]);
      const composerFilesRef = useRef([]);
      const composerTerminalContextsRef = useRef([]);
      const feedbackUploadsInFlightRef = useRef(new Set<string>());
      const composerRef = useRef({
        getSendContext: () => ({
          answeringPendingUserInput: false,
          shownPendingApprovalIds: [],
          prompt: promptRef.current,
          images: [],
          files: [],
          terminalContexts: [],
          previewAnnotations: [],
          reviewComments: [],
          threadContexts: [],
          environmentContexts: [],
          selectedPromptEffort: null,
          selectedModelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-5.4",
          },
          multipleModelSelections: null,
          providerAvailable: true,
          selectedProvider: "codex",
          selectedModel: "gpt-5.4",
          selectedProviderModels: [],
        }),
        hasPendingAttachments: () => false,
        validateProviderInput: () => true,
        resetCursorState: resetCursorSpy,
      } as never);

      const { onSend } = useComposerSend({
        environmentId: envId,
        routeThreadKey: keyA,
        currentRouteThreadKeyRef,
        draftId: null,
        draftThread: null,
        activeThread: shellA,
        activeThreadKey: keyA,
        activeThreadBranch: null,
        activeProject: null,
        activeProjectIsScratch: false,
        activeProjectDefaultModelSelection: null,
        activeMessageCount: 1,
        isServerThread: true,
        isLocalDraftThread: false,
        isGitRepo: false,
        phase: "idle" as never,
        runtimeMode: "approval-required",
        sendEnvMode: "local",
        startFromOrigin: false,
        localCheckoutBranchMismatch: null,
        logicalProjectEnvironments: [] as never,
        providerInstanceEntries: [],
        composerRef,
        composerDraftTarget: targetA,
        promptRef,
        composerImagesRef,
        composerFilesRef,
        composerTerminalContextsRef,
        feedbackUploadsInFlightRef,
        queuedRunEdit: {
          editingRunId: null,
          isEditing: false,
          isSaving: false,
          draftTarget: null,
          editingAttachments: null,
          beginEdit: vi.fn(),
          cancelEdit: vi.fn(),
          removeEditingAttachment: vi.fn(),
          saveEdit: vi.fn(),
        } as never,
        isRevertingCheckpoint: false,
        threadDetailLoading: false,
        activeEnvironmentUnavailable: false,
        isSendBusy: false,
        sendQueuesBehindSetup: false,
        isDraftHeroState: false,
        panelAnimationsActive: false,
        panelAnimationDurationMs: 0,
        keepFullHistory: false,
        freshSessionAvailable: false,
        resumeCompactionTokens: null,
        usageLimitsKey: null,
        usageLimitsOffered: false,
        openUsageLimits: () => false,
        clearUsageLimitsFor: () => {},
        needsLoadBalancing: false,
        loadBalancing: { pending: null } as never,
        refreshBeforeSend: () => null,
        readPendingEnvironmentChange: () => null,
        pendingApprovals: [],
        respondingRequestIds: [],
        activePendingUserInput: null,
        onAdvanceActivePendingUserInput: vi.fn(),
        onRespondToApproval: async () => AsyncResult.success({ sequence: 1 }),
        beginLocalDispatch: vi.fn(),
        resetLocalDispatch: vi.fn(),
        beginWorktreeSetup: vi.fn(),
        captureDraftHeroComposerRect: vi.fn(),
        setDockedDraftHeroThreadKey: vi.fn(),
        setSetupQueueSendThreadKey: vi.fn(),
        setOptimisticUserMessages: vi.fn(),
        optimisticBlobPreviews: { track: vi.fn(), release: vi.fn() },
        setFeedbackSubmissionsByThreadKey: vi.fn(),
        setThreadError: vi.fn(),
        setKeepFullHistory: vi.fn(),
        anchorNewTurn: vi.fn(),
        acknowledgeActiveThreadWoke: vi.fn(),
        sideChatDisabledReason: null,
        handleNewThreadInActiveProject: vi.fn(),
        persistThreadSettingsForNextTurn: async () => AsyncResult.success(undefined),
        linkCheckoutPullRequest: vi.fn(),
      });

      triggerSend = () => onSend();
      return (
        <LeaderWorkCardsProvider environmentId={envId} threadId={providerThreadId} enabled>
          <div data-testid={`mid-send-${scenario.label}`}>READY</div>
        </LeaderWorkCardsProvider>
      );
    }

    await using _screen = await render(
      <ToastProvider position="bottom-right" timeout={0}>
        <MidSendSwitchHarness />
      </ToastProvider>,
      { router: "/" },
    );

    const sendPromise = triggerSend();
    await fetchStarted;
    await act(() => {
      currentRouteThreadKeyRef.current = keyB;
      promptRef.current = scenario.promptB;
      switchProviderToB();
    });
    expect(getActiveReplyQuote(envId, threadAId)).toBeNull();

    resolveContinue(
      jsonResponse({
        continuation: {
          taskId: `task-${scenario.label}`,
          threadId: "thr-work-1",
          runId: "run-ok",
          delivery: "started",
        },
      }),
    );
    await sendPromise;

    expect(useComposerDraftStore.getState().getComposerDraft(targetA)?.prompt ?? "").toBe("");
    expect(useComposerDraftStore.getState().getComposerDraft(targetB)?.prompt).toBe(
      scenario.promptB,
    );
    expect(promptRef.current).toBe(scenario.promptB);
    expect(resetCursorSpy).toHaveBeenCalledTimes(0);
  }

  __setClientSettingsForTests(previousSettings);
});

it("excludes collapsed dispatched threads from Shift-click range selection and batch Delete in both flat and folder modes, and hides +0 toggle when 4th dispatched thread is active", async () => {
  stubDesktopBridge();
  await page.viewport(1280, 900);
  const previousSettings = getClientSettings();

  const envId = EnvironmentId.make("local");
  const projId = ProjectId.make("proj-web");

  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/api/xtwork/im/leaders")) {
        return jsonResponse({ leaders: [] });
      }
      if (url.endsWith("/api/xtwork/im/leaders/primary")) {
        return jsonResponse({ primaryLeaderId: "leader-chief", leader: null, onboardingRequired: false });
      }
      if (url.endsWith("/api/xtwork/im/tasks")) {
        return jsonResponse({ tasks: [] });
      }
      return jsonResponse({});
    }),
  );

  for (const mode of ["flat", "folder"] as const) {
    resetLeaderDirectorySnapshotForTests();
    useThreadSelectionStore.getState().clearSelection();
    testEnvState.contextMenuShow.mockReset().mockResolvedValue(null);

    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      boringSidebarEnabled: mode === "folder",
    });

    const makeTimedThread = (id: string, title: string, iso: string): EnvironmentThreadShell => ({
      ...makeThreadFixture({
        environmentId: envId,
        id: ThreadId.make(id),
        projectId: projId,
        title,
        latestUserMessageAt: iso,
      }),
      createdAt: iso,
      updatedAt: iso,
    });

    const threads: EnvironmentThreadShell[] = [
      makeTimedThread("thr-n1", "Normal One", "2026-01-01T00:07:00.000Z"),
      makeTimedThread("thr-d1", "Dispatched 1", "2026-01-01T00:06:00.000Z"),
      makeTimedThread("thr-d2", "Dispatched 2", "2026-01-01T00:05:00.000Z"),
      makeTimedThread("thr-d3", "Dispatched 3", "2026-01-01T00:04:00.000Z"),
      makeTimedThread("thr-d4", "Dispatched 4", "2026-01-01T00:03:00.000Z"),
      makeTimedThread("thr-d5", "Dispatched 5", "2026-01-01T00:02:00.000Z"),
      makeTimedThread("thr-n2", "Normal Two", "2026-01-01T00:01:00.000Z"),
    ];

    for (let idx = 1; idx <= 5; idx += 1) {
      upsertWorkThreadMeta({
        taskId: `wt-${mode}-${idx}`,
        threadId: `thr-d${idx}`,
        title: `Dispatched ${idx}`,
        assigneeLeaderId: "leader-design",
        assigneeName: "设计领航员",
        originLeaderId: "leader-chief",
        originThreadId: "xtwork-leader-chief-1",
        projectId: projId,
        status: "in_progress",
        workspaceMode: "write",
        waitingReason: null,
        outcomeKind: null,
        revision: 1,
      });
    }
    setWorkTasksLoaded(true);

    testEnvState.threads = threads;
    testEnvState.routeThreadRef = { environmentId: envId, threadId: ThreadId.make("thr-n1") };

    await using screen = await render(
      <TooltipProvider>
        <SidebarProvider>
          <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
        </SidebarProvider>
      </TooltipProvider>,
      { router: "/" },
    );

    await expect.element(screen.getByText("Normal One").first()).toBeVisible();
    await expect.element(screen.getByText("Normal Two").first()).toBeVisible();
    expect(screen.getByText("Dispatched 4").query()).toBeNull();
    expect(screen.getByText("Dispatched 5").query()).toBeNull();

    const firstRow = screen.getByText("Normal One").first();
    const lastRow = screen.getByText("Normal Two").first();
    await userEvent.click(firstRow);
    await userEvent.click(lastRow, { modifiers: ["Shift"] });

    const selectedKeys = [...useThreadSelectionStore.getState().selectedThreadKeys];
    expect(selectedKeys).toHaveLength(5);
    expect(selectedKeys.some((k) => k.endsWith(":thr-d4") || k.endsWith(":thr-d5"))).toBe(false);

    const lastRowEl = lastRow.element();
    lastRowEl.dispatchEvent(
      new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 20, clientY: 20 }),
    );
    await vi.waitFor(() => {
      expect(testEnvState.contextMenuShow).toHaveBeenCalledTimes(1);
    });
    const menuItems = testEnvState.contextMenuShow.mock.calls[0]?.[0] ?? [];
    const deleteItem = menuItems.find((item) => item.id === "delete");
    expect(deleteItem?.label).toBe("Delete (5)");

    const toggleEl = document.querySelector(
      '[data-testid^="sidebar-dispatched-toggle-"]',
    ) as HTMLButtonElement | null;
    expect(toggleEl).not.toBeNull();
    toggleEl!.click();
    await expect.element(screen.getByText("Dispatched 4").first()).toBeVisible();
    const d4Key = scopedThreadKey(scopeThreadRef(envId, ThreadId.make("thr-d4")));
    await act(() => {
      useThreadSelectionStore.getState().toggleThread(d4Key);
    });
    expect(useThreadSelectionStore.getState().selectedThreadKeys.has(d4Key)).toBe(true);
    const collapseEl = document.querySelector(
      '[data-testid^="sidebar-dispatched-toggle-"]',
    ) as HTMLButtonElement | null;
    collapseEl!.click();
    await vi.waitFor(() => {
      expect(screen.getByText("Dispatched 4").query()).toBeNull();
      expect(useThreadSelectionStore.getState().selectedThreadKeys.has(d4Key)).toBe(false);
    });
  }

  resetLeaderDirectorySnapshotForTests();
  useThreadSelectionStore.getState().clearSelection();
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    boringSidebarEnabled: true,
  });

  const fourDispatchedThreads = [1, 2, 3, 4].map((idx) =>
    makeThreadFixture({
      environmentId: envId,
      id: ThreadId.make(`thr-four-${idx}`),
      projectId: projId,
      title: `Four Dispatched ${idx}`,
      updatedAt: `2026-01-01T00:0${5 - idx}:00.000Z`,
    }),
  );
  for (let idx = 1; idx <= 4; idx += 1) {
    upsertWorkThreadMeta({
      taskId: `wt-four-${idx}`,
      threadId: `thr-four-${idx}`,
      title: `Four Dispatched ${idx}`,
      assigneeLeaderId: "leader-design",
      assigneeName: "设计领航员",
      originLeaderId: "leader-chief",
      originThreadId: "xtwork-leader-chief-1",
      projectId: projId,
      status: "in_progress",
      workspaceMode: "write",
      waitingReason: null,
      outcomeKind: null,
      revision: 1,
    });
  }
  setWorkTasksLoaded(true);
  testEnvState.threads = fourDispatchedThreads;
  testEnvState.routeThreadRef = { environmentId: envId, threadId: ThreadId.make("thr-four-4") };

  await using fourScreen = await render(
    <TooltipProvider>
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>
    </TooltipProvider>,
    { router: "/" },
  );

  for (let idx = 1; idx <= 4; idx += 1) {
    await expect.element(fourScreen.getByText(`Four Dispatched ${idx}`).first()).toBeVisible();
  }
  expect(document.querySelector('[data-testid^="sidebar-dispatched-toggle-"]')).toBeNull();
  expect(document.body.textContent ?? "").not.toContain("+0");

  __setClientSettingsForTests(previousSettings);
});

it("blocks remote environment work cards, SSE stream, reply-quote bar, and work-thread badge even on colliding threadId", async () => {
  stubDesktopBridge();
  await page.viewport(1280, 900);

  const localEnv = EnvironmentId.make("local");
  const remoteEnv = EnvironmentId.make("remote-ssh");
  const collidingThreadId = "xtwork-leader-leader-default-shared";

  testEnvState.primaryEnvironmentId = localEnv;

  const fetchSpy = vi.fn(async () => jsonResponse({}));
  vi.stubGlobal("fetch", fetchSpy);

  applyWorkCardSseEvent(localEnv, collidingThreadId, {
    type: "snapshot",
    tasks: [makeCard({ taskId: "task-local-only", originMessageId: "msg-1" })],
  });
  setReplyQuote({
    environmentId: localEnv,
    originThreadId: collidingThreadId,
    taskId: "task-local-only",
    threadId: "thr-work-local",
    title: "仅本机卡片",
    assigneeName: "研发",
  });
  upsertWorkThreadMeta({
    taskId: "wt-local-only",
    threadId: collidingThreadId,
    title: "仅本机工作线程",
    assigneeLeaderId: "leader-design",
    assigneeName: "设计领航员",
    originLeaderId: "leader-chief",
    originThreadId: "thr-chief",
    projectId: "proj-web",
    status: "in_progress",
    workspaceMode: "write",
    waitingReason: null,
    outcomeKind: null,
    revision: 1,
  });

  await using _screen = await render(
    <TooltipProvider>
      <ToastProvider position="bottom-right" timeout={0}>
        <LeaderWorkCardsProvider
          environmentId={remoteEnv}
          threadId={collidingThreadId}
          enabled
        >
          <LeaderInlineWorkCards messageId="msg-1" />
          <LeaderReplyQuoteBar environmentId={remoteEnv} activeThreadId={collidingThreadId} />
          <LeaderWorkThreadBadge threadId={collidingThreadId} environmentId={remoteEnv} />
        </LeaderWorkCardsProvider>
      </ToastProvider>
    </TooltipProvider>,
    { router: "/" },
  );

  await new Promise((resolve) => setTimeout(resolve, 30));
  expect(countLeaderApiCalls(fetchSpy)).toBe(0);
  expect(page.getByTestId("leader-work-card-task-local-only").query()).toBeNull();
  expect(page.getByTestId("leader-reply-quote-bar").query()).toBeNull();
  expect(page.getByTestId(`sidebar-work-thread-badge-${collidingThreadId}`).query()).toBeNull();
});

it("patches modified name and defaultProjectId when onboarding retry replays the original leader after partial 503", async () => {
  stubDesktopBridge();
  await page.viewport(1280, 860);

  let postAttempt = 0;
  let patchAttempt = 0;
  const postBodies: Array<Record<string, unknown>> = [];
  const patchCalls: Array<{ url: string; body: Record<string, unknown> }> = [];
  let completedResult: { threadId: string; primaryLeaderId: string } | null = null;
  let storedLeader: {
    id: string;
    name: string;
    avatar: string;
    role: string;
    defaultProjectId: string | null;
  } | null = null;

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
          storedLeader = {
            id: "leader-default",
            name: String(body.name),
            avatar: String(body.avatar),
            role: String(body.role),
            defaultProjectId: (body.defaultProjectId as string | null) ?? null,
          };
          return jsonResponse({ error: "线程初始化超时，请重试。" }, 503);
        }
        return jsonResponse({
          primaryLeaderId: "leader-default",
          leader: {
            ...storedLeader!,
            status: "active",
            pinnedThreadId: "xtwork-leader-leader-default-replay",
            awarenessScope: { kind: "all_local", projectIds: [] },
            ownerDmDesktopGrants: [],
            createdAt: 1,
            updatedAt: 1,
          },
          threadId: "xtwork-leader-leader-default-replay",
        });
      }
      if (url.endsWith("/api/xtwork/im/leaders/leader-default") && init?.method === "PATCH") {
        patchAttempt += 1;
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        patchCalls.push({ url, body });
        if (patchAttempt === 1) {
          return jsonResponse({ error: "保存更新失败，请重试。" }, 500);
        }
        storedLeader = {
          ...storedLeader!,
          ...(typeof body.name === "string" ? { name: body.name } : {}),
          ...(typeof body.role === "string" ? { role: body.role } : {}),
          ...(typeof body.avatar === "string" ? { avatar: body.avatar } : {}),
          ...("defaultProjectId" in body
            ? { defaultProjectId: (body.defaultProjectId as string | null) ?? null }
            : {}),
        };
        return jsonResponse({ leader: storedLeader });
      }
      return jsonResponse({});
    }),
  );

  await using _screen = await render(
    <ChiefNavigatorOnboardingGate
      enabled
      onCompleted={(res) => {
        completedResult = { threadId: res.threadId, primaryLeaderId: res.primaryLeaderId };
      }}
    >
      <div data-testid="app-shell-after-patch">APP_READY</div>
    </ChiefNavigatorOnboardingGate>,
    { router: "/" },
  );

  await expect.element(page.getByTestId("chief-navigator-onboarding")).toBeVisible();
  await page.getByTestId("chief-onboarding-customize-btn").click();
  await page.getByTestId("chief-onboarding-name").fill("旧名称主管");
  await page.getByTestId("chief-personalize-save").click();
  await page.getByTestId("chief-onboarding-submit").click();
  await expect.element(page.getByTestId("chief-onboarding-error")).toBeVisible();

  await page.getByTestId("chief-onboarding-customize-btn").click();
  await page.getByTestId("chief-onboarding-name").fill("新名称总主管");
  await page.getByTestId("chief-onboarding-project").selectOptions("proj-web");
  await page.getByTestId("chief-personalize-save").click();
  await page.getByTestId("chief-onboarding-submit").click();

  await expect.element(page.getByTestId("chief-onboarding-error")).toBeVisible();
  expect(page.getByTestId("app-shell-after-patch").query()).toBeNull();
  expect(completedResult).toBeNull();
  expect(patchCalls).toHaveLength(1);
  expect(patchCalls[0]?.body).toEqual({
    name: "新名称总主管",
    defaultProjectId: "proj-web",
  });

  await page.getByTestId("chief-onboarding-submit").click();
  await expect.element(page.getByTestId("app-shell-after-patch")).toBeVisible();
  expect(postBodies[1]?.clientRequestId).toBe(postBodies[0]?.clientRequestId);
  expect(postBodies[2]?.clientRequestId).toBe(postBodies[0]?.clientRequestId);
  expect(patchCalls).toHaveLength(2);
  expect(patchCalls[1]?.body).toEqual({
    name: "新名称总主管",
    defaultProjectId: "proj-web",
  });
  expect(completedResult).toEqual({
    threadId: "xtwork-leader-leader-default-replay",
    primaryLeaderId: "leader-default",
  });
});

it("hides Promote to Navigator before work-task directory loads and on dispatched work threads in both Sidebar and useThreadActionMenu", async () => {
  stubDesktopBridge();
  await page.viewport(1280, 900);
  const previousSettings = getClientSettings();
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, boringSidebarEnabled: false });

  const envId = EnvironmentId.make("local");
  const projId = ProjectId.make("proj-web");
  const normalThread = makeThreadFixture({
    environmentId: envId,
    id: ThreadId.make("thr-normal-promote"),
    projectId: projId,
    title: "Normal Thread",
  });
  const workThread = makeThreadFixture({
    environmentId: envId,
    id: ThreadId.make("thr-work-promote"),
    projectId: projId,
    title: "Work Thread",
  });

  let resolveTasks!: (res: Response) => void;
  vi.stubGlobal(
    "fetch",
    vi.fn((input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/api/xtwork/im/tasks")) {
        return new Promise<Response>((resolve) => {
          resolveTasks = resolve;
        });
      }
      if (url.endsWith("/api/xtwork/im/leaders")) {
        return Promise.resolve(jsonResponse({ leaders: [] }));
      }
      if (url.endsWith("/api/xtwork/im/leaders/primary")) {
        return Promise.resolve(
          jsonResponse({ primaryLeaderId: "leader-chief", leader: null, onboardingRequired: false }),
        );
      }
      return Promise.resolve(jsonResponse({}));
    }),
  );

  testEnvState.threads = [normalThread, workThread];
  testEnvState.routeThreadRef = { environmentId: envId, threadId: normalThread.id };

  function HeaderMenuHarness() {
    const normalMenu = useThreadActionMenu({
      threadRef: scopeThreadRef(envId, normalThread.id),
      projectCwd: "/projects/web",
      onStartRename: () => {},
      canShareWithGuest: false,
    });
    const workMenu = useThreadActionMenu({
      threadRef: scopeThreadRef(envId, workThread.id),
      projectCwd: "/projects/web",
      onStartRename: () => {},
      canShareWithGuest: false,
    });
    return (
      <>
        <button
          type="button"
          data-testid="open-header-menu-normal"
          onClick={() => normalMenu.openMenu({ x: 10, y: 10 })}
        >
          Header Normal
        </button>
        <button
          type="button"
          data-testid="open-header-menu-work"
          onClick={() => workMenu.openMenu({ x: 10, y: 10 })}
        >
          Header Work
        </button>
      </>
    );
  }

  await using screen = await render(
    <TooltipProvider>
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
        <HeaderMenuHarness />
      </SidebarProvider>
    </TooltipProvider>,
    { router: "/" },
  );

  await expect.element(screen.getByText("Work Thread").first()).toBeVisible();

  screen
    .getByText("Work Thread")
    .first()
    .element()
    .dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 10, clientY: 10 }));
  await vi.waitFor(() => {
    expect(testEnvState.contextMenuShow).toHaveBeenCalledTimes(1);
  });
  const sidebarBeforeLoadItems = testEnvState.contextMenuShow.mock.calls[0]?.[0] ?? [];
  expect(
    sidebarBeforeLoadItems.some((item) => (item.id as ThreadActionMenuId) === "turn-into-navigator"),
  ).toBe(false);

  await page.getByTestId("open-header-menu-work").click();
  await vi.waitFor(() => {
    expect(testEnvState.contextMenuShow).toHaveBeenCalledTimes(2);
  });
  const headerBeforeLoadItems = testEnvState.contextMenuShow.mock.calls[1]?.[0] ?? [];
  expect(
    headerBeforeLoadItems.some((item) => (item.id as ThreadActionMenuId) === "turn-into-navigator"),
  ).toBe(false);

  resolveTasks(
    jsonResponse({
      tasks: [
        {
          id: "wt-promote-guard",
          leaderId: "leader-design",
          leaderName: "设计领航员",
          leaderAvatar: "",
          todoItemId: null,
          title: "Work Thread",
          description: "",
          projectId: projId,
          status: "in_progress",
          tags: [],
          blockedReason: null,
          resultSummary: null,
          handoffNote: null,
          handoffFromLeaderId: null,
          threadId: workThread.id,
          runId: "run-1",
          attemptCount: 1,
          maxAttempts: 5,
          createdAt: 1,
          updatedAt: 1,
          startedAt: 1,
          completedAt: null,
          originLeaderId: "leader-chief",
          originThreadId: "xtwork-leader-chief-1",
          workspaceMode: "write",
          revision: 1,
        },
      ],
    }),
  );

  await vi.waitFor(() => {
    expect(isDispatchedWorkThread(workThread.id)).toBe(true);
  });

  screen
    .getByText("Work Thread")
    .first()
    .element()
    .dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 10, clientY: 10 }));
  await vi.waitFor(() => {
    expect(testEnvState.contextMenuShow).toHaveBeenCalledTimes(3);
  });
  const sidebarWorkAfterLoad = testEnvState.contextMenuShow.mock.calls[2]?.[0] ?? [];
  expect(
    sidebarWorkAfterLoad.some((item) => (item.id as ThreadActionMenuId) === "turn-into-navigator"),
  ).toBe(false);

  await page.getByTestId("open-header-menu-work").click();
  await vi.waitFor(() => {
    expect(testEnvState.contextMenuShow).toHaveBeenCalledTimes(4);
  });
  const headerWorkAfterLoad = testEnvState.contextMenuShow.mock.calls[3]?.[0] ?? [];
  expect(
    headerWorkAfterLoad.some((item) => (item.id as ThreadActionMenuId) === "turn-into-navigator"),
  ).toBe(false);

  screen
    .getByText("Normal Thread")
    .first()
    .element()
    .dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 10, clientY: 10 }));
  await vi.waitFor(() => {
    expect(testEnvState.contextMenuShow).toHaveBeenCalledTimes(5);
  });
  const sidebarNormalAfterLoad = testEnvState.contextMenuShow.mock.calls[4]?.[0] ?? [];
  expect(
    sidebarNormalAfterLoad.some((item) => (item.id as ThreadActionMenuId) === "turn-into-navigator"),
  ).toBe(true);

  await page.getByTestId("open-header-menu-normal").click();
  await vi.waitFor(() => {
    expect(testEnvState.contextMenuShow).toHaveBeenCalledTimes(6);
  });
  const headerNormalAfterLoad = testEnvState.contextMenuShow.mock.calls[5]?.[0] ?? [];
  expect(
    headerNormalAfterLoad.some((item) => (item.id as ThreadActionMenuId) === "turn-into-navigator"),
  ).toBe(true);

  __setClientSettingsForTests(previousSettings);
});

it("keeps a new Navigator thread out of ordinary chats before open returns and after a late list response", async () => {
  stubDesktopBridge();
  await page.viewport(1280, 900);
  const chief = makeLeaderListItem("leader-default", "总主管", "promoted");
  const threadId = "xtwork-leader-leader-eng-1234abcd";
  const engineer = makeLeaderListItem("leader-eng", "研发", threadId);
  const unbound = { ...engineer, leader: { ...engineer.leader, pinnedThreadId: null } };
  const open = Promise.withResolvers<Response>();
  const stale = Promise.withResolvers<void>();
  let created = false;
  let opening = false;
  let refreshes = 0;
  vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
    if (input.endsWith("/leaders/leader-eng/open-thread")) {
      opening = true;
      return open.promise;
    }
    if (input.endsWith("/leaders") && init?.method === "POST") {
      created = true;
      return jsonResponse({ leader: unbound.leader });
    }
    if (input.endsWith("/leaders")) {
      if (!created) return jsonResponse({ leaders: [chief] });
      const response = jsonResponse({ leaders: [chief, unbound] });
      refreshes += 1;
      if (refreshes === 1) await stale.promise;
      return response;
    }
    return jsonResponse({});
  });
  const thread = (id: string, environmentId = "local") =>
    makeThreadFixture({
      environmentId: EnvironmentId.make(environmentId),
      projectId: ProjectId.make("proj-scratch"),
      id: ThreadId.make(id),
      title: "研发",
    });
  const historyId = "xtwork-leader-leader-eng-00000000";
  testEnvState.threads = [thread("ordinary"), thread("promoted"), thread(historyId)];
  const sidebar = () => (
    <TooltipProvider>
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>
    </TooltipProvider>
  );
  await using screen = await render(sidebar());
  const row = (id: string, env = "local") =>
    screen.container.querySelector(`[data-thread-item="${env}:${id}"]`);
  await screen.getByTestId("leader-create-trigger").click();
  await screen.getByTestId("leader-create-name").fill("研发");
  await screen.getByRole("button", { name: "创建", exact: true }).click();
  await vi.waitFor(() => expect(opening).toBe(true));
  expect(refreshes).toBe(1);
  testEnvState.threads = [...testEnvState.threads, thread(threadId), thread(threadId, "remote")];
  await screen.rerender(sidebar());
  await expect.element(screen.getByTestId("leader-row-leader-eng")).toBeVisible();
  expect(row("ordinary")).not.toBeNull();
  expect(row(historyId)).not.toBeNull();
  expect(row("promoted")).toBeNull();
  expect(row(threadId, "remote")).not.toBeNull();
  expect(row(threadId)).toBeNull();

  await act(() => open.resolve(jsonResponse({ threadId, leader: engineer.leader })));
  await vi.waitFor(() => expect(screen.router?.state.location.pathname).toBe(`/local/${threadId}`));
  expect(readLeaderDirectorySnapshot().pinnedThreadIds.has(threadId)).toBe(true);
  await act(() => stale.resolve());
  expect(readLeaderDirectorySnapshot().pinnedThreadIds.has(threadId)).toBe(true);
  expect(row(threadId)).toBeNull();
  expect(row("ordinary")).not.toBeNull();
  expect(row(historyId)).not.toBeNull();
  expect(row(threadId, "remote")).not.toBeNull();
  expect(screen.getByTestId("leader-row-leader-eng").query()).not.toBeNull();
});

it("renders reachable Create Chief Navigator entry in LeaderSidebarSlot when leaders list is empty", async () => {
  stubDesktopBridge();
  await page.viewport(1280, 900);

  const primaryCreateBodies: Array<Record<string, unknown>> = [];
  const openedThreads: Array<{ envId: string; threadId: string }> = [];

  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/api/xtwork/im/leaders/primary") && init?.method === "POST") {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        primaryCreateBodies.push(body);
        return jsonResponse({
          primaryLeaderId: "leader-default",
          leader: makeLeaderListItem("leader-default", String(body.name), "xtwork-leader-default-empty-1").leader,
          threadId: "xtwork-leader-default-empty-1",
        });
      }
      if (url.endsWith("/api/xtwork/im/leaders/primary")) {
        return jsonResponse({
          primaryLeaderId: null,
          leader: null,
          onboardingRequired: true,
        });
      }
      if (url.endsWith("/api/xtwork/im/leaders")) {
        return jsonResponse({
          leaders: primaryCreateBodies.length > 0
            ? [makeLeaderListItem("leader-default", String(primaryCreateBodies[0]!.name), "xtwork-leader-default-empty-1")]
            : [],
        });
      }
      if (url.endsWith("/api/xtwork/im/tasks")) {
        return jsonResponse({ tasks: [] });
      }
      return jsonResponse({});
    }),
  );

  await using _screen = await render(
    <LeaderSidebarSlot
      onOpenThread={(envId, threadId) => {
        openedThreads.push({ envId, threadId });
      }}
    />,
    { router: "/" },
  );

  await expect.element(page.getByTestId("leader-sidebar-slot")).toBeVisible();
  await expect.element(page.getByTestId("leader-create-chief-empty")).toBeVisible();
  await expect.element(page.getByTestId("leader-create-chief-empty")).toHaveTextContent("创建总主管");

  await page.getByTestId("leader-create-chief-empty").click();
  await expect.element(page.getByTestId("leader-create-form")).toBeVisible();
  await page.getByTestId("leader-create-name").fill("首位总主管");
  await page.getByTestId("leader-create-form").element().querySelector('button[type="submit"]')?.dispatchEvent(
    new MouseEvent("click", { bubbles: true, cancelable: true }),
  );

  await vi.waitFor(() => {
    expect(primaryCreateBodies).toHaveLength(1);
    expect(openedThreads).toEqual([
      { envId: "local", threadId: "xtwork-leader-default-empty-1" },
    ]);
  });
  expect(typeof primaryCreateBodies[0]?.clientRequestId).toBe("string");
  expect(primaryCreateBodies[0]?.name).toBe("首位总主管");
});

it("keeps active reply-quote B intact when earlier in-flight reply-quote A settles with success or error in browser", async () => {
  stubDesktopBridge();
  await page.viewport(1280, 900);
  const envId = EnvironmentId.make("local");
  const resolvers: Array<(res: Response) => void> = [];
  const requests: Array<{ taskId: string; text: string }> = [];

  vi.stubGlobal(
    "fetch",
    vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/navigator-cards/events")) {
        return Promise.resolve(
          new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(
                  new TextEncoder().encode(`event: snapshot\ndata: ${JSON.stringify({ tasks: [] })}\n\n`),
                );
              },
            }),
            { status: 200, headers: { "Content-Type": "text/event-stream" } },
          ),
        );
      }
      if (url.includes("/continue")) {
        const body = JSON.parse(String(init?.body)) as { text: string };
        const match = url.match(/\/tasks\/([^/]+)\/continue$/);
        requests.push({ taskId: match?.[1] ?? "", text: body.text });
        return new Promise<Response>((resolve) => {
          resolvers.push(resolve);
        });
      }
      return Promise.resolve(jsonResponse({}));
    }),
  );

  await using _screen = await render(
    <ToastProvider position="bottom-right" timeout={0}>
      <LeaderWorkCardsProvider environmentId={envId} threadId="thr-race" enabled>
        <LeaderReplyQuoteBar environmentId={envId} activeThreadId="thr-race" />
      </LeaderWorkCardsProvider>
    </ToastProvider>,
    { router: "/" },
  );

  setReplyQuote({
    environmentId: envId,
    originThreadId: "thr-race",
    taskId: "task-a",
    threadId: "thr-wa",
    title: "任务 A",
    assigneeName: "研发",
  });
  await expect.element(page.getByTestId("leader-reply-quote-label")).toHaveTextContent(
    "回复「任务 A」 · 研发",
  );

  const inFlightA = interceptWorkCardReplyQuoteSend({
    prompt: "发给 A",
    activeThreadId: "thr-race",
    environmentId: envId,
    primaryEnvironmentId: envId,
    hasAttachments: false,
    isServerThread: true,
    isEn: false,
  });
  await vi.waitFor(() => {
    expect(requests).toHaveLength(1);
  });

  setReplyQuote({
    environmentId: envId,
    originThreadId: "thr-race",
    taskId: "task-b",
    threadId: "thr-wb",
    title: "任务 B",
    assigneeName: "设计",
  });
  await expect.element(page.getByTestId("leader-reply-quote-label")).toHaveTextContent(
    "回复「任务 B」 · 设计",
  );

  resolvers[0]!(jsonResponse({ error: "A 失败" }, 500));
  await inFlightA;

  await expect.element(page.getByTestId("leader-reply-quote-label")).toHaveTextContent(
    "回复「任务 B」 · 设计",
  );
  expect(getReplyQuoteError(envId, "thr-race")).toBeNull();
  expect(page.getByTestId("leader-reply-quote-error").query()).toBeNull();
});

it("preserves identical-text draft and cursor on quote B when in-flight quote A settles on the same thread", async () => {
  stubDesktopBridge();
  const previousSettings = getClientSettings();
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS });

  const envId = EnvironmentId.make("local");
  const originThreadId = ThreadId.make("thr-same-quote-switch");
  const draftTarget = scopeThreadRef(envId, originThreadId);
  const routeKey = scopedThreadKey(draftTarget);
  const shell = makeThreadFixture({
    environmentId: envId,
    id: originThreadId,
    projectId: ProjectId.make("proj-web"),
    title: "总主管对话",
  });

  let resolveContinueA!: (res: Response) => void;
  let fetchCalledA!: () => void;
  const fetchStartedA = new Promise<void>((resolve) => {
    fetchCalledA = resolve;
  });
  const sentTasks: string[] = [];

  vi.stubGlobal(
    "fetch",
    vi.fn((input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const match = url.match(/\/tasks\/([^/]+)\/continue$/);
      sentTasks.push(match?.[1] ?? "");
      fetchCalledA();
      return new Promise<Response>((resolve) => {
        resolveContinueA = resolve;
      });
    }),
  );

  useComposerDraftStore.getState().setPrompt(draftTarget, "继续");
  setReplyQuote({
    environmentId: envId,
    originThreadId,
    taskId: "task-a",
    threadId: "thr-work-a",
    title: "任务 A",
    assigneeName: "研发",
  });

  const promptRef = { current: "继续" };
  const currentRouteThreadKeyRef = { current: routeKey as string | null };
  const resetCursorSpy = vi.fn();
  let triggerSend!: () => Promise<void>;

  function SameTextQuoteSwitchHarness() {
    const composerImagesRef = useRef([]);
    const composerFilesRef = useRef([]);
    const composerTerminalContextsRef = useRef([]);
    const feedbackUploadsInFlightRef = useRef(new Set<string>());
    const composerRef = useRef({
      getSendContext: () => ({
        answeringPendingUserInput: false,
        shownPendingApprovalIds: [],
        prompt: promptRef.current,
        images: [],
        files: [],
        terminalContexts: [],
        previewAnnotations: [],
        reviewComments: [],
        threadContexts: [],
        environmentContexts: [],
        selectedPromptEffort: null,
        selectedModelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5.4",
        },
        multipleModelSelections: null,
        providerAvailable: true,
        selectedProvider: "codex",
        selectedModel: "gpt-5.4",
        selectedProviderModels: [],
      }),
      hasPendingAttachments: () => false,
      validateProviderInput: () => true,
      resetCursorState: resetCursorSpy,
    } as never);

    const { onSend } = useComposerSend({
      environmentId: envId,
      routeThreadKey: routeKey,
      currentRouteThreadKeyRef,
      draftId: null,
      draftThread: null,
      activeThread: shell,
      activeThreadKey: routeKey,
      activeThreadBranch: null,
      activeProject: null,
      activeProjectIsScratch: false,
      activeProjectDefaultModelSelection: null,
      activeMessageCount: 1,
      isServerThread: true,
      isLocalDraftThread: false,
      isGitRepo: false,
      phase: "idle" as never,
      runtimeMode: "approval-required",
      sendEnvMode: "local",
      startFromOrigin: false,
      localCheckoutBranchMismatch: null,
      logicalProjectEnvironments: [] as never,
      providerInstanceEntries: [],
      composerRef,
      composerDraftTarget: draftTarget,
      promptRef,
      composerImagesRef,
      composerFilesRef,
      composerTerminalContextsRef,
      feedbackUploadsInFlightRef,
      queuedRunEdit: {
        editingRunId: null,
        isEditing: false,
        isSaving: false,
        draftTarget: null,
        editingAttachments: null,
        beginEdit: vi.fn(),
        cancelEdit: vi.fn(),
        removeEditingAttachment: vi.fn(),
        saveEdit: vi.fn(),
      } as never,
      isRevertingCheckpoint: false,
      threadDetailLoading: false,
      activeEnvironmentUnavailable: false,
      isSendBusy: false,
      sendQueuesBehindSetup: false,
      isDraftHeroState: false,
      panelAnimationsActive: false,
      panelAnimationDurationMs: 0,
      keepFullHistory: false,
      freshSessionAvailable: false,
      resumeCompactionTokens: null,
      usageLimitsKey: null,
      usageLimitsOffered: false,
      openUsageLimits: () => false,
      clearUsageLimitsFor: () => {},
      needsLoadBalancing: false,
      loadBalancing: { pending: null } as never,
      refreshBeforeSend: () => null,
      readPendingEnvironmentChange: () => null,
      pendingApprovals: [],
      respondingRequestIds: [],
      activePendingUserInput: null,
      onAdvanceActivePendingUserInput: vi.fn(),
      onRespondToApproval: async () => AsyncResult.success({ sequence: 1 }),
      beginLocalDispatch: vi.fn(),
      resetLocalDispatch: vi.fn(),
      beginWorktreeSetup: vi.fn(),
      captureDraftHeroComposerRect: vi.fn(),
      setDockedDraftHeroThreadKey: vi.fn(),
      setSetupQueueSendThreadKey: vi.fn(),
      setOptimisticUserMessages: vi.fn(),
      optimisticBlobPreviews: { track: vi.fn(), release: vi.fn() },
      setFeedbackSubmissionsByThreadKey: vi.fn(),
      setThreadError: vi.fn(),
      setKeepFullHistory: vi.fn(),
      anchorNewTurn: vi.fn(),
      acknowledgeActiveThreadWoke: vi.fn(),
      sideChatDisabledReason: null,
      handleNewThreadInActiveProject: vi.fn(),
      persistThreadSettingsForNextTurn: async () => AsyncResult.success(undefined),
      linkCheckoutPullRequest: vi.fn(),
    });

    triggerSend = () => onSend();
    return <div data-testid="same-text-quote-harness">READY</div>;
  }

  await using _screen = await render(
    <ToastProvider position="bottom-right" timeout={0}>
      <SameTextQuoteSwitchHarness />
    </ToastProvider>,
    { router: "/" },
  );

  const sendPromiseA = triggerSend();
  await fetchStartedA;

  setReplyQuote({
    environmentId: envId,
    originThreadId,
    taskId: "task-b",
    threadId: "thr-work-b",
    title: "任务 B",
    assigneeName: "设计",
  });
  promptRef.current = "继续";
  useComposerDraftStore.getState().setPrompt(draftTarget, "继续");

  await triggerSend();
  expect(sentTasks).toEqual(["task-a"]);

  resolveContinueA(
    jsonResponse({
      continuation: {
        taskId: "task-a",
        threadId: "thr-work-a",
        runId: "run-a",
        delivery: "started",
      },
    }),
  );
  await sendPromiseA;

  expect(getActiveReplyQuote(envId, originThreadId)?.taskId).toBe("task-b");
  expect(promptRef.current).toBe("继续");
  expect(useComposerDraftStore.getState().getComposerDraft(draftTarget)?.prompt).toBe("继续");
  expect(resetCursorSpy).toHaveBeenCalledTimes(0);

  __setClientSettingsForTests(previousSettings);
});

it("blocks LeaderSupervisoryBar on remote environments even when pinnedThreadId collides with a local Navigator", async () => {
  stubDesktopBridge();
  await page.viewport(1280, 900);

  const localEnv = EnvironmentId.make("local");
  const remoteEnv = EnvironmentId.make("remote-ssh");
  const collidingPinnedThreadId = "xtwork-leader-leader-default-colliding";
  testEnvState.primaryEnvironmentId = localEnv;

  const leaderItem = makeLeaderListItem("leader-default", "总主管", collidingPinnedThreadId, "proj-web");
  setLeaderDirectorySnapshot([leaderItem]);
  setPrimaryLeaderState({ primaryLeaderId: "leader-default", onboardingRequired: false });

  const fetchSpy = vi.fn(async () => jsonResponse({ leaders: [leaderItem] }));
  vi.stubGlobal("fetch", fetchSpy);

  await using _screen = await render(
    <ToastProvider position="bottom-right" timeout={0}>
      <LeaderSupervisoryBar
        threadId={collidingPinnedThreadId}
        environmentId={remoteEnv}
        renderHeader={(header) => <header data-testid="remote-sup-header">{header}</header>}
        fallbackHeader={<span data-testid="remote-sup-fallback">Remote Thread Header</span>}
      />
      <LeaderThreadCards threadId={collidingPinnedThreadId} environmentId={remoteEnv} />
      <LeaderComposerBanner
        prompt="记住：远端不应写入本机记忆"
        activeThreadId={collidingPinnedThreadId}
        environmentId={remoteEnv}
      />
    </ToastProvider>,
    { router: "/" },
  );

  await expect.element(page.getByTestId("remote-sup-fallback")).toBeVisible();
  window.dispatchEvent(
    new CustomEvent("xtwork:open-navigator-config", { detail: { leaderId: "leader-default" } }),
  );
  const remoteIntercept = await interceptLeaderComposerSend({
    prompt: "记住：远端不应写入本机记忆",
    activeThreadId: collidingPinnedThreadId,
    environmentId: remoteEnv,
    primaryEnvironmentId: localEnv,
    isServerThread: true,
    isEn: false,
  });
  await new Promise((resolve) => setTimeout(resolve, 40));

  expect(remoteIntercept).toEqual({ handled: false });
  expect(countLeaderApiCalls(fetchSpy)).toBe(0);
  expect(page.getByTestId("leader-supervisory-bar").query()).toBeNull();
  expect(page.getByTestId("leader-config-panel").query()).toBeNull();
  expect(page.getByTestId("leader-thread-cards").query()).toBeNull();
  expect(page.getByTestId("leader-remember-banner").query()).toBeNull();
});

it("replays POST /leaders/primary and PATCH on sidebar retry after partial 503 even when background poll populates leaders", async () => {
  stubDesktopBridge();
  await page.viewport(1280, 900);

  let postPrimaryAttempts = 0;
  let postRegularAttempts = 0;
  const primaryPostBodies: Array<Record<string, unknown>> = [];
  const patchCalls: Array<{ url: string; body: Record<string, unknown> }> = [];
  let storedLeader: LeaderListItem["leader"] | null = null;
  const openedThreads: Array<{ envId: string; threadId: string }> = [];

  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/api/xtwork/im/leaders/primary") && init?.method === "POST") {
        postPrimaryAttempts += 1;
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        primaryPostBodies.push(body);
        if (postPrimaryAttempts === 1) {
          storedLeader = {
            ...makeLeaderListItem(
              "leader-default",
              String(body.name),
              "xtwork-leader-default-retry-1",
              (body.defaultProjectId as string | null) ?? null,
            ).leader,
            ...(typeof body.avatar === "string" ? { avatar: body.avatar } : {}),
          };
          return jsonResponse({ error: "线程初始化超时，请重试。" }, 503);
        }
        return jsonResponse({
          primaryLeaderId: "leader-default",
          leader: storedLeader,
          threadId: "xtwork-leader-default-retry-1",
        });
      }
      if (url.endsWith("/api/xtwork/im/leaders") && init?.method === "POST") {
        postRegularAttempts += 1;
        return jsonResponse({ leader: { id: "leader-duplicate" } });
      }
      if (url.endsWith("/api/xtwork/im/leaders/leader-default") && init?.method === "PATCH") {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        patchCalls.push({ url, body });
        storedLeader = {
          ...storedLeader!,
          ...(typeof body.name === "string" ? { name: body.name } : {}),
          ...("defaultProjectId" in body
            ? { defaultProjectId: (body.defaultProjectId as string | null) ?? null }
            : {}),
        };
        return jsonResponse({ leader: storedLeader });
      }
      if (url.endsWith("/api/xtwork/im/leaders/primary")) {
        return jsonResponse({
          primaryLeaderId: storedLeader ? storedLeader.id : null,
          leader: storedLeader,
          onboardingRequired: storedLeader === null,
        });
      }
      if (url.endsWith("/api/xtwork/im/leaders")) {
        return jsonResponse({
          leaders: storedLeader
            ? [
                {
                  leader: storedLeader,
                  bindings: [],
                  connections: [],
                  needsYouCount: 0,
                  runningCount: 0,
                  pendingApprovalCount: 0,
                  pausedPendingCount: 0,
                },
              ]
            : [],
        });
      }
      if (url.endsWith("/api/xtwork/im/tasks")) {
        return jsonResponse({ tasks: [] });
      }
      return jsonResponse({});
    }),
  );

  await using _screen = await render(
    <LeaderSidebarSlot
      onOpenThread={(envId, threadId) => {
        openedThreads.push({ envId, threadId });
      }}
    />,
    { router: "/" },
  );

  await expect.element(page.getByTestId("leader-create-chief-empty")).toBeVisible();
  await page.getByTestId("leader-create-chief-empty").click();
  await expect.element(page.getByTestId("leader-create-form")).toBeVisible();

  await page.getByTestId("leader-create-name").fill("初版总主管");
  await page.getByTestId("leader-create-form").element().querySelector('button[type="submit"]')?.dispatchEvent(
    new MouseEvent("click", { bubbles: true, cancelable: true }),
  );
  await expect.element(page.getByRole("alert")).toBeVisible();
  expect(page.getByRole("alert").element().textContent ?? "").toContain("线程初始化超时");

  window.dispatchEvent(new Event("xtwork:leaders-changed"));
  await expect.element(page.getByTestId("leader-row-leader-default")).toBeVisible();
  await expect.element(page.getByTestId("leader-create-form")).toBeVisible();

  await page.getByTestId("leader-create-name").fill("改名后的总主管");
  await page.getByTestId("leader-create-default-project").selectOptions("proj-web");
  await page.getByTestId("leader-create-form").element().querySelector('button[type="submit"]')?.dispatchEvent(
    new MouseEvent("click", { bubbles: true, cancelable: true }),
  );

  await vi.waitFor(() => {
    expect(postPrimaryAttempts).toBe(2);
    expect(openedThreads).toEqual([
      { envId: "local", threadId: "xtwork-leader-default-retry-1" },
    ]);
  });
  expect(postRegularAttempts).toBe(0);
  expect(primaryPostBodies[1]?.clientRequestId).toBe(primaryPostBodies[0]?.clientRequestId);
  expect(patchCalls).toHaveLength(1);
  expect(patchCalls[0]?.body).toEqual({
    name: "改名后的总主管",
    defaultProjectId: "proj-web",
  });
});

it("keeps Promote to Navigator hidden for >100th xtwork-work- thread and keeps 4th local dispatched thread collapsed when a colliding remote thread is active", async () => {
  stubDesktopBridge();
  await page.viewport(1280, 900);
  const previousSettings = getClientSettings();
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, boringSidebarEnabled: true });

  const localEnv = EnvironmentId.make("local");
  const remoteEnv = EnvironmentId.make("remote-ssh");
  const projId = ProjectId.make("proj-web");
  testEnvState.primaryEnvironmentId = localEnv;

  const overflowWorkThread = makeThreadFixture({
    environmentId: localEnv,
    id: ThreadId.make("xtwork-work-0123456789abcdef0101"),
    projectId: projId,
    title: "Overflow 101 Work Thread",
    updatedAt: "2026-01-01T00:08:00.000Z",
  });
  const localDispatched = [1, 2, 3, 4].map((idx) =>
    makeThreadFixture({
      environmentId: localEnv,
      id: ThreadId.make(`thr-collide-${idx}`),
      projectId: projId,
      title: `Local Dispatched ${idx}`,
      updatedAt: `2026-01-01T00:0${6 - idx}:00.000Z`,
    }),
  );
  const collidingRemoteThread = makeThreadFixture({
    environmentId: remoteEnv,
    id: ThreadId.make("thr-collide-4"),
    projectId: ProjectId.make("proj-remote"),
    title: "Remote Colliding Active Thread",
    updatedAt: "2026-01-01T00:07:00.000Z",
  });

  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/api/xtwork/im/leaders")) {
        return jsonResponse({ leaders: [] });
      }
      if (url.endsWith("/api/xtwork/im/leaders/primary")) {
        return jsonResponse({ primaryLeaderId: "leader-chief", leader: null, onboardingRequired: false });
      }
      if (url.endsWith("/api/xtwork/im/tasks")) {
        return jsonResponse({ tasks: [] });
      }
      return jsonResponse({});
    }),
  );

  for (let idx = 1; idx <= 4; idx += 1) {
    upsertWorkThreadMeta({
      taskId: `wt-collide-${idx}`,
      threadId: `thr-collide-${idx}`,
      title: `Local Dispatched ${idx}`,
      assigneeLeaderId: "leader-design",
      assigneeName: "设计领航员",
      originLeaderId: "leader-chief",
      originThreadId: "xtwork-leader-chief-1",
      projectId: projId,
      status: "in_progress",
      workspaceMode: "write",
      waitingReason: null,
      outcomeKind: null,
      revision: 1,
    });
  }
  setWorkTasksLoaded(true);

  testEnvState.threads = [overflowWorkThread, ...localDispatched, collidingRemoteThread];
  testEnvState.routeThreadRef = {
    environmentId: remoteEnv,
    threadId: ThreadId.make("thr-collide-4"),
  };

  function OverflowHeaderHarness() {
    const overflowMenu = useThreadActionMenu({
      threadRef: scopeThreadRef(localEnv, overflowWorkThread.id),
      projectCwd: "/projects/web",
      onStartRename: () => {},
      canShareWithGuest: false,
    });
    return (
      <button
        type="button"
        data-testid="open-header-overflow-work"
        onClick={() => overflowMenu.openMenu({ x: 10, y: 10 })}
      >
        Header Overflow
      </button>
    );
  }

  await using screen = await render(
    <TooltipProvider>
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
        <OverflowHeaderHarness />
      </SidebarProvider>
    </TooltipProvider>,
    { router: "/" },
  );

  await expect.element(screen.getByText("Overflow 101 Work Thread").first()).toBeVisible();
  await expect.element(screen.getByText("Local Dispatched 3").first()).toBeVisible();
  expect(screen.getByText("Local Dispatched 4").query()).toBeNull();
  const toggleEl = document.querySelector(
    '[data-testid^="sidebar-dispatched-toggle-"]',
  ) as HTMLButtonElement | null;
  expect(toggleEl).not.toBeNull();
  expect(toggleEl?.textContent ?? "").toContain("+1");

  screen
    .getByText("Overflow 101 Work Thread")
    .first()
    .element()
    .dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 10, clientY: 10 }));
  await vi.waitFor(() => {
    expect(testEnvState.contextMenuShow).toHaveBeenCalledTimes(1);
  });
  const sidebarOverflowItems = testEnvState.contextMenuShow.mock.calls[0]?.[0] ?? [];
  expect(
    sidebarOverflowItems.some((item) => (item.id as ThreadActionMenuId) === "turn-into-navigator"),
  ).toBe(false);

  await page.getByTestId("open-header-overflow-work").click();
  await vi.waitFor(() => {
    expect(testEnvState.contextMenuShow).toHaveBeenCalledTimes(2);
  });
  const headerOverflowItems = testEnvState.contextMenuShow.mock.calls[1]?.[0] ?? [];
  expect(
    headerOverflowItems.some((item) => (item.id as ThreadActionMenuId) === "turn-into-navigator"),
  ).toBe(false);

  __setClientSettingsForTests(previousSettings);
});

it("renders Spatial Tile states, collapses >3 cards with attention summary, survives break-ui at 320px/720px and rapid SSE transitions, and blocks remote @ mentions", async () => {
  stubDesktopBridge();
  await page.viewport(1280, 900);

  const localEnv = EnvironmentId.make("local");
  const remoteEnv = EnvironmentId.make("remote-ssh");
  const originThreadId = "xtwork-leader-spatial-tile-1";
  testEnvState.primaryEnvironmentId = localEnv;

  const batchCards: WorkCard[] = [
    makeCard({
      taskId: "st-run",
      threadId: "xtwork-work-st-run",
      originMessageId: "msg-batch",
      title: "重构多租户 OAuth2.1 PKCE 登录页与错误态交互（兼容旧版移动端 WebView）",
      assigneeName: "Jo",
      projectId: "proj-web",
      projectTitle: "enterprise-multi-region-identity-gateway-v2-production",
      status: "in_progress",
      resultSummary:
        "正在核对回调地址 https://enterprise-multi-region-identity-gateway.example.com/oauth2/pkce/callback?state=very-long-opaque-token-1234567890",
      revision: 1,
    }),
    makeCard({
      taskId: "st-approval",
      threadId: "xtwork-work-st-approval",
      originMessageId: "msg-batch",
      title: "数据库迁移脚本审批",
      assigneeName: "阿哲",
      projectId: "proj-web",
      projectTitle: "官网项目",
      status: "in_progress",
      waitingReason: "approval",
      blockedReason: "准备执行 ALTER TABLE 迁移，请在工作线程中确认审批。",
      revision: 1,
    }),
    makeCard({
      taskId: "st-done",
      threadId: "xtwork-work-st-done",
      originMessageId: "msg-batch",
      title: "整理发版说明草稿",
      assigneeName: "阿木",
      projectId: null,
      projectTitle: "",
      isNoProject: true,
      status: "done",
      outcomeKind: "completed",
      resultSummary: "已归档 18 张历史日志分表并释放 4.2 GB 空间",
      reportState: "delivered",
      deliverables: [
        {
          title: "",
          path: "apps/server/src/orchestration-v2/auth/oauth2-pkce-callback-validator-v12.test.ts",
        },
      ],
      revision: 1,
    }),
    makeCard({
      taskId: "st-fail",
      threadId: "xtwork-work-st-fail",
      originMessageId: "msg-batch",
      title: "支付回调幂等测试",
      assigneeName: "阿哲",
      projectId: "proj-web",
      projectTitle: "官网项目",
      status: "blocked",
      outcomeKind: "failed",
      blockedReason: "沙箱 Webhook 验签超时，需重新触发测试",
      revision: 1,
    }),
    makeCard({
      taskId: "st-needs",
      threadId: "xtwork-work-st-needs",
      originMessageId: "msg-batch",
      title: "OAuth 回调回退策略确认",
      assigneeName: "小美",
      projectId: "proj-web",
      projectTitle: "官网项目",
      status: "blocked",
      outcomeKind: "needs_user",
      blockedReason: "回调丢失 state 时，直接回退登录页还是提示重新授权？",
      revision: 1,
    }),
  ];

  const fetchSpy = vi.fn(async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.endsWith("/navigator-cards/events")) {
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              new TextEncoder().encode(`event: snapshot\ndata: ${JSON.stringify({ tasks: batchCards })}\n\n`),
            );
          },
        }),
        { status: 200, headers: { "Content-Type": "text/event-stream" } },
      );
    }
    return jsonResponse({ leaders: [], tasks: [] });
  });
  vi.stubGlobal("fetch", fetchSpy);

  function SpatialHarness({ widthPx }: { readonly widthPx: number }) {
    return (
      <div style={{ width: `${widthPx}px` }} data-testid="spatial-width-box">
        <LeaderWorkCardsProvider environmentId={localEnv} threadId={originThreadId} enabled>
          <LeaderInlineWorkCards messageId="msg-batch" />
          <LeaderReplyQuoteBar environmentId={localEnv} activeThreadId={originThreadId} />
        </LeaderWorkCardsProvider>
      </div>
    );
  }

  for (const widthPx of [720, 575, 480, 461, 320] as const) {
    await using screen = await render(<SpatialHarness widthPx={widthPx} />, { router: "/" });

    await expect.element(page.getByTestId("leader-work-card-st-run")).toBeVisible();
    await expect.element(page.getByTestId("leader-work-card-st-approval")).toBeVisible();
    await expect.element(page.getByTestId("leader-work-card-st-done")).toBeVisible();

    const approvalOpen = page.getByTestId("work-card-open-st-approval");
    await expect.element(approvalOpen).toHaveTextContent("前往审批");
    await expect.element(page.getByTestId("work-card-decision-st-approval")).toBeVisible();

    const doneCardEl = page.getByTestId("leader-work-card-st-done").element();
    expect(doneCardEl.getAttribute("data-done-compact")).toBe("true");
    const doneTitleRect = page.getByTestId("work-card-title-st-done").element().getBoundingClientRect();
    const doneSummaryRect = page.getByTestId("work-card-summary-st-done").element().getBoundingClientRect();
    expect(doneTitleRect.width).toBeGreaterThanOrEqual(60);
    expect(doneSummaryRect.width).toBeGreaterThanOrEqual(80);
    const doneDeliverables = page.getByTestId("work-card-deliverables-st-done").element();
    expect(doneDeliverables.textContent ?? "").toContain("…");
    expect(doneDeliverables.textContent ?? "").toContain(".test.ts");

    const toggle = page.getByTestId("leader-work-cards-batch-toggle-msg-batch");
    await expect.element(toggle).toBeVisible();
    expect(toggle.element().getAttribute("aria-expanded")).toBe("false");
    expect(toggle.element().textContent ?? "").toContain("展开其余 2 项派发任务");
    expect(toggle.element().textContent ?? "").toContain("2 项需处理");

    await toggle.click();
    expect(toggle.element().getAttribute("aria-expanded")).toBe("true");
    await expect.element(page.getByTestId("work-card-decision-st-needs")).toBeVisible();

    for (const cardId of ["st-run", "st-approval", "st-done", "st-fail", "st-needs"]) {
      const cardEl = page.getByTestId(`leader-work-card-${cardId}`).element() as HTMLElement;
      expect(cardEl.scrollWidth).toBeLessThanOrEqual(cardEl.clientWidth + 1);
      const titleRect = page.getByTestId(`work-card-title-${cardId}`).element().getBoundingClientRect();
      expect(titleRect.width).toBeGreaterThanOrEqual(50);
      const medallion = cardEl.querySelector(".xtwork-spatial-medallion") as HTMLElement | null;
      expect(medallion).not.toBeNull();
      const mRect = medallion!.getBoundingClientRect();
      expect(Math.round(mRect.width)).toBe(26);
      expect(Math.round(mRect.height)).toBe(26);
      const cardRect = cardEl.getBoundingClientRect();
      const buttons = Array.from(cardEl.querySelectorAll("button"));
      for (const btn of buttons) {
        const bRect = btn.getBoundingClientRect();
        if (bRect.width === 0) continue;
        expect(bRect.right).toBeLessThanOrEqual(cardRect.right + 1);
      }
    }

    await toggle.click();
    expect(toggle.element().getAttribute("aria-expanded")).toBe("false");
    expect(screen.getByTestId("leader-inline-work-cards-msg-batch").element().getAttribute("data-variant")).toBe(
      "spatial-tile",
    );

    if (widthPx === 720) {
      await act(() => {
        setReplyQuote({
          environmentId: localEnv,
          originThreadId,
          taskId: "st-needs",
          threadId: "xtwork-work-st-needs",
          title: "OAuth 回调回退策略确认",
          assigneeName: "小美",
        });
      });
      expect(toggle.element().getAttribute("aria-expanded")).toBe("true");
      await toggle.click();
      expect(toggle.element().getAttribute("aria-expanded")).toBe("false");
      await act(() => {
        clearReplyQuote(localEnv, originThreadId);
      });
    }
  }

  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, language: "en" });
  const enDoneOrigin = "xtwork-leader-spatial-en-461";
  const enDoneCards: WorkCard[] = [
    makeCard({
      taskId: "st-en-done-noproject",
      threadId: "xtwork-work-st-en-done-noproject",
      originMessageId: "msg-en",
      title: "Draft quarterly migration checklist",
      assigneeName: "Alex",
      projectId: null,
      projectTitle: "",
      isNoProject: true,
      workspaceMode: "read",
      status: "done",
      outcomeKind: "completed",
      resultSummary: "Verified 18 shards and compacted 4.2 GB of cold audit logs",
      reportState: "delivered",
      revision: 1,
    }),
    makeCard({
      taskId: "st-en-done-longproj",
      threadId: "xtwork-work-st-en-done-longproj",
      originMessageId: "msg-en",
      title: "Audit multi-region OAuth2 callback validation",
      assigneeName: "Alex",
      projectId: "proj-web",
      projectTitle: "enterprise-multi-region-identity-gateway-v2-production-service",
      isNoProject: false,
      workspaceMode: "read",
      status: "done",
      outcomeKind: "completed",
      resultSummary: "All 32 PKCE state validation specs passed without regression",
      reportState: "delivered",
      revision: 1,
    }),
  ];

  for (const widthPx of [461, 520, 575] as const) {
    await using _enScreen = await render(
      <div style={{ width: `${widthPx}px` }}>
        <LeaderWorkCardsProvider environmentId={localEnv} threadId={enDoneOrigin} enabled>
          <LeaderInlineWorkCards messageId="msg-en" />
        </LeaderWorkCardsProvider>
      </div>,
      { router: "/" },
    );
    await act(() => {
      applyWorkCardSseEvent(localEnv, enDoneOrigin, { type: "snapshot", tasks: enDoneCards });
    });
    for (const cardId of ["st-en-done-noproject", "st-en-done-longproj"]) {
      const cardEl = page.getByTestId(`leader-work-card-${cardId}`).element() as HTMLElement;
      expect(cardEl.scrollWidth).toBeLessThanOrEqual(cardEl.clientWidth + 1);
      expect(
        page.getByTestId(`work-card-title-${cardId}`).element().getBoundingClientRect().width,
      ).toBeGreaterThanOrEqual(80);
      expect(
        page.getByTestId(`work-card-summary-${cardId}`).element().getBoundingClientRect().width,
      ).toBeGreaterThanOrEqual(100);
    }
  }
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, language: "zh" });

  await using _transitionScreen = await render(<SpatialHarness widthPx={640} />, { router: "/" });
  await expect.element(page.getByTestId("leader-work-card-st-run")).toBeVisible();
  const animCardEl = page.getByTestId("leader-work-card-st-run").element() as HTMLElement;
  const decisionCollapseEl = animCardEl.querySelector(
    '[data-collapse-slot="decision"]',
  ) as HTMLElement | null;
  const bodyCollapseEl = animCardEl.querySelector(
    '[data-collapse-slot="body"]',
  ) as HTMLElement | null;
  expect(decisionCollapseEl?.getAttribute("data-open")).toBe("false");
  expect(bodyCollapseEl?.getAttribute("data-open")).toBe("true");
  expect(decisionCollapseEl?.getBoundingClientRect().height).toBe(0);

  await act(() => {
    applyWorkCardSseEvent(localEnv, originThreadId, {
      type: "upsert",
      task: makeCard({
        taskId: "st-run",
        threadId: "xtwork-work-st-run",
        originMessageId: "msg-batch",
        status: "blocked",
        outcomeKind: "needs_user",
        blockedReason: "请确认是否保留旧版 OAuth 回调兼容路由，确认后再提交迁移脚本。",
        revision: 2,
      }),
    });
  });
  expect(decisionCollapseEl?.getAttribute("data-open")).toBe("true");
  const decisionTransitions = decisionCollapseEl!
    .getAnimations()
    .filter(
      (anim): anim is CSSTransition =>
        "transitionProperty" in anim && anim.transitionProperty === "grid-template-rows",
    );
  expect(decisionTransitions.length).toBeGreaterThan(0);
  await new Promise((resolve) => setTimeout(resolve, 260));
  const settledDecisionHeight = decisionCollapseEl!.getBoundingClientRect().height;
  expect(settledDecisionHeight).toBeGreaterThan(36);

  const preDoneBodyHeight = bodyCollapseEl!.getBoundingClientRect().height;
  expect(preDoneBodyHeight).toBeGreaterThan(60);

  await act(() => {
    applyWorkCardSseEvent(localEnv, originThreadId, {
      type: "upsert",
      task: makeCard({
        taskId: "st-run",
        threadId: "xtwork-work-st-run",
        originMessageId: "msg-batch",
        status: "done",
        outcomeKind: "completed",
        resultSummary: "兼容路由已保留并完成全量回归测试",
        revision: 3,
      }),
    });
  });
  expect(bodyCollapseEl?.getAttribute("data-open")).toBe("false");
  expect(bodyCollapseEl?.hasAttribute("inert")).toBe(true);
  expect(animCardEl.querySelectorAll('[data-testid="work-card-open-st-run"]')).toHaveLength(1);
  expect(animCardEl.querySelectorAll('[data-testid="work-card-reply-st-run"]')).toHaveLength(1);
  expect(animCardEl.querySelectorAll('[data-testid="work-card-summary-st-run"]')).toHaveLength(1);
  const bodyTransitions = bodyCollapseEl!
    .getAnimations()
    .filter(
      (anim): anim is CSSTransition =>
        "transitionProperty" in anim && anim.transitionProperty === "grid-template-rows",
    );
  expect(bodyTransitions.length).toBeGreaterThan(0);
  expect(bodyCollapseEl!.querySelector(".xtwork-spatial-footer")).not.toBeNull();

  await new Promise((resolve) => setTimeout(resolve, 280));
  expect(bodyCollapseEl!.getBoundingClientRect().height).toBeLessThanOrEqual(1);
  expect(bodyCollapseEl!.querySelector(".xtwork-spatial-footer")).toBeNull();

  await act(() => {
    applyWorkCardSseEvent(localEnv, originThreadId, {
      type: "upsert",
      task: makeCard({
        taskId: "st-run",
        threadId: "xtwork-work-st-run",
        originMessageId: "msg-batch",
        status: "in_progress",
        outcomeKind: null,
        resultSummary: "重新返工进行中",
        revision: 4,
      }),
    });
  });

  const runEl = page.getByTestId("leader-work-card-st-run").element();
  expect(runEl.getAttribute("data-tone")).toBe("active");
  expect(runEl.getAttribute("data-done-compact")).toBe("false");
  expect(runEl.querySelectorAll('[data-testid="work-card-summary-st-run"]')).toHaveLength(1);
  expect(page.getByTestId("work-card-summary-st-run").element().textContent).toBe("重新返工进行中");

  const sampleCardSpan = async (
    firstEl: HTMLElement,
    nextEl: HTMLElement,
    durationMs: number,
  ): Promise<number[]> => {
    const samples: number[] = [];
    const deadline = performance.now() + durationMs;
    await new Promise<void>((resolve) => {
      const tick = () => {
        samples.push(nextEl.getBoundingClientRect().top - firstEl.getBoundingClientRect().top);
        if (performance.now() >= deadline) {
          resolve();
          return;
        }
        requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    });
    return samples;
  };

  for (const widthPx of [480, 461, 720] as const) {
    const monoOrigin = `xtwork-leader-mono-${widthPx}`;
    const monoCards: WorkCard[] = [
      makeCard({
        taskId: "mono-1",
        threadId: "xtwork-work-mono-1",
        originMessageId: "msg-mono",
        title: "整理发版说明草稿",
        assigneeName: "阿木",
        projectId: null,
        projectTitle: "",
        isNoProject: true,
        status: "in_progress",
        resultSummary: "正在整理本周变更记录与迁移说明",
        deliverables: [],
        revision: 1,
      }),
      makeCard({
        taskId: "mono-2",
        threadId: "xtwork-work-mono-2",
        originMessageId: "msg-mono",
        title: "后续观察任务",
        assigneeName: "小美",
        projectId: "proj-web",
        projectTitle: "官网项目",
        status: "in_progress",
        resultSummary: "等待前序完成",
        revision: 1,
      }),
    ];

    await using _monoScreen = await render(
      <div style={{ width: `${widthPx}px` }}>
        <LeaderWorkCardsProvider environmentId={localEnv} threadId={monoOrigin} enabled>
          <LeaderInlineWorkCards messageId="msg-mono" />
        </LeaderWorkCardsProvider>
      </div>,
      { router: "/" },
    );
    await act(() => {
      applyWorkCardSseEvent(localEnv, monoOrigin, { type: "snapshot", tasks: monoCards });
    });
    await expect.element(page.getByTestId("leader-work-card-mono-2")).toBeVisible();
    const firstCardEl = page.getByTestId("leader-work-card-mono-1").element() as HTMLElement;
    const nextCardEl = page.getByTestId("leader-work-card-mono-2").element() as HTMLElement;
    const beforeDoneSpan = nextCardEl.getBoundingClientRect().top - firstCardEl.getBoundingClientRect().top;

    await act(() => {
      applyWorkCardSseEvent(localEnv, monoOrigin, {
        type: "upsert",
        task: makeCard({
          taskId: "mono-1",
          threadId: "xtwork-work-mono-1",
          originMessageId: "msg-mono",
          title: "整理发版说明草稿",
          assigneeName: "阿木",
          projectId: null,
          projectTitle: "",
          isNoProject: true,
          status: "done",
          outcomeKind: "completed",
          resultSummary: "已归档 18 张历史日志分表并释放 4.2 GB 空间",
          reportState: "delivered",
          deliverables: [
            {
              title: "",
              path: "apps/server/src/orchestration-v2/auth/oauth2-pkce-callback-validator-v12.test.ts",
            },
          ],
          revision: 2,
        }),
      });
    });
    const toDoneSamples = await sampleCardSpan(firstCardEl, nextCardEl, 260);
    const settledDoneSpan =
      nextCardEl.getBoundingClientRect().top - firstCardEl.getBoundingClientRect().top;
    const doneLow = Math.min(beforeDoneSpan, settledDoneSpan) - 1;
    const doneHigh = Math.max(beforeDoneSpan, settledDoneSpan) + 1;
    for (const span of toDoneSamples) {
      expect(span).toBeGreaterThanOrEqual(doneLow);
      expect(span).toBeLessThanOrEqual(doneHigh);
    }

    await act(() => {
      applyWorkCardSseEvent(localEnv, monoOrigin, {
        type: "upsert",
        task: makeCard({
          taskId: "mono-1",
          threadId: "xtwork-work-mono-1",
          originMessageId: "msg-mono",
          title: "整理发版说明草稿",
          assigneeName: "阿木",
          projectId: null,
          projectTitle: "",
          isNoProject: true,
          status: "in_progress",
          outcomeKind: null,
          resultSummary: "补充回归清单并重新校验",
          deliverables: [],
          revision: 3,
        }),
      });
    });
    const toActiveSamples = await sampleCardSpan(firstCardEl, nextCardEl, 260);
    const settledActiveSpan =
      nextCardEl.getBoundingClientRect().top - firstCardEl.getBoundingClientRect().top;
    const activeLow = Math.min(settledDoneSpan, settledActiveSpan) - 1;
    const activeHigh = Math.max(settledDoneSpan, settledActiveSpan) + 1;
    for (const span of toActiveSamples) {
      expect(span).toBeGreaterThanOrEqual(activeLow);
      expect(span).toBeLessThanOrEqual(activeHigh);
    }
  }

  resetLeaderDirectorySnapshotForTests();
  const remoteMentionFetchSpy = vi.fn(async () => jsonResponse({ leaders: [] }));
  vi.stubGlobal("fetch", remoteMentionFetchSpy);

  let unloadedRemoteCount = -1;
  let unloadedMissingEnvCount = -1;
  function RemoteMentionUnloadedHarness() {
    const remoteItems = useLeaderMentions("", "thr-other", true, remoteEnv);
    const missingEnvItems = useLeaderMentions("", "thr-other", true);
    unloadedRemoteCount = remoteItems.length;
    unloadedMissingEnvCount = missingEnvItems.length;
    return <div data-testid="remote-mention-unloaded">OK</div>;
  }

  await using _unloadedMentionScreen = await render(<RemoteMentionUnloadedHarness />, { router: "/" });
  await expect.element(page.getByTestId("remote-mention-unloaded")).toBeVisible();
  await new Promise((resolve) => setTimeout(resolve, 30));
  expect(unloadedRemoteCount).toBe(0);
  expect(unloadedMissingEnvCount).toBe(0);
  expect(countLeaderApiCalls(remoteMentionFetchSpy)).toBe(0);

  setLeaderDirectorySnapshot([
    makeLeaderListItem("leader-default", "小瞳", "xtwork-leader-default-1"),
  ]);

  let remoteMentionCount = -1;
  let localMentionCount = -1;
  function RemoteMentionHarness() {
    const remoteItems = useLeaderMentions("", "thr-other", true, remoteEnv);
    const localItems = useLeaderMentions("", "thr-other", true, localEnv);
    remoteMentionCount = remoteItems.length;
    localMentionCount = localItems.length;
    return <div data-testid="remote-mention-harness">OK</div>;
  }

  await using _mentionScreen = await render(<RemoteMentionHarness />, { router: "/" });
  await expect.element(page.getByTestId("remote-mention-harness")).toBeVisible();
  await new Promise((resolve) => setTimeout(resolve, 30));
  expect(remoteMentionCount).toBe(0);
  expect(localMentionCount).toBe(1);
  expect(countLeaderApiCalls(remoteMentionFetchSpy)).toBe(0);
});
