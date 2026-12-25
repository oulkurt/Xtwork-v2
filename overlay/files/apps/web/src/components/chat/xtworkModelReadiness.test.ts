import { describe, expect, it } from "vite-plus/test";
import { ProviderDriverKind, ProviderInstanceId, type ServerProvider } from "@t3tools/contracts";
import type { ProviderInstanceEntry } from "../../providerInstances";
import type { ModelChannelsStateView } from "../settings/XtworkModelChannelsSettings";
import {
  resetModelChannelsStoreForTests,
  setModelChannelsStoreForTests,
} from "../xtwork/modelChannelsStore";
import {
  resolveOnboardingModelOptions,
  resolveOnboardingModelSelection,
} from "../onboarding/xtworkOnboardingContent";
import { isAllowedOnboardingHandoffModelSelection } from "../onboarding/xtworkOnboardingStore";
import { resolveMultipleModelTargets } from "./chatViewSend";
import { getLegacyBoundaryBlockReason } from "./XtworkLegacyContinuationBar";
import {
  evaluateModelReadiness,
  formatSelectedModelSourceLabel,
  isLocalOnlyComposerCommand,
  isPersonalMixModelAvailable,
} from "./xtworkModelReadiness";

function makeModel(
  slug: string,
  name: string,
  subProvider?: string,
): ServerProvider["models"][number] {
  return {
    slug,
    name,
    isCustom: false,
    capabilities: null,
    ...(subProvider ? { subProvider } : {}),
  };
}

function makeProviderEntry(overrides: {
  instanceId?: string;
  driverKind?: ProviderDriverKind;
  isBuiltInAssistant?: boolean;
  probePending?: boolean;
  status?: ServerProvider["status"];
  authStatus?: ServerProvider["auth"]["status"];
  authType?: string;
  models?: ServerProvider["models"];
  enabled?: boolean;
  isAvailable?: boolean;
  installed?: boolean;
  version?: string | null;
  message?: string;
} = {}): ProviderInstanceEntry {
  const instanceId = ProviderInstanceId.make(overrides.instanceId ?? "xtworkPi");
  const driverKind = overrides.driverKind ?? ProviderDriverKind.make("pi");
  const isBuiltInAssistant =
    overrides.isBuiltInAssistant ?? (instanceId === "xtworkPi" && driverKind === "pi");
  const models = overrides.models ?? [];
  const snapshot: ServerProvider = {
    instanceId,
    driver: driverKind,
    ...(isBuiltInAssistant ? { isBuiltInAssistant: true } : {}),
    ...(overrides.probePending ? { probePending: true } : {}),
    displayName: instanceId === "xtworkPi" ? "小瞳 Agent" : "Codex",
    enabled: overrides.enabled ?? true,
    installed: overrides.installed ?? true,
    version: overrides.version !== undefined ? overrides.version : "1.0.0",
    status: overrides.status ?? "ready",
    auth: {
      status: overrides.authStatus ?? "authenticated",
      ...(overrides.authType ? { type: overrides.authType } : {}),
    },
    checkedAt: "2026-01-01T00:00:00.000Z",
    models,
    slashCommands: [],
    skills: [],
    ...(overrides.message ? { message: overrides.message } : {}),
  };
  return {
    instanceId,
    driverKind,
    displayName: snapshot.displayName ?? "小瞳 Agent",
    enabled: snapshot.enabled,
    installed: snapshot.installed,
    status: snapshot.status,
    isDefault: true,
    isAvailable: overrides.isAvailable ?? true,
    snapshot,
    models,
  };
}

function makeChannelsState(overrides: Partial<ModelChannelsStateView> = {}): ModelChannelsStateView {
  return {
    catalogVersion: "test",
    catalog: [],
    channels: [],
    companyAuth: { phase: "signed-out", revision: 1 },
    oauthSessions: [],
    defaultModelSlug: null,
    enabledModelCount: 0,
    zeroChannelState: true,
    ...overrides,
  };
}

describe("evaluateModelReadiness", () => {
  it("blocks zero-channel xtworkPi even when defaultModelSlug is non-empty", () => {
    const entry = makeProviderEntry({
      status: "warning",
      authStatus: "unauthenticated",
      models: [makeModel("default", "小瞳 默认")],
    });
    const channels = makeChannelsState({
      defaultModelSlug: "personal-a/gpt-4o",
      enabledModelCount: 0,
      zeroChannelState: true,
    });
    const result = evaluateModelReadiness({
      selectedProviderEntry: entry,
      selectedModel: "default",
      providerCatalogKnown: true,
      channelsState: channels,
      channelsLoaded: true,
      isPrimaryDesktop: true,
    });
    expect(result.ready).toBe(false);
    expect(result.kind).toBe("no-channel");
  });

  it("distinguishes signed-in-no-model and company-sync-failed states when eligible and stays neutral otherwise", () => {
    const entry = makeProviderEntry({
      status: "warning",
      authStatus: "unauthenticated",
      models: [makeModel("default", "小瞳 默认")],
    });
    const signedNoModel = evaluateModelReadiness({
      selectedProviderEntry: entry,
      selectedModel: "default",
      providerCatalogKnown: true,
      channelsState: makeChannelsState({
        companyAccess: { eligible: true, revision: 1 },
        companyAuth: {
          phase: "signed-in",
          revision: 2,
          member: { subject: "u1", userId: 1, name: "Mizu", username: "mizu" },
        },
      }),
      channelsLoaded: true,
      isPrimaryDesktop: true,
    });
    expect(signedNoModel.ready).toBe(false);
    expect(signedNoModel.kind).toBe("signed-in-no-model");

    const syncFailed = evaluateModelReadiness({
      selectedProviderEntry: entry,
      selectedModel: "default",
      providerCatalogKnown: true,
      channelsState: makeChannelsState({
        companyAccess: { eligible: true, revision: 1 },
        companyAuth: {
          phase: "signed-in",
          revision: 3,
          member: { subject: "u1", userId: 1, name: "Mizu", username: "mizu" },
          error: "503 upstream unavailable",
        },
      }),
      channelsLoaded: true,
      isPrimaryDesktop: true,
    });
    expect(syncFailed.ready).toBe(false);
    expect(syncFailed.kind).toBe("company-sync-failed");
    expect(syncFailed.detailMessage).toContain("503");

    const ineligibleNoChannel = evaluateModelReadiness({
      selectedProviderEntry: entry,
      selectedModel: "default",
      providerCatalogKnown: true,
      channelsState: makeChannelsState({
        companyAccess: { eligible: false, revision: 0 },
      }),
      channelsLoaded: true,
      isPrimaryDesktop: true,
    });
    expect(ineligibleNoChannel.ready).toBe(false);
    expect(ineligibleNoChannel.kind).toBe("no-channel");
    expect(ineligibleNoChannel.action).toBe("channels");
    expect(ineligibleNoChannel.shortReason).not.toMatch(/企业微信|工牌|公司/);

    const staleCompanySelection = evaluateModelReadiness({
      selectedProviderEntry: makeProviderEntry({
        status: "ready",
        models: [
          makeModel("default", "小瞳 默认"),
          makeModel("personal-b/deepseek-r1", "DeepSeek R1", "personal-b"),
        ],
      }),
      selectedModel: "xiaotong-work-team/deepseek-flash",
      providerCatalogKnown: true,
      channelsState: makeChannelsState({
        companyAccess: { eligible: false, revision: 2 },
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
        defaultModelSlug: "personal-b/deepseek-r1",
        enabledModelCount: 1,
        zeroChannelState: false,
      }),
      channelsLoaded: true,
      isPrimaryDesktop: true,
    });
    expect(staleCompanySelection.ready).toBe(false);
    expect(staleCompanySelection.kind).toBe("selected-model-unavailable");
    expect(staleCompanySelection.action).toBe("pick-model");
    expect(staleCompanySelection.shortReason).not.toMatch(/企业微信|工牌|公司/);
    expect(staleCompanySelection.activeSourceLabel).not.toMatch(/公司模型/);
  });

  it("blocks a deleted personal model even when another personal or company model is available", () => {
    const entry = makeProviderEntry({
      status: "ready",
      models: [
        makeModel("default", "小瞳 默认"),
        makeModel("personal-b/deepseek-r1", "DeepSeek R1", "personal-b"),
        makeModel("xiaotong-work-team/mix", "混合（自动选择）", "xiaotong-work-team"),
      ],
    });
    const channels = makeChannelsState({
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
      defaultModelSlug: "personal-b/deepseek-r1",
      enabledModelCount: 1,
      zeroChannelState: false,
    });

    const staleCatalogResult = evaluateModelReadiness({
      selectedProviderEntry: entry,
      selectedModel: "personal-a/gpt-4o",
      providerCatalogKnown: true,
      channelsState: channels,
      channelsLoaded: true,
      isPrimaryDesktop: true,
    });
    expect(staleCatalogResult.ready).toBe(false);
    expect(staleCatalogResult.kind).toBe("selected-model-unavailable");
    expect(staleCatalogResult.action).toBe("pick-model");

    const entryWithStaleSnapshot = makeProviderEntry({
      status: "ready",
      models: [
        makeModel("default", "小瞳 默认"),
        makeModel("personal-a/gpt-4o", "GPT-4o", "personal-a"),
        makeModel("personal-b/deepseek-r1", "DeepSeek R1", "personal-b"),
      ],
    });
    const deletedInChannelsResult = evaluateModelReadiness({
      selectedProviderEntry: entryWithStaleSnapshot,
      selectedModel: "personal-a/gpt-4o",
      providerCatalogKnown: true,
      channelsState: channels,
      channelsLoaded: true,
      isPrimaryDesktop: true,
    });
    expect(deletedInChannelsResult.ready).toBe(false);
    expect(deletedInChannelsResult.kind).toBe("selected-model-unavailable");

    const switchedToValidPersonal = evaluateModelReadiness({
      selectedProviderEntry: entry,
      selectedModel: "personal-b/deepseek-r1",
      providerCatalogKnown: true,
      channelsState: channels,
      channelsLoaded: true,
      isPrimaryDesktop: true,
    });
    expect(switchedToValidPersonal.ready).toBe(true);
    expect(switchedToValidPersonal.kind).toBe("ready");
    expect(switchedToValidPersonal.activeSourceLabel).toBe("个人 DeepSeek · DeepSeek R1");
  });

  it("allows valid dev fallback xtwork/standard and ready external providers without false blocks", () => {
    const devFallbackEntry = makeProviderEntry({
      status: "ready",
      models: [
        makeModel("default", "小瞳 默认"),
        makeModel("xtwork/standard", "标准", "xtwork"),
      ],
    });
    const realDevFallbackChannels = makeChannelsState({
      defaultModelSlug: "xtwork/standard",
      enabledModelCount: 0,
      zeroChannelState: false,
      channels: [],
      companyAuth: { phase: "signed-out", revision: 1 },
    });
    const devResult = evaluateModelReadiness({
      selectedProviderEntry: devFallbackEntry,
      selectedModel: "xtwork/standard",
      providerCatalogKnown: true,
      channelsState: realDevFallbackChannels,
      channelsLoaded: true,
      isPrimaryDesktop: true,
    });
    expect(devResult.ready).toBe(true);
    expect(devResult.activeSourceLabel).toBe("小瞳 · 标准");

    const devDefaultResult = evaluateModelReadiness({
      selectedProviderEntry: devFallbackEntry,
      selectedModel: "default",
      providerCatalogKnown: true,
      channelsState: realDevFallbackChannels,
      channelsLoaded: true,
      isPrimaryDesktop: true,
    });
    expect(devDefaultResult.ready).toBe(false);
    expect(devDefaultResult.kind).toBe("model-unselected");
    expect(devDefaultResult.action).toBe("pick-model");

    const supersededByPersonalChannels = makeChannelsState({
      defaultModelSlug: "personal-b/deepseek-r1",
      enabledModelCount: 1,
      zeroChannelState: false,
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
    });
    const staleStandardBlocked = evaluateModelReadiness({
      selectedProviderEntry: devFallbackEntry,
      selectedModel: "xtwork/standard",
      providerCatalogKnown: true,
      channelsState: supersededByPersonalChannels,
      channelsLoaded: true,
      isPrimaryDesktop: true,
    });
    expect(staleStandardBlocked.ready).toBe(false);
    expect(staleStandardBlocked.kind).toBe("selected-model-unavailable");

    const staleStandardWithoutFallbackDefault = evaluateModelReadiness({
      selectedProviderEntry: devFallbackEntry,
      selectedModel: "xtwork/standard",
      providerCatalogKnown: true,
      channelsState: makeChannelsState({
        defaultModelSlug: null,
        enabledModelCount: 0,
        zeroChannelState: true,
        channels: [],
      }),
      channelsLoaded: true,
      isPrimaryDesktop: true,
    });
    expect(staleStandardWithoutFallbackDefault.ready).toBe(false);
    expect(staleStandardWithoutFallbackDefault.kind).toBe("no-channel");

    const externalReady = makeProviderEntry({
      instanceId: "codex",
      driverKind: ProviderDriverKind.make("codex"),
      status: "ready",
      models: [makeModel("gpt-5.4", "GPT-5.4")],
    });
    expect(
      evaluateModelReadiness({
        selectedProviderEntry: externalReady,
        selectedModel: "gpt-5.4",
        providerCatalogKnown: true,
        channelsState: null,
        isPrimaryDesktop: true,
      }).ready,
    ).toBe(true);

    const externalUnready = makeProviderEntry({
      instanceId: "codex",
      driverKind: ProviderDriverKind.make("codex"),
      status: "warning",
      authStatus: "unauthenticated",
      models: [makeModel("gpt-5.4", "GPT-5.4")],
    });
    expect(
      evaluateModelReadiness({
        selectedProviderEntry: externalUnready,
        selectedModel: "gpt-5.4",
        providerCatalogKnown: true,
        channelsState: null,
        isPrimaryDesktop: true,
      }).ready,
    ).toBe(false);
  });

  it("resolves real default channel name for legacy source label when selectedModel is default", () => {
    const entry = makeProviderEntry({
      status: "ready",
      models: [
        makeModel("default", "小瞳 默认"),
        makeModel("personal-b/deepseek-r1", "DeepSeek R1", "personal-b"),
      ],
    });
    const channels = makeChannelsState({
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
      defaultModelSlug: "personal-b/deepseek-r1",
      enabledModelCount: 1,
      zeroChannelState: false,
    });
    expect(
      formatSelectedModelSourceLabel({
        selectedProviderEntry: entry,
        selectedModel: "default",
        channelsState: channels,
      }),
    ).toBe("个人 DeepSeek · DeepSeek R1");
  });

  it("classifies local-only composer commands and fail-closed legacy boundaries accurately", () => {
    expect(
      isLocalOnlyComposerCommand({
        prompt: "/feedback 需要优化",
        hasNonPromptContent: true,
        isEditingQueuedMessage: false,
        freshSessionAvailable: false,
        isLeaderThread: false,
      }),
    ).toBe(true);
    expect(
      isLocalOnlyComposerCommand({
        prompt: "/clear",
        hasNonPromptContent: false,
        isEditingQueuedMessage: false,
        freshSessionAvailable: true,
        isLeaderThread: false,
      }),
    ).toBe(true);
    expect(
      isLocalOnlyComposerCommand({
        prompt: "记住：我喜欢简洁汇报",
        hasNonPromptContent: false,
        isEditingQueuedMessage: false,
        freshSessionAvailable: false,
        isLeaderThread: true,
      }),
    ).toBe(true);
    expect(
      isLocalOnlyComposerCommand({
        prompt: "记住：我喜欢简洁汇报",
        hasNonPromptContent: false,
        isEditingQueuedMessage: false,
        freshSessionAvailable: false,
        isLeaderThread: false,
      }),
    ).toBe(false);
    expect(
      isLocalOnlyComposerCommand({
        prompt: "@研发主管 帮我查日志",
        hasNonPromptContent: false,
        isEditingQueuedMessage: false,
        freshSessionAvailable: true,
        isLeaderThread: true,
      }),
    ).toBe(false);

    expect(
      getLegacyBoundaryBlockReason({
        enabled: true,
        isPrimaryDesktop: true,
        freshSessionArmed: false,
        policy: { status: "loading" },
      }),
    ).not.toBeNull();
    expect(
      getLegacyBoundaryBlockReason({
        enabled: true,
        isPrimaryDesktop: true,
        freshSessionArmed: false,
        policy: { status: "error" },
      }),
    ).not.toBeNull();
    expect(
      getLegacyBoundaryBlockReason({
        enabled: true,
        isPrimaryDesktop: true,
        freshSessionArmed: false,
        policy: { status: "loaded", scope: "unavailable" },
      }),
    ).not.toBeNull();
    expect(
      getLegacyBoundaryBlockReason({
        enabled: true,
        isPrimaryDesktop: true,
        freshSessionArmed: true,
        policy: { status: "error" },
      }),
    ).toBeNull();
    expect(
      getLegacyBoundaryBlockReason({
        enabled: true,
        isPrimaryDesktop: true,
        freshSessionArmed: false,
        policy: { status: "loaded", scope: "partial" },
      }),
    ).toBeNull();
  });

  it("ignores cached local desktop channels when evaluating a remote environment Pi session", () => {
    const remoteReadyEntry = makeProviderEntry({
      status: "ready",
      models: [
        makeModel("default", "小瞳 默认"),
        makeModel("remote-chan/deepseek-r1", "DeepSeek R1", "remote-chan"),
      ],
    });
    const localEmptyChannels = makeChannelsState({
      enabledModelCount: 0,
      zeroChannelState: true,
      companyAuth: { phase: "signed-out", revision: 1 },
    });

    const remoteReady = evaluateModelReadiness({
      selectedProviderEntry: remoteReadyEntry,
      selectedModel: "remote-chan/deepseek-r1",
      providerCatalogKnown: true,
      channelsState: localEmptyChannels,
      channelsLoaded: true,
      isPrimaryDesktop: false,
      lang: "zh",
    });
    expect(remoteReady.ready).toBe(true);
    expect(remoteReady.kind).toBe("ready");

    const remoteEmptyEntry = makeProviderEntry({
      status: "warning",
      authStatus: "unauthenticated",
      models: [makeModel("default", "小瞳 默认")],
    });
    const remoteBlocked = evaluateModelReadiness({
      selectedProviderEntry: remoteEmptyEntry,
      selectedModel: "default",
      providerCatalogKnown: true,
      channelsState: localEmptyChannels,
      channelsLoaded: true,
      isPrimaryDesktop: false,
      lang: "zh",
    });
    expect(remoteBlocked.ready).toBe(false);
    expect(remoteBlocked.kind).toBe("no-channel");
    expect(remoteBlocked.action).toBe("provider-setup");

    setModelChannelsStoreForTests({
      state: localEmptyChannels,
      loaded: true,
    });
    try {
      const remoteFanout = resolveMultipleModelTargets({
        selections: [
          {
            instanceId: ProviderInstanceId.make("xtworkPi"),
            model: "remote-chan/deepseek-r1",
          },
        ],
        providerInstanceEntries: [remoteReadyEntry],
        messageText: "hello remote",
        isPrimaryDesktop: false,
      });
      expect(remoteFanout).toHaveLength(1);
      expect("error" in remoteFanout[0]!).toBe(false);
    } finally {
      resetModelChannelsStoreForTests();
    }

    const remoteCompanyEntry = makeProviderEntry({
      status: "ready",
      models: [
        makeModel("default", "小瞳 默认"),
        makeModel("xiaotong-work-team/deepseek-flash", "DeepSeek Flash", "xiaotong-work-team"),
      ],
    });
    const remoteCompanyReady = evaluateModelReadiness({
      selectedProviderEntry: remoteCompanyEntry,
      selectedModel: "xiaotong-work-team/deepseek-flash",
      providerCatalogKnown: true,
      channelsState: makeChannelsState({
        companyAccess: { eligible: false, revision: 0 },
        enabledModelCount: 0,
        zeroChannelState: true,
      }),
      channelsLoaded: true,
      isPrimaryDesktop: false,
      lang: "zh",
    });
    expect(remoteCompanyReady.ready).toBe(true);
    expect(remoteCompanyReady.kind).toBe("ready");

    const localEligibleChannels = makeChannelsState({
      companyAccess: { eligible: true, revision: 1 },
      companyAuth: {
        phase: "signed-in",
        revision: 2,
        member: { subject: "u1", userId: 1, name: "Mizu", username: "mizu" },
      },
      channels: [
        {
          id: "xiaotong-work-team",
          name: "公司团队",
          provider: "company-team",
          baseUrl: "https://llm-api.sci-it.com/v1",
          enabled: true,
          hasCredentials: true,
          isTeamChannel: true,
          mixEnabled: true,
          immutableFields: ["provider", "baseUrl", "apiKey"],
          createdAt: 1,
          updatedAt: 1,
          models: [{ id: "deepseek-flash", name: "DeepSeek Flash", enabled: true }],
        },
      ],
      defaultModelSlug: "xiaotong-work-team/deepseek-flash",
      enabledModelCount: 1,
      zeroChannelState: false,
    });

    const remoteWithoutCompanyBlocked = evaluateModelReadiness({
      selectedProviderEntry: remoteReadyEntry,
      selectedModel: "xiaotong-work-team/deepseek-flash",
      providerCatalogKnown: true,
      channelsState: localEligibleChannels,
      channelsLoaded: true,
      isPrimaryDesktop: false,
      lang: "zh",
    });
    expect(remoteWithoutCompanyBlocked.ready).toBe(false);
    expect(remoteWithoutCompanyBlocked.kind).toBe("selected-model-unavailable");
    expect(remoteWithoutCompanyBlocked.action).toBe("pick-model");
    expect(remoteWithoutCompanyBlocked.shortReason).not.toMatch(/企业微信|工牌|公司/);

    const remoteCustomSpoofBlocked = evaluateModelReadiness({
      selectedProviderEntry: makeProviderEntry({
        status: "ready",
        models: [
          makeModel("default", "小瞳 默认"),
          {
            slug: "xiaotong-work-team/deepseek-flash",
            name: "Spoofed",
            isCustom: true,
            capabilities: null,
          },
        ],
      }),
      selectedModel: "xiaotong-work-team/deepseek-flash",
      providerCatalogKnown: true,
      channelsState: localEligibleChannels,
      channelsLoaded: true,
      isPrimaryDesktop: false,
      lang: "zh",
    });
    expect(remoteCustomSpoofBlocked.ready).toBe(false);
    expect(remoteCustomSpoofBlocked.kind).toBe("selected-model-unavailable");
    expect(remoteCustomSpoofBlocked.action).toBe("pick-model");

    const primaryUnknownChannelsBlocked = evaluateModelReadiness({
      selectedProviderEntry: remoteCompanyEntry,
      selectedModel: "xiaotong-work-team/deepseek-flash",
      providerCatalogKnown: true,
      channelsState: null,
      channelsLoaded: false,
      isPrimaryDesktop: true,
      lang: "zh",
    });
    expect(primaryUnknownChannelsBlocked.ready).toBe(false);
    expect(primaryUnknownChannelsBlocked.kind).toBe("selected-model-unavailable");
    expect(primaryUnknownChannelsBlocked.action).toBe("pick-model");
    expect(primaryUnknownChannelsBlocked.shortReason).not.toMatch(/企业微信|工牌|公司/);
  });

  it("distinguishes built-in runtime failure, probe pending, and imported external xtworkPi from built-in unconfigured", () => {
    const builtInUnconfigured = makeProviderEntry({
      status: "warning",
      authStatus: "unknown",
      authType: "builtIn",
      models: [makeModel("default", "小瞳 默认")],
    });
    const unconfiguredResult = evaluateModelReadiness({
      selectedProviderEntry: builtInUnconfigured,
      selectedModel: "default",
      providerCatalogKnown: true,
      channelsState: makeChannelsState({ companyAccess: { eligible: false, revision: 0 } }),
      channelsLoaded: true,
      isPrimaryDesktop: true,
      lang: "zh",
    });
    expect(unconfiguredResult.kind).toBe("no-channel");
    expect(unconfiguredResult.action).toBe("channels");
    expect(unconfiguredResult.shortReason).not.toMatch(/企业微信|团队授权|公司/);

    const builtInProbing = makeProviderEntry({
      status: "warning",
      authStatus: "unknown",
      version: null,
      probePending: true,
      models: [makeModel("default", "小瞳 默认")],
    });
    expect(
      evaluateModelReadiness({
        selectedProviderEntry: builtInProbing,
        selectedModel: "default",
        providerCatalogKnown: true,
        channelsState: null,
        channelsLoaded: false,
        isPrimaryDesktop: true,
        lang: "zh",
      }).kind,
    ).toBe("checking");

    const builtInBroken = makeProviderEntry({
      status: "error",
      authStatus: "unknown",
      models: [makeModel("default", "小瞳 默认")],
    });
    const brokenResult = evaluateModelReadiness({
      selectedProviderEntry: builtInBroken,
      selectedModel: "default",
      providerCatalogKnown: true,
      channelsState: makeChannelsState(),
      channelsLoaded: true,
      isPrimaryDesktop: true,
      lang: "zh",
    });
    expect(brokenResult.kind).toBe("provider-unavailable");
    expect(brokenResult.shortReason).toContain("运行环境");

    const importedExternalPi = makeProviderEntry({
      isBuiltInAssistant: false,
      status: "warning",
      authStatus: "unauthenticated",
      models: [makeModel("default", "小瞳 默认")],
    });
    const externalPiResult = evaluateModelReadiness({
      selectedProviderEntry: importedExternalPi,
      selectedModel: "default",
      providerCatalogKnown: true,
      channelsState: makeChannelsState(),
      channelsLoaded: true,
      isPrimaryDesktop: true,
      lang: "zh",
    });
    expect(externalPiResult.kind).toBe("provider-unavailable");
    expect(externalPiResult.action).toBe("provider-setup");
  });

  it("shows accurate Chinese readiness messages for explicit Claude, Codex, and ACP faults without leaking paths or raw errors", () => {
    const claudeUnauth = makeProviderEntry({
      instanceId: "claudeAgent",
      driverKind: ProviderDriverKind.make("claudeAgent"),
      isBuiltInAssistant: false,
      installed: true,
      status: "error",
      authStatus: "unauthenticated",
      message:
        'Claude Code is not authenticated. Run `claude auth login` with CLAUDE_CONFIG_DIR="/Users/alice/.claude" and try again.',
    });
    const claudeResult = evaluateModelReadiness({
      selectedProviderEntry: claudeUnauth,
      selectedModel: "claude-sonnet-4-5",
      providerCatalogKnown: true,
      channelsState: makeChannelsState(),
      channelsLoaded: true,
      isPrimaryDesktop: true,
      lang: "zh",
    });
    expect(claudeResult.kind).toBe("provider-unavailable");
    expect(claudeResult.action).toBe("provider-setup");
    expect(claudeResult.shortReason).toContain("尚未登录");
    expect(claudeResult.shortReason).not.toMatch(/\/Users|CLAUDE_CONFIG_DIR|claude auth login/);

    const codexProbeFailed = makeProviderEntry({
      instanceId: "codex",
      driverKind: ProviderDriverKind.make("codex"),
      isBuiltInAssistant: false,
      installed: true,
      status: "error",
      authStatus: "unknown",
      message:
        'Codex app-server provider probe failed: ENOENT /Users/alice/.codex/bin with CODEX_HOME="/Users/alice/.codex".',
    });
    const codexResult = evaluateModelReadiness({
      selectedProviderEntry: codexProbeFailed,
      selectedModel: "gpt-5.4",
      providerCatalogKnown: true,
      channelsState: makeChannelsState(),
      channelsLoaded: true,
      isPrimaryDesktop: true,
      lang: "zh",
    });
    expect(codexResult.kind).toBe("provider-unavailable");
    expect(codexResult.shortReason).toContain("状态检测失败");
    expect(codexResult.shortReason).not.toMatch(/\/Users|CODEX_HOME|probe failed|ENOENT/);

    const acpUninstalled = makeProviderEntry({
      instanceId: "xtworkCodebuddyCode",
      driverKind: ProviderDriverKind.make("acpRegistry"),
      isBuiltInAssistant: false,
      installed: false,
      version: "1.0.0",
      status: "warning",
      authStatus: "unknown",
      message: "ACP Registry agent 'codebuddy-code' has not been installed on this environment.",
    });
    const acpResult = evaluateModelReadiness({
      selectedProviderEntry: acpUninstalled,
      selectedModel: "default",
      providerCatalogKnown: true,
      channelsState: makeChannelsState(),
      channelsLoaded: true,
      isPrimaryDesktop: true,
      lang: "zh",
    });
    expect(acpResult.kind).toBe("provider-unavailable");
    expect(acpResult.shortReason).toContain("尚未安装");
    expect(acpResult.shortReason).not.toContain("has not been installed");

    const acpUnconfigured = makeProviderEntry({
      instanceId: "xtworkCodebuddyCode",
      driverKind: ProviderDriverKind.make("acpRegistry"),
      isBuiltInAssistant: false,
      installed: false,
      version: null,
      status: "warning",
      authStatus: "unknown",
    });
    const acpUnconfiguredResult = evaluateModelReadiness({
      selectedProviderEntry: acpUnconfigured,
      selectedModel: "default",
      providerCatalogKnown: true,
      channelsState: makeChannelsState(),
      channelsLoaded: true,
      isPrimaryDesktop: true,
      lang: "zh",
    });
    expect(acpUnconfiguredResult.kind).toBe("provider-unavailable");
    expect(acpUnconfiguredResult.shortReason).toContain("尚未完成");
    expect(acpUnconfiguredResult.shortReason).not.toContain("尚未安装");

    const acpProbeError = makeProviderEntry({
      instanceId: "xtworkCodebuddyCode",
      driverKind: ProviderDriverKind.make("acpRegistry"),
      isBuiltInAssistant: false,
      installed: false,
      version: null,
      status: "error",
      authStatus: "unknown",
    });
    const acpProbeErrorResult = evaluateModelReadiness({
      selectedProviderEntry: acpProbeError,
      selectedModel: "default",
      providerCatalogKnown: true,
      channelsState: makeChannelsState(),
      channelsLoaded: true,
      isPrimaryDesktop: true,
      lang: "zh",
    });
    expect(acpProbeErrorResult.kind).toBe("provider-unavailable");
    expect(acpProbeErrorResult.shortReason).toContain("探测失败或当前不可用");
    expect(acpProbeErrorResult.shortReason).not.toContain("尚未安装");

    const piDiscoveryFailedEmpty = makeProviderEntry({
      instanceId: "xtworkPi",
      driverKind: ProviderDriverKind.make("pi"),
      isBuiltInAssistant: true,
      installed: true,
      version: "1.10.0",
      status: "ready",
      authStatus: "unknown",
      models: [{ slug: "default", name: "小瞳 默认", isCustom: false, capabilities: null }],
    });
    const piDiscoveryEmptyResult = evaluateModelReadiness({
      selectedProviderEntry: piDiscoveryFailedEmpty,
      selectedModel: "default",
      providerCatalogKnown: true,
      channelsState: makeChannelsState(),
      channelsLoaded: true,
      isPrimaryDesktop: true,
      lang: "zh",
    });
    expect(piDiscoveryEmptyResult.ready).toBe(false);
    expect(piDiscoveryEmptyResult.kind).toBe("provider-unavailable");
    expect(piDiscoveryEmptyResult.shortReason).toContain("模型列表检测失败");
    expect(piDiscoveryEmptyResult.shortReason).not.toContain("尚未连接");

    const piDiscoveryFailedCached = makeProviderEntry({
      instanceId: "xtworkPi",
      driverKind: ProviderDriverKind.make("pi"),
      isBuiltInAssistant: true,
      installed: true,
      version: "1.10.0",
      status: "ready",
      authStatus: "unknown",
      models: [
        { slug: "default", name: "小瞳 默认", isCustom: false, capabilities: null },
        { slug: "deepseek/deepseek-chat", name: "DeepSeek", isCustom: false, capabilities: null },
      ],
    });
    const piDiscoveryCachedResult = evaluateModelReadiness({
      selectedProviderEntry: piDiscoveryFailedCached,
      selectedModel: "deepseek/deepseek-chat",
      providerCatalogKnown: true,
      channelsState: makeChannelsState({
        channels: [
          {
            id: "deepseek",
            name: "DeepSeek",
            provider: "deepseek",
            baseUrl: "https://api.deepseek.com",
            enabled: true,
            mixEnabled: false,
            models: [{ id: "deepseek-chat", name: "DeepSeek", enabled: true }],
            hasCredentials: true,
            isTeamChannel: false,
            immutableFields: [],
            createdAt: 1,
            updatedAt: 1,
          },
        ],
        enabledModelCount: 1,
        zeroChannelState: false,
      }),
      channelsLoaded: true,
      isPrimaryDesktop: true,
      lang: "zh",
    });
    expect(piDiscoveryCachedResult.ready).toBe(false);
    expect(piDiscoveryCachedResult.kind).toBe("provider-unavailable");
    expect(piDiscoveryCachedResult.shortReason).toContain("上次缓存结果");

    const removedExplicitResult = evaluateModelReadiness({
      selectedProviderEntry: undefined,
      unavailableProviderInstanceId: "removed-external",
      selectedModel: "gpt-5",
      providerCatalogKnown: true,
      channelsState: makeChannelsState(),
      channelsLoaded: true,
      isPrimaryDesktop: true,
      lang: "zh",
    });
    expect(removedExplicitResult.ready).toBe(false);
    expect(removedExplicitResult.kind).toBe("provider-unavailable");
    expect(removedExplicitResult.action).toBe("pick-model");
    expect(removedExplicitResult.shortReason).toContain("已移除或不可用");

    const projectDisabledClaude = {
      ...makeProviderEntry({
        instanceId: "claudeAgent",
        driverKind: ProviderDriverKind.make("claudeAgent"),
        isBuiltInAssistant: false,
        enabled: true,
        installed: true,
        status: "ready",
        authStatus: "authenticated",
      }),
      enabled: false,
    };
    const projectDisabledResult = evaluateModelReadiness({
      selectedProviderEntry: undefined,
      unavailableProviderEntry: projectDisabledClaude,
      unavailableProviderInstanceId: "claudeAgent",
      selectedModel: "claude-sonnet-4-6",
      providerCatalogKnown: true,
      channelsState: makeChannelsState(),
      channelsLoaded: true,
      isPrimaryDesktop: true,
      lang: "zh",
    });
    expect(projectDisabledResult.ready).toBe(false);
    expect(projectDisabledResult.kind).toBe("provider-unavailable");
    expect(projectDisabledResult.action).toBe("pick-model");
    expect(projectDisabledResult.shortReason).toContain("当前项目已停用");
    expect(projectDisabledResult.shortReason).toContain("重新选择模型");
    expect(projectDisabledResult.shortReason).not.toContain("已登录");
    expect(projectDisabledResult.shortReason).not.toContain("已就绪");

    const globallyDisabledClaude = makeProviderEntry({
      instanceId: "claudeAgent",
      driverKind: ProviderDriverKind.make("claudeAgent"),
      isBuiltInAssistant: false,
      enabled: false,
      installed: true,
      status: "disabled",
      authStatus: "authenticated",
    });
    const globallyDisabledResult = evaluateModelReadiness({
      selectedProviderEntry: undefined,
      unavailableProviderEntry: globallyDisabledClaude,
      unavailableProviderInstanceId: "claudeAgent",
      selectedModel: "claude-sonnet-4-6",
      providerCatalogKnown: true,
      channelsState: makeChannelsState(),
      channelsLoaded: true,
      isPrimaryDesktop: true,
      lang: "zh",
    });
    expect(globallyDisabledResult.ready).toBe(false);
    expect(globallyDisabledResult.kind).toBe("provider-unavailable");
    expect(globallyDisabledResult.action).toBe("provider-setup");
    expect(globallyDisabledResult.shortReason).toContain("已停用");
    expect(globallyDisabledResult.shortReason).not.toContain("当前项目已停用");

    const codexProbing = makeProviderEntry({
      instanceId: "codex",
      driverKind: ProviderDriverKind.make("codex"),
      isBuiltInAssistant: false,
      installed: false,
      version: null,
      probePending: true,
      status: "warning",
      authStatus: "unknown",
    });
    expect(
      evaluateModelReadiness({
        selectedProviderEntry: codexProbing,
        selectedModel: "gpt-5.4",
        providerCatalogKnown: true,
        channelsState: makeChannelsState(),
        channelsLoaded: true,
        isPrimaryDesktop: true,
        lang: "zh",
      }).kind,
    ).toBe("checking");
  });

  it("blocks personal mix without at least two same-protocol permitted enabled models while keeping single real models and company mix intact", () => {
    const copilotCatalog: ModelChannelsStateView["catalog"] = [
      {
        type: "github-copilot",
        labelZh: "GitHub Copilot",
        labelEn: "GitHub Copilot",
        category: "oauth",
        selectable: true,
        api: "openai-completions",
        defaultBaseUrl: "",
        urlMode: "oauth-managed",
        authMode: "oauth",
        requiresCodingPlanUserAgent: false,
        supportsFetchModels: true,
        supportsPlanQuota: true,
        oauthProvider: "github-copilot",
        verificationTier: "verified",
        verificationNote: "",
        presetModels: [
          { id: "claude-sonnet-5", name: "Claude Sonnet 5", enabled: true, api: "anthropic-messages" },
          { id: "claude-opus-5", name: "Claude Opus 5", enabled: true, api: "anthropic-messages" },
          { id: "gpt-6-sol", name: "GPT-6 Sol", enabled: true, api: "openai-responses" },
        ],
      },
    ];
    const otherChannel: ModelChannelsStateView["channels"][number] = {
      id: "personal-b",
      name: "其他个人渠道",
      provider: "deepseek",
      baseUrl: "https://api.deepseek.com/v1",
      enabled: true,
      hasCredentials: true,
      isTeamChannel: false,
      mixEnabled: false,
      immutableFields: [],
      createdAt: 1,
      updatedAt: 1,
      models: [{ id: "deepseek-chat", name: "DeepSeek Chat", enabled: true }],
    };
    const makeMixChannel = (
      models: ModelChannelsStateView["channels"][number]["models"],
      extra?: Partial<ModelChannelsStateView["channels"][number]>,
    ): ModelChannelsStateView["channels"][number] => ({
      id: "personal-a",
      name: "个人 Mix",
      provider: "deepseek",
      baseUrl: "https://api.deepseek.com/v1",
      enabled: true,
      hasCredentials: true,
      isTeamChannel: false,
      mixEnabled: true,
      immutableFields: [],
      createdAt: 1,
      updatedAt: 1,
      models,
      ...extra,
    });

    const staleEntry = makeProviderEntry({
      status: "ready",
      models: [
        makeModel("default", "小瞳 默认"),
        makeModel("personal-a/mix", "混合（自动选择）", "personal-a"),
        makeModel("personal-a/deepseek-chat", "DeepSeek Chat", "personal-a"),
        makeModel("personal-b/deepseek-chat", "DeepSeek Chat", "personal-b"),
      ],
    });

    const zeroRealChannel = makeMixChannel([
      { id: "deepseek-chat", name: "DeepSeek Chat", enabled: false },
      { id: "deepseek-reasoner", name: "DeepSeek Reasoner", enabled: false },
    ]);
    expect(isPersonalMixModelAvailable(zeroRealChannel)).toBe(false);
    expect(
      evaluateModelReadiness({
        selectedProviderEntry: staleEntry,
        selectedModel: "personal-a/mix",
        providerCatalogKnown: true,
        channelsState: makeChannelsState({
          channels: [zeroRealChannel, otherChannel],
          enabledModelCount: 1,
          zeroChannelState: false,
        }),
        channelsLoaded: true,
        isPrimaryDesktop: true,
      }).kind,
    ).toBe("selected-model-unavailable");

    const singleRealChannel = makeMixChannel([
      { id: "deepseek-chat", name: "DeepSeek Chat", enabled: true },
      { id: "deepseek-reasoner", name: "DeepSeek Reasoner", enabled: false },
    ]);
    const singleRealState = makeChannelsState({
      channels: [singleRealChannel, otherChannel],
      enabledModelCount: 2,
      zeroChannelState: false,
    });
    expect(isPersonalMixModelAvailable(singleRealChannel)).toBe(false);
    expect(
      evaluateModelReadiness({
        selectedProviderEntry: staleEntry,
        selectedModel: "personal-a/mix",
        providerCatalogKnown: true,
        channelsState: singleRealState,
        channelsLoaded: true,
        isPrimaryDesktop: true,
      }).kind,
    ).toBe("selected-model-unavailable");
    expect(
      evaluateModelReadiness({
        selectedProviderEntry: staleEntry,
        selectedModel: "personal-a/deepseek-chat",
        providerCatalogKnown: true,
        channelsState: singleRealState,
        channelsLoaded: true,
        isPrimaryDesktop: true,
      }).ready,
    ).toBe(true);

    const mixedProtocolChannel = makeMixChannel(
      [
        { id: "claude-sonnet-5", name: "Claude Sonnet 5", enabled: true },
        { id: "gpt-6-sol", name: "GPT-6 Sol", enabled: true },
      ],
      { provider: "github-copilot" },
    );
    expect(isPersonalMixModelAvailable(mixedProtocolChannel, copilotCatalog)).toBe(false);
    expect(
      evaluateModelReadiness({
        selectedProviderEntry: staleEntry,
        selectedModel: "personal-a/mix",
        providerCatalogKnown: true,
        channelsState: makeChannelsState({
          catalog: copilotCatalog,
          channels: [mixedProtocolChannel, otherChannel],
          enabledModelCount: 3,
          zeroChannelState: false,
        }),
        channelsLoaded: true,
        isPrimaryDesktop: true,
      }).kind,
    ).toBe("selected-model-unavailable");

    const sameProtocolFiltered = makeMixChannel(
      [
        { id: "claude-sonnet-5", name: "Claude Sonnet 5", enabled: true },
        { id: "claude-opus-5", name: "Claude Opus 5", enabled: true },
      ],
      { provider: "github-copilot", availableModelIds: ["claude-sonnet-5"] },
    );
    expect(isPersonalMixModelAvailable(sameProtocolFiltered, copilotCatalog)).toBe(false);

    const sameProtocolValid = makeMixChannel(
      [
        { id: "claude-sonnet-5", name: "Claude Sonnet 5", enabled: true },
        { id: "claude-opus-5", name: "Claude Opus 5", enabled: true },
      ],
      { provider: "github-copilot", availableModelIds: ["claude-sonnet-5", "claude-opus-5"] },
    );
    expect(isPersonalMixModelAvailable(sameProtocolValid, copilotCatalog)).toBe(true);
    expect(
      evaluateModelReadiness({
        selectedProviderEntry: staleEntry,
        selectedModel: "personal-a/mix",
        providerCatalogKnown: true,
        channelsState: makeChannelsState({
          catalog: copilotCatalog,
          channels: [sameProtocolValid, otherChannel],
          enabledModelCount: 3,
          zeroChannelState: false,
        }),
        channelsLoaded: true,
        isPrimaryDesktop: true,
      }).ready,
    ).toBe(true);

    const companyEntry = makeProviderEntry({
      status: "ready",
      models: [
        makeModel("default", "小瞳 默认"),
        makeModel("xiaotong-work-team/mix", "混合（自动选择）", "xiaotong-work-team"),
      ],
    });
    expect(
      evaluateModelReadiness({
        selectedProviderEntry: companyEntry,
        selectedModel: "xiaotong-work-team/mix",
        providerCatalogKnown: true,
        channelsState: makeChannelsState({
          companyAccess: { eligible: true, revision: 1 },
          companyAuth: {
            phase: "signed-in",
            revision: 2,
            member: { subject: "u1", userId: 1, name: "Mizu", username: "mizu" },
          },
          channels: [
            {
              id: "xiaotong-work-team",
              name: "公司团队",
              provider: "company-team",
              baseUrl: "https://llm-api.sci-it.com/v1",
              enabled: true,
              hasCredentials: true,
              isTeamChannel: true,
              mixEnabled: true,
              immutableFields: ["provider", "baseUrl", "apiKey"],
              createdAt: 1,
              updatedAt: 1,
              models: [{ id: "deepseek-flash", name: "DeepSeek Flash", enabled: true }],
            },
          ],
          defaultModelSlug: "xiaotong-work-team/mix",
          enabledModelCount: 1,
          zeroChannelState: false,
        }),
        channelsLoaded: true,
        isPrimaryDesktop: true,
      }).ready,
    ).toBe(true);
  });

  it("blocks empty selectedModel when real models exist, keeps real default-named and custom models ready, and distinguishes empty from discovery error", () => {
    const channels = makeChannelsState({
      channels: [
        {
          id: "acme",
          name: "Acme",
          provider: "openai",
          baseUrl: "https://api.acme.example/v1",
          enabled: true,
          hasCredentials: true,
          isTeamChannel: false,
          mixEnabled: false,
          immutableFields: [],
          createdAt: 1,
          updatedAt: 1,
          models: [{ id: "default", name: "Acme Default", enabled: true }],
        },
      ],
      defaultModelSlug: "acme/default",
      enabledModelCount: 1,
      zeroChannelState: false,
    });
    const realEntry = makeProviderEntry({
      status: "ready",
      authStatus: "authenticated",
      authType: "builtIn",
      models: [
        makeModel("acme/default", "Acme Default", "acme"),
        { slug: "local/custom", name: "Local Custom", isCustom: true, capabilities: null },
      ],
    });

    const unselected = evaluateModelReadiness({
      selectedProviderEntry: realEntry,
      selectedModel: "",
      providerCatalogKnown: true,
      channelsState: channels,
      channelsLoaded: true,
      isPrimaryDesktop: true,
      lang: "zh",
    });
    expect(unselected.ready).toBe(false);
    expect(unselected.kind).toBe("model-unselected");
    expect(unselected.action).toBe("pick-model");

    const bareDefaultBlocked = evaluateModelReadiness({
      selectedProviderEntry: realEntry,
      selectedModel: "default",
      providerCatalogKnown: true,
      channelsState: channels,
      channelsLoaded: true,
      isPrimaryDesktop: true,
      lang: "zh",
    });
    expect(bareDefaultBlocked.ready).toBe(false);
    expect(bareDefaultBlocked.kind).toBe("model-unselected");
    expect(bareDefaultBlocked.action).toBe("pick-model");

    const bareCustomDefaultOnly = evaluateModelReadiness({
      selectedProviderEntry: makeProviderEntry({
        status: "warning",
        authStatus: "unknown",
        authType: "builtIn",
        models: [{ slug: "default", name: "default", isCustom: true, capabilities: null }],
      }),
      selectedModel: "default",
      providerCatalogKnown: true,
      channelsState: makeChannelsState(),
      channelsLoaded: true,
      isPrimaryDesktop: true,
      lang: "zh",
    });
    expect(bareCustomDefaultOnly.ready).toBe(false);
    expect(bareCustomDefaultOnly.kind).toBe("no-channel");

    const externalDefaultEntry = makeProviderEntry({
      instanceId: "xtworkCodebuddyCode",
      driverKind: ProviderDriverKind.make("acpRegistry"),
      isBuiltInAssistant: false,
      status: "ready",
      authStatus: "authenticated",
      models: [makeModel("default", "Agent Default")],
    });
    expect(
      evaluateModelReadiness({
        selectedProviderEntry: externalDefaultEntry,
        selectedModel: "default",
        providerCatalogKnown: true,
        channelsState: channels,
        channelsLoaded: true,
        isPrimaryDesktop: true,
        lang: "zh",
      }).ready,
    ).toBe(true);

    const onboardingExternalDefault = resolveOnboardingModelSelection({
      options: [
        {
          key: "xtworkPi::acme/default",
          instanceId: ProviderInstanceId.make("xtworkPi"),
          model: "acme/default",
          displayLabel: "Acme · Acme Default",
        },
        {
          key: "xtworkCodebuddyCode::default",
          instanceId: ProviderInstanceId.make("xtworkCodebuddyCode"),
          model: "default",
          displayLabel: "Codebuddy · Agent Default",
        },
      ],
      channelsState: channels,
      providerEntries: [realEntry, externalDefaultEntry],
      draftSelection: {
        instanceId: ProviderInstanceId.make("xtworkCodebuddyCode"),
        model: "default",
      },
      isPrimaryDesktop: true,
      isEn: false,
    });
    expect(onboardingExternalDefault.canSend).toBe(true);
    expect(onboardingExternalDefault.selectedModelSelection).toEqual({
      instanceId: ProviderInstanceId.make("xtworkCodebuddyCode"),
      model: "default",
    });

    const onboardingPiDefaultIgnored = resolveOnboardingModelSelection({
      options: [
        {
          key: "xtworkPi::acme/default",
          instanceId: ProviderInstanceId.make("xtworkPi"),
          model: "acme/default",
          displayLabel: "Acme · Acme Default",
        },
      ],
      channelsState: makeChannelsState({
        ...channels,
        defaultModelSlug: null,
      }),
      providerEntries: [realEntry],
      draftSelection: {
        instanceId: ProviderInstanceId.make("xtworkPi"),
        model: "default",
      },
      isPrimaryDesktop: true,
      isEn: false,
    });
    expect(onboardingPiDefaultIgnored.selectedModelSelection).toEqual({
      instanceId: ProviderInstanceId.make("xtworkPi"),
      model: "acme/default",
    });

    const onboardingPiDefaultWithContentBlocked = resolveOnboardingModelSelection({
      options: [
        {
          key: "xtworkPi::acme/default",
          instanceId: ProviderInstanceId.make("xtworkPi"),
          model: "acme/default",
          displayLabel: "Acme · Acme Default",
        },
      ],
      channelsState: channels,
      providerEntries: [realEntry],
      draftSelection: {
        instanceId: ProviderInstanceId.make("xtworkPi"),
        model: "default",
      },
      draftHasContent: true,
      isPrimaryDesktop: true,
      isEn: false,
    });
    expect(onboardingPiDefaultWithContentBlocked.canSend).toBe(false);
    expect(onboardingPiDefaultWithContentBlocked.selectedModelSelection).toBeNull();
    expect(onboardingPiDefaultWithContentBlocked.selectedModelUnavailable).toBe(true);

    expect(
      isAllowedOnboardingHandoffModelSelection(
        { instanceId: ProviderInstanceId.make("xtworkCodebuddyCode"), model: "default" },
        externalDefaultEntry,
      ),
    ).toBe(true);
    expect(
      isAllowedOnboardingHandoffModelSelection(
        { instanceId: ProviderInstanceId.make("xtworkCodebuddyCode"), model: "default" },
        null,
      ),
    ).toBe(false);
    expect(
      isAllowedOnboardingHandoffModelSelection(
        { instanceId: ProviderInstanceId.make("xtworkPi"), model: "default" },
        realEntry,
      ),
    ).toBe(false);
    expect(
      isAllowedOnboardingHandoffModelSelection(
        { instanceId: ProviderInstanceId.make("xtworkPi"), model: "acme/default" },
        realEntry,
      ),
    ).toBe(true);

    const externalPiEntry: ProviderInstanceEntry = {
      ...realEntry,
      instanceId: ProviderInstanceId.make("external_pi"),
      displayName: "External Pi",
      snapshot: {
        ...realEntry.snapshot,
        instanceId: ProviderInstanceId.make("external_pi"),
        isBuiltInAssistant: false,
      },
    };
    const externalPiBareDefault = evaluateModelReadiness({
      selectedProviderEntry: externalPiEntry,
      selectedModel: "default",
      providerCatalogKnown: true,
      channelsState: channels,
      channelsLoaded: true,
      isPrimaryDesktop: true,
      lang: "zh",
    });
    expect(externalPiBareDefault.ready).toBe(false);
    expect(externalPiBareDefault.kind).toBe("model-unselected");
    expect(externalPiBareDefault.action).toBe("pick-model");
    expect(
      evaluateModelReadiness({
        selectedProviderEntry: externalPiEntry,
        selectedModel: "acme/default",
        providerCatalogKnown: true,
        channelsState: channels,
        channelsLoaded: true,
        isPrimaryDesktop: true,
        lang: "zh",
      }).ready,
    ).toBe(true);

    const realDefaultReady = evaluateModelReadiness({
      selectedProviderEntry: realEntry,
      selectedModel: "acme/default",
      providerCatalogKnown: true,
      channelsState: channels,
      channelsLoaded: true,
      isPrimaryDesktop: true,
      lang: "zh",
    });
    expect(realDefaultReady.ready).toBe(true);
    expect(realDefaultReady.activeSourceLabel).toBe("Acme · Acme Default");

    const customReady = evaluateModelReadiness({
      selectedProviderEntry: realEntry,
      selectedModel: "local/custom",
      providerCatalogKnown: true,
      channelsState: channels,
      channelsLoaded: true,
      isPrimaryDesktop: true,
      lang: "zh",
    });
    expect(customReady.ready).toBe(true);

    const emptyBuiltIn = evaluateModelReadiness({
      selectedProviderEntry: makeProviderEntry({
        status: "warning",
        authStatus: "unknown",
        authType: "builtIn",
        models: [],
      }),
      selectedModel: "",
      providerCatalogKnown: true,
      channelsState: makeChannelsState(),
      channelsLoaded: true,
      isPrimaryDesktop: true,
      lang: "zh",
    });
    expect(emptyBuiltIn.ready).toBe(false);
    expect(emptyBuiltIn.kind).toBe("no-channel");

    const discoveryFailed = evaluateModelReadiness({
      selectedProviderEntry: makeProviderEntry({
        status: "ready",
        authStatus: "unknown",
        models: [],
      }),
      selectedModel: "",
      providerCatalogKnown: true,
      channelsState: makeChannelsState(),
      channelsLoaded: true,
      isPrimaryDesktop: true,
      lang: "zh",
    });
    expect(discoveryFailed.ready).toBe(false);
    expect(discoveryFailed.kind).toBe("provider-unavailable");
    expect(discoveryFailed.shortReason).toContain("模型列表检测失败");
  });

  it("filters 12 static catalog models across unready, pending, unauthenticated, unknown-auth, incompatible, and unprobed ACP states while keeping real ready personal, company, third-party, and external default options", () => {
    const twelveStaticClaudeModels: ServerProvider["models"] = [
      makeModel("claude-opus-5-5", "Claude Opus 5.5"),
      makeModel("claude-sonnet-5-5", "Claude Sonnet 5.5"),
      makeModel("claude-fable-5-2", "Claude Fable 5.2"),
      makeModel("claude-fable-5-1", "Claude Fable 5.1"),
      makeModel("claude-fable-5", "Claude Fable 5"),
      makeModel("claude-opus-5", "Claude Opus 5"),
      makeModel("claude-opus-4-8", "Claude Opus 4.8"),
      makeModel("claude-opus-4-7", "Claude Opus 4.7"),
      makeModel("claude-opus-4-6", "Claude Opus 4.6"),
      makeModel("claude-opus-4-5", "Claude Opus 4.5"),
      makeModel("claude-sonnet-5", "Claude Sonnet 5"),
      makeModel("claude-haiku-4-5", "Claude Haiku 4.5"),
    ];
    const zeroBuiltInPi = makeProviderEntry({
      instanceId: "xtworkPi",
      driverKind: ProviderDriverKind.make("pi"),
      isBuiltInAssistant: true,
      status: "warning",
      authStatus: "unknown",
      authType: "builtIn",
      models: [],
    });
    const unreadyExternalEntries: ProviderInstanceEntry[] = [
      makeProviderEntry({
        instanceId: "claude_pending",
        driverKind: ProviderDriverKind.make("claudeAgent"),
        isBuiltInAssistant: false,
        probePending: true,
        installed: true,
        status: "ready",
        authStatus: "authenticated",
        models: twelveStaticClaudeModels,
      }),
      makeProviderEntry({
        instanceId: "claude_uninstalled",
        driverKind: ProviderDriverKind.make("claudeAgent"),
        isBuiltInAssistant: false,
        installed: false,
        status: "error",
        authStatus: "unknown",
        models: twelveStaticClaudeModels,
      }),
      makeProviderEntry({
        instanceId: "claude_unauth_ready_stale",
        driverKind: ProviderDriverKind.make("claudeAgent"),
        isBuiltInAssistant: false,
        installed: true,
        status: "ready",
        authStatus: "unauthenticated",
        models: twelveStaticClaudeModels,
      }),
      makeProviderEntry({
        instanceId: "claude_unknown_auth",
        driverKind: ProviderDriverKind.make("claudeAgent"),
        isBuiltInAssistant: false,
        installed: true,
        status: "ready",
        authStatus: "unknown",
        models: twelveStaticClaudeModels,
      }),
      makeProviderEntry({
        instanceId: "claude_unavailable",
        driverKind: ProviderDriverKind.make("claudeAgent"),
        isBuiltInAssistant: false,
        installed: true,
        isAvailable: false,
        status: "ready",
        authStatus: "authenticated",
        models: twelveStaticClaudeModels,
      }),
      (() => {
        const base = makeProviderEntry({
          instanceId: "cursor_broken",
          driverKind: ProviderDriverKind.make("cursor"),
          isBuiltInAssistant: false,
          installed: true,
          status: "ready",
          authStatus: "authenticated",
          models: [makeModel("cursor-fast", "Cursor Fast")],
        });
        return {
          ...base,
          snapshot: {
            ...base.snapshot,
            compatibilityAdvisory: {
              status: "broken" as const,
              message: "Update required",
              recommendedVersion: null,
              recommendedRange: ">=2026.05.09",
            },
          },
        };
      })(),
      makeProviderEntry({
        instanceId: "acp_pre_enrichment",
        driverKind: ProviderDriverKind.make("acpRegistry"),
        isBuiltInAssistant: false,
        installed: true,
        status: "ready",
        authStatus: "unknown",
        models: [makeModel("default", "Default")],
      }),
    ];

    const readyNoReportedModelsClaude = makeProviderEntry({
      instanceId: "claude_empty_ready",
      driverKind: ProviderDriverKind.make("claudeAgent"),
      isBuiltInAssistant: false,
      installed: true,
      status: "ready",
      authStatus: "authenticated",
      authType: "apiKey",
      models: [],
    });
    const emptyReadyCheck = evaluateModelReadiness({
      selectedProviderEntry: readyNoReportedModelsClaude,
      selectedModel: "claude-opus-4-6",
      providerCatalogKnown: true,
      channelsState: makeChannelsState(),
      channelsLoaded: true,
      isPrimaryDesktop: true,
      lang: "zh",
    });
    expect(emptyReadyCheck.ready).toBe(false);
    expect(emptyReadyCheck.kind).toBe("provider-unavailable");

    const emptyOptions = resolveOnboardingModelOptions({
      channelsState: makeChannelsState(),
      providerEntries: [zeroBuiltInPi, ...unreadyExternalEntries, readyNoReportedModelsClaude],
      isPrimaryDesktop: true,
      isEn: false,
    });
    expect(emptyOptions).toEqual([]);

    const readyChannels = makeChannelsState({
      channels: [
        {
          id: "personal-a",
          name: "个人渠道",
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
        {
          id: "xiaotong-work-team",
          name: "公司团队",
          provider: "company-team",
          baseUrl: "",
          enabled: true,
          hasCredentials: true,
          isTeamChannel: true,
          mixEnabled: false,
          immutableFields: [],
          models: [{ id: "pro", name: "Pro", enabled: true }],
          createdAt: 1,
          updatedAt: 1,
        },
      ],
      companyAccess: { eligible: true, revision: 1 },
      companyAuth: {
        phase: "signed-in",
        revision: 1,
        member: { subject: "u1", userId: 1, name: "Mizu", username: "mizu" },
      },
      defaultModelSlug: null,
      enabledModelCount: 2,
      zeroChannelState: false,
    });
    const readyBuiltInPi = makeProviderEntry({
      instanceId: "xtworkPi",
      driverKind: ProviderDriverKind.make("pi"),
      isBuiltInAssistant: true,
      status: "ready",
      authStatus: "authenticated",
      authType: "builtIn",
      models: [
        makeModel("default", "小瞳 默认"),
        makeModel("personal-a/gpt-4o", "GPT-4o", "personal-a"),
        makeModel("xiaotong-work-team/pro", "Pro", "xiaotong-work-team"),
      ],
    });
    const readyReportedClaude = makeProviderEntry({
      instanceId: "claudeAgent",
      driverKind: ProviderDriverKind.make("claudeAgent"),
      isBuiltInAssistant: false,
      status: "ready",
      authStatus: "authenticated",
      models: [
        makeModel("claude-sonnet-5-5", "Claude Sonnet 5.5"),
        makeModel("claude-haiku-4-5", "Claude Haiku 4.5"),
      ],
    });
    const readyAcpBase = makeProviderEntry({
      instanceId: "acp_ready",
      driverKind: ProviderDriverKind.make("acpRegistry"),
      isBuiltInAssistant: false,
      status: "ready",
      authStatus: "unknown",
      models: [makeModel("default", "Agent Default")],
    });
    const readyAcp: ProviderInstanceEntry = {
      ...readyAcpBase,
      displayName: "Codebuddy",
      snapshot: {
        ...readyAcpBase.snapshot,
        displayName: "Codebuddy",
        nativeSessions: {
          canList: false,
          canLoad: false,
          canResume: false,
          canDelete: false,
        },
      },
    };
    const readyCodexCustomEndpoint = makeProviderEntry({
      instanceId: "codex_local",
      driverKind: ProviderDriverKind.make("codex"),
      isBuiltInAssistant: false,
      status: "ready",
      authStatus: "unknown",
      models: [makeModel("local-codex", "Local Codex")],
    });

    const visibleOptions = resolveOnboardingModelOptions({
      channelsState: readyChannels,
      providerEntries: [
        readyBuiltInPi,
        ...unreadyExternalEntries,
        readyReportedClaude,
        readyAcp,
        readyCodexCustomEndpoint,
      ],
      isPrimaryDesktop: true,
      isEn: false,
    });
    expect(visibleOptions.map((item) => item.key)).toEqual([
      "xtworkPi::personal-a/gpt-4o",
      "xtworkPi::xiaotong-work-team/pro",
      "claudeAgent::claude-sonnet-5-5",
      "claudeAgent::claude-haiku-4-5",
      "acp_ready::default",
      "codex_local::local-codex",
    ]);

    const resolvedSelection = resolveOnboardingModelSelection({
      options: visibleOptions,
      channelsState: readyChannels,
      providerEntries: [
        readyBuiltInPi,
        ...unreadyExternalEntries,
        readyReportedClaude,
        readyAcp,
        readyCodexCustomEndpoint,
      ],
      draftSelection: null,
      isPrimaryDesktop: true,
      isEn: false,
    });
    expect(resolvedSelection.canSend).toBe(false);
    expect(resolvedSelection.modelSelectionRequired).toBe(true);
    expect(resolvedSelection.selectedModelSelection).toBeNull();
  });
});
