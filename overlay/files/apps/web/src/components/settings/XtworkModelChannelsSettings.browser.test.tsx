import "~/index.css";
import { EnvironmentId, ProviderDriverKind, ProviderInstanceId, type ServerProvider } from "@t3tools/contracts";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import { ProviderStatusBanner } from "../chat/ProviderStatusBanner";
import { isXtworkZeroChannelStatus } from "../chat/XtworkZeroChannelBanner";
import { SidebarProvider } from "../ui/sidebar";
import { toastManager, ToastProvider } from "../ui/toast";
import {
  resetModelChannelsStoreForTests,
  syncCompanyModelsFromClient,
} from "../xtwork/modelChannelsStore";
import { SettingsSidebarNav } from "./SettingsSidebarNav";
import {
  XtworkModelChannelsSettings,
  type ModelChannelsStateView,
  type ProviderCapabilitySpecView,
  type RedactedChannelView,
} from "./XtworkModelChannelsSettings";
import {
  MODEL_PROVIDER_BRAND_BY_TYPE,
  resolveModelProviderBrand,
  type ModelProviderBrand,
} from "./XtworkModelProviderIcon";

vi.mock("../../environments/primary/desktopAuth", () => ({
  readDesktopPrimaryBearerToken: async () => "test-desktop-bearer",
}));

vi.mock("../../hooks/useDeveloperFeatures", () => ({
  useDeveloperFeatures: () => false,
  useDesktopDeveloperFeatures: () => false,
  useDeveloperFeaturesEnvironmentId: () => "local",
}));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  resetModelChannelsStoreForTests();
});

const SAMPLE_CATALOG: ProviderCapabilitySpecView[] = [
  {
    type: "company-team",
    labelZh: "小瞳 Work 团队模型",
    labelEn: "XiaoTong Team",
    category: "company",
    selectable: false,
    api: "openai-completions",
    defaultBaseUrl: "https://llm-api.sci-it.com/v1",
    urlMode: "base",
    authMode: "bearer-only",
    requiresCodingPlanUserAgent: false,
    supportsFetchModels: true,
    supportsPlanQuota: false,
    verificationTier: "v2-verified",
    verificationNote: "Company gateway",
    presetModels: [{ id: "deepseek-flash", name: "DeepSeek Flash", enabled: true }],
  },
  {
    type: "anthropic",
    labelZh: "Anthropic (Claude)",
    labelEn: "Anthropic",
    category: "api",
    selectable: true,
    api: "anthropic-messages",
    defaultBaseUrl: "https://api.anthropic.com",
    urlMode: "base",
    authMode: "x-api-key",
    requiresCodingPlanUserAgent: false,
    supportsFetchModels: true,
    supportsPlanQuota: false,
    verificationTier: "electron-verified",
    verificationNote: "Native Anthropic messages",
    presetModels: [{ id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6", enabled: true }],
  },
  {
    type: "deepseek",
    labelZh: "DeepSeek",
    labelEn: "DeepSeek",
    category: "api",
    selectable: true,
    api: "anthropic-messages",
    defaultBaseUrl: "https://api.deepseek.com/anthropic",
    urlMode: "base",
    authMode: "bearer-only",
    requiresCodingPlanUserAgent: false,
    supportsFetchModels: true,
    supportsPlanQuota: true,
    verificationTier: "electron-verified",
    verificationNote: "DeepSeek Anthropic endpoint",
    presetModels: [{ id: "deepseek-chat", name: "DeepSeek Chat", enabled: true }],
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
    requiresCodingPlanUserAgent: false,
    supportsFetchModels: true,
    supportsPlanQuota: true,
    oauthProvider: "github-copilot",
    verificationTier: "pi-1.5.2-static",
    verificationNote: "Copilot OAuth device code",
    presetModels: [{ id: "gpt-5.4", name: "GPT-5.4", enabled: true }],
  },
  {
    type: "openai-codex",
    labelZh: "ChatGPT Subscription (Codex)",
    labelEn: "OpenAI Codex",
    category: "oauth",
    selectable: true,
    api: "openai-codex-responses",
    defaultBaseUrl: "https://chatgpt.com/backend-api",
    urlMode: "oauth-managed",
    authMode: "oauth-codex",
    requiresCodingPlanUserAgent: false,
    supportsFetchModels: false,
    supportsPlanQuota: true,
    oauthProvider: "openai-codex",
    verificationTier: "pi-1.5.2-static",
    verificationNote: "Codex OAuth PKCE",
    presetModels: [{ id: "gpt-5.4", name: "GPT-5.4", enabled: true }],
  },
  {
    type: "xai",
    labelZh: "xAI Subscription (Grok)",
    labelEn: "xAI Grok",
    category: "oauth",
    selectable: true,
    api: "openai-completions",
    defaultBaseUrl: "https://api.x.ai/v1",
    urlMode: "oauth-managed",
    authMode: "oauth-xai",
    requiresCodingPlanUserAgent: false,
    supportsFetchModels: false,
    supportsPlanQuota: false,
    oauthProvider: "xai",
    verificationTier: "pi-1.5.2-static",
    verificationNote: "xAI OAuth device code",
    presetModels: [{ id: "grok-4", name: "Grok 4", enabled: true }],
  },
];

function stubDesktopBridge() {
  const openExternal = vi.fn(async () => undefined);
  const revealWindow = vi.fn(async () => undefined);
  vi.stubGlobal("desktopBridge", {
    xtwork: true,
    openExternal,
    revealWindow,
    getLocalEnvironmentEnabled: () => true,
    getLocalEnvironmentBootstraps: () => [],
  });
  return { openExternal, revealWindow };
}

function makeBaseState(overrides: Partial<ModelChannelsStateView> = {}): ModelChannelsStateView {
  return {
    catalogVersion: "pi-1.5.2-v1",
    catalog: SAMPLE_CATALOG,
    channels: [],
    companyAuth: { revision: 1, phase: "signed-out" },
    oauthSessions: [],
    defaultModelSlug: null,
    zeroChannelState: true,
    enabledModelCount: 0,
    ...overrides,
  };
}

it("shows Model channels in the settings sidebar in ordinary mode and navigates to /settings/channels", async () => {
  stubDesktopBridge();
  await page.viewport(1280, 900);
  await using screen = await render(
    <SidebarProvider defaultOpen>
      <SettingsSidebarNav pathname="/settings/general" />
    </SidebarProvider>,
    { router: "/settings/general" },
  );

  const channelsButton = page.getByRole("button", { name: "Model channels", exact: true });
  await expect.element(channelsButton).toBeVisible();
  await channelsButton.click();
  await vi.waitFor(() => {
    expect(screen.router?.state.location.pathname).toBe("/settings/channels");
  });
});

it("handles Company WeCom login, port-49160 conflict guidance, team channel lock, and honest logout dialog", async () => {
  const { openExternal, revealWindow } = stubDesktopBridge();
  const eligible = { eligible: true, revision: 1 };
  let state = makeBaseState({ companyAccess: eligible });
  let loginAttempts = 0;
  let statePollsAfterWaiting = 0;

  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const path = new URL(url, "http://localhost").pathname.replace(/^\/api\/xtwork\/channels\//, "");
      const json = (data: unknown, status = 200) =>
        new Response(JSON.stringify(data), {
          status,
          headers: { "Content-Type": "application/json" },
        });

      if (path === "state") {
        if (state.companyAuth.phase === "waiting") {
          statePollsAfterWaiting += 1;
          if (statePollsAfterWaiting >= 1) {
            state = makeBaseState({
              companyAccess: eligible,
              companyAuth: {
                revision: 3,
                phase: "signed-in",
                member: { subject: "s1", name: "张小明", userId: 12, username: "zhangxm" },
              },
              channels: [
                {
                  id: "xiaotong-work-team",
                  name: "小瞳 Work 团队模型",
                  provider: "company-team",
                  baseUrl: "https://llm-api.sci-it.com/v1",
                  enabled: true,
                  mixEnabled: false,
                  models: [
                    { id: "deepseek-flash", name: "DeepSeek Flash", enabled: true },
                    { id: "claude-sonnet-4-6", name: "claude-sonnet-4-6", enabled: false },
                  ],
                  hasCredentials: true,
                  isTeamChannel: true,
                  immutableFields: ["name", "provider", "baseUrl", "apiKey", "delete"],
                  createdAt: 1,
                  updatedAt: 1,
                },
              ],
              defaultModelSlug: "xiaotong-work-team/deepseek-flash",
              zeroChannelState: false,
              enabledModelCount: 1,
            });
          }
        }
        return json(state);
      }

      if (path === "company/login") {
        loginAttempts += 1;
        if (loginAttempts === 1) {
          return json(
            {
              error: "端口 49160 已被占用，请关闭占用程序后重试。",
              code: "CALLBACK_PORT_IN_USE",
            },
            409,
          );
        }
        state = {
          ...state,
          companyAuth: {
            revision: 2,
            phase: "waiting",
            authUrl: "https://llm-api.sci-it.com/keycloak/realms/sci-it/protocol/openid-connect/auth?state=s",
          },
        };
        return json({ state: state.companyAuth, authUrl: state.companyAuth.authUrl });
      }

      if (path === "company/logout" && init?.method === "POST") {
        state = makeBaseState({
          companyAccess: { eligible: false, revision: 2 },
          catalog: SAMPLE_CATALOG.filter((spec) => spec.category !== "company"),
        });
        return json({ loggedOut: true, state });
      }

      return json(state);
    }),
  );

  await page.viewport(1280, 900);
  await using _screen = await render(<XtworkModelChannelsSettings />, {
    router: "/settings/channels",
  });

  await expect.element(page.getByTestId("zero-channel-onboarding-card")).toBeVisible();
  await expect.element(page.getByRole("button", { name: "添加个人渠道" })).toBeVisible();

  await page.getByRole("button", { name: "企业微信扫码登录" }).click();
  await expect.element(page.getByTestId("company-auth-error")).toBeVisible();
  await expect.element(page.getByText("端口 49160 已被占用，请关闭占用程序后重试。")).toBeVisible();
  await expect.element(page.getByText(/关闭旧版 Electron 小瞳 Work/)).toBeVisible();

  await page.getByRole("button", { name: "企业微信扫码登录" }).click();
  await vi.waitFor(() => {
    expect(openExternal).toHaveBeenCalledTimes(1);
  });
  await expect.element(page.getByTestId("company-team-channel-card")).toBeVisible();
  await expect.element(page.getByText("张小明（zhangxm）")).toBeVisible();
  expect(revealWindow).toHaveBeenCalledTimes(1);

  await expect.element(page.getByRole("button", { name: "删除渠道 小瞳 Work 团队模型" })).not.toBeInTheDocument();

  await page.getByRole("button", { name: "退出登录" }).click();
  await expect.element(page.getByText("确认退出公司团队账号？")).toBeVisible();
  await expect.element(page.getByText(/sk- API Key/)).toBeVisible();
  await page.getByRole("button", { name: "确认退出登录" }).click();

  await expect.element(page.getByTestId("zero-channel-onboarding-card")).toBeVisible();
  await expect.element(page.getByText("公司团队渠道")).not.toBeInTheDocument();
  await expect.element(page.getByRole("button", { name: "企业微信扫码登录" })).not.toBeInTheDocument();
});

it("supports member channel CRUD (write-only key), OAuth device-code UX, and quota display", async () => {
  stubDesktopBridge();
  const createdRequests: Array<Record<string, unknown>> = [];
  let channels: RedactedChannelView[] = [];
  let state = makeBaseState();
  let oauthPollCount = 0;

  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const parsed = new URL(url, "http://localhost");
      const path = parsed.pathname.replace(/^\/api\/xtwork\/channels\//, "");
      const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : {};
      const json = (data: unknown, status = 200) =>
        new Response(JSON.stringify(data), {
          status,
          headers: { "Content-Type": "application/json" },
        });

      if (path === "state") return json(state);
      if (path === "test") return json({ success: true, message: "Anthropic (Claude) 连接测试成功" });
      if (path === "create") {
        createdRequests.push(body);
        const created: RedactedChannelView = {
          id: "anthropic-1",
          name: String(body.name || "My Claude"),
          provider: String(body.provider || "anthropic"),
          baseUrl: String(body.baseUrl || "https://api.anthropic.com"),
          enabled: true,
          mixEnabled: body.mixEnabled === true,
          models: [{ id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6", enabled: true }],
          hasCredentials: true,
          isTeamChannel: false,
          immutableFields: [],
          createdAt: 1,
          updatedAt: 1,
        };
        channels = [...channels, created];
        state = makeBaseState({
          channels,
          defaultModelSlug: "anthropic-1/claude-sonnet-4-6",
          zeroChannelState: false,
          enabledModelCount: 1,
        });
        return json({ channel: created, state });
      }
      if (path === "oauth/start") {
        return json({
          session: {
            sessionId: "oauth-sess-1",
            provider: "github-copilot",
            method: "device_code",
            phase: "awaiting_user",
            userCode: "COPILOT-8888",
            verificationUri: "https://github.com/login/device",
            updatedAt: Date.now(),
          },
        });
      }
      if (path === "oauth/status") {
        oauthPollCount += 1;
        if (oauthPollCount >= 1) {
          const copilotCh: RedactedChannelView = {
            id: "copilot-1",
            name: "GitHub Copilot 订阅",
            provider: "github-copilot",
            baseUrl: "",
            enabled: true,
            mixEnabled: false,
            models: [{ id: "gpt-5.4", name: "GPT-5.4", enabled: true }],
            hasCredentials: true,
            isTeamChannel: false,
            immutableFields: [],
            accountLabel: "github.com",
            createdAt: 2,
            updatedAt: 2,
          };
          channels = [...channels.filter((c) => c.id !== "copilot-1"), copilotCh];
          state = makeBaseState({
            channels,
            defaultModelSlug: "anthropic-1/claude-sonnet-4-6",
            zeroChannelState: false,
            enabledModelCount: 2,
          });
          return json({
            session: {
              sessionId: "oauth-sess-1",
              provider: "github-copilot",
              channelId: "copilot-1",
              method: "device_code",
              phase: "succeeded",
              accountLabel: "github.com",
              availableModelCount: 5,
              updatedAt: Date.now(),
            },
          });
        }
        return json({
          session: {
            sessionId: "oauth-sess-1",
            provider: "github-copilot",
            method: "device_code",
            phase: "awaiting_user",
            userCode: "COPILOT-8888",
            verificationUri: "https://github.com/login/device",
            updatedAt: Date.now(),
          },
        });
      }
      if (path === "quota") {
        return json({
          quota: {
            supported: true,
            provider: "github-copilot",
            planName: "Copilot Pro",
            windows: [
              { type: "monthly", label: "Premium Requests", remainingPercent: 80, usedPercent: 20 },
            ],
            updatedAt: Date.now(),
          },
        });
      }
      return json(state);
    }),
  );

  await page.viewport(1280, 960);
  await using _screen = await render(<XtworkModelChannelsSettings />, {
    router: "/settings/channels",
  });

  // Create API channel
  await page.getByRole("button", { name: "添加 API 渠道" }).click();
  await page.getByLabelText("渠道名称").fill("My Claude");
  await page.getByLabelText("API Key").fill("sk-ant-write-only-test");
  await page.getByRole("button", { name: "测试连接" }).click();
  await expect.element(page.getByText("Anthropic (Claude) 连接测试成功")).toBeVisible();
  await page.getByTestId("mix-mode-switch").click();
  await page.getByRole("button", { name: "保存渠道" }).click();

  await expect.element(page.getByTestId("channel-card-anthropic-1")).toBeVisible();
  expect(createdRequests[0]?.apiKey).toBe("sk-ant-write-only-test");
  expect(createdRequests[0]?.mixEnabled).toBe(true);
  await expect.element(page.getByTestId("channel-card-anthropic-1").getByText("Mix")).toBeVisible();

  // Re-open Edit -> API Key input MUST be blank (write-only!)
  await page.getByRole("button", { name: "编辑渠道 My Claude" }).click();
  await expect.element(page.getByLabelText("API Key")).toHaveValue("");
  await page.getByRole("button", { name: "取消" }).click();

  // Start GitHub Copilot OAuth device-code flow
  await page.getByRole("button", { name: "GitHub Copilot 订阅" }).click();
  await page.getByRole("button", { name: "开始授权登录" }).click();
  await expect.element(page.getByTestId("oauth-user-code")).toHaveTextContent("COPILOT-8888");
  await expect.element(page.getByTestId("oauth-login-succeeded")).toBeVisible();
  await page.getByRole("button", { name: "完成" }).click();

  // Query quota on Copilot channel card -> shows progress bar and remaining %
  const copilotCard = page.getByTestId("channel-card-copilot-1");
  await expect.element(copilotCard).toBeVisible();
  await copilotCard.getByRole("button", { name: "额度" }).click();
  await expect.element(page.getByTestId("channel-quota-copilot-1")).toBeVisible();
  await expect.element(page.getByText("Copilot Pro")).toBeVisible();
  await expect.element(page.getByText(/剩余 80%/)).toBeVisible();
});

it("renders XtworkZeroChannelBanner inside ProviderStatusBanner for zero-channel xtworkPi and navigates to /settings/channels", async () => {
  stubDesktopBridge();
  const unconfiguredPi: ServerProvider = {
    instanceId: ProviderInstanceId.make("xtworkPi"),
    driver: ProviderDriverKind.make("pi"),
    isBuiltInAssistant: true,
    displayName: "小瞳",
    enabled: true,
    installed: true,
    version: "1.5.2",
    status: "warning",
    auth: { status: "unknown", type: "builtIn" },
    checkedAt: "2026-11-25T00:00:00.000Z",
    message: "No models configured",
    models: [
      {
        slug: "default",
        name: "Default",
        isCustom: false,
        capabilities: {},
      },
    ],
    slashCommands: [],
    skills: [],
  };

  expect(isXtworkZeroChannelStatus(unconfiguredPi)).toBe(true);

  await page.viewport(1280, 900);
  await using screen = await render(
    <ProviderStatusBanner
      environmentId={EnvironmentId.make("local")}
      status={unconfiguredPi}
      onDismiss={() => undefined}
    />,
    { router: "/" },
  );

  await expect.element(page.getByTestId("xtwork-zero-channel-banner")).toBeVisible();
  await expect.element(page.getByText("欢迎使用小瞳，请先配置模型渠道")).toBeVisible();
  await page.getByRole("button", { name: "前往配置模型渠道" }).click();
  await vi.waitFor(() => {
    expect(screen.router?.state.location.pathname).toBe("/settings/channels");
  });
});

it("prevents an older slow loadState response from overwriting newer settings state (#12)", async () => {
  stubDesktopBridge();
  let stateCallCount = 0;
  let releaseSlowInitialPoll!: () => void;
  const slowInitialPoll = new Promise<void>((resolve) => {
    releaseSlowInitialPoll = resolve;
  });

  const newerChannel: RedactedChannelView = {
    id: "newer-claude",
    name: "Newer Channel",
    provider: "anthropic",
    baseUrl: "https://api.anthropic.com",
    enabled: true,
    mixEnabled: false,
    models: [{ id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6", enabled: true }],
    hasCredentials: true,
    isTeamChannel: false,
    immutableFields: [],
    createdAt: 10,
    updatedAt: 10,
  };

  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const path = new URL(url, "http://localhost").pathname.replace(/^\/api\/xtwork\/channels\//, "");
      const json = (data: unknown) =>
        new Response(JSON.stringify(data), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });

      if (path === "state") {
        stateCallCount += 1;
        if (stateCallCount === 1) {
          return json(
            makeBaseState({
              companyAccess: { eligible: true, revision: 1 },
              companyAuth: { revision: 1, phase: "waiting", authUrl: "https://llm-api.sci-it.com/auth" },
            }),
          );
        }
        if (stateCallCount === 2) {
          await slowInitialPoll;
          return json(
            makeBaseState({
              companyAccess: { eligible: true, revision: 1 },
              companyAuth: { revision: 1, phase: "waiting", authUrl: "https://llm-api.sci-it.com/auth" },
              channels: [],
              zeroChannelState: true,
              enabledModelCount: 0,
            }),
          );
        }
        return json(
          makeBaseState({
            channels: [newerChannel],
            defaultModelSlug: "newer-claude/claude-sonnet-4-6",
            zeroChannelState: false,
            enabledModelCount: 1,
          }),
        );
      }
      if (path === "create") {
        return json({
          channel: newerChannel,
          state: makeBaseState({
            channels: [newerChannel],
            defaultModelSlug: "newer-claude/claude-sonnet-4-6",
            zeroChannelState: false,
            enabledModelCount: 1,
          }),
        });
      }
      return json(makeBaseState());
    }),
  );

  await page.viewport(1280, 960);
  await using _screen = await render(<XtworkModelChannelsSettings />, {
    router: "/settings/channels",
  });

  // Wait until the slow background poll (stateCallCount === 2) is in flight
  await vi.waitFor(
    () => {
      expect(stateCallCount).toBeGreaterThanOrEqual(2);
    },
    { timeout: 3000 },
  );

  // Create a channel while slow poll #2 is in flight -> UI receives authoritative newer state
  await page.getByRole("button", { name: "添加 API 渠道" }).click();
  await page.getByLabelText("渠道名称").fill("Newer Channel");
  await page.getByLabelText("API Key").fill("sk-ant-newer-test");
  await page.getByRole("button", { name: "保存渠道" }).click();
  await expect.element(page.getByTestId("channel-card-newer-claude")).toBeVisible();

  // Now release stale poll #2 -> MUST NOT overwrite newer state or make Newer Channel disappear!
  releaseSlowInitialPoll();
  await new Promise((r) => setTimeout(r, 80));
  await expect.element(page.getByTestId("channel-card-newer-claude")).toBeVisible();
});

const FULL_PROVIDER_ICON_SPECS: ReadonlyArray<{
  readonly type: string;
  readonly labelZh: string;
  readonly category: "company" | "api" | "oauth" | "custom";
  readonly selectable: boolean;
  readonly expectedBrand: ModelProviderBrand;
}> = [
  { type: "company-team", labelZh: "小瞳 Work 团队模型", category: "company", selectable: false, expectedBrand: "company-team" },
  { type: "anthropic", labelZh: "Anthropic", category: "api", selectable: true, expectedBrand: "anthropic" },
  { type: "anthropic-compatible", labelZh: "Anthropic 兼容格式", category: "custom", selectable: true, expectedBrand: "anthropic" },
  { type: "openai", labelZh: "OpenAI", category: "api", selectable: true, expectedBrand: "openai" },
  { type: "openai-responses", labelZh: "OpenAI Responses 格式", category: "api", selectable: true, expectedBrand: "openai" },
  { type: "openai-codex", labelZh: "ChatGPT 订阅 (Codex)", category: "oauth", selectable: true, expectedBrand: "openai" },
  { type: "github-copilot", labelZh: "GitHub Copilot 订阅", category: "oauth", selectable: true, expectedBrand: "github-copilot" },
  { type: "xai", labelZh: "xAI 订阅 (Grok)", category: "oauth", selectable: true, expectedBrand: "xai" },
  { type: "deepseek", labelZh: "DeepSeek", category: "api", selectable: true, expectedBrand: "deepseek" },
  { type: "google", labelZh: "Google", category: "api", selectable: true, expectedBrand: "google" },
  { type: "kimi-api", labelZh: "Kimi API", category: "api", selectable: true, expectedBrand: "kimi" },
  { type: "kimi-coding", labelZh: "Kimi Coding Plan", category: "api", selectable: true, expectedBrand: "kimi" },
  { type: "zhipu", labelZh: "智谱 AI", category: "api", selectable: true, expectedBrand: "zhipu" },
  { type: "zhipu-coding", labelZh: "智谱 Coding Plan", category: "api", selectable: true, expectedBrand: "zhipu" },
  { type: "zhipu-coding-team", labelZh: "智谱 Coding Plan 团队版", category: "api", selectable: true, expectedBrand: "zhipu" },
  { type: "doubao-api", labelZh: "火山引擎 API", category: "api", selectable: true, expectedBrand: "volcengine" },
  { type: "minimax", labelZh: "MiniMax (API&编程包)", category: "api", selectable: true, expectedBrand: "minimax" },
  { type: "qwen", labelZh: "通义千问", category: "api", selectable: true, expectedBrand: "qwen" },
  { type: "qwen-anthropic", labelZh: "通义千问 (Anthropic 协议·旧版)", category: "api", selectable: false, expectedBrand: "qwen" },
  { type: "qwen-token-plan", labelZh: "通义千问 Token Plan", category: "api", selectable: true, expectedBrand: "qwen" },
  { type: "xiaomi", labelZh: "小米 MiMo (API)", category: "api", selectable: true, expectedBrand: "xiaomi" },
  { type: "xiaomi-token-plan", labelZh: "小米 MiMo Token Plan", category: "api", selectable: true, expectedBrand: "xiaomi" },
  { type: "custom", labelZh: "OpenAI Chat Completions（自定义地址）", category: "custom", selectable: true, expectedBrand: "custom" },
];

const FULL_ICON_CATALOG: ProviderCapabilitySpecView[] = FULL_PROVIDER_ICON_SPECS.map((entry) => ({
  type: entry.type,
  labelZh: entry.labelZh,
  labelEn: entry.type,
  category: entry.category,
  selectable: entry.selectable,
  api: entry.category === "oauth" ? "openai-responses" : "anthropic-messages",
  defaultBaseUrl: entry.category === "oauth" ? "" : `https://${entry.type}.example.com`,
  urlMode: entry.category === "oauth" ? "oauth-managed" : "base",
  authMode: entry.category === "oauth" ? "oauth-codex" : "bearer-only",
  requiresCodingPlanUserAgent: false,
  supportsFetchModels: true,
  supportsPlanQuota: false,
  ...(entry.type === "openai-codex" || entry.type === "github-copilot" || entry.type === "xai"
    ? { oauthProvider: entry.type }
    : {}),
  verificationTier: "v2-verified",
  verificationNote: entry.type,
  presetModels: [],
}));

it("maps all catalog provider types to their brand icon and falls back to custom", () => {
  for (const spec of FULL_PROVIDER_ICON_SPECS) {
    expect(MODEL_PROVIDER_BRAND_BY_TYPE[spec.type]).toBe(spec.expectedBrand);
    expect(resolveModelProviderBrand(spec.type)).toBe(spec.expectedBrand);
  }
  expect(resolveModelProviderBrand("unregistered-provider")).toBe("custom");
  expect(resolveModelProviderBrand("toString")).toBe("custom");
});

it("renders official brand icons on OAuth subscription buttons, dialogs, and member channel cards", async () => {
  stubDesktopBridge();
  const state = makeBaseState({
    catalog: FULL_ICON_CATALOG,
    zeroChannelState: false,
    enabledModelCount: 2,
    channels: [
      {
        id: "minimax-1",
        name: "MiniMax Channel",
        provider: "minimax",
        baseUrl: "https://api.minimaxi.com/anthropic",
        enabled: true,
        mixEnabled: false,
        models: [{ id: "MiniMax-M3", name: "MiniMax-M3", enabled: true }],
        hasCredentials: true,
        isTeamChannel: false,
        immutableFields: [],
        createdAt: 1,
        updatedAt: 1,
      },
      {
        id: "xiaomi-1",
        name: "Xiaomi Channel",
        provider: "xiaomi-token-plan",
        baseUrl: "https://token-plan-cn.xiaomimimo.com/anthropic",
        enabled: true,
        mixEnabled: false,
        models: [{ id: "mimo-v2.6-pro", name: "MiMo V2.6 Pro", enabled: true }],
        hasCredentials: true,
        isTeamChannel: false,
        immutableFields: [],
        createdAt: 2,
        updatedAt: 2,
      },
    ],
  });

  vi.stubGlobal(
    "fetch",
    vi.fn(async () =>
      new Response(JSON.stringify(state), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    ),
  );

  await page.viewport(1280, 960);
  await using _screen = await render(<XtworkModelChannelsSettings />, {
    router: "/settings/channels",
  });

  const subscriptionCases = [
    { buttonName: "ChatGPT Codex 订阅", brand: "openai", dialogTitle: "ChatGPT Subscription (Codex) OAuth 登录" },
    { buttonName: "GitHub Copilot 订阅", brand: "github-copilot", dialogTitle: "GitHub Copilot 订阅登录" },
    { buttonName: "xAI Grok 订阅", brand: "xai", dialogTitle: "xAI Subscription (Grok) 订阅登录" },
  ] as const;

  for (const item of subscriptionCases) {
    const button = page.getByRole("button", { name: item.buttonName, exact: true });
    await expect.element(button).toBeVisible();
    const buttonSvg = button.element().querySelector(`svg[data-provider-icon="${item.brand}"]`);
    expect(buttonSvg).not.toBeNull();
    expect(buttonSvg?.getAttribute("aria-hidden")).toBe("true");
    expect(buttonSvg?.querySelector("title")).toBeNull();

    await button.click();
    const heading = page.getByRole("heading", { name: item.dialogTitle, exact: true });
    await expect.element(heading).toBeVisible();
    const headingSvg = heading.element().querySelector(`svg[data-provider-icon="${item.brand}"]`);
    expect(headingSvg).not.toBeNull();
    expect(headingSvg?.getAttribute("aria-hidden")).toBe("true");

    const startButton = page.getByRole("button", { name: "开始授权登录", exact: true });
    await expect.element(startButton).toBeVisible();
    const startSvg = startButton.element().querySelector(`svg[data-provider-icon="${item.brand}"]`);
    expect(startSvg).not.toBeNull();
    expect(startSvg?.getAttribute("aria-hidden")).toBe("true");

    await page.getByRole("button", { name: "取消", exact: true }).click();
    await expect.element(heading).not.toBeInTheDocument();
  }

  const minimaxCard = page.getByTestId("channel-card-minimax-1");
  await expect.element(minimaxCard).toBeVisible();
  expect(minimaxCard.element().querySelector('svg[data-provider-icon="minimax"]')).not.toBeNull();

  const xiaomiCard = page.getByTestId("channel-card-xiaomi-1");
  await expect.element(xiaomiCard).toBeVisible();
  expect(xiaomiCard.element().querySelector('svg[data-provider-icon="xiaomi"]')).not.toBeNull();
});

it("renders official brand icons in the provider selector dropdown and updates form state on selection", async () => {
  stubDesktopBridge();
  const state = makeBaseState({ catalog: FULL_ICON_CATALOG });

  vi.stubGlobal(
    "fetch",
    vi.fn(async () =>
      new Response(JSON.stringify(state), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    ),
  );

  await page.viewport(1280, 960);
  await using _screen = await render(<XtworkModelChannelsSettings />, {
    router: "/settings/channels",
  });

  await page.getByRole("button", { name: "添加 API 渠道", exact: true }).click();

  const trigger = page.getByRole("combobox", { name: "供应商类型", exact: true });
  await expect.element(trigger).toBeVisible();
  expect(trigger.element().querySelector('svg[data-provider-icon="anthropic"]')).not.toBeNull();
  expect(trigger.element().querySelector('svg[data-provider-icon="anthropic"]')?.getAttribute("aria-hidden")).toBe(
    "true",
  );

  await trigger.click();

  const selectableSpecs = FULL_PROVIDER_ICON_SPECS.filter((entry) => entry.selectable);
  for (const spec of selectableSpecs) {
    const option = page.getByRole("option", { name: spec.labelZh, exact: true });
    await expect.element(option).toBeInTheDocument();
    const icon = option.element().querySelector(`svg[data-provider-icon="${spec.expectedBrand}"]`);
    expect(icon).not.toBeNull();
    expect(icon?.getAttribute("aria-hidden")).toBe("true");
    expect(icon?.querySelector("title")).toBeNull();
  }

  await page.getByRole("option", { name: "GitHub Copilot 订阅", exact: true }).click();
  expect(trigger.element().querySelector('svg[data-provider-icon="github-copilot"]')).not.toBeNull();
  await expect.element(page.getByLabelText("渠道名称")).toHaveValue("GitHub Copilot 订阅");
  await expect.element(page.getByText(/该供应商使用 OAuth 订阅登录/)).toBeVisible();

  await trigger.click();
  await page.getByRole("option", { name: "DeepSeek", exact: true }).click();
  expect(trigger.element().querySelector('svg[data-provider-icon="deepseek"]')).not.toBeNull();
  await expect.element(page.getByLabelText("渠道名称")).toHaveValue("DeepSeek");
  await expect.element(page.getByLabelText("API Key")).toBeVisible();
});

it("keeps per-channel test pending independently and drops stale form fetch responses", async () => {
  stubDesktopBridge();
  const deferredTest: Record<string, (value: Response) => void> = {};
  const deferredFetch: Array<(value: Response) => void> = [];

  const channelA: RedactedChannelView = {
    id: "ch-a",
    name: "DeepSeek A",
    provider: "deepseek",
    baseUrl: "https://api.deepseek.com/anthropic",
    enabled: true,
    mixEnabled: false,
    models: [
      { id: "deepseek-chat", name: "DeepSeek Chat", enabled: true, source: "preset" },
      { id: "my-manual-model", name: "my-manual-model", enabled: true, source: "manual" },
    ],
    hasCredentials: true,
    isTeamChannel: false,
    immutableFields: [],
    createdAt: 1,
    updatedAt: 1,
  };
  const channelB: RedactedChannelView = {
    id: "ch-b",
    name: "DeepSeek B",
    provider: "deepseek",
    baseUrl: "https://api.deepseek.com/anthropic",
    enabled: true,
    mixEnabled: false,
    models: [{ id: "deepseek-reasoner", name: "DeepSeek Reasoner", enabled: true, source: "preset" }],
    hasCredentials: true,
    isTeamChannel: false,
    immutableFields: [],
    createdAt: 2,
    updatedAt: 2,
  };
  const state = makeBaseState({
    channels: [channelA, channelB],
    zeroChannelState: false,
    enabledModelCount: 3,
  });

  const json = (data: unknown, status = 200) =>
    new Response(JSON.stringify(data), {
      status,
      headers: { "Content-Type": "application/json" },
    });

  vi.stubGlobal(
    "fetch",
    vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const path = new URL(url, "http://localhost").pathname.replace(/^\/api\/xtwork\/channels\//, "");
      if (path === "state") return Promise.resolve(json(state));
      if (path === "test") {
        const body = JSON.parse(String(init?.body ?? "{}")) as { id?: string };
        const id = body.id ?? "form";
        return new Promise<Response>((resolve) => {
          deferredTest[id] = resolve;
        });
      }
      if (path === "fetch-models") {
        return new Promise<Response>((resolve) => {
          deferredFetch.push(resolve);
        });
      }
      return Promise.reject(new Error(`Unexpected request: ${path}`));
    }),
  );

  await page.viewport(1280, 900);
  await using _screen = await render(<XtworkModelChannelsSettings />, {
    router: "/settings/channels",
  });

  const cardA = page.getByTestId("channel-card-ch-a");
  const cardB = page.getByTestId("channel-card-ch-b");
  const testBtnA = cardA.getByRole("button", { name: "测试", exact: true });
  const testBtnB = cardB.getByRole("button", { name: "测试", exact: true });

  await testBtnA.click();
  await expect.element(testBtnA).toBeDisabled();
  await testBtnB.click();
  await expect.element(testBtnB).toBeDisabled();
  await expect.element(testBtnA).toBeDisabled();

  deferredTest["ch-a"]?.(json({ success: true, message: "A 连接正常" }));
  await expect.element(cardA.getByText("A 连接正常")).toBeVisible();
  await expect.element(testBtnA).toBeEnabled();
  await expect.element(testBtnB).toBeDisabled();

  deferredTest["ch-b"]?.(json({ success: false, message: "B 认证失败" }));
  await expect.element(cardB.getByText("B 认证失败")).toBeVisible();
  await expect.element(testBtnB).toBeEnabled();

  await page.getByRole("button", { name: "编辑渠道 DeepSeek A", exact: true }).click();
  await page.getByRole("button", { name: "拉取模型列表", exact: true }).click();
  await vi.waitFor(() => {
    expect(deferredFetch.length).toBe(1);
  });
  await page.getByRole("button", { name: "取消", exact: true }).click();

  await page.getByRole("button", { name: "编辑渠道 DeepSeek B", exact: true }).click();
  await expect.element(page.getByLabelText("渠道名称")).toHaveValue("DeepSeek B");

  deferredFetch[0]?.(
    json({
      success: true,
      message: "来自 A 的过期拉取",
      models: [{ id: "stale-model-a", name: "Stale Model A", enabled: true }],
    }),
  );
  await vi.waitFor(() => {
    expect(page.getByLabelText("渠道名称").element()).toHaveValue("DeepSeek B");
  });
  await expect.element(page.getByText("来自 A 的过期拉取")).not.toBeInTheDocument();
  await expect.element(page.getByText("Stale Model A")).not.toBeInTheDocument();

  await page.getByRole("button", { name: "取消", exact: true }).click();

  await page.getByRole("button", { name: "编辑渠道 DeepSeek A", exact: true }).click();
  await page.getByRole("button", { name: "拉取模型列表", exact: true }).click();
  await vi.waitFor(() => {
    expect(deferredFetch.length).toBe(2);
  });
  await page.getByLabelText("渠道名称").fill("DeepSeek A Renamed");
  deferredFetch[1]?.(
    json({
      success: true,
      message: "拉取成功",
      models: [{ id: "deepseek-v3", name: "DeepSeek V3", enabled: true }],
    }),
  );
  await expect.element(page.getByText("拉取成功")).toBeVisible();
  await expect.element(page.getByLabelText("渠道名称")).toHaveValue("DeepSeek A Renamed");
  await expect.element(page.getByText("DeepSeek V3")).toBeVisible();
  await expect.element(page.getByText("my-manual-model")).toBeVisible();
});

it("keeps signed-in error honest without fake sync success and lets manual sync recover cleanly", async () => {
  const { revealWindow } = stubDesktopBridge();
  const member = { subject: "s1", name: "演示成员", userId: 7, username: "example" } as const;
  const teamChannel: RedactedChannelView = {
    id: "xiaotong-work-team",
    name: "小瞳 Work 团队模型",
    provider: "company-team",
    baseUrl: "https://llm-api.sci-it.com/v1",
    enabled: true,
    mixEnabled: false,
    models: [{ id: "deepseek-flash", name: "DeepSeek Flash", enabled: true }],
    hasCredentials: true,
    isTeamChannel: true,
    immutableFields: ["name", "provider", "baseUrl", "apiKey", "delete"],
    createdAt: 1,
    updatedAt: 1,
  };
  const syncedState = makeBaseState({
    companyAccess: { eligible: true, revision: 1 },
    companyAuth: { revision: 3, phase: "signed-in", member },
    channels: [teamChannel],
    defaultModelSlug: "xiaotong-work-team/deepseek-flash",
    zeroChannelState: false,
    enabledModelCount: 1,
  });
  let state = makeBaseState({
    companyAccess: { eligible: true, revision: 1 },
    companyAuth: { revision: 1, phase: "connecting" },
  });
  let stateCalls = 0;
  let syncCalls = 0;
  const pendingSyncs: Array<(res: Response) => void> = [];

  const json = (data: unknown) =>
    new Response(JSON.stringify(data), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });

  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const path = new URL(url, "http://localhost").pathname.replace(/^\/api\/xtwork\/channels\//, "");

      if (path === "state") {
        stateCalls += 1;
        if (stateCalls >= 2 && state.companyAuth.phase === "connecting") {
          state = makeBaseState({
            companyAccess: { eligible: true, revision: 1 },
            companyAuth: { revision: 2, phase: "signed-in", member, error: "模型列表同步失败，请稍后重试。" },
          });
        }
        return json(state);
      }

      if (path === "company/sync") {
        syncCalls += 1;
        return new Promise<Response>((resolve) => {
          pendingSyncs.push(resolve);
        });
      }

      return Promise.reject(new Error(`Unexpected request: ${path}`));
    }),
  );

  await page.viewport(1280, 900);
  await using _screen = await render(<XtworkModelChannelsSettings />, {
    router: "/settings/channels",
  });

  await expect.element(page.getByRole("button", { name: "企业微信扫码登录" })).not.toBeInTheDocument();
  await expect.element(page.getByTestId("company-auth-error")).toHaveTextContent("模型列表同步失败，请稍后重试。");
  expect(revealWindow).toHaveBeenCalledTimes(1);
  await expect.element(page.getByTestId("company-auth-notice")).not.toBeInTheDocument();
  await expect.element(page.getByRole("button", { name: "企业微信扫码登录" })).not.toBeInTheDocument();
  await expect.element(page.getByText("已登录")).toBeVisible();

  const syncButton = page.getByRole("button", { name: "同步模型", exact: true });
  await syncButton.click();
  await vi.waitFor(() => {
    expect(syncCalls).toBe(1);
  });
  await expect.element(syncButton).toBeDisabled();
  await expect.element(page.getByTestId("company-auth-error")).not.toBeInTheDocument();
  await expect.element(page.getByTestId("company-auth-notice")).not.toBeInTheDocument();

  state = syncedState;
  pendingSyncs[0]?.(json({ state, models: teamChannel.models }));
  await expect.element(page.getByTestId("company-auth-error")).not.toBeInTheDocument();
  await expect.element(page.getByTestId("company-auth-notice")).toHaveTextContent("已同步 1 个公司团队模型。");
  await expect.element(page.getByTestId("company-team-channel-card")).toBeVisible();

  await syncButton.click();
  await vi.waitFor(() => {
    expect(syncCalls).toBe(2);
  });
  await expect.element(syncButton).toBeDisabled();
  await expect.element(page.getByTestId("company-auth-notice")).not.toBeInTheDocument();
  await expect.element(page.getByTestId("company-auth-error")).not.toBeInTheDocument();
  await expect.element(page.getByTestId("company-team-channel-card")).toBeVisible();

  state = {
    ...syncedState,
    companyAuth: { revision: 4, phase: "signed-in", member, error: "上游模型服务暂时不可用。" },
  };
  pendingSyncs[1]?.(json({ state, models: [] }));
  await expect.element(page.getByTestId("company-auth-notice")).not.toBeInTheDocument();
  await expect.element(page.getByTestId("company-auth-error")).toHaveTextContent("上游模型服务暂时不可用。");
  await expect.element(page.getByTestId("company-team-channel-card")).toBeVisible();
});

it("hides company team channel and WeCom QR login for ordinary users and on load failure", async () => {
  stubDesktopBridge();
  const requestedPaths: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const path = new URL(url, "http://localhost").pathname.replace(/^\/api\/xtwork\/channels\//, "");
      requestedPaths.push(path);
      return new Response(
        JSON.stringify(
          makeBaseState({
            companyAccess: { eligible: false, revision: 0 },
            catalog: SAMPLE_CATALOG.filter((spec) => spec.category !== "company"),
          }),
        ),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }),
  );

  await page.viewport(1280, 900);
  await using _screen = await render(<XtworkModelChannelsSettings />, {
    router: "/settings/channels",
  });

  await expect.element(page.getByTestId("zero-channel-onboarding-card")).toBeVisible();
  await expect.element(page.getByText("个人模型渠道（19 类供应商与订阅登录）")).toBeVisible();
  await expect.element(page.getByText("公司团队渠道")).not.toBeInTheDocument();
  await expect.element(page.getByText("小瞳 Work 团队账号")).not.toBeInTheDocument();
  await expect.element(page.getByRole("button", { name: "企业微信扫码登录" })).not.toBeInTheDocument();
  expect(document.body.textContent ?? "").not.toMatch(/公司团队|企业微信|小瞳 Work 团队账号/);
  expect(requestedPaths.some((path) => path.startsWith("company/"))).toBe(false);
});

it("refreshes authoritative state with retryable logout on revoke write failure and reports 401/403 sync failure instead of success", async () => {
  stubDesktopBridge();
  const member = { subject: "u-err", name: "测试成员", userId: 7, username: "testmember" };
  const teamChannel: RedactedChannelView = {
    id: "xiaotong-work-team",
    name: "小瞳 Work 团队模型",
    provider: "company-team",
    baseUrl: "https://llm-api.sci-it.com/v1",
    enabled: true,
    mixEnabled: true,
    models: [{ id: "deepseek-flash", name: "DeepSeek Flash", enabled: true }],
    hasCredentials: true,
    isTeamChannel: true,
    immutableFields: ["provider", "baseUrl", "apiKey"],
    createdAt: 1,
    updatedAt: 1,
  };
  let currentState = makeBaseState({
    companyAccess: { eligible: true, revision: 1 },
    companyAuth: { revision: 2, phase: "signed-in", member },
    channels: [teamChannel],
    defaultModelSlug: "xiaotong-work-team/deepseek-flash",
    enabledModelCount: 1,
    zeroChannelState: false,
  });
  let logoutAttempts = 0;
  const logoutBodies: Array<Record<string, unknown>> = [];
  let simulateConcurrentSignInOnReturn = false;
  const toastAddSpy = vi.spyOn(toastManager, "add");

  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const path = new URL(url, "http://localhost").pathname.replace(/^\/api\/xtwork\/channels\//, "");
      if (path === "state") {
        return new Response(JSON.stringify(currentState), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (path === "company/logout" && init?.method === "POST") {
        logoutAttempts += 1;
        const body = typeof init.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : {};
        logoutBodies.push(body);
        if (simulateConcurrentSignInOnReturn && body.onlyWhenSignedOut === true) {
          simulateConcurrentSignInOnReturn = false;
          currentState = makeBaseState({
            companyAccess: { eligible: true, revision: 2 },
            companyAuth: { revision: 6, phase: "signed-in", member },
            channels: [teamChannel],
            defaultModelSlug: "xiaotong-work-team/deepseek-flash",
            enabledModelCount: 1,
            zeroChannelState: false,
          });
          return new Response(
            JSON.stringify({
              error: "当前公司账号状态已变化，请确认后再退出登录。",
              code: "COMPANY_AUTH_STATE_CHANGED",
              state: currentState,
            }),
            { status: 409, headers: { "Content-Type": "application/json" } },
          );
        }
        if (logoutAttempts === 1) {
          currentState = makeBaseState({
            companyAccess: { eligible: true, revision: 1 },
            companyAuth: {
              revision: 3,
              phase: "signed-out",
              error: "已清除本机凭据，但未能保存退出状态，请重试退出。",
            },
            channels: [],
            defaultModelSlug: null,
            enabledModelCount: 0,
            zeroChannelState: true,
          });
          return new Response(
            JSON.stringify({
              error: "已清除本机凭据，但未能保存退出状态，请重试退出。",
              code: "COMPANY_ACCESS_REVOKE_FAILED",
              state: currentState,
            }),
            { status: 500, headers: { "Content-Type": "application/json" } },
          );
        }
        currentState = makeBaseState({
          companyAccess: { eligible: false, revision: 2 },
          companyAuth: { revision: 4, phase: "signed-out" },
          catalog: SAMPLE_CATALOG.filter((spec) => spec.category !== "company"),
          channels: [],
          defaultModelSlug: null,
          enabledModelCount: 0,
          zeroChannelState: true,
        });
        return new Response(JSON.stringify({ loggedOut: true, state: currentState }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (path === "company/sync" && init?.method === "POST") {
        currentState = makeBaseState({
          companyAccess: { eligible: false, revision: 3 },
          companyAuth: { revision: 5, phase: "signed-out" },
          catalog: SAMPLE_CATALOG.filter((spec) => spec.category !== "company"),
          channels: [],
          defaultModelSlug: null,
          enabledModelCount: 0,
          zeroChannelState: true,
        });
        return new Response(
          JSON.stringify({
            ok: false,
            syncError: "公司登录已失效，请重新扫码登录。",
            models: [],
            state: currentState,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(JSON.stringify(currentState), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }),
  );

  await page.viewport(1280, 900);
  {
    await using _screen = await render(
      <ToastProvider>
        <XtworkModelChannelsSettings />
      </ToastProvider>,
      { router: "/settings/channels" },
    );

    await expect.element(page.getByTestId("company-team-channel-card")).toBeVisible();
    expect(page.getByTestId("company-return-badge-btn").query()).toBeNull();
    await page.getByRole("button", { name: "退出登录" }).click();
    await page.getByRole("button", { name: "确认退出登录" }).click();

    await expect.element(page.getByTestId("company-auth-error")).toHaveTextContent(
      "已清除本机凭据，但未能保存退出状态，请重试退出。",
    );
    await expect.element(page.getByTestId("company-team-channel-card")).not.toBeInTheDocument();
    const returnBadgeBtn = page.getByTestId("company-return-badge-btn");
    await expect.element(returnBadgeBtn).toBeVisible();
    await expect.element(returnBadgeBtn).toHaveTextContent("交还工牌");
    expect(returnBadgeBtn.element().querySelector("svg")).toBeNull();
    expect(page.getByRole("button", { name: "重试退出" }).query()).toBeNull();

    await returnBadgeBtn.click();
    await expect.element(page.getByText("公司团队渠道")).not.toBeInTheDocument();
    await expect.element(page.getByText("已交还工牌")).toBeVisible();
    expect(toastAddSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "已交还工牌",
        description: "已收起公司渠道入口。",
      }),
    );
    expect(
      toastAddSpy.mock.calls.some(([opts]) => String(opts?.title ?? "").includes("已退出登录")),
    ).toBe(false);
    expect(logoutAttempts).toBe(2);
    expect(logoutBodies).toEqual([{}, { onlyWhenSignedOut: true }]);
  }

  currentState = makeBaseState({
    companyAccess: { eligible: true, revision: 2 },
    companyAuth: { revision: 5, phase: "signed-out" },
    channels: [],
    defaultModelSlug: null,
    enabledModelCount: 0,
    zeroChannelState: true,
  });
  simulateConcurrentSignInOnReturn = true;
  {
    await using _screen = await render(
      <ToastProvider>
        <XtworkModelChannelsSettings />
      </ToastProvider>,
      { router: "/settings/channels" },
    );

    await expect.element(page.getByTestId("company-return-badge-btn")).toBeVisible();
    await page.getByTestId("company-return-badge-btn").click();
    await expect.element(page.getByTestId("company-auth-error")).toHaveTextContent(
      "当前公司账号状态已变化，请确认后再退出登录。",
    );
    await expect.element(page.getByTestId("company-team-channel-card")).toBeVisible();
    expect(page.getByTestId("company-return-badge-btn").query()).toBeNull();
  }

  currentState = makeBaseState({
    companyAccess: { eligible: true, revision: 2 },
    companyAuth: { revision: 4, phase: "signed-in", member },
    channels: [teamChannel],
    defaultModelSlug: "xiaotong-work-team/deepseek-flash",
    enabledModelCount: 1,
    zeroChannelState: false,
  });
  {
    await using _screen = await render(
      <ToastProvider>
        <XtworkModelChannelsSettings />
      </ToastProvider>,
      { router: "/settings/channels" },
    );

    await expect.element(page.getByTestId("company-team-channel-card")).toBeVisible();
    await page.getByRole("button", { name: "同步模型" }).click();
    await expect.element(page.getByText("公司团队渠道")).not.toBeInTheDocument();
    await expect.element(page.getByText("公司登录已失效，请重新扫码登录。")).toBeVisible();
    expect(document.body.textContent ?? "").not.toContain("已同步");
  }

  const clientOutcome = await syncCompanyModelsFromClient();
  expect(clientOutcome.ok).toBe(false);
  expect(clientOutcome.error).toBe("公司登录已失效，请重新扫码登录。");
});

it("keeps settings form open and locked during slow unmodified save, recovers on error, closes on success, and opens populated create dialog afterward", async () => {
  stubDesktopBridge();
  const existingChannel: RedactedChannelView = {
    id: "ch-existing",
    name: "已有 DeepSeek",
    provider: "deepseek",
    baseUrl: "https://api.deepseek.com/v1",
    enabled: true,
    mixEnabled: false,
    models: [{ id: "deepseek-chat", name: "DeepSeek Chat", enabled: true }],
    hasCredentials: true,
    isTeamChannel: false,
    immutableFields: [],
    createdAt: 1,
    updatedAt: 1,
  };
  let currentState = makeBaseState({
    channels: [existingChannel],
    defaultModelSlug: "ch-existing/deepseek-chat",
    enabledModelCount: 1,
    zeroChannelState: false,
  });
  let updateCalls = 0;
  let resolveSlowUpdate: (() => void) | null = null;

  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const path = new URL(url, "http://localhost").pathname.replace(/^\/api\/xtwork\/channels\//, "");
      if (path === "state") {
        return new Response(JSON.stringify(currentState), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (path === "update" && init?.method === "POST") {
        updateCalls += 1;
        const attempt = updateCalls;
        const body = typeof init.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : {};
        return await new Promise<Response>((resolve) => {
          resolveSlowUpdate = () => {
            if (attempt === 1) {
              resolve(
                new Response(JSON.stringify({ error: "保存失败，请重试" }), {
                  status: 500,
                  headers: { "Content-Type": "application/json" },
                }),
              );
              return;
            }
            const updated: RedactedChannelView = {
              ...existingChannel,
              name: String(body.name || existingChannel.name),
              updatedAt: 2,
            };
            currentState = makeBaseState({
              channels: [updated],
              defaultModelSlug: "ch-existing/deepseek-chat",
              enabledModelCount: 1,
              zeroChannelState: false,
            });
            resolve(
              new Response(JSON.stringify({ channel: updated, state: currentState }), {
                status: 200,
                headers: { "Content-Type": "application/json" },
              }),
            );
          };
        });
      }
      return new Response(JSON.stringify({}), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }),
  );

  await using _screen = await render(
    <ToastProvider>
      <XtworkModelChannelsSettings />
    </ToastProvider>,
    { router: "/settings/channels" },
  );

  await expect.element(page.getByTestId("channel-card-ch-existing")).toBeVisible();
  await page.getByRole("button", { name: "编辑渠道 已有 DeepSeek" }).click();
  await expect.element(page.getByLabelText("渠道名称")).toHaveValue("已有 DeepSeek");

  await page.getByRole("button", { name: "保存渠道" }).click();
  await expect.poll(() => updateCalls).toBe(1);
  await expect.element(page.getByRole("button", { name: "保存中..." })).toBeDisabled();
  await expect.element(page.getByRole("button", { name: "取消" })).toBeDisabled();
  await expect.element(page.getByLabelText("渠道名称")).toBeDisabled();

  await userEvent.keyboard("{Escape}");
  await expect.element(page.getByLabelText("渠道名称")).toBeVisible();

  resolveSlowUpdate!();
  await expect.element(page.getByText("保存失败，请重试")).toBeVisible();
  await expect.element(page.getByLabelText("渠道名称")).toBeEnabled();
  await expect.element(page.getByRole("button", { name: "取消" })).toBeEnabled();

  await page.getByLabelText("渠道名称").fill("更新后 DeepSeek");
  await page.getByRole("button", { name: "保存渠道" }).click();
  await expect.poll(() => updateCalls).toBe(2);
  resolveSlowUpdate!();
  await expect.element(page.getByText("更新后 DeepSeek")).toBeVisible();
  await expect.element(page.getByLabelText("API Key")).not.toBeInTheDocument();

  await page.getByRole("button", { name: "添加 API 渠道" }).click();
  await expect.element(page.getByRole("combobox", { name: "供应商类型" })).toBeVisible();
  await expect.element(page.getByLabelText("API Key")).toBeVisible();
});
