import "~/index.css";
import { type ComponentProps, StrictMode, useEffect, useRef, useState, useSyncExternalStore } from "react";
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
import { COMPANY_INVITATION } from "@t3tools/shared/xtworkCompanyInvitation";
import { DEFAULT_RESOLVED_KEYBINDINGS } from "@t3tools/shared/keybindings";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { AsyncResult, Atom } from "effect/reactivity";
import { render } from "../../../test/render";
import { makeThreadFixture } from "../../test-fixtures";
import {
  DraftId,
  type ComposerFileAttachment,
  type ComposerImageAttachment,
  partializeComposerDraftStoreState,
  useComposerDraftStore,
} from "../../composerDraftStore";
import type { TerminalContextDraft } from "../../lib/terminalContext";
import { deriveProviderInstanceEntries } from "../../providerInstances";
import {
  COMPOSER_CONTEXT_CLIPBOARD_MIME,
  encodeComposerContextFragment,
} from "@t3tools/shared/composerContextClipboard";
import { formatComposerContextReference } from "@t3tools/shared/composerContextReferences";
import { ChatComposer, type ChatComposerHandle } from "../chat/ChatComposer";
import { usePasteToFocusComposer } from "../chat/usePasteToFocusComposer";
import { hasExplicitPastedComposerContext } from "../composerInlineTokenPaste";
import { XtworkCompanyBadge } from "../chat/XtworkCompanyBadge";
import { resetComposerReadinessDismissalForTests } from "../chat/XtworkComposerReadinessBar";
import { XtworkZeroChannelBanner } from "../chat/XtworkZeroChannelBanner";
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
import type {
  ModelChannelsStateView,
  ProviderCapabilitySpecView,
  RedactedChannelView,
} from "../settings/XtworkModelChannelsSettings";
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
import { XtworkOnboardingScreen } from "./XtworkOnboardingScreen";
import {
  resolveOnboardingModelOptions,
  resolveOnboardingModelSelection,
} from "./xtworkOnboardingContent";
import {
  clearOnboardingHandoffSend,
  openReopenedOnboarding,
  peekOnboardingHandoffSend,
  resetXtworkOnboardingUiForTests,
  resolveOnboardingDraftId,
  resolvePromotedOnboardingDraftId,
  scheduleOnboardingHandoffSend,
  trackOnboardingAttachmentTask,
  transferOnboardingDraftToTarget,
} from "./xtworkOnboardingStore";
import { providerInstanceEntriesFor } from "../../providerInstances";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts";

const testEnv = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  let providersByEnv = new Map<EnvironmentId, ReadonlyArray<ServerProvider>>();
  return {
    primaryEnvironmentId: "local" as EnvironmentId | null,
    desktopToken: "test-desktop-bearer",
    refreshTokenCalls: 0,
    onRefreshProviders: null as (() => Promise<boolean | void> | boolean | void) | null,
    getProvidersByEnv: () => providersByEnv,
    setProviders: (
      providers: ReadonlyArray<ServerProvider>,
      envId: EnvironmentId = "local" as EnvironmentId,
    ) => {
      const next = new Map(providersByEnv);
      next.set(envId, providers);
      providersByEnv = next;
      for (const listener of listeners) listener();
    },
    resetProviders: () => {
      providersByEnv = new Map();
      for (const listener of listeners) listener();
    },
    subscribeProviders: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
});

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
    useEnvironmentProviders: () =>
      useSyncExternalStore(
        testEnv.subscribeProviders,
        testEnv.getProvidersByEnv,
        testEnv.getProvidersByEnv,
      ),
  };
});

vi.mock("../../state/server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../state/server")>();
  const testPrimaryServerSettingsAtom = Atom.make(() => ({
    ...DEFAULT_SERVER_SETTINGS,
    providerInstances: {
      ...DEFAULT_SERVER_SETTINGS.providerInstances,
      [ProviderInstanceId.make("xtworkPi")]: {
        driver: ProviderDriverKind.make("pi"),
        enabled: true,
        config: {},
      },
    },
  }));
  return {
    ...actual,
    primaryServerSettingsAtom: testPrimaryServerSettingsAtom,
  };
});

vi.mock("../../state/use-atom-command", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../state/use-atom-command")>();
  return {
    ...actual,
    useAtomCommand: (command: unknown, options?: unknown) => {
      const invoke = actual.useAtomCommand(command as never, options as never);
      return async (value: unknown) => {
        if (testEnv.onRefreshProviders && value && typeof value === "object" && "input" in value) {
          const input = (value as { readonly input?: { readonly refreshModels?: boolean } }).input;
          if (input?.refreshModels === true) {
            const ok = await testEnv.onRefreshProviders();
            return (ok === false ? AsyncResult.fail(new Error("refresh failed")) : AsyncResult.success(undefined)) as never;
          }
        }
        return invoke(value as never);
      };
    },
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
    isBuiltInAssistant: true,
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

function setBuiltInPiModels(
  slugs: ReadonlyArray<readonly [string, string]>,
  status: ServerProvider["status"] = "ready",
): void {
  testEnv.setProviders([
    makePiProvider(
      slugs.map(([slug, name]) => ({
        slug,
        name,
        ...(slug.includes("/") ? { subProvider: slug.split("/")[0] } : {}),
        isCustom: false,
        capabilities: null,
      })),
      status,
    ),
  ]);
}

function makeTestCatalogSpec(
  overrides: Partial<ProviderCapabilitySpecView> &
    Pick<ProviderCapabilitySpecView, "type" | "labelZh" | "category" | "api" | "presetModels">,
): ProviderCapabilitySpecView {
  return {
    labelEn: overrides.labelZh,
    selectable: true,
    defaultBaseUrl: "",
    urlMode: overrides.category === "oauth" ? "oauth-managed" : "base",
    authMode: overrides.category === "oauth" ? `oauth-${overrides.type}` : "bearer-only",
    requiresCodingPlanUserAgent: false,
    supportsFetchModels: overrides.category !== "oauth",
    supportsPlanQuota: false,
    verificationTier: "v2-verified",
    verificationNote: overrides.labelZh,
    ...overrides,
  };
}

function makeTestChannel(
  overrides: Partial<RedactedChannelView> &
    Pick<RedactedChannelView, "id" | "name" | "provider" | "models">,
): RedactedChannelView {
  return {
    baseUrl: "",
    enabled: true,
    mixEnabled: false,
    hasCredentials: true,
    isTeamChannel: false,
    immutableFields: [],
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

type ChatComposerTestOverrides = Pick<
  ComponentProps<typeof ChatComposer>,
  | "environmentId"
  | "composerDraftTarget"
  | "routeThreadRef"
  | "providerStatuses"
  | "activeThreadModelSelection"
  | "promptRef"
  | "composerImagesRef"
  | "composerFilesRef"
  | "composerTerminalContextsRef"
  | "composerRef"
  | "onSend"
> &
  Partial<ComponentProps<typeof ChatComposer>> & {
    readonly activeThreadId: ThreadId;
    readonly threadTitle?: string;
  };

function makeChatComposerTestProps(
  overrides: ChatComposerTestOverrides,
): ComponentProps<typeof ChatComposer> {
  const noop = () => {};
  const { threadTitle = "小瞳", ...rest } = overrides;
  return {
    canOperateThread: true,
    attachmentUploadsCapabilityKnown: true,
    supportsAttachmentUploads: true,
    supportsQuestionAttachments: false,
    maxFileAttachmentBytes: 10_000_000,
    routeKind: "server",
    draftId: null,
    multipleModelSelections: null,
    supportsMultipleModels: false,
    onMultipleModelSelectionsChange: noop,
    activeThread: makeThreadFixture({
      environmentId: overrides.environmentId,
      id: overrides.activeThreadId,
      projectId: ProjectId.make("proj-1"),
      title: threadTitle,
    }),
    activeThreadRuns: [],
    promptHistoryEntries: [],
    forceExpandedOnMobile: false,
    projectSelectionRequired: false,
    phase: "ready",
    canInterrupt: false,
    isSendBusy: false,
    canResume: false,
    sendDisabledReason: null,
    isPreparingWorktree: false,
    canSteer: false,
    bannerItems: [],
    resumeCompactionTokens: null,
    keepFullHistory: false,
    onToggleKeepFullHistory: noop,
    environmentUnavailable: null,
    activePendingApproval: null,
    pendingApprovals: [],
    onHeldRequestIdsChange: noop,
    pendingUserInputs: [],
    activePendingIsResponding: false,
    respondingRequestIds: [],
    runtimeMode: "full-access",
    lockedProvider: null,
    providerCatalogKnown: true,
    activeProjectDefaultModelSelection: null,
    activeProjectId: ProjectId.make("proj-1"),
    compactThreadUnavailable: true,
    compactDisabled: true,
    resolvedTheme: "light",
    settings: {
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
    },
    keybindings: DEFAULT_RESOLVED_KEYBINDINGS,
    getShortcutContext: () => ({
      terminalFocus: false,
      terminalOpen: false,
      modelPickerOpen: false,
      previewFocus: false,
      previewOpen: false,
      isWeb: false,
      isDesktop: true,
    }),
    terminalOpen: false,
    gitCwd: null,
    pullRequestProjectId: null,
    pullRequestRepository: null,
    threadPullRequests: undefined,
    onComposerOverlayHeightChange: noop,
    permissionsShownInStrip: false,
    onPageScrollKeyDown: noop,
    onPageScrollKeyUp: noop,
    onPageScrollRelease: noop,
    editingQueuedAttachments: null,
    onRemoveEditingQueuedAttachment: noop,
    onCompactContext: noop,
    onResume: noop,
    onInterrupt: noop,
    onSelectActivePendingUserInputOption: noop,
    onAdvanceActivePendingUserInput: noop,
    onDismissActivePendingUserInput: noop,
    onPreviousActivePendingUserInputQuestion: noop,
    onChangeActivePendingUserInputCustomAnswer: noop,
    onProviderModelSelect: noop,
    onOpenProviderSetup: noop,
    getModelDisabledReason: () => null,
    handleRuntimeModeChange: noop,
    focusComposer: noop,
    scheduleComposerFocus: noop,
    setThreadError: noop,
    onExpandImage: noop,
    onFileOpen: noop,
    ...rest,
  };
}

afterEach(() => {
  testEnv.primaryEnvironmentId = "local" as EnvironmentId;
  testEnv.desktopToken = "test-desktop-bearer";
  testEnv.refreshTokenCalls = 0;
  testEnv.onRefreshProviders = null;
  testEnv.resetProviders();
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

it("supports frame-0 typing, IME guard, tail retract on error/input, one-way quiet latch, personalization validation, connect modal without auto-scan, and draft transfer on enter", async () => {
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
          companyAccess: { eligible: true, revision: 1 },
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
  await expect
    .poll(() => document.activeElement?.getAttribute("data-testid"))
    .toBe("onboarding-composer-input");
  await expect.element(page.getByTestId("onboarding-model-status")).toHaveAttribute(
    "data-model-status",
    "error",
  );
  await expect.element(page.getByTestId("onboarding-bubble")).toHaveAttribute(
    "data-engaged",
    "true",
  );
  await expect.element(page.getByTestId("onboarding-plush-slot")).toHaveAttribute(
    "data-plush-quiet",
    "false",
  );
  channelsStatus = "disconnected";
  await page.getByTestId("onboarding-model-retry-btn").click();
  await expect.element(page.getByTestId("onboarding-model-status")).not.toBeInTheDocument();
  await expect.element(page.getByTestId("onboarding-bubble")).toHaveAttribute(
    "data-engaged",
    "false",
  );
  await expect.element(page.getByTestId("chief-onboarding-connect-btn")).toBeVisible();
  expect(page.getByTestId("onboarding-send-btn").query()).toBeNull();

  await page.getByTestId("chief-onboarding-customize-btn").click();
  await expect.element(page.getByTestId("chief-personalize-dialog")).toBeVisible();
  await page.getByTestId("chief-onboarding-name").fill("临时取消名");
  await page.getByTestId("chief-personalize-cancel").click();
  await expect.element(page.getByTestId("chief-onboarding-persona-name")).toHaveTextContent("小瞳");
  await expect.element(page.getByTestId("onboarding-plush-slot")).toHaveAttribute(
    "data-plush-quiet",
    "true",
  );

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

  const inputEl = page.getByTestId("onboarding-composer-input").element() as HTMLTextAreaElement;
  await page.getByTestId("onboarding-composer-input").fill("先梳理下周计划");
  await expect.element(page.getByTestId("onboarding-bubble")).toHaveAttribute(
    "data-engaged",
    "true",
  );
  await expect.element(page.getByTestId("chief-onboarding-connect-btn")).toHaveAttribute(
    "data-elevated",
    "true",
  );
  inputEl.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
  inputEl.dispatchEvent(
    new KeyboardEvent("keydown", { key: "Enter", isComposing: true, bubbles: true, cancelable: true }),
  );
  expect(page.getByTestId("onboarding-connect-dialog").query()).toBeNull();
  expect(createdBodies).toHaveLength(0);
  inputEl.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));

  const fileInput = page.getByTestId("onboarding-file-input").element() as HTMLInputElement;
  const dt = new DataTransfer();
  dt.items.add(new File(["hello"], "brief.txt", { type: "text/plain" }));
  Object.defineProperty(fileInput, "files", { value: dt.files, configurable: true });
  fileInput.dispatchEvent(new Event("change", { bubbles: true }));
  await expect.element(page.getByTestId("onboarding-attachments-list")).toBeVisible();
  await page.getByRole("button", { name: "移除 brief.txt" }).click();
  await expect.element(page.getByTestId("onboarding-attachments-list")).not.toBeInTheDocument();

  await page.getByTestId("onboarding-composer-input").fill("");
  await expect.element(page.getByTestId("onboarding-plush-slot")).toHaveAttribute(
    "data-plush-quiet",
    "true",
  );
  await page.getByTestId("onboarding-composer-input").fill("先梳理下周计划");

  await page.getByTestId("chief-onboarding-connect-btn").click();
  await expect.element(page.getByTestId("onboarding-connect-dialog")).toBeVisible();
  await expect.element(page.getByTestId("onboarding-choose-company-btn")).toBeVisible();
  await expect.element(page.getByTestId("onboarding-open-channels-btn")).toBeVisible();
  await page.getByTestId("onboarding-open-channels-btn").click();
  await expect.element(page.getByTestId("onboarding-choose-api-btn")).toBeVisible();
  expect(createdBodies).toHaveLength(0);
  await page.getByTestId("onboarding-connect-back-btn").click();
  await expect.element(page.getByTestId("onboarding-choose-company-btn")).toBeVisible();
  expect(
    document.querySelector('[data-testid="onboarding-connect-dialog"] .xt-badge-card'),
  ).toBeNull();
  await userEvent.keyboard("{Escape}");
  await expect.element(page.getByTestId("onboarding-connect-dialog")).not.toBeInTheDocument();
  await expect
    .poll(() => document.activeElement?.getAttribute("data-testid"))
    .toBe("onboarding-composer-input");
  await expect.element(page.getByTestId("chief-onboarding-persona-name")).toHaveTextContent("小星");

  await page.getByTestId("chief-onboarding-submit").click();
  await expect.element(page.getByTestId("workspace-shell")).toBeVisible();
  expect(completedThreadId).toBe("xtwork-leader-main");
  expect(createdBodies).toHaveLength(1);
  expect(createdBodies[0]?.name).toBe("小星");
  expect(peekOnboardingHandoffSend()).toBeNull();

  const draft = useComposerDraftStore
    .getState()
    .getComposerDraft(scopeThreadRef(testEnv.primaryEnvironmentId!, ThreadId.make("xtwork-leader-main")));
  expect(draft?.prompt).toBe("先梳理下周计划");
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
  const activeRef = scopeThreadRef(testEnv.primaryEnvironmentId!, ThreadId.make("thr-active-work"));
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
    companyAccess: { eligible: true, revision: 1 },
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
  await expect.element(page.getByText("公司模型验证通过")).toBeVisible();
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

  const envId = testEnv.primaryEnvironmentId!;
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
            {...makeChatComposerTestProps({
              composerDraftTarget: threadRef,
              environmentId: envId,
              routeThreadRef: threadRef,
              activeThreadId: threadId,
              providerStatuses: providers,
              activeThreadModelSelection: {
                instanceId: ProviderInstanceId.make("xtworkPi"),
                model: "personal-a/gpt-4o",
              },
              promptRef,
              composerImagesRef: imagesRef,
              composerFilesRef: filesRef,
              composerTerminalContextsRef: terminalRef,
              composerRef,
              onSend,
            })}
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

it("shows WeCom badge only after explicit company choice and returns focus to composer with draft intact and zero auto-send after sync", async () => {
  stubDesktopBridge();
  await page.viewport(1280, 900);

  const signedInFailedState = {
    catalogVersion: "test",
    catalog: [],
    channels: [],
    companyAccess: { eligible: true, revision: 1 },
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
  let companySyncCalls = 0;
  let companyLoginCalls = 0;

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
      if (url.endsWith("/api/xtwork/channels/company/login")) {
        companyLoginCalls += 1;
        return Promise.resolve(jsonResponse({}));
      }
      if (url.endsWith("/api/xtwork/channels/company/sync")) {
        companySyncCalls += 1;
        return new Promise<Response>((resolve) => {
          resolveSync = resolve;
        });
      }
      return Promise.resolve(jsonResponse({}));
    }),
  );

  {
    await page.viewport(320, 568);
    await using _screen = await render(
      <ToastProvider>
        <ChiefNavigatorOnboardingGate enabled>
          <div>READY</div>
        </ChiefNavigatorOnboardingGate>
      </ToastProvider>,
      { router: "/" },
    );

    await expect.element(page.getByTestId("chief-onboarding-connect-btn")).toBeVisible();
    const inputEl = page.getByTestId("onboarding-composer-input").element() as HTMLTextAreaElement;
    await page.getByTestId("onboarding-composer-input").fill("我还没说完");
    inputEl.focus();
    inputEl.setSelectionRange(2, 2);
    await userEvent.keyboard("{Enter}");
    await expect.element(page.getByTestId("onboarding-connect-dialog")).toBeVisible();
    const companyChoiceBtn = page.getByTestId("onboarding-choose-company-btn").element() as HTMLButtonElement;
    companyChoiceBtn.focus();
    const repeatChooseEvent = new KeyboardEvent("keydown", {
      key: "Enter",
      repeat: true,
      bubbles: true,
      cancelable: true,
    });
    companyChoiceBtn.dispatchEvent(repeatChooseEvent);
    expect(repeatChooseEvent.defaultPrevented).toBe(true);
    expect(
      document.querySelector('[data-testid="onboarding-connect-dialog"] .xt-badge-card'),
    ).toBeNull();
    expect(companyLoginCalls).toBe(0);
    expect(companySyncCalls).toBe(0);

    await userEvent.keyboard("{Escape}");
    await expect.element(page.getByTestId("onboarding-connect-dialog")).not.toBeInTheDocument();
    await expect
      .poll(() => document.activeElement?.getAttribute("data-testid"))
      .toBe("onboarding-composer-input");
    expect(inputEl.selectionStart).toBe(2);
    await userEvent.keyboard("A");
    await expect.element(page.getByTestId("onboarding-composer-input")).toHaveValue("我还A没说完");

    await page.getByTestId("chief-onboarding-connect-btn").click();
    await expect.element(page.getByTestId("onboarding-connect-dialog")).toBeVisible();
    await userEvent.keyboard("{Escape}");
    await expect.element(page.getByTestId("onboarding-connect-dialog")).not.toBeInTheDocument();
    await expect
      .poll(() => document.activeElement?.getAttribute("data-testid"))
      .toBe("onboarding-composer-input");
    await userEvent.keyboard("!");
    await expect.element(page.getByTestId("onboarding-composer-input")).toHaveValue("我还A!没说完");

    await page.getByTestId("onboarding-composer-input").fill("");
    (page.getByTestId("chief-onboarding-connect-btn").element() as HTMLElement).focus();
    await userEvent.keyboard("{Enter}");
    await expect.element(page.getByTestId("onboarding-connect-dialog")).toBeVisible();
    await userEvent.keyboard("{Escape}");
    await expect.element(page.getByTestId("onboarding-connect-dialog")).not.toBeInTheDocument();
    await expect
      .poll(() => document.activeElement?.getAttribute("data-testid"))
      .toBe("chief-onboarding-connect-btn");

    await page.getByTestId("onboarding-composer-input").fill("连好模型后再决定发不发");

    await page.getByTestId("chief-onboarding-connect-btn").click();
    await expect.element(page.getByTestId("onboarding-connect-dialog")).toBeVisible();
    expect(
      document.querySelector('[data-testid="onboarding-connect-dialog"] .xt-badge-card'),
    ).toBeNull();
    await page.getByTestId("onboarding-choose-company-btn").click();
    const standaloneCard = document.querySelector<HTMLButtonElement>(
      '[data-testid="onboarding-connect-dialog"] .xt-badge-card',
    );
    expect(standaloneCard?.getAttribute("aria-label")).toContain("点击同步");
    expect(standaloneCard?.getAttribute("aria-label")).not.toContain("拖到模型");

    await page.getByRole("button", { name: "重新同步" }).click();
    await expect.element(page.getByRole("heading", { name: "正在同步公司模型" })).toBeVisible();
    await expect.element(page.getByRole("button", { name: "请稍候…" })).toBeVisible();

    currentChannelsState = signedInReadyState;
    setBuiltInPiModels([["xiaotong-work-team/mix", "混合"]]);
    resolveSync(
      jsonResponse({ state: signedInReadyState, models: [{ id: "mix", name: "混合", enabled: true }] }),
    );
    await expect.element(page.getByTestId("onboarding-connect-dialog")).not.toBeInTheDocument();
    await expect.element(page.getByTestId("onboarding-model-picker-btn")).toBeVisible();
    await expect.element(page.getByTestId("onboarding-send-btn")).not.toBeInTheDocument();
    await expect.element(page.getByTestId("onboarding-model-required-notice")).toBeVisible();
    await expect.element(page.getByTestId("onboarding-composer-input")).toHaveValue(
      "连好模型后再决定发不发",
    );
    await expect
      .poll(() => document.activeElement?.getAttribute("data-testid"))
      .toBe("onboarding-composer-input");
    expect(document.querySelectorAll('[data-slot="toast-root"]')).toHaveLength(0);
    const inputRect = inputEl.getBoundingClientRect();
    expect(
      document
        .elementFromPoint(inputRect.left + 12, inputRect.top + 12)
        ?.getAttribute("data-testid"),
    ).toBe("onboarding-composer-input");
    await expect
      .poll(() => document.querySelector('[data-testid="onboarding-a11y-status"]')?.textContent ?? "")
      .toContain("公司模型验证通过");
    expect(peekOnboardingHandoffSend()).toBeNull();

    await userEvent.keyboard("{Enter}");
    await expect
      .element(page.getByTestId("onboarding-model-option-xiaotong-work-team/mix"))
      .toBeVisible();
    expect(peekOnboardingHandoffSend()).toBeNull();
    await page.getByTestId("onboarding-model-option-xiaotong-work-team/mix").click();
    await expect.element(page.getByTestId("onboarding-send-btn")).toBeVisible();
    await expect.element(page.getByTestId("onboarding-composer-input")).toHaveValue(
      "连好模型后再决定发不发",
    );
    expect(peekOnboardingHandoffSend()).toBeNull();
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
  await page.getByTestId("onboarding-choose-company-btn").click();
  await page.getByRole("button", { name: "重新同步" }).click();
  currentChannelsState = signedInReadyState;
  resolveSync(
    jsonResponse({ state: signedInReadyState, models: [{ id: "mix", name: "混合", enabled: true }] }),
  );
  await expect.element(page.getByTestId("onboarding-connect-dialog")).not.toBeInTheDocument();
  await expect
    .poll(() => document.activeElement?.getAttribute("data-testid"))
    .toBe("onboarding-composer-input");
  expect(peekOnboardingHandoffSend()).toBeNull();
});

it("preserves legacy open, channels, and send draft targets across 503 retries and keeps existing drafts safe without auto-sending on 409", async () => {
  stubDesktopBridge();
  await page.viewport(390, 640);

  const postBodies: Array<Record<string, unknown>> = [];
  let legacyExecuteCalls = 0;
  let resolveSlowPost: ((response: Response) => void) | null = null;
  let nextPostMode: "slow-503" | "ok" | "409" = "slow-503";
  let channelsReadyForSend = false;

  const zeroCounts = {
    total: 0,
    importable: 0,
    updatable: 0,
    importAsCopy: 0,
    alreadyImported: 0,
    empty: 0,
    corrupted: 0,
    rawLines: 0,
    messages: 0,
    archived: 0,
    pinned: 0,
    withRelationships: 0,
  };
  const zeroAttach = {
    totalReferenced: 0,
    importableImages: 0,
    importableFiles: 0,
    missing: 0,
    blockedExternal: 0,
    oversized: 0,
  };

  vi.stubGlobal(
    "fetch",
    vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/api/xtwork/channels/state")) {
        if (channelsReadyForSend) {
          setBuiltInPiModels([["personal-a/gpt-4o", "GPT-4o"]]);
          return Promise.resolve(
            jsonResponse({
              catalogVersion: "test",
              catalog: [],
              channels: [
                {
                  id: "personal-a",
                  name: "个人渠道",
                  provider: "openai",
                  baseUrl: "https://api.example.com/v1",
                  enabled: true,
                  hasCredentials: true,
                  isTeamChannel: false,
                  mixEnabled: false,
                  immutableFields: [],
                  createdAt: 1,
                  updatedAt: 1,
                  models: [{ id: "gpt-4o", name: "GPT-4o", enabled: true }],
                },
              ],
              companyAuth: { phase: "signed-out", revision: 2 },
              oauthSessions: [],
              defaultModelSlug: "personal-a/gpt-4o",
              enabledModelCount: 1,
              zeroChannelState: false,
            }),
          );
        }
        return Promise.resolve(
          jsonResponse({
            catalogVersion: "test",
            catalog: [],
            channels: [],
            companyAuth: { phase: "signed-out", revision: 1 },
            oauthSessions: [],
            defaultModelSlug: null,
            enabledModelCount: 0,
            zeroChannelState: true,
          }),
        );
      }
      if (url.endsWith("/api/xtwork/im/leaders/primary") && (!init?.method || init.method === "GET")) {
        if (nextPostMode === "409" && postBodies.length > 0) {
          return Promise.resolve(
            jsonResponse({
              primaryLeaderId: "leader-existing",
              leader: {
                id: "leader-existing",
                name: "小瞳",
                avatar: "",
                role: "",
                status: "active",
                pinnedThreadId: "xtwork-leader-existing",
                defaultProjectId: null,
                awarenessScope: { kind: "all_local", projectIds: [] },
                ownerDmDesktopGrants: [],
                createdAt: 1,
                updatedAt: 1,
              },
              onboardingRequired: false,
            }),
          );
        }
        return Promise.resolve(
          jsonResponse({ primaryLeaderId: null, leader: null, onboardingRequired: true }),
        );
      }
      if (url.endsWith("/api/xtwork/im/leaders/primary") && init?.method === "POST") {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        postBodies.push(body);
        if (nextPostMode === "slow-503") {
          nextPostMode = "ok";
          return new Promise<Response>((resolve) => {
            resolveSlowPost = resolve;
          });
        }
        if (nextPostMode === "409") {
          return Promise.resolve(
            jsonResponse({ code: "PRIMARY_LEADER_ALREADY_EXISTS", error: "exists" }, 409),
          );
        }
        return Promise.resolve(
          jsonResponse({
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
          }),
        );
      }
      if (url.endsWith("/api/xtwork/legacy-import/sources")) {
        return Promise.resolve(
          jsonResponse({
            sources: [
              {
                sourceDir: "/tmp/fake-legacy",
                label: "小瞳 Work（正式版）",
                sourceKind: "xiaotong-work",
                hasConversations: true,
                hasAgentSessions: false,
                chatConversationCount: 1,
                agentSessionCount: 0,
                indexDiagnostics: [],
                calendarEventCount: 0,
                calendarGroupCount: 0,
                tagCount: 0,
                calendarReminderCount: 0,
              },
            ],
          }),
        );
      }
      if (url.endsWith("/api/xtwork/legacy-import/preview")) {
        return Promise.resolve(
          jsonResponse({
            sourceDir: "/tmp/fake-legacy",
            label: "小瞳 Work（正式版）",
            previewFingerprint: "fp-1",
            targetWorkspace: { projectId: "proj-scratch", title: "无项目工作区", isScratch: true, available: true },
            modelStatus: { hasConfiguredModel: false },
            indexDiagnostics: [],
            counts: {
              chat: { ...zeroCounts, total: 1, importable: 1, rawLines: 2, messages: 2 },
              agent: zeroCounts,
              attachments: zeroAttach,
            },
            sessions: [
              {
                sessionKey: "chat:c1",
                kind: "chat",
                sourceSessionId: "c1",
                title: "春季展览筹备",
                action: "import",
                orphaned: false,
                missingRecordFile: false,
                rawLineCount: 2,
                corruptedLineCount: 0,
                messageCount: 2,
                newMessageCount: 2,
                archived: false,
                pinned: false,
                starred: false,
                hasContextDivider: false,
                attachmentStats: zeroAttach,
                warnings: [],
              },
            ],
            notMigratedNotes: [],
          }),
        );
      }
      if (url.endsWith("/api/xtwork/legacy-import/execute")) {
        legacyExecuteCalls += 1;
        return Promise.resolve(
          jsonResponse({
            sourceDir: "/tmp/fake-legacy",
            label: "小瞳 Work（正式版）",
            targetProjectId: "proj-scratch",
            targetProjectTitle: "无项目工作区",
            indexDiagnostics: [],
            summary: {
              total: 1,
              imported: 1,
              updated: 0,
              importedAsCopy: 0,
              skippedExisting: 0,
              skippedEmpty: 0,
              failed: 0,
              messagesImported: 2,
              rawLinesProcessed: 2,
              corruptedLines: 0,
              attachmentsImported: 0,
              attachmentsMissing: 0,
              attachmentsBlockedExternal: 0,
              warningsCount: 0,
            },
            items: [
              {
                sessionKey: "chat:c1",
                kind: "chat",
                sourceSessionId: "c1",
                title: "春季展览筹备",
                status: "imported",
                threadId: "legacy-chat-111",
                archived: false,
                pinned: false,
                messageCount: 2,
                rawLineCount: 2,
                corruptedLineCount: 0,
                attachmentsImported: 0,
                attachmentsMissing: 0,
                attachmentsBlockedExternal: 0,
                warnings: [],
              },
            ],
          }),
        );
      }
      return Promise.resolve(jsonResponse({}));
    }),
  );

  {
    await using screen = await render(
      <ToastProvider>
        <ChiefNavigatorOnboardingGate enabled>
          <div data-testid="workspace-after-legacy">WORKSPACE_AFTER_LEGACY</div>
        </ChiefNavigatorOnboardingGate>
      </ToastProvider>,
      { router: "/" },
    );

    await expect.element(page.getByTestId("chief-navigator-onboarding")).toBeVisible();
    await page.getByTestId("chief-onboarding-customize-btn").click();
    await page.getByTestId("chief-onboarding-name").fill("阿瞳");
    await page.getByTestId("chief-personalize-save").click();

    await page.getByTestId("chief-onboarding-legacy-import-btn").click();
    await page.getByRole("button", { name: "检测本机旧版目录" }).click();
    await page.getByRole("button", { name: /预览并导入对话/ }).click();
    await page.getByRole("button", { name: /确认导入/ }).click();
    await page.getByRole("button", { name: /打开对话/ }).click();

    await expect.element(page.getByTestId("chief-onboarding-submitting")).toBeVisible();
    expect(postBodies).toHaveLength(1);
    expect(legacyExecuteCalls).toBe(1);

    resolveSlowPost!(new Response(JSON.stringify({ error: "HTTP 503" }), { status: 503 }));
    await expect.element(page.getByTestId("chief-onboarding-error")).toBeVisible();
    const errorText = page.getByTestId("chief-onboarding-error").element().textContent ?? "";
    expect(errorText).toContain("旧版对话已导入");
    expect(errorText).toContain("无需重新导入");
    expect(errorText).not.toContain("本地编辑内容没有丢失");
    await expect.element(page.getByTestId("chief-onboarding-retry-target-btn")).toHaveTextContent(
      "重新打开对话",
    );
    await expect
      .poll(() => document.activeElement?.getAttribute("data-testid"))
      .toBe("chief-onboarding-retry-target-btn");

    const retryBtn = page.getByTestId("chief-onboarding-retry-target-btn").element() as HTMLButtonElement;
    const repeatRetryEvent = new KeyboardEvent("keydown", {
      key: "Enter",
      repeat: true,
      bubbles: true,
      cancelable: true,
    });
    retryBtn.dispatchEvent(repeatRetryEvent);
    expect(repeatRetryEvent.defaultPrevented).toBe(true);
    expect(postBodies).toHaveLength(1);

    await page.getByTestId("chief-onboarding-retry-target-btn").click();
    await expect.element(page.getByTestId("workspace-after-legacy")).toBeVisible();
    expect(legacyExecuteCalls).toBe(1);
    expect(postBodies).toHaveLength(2);
    expect(postBodies[1]?.clientRequestId).toBe(postBodies[0]?.clientRequestId);
    expect(postBodies[1]?.name).toBe("阿瞳");
    await expect
      .poll(() => screen.router?.state.location.pathname)
      .toBe("/local/legacy-chat-111");
  }

  resetLeaderDirectorySnapshotForTests();
  resetModelChannelsStoreForTests();
  postBodies.length = 0;

  {
    await using screen = await render(
      <ToastProvider>
        <ChiefNavigatorOnboardingGate enabled>
          <div data-testid="workspace-after-channels">WORKSPACE_AFTER_CHANNELS</div>
        </ChiefNavigatorOnboardingGate>
      </ToastProvider>,
      { router: "/" },
    );

    await page.getByTestId("chief-onboarding-connect-btn").click();
    await expect.element(page.getByTestId("onboarding-connect-dialog")).toBeVisible();
    await expect.element(page.getByTestId("onboarding-choose-api-btn")).toBeVisible();
    expect(postBodies).toHaveLength(0);
    expect(page.getByTestId("workspace-after-channels").query()).toBeNull();
    expect(screen.router?.state.location.pathname).toBe("/");
    await userEvent.keyboard("{Escape}");
    await expect.element(page.getByTestId("onboarding-connect-dialog")).not.toBeInTheDocument();
    expect(postBodies).toHaveLength(0);
  }

  resetLeaderDirectorySnapshotForTests();
  resetModelChannelsStoreForTests();
  postBodies.length = 0;
  nextPostMode = "slow-503";
  channelsReadyForSend = true;

  {
    const existingRef = scopeThreadRef(
      testEnv.primaryEnvironmentId!,
      ThreadId.make("xtwork-leader-existing"),
    );
    useComposerDraftStore.getState().setPrompt(existingRef, "用户已有草稿不能覆写");

    await using _screen = await render(
      <ToastProvider>
        <TooltipProvider>
          <SidebarProvider>
            <ChiefNavigatorOnboardingGate enabled>
              <div data-testid="workspace-after-starter">WORKSPACE_AFTER_STARTER</div>
            </ChiefNavigatorOnboardingGate>
            <XtworkOnboardingHosts />
            <XtworkHelpMenu />
          </SidebarProvider>
        </TooltipProvider>
      </ToastProvider>,
      { router: "/" },
    );

    await page.getByTestId("onboarding-composer-input").fill("发送我刚写的新问题");
    await expect.element(page.getByTestId("onboarding-send-btn")).toBeEnabled();
    await page.getByTestId("onboarding-send-btn").click();
    nextPostMode = "409";
    resolveSlowPost!(new Response(JSON.stringify({ error: "HTTP 503" }), { status: 503 }));
    await expect.element(page.getByTestId("chief-onboarding-retry-target-btn")).toHaveTextContent(
      "重试发送",
    );
    await expect
      .poll(() => document.activeElement?.getAttribute("data-testid"))
      .toBe("chief-onboarding-retry-target-btn");
    const retryRect = page
      .getByTestId("chief-onboarding-retry-target-btn")
      .element()
      .getBoundingClientRect();
    expect(retryRect.top).toBeGreaterThanOrEqual(0);
    expect(retryRect.bottom).toBeLessThanOrEqual(window.innerHeight);

    await page.getByTestId("chief-onboarding-retry-target-btn").click();
    await expect.element(page.getByTestId("workspace-after-starter")).toBeVisible();
    expect(useComposerDraftStore.getState().getComposerDraft(existingRef)?.prompt).toBe(
      "用户已有草稿不能覆写",
    );
    expect(peekOnboardingHandoffSend()).toBeNull();
    await expect.element(page.getByRole("button", { name: "打开暂存草稿" })).toBeVisible();
    expect(document.querySelectorAll('[data-slot="toast-title"]')).toHaveLength(1);
    await page.getByRole("button", { name: "打开暂存草稿" }).click();
    await expect.element(page.getByTestId("reopened-onboarding-dialog")).toBeVisible();
    await expect.element(page.getByTestId("onboarding-composer-input")).toHaveValue(
      "发送我刚写的新问题",
    );
    await userEvent.keyboard("{Escape}");
    await expect.element(page.getByTestId("reopened-onboarding-dialog")).not.toBeInTheDocument();
    await expect
      .poll(() => document.activeElement?.getAttribute("data-testid"))
      .toBe("sidebar-help-menu-trigger");
  }
});

it("never falls back across model sources on invalid defaults, hides unconfirmed desktop Pi models, and restricts xtwork/standard to genuine dev fallback", () => {
  const companyChannel = {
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
  };
  const personalChannel = {
    id: "personal-a",
    name: "我的渠道",
    provider: "openai",
    baseUrl: "https://api.example.com/v1",
    enabled: true,
    hasCredentials: true,
    isTeamChannel: false,
    mixEnabled: false,
    immutableFields: [],
    createdAt: 1,
    updatedAt: 1,
    models: [{ id: "gpt-4o", name: "GPT-4o", enabled: true }],
  };
  const piProvider = makePiProvider(
    [
      { slug: "xiaotong-work-team/mix", name: "混合", subProvider: "xiaotong-work-team", isCustom: false, capabilities: null },
      { slug: "personal-a/gpt-4o", name: "GPT-4o", subProvider: "personal-a", isCustom: false, capabilities: null },
      { slug: "xtwork/standard", name: "标准", isCustom: false, capabilities: null },
    ],
    "ready",
  );
  const entries = providerInstanceEntriesFor(
    [piProvider],
    {
      ...DEFAULT_SERVER_SETTINGS,
      providerInstances: {
        ...DEFAULT_SERVER_SETTINGS.providerInstances,
        [ProviderInstanceId.make("xtworkPi")]: {
          driver: ProviderDriverKind.make("pi"),
          enabled: true,
          config: {},
        },
      },
    },
    null,
  );
  const verifiedMember = { subject: "u1", userId: 1, name: "Mizu", username: "mizu" };

  const stalePersonalDefaultState = {
    catalogVersion: "test",
    catalog: [],
    channels: [companyChannel],
    companyAccess: { eligible: true, revision: 1 },
    companyAuth: { phase: "signed-in" as const, revision: 2, member: verifiedMember },
    oauthSessions: [],
    defaultModelSlug: "personal-old/deleted",
    enabledModelCount: 1,
    zeroChannelState: false,
  };
  const optsA = resolveOnboardingModelOptions({
    channelsState: stalePersonalDefaultState,
    providerEntries: entries,
    isPrimaryDesktop: true,
    isEn: false,
  });
  const selA = resolveOnboardingModelSelection({
    options: optsA,
    channelsState: stalePersonalDefaultState,
    providerEntries: entries,
    draftSelection: null,
    isPrimaryDesktop: true,
    isEn: false,
  });
  expect(selA.canSend).toBe(false);
  expect(selA.selectedModelUnavailable).toBe(true);
  expect(selA.selectedModelSelection).toBeNull();

  const staleCompanyDefaultState = {
    catalogVersion: "test",
    catalog: [],
    channels: [personalChannel],
    companyAuth: { phase: "signed-out" as const, revision: 2 },
    oauthSessions: [],
    defaultModelSlug: "xiaotong-work-team/mix",
    enabledModelCount: 1,
    zeroChannelState: false,
  };
  const optsB = resolveOnboardingModelOptions({
    channelsState: staleCompanyDefaultState,
    providerEntries: entries,
    isPrimaryDesktop: true,
    isEn: false,
  });
  const selB = resolveOnboardingModelSelection({
    options: optsB,
    channelsState: staleCompanyDefaultState,
    providerEntries: entries,
    draftSelection: null,
    isPrimaryDesktop: true,
    isEn: false,
  });
  expect(selB.canSend).toBe(false);
  expect(selB.selectedModelUnavailable).toBe(true);

  const ambiguousNoDefaultState = {
    catalogVersion: "test",
    catalog: [],
    channels: [companyChannel, personalChannel],
    companyAccess: { eligible: true, revision: 1 },
    companyAuth: { phase: "signed-in" as const, revision: 3, member: verifiedMember },
    oauthSessions: [],
    defaultModelSlug: null,
    enabledModelCount: 2,
    zeroChannelState: false,
  };
  const optsC = resolveOnboardingModelOptions({
    channelsState: ambiguousNoDefaultState,
    providerEntries: entries,
    isPrimaryDesktop: true,
    isEn: false,
  });
  expect(optsC.some((item) => item.model === "xtwork/standard")).toBe(false);
  const selC = resolveOnboardingModelSelection({
    options: optsC,
    channelsState: ambiguousNoDefaultState,
    providerEntries: entries,
    draftSelection: null,
    isPrimaryDesktop: true,
    isEn: false,
  });
  expect(selC.canSend).toBe(false);
  expect(selC.modelSelectionRequired).toBe(true);

  const desktopNullChannelsOpts = resolveOnboardingModelOptions({
    channelsState: null,
    providerEntries: entries,
    isPrimaryDesktop: true,
    isEn: false,
  });
  expect(desktopNullChannelsOpts).toHaveLength(0);

  const genuineDevFallbackState = {
    catalogVersion: "test",
    catalog: [],
    channels: [],
    companyAuth: { phase: "signed-out" as const, revision: 1 },
    oauthSessions: [],
    defaultModelSlug: "xtwork/standard",
    enabledModelCount: 0,
    zeroChannelState: false,
  };
  const optsD = resolveOnboardingModelOptions({
    channelsState: genuineDevFallbackState,
    providerEntries: entries,
    isPrimaryDesktop: true,
    isEn: false,
  });
  expect(optsD.map((item) => item.model)).toEqual(["xtwork/standard"]);
  const selD = resolveOnboardingModelSelection({
    options: optsD,
    channelsState: genuineDevFallbackState,
    providerEntries: entries,
    draftSelection: null,
    isPrimaryDesktop: true,
    isEn: false,
  });
  expect(selD.canSend).toBe(true);
  expect(selD.selectedModelSelection?.model).toBe("xtwork/standard");
});

it("hands off onboarding draft atomically via moveComposerContent and submits once in ChatComposer only after exact model verification, aborting on mismatch or route switch", async () => {
  stubDesktopBridge();
  await page.viewport(1280, 900);

  const readyChannelsState = {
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

  let holdChannelsFetch = false;
  const channelsResolvers: Array<() => void> = [];
  const flushChannelsFetch = () => {
    holdChannelsFetch = false;
    while (channelsResolvers.length > 0) {
      channelsResolvers.shift()?.();
    }
  };
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => {
      if (holdChannelsFetch) {
        await new Promise<void>((resolve) => {
          channelsResolvers.push(resolve);
        });
      }
      return jsonResponse(readyChannelsState);
    }),
  );
  setModelChannelsStoreForTests({ state: readyChannelsState, loaded: true });

  const envId = testEnv.primaryEnvironmentId!;
  const threadId = ThreadId.make("xtwork-leader-handoff");
  const threadRef = scopeThreadRef(envId, threadId);
  const sourceDraftId = resolveOnboardingDraftId({ mode: "initial", environmentId: envId });
  const expectedSelection = {
    instanceId: ProviderInstanceId.make("xtworkPi"),
    model: "personal-b/deepseek-r1",
  };

  useComposerDraftStore.getState().setPrompt(sourceDraftId, "帮我整理今天待办");
  const attachedFile = new File(["todo"], "tasks.txt", { type: "text/plain" });
  useComposerDraftStore.getState().addFiles(sourceDraftId, [
    {
      type: "file",
      id: "handoff-file-1",
      name: "tasks.txt",
      mimeType: "text/plain",
      sizeBytes: 4,
      file: attachedFile,
    },
  ]);

  const defaultRejected = scheduleOnboardingHandoffSend({
    environmentId: envId,
    threadId,
    draftId: null,
    expectedPrompt: "帮我整理今天待办",
    expectedImageIds: [],
    expectedFileIds: ["handoff-file-1"],
    expectedModelSelection: { instanceId: ProviderInstanceId.make("xtworkPi"), model: "default" },
  });
  expect(defaultRejected).toBe("");
  expect(peekOnboardingHandoffSend()).toBeNull();

  const transfer = transferOnboardingDraftToTarget(sourceDraftId, threadRef, expectedSelection);
  expect(transfer.transferred).toBe(true);
  expect(useComposerDraftStore.getState().getComposerDraft(sourceDraftId)).toBeNull();
  expect(useComposerDraftStore.getState().getComposerDraft(threadRef)?.files[0]?.id).toBe(
    "handoff-file-1",
  );

  scheduleOnboardingHandoffSend({
    environmentId: envId,
    threadId,
    draftId: null,
    expectedPrompt: transfer.prompt,
    expectedImageIds: transfer.imageIds,
    expectedFileIds: transfer.fileIds,
    expectedModelSelection: expectedSelection,
  });

  const onSend = vi.fn();
  const scheduleComposerFocus = vi.fn();
  const piReadyProvider = makePiProvider(
    [
      {
        slug: "personal-b/deepseek-r1",
        name: "DeepSeek R1",
        subProvider: "personal-b",
        isCustom: false,
        capabilities: null,
      },
    ],
    "ready",
  );

  function HandoffComposerHarness({
    targetThreadId,
    activeModel,
    multipleModelSelections = null,
  }: {
    readonly targetThreadId: ThreadId;
    readonly activeModel: string;
    readonly multipleModelSelections?: ReadonlyArray<{
      readonly instanceId: ProviderInstanceId;
      readonly model: string;
    }> | null;
  }) {
    const targetRef = scopeThreadRef(envId, targetThreadId);
    const currentDraft = useComposerDraftStore.getState().getComposerDraft(targetRef);
    const promptRef = useRef(currentDraft?.prompt ?? "");
    const imagesRef = useRef<ComposerImageAttachment[]>(currentDraft?.images ?? []);
    const filesRef = useRef<ComposerFileAttachment[]>(currentDraft?.files ?? []);
    const terminalRef = useRef<TerminalContextDraft[]>([]);
    const composerRef = useRef<ChatComposerHandle | null>(null);
    return (
      <ToastProvider>
        <TooltipProvider>
          <ChatComposer
            {...makeChatComposerTestProps({
              composerDraftTarget: targetRef,
              environmentId: envId,
              routeThreadRef: targetRef,
              activeThreadId: targetThreadId,
              multipleModelSelections,
              supportsMultipleModels: multipleModelSelections !== null,
              providerStatuses: [piReadyProvider],
              activeThreadModelSelection: {
                instanceId: ProviderInstanceId.make("xtworkPi"),
                model: activeModel,
              },
              promptRef,
              composerImagesRef: imagesRef,
              composerFilesRef: filesRef,
              composerTerminalContextsRef: terminalRef,
              composerRef,
              onSend,
              scheduleComposerFocus,
            })}
          />
        </TooltipProvider>
      </ToastProvider>
    );
  }

  {
    await using _screen = await render(
      <HandoffComposerHarness targetThreadId={threadId} activeModel="personal-b/deepseek-r1" />,
      { router: "/" },
    );
    await expect.poll(() => onSend.mock.calls.length).toBe(1);
    expect(scheduleComposerFocus).toHaveBeenCalledTimes(1);
    expect(peekOnboardingHandoffSend()).toBeNull();
  }

  onSend.mockClear();
  clearOnboardingHandoffSend();
  const mismatchThreadId = ThreadId.make("xtwork-leader-mismatch");
  const mismatchRef = scopeThreadRef(envId, mismatchThreadId);
  useComposerDraftStore.getState().setPrompt(mismatchRef, "模型变化后不能误发");
  scheduleOnboardingHandoffSend({
    environmentId: envId,
    threadId: mismatchThreadId,
    draftId: null,
    expectedPrompt: "模型变化后不能误发",
    expectedImageIds: [],
    expectedFileIds: [],
    expectedModelSelection: {
      instanceId: ProviderInstanceId.make("xtworkPi"),
      model: "personal-a/other-model",
    },
  });

  {
    await using _screen = await render(
      <HandoffComposerHarness
        targetThreadId={mismatchThreadId}
        activeModel="personal-b/deepseek-r1"
      />,
      { router: "/" },
    );
    await expect.poll(() => peekOnboardingHandoffSend()).toBeNull();
    expect(onSend).not.toHaveBeenCalled();
    expect(useComposerDraftStore.getState().getComposerDraft(mismatchRef)?.prompt).toBe(
      "模型变化后不能误发",
    );
  }

  onSend.mockClear();
  clearOnboardingHandoffSend();
  const strictThreadId = ThreadId.make("xtwork-leader-strict");
  const strictRef = scopeThreadRef(envId, strictThreadId);
  useComposerDraftStore.getState().setPrompt(strictRef, "严格模式只发一次");
  holdChannelsFetch = true;
  setModelChannelsStoreForTests({ state: null, loaded: false });
  scheduleOnboardingHandoffSend({
    environmentId: envId,
    threadId: strictThreadId,
    draftId: null,
    expectedPrompt: "严格模式只发一次",
    expectedImageIds: [],
    expectedFileIds: [],
    expectedModelSelection: expectedSelection,
  });
  {
    await using _screen = await render(
      <StrictMode>
        <HandoffComposerHarness
          targetThreadId={strictThreadId}
          activeModel="personal-b/deepseek-r1"
        />
      </StrictMode>,
      { router: "/" },
    );
    expect(onSend).not.toHaveBeenCalled();
    expect(peekOnboardingHandoffSend()).not.toBeNull();
    flushChannelsFetch();
    await expect.poll(() => onSend.mock.calls.length).toBe(1);
    expect(peekOnboardingHandoffSend()).toBeNull();
  }

  onSend.mockClear();
  clearOnboardingHandoffSend();
  const remountThreadId = ThreadId.make("xtwork-leader-sync-remount");
  const remountRef = scopeThreadRef(envId, remountThreadId);
  useComposerDraftStore.getState().setPrompt(remountRef, "真实卸载同步重挂载不能误发");
  holdChannelsFetch = true;
  setModelChannelsStoreForTests({ state: null, loaded: false });
  scheduleOnboardingHandoffSend({
    environmentId: envId,
    threadId: remountThreadId,
    draftId: null,
    expectedPrompt: "真实卸载同步重挂载不能误发",
    expectedImageIds: [],
    expectedFileIds: [],
    expectedModelSelection: expectedSelection,
  });
  {
    await using screen = await render(
      <HandoffComposerHarness
        key="first-mount"
        targetThreadId={remountThreadId}
        activeModel="personal-b/deepseek-r1"
      />,
      { router: "/" },
    );
    expect(peekOnboardingHandoffSend()).not.toBeNull();
    await screen.rerender(
      <HandoffComposerHarness
        key="second-mount"
        targetThreadId={remountThreadId}
        activeModel="personal-b/deepseek-r1"
      />,
    );
    flushChannelsFetch();
    await expect.poll(() => peekOnboardingHandoffSend()).toBeNull();
    expect(onSend).not.toHaveBeenCalled();
  }

  onSend.mockClear();
  clearOnboardingHandoffSend();
  const multiThreadId = ThreadId.make("xtwork-leader-multi");
  const multiRef = scopeThreadRef(envId, multiThreadId);
  useComposerDraftStore.getState().setPrompt(multiRef, "多模型绝不群发");
  setModelChannelsStoreForTests({ state: readyChannelsState, loaded: true });
  scheduleOnboardingHandoffSend({
    environmentId: envId,
    threadId: multiThreadId,
    draftId: null,
    expectedPrompt: "多模型绝不群发",
    expectedImageIds: [],
    expectedFileIds: [],
    expectedModelSelection: expectedSelection,
  });
  {
    await using _screen = await render(
      <HandoffComposerHarness
        targetThreadId={multiThreadId}
        activeModel="personal-b/deepseek-r1"
        multipleModelSelections={[
          expectedSelection,
          { instanceId: ProviderInstanceId.make("xtworkPi"), model: "xiaotong-work-team/mix" },
        ]}
      />,
      { router: "/" },
    );
    await expect.poll(() => peekOnboardingHandoffSend()).toBeNull();
    expect(onSend).not.toHaveBeenCalled();
    expect(useComposerDraftStore.getState().getComposerDraft(multiRef)?.prompt).toBe(
      "多模型绝不群发",
    );
  }
});

it("uses live edited text and switched model on 503 send retry, waits for in-flight image tasks on workspace leave, hydrates null env without clearing drafts or cross-env leaking, and navigates before revealing workspace", async () => {
  stubDesktopBridge();
  await page.viewport(1280, 900);

  const dualChannelsState = {
    catalogVersion: "test",
    catalog: [],
    channels: [
      {
        id: "personal-a",
        name: "个人渠道",
        provider: "openai",
        baseUrl: "https://api.example.com/v1",
        enabled: true,
        hasCredentials: true,
        isTeamChannel: false,
        mixEnabled: false,
        immutableFields: [],
        createdAt: 1,
        updatedAt: 1,
        models: [{ id: "gpt-4o", name: "GPT-4o", enabled: true }],
      },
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
    companyAccess: { eligible: true, revision: 1 },
    companyAuth: {
      phase: "signed-in" as const,
      revision: 3,
      member: { subject: "u1", userId: 1, name: "Mizu", username: "mizu" },
    },
    oauthSessions: [],
    defaultModelSlug: "personal-a/gpt-4o",
    enabledModelCount: 2,
    zeroChannelState: false,
  };

  let postAttempts = 0;
  let failFirstPost = true;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/api/xtwork/channels/state")) {
        return jsonResponse(dualChannelsState);
      }
      if (url.endsWith("/api/xtwork/im/leaders/primary") && (!init?.method || init.method === "GET")) {
        return jsonResponse({ primaryLeaderId: null, leader: null, onboardingRequired: true });
      }
      if (url.endsWith("/api/xtwork/im/leaders/primary") && init?.method === "POST") {
        postAttempts += 1;
        if (failFirstPost && postAttempts === 1) {
          return jsonResponse({ error: "HTTP 503" }, 503);
        }
        return jsonResponse({
          primaryLeaderId: "leader-live",
          leader: {
            id: "leader-live",
            name: "小瞳",
            avatar: "",
            role: "帮我安排工作、跟进进度、汇总结果",
            status: "active",
            pinnedThreadId: "xtwork-leader-live",
            defaultProjectId: null,
            awarenessScope: { kind: "all_local", projectIds: [] },
            ownerDmDesktopGrants: [],
            createdAt: 1,
            updatedAt: 1,
          },
          threadId: "xtwork-leader-live",
        });
      }
      return jsonResponse({});
    }),
  );

  {
    setBuiltInPiModels([
      ["personal-a/gpt-4o", "GPT-4o"],
      ["xiaotong-work-team/mix", "混合"],
    ]);
    setModelChannelsStoreForTests({ state: dualChannelsState, loaded: true });
    let revealedPathname: string | null = null;
    function RevealProbe({ getPathname }: { readonly getPathname: () => string | undefined }) {
      useEffect(() => {
        revealedPathname = getPathname() ?? null;
      }, [getPathname]);
      return <div data-testid="workspace-live-retry">WORKSPACE_LIVE_RETRY</div>;
    }

    let routerRef: { state: { location: { pathname: string } } } | undefined;
    await using screen = await render(
      <ToastProvider>
        <ChiefNavigatorOnboardingGate enabled>
          <RevealProbe getPathname={() => routerRef?.state.location.pathname} />
        </ChiefNavigatorOnboardingGate>
      </ToastProvider>,
      { router: "/" },
    );
    routerRef = screen.router;

    await expect.element(page.getByTestId("onboarding-composer-input")).toBeVisible();
    await page.getByTestId("onboarding-composer-input").fill("原个人问题");
    await page.getByTestId("onboarding-send-btn").click();
    await expect.element(page.getByTestId("chief-onboarding-retry-target-btn")).toBeVisible();

    await page.getByTestId("onboarding-composer-input").fill("改后的公司问题");
    await page.getByTestId("onboarding-model-picker-btn").click();
    await page.getByTestId("onboarding-model-option-xiaotong-work-team/mix").click();
    await page.getByTestId("chief-onboarding-retry-target-btn").click();

    await expect.element(page.getByTestId("workspace-live-retry")).toBeVisible();
    expect(revealedPathname).toBe("/local/xtwork-leader-live");
    const handoff = peekOnboardingHandoffSend();
    expect(handoff?.expectedPrompt).toBe("改后的公司问题");
    expect(handoff?.expectedModelSelection.model).toBe("xiaotong-work-team/mix");
  }

  resetLeaderDirectorySnapshotForTests();
  resetModelChannelsStoreForTests();
  resetXtworkOnboardingUiForTests();
  useComposerDraftStore.setState({ draftsByThreadKey: {}, draftThreadsByThreadKey: {} });
  failFirstPost = false;
  postAttempts = 0;
  testEnv.primaryEnvironmentId = null;

  {
    setBuiltInPiModels([
      ["personal-a/gpt-4o", "GPT-4o"],
      ["xiaotong-work-team/mix", "混合"],
    ]);
    setModelChannelsStoreForTests({ state: dualChannelsState, loaded: true });
    await using screen = await render(
      <ToastProvider>
        <ChiefNavigatorOnboardingGate enabled>
          <div data-testid="workspace-after-hydrate">WORKSPACE_AFTER_HYDRATE</div>
        </ChiefNavigatorOnboardingGate>
      </ToastProvider>,
      { router: "/" },
    );

    await expect.element(page.getByTestId("onboarding-composer-input")).toBeVisible();
    await page.getByTestId("onboarding-composer-input").fill("首帧输入不丢");
    const fileInput = page.getByTestId("onboarding-file-input").element() as HTMLInputElement;
    const dt = new DataTransfer();
    dt.items.add(new File(["alpha"], "notes.txt", { type: "text/plain" }));
    Object.defineProperty(fileInput, "files", { value: dt.files, configurable: true });
    fileInput.dispatchEvent(new Event("change", { bubbles: true }));
    await expect.element(page.getByTestId("onboarding-attachments-list")).toBeVisible();

    const pendingDraftId = resolveOnboardingDraftId({ mode: "initial", environmentId: null });
    let releaseImage: (() => void) | null = null;
    const slowImageTask = new Promise<void>((resolve) => {
      releaseImage = () => {
        const targetId = resolvePromotedOnboardingDraftId(pendingDraftId);
        useComposerDraftStore.getState().addImages(targetId, [
          {
            type: "image",
            id: "slow-img-1",
            name: "photo.png",
            mimeType: "image/png",
            sizeBytes: 12,
            previewUrl: "blob:slow-img-1",
            file: new File([new Uint8Array([1, 2, 3])], "photo.png", { type: "image/png" }),
          },
        ]);
        resolve();
      };
    });
    trackOnboardingAttachmentTask(pendingDraftId, slowImageTask);

    await page.getByTestId("chief-onboarding-submit").click();
    await expect.element(page.getByTestId("onboarding-workspace-wait-notice")).toBeVisible();
    expect(postAttempts).toBe(0);

    testEnv.primaryEnvironmentId = EnvironmentId.make("env-a");
    await screen.rerender(
      <ToastProvider>
        <ChiefNavigatorOnboardingGate enabled>
          <div data-testid="workspace-after-hydrate">WORKSPACE_AFTER_HYDRATE</div>
        </ChiefNavigatorOnboardingGate>
      </ToastProvider>,
    );

    await expect.element(page.getByTestId("onboarding-workspace-wait-notice")).not.toBeInTheDocument();
    await expect.element(page.getByTestId("onboarding-composer-input")).toHaveValue("首帧输入不丢");
    expect(postAttempts).toBe(0);

    const envADraftId = resolveOnboardingDraftId({
      mode: "initial",
      environmentId: EnvironmentId.make("env-a"),
    });
    expect(useComposerDraftStore.getState().getComposerDraft(envADraftId)?.files).toHaveLength(1);

    await page.getByTestId("chief-onboarding-submit").click();
    expect(postAttempts).toBe(0);
    releaseImage!();
    await expect.element(page.getByTestId("workspace-after-hydrate")).toBeVisible();
    expect(postAttempts).toBe(1);

    const chiefRefA = scopeThreadRef(
      EnvironmentId.make("env-a"),
      ThreadId.make("xtwork-leader-live"),
    );
    const transferred = useComposerDraftStore.getState().getComposerDraft(chiefRefA);
    expect(transferred?.prompt).toBe("首帧输入不丢");
    expect(transferred?.files.map((file) => file.name)).toEqual(["notes.txt"]);
    expect(transferred?.images.map((image) => image.id)).toEqual(["slow-img-1"]);
  }

  resetLeaderDirectorySnapshotForTests();
  resetXtworkOnboardingUiForTests();
  useComposerDraftStore.setState({ draftsByThreadKey: {}, draftThreadsByThreadKey: {} });
  testEnv.primaryEnvironmentId = EnvironmentId.make("env-a");

  {
    await using screen = await render(
      <ToastProvider>
        <ChiefNavigatorOnboardingGate enabled>
          <div data-testid="workspace-env-isolation">WORKSPACE_ENV_ISOLATION</div>
        </ChiefNavigatorOnboardingGate>
      </ToastProvider>,
      { router: "/" },
    );

    await page.getByTestId("onboarding-composer-input").fill("环境A私密草稿");
    testEnv.primaryEnvironmentId = EnvironmentId.make("env-b");
    await screen.rerender(
      <ToastProvider>
        <ChiefNavigatorOnboardingGate enabled>
          <div data-testid="workspace-env-isolation">WORKSPACE_ENV_ISOLATION</div>
        </ChiefNavigatorOnboardingGate>
      </ToastProvider>,
    );

    await expect.element(page.getByTestId("onboarding-composer-input")).toHaveValue("");
    const envADraftId = resolveOnboardingDraftId({
      mode: "initial",
      environmentId: EnvironmentId.make("env-a"),
    });
    expect(useComposerDraftStore.getState().getComposerDraft(envADraftId)?.prompt).toBe(
      "环境A私密草稿",
    );
  }

  resetLeaderDirectorySnapshotForTests();
  resetModelChannelsStoreForTests();
  resetXtworkOnboardingUiForTests();
  useComposerDraftStore.setState({ draftsByThreadKey: {}, draftThreadsByThreadKey: {} });
  failFirstPost = false;
  postAttempts = 0;
  testEnv.primaryEnvironmentId = EnvironmentId.make("local");

  {
    setBuiltInPiModels([
      ["personal-a/gpt-4o", "GPT-4o"],
      ["xiaotong-work-team/mix", "混合"],
    ]);
    setModelChannelsStoreForTests({ state: dualChannelsState, loaded: true });
    await using screen = await render(
      <ToastProvider>
        <ChiefNavigatorOnboardingGate enabled>
          <div data-testid="workspace-after-nav-reject">WORKSPACE_AFTER_NAV_REJECT</div>
        </ChiefNavigatorOnboardingGate>
      </ToastProvider>,
      { router: "/" },
    );

    vi.spyOn(screen.router!, "navigate").mockRejectedValueOnce(new Error("navigation rejected"));
    await expect.element(page.getByTestId("onboarding-composer-input")).toBeVisible();
    await page.getByTestId("onboarding-composer-input").fill("导航失败时不能挂起自动发送");
    await page.getByTestId("onboarding-send-btn").click();

    await expect.element(page.getByTestId("workspace-after-nav-reject")).toBeVisible();
    expect(postAttempts).toBe(1);
    expect(peekOnboardingHandoffSend()).toBeNull();
    const rejectedChiefRef = scopeThreadRef(
      EnvironmentId.make("local"),
      ThreadId.make("xtwork-leader-live"),
    );
    expect(useComposerDraftStore.getState().getComposerDraft(rejectedChiefRef)?.prompt).toBe(
      "导航失败时不能挂起自动发送",
    );
    await expect.element(page.getByText("已保留草稿，未自动发送")).toBeVisible();
  }
});

it("preserves same-name different-content files, keeps reattach replacement, and rejects corrupt images without redundant decode on onboarding drop", async () => {
  stubDesktopBridge();
  await page.viewport(1080, 760);

  const readyChannelsState = {
    catalogVersion: "test",
    catalog: [],
    channels: [
      {
        id: "local-demo",
        name: "我的个人渠道",
        provider: "openai-compatible",
        baseUrl: "http://127.0.0.1:4010/v1",
        enabled: true,
        hasCredentials: true,
        isTeamChannel: false,
        mixEnabled: false,
        immutableFields: [],
        createdAt: 1,
        updatedAt: 1,
        models: [{ id: "lite", name: "轻量", enabled: true }],
      },
    ],
    companyAuth: { phase: "signed-out" as const, revision: 1 },
    oauthSessions: [],
    defaultModelSlug: "local-demo/lite",
    enabledModelCount: 1,
    zeroChannelState: false,
  };

  setBuiltInPiModels([["local-demo/lite", "轻量"]]);
  setModelChannelsStoreForTests({ state: readyChannelsState, loaded: true });

  vi.stubGlobal(
    "fetch",
    vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/api/xtwork/im/leaders/primary") && init?.method === "POST") {
        return Promise.resolve(
          jsonResponse({
            primaryLeaderId: "leader-default",
            leader: makeLeader("leader-default", "小瞳", "xtwork-leader-attachments"),
            threadId: "xtwork-leader-attachments",
          }),
        );
      }
      if (url.endsWith("/api/xtwork/im/leaders/primary")) {
        return Promise.resolve(
          jsonResponse({ primaryLeaderId: null, leader: null, onboardingRequired: true }),
        );
      }
      if (url.endsWith("/api/xtwork/channels/state")) {
        return Promise.resolve(jsonResponse(readyChannelsState));
      }
      return Promise.resolve(jsonResponse({}));
    }),
  );

  const onboardingDraftId = resolveOnboardingDraftId({
    mode: "initial",
    environmentId: EnvironmentId.make("local"),
  });
  useComposerDraftStore.getState().addFiles(onboardingDraftId, [
    {
      type: "file",
      id: "stale-marker-1",
      name: "一份资料.txt",
      mimeType: "text/plain",
      sizeBytes: new Blob(["第一条"]).size,
      file: null,
    },
  ]);

  const decodeSpy = vi.spyOn(window, "createImageBitmap");
  const arrayBufferSpy = vi.spyOn(File.prototype, "arrayBuffer");
  const validPngBytes = Uint8Array.from(
    atob(
      "iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAS0lEQVR4AdyQQQ0AIAhFGW0MYAUjWMOzMaxhFUNpgceJMTfY/uUf4PG0tHk9UXFO1gVnD6GQrqwO6Feri3FQ+xIKUcQQ0CWr+0/wAAAA///IU1ooAAAABklEQVQDAOiDMJEelDJBAAAAAElFTkSuQmCC",
    ),
    (char) => char.charCodeAt(0),
  );

  const dropOnBubble = (files: File[]) => {
    const bubble = document.querySelector<HTMLElement>('[data-testid="onboarding-bubble"]');
    if (!bubble) throw new Error("missing onboarding bubble");
    const transfer = new DataTransfer();
    for (const file of files) transfer.items.add(file);
    bubble.dispatchEvent(
      new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: transfer }),
    );
  };

  await using _screen = await render(
    <ToastProvider>
      <ChiefNavigatorOnboardingGate enabled>
        <div data-testid="workspace-after-attachment-send">WORKSPACE_AFTER_ATTACHMENT_SEND</div>
      </ChiefNavigatorOnboardingGate>
    </ToastProvider>,
    { router: "/" },
  );

  await expect.element(page.getByTestId("onboarding-composer-input")).toBeVisible();
  await page.getByTestId("onboarding-composer-input").fill("先把这两份资料和截图整理一下");

  const firstDoc = new File(["第一条"], "一份资料.txt", { type: "text/plain" });
  const secondDoc = new File(["第二条"], "一份资料.txt", { type: "text/plain" });

  dropOnBubble([firstDoc]);
  await expect
    .poll(() => {
      const draft = useComposerDraftStore.getState().getComposerDraft(onboardingDraftId);
      return {
        count: draft?.files.length ?? 0,
        hasMarker: draft?.files.some((file) => file.id === "stale-marker-1") ?? false,
        hasLiveFile: draft?.files.every((file) => file.file !== null) ?? false,
      };
    })
    .toEqual({ count: 1, hasMarker: false, hasLiveFile: true });

  dropOnBubble([secondDoc]);
  await expect
    .poll(() => useComposerDraftStore.getState().getComposerDraft(onboardingDraftId)?.files.length)
    .toBe(2);
  expect(arrayBufferSpy).not.toHaveBeenCalled();

  const corruptJpg = new File(["no such image"], "图片.jpg", { type: "image/jpeg" });
  const validPng = new File([validPngBytes], "笔记.png", { type: "image/png" });
  const duplicatePng = new File([validPngBytes], "笔记.png", { type: "image/png" });

  dropOnBubble([corruptJpg, validPng, duplicatePng]);

  await expect.element(page.getByText("无法读取图片“图片.jpg”。")).toBeVisible();
  await expect
    .poll(() => useComposerDraftStore.getState().getComposerDraft(onboardingDraftId)?.images.length)
    .toBe(1);
  expect(
    useComposerDraftStore
      .getState()
      .getComposerDraft(onboardingDraftId)
      ?.images.map((image) => image.name),
  ).toEqual(["笔记.png"]);
  expect(document.querySelectorAll('[data-testid^="onboarding-image-chip-"]')).toHaveLength(1);
  expect(decodeSpy).toHaveBeenCalledTimes(2);

  dropOnBubble([new File([validPngBytes], "笔记.png", { type: "image/png" })]);
  await expect
    .poll(() => useComposerDraftStore.getState().getComposerDraft(onboardingDraftId)?.images.length)
    .toBe(1);
  expect(decodeSpy).toHaveBeenCalledTimes(2);

  await page.getByTestId("onboarding-send-btn").click();
  await expect.element(page.getByTestId("workspace-after-attachment-send")).toBeVisible();

  const chiefRef = scopeThreadRef(
    EnvironmentId.make("local"),
    ThreadId.make("xtwork-leader-attachments"),
  );
  const transferred = useComposerDraftStore.getState().getComposerDraft(chiefRef);
  expect(transferred?.prompt).toBe("先把这两份资料和截图整理一下");
  expect(transferred?.images.map((image) => image.name)).toEqual(["笔记.png"]);
  expect(transferred?.files.map((file) => file.name)).toEqual(["一份资料.txt", "一份资料.txt"]);
  expect(await Promise.all((transferred?.files ?? []).map((file) => file.file!.text()))).toEqual([
    "第一条",
    "第二条",
  ]);
  const handoff = peekOnboardingHandoffSend();
  expect(handoff?.expectedImageIds).toEqual(transferred?.images.map((image) => image.id));
  expect(handoff?.expectedFileIds).toEqual(transferred?.files.map((file) => file.id));
});

function makeEmptyChannelsState(eligible = false) {
  return {
    catalogVersion: "test",
    catalog: [],
    channels: [],
    companyAccess: { eligible, revision: eligible ? 1 : 0 },
    companyAuth: { phase: "signed-out" as const, revision: 1 },
    oauthSessions: [],
    defaultModelSlug: null,
    enabledModelCount: 0,
    zeroChannelState: true,
  };
}

it("hides company entry in onboarding for ordinary users while supporting hidden invitation paste and typing", async () => {
  stubDesktopBridge();
  await page.viewport(1280, 900);

  let claimEligible = false;
  let failNextClaim = false;
  let claimCalls = 0;
  let companyApiCalls = 0;

  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/api/xtwork/im/leaders/primary") && (!init?.method || init.method === "GET")) {
        return jsonResponse({ primaryLeaderId: null, leader: null, onboardingRequired: true });
      }
      if (url.endsWith("/api/xtwork/channels/state")) {
        return jsonResponse(makeEmptyChannelsState(claimEligible));
      }
      if (url.endsWith("/api/xtwork/channels/company/claim")) {
        claimCalls += 1;
        if (failNextClaim) {
          failNextClaim = false;
          return jsonResponse({ error: "服务暂时不可用" }, 503);
        }
        claimEligible = true;
        return jsonResponse({
          accepted: true,
          companyAccess: { eligible: true, revision: 1 },
          state: makeEmptyChannelsState(true),
        });
      }
      if (url.endsWith("/api/xtwork/channels/company/login") || url.endsWith("/api/xtwork/channels/company/sync")) {
        companyApiCalls += 1;
        return jsonResponse({});
      }
      return jsonResponse({});
    }),
  );

  const onboardingDraftId = resolveOnboardingDraftId({
    mode: "initial",
    environmentId: EnvironmentId.make("local"),
  });
  let openChannelsCalls = 0;
  let sendDraftCalls = 0;

  await using _screen = await render(
    <ToastProvider>
      <XtworkOnboardingScreen
        mode="initial"
        draftId={onboardingDraftId}
        chiefDraft={{ name: "小瞳", avatar: "", role: "总主管", defaultProjectId: "" }}
        submitting={false}
        onOpenCustomize={() => undefined}
        onOpenLegacyImport={() => undefined}
        onOpenChannels={() => {
          openChannelsCalls += 1;
        }}
        onSendDraft={() => {
          sendDraftCalls += 1;
        }}
        onPrimaryAction={() => undefined}
      />
    </ToastProvider>,
    { router: "/" },
  );

  await expect.element(page.getByTestId("chief-onboarding-connect-btn")).toBeVisible();
  expect(document.body.textContent ?? "").not.toMatch(/公司模型|企业微信|工牌/);

  await page.getByTestId("chief-onboarding-connect-btn").click();
  expect(openChannelsCalls).toBe(0);
  await expect.element(page.getByTestId("onboarding-connect-dialog")).toBeVisible();
  await expect.element(page.getByTestId("onboarding-choose-api-btn")).toBeVisible();
  await expect.element(page.getByTestId("onboarding-choose-oauth-btn")).toBeVisible();
  expect(page.getByTestId("onboarding-choose-company-btn").query()).toBeNull();
  expect(document.body.textContent ?? "").not.toMatch(/公司模型|企业微信|工牌/);
  expect(companyApiCalls).toBe(0);
  await userEvent.keyboard("{Escape}");
  await expect.element(page.getByTestId("onboarding-connect-dialog")).not.toBeInTheDocument();

  const inputEl = page.getByTestId("onboarding-composer-input").element() as HTMLTextAreaElement;
  await page.getByTestId("onboarding-composer-input").fill("我原本写的草稿");
  const fileInput = page.getByTestId("onboarding-file-input").element() as HTMLInputElement;
  const attachDt = new DataTransfer();
  attachDt.items.add(new File(["payload"], "keep-me.txt", { type: "text/plain" }));
  Object.defineProperty(fileInput, "files", { value: attachDt.files, configurable: true });
  fileInput.dispatchEvent(new Event("change", { bubbles: true }));
  await expect.element(page.getByTestId("onboarding-attachments-list")).toBeVisible();

  failNextClaim = true;
  const pasteFailDt = new DataTransfer();
  pasteFailDt.setData("text/plain", COMPANY_INVITATION);
  inputEl.dispatchEvent(
    new ClipboardEvent("paste", { clipboardData: pasteFailDt, bubbles: true, cancelable: true }),
  );
  await expect.element(page.getByTestId("onboarding-claim-error")).toBeVisible();
  expect(page.getByTestId("onboarding-connect-dialog").query()).toBeNull();
  expect(useComposerDraftStore.getState().getComposerDraft(onboardingDraftId)?.prompt).toBe("我原本写的草稿");
  expect(useComposerDraftStore.getState().getComposerDraft(onboardingDraftId)?.files).toHaveLength(1);
  expect(sendDraftCalls).toBe(0);

  const pasteOkDt = new DataTransfer();
  pasteOkDt.setData("text/plain", `${COMPANY_INVITATION}\n`);
  inputEl.dispatchEvent(
    new ClipboardEvent("paste", { clipboardData: pasteOkDt, bubbles: true, cancelable: true }),
  );
  await expect.element(page.getByTestId("onboarding-connect-dialog")).toBeVisible();
  await expect
    .poll(() => document.querySelector('[data-testid="onboarding-connect-dialog"] .xt-badge-card') !== null)
    .toBe(true);
  expect(useComposerDraftStore.getState().getComposerDraft(onboardingDraftId)?.prompt).toBe("我原本写的草稿");
  expect(useComposerDraftStore.getState().getComposerDraft(onboardingDraftId)?.files).toHaveLength(1);
  await userEvent.keyboard("{Escape}");
  await expect.element(page.getByTestId("onboarding-connect-dialog")).not.toBeInTheDocument();

  claimEligible = false;
  await page.getByTestId("onboarding-composer-input").fill(COMPANY_INVITATION);
  expect(
    JSON.stringify(partializeComposerDraftStoreState(useComposerDraftStore.getState())),
  ).not.toContain(COMPANY_INVITATION);

  inputEl.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
  inputEl.dispatchEvent(
    new KeyboardEvent("keydown", { key: "Enter", isComposing: true, bubbles: true, cancelable: true }),
  );
  expect(claimCalls).toBe(2);
  inputEl.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));

  inputEl.dispatchEvent(
    new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
  );
  await expect.element(page.getByTestId("onboarding-connect-dialog")).toBeVisible();
  expect(claimCalls).toBe(3);
  expect(sendDraftCalls).toBe(0);
  expect(useComposerDraftStore.getState().getComposerDraft(onboardingDraftId)?.prompt).toBe("");
  expect(useComposerDraftStore.getState().getComposerDraft(onboardingDraftId)?.files).toHaveLength(1);
  expect(companyApiCalls).toBe(0);
});

it("configures personal API channels in place on the welcome screen, preserves draft and focus across cancel/error/reopen, and sends once with the chosen real model", async () => {
  stubDesktopBridge();
  await page.viewport(360, 640);

  const catalog = [
    {
      type: "deepseek",
      labelZh: "DeepSeek",
      labelEn: "DeepSeek",
      category: "api",
      selectable: true,
      api: "openai-completions",
      defaultBaseUrl: "https://api.deepseek.com/v1",
      urlMode: "base",
      authMode: "bearer-only",
      requiresCodingPlanUserAgent: false,
      supportsFetchModels: true,
      supportsPlanQuota: false,
      verificationTier: "v2-verified",
      verificationNote: "DeepSeek 官方兼容接口",
      presetModels: [
        { id: "deepseek-chat", name: "DeepSeek Chat", enabled: true },
        { id: "deepseek-reasoner", name: "DeepSeek Reasoner", enabled: true },
      ],
    },
  ];

  let failStateOnce = true;
  let failCreateOnce = true;
  let channelsState: Record<string, unknown> = {
    catalogVersion: "pi-1.10.0-v1",
    catalog,
    channels: [],
    companyAccess: { eligible: false, revision: 0 },
    companyAuth: { phase: "signed-out", revision: 1 },
    oauthSessions: [],
    defaultModelSlug: null,
    enabledModelCount: 0,
    zeroChannelState: true,
  };
  const leaderCreateBodies: Array<Record<string, unknown>> = [];
  const createChannelBodies: Array<Record<string, unknown>> = [];

  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/api/xtwork/channels/state")) {
        if (failStateOnce) {
          failStateOnce = false;
          return jsonResponse({ error: "读取渠道状态失败" }, 503);
        }
        return jsonResponse(channelsState);
      }
      if (url.endsWith("/api/xtwork/channels/test") && init?.method === "POST") {
        const body = JSON.parse(String(init.body ?? "{}")) as Record<string, unknown>;
        if (typeof body.baseUrl === "string" && body.baseUrl.startsWith("http://")) {
          return jsonResponse({ error: "仅允许使用 HTTPS 接口地址。" }, 400);
        }
        return jsonResponse({ success: true, message: "连接测试成功" });
      }
      if (url.endsWith("/api/xtwork/channels/create") && init?.method === "POST") {
        const body = JSON.parse(String(init.body ?? "{}")) as Record<string, unknown>;
        if (typeof body.baseUrl === "string" && body.baseUrl.startsWith("http://")) {
          return jsonResponse({ error: "仅允许使用 HTTPS 接口地址。" }, 400);
        }
        createChannelBodies.push(body);
        if (failCreateOnce) {
          failCreateOnce = false;
          return jsonResponse({ error: "API Key 无效，请检查后重试。" }, 400);
        }
        const savedChannel = {
          id: "deepseek-local",
          name: String(body.name || "DeepSeek"),
          provider: String(body.provider || "deepseek"),
          baseUrl: String(body.baseUrl || "https://api.deepseek.com/v1"),
          enabled: true,
          mixEnabled: Boolean(body.mixEnabled),
          models: Array.isArray(body.models) ? body.models : [],
          hasCredentials: true,
          isTeamChannel: false,
          immutableFields: [],
          createdAt: 1,
          updatedAt: 2,
        };
        channelsState = {
          ...channelsState,
          channels: [savedChannel],
          defaultModelSlug: null,
          enabledModelCount: 2,
          zeroChannelState: false,
        };
        setBuiltInPiModels([
          ["deepseek-local/deepseek-chat", "DeepSeek Chat"],
          ["deepseek-local/deepseek-reasoner", "DeepSeek Reasoner"],
        ]);
        return jsonResponse({ channel: savedChannel, state: channelsState });
      }
      if (url.endsWith("/api/xtwork/im/leaders/primary") && (!init?.method || init.method === "GET")) {
        return jsonResponse({ primaryLeaderId: null, leader: null, onboardingRequired: true });
      }
      if (url.endsWith("/api/xtwork/im/leaders/primary") && init?.method === "POST") {
        const body = JSON.parse(String(init.body ?? "{}")) as Record<string, unknown>;
        leaderCreateBodies.push(body);
        return jsonResponse({
          primaryLeaderId: "leader-personal",
          leader: {
            id: "leader-personal",
            name: String(body.name || "小瞳"),
            avatar: String(body.avatar || ""),
            role: String(body.role || ""),
            status: "active",
            pinnedThreadId: "xtwork-leader-personal",
            defaultProjectId: null,
            awarenessScope: { kind: "all_local", projectIds: [] },
            ownerDmDesktopGrants: [],
            createdAt: 1,
            updatedAt: 1,
          },
          threadId: "xtwork-leader-personal",
        });
      }
      return jsonResponse({});
    }),
  );

  await using screen = await render(
    <ToastProvider>
      <ChiefNavigatorOnboardingGate enabled>
        <div data-testid="workspace-after-personal-send">WORKSPACE_READY</div>
      </ChiefNavigatorOnboardingGate>
    </ToastProvider>,
    { router: "/" },
  );

  await expect.element(page.getByTestId("chief-navigator-onboarding")).toBeVisible();
  await expect.element(page.getByTestId("onboarding-plush-slot")).toBeVisible();
  await expect.element(page.getByTestId("onboarding-model-retry-btn")).toBeVisible();

  await page.getByTestId("chief-onboarding-customize-btn").click();
  await page.getByTestId("chief-onboarding-name").fill("阿蓝");
  await page.getByTestId("chief-personalize-save").click();
  await expect.element(page.getByTestId("chief-onboarding-persona-name")).toHaveTextContent("阿蓝");

  const inputEl = page.getByTestId("onboarding-composer-input").element() as HTMLTextAreaElement;
  await page.getByTestId("onboarding-composer-input").fill("先帮我列三项今日重点");
  const fileInput = page.getByTestId("onboarding-file-input").element() as HTMLInputElement;
  const attachDt = new DataTransfer();
  attachDt.items.add(new File(["focus"], "notes.txt", { type: "text/plain" }));
  Object.defineProperty(fileInput, "files", { value: attachDt.files, configurable: true });
  fileInput.dispatchEvent(new Event("change", { bubbles: true }));
  await expect.element(page.getByTestId("onboarding-attachments-list")).toBeVisible();

  inputEl.focus();
  inputEl.setSelectionRange(3, 3);
  await userEvent.keyboard("{Enter}");
  await expect.element(page.getByTestId("onboarding-connect-dialog")).toBeVisible();
  await expect.element(page.getByTestId("onboarding-personal-load-error")).toBeVisible();
  expect(leaderCreateBodies).toHaveLength(0);

  await page.getByTestId("onboarding-personal-retry-btn").click();
  await expect.element(page.getByTestId("onboarding-choose-api-btn")).toBeVisible();
  await expect.element(page.getByTestId("onboarding-choose-oauth-btn")).toBeVisible();
  expect(document.body.textContent ?? "").not.toMatch(/公司模型|企业微信|工牌/);

  await userEvent.keyboard("{Escape}");
  await expect.element(page.getByTestId("onboarding-connect-dialog")).not.toBeInTheDocument();
  await expect.element(page.getByTestId("chief-navigator-onboarding")).toBeVisible();
  expect(leaderCreateBodies).toHaveLength(0);
  expect(screen.router?.state.location.pathname).toBe("/");
  await expect
    .poll(() => document.activeElement?.getAttribute("data-testid"))
    .toBe("onboarding-composer-input");
  expect(inputEl.selectionStart).toBe(3);

  await page.getByTestId("chief-onboarding-connect-btn").click();
  await expect.element(page.getByTestId("onboarding-connect-dialog")).toBeVisible();
  await page.getByTestId("onboarding-choose-api-btn").click();
  await expect.element(page.getByTestId("onboarding-personal-api-form")).toBeVisible();
  expect(page.getByLabelText("接口地址").query()).toBeNull();
  await page.getByLabelText("API Key").fill("sk-temp-unsaved");
  await userEvent.keyboard("{Escape}");
  await expect.element(page.getByTestId("onboarding-channel-discard-alert")).toBeVisible();
  await page.getByTestId("onboarding-channel-discard-confirm-btn").click();
  await expect.element(page.getByTestId("onboarding-connect-dialog")).not.toBeInTheDocument();
  await expect
    .poll(() => document.activeElement?.getAttribute("data-testid"))
    .toBe("onboarding-composer-input");
  await page.getByTestId("chief-onboarding-customize-btn").click();
  await expect.element(page.getByTestId("chief-personalize-dialog")).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(page.getByTestId("chief-personalize-dialog")).not.toBeInTheDocument();

  await page.getByTestId("chief-onboarding-connect-btn").click();
  await page.getByTestId("onboarding-choose-api-btn").click();
  await page.getByLabelText("渠道名称").fill("我的 DeepSeek");
  await page.getByLabelText("API Key").fill("sk-ds-real-123");
  await page.getByTestId("onboarding-channel-advanced-btn").click();
  await page.getByLabelText("接口地址").fill("http://insecure.example.com/v1");
  await page.getByRole("button", { name: "测试连接" }).click();
  await expect.element(page.getByText("仅允许使用 HTTPS 接口地址。")).toBeVisible();
  await page.getByTestId("onboarding-save-channel-btn").click();
  await expect
    .poll(
      () =>
        Array.from(document.querySelectorAll('[role="alert"]')).filter((node) =>
          (node.textContent ?? "").includes("仅允许使用 HTTPS 接口地址。"),
        ).length,
    )
    .toBe(1);
  await page.getByLabelText("接口地址").fill("https://api.deepseek.com/v1");
  await page.getByTestId("onboarding-save-channel-btn").click();
  await expect.element(page.getByText("API Key 无效，请检查后重试。")).toBeVisible();
  await expect.element(page.getByLabelText("渠道名称")).toHaveValue("我的 DeepSeek");
  expect(leaderCreateBodies).toHaveLength(0);

  await page.getByTestId("onboarding-save-channel-btn").click();
  await expect.element(page.getByTestId("onboarding-personal-notice")).toBeVisible();
  await expect
    .element(page.getByTestId("onboarding-select-model-deepseek-local/deepseek-reasoner"))
    .toBeVisible();
  expect(leaderCreateBodies).toHaveLength(0);
  expect(peekOnboardingHandoffSend()).toBeNull();
  expect(createChannelBodies).toHaveLength(2);

  await page.getByTestId("onboarding-select-model-deepseek-local/deepseek-reasoner").click();
  await expect.element(page.getByTestId("onboarding-connect-dialog")).not.toBeInTheDocument();
  await expect.element(page.getByTestId("chief-navigator-onboarding")).toBeVisible();
  await expect.element(page.getByTestId("onboarding-model-picker-btn")).toHaveTextContent(
    "我的 DeepSeek · DeepSeek Reasoner",
  );
  await expect
    .poll(() => document.querySelector('[data-testid="onboarding-a11y-status"]')?.textContent ?? "")
    .toBe("已选择 我的 DeepSeek · DeepSeek Reasoner，当前草稿已保留。");
  await expect.element(page.getByTestId("onboarding-send-btn")).toBeEnabled();
  await expect.element(page.getByTestId("onboarding-composer-input")).toHaveValue(
    "先帮我列三项今日重点",
  );
  await expect.element(page.getByTestId("chief-onboarding-persona-name")).toHaveTextContent("阿蓝");
  await expect
    .poll(() => document.activeElement?.getAttribute("data-testid"))
    .toBe("onboarding-composer-input");
  expect(leaderCreateBodies).toHaveLength(0);
  expect(peekOnboardingHandoffSend()).toBeNull();
  expect(screen.router?.state.location.pathname).toBe("/");

  await page.getByTestId("onboarding-model-picker-btn").click();
  await page.getByTestId("onboarding-model-option-deepseek-local/deepseek-chat").click();
  await expect.element(page.getByTestId("onboarding-model-picker-btn")).toHaveTextContent(
    "我的 DeepSeek · DeepSeek Chat",
  );
  await expect
    .poll(() => document.querySelector('[data-testid="onboarding-a11y-status"]')?.textContent ?? "")
    .toBe("已选择 我的 DeepSeek · DeepSeek Chat，当前草稿已保留。");

  await page.getByTestId("onboarding-model-picker-btn").click();
  await page.getByTestId("onboarding-model-manage-item").click();
  await expect.element(page.getByTestId("onboarding-connect-dialog")).toBeVisible();
  await expect
    .element(page.getByTestId("onboarding-select-model-deepseek-local/deepseek-chat"))
    .toBeVisible();
  await page.getByTestId("onboarding-select-model-deepseek-local/deepseek-chat").click();
  await expect.element(page.getByTestId("onboarding-model-picker-btn")).toHaveTextContent(
    "我的 DeepSeek · DeepSeek Chat",
  );
  expect(leaderCreateBodies).toHaveLength(0);
  expect(peekOnboardingHandoffSend()).toBeNull();

  await page.getByTestId("onboarding-send-btn").click();
  await expect.element(page.getByTestId("workspace-after-personal-send")).toBeVisible();
  expect(leaderCreateBodies).toHaveLength(1);
  expect(leaderCreateBodies[0]?.name).toBe("阿蓝");
  expect(leaderCreateBodies[0]?.modelSelection).toMatchObject({
    model: "deepseek-local/deepseek-chat",
  });
  const handoff = peekOnboardingHandoffSend();
  expect(handoff?.expectedPrompt).toBe("先帮我列三项今日重点");
  expect(handoff?.expectedModelSelection.model).toBe("deepseek-local/deepseek-chat");
  expect(handoff?.expectedFileIds).toHaveLength(1);
});

it("cancels late pending oauth/start sessions across Esc, back, switch, and unmount, and serializes oauth/status polling without reverting succeeded state", async () => {
  const openExternal = vi.fn(async () => true);
  stubDesktopBridge();
  (window.desktopBridge as unknown as { openExternal: typeof openExternal }).openExternal =
    openExternal;
  await page.viewport(1280, 900);

  let stateFetches = 0;
  let oauthReady = false;
  const cancelledIds: string[] = [];
  const startResolvers: Array<(resp: Response) => void> = [];
  const statusCallsBySession = new Map<string, number>();
  const statusResolvers: Array<(resp: Response) => void> = [];
  let startCount = 0;
  const leaderCreateBodies: Array<Record<string, unknown>> = [];

  const buildState = () => ({
    catalogVersion: "pi-1.10.0-v1",
    catalog: [
      {
        type: "openai-codex",
        labelZh: "ChatGPT Codex 订阅",
        labelEn: "ChatGPT Codex",
        category: "oauth",
        selectable: true,
        api: "openai-codex-responses",
        defaultBaseUrl: "",
        urlMode: "oauth-managed",
        authMode: "oauth-codex",
        oauthProvider: "openai-codex",
        requiresCodingPlanUserAgent: false,
        supportsFetchModels: false,
        supportsPlanQuota: true,
        verificationTier: "v2-verified",
        verificationNote: "Codex OAuth",
        presetModels: [{ id: "gpt-5.3-codex", name: "GPT-5.3 Codex", enabled: true }],
      },
      {
        type: "github-copilot",
        labelZh: "GitHub Copilot 订阅",
        labelEn: "GitHub Copilot",
        category: "oauth",
        selectable: true,
        api: "openai-completions",
        defaultBaseUrl: "",
        urlMode: "oauth-managed",
        authMode: "oauth-copilot",
        oauthProvider: "github-copilot",
        requiresCodingPlanUserAgent: false,
        supportsFetchModels: false,
        supportsPlanQuota: true,
        verificationTier: "v2-verified",
        verificationNote: "Copilot OAuth",
        presetModels: [{ id: "gpt-5", name: "GPT-5", enabled: true }],
      },
      {
        type: "xai",
        labelZh: "xAI Grok 订阅",
        labelEn: "xAI Grok",
        category: "oauth",
        selectable: true,
        api: "openai-completions",
        defaultBaseUrl: "",
        urlMode: "oauth-managed",
        authMode: "oauth-xai",
        oauthProvider: "xai",
        requiresCodingPlanUserAgent: false,
        supportsFetchModels: false,
        supportsPlanQuota: false,
        verificationTier: "v2-verified",
        verificationNote: "xAI OAuth",
        presetModels: [{ id: "grok-4", name: "Grok 4", enabled: true }],
      },
    ],
    channels: oauthReady
      ? [
          {
            id: "xai-oauth-1",
            name: "xAI Grok 订阅",
            provider: "xai",
            baseUrl: "",
            enabled: true,
            mixEnabled: false,
            models: [{ id: "grok-4", name: "Grok 4", enabled: true }],
            hasCredentials: true,
            isTeamChannel: false,
            immutableFields: [],
            accountLabel: "grok@example.com",
            createdAt: 1,
            updatedAt: 2,
          },
        ]
      : [],
    companyAccess: { eligible: false, revision: 0 },
    companyAuth: { phase: "signed-out", revision: 1 },
    oauthSessions: [],
    defaultModelSlug: oauthReady ? "xai-oauth-1/grok-4" : null,
    enabledModelCount: oauthReady ? 1 : 0,
    zeroChannelState: !oauthReady,
  });

  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/api/xtwork/im/leaders/primary") && (!init?.method || init.method === "GET")) {
        return jsonResponse({ primaryLeaderId: null, leader: null, onboardingRequired: true });
      }
      if (url.endsWith("/api/xtwork/im/leaders/primary") && init?.method === "POST") {
        leaderCreateBodies.push(JSON.parse(String(init.body ?? "{}")) as Record<string, unknown>);
        return jsonResponse({});
      }
      if (url.endsWith("/api/xtwork/channels/state")) {
        stateFetches += 1;
        return jsonResponse(buildState());
      }
      if (url.endsWith("/api/xtwork/channels/oauth/start") && init?.method === "POST") {
        startCount += 1;
        if (startCount === 2) {
          return jsonResponse({
            session: {
              sessionId: "sess-fresh",
              provider: "github-copilot",
              method: "device_code",
              phase: "awaiting_user",
              userCode: "FRESH-8888",
              verificationUri: "https://github.com/login/device",
              updatedAt: Date.now(),
            },
          });
        }
        if (startCount === 5) {
          return jsonResponse({
            session: {
              sessionId: "sess-poll",
              provider: "xai",
              method: "device_code",
              phase: "awaiting_user",
              userCode: "POLL-1001",
              verificationUri: "https://x.ai/device",
              updatedAt: Date.now(),
            },
          });
        }
        return await new Promise<Response>((resolve) => {
          startResolvers.push(resolve);
        });
      }
      if (url.includes("/api/xtwork/channels/oauth/status")) {
        const sid = new URL(url, "http://localhost").searchParams.get("sessionId") ?? "";
        const nextCount = (statusCallsBySession.get(sid) ?? 0) + 1;
        statusCallsBySession.set(sid, nextCount);
        if (sid === "sess-poll" && nextCount === 1) {
          return await new Promise<Response>((resolve) => {
            statusResolvers.push(resolve);
          });
        }
        if (sid === "sess-poll" && nextCount === 2) {
          oauthReady = true;
          setBuiltInPiModels([["xai-oauth-1/grok-4", "Grok 4"]]);
          return jsonResponse({
            session: {
              sessionId: "sess-poll",
              provider: "xai",
              channelId: "xai-oauth-1",
              method: "device_code",
              phase: "succeeded",
              accountLabel: "grok@example.com",
              availableModelCount: 1,
              updatedAt: Date.now(),
            },
          });
        }
        return jsonResponse({
          session: {
            sessionId: sid,
            provider: "github-copilot",
            method: "device_code",
            phase: "awaiting_user",
            userCode: "FRESH-8888",
            verificationUri: "https://github.com/login/device",
            updatedAt: Date.now(),
          },
        });
      }
      if (url.endsWith("/api/xtwork/channels/oauth/cancel") && init?.method === "POST") {
        const body = JSON.parse(String(init.body ?? "{}")) as { sessionId?: string };
        if (body.sessionId) cancelledIds.push(body.sessionId);
        return jsonResponse({ ok: true });
      }
      return jsonResponse({});
    }),
  );

  {
    await using _screen = await render(
      <ToastProvider>
        <ChiefNavigatorOnboardingGate enabled>
          <div data-testid="workspace-oauth">WORKSPACE</div>
        </ChiefNavigatorOnboardingGate>
      </ToastProvider>,
      { router: "/" },
    );

    await expect.element(page.getByTestId("chief-onboarding-connect-btn")).toBeVisible();
    await page.getByTestId("chief-onboarding-connect-btn").click();
    await page.getByTestId("onboarding-choose-oauth-btn").click();
    await page.getByRole("button", { name: "开始授权登录" }).click();
    await expect.poll(() => startResolvers.length).toBe(1);

    await userEvent.keyboard("{Escape}");
    await expect.element(page.getByTestId("onboarding-connect-dialog")).not.toBeInTheDocument();
    expect(cancelledIds).toEqual([]);

    await page.getByTestId("chief-onboarding-connect-btn").click();
    await page.getByTestId("onboarding-choose-oauth-btn").click();
    await page.getByTestId("onboarding-oauth-provider-github-copilot").click();
    await page.getByRole("button", { name: "开始授权登录" }).click();
    await expect.element(page.getByTestId("oauth-user-code")).toHaveTextContent("FRESH-8888");

    startResolvers[0]!(
      jsonResponse({
        session: {
          sessionId: "sess-stale-esc",
          provider: "openai-codex",
          method: "browser",
          phase: "awaiting_user",
          authUrl: "https://stale.example/auth",
          updatedAt: Date.now(),
        },
      }),
    );
    await expect.poll(() => cancelledIds).toEqual(["sess-stale-esc"]);
    expect(openExternal).not.toHaveBeenCalledWith("https://stale.example/auth");
    await expect.element(page.getByTestId("oauth-user-code")).toHaveTextContent("FRESH-8888");

    await page.getByTestId("onboarding-oauth-provider-xai").click();
    await expect.poll(() => cancelledIds).toEqual(["sess-stale-esc", "sess-fresh"]);

    await page.getByRole("button", { name: "开始授权登录" }).click();
    await expect.poll(() => startResolvers.length).toBe(2);
    await page.getByTestId("onboarding-connect-back-btn").click();
    await expect.element(page.getByTestId("onboarding-choose-oauth-btn")).toBeVisible();
    startResolvers[1]!(
      jsonResponse({
        session: {
          sessionId: "sess-stale-back",
          provider: "xai",
          method: "device_code",
          phase: "awaiting_user",
          updatedAt: Date.now(),
        },
      }),
    );
    await expect
      .poll(() => cancelledIds)
      .toEqual(["sess-stale-esc", "sess-fresh", "sess-stale-back"]);

    await page.getByTestId("onboarding-choose-oauth-btn").click();
    await page.getByTestId("onboarding-oauth-provider-xai").click();
    const stateFetchesBeforeStaleDone = stateFetches;
    await page.getByRole("button", { name: "开始授权登录" }).click();
    await expect.poll(() => startResolvers.length).toBe(3);
    await page.getByTestId("onboarding-oauth-provider-github-copilot").click();
    startResolvers[2]!(
      jsonResponse({
        session: {
          sessionId: "sess-stale-already-succeeded",
          provider: "xai",
          method: "device_code",
          phase: "succeeded",
          accountLabel: "late@example.com",
          updatedAt: Date.now(),
        },
      }),
    );
    await new Promise((resolve) => window.setTimeout(resolve, 60));
    expect(cancelledIds).toEqual(["sess-stale-esc", "sess-fresh", "sess-stale-back"]);
    expect(stateFetches).toBe(stateFetchesBeforeStaleDone);
    expect(page.getByTestId("oauth-login-succeeded").query()).toBeNull();

    await page.getByTestId("onboarding-oauth-provider-xai").click();
    await page.getByRole("button", { name: "开始授权登录" }).click();
    await expect.element(page.getByTestId("oauth-user-code")).toHaveTextContent("POLL-1001");

    await expect.poll(() => statusResolvers.length, { timeout: 3000 }).toBe(1);
    await new Promise((resolve) => window.setTimeout(resolve, 1250));
    expect(statusCallsBySession.get("sess-poll")).toBe(1);

    const stateFetchesBeforeSuccess = stateFetches;
    statusResolvers[0]!(jsonResponse({ error: "transient" }, 503));

    await expect.element(page.getByTestId("oauth-login-succeeded"), { timeout: 3000 }).toBeVisible();
    await expect.element(page.getByTestId("onboarding-oauth-done-btn")).toBeVisible();
    await expect.poll(() => stateFetches).toBe(stateFetchesBeforeSuccess + 1);
    await new Promise((resolve) => window.setTimeout(resolve, 1250));
    expect(statusCallsBySession.get("sess-poll")).toBe(2);
    expect(stateFetches).toBe(stateFetchesBeforeSuccess + 1);
    await expect.element(page.getByTestId("onboarding-oauth-done-btn")).toBeVisible();

    await page.getByTestId("onboarding-oauth-done-btn").click();
    await expect.element(page.getByTestId("onboarding-connect-dialog")).not.toBeInTheDocument();
    await expect.element(page.getByTestId("onboarding-model-picker-btn")).toHaveTextContent(
      "xAI Grok 订阅 · Grok 4",
    );
    expect(leaderCreateBodies).toHaveLength(0);
    expect(cancelledIds).toEqual(["sess-stale-esc", "sess-fresh", "sess-stale-back"]);
  }

  resetLeaderDirectorySnapshotForTests();
  resetModelChannelsStoreForTests();
  oauthReady = false;

  {
    const screen = await render(
      <ToastProvider>
        <ChiefNavigatorOnboardingGate enabled>
          <div>WORKSPACE</div>
        </ChiefNavigatorOnboardingGate>
      </ToastProvider>,
      { router: "/" },
    );
    await expect.element(page.getByTestId("chief-onboarding-connect-btn")).toBeVisible();
    await page.getByTestId("chief-onboarding-connect-btn").click();
    await page.getByTestId("onboarding-choose-oauth-btn").click();
    await page.getByRole("button", { name: "开始授权登录" }).click();
    await expect.poll(() => startResolvers.length).toBe(4);
    await screen.unmount();

    startResolvers[3]!(
      jsonResponse({
        session: {
          sessionId: "sess-stale-unmount",
          provider: "openai-codex",
          method: "browser",
          phase: "awaiting_user",
          updatedAt: Date.now(),
        },
      }),
    );
    await expect
      .poll(() => cancelledIds)
      .toEqual(["sess-stale-esc", "sess-fresh", "sess-stale-back", "sess-stale-unmount"]);
  }
});

it("keeps chat readiness and banner free of company copy and supports hidden invitation paste and typed submit in regular ChatComposer", async () => {
  stubDesktopBridge();
  await page.viewport(1280, 900);

  const envId = EnvironmentId.make("local");
  const threadId = ThreadId.make("thread-hidden-badge");
  const threadRef = scopeThreadRef(envId, threadId);
  const store = useComposerDraftStore.getState();
  store.setPrompt(threadRef, "原有普通聊天草稿");
  const keepFile = new File(["attached"], "keep-chat.txt", { type: "text/plain" });
  store.addFiles(threadRef, [
    {
      type: "file",
      id: "chat-keep-file-1",
      name: "keep-chat.txt",
      mimeType: "text/plain",
      sizeBytes: keepFile.size,
      file: keepFile,
    },
  ]);

  let eligible = false;
  let claimCalls = 0;
  let companyLoginCalls = 0;

  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/api/xtwork/channels/state")) {
        return jsonResponse(makeEmptyChannelsState(eligible));
      }
      if (url.endsWith("/api/xtwork/channels/company/claim")) {
        claimCalls += 1;
        eligible = true;
        return jsonResponse({
          accepted: true,
          companyAccess: { eligible: true, revision: 1 },
          state: makeEmptyChannelsState(true),
        });
      }
      if (url.endsWith("/api/xtwork/channels/company/login")) {
        companyLoginCalls += 1;
        return jsonResponse({});
      }
      return jsonResponse({});
    }),
  );

  const onSend = vi.fn();
  const noop = () => {};

  function RegularChatHarness() {
    const promptRef = useRef("原有普通聊天草稿");
    const imagesRef = useRef<ComposerImageAttachment[]>([]);
    const filesRef = useRef<ComposerFileAttachment[]>([]);
    const terminalRef = useRef<TerminalContextDraft[]>([]);
    const composerRef = useRef<ChatComposerHandle | null>(null);
    return (
      <ToastProvider>
        <TooltipProvider>
          <XtworkZeroChannelBanner
            environmentId={envId}
            onDismiss={noop}
            status={makePiProvider([], "warning")}
          />
          <ChatComposer
            {...makeChatComposerTestProps({
              composerDraftTarget: threadRef,
              environmentId: envId,
              routeThreadRef: threadRef,
              activeThreadId: threadId,
              threadTitle: "普通对话",
              providerStatuses: [
                makePiProvider(
                  [{ slug: "default", name: "小瞳 默认", isCustom: false, capabilities: null }],
                  "warning",
                ),
              ],
              activeThreadModelSelection: null,
              promptRef,
              composerImagesRef: imagesRef,
              composerFilesRef: filesRef,
              composerTerminalContextsRef: terminalRef,
              composerRef,
              onSend,
            })}
          />
        </TooltipProvider>
      </ToastProvider>
    );
  }

  await using _screen = await render(<RegularChatHarness />, { router: "/local/thread-hidden-badge" });

  await expect.element(page.getByTestId("xtwork-zero-channel-banner")).toBeVisible();
  await expect.element(page.getByTestId("xtwork-composer-readiness-bar")).toBeVisible();
  expect(page.getByTestId("readiness-toggle-setup").query()).toBeNull();
  expect(document.body.textContent ?? "").not.toMatch(/企业微信|工牌|公司模型|公司团队/);

  const editor = page.getByTestId("composer-editor").element() as HTMLElement;
  const pasteDt = new DataTransfer();
  pasteDt.setData("text/plain", COMPANY_INVITATION);
  editor.dispatchEvent(
    new ClipboardEvent("paste", { clipboardData: pasteDt, bubbles: true, cancelable: true }),
  );

  await expect.poll(() => document.querySelector(".xt-badge-card") !== null).toBe(true);
  expect(claimCalls).toBe(1);
  expect(companyLoginCalls).toBe(0);
  expect(onSend).not.toHaveBeenCalled();
  expect(useComposerDraftStore.getState().getComposerDraft(threadRef)?.prompt).toBe("原有普通聊天草稿");
  expect(useComposerDraftStore.getState().getComposerDraft(threadRef)?.files.map((f) => f.name)).toEqual([
    "keep-chat.txt",
  ]);

  await userEvent.keyboard("{Escape}");
  await expect.poll(() => document.querySelector(".xt-badge-card") === null).toBe(true);

  eligible = false;
  useComposerDraftStore.getState().setPrompt(threadRef, COMPANY_INVITATION);
  await expect.poll(() => editor.textContent?.trim()).toBe(COMPANY_INVITATION);
  expect(
    JSON.stringify(partializeComposerDraftStoreState(useComposerDraftStore.getState())),
  ).not.toContain(COMPANY_INVITATION);
  editor.focus();
  await userEvent.keyboard("{Enter}");

  await expect.poll(() => document.querySelector(".xt-badge-card") !== null).toBe(true);
  expect(claimCalls).toBe(2);
  expect(companyLoginCalls).toBe(0);
  expect(onSend).not.toHaveBeenCalled();
  expect(useComposerDraftStore.getState().getComposerDraft(threadRef)?.prompt).toBe("");
  expect(useComposerDraftStore.getState().getComposerDraft(threadRef)?.files.map((f) => f.name)).toEqual([
    "keep-chat.txt",
  ]);
});

it("provides masked in-place invitation feedback, deduplicates in-flight pastes, cancels stale responses without hijacking, and retries cleanly in onboarding and ChatComposer", async () => {
  stubDesktopBridge();
  await page.viewport(1280, 900);

  interface DeferredClaim {
    readonly signal: AbortSignal | null | undefined;
    readonly resolve: (response: Response) => void;
  }

  let eligible = false;
  let claimCalls = 0;
  const deferredClaims: DeferredClaim[] = [];

  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/api/xtwork/im/leaders/primary") && (!init?.method || init.method === "GET")) {
        return jsonResponse({ primaryLeaderId: null, leader: null, onboardingRequired: true });
      }
      if (url.endsWith("/api/xtwork/channels/state")) {
        return jsonResponse(makeEmptyChannelsState(eligible));
      }
      if (url.endsWith("/api/xtwork/channels/company/claim")) {
        claimCalls += 1;
        return await new Promise<Response>((resolve) => {
          deferredClaims.push({ signal: init?.signal, resolve });
        });
      }
      return jsonResponse({});
    }),
  );

  const onboardingDraftId = resolveOnboardingDraftId({
    mode: "initial",
    environmentId: EnvironmentId.make("local"),
  });

  await using onboardingScreen = await render(
    <ToastProvider>
      <XtworkOnboardingScreen
        mode="initial"
        draftId={onboardingDraftId}
        chiefDraft={{ name: "小瞳", avatar: "", role: "总主管", defaultProjectId: "" }}
        submitting={false}
        onOpenCustomize={() => undefined}
        onOpenLegacyImport={() => undefined}
        onOpenChannels={() => undefined}
        onSendDraft={() => undefined}
        onPrimaryAction={() => undefined}
      />
    </ToastProvider>,
    { router: "/" },
  );

  expect(page.getByTestId("invitation-claim-feedback").query()).toBeNull();
  const inputEl = page.getByTestId("onboarding-composer-input").element() as HTMLTextAreaElement;
  await page.getByTestId("onboarding-composer-input").fill("保留这段文字和选区");
  inputEl.setSelectionRange(2, 6);
  const fileInput = page.getByTestId("onboarding-file-input").element() as HTMLInputElement;
  const attachDt = new DataTransfer();
  attachDt.items.add(new File(["payload"], "keep-selection.txt", { type: "text/plain" }));
  Object.defineProperty(fileInput, "files", { value: attachDt.files, configurable: true });
  fileInput.dispatchEvent(new Event("change", { bubbles: true }));
  await expect.element(page.getByTestId("onboarding-attachments-list")).toBeVisible();

  const pasteDt1 = new DataTransfer();
  pasteDt1.setData("text/plain", COMPANY_INVITATION);
  inputEl.dispatchEvent(
    new ClipboardEvent("paste", { clipboardData: pasteDt1, bubbles: true, cancelable: true }),
  );

  await expect.poll(() => claimCalls).toBe(1);
  await expect.element(page.getByTestId("invitation-claim-feedback")).toBeVisible();
  await expect.element(page.getByTestId("invitation-claim-mask")).toBeVisible();
  expect(page.getByTestId("invitation-claim-feedback").element().textContent ?? "").not.toContain(
    COMPANY_INVITATION,
  );
  expect(document.querySelectorAll('[role="status"]').length).toBeLessThanOrEqual(2);
  expect(inputEl.value).toBe("保留这段文字和选区");
  expect(inputEl.selectionStart).toBe(2);
  expect(inputEl.selectionEnd).toBe(6);

  await expect.element(page.getByTestId("invitation-claim-cancel-btn")).toBeVisible();
  const pasteDup = new DataTransfer();
  pasteDup.setData("text/plain", COMPANY_INVITATION);
  inputEl.dispatchEvent(
    new ClipboardEvent("paste", { clipboardData: pasteDup, bubbles: true, cancelable: true }),
  );
  expect(claimCalls).toBe(1);

  await page.getByTestId("invitation-claim-cancel-btn").click();
  await expect.element(page.getByTestId("invitation-claim-feedback")).not.toBeInTheDocument();
  expect(deferredClaims[0]?.signal?.aborted).toBe(true);

  eligible = true;
  deferredClaims[0]?.resolve(
    jsonResponse({
      accepted: true,
      companyAccess: { eligible: true, revision: 1 },
      state: makeEmptyChannelsState(true),
    }),
  );
  await new Promise((resolve) => window.setTimeout(resolve, 40));
  expect(page.getByTestId("onboarding-connect-dialog").query()).toBeNull();
  eligible = false;

  const partialDt = new DataTransfer();
  partialDt.setData("text/plain", "普通片段文本");
  inputEl.dispatchEvent(
    new ClipboardEvent("paste", { clipboardData: partialDt, bubbles: true, cancelable: true }),
  );
  expect(claimCalls).toBe(1);

  const pasteFail = new DataTransfer();
  pasteFail.setData("text/plain", COMPANY_INVITATION);
  inputEl.dispatchEvent(
    new ClipboardEvent("paste", { clipboardData: pasteFail, bubbles: true, cancelable: true }),
  );
  await expect.poll(() => claimCalls).toBe(2);
  deferredClaims[1]?.resolve(jsonResponse({ error: "服务暂时不可用" }, 503));
  await expect.element(page.getByTestId("onboarding-claim-error")).toBeVisible();
  expect(page.getByTestId("onboarding-connect-dialog").query()).toBeNull();

  await page.getByTestId("invitation-claim-retry-btn").click();
  await expect.poll(() => claimCalls).toBe(3);
  eligible = true;
  deferredClaims[2]?.resolve(
    jsonResponse({
      accepted: true,
      companyAccess: { eligible: true, revision: 1 },
      state: makeEmptyChannelsState(true),
    }),
  );
  await expect.element(page.getByTestId("onboarding-connect-dialog")).toBeVisible();
  expect(useComposerDraftStore.getState().getComposerDraft(onboardingDraftId)?.prompt).toBe(
    "保留这段文字和选区",
  );
  expect(useComposerDraftStore.getState().getComposerDraft(onboardingDraftId)?.files).toHaveLength(1);
  await onboardingScreen[Symbol.asyncDispose]();

  eligible = false;
  const envId = EnvironmentId.make("local");
  const threadId = ThreadId.make("thread-claim-feedback");
  const threadRef = scopeThreadRef(envId, threadId);
  const store = useComposerDraftStore.getState();
  store.setPrompt(threadRef, "主会话原草稿");
  const chatFile = new File(["chat"], "chat-keep.txt", { type: "text/plain" });
  store.addFiles(threadRef, [
    {
      type: "file",
      id: "chat-keep-file-feedback",
      name: "chat-keep.txt",
      mimeType: "text/plain",
      sizeBytes: chatFile.size,
      file: chatFile,
    },
  ]);

  const onSend = vi.fn();
  function ComposerFeedbackHarness() {
    const promptRef = useRef("主会话原草稿");
    const imagesRef = useRef<ComposerImageAttachment[]>([]);
    const filesRef = useRef<ComposerFileAttachment[]>([]);
    const terminalRef = useRef<TerminalContextDraft[]>([]);
    const composerRef = useRef<ChatComposerHandle | null>(null);
    return (
      <ToastProvider>
        <TooltipProvider>
          <ChatComposer
            {...makeChatComposerTestProps({
              composerDraftTarget: threadRef,
              environmentId: envId,
              routeThreadRef: threadRef,
              activeThreadId: threadId,
              threadTitle: "口令反馈测试",
              providerStatuses: [
                makePiProvider(
                  [{ slug: "default", name: "小瞳 默认", isCustom: false, capabilities: null }],
                  "warning",
                ),
              ],
              activeThreadModelSelection: null,
              promptRef,
              composerImagesRef: imagesRef,
              composerFilesRef: filesRef,
              composerTerminalContextsRef: terminalRef,
              composerRef,
              onSend,
            })}
          />
        </TooltipProvider>
      </ToastProvider>
    );
  }

  await using _chatScreen = await render(<ComposerFeedbackHarness />, {
    router: "/local/thread-claim-feedback",
  });
  const editor = page.getByTestId("composer-editor").element() as HTMLElement;
  const chatPaste1 = new DataTransfer();
  chatPaste1.setData("text/plain", COMPANY_INVITATION);
  editor.dispatchEvent(
    new ClipboardEvent("paste", { clipboardData: chatPaste1, bubbles: true, cancelable: true }),
  );
  await expect.poll(() => claimCalls).toBe(4);
  await expect.element(page.getByTestId("invitation-claim-feedback")).toBeVisible();
  await expect.element(page.getByTestId("invitation-claim-cancel-btn")).toBeVisible();
  editor.dispatchEvent(
    new ClipboardEvent("paste", { clipboardData: chatPaste1, bubbles: true, cancelable: true }),
  );
  await new Promise((resolve) => window.setTimeout(resolve, 20));
  expect(claimCalls).toBe(4);

  await page.getByTestId("invitation-claim-cancel-btn").click();
  expect(deferredClaims[3]?.signal?.aborted).toBe(true);
  deferredClaims[3]?.resolve(
    jsonResponse({
      accepted: true,
      companyAccess: { eligible: true, revision: 1 },
      state: makeEmptyChannelsState(true),
    }),
  );
  await new Promise((resolve) => window.setTimeout(resolve, 40));
  expect(document.querySelector(".xt-badge-card")).toBeNull();

  editor.dispatchEvent(
    new ClipboardEvent("paste", { clipboardData: chatPaste1, bubbles: true, cancelable: true }),
  );
  await expect.poll(() => claimCalls).toBe(5);
  deferredClaims[4]?.resolve(jsonResponse({ error: "服务暂时不可用" }, 503));
  await expect.element(page.getByTestId("composer-claim-error")).toBeVisible();
  expect(document.querySelector(".xt-badge-card")).toBeNull();

  await page.getByTestId("invitation-claim-retry-btn").click();
  await expect.poll(() => claimCalls).toBe(6);
  eligible = true;
  deferredClaims[5]?.resolve(
    jsonResponse({
      accepted: true,
      companyAccess: { eligible: true, revision: 1 },
      state: makeEmptyChannelsState(true),
    }),
  );
  await expect.poll(() => document.querySelector(".xt-badge-card") !== null).toBe(true);
  expect(onSend).not.toHaveBeenCalled();
  expect(useComposerDraftStore.getState().getComposerDraft(threadRef)?.prompt).toBe("主会话原草稿");
  expect(
    useComposerDraftStore.getState().getComposerDraft(threadRef)?.files.map((file) => file.name),
  ).toEqual(["chat-keep.txt"]);
});

it("tracks pointer gaze on shared plush eyes layer, settles to idle, and recenters on leave, blur, touch, and overlay open", async () => {
  stubDesktopBridge();
  await page.viewport(1280, 900);

  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/api/xtwork/channels/state")) {
        return jsonResponse(makeEmptyChannelsState(true));
      }
      return jsonResponse({});
    }),
  );

  const onboardingDraftId = resolveOnboardingDraftId({
    mode: "initial",
    environmentId: EnvironmentId.make("local"),
  });

  await using _screen = await render(
    <ToastProvider>
      <XtworkOnboardingScreen
        mode="initial"
        draftId={onboardingDraftId}
        chiefDraft={{ name: "小瞳", avatar: "", role: "总主管", defaultProjectId: "" }}
        submitting={false}
        onOpenCustomize={() => undefined}
        onOpenLegacyImport={() => undefined}
        onOpenChannels={() => undefined}
        onSendDraft={() => undefined}
        onPrimaryAction={() => undefined}
      />
    </ToastProvider>,
    { router: "/" },
  );

  const eyesLayer = document.querySelector(".xtwork-blue-plush-eyes") as HTMLElement | null;
  expect(eyesLayer).not.toBeNull();

  const moveMouse = (clientX: number, clientY: number) => {
    window.dispatchEvent(
      new PointerEvent("pointermove", {
        pointerType: "mouse",
        clientX,
        clientY,
        bubbles: true,
      }),
    );
  };

  moveMouse(40, 40);
  await expect.poll(() => eyesLayer!.style.transform).toContain("translate3d(");

  const settledTransform = await (async () => {
    await new Promise((resolve) => window.setTimeout(resolve, 420));
    const snapshot = eyesLayer!.style.transform;
    await new Promise((resolve) => window.setTimeout(resolve, 120));
    expect(eyesLayer!.style.transform).toBe(snapshot);
    return snapshot;
  })();
  expect(settledTransform).toContain("translate3d(");

  document.dispatchEvent(new MouseEvent("mouseleave", { bubbles: false }));
  await expect.poll(() => eyesLayer!.style.transform).toBe("");

  moveMouse(1200, 120);
  await expect.poll(() => eyesLayer!.style.transform).toContain("translate3d(");
  window.dispatchEvent(new Event("blur"));
  await expect.poll(() => eyesLayer!.style.transform).toBe("");

  moveMouse(1200, 120);
  await expect.poll(() => eyesLayer!.style.transform).toContain("translate3d(");
  window.dispatchEvent(
    new PointerEvent("pointerdown", { pointerType: "touch", clientX: 600, clientY: 400, bubbles: true }),
  );
  await expect.poll(() => eyesLayer!.style.transform).toBe("");

  moveMouse(1200, 120);
  await expect.poll(() => eyesLayer!.style.transform).toContain("translate3d(");
  await page.getByTestId("chief-onboarding-connect-btn").click();
  const connectDialog = page.getByTestId("onboarding-connect-dialog");
  await expect.element(connectDialog).toBeVisible();
  const backdrop = document.querySelector(
    '[data-slot="dialog-backdrop"][data-stage-mode="initial"]',
  ) as HTMLElement | null;
  expect(backdrop).not.toBeNull();
  const backdropStyle = window.getComputedStyle(backdrop!);
  expect(backdropStyle.backdropFilter).toBe("none");
  expect(backdropStyle.backgroundColor).toBe("rgba(0, 0, 0, 0)");

  connectDialog.element().dispatchEvent(
    new PointerEvent("pointermove", {
      pointerType: "mouse",
      clientX: 1180,
      clientY: 360,
      bubbles: true,
    }),
  );
  await expect.poll(() => eyesLayer!.style.transform).toContain("translate3d(");

  await page.viewport(800, 640);
  await expect.poll(() => eyesLayer!.style.transform).toBe("");
  await page.viewport(1280, 900);
});

it("keeps masked handoff visible from caret position on fast 0ms responses, continues seamlessly on slow responses, and respects reduced motion", async () => {
  stubDesktopBridge();
  await page.viewport(1280, 900);

  let claimDelayMs = 0;
  let eligible = false;

  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/api/xtwork/channels/state")) {
        return jsonResponse(makeEmptyChannelsState(eligible));
      }
      if (url.endsWith("/api/xtwork/channels/company/claim")) {
        if (claimDelayMs > 0) {
          await new Promise((resolve) => window.setTimeout(resolve, claimDelayMs));
        }
        eligible = true;
        return jsonResponse({
          accepted: true,
          companyAccess: { eligible: true, revision: 1 },
          state: makeEmptyChannelsState(true),
        });
      }
      return jsonResponse({});
    }),
  );

  const onboardingDraftId = resolveOnboardingDraftId({
    mode: "initial",
    environmentId: EnvironmentId.make("local"),
  });

  await using _screen = await render(
    <ToastProvider>
      <XtworkOnboardingScreen
        mode="initial"
        draftId={onboardingDraftId}
        chiefDraft={{ name: "小瞳", avatar: "", role: "总主管", defaultProjectId: "" }}
        submitting={false}
        onOpenCustomize={() => undefined}
        onOpenLegacyImport={() => undefined}
        onSendDraft={() => undefined}
        onPrimaryAction={() => undefined}
      />
    </ToastProvider>,
    { router: "/" },
  );

  const inputEl = page.getByTestId("onboarding-composer-input").element() as HTMLTextAreaElement;
  await page.getByTestId("onboarding-composer-input").fill("保留原文");
  const fastPaste = new DataTransfer();
  fastPaste.setData("text/plain", COMPANY_INVITATION);
  inputEl.dispatchEvent(
    new ClipboardEvent("paste", { clipboardData: fastPaste, bubbles: true, cancelable: true }),
  );

  await expect.element(page.getByTestId("onboarding-connect-dialog")).toBeVisible();
  const fastFeedback = page.getByTestId("invitation-claim-feedback").element() as HTMLElement;
  expect(fastFeedback.getAttribute("data-phase")).toBe("handoff");
  expect(fastFeedback.getAttribute("data-portal")).toBe("true");
  expect(fastFeedback.parentElement).toBe(document.body);
  expect(fastFeedback.closest(".xt-onb-bubble")).toBeNull();
  const fastFromY = Number.parseInt(fastFeedback.style.getPropertyValue("--xt-inv-handoff-from-y"), 10);
  expect(fastFromY).toBeGreaterThan(-15);
  expect(fastFromY).toBeLessThanOrEqual(2);
  const fastComputed = window.getComputedStyle(fastFeedback);
  expect(fastComputed.position).toBe("fixed");
  expect(fastComputed.pointerEvents).toBe("none");
  expect(document.body.textContent ?? "").not.toContain(COMPANY_INVITATION);
  expect(inputEl.value).toBe("保留原文");

  await userEvent.keyboard("{Escape}");
  await expect.element(page.getByTestId("onboarding-connect-dialog")).not.toBeInTheDocument();
  await expect.element(page.getByTestId("invitation-claim-feedback")).not.toBeInTheDocument();

  eligible = false;
  claimDelayMs = 220;
  const slowPaste = new DataTransfer();
  slowPaste.setData("text/plain", COMPANY_INVITATION);
  inputEl.dispatchEvent(
    new ClipboardEvent("paste", { clipboardData: slowPaste, bubbles: true, cancelable: true }),
  );
  await expect.element(page.getByTestId("invitation-claim-feedback")).toBeVisible();
  expect(
    page.getByTestId("invitation-claim-feedback").element().getAttribute("data-portal"),
  ).toBe("false");
  await expect.element(page.getByTestId("onboarding-connect-dialog")).toBeVisible();
  const slowFeedback = page.getByTestId("invitation-claim-feedback").element() as HTMLElement;
  expect(slowFeedback.getAttribute("data-phase")).toBe("handoff");
  expect(slowFeedback.getAttribute("data-portal")).toBe("true");
  expect(slowFeedback.style.getPropertyValue("--xt-inv-handoff-from-y")).toBe("-44px");
  await expect.element(page.getByTestId("invitation-claim-feedback")).not.toBeInTheDocument();
  await userEvent.keyboard("{Escape}");
  await expect.element(page.getByTestId("onboarding-connect-dialog")).not.toBeInTheDocument();

  eligible = false;
  claimDelayMs = 0;
  const originalMatchMedia = window.matchMedia.bind(window);
  vi.spyOn(window, "matchMedia").mockImplementation((query: string) => {
    const result = originalMatchMedia(query);
    if (query === "(prefers-reduced-motion: reduce)") {
      return { ...result, matches: true, media: query } as MediaQueryList;
    }
    return result;
  });
  const reducedPaste = new DataTransfer();
  reducedPaste.setData("text/plain", COMPANY_INVITATION);
  inputEl.dispatchEvent(
    new ClipboardEvent("paste", { clipboardData: reducedPaste, bubbles: true, cancelable: true }),
  );
  await expect.element(page.getByTestId("onboarding-connect-dialog")).toBeVisible();
  expect(page.getByTestId("invitation-claim-feedback").query()).toBeNull();
});

it("requires host-attested built-in Xiaotong for onboarding channel options, blocks spoofed external xtworkPi, and supports delayed discovery without auto-sending", async () => {
  stubDesktopBridge();
  await page.viewport(1280, 900);

  const deepseekCatalog: ReadonlyArray<ProviderCapabilitySpecView> = [
    makeTestCatalogSpec({
      type: "deepseek",
      labelZh: "DeepSeek",
      category: "api",
      api: "openai-completions",
      defaultBaseUrl: "https://api.deepseek.com/v1",
      presetModels: [{ id: "deepseek-chat", name: "DeepSeek Chat", enabled: true }],
    }),
  ];

  const channelsWithBoth: ModelChannelsStateView = {
    catalogVersion: "pi-1.10.0-v1",
    catalog: deepseekCatalog,
    channels: [
      makeTestChannel({
        id: "xiaotong-work-team",
        name: "公司团队",
        provider: "company-team",
        isTeamChannel: true,
        mixEnabled: true,
        models: [{ id: "mix", name: "混合", enabled: true }],
      }),
      makeTestChannel({
        id: "deepseek-local",
        name: "我的 DeepSeek",
        provider: "deepseek",
        baseUrl: "https://api.deepseek.com/v1",
        models: [{ id: "deepseek-chat", name: "DeepSeek Chat", enabled: true }],
      }),
    ],
    companyAccess: { eligible: true, revision: 1 },
    companyAuth: {
      phase: "signed-in",
      revision: 2,
      member: { subject: "u1", userId: 1, name: "Mizu", username: "mizu" },
    },
    oauthSessions: [],
    defaultModelSlug: "deepseek-local/deepseek-chat",
    enabledModelCount: 2,
    zeroChannelState: false,
  };

  expect(
    resolveOnboardingModelOptions({
      channelsState: channelsWithBoth,
      providerEntries: [],
      isPrimaryDesktop: true,
      isEn: false,
    }),
  ).toEqual([]);
  const forgedOption = {
    key: "xtworkPi::deepseek-local/deepseek-chat",
    instanceId: ProviderInstanceId.make("xtworkPi"),
    model: "deepseek-local/deepseek-chat",
    displayLabel: "我的 DeepSeek · DeepSeek Chat",
  };
  expect(
    resolveOnboardingModelSelection({
      options: [forgedOption],
      channelsState: channelsWithBoth,
      providerEntries: [],
      draftSelection: { instanceId: forgedOption.instanceId, model: forgedOption.model },
      isPrimaryDesktop: true,
      isEn: false,
    }).canSend,
  ).toBe(false);

  const spoofedPiProvider: ServerProvider = {
    ...makePiProvider(
      [
        { slug: "deepseek-local/deepseek-chat", name: "DeepSeek Chat", isCustom: false, capabilities: null },
        { slug: "xiaotong-work-team/mix", name: "混合", isCustom: false, capabilities: null },
        { slug: "spoofed-ext-model", name: "Spoofed Model", isCustom: false, capabilities: null },
      ],
      "ready",
    ),
    isBuiltInAssistant: false,
    displayName: "伪装外部小瞳",
  };
  const spoofedEntries = providerInstanceEntriesFor(
    [spoofedPiProvider],
    {
      ...DEFAULT_SERVER_SETTINGS,
      providerInstances: {
        ...DEFAULT_SERVER_SETTINGS.providerInstances,
        [ProviderInstanceId.make("xtworkPi")]: {
          driver: ProviderDriverKind.make("pi"),
          enabled: true,
          config: {},
        },
      },
    },
    null,
  );
  expect(
    resolveOnboardingModelOptions({
      channelsState: channelsWithBoth,
      providerEntries: spoofedEntries,
      isPrimaryDesktop: true,
      isEn: false,
    }),
  ).toEqual([]);
  expect(
    resolveOnboardingModelSelection({
      options: [forgedOption],
      channelsState: channelsWithBoth,
      providerEntries: spoofedEntries,
      draftSelection: null,
      isPrimaryDesktop: true,
      isEn: false,
    }).canSend,
  ).toBe(false);

  const emptyPersonalState = (): ModelChannelsStateView => ({
    catalogVersion: "pi-1.10.0-v1",
    catalog: deepseekCatalog,
    channels: [],
    companyAccess: { eligible: false, revision: 0 },
    companyAuth: { phase: "signed-out", revision: 1 },
    oauthSessions: [],
    defaultModelSlug: null,
    enabledModelCount: 0,
    zeroChannelState: true,
  });
  let currentChannelsState: ModelChannelsStateView = emptyPersonalState();
  const leaderCreateBodies: Array<Record<string, unknown>> = [];

  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/api/xtwork/im/leaders/primary") && (!init?.method || init.method === "GET")) {
        return jsonResponse({ primaryLeaderId: null, leader: null, onboardingRequired: true });
      }
      if (url.endsWith("/api/xtwork/im/leaders/primary") && init?.method === "POST") {
        const body = JSON.parse(String(init.body ?? "{}")) as Record<string, unknown>;
        leaderCreateBodies.push(body);
        return jsonResponse({
          primaryLeaderId: "leader-real-pi",
          leader: makeLeader("leader-real-pi", String(body.name || "小瞳"), "xtwork-leader-real-pi").leader,
          threadId: "xtwork-leader-real-pi",
        });
      }
      if (url.endsWith("/api/xtwork/channels/state")) {
        return jsonResponse(currentChannelsState);
      }
      if (url.endsWith("/api/xtwork/channels/create") && init?.method === "POST") {
        const body = JSON.parse(String(init.body ?? "{}")) as Record<string, unknown>;
        const savedChannel = makeTestChannel({
          id: "deepseek-local",
          name: String(body.name || "DeepSeek"),
          provider: String(body.provider || "deepseek"),
          baseUrl: String(body.baseUrl || "https://api.deepseek.com/v1"),
          models: Array.isArray(body.models) ? body.models : [],
        });
        currentChannelsState = {
          ...currentChannelsState,
          channels: [savedChannel],
          defaultModelSlug: "deepseek-local/deepseek-chat",
          enabledModelCount: 1,
          zeroChannelState: false,
        };
        return jsonResponse({ channel: savedChannel, state: currentChannelsState });
      }
      return jsonResponse({});
    }),
  );

  testEnv.setProviders([spoofedPiProvider]);
  {
    await using _screen = await render(
      <ToastProvider>
        <ChiefNavigatorOnboardingGate enabled>
          <div data-testid="workspace-spoofed">WORKSPACE</div>
        </ChiefNavigatorOnboardingGate>
      </ToastProvider>,
      { router: "/" },
    );

    await expect.element(page.getByTestId("chief-onboarding-connect-btn")).toBeVisible();
    await page.getByTestId("onboarding-composer-input").fill("不能发给伪装实例");
    await page.getByTestId("chief-onboarding-connect-btn").click();
    await page.getByTestId("onboarding-choose-api-btn").click();
    await page.getByLabelText("API Key").fill("sk-spoof-check");
    await page.getByTestId("onboarding-save-channel-btn").click();

    await expect.element(page.getByTestId("onboarding-connect-dialog")).toBeVisible();
    await expect
      .element(
        page
          .getByTestId("onboarding-personal-notice")
          .getByText("渠道已保存，当前未检测到可用的内置小瞳运行环境，暂无法选用。"),
      )
      .toBeVisible();
    expect(page.getByTestId("onboarding-select-model-deepseek-local/deepseek-chat").query()).toBeNull();

    await userEvent.keyboard("{Escape}");
    await expect.element(page.getByTestId("onboarding-connect-dialog")).not.toBeInTheDocument();
    expect(page.getByTestId("onboarding-send-btn").query()).toBeNull();
    await expect.element(page.getByTestId("chief-onboarding-connect-btn")).toBeVisible();
    expect(leaderCreateBodies).toHaveLength(0);
    expect(peekOnboardingHandoffSend()).toBeNull();
  }

  resetLeaderDirectorySnapshotForTests();
  resetModelChannelsStoreForTests();
  useComposerDraftStore.setState({ draftsByThreadKey: {}, draftThreadsByThreadKey: {} });
  currentChannelsState = emptyPersonalState();
  setBuiltInPiModels([["default", "Default"]], "warning");

  {
    await using _screen = await render(
      <ToastProvider>
        <ChiefNavigatorOnboardingGate enabled>
          <div data-testid="workspace-real-late">WORKSPACE_REAL_LATE</div>
        </ChiefNavigatorOnboardingGate>
      </ToastProvider>,
      { router: "/" },
    );

    await expect.element(page.getByTestId("chief-onboarding-connect-btn")).toBeVisible();
    await page.getByTestId("onboarding-composer-input").fill("等待真实模型发现后我再决定发送");
    await page.getByTestId("chief-onboarding-connect-btn").click();
    await page.getByTestId("onboarding-choose-api-btn").click();
    await page.getByLabelText("API Key").fill("sk-real-late");
    await page.getByTestId("onboarding-save-channel-btn").click();

    await expect.element(page.getByTestId("onboarding-connect-dialog")).toBeVisible();
    await expect.element(page.getByTestId("onboarding-personal-notice")).toHaveTextContent(
      "渠道已保存，正在同步内置小瞳模型列表…",
    );
    expect(leaderCreateBodies).toHaveLength(0);
    expect(peekOnboardingHandoffSend()).toBeNull();

    setBuiltInPiModels([["deepseek-local/deepseek-chat", "DeepSeek Chat"]]);

    await expect.element(page.getByTestId("onboarding-connect-dialog")).not.toBeInTheDocument();
    await expect.element(page.getByTestId("onboarding-model-picker-btn")).toHaveTextContent(
      "DeepSeek · DeepSeek Chat",
    );
    await expect.element(page.getByTestId("onboarding-send-btn")).toBeEnabled();
    await expect.element(page.getByTestId("onboarding-composer-input")).toHaveValue(
      "等待真实模型发现后我再决定发送",
    );
    expect(leaderCreateBodies).toHaveLength(0);
    expect(peekOnboardingHandoffSend()).toBeNull();

    await page.getByTestId("onboarding-send-btn").click();
    await expect.element(page.getByTestId("workspace-real-late")).toBeVisible();
    expect(leaderCreateBodies).toHaveLength(1);
    expect(leaderCreateBodies[0]?.modelSelection).toEqual({
      instanceId: "xtworkPi",
      model: "deepseek-local/deepseek-chat",
    });
  }
});

it("matches OAuth completion strictly by session.channelId against live store state, never falls back to old channels, handles revocation/missing id/retry/relogin, and ignores late sync after dismiss", async () => {
  stubDesktopBridge();
  await page.viewport(1280, 900);

  const oauthCatalog: ReadonlyArray<ProviderCapabilitySpecView> = [
    makeTestCatalogSpec({
      type: "openai-codex",
      labelZh: "ChatGPT Codex 订阅",
      category: "oauth",
      api: "openai-codex-responses",
      oauthProvider: "openai-codex",
      supportsPlanQuota: true,
      presetModels: [{ id: "gpt-5.3-codex", name: "GPT-5.3 Codex", enabled: true }],
    }),
  ];
  const oldChannel = makeTestChannel({
    id: "codex-old",
    name: "旧 Codex 订阅",
    provider: "openai-codex",
    accountLabel: "old@example.com",
    models: [{ id: "gpt-5.3-codex", name: "GPT-5.3 Codex", enabled: true }],
  });
  const newChannel = makeTestChannel({
    id: "codex-new",
    name: "新 Codex 订阅",
    provider: "openai-codex",
    accountLabel: "new@example.com",
    models: [{ id: "gpt-5.3-codex", name: "GPT-5.3 Codex", enabled: true }],
  });
  const makeOAuthState = (channels: ReadonlyArray<RedactedChannelView>): ModelChannelsStateView => ({
    catalogVersion: "pi-1.10.0-v1",
    catalog: oauthCatalog,
    channels,
    companyAccess: { eligible: false, revision: 0 },
    companyAuth: { phase: "signed-out", revision: 1 },
    oauthSessions: [],
    defaultModelSlug: null,
    enabledModelCount: channels.filter((ch) => ch.hasCredentials).length,
    zeroChannelState: false,
  });

  setBuiltInPiModels([
    ["codex-old/gpt-5.3-codex", "GPT-5.3 Codex"],
    ["codex-new/gpt-5.3-codex", "GPT-5.3 Codex"],
  ]);

  let startCall = 0;
  let holdNextStateFetch = false;
  const deferredStateResolvers: Array<(resp: Response) => void> = [];
  let stateMode: "old-only" | "both" = "old-only";
  const leaderCreateBodies: Array<Record<string, unknown>> = [];

  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/api/xtwork/im/leaders/primary") && (!init?.method || init.method === "GET")) {
        return jsonResponse({ primaryLeaderId: null, leader: null, onboardingRequired: true });
      }
      if (url.endsWith("/api/xtwork/im/leaders/primary") && init?.method === "POST") {
        leaderCreateBodies.push(JSON.parse(String(init.body ?? "{}")) as Record<string, unknown>);
        return jsonResponse({});
      }
      if (url.endsWith("/api/xtwork/channels/state")) {
        if (holdNextStateFetch) {
          holdNextStateFetch = false;
          return await new Promise<Response>((resolve) => {
            deferredStateResolvers.push(resolve);
          });
        }
        return jsonResponse(
          makeOAuthState(stateMode === "both" ? [oldChannel, newChannel] : [oldChannel]),
        );
      }
      if (url.endsWith("/api/xtwork/channels/oauth/start") && init?.method === "POST") {
        startCall += 1;
        if (startCall === 1) {
          return jsonResponse({
            session: {
              sessionId: "sess-missing-id",
              provider: "openai-codex",
              method: "browser",
              phase: "succeeded",
              accountLabel: "missing@example.com",
              availableModelCount: 1,
              updatedAt: Date.now(),
            },
          });
        }
        holdNextStateFetch = true;
        return jsonResponse({
          session: {
            sessionId: startCall === 2 ? "sess-late-dismiss" : "sess-strict-new",
            provider: "openai-codex",
            channelId: "codex-new",
            method: "browser",
            phase: "succeeded",
            accountLabel: "new@example.com",
            availableModelCount: 1,
            updatedAt: Date.now(),
          },
        });
      }
      return jsonResponse({});
    }),
  );

  await using _screen = await render(
    <ToastProvider>
      <ChiefNavigatorOnboardingGate enabled>
        <div data-testid="workspace-oauth-strict">WORKSPACE</div>
      </ChiefNavigatorOnboardingGate>
    </ToastProvider>,
    { router: "/" },
  );

  await expect.element(page.getByTestId("onboarding-model-picker-btn")).toHaveTextContent(
    "旧 Codex 订阅 · GPT-5.3 Codex",
  );
  await page.getByTestId("onboarding-composer-input").fill("不要误选旧渠道");
  await page.getByTestId("onboarding-model-picker-btn").click();
  await page.getByTestId("onboarding-model-manage-item").click();
  await expect.element(page.getByTestId("onboarding-connect-dialog")).toBeVisible();

  await page.getByTestId("onboarding-choose-oauth-btn").click();
  await page.getByRole("button", { name: "开始授权登录" }).click();
  await expect.element(page.getByTestId("onboarding-oauth-sync-error")).toBeVisible();
  expect(page.getByTestId("onboarding-oauth-retry-sync-btn").query()).toBeNull();
  await expect.element(page.getByTestId("onboarding-oauth-relogin-btn")).toBeVisible();
  expect(document.activeElement?.getAttribute("data-testid")).not.toBe("onboarding-composer-input");

  await page.getByTestId("onboarding-oauth-relogin-btn").click();
  await expect.element(page.getByRole("button", { name: "开始授权登录" })).toBeVisible();

  await page.getByRole("button", { name: "开始授权登录" }).click();
  await expect.element(page.getByTestId("onboarding-oauth-syncing")).toBeVisible();
  await expect.element(page.getByTestId("onboarding-oauth-done-btn")).toBeDisabled();
  await expect.poll(() => deferredStateResolvers.length).toBe(1);

  await page.getByTestId("onboarding-connect-back-btn").click();
  await expect.element(page.getByTestId("onboarding-choose-oauth-btn")).toBeVisible();
  stateMode = "both";
  deferredStateResolvers[0]!(jsonResponse(makeOAuthState([oldChannel, newChannel])));
  await new Promise((resolve) => window.setTimeout(resolve, 40));
  await expect.element(page.getByTestId("onboarding-connect-dialog")).toBeVisible();
  expect(document.activeElement?.getAttribute("data-testid")).not.toBe("onboarding-composer-input");

  stateMode = "old-only";
  await page.getByTestId("onboarding-choose-oauth-btn").click();
  await page.getByRole("button", { name: "开始授权登录" }).click();
  await expect.element(page.getByTestId("onboarding-oauth-syncing")).toBeVisible();
  await expect.element(page.getByTestId("onboarding-oauth-done-btn")).toBeDisabled();
  await expect.poll(() => deferredStateResolvers.length).toBe(2);

  deferredStateResolvers[1]!(jsonResponse(makeOAuthState([oldChannel])));
  await expect.element(page.getByTestId("onboarding-oauth-sync-error")).toBeVisible();
  await expect.element(page.getByTestId("onboarding-oauth-retry-sync-btn")).toBeVisible();
  await expect.element(page.getByTestId("onboarding-connect-dialog")).toBeVisible();

  stateMode = "both";
  await page.getByTestId("onboarding-oauth-retry-sync-btn").click();
  await expect.element(page.getByTestId("onboarding-oauth-done-btn")).toBeEnabled();

  setModelChannelsStoreForTests({
    state: makeOAuthState([oldChannel, { ...newChannel, hasCredentials: false }]),
    loaded: true,
  });
  await page.getByTestId("onboarding-oauth-done-btn").click();
  await expect.element(page.getByTestId("onboarding-oauth-sync-error")).toBeVisible();
  await expect.element(page.getByTestId("onboarding-connect-dialog")).toBeVisible();
  await expect.element(page.getByTestId("onboarding-composer-input")).toHaveValue("不要误选旧渠道");

  await page.getByTestId("onboarding-oauth-retry-sync-btn").click();
  await expect.element(page.getByTestId("onboarding-oauth-done-btn")).toBeEnabled();
  await page.getByTestId("onboarding-oauth-done-btn").click();

  await expect.element(page.getByTestId("onboarding-connect-dialog")).not.toBeInTheDocument();
  await expect.element(page.getByTestId("onboarding-model-picker-btn")).toHaveTextContent(
    "新 Codex 订阅 · GPT-5.3 Codex",
  );
  await expect.element(page.getByTestId("onboarding-composer-input")).toHaveValue("不要误选旧渠道");
  expect(leaderCreateBodies).toHaveLength(0);
  expect(peekOnboardingHandoffSend()).toBeNull();
});

it("locks provider switch, form fields, and dismiss actions during slow channel save without dropping response or duplicating creates", async () => {
  stubDesktopBridge();
  await page.viewport(1280, 900);

  const multiCatalog: ReadonlyArray<ProviderCapabilitySpecView> = [
    makeTestCatalogSpec({
      type: "deepseek",
      labelZh: "DeepSeek",
      category: "api",
      api: "openai-completions",
      defaultBaseUrl: "https://api.deepseek.com/v1",
      presetModels: [{ id: "deepseek-chat", name: "DeepSeek Chat", enabled: true }],
    }),
    makeTestCatalogSpec({
      type: "openai",
      labelZh: "OpenAI",
      category: "api",
      api: "openai-responses",
      defaultBaseUrl: "https://api.openai.com/v1",
      presetModels: [{ id: "gpt-4o", name: "GPT-4o", enabled: true }],
    }),
  ];

  let channelsState: ModelChannelsStateView = {
    catalogVersion: "pi-1.10.0-v1",
    catalog: multiCatalog,
    channels: [],
    companyAccess: { eligible: false, revision: 0 },
    companyAuth: { phase: "signed-out", revision: 1 },
    oauthSessions: [],
    defaultModelSlug: null,
    enabledModelCount: 0,
    zeroChannelState: true,
  };
  let createCalls = 0;
  let resolveSlowCreate: (() => void) | null = null;

  setBuiltInPiModels([["default", "Default"]], "warning");

  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/api/xtwork/im/leaders/primary") && (!init?.method || init.method === "GET")) {
        return jsonResponse({ primaryLeaderId: null, leader: null, onboardingRequired: true });
      }
      if (url.endsWith("/api/xtwork/channels/state")) {
        return jsonResponse(channelsState);
      }
      if (url.endsWith("/api/xtwork/channels/create") && init?.method === "POST") {
        createCalls += 1;
        const body = JSON.parse(String(init.body ?? "{}")) as Record<string, unknown>;
        return await new Promise<Response>((resolve) => {
          resolveSlowCreate = () => {
            const savedChannel = makeTestChannel({
              id: "deepseek-slow",
              name: String(body.name || "DeepSeek"),
              provider: String(body.provider || "deepseek"),
              baseUrl: String(body.baseUrl || "https://api.deepseek.com/v1"),
              models: Array.isArray(body.models) ? body.models : [],
            });
            channelsState = {
              ...channelsState,
              channels: [savedChannel],
              defaultModelSlug: "deepseek-slow/deepseek-chat",
              enabledModelCount: 1,
              zeroChannelState: false,
            };
            setBuiltInPiModels([["deepseek-slow/deepseek-chat", "DeepSeek Chat"]]);
            resolve(jsonResponse({ channel: savedChannel, state: channelsState }));
          };
        });
      }
      return jsonResponse({});
    }),
  );

  await using _screen = await render(
    <ToastProvider>
      <ChiefNavigatorOnboardingGate enabled>
        <div data-testid="workspace-slow-save">WORKSPACE</div>
      </ChiefNavigatorOnboardingGate>
    </ToastProvider>,
    { router: "/" },
  );

  await expect.element(page.getByTestId("chief-onboarding-connect-btn")).toBeVisible();
  await page.getByTestId("onboarding-composer-input").fill("慢保存不能丢响应");
  await page.getByTestId("chief-onboarding-connect-btn").click();
  await page.getByTestId("onboarding-choose-api-btn").click();
  await page.getByLabelText("渠道名称").fill("慢速 DeepSeek");
  await page.getByLabelText("API Key").fill("sk-slow-save");

  const saveBtn = page.getByTestId("onboarding-save-channel-btn").element() as HTMLButtonElement;
  saveBtn.click();
  saveBtn.click();

  await expect.poll(() => createCalls).toBe(1);
  await expect.element(page.getByTestId("onboarding-save-channel-btn")).toBeDisabled();
  await expect.element(page.getByRole("combobox", { name: "供应商类型" })).toBeDisabled();
  await expect.element(page.getByLabelText("渠道名称")).toBeDisabled();
  await expect.element(page.getByLabelText("API Key")).toBeDisabled();
  await expect.element(page.getByRole("button", { name: "测试连接" })).toBeDisabled();
  await expect.element(page.getByRole("button", { name: "拉取模型列表" })).toBeDisabled();
  await expect.element(page.getByTestId("onboarding-connect-back-btn")).toBeDisabled();
  await expect.element(page.getByRole("button", { name: "取消" })).toBeDisabled();
  await expect.element(page.getByRole("button", { name: "关闭" })).toBeDisabled();

  await userEvent.keyboard("{Escape}");
  await expect.element(page.getByTestId("onboarding-connect-dialog")).toBeVisible();
  expect(page.getByTestId("onboarding-channel-discard-alert").query()).toBeNull();
  expect(createCalls).toBe(1);

  resolveSlowCreate!();
  await expect.element(page.getByTestId("onboarding-connect-dialog")).not.toBeInTheDocument();
  await expect.element(page.getByTestId("onboarding-model-picker-btn")).toHaveTextContent(
    "慢速 DeepSeek · DeepSeek Chat",
  );
  await expect.element(page.getByTestId("onboarding-composer-input")).toHaveValue("慢保存不能丢响应");
  expect(createCalls).toBe(1);
  expect(peekOnboardingHandoffSend()).toBeNull();
});

it("surfaces Pi discovery failure and channel revocation/disablement instead of infinite syncing, supports active refresh, and treats mixEnabled with zero enabled models as unconfigured", async () => {
  stubDesktopBridge();
  await page.viewport(1280, 900);

  const deepseekCatalog: ReadonlyArray<ProviderCapabilitySpecView> = [
    makeTestCatalogSpec({
      type: "deepseek",
      labelZh: "DeepSeek",
      category: "api",
      api: "openai-completions",
      defaultBaseUrl: "https://api.deepseek.com/v1",
      presetModels: [{ id: "deepseek-chat", name: "DeepSeek Chat", enabled: true }],
    }),
  ];
  const makeState = (channels: ReadonlyArray<RedactedChannelView>): ModelChannelsStateView => ({
    catalogVersion: "pi-1.10.0-v1",
    catalog: deepseekCatalog,
    channels,
    companyAccess: { eligible: false, revision: 0 },
    companyAuth: { phase: "signed-out", revision: 1 },
    oauthSessions: [],
    defaultModelSlug: null,
    enabledModelCount: channels.reduce(
      (sum, ch) => sum + (ch.enabled && ch.hasCredentials ? ch.models.filter((m) => m.enabled).length : 0),
      0,
    ),
    zeroChannelState: channels.length === 0,
  });

  let currentState = makeState([]);
  let refreshCalls = 0;
  let healOnNextRefresh = false;

  const discoveryFailedPi: ServerProvider = {
    ...makePiProvider([{ slug: "default", name: "Default", isCustom: false, capabilities: null }], "warning"),
    auth: { status: "unknown", type: "pi" },
  };
  const blankUnconfiguredPi: ServerProvider = {
    ...makePiProvider([{ slug: "default", name: "Default", isCustom: false, capabilities: null }], "warning"),
    auth: { status: "unknown", type: "builtIn" },
  };

  testEnv.onRefreshProviders = () => {
    refreshCalls += 1;
    if (healOnNextRefresh) {
      healOnNextRefresh = false;
      setBuiltInPiModels([["deepseek-mix/deepseek-chat", "DeepSeek Chat"]]);
    }
  };

  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/api/xtwork/im/leaders/primary") && (!init?.method || init.method === "GET")) {
        return jsonResponse({ primaryLeaderId: null, leader: null, onboardingRequired: true });
      }
      if (url.endsWith("/api/xtwork/channels/state")) {
        return jsonResponse(currentState);
      }
      if (
        (url.endsWith("/api/xtwork/channels/create") || url.endsWith("/api/xtwork/channels/update")) &&
        init?.method === "POST"
      ) {
        const body = JSON.parse(String(init.body ?? "{}")) as Record<string, unknown>;
        const savedChannel = makeTestChannel({
          id: "deepseek-mix",
          name: String(body.name || "DeepSeek"),
          provider: String(body.provider || "deepseek"),
          baseUrl: String(body.baseUrl || "https://api.deepseek.com/v1"),
          enabled: body.enabled !== false,
          mixEnabled: Boolean(body.mixEnabled),
          models: Array.isArray(body.models) ? body.models : [],
        });
        currentState = makeState([savedChannel]);
        return jsonResponse({ channel: savedChannel, state: currentState });
      }
      return jsonResponse({});
    }),
  );

  testEnv.setProviders([blankUnconfiguredPi]);
  await using _screen = await render(
    <ToastProvider>
      <ChiefNavigatorOnboardingGate enabled>
        <div data-testid="workspace-discovery-guard">WORKSPACE</div>
      </ChiefNavigatorOnboardingGate>
    </ToastProvider>,
    { router: "/" },
  );

  await expect.element(page.getByTestId("chief-onboarding-connect-btn")).toBeVisible();
  await page.getByTestId("onboarding-composer-input").fill("检测失败不能自动发送");
  await page.getByTestId("chief-onboarding-connect-btn").click();
  await page.getByTestId("onboarding-choose-api-btn").click();
  await page.getByLabelText("API Key").fill("sk-mix-zero");
  await page.getByTestId("onboarding-channel-advanced-btn").click();
  await page.getByRole("switch", { name: "选择模型 deepseek-chat" }).click();
  await page.getByTestId("mix-mode-switch").click();
  await page.getByTestId("onboarding-save-channel-btn").click();

  await expect.element(page.getByTestId("onboarding-personal-notice")).toHaveTextContent(
    "渠道已保存，尚未启用可用模型，可点「编辑」开启。",
  );
  expect(page.getByTestId("onboarding-personal-refresh-models-btn").query()).toBeNull();

  await page.getByTestId("onboarding-edit-channel-deepseek-mix").click();
  await page.getByRole("switch", { name: "选择模型 deepseek-chat" }).click();
  await page.getByTestId("onboarding-save-channel-btn").click();
  await expect.element(page.getByTestId("onboarding-personal-notice")).toHaveTextContent(
    "渠道已保存，正在同步内置小瞳模型列表…",
  );

  testEnv.setProviders([discoveryFailedPi]);
  await expect
    .element(
      page
        .getByTestId("onboarding-personal-notice")
        .getByText("渠道已保存，但内置小瞳模型检测失败，请刷新重试。"),
    )
    .toBeVisible();
  await expect.element(page.getByTestId("onboarding-personal-refresh-models-btn")).toBeVisible();

  const refreshBefore = refreshCalls;
  healOnNextRefresh = true;
  await page.getByTestId("onboarding-personal-refresh-models-btn").click();
  await expect.poll(() => refreshCalls).toBe(refreshBefore + 1);
  await expect.element(page.getByTestId("onboarding-connect-dialog")).not.toBeInTheDocument();
  await expect.element(page.getByTestId("onboarding-model-picker-btn")).toHaveTextContent(
    "DeepSeek · DeepSeek Chat",
  );
  await expect.element(page.getByTestId("onboarding-composer-input")).toHaveValue("检测失败不能自动发送");
  expect(peekOnboardingHandoffSend()).toBeNull();

  testEnv.setProviders([blankUnconfiguredPi]);
  await page.getByTestId("chief-onboarding-connect-btn").click();
  await page.getByTestId("onboarding-edit-channel-deepseek-mix").click();
  await page.getByTestId("onboarding-save-channel-btn").click();
  await expect.element(page.getByTestId("onboarding-personal-notice")).toHaveTextContent(
    "渠道已保存，正在同步内置小瞳模型列表…",
  );

  currentState = makeState([{ ...currentState.channels[0]!, hasCredentials: false }]);
  setModelChannelsStoreForTests({ state: currentState, loaded: true });
  await expect.element(page.getByTestId("onboarding-personal-notice")).toHaveTextContent(
    "已保存的渠道已被移除或凭据已撤销，请重新配置。",
  );
  expect(peekOnboardingHandoffSend()).toBeNull();
});

it("does not auto-select stale /mix when disabling all real models on a mix channel while another channel remains ready, and allows selecting a single real model", async () => {
  stubDesktopBridge();
  await page.viewport(1280, 900);

  const catalog: ReadonlyArray<ProviderCapabilitySpecView> = [
    makeTestCatalogSpec({
      type: "deepseek",
      labelZh: "DeepSeek",
      category: "api",
      api: "openai-completions",
      defaultBaseUrl: "https://api.deepseek.com/v1",
      presetModels: [
        { id: "deepseek-chat", name: "DeepSeek Chat", enabled: true },
        { id: "deepseek-reasoner", name: "DeepSeek Reasoner", enabled: true },
      ],
    }),
    makeTestCatalogSpec({
      type: "openai",
      labelZh: "OpenAI",
      category: "api",
      api: "openai-responses",
      defaultBaseUrl: "https://api.openai.com/v1",
      presetModels: [{ id: "gpt-4o", name: "GPT-4o", enabled: true }],
    }),
  ];
  const otherChannel = makeTestChannel({
    id: "other-api",
    name: "OpenAI",
    provider: "openai",
    baseUrl: "https://api.openai.com/v1",
    mixEnabled: false,
    models: [{ id: "gpt-4o", name: "GPT-4o", enabled: true }],
  });
  const initialMixChannel = makeTestChannel({
    id: "deepseek-mix",
    name: "DeepSeek",
    provider: "deepseek",
    baseUrl: "https://api.deepseek.com/v1",
    mixEnabled: true,
    models: [
      { id: "deepseek-chat", name: "DeepSeek Chat", enabled: true },
      { id: "deepseek-reasoner", name: "DeepSeek Reasoner", enabled: true },
    ],
  });
  const makeState = (mixChannel: RedactedChannelView): ModelChannelsStateView => ({
    catalogVersion: "pi-1.10.0-v1",
    catalog,
    channels: [mixChannel, otherChannel],
    companyAccess: { eligible: false, revision: 0 },
    companyAuth: { phase: "signed-out", revision: 1 },
    oauthSessions: [],
    defaultModelSlug: null,
    enabledModelCount:
      [mixChannel, otherChannel].reduce(
        (sum, ch) => sum + (ch.enabled && ch.hasCredentials ? ch.models.filter((m) => m.enabled).length : 0),
        0,
      ),
    zeroChannelState: false,
  });

  let currentState = makeState(initialMixChannel);
  setBuiltInPiModels([
    ["deepseek-mix/mix", "混合（自动选择）"],
    ["deepseek-mix/deepseek-chat", "DeepSeek Chat"],
    ["deepseek-mix/deepseek-reasoner", "DeepSeek Reasoner"],
    ["other-api/gpt-4o", "GPT-4o"],
  ]);

  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/api/xtwork/im/leaders/primary") && (!init?.method || init.method === "GET")) {
        return jsonResponse({ primaryLeaderId: null, leader: null, onboardingRequired: true });
      }
      if (url.endsWith("/api/xtwork/channels/state")) {
        return jsonResponse(currentState);
      }
      if (url.endsWith("/api/xtwork/channels/update") && init?.method === "POST") {
        const body = JSON.parse(String(init.body ?? "{}")) as Record<string, unknown>;
        const updatedChannel = makeTestChannel({
          id: "deepseek-mix",
          name: String(body.name || "DeepSeek"),
          provider: String(body.provider || "deepseek"),
          baseUrl: String(body.baseUrl || "https://api.deepseek.com/v1"),
          enabled: body.enabled !== false,
          mixEnabled: Boolean(body.mixEnabled),
          models: Array.isArray(body.models) ? body.models : [],
        });
        currentState = makeState(updatedChannel);
        return jsonResponse({ channel: updatedChannel, state: currentState });
      }
      return jsonResponse({});
    }),
  );

  await using _screen = await render(
    <ToastProvider>
      <ChiefNavigatorOnboardingGate enabled>
        <div data-testid="workspace-stale-mix-guard">WORKSPACE</div>
      </ChiefNavigatorOnboardingGate>
    </ToastProvider>,
    { router: "/" },
  );

  await expect.element(page.getByTestId("onboarding-composer-input")).toBeVisible();
  await page.getByTestId("onboarding-composer-input").fill("旧目录残留 mix 不能抢先选中");
  await page.getByTestId("onboarding-model-picker-btn").click();
  await page.getByTestId("onboarding-model-manage-item").click();
  await expect.element(page.getByTestId("onboarding-connect-dialog")).toBeVisible();
  await expect
    .element(page.getByTestId("onboarding-select-model-deepseek-mix/mix"))
    .toBeVisible();

  await page.getByTestId("onboarding-edit-channel-deepseek-mix").click();
  await page.getByRole("switch", { name: "选择模型 deepseek-chat" }).click();
  await page.getByRole("switch", { name: "选择模型 deepseek-reasoner" }).click();
  await page.getByTestId("onboarding-save-channel-btn").click();

  await expect.element(page.getByTestId("onboarding-connect-dialog")).toBeVisible();
  await expect.element(page.getByTestId("onboarding-personal-notice")).toHaveTextContent(
    "渠道已保存，尚未启用可用模型，可点「编辑」开启。",
  );
  expect(page.getByTestId("onboarding-select-model-deepseek-mix/mix").query()).toBeNull();
  await expect
    .element(page.getByTestId("onboarding-select-model-other-api/gpt-4o"))
    .toBeVisible();
  expect(peekOnboardingHandoffSend()).toBeNull();

  setBuiltInPiModels([["other-api/gpt-4o", "GPT-4o"]]);
  await expect.element(page.getByTestId("onboarding-connect-dialog")).toBeVisible();
  await expect.element(page.getByTestId("onboarding-personal-notice")).toHaveTextContent(
    "渠道已保存，尚未启用可用模型，可点「编辑」开启。",
  );

  setBuiltInPiModels([
    ["deepseek-mix/mix", "混合（自动选择）"],
    ["deepseek-mix/deepseek-chat", "DeepSeek Chat"],
    ["other-api/gpt-4o", "GPT-4o"],
  ]);
  await page.getByTestId("onboarding-edit-channel-deepseek-mix").click();
  await page.getByRole("switch", { name: "选择模型 deepseek-chat" }).click();
  await page.getByTestId("onboarding-save-channel-btn").click();

  await expect.element(page.getByTestId("onboarding-connect-dialog")).not.toBeInTheDocument();
  await expect.element(page.getByTestId("onboarding-model-picker-btn")).toHaveTextContent(
    "DeepSeek · DeepSeek Chat",
  );
  await expect.element(page.getByTestId("onboarding-composer-input")).toHaveValue(
    "旧目录残留 mix 不能抢先选中",
  );
  expect(peekOnboardingHandoffSend()).toBeNull();
});

it("completes onboarding handoff send for a verified non-Pi default model across initial and reopened flows while rejecting Pi bare default", async () => {
  await page.viewport(1280, 860);
  stubDesktopBridge();

  const envId = EnvironmentId.make("local");
  const chiefThreadId = ThreadId.make("xtwork-leader-ext-default");
  const acpInstanceId = ProviderInstanceId.make("codex");
  const acpProvider: ServerProvider = {
    instanceId: acpInstanceId,
    driver: ProviderDriverKind.make("codex"),
    displayName: "Codex",
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-04-08T00:00:00.000Z",
    slashCommands: [],
    skills: [],
    models: [
      { slug: "default", name: "Agent Default", isCustom: false, isDefault: true, capabilities: null },
    ],
  };
  const piProvider = makePiProvider(
    [{ slug: "personal-a/gpt-4o", name: "GPT-4o", isCustom: false, capabilities: null }],
    "ready",
  );
  const piEntry = deriveProviderInstanceEntries([piProvider])[0]!;

  testEnv.primaryEnvironmentId = envId;
  testEnv.setProviders([piProvider, acpProvider], envId);
  const channelsState: ModelChannelsStateView = {
    catalogVersion: "test",
    catalog: [],
    channels: [
      {
        id: "personal-a",
        name: "个人渠道 A",
        provider: "openai-compatible",
        baseUrl: "https://api.example.invalid/v1",
        enabled: true,
        hasCredentials: true,
        isTeamChannel: false,
        mixEnabled: false,
        immutableFields: [],
        models: [{ id: "gpt-4o", name: "GPT-4o", enabled: true }],
        createdAt: 1,
        updatedAt: 1,
      },
    ],
    companyAuth: { phase: "signed-out", revision: 1 },
    companyAccess: { eligible: false, revision: 1 },
    oauthSessions: [],
    defaultModelSlug: null,
    enabledModelCount: 1,
    zeroChannelState: false,
  };
  setModelChannelsStoreForTests({ state: channelsState, loaded: true });

  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/api/xtwork/channels/state")) {
        return jsonResponse(channelsState);
      }
      if (url.endsWith("/api/xtwork/im/leaders/primary") && (!init?.method || init.method === "GET")) {
        return jsonResponse({ primaryLeaderId: null, leader: null, onboardingRequired: true });
      }
      if (url.endsWith("/api/xtwork/im/leaders/primary") && init?.method === "POST") {
        return jsonResponse({
          primaryLeaderId: "leader-1",
          leader: {
            id: "leader-1",
            name: "小瞳",
            avatar: "",
            role: "总主管",
            status: "active",
            pinnedThreadId: chiefThreadId,
            defaultProjectId: null,
            awarenessScope: { kind: "all_local", projectIds: [] },
            ownerDmDesktopGrants: [],
            createdAt: 1,
            updatedAt: 1,
          },
          threadId: chiefThreadId,
        });
      }
      return jsonResponse({});
    }),
  );

  function ExternalDefaultComposerHarness() {
    const targetRef = scopeThreadRef(envId, chiefThreadId);
    const currentDraft = useComposerDraftStore.getState().getComposerDraft(targetRef);
    const promptRef = useRef(currentDraft?.prompt ?? "");
    const imagesRef = useRef<ComposerImageAttachment[]>(currentDraft?.images ?? []);
    const filesRef = useRef<ComposerFileAttachment[]>(currentDraft?.files ?? []);
    const terminalRef = useRef<TerminalContextDraft[]>([]);
    const composerRef = useRef<ChatComposerHandle | null>(null);
    return (
      <ToastProvider>
        <TooltipProvider>
          <ChatComposer
            {...makeChatComposerTestProps({
              composerDraftTarget: targetRef,
              environmentId: envId,
              routeThreadRef: targetRef,
              activeThreadId: chiefThreadId,
              providerStatuses: [piProvider, acpProvider],
              activeThreadModelSelection: {
                instanceId: acpInstanceId,
                model: "default",
              },
              promptRef,
              composerImagesRef: imagesRef,
              composerFilesRef: filesRef,
              composerTerminalContextsRef: terminalRef,
              composerRef,
              onSend: extOnSend,
              scheduleComposerFocus: vi.fn(),
            })}
          />
        </TooltipProvider>
      </ToastProvider>
    );
  }
  const extOnSend = vi.fn();

  {
    await using _screen = await render(
      <ToastProvider>
        <ChiefNavigatorOnboardingGate enabled>
          <div data-testid="workspace-ext-default">WORKSPACE_EXT_DEFAULT</div>
        </ChiefNavigatorOnboardingGate>
      </ToastProvider>,
      { router: "/" },
    );

    await expect.element(page.getByTestId("onboarding-composer-input")).toBeVisible();
    await page.getByTestId("onboarding-model-picker-btn").click();
    await page.getByTestId("onboarding-model-option-default").click();
    await page.getByTestId("onboarding-composer-input").fill("用非 Pi 的 default 发第一条消息");
    await page.getByTestId("onboarding-send-btn").click();

    await expect.element(page.getByTestId("workspace-ext-default")).toBeVisible();
    const handoff = peekOnboardingHandoffSend();
    expect(handoff).not.toBeNull();
    expect(handoff?.expectedModelSelection).toEqual({
      instanceId: acpInstanceId,
      model: "default",
    });

    await using _composer = await render(<ExternalDefaultComposerHarness />, { router: "/" });
    await expect.poll(() => extOnSend.mock.calls.length).toBe(1);
    expect(peekOnboardingHandoffSend()).toBeNull();
  }

  expect(
    scheduleOnboardingHandoffSend({
      environmentId: envId,
      threadId: chiefThreadId,
      draftId: null,
      expectedPrompt: "Pi 裸 default 仍必须拦截",
      expectedImageIds: [],
      expectedFileIds: [],
      expectedModelSelection: { instanceId: ProviderInstanceId.make("xtworkPi"), model: "default" },
      providerEntry: piEntry,
    }),
  ).toBe("");
  expect(peekOnboardingHandoffSend()).toBeNull();

  useComposerDraftStore.setState({ draftsByThreadKey: {}, draftThreadsByThreadKey: {} });
  setLeaderDirectorySnapshot([makeLeader("leader-1", "小瞳", chiefThreadId)]);
  setPrimaryLeaderState({ primaryLeaderId: "leader-1", onboardingRequired: false });
  openReopenedOnboarding();
  {
    await using _host = await render(
      <ToastProvider>
        <XtworkOnboardingHosts />
      </ToastProvider>,
      { router: "/" },
    );
    await expect.element(page.getByTestId("reopened-onboarding-view")).toBeVisible();
    await page.getByTestId("onboarding-model-picker-btn").click();
    await page.getByTestId("onboarding-model-option-default").click();
    await page.getByTestId("onboarding-composer-input").fill("重新打开引导也支持非 Pi default");
    await page.getByTestId("onboarding-send-btn").click();

    await expect.poll(() => peekOnboardingHandoffSend()?.expectedModelSelection).toEqual({
      instanceId: acpInstanceId,
      model: "default",
    });
  }
});

it("renders two local welcome messages and one non-sending suggestion only on initial onboarding without layout jump or overwriting drafts", async () => {
  await page.viewport(1280, 860);
  stubDesktopBridge();

  const fetchSpy = vi.fn(async (_input: RequestInfo | URL) => jsonResponse({}));
  vi.stubGlobal("fetch", fetchSpy);
  testEnv.primaryEnvironmentId = EnvironmentId.make("local");
  setBuiltInPiModels([["personal-a/gpt-4o", "GPT-4o"]]);
  setModelChannelsStoreForTests({
    state: {
      catalogVersion: "test",
      catalog: [],
      channels: [
        {
          id: "personal-a",
          name: "个人渠道 A",
          provider: "openai-compatible",
          baseUrl: "https://api.example.invalid/v1",
          enabled: true,
          hasCredentials: true,
          isTeamChannel: false,
          mixEnabled: false,
          immutableFields: [],
          models: [{ id: "gpt-4o", name: "GPT-4o", enabled: true }],
          createdAt: 1,
          updatedAt: 1,
        },
      ],
      companyAuth: { phase: "signed-out", revision: 1 },
      companyAccess: { eligible: false, revision: 1 },
      oauthSessions: [],
      defaultModelSlug: "personal-a/gpt-4o",
      enabledModelCount: 1,
      zeroChannelState: false,
    },
    loaded: true,
  });

  const initialDraftId = DraftId.make("welcome-conversation-initial");
  const attachedFile = new File(["notes"], "desktop-plan.txt", { type: "text/plain" });
  useComposerDraftStore.getState().addFiles(initialDraftId, [
    {
      type: "file",
      id: "welcome-att-1",
      name: "desktop-plan.txt",
      mimeType: "text/plain",
      sizeBytes: attachedFile.size,
      file: attachedFile,
    },
  ]);

  const onSendDraft = vi.fn();
  {
    await using _screen = await render(
      <ToastProvider>
        <XtworkOnboardingScreen
          mode="initial"
          draftId={initialDraftId}
          chiefDraft={{ name: "小瞳", avatar: "", role: "", defaultProjectId: "" }}
          submitting={false}
          onOpenCustomize={() => {}}
          onOpenLegacyImport={() => {}}
          onSendDraft={onSendDraft}
          onPrimaryAction={() => {}}
        />
      </ToastProvider>,
      { router: "/" },
    );

    const msg0 = page.getByTestId("onboarding-welcome-message-0");
    const msg1 = page.getByTestId("onboarding-welcome-message-1");
    const suggestionBtn = page.getByTestId("onboarding-welcome-suggestion-btn");
    const input = page.getByTestId("onboarding-composer-input").element() as HTMLTextAreaElement;
    const bubble = page.getByTestId("onboarding-bubble").element() as HTMLElement;

    await expect.element(msg0).toHaveTextContent(
      "嘿，我是小瞳。从今天起我来管理你的领航员团队，领航员可以管理你的会话、管理你的项目，需要拍板和管理的事找我就行。",
    );
    await expect.element(msg1).toHaveTextContent("现在只有我一个总主管，告诉我你需要做些什么？");
    await expect.element(suggestionBtn).toHaveTextContent("帮我整理一下我的桌面");
    expect(input.placeholder).toBe("回复小瞳…");
    expect(msg1.element().getBoundingClientRect().width).toBeLessThan(
      msg0.element().getBoundingClientRect().width,
    );

    const beforeBubbleTop = bubble.getBoundingClientRect().top;
    expect(
      fetchSpy.mock.calls.every(
        (call) => typeof call[0] === "string" && call[0].endsWith("/api/xtwork/channels/state"),
      ),
    ).toBe(true);
    fetchSpy.mockClear();
    await suggestionBtn.click();
    await expect.element(page.getByTestId("onboarding-composer-input")).toHaveValue(
      "帮我整理一下我的桌面",
    );
    expect(page.getByTestId("onboarding-welcome-suggestion-btn").query()).toBeNull();
    expect(onSendDraft).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(useComposerDraftStore.getState().getComposerDraft(initialDraftId)?.files).toHaveLength(1);
    expect(document.activeElement).toBe(input);
    expect(input.selectionStart).toBe("帮我整理一下我的桌面".length);
    expect(input.selectionEnd).toBe("帮我整理一下我的桌面".length);
    expect(Math.abs(bubble.getBoundingClientRect().top - beforeBubbleTop)).toBeLessThanOrEqual(1);

    await page.getByTestId("onboarding-composer-input").fill("我自己的草稿内容");
    expect(page.getByTestId("onboarding-welcome-suggestion-btn").query()).toBeNull();
    expect(useComposerDraftStore.getState().getComposerDraft(initialDraftId)?.files).toHaveLength(1);
    expect(onSendDraft).not.toHaveBeenCalled();

    await page.getByTestId("onboarding-composer-input").fill("");
    await expect.element(page.getByTestId("onboarding-welcome-suggestion-btn")).toBeVisible();
    expect(Math.abs(bubble.getBoundingClientRect().top - beforeBubbleTop)).toBeLessThanOrEqual(1);
    await page.getByTestId("onboarding-welcome-suggestion-btn").click();
    await expect.element(page.getByTestId("onboarding-composer-input")).toHaveValue(
      "帮我整理一下我的桌面",
    );
    expect(page.getByTestId("onboarding-welcome-suggestion-btn").query()).toBeNull();
    expect(useComposerDraftStore.getState().getComposerDraft(initialDraftId)?.files).toHaveLength(1);
    expect(Math.abs(bubble.getBoundingClientRect().top - beforeBubbleTop)).toBeLessThanOrEqual(1);
    await page.getByTestId("onboarding-composer-input").fill("我自己的草稿内容");

    await page.getByTestId("onboarding-model-picker-btn").click();
    await page.getByTestId("onboarding-model-manage-item").click();
    await expect.element(page.getByTestId("onboarding-connect-dialog")).toBeVisible();
    await page.getByRole("button", { name: "取消" }).click();
    await expect.element(page.getByTestId("onboarding-composer-input")).toHaveValue(
      "我自己的草稿内容",
    );
    expect(onSendDraft).not.toHaveBeenCalled();

    for (const [w, h] of [
      [320, 610],
      [520, 358],
      [1280, 860],
    ] as const) {
      await page.viewport(w, h);
      await new Promise((r) => setTimeout(r, 60));
      const bubbleRect = bubble.getBoundingClientRect();
      const toyRect = page.getByTestId("onboarding-plush-slot").element().getBoundingClientRect();
      expect(bubbleRect.bottom).toBeLessThanOrEqual(toyRect.top + 1);
    }

    await page.getByTestId("onboarding-send-btn").click();
    expect(onSendDraft).toHaveBeenCalledTimes(1);
  }

  {
    await using _reopen = await render(
      <ToastProvider>
        <XtworkOnboardingScreen
          mode="reopened"
          draftId={DraftId.make("welcome-conversation-reopened")}
          chiefDraft={{ name: "小瞳", avatar: "", role: "", defaultProjectId: "" }}
          submitting={false}
          onOpenCustomize={() => {}}
          onOpenLegacyImport={() => {}}
          onSendDraft={() => {}}
          onPrimaryAction={() => {}}
        />
      </ToastProvider>,
      { router: "/" },
    );

    expect(page.getByTestId("onboarding-welcome-conversation").query()).toBeNull();
    expect(document.body.textContent ?? "").not.toContain("现在只有我一个总主管");
  }
});

it("preserves server-retained role on initial primary leader creation unless user explicitly edited role across skip, send, and retry", async () => {
  await page.viewport(1280, 860);
  stubDesktopBridge();
  testEnv.primaryEnvironmentId = EnvironmentId.make("local");
  setBuiltInPiModels([["personal-a/gpt-4o", "GPT-4o"]]);
  setModelChannelsStoreForTests({
    state: {
      catalogVersion: "test",
      catalog: [],
      channels: [
        {
          id: "personal-a",
          name: "个人渠道 A",
          provider: "openai-compatible",
          baseUrl: "https://api.example.invalid/v1",
          enabled: true,
          hasCredentials: true,
          isTeamChannel: false,
          mixEnabled: false,
          immutableFields: [],
          models: [{ id: "gpt-4o", name: "GPT-4o", enabled: true }],
          createdAt: 1,
          updatedAt: 1,
        },
      ],
      companyAuth: { phase: "signed-out", revision: 1 },
      companyAccess: { eligible: false, revision: 1 },
      oauthSessions: [],
      defaultModelSlug: "personal-a/gpt-4o",
      enabledModelCount: 1,
      zeroChannelState: false,
    },
    loaded: true,
  });

  const patchBodies: Array<Record<string, unknown>> = [];
  let postAttempts = 0;
  let failFirst = true;
  const serverPreservedRole = "旧版已迁入的自定义总主管职责";

  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/api/xtwork/im/leaders/primary") && (!init?.method || init.method === "GET")) {
        return jsonResponse({ primaryLeaderId: null, leader: null, onboardingRequired: true });
      }
      if (url.endsWith("/api/xtwork/im/leaders/primary") && init?.method === "POST") {
        postAttempts += 1;
        if (failFirst && postAttempts === 1) {
          return jsonResponse({ error: "HTTP 503" }, 503);
        }
        const parsed = JSON.parse(String(init.body ?? "{}")) as Record<string, unknown>;
        return jsonResponse({
          primaryLeaderId: "leader-migrated",
          leader: {
            id: "leader-migrated",
            name: String(parsed.name ?? "小瞳"),
            avatar: String(parsed.avatar ?? ""),
            role: serverPreservedRole,
            status: "active",
            pinnedThreadId: "xtwork-leader-migrated",
            defaultProjectId: null,
            awarenessScope: { kind: "all_local", projectIds: [] },
            ownerDmDesktopGrants: [],
            createdAt: 1,
            updatedAt: 1,
          },
          threadId: "xtwork-leader-migrated",
        });
      }
      if (url.includes("/api/xtwork/im/leaders/leader-migrated") && init?.method === "PATCH") {
        patchBodies.push(JSON.parse(String(init.body ?? "{}")) as Record<string, unknown>);
        return jsonResponse({ leader: { id: "leader-migrated" } });
      }
      return jsonResponse({});
    }),
  );

  {
    await using _screen = await render(
      <ToastProvider>
        <ChiefNavigatorOnboardingGate enabled>
          <div data-testid="workspace-role-preserved-retry">PRESERVED_RETRY</div>
        </ChiefNavigatorOnboardingGate>
      </ToastProvider>,
      { router: "/" },
    );
    await expect.element(page.getByTestId("chief-onboarding-submit")).toBeVisible();
    await page.getByTestId("chief-onboarding-submit").click();
    await expect.element(page.getByTestId("chief-onboarding-retry-target-btn")).toBeVisible();
    await page.getByTestId("chief-onboarding-retry-target-btn").click();
    await expect.element(page.getByTestId("workspace-role-preserved-retry")).toBeVisible();
    expect(patchBodies).toEqual([]);
  }

  resetLeaderDirectorySnapshotForTests();
  resetXtworkOnboardingUiForTests();
  failFirst = false;
  patchBodies.length = 0;

  {
    await using _screen = await render(
      <ToastProvider>
        <ChiefNavigatorOnboardingGate enabled>
          <div data-testid="workspace-role-edited">EDITED</div>
        </ChiefNavigatorOnboardingGate>
      </ToastProvider>,
      { router: "/" },
    );
    await expect.element(page.getByTestId("chief-onboarding-customize-btn")).toBeVisible();
    await page.getByTestId("chief-onboarding-customize-btn").click();
    const roleInput = page.getByTestId("chief-onboarding-role");
    await expect.element(roleInput).toBeVisible();
    await roleInput.fill("用户主动修改后的职责");
    await page.getByTestId("chief-personalize-save").click();
    await page.getByTestId("chief-onboarding-submit").click();
    await expect.element(page.getByTestId("workspace-role-edited")).toBeVisible();
    expect(patchBodies).toEqual([{ role: "用户主动修改后的职责" }]);
  }
});

it("never auto-selects company models from gateway default or sole candidate in initial or reopened onboarding while preserving explicit selections and drafts", async () => {
  stubDesktopBridge();
  await page.viewport(1280, 900);

  const piInstanceId = ProviderInstanceId.make("xtworkPi");
  const companyChannel = {
    id: "xiaotong-work-team",
    name: "公司团队",
    provider: "company-team",
    baseUrl: "",
    enabled: true,
    hasCredentials: true,
    isTeamChannel: true,
    mixEnabled: false,
    immutableFields: [],
    createdAt: 1,
    updatedAt: 1,
    models: [{ id: "deepseek-flash", name: "DeepSeek Flash", enabled: true }],
  };
  const personalChannel = {
    id: "personal-a",
    name: "我的渠道",
    provider: "openai",
    baseUrl: "https://api.example.com/v1",
    enabled: true,
    hasCredentials: true,
    isTeamChannel: false,
    mixEnabled: false,
    immutableFields: [],
    createdAt: 1,
    updatedAt: 1,
    models: [{ id: "gpt-4o", name: "GPT-4o", enabled: true }],
  };
  const verifiedMember = { subject: "u1", userId: 1, name: "Mizu", username: "mizu" };

  const bothProvider = makePiProvider(
    [
      {
        slug: "xiaotong-work-team/deepseek-flash",
        name: "DeepSeek Flash",
        subProvider: "xiaotong-work-team",
        isCustom: false,
        capabilities: null,
      },
      {
        slug: "personal-a/gpt-4o",
        name: "GPT-4o",
        subProvider: "personal-a",
        isCustom: false,
        capabilities: null,
      },
    ],
    "ready",
  );
  const entries = providerInstanceEntriesFor(
    [bothProvider],
    {
      ...DEFAULT_SERVER_SETTINGS,
      providerInstances: {
        ...DEFAULT_SERVER_SETTINGS.providerInstances,
        [piInstanceId]: {
          driver: ProviderDriverKind.make("pi"),
          enabled: true,
          config: {},
        },
      },
    },
    null,
  );

  const companyDefaultWithPersonalState = {
    catalogVersion: "test",
    catalog: [],
    channels: [companyChannel, personalChannel],
    companyAccess: { eligible: true, revision: 1 },
    companyAuth: { phase: "signed-in" as const, revision: 2, member: verifiedMember },
    oauthSessions: [],
    defaultModelSlug: "xiaotong-work-team/deepseek-flash",
    enabledModelCount: 2,
    zeroChannelState: false,
  };
  const bothOptions = resolveOnboardingModelOptions({
    channelsState: companyDefaultWithPersonalState,
    providerEntries: entries,
    isPrimaryDesktop: true,
    isEn: false,
  });
  const implicitBoth = resolveOnboardingModelSelection({
    options: bothOptions,
    channelsState: companyDefaultWithPersonalState,
    providerEntries: entries,
    draftSelection: null,
    isPrimaryDesktop: true,
    isEn: false,
  });
  expect(implicitBoth.canSend).toBe(false);
  expect(implicitBoth.modelSelectionRequired).toBe(true);
  expect(implicitBoth.selectedModelSelection).toBeNull();

  const soleCompanyNoDefaultState = {
    ...companyDefaultWithPersonalState,
    channels: [companyChannel],
    defaultModelSlug: null,
    enabledModelCount: 1,
  };
  const soleCompanyOptions = resolveOnboardingModelOptions({
    channelsState: soleCompanyNoDefaultState,
    providerEntries: entries,
    isPrimaryDesktop: true,
    isEn: false,
  });
  const implicitSoleCompany = resolveOnboardingModelSelection({
    options: soleCompanyOptions,
    channelsState: soleCompanyNoDefaultState,
    providerEntries: entries,
    draftSelection: null,
    isPrimaryDesktop: true,
    isEn: false,
  });
  expect(implicitSoleCompany.canSend).toBe(false);
  expect(implicitSoleCompany.modelSelectionRequired).toBe(true);
  expect(implicitSoleCompany.selectedModelSelection).toBeNull();

  const explicitCompany = resolveOnboardingModelSelection({
    options: soleCompanyOptions,
    channelsState: soleCompanyNoDefaultState,
    providerEntries: entries,
    draftSelection: { instanceId: piInstanceId, model: "xiaotong-work-team/deepseek-flash" },
    isPrimaryDesktop: true,
    isEn: false,
  });
  expect(explicitCompany.canSend).toBe(true);
  expect(explicitCompany.selectedModelSelection).toEqual({
    instanceId: piInstanceId,
    model: "xiaotong-work-team/deepseek-flash",
  });

  const chiefThreadId = ThreadId.make("xtwork-leader-personal-chief");
  const chiefRef = scopeThreadRef(testEnv.primaryEnvironmentId!, chiefThreadId);
  useComposerDraftStore.getState().setModelSelection(
    chiefRef,
    { instanceId: piInstanceId, model: "personal-a/gpt-4o" },
    { explicit: true },
  );

  setBuiltInPiModels([
    ["xiaotong-work-team/deepseek-flash", "DeepSeek Flash"],
    ["personal-a/gpt-4o", "GPT-4o"],
  ]);
  setLeaderDirectorySnapshot([makeLeader("leader-default", "小瞳", chiefThreadId)]);
  setPrimaryLeaderState({ primaryLeaderId: "leader-default", onboardingRequired: false });

  vi.stubGlobal(
    "fetch",
    vi.fn((input: RequestInfo | URL) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/api/xtwork/channels/state")) {
        return Promise.resolve(jsonResponse(companyDefaultWithPersonalState));
      }
      return Promise.resolve(jsonResponse({}));
    }),
  );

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
  await expect.element(page.getByTestId("onboarding-model-picker-btn")).toBeVisible();
  await expect.element(page.getByTestId("onboarding-send-btn")).not.toBeInTheDocument();

  await page.getByTestId("onboarding-composer-input").fill("只用我选的模型发送");
  await userEvent.keyboard("{Enter}");

  await expect.element(page.getByTestId("reopened-onboarding-dialog")).toBeVisible();
  await expect.element(page.getByTestId("onboarding-model-required-notice")).toBeVisible();
  expect(peekOnboardingHandoffSend()).toBeNull();
  expect(
    useComposerDraftStore.getState().getComposerDraft(chiefRef)?.modelSelectionByProvider[
      piInstanceId
    ]?.model,
  ).toBe("personal-a/gpt-4o");
  await expect
    .element(page.getByTestId("onboarding-composer-input"))
    .toHaveValue("只用我选的模型发送");

  await page.getByTestId("onboarding-model-option-personal-a/gpt-4o").click();
  await expect.element(page.getByTestId("onboarding-send-btn")).toBeVisible();
  await page.getByTestId("onboarding-send-btn").click();
  await expect.element(page.getByTestId("reopened-onboarding-dialog")).not.toBeInTheDocument();
  expect(peekOnboardingHandoffSend()?.expectedModelSelection).toEqual({
    instanceId: piInstanceId,
    model: "personal-a/gpt-4o",
  });
});

it("claims canonical invitation once when pasting full HTML+plain share copy in onboarding and ChatComposer without leaking copy or breaking drafts", async () => {
  stubDesktopBridge();
  await page.viewport(1280, 900);

  const shareCopy = `一起试试小瞳 Work！\n直接整段粘贴即可：${COMPANY_INVITATION}，再附一次 ${COMPANY_INVITATION}\n私密附言请勿上传`;
  const nearMissCopy = `分享片段 ${COMPANY_INVITATION.slice(0, -1)} 缺了尾字`;
  const claimBodies: Array<Record<string, unknown>> = [];
  let eligible = false;

  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/api/xtwork/channels/state")) {
        return jsonResponse(makeEmptyChannelsState(eligible));
      }
      if (url.endsWith("/api/xtwork/channels/company/claim") && init?.method === "POST") {
        const body = JSON.parse(String(init.body ?? "{}")) as Record<string, unknown>;
        claimBodies.push(body);
        eligible = true;
        return jsonResponse({
          accepted: true,
          companyAccess: { eligible: true, revision: claimBodies.length },
          state: makeEmptyChannelsState(true),
        });
      }
      return jsonResponse({});
    }),
  );

  {
    const onboardingDraftId = resolveOnboardingDraftId({
      mode: "initial",
      environmentId: EnvironmentId.make("local"),
    });
    await using _onboardingScreen = await render(
      <ToastProvider>
        <XtworkOnboardingScreen
          mode="initial"
          draftId={onboardingDraftId}
          chiefDraft={{ name: "小瞳", avatar: "", role: "总主管", defaultProjectId: "" }}
          submitting={false}
          onOpenCustomize={() => undefined}
          onOpenLegacyImport={() => undefined}
          onOpenChannels={() => undefined}
          onSendDraft={() => undefined}
          onPrimaryAction={() => undefined}
        />
      </ToastProvider>,
      { router: "/" },
    );

    const inputEl = page.getByTestId("onboarding-composer-input").element() as HTMLTextAreaElement;
    await page.getByTestId("onboarding-composer-input").fill("原有欢迎草稿");
    inputEl.setSelectionRange(2, 4);
    const fileInput = page.getByTestId("onboarding-file-input").element() as HTMLInputElement;
    const attachDt = new DataTransfer();
    attachDt.items.add(new File(["payload"], "keep-share.txt", { type: "text/plain" }));
    Object.defineProperty(fileInput, "files", { value: attachDt.files, configurable: true });
    fileInput.dispatchEvent(new Event("change", { bubbles: true }));
    await expect.element(page.getByTestId("onboarding-attachments-list")).toBeVisible();

    const nearDt = new DataTransfer();
    nearDt.setData("text/plain", nearMissCopy);
    nearDt.setData("text/html", `<p>${nearMissCopy}</p>`);
    inputEl.dispatchEvent(
      new ClipboardEvent("paste", { clipboardData: nearDt, bubbles: true, cancelable: true }),
    );
    expect(claimBodies).toHaveLength(0);

    const shareDt1 = new DataTransfer();
    shareDt1.setData("text/plain", shareCopy);
    shareDt1.setData("text/html", `<div>${shareCopy}</div>`);
    const shareDt2 = new DataTransfer();
    shareDt2.setData("text/plain", shareCopy);
    shareDt2.setData("text/html", `<div>${shareCopy}</div>`);
    inputEl.dispatchEvent(
      new ClipboardEvent("paste", { clipboardData: shareDt1, bubbles: true, cancelable: true }),
    );
    inputEl.dispatchEvent(
      new ClipboardEvent("paste", { clipboardData: shareDt2, bubbles: true, cancelable: true }),
    );

    await expect.element(page.getByTestId("onboarding-connect-dialog")).toBeVisible();
    await expect
      .poll(() => document.querySelector('[data-testid="onboarding-connect-dialog"] .xt-badge-card') !== null)
      .toBe(true);
    expect(claimBodies).toEqual([{ invitation: COMPANY_INVITATION }]);
    expect(useComposerDraftStore.getState().getComposerDraft(onboardingDraftId)?.prompt).toBe("原有欢迎草稿");
    expect(useComposerDraftStore.getState().getComposerDraft(onboardingDraftId)?.files).toHaveLength(1);
    expect(inputEl.selectionStart).toBe(2);
    expect(inputEl.selectionEnd).toBe(4);
    expect(
      JSON.stringify(partializeComposerDraftStoreState(useComposerDraftStore.getState())),
    ).not.toContain(COMPANY_INVITATION);
  }

  resetModelChannelsStoreForTests();
  eligible = false;
  claimBodies.length = 0;

  const envId = EnvironmentId.make("local");
  const threadId = ThreadId.make("thr-share-paste-chat");
  const threadRef = scopeThreadRef(envId, threadId);
  useComposerDraftStore.getState().setPrompt(threadRef, "普通对话已有草稿");
  useComposerDraftStore.getState().addFiles(threadRef, [
    {
      type: "file",
      id: "file-share-keep",
      name: "keep-chat-share.txt",
      mimeType: "text/plain",
      sizeBytes: 5,
      file: new File(["hello"], "keep-chat-share.txt", { type: "text/plain" }),
    },
  ]);

  const onSend = vi.fn();
  const composerRef = { current: null as ChatComposerHandle | null };
  const piProvider = makePiProvider([], "warning");

  await using _chatScreen = await render(
    <ToastProvider>
      <TooltipProvider>
        <ChatComposer
          {...makeChatComposerTestProps({
            environmentId: envId,
            activeThreadId: threadId,
            composerDraftTarget: threadRef,
            routeThreadRef: threadRef,
            providerStatuses: [piProvider],
            activeThreadModelSelection: {
              instanceId: ProviderInstanceId.make("xtworkPi"),
              model: "default",
            },
            promptRef: { current: "普通对话已有草稿" },
            composerImagesRef: { current: [] },
            composerFilesRef: {
              current: useComposerDraftStore.getState().getComposerDraft(threadRef)?.files ?? [],
            },
            composerTerminalContextsRef: { current: [] },
            composerRef,
            onSend,
          })}
        />
      </TooltipProvider>
    </ToastProvider>,
    { router: "/" },
  );

  const editor = page.getByTestId("composer-editor").element() as HTMLElement;
  const chatShareDt = new DataTransfer();
  chatShareDt.setData("text/plain", shareCopy);
  chatShareDt.setData("text/html", `<p>${shareCopy}</p>`);
  const chatDupDt = new DataTransfer();
  chatDupDt.setData("text/plain", shareCopy);
  editor.dispatchEvent(
    new ClipboardEvent("paste", { clipboardData: chatShareDt, bubbles: true, cancelable: true }),
  );
  editor.dispatchEvent(
    new ClipboardEvent("paste", { clipboardData: chatDupDt, bubbles: true, cancelable: true }),
  );

  await expect.poll(() => document.querySelector(".xt-badge-card") !== null).toBe(true);
  expect(claimBodies).toEqual([{ invitation: COMPANY_INVITATION }]);
  expect(onSend).not.toHaveBeenCalled();
  expect(useComposerDraftStore.getState().getComposerDraft(threadRef)?.prompt).toBe("普通对话已有草稿");
  expect(useComposerDraftStore.getState().getComposerDraft(threadRef)?.files.map((f) => f.name)).toEqual([
    "keep-chat-share.txt",
  ]);
  expect(
    JSON.stringify(partializeComposerDraftStoreState(useComposerDraftStore.getState())),
  ).not.toContain(COMPANY_INVITATION);

  await userEvent.keyboard("{Escape}");
  await expect.poll(() => document.querySelector(".xt-badge-card") === null).toBe(true);
  eligible = false;
  claimBodies.length = 0;

  const unfocusedDt = new DataTransfer();
  unfocusedDt.setData("text/plain", shareCopy);
  unfocusedDt.setData("text/html", `<span>${shareCopy}</span>`);
  expect(composerRef.current?.pasteTextAtEnd(shareCopy, { clipboardData: unfocusedDt })).toBe(true);
  await expect.poll(() => document.querySelector(".xt-badge-card") !== null).toBe(true);
  expect(claimBodies).toEqual([{ invitation: COMPANY_INVITATION }]);
  expect(useComposerDraftStore.getState().getComposerDraft(threadRef)?.prompt).toBe("普通对话已有草稿");
});

it("prioritizes invitation extraction over plain-text thread links and restores composer focus on unfocused paste so Escape cancels verification", async () => {
  stubDesktopBridge();
  await page.viewport(1280, 900);

  const envId = EnvironmentId.make("local");
  const threadId = ThreadId.make("thr-link-and-esc");
  const threadRef = scopeThreadRef(envId, threadId);
  const threadUrl = "https://app.t3.codes/threads/env-9/t9";
  const shareWithThreadUrl = `推荐你看这个会话 ${threadUrl}\n工牌标记：${COMPANY_INVITATION}\n私密说明不要发出去`;

  const plainLinkDt = new DataTransfer();
  plainLinkDt.setData("text/plain", shareWithThreadUrl);
  plainLinkDt.setData("text/html", `<p>${shareWithThreadUrl}</p>`);
  expect(hasExplicitPastedComposerContext(plainLinkDt)).toBe(false);

  const explicitContextDt = new DataTransfer();
  const explicitContextId = "ctx-explicit-1" as never;
  const explicitContextToken = formatComposerContextReference({
    kind: "terminal",
    contextId: explicitContextId,
    label: "Build",
  });
  explicitContextDt.setData("text/plain", `${explicitContextToken} ${COMPANY_INVITATION}`);
  const encodedExplicitFragment = encodeComposerContextFragment({
    version: 1,
    source: { environmentId: envId },
    records: [
      {
        version: 1,
        contextId: explicitContextId,
        kind: "terminal",
        label: "Build",
        terminalId: "build",
        terminalLabel: "Build",
        lineStart: 1,
        lineEnd: 1,
        text: "ok",
      },
    ],
  });
  explicitContextDt.setData(COMPOSER_CONTEXT_CLIPBOARD_MIME, encodedExplicitFragment ?? "");
  expect(hasExplicitPastedComposerContext(explicitContextDt)).toBe(true);

  interface DeferredClaim {
    readonly body: Record<string, unknown>;
    readonly signal: AbortSignal | null | undefined;
    readonly resolve: (response: Response) => void;
  }

  let eligible = false;
  const deferredClaims: DeferredClaim[] = [];

  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/api/xtwork/channels/state")) {
        return jsonResponse(makeEmptyChannelsState(eligible));
      }
      if (url.endsWith("/api/xtwork/channels/company/claim") && init?.method === "POST") {
        const body = JSON.parse(String(init.body ?? "{}")) as Record<string, unknown>;
        return await new Promise<Response>((resolve) => {
          deferredClaims.push({ body, signal: init.signal, resolve });
        });
      }
      return jsonResponse({});
    }),
  );

  useComposerDraftStore.getState().setPrompt(threadRef, "保留已有草稿和选区");
  const onSend = vi.fn();
  const composerRef = { current: null as ChatComposerHandle | null };
  const piProvider = makePiProvider([], "warning");

  function ChatWithPasteToFocusHarness() {
    usePasteToFocusComposer(threadId, composerRef);
    return (
      <ToastProvider>
        <TooltipProvider>
          <div data-testid="timeline-area" tabIndex={0}>
            消息区
          </div>
          <ChatComposer
            {...makeChatComposerTestProps({
              environmentId: envId,
              activeThreadId: threadId,
              composerDraftTarget: threadRef,
              routeThreadRef: threadRef,
              providerStatuses: [piProvider],
              activeThreadModelSelection: {
                instanceId: ProviderInstanceId.make("xtworkPi"),
                model: "default",
              },
              promptRef: { current: "保留已有草稿和选区" },
              composerImagesRef: { current: [] },
              composerFilesRef: { current: [] },
              composerTerminalContextsRef: { current: [] },
              composerRef,
              onSend,
            })}
          />
        </TooltipProvider>
      </ToastProvider>
    );
  }

  await using _screen = await render(<ChatWithPasteToFocusHarness />, { router: "/" });

  const editor = page.getByTestId("composer-editor").element() as HTMLElement;
  editor.focus();
  const focusedLinkDt = new DataTransfer();
  focusedLinkDt.setData("text/plain", shareWithThreadUrl);
  focusedLinkDt.setData("text/html", `<a href="${threadUrl}">${threadUrl}</a> ${COMPANY_INVITATION}`);
  editor.dispatchEvent(
    new ClipboardEvent("paste", { clipboardData: focusedLinkDt, bubbles: true, cancelable: true }),
  );

  await expect.poll(() => deferredClaims.length).toBe(1);
  expect(deferredClaims[0]?.body).toEqual({ invitation: COMPANY_INVITATION });
  expect(useComposerDraftStore.getState().getComposerDraft(threadRef)?.prompt).toBe("保留已有草稿和选区");
  expect(
    JSON.stringify(partializeComposerDraftStoreState(useComposerDraftStore.getState())),
  ).not.toContain(COMPANY_INVITATION);

  await userEvent.keyboard("{Escape}");
  await expect.poll(() => deferredClaims[0]?.signal?.aborted).toBe(true);
  deferredClaims[0]?.resolve(
    jsonResponse({
      accepted: true,
      companyAccess: { eligible: true, revision: 1 },
      state: makeEmptyChannelsState(true),
    }),
  );
  await new Promise((resolve) => window.setTimeout(resolve, 40));
  expect(document.querySelector(".xt-badge-card")).toBeNull();

  const timelineArea = page.getByTestId("timeline-area").element() as HTMLElement;
  timelineArea.focus();
  expect(document.activeElement).toBe(timelineArea);

  const unfocusedLinkDt = new DataTransfer();
  unfocusedLinkDt.setData("text/plain", shareWithThreadUrl);
  unfocusedLinkDt.setData("text/html", `<p>${shareWithThreadUrl}</p>`);
  window.dispatchEvent(
    new ClipboardEvent("paste", { clipboardData: unfocusedLinkDt, bubbles: true, cancelable: true }),
  );

  await expect.poll(() => deferredClaims.length).toBe(2);
  expect(deferredClaims[1]?.body).toEqual({ invitation: COMPANY_INVITATION });
  expect(document.activeElement).toBe(editor);
  expect(useComposerDraftStore.getState().getComposerDraft(threadRef)?.prompt).toBe("保留已有草稿和选区");

  await userEvent.keyboard("{Escape}");
  await expect.poll(() => deferredClaims[1]?.signal?.aborted).toBe(true);
  eligible = true;
  deferredClaims[1]?.resolve(
    jsonResponse({
      accepted: true,
      companyAccess: { eligible: true, revision: 2 },
      state: makeEmptyChannelsState(true),
    }),
  );
  await new Promise((resolve) => window.setTimeout(resolve, 40));
  expect(document.querySelector(".xt-badge-card")).toBeNull();
  expect(onSend).not.toHaveBeenCalled();

  const normalThreadLinkOnlyDt = new DataTransfer();
  normalThreadLinkOnlyDt.setData("text/plain", `看看普通会话 ${threadUrl}`);
  expect(
    composerRef.current?.pasteTextAtEnd(`看看普通会话 ${threadUrl}`, {
      clipboardData: normalThreadLinkOnlyDt,
    }),
  ).toBe(false);
  expect(deferredClaims.length).toBe(2);
});

it("excludes 12 unready static catalog models in initial and reopened onboarding and keeps connect/model controls anchored in the bottom-right tool group without overlapping Send across states and narrow viewports", async () => {
  stubDesktopBridge();
  await page.viewport(1280, 860);

  const envId = EnvironmentId.make("local");
  const chiefThreadId = ThreadId.make("xtwork-leader-anchor-test");
  const twelveStaticClaudeModels: ServerProvider["models"] = [
    { slug: "claude-opus-5-5", name: "Claude Opus 5.5", isCustom: false, capabilities: null },
    { slug: "claude-sonnet-5-5", name: "Claude Sonnet 5.5", isCustom: false, capabilities: null },
    { slug: "claude-fable-5-2", name: "Claude Fable 5.2", isCustom: false, capabilities: null },
    { slug: "claude-fable-5-1", name: "Claude Fable 5.1", isCustom: false, capabilities: null },
    { slug: "claude-fable-5", name: "Claude Fable 5", isCustom: false, capabilities: null },
    { slug: "claude-opus-5", name: "Claude Opus 5", isCustom: false, capabilities: null },
    { slug: "claude-opus-4-8", name: "Claude Opus 4.8", isCustom: false, capabilities: null },
    { slug: "claude-opus-4-7", name: "Claude Opus 4.7", isCustom: false, capabilities: null },
    { slug: "claude-opus-4-6", name: "Claude Opus 4.6", isCustom: false, capabilities: null },
    { slug: "claude-opus-4-5", name: "Claude Opus 4.5", isCustom: false, capabilities: null },
    { slug: "claude-sonnet-5", name: "Claude Sonnet 5", isCustom: false, capabilities: null },
    { slug: "claude-haiku-4-5", name: "Claude Haiku 4.5", isCustom: false, capabilities: null },
  ];

  const zeroPi: ServerProvider = {
    instanceId: ProviderInstanceId.make("xtworkPi"),
    driver: ProviderDriverKind.make("pi"),
    isBuiltInAssistant: true,
    displayName: "小瞳",
    enabled: true,
    installed: true,
    version: "1.10.0",
    status: "warning",
    auth: { status: "unknown", type: "builtIn" },
    checkedAt: "2026-04-08T00:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
  };
  const pendingCachedClaude: ServerProvider = {
    instanceId: ProviderInstanceId.make("claudeAgent"),
    driver: ProviderDriverKind.make("claudeAgent"),
    displayName: "Claude Code",
    enabled: true,
    installed: true,
    version: "2.1.300",
    status: "ready",
    probePending: true,
    auth: { status: "authenticated" },
    checkedAt: "2026-04-08T00:00:00.000Z",
    models: twelveStaticClaudeModels,
    slashCommands: [],
    skills: [],
  };
  const unauthenticatedClaude: ServerProvider = {
    ...pendingCachedClaude,
    probePending: undefined,
    status: "error",
    auth: { status: "unauthenticated" },
  };
  const unreadyCodex: ServerProvider = {
    instanceId: ProviderInstanceId.make("codex"),
    driver: ProviderDriverKind.make("codex"),
    displayName: "Codex",
    enabled: true,
    installed: true,
    version: "0.159.0",
    status: "warning",
    auth: { status: "unauthenticated" },
    checkedAt: "2026-04-08T00:00:00.000Z",
    models: [{ slug: "default", name: "Agent Default", isCustom: false, isDefault: true, capabilities: null }],
    slashCommands: [],
    skills: [],
  };

  const assertBottomRightAnchor = (expectedControlTestId: string, expectSend: boolean) => {
    const bubble = page.getByTestId("onboarding-bubble").element() as HTMLElement;
    const attach = page.getByTestId("onboarding-attach-btn").element() as HTMLElement;
    const rightGroup = page.getByTestId("onboarding-tools-right").element() as HTMLElement;
    const control = page.getByTestId(expectedControlTestId).element() as HTMLElement;
    expect(attach.closest(".xt-onb-tools-left")).not.toBeNull();
    expect(rightGroup.contains(control)).toBe(true);
    expect(attach.closest(".xt-onb-tools-left")?.contains(control)).toBe(false);

    const bubbleRect = bubble.getBoundingClientRect();
    const attachRect = attach.getBoundingClientRect();
    const controlRect = control.getBoundingClientRect();
    expect(attachRect.left).toBeGreaterThanOrEqual(bubbleRect.left);
    expect(controlRect.left).toBeGreaterThan(attachRect.right - 0.5);
    expect(controlRect.right).toBeLessThanOrEqual(bubbleRect.right + 0.5);
    expect(controlRect.right).toBeLessThanOrEqual(window.innerWidth + 0.5);

    if (expectSend) {
      const send = page.getByTestId("onboarding-send-btn").element() as HTMLElement;
      expect(rightGroup.contains(send)).toBe(true);
      const sendRect = send.getBoundingClientRect();
      expect(controlRect.right).toBeLessThanOrEqual(sendRect.left + 0.5);
      expect(sendRect.right).toBeLessThanOrEqual(bubbleRect.right + 0.5);
      expect(sendRect.right).toBeLessThanOrEqual(window.innerWidth + 0.5);
    } else {
      expect(document.querySelector('[data-testid="onboarding-send-btn"]')).toBeNull();
    }
  };

  let channelsResponse: () => Response = () => jsonResponse(makeEmptyChannelsState(false));
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/api/xtwork/channels/state")) {
        return channelsResponse();
      }
      if (url.endsWith("/api/xtwork/im/leaders/primary") && (!init?.method || init.method === "GET")) {
        return jsonResponse({ primaryLeaderId: null, leader: null, onboardingRequired: true });
      }
      return jsonResponse({});
    }),
  );

  testEnv.primaryEnvironmentId = envId;
  testEnv.setProviders([zeroPi, pendingCachedClaude, unreadyCodex], envId);
  setModelChannelsStoreForTests({ state: null, loaded: false, loading: true, loadError: null });

  {
    await using _screen = await render(
      <ToastProvider>
        <ChiefNavigatorOnboardingGate enabled>
          <div data-testid="workspace-anchor-check">WORKSPACE</div>
        </ChiefNavigatorOnboardingGate>
      </ToastProvider>,
      { router: "/" },
    );

    await expect.element(page.getByTestId("chief-onboarding-connect-btn")).toBeVisible();
    expect(document.querySelector('[data-testid="onboarding-model-picker-btn"]')).toBeNull();
    assertBottomRightAnchor("chief-onboarding-connect-btn", false);

    testEnv.setProviders([zeroPi, unauthenticatedClaude, unreadyCodex], envId);
    setModelChannelsStoreForTests({ state: makeEmptyChannelsState(false), loaded: true, loading: false, loadError: null });
    await expect.element(page.getByTestId("chief-onboarding-connect-btn")).toBeVisible();
    expect(document.querySelector('[data-testid="onboarding-model-picker-btn"]')).toBeNull();
    assertBottomRightAnchor("chief-onboarding-connect-btn", false);

    const input = page.getByTestId("onboarding-composer-input");
    await userEvent.fill(input, "连接前先写一条草稿");
    assertBottomRightAnchor("chief-onboarding-connect-btn", false);

    await page.getByTestId("chief-onboarding-connect-btn").click();
    await expect.element(page.getByTestId("onboarding-connect-dialog")).toBeVisible();
    await expect.element(page.getByTestId("chief-navigator-onboarding")).toBeVisible();
    await userEvent.keyboard("{Escape}");
    await expect.element(page.getByTestId("onboarding-connect-dialog")).not.toBeInTheDocument();
    expect((input.element() as HTMLTextAreaElement).value).toBe("连接前先写一条草稿");

    setModelChannelsStoreForTests({ state: null, loaded: true, loading: false, loadError: "network error" });
    await expect.element(page.getByTestId("onboarding-model-retry-btn")).toBeVisible();
    assertBottomRightAnchor("chief-onboarding-connect-btn", false);

    const singleReadyState: ModelChannelsStateView = {
      catalogVersion: "test",
      catalog: [],
      channels: [
        {
          id: "personal-long",
          name: "超长自定义个人模型渠道名称测试",
          provider: "openai-compatible",
          baseUrl: "https://api.example.invalid/v1",
          enabled: true,
          hasCredentials: true,
          isTeamChannel: false,
          mixEnabled: false,
          immutableFields: [],
          models: [{ id: "gpt-4o-mini", name: "GPT-4o Mini Long Display", enabled: true }],
          createdAt: 1,
          updatedAt: 1,
        },
      ],
      companyAuth: { phase: "signed-out", revision: 1 },
      companyAccess: { eligible: false, revision: 1 },
      oauthSessions: [],
      defaultModelSlug: "personal-long/gpt-4o-mini",
      enabledModelCount: 1,
      zeroChannelState: false,
    };
    const readyPi: ServerProvider = {
      ...zeroPi,
      status: "ready",
      auth: { status: "authenticated", type: "builtIn" },
      models: [
        {
          slug: "personal-long/gpt-4o-mini",
          name: "GPT-4o Mini Long Display",
          subProvider: "personal-long",
          isCustom: false,
          capabilities: null,
        },
      ],
    };
    const readyReportedClaude: ServerProvider = {
      ...unauthenticatedClaude,
      status: "ready",
      auth: { status: "authenticated", type: "apiKey" },
      models: [
        { slug: "claude-sonnet-5-5", name: "Claude Sonnet 5.5", isCustom: false, capabilities: null },
      ],
    };
    const readyCodexDefault: ServerProvider = {
      ...unreadyCodex,
      status: "ready",
      auth: { status: "authenticated" },
    };

    channelsResponse = () => jsonResponse(singleReadyState);
    testEnv.setProviders([readyPi, readyReportedClaude, readyCodexDefault], envId);
    setModelChannelsStoreForTests({ state: singleReadyState, loaded: true, loading: false, loadError: null });

    await expect.element(page.getByTestId("onboarding-model-picker-btn")).toBeVisible();
    await expect.element(page.getByTestId("onboarding-send-btn")).toBeVisible();
    assertBottomRightAnchor("onboarding-model-picker-btn", true);

    await page.getByTestId("onboarding-model-picker-btn").click();
    const visibleOptions = Array.from(
      document.querySelectorAll<HTMLElement>('[data-testid^="onboarding-model-option-"]'),
    ).map((node) => node.getAttribute("data-testid"));
    expect(visibleOptions).toEqual([
      "onboarding-model-option-personal-long/gpt-4o-mini",
      "onboarding-model-option-claude-sonnet-5-5",
      "onboarding-model-option-default",
    ]);
    await userEvent.keyboard("{Escape}");

    const sampleFile = new File(["attachment body"], "notes.txt", { type: "text/plain" });
    const dt = new DataTransfer();
    dt.items.add(sampleFile);
    const fileInput = page.getByTestId("onboarding-file-input").element() as HTMLInputElement;
    fileInput.files = dt.files;
    fileInput.dispatchEvent(new Event("change", { bubbles: true }));
    await expect.element(page.getByTestId("onboarding-attachments-list")).toBeVisible();
    assertBottomRightAnchor("onboarding-model-picker-btn", true);

    await page.viewport(360, 780);
    await new Promise((resolve) => window.requestAnimationFrame(() => resolve(undefined)));
    assertBottomRightAnchor("onboarding-model-picker-btn", true);

    setModelChannelsStoreForTests({
      state: { ...singleReadyState, defaultModelSlug: null },
      loaded: true,
      loading: false,
      loadError: null,
    });
    await expect.element(page.getByTestId("onboarding-model-picker-btn")).toHaveAttribute(
      "data-unavailable",
      "true",
    );
    assertBottomRightAnchor("onboarding-model-picker-btn", false);
  }

  await page.viewport(1280, 860);
  useComposerDraftStore.setState({ draftsByThreadKey: {}, draftThreadsByThreadKey: {} });
  testEnv.setProviders([zeroPi, unauthenticatedClaude, unreadyCodex], envId);
  setModelChannelsStoreForTests({ state: makeEmptyChannelsState(false), loaded: true, loading: false, loadError: null });
  setLeaderDirectorySnapshot([makeLeader("leader-1", "小瞳", chiefThreadId)]);
  setPrimaryLeaderState({ primaryLeaderId: "leader-1", onboardingRequired: false });
  openReopenedOnboarding();

  {
    await using _host = await render(
      <ToastProvider>
        <XtworkOnboardingHosts />
      </ToastProvider>,
      { router: "/" },
    );
    await expect.element(page.getByTestId("reopened-onboarding-view")).toBeVisible();
    await expect.element(page.getByTestId("chief-onboarding-connect-btn")).toBeVisible();
    expect(document.querySelector('[data-testid="onboarding-model-picker-btn"]')).toBeNull();
    assertBottomRightAnchor("chief-onboarding-connect-btn", false);
  }
});
