import "~/index.css";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  resolveDefaultRuntimeModeForAgent,
  type ServerProvider,
} from "@t3tools/contracts";
import { render } from "../../../test/render";
import { useComposerDraftStore } from "../../composerDraftStore";
import { ChiefNavigatorOnboardingGate } from "../leader/ChiefNavigatorOnboardingGate";
import { resetLeaderDirectorySnapshotForTests } from "../leader/leaderDirectoryStore";
import { ToastProvider } from "../ui/toast";
import { resetModelChannelsStoreForTests } from "../xtwork/modelChannelsStore";
import {
  clearOnboardingHandoffSend,
  peekOnboardingHandoffSend,
  resetXtworkOnboardingUiForTests,
} from "./xtworkOnboardingStore";

const testEnv = vi.hoisted(() => ({
  primaryEnvironmentId: "local" as EnvironmentId,
  providers: [] as ReadonlyArray<ServerProvider>,
}));

vi.mock("../../environments/primary/desktopAuth", () => ({
  readDesktopPrimaryBearerToken: async () => "test-desktop-bearer",
  refreshDesktopPrimaryBearerToken: async () => "test-desktop-bearer",
}));

vi.mock("../../state/environments", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../state/environments")>();
  return {
    ...actual,
    usePrimaryEnvironmentId: () => testEnv.primaryEnvironmentId,
    readPrimaryEnvironmentId: () => testEnv.primaryEnvironmentId,
    useEnvironmentProviders: () => new Map([[testEnv.primaryEnvironmentId, testEnv.providers]]),
  };
});

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
  delete (window as unknown as { desktopBridge?: unknown }).desktopBridge;
  resetLeaderDirectorySnapshotForTests();
  resetModelChannelsStoreForTests();
  resetXtworkOnboardingUiForTests();
  clearOnboardingHandoffSend();
  useComposerDraftStore.setState({
    draftsByThreadKey: {},
    draftThreadsByThreadKey: {},
  });
});

it("forwards Codex modelSelection on first-time onboarding direct send so primary leader resolves auto instead of approval-required or full-access", async () => {
  (window as unknown as { desktopBridge?: unknown }).desktopBridge = {
    xtwork: {},
  };
  await page.viewport(1280, 900);

  const codexProvider = {
    instanceId: ProviderInstanceId.make("codex"),
    driver: ProviderDriverKind.make("codex"),
    provider: ProviderDriverKind.make("codex"),
    displayName: "Codex",
    enabled: true,
    installed: true,
    availability: "available",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: new Date().toISOString(),
    models: [
      {
        slug: "gpt-test",
        name: "GPT Test",
        isDefault: true,
        isCustom: false,
        capabilities: null,
      },
    ],
    slashCommands: [],
    skills: [],
  } as unknown as ServerProvider;

  const piZeroProvider = {
    instanceId: ProviderInstanceId.make("xtworkPi"),
    driver: ProviderDriverKind.make("pi"),
    provider: ProviderDriverKind.make("pi"),
    displayName: "小瞳",
    enabled: true,
    installed: true,
    availability: "available",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: new Date().toISOString(),
    supportedRuntimeModes: ["approval-required", "auto-accept-edits", "full-access"],
    models: [
      {
        slug: "default",
        name: "Default",
        isCustom: false,
        capabilities: null,
      },
    ],
    slashCommands: [],
    skills: [],
  } as unknown as ServerProvider;

  testEnv.providers = [piZeroProvider, codexProvider];

  const createdBodies: Record<string, unknown>[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/api/xtwork/channels/state")) {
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
            pinnedThreadId: "xtwork-leader-codex-first",
            defaultProjectId: null,
            awarenessScope: { kind: "all_local", projectIds: [] },
            ownerDmDesktopGrants: [],
            createdAt: 1,
            updatedAt: 1,
          },
          threadId: "xtwork-leader-codex-first",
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
  const input = page.getByTestId("onboarding-composer-input");
  await userEvent.fill(input, "hello codex first turn");
  const sendBtn = page.getByTestId("onboarding-send-btn");
  await expect.element(sendBtn).toBeEnabled();
  await userEvent.click(sendBtn);

  await expect.poll(() => completedThreadId).toBe("xtwork-leader-codex-first");
  expect(createdBodies).toHaveLength(1);
  expect(createdBodies[0]?.modelSelection).toEqual({
    instanceId: "codex",
    model: "gpt-test",
  });
  const handoff = peekOnboardingHandoffSend();
  expect(handoff?.expectedModelSelection).toEqual({
    instanceId: "codex",
    model: "gpt-test",
  });
  expect(
    resolveDefaultRuntimeModeForAgent({
      configuredDefault: DEFAULT_SERVER_SETTINGS.defaultRuntimeMode,
      instanceId: codexProvider.instanceId,
      driver: codexProvider.driver,
      supportedRuntimeModes: codexProvider.supportedRuntimeModes,
    }),
  ).toBe("auto");
});
