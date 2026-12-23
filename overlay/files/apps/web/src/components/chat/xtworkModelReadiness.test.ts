import { describe, expect, it } from "vite-plus/test";
import { ProviderDriverKind, ProviderInstanceId, type ServerProvider } from "@t3tools/contracts";
import type { ProviderInstanceEntry } from "../../providerInstances";
import type { ModelChannelsStateView } from "../settings/XtworkModelChannelsSettings";
import {
  resetModelChannelsStoreForTests,
  setModelChannelsStoreForTests,
} from "../xtwork/modelChannelsStore";
import { resolveMultipleModelTargets } from "./chatViewSend";
import { getLegacyBoundaryBlockReason } from "./XtworkLegacyContinuationBar";
import {
  evaluateModelReadiness,
  formatSelectedModelSourceLabel,
  isLocalOnlyComposerCommand,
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
  status?: ServerProvider["status"];
  authStatus?: ServerProvider["auth"]["status"];
  models?: ServerProvider["models"];
  enabled?: boolean;
  isAvailable?: boolean;
  installed?: boolean;
  message?: string;
} = {}): ProviderInstanceEntry {
  const instanceId = ProviderInstanceId.make(overrides.instanceId ?? "xtworkPi");
  const driverKind = overrides.driverKind ?? ProviderDriverKind.make("pi");
  const models = overrides.models ?? [makeModel("default", "小瞳 默认")];
  const snapshot: ServerProvider = {
    instanceId,
    driver: driverKind,
    displayName: instanceId === "xtworkPi" ? "小瞳 Agent" : "Codex",
    enabled: overrides.enabled ?? true,
    installed: overrides.installed ?? true,
    version: "1.0.0",
    status: overrides.status ?? "ready",
    auth: { status: overrides.authStatus ?? "authenticated" },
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
    expect(devDefaultResult.ready).toBe(true);
    expect(devDefaultResult.activeSourceLabel).toBe("小瞳 · 标准");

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
});
