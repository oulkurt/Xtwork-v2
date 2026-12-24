import { createMemoryHistory } from "@tanstack/react-router";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import {
  EnvironmentId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  type ServerConfig,
  type ServerConfigStreamEvent,
  type ServerProvider,
} from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
import "~/components/ChatView";
import { resetModelChannelsStoreForTests } from "~/components/xtwork/modelChannelsStore";
import { DraftId, useComposerDraftStore } from "~/composerDraftStore";
import { __resetDesktopPrimaryAuthForTests } from "~/environments/primary/desktopAuth";
import { createNewThreadHandler } from "~/hooks/useHandleNewThread";
import { __setClientSettingsForTests, getClientSettings } from "~/hooks/useSettings";
import { seedDraftModelSelection } from "~/lib/seedDraftModelSelection";
import { getRouter } from "~/router";
import {
  CODEX_PROVIDER,
  ENVIRONMENT_ID,
  PROJECT_ID,
  dispatchedCommands,
  installFakeEnvironment,
  threadWithHistory,
  type FakeDriver,
} from "../../../test/fakeEnvironment";
import { act, render } from "../../../test/render";

const PROJECT_B_ID = ProjectId.make("project-render-b");

const devFeatureState = vi.hoisted(() => ({
  enabled: false,
}));

const liveConfigState = vi.hoisted(() => ({
  queues: new Set<Queue.Queue<ServerConfigStreamEvent>>(),
  lastBaseConfig: null as ServerConfig | null,
  overrideProviderInstances: {} as ServerConfig["settings"]["providerInstances"],
  overrideProjectSettingsOverrides: {} as ServerConfig["settings"]["projectSettingsOverrides"],
}));

const emitLiveServerConfig = async (
  providers: ReadonlyArray<ServerProvider>,
  providerInstances: ServerConfig["settings"]["providerInstances"],
  projectSettingsOverrides?: ServerConfig["settings"]["projectSettingsOverrides"],
): Promise<void> => {
  liveConfigState.overrideProviderInstances = providerInstances;
  if (projectSettingsOverrides !== undefined) {
    liveConfigState.overrideProjectSettingsOverrides = projectSettingsOverrides;
  }
  const base = liveConfigState.lastBaseConfig;
  if (!base) return;
  const nextConfig: ServerConfig = {
    ...base,
    providers,
    settings: {
      ...base.settings,
      defaultModelSelection: null,
      defaultRuntimeMode: null,
      providerInstances: {
        ...base.settings.providerInstances,
        [ProviderInstanceId.make("xtworkPi")]: {
          driver: ProviderDriverKind.make("pi"),
          displayName: "小瞳",
          enabled: true,
        },
        ...providerInstances,
      },
      projectSettingsOverrides: {
        ...base.settings.projectSettingsOverrides,
        ...liveConfigState.overrideProjectSettingsOverrides,
      },
    },
  };
  for (const queue of liveConfigState.queues) {
    await Effect.runPromise(Queue.offer(queue, { version: 1, type: "snapshot", config: nextConfig }));
  }
};

vi.mock("~/hooks/useDeveloperFeatures", async (original) => {
  const actual = await original<typeof import("~/hooks/useDeveloperFeatures")>();
  return {
    ...actual,
    readDeveloperFeatures: () => devFeatureState.enabled,
    readDeveloperFeaturesState: () => devFeatureState.enabled,
    useDeveloperFeatures: () => devFeatureState.enabled,
    useDesktopDeveloperFeatures: () => devFeatureState.enabled,
    useDesktopDeveloperFeaturesState: () => devFeatureState.enabled,
    useDeveloperFeaturesEnvironmentId: () => EnvironmentId.make("local"),
  };
});

vi.mock(
  "../../../../../packages/client-runtime/src/connection/driver.ts",
  async (importOriginal) => {
    const [actual, { fakeDriver }, contracts, Eff, Q, Str, Layer] = await Promise.all([
      importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
      import("../../../test/fakeEnvironment"),
      import("@t3tools/contracts"),
      import("effect/Effect"),
      import("effect/Queue"),
      import("effect/Stream"),
      import("effect/Layer"),
    ]);
    const withReproConfig = (config: ServerConfig): ServerConfig => {
      liveConfigState.lastBaseConfig = config;
      return {
        ...config,
        settings: {
          ...config.settings,
          defaultModelSelection: null,
          defaultRuntimeMode: null,
          providerInstances: {
            ...config.settings.providerInstances,
            [contracts.ProviderInstanceId.make("xtworkPi")]: {
              driver: contracts.ProviderDriverKind.make("pi"),
              displayName: "小瞳",
              enabled: true,
            },
            [contracts.ProviderInstanceId.make("xtworkCodebuddyCode")]: {
              driver: contracts.ProviderDriverKind.make("acpRegistry"),
              displayName: "Codebuddy Code",
              enabled: true,
            },
            [contracts.ProviderInstanceId.make("xtworkKimiCode")]: {
              driver: contracts.ProviderDriverKind.make("acpRegistry"),
              displayName: "Kimi Code",
              enabled: true,
            },
            ...liveConfigState.overrideProviderInstances,
          },
          projectSettingsOverrides: {
            ...config.settings.projectSettingsOverrides,
            ...liveConfigState.overrideProjectSettingsOverrides,
          },
        },
      };
    };
    const wrapConfigEvent = (event: ServerConfigStreamEvent): ServerConfigStreamEvent =>
      event.type === "snapshot" ? { ...event, config: withReproConfig(event.config) } : event;
    const wrappedDriver: FakeDriver = {
      ...fakeDriver,
      connect: (entry) =>
        Eff.map(fakeDriver.connect(entry), (lease) => {
          const wrapSub = () =>
            Str.unwrap(
              Eff.map(Q.unbounded<ServerConfigStreamEvent>(), (queue) => {
                liveConfigState.queues.add(queue);
                return Str.merge(
                  lease.session.subscribeServerConfig().pipe(Str.map(wrapConfigEvent)),
                  Str.fromQueue(queue),
                ).pipe(
                  Str.ensuring(
                    Eff.sync(() => {
                      liveConfigState.queues.delete(queue);
                    }),
                  ),
                );
              }),
            );
          const wrappedClient = new Proxy(lease.session.client, {
            get(target, prop, receiver) {
              if (prop === contracts.WS_METHODS.subscribeServerConfig) {
                return () => wrapSub();
              }
              return Reflect.get(target, prop, receiver);
            },
          });
          return {
            ...lease,
            session: {
              ...lease.session,
              initialConfig: Eff.map(lease.session.initialConfig, withReproConfig),
              subscribeServerConfig: wrapSub,
              client: wrappedClient,
            },
          };
        }),
    };
    return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, wrappedDriver) };
  },
);

vi.mock(import("~/rpc/requestLatencyState"), async (original) => ({
  ...(await original()),
  trackRpcRequestSent: () => {},
}));

let previousSettings = getClientSettings();

beforeEach(() => {
  previousSettings = getClientSettings();
  let storedClientSettings = {
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  };
  const noopUnsub = () => () => {};
  vi.stubGlobal("desktopBridge", {
    xtwork: true,
    getAppBranding: () => null,
    getRelayTelemetryEnabled: () => false,
    getClientPlatform: () => "darwin",
    getSystemLocale: () => "zh-CN",
    getPreferredSystemLanguages: () => ["zh-CN"],
    getLocalEnvironmentEnabled: () => true,
    getLocalEnvironmentBootstraps: () => [],
    getLocalEnvironmentBearerToken: async () => "test-bearer-token",
    getClientSettings: async () => storedClientSettings,
    setClientSettings: async (next: typeof storedClientSettings) => {
      storedClientSettings = next;
    },
    onNotificationBadgeClear: noopUnsub,
    onTrackpadScrollBegin: noopUnsub,
    onTrackpadScrollEnd: noopUnsub,
    onMenuAction: noopUnsub,
    onSnapShotEvent: noopUnsub,
    onQuitShortcut: noopUnsub,
    getWindowFullscreenState: () => false,
    onWindowFullscreenStateChange: noopUnsub,
    getWindowZoomFactor: () => 1,
    onUpdateState: noopUnsub,
    getUpdateState: async () => ({ status: "idle", channel: "latest" }),
    setTheme: async () => {},
    revealWindow: async () => {},
    appActivation: {
      setReady: async () => {},
      complete: async () => {},
      onRequest: noopUnsub,
    },
    webLinks: {
      setReady: async () => {},
      onOpen: noopUnsub,
    },
  });
  __setClientSettingsForTests(storedClientSettings);
});

afterEach(() => {
  devFeatureState.enabled = false;
  liveConfigState.overrideProviderInstances = {};
  liveConfigState.overrideProjectSettingsOverrides = {};
  __resetDesktopPrimaryAuthForTests();
  resetModelChannelsStoreForTests();
  __setClientSettingsForTests(previousSettings);
  vi.unstubAllGlobals();
});

it("keeps an unbound draft on built-in Xiaotong with full access under uninstalled ACP snapshot order and preserves explicit external faults", async () => {
  await page.viewport(1280, 900);
  const reproProviders = [
    {
      ...CODEX_PROVIDER,
      installed: true,
      status: "error",
      auth: { status: "unauthenticated", type: "apiKey" },
      message: "Codex app-server probe failed under CODEX_HOME=/Users/demo/.codex",
      models: [],
    },
    {
      instanceId: ProviderInstanceId.make("claudeAgent"),
      driver: "claudeAgent",
      enabled: true,
      installed: false,
      version: null,
      status: "error",
      auth: { status: "unknown" },
      checkedAt: "2026-03-17T19:12:28.000Z",
      message: "Claude CLI not found in PATH (CLAUDE_CONFIG_DIR=/Users/demo/.claude)",
      models: [],
      slashCommands: [],
      skills: [],
    },
    {
      instanceId: ProviderInstanceId.make("xtworkCodebuddyCode"),
      driver: "acpRegistry",
      displayName: "Codebuddy Code",
      setup: { canAuthenticate: false, canInstall: true },
      enabled: true,
      installed: false,
      version: "1.0.0",
      status: "warning",
      auth: { status: "unknown" },
      checkedAt: "2026-03-17T19:12:28.000Z",
      message: "ACP Registry agent 'codebuddy-code' has not been installed on this environment.",
      models: [],
      slashCommands: [],
      skills: [],
    },
    {
      instanceId: ProviderInstanceId.make("xtworkKimiCode"),
      driver: "acpRegistry",
      displayName: "Kimi Code",
      setup: { canAuthenticate: false, canInstall: true },
      enabled: true,
      installed: false,
      version: "1.0.0",
      status: "warning",
      auth: { status: "unknown" },
      checkedAt: "2026-03-17T19:12:28.000Z",
      message: "ACP Registry agent 'kimi-code' has not been installed on this environment.",
      models: [],
      slashCommands: [],
      skills: [],
    },
    {
      instanceId: ProviderInstanceId.make("xtworkPi"),
      driver: "pi",
      isBuiltInAssistant: true,
      displayName: "小瞳",
      enabled: true,
      installed: true,
      version: "1.10.0",
      status: "warning",
      auth: { status: "unknown", type: "builtIn" },
      checkedAt: "2026-03-17T19:12:28.000Z",
      message: "内置运行环境已就绪，请前往「设置 → 模型渠道」连接可用模型。",
      models: [],
      slashCommands: [],
      skills: [],
    },
  ];
  const explicitExternalThread = threadWithHistory("desktop-explicit-codebuddy", 1, {
    instanceId: ProviderInstanceId.make("xtworkCodebuddyCode"),
    model: "default",
  });
  using _environment = installFakeEnvironment([explicitExternalThread], {
    acceptCommands: true,
    extraProjects: [{ id: PROJECT_B_ID, title: "Project B" }],
    providers: reproProviders,
  });

  const originalFetch = globalThis.fetch;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.includes("/api/xtwork/channels/state")) {
      return Response.json({
        companyAccess: { eligible: false, revision: 0 },
        companyAuth: { phase: "signed-out", revision: 0 },
        channels: [],
        enabledModelCount: 0,
        defaultModelSlug: null,
        zeroChannelState: true,
      });
    }
    return originalFetch(input, init);
  });

  const draftId = DraftId.make("draft-unbound-repro");
  useComposerDraftStore
    .getState()
    .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
      threadId: ThreadId.make("thread-unbound-repro"),
    });

  const router = getRouter(createMemoryHistory({ initialEntries: [`/draft/${draftId}`] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });

  const readinessBar = page.getByTestId("xtwork-composer-readiness-bar");
  await expect.element(readinessBar).toBeVisible();
  await expect.element(readinessBar).toHaveAttribute("data-readiness-kind", "no-channel");
  expect(readinessBar.element().textContent ?? "").toContain("尚未连接模型");
  expect(document.body.textContent ?? "").not.toContain("codebuddy-code");
  expect(document.body.textContent ?? "").not.toContain("has not been installed");
  expect(document.body.textContent ?? "").not.toContain("团队授权");
  await expect.element(page.getByRole("button", { name: /Full access|完全访问/ }).first()).toBeVisible();

  await act(async () => {
    await router.navigate({
      to: "/$environmentId/$threadId",
      params: {
        environmentId: ENVIRONMENT_ID,
        threadId: explicitExternalThread.id,
      },
    });
  });
  await expect.element(page.getByText("desktop-explicit-codebuddy: question 0")).toBeVisible();
  await expect.element(readinessBar).toHaveAttribute("data-readiness-kind", "provider-unavailable");
  expect(readinessBar.element().textContent ?? "").toContain("Codebuddy Code");
  expect(readinessBar.element().textContent ?? "").toContain("尚未安装");
  expect(document.body.textContent ?? "").not.toContain(
    "ACP Registry agent 'codebuddy-code' has not been installed",
  );
});

it("preserves explicit external draft selection without falling back to Xiaotong, blocks Enter send, and lets user actively repick when disabled", async () => {
  await page.viewport(1280, 900);
  devFeatureState.enabled = true;
  const claudeId = ProviderInstanceId.make("claudeAgent");
  const builtInPiId = ProviderInstanceId.make("xtworkPi");
  const claudeReady: ServerProvider = {
    instanceId: claudeId,
    driver: ProviderDriverKind.make("claudeAgent"),
    displayName: "Claude Code",
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-03-17T19:12:28.000Z",
    availability: "available",
    supportedRuntimeModes: ["approval-required", "auto", "full-access"],
    models: [{ slug: "claude-sonnet-4-6", name: "Claude Sonnet 4.6", isCustom: false, capabilities: null }],
    slashCommands: [],
    skills: [],
  };
  const claudeDisabled: ServerProvider = {
    ...claudeReady,
    enabled: false,
    status: "disabled",
  };
  const builtInReady: ServerProvider = {
    instanceId: builtInPiId,
    driver: ProviderDriverKind.make("pi"),
    isBuiltInAssistant: true,
    displayName: "小瞳",
    enabled: true,
    installed: true,
    version: "1.10.0",
    status: "ready",
    auth: { status: "authenticated", type: "builtIn" },
    checkedAt: "2026-03-17T19:12:28.000Z",
    availability: "available",
    supportedRuntimeModes: ["approval-required", "full-access"],
    models: [
      { slug: "default", name: "小瞳 默认", isCustom: false, capabilities: null },
      { slug: "deepseek/deepseek-chat", name: "DeepSeek Chat", isCustom: false, capabilities: null },
    ],
    slashCommands: [],
    skills: [],
  };
  liveConfigState.overrideProviderInstances = {
    [claudeId]: {
      driver: ProviderDriverKind.make("claudeAgent"),
      displayName: "Claude Code",
      enabled: true,
    },
  };
  const seedThread = threadWithHistory("desktop-project-seed", 1, {
    instanceId: builtInPiId,
    model: "deepseek/deepseek-chat",
  });
  using _environment = installFakeEnvironment([seedThread], {
    acceptCommands: true,
    extraProjects: [{ id: PROJECT_B_ID, title: "Project B" }],
    providers: [claudeReady, builtInReady],
  });

  const originalFetch = globalThis.fetch;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.includes("/api/xtwork/channels/state")) {
      return Response.json({
        companyAccess: { eligible: false, revision: 0 },
        companyAuth: { phase: "signed-out", revision: 0 },
        channels: [
          {
            id: "deepseek",
            name: "DeepSeek",
            provider: "deepseek",
            baseUrl: "https://api.deepseek.com",
            enabled: true,
            mixEnabled: false,
            models: [{ id: "deepseek-chat", name: "DeepSeek Chat", enabled: true }],
            hasCredentials: true,
            isTeamChannel: false,
            immutableFields: [],
            createdAt: 1,
            updatedAt: 1,
          },
        ],
        enabledModelCount: 1,
        defaultModelSlug: "deepseek/deepseek-chat",
        zeroChannelState: false,
      });
    }
    return originalFetch(input, init);
  });

  const draftId = DraftId.make("draft-explicit-disabled-claude");
  const draftStore = useComposerDraftStore.getState();
  draftStore.setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
    threadId: ThreadId.make("thread-explicit-disabled-claude"),
  });
  draftStore.setStickyModelSelection({ instanceId: claudeId, model: "claude-sonnet-4-6" });
  draftStore.setModelSelection(
    draftId,
    { instanceId: claudeId, model: "claude-sonnet-4-6" },
    { explicit: true },
  );
  draftStore.setPrompt(draftId, "留给原助手");

  const router = getRouter(createMemoryHistory({ initialEntries: [`/draft/${draftId}`] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });

  await act(async () => {
    await emitLiveServerConfig([claudeReady, builtInReady], {
      [claudeId]: {
        driver: ProviderDriverKind.make("claudeAgent"),
        displayName: "Claude Code",
        enabled: true,
      },
    });
  });

  await expect.element(page.getByRole("button", { name: /Auto|自动/ }).first(), { timeout: 2500 }).toBeVisible();
  expect(page.getByRole("button", { name: /Full access|完全访问/ }).query()).toBeNull();

  await act(async () => {
    await emitLiveServerConfig([claudeDisabled, builtInReady], {
      [claudeId]: {
        driver: ProviderDriverKind.make("claudeAgent"),
        displayName: "Claude Code",
        enabled: false,
      },
    });
  });

  const readinessBar = page.getByTestId("xtwork-composer-readiness-bar");
  await expect.element(readinessBar, { timeout: 2500 }).toBeVisible();
  await expect.element(readinessBar, { timeout: 2500 }).toHaveAttribute("data-readiness-kind", "provider-unavailable");
  await expect.element(page.getByTestId("readiness-pick-model-btn"), { timeout: 2500 }).toBeVisible();
  expect(page.getByRole("button", { name: /Full access|完全访问/ }).query()).toBeNull();
  expect(useComposerDraftStore.getState().getComposerDraft(draftId)?.activeProvider).toBe(claudeId);

  const editor = page.getByTestId("composer-editor");
  await userEvent.click(editor);
  await userEvent.keyboard("{Enter}");
  expect(dispatchedCommands().filter((command) => command.type === "message.dispatch")).toHaveLength(
    0,
  );
  expect(useComposerDraftStore.getState().getComposerDraft(draftId)?.activeProvider).toBe(claudeId);

  let createdDraftId: DraftId | null = null;
  await act(async () => {
    const opened = await createNewThreadHandler(router)(
      scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID),
      { envMode: "local" },
    );
    createdDraftId = opened?.draftId ?? null;
  });
  expect(createdDraftId).not.toBeNull();
  expect(createdDraftId).not.toBe(draftId);
  const freshDraftBeforeType = useComposerDraftStore
    .getState()
    .getComposerDraft(createdDraftId!);
  expect(freshDraftBeforeType?.activeProvider).toBe(builtInPiId);
  expect(freshDraftBeforeType?.modelSelectionExplicit).not.toBe(true);
  await expect.element(readinessBar, { timeout: 2500 }).not.toBeInTheDocument();

  const freshEditor = page.getByTestId("composer-editor");
  await userEvent.click(freshEditor);
  await userEvent.keyboard("新的一句话");
  await vi.waitFor(() => {
    const freshDraftAfterType = useComposerDraftStore
      .getState()
      .getComposerDraft(createdDraftId!);
    expect(freshDraftAfterType?.prompt).toContain("新的一句话");
    expect(freshDraftAfterType?.activeProvider).toBe(builtInPiId);
  });
  await expect.element(readinessBar, { timeout: 2500 }).not.toBeInTheDocument();

  const staleBlankDraftId = DraftId.make("draft-stale-auto-seeded-blank");
  useComposerDraftStore
    .getState()
    .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), staleBlankDraftId, {
      threadId: ThreadId.make("thread-stale-auto-seeded-blank"),
    });
  useComposerDraftStore.getState().setModelSelection(
    staleBlankDraftId,
    { instanceId: claudeId, model: "claude-sonnet-4-6" },
    { replaceOptions: true },
  );
  await act(async () => {
    await router.navigate({
      to: "/draft/$draftId",
      params: { draftId: staleBlankDraftId },
    });
  });
  await vi.waitFor(() => {
    expect(useComposerDraftStore.getState().getComposerDraft(staleBlankDraftId)?.activeProvider).toBe(
      builtInPiId,
    );
  });
  await userEvent.click(page.getByTestId("composer-editor"));
  await userEvent.keyboard("首字不回弹");
  await vi.waitFor(() => {
    const draftAfterType = useComposerDraftStore.getState().getComposerDraft(staleBlankDraftId);
    expect(draftAfterType?.prompt).toContain("首字不回弹");
    expect(draftAfterType?.activeProvider).toBe(builtInPiId);
  });
  await expect.element(readinessBar, { timeout: 2500 }).not.toBeInTheDocument();

  const movedPopulatedInheritedDraftId = DraftId.make("draft-moved-inherited-with-content");
  useComposerDraftStore
    .getState()
    .setProjectDraftThreadId(
      scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID),
      movedPopulatedInheritedDraftId,
      {
        threadId: ThreadId.make("thread-moved-inherited-with-content"),
      },
    );
  useComposerDraftStore.getState().setModelSelection(
    movedPopulatedInheritedDraftId,
    { instanceId: claudeId, model: "claude-sonnet-4-6" },
    { replaceOptions: true },
  );
  useComposerDraftStore.getState().setPrompt(movedPopulatedInheritedDraftId, "切项目不改投小瞳");
  seedDraftModelSelection(
    movedPopulatedInheritedDraftId,
    scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID),
  );
  expect(
    useComposerDraftStore.getState().getComposerDraft(movedPopulatedInheritedDraftId)
      ?.activeProvider,
  ).toBe(claudeId);
  await act(async () => {
    await router.navigate({
      to: "/draft/$draftId",
      params: { draftId: movedPopulatedInheritedDraftId },
    });
  });
  await expect.element(readinessBar, { timeout: 2500 }).toBeVisible();
  await expect.element(readinessBar, { timeout: 2500 }).toHaveAttribute("data-readiness-kind", "provider-unavailable");
  expect(page.getByRole("button", { name: /Full access|完全访问/ }).query()).toBeNull();
  expect(
    useComposerDraftStore.getState().getComposerDraft(movedPopulatedInheritedDraftId)
      ?.activeProvider,
  ).toBe(claudeId);

  const movedRecoveredDraftId = DraftId.make("draft-moved-recovered-target");
  useComposerDraftStore
    .getState()
    .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), movedRecoveredDraftId, {
      threadId: ThreadId.make("thread-moved-recovered-target"),
    });
  useComposerDraftStore.getState().setPrompt(movedRecoveredDraftId, "恢复目标不可改投");
  const recoveryToken = useComposerDraftStore
    .getState()
    .clearComposerContentForPendingSend(movedRecoveredDraftId, {
      kind: "turn",
      modelSelection: { instanceId: claudeId, model: "claude-sonnet-4-6" },
      messageId: MessageId.make("msg-moved-recovered-target"),
    });
  useComposerDraftStore
    .getState()
    .restorePendingSendRecordToDraft(movedRecoveredDraftId, recoveryToken);
  seedDraftModelSelection(movedRecoveredDraftId, scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID));
  expect(
    useComposerDraftStore.getState().getComposerDraft(movedRecoveredDraftId)
      ?.recoveredTargetModelSelection,
  ).toEqual({ instanceId: claudeId, model: "claude-sonnet-4-6" });
  expect(
    useComposerDraftStore.getState().getComposerDraft(movedRecoveredDraftId)?.activeProvider,
  ).not.toBe(builtInPiId);

  const movedBlankDraftId = DraftId.make("draft-moved-blank-auto-seed");
  useComposerDraftStore
    .getState()
    .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), movedBlankDraftId, {
      threadId: ThreadId.make("thread-moved-blank-auto-seed"),
    });
  seedDraftModelSelection(movedBlankDraftId, scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID));
  expect(
    useComposerDraftStore.getState().getComposerDraft(movedBlankDraftId)?.activeProvider,
  ).toBe(builtInPiId);

  await act(async () => {
    await router.navigate({
      to: "/draft/$draftId",
      params: { draftId },
    });
  });
  await expect.element(readinessBar, { timeout: 2500 }).toBeVisible();
  expect(useComposerDraftStore.getState().getComposerDraft(draftId)?.activeProvider).toBe(claudeId);
  expect(page.getByRole("button", { name: /Full access|完全访问/ }).query()).toBeNull();

  const repickBtn = page.getByTestId("readiness-pick-model-btn");
  await expect.element(repickBtn, { timeout: 2500 }).toBeVisible();
  await userEvent.click(repickBtn);
  const deepseekOption = page.getByRole("option", { name: /DeepSeek Chat/ }).first();
  await expect.element(deepseekOption, { timeout: 2500 }).toBeVisible();
  await userEvent.click(deepseekOption);

  await vi.waitFor(() => {
    expect(useComposerDraftStore.getState().getComposerDraft(draftId)?.activeProvider).toBe(
      builtInPiId,
    );
  });
  await expect.element(readinessBar, { timeout: 2500 }).not.toBeInTheDocument();
});

it("records implicit ready provider for an unbound null-provider draft on text or attachment and preserves it when switching to a project that disables it", async () => {
  await page.viewport(1280, 900);
  devFeatureState.enabled = true;
  const claudeId = ProviderInstanceId.make("claudeAgent");
  const builtInPiId = ProviderInstanceId.make("xtworkPi");
  const projectBId = PROJECT_B_ID;
  const claudeOpusReady: ServerProvider = {
    instanceId: claudeId,
    driver: ProviderDriverKind.make("claudeAgent"),
    displayName: "Claude Code",
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-03-17T19:12:28.000Z",
    availability: "available",
    supportedRuntimeModes: ["approval-required", "auto", "full-access"],
    models: [{ slug: "claude-opus-4-6", name: "Claude Opus 4.6", isCustom: false, capabilities: null }],
    slashCommands: [],
    skills: [],
  };
  const claudeUnauthWarning: ServerProvider = {
    ...claudeOpusReady,
    status: "warning",
    auth: { status: "unauthenticated" },
  };
  const builtInReady: ServerProvider = {
    instanceId: builtInPiId,
    driver: ProviderDriverKind.make("pi"),
    isBuiltInAssistant: true,
    displayName: "小瞳",
    enabled: true,
    installed: true,
    version: "1.10.0",
    status: "ready",
    auth: { status: "authenticated", type: "builtIn" },
    checkedAt: "2026-03-17T19:12:28.000Z",
    availability: "available",
    supportedRuntimeModes: ["approval-required", "full-access"],
    models: [
      { slug: "default", name: "小瞳 默认", isCustom: false, capabilities: null },
      { slug: "deepseek/deepseek-chat", name: "DeepSeek Chat", isCustom: false, capabilities: null },
    ],
    slashCommands: [],
    skills: [],
  };
  const projectOverrides: ServerConfig["settings"]["projectSettingsOverrides"] = {
    [PROJECT_ID]: {
      providerInstances: {
        [builtInPiId]: { enabled: false },
        [claudeId]: { enabled: true },
      },
    },
    [projectBId]: {
      providerInstances: {
        [builtInPiId]: { enabled: true },
        [claudeId]: { enabled: false },
      },
    },
  };
  liveConfigState.overrideProviderInstances = {
    [claudeId]: {
      driver: ProviderDriverKind.make("claudeAgent"),
      displayName: "Claude Code",
      enabled: true,
    },
  };
  liveConfigState.overrideProjectSettingsOverrides = projectOverrides;
  const seedThread = threadWithHistory("desktop-project-a-seed", 1, {
    instanceId: claudeId,
    model: "claude-opus-4-6",
  });
  using _environment = installFakeEnvironment([seedThread], {
    acceptCommands: true,
    extraProjects: [{ id: projectBId, title: "Project B" }],
    providers: [claudeOpusReady, builtInReady],
  });

  const originalFetch = globalThis.fetch;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.includes("/api/xtwork/channels/state")) {
      return Response.json({
        companyAccess: { eligible: false, revision: 0 },
        companyAuth: { phase: "signed-out", revision: 0 },
        channels: [
          {
            id: "deepseek",
            name: "DeepSeek",
            provider: "deepseek",
            baseUrl: "https://api.deepseek.com",
            enabled: true,
            mixEnabled: false,
            models: [{ id: "deepseek-chat", name: "DeepSeek Chat", enabled: true }],
            hasCredentials: true,
            isTeamChannel: false,
            immutableFields: [],
            createdAt: 1,
            updatedAt: 1,
          },
        ],
        enabledModelCount: 1,
        defaultModelSlug: "deepseek/deepseek-chat",
        zeroChannelState: false,
      });
    }
    return originalFetch(input, init);
  });

  const textDraftId = DraftId.make("draft-null-provider-text-move");
  const draftStore = useComposerDraftStore.getState();
  draftStore.clearDraftThread(textDraftId);
  draftStore.setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), textDraftId, {
    threadId: ThreadId.make("thread-null-provider-text-move"),
  });
  expect(draftStore.getComposerDraft(textDraftId)?.activeProvider ?? null).toBeNull();

  const router = getRouter(createMemoryHistory({ initialEntries: [`/draft/${textDraftId}`] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });

  await act(async () => {
    await emitLiveServerConfig(
      [claudeOpusReady, builtInReady],
      {
        [claudeId]: {
          driver: ProviderDriverKind.make("claudeAgent"),
          displayName: "Claude Code",
          enabled: true,
        },
      },
      projectOverrides,
    );
  });

  await vi.waitFor(() => {
    const synced = useComposerDraftStore.getState().getComposerDraft(textDraftId);
    expect(synced?.activeProvider).toBe(claudeId);
    expect(synced?.modelSelectionExplicit).not.toBe(true);
  });
  await expect.element(page.getByRole("button", { name: /Auto|自动/ }).first(), { timeout: 2500 }).toBeVisible();
  expect(page.getByRole("button", { name: /Full access|完全访问/ }).query()).toBeNull();

  await userEvent.click(page.getByTestId("composer-editor"));
  await userEvent.keyboard("记录第一行");
  await vi.waitFor(() => {
    expect(useComposerDraftStore.getState().getComposerDraft(textDraftId)?.prompt).toContain("记录第一行");
  });

  const projectBRef = scopeProjectRef(ENVIRONMENT_ID, projectBId);
  await act(async () => {
    useComposerDraftStore
      .getState()
      .setLogicalProjectDraftThreadId(`${ENVIRONMENT_ID}:${projectBId}`, projectBRef, textDraftId);
    seedDraftModelSelection(textDraftId, projectBRef);
  });
  expect(useComposerDraftStore.getState().getComposerDraft(textDraftId)?.activeProvider).toBe(claudeId);
  expect(useComposerDraftStore.getState().getComposerDraft(textDraftId)?.prompt).toContain("记录第一行");

  const readinessBar = page.getByTestId("xtwork-composer-readiness-bar");
  await expect.element(readinessBar, { timeout: 2500 }).toBeVisible();
  await expect.element(readinessBar, { timeout: 2500 }).toHaveAttribute("data-readiness-kind", "provider-unavailable");
  expect(page.getByRole("button", { name: /Full access|完全访问/ }).query()).toBeNull();

  await userEvent.click(page.getByTestId("composer-editor"));
  await userEvent.keyboard("{Enter}");
  expect(dispatchedCommands().filter((command) => command.type === "message.dispatch")).toHaveLength(0);

  const attachmentDraftId = DraftId.make("draft-null-provider-attachment-move");
  useComposerDraftStore
    .getState()
    .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), attachmentDraftId, {
      threadId: ThreadId.make("thread-null-provider-attachment-move"),
    });
  await act(async () => {
    await emitLiveServerConfig(
      [claudeUnauthWarning, builtInReady],
      {
        [claudeId]: {
          driver: ProviderDriverKind.make("claudeAgent"),
          displayName: "Claude Code",
          enabled: true,
        },
      },
      projectOverrides,
    );
    await router.navigate({
      to: "/draft/$draftId",
      params: { draftId: attachmentDraftId },
    });
  });
  expect(useComposerDraftStore.getState().getComposerDraft(attachmentDraftId)?.activeProvider ?? null).toBeNull();

  await act(async () => {
    useComposerDraftStore.getState().addImages(attachmentDraftId, [
      {
        type: "image",
        id: "img-only-1",
        name: "capture.png",
        mimeType: "image/png",
        sizeBytes: 16,
        previewUrl: "blob:capture",
        file: new File(["x"], "capture.png", { type: "image/png" }),
      },
    ]);
  });
  await vi.waitFor(() => {
    expect(useComposerDraftStore.getState().getComposerDraft(attachmentDraftId)?.activeProvider).toBe(
      claudeId,
    );
  });

  await act(async () => {
    useComposerDraftStore
      .getState()
      .setLogicalProjectDraftThreadId(
        `${ENVIRONMENT_ID}:${projectBId}:att`,
        projectBRef,
        attachmentDraftId,
      );
    seedDraftModelSelection(attachmentDraftId, projectBRef);
  });
  expect(useComposerDraftStore.getState().getComposerDraft(attachmentDraftId)?.activeProvider).toBe(
    claudeId,
  );
  await expect.element(readinessBar, { timeout: 2500 }).toBeVisible();
  expect(page.getByRole("button", { name: /Full access|完全访问/ }).query()).toBeNull();

  const codexId = ProviderInstanceId.make("codex");
  const codexReady: ServerProvider = {
    instanceId: codexId,
    driver: ProviderDriverKind.make("codex"),
    displayName: "Codex",
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-03-17T19:12:28.000Z",
    availability: "available",
    supportedRuntimeModes: ["approval-required", "auto", "full-access"],
    models: [{ slug: "gpt-5.4", name: "GPT-5.4", isCustom: false, capabilities: null }],
    slashCommands: [],
    skills: [],
  };
  const codexDisabled: ServerProvider = {
    ...codexReady,
    enabled: false,
    status: "disabled",
  };
  const transientBlankDraftId = DraftId.make("draft-transient-warning-no-stick");
  useComposerDraftStore
    .getState()
    .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), transientBlankDraftId, {
      threadId: ThreadId.make("thread-transient-warning-no-stick"),
    });
  useComposerDraftStore.getState().setModelSelection(
    transientBlankDraftId,
    { instanceId: codexId, model: "gpt-5.4" },
    { replaceOptions: true },
  );
  await act(async () => {
    await emitLiveServerConfig(
      [codexDisabled, claudeUnauthWarning, builtInReady],
      {
        [codexId]: {
          driver: ProviderDriverKind.make("codex"),
          displayName: "Codex",
          enabled: false,
        },
        [claudeId]: {
          driver: ProviderDriverKind.make("claudeAgent"),
          displayName: "Claude Code",
          enabled: true,
        },
      },
      projectOverrides,
    );
    await router.navigate({
      to: "/draft/$draftId",
      params: { draftId: transientBlankDraftId },
    });
  });
  expect(
    useComposerDraftStore.getState().getComposerDraft(transientBlankDraftId)?.activeProvider,
  ).toBe(codexId);

  await act(async () => {
    await emitLiveServerConfig(
      [codexReady, claudeUnauthWarning, builtInReady],
      {
        [codexId]: {
          driver: ProviderDriverKind.make("codex"),
          displayName: "Codex",
          enabled: true,
        },
        [claudeId]: {
          driver: ProviderDriverKind.make("claudeAgent"),
          displayName: "Claude Code",
          enabled: true,
        },
      },
      projectOverrides,
    );
  });
  expect(
    useComposerDraftStore.getState().getComposerDraft(transientBlankDraftId)?.activeProvider,
  ).toBe(codexId);
  await expect.element(readinessBar, { timeout: 2500 }).not.toBeInTheDocument();
});
