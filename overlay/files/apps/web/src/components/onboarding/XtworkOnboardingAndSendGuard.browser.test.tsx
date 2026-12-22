import "~/index.css";
import { useRef, useState } from "react";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import {
  DEFAULT_CLIENT_SETTINGS,
  DEFAULT_UNIFIED_SETTINGS,
  EnvironmentId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  type ServerProvider,
} from "@t3tools/contracts";
import { DEFAULT_RESOLVED_KEYBINDINGS } from "@t3tools/shared/keybindings";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { render } from "../../../test/render";
import { makeThreadFixture } from "../../test-fixtures";
import {
  type ComposerFileAttachment,
  type ComposerImageAttachment,
  useComposerDraftStore,
} from "../../composerDraftStore";
import type { TerminalContextDraft } from "../../lib/terminalContext";
import { ChatComposer, type ChatComposerHandle } from "../chat/ChatComposer";
import { XtworkCompanyBadge } from "../chat/XtworkCompanyBadge";
import { resetComposerReadinessDismissalForTests } from "../chat/XtworkComposerReadinessBar";
import {
  getLegacyBoundaryBlockReason,
  useLegacyThreadContinuationPolicy,
  XtworkLegacyContinuationBar,
} from "../chat/XtworkLegacyContinuationBar";
import type { ModelReadinessEvaluation } from "../chat/xtworkModelReadiness";
import { ChiefNavigatorOnboardingGate } from "../leader/ChiefNavigatorOnboardingGate";
import {
  resetLeaderDirectorySnapshotForTests,
  setLeaderDirectorySnapshot,
  setPrimaryLeaderState,
} from "../leader/leaderDirectoryStore";
import { DEFAULT_IM_DELEGATION_POLICY, type LeaderListItem } from "../leader/leaderTypes";
import { XtworkHelpMenu } from "../sidebar/XtworkHelpMenu";
import { SidebarProvider } from "../ui/sidebar";
import { ToastProvider } from "../ui/toast";
import { TooltipProvider } from "../ui/tooltip";
import {
  resetModelChannelsStoreForTests,
  setModelChannelsStoreForTests,
  useModelChannelsState,
} from "../xtwork/modelChannelsStore";
import { XtworkOnboardingHosts } from "./XtworkOnboardingHosts";
import { ONBOARDING_DEMO_PROMPT_ZH } from "./xtworkOnboardingContent";
import { resetXtworkOnboardingUiForTests } from "./xtworkOnboardingStore";

const testEnv = vi.hoisted(() => ({
  primaryEnvironmentId: "local" as EnvironmentId,
  desktopToken: "test-desktop-bearer",
  refreshTokenCalls: 0,
}));

vi.mock("../../environments/primary/desktopAuth", () => ({
  readDesktopPrimaryBearerToken: async () => testEnv.desktopToken,
  refreshDesktopPrimaryBearerToken: async () => {
    testEnv.refreshTokenCalls += 1;
    testEnv.desktopToken = `refreshed-desktop-bearer-${testEnv.refreshTokenCalls}`;
    return testEnv.desktopToken;
  },
}));

vi.mock("../../state/environments", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../state/environments")>();
  return {
    ...actual,
    usePrimaryEnvironmentId: () => testEnv.primaryEnvironmentId,
    readPrimaryEnvironmentId: () => testEnv.primaryEnvironmentId,
  };
});

vi.mock("../../state/entities", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../state/entities")>();
  return {
    ...actual,
    useProjects: () => [],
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

function makeLeader(id: string, name: string, pinnedThreadId: string): LeaderListItem {
  return {
    leader: {
      id,
      name,
      avatar: "",
      role: "帮我安排工作、跟进进度、汇总结果",
      status: "active",
      pinnedThreadId,
      defaultProjectId: null,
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

function makePiProvider(models: ServerProvider["models"], status: ServerProvider["status"] = "warning"): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make("xtworkPi"),
    driver: ProviderDriverKind.make("pi"),
    displayName: "小瞳 Agent",
    enabled: true,
    installed: true,
    version: "1.0.0",
    status,
    auth: { status: status === "ready" ? "authenticated" : "unauthenticated" },
    checkedAt: "2026-01-01T00:00:00.000Z",
    models,
    slashCommands: [],
    skills: [],
  };
}

afterEach(() => {
  testEnv.desktopToken = "test-desktop-bearer";
  testEnv.refreshTokenCalls = 0;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  resetLeaderDirectorySnapshotForTests();
  resetModelChannelsStoreForTests();
  resetXtworkOnboardingUiForTests();
  resetComposerReadinessDismissalForTests();
  useComposerDraftStore.setState({
    draftsByThreadKey: {},
    draftThreadsByThreadKey: {},
  });
});

it("personalization Cancel and Esc discard edits, empty name disables Save, Save applies, walkthrough and connect modal preserve state, and demo prompt fills editable draft without auto-sending", async () => {
  stubDesktopBridge();
  await page.viewport(1280, 900);

  const createdBodies: Record<string, unknown>[] = [];
  let channelsStatus: "error" | "waiting" | "disconnected" = "error";
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/api/xtwork/channels/state")) {
        if (channelsStatus === "error") {
          return jsonResponse({ error: "temporary timeout" }, 503);
        }
        return jsonResponse({
          catalogVersion: "test",
          catalog: [],
          channels: [],
          companyAuth:
            channelsStatus === "waiting"
              ? { phase: "waiting", revision: 2, authUrl: "https://work.weixin.qq.com/mock" }
              : { phase: "signed-out", revision: 1 },
          oauthSessions: [],
          defaultModelSlug: null,
          enabledModelCount: 0,
          zeroChannelState: true,
        });
      }
      if (url.endsWith("/api/xtwork/im/leaders/primary") && (!init?.method || init.method === "GET")) {
        return jsonResponse({ primaryLeaderId: null, leader: null, onboardingRequired: true });
      }
      if (url.endsWith("/api/xtwork/im/leaders/primary") && init?.method === "POST") {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        createdBodies.push(body);
        return jsonResponse({
          primaryLeaderId: "leader-default",
          leader: {
            id: "leader-default",
            name: String(body.name),
            avatar: String(body.avatar ?? ""),
            role: String(body.role ?? ""),
            status: "active",
            pinnedThreadId: "xtwork-leader-main",
            defaultProjectId: null,
            awarenessScope: { kind: "all_local", projectIds: [] },
            ownerDmDesktopGrants: [],
            createdAt: 1,
            updatedAt: 1,
          },
          threadId: "xtwork-leader-main",
        });
      }
      return jsonResponse({});
    }),
  );

  let completedThreadId: string | null = null;
  await using _screen = await render(
    <ToastProvider>
      <ChiefNavigatorOnboardingGate
        enabled
        onCompleted={(res) => {
          completedThreadId = res.threadId;
        }}
      >
        <div data-testid="workspace-shell">WORKSPACE_READY</div>
      </ChiefNavigatorOnboardingGate>
    </ToastProvider>,
    { router: "/" },
  );

  await expect.element(page.getByTestId("chief-navigator-onboarding")).toBeVisible();
  await expect.element(page.getByTestId("onboarding-model-status")).toHaveAttribute(
    "data-model-status",
    "error",
  );
  channelsStatus = "disconnected";
  await page.getByTestId("onboarding-model-retry-btn").click();
  await expect.element(page.getByTestId("onboarding-model-status")).toHaveAttribute(
    "data-model-status",
    "disconnected",
  );
  await expect.element(page.getByTestId("chief-onboarding-connect-btn")).toBeVisible();

  await page.getByTestId("chief-onboarding-customize-btn").click();
  await expect.element(page.getByTestId("chief-personalize-dialog")).toBeVisible();
  await page.getByTestId("chief-onboarding-name").fill("临时取消名");
  await page.getByTestId("chief-personalize-cancel").click();
  await expect.element(page.getByTestId("chief-onboarding-persona-name")).toHaveTextContent("小瞳");

  await page.getByTestId("chief-onboarding-customize-btn").click();
  await page.getByTestId("chief-onboarding-name").fill("   ");
  await expect.element(page.getByTestId("chief-personalize-name-error")).toBeVisible();
  await expect.element(page.getByTestId("chief-personalize-save")).toBeDisabled();
  await userEvent.keyboard("{Escape}");
  await expect.element(page.getByTestId("chief-onboarding-persona-name")).toHaveTextContent("小瞳");

  await page.getByTestId("chief-onboarding-customize-btn").click();
  await page.getByTestId("chief-onboarding-name").fill("小星");
  await page.getByTestId("chief-personalize-save").click();
  await expect.element(page.getByTestId("chief-onboarding-persona-name")).toHaveTextContent("小星");

  await page.getByTestId("onboarding-chapter-cards").click();
  await expect.element(page.getByTestId("onboarding-stage-cards")).toBeVisible();
  await page.getByTestId("onboarding-demo-quote-btn").click();
  await page.getByTestId("onboarding-demo-answer-sample").click();
  await expect.element(page.getByTestId("onboarding-demo-decision-status")).toHaveTextContent("已确认");
  await page.getByTestId("onboarding-demo-reset").click();
  expect(document.activeElement?.getAttribute("data-testid")).toBe("onboarding-chapter-cards");
  expect(createdBodies).toHaveLength(0);

  await page.getByTestId("chief-onboarding-connect-btn").click();
  await expect.element(page.getByTestId("onboarding-connect-dialog")).toBeVisible();
  await expect.element(page.getByTestId("onboarding-open-channels-btn")).toBeVisible();
  const standaloneCard = document.querySelector<HTMLButtonElement>(
    '[data-testid="onboarding-connect-dialog"] .xt-badge-card',
  );
  expect(standaloneCard?.getAttribute("aria-label")).not.toContain("拖到模型");
  await userEvent.keyboard("{Escape}");
  await expect.element(page.getByTestId("onboarding-connect-dialog")).not.toBeInTheDocument();
  await expect
    .poll(() => document.activeElement?.getAttribute("data-testid"))
    .toBe("chief-onboarding-connect-btn");
  await expect.element(page.getByTestId("chief-onboarding-persona-name")).toHaveTextContent("小星");
  await expect.element(page.getByTestId("onboarding-stage-cards")).toBeVisible();

  await page.getByTestId("onboarding-starter-work-to-todos").click();
  await expect.element(page.getByTestId("workspace-shell")).toBeVisible();
  expect(completedThreadId).toBe("xtwork-leader-main");
  expect(createdBodies).toHaveLength(1);
  expect(createdBodies[0]?.name).toBe("小星");

  const draft = useComposerDraftStore
    .getState()
    .getComposerDraft(scopeThreadRef(testEnv.primaryEnvironmentId, ThreadId.make("xtwork-leader-main")));
  expect(draft?.prompt).toBe(ONBOARDING_DEMO_PROMPT_ZH);
});

it("opens legacy import from first screen without background scanning and without Proma, and supports Help menu reopen without disturbing drafts", async () => {
  stubDesktopBridge();
  await page.viewport(1280, 900);

  const fetchUrls: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      fetchUrls.push(url);
      if (url.endsWith("/api/xtwork/im/leaders/primary")) {
        return jsonResponse({ primaryLeaderId: null, leader: null, onboardingRequired: true });
      }
      if (url.endsWith("/api/xtwork/model-channels")) {
        return jsonResponse({
          catalogVersion: "test",
          catalog: [],
          channels: [],
          companyAuth: { phase: "signed-out", revision: 1 },
          oauthSessions: [],
          defaultModelSlug: null,
          enabledModelCount: 0,
          zeroChannelState: true,
        });
      }
      return jsonResponse({});
    }),
  );

  {
    await using _screen = await render(
      <ToastProvider>
        <ChiefNavigatorOnboardingGate enabled>
          <div>READY</div>
        </ChiefNavigatorOnboardingGate>
      </ToastProvider>,
      { router: "/" },
    );

    await expect.element(page.getByTestId("chief-navigator-onboarding")).toBeVisible();
    await page.getByTestId("chief-onboarding-legacy-import-btn").click();
    await expect.element(page.getByTestId("xtwork-legacy-import-dialog")).toBeVisible();
    await expect.element(page.getByRole("button", { name: "检测本机旧版目录" })).toBeVisible();
    expect(fetchUrls.some((url) => url.includes("/api/xtwork/legacy-import/"))).toBe(false);
    expect(document.body.textContent ?? "").not.toContain("Proma");
  }

  setLeaderDirectorySnapshot([makeLeader("leader-default", "小瞳", "xtwork-leader-main")]);
  setPrimaryLeaderState({ primaryLeaderId: "leader-default", onboardingRequired: false });
  const activeRef = scopeThreadRef(testEnv.primaryEnvironmentId, ThreadId.make("thr-active-work"));
  useComposerDraftStore.getState().setPrompt(activeRef, "正在写的草稿不能丢");

  await using _reopenScreen = await render(
    <ToastProvider>
      <TooltipProvider>
        <SidebarProvider>
          <XtworkHelpMenu />
          <XtworkOnboardingHosts />
          <div data-testid="active-conversation-marker">ACTIVE_THREAD</div>
        </SidebarProvider>
      </TooltipProvider>
    </ToastProvider>,
    { router: "/" },
  );

  await page.getByTestId("sidebar-help-menu-trigger").click();
  await expect.element(page.getByTestId("help-reopen-onboarding-item")).toBeVisible();
  await page.getByTestId("help-reopen-onboarding-item").click();
  await expect.element(page.getByTestId("reopened-onboarding-dialog")).toBeVisible();
  await page.getByTestId("onboarding-return-btn").click();
  await expect.element(page.getByTestId("reopened-onboarding-dialog")).not.toBeInTheDocument();
  await expect.element(page.getByTestId("active-conversation-marker")).toBeVisible();
  expect(useComposerDraftStore.getState().getComposerDraft(activeRef)?.prompt).toBe("正在写的草稿不能丢");

  await page.getByTestId("sidebar-help-menu-trigger").click();
  await expect.element(page.getByTestId("help-whatsnew-item")).toBeVisible();
  await page.getByTestId("help-whatsnew-item").click();
  await expect.element(page.getByTestId("xtwork-whatsnew-drawer")).toBeVisible();
});

it("blocks legacy continuation synchronously on A->B and A->B->A switches, recovers via retry/reconnect, and refreshes bearer token on 401", async () => {
  stubDesktopBridge();
  await page.viewport(1280, 900);

  const pendingA: Array<(res: Response) => void> = [];
  const pendingB: Array<(res: Response) => void> = [];
  let callCount = 0;
  let force401Once = false;

  vi.stubGlobal(
    "fetch",
    vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/api/xtwork/legacy-import/thread-policy")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as { threadId?: string };
        const headers = new Headers(init?.headers);
        callCount += 1;
        if (force401Once && headers.get("authorization") === "Bearer test-desktop-bearer") {
          force401Once = false;
          return Promise.resolve(new Response(JSON.stringify({ error: "expired" }), { status: 401 }));
        }
        if (body.threadId === "legacy-chat-a") {
          return new Promise<Response>((resolve) => {
            pendingA.push(resolve);
          });
        }
        return new Promise<Response>((resolve) => {
          pendingB.push(resolve);
        });
      }
      return Promise.resolve(jsonResponse({}));
    }),
  );

  const readyEval: ModelReadinessEvaluation = {
    ready: true,
    kind: "ready",
    action: "none",
    shortReason: null,
    activeSourceLabel: "个人渠道 · DeepSeek",
  };

  const observedRenderBlocks: Array<{ threadId: string; blocked: boolean }> = [];

  function Harness() {
    const [threadId, setThreadId] = useState("legacy-chat-a");
    const [freshArmed, setFreshArmed] = useState(false);
    const [online, setOnline] = useState(true);
    const { policy, retry } = useLegacyThreadContinuationPolicy(threadId, true, {
      environmentId: "local",
      connectionOnline: online,
    });
    const blockReason = getLegacyBoundaryBlockReason({
      enabled: true,
      isPrimaryDesktop: true,
      freshSessionArmed: freshArmed,
      policy,
      lang: "zh",
    });
    observedRenderBlocks.push({ threadId, blocked: blockReason !== null });
    return (
      <div>
        <button type="button" data-testid="switch-to-a" onClick={() => setThreadId("legacy-chat-a")}>
          A
        </button>
        <button type="button" data-testid="switch-to-b" onClick={() => setThreadId("legacy-chat-b")}>
          B
        </button>
        <button type="button" data-testid="toggle-online" onClick={() => setOnline((v) => !v)}>
          Online
        </button>
        <div data-testid="block-state">{blockReason ?? "ALLOWED"}</div>
        {policy ? (
          <XtworkLegacyContinuationBar
            key={threadId}
            policy={policy}
            readiness={readyEval}
            freshSessionAvailable
            freshSessionArmed={freshArmed}
            badgeOpen={false}
            canOpenBadge
            syncingCompany={false}
            onStartFreshTopic={() => setFreshArmed(true)}
            onCancelFreshTopic={() => setFreshArmed(false)}
            onOpenBadge={() => {}}
            onRetryPolicy={retry}
          />
        ) : null}
      </div>
    );
  }

  await using _screen = await render(<Harness />, { router: "/" });
  await expect.element(page.getByTestId("block-state")).not.toHaveTextContent("ALLOWED");

  pendingA.shift()!(jsonResponse({ threadId: "legacy-chat-a", isLegacyThread: true, scope: "full" }));
  await expect.element(page.getByTestId("block-state")).toHaveTextContent("ALLOWED");

  observedRenderBlocks.length = 0;
  await page.getByTestId("switch-to-b").click();
  await expect.element(page.getByTestId("block-state")).not.toHaveTextContent("ALLOWED");
  const firstRenderForB = observedRenderBlocks.find((entry) => entry.threadId === "legacy-chat-b");
  expect(firstRenderForB?.blocked).toBe(true);

  observedRenderBlocks.length = 0;
  await page.getByTestId("switch-to-a").click();
  const firstRenderBackToA = observedRenderBlocks.find((entry) => entry.threadId === "legacy-chat-a");
  expect(firstRenderBackToA?.blocked).toBe(true);
  await expect.element(page.getByTestId("block-state")).not.toHaveTextContent("ALLOWED");
  pendingA.shift()!(jsonResponse({ threadId: "legacy-chat-a", isLegacyThread: true, scope: "partial" }));
  await expect.element(page.getByTestId("block-state")).toHaveTextContent("ALLOWED");

  await page.getByTestId("switch-to-b").click();
  pendingB.pop()!(new Response("err", { status: 500 }));
  await expect.element(page.getByTestId("xtwork-legacy-continuation-bar")).toHaveAttribute(
    "data-legacy-state",
    "boundary-unavailable",
  );
  await expect.element(page.getByTestId("block-state")).not.toHaveTextContent("ALLOWED");

  force401Once = true;
  await page.getByTestId("legacy-retry-policy-btn").click();
  await expect.poll(() => pendingB.length).toBeGreaterThan(0);
  expect(testEnv.refreshTokenCalls).toBe(1);
  pendingB.pop()!(jsonResponse({ threadId: "legacy-chat-b", isLegacyThread: true, scope: "full" }));
  await expect.element(page.getByTestId("block-state")).toHaveTextContent("ALLOWED");

  await page.getByTestId("toggle-online").click();
  await expect.element(page.getByTestId("block-state")).not.toHaveTextContent("ALLOWED");
  await page.getByTestId("toggle-online").click();
  await expect.poll(() => pendingB.length).toBeGreaterThan(0);
  pendingB.pop()!(jsonResponse({ threadId: "legacy-chat-b", isLegacyThread: true, scope: "partial" }));
  await expect.element(page.getByTestId("block-state")).toHaveTextContent("ALLOWED");

  await page.getByTestId("legacy-start-fresh-topic-btn").click();
  await expect.element(page.getByTestId("xtwork-legacy-continuation-bar")).toHaveAttribute(
    "data-legacy-state",
    "fresh-topic",
  );
  expect(callCount).toBeGreaterThanOrEqual(6);
});

it("isolates useModelChannelsState when disabled and keeps badge sync-error state honest while retrying", async () => {
  stubDesktopBridge();
  await page.viewport(1280, 900);
  setModelChannelsStoreForTests({
    state: {
      catalogVersion: "test",
      catalog: [],
      channels: [],
      companyAuth: { phase: "signed-out", revision: 1 },
      oauthSessions: [],
      defaultModelSlug: null,
      enabledModelCount: 0,
      zeroChannelState: true,
    },
    loaded: true,
  });

  let resolveSync!: (response: Response) => void;
  const signedInFailedState = {
    catalogVersion: "test",
    catalog: [],
    channels: [],
    companyAuth: {
      phase: "signed-in" as const,
      revision: 2,
      member: { subject: "u1", userId: 1, name: "Mizu", username: "mizu" },
      error: "upstream sync timeout",
    },
    oauthSessions: [],
    defaultModelSlug: null,
    enabledModelCount: 0,
    zeroChannelState: true,
  };
  const signedInReadyState = {
    ...signedInFailedState,
    channels: [
      {
        id: "xiaotong-work-team",
        name: "公司团队",
        provider: "company-team",
        baseUrl: "",
        enabled: true,
        hasCredentials: true,
        isTeamChannel: true,
        mixEnabled: true,
        immutableFields: [],
        createdAt: 1,
        updatedAt: 1,
        models: [{ id: "mix", name: "混合", enabled: true }],
      },
    ],
    companyAuth: {
      phase: "signed-in" as const,
      revision: 3,
      member: { subject: "u1", userId: 1, name: "Mizu", username: "mizu" },
    },
    defaultModelSlug: "xiaotong-work-team/mix",
    enabledModelCount: 1,
    zeroChannelState: false,
  };

  vi.stubGlobal(
    "fetch",
    vi.fn((input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/api/xtwork/channels/state")) {
        return Promise.resolve(jsonResponse(signedInFailedState));
      }
      if (url.endsWith("/api/xtwork/channels/company/sync")) {
        return new Promise<Response>((resolve) => {
          resolveSync = resolve;
        });
      }
      return Promise.resolve(jsonResponse({}));
    }),
  );

  const onClose = vi.fn();

  function BadgeAndRemoteStoreHarness() {
    const remoteStore = useModelChannelsState(false);
    return (
      <ToastProvider>
        <div data-testid="remote-store-state">
          {remoteStore.state === null && !remoteStore.loaded ? "EMPTY" : "LEAKED"}
        </div>
        <XtworkCompanyBadge
          catalog={[]}
          threadId="t-1"
          modelName={undefined}
          canSelect={false}
          onSelect={() => {}}
          onClose={onClose}
        />
      </ToastProvider>
    );
  }

  await using _screen = await render(<BadgeAndRemoteStoreHarness />, { router: "/" });
  await expect.element(page.getByTestId("remote-store-state")).toHaveTextContent("EMPTY");
  await expect.element(page.getByRole("heading", { name: "已验证，模型同步失败" })).toBeVisible();
  await expect.element(page.getByText("upstream sync timeout")).toBeVisible();

  await page.getByRole("button", { name: "重新同步" }).click();
  await expect.element(page.getByRole("heading", { name: "正在同步公司模型" })).toBeVisible();
  await expect.element(page.getByText("upstream sync timeout")).not.toBeInTheDocument();

  resolveSync(jsonResponse({ state: signedInReadyState, models: [{ id: "mix", name: "混合", enabled: true }] }));
  await expect.poll(() => onClose.mock.calls.length).toBeGreaterThan(0);
});

it("blocks Enter submission in ChatComposer when no model is ready or selected personal model was deleted, preserving draft text and attachments without auto-sending", async () => {
  stubDesktopBridge();
  await page.viewport(1280, 900);

  let channelsPayload: Record<string, unknown> = {
    catalogVersion: "test",
    catalog: [],
    channels: [],
    companyAuth: { phase: "signed-out", revision: 1 },
    oauthSessions: [],
    defaultModelSlug: null,
    enabledModelCount: 0,
    zeroChannelState: true,
  };

  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (
        url.endsWith("/api/xtwork/model-channels") ||
        url.endsWith("/api/xtwork/channels/state")
      ) {
        return jsonResponse(channelsPayload);
      }
      return jsonResponse({});
    }),
  );

  const envId = testEnv.primaryEnvironmentId;
  const threadId = ThreadId.make("xtwork-leader-main");
  const threadRef = scopeThreadRef(envId, threadId);
  const onSend = vi.fn();

  useComposerDraftStore.getState().setPrompt(threadRef, "先整理本周最急两件事");
  const attachmentFile = new File(["hello"], "plan.txt", { type: "text/plain" });
  useComposerDraftStore.getState().addFiles(threadRef, [
    {
      type: "file",
      id: "file-1",
      name: "plan.txt",
      mimeType: "text/plain",
      sizeBytes: 5,
      file: attachmentFile,
    },
  ]);

  function ComposerHarness() {
    const promptRef = useRef("先整理本周最急两件事");
    const imagesRef = useRef<ComposerImageAttachment[]>([]);
    const filesRef = useRef<ComposerFileAttachment[]>([]);
    const terminalRef = useRef<TerminalContextDraft[]>([]);
    const composerRef = useRef<ChatComposerHandle | null>(null);
    const [providers, setProviders] = useState<ServerProvider[]>([
      makePiProvider(
        [{ slug: "default", name: "小瞳 默认", isCustom: false, capabilities: null }],
        "warning",
      ),
    ]);

    return (
      <ToastProvider>
        <TooltipProvider>
          <button
            type="button"
            data-testid="simulate-channel-ready"
            onClick={() => {
              const nextChannelsState = {
                catalogVersion: "test",
                catalog: [],
                channels: [
                  {
                    id: "personal-b",
                    name: "个人 DeepSeek",
                    provider: "deepseek",
                    baseUrl: "https://api.deepseek.com/v1",
                    enabled: true,
                    hasCredentials: true,
                    isTeamChannel: false,
                    mixEnabled: false,
                    immutableFields: [],
                    createdAt: 1,
                    updatedAt: 1,
                    models: [{ id: "deepseek-r1", name: "DeepSeek R1", enabled: true }],
                  },
                ],
                companyAuth: { phase: "signed-out" as const, revision: 2 },
                oauthSessions: [],
                defaultModelSlug: "personal-b/deepseek-r1",
                enabledModelCount: 1,
                zeroChannelState: false,
              };
              channelsPayload = nextChannelsState;
              setModelChannelsStoreForTests({
                state: nextChannelsState,
                loaded: true,
              });
              setProviders([
                {
                  ...makePiProvider(
                    [
                      { slug: "default", name: "小瞳 默认", isCustom: false, capabilities: null },
                      {
                        slug: "personal-b/deepseek-r1",
                        name: "DeepSeek R1",
                        subProvider: "personal-b",
                        isCustom: false,
                        capabilities: null,
                      },
                    ],
                    "ready",
                  ),
                  checkedAt: "2026-01-01T00:00:01.000Z",
                },
              ]);
            }}
          >
            Make Ready
          </button>
          <ChatComposer
            composerDraftTarget={threadRef}
            environmentId={envId}
            canOperateThread
            attachmentUploadsCapabilityKnown
            supportsAttachmentUploads
            supportsQuestionAttachments={false}
            maxFileAttachmentBytes={10_000_000}
            routeKind="server"
            routeThreadRef={threadRef}
            draftId={null}
            multipleModelSelections={null}
            supportsMultipleModels={false}
            onMultipleModelSelectionsChange={() => {}}
            activeThreadId={threadId}
            activeThread={makeThreadFixture({
              environmentId: envId,
              id: threadId,
              projectId: ProjectId.make("proj-1"),
              title: "小瞳",
            })}
            activeThreadRuns={[]}
            promptHistoryEntries={[]}
            forceExpandedOnMobile={false}
            projectSelectionRequired={false}
            phase="ready"
            canInterrupt={false}
            isSendBusy={false}
            canResume={false}
            sendDisabledReason={null}
            isPreparingWorktree={false}
            canSteer={false}
            bannerItems={[]}
            resumeCompactionTokens={null}
            keepFullHistory={false}
            onToggleKeepFullHistory={() => {}}
            environmentUnavailable={null}
            activePendingApproval={null}
            pendingApprovals={[]}
            onHeldRequestIdsChange={() => {}}
            pendingUserInputs={[]}
            activePendingIsResponding={false}
            respondingRequestIds={[]}
            runtimeMode="full-access"
            lockedProvider={null}
            providerStatuses={providers}
            providerCatalogKnown
            activeProjectDefaultModelSelection={null}
            activeThreadModelSelection={{
              instanceId: ProviderInstanceId.make("xtworkPi"),
              model: "personal-a/gpt-4o",
            }}
            activeProjectId={ProjectId.make("proj-1")}
            compactThreadUnavailable
            compactDisabled
            resolvedTheme="light"
            settings={{
              ...DEFAULT_UNIFIED_SETTINGS,
              ...DEFAULT_CLIENT_SETTINGS,
              providerInstances: {
                ...DEFAULT_UNIFIED_SETTINGS.providerInstances,
                [ProviderInstanceId.make("xtworkPi")]: {
                  driver: ProviderDriverKind.make("pi"),
                  enabled: true,
                  config: {},
                },
              },
            }}
            keybindings={DEFAULT_RESOLVED_KEYBINDINGS}
            getShortcutContext={() => ({
              terminalFocus: false,
              terminalOpen: false,
              modelPickerOpen: false,
              previewFocus: false,
              previewOpen: false,
              isWeb: false,
              isDesktop: true,
            })}
            terminalOpen={false}
            gitCwd={null}
            pullRequestProjectId={null}
            pullRequestRepository={null}
            threadPullRequests={undefined}
            onComposerOverlayHeightChange={() => {}}
            permissionsShownInStrip={false}
            promptRef={promptRef}
            composerImagesRef={imagesRef}
            composerFilesRef={filesRef}
            composerTerminalContextsRef={terminalRef}
            composerRef={composerRef}
            onPageScrollKeyDown={() => {}}
            onPageScrollKeyUp={() => {}}
            onPageScrollRelease={() => {}}
            editingQueuedAttachments={null}
            onRemoveEditingQueuedAttachment={() => {}}
            onCompactContext={() => {}}
            onSend={onSend}
            onResume={() => {}}
            onInterrupt={() => {}}
            onSelectActivePendingUserInputOption={() => {}}
            onAdvanceActivePendingUserInput={() => {}}
            onDismissActivePendingUserInput={() => {}}
            onPreviousActivePendingUserInputQuestion={() => {}}
            onChangeActivePendingUserInputCustomAnswer={() => {}}
            onProviderModelSelect={() => {}}
            onOpenProviderSetup={() => {}}
            getModelDisabledReason={() => null}
            handleRuntimeModeChange={() => {}}
            focusComposer={() => {}}
            scheduleComposerFocus={() => {}}
            setThreadError={() => {}}
            onExpandImage={() => {}}
            onFileOpen={() => {}}
          />
        </TooltipProvider>
      </ToastProvider>
    );
  }

  await using _screen = await render(<ComposerHarness />, { router: "/" });
  await expect.element(page.getByTestId("xtwork-composer-readiness-bar")).toBeVisible();

  await page.getByTestId("composer-editor").click();
  await userEvent.keyboard("{Enter}");

  await expect.element(page.getByTestId("composer-model-blocked-alert")).toBeVisible();
  expect(onSend).not.toHaveBeenCalled();
  expect(useComposerDraftStore.getState().getComposerDraft(threadRef)?.prompt).toBe("先整理本周最急两件事");
  expect(useComposerDraftStore.getState().getComposerDraft(threadRef)?.files).toHaveLength(1);

  await page.getByTestId("simulate-channel-ready").click();
  await expect.element(page.getByTestId("xtwork-composer-readiness-bar")).toHaveAttribute(
    "data-readiness-kind",
    "selected-model-unavailable",
  );
  expect(onSend).not.toHaveBeenCalled();

  await page.getByTestId("composer-editor").click();
  await userEvent.keyboard("{Enter}");
  expect(onSend).not.toHaveBeenCalled();
  expect(useComposerDraftStore.getState().getComposerDraft(threadRef)?.prompt).toBe("先整理本周最急两件事");
});

it("restores focus to Start chatting or Return after standalone company sync succeeds while keeping normal launch focus untouched", async () => {
  stubDesktopBridge();
  await page.viewport(1280, 900);

  const signedInFailedState = {
    catalogVersion: "test",
    catalog: [],
    channels: [],
    companyAuth: {
      phase: "signed-in" as const,
      revision: 2,
      member: { subject: "u1", userId: 1, name: "Mizu", username: "mizu" },
      error: "upstream sync timeout",
    },
    oauthSessions: [],
    defaultModelSlug: null,
    enabledModelCount: 0,
    zeroChannelState: true,
  };
  const signedInReadyState = {
    ...signedInFailedState,
    channels: [
      {
        id: "xiaotong-work-team",
        name: "公司团队",
        provider: "company-team",
        baseUrl: "",
        enabled: true,
        hasCredentials: true,
        isTeamChannel: true,
        mixEnabled: true,
        immutableFields: [],
        createdAt: 1,
        updatedAt: 1,
        models: [{ id: "mix", name: "混合", enabled: true }],
      },
    ],
    companyAuth: {
      phase: "signed-in" as const,
      revision: 3,
      member: { subject: "u1", userId: 1, name: "Mizu", username: "mizu" },
    },
    defaultModelSlug: "xiaotong-work-team/mix",
    enabledModelCount: 1,
    zeroChannelState: false,
  };

  let currentChannelsState: Record<string, unknown> = signedInFailedState;
  let resolveSync!: (response: Response) => void;

  vi.stubGlobal(
    "fetch",
    vi.fn((input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/api/xtwork/im/leaders/primary")) {
        return Promise.resolve(
          jsonResponse({ primaryLeaderId: null, leader: null, onboardingRequired: true }),
        );
      }
      if (url.endsWith("/api/xtwork/channels/state")) {
        return Promise.resolve(jsonResponse(currentChannelsState));
      }
      if (url.endsWith("/api/xtwork/channels/company/sync")) {
        return new Promise<Response>((resolve) => {
          resolveSync = resolve;
        });
      }
      return Promise.resolve(jsonResponse({}));
    }),
  );

  {
    await using _screen = await render(
      <ToastProvider>
        <ChiefNavigatorOnboardingGate enabled>
          <div>READY</div>
        </ChiefNavigatorOnboardingGate>
      </ToastProvider>,
      { router: "/" },
    );

    await expect.element(page.getByTestId("chief-onboarding-connect-btn")).toBeVisible();
    expect(document.activeElement?.getAttribute("data-testid")).not.toBe("chief-onboarding-submit");

    await page.getByTestId("chief-onboarding-connect-btn").click();
    await expect.element(page.getByTestId("onboarding-connect-dialog")).toBeVisible();
    const standaloneCard = document.querySelector<HTMLButtonElement>(
      '[data-testid="onboarding-connect-dialog"] .xt-badge-card',
    );
    expect(standaloneCard?.getAttribute("aria-label")).toContain("点击同步");
    expect(standaloneCard?.getAttribute("aria-label")).not.toContain("拖到模型");

    await page.getByRole("button", { name: "重新同步" }).click();
    await expect.element(page.getByRole("heading", { name: "正在同步公司模型" })).toBeVisible();
    await expect.element(page.getByRole("button", { name: "请稍候…" })).toBeVisible();

    currentChannelsState = signedInReadyState;
    resolveSync(
      jsonResponse({ state: signedInReadyState, models: [{ id: "mix", name: "混合", enabled: true }] }),
    );
    await expect.element(page.getByTestId("onboarding-connect-dialog")).not.toBeInTheDocument();
    await expect.element(page.getByTestId("chief-onboarding-submit")).toHaveTextContent("开始对话");
    await expect
      .poll(() => document.activeElement?.getAttribute("data-testid"))
      .toBe("chief-onboarding-submit");
  }

  resetModelChannelsStoreForTests();
  currentChannelsState = signedInFailedState;
  setLeaderDirectorySnapshot([makeLeader("leader-default", "小瞳", "xtwork-leader-main")]);
  setPrimaryLeaderState({ primaryLeaderId: "leader-default", onboardingRequired: false });

  await using _reopenScreen = await render(
    <ToastProvider>
      <TooltipProvider>
        <SidebarProvider>
          <XtworkHelpMenu />
          <XtworkOnboardingHosts />
        </SidebarProvider>
      </TooltipProvider>
    </ToastProvider>,
    { router: "/" },
  );

  await page.getByTestId("sidebar-help-menu-trigger").click();
  await page.getByTestId("help-reopen-onboarding-item").click();
  await expect.element(page.getByTestId("reopened-onboarding-dialog")).toBeVisible();
  await expect.element(page.getByTestId("chief-onboarding-connect-btn")).toBeVisible();

  await page.getByTestId("chief-onboarding-connect-btn").click();
  await expect.element(page.getByTestId("onboarding-connect-dialog")).toBeVisible();
  await page.getByRole("button", { name: "重新同步" }).click();
  currentChannelsState = signedInReadyState;
  resolveSync(
    jsonResponse({ state: signedInReadyState, models: [{ id: "mix", name: "混合", enabled: true }] }),
  );
  await expect.element(page.getByTestId("onboarding-connect-dialog")).not.toBeInTheDocument();
  await expect
    .poll(() => document.activeElement?.getAttribute("data-testid"))
    .toBe("onboarding-return-btn");
});
