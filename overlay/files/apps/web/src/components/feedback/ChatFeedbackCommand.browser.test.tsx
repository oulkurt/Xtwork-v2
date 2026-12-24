import "~/index.css";
import { createMemoryHistory } from "@tanstack/react-router";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  ProviderInstanceId,
  type ServerConfig,
  type ServerConfigStreamEvent,
} from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
import "~/components/ChatView";
import { slashCommandItemsForPromptPosition } from "~/components/chat/composerSlashCommandSearch";
import { useComposerDraftStore } from "~/composerDraftStore";
import { __resetDesktopPrimaryAuthForTests } from "~/environments/primary/desktopAuth";
import { __setClientSettingsForTests, getClientSettings } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import {
  CODEX_PROVIDER,
  ENVIRONMENT_ID,
  dispatchedCommands,
  installFakeEnvironment,
  threadWithHistory,
  type FakeDriver,
} from "../../../test/fakeEnvironment";
import { render } from "../../../test/render";

vi.mock("../../../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { fakeDriver }, contracts, Eff, Str, Lyr] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../../../test/fakeEnvironment"),
    import("@t3tools/contracts"),
    import("effect/Effect"),
    import("effect/Stream"),
    import("effect/Layer"),
  ]);
  const withEnabledPiConfig = (config: ServerConfig): ServerConfig => ({
    ...config,
    settings: {
      ...config.settings,
      providerInstances: {
        ...config.settings.providerInstances,
        [contracts.ProviderInstanceId.make("xtworkPi")]: {
          driver: contracts.ProviderDriverKind.make("pi"),
          enabled: true,
        },
      },
    },
  });
  const wrapConfigEvent = (event: ServerConfigStreamEvent): ServerConfigStreamEvent =>
    event.type === "snapshot" ? { ...event, config: withEnabledPiConfig(event.config) } : event;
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
            initialConfig: Eff.map(lease.session.initialConfig, withEnabledPiConfig),
            subscribeServerConfig: () =>
              lease.session.subscribeServerConfig().pipe(Str.map(wrapConfigEvent)),
            client: wrappedClient,
          },
        };
      }),
  };
  return { ...actual, layer: Lyr.succeed(actual.ConnectionDriver, wrappedDriver) };
});

vi.mock(import("~/rpc/requestLatencyState"), async (original) => ({
  ...(await original()),
  trackRpcRequestSent: () => {},
}));

const PI_PROVIDER = {
  instanceId: ProviderInstanceId.make("xtworkPi"),
  driver: "pi",
  isBuiltInAssistant: true,
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-12-09T03:00:00.000Z",
  models: [
    { slug: "default", name: "Default", isCustom: false, capabilities: null },
    { slug: "xtwork/standard", name: "Standard", isCustom: false, capabilities: null },
  ],
  slashCommands: [],
  skills: [],
};

const CODEX_WITH_FEEDBACK_PROVIDER = {
  ...CODEX_PROVIDER,
  slashCommands: [
    {
      name: "feedback",
      description: "Legacy provider feedback command",
    },
  ],
};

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
    getSystemLocale: () => "en-US",
    getPreferredSystemLanguages: () => ["en-US"],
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
  __setClientSettingsForTests(previousSettings);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function installFeedbackFetchMock(options: {
  readonly threadId: string;
  readonly onSubmit: (payload: Record<string, unknown>) => void;
}) {
  const originalFetch = window.fetch.bind(window);
  return vi.spyOn(window, "fetch").mockImplementation(async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.includes("/api/xtwork/feedback/bootstrap")) {
      return Response.json({
        identity: {
          installId: "0123456789abcdef0123456789abcdef",
          nickname: "小瞳体验官",
          effectiveName: "小瞳体验官",
          endpointUrl: "https://feedback.skykale.cn",
          repository: "oulkurt/Xtwork-v2-feedback",
        },
        board: {
          source: "remote",
          endpointUrl: "https://feedback.skykale.cn",
          repository: "oulkurt/Xtwork-v2-feedback",
          items: [],
          counts: { proposed: 0, accepted: 0, resolved: 0, declined: 0 },
          contributors: {
            week: { resolvedTotal: 0, contributorTotal: 0, leaders: [] },
            month: { resolvedTotal: 0, contributorTotal: 0, leaders: [] },
            all: { resolvedTotal: 0, contributorTotal: 0, leaders: [] },
          },
          changelog: [],
          syncedAt: "2026-12-09T03:00:00.000Z",
        },
        recentThreads: [
          {
            threadId: options.threadId,
            title: "当前会话",
            provider: "xtworkPi",
            updatedAt: "2026-12-09T03:00:00.000Z",
          },
        ],
        drafts: [],
      });
    }
    if (url.includes("/api/xtwork/feedback/submit")) {
      const payload = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      options.onSubmit(payload);
      return Response.json({
        item: {
          number: 88,
          title: String(payload.title ?? ""),
          body: String(payload.body ?? ""),
          category: payload.category ?? "bug",
          status: "proposed",
          createdAt: "2026-12-09T03:05:00.000Z",
          updatedAt: "2026-12-09T03:05:00.000Z",
          author: {
            displayName: "小瞳体验官",
            avatarColor: "#1d4ed8",
            isCompanyMember: false,
            isCurrentUser: true,
          },
          images: [],
          replyCount: 0,
          isMine: true,
        },
      });
    }
    return originalFetch(input, init);
  });
}

it("restricts /feedback and /fd slash commands to prompt start", () => {
  const items = [
    {
      id: "slash:model",
      type: "slash-command" as const,
      command: "model" as const,
      label: "/model",
      description: "Switch model",
    },
    {
      id: "slash:feedback",
      type: "slash-command" as const,
      command: "feedback" as const,
      label: "/feedback",
      description: "Submit feedback",
    },
    {
      id: "slash:fd",
      type: "slash-command" as const,
      command: "fd" as const,
      label: "/fd",
      description: "Same as /feedback",
    },
  ];

  expect(slashCommandItemsForPromptPosition(items, true).map((item) => item.id)).toEqual([
    "slash:model",
    "slash:feedback",
    "slash:fd",
  ]);
  expect(slashCommandItemsForPromptPosition(items, false).map((item) => item.id)).toEqual([
    "slash:model",
  ]);
});

it("lists /feedback and /fd without duplicating provider feedback command, opens in-chat modal on /fd with attached screenshot, and submits to the Feedback Board", async () => {
  await page.viewport(1280, 900);
  const thread = threadWithHistory("desktop-chat-feedback-cmd", 1, {
    instanceId: ProviderInstanceId.make(CODEX_WITH_FEEDBACK_PROVIDER.instanceId),
    model: "gpt-5.4",
  });
  let submittedPayload: Record<string, unknown> | null = null;

  using _environment = installFakeEnvironment([thread], {
    acceptCommands: true,
    providers: [PI_PROVIDER, CODEX_WITH_FEEDBACK_PROVIDER],
  });
  installFeedbackFetchMock({
    threadId: thread.id,
    onSubmit: (payload) => {
      submittedPayload = payload;
    },
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();

  const editor = page.getByTestId("composer-editor");
  await userEvent.click(editor);
  await userEvent.keyboard("/f");

  await expect.element(page.getByText("/feedback", { exact: true })).toBeVisible();
  await expect.element(page.getByText("/fd", { exact: true })).toBeVisible();
  expect(page.getByText("/feedback", { exact: true }).elements()).toHaveLength(1);

  const tinyPngBytes = Uint8Array.from(
    atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aF9sAAAAASUVORK5CYII="),
    (char) => char.charCodeAt(0),
  );
  const pngFile = new File([tinyPngBytes], "chat-shot.png", { type: "image/png" });
  useComposerDraftStore
    .getState()
    .addImages(scopeThreadRef(ENVIRONMENT_ID, thread.id), [
      {
        type: "image",
        id: "img-feedback-1",
        name: "chat-shot.png",
        mimeType: "image/png",
        sizeBytes: pngFile.size,
        previewUrl: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aF9sAAAAASUVORK5CYII=",
        file: pngFile,
      },
    ]);

  await userEvent.click(page.getByText("/fd", { exact: true }));
  await userEvent.keyboard("bug 切换模型后下拉列表没刷新{Enter}");

  await expect.element(page.getByTestId("feedback-composer-dialog")).toBeVisible();
  expect(dispatchedCommands().some((command) => command.type === "message.dispatch")).toBe(false);
  expect(router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/${thread.id}`);

  await expect
    .element(page.getByTestId("feedback-compose-category-bug"))
    .toHaveAttribute("aria-checked", "true");
  expect(
    (page.getByTestId("feedback-content-input").element() as HTMLTextAreaElement).value,
  ).toBe("切换模型后下拉列表没刷新");
  await expect.element(page.getByText("图片 1/4")).toBeVisible();

  await page.getByTestId("feedback-compose-submit").click();
  await vi.waitFor(() => {
    expect(submittedPayload).not.toBeNull();
  });
  expect(submittedPayload).toMatchObject({
    category: "bug",
    title: "切换模型后下拉列表没刷新",
    attachSession: false,
  });
  const feedbackPayload = submittedPayload as unknown as { readonly images?: ReadonlyArray<{ filename?: string }> };
  expect(feedbackPayload.images?.[0]?.filename).toBe("chat-shot.png");

  await expect.element(page.getByTestId("feedback-composer-dialog")).not.toBeInTheDocument();
  await expect.element(page.getByText("已提交至意见箱 #88")).toBeVisible();
  expect(router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/${thread.id}`);

  await page.getByRole("button", { name: "查看意见箱" }).click();
  await vi.waitFor(() => {
    expect(router.state.location.pathname).toBe("/settings/feedback");
    expect(router.state.location.search).toEqual({ item: "88" });
  });
});

it("opens empty in-chat feedback modal on bare /feedback and navigates to Feedback Board from header link", async () => {
  await page.viewport(1280, 900);
  const thread = threadWithHistory("desktop-chat-feedback-bare", 1, {
    instanceId: PI_PROVIDER.instanceId,
    model: "xtwork/standard",
  });

  using _environment = installFakeEnvironment([thread], {
    acceptCommands: true,
    providers: [PI_PROVIDER, CODEX_PROVIDER],
  });
  installFeedbackFetchMock({
    threadId: thread.id,
    onSubmit: () => {},
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();

  const editor = page.getByTestId("composer-editor");
  await userEvent.click(editor);
  await userEvent.keyboard("/feedback{Escape}{Enter}");

  await expect.element(page.getByTestId("feedback-composer-dialog")).toBeVisible();
  expect(dispatchedCommands().some((command) => command.type === "message.dispatch")).toBe(false);
  await expect
    .element(page.getByTestId("feedback-compose-category-improvement"))
    .toHaveAttribute("aria-checked", "true");

  await page.getByTestId("feedback-open-board-link").click();
  await vi.waitFor(() => {
    expect(router.state.location.pathname).toBe("/settings/feedback");
  });
});
