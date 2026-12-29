import "~/index.css";
import { createMemoryHistory } from "@tanstack/react-router";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  EnvironmentId,
  ProviderInstanceId,
  type ServerConfig,
  type ServerConfigStreamEvent,
} from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import {
  DEFAULT_TEAM_HOST_PORT,
  DEFAULT_TEAM_POLICY,
  DEFAULT_TEAM_RELAY_URL,
  type TeamChannel,
  type TeamMessage,
  type TeamStatusResponse,
} from "@t3tools/shared/xtworkTeam";
import type * as Context from "effect/Context";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
import "~/components/ChatView";
import { DiffPanelShell } from "~/components/DiffPanelShell";
import { PluginDockHost } from "~/components/plugins/PluginDockHost";
import { PluginModalHost } from "~/components/plugins/PluginModalHost";
import { usePluginDockStore } from "~/components/plugins/pluginDockStore";
import { XtworkTeamView } from "~/components/team/XtworkTeamView";
import { Button } from "~/components/ui/button";
import { Command, CommandDialog, CommandDialogPopup, CommandInput } from "~/components/ui/command";
import { Dialog, DialogHeader, DialogPanel, DialogPopup, DialogTitle } from "~/components/ui/dialog";
import { SidebarProvider } from "~/components/ui/sidebar";
import { ToastProvider } from "~/components/ui/toast";
import { TooltipProvider } from "~/components/ui/tooltip";
import { __resetDesktopPrimaryAuthForTests } from "~/environments/primary/desktopAuth";
import { __setClientSettingsForTests, getClientSettings } from "~/hooks/useSettings";
import { useRightPanelStore } from "~/rightPanelStore";
import { getRouter } from "~/router";
import { applyThemePalette } from "~/themePalette";
import {
  DEFAULT_IM_DELEGATION_POLICY,
  type LeaderListItem,
  type LeaderOverview,
} from "./leader/leaderTypes";
import {
  CODEX_PROVIDER,
  ENVIRONMENT_ID,
  installFakeEnvironment,
  threadWithHistory,
  type FakeDriver,
} from "../../test/fakeEnvironment";
import { render } from "../../test/render";

vi.mock("~/env", () => ({
  isElectron: true,
  isSecretsFeatureEnabled: false,
}));

vi.mock("~/environments/primary/desktopAuth", async (importOriginal) => {
  const actual = await importOriginal<typeof import("~/environments/primary/desktopAuth")>();
  return {
    ...actual,
    readDesktopPrimaryBearerToken: async () => "test-bearer-token",
  };
});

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

vi.mock("../../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { fakeDriver }, contracts, Eff, Str, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../../test/fakeEnvironment"),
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
      Eff.map(fakeDriver.connect(entry), (lease) => ({
        ...lease,
        session: {
          ...lease.session,
          initialConfig: Eff.map(lease.session.initialConfig, withEnabledPiConfig),
          subscribeServerConfig: () =>
            lease.session.subscribeServerConfig().pipe(Str.map(wrapConfigEvent)),
        },
      })),
  };
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, wrappedDriver) };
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
  checkedAt: "2026-03-17T19:12:28.000Z",
  models: [
    { slug: "default", name: "Default", isCustom: false, capabilities: null },
    { slug: "xtwork/standard", name: "Standard", isCustom: false, capabilities: null },
  ],
  slashCommands: [],
  skills: [],
};

const NAVIGATOR_THREAD_ID = "xtwork-leader-leader-default-mygo";

const sampleLeaderItem: LeaderListItem = {
  leader: {
    id: "leader-default",
    name: "小瞳",
    avatar: "瞳",
    role: "你的个人与团队领航员",
    status: "active",
    pinnedThreadId: NAVIGATOR_THREAD_ID,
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

const sampleOverview: LeaderOverview = {
  leader: sampleLeaderItem.leader,
  connections: [],
  pausedPending: [],
  needsYou: {
    snapshotSequence: 1,
    needsYouCount: 0,
    runningCount: 0,
    completedCount: 0,
    failedCount: 0,
    pendingApprovalCount: 0,
    threads: [],
  },
  approvals: [],
};

const SAMPLE_TEAM_CHANNELS: ReadonlyArray<TeamChannel> = [
  {
    id: "ch-general",
    name: "general",
    kind: "channel",
    linkedThreadId: null,
    messageCount: 1,
    lastMessageSeq: 1,
    lastMessageAt: "2026-04-12T09:00:00.000Z",
    generating: false,
    createdAt: "2026-04-12T08:00:00.000Z",
    archivedAt: null,
  },
];

const SAMPLE_TEAM_MESSAGES: ReadonlyArray<TeamMessage> = [
  {
    seq: 1,
    id: "msg-1",
    channelId: "ch-general",
    role: "user",
    author: { memberId: "m-1", name: "Mizu", avatar: null },
    text: "测试消息",
    attachments: [],
    replyToId: null,
    quote: null,
    sentAtTimeZone: null,
    createdAt: "2026-04-12T09:00:00.000Z",
  },
];

function makeClientTeamStatus(): TeamStatusResponse {
  return {
    protocolVersion: 1,
    mode: "member",
    host: null,
    client: {
      joined: true,
      teamName: "My Team",
      memberId: "m-1",
      name: "Mizu",
      avatar: null,
      activeUrl: `http://192.168.1.20:${DEFAULT_TEAM_HOST_PORT}`,
      route: "lan",
      candidateUrls: [`http://192.168.1.20:${DEFAULT_TEAM_HOST_PORT}`, DEFAULT_TEAM_RELAY_URL],
      state: "connected",
      lastError: null,
      offlineCacheReady: false,
      hostProtocolVersion: 1,
    },
    policy: DEFAULT_TEAM_POLICY,
    draft: null,
  };
}

function makeDesktopBridgeStub(platform: string) {
  let storedClientSettings = {
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  };
  const noopUnsub = () => () => {};
  return {
    storedClientSettings,
    bridge: {
      xtwork: true,
      getAppBranding: () => null,
      getRelayTelemetryEnabled: () => false,
      getClientPlatform: () => platform,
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
    },
  };
}

function resetRootTitlebarState() {
  const root = document.documentElement;
  root.classList.remove("wco", "dark", "electron", "electron-windows");
  root.style.removeProperty("--mygo-titlebar-inset-left");
  root.style.removeProperty("--mygo-titlebar-inset-right");
  root.style.removeProperty("--mygo-titlebar-height");
  root.style.removeProperty("--mygo-titlebar-controls-bottom");
}

function installPreloadDragStylesheet(): () => void {
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(`
    .drag-region { --app-region: drag; }
    [class~="[-webkit-app-region:drag]"] { --app-region: drag; }
    .drag-region :is(button, input, textarea, select, a), [class~="[-webkit-app-region:no-drag]"] { --app-region: no-drag; }
    .drag-region :is([role="button"], [role="tab"], [role="switch"], [role="checkbox"], [role="radio"], [role="combobox"], [role="menuitem"], summary, label) { --app-region: no-drag; }
  `);
  const previous = document.adoptedStyleSheets;
  document.adoptedStyleSheets = [...previous, sheet];
  return () => {
    document.adoptedStyleSheets = document.adoptedStyleSheets.filter((item) => item !== sheet);
  };
}

let previousSettings = getClientSettings();
const activeTeamStreams: Array<ReadableStreamDefaultController<Uint8Array>> = [];

beforeEach(() => {
  previousSettings = getClientSettings();
  resetRootTitlebarState();
  const { storedClientSettings, bridge } = makeDesktopBridgeStub("windows");
  vi.stubGlobal("desktopBridge", bridge);
  __setClientSettingsForTests(storedClientSettings);
});

afterEach(() => {
  for (const controller of activeTeamStreams.splice(0, activeTeamStreams.length)) {
    try {
      controller.close();
    } catch {
      undefined;
    }
  }
  usePluginDockStore.setState({
    catalog: [],
    dockHostAvailable: false,
    dockOpen: false,
    dockTabs: [],
    activeDockKey: null,
    warmDockKeys: [],
    modalPanel: null,
    dockActivationTick: 0,
  });
  resetRootTitlebarState();
  applyThemePalette("system", "light");
  __resetDesktopPrimaryAuthForTests();
  __setClientSettingsForTests(previousSettings);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("keeps real ChatView Navigator Manage button, inline RightPanelTabs, and narrow RightPanelSheet clear of Windows MyGo native controls without WCO", async () => {
  const root = document.documentElement;
  root.classList.add("electron", "electron-windows");
  applyThemePalette("grove", "light");
  root.style.setProperty("--mygo-titlebar-inset-right", "138px");
  root.style.setProperty("--mygo-titlebar-height", "52px");
  root.style.setProperty("--mygo-titlebar-controls-bottom", "20px");

  const thread = threadWithHistory(NAVIGATOR_THREAD_ID, 1);
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  using _environment = installFakeEnvironment([thread], {
    providers: [PI_PROVIDER, CODEX_PROVIDER],
  });
  const envFetch = globalThis.fetch.bind(globalThis);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (!url.includes("/api/xtwork/im/")) {
        return envFetch(input, init);
      }
      const path = url.replace(/^.*\/api\/xtwork\/im\//, "").split("?")[0] ?? "";
      const json = (data: unknown) =>
        new Response(JSON.stringify(data), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      if (path === "leaders") return json({ leaders: [sampleLeaderItem] });
      if (path === "leaders/leader-default/overview") return json(sampleOverview);
      return json({});
    }),
  );

  try {
    await page.viewport(1280, 800);
    const router = getRouter(
      createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
    );
    await router.load();
    await using _app = await render(<AppRoot router={router} />, { router: false });

    await expect.element(page.getByTestId("leader-supervisory-bar"), { timeout: 8000 }).toBeVisible();
    const sidebarControl = document.querySelector("[data-sidebar-control]") as HTMLElement;
    expect(sidebarControl).not.toBeNull();
    expect(sidebarControl.getBoundingClientRect().left).toBeLessThan(40);

    const captionLeftWide = 1280 - 138;
    const manageButton = page.getByRole("button", { name: /^(Manage|管理)$/ }).element() as HTMLElement;
    const titlebarControls = document.querySelector("[data-workspace-titlebar-controls]") as HTMLElement;
    expect(titlebarControls).not.toBeNull();

    const manageRect = manageButton.getBoundingClientRect();
    const controlsRect = titlebarControls.getBoundingClientRect();
    expect(controlsRect.right).toBeLessThanOrEqual(captionLeftWide + 0.5);
    expect(manageRect.right).toBeLessThanOrEqual(captionLeftWide + 0.5);
    expect(manageRect.right).toBeLessThanOrEqual(controlsRect.left + 0.5);

    const manageHit = document.elementFromPoint(
      manageRect.left + manageRect.width / 2,
      manageRect.top + manageRect.height / 2,
    );
    expect(manageHit && manageButton.contains(manageHit)).toBe(true);
    await page.getByRole("button", { name: /^(Manage|管理)$/ }).click();
    await expect.element(page.getByTestId("leader-config-panel"), { timeout: 2500 }).toBeVisible();
    await page.getByRole("button", { name: /^(Manage|管理)$/ }).click();

    const togglePanel = page.getByRole("button", { name: "Toggle right panel", exact: true });
    await expect.element(togglePanel, { timeout: 2500 }).toBeVisible();
    await togglePanel.click();

    await vi.waitFor(
      () => {
        const tabbar = document.querySelector("[data-right-panel-tabbar]") as HTMLElement | null;
        expect(tabbar).not.toBeNull();
        expect(Number.parseFloat(getComputedStyle(tabbar!).paddingRight)).toBeGreaterThanOrEqual(240);
      },
      { timeout: 2500 },
    );
    const inlineControls = document.querySelector("[data-workspace-titlebar-controls]") as HTMLElement;
    const inlineControlsRect = inlineControls.getBoundingClientRect();
    expect(inlineControlsRect.right).toBeLessThanOrEqual(captionLeftWide + 0.5);
    const addSurfaceBtn = page.getByRole("button", { name: "Add panel surface" }).element() as HTMLElement;
    const addSurfaceRect = addSurfaceBtn.getBoundingClientRect();
    expect(addSurfaceRect.right).toBeLessThanOrEqual(inlineControlsRect.left + 0.5);
    expect(addSurfaceRect.right).toBeLessThanOrEqual(captionLeftWide + 0.5);

    await page.viewport(768, 500);
    for (const sheetCase of [
      { titlebarHeight: "52px", controlsBottom: "20px", expectedMinTop: 51.5 },
      { titlebarHeight: "20px", controlsBottom: "58px", expectedMinTop: 57.5 },
    ] as const) {
      root.style.setProperty("--mygo-titlebar-height", sheetCase.titlebarHeight);
      root.style.setProperty("--mygo-titlebar-controls-bottom", sheetCase.controlsBottom);
      await vi.waitFor(
        () => {
          const sheetPopup = document.querySelector('[data-slot="sheet-popup"]') as HTMLElement | null;
          expect(sheetPopup).not.toBeNull();
          expect(sheetPopup!.getBoundingClientRect().top).toBeGreaterThanOrEqual(
            sheetCase.expectedMinTop,
          );
        },
        { timeout: 2500 },
      );
      const sheetTabbar = document.querySelector(
        '[data-slot="sheet-popup"] [data-right-panel-tabbar]',
      ) as HTMLElement;
      expect(sheetTabbar).not.toBeNull();
      expect(sheetTabbar.getBoundingClientRect().top).toBeGreaterThanOrEqual(
        sheetCase.expectedMinTop,
      );
      const sheetButtons = Array.from(sheetTabbar.querySelectorAll("button"));
      expect(sheetButtons.length).toBeGreaterThan(0);
      for (const button of sheetButtons) {
        expect(button.getBoundingClientRect().top).toBeGreaterThanOrEqual(sheetCase.expectedMinTop);
      }
    }
  } finally {
    useRightPanelStore.getState().removeThread(threadRef);
  }
});

it("keeps Team Channels header controls clickable and clear of Windows native controls across viewports and scaling while preserving macOS spacing", async () => {
  const root = document.documentElement;
  const disposeDragSheet = installPreloadDragStylesheet();
  let statusRequests = 0;

  const baseFetch = globalThis.fetch.bind(globalThis);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (!url.includes("/api/xtwork/team/")) {
        return baseFetch(input, init);
      }
      const pathname = new URL(url, window.location.origin).pathname;
      const json = (data: unknown) =>
        new Response(JSON.stringify(data), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      if (pathname === "/api/xtwork/team/status") {
        statusRequests += 1;
        return json(makeClientTeamStatus());
      }
      if (pathname === "/api/xtwork/team/channels") {
        return json({ channels: SAMPLE_TEAM_CHANNELS });
      }
      if (pathname === "/api/xtwork/team/channels/ch-general/messages") {
        return json({ messages: SAMPLE_TEAM_MESSAGES });
      }
      if (pathname === "/api/xtwork/team/members") {
        return json({
          teamName: "My Team",
          organizer: { memberId: "organizer", name: "Host", avatar: null },
          members: [
            {
              id: "m-1",
              name: "Mizu",
              avatar: null,
              online: true,
              joinedAt: "2026-04-12T08:00:00.000Z",
              lastSeenAt: "2026-04-12T09:00:00.000Z",
              revokedAt: null,
            },
          ],
        });
      }
      if (pathname === "/api/xtwork/team/events") {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            activeTeamStreams.push(controller);
            controller.enqueue(new TextEncoder().encode(": connected\n\n"));
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { "Content-Type": "text/event-stream" },
        });
      }
      return json({});
    }),
  );

  try {
    root.classList.add("electron", "electron-windows");
    root.style.setProperty("--mygo-titlebar-inset-right", "138px");
    root.style.setProperty("--mygo-titlebar-height", "52px");
    root.style.setProperty("--mygo-titlebar-controls-bottom", "52px");

    await page.viewport(1280, 800);
    await using _screen = await render(
      <ToastProvider>
        <SidebarProvider>
          <div className="flex h-dvh w-full overflow-hidden">
            <aside className="hidden w-60 shrink-0 border-r md:block" />
            <div className="flex min-h-0 min-w-0 flex-1 flex-col">
              <XtworkTeamView />
            </div>
          </div>
        </SidebarProvider>
      </ToastProvider>,
    );

    await expect.element(page.getByTestId("xtwork-team-workspace"), { timeout: 6000 }).toBeVisible();
    await expect.element(page.getByRole("button", { name: "刷新团队状态" })).toBeVisible();

    const header = document.querySelector('[data-testid="xtwork-team-workspace"] header') as HTMLElement;
    const refreshButton = page.getByRole("button", { name: "刷新团队状态" }).element() as HTMLElement;
    const infoButton = page.getByRole("button", { name: /团队信息/ }).element() as HTMLElement;
    const title = header.querySelector("h1") as HTMLElement;
    expect(getComputedStyle(header).getPropertyValue("--app-region").trim()).toBe("drag");
    expect(getComputedStyle(refreshButton).getPropertyValue("--app-region").trim()).toBe("no-drag");
    expect(getComputedStyle(infoButton).getPropertyValue("--app-region").trim()).toBe("no-drag");

    const windowsCases = [
      { label: "regular-100", width: 1280, height: 800, insetRight: "138px", captionWidth: 138 },
      { label: "narrow-100", width: 768, height: 500, insetRight: "138px", captionWidth: 138 },
      { label: "maximized-100", width: 1920, height: 1080, insetRight: "138px", captionWidth: 138 },
      { label: "scale-125", width: 1024, height: 640, insetRight: "138px", captionWidth: 139.2 },
      { label: "scale-150", width: 853, height: 533, insetRight: "138px", captionWidth: 138 },
      { label: "windows-fallback-no-mygo-var", width: 1280, height: 800, insetRight: null, captionWidth: 138 },
    ] as const;

    for (const scenario of windowsCases) {
      if (scenario.insetRight === null) {
        root.style.removeProperty("--mygo-titlebar-inset-right");
      } else {
        root.style.setProperty("--mygo-titlebar-inset-right", scenario.insetRight);
      }
      await page.viewport(scenario.width, scenario.height);
      const captionLeft = scenario.width - scenario.captionWidth;
      await vi.waitFor(() => {
        const infoRect = infoButton.getBoundingClientRect();
        expect(infoRect.right, scenario.label).toBeLessThanOrEqual(captionLeft - 8);
      });

      const titleRect = title.getBoundingClientRect();
      const refreshRect = refreshButton.getBoundingClientRect();
      const infoRect = infoButton.getBoundingClientRect();

      expect(refreshRect.height, `${scenario.label} refresh single-line`).toBeLessThanOrEqual(40);
      expect(infoRect.height, `${scenario.label} info single-line`).toBeLessThanOrEqual(40);
      expect(titleRect.right, `${scenario.label} title clears refresh`).toBeLessThanOrEqual(refreshRect.left + 0.5);
      expect(refreshRect.right, `${scenario.label} refresh clears info`).toBeLessThanOrEqual(infoRect.left + 0.5);
      expect(refreshRect.right, `${scenario.label} refresh clears caption`).toBeLessThanOrEqual(captionLeft - 8);
      expect(infoRect.right, `${scenario.label} info clears caption`).toBeLessThanOrEqual(captionLeft - 8);

      const refreshHit = document.elementFromPoint(
        refreshRect.left + refreshRect.width / 2,
        refreshRect.top + refreshRect.height / 2,
      );
      const infoHit = document.elementFromPoint(
        infoRect.left + infoRect.width / 2,
        infoRect.top + infoRect.height / 2,
      );
      expect(refreshHit && refreshButton.contains(refreshHit), `${scenario.label} refresh hit`).toBe(true);
      expect(infoHit && infoButton.contains(infoHit), `${scenario.label} info hit`).toBe(true);
    }

    const beforeRefreshCount = statusRequests;
    await page.getByRole("button", { name: "刷新团队状态" }).click();
    await vi.waitFor(() => {
      expect(statusRequests).toBeGreaterThan(beforeRefreshCount);
    });
    await page.getByRole("button", { name: /团队信息/ }).click();
    await expect.element(page.getByLabelText("团队信息")).toBeVisible();
    await page.getByRole("button", { name: "关闭侧栏" }).click();

    root.style.setProperty("--mygo-titlebar-inset-right", "0px");
    root.style.setProperty("--mygo-titlebar-height", "0px");
    root.style.setProperty("--mygo-titlebar-controls-bottom", "0px");
    await page.viewport(1280, 800);
    await vi.waitFor(() => {
      expect(Number.parseFloat(getComputedStyle(header).paddingRight)).toBeLessThanOrEqual(24);
    });

    root.classList.remove("electron-windows");
    root.style.setProperty("--mygo-titlebar-inset-left", "88px");
    root.style.setProperty("--mygo-titlebar-inset-right", "0px");
    root.style.setProperty("--mygo-titlebar-height", "52px");
    root.style.setProperty("--mygo-titlebar-controls-bottom", "33px");
    await vi.waitFor(() => {
      expect(Number.parseFloat(getComputedStyle(header).paddingRight)).toBeLessThanOrEqual(24);
      expect(infoButton.getBoundingClientRect().right).toBeGreaterThanOrEqual(1280 - 28);
    });
  } finally {
    disposeDragSheet();
  }
});

it("keeps DiffPanelShell, PluginDockHost, PluginModalHost, Dialog, and CommandDialog clear of Windows MyGo native controls", async () => {
  const root = document.documentElement;
  root.classList.add("electron", "electron-windows");
  root.style.setProperty("--mygo-titlebar-inset-right", "138px");
  root.style.setProperty("--mygo-titlebar-height", "52px");
  root.style.setProperty("--mygo-titlebar-controls-bottom", "52px");

  await page.viewport(1280, 800);
  await using diffScreen = await render(
    <div className="flex h-dvh w-full justify-end">
      <DiffPanelShell
        mode="inline"
        header={
          <>
            <span className="truncate text-sm font-medium">Diff</span>
            <Button data-testid="diff-header-action" size="xs" variant="outline">
              Action
            </Button>
          </>
        }
      >
        <div className="flex-1" />
      </DiffPanelShell>
    </div>,
  );
  const diffAction = diffScreen.getByTestId("diff-header-action").element() as HTMLElement;
  expect(diffAction.getBoundingClientRect().right).toBeLessThanOrEqual(1280 - 138);

  usePluginDockStore.setState({
    catalog: [
      {
        pluginId: "todo",
        viewId: "todo",
        title: "待办",
        shortTitle: "待办",
        iconKey: "list-todo",
        defaultSurface: "right-panel",
      },
    ],
    dockHostAvailable: true,
    dockOpen: true,
    dockTabs: [{ pluginId: "todo", viewId: "todo", title: "待办", iconKey: "list-todo" }],
    activeDockKey: "todo:todo",
    warmDockKeys: ["todo:todo"],
    modalPanel: null,
  });
  await using dockScreen = await render(
    <TooltipProvider>
      <div className="flex h-dvh w-full">
        <div className="flex-1" />
        <PluginDockHost available />
      </div>
    </TooltipProvider>,
  );
  const dockClose = dockScreen.getByTestId("plugin-dock-close-btn").element() as HTMLElement;
  const dockPopout = dockScreen.getByTestId("plugin-dock-popout-btn").element() as HTMLElement;
  expect(dockClose.getBoundingClientRect().right).toBeLessThanOrEqual(1280 - 138);
  expect(dockPopout.getBoundingClientRect().right).toBeLessThanOrEqual(dockClose.getBoundingClientRect().left + 0.5);

  await using modalScreen = await render(
    <TooltipProvider>
      <PluginModalHost open label="插件窗口" title="待办" onOpenChange={() => {}}>
        <div>body</div>
      </PluginModalHost>
    </TooltipProvider>,
    { router: "/" },
  );
  const pluginModal = document.querySelector("[data-app-modal]") as HTMLElement;
  const pluginModalHeader = pluginModal.querySelector("header") as HTMLElement;
  expect(pluginModal.getBoundingClientRect().top).toBeGreaterThanOrEqual(51.5);
  expect(pluginModalHeader.getBoundingClientRect().top - pluginModal.getBoundingClientRect().top).toBeLessThanOrEqual(4);
  expect(modalScreen.getByTestId("plugin-modal-dock-btn").query()).toBeNull();

  await page.viewport(768, 500);
  await using _dialogScreen = await render(
    <Dialog open onOpenChange={() => {}}>
      <DialogPopup className="h-[480px]">
        <DialogHeader>
          <DialogTitle>Tall Dialog</DialogTitle>
        </DialogHeader>
        <DialogPanel>
          <div className="h-[400px]" />
        </DialogPanel>
      </DialogPopup>
    </Dialog>,
  );
  const dialogPopup = document.querySelector('[data-slot="dialog-popup"]') as HTMLElement;
  const dialogClose = page.getByRole("button", { name: "Close" }).element() as HTMLElement;
  expect(dialogPopup.getBoundingClientRect().top).toBeGreaterThanOrEqual(51.5);
  const dialogCloseRect = dialogClose.getBoundingClientRect();
  expect(dialogCloseRect.top).toBeGreaterThanOrEqual(51.5);
  const dialogCloseHit = document.elementFromPoint(
    dialogCloseRect.left + dialogCloseRect.width / 2,
    dialogCloseRect.top + dialogCloseRect.height / 2,
  );
  expect(dialogCloseHit && dialogClose.contains(dialogCloseHit)).toBe(true);

  await using _commandScreen = await render(
    <CommandDialog open onOpenChange={() => {}}>
      <CommandDialogPopup>
        <Command items={[]}>
          <CommandInput placeholder="Search" />
        </Command>
      </CommandDialogPopup>
    </CommandDialog>,
  );
  const commandPopup = document.querySelector('[data-slot="command-dialog-popup"]') as HTMLElement;
  expect(commandPopup.getBoundingClientRect().top).toBeGreaterThanOrEqual(51.5);
});
