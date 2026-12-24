import { type ModelSelection, type ProviderInstanceId } from "@t3tools/contracts";
import { createModelSelection } from "@t3tools/shared/model";
import { BUILT_IN_ASSISTANT_ID } from "../../desktopFeatureVisibility";
import { isCompanyChannelModel, type ProviderInstanceEntry } from "../../providerInstances";
import { companyChannel, companyModelGranted, hasCompanyAccess } from "../chat/companyBadge";
import { evaluateModelReadiness, isPersonalMixModelAvailable } from "../chat/xtworkModelReadiness";
import type { ModelChannelsStateView } from "../settings/XtworkModelChannelsSettings";
import { isBuiltInAssistantSnapshot } from "../settings/xtworkProviderPresentation";
import type { ModelChannelsStoreSnapshot } from "../xtwork/modelChannelsStore";

export const ONBOARDING_QUESTION_ZH = "今天，想先做点什么？";
export const ONBOARDING_QUESTION_EN = "What shall we do first?";
export const ONBOARDING_INITIAL_PLACEHOLDER_ZH = "回复小瞳…";
export const ONBOARDING_INITIAL_PLACEHOLDER_EN = "Reply to Xiaotong…";
export const ONBOARDING_WELCOME_MESSAGES_ZH = [
  "嘿，我是小瞳。从今天起我来管理你的领航员团队，领航员可以管理你的会话、管理你的项目，需要拍板和管理的事找我就行。",
  "现在只有我一个总主管，告诉我你需要做些什么？",
] as const;
export const ONBOARDING_WELCOME_MESSAGES_EN = [
  "Hey, I'm Xiaotong. Starting today I'll manage your navigator team—navigators can manage your conversations and projects, and you can come to me whenever something needs a call or coordination.",
  "Right now it's just me as your Chief Navigator. What would you like to work on?",
] as const;
export const ONBOARDING_DEFAULT_SUGGESTION_ZH = "帮我整理一下我的桌面";
export const ONBOARDING_DEFAULT_SUGGESTION_EN = "Help me organize my desktop";

export type WhatsNewItemId = "chief" | "todo" | "calendar" | "notes" | "legacy";

export interface WhatsNewItem {
  readonly id: WhatsNewItemId;
  readonly titleZh: string;
  readonly titleEn: string;
  readonly summaryZh: string;
  readonly summaryEn: string;
  readonly actionLabelZh: string;
  readonly actionLabelEn: string;
}

export const WHATS_NEW_ITEMS: readonly WhatsNewItem[] = [
  {
    id: "chief",
    titleZh: "总主管",
    titleEn: "Chief Navigator",
    summaryZh: "在主对话里拆解任务、跟进进展，并可直接引用回复。",
    summaryEn: "Break down tasks, track progress, and quote replies in your main chat.",
    actionLabelZh: "进入总主管对话",
    actionLabelEn: "Open Chief chat",
  },
  {
    id: "todo",
    titleZh: "待办",
    titleEn: "Todo",
    summaryZh: "在对话旁记录、勾选和管理待办事项。",
    summaryEn: "Capture, check off, and manage tasks alongside your chat.",
    actionLabelZh: "打开待办",
    actionLabelEn: "Open Todo",
  },
  {
    id: "calendar",
    titleZh: "日程",
    titleEn: "Calendar",
    summaryZh: "在右侧并排查看日程安排与带截止时间的待办。",
    summaryEn: "View your schedule and dated todos side by side with your chat.",
    actionLabelZh: "打开日程",
    actionLabelEn: "Open Calendar",
  },
  {
    id: "notes",
    titleZh: "本地笔记",
    titleEn: "Local notes",
    summaryZh: "授权接入并在侧边面板浏览本地笔记库。",
    summaryEn: "Connect and browse a local notes folder right beside your chat.",
    actionLabelZh: "打开笔记",
    actionLabelEn: "Open Notes",
  },
  {
    id: "legacy",
    titleZh: "导入旧版对话",
    titleEn: "Import legacy chats",
    summaryZh: "预览旧版记录并确认后再导入，原文件不变，未配模型也能查看。",
    summaryEn:
      "Preview and import past chats without changing original files, readable even before connecting a model.",
    actionLabelZh: "导入旧版对话",
    actionLabelEn: "Import legacy chats",
  },
];

export type OnboardingModelStatusKind =
  | "checking"
  | "error"
  | "waiting"
  | "ready"
  | "sync-failed"
  | "signed-in-no-model"
  | "selected-model-unavailable"
  | "model-unselected"
  | "disconnected";

export interface OnboardingModelStatus {
  readonly kind: OnboardingModelStatusKind;
  readonly summaryText: string;
  readonly detailError: string | null;
}

export interface OnboardingModelOption {
  readonly key: string;
  readonly instanceId: ProviderInstanceId;
  readonly model: string;
  readonly displayLabel: string;
}

export interface OnboardingResolvedModels {
  readonly options: readonly OnboardingModelOption[];
  readonly selectedOption: OnboardingModelOption | null;
  readonly selectedModelSelection: ModelSelection | null;
  readonly selectedModelUnavailable: boolean;
  readonly modelSelectionRequired: boolean;
  readonly canSend: boolean;
}

function isGenuineDevFallbackChannels(state: ModelChannelsStateView): boolean {
  const hasConfiguredUserChannel =
    state.enabledModelCount > 0 ||
    state.companyAuth.phase === "signed-in" ||
    state.channels.some((channel) => channel.enabled || channel.hasCredentials);
  return (
    !hasConfiguredUserChannel &&
    state.zeroChannelState === false &&
    state.defaultModelSlug === "xtwork/standard"
  );
}

export function isValidChannelsState(
  state: ModelChannelsStateView | null,
): state is ModelChannelsStateView {
  return (
    state !== null &&
    typeof state === "object" &&
    Array.isArray(state.channels) &&
    typeof state.companyAuth === "object" &&
    state.companyAuth !== null &&
    typeof state.companyAuth.phase === "string"
  );
}

export function findBuiltInAssistantEntry(
  providerEntries: ReadonlyArray<ProviderInstanceEntry>,
): ProviderInstanceEntry | undefined {
  return providerEntries.find((entry) => isBuiltInAssistantSnapshot(entry.snapshot));
}

export function isBuiltInAssistantDisabled(entry: ProviderInstanceEntry): boolean {
  return (
    !entry.enabled ||
    !entry.isAvailable ||
    !entry.installed ||
    entry.status === "disabled" ||
    entry.status === "error"
  );
}

export function resolveOnboardingModelOptions(input: {
  readonly channelsState: ModelChannelsStateView | null;
  readonly providerEntries: ReadonlyArray<ProviderInstanceEntry>;
  readonly isPrimaryDesktop?: boolean | undefined;
  readonly isEn: boolean;
}): readonly OnboardingModelOption[] {
  const { channelsState, providerEntries, isEn } = input;
  const isPrimaryDesktop = input.isPrimaryDesktop !== false;
  const options: OnboardingModelOption[] = [];
  const seenKeys = new Set<string>();

  const pushOption = (option: OnboardingModelOption) => {
    if (seenKeys.has(option.key)) return;
    seenKeys.add(option.key);
    options.push(option);
  };

  const builtInPiEntry = findBuiltInAssistantEntry(providerEntries);
  const builtInPiUsable =
    builtInPiEntry !== undefined && !isBuiltInAssistantDisabled(builtInPiEntry);

  const isPiSlugReady = (slug: string): boolean => {
    if (!builtInPiEntry) return false;
    return evaluateModelReadiness({
      selectedProviderEntry: builtInPiEntry,
      selectedModel: slug,
      providerCatalogKnown: true,
      channelsState,
      channelsLoaded: channelsState !== null,
      isPrimaryDesktop,
      lang: isEn ? "en" : "zh",
    }).ready;
  };

  if (builtInPiUsable && channelsState !== null) {
    const piInstanceId = builtInPiEntry.instanceId;
    const companyEligible = hasCompanyAccess(channelsState);
    const grantedCompany = companyEligible ? companyChannel(channelsState) : undefined;
    for (const channel of channelsState.channels) {
      if (!channel.enabled || !channel.hasCredentials) continue;
      const isCompany = channel.id === "xiaotong-work-team" || channel.isTeamChannel;
      if (isCompany && (!companyEligible || !grantedCompany || grantedCompany.id !== channel.id)) continue;
      const sourceLabel = isCompany
        ? isEn
          ? "Company"
          : "公司模型"
        : channel.name.trim() || channel.id;
      const mixAllowed = isCompany
        ? channel.mixEnabled && companyModelGranted(channelsState, `${channel.id}/mix`)
        : isPersonalMixModelAvailable(channel, channelsState.catalog);
      if (mixAllowed) {
        const slug = `${channel.id}/mix`;
        if (isPiSlugReady(slug)) {
          const modelLabel = isEn ? "Mix" : "混合";
          pushOption({
            key: `${piInstanceId}::${slug}`,
            instanceId: piInstanceId,
            model: slug,
            displayLabel: `${sourceLabel} · ${modelLabel}`,
          });
        }
      }
      for (const model of channel.models) {
        if (!model.enabled) continue;
        if (model.id === "mix" && channel.mixEnabled) continue;
        const slug = `${channel.id}/${model.id}`;
        if (isCompany && !companyModelGranted(channelsState, slug)) continue;
        if (!isPiSlugReady(slug)) continue;
        const modelLabel = model.name.trim() || model.id;
        pushOption({
          key: `${piInstanceId}::${slug}`,
          instanceId: piInstanceId,
          model: slug,
          displayLabel: `${sourceLabel} · ${modelLabel}`,
        });
      }
    }
    const catalogHasStandard = builtInPiEntry.models.some(
      (model) => model.slug === "xtwork/standard",
    );
    if (
      options.length === 0 &&
      isGenuineDevFallbackChannels(channelsState) &&
      catalogHasStandard &&
      isPiSlugReady("xtwork/standard")
    ) {
      const sourceLabel = isEn ? "Xiaotong" : "小瞳";
      const modelLabel = isEn ? "Standard" : "标准";
      pushOption({
        key: `${piInstanceId}::xtwork/standard`,
        instanceId: piInstanceId,
        model: "xtwork/standard",
        displayLabel: `${sourceLabel} · ${modelLabel}`,
      });
    }
  }

  for (const entry of providerEntries) {
    if (isBuiltInAssistantSnapshot(entry.snapshot) || entry.instanceId === BUILT_IN_ASSISTANT_ID) {
      continue;
    }
    if (!entry.enabled || !entry.isAvailable || !entry.installed || entry.status !== "ready") {
      continue;
    }
    const sourceLabel = entry.displayName.trim() || entry.instanceId;
    for (const model of entry.models) {
      if (entry.driverKind === "pi" && model.slug === "default") {
        continue;
      }
      const readiness = evaluateModelReadiness({
        selectedProviderEntry: entry,
        selectedModel: model.slug,
        providerCatalogKnown: true,
        channelsState,
        channelsLoaded: channelsState !== null,
        isPrimaryDesktop,
        lang: isEn ? "en" : "zh",
      });
      if (!readiness.ready) continue;
      const modelLabel = model.name.trim() || model.slug;
      pushOption({
        key: `${entry.instanceId}::${model.slug}`,
        instanceId: entry.instanceId,
        model: model.slug,
        displayLabel: `${sourceLabel} · ${modelLabel}`,
      });
    }
  }

  return options;
}

function isCompanyOnboardingModel(
  slug: string,
  channelsState: ModelChannelsStateView | null,
): boolean {
  if (isCompanyChannelModel({ slug })) return true;
  const channelId = slug.split("/")[0];
  if (!channelId || !channelsState) return false;
  return channelsState.channels.some(
    (channel) => channel.id === channelId && channel.isTeamChannel,
  );
}

export function resolveOnboardingModelSelection(input: {
  readonly options: readonly OnboardingModelOption[];
  readonly channelsState: ModelChannelsStateView | null;
  readonly providerEntries?: ReadonlyArray<ProviderInstanceEntry> | undefined;
  readonly draftSelection: ModelSelection | null;
  readonly draftHasContent?: boolean | undefined;
  readonly isPrimaryDesktop?: boolean | undefined;
  readonly isEn?: boolean | undefined;
}): OnboardingResolvedModels {
  const { options, channelsState, draftSelection } = input;
  const providerEntries = input.providerEntries ?? [];
  const isPrimaryDesktop = input.isPrimaryDesktop !== false;
  const isEn = input.isEn === true;
  const builtInPiEntry = findBuiltInAssistantEntry(providerEntries);

  const verifyReadyOption = (
    matched: OnboardingModelOption,
    optionsPayload?: ModelSelection["options"],
  ): OnboardingResolvedModels => {
    const entry = providerEntries.find((item) => item.instanceId === matched.instanceId);
    if (
      entry === undefined ||
      (matched.instanceId === BUILT_IN_ASSISTANT_ID && !isBuiltInAssistantSnapshot(entry.snapshot))
    ) {
      return {
        options,
        selectedOption: null,
        selectedModelSelection: null,
        selectedModelUnavailable: options.length > 0,
        modelSelectionRequired: false,
        canSend: false,
      };
    }
    const readiness = evaluateModelReadiness({
      selectedProviderEntry: entry,
      selectedModel: matched.model,
      providerCatalogKnown: true,
      channelsState,
      channelsLoaded: channelsState !== null,
      isPrimaryDesktop,
      lang: isEn ? "en" : "zh",
    });
    if (!readiness.ready) {
      return {
        options,
        selectedOption: null,
        selectedModelSelection: null,
        selectedModelUnavailable: options.length > 0,
        modelSelectionRequired: false,
        canSend: false,
      };
    }
    return {
      options,
      selectedOption: matched,
      selectedModelSelection: createModelSelection(
        matched.instanceId,
        matched.model,
        optionsPayload,
      ),
      selectedModelUnavailable: false,
      modelSelectionRequired: false,
      canSend: true,
    };
  };

  const isPiDefaultSelection = (
    selection: Pick<ModelSelection, "instanceId" | "model">,
  ): boolean => {
    if (selection.model.trim() !== "default") return false;
    const entry = providerEntries.find((item) => item.instanceId === selection.instanceId);
    if (entry) return entry.driverKind === "pi";
    return selection.instanceId === BUILT_IN_ASSISTANT_ID;
  };

  if (draftSelection && draftSelection.model.trim()) {
    if (isPiDefaultSelection(draftSelection)) {
      if (input.draftHasContent === true) {
        return {
          options,
          selectedOption: null,
          selectedModelSelection: null,
          selectedModelUnavailable: options.length > 0,
          modelSelectionRequired: false,
          canSend: false,
        };
      }
    } else {
      const matched = options.find(
        (item) =>
          item.instanceId === draftSelection.instanceId && item.model === draftSelection.model,
      );
      if (matched) {
        return verifyReadyOption(matched, draftSelection.options);
      }
      return {
        options,
        selectedOption: null,
        selectedModelSelection: null,
        selectedModelUnavailable: options.length > 0,
        modelSelectionRequired: false,
        canSend: false,
      };
    }
  }

  if (options.length === 0) {
    return {
      options,
      selectedOption: null,
      selectedModelSelection: null,
      selectedModelUnavailable: false,
      modelSelectionRequired: false,
      canSend: false,
    };
  }

  const defaultSlug = channelsState?.defaultModelSlug?.trim() || "";
  if (defaultSlug.length > 0 && defaultSlug !== "default") {
    const defaultMatched = builtInPiEntry
      ? options.find(
          (item) =>
            item.instanceId === builtInPiEntry.instanceId && item.model === defaultSlug,
        )
      : undefined;
    if (defaultMatched) {
      if (isCompanyOnboardingModel(defaultMatched.model, channelsState)) {
        return {
          options,
          selectedOption: null,
          selectedModelSelection: null,
          selectedModelUnavailable: false,
          modelSelectionRequired: true,
          canSend: false,
        };
      }
      return verifyReadyOption(defaultMatched);
    }
    return {
      options,
      selectedOption: null,
      selectedModelSelection: null,
      selectedModelUnavailable: true,
      modelSelectionRequired: false,
      canSend: false,
    };
  }

  const piHardDisabled =
    builtInPiEntry !== undefined && isBuiltInAssistantDisabled(builtInPiEntry);
  if (options.length > 1 || (channelsState === null && isPrimaryDesktop && !piHardDisabled)) {
    return {
      options,
      selectedOption: null,
      selectedModelSelection: null,
      selectedModelUnavailable: false,
      modelSelectionRequired: true,
      canSend: false,
    };
  }

  const onlyOption = options[0]!;
  if (
    builtInPiEntry !== undefined &&
    onlyOption.instanceId === builtInPiEntry.instanceId &&
    isCompanyOnboardingModel(onlyOption.model, channelsState)
  ) {
    return {
      options,
      selectedOption: null,
      selectedModelSelection: null,
      selectedModelUnavailable: false,
      modelSelectionRequired: true,
      canSend: false,
    };
  }

  return verifyReadyOption(onlyOption);
}

function resolveReadyChannelLabel(state: ModelChannelsStateView, isEn: boolean): string {
  if (isGenuineDevFallbackChannels(state)) {
    return isEn ? "Standard" : "标准";
  }
  let channelName: string | null = null;
  if (state.defaultModelSlug) {
    const channelId = state.defaultModelSlug.split("/")[0];
    const matched = state.channels.find((channel) => channel.id === channelId && channel.enabled);
    if (matched?.name.trim()) channelName = matched.name.trim();
  }
  if (!channelName) {
    const firstEnabled = state.channels.find(
      (channel) => channel.enabled && channel.models.some((model) => model.enabled),
    );
    if (firstEnabled?.name.trim()) channelName = firstEnabled.name.trim();
  }
  if (channelName) {
    return state.enabledModelCount > 1
      ? isEn
        ? `${channelName} · ${state.enabledModelCount} models`
        : `${channelName} · ${state.enabledModelCount} 个模型`
      : channelName;
  }
  return isEn ? `${state.enabledModelCount} models` : `${state.enabledModelCount} 个模型`;
}

export function resolveOnboardingModelStatus(
  store: Pick<
    ModelChannelsStoreSnapshot,
    "state" | "loaded" | "loading" | "loadError" | "syncingCompany" | "lastSyncError"
  >,
  isEn: boolean,
): OnboardingModelStatus {
  const validState = isValidChannelsState(store.state) ? store.state : null;
  if (!store.loaded || (store.loading && validState === null)) {
    return {
      kind: "checking",
      summaryText: isEn ? "Checking model status…" : "正在检查模型状态…",
      detailError: null,
    };
  }
  if (store.loadError !== null || validState === null) {
    return {
      kind: "error",
      summaryText: isEn ? "Could not check model status." : "没能读取模型状态。",
      detailError: store.loadError,
    };
  }
  const hasEnabledModel =
    validState.enabledModelCount > 0 || isGenuineDevFallbackChannels(validState);
  if (hasEnabledModel) {
    const readyLabel = resolveReadyChannelLabel(validState, isEn);
    return {
      kind: "ready",
      summaryText: isEn ? `Model ready · ${readyLabel}` : `模型已就绪 · ${readyLabel}`,
      detailError: null,
    };
  }
  const companyEligible = hasCompanyAccess(validState);
  if (
    companyEligible &&
    (validState.companyAuth.phase === "waiting" || validState.companyAuth.phase === "connecting")
  ) {
    return {
      kind: "waiting",
      summaryText: isEn ? "Waiting for WeCom verification…" : "正在等待企业微信扫码验证…",
      detailError: null,
    };
  }
  const syncError = companyEligible
    ? validState.companyAuth.error?.trim() || store.lastSyncError?.trim() || null
    : null;
  if (companyEligible && validState.companyAuth.phase === "signed-in" && syncError) {
    return {
      kind: "sync-failed",
      summaryText: store.syncingCompany
        ? isEn
          ? "Syncing company models…"
          : "正在同步公司模型…"
        : isEn
          ? "Verified with WeCom, but model sync failed."
          : "已验证企业微信，模型同步失败。",
      detailError: store.syncingCompany ? null : syncError,
    };
  }
  if (companyEligible && validState.companyAuth.phase === "signed-in") {
    return {
      kind: "signed-in-no-model",
      summaryText: isEn
        ? "Verified with WeCom, but no company models are enabled."
        : "已验证企业微信，暂无可用公司模型。",
      detailError: null,
    };
  }
  return {
    kind: "disconnected",
    summaryText: isEn
      ? "Connect to send. You can write drafts first."
      : "连接后才能发送。也可以先写草稿。",
    detailError: null,
  };
}
