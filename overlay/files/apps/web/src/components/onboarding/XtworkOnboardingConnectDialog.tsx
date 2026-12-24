import { Dialog as DialogPrimitive } from "@base-ui/react/dialog";
import { useRender } from "@base-ui/react/use-render";
import type { ModelSelection } from "@t3tools/contracts";
import { createModelSelection } from "@t3tools/shared/model";
import {
  AlertCircleIcon,
  ArrowLeftIcon,
  ArrowRightIcon,
  Building2Icon,
  CheckIcon,
  KeyRoundIcon,
  Loader2Icon,
  RefreshCwIcon,
  XIcon,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type RefObject } from "react";
import { cn } from "../../lib/utils";
import type { ProviderInstanceEntry } from "../../providerInstances";
import { XtworkCompanyBadge } from "../chat/XtworkCompanyBadge";
import { hasEnabledPersonalChannelModel } from "../chat/xtworkModelReadiness";
import { useNavigatorLang } from "../leader/leaderTypes";
import {
  useChannelFormController,
  XtworkChannelFormFields,
} from "../settings/XtworkChannelFormFields";
import type {
  ModelChannelsStateView,
  OAuthLoginSessionView,
  OAuthProviderId,
  ProviderCapabilitySpecView,
  RedactedChannelView,
} from "../settings/XtworkModelChannelsSettings";
import { ModelProviderIcon } from "../settings/XtworkModelProviderIcon";
import {
  oauthProviderShortLabel,
  useOAuthLoginController,
  XtworkOAuthLoginPanel,
} from "../settings/XtworkOAuthLoginPanel";
import { isPiDiscoveryFailedSnapshot } from "../settings/xtworkProviderPresentation";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogBackdrop,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPortal,
  DialogTitle,
  DialogViewport,
  renderRetainedPopup,
  useDialogActionInitialFocus,
} from "../ui/dialog";
import { DIALOG_POPUP_CLASS } from "../ui/dialog-styles";
import {
  applyModelChannelsState,
  readModelChannelsStoreSnapshot,
  refreshModelChannelsState,
} from "../xtwork/modelChannelsStore";
import type { ChiefProfileDraft } from "./XtworkChiefPersonalizeDialog";
import {
  findBuiltInAssistantEntry,
  isBuiltInAssistantDisabled,
  resolveOnboardingModelOptions,
  type OnboardingModelOption,
  type OnboardingModelStatusKind,
} from "./xtworkOnboardingContent";

const OAUTH_PROVIDERS: readonly OAuthProviderId[] = [
  "openai-codex",
  "github-copilot",
  "xai",
];

const EMPTY_PROVIDER_ENTRIES: ReadonlyArray<ProviderInstanceEntry> = [];

export function preventRepeatedEnterActivation(event: KeyboardEvent<HTMLElement>): void {
  if (
    !event.repeat ||
    event.key !== "Enter" ||
    event.nativeEvent.isComposing ||
    event.keyCode === 229
  ) {
    return;
  }
  const target = event.target;
  if (!(target instanceof Element)) return;
  if (target.closest('button, [role="button"], [role="menuitem"], a[href]')) {
    event.preventDefault();
    event.stopPropagation();
  }
}

function findSavedApiPersonalChannel(
  prevIds: ReadonlySet<string>,
  nextState: ModelChannelsStateView,
  channelId: string | undefined,
  returnedChannel?: RedactedChannelView,
): RedactedChannelView | null {
  const personal = nextState.channels.filter((ch) => !ch.isTeamChannel);
  if (returnedChannel) {
    return personal.find((ch) => ch.id === returnedChannel.id) ?? returnedChannel;
  }
  if (channelId) {
    return personal.find((ch) => ch.id === channelId) ?? null;
  }
  const newlyAdded = personal.filter((ch) => !prevIds.has(ch.id));
  return newlyAdded.length === 1 ? (newlyAdded[0] ?? null) : null;
}

function findStrictPersonalChannelById(
  state: ModelChannelsStateView,
  channelId: string,
): RedactedChannelView | null {
  const normalized = channelId.trim();
  if (!normalized) return null;
  return state.channels.find((ch) => !ch.isTeamChannel && ch.id === normalized) ?? null;
}

function resolveExpectedOAuthChannelId(
  session: OAuthLoginSessionView,
  targetChannelId: string | undefined,
): string | null {
  const sessionChannelId = session.channelId?.trim() || "";
  if (!sessionChannelId) return null;
  if (targetChannelId && sessionChannelId !== targetChannelId) return null;
  return sessionChannelId;
}

interface PersonalNotice {
  readonly tone: "info" | "error";
  readonly message: string;
  readonly canRefresh?: boolean | undefined;
  readonly channelId?: string | undefined;
}

function samePersonalNotice(
  left: PersonalNotice | null,
  right: PersonalNotice | null,
): boolean {
  if (left === right) return true;
  if (!left || !right) return false;
  return (
    left.tone === right.tone &&
    left.message === right.message &&
    left.canRefresh === right.canRefresh &&
    left.channelId === right.channelId
  );
}

type PendingChannelResolution =
  | { readonly wait: true; readonly notice: PersonalNotice }
  | { readonly wait: false; readonly notice: PersonalNotice };

function resolvePendingSavedChannelResolution(
  savedChannel: RedactedChannelView | null,
  currentEntries: ReadonlyArray<ProviderInstanceEntry>,
  isEn: boolean,
): PendingChannelResolution {
  if (!savedChannel || !savedChannel.hasCredentials) {
    return {
      wait: false,
      notice: {
        tone: "error",
        message: isEn
          ? "The saved channel was removed or its credentials were revoked."
          : "已保存的渠道已被移除或凭据已撤销，请重新配置。",
      },
    };
  }
  if (!savedChannel.enabled) {
    return {
      wait: false,
      notice: {
        tone: "info",
        message: isEn
          ? "Channel is disabled. Edit the channel to enable it."
          : "该渠道已停用，可点「编辑」重新开启。",
      },
    };
  }
  if (!hasEnabledPersonalChannelModel(savedChannel)) {
    return {
      wait: false,
      notice: {
        tone: "info",
        message: isEn
          ? "Channel saved, but no model is enabled yet. Edit the channel to enable one."
          : "渠道已保存，尚未启用可用模型，可点「编辑」开启。",
      },
    };
  }
  const currentBuiltIn = findBuiltInAssistantEntry(currentEntries);
  if (currentBuiltIn && isPiDiscoveryFailedSnapshot(currentBuiltIn.snapshot)) {
    return {
      wait: false,
      notice: {
        tone: "error",
        message: isEn
          ? "Channel saved, but built-in Xiaotong model discovery failed. Refresh to retry."
          : "渠道已保存，但内置小瞳模型检测失败，请刷新重试。",
        canRefresh: true,
        channelId: savedChannel.id,
      },
    };
  }
  const runtimeMissingOrBroken =
    (currentEntries.length > 0 && !currentBuiltIn) ||
    (currentBuiltIn !== undefined && isBuiltInAssistantDisabled(currentBuiltIn));
  if (runtimeMissingOrBroken) {
    return {
      wait: false,
      notice: {
        tone: "error",
        message: isEn
          ? "Channel saved, but the built-in Xiaotong runtime is unavailable."
          : "渠道已保存，当前未检测到可用的内置小瞳运行环境，暂无法选用。",
        canRefresh: true,
        channelId: savedChannel.id,
      },
    };
  }
  return {
    wait: true,
    notice: {
      tone: "info",
      message: isEn
        ? "Channel saved. Syncing built-in Xiaotong models…"
        : "渠道已保存，正在同步内置小瞳模型列表…",
      channelId: savedChannel.id,
    },
  };
}

export interface XtworkOnboardingConnectDialogProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly chiefDraft: ChiefProfileDraft;
  readonly companyEligible: boolean;
  readonly channelsState: ModelChannelsStateView | null;
  readonly channelsLoaded: boolean;
  readonly channelsLoading: boolean;
  readonly channelsLoadError: string | null;
  readonly stageMode?: "initial" | "reopened" | undefined;
  readonly allowPlushGaze?: boolean | undefined;
  readonly preferComposerFocusOnCancel?: boolean | undefined;
  readonly providerEntries?: ReadonlyArray<ProviderInstanceEntry> | undefined;
  readonly selectedModelKey?: string | null | undefined;
  readonly initialStep?: "choose" | "company" | "personal" | undefined;
  readonly modelStatusKind?: OnboardingModelStatusKind | undefined;
  readonly submitting?: boolean | undefined;
  readonly onChannelsUpdated?: ((nextState: ModelChannelsStateView) => void) | undefined;
  readonly onRefreshProviders?: (() => Promise<boolean> | boolean | void) | undefined;
  readonly onSelectModel?: ((selection: ModelSelection, displayLabel?: string) => void) | undefined;
  readonly onCompanySynced?: ((nextState: ModelChannelsStateView) => void) | undefined;
  readonly onCompanyCompleted?: (() => void) | undefined;
  readonly postSyncFocusRef?: RefObject<HTMLElement | null> | undefined;
  readonly cancelFocusRef?: RefObject<HTMLElement | null> | undefined;
}

type DialogStep = "choose" | "company" | "personal-choose" | "personal-api" | "personal-oauth";
type DiscardAction = "close" | "back";

type OAuthSyncState =
  | { readonly phase: "idle" }
  | { readonly phase: "syncing"; readonly sessionId: string }
  | { readonly phase: "ready"; readonly sessionId: string }
  | {
      readonly phase: "error";
      readonly sessionId: string;
      readonly message: string;
      readonly canRetrySync: boolean;
    };

export function XtworkOnboardingConnectDialog({
  open,
  onOpenChange,
  chiefDraft,
  companyEligible,
  channelsState,
  channelsLoaded,
  channelsLoading,
  channelsLoadError,
  stageMode = "initial",
  allowPlushGaze = false,
  preferComposerFocusOnCancel = false,
  providerEntries = EMPTY_PROVIDER_ENTRIES,
  selectedModelKey = null,
  initialStep = "choose",
  modelStatusKind = "disconnected",
  submitting = false,
  onChannelsUpdated,
  onRefreshProviders,
  onSelectModel,
  onCompanySynced,
  onCompanyCompleted,
  postSyncFocusRef,
  cancelFocusRef,
}: XtworkOnboardingConnectDialogProps) {
  const isEn = useNavigatorLang() === "en";

  const resolveStartStep = useCallback((): DialogStep => {
    if (companyEligible) {
      if (initialStep === "company") return "company";
      if (initialStep === "personal") return "personal-choose";
      return "choose";
    }
    return "personal-choose";
  }, [companyEligible, initialStep]);

  const [step, setStep] = useState<DialogStep>(resolveStartStep);
  const [personalNotice, setPersonalNotice] = useState<PersonalNotice | null>(null);
  const [pendingDiscardAction, setPendingDiscardAction] = useState<DiscardAction | null>(null);
  const [pendingSavedChannelId, setPendingSavedChannelId] = useState<string | null>(null);
  const [refreshingPersonalModels, setRefreshingPersonalModels] = useState(false);
  const [oauthSyncState, setOAuthSyncState] = useState<OAuthSyncState>({ phase: "idle" });

  const closeReasonRef = useRef<"dismiss" | "synced">("dismiss");
  const asyncEpochRef = useRef(0);
  const oauthTargetChannelRef = useRef<RedactedChannelView | undefined>(undefined);
  const openRef = useRef(open);
  openRef.current = open;
  const stepRef = useRef(step);
  stepRef.current = step;
  const providerEntriesRef = useRef(providerEntries);
  providerEntriesRef.current = providerEntries;

  useEffect(() => {
    return () => {
      asyncEpochRef.current += 1;
    };
  }, []);

  const builtInPiEntry = useMemo(
    () => findBuiltInAssistantEntry(providerEntries),
    [providerEntries],
  );

  const catalogByType = useMemo(() => {
    const map = new Map<string, ProviderCapabilitySpecView>();
    for (const item of channelsState?.catalog ?? []) {
      map.set(item.type, item);
    }
    return map;
  }, [channelsState?.catalog]);

  const apiProviders = useMemo(
    () =>
      (channelsState?.catalog ?? []).filter(
        (spec) => spec.selectable && spec.category !== "company" && spec.category !== "oauth",
      ),
    [channelsState?.catalog],
  );

  const memberChannels = useMemo(
    () => (channelsState?.channels ?? []).filter((ch) => !ch.isTeamChannel),
    [channelsState?.channels],
  );

  const personalModelOptions = useMemo(() => {
    if (!channelsState || !builtInPiEntry) return [];
    const personalIds = new Set(memberChannels.map((ch) => ch.id));
    return resolveOnboardingModelOptions({
      channelsState,
      providerEntries,
      isPrimaryDesktop: true,
      isEn,
    }).filter(
      (option) =>
        option.instanceId === builtInPiEntry.instanceId &&
        personalIds.has(option.model.split("/")[0] ?? ""),
    );
  }, [builtInPiEntry, channelsState, isEn, memberChannels, providerEntries]);

  const selectOptionAndClose = useCallback(
    (option: OnboardingModelOption) => {
      asyncEpochRef.current += 1;
      setRefreshingPersonalModels(false);
      setPendingSavedChannelId(null);
      onSelectModel?.(
        createModelSelection(option.instanceId, option.model),
        option.displayLabel,
      );
      closeReasonRef.current = "synced";
      onOpenChange(false);
    },
    [onOpenChange, onSelectModel],
  );

  const tryApplySavedChannelSelection = useCallback(
    (
      nextState: ModelChannelsStateView,
      savedChannel: RedactedChannelView,
      currentEntries: ReadonlyArray<ProviderInstanceEntry>,
    ): "selected" | "choose" | "empty" => {
      const currentBuiltIn = findBuiltInAssistantEntry(currentEntries);
      if (!currentBuiltIn) return "empty";
      const channelOptions = resolveOnboardingModelOptions({
        channelsState: nextState,
        providerEntries: currentEntries,
        isPrimaryDesktop: true,
        isEn,
      }).filter(
        (opt) =>
          opt.instanceId === currentBuiltIn.instanceId &&
          opt.model.startsWith(`${savedChannel.id}/`),
      );
      if (channelOptions.length === 0) return "empty";
      if (channelOptions.length === 1) {
        selectOptionAndClose(channelOptions[0]!);
        return "selected";
      }
      const defaultSlug = nextState.defaultModelSlug?.trim() || "";
      const defaultMatch = defaultSlug
        ? channelOptions.find((opt) => opt.model === defaultSlug)
        : undefined;
      if (defaultMatch) {
        selectOptionAndClose(defaultMatch);
        return "selected";
      }
      setPendingSavedChannelId(null);
      setPersonalNotice({
        tone: "info",
        message: isEn ? "Channel saved. Choose a model to use." : "渠道已保存，请选择一个模型继续。",
      });
      setStep("personal-choose");
      return "choose";
    },
    [isEn, selectOptionAndClose],
  );

  const updatePersonalNotice = useCallback((nextNotice: PersonalNotice | null) => {
    setPersonalNotice((prev) => (samePersonalNotice(prev, nextNotice) ? prev : nextNotice));
  }, []);

  const reconcileSavedChannel = useCallback(
    (
      nextState: ModelChannelsStateView | null,
      savedChannel: RedactedChannelView | null,
      currentEntries: ReadonlyArray<ProviderInstanceEntry>,
      options?: { readonly refreshFailed?: boolean | undefined; readonly moveToChoose?: boolean | undefined },
    ): boolean => {
      const resolution = resolvePendingSavedChannelResolution(savedChannel, currentEntries, isEn);
      if (resolution.wait && nextState && savedChannel) {
        const outcome = tryApplySavedChannelSelection(nextState, savedChannel, currentEntries);
        if (outcome !== "empty") {
          return outcome === "selected";
        }
      }
      if (options?.refreshFailed && resolution.wait && savedChannel) {
        setPendingSavedChannelId(null);
        updatePersonalNotice({
          tone: "error",
          message: isEn
            ? "Failed to refresh built-in Xiaotong models. Try again."
            : "刷新内置小瞳模型失败，请重试。",
          canRefresh: true,
          channelId: savedChannel.id,
        });
      } else {
        const nextPendingId = resolution.wait && savedChannel ? savedChannel.id : null;
        setPendingSavedChannelId((prev) => (prev === nextPendingId ? prev : nextPendingId));
        updatePersonalNotice(resolution.notice);
      }
      if (options?.moveToChoose) {
        setStep("personal-choose");
      }
      return false;
    },
    [isEn, tryApplySavedChannelSelection, updatePersonalNotice],
  );

  const applySavedPersonalSelection = useCallback(
    (nextState: ModelChannelsStateView, savedChannel: RedactedChannelView | null) =>
      reconcileSavedChannel(nextState, savedChannel, providerEntriesRef.current, {
        moveToChoose: true,
      }),
    [reconcileSavedChannel],
  );

  useEffect(() => {
    if (!open || step !== "personal-choose" || !pendingSavedChannelId || !channelsState) return;
    const savedChannel = findStrictPersonalChannelById(channelsState, pendingSavedChannelId);
    reconcileSavedChannel(channelsState, savedChannel, providerEntries);
  }, [
    channelsState,
    open,
    pendingSavedChannelId,
    providerEntries,
    reconcileSavedChannel,
    step,
  ]);

  useEffect(() => {
    if (!open || step !== "personal-choose" || pendingSavedChannelId) return;
    setPersonalNotice((prev) => {
      if (
        prev?.tone === "error" &&
        prev.canRefresh &&
        prev.channelId &&
        personalModelOptions.some((opt) => opt.model.startsWith(`${prev.channelId}/`))
      ) {
        return null;
      }
      return prev;
    });
  }, [open, pendingSavedChannelId, personalModelOptions, step]);

  const handleRefreshPersonalModels = useCallback(async () => {
    if (refreshingPersonalModels) return;
    const retryChannelId = personalNotice?.channelId ?? pendingSavedChannelId ?? null;
    asyncEpochRef.current += 1;
    const refreshEpoch = asyncEpochRef.current;
    setRefreshingPersonalModels(true);
    let refreshFailed = false;
    try {
      const [providerRes, channelsRes] = await Promise.allSettled([
        Promise.resolve(onRefreshProviders?.()),
        refreshModelChannelsState(),
      ]);
      const providerFailed =
        providerRes.status === "rejected" || providerRes.value === false;
      const channelsFailed =
        channelsRes.status === "rejected" ||
        (channelsRes.value === null && readModelChannelsStoreSnapshot().loadError !== null);
      refreshFailed = providerFailed || channelsFailed;
    } finally {
      if (asyncEpochRef.current === refreshEpoch) {
        setRefreshingPersonalModels(false);
      }
    }
    if (
      asyncEpochRef.current !== refreshEpoch ||
      !openRef.current ||
      stepRef.current !== "personal-choose" ||
      !retryChannelId
    ) {
      return;
    }
    const latestState = readModelChannelsStoreSnapshot().state ?? channelsState;
    const latestChannel = latestState
      ? findStrictPersonalChannelById(latestState, retryChannelId)
      : null;
    reconcileSavedChannel(latestState, latestChannel, providerEntriesRef.current, {
      refreshFailed,
    });
  }, [
    channelsState,
    onRefreshProviders,
    pendingSavedChannelId,
    personalNotice,
    reconcileSavedChannel,
    refreshingPersonalModels,
  ]);

  const channelForm = useChannelFormController({
    catalogByType,
    selectableProviders: apiProviders,
    onSaved: (nextState) => {
      applyModelChannelsState(nextState);
      onChannelsUpdated?.(nextState);
    },
  });

  const { openCreate: openChannelCreate, openEdit: openChannelEdit, reset: resetChannelForm } =
    channelForm;

  const resetOAuthSync = useCallback(() => {
    asyncEpochRef.current += 1;
    setRefreshingPersonalModels(false);
    setOAuthSyncState({ phase: "idle" });
  }, []);

  const syncSucceededOAuthSession = useCallback(
    async (session: OAuthLoginSessionView) => {
      if (!openRef.current || stepRef.current !== "personal-oauth") {
        return;
      }
      const expectedChannelId = resolveExpectedOAuthChannelId(
        session,
        oauthTargetChannelRef.current?.id,
      );
      if (!expectedChannelId) {
        asyncEpochRef.current += 1;
        setOAuthSyncState({
          phase: "error",
          sessionId: session.sessionId,
          message: isEn
            ? "Sign-in finished, but the returned channel ID was missing or did not match. Please sign in again."
            : "登录已完成，但未返回匹配的渠道编号。请重新登录。",
          canRetrySync: false,
        });
        return;
      }
      asyncEpochRef.current += 1;
      const syncEpoch = asyncEpochRef.current;
      const versionBefore = readModelChannelsStoreSnapshot().version;
      setOAuthSyncState({
        phase: "syncing",
        sessionId: session.sessionId,
      });
      const refreshed = await refreshModelChannelsState();
      if (
        asyncEpochRef.current !== syncEpoch ||
        !openRef.current ||
        stepRef.current !== "personal-oauth"
      ) {
        return;
      }
      const snapshot = readModelChannelsStoreSnapshot();
      const effectiveState =
        refreshed ??
        (!snapshot.loading &&
        snapshot.loadError === null &&
        snapshot.version > versionBefore &&
        snapshot.state !== null
          ? snapshot.state
          : null);
      if (!effectiveState) {
        setOAuthSyncState({
          phase: "error",
          sessionId: session.sessionId,
          message:
            snapshot.loadError ??
            (isEn
              ? "Sign-in finished, but this channel cannot be used right now. Retry syncing or sign in again."
              : "登录已完成，暂时无法使用这个渠道。请重试同步或重新登录。"),
          canRetrySync: true,
        });
        return;
      }
      onChannelsUpdated?.(effectiveState);
      const matchedChannel = findStrictPersonalChannelById(effectiveState, expectedChannelId);
      if (!matchedChannel || !matchedChannel.hasCredentials) {
        setOAuthSyncState({
          phase: "error",
          sessionId: session.sessionId,
          message: isEn
            ? "Sign-in finished, but this channel cannot be used right now. Retry syncing or sign in again."
            : "登录已完成，暂时无法使用这个渠道。请重试同步或重新登录。",
          canRetrySync: true,
        });
        return;
      }
      setOAuthSyncState({
        phase: "ready",
        sessionId: session.sessionId,
      });
    },
    [isEn, onChannelsUpdated],
  );

  const oauthLogin = useOAuthLoginController({
    onSucceeded: async (succeededSession) => {
      await syncSucceededOAuthSession(succeededSession);
    },
  });

  const { clearLocal: clearOAuthLocal, prepare: prepareOAuth } = oauthLogin;

  const wasOpenRef = useRef(false);
  useEffect(() => {
    if (!open) {
      if (wasOpenRef.current) {
        wasOpenRef.current = false;
        setPendingDiscardAction(null);
        setPersonalNotice(null);
        setPendingSavedChannelId(null);
        oauthTargetChannelRef.current = undefined;
        resetOAuthSync();
        resetChannelForm();
        clearOAuthLocal();
      }
      return;
    }
    if (wasOpenRef.current) return;
    wasOpenRef.current = true;
    closeReasonRef.current = "dismiss";
    setPersonalNotice(null);
    setPendingDiscardAction(null);
    setPendingSavedChannelId(null);
    oauthTargetChannelRef.current = undefined;
    resetOAuthSync();
    setStep(resolveStartStep());
  }, [clearOAuthLocal, open, resetChannelForm, resetOAuthSync, resolveStartStep]);

  useEffect(() => {
    if (open && !companyEligible && (step === "company" || step === "choose")) {
      if (step === "company") {
        onOpenChange(false);
      } else {
        setStep("personal-choose");
      }
    }
  }, [open, companyEligible, step, onOpenChange]);

  const executeDiscardAction = (action: DiscardAction) => {
    resetChannelForm();
    setPendingDiscardAction(null);
    if (action === "close") {
      onOpenChange(false);
      return;
    }
    setStep("personal-choose");
  };

  const requestLeaveApiForm = (action: DiscardAction) => {
    if (channelForm.saving) return;
    if (channelForm.discardArmed && pendingDiscardAction === action) {
      executeDiscardAction(action);
      return;
    }
    if (channelForm.isDirty()) {
      setPendingDiscardAction(action);
      channelForm.setDiscardArmed(true);
      return;
    }
    executeDiscardAction(action);
  };

  const handleDialogOpenChange = (nextOpen: boolean) => {
    if (nextOpen) {
      onOpenChange(true);
      return;
    }
    if (step === "personal-api") {
      requestLeaveApiForm("close");
      return;
    }
    resetOAuthSync();
    if (step === "personal-oauth") {
      oauthTargetChannelRef.current = undefined;
      if (oauthLogin.session?.phase !== "succeeded") {
        void oauthLogin.cancelSession();
      } else {
        clearOAuthLocal();
      }
    }
    onOpenChange(false);
  };

  const handleBack = () => {
    if (step === "company") {
      asyncEpochRef.current += 1;
      setRefreshingPersonalModels(false);
      setPendingSavedChannelId(null);
      setStep("choose");
      return;
    }
    if (step === "personal-api") {
      requestLeaveApiForm("back");
      return;
    }
    if (step === "personal-oauth") {
      resetOAuthSync();
      oauthTargetChannelRef.current = undefined;
      if (oauthLogin.session?.phase !== "succeeded") {
        void oauthLogin.cancelSession();
      } else {
        clearOAuthLocal();
      }
      setStep("personal-choose");
      return;
    }
    if (step === "personal-choose" && companyEligible) {
      asyncEpochRef.current += 1;
      setRefreshingPersonalModels(false);
      setPendingSavedChannelId(null);
      setStep("choose");
    }
  };

  const handleEnterApiCreate = () => {
    asyncEpochRef.current += 1;
    setRefreshingPersonalModels(false);
    setPersonalNotice(null);
    setPendingDiscardAction(null);
    setPendingSavedChannelId(null);
    openChannelCreate(apiProviders[0]?.type ?? "anthropic");
    setStep("personal-api");
  };

  const handleEnterApiEdit = (channel: RedactedChannelView) => {
    asyncEpochRef.current += 1;
    setRefreshingPersonalModels(false);
    setPersonalNotice(null);
    setPendingDiscardAction(null);
    setPendingSavedChannelId(null);
    openChannelEdit(channel);
    setStep("personal-api");
  };

  const handleEnterOAuth = (provider: OAuthProviderId, channel?: RedactedChannelView) => {
    setPersonalNotice(null);
    setPendingDiscardAction(null);
    setPendingSavedChannelId(null);
    resetOAuthSync();
    oauthTargetChannelRef.current = channel;
    prepareOAuth(provider, channel);
    setStep("personal-oauth");
  };

  const handleSwitchOAuthProvider = (providerId: OAuthProviderId) => {
    resetOAuthSync();
    oauthTargetChannelRef.current = undefined;
    prepareOAuth(providerId);
  };

  const handleReloginOAuth = () => {
    resetOAuthSync();
    prepareOAuth(oauthLogin.provider, oauthTargetChannelRef.current);
  };

  const handleSaveApiForm = async () => {
    const activeDraft = channelForm.draft;
    if (!activeDraft || channelForm.saving) return;
    setPendingDiscardAction(null);
    const prevPersonalIds = new Set(memberChannels.map((ch) => ch.id));
    const result = await channelForm.handleSave();
    if (!result.saved || !result.state) return;
    const savedChannel = findSavedApiPersonalChannel(
      prevPersonalIds,
      result.state,
      activeDraft.channelId,
      result.channel,
    );
    resetChannelForm();
    setPendingDiscardAction(null);
    applySavedPersonalSelection(result.state, savedChannel);
  };

  const handleCompleteOAuth = () => {
    if (oauthSyncState.phase !== "ready") return;
    const currentSession = oauthLogin.session;
    if (!currentSession || currentSession.phase !== "succeeded") return;
    if (currentSession.sessionId !== oauthSyncState.sessionId) return;
    const expectedChannelId = resolveExpectedOAuthChannelId(
      currentSession,
      oauthLogin.targetChannelId,
    );
    if (!expectedChannelId) {
      setOAuthSyncState({
        phase: "error",
        sessionId: currentSession.sessionId,
        message: isEn
          ? "Sign-in finished, but the returned channel ID was missing or did not match. Please sign in again."
          : "登录已完成，但未返回匹配的渠道编号。请重新登录。",
        canRetrySync: false,
      });
      return;
    }
    const latestState = readModelChannelsStoreSnapshot().state;
    const targetChannel = latestState
      ? findStrictPersonalChannelById(latestState, expectedChannelId)
      : null;
    if (!latestState || !targetChannel || !targetChannel.hasCredentials) {
      setOAuthSyncState({
        phase: "error",
        sessionId: currentSession.sessionId,
        message: isEn
          ? "Sign-in finished, but this channel cannot be used right now. Retry syncing or sign in again."
          : "登录已完成，暂时无法使用这个渠道。请重试同步或重新登录。",
        canRetrySync: true,
      });
      return;
    }
    resetOAuthSync();
    oauthTargetChannelRef.current = undefined;
    clearOAuthLocal();
    applySavedPersonalSelection(latestState, targetChannel);
  };

  const companyDescription =
    modelStatusKind === "waiting"
      ? isEn
        ? "WeCom verification in progress."
        : "企业微信验证进行中。"
      : modelStatusKind === "sync-failed"
        ? isEn
          ? "WeCom verified. Retry model sync."
          : "已验证企业微信，可重试同步。"
        : modelStatusKind === "signed-in-no-model"
          ? isEn
            ? "WeCom verified. No company models enabled."
            : "已验证企业微信，暂无可用公司模型。"
          : isEn
            ? "Sign in with WeCom."
            : "用企业微信登录。";

  const showBackButton =
    step === "company" ||
    step === "personal-api" ||
    step === "personal-oauth" ||
    (step === "personal-choose" && companyEligible);

  const dialogTitle =
    step === "company"
      ? isEn
        ? "Company models"
        : "公司模型"
      : step === "personal-api"
        ? channelForm.draft?.mode === "edit"
          ? isEn
            ? "Edit API channel"
            : "编辑渠道"
          : isEn
            ? "Connect via API Key"
            : "使用 API 密钥"
        : step === "personal-oauth"
          ? isEn
            ? "Sign in with subscription"
            : "账号订阅登录"
          : isEn
            ? "Connect a model"
            : "连接模型";

  const dialogDescription =
    step === "company"
      ? ""
      : step === "personal-api"
        ? isEn
          ? "Keys are stored write-only in your system keychain. Nothing sends automatically."
          : "密钥仅加密存入本机系统钥匙串，不会回显，保存后由你决定何时发送。"
        : step === "personal-oauth"
          ? isEn
            ? "Tokens are kept in your system keychain. You decide when to send."
            : "凭据仅存于本机系统钥匙串，连好后由你决定何时发送。"
          : isEn
            ? "Once connected, you decide when to send."
            : "连好后，你再决定何时发送。";

  const channelsReady = channelsLoaded && channelsState !== null && channelsLoadError === null;
  const { popupRef, initialFocus } = useDialogActionInitialFocus();

  const popup = useRender({
    ref: popupRef,
    render: (
      <DialogPrimitive.Popup
        data-testid="onboarding-connect-dialog"
        data-slot="dialog-popup"
        data-stage-mode={stageMode}
        data-company-step={step === "company" ? "true" : undefined}
        data-allow-plush-gaze={allowPlushGaze ? "true" : undefined}
        className={cn(
          DIALOG_POPUP_CLASS,
          "row-start-2 flex flex-col overflow-hidden text-popover-foreground xt-onb-connect-popup",
        )}
        initialFocus={initialFocus}
        render={renderRetainedPopup}
        onKeyDownCapture={preventRepeatedEnterActivation}
        finalFocus={() => {
          const active = document.activeElement;
          if (
            active instanceof HTMLElement &&
            active !== document.body &&
            active !== document.documentElement &&
            !active.closest('[data-testid="onboarding-connect-dialog"]')
          ) {
            return false;
          }
          const reason = closeReasonRef.current;
          if (reason === "synced" || preferComposerFocusOnCancel) {
            const target = postSyncFocusRef?.current;
            if (target?.isConnected) return target;
          }
          const trigger = cancelFocusRef?.current;
          if (trigger?.isConnected) return trigger;
          const fallback = postSyncFocusRef?.current;
          if (fallback?.isConnected) return fallback;
          return true;
        }}
      >
        <DialogHeader className="shrink-0 pr-8">
          <div className="flex items-center gap-2">
            {showBackButton ? (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                disabled={step === "personal-api" && channelForm.saving}
                data-testid="onboarding-connect-back-btn"
                className="-ml-2 h-7 px-2 text-xs text-muted-foreground hover:text-foreground"
                onClick={handleBack}
              >
                <ArrowLeftIcon className="size-3.5" aria-hidden="true" />
                <span>{isEn ? "Back" : "返回"}</span>
              </Button>
            ) : null}
            <DialogTitle>{dialogTitle}</DialogTitle>
          </div>
          {dialogDescription ? <DialogDescription>{dialogDescription}</DialogDescription> : null}
        </DialogHeader>

        {step === "personal-api" && channelForm.discardArmed ? (
          <div
            role="alert"
            data-testid="onboarding-channel-discard-alert"
            className="mx-6 mb-2 flex shrink-0 flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-800 dark:text-amber-200"
          >
            <span className="font-medium">
              {isEn ? "Unsaved changes will be lost." : "有未保存的修改，关闭后将丢失。"}
            </span>
            <span className="flex items-center gap-2">
              <Button
                type="button"
                size="xs"
                variant="outline"
                onClick={() => {
                  channelForm.setDiscardArmed(false);
                  setPendingDiscardAction(null);
                }}
              >
                {isEn ? "Keep editing" : "继续编辑"}
              </Button>
              <Button
                type="button"
                size="xs"
                variant="destructive"
                data-testid="onboarding-channel-discard-confirm-btn"
                onClick={() => executeDiscardAction(pendingDiscardAction ?? "close")}
              >
                {isEn ? "Discard" : "放弃修改"}
              </Button>
            </span>
          </div>
        ) : null}

        <DialogPanel
          scrollFade={step !== "company"}
          className={cn(
            "min-h-0 flex-1 space-y-3",
            step === "company" ? "xt-onb-company-panel" : "overflow-y-auto",
          )}
        >
          {open && companyEligible && step === "company" ? (
            <XtworkCompanyBadge
              standalone
              avatar={chiefDraft.avatar}
              chiefName={chiefDraft.name}
              onSynced={(nextState) => {
                applyModelChannelsState(nextState);
                onCompanySynced?.(nextState);
              }}
              onCompleted={() => {
                closeReasonRef.current = "synced";
                onCompanyCompleted?.();
              }}
              onClose={() => {
                if (closeReasonRef.current !== "synced") {
                  void refreshModelChannelsState();
                }
                onOpenChange(false);
              }}
            />
          ) : step === "choose" && companyEligible ? (
            <div className="flex flex-col gap-2.5">
              <button
                type="button"
                disabled={submitting}
                data-testid="onboarding-choose-company-btn"
                onClick={() => {
                  if (submitting) return;
                  setStep("company");
                }}
                className="flex w-full items-center justify-between gap-3 rounded-xl border border-border bg-card px-4 py-3.5 text-left transition-colors hover:bg-accent/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60"
              >
                <div className="flex min-w-0 flex-1 items-start gap-3">
                  <span className="mt-0.5 inline-flex size-9 shrink-0 items-center justify-center rounded-lg border border-border bg-background text-foreground">
                    <Building2Icon className="size-4" aria-hidden="true" />
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="text-sm font-medium text-foreground">
                      {isEn ? "Company models" : "公司模型"}
                    </div>
                    <p className="xtwork-cjk-prose mt-0.5 text-xs leading-relaxed text-muted-foreground">
                      {companyDescription}
                    </p>
                  </div>
                </div>
                <ArrowRightIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
              </button>

              <button
                type="button"
                disabled={submitting}
                data-testid="onboarding-open-channels-btn"
                onClick={() => {
                  if (submitting) return;
                  setPersonalNotice(null);
                  setStep("personal-choose");
                }}
                className="flex w-full items-center justify-between gap-3 rounded-xl border border-border bg-card px-4 py-3.5 text-left transition-colors hover:bg-accent/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60"
              >
                <div className="flex min-w-0 flex-1 items-start gap-3">
                  <span className="mt-0.5 inline-flex size-9 shrink-0 items-center justify-center rounded-lg border border-border bg-background text-foreground">
                    <KeyRoundIcon className="size-4" aria-hidden="true" />
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="text-sm font-medium text-foreground">
                      {isEn ? "Personal channels" : "个人渠道"}
                    </div>
                    <p className="xtwork-cjk-prose mt-0.5 text-xs leading-relaxed text-muted-foreground">
                      {isEn
                        ? "Use your own API key or subscription."
                        : "使用自己的 API Key 或订阅。"}
                    </p>
                  </div>
                </div>
                <ArrowRightIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
              </button>
            </div>
          ) : step === "personal-api" && channelForm.draft ? (
            <div data-testid="onboarding-personal-api-form">
              <XtworkChannelFormFields
                controller={channelForm}
                catalogByType={catalogByType}
                providers={apiProviders}
                compact
              />
            </div>
          ) : step === "personal-oauth" ? (
            <div className="space-y-3" data-testid="onboarding-personal-oauth">
              {!oauthLogin.targetChannelId ? (
                <div className="flex flex-wrap gap-1.5">
                  {OAUTH_PROVIDERS.map((providerId) => (
                    <Button
                      key={providerId}
                      type="button"
                      size="sm"
                      variant={oauthLogin.provider === providerId ? "default" : "outline"}
                      data-testid={`onboarding-oauth-provider-${providerId}`}
                      onClick={() => handleSwitchOAuthProvider(providerId)}
                    >
                      <ModelProviderIcon provider={providerId} className="size-3.5" />
                      <span>{oauthProviderShortLabel(providerId)}</span>
                    </Button>
                  ))}
                </div>
              ) : null}
              <XtworkOAuthLoginPanel
                controller={oauthLogin}
                succeededStatus={
                  oauthSyncState.phase === "syncing"
                    ? {
                        phase: "syncing",
                        message: isEn
                          ? "Syncing your newly signed-in channel…"
                          : "正在同步本次登录对应的渠道…",
                      }
                    : oauthSyncState.phase === "error"
                      ? { phase: "error", message: oauthSyncState.message }
                      : undefined
                }
              />
            </div>
          ) : channelsLoadError !== null ? (
            <div
              role="alert"
              data-testid="onboarding-personal-load-error"
              className="flex flex-col items-start gap-3 rounded-xl border border-destructive/40 bg-destructive/10 p-4 text-xs text-destructive-foreground"
            >
              <div className="flex items-start gap-2">
                <AlertCircleIcon className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
                <p className="min-w-0 flex-1 wrap-anywhere">{channelsLoadError}</p>
              </div>
              <Button
                type="button"
                size="sm"
                variant="outline"
                data-testid="onboarding-personal-retry-btn"
                onClick={() => void refreshModelChannelsState()}
              >
                <RefreshCwIcon className="size-3.5" aria-hidden="true" />
                {isEn ? "Retry" : "重试"}
              </Button>
            </div>
          ) : !channelsLoaded || (channelsLoading && channelsState === null) ? (
            <div
              role="status"
              data-testid="onboarding-personal-loading"
              className="flex items-center gap-2 py-8 text-xs text-muted-foreground"
            >
              <Loader2Icon className="size-4 motion-safe:animate-spin" aria-hidden="true" />
              <span>{isEn ? "Loading channels…" : "正在读取渠道状态…"}</span>
            </div>
          ) : (
            <div className="space-y-3" data-testid="onboarding-personal-panel">
              {personalNotice ? (
                <div
                  role={personalNotice.tone === "error" ? "alert" : "status"}
                  data-testid="onboarding-personal-notice"
                  className={cn(
                    "flex items-start justify-between gap-2 rounded-lg border px-3 py-2 text-xs wrap-anywhere",
                    personalNotice.tone === "error"
                      ? "border-destructive/40 bg-destructive/10 text-destructive-foreground"
                      : "border-border/70 bg-muted/40 text-foreground",
                  )}
                >
                  <span className="min-w-0 flex-1">{personalNotice.message}</span>
                  {personalNotice.canRefresh ? (
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      data-testid="onboarding-personal-refresh-models-btn"
                      aria-busy={refreshingPersonalModels}
                      disabled={refreshingPersonalModels}
                      onClick={() => void handleRefreshPersonalModels()}
                    >
                      <RefreshCwIcon
                        className={
                          refreshingPersonalModels
                            ? "size-3 motion-safe:animate-spin"
                            : "size-3"
                        }
                        aria-hidden="true"
                      />
                      <span>{isEn ? "Refresh" : "刷新"}</span>
                    </Button>
                  ) : null}
                </div>
              ) : null}

              {personalModelOptions.length > 0 ? (
                <div className="space-y-1.5" data-testid="onboarding-personal-models-list">
                  <div className="text-xs font-medium text-muted-foreground">
                    {isEn ? "Available models" : "已有可用模型"}
                  </div>
                  <div className="max-h-44 space-y-1.5 overflow-y-auto pr-0.5">
                    {personalModelOptions.map((option) => {
                      const isSelected = selectedModelKey === option.key;
                      return (
                        <button
                          key={option.key}
                          type="button"
                          aria-pressed={isSelected}
                          data-testid={`onboarding-select-model-${option.model}`}
                          onClick={() => selectOptionAndClose(option)}
                          className={`flex w-full min-w-0 items-center justify-between gap-2 rounded-xl border px-3.5 py-2.5 text-left text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                            isSelected
                              ? "border-primary bg-primary/8 text-foreground"
                              : "border-border bg-card text-foreground hover:bg-accent/60"
                          }`}
                        >
                          <span className="min-w-0 flex-1 truncate font-medium">
                            {option.displayLabel}
                          </span>
                          <span className="inline-flex shrink-0 items-center gap-1 text-muted-foreground">
                            {isSelected ? (
                              <>
                                <CheckIcon className="size-3.5 text-primary" aria-hidden="true" />
                                <span className="text-primary">{isEn ? "Selected" : "已选"}</span>
                              </>
                            ) : (
                              <span>{isEn ? "Use" : "选用"}</span>
                            )}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              ) : null}

              {memberChannels.length > 0 ? (
                <div className="space-y-1.5" data-testid="onboarding-personal-channels-summary">
                  <div className="text-xs font-medium text-muted-foreground">
                    {isEn ? "Saved channels" : "已保存渠道"}
                  </div>
                  <div className="space-y-1.5">
                    {memberChannels.map((channel) => {
                      const spec = catalogByType.get(channel.provider);
                      const isOAuth = spec?.category === "oauth";
                      const enabledCount = channel.models.filter((m) => m.enabled).length;
                      return (
                        <div
                          key={channel.id}
                          data-testid={`onboarding-personal-channel-${channel.id}`}
                          className="flex min-w-0 items-center justify-between gap-2 rounded-xl border border-border/70 bg-card/60 px-3 py-2 text-xs"
                        >
                          <div className="flex min-w-0 flex-1 items-center gap-2">
                            <ModelProviderIcon
                              provider={channel.provider}
                              className="size-4 shrink-0"
                            />
                            <div className="min-w-0 flex-1">
                              <div className="truncate font-medium text-foreground">
                                {channel.name}
                              </div>
                              <div className="truncate text-muted-foreground">
                                {!channel.hasCredentials
                                  ? isEn
                                    ? "No credentials"
                                    : "未配置凭据"
                                  : !channel.enabled
                                    ? isEn
                                      ? "Disabled"
                                      : "已停用"
                                    : isEn
                                      ? `${enabledCount} model(s) enabled`
                                      : `已启用 ${enabledCount} 个模型`}
                              </div>
                            </div>
                          </div>
                          <div className="flex shrink-0 items-center gap-1">
                            {isOAuth && spec?.oauthProvider ? (
                              <Button
                                type="button"
                                size="xs"
                                variant="ghost"
                                onClick={() => handleEnterOAuth(spec.oauthProvider!, channel)}
                              >
                                {channel.hasCredentials
                                  ? isEn
                                    ? "Re-sign in"
                                    : "重新登录"
                                  : isEn
                                    ? "Sign in"
                                    : "登录"}
                              </Button>
                            ) : (
                              <Button
                                type="button"
                                size="xs"
                                variant="ghost"
                                data-testid={`onboarding-edit-channel-${channel.id}`}
                                onClick={() => handleEnterApiEdit(channel)}
                              >
                                {isEn ? "Edit" : "编辑"}
                              </Button>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              ) : null}

              <div className="space-y-2">
                {memberChannels.length > 0 ? (
                  <div className="text-xs font-medium text-muted-foreground">
                    {isEn ? "Add another connection" : "添加连接方式"}
                  </div>
                ) : null}
                <div className="flex flex-col gap-2">
                  <button
                    type="button"
                    disabled={submitting}
                    data-testid="onboarding-choose-api-btn"
                    onClick={handleEnterApiCreate}
                    className="flex w-full items-center justify-between gap-3 rounded-xl border border-border bg-card px-4 py-3 text-left transition-colors hover:bg-accent/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60"
                  >
                    <div className="flex min-w-0 flex-1 items-start gap-3">
                      <span className="mt-0.5 inline-flex size-8 shrink-0 items-center justify-center rounded-lg border border-border bg-background text-foreground">
                        <KeyRoundIcon className="size-4" aria-hidden="true" />
                      </span>
                      <div className="min-w-0 flex-1">
                        <div className="text-sm font-medium text-foreground">
                          {isEn ? "API Key" : "API 密钥"}
                        </div>
                        <p className="xtwork-cjk-prose mt-0.5 text-xs leading-relaxed text-muted-foreground">
                          {isEn
                            ? "Anthropic, OpenAI, DeepSeek, Gemini, or custom endpoint."
                            : "支持 Anthropic、OpenAI、DeepSeek、Gemini 等。"}
                        </p>
                      </div>
                    </div>
                    <ArrowRightIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                  </button>

                  <button
                    type="button"
                    disabled={submitting}
                    data-testid="onboarding-choose-oauth-btn"
                    onClick={() => handleEnterOAuth("openai-codex")}
                    className="flex w-full items-center justify-between gap-3 rounded-xl border border-border bg-card px-4 py-3 text-left transition-colors hover:bg-accent/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60"
                  >
                    <div className="flex min-w-0 flex-1 items-start gap-3">
                      <span className="mt-0.5 inline-flex size-8 shrink-0 items-center justify-center rounded-lg border border-border bg-background text-foreground">
                        <ModelProviderIcon provider="openai-codex" className="size-4" />
                      </span>
                      <div className="min-w-0 flex-1">
                        <div className="text-sm font-medium text-foreground">
                          {isEn ? "Subscription account" : "账号订阅"}
                        </div>
                        <p className="xtwork-cjk-prose mt-0.5 text-xs leading-relaxed text-muted-foreground">
                          {isEn
                            ? "Sign in with ChatGPT Codex, GitHub Copilot, or xAI."
                            : "登录 ChatGPT Codex、GitHub Copilot 或 xAI。"}
                        </p>
                      </div>
                    </div>
                    <ArrowRightIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                  </button>
                </div>
              </div>
            </div>
          )}
        </DialogPanel>

        <DialogFooter className="shrink-0 justify-end">
          {step === "personal-api" && (channelsReady || channelForm.draft !== null) ? (
            <>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                disabled={channelForm.saving}
                onClick={() => requestLeaveApiForm("close")}
              >
                {isEn ? "Cancel" : "取消"}
              </Button>
              <Button
                type="button"
                size="sm"
                data-testid="onboarding-save-channel-btn"
                aria-busy={channelForm.saving}
                disabled={channelForm.saving || !channelForm.draft}
                onClick={() => void handleSaveApiForm()}
              >
                {channelForm.saving
                  ? isEn
                    ? "Saving…"
                    : "保存中…"
                  : isEn
                    ? "Save channel"
                    : "保存渠道"}
              </Button>
            </>
          ) : step === "personal-oauth" && oauthLogin.session?.phase === "succeeded" ? (
            oauthSyncState.phase === "error" ? (
              <>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  data-testid="onboarding-oauth-relogin-btn"
                  onClick={handleReloginOAuth}
                >
                  {isEn ? "Sign in again" : "重新登录"}
                </Button>
                {oauthSyncState.canRetrySync ? (
                  <Button
                    type="button"
                    size="sm"
                    data-testid="onboarding-oauth-retry-sync-btn"
                    onClick={() => {
                      if (oauthLogin.session) {
                        void syncSucceededOAuthSession(oauthLogin.session);
                      }
                    }}
                  >
                    <RefreshCwIcon className="size-3.5" aria-hidden="true" />
                    {isEn ? "Retry sync" : "重试同步"}
                  </Button>
                ) : null}
              </>
            ) : (
              <Button
                type="button"
                size="sm"
                data-testid="onboarding-oauth-done-btn"
                aria-busy={oauthSyncState.phase === "syncing"}
                disabled={oauthSyncState.phase !== "ready"}
                onClick={handleCompleteOAuth}
              >
                {oauthSyncState.phase === "syncing"
                  ? isEn
                    ? "Syncing…"
                    : "同步中…"
                  : isEn
                    ? "Done"
                    : "完成"}
              </Button>
            )
          ) : (
            <DialogClose
              render={
                <Button type="button" size="sm" variant="ghost">
                  {isEn ? "Cancel" : "取消"}
                </Button>
              }
            />
          )}
        </DialogFooter>
        <DialogPrimitive.Close
          aria-label={isEn ? "Close" : "关闭"}
          className="absolute end-2 top-2"
          disabled={step === "personal-api" && channelForm.saving}
          render={<Button size="icon" variant="ghost" disabled={step === "personal-api" && channelForm.saving} />}
        >
          <XIcon />
        </DialogPrimitive.Close>
      </DialogPrimitive.Popup>
    ),
  });

  return (
    <Dialog open={open} onOpenChange={handleDialogOpenChange}>
      <DialogPortal>
        {stageMode === "initial" ? (
          <DialogPrimitive.Backdrop
            forceRender
            data-slot="dialog-backdrop"
            data-stage-mode={stageMode}
            className="xt-onb-connect-backdrop fixed inset-0 z-50 bg-transparent backdrop-blur-none"
          />
        ) : (
          <DialogBackdrop
            data-stage-mode={stageMode}
            className="xt-onb-connect-backdrop"
          />
        )}
        <DialogViewport
          data-stage-mode={stageMode}
          className="xt-onb-connect-viewport"
        >
          {popup}
        </DialogViewport>
      </DialogPortal>
    </Dialog>
  );
}
