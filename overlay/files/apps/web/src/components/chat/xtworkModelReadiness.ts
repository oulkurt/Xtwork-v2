import type { ServerProvider } from "@t3tools/contracts";
import { isClearComposerCommand } from "@t3tools/shared/composerTrigger";
import { parseFeedbackSlashCommand } from "@t3tools/shared/xtworkFeedback";
import { formatProviderDriverKindLabel } from "../../providerModels";
import type { ProviderInstanceEntry } from "../../providerInstances";
import { getAntigravitySendBlockReason } from "../ChatView.logic";
import { parseRememberCommand } from "../leader/leaderMentionParser";
import type {
  ModelChannelsStateView,
  ProviderCapabilitySpecView,
  RedactedChannelView,
} from "../settings/XtworkModelChannelsSettings";
import {
  formatProviderStatusPresentation,
  isBuiltInAssistantSnapshot,
  isPiDiscoveryFailedSnapshot,
  isProviderProbePending,
} from "../settings/xtworkProviderPresentation";
import { companyChannel, companyModelGranted, hasCompanyAccess } from "./companyBadge";
import { isXtworkZeroChannelStatus } from "./XtworkZeroChannelBanner";

const COMPANY_CHANNEL_ID = "xiaotong-work-team";
const COMPANY_CHANNEL_PREFIX = `${COMPANY_CHANNEL_ID}/`;
const DRIVERS_REQUIRING_CONFIRMED_AUTH: ReadonlySet<string> = new Set([
  "claudeAgent",
  "cursor",
  "kiro",
  "fx",
  "antigravity",
  "opencode",
  "pi",
]);

export type ModelReadinessKind =
  | "ready"
  | "checking"
  | "no-channel"
  | "signed-in-no-model"
  | "company-sync-failed"
  | "company-auth-in-progress"
  | "model-unselected"
  | "selected-model-unavailable"
  | "provider-unavailable";

export type ModelReadinessAction =
  | "none"
  | "connect"
  | "channels"
  | "sync"
  | "badge"
  | "provider-setup"
  | "pick-model";

export interface ModelReadinessEvaluation {
  readonly ready: boolean;
  readonly kind: ModelReadinessKind;
  readonly action: ModelReadinessAction;
  readonly shortReason: string | null;
  readonly detailMessage?: string | null;
  readonly activeSourceLabel: string | null;
}

export interface EvaluateModelReadinessInput {
  readonly selectedProviderEntry: ProviderInstanceEntry | undefined;
  readonly unavailableProviderEntry?: ProviderInstanceEntry | undefined;
  readonly unavailableProviderInstanceId?: string | null | undefined;
  readonly selectedModel: string;
  readonly providerCatalogKnown: boolean;
  readonly channelsState: ModelChannelsStateView | null;
  readonly channelsLoaded?: boolean | undefined;
  readonly lastSyncError?: string | null | undefined;
  readonly companyBlocked?: boolean | undefined;
  readonly isPrimaryDesktop?: boolean | undefined;
  readonly lang?: "zh" | "en" | undefined;
}

function stripContextSuffix(modelId: string): string {
  return modelId.replace(/\[1m\]$/i, "");
}

function isChannelModelPermitted(
  channel: Pick<RedactedChannelView, "availableModelIds">,
  modelId: string,
): boolean {
  if (channel.availableModelIds === undefined) return true;
  const needle = modelId.trim().toLowerCase();
  return channel.availableModelIds.some((id) => id.trim().toLowerCase() === needle);
}

export function hasEnabledPersonalChannelModel(channel: RedactedChannelView | null): boolean {
  if (!channel || !channel.enabled || !channel.hasCredentials) return false;
  if (channel.isTeamChannel || channel.id === COMPANY_CHANNEL_ID) return false;
  return channel.models.some((model) => {
    if (!model.enabled) return false;
    const cleanId = stripContextSuffix(model.id).trim();
    return (
      cleanId.length > 0 &&
      cleanId.toLowerCase() !== "mix" &&
      isChannelModelPermitted(channel, cleanId)
    );
  });
}

export function isPersonalMixModelAvailable(
  channel: RedactedChannelView,
  catalog?: ReadonlyArray<ProviderCapabilitySpecView>,
): boolean {
  if (!channel.enabled || !channel.hasCredentials || channel.mixEnabled !== true) {
    return false;
  }
  if (channel.isTeamChannel || channel.id === COMPANY_CHANNEL_ID) {
    return false;
  }
  const spec = catalog?.find((item) => item.type === channel.provider);
  const channelApi = spec?.api ?? "";
  let presetApiByModelId: Map<string, string> | undefined;
  if (spec) {
    presetApiByModelId = new Map<string, string>();
    for (const preset of spec.presetModels) {
      if (!preset.api) continue;
      presetApiByModelId.set(stripContextSuffix(preset.id).trim().toLowerCase(), preset.api);
    }
  }
  const seen = new Set<string>();
  const apiCounts = new Map<string, number>();
  for (const model of channel.models) {
    if (!model.enabled) continue;
    const cleanId = stripContextSuffix(model.id).trim();
    const dedupeKey = cleanId.toLowerCase();
    if (!cleanId || dedupeKey === "mix" || seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    if (!isChannelModelPermitted(channel, cleanId)) continue;
    const modelApi = presetApiByModelId?.get(dedupeKey) ?? channelApi;
    const nextCount = (apiCounts.get(modelApi) ?? 0) + 1;
    if (nextCount >= 2) return true;
    apiCounts.set(modelApi, nextCount);
  }
  return false;
}

function isPersonalChannelModelEnabled(
  state: Pick<ModelChannelsStateView, "channels" | "catalog">,
  slug: string,
): boolean {
  const slash = slug.indexOf("/");
  if (slash <= 0 || slash === slug.length - 1) return false;
  const channelId = slug.slice(0, slash);
  const modelId = stripContextSuffix(slug.slice(slash + 1)).trim();
  if (!modelId) return false;
  const channel = state.channels.find((entry) => entry.id === channelId);
  if (!channel || !channel.enabled || !channel.hasCredentials) return false;
  if (modelId === "mix") return isPersonalMixModelAvailable(channel, state.catalog);
  return channel.models.some((model) => {
    if (!model.enabled) return false;
    const cleanId = stripContextSuffix(model.id).trim();
    return cleanId === modelId && isChannelModelPermitted(channel, cleanId);
  });
}

function resolveSlugLabel(
  slug: string,
  entry: ProviderInstanceEntry,
  channelsState: ModelChannelsStateView | null,
  en: boolean,
): string {
  const matched = entry.models.find((item) => item.slug === slug);
  const matchedName = matched?.name?.trim() || "";
  if (slug.startsWith(COMPANY_CHANNEL_PREFIX)) {
    const fallback =
      slug === `${COMPANY_CHANNEL_PREFIX}mix`
        ? en
          ? "Mix (Auto)"
          : "混合（自动选择）"
        : slug.slice(COMPANY_CHANNEL_PREFIX.length);
    if (!hasCompanyAccess(channelsState)) {
      return matchedName || fallback;
    }
    return en ? `Company · ${matchedName || fallback}` : `公司模型 · ${matchedName || fallback}`;
  }
  if (slug === "xtwork/standard") {
    return en ? "Xiaotong · Standard" : "小瞳 · 标准";
  }
  const slash = slug.indexOf("/");
  if (slash > 0 && slash < slug.length - 1) {
    const channelId = slug.slice(0, slash);
    const modelId = slug.slice(slash + 1);
    const channel = channelsState?.channels.find((item) => item.id === channelId);
    const channelModel = channel?.models.find(
      (item) => stripContextSuffix(item.id) === stripContextSuffix(modelId),
    );
    const channelName = channel?.name?.trim() || channelId;
    const modelName = matchedName || channelModel?.name?.trim() || modelId;
    return `${channelName} · ${modelName}`;
  }
  return matchedName || slug;
}

export function formatSelectedModelSourceLabel(input: {
  readonly selectedProviderEntry: ProviderInstanceEntry | undefined;
  readonly selectedModel: string;
  readonly channelsState: ModelChannelsStateView | null;
  readonly lang?: "zh" | "en" | undefined;
}): string | null {
  const { selectedProviderEntry, selectedModel, channelsState } = input;
  const en = input.lang === "en";
  if (!selectedProviderEntry) return null;
  const rawSlug = selectedModel.trim();

  if (isBuiltInAssistantSnapshot(selectedProviderEntry.snapshot)) {
    const effectiveSlug =
      rawSlug && rawSlug !== "default"
        ? rawSlug
        : channelsState?.defaultModelSlug?.trim() || "";
    if (effectiveSlug) {
      return resolveSlugLabel(effectiveSlug, selectedProviderEntry, channelsState, en);
    }
    return selectedProviderEntry.displayName;
  }

  const providerLabel =
    selectedProviderEntry.displayName?.trim() ||
    formatProviderDriverKindLabel(selectedProviderEntry.driverKind);
  const matchedName = selectedProviderEntry.models.find((item) => item.slug === rawSlug)?.name?.trim();
  const displayModel = matchedName || (rawSlug && rawSlug !== "default" ? rawSlug : "");
  return displayModel ? `${providerLabel} · ${displayModel}` : providerLabel;
}

function blocked(
  kind: Exclude<ModelReadinessKind, "ready">,
  action: ModelReadinessAction,
  shortReason: string,
  activeSourceLabel: string | null,
  detailMessage?: string | null,
): ModelReadinessEvaluation {
  return {
    ready: false,
    kind,
    action,
    shortReason,
    ...(detailMessage ? { detailMessage } : {}),
    activeSourceLabel,
  };
}

export function evaluateModelReadiness(
  input: EvaluateModelReadinessInput,
): ModelReadinessEvaluation {
  const en = input.lang === "en";
  const isPrimaryDesktop = input.isPrimaryDesktop === true;
  const { selectedProviderEntry, selectedModel, providerCatalogKnown } = input;
  const channelsState = isPrimaryDesktop ? input.channelsState : null;
  const channelsLoaded = isPrimaryDesktop ? input.channelsLoaded === true : false;
  const lastSyncError = isPrimaryDesktop ? input.lastSyncError : null;
  const activeSourceLabel = formatSelectedModelSourceLabel({
    selectedProviderEntry,
    selectedModel,
    channelsState,
    lang: input.lang,
  });

  if (!providerCatalogKnown && !selectedProviderEntry) {
    return blocked(
      "checking",
      "none",
      en ? "Checking model availability…" : "正在检查模型状态，请稍候…",
      null,
    );
  }

  if (!selectedProviderEntry) {
    if (input.unavailableProviderEntry) {
      const entry = input.unavailableProviderEntry;
      if (!entry.enabled && entry.snapshot.enabled && entry.snapshot.status !== "disabled") {
        return blocked(
          "provider-unavailable",
          "pick-model",
          en
            ? `${entry.displayName} is disabled in this project. Choose another model.`
            : `当前项目已停用${entry.displayName}，请重新选择模型。`,
          entry.displayName,
        );
      }
      const effectiveSnapshot: ServerProvider = entry.enabled
        ? entry.snapshot
        : { ...entry.snapshot, enabled: false, status: "disabled" };
      const presentation = formatProviderStatusPresentation(effectiveSnapshot, {
        locale: en ? "en" : "zh",
      });
      return blocked(
        "provider-unavailable",
        "provider-setup",
        presentation.detail ??
          presentation.headline ??
          (en
            ? "Selected agent is unavailable. Open provider settings or switch models."
            : "当前所选智能体暂不可用，请前往智能体设置检查或切换其他模型。"),
        entry.displayName,
      );
    }
    if (input.unavailableProviderInstanceId) {
      return blocked(
        "provider-unavailable",
        "pick-model",
        en
          ? "The selected agent was removed or is unavailable. Choose another model before sending."
          : "当前所选智能体已移除或不可用，请在下方重新选择其他可用模型后再发送。",
        input.unavailableProviderInstanceId,
      );
    }
    return blocked(
      "no-channel",
      isPrimaryDesktop ? "connect" : "provider-setup",
      en
        ? "No model channel is ready yet. Connect one before sending."
        : "尚未连接可用模型，请先配置模型渠道后再发送。",
      null,
    );
  }

  const snapshot: ServerProvider = selectedProviderEntry.snapshot;
  const isXtworkPi = isBuiltInAssistantSnapshot(snapshot);

  if (!isXtworkPi) {
    if (isProviderProbePending(snapshot)) {
      const presentation = formatProviderStatusPresentation(snapshot, {
        locale: en ? "en" : "zh",
      });
      return blocked("checking", "none", presentation.detail ?? presentation.headline, activeSourceLabel);
    }
    if (isPiDiscoveryFailedSnapshot(snapshot)) {
      const presentation = formatProviderStatusPresentation(snapshot, {
        locale: en ? "en" : "zh",
      });
      return blocked(
        "provider-unavailable",
        "provider-setup",
        presentation.detail ?? presentation.headline,
        activeSourceLabel,
      );
    }
    if (snapshot.auth.status === "unauthenticated") {
      const presentation = formatProviderStatusPresentation(snapshot, {
        locale: en ? "en" : "zh",
      });
      return blocked(
        "provider-unavailable",
        "provider-setup",
        presentation.detail ??
          presentation.headline ??
          (en
            ? "This agent is installed but not signed in. Sign in or switch models."
            : "当前所选智能体已安装但尚未登录，请完成登录或切换其他模型。"),
        activeSourceLabel,
      );
    }
    if (
      snapshot.auth.status === "unknown" &&
      DRIVERS_REQUIRING_CONFIRMED_AUTH.has(selectedProviderEntry.driverKind)
    ) {
      const presentation = formatProviderStatusPresentation(snapshot, {
        locale: en ? "en" : "zh",
      });
      return blocked(
        "provider-unavailable",
        "provider-setup",
        presentation.detail ??
          presentation.headline ??
          (en
            ? "Could not confirm authentication for this agent. Refresh or switch models."
            : "暂未确认当前智能体的认证状态，请刷新重试或切换其他模型。"),
        activeSourceLabel,
      );
    }
    const compatibilityStatus = snapshot.compatibilityAdvisory?.status;
    if (compatibilityStatus === "broken" || compatibilityStatus === "unsupported") {
      const presentation = formatProviderStatusPresentation(snapshot, {
        locale: en ? "en" : "zh",
      });
      return blocked(
        "provider-unavailable",
        "provider-setup",
        presentation.detail ??
          presentation.headline ??
          (en
            ? "This agent version is incompatible and must be updated before use."
            : "当前智能体版本不兼容，请更新后再使用。"),
        activeSourceLabel,
      );
    }
    const antigravityReason = getAntigravitySendBlockReason(snapshot, selectedModel);
    if (
      !selectedProviderEntry.enabled ||
      !selectedProviderEntry.isAvailable ||
      !selectedProviderEntry.installed ||
      snapshot.status !== "ready" ||
      antigravityReason
    ) {
      const presentation = formatProviderStatusPresentation(snapshot, {
        locale: en ? "en" : "zh",
      });
      return blocked(
        "provider-unavailable",
        "provider-setup",
        antigravityReason ??
          presentation.detail ??
          presentation.headline ??
          (en
            ? "Selected provider is not ready. Finish setup or switch models."
            : "当前所选智能体尚未就绪，请完成配置或切换可用模型。"),
        activeSourceLabel,
      );
    }
    const slug = selectedModel.trim();
    if (!slug || (selectedProviderEntry.driverKind === "pi" && slug === "default")) {
      return blocked(
        "model-unselected",
        "pick-model",
        en
          ? "Choose an available model below before sending."
          : "请先在下方模型列表中选择可用模型后再发送。",
        activeSourceLabel,
      );
    }
    const availableModels = selectedProviderEntry.models.filter(
      (model) =>
        model.slug.trim().length > 0 &&
        !(selectedProviderEntry.driverKind === "pi" && model.slug === "default"),
    );
    if (availableModels.length === 0) {
      return blocked(
        "provider-unavailable",
        "provider-setup",
        en
          ? "No usable models were reported by this agent yet. Check its authorization or switch models."
          : "当前智能体暂未返回可用模型，请检查授权配置或切换其他模型。",
        activeSourceLabel,
      );
    }
    return { ready: true, kind: "ready", action: "none", shortReason: null, activeSourceLabel };
  }

  if (!selectedProviderEntry.enabled || snapshot.status === "disabled") {
    const presentation = formatProviderStatusPresentation(snapshot, {
      locale: en ? "en" : "zh",
    });
    return blocked(
      "provider-unavailable",
      "provider-setup",
      presentation.detail ??
        presentation.headline ??
        (en
          ? "Built-in Xiaotong runtime is unavailable. Refresh or repair the app."
          : "内置小瞳运行环境暂不可用，请刷新重试或检查应用完整性。"),
      activeSourceLabel,
    );
  }

  if (isProviderProbePending(snapshot)) {
    return blocked(
      "checking",
      "none",
      en ? "Checking available models…" : "正在检测可用模型，请稍候…",
      activeSourceLabel,
    );
  }

  if (
    !selectedProviderEntry.isAvailable ||
    !selectedProviderEntry.installed ||
    snapshot.status === "error"
  ) {
    const presentation = formatProviderStatusPresentation(snapshot, {
      locale: en ? "en" : "zh",
    });
    return blocked(
      "provider-unavailable",
      "provider-setup",
      presentation.detail ??
        presentation.headline ??
        (en
          ? "Built-in Xiaotong runtime is unavailable. Refresh or repair the app."
          : "内置小瞳运行环境暂不可用，请刷新重试或检查应用完整性。"),
      activeSourceLabel,
    );
  }

  if (isPiDiscoveryFailedSnapshot(snapshot)) {
    const presentation = formatProviderStatusPresentation(snapshot, {
      locale: en ? "en" : "zh",
    });
    return blocked(
      "provider-unavailable",
      "provider-setup",
      presentation.detail ?? presentation.headline,
      activeSourceLabel,
    );
  }

  const realModels = snapshot.models.filter((item) => item.slug !== "default");
  const hasDevFallback = realModels.some((item) => item.slug === "xtwork/standard");
  const companyEligible = hasCompanyAccess(channelsState);
  const companyAuth = companyEligible ? channelsState?.companyAuth : undefined;
  const syncError = companyEligible ? (companyAuth?.error?.trim() || lastSyncError?.trim() || null) : null;
  const hasOtherUserChannel =
    channelsState !== null &&
    (channelsState.enabledModelCount > 0 ||
      channelsState.channels.some((channel) => channel.enabled || channel.hasCredentials));
  const devFallbackActiveInChannels =
    channelsState === null
      ? hasDevFallback
      : hasDevFallback && channelsState.defaultModelSlug === "xtwork/standard" && !hasOtherUserChannel;
  const channelsConfirmEmpty =
    channelsState !== null && channelsState.enabledModelCount === 0 && !devFallbackActiveInChannels;

  if (
    isProviderProbePending(snapshot) ||
    (snapshot.status === "warning" &&
      snapshot.auth.status === "unknown" &&
      snapshot.auth.type !== "builtIn" &&
      realModels.length === 0 &&
      channelsState === null &&
      !channelsLoaded)
  ) {
    return blocked(
      "checking",
      "none",
      en ? "Checking available models…" : "正在检测可用模型，请稍候…",
      activeSourceLabel,
    );
  }

  if (isXtworkZeroChannelStatus(snapshot) || realModels.length === 0 || channelsConfirmEmpty) {
    if (companyAuth?.phase === "waiting" || companyAuth?.phase === "connecting") {
      return blocked(
        "company-auth-in-progress",
        isPrimaryDesktop ? "badge" : "provider-setup",
        en
          ? "WeCom verification is in progress. Finish sign-in before sending."
          : "正在验证企业微信工牌与模型权限，完成后由你手动发送。",
        activeSourceLabel,
      );
    }
    if (companyAuth?.phase === "signed-in") {
      if (syncError) {
        return blocked(
          "company-sync-failed",
          "sync",
          en
            ? "Verified with WeCom, but model sync failed. Sync again or configure a personal channel."
            : "已验证企业微信，模型同步失败，请重新同步或改配个人渠道。",
          activeSourceLabel,
          syncError,
        );
      }
      return blocked(
        "signed-in-no-model",
        "sync",
        en
          ? "Signed in to WeCom, but no company models are enabled yet."
          : "已验证企业微信，但账号下暂无可用公司模型。",
        activeSourceLabel,
      );
    }
    return blocked(
      "no-channel",
      isPrimaryDesktop ? (companyEligible ? "connect" : "channels") : "provider-setup",
      isPrimaryDesktop
        ? companyEligible
          ? en
            ? "No model connected yet. Connect WeCom badge or a personal channel before sending."
            : "尚未连接模型，请先领取企业微信工牌或配置个人渠道后再发送。"
          : en
            ? "No model connected yet. Configure a personal model channel before sending."
            : "尚未连接模型，请先配置个人模型渠道后再发送。"
        : en
          ? "No model is available on this environment yet. Configure a model there before sending."
          : "当前远端环境暂无可用模型，请先在对应环境配置模型后再发送。",
      activeSourceLabel,
    );
  }

  const slug = selectedModel.trim();
  if (!slug || slug === "default") {
    return blocked(
      "model-unselected",
      "pick-model",
      en
        ? "Choose an available model below before sending."
        : "请先在下方模型列表中选择可用模型后再发送。",
      activeSourceLabel,
    );
  }

  if (slug === "xtwork/standard") {
    if (!devFallbackActiveInChannels) {
      return blocked(
        "selected-model-unavailable",
        "pick-model",
        en
          ? "The previously selected fallback model is no longer active. Choose an available model below before sending."
          : "原选标准回退模型已不可用。为避免把历史误发给其他渠道，请先在下方重选模型后再发送。",
        activeSourceLabel,
      );
    }
    return { ready: true, kind: "ready", action: "none", shortReason: null, activeSourceLabel };
  }

  const matchedCatalogModel = realModels.find((item) => item.slug === slug);

  if (slug.startsWith(COMPANY_CHANNEL_PREFIX)) {
    const catalogCompanyModel = Boolean(matchedCatalogModel && !matchedCatalogModel.isCustom);
    const granted = isPrimaryDesktop
      ? companyEligible &&
        catalogCompanyModel &&
        !input.companyBlocked &&
        channelsState !== null &&
        companyModelGranted(channelsState, slug)
      : catalogCompanyModel && !input.companyBlocked;
    if (!granted) {
      if (companyEligible && companyAuth?.phase === "signed-in" && syncError) {
        return blocked(
          "company-sync-failed",
          "sync",
          en
            ? "Verified with WeCom, but model sync failed. Sync again or switch to another model."
            : "已验证企业微信，模型同步失败，请重新同步或切换其他可用模型。",
          activeSourceLabel,
          syncError,
        );
      }
      if (companyEligible && companyAuth?.phase === "signed-in" && channelsState && !companyChannel(channelsState)) {
        return blocked(
          "signed-in-no-model",
          "sync",
          en
            ? "Verified with WeCom, but no company models are enabled yet."
            : "已验证企业微信，但账号下暂无可用公司模型。",
          activeSourceLabel,
        );
      }
      if (!companyEligible) {
        return blocked(
          "selected-model-unavailable",
          "pick-model",
          en
            ? "The previously selected model is no longer available. Choose an available model below or configure a personal channel before sending."
            : "当前对话原选模型已不可用。为避免把历史误发给其他渠道，请先在下方选择可用模型或配置个人渠道后再发送。",
          activeSourceLabel,
        );
      }
      return blocked(
        "selected-model-unavailable",
        isPrimaryDesktop ? "badge" : "pick-model",
        en
          ? "The selected company model is unavailable. Verify your badge or choose another model below."
          : "当前所选公司模型暂不可用，请核验工牌或在下方改选其他模型后再发送。",
        activeSourceLabel,
      );
    }
    return { ready: true, kind: "ready", action: "none", shortReason: null, activeSourceLabel };
  }

  const inCatalog = Boolean(matchedCatalogModel);
  const enabledInChannels =
    channelsState === null ||
    matchedCatalogModel?.isCustom === true ||
    isPersonalChannelModelEnabled(channelsState, slug);

  if (!inCatalog || !enabledInChannels) {
    return blocked(
      "selected-model-unavailable",
      "pick-model",
      en
        ? "The previously selected model was removed or disabled. Choose an available model below so history is not sent to another channel."
        : "当前对话原选模型已移除或停用。为避免把历史误发给其他渠道，请先在下方选择可用模型后再发送。",
      activeSourceLabel,
    );
  }

  return { ready: true, kind: "ready", action: "none", shortReason: null, activeSourceLabel };
}

export function isLocalOnlyComposerCommand(input: {
  readonly prompt: string;
  readonly hasNonPromptContent: boolean;
  readonly isEditingQueuedMessage: boolean;
  readonly freshSessionAvailable: boolean;
  readonly isLeaderThread: boolean;
}): boolean {
  if (input.isEditingQueuedMessage) return false;
  if (parseFeedbackSlashCommand(input.prompt) !== null) return true;
  if (input.hasNonPromptContent) return false;
  const trimmed = input.prompt.trim();
  if (!trimmed) return false;
  if (input.freshSessionAvailable && isClearComposerCommand(trimmed)) return true;
  if (input.isLeaderThread && parseRememberCommand(trimmed) !== null) return true;
  return false;
}
