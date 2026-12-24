import { createMemoryHistory } from "@tanstack/react-router";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import {
  EnvironmentId,
  ProviderInstanceId,
  ThreadId,
  type ServerConfig,
  type ServerConfigStreamEvent,
} from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
import "~/components/ChatView";
import { resetModelChannelsStoreForTests } from "~/components/xtwork/modelChannelsStore";
import { DraftId, useComposerDraftStore } from "~/composerDraftStore";
import { __resetDesktopPrimaryAuthForTests } from "~/environments/primary/desktopAuth";
import { __setClientSettingsForTests, getClientSettings } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import {
  CODEX_PROVIDER,
  ENVIRONMENT_ID,
  PROJECT_ID,
  installFakeEnvironment,
  threadWithHistory,
  type FakeDriver,
} from "../../../test/fakeEnvironment";
import { act, render } from "../../../test/render";

vi.mock("~/hooks/useDeveloperFeatures", async (original) => {
  const actual = await original<typeof import("~/hooks/useDeveloperFeatures")>();
  return {
    ...actual,
    readDeveloperFeatures: () => false,
    readDeveloperFeaturesState: () => false,
    useDeveloperFeatures: () => false,
    useDesktopDeveloperFeatures: () => false,
    useDesktopDeveloperFeaturesState: () => false,
    useDeveloperFeaturesEnvironmentId: () => EnvironmentId.make("local"),
  };
});

vi.mock(
  "../../../../../packages/client-runtime/src/connection/driver.ts",
  async (importOriginal) => {
    const [actual, { fakeDriver }, contracts, Eff, Str, Layer] = await Promise.all([
      importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
      import("../../../test/fakeEnvironment"),
      import("@t3tools/contracts"),
      import("effect/Effect"),
      import("effect/Stream"),
      import("effect/Layer"),
    ]);
    const withReproConfig = (config: ServerConfig): ServerConfig => ({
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
        },
      },
    });
    const wrapConfigEvent = (event: ServerConfigStreamEvent): ServerConfigStreamEvent =>
      event.type === "snapshot" ? { ...event, config: withReproConfig(event.config) } : event;
    const wrappedDriver: FakeDriver = {
      ...fakeDriver,
      connect: (entry) =>
        Eff.map(fakeDriver.connect(entry), (lease) => {
          const wrappedClient = new Proxy(lease.session.client, {
            get(target, prop, receiver) {
              if (prop === contracts.WS_METHODS.subscribeServerConfig) {
                return (...args: unknown[]) =>
                  (
                    Reflect.get(target, prop, receiver) as (
                      ...a: unknown[]
                    ) => ReturnType<typeof lease.session.subscribeServerConfig>
                  )(...args).pipe(Str.map(wrapConfigEvent));
              }
              return Reflect.get(target, prop, receiver);
            },
          });
          return {
            ...lease,
            session: {
              ...lease.session,
              initialConfig: Eff.map(lease.session.initialConfig, withReproConfig),
              subscribeServerConfig: () =>
                lease.session.subscribeServerConfig().pipe(Str.map(wrapConfigEvent)),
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
