import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangleIcon,
  Building2Icon,
  CheckCircle2Icon,
  CopyIcon,
  ExternalLinkIcon,
  GaugeIcon,
  KeyRoundIcon,
  Loader2Icon,
  LockIcon,
  LogOutIcon,
  PencilIcon,
  PlusIcon,
  RefreshCwIcon,
  SearchIcon,
  ShieldCheckIcon,
  SparklesIcon,
  Trash2Icon,
} from "lucide-react";
import {
  cancelCompanyLogin,
  channelsApi,
  loadModelChannels,
  openExternalUrl,
  resolveCompanySyncOutcome,
  revealDesktopWindow,
  startCompanyLogin,
  syncCompanyModels,
} from "../xtwork/modelChannelsApi";
import { emitModelChannelsChanged } from "../xtwork/modelChannelsStore";
import { hasCompanyAccess } from "../chat/companyBadge";
import { toastManager } from "../ui/toast";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { QRCodeSvg } from "../ui/qr-code";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import "../xtwork/xtworkMotion.css";
import { ModelProviderIcon } from "./XtworkModelProviderIcon";
import { SettingsPageContainer, SettingsRow, SettingsSection } from "./settingsLayout";

// ============================================================================
// Redacted API payload contracts (ZERO plaintext credentials ever returned)
// ============================================================================

export type ProviderCategory = "company" | "api" | "oauth" | "custom";
export type OAuthProviderId = "openai-codex" | "github-copilot" | "xai";

export interface ProviderCapabilitySpecView {
  readonly type: string;
  readonly labelZh: string;
  readonly labelEn: string;
  readonly category: ProviderCategory;
  readonly selectable: boolean;
  readonly api: string;
  readonly defaultBaseUrl: string;
  readonly urlMode: "base" | "full-endpoint" | "oauth-managed";
  readonly authMode: string;
  readonly requiresCodingPlanUserAgent: boolean;
  readonly supportsFetchModels: boolean;
  readonly supportsPlanQuota: boolean;
  readonly oauthProvider?: OAuthProviderId;
  readonly verificationTier: string;
  readonly verificationNote: string;
  readonly presetModels: ReadonlyArray<{
    readonly id: string;
    readonly name: string;
    readonly enabled: boolean;
  }>;
}

export interface ChannelModelView {
  readonly id: string;
  readonly name: string;
  readonly enabled: boolean;
  readonly source?: "manual" | "fetched" | "preset";
}

export interface RedactedChannelView {
  readonly id: string;
  readonly name: string;
  readonly provider: string;
  readonly baseUrl: string;
  readonly enabled: boolean;
  readonly mixEnabled: boolean;
  readonly models: ReadonlyArray<ChannelModelView>;
  readonly hasCredentials: boolean;
  readonly isTeamChannel: boolean;
  readonly immutableFields: ReadonlyArray<string>;
  readonly enterpriseUrl?: string;
  readonly availableModelIds?: ReadonlyArray<string>;
  readonly accountLabel?: string;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface CompanyAuthStateView {
  readonly revision: number;
  readonly phase: "signed-out" | "waiting" | "connecting" | "signed-in";
  readonly member?: {
    readonly subject: string;
    readonly name: string;
    readonly userId: number;
    readonly username: string;
  };
  readonly authUrl?: string;
  readonly error?: string;
}

export interface OAuthLoginSessionView {
  readonly sessionId: string;
  readonly provider: OAuthProviderId;
  readonly channelId?: string;
  readonly channelName?: string;
  readonly method: "browser" | "device_code";
  readonly phase: "starting" | "awaiting_user" | "exchanging" | "succeeded" | "failed" | "cancelled";
  readonly authUrl?: string;
  readonly userCode?: string;
  readonly verificationUri?: string;
  readonly manualCallbackSupported?: boolean;
  readonly accountLabel?: string;
  readonly availableModelCount?: number;
  readonly error?: string;
  readonly updatedAt: number;
}

export interface CompanyAccessSnapshotView {
  readonly eligible: boolean;
  readonly revision: number;
}

export interface ModelChannelsStateView {
  readonly catalogVersion: string;
  readonly catalog: ReadonlyArray<ProviderCapabilitySpecView>;
  readonly channels: ReadonlyArray<RedactedChannelView>;
  readonly companyAuth: CompanyAuthStateView;
  readonly companyAccess?: CompanyAccessSnapshotView;
  readonly oauthSessions: ReadonlyArray<OAuthLoginSessionView>;
  readonly defaultModelSlug: string | null;
  readonly zeroChannelState: boolean;
  readonly enabledModelCount: number;
}

export interface ChannelTestResultView {
  readonly success: boolean;
  readonly message: string;
  readonly errorType?: string;
  readonly statusCode?: number;
}

export interface ChannelPlanQuotaWindowView {
  readonly type: string;
  readonly label: string;
  readonly remainingPercent: number;
  readonly usedPercent: number;
  readonly resetAt?: number;
  readonly remainingLabel?: string;
  readonly showProgress?: boolean;
}

export interface ChannelPlanQuotaView {
  readonly supported: boolean;
  readonly provider: string;
  readonly planName?: string;
  readonly windows: ReadonlyArray<ChannelPlanQuotaWindowView>;
  readonly updatedAt: number;
  readonly message?: string;
  readonly error?: string;
}

function formatProtocolBadge(api: string): string {
  switch (api) {
    case "anthropic-messages":
      return "Anthropic";
    case "openai-completions":
      return "OpenAI Chat";
    case "openai-responses":
      return "OpenAI Responses";
    case "openai-codex-responses":
      return "Codex OAuth";
    case "google-generative-ai":
      return "Gemini";
    default:
      return api;
  }
}

function formatResetTime(ts?: number): string | undefined {
  if (!ts) return undefined;
  try {
    return new Date(ts).toLocaleString("zh-CN", {
      month: "numeric",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return undefined;
  }
}

interface ChannelFormDraft {
  readonly mode: "create" | "edit";
  readonly channelId?: string;
  readonly hasCredentials: boolean;
  readonly name: string;
  readonly provider: string;
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly zhipuOrg: string;
  readonly zhipuProject: string;
  readonly enterpriseUrl: string;
  readonly enabled: boolean;
  readonly mixEnabled: boolean;
  readonly models: ReadonlyArray<ChannelModelView>;
}

export function XtworkModelChannelsSettings() {
  const [state, setState] = useState<ModelChannelsStateView | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [companyBusy, setCompanyBusy] = useState(false);
  const [companyFeedback, setCompanyFeedback] = useState<
    | { readonly tone: "success"; readonly message: string }
    | { readonly tone: "info"; readonly message: string }
    | { readonly tone: "error"; readonly message: string; readonly portConflict?: boolean }
    | null
  >(null);
  const [companyLogoutOpen, setCompanyLogoutOpen] = useState(false);
  const prevCompanyPhaseRef = useRef<string | undefined>(undefined);

  // Per-channel transient UI states (test results, quota, busy indicators)
  const [testResults, setTestResults] = useState<Record<string, ChannelTestResultView>>({});
  const [testingIds, setTestingIds] = useState<Readonly<Record<string, true>>>({});
  const [quotas, setQuotas] = useState<Record<string, ChannelPlanQuotaView>>({});
  const [quotaLoadingIds, setQuotaLoadingIds] = useState<Readonly<Record<string, true>>>({});
  const [channelActionError, setChannelActionError] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<RedactedChannelView | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);

  // Add/Edit channel dialog state
  const [formOpen, setFormOpen] = useState(false);
  const [draft, setDraft] = useState<ChannelFormDraft | null>(null);
  const [formSaving, setFormSaving] = useState(false);
  const [formTesting, setFormTesting] = useState(false);
  const [formFetching, setFormFetching] = useState(false);
  const [formTestResult, setFormTestResult] = useState<ChannelTestResultView | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [modelSearch, setModelSearch] = useState("");
  const [customModelId, setCustomModelId] = useState("");
  const [formDiscardArmed, setFormDiscardArmed] = useState(false);
  const initialDraftSnapshotRef = useRef<string | null>(null);

  // OAuth subscription dialog state
  const [oauthDialogOpen, setOauthDialogOpen] = useState(false);
  const [oauthProvider, setOauthProvider] = useState<OAuthProviderId>("openai-codex");
  const [oauthTargetChannelId, setOauthTargetChannelId] = useState<string | undefined>(undefined);
  const [oauthCodexMethod, setOauthCodexMethod] = useState<"browser" | "device_code">("browser");
  const [oauthEnterpriseUrl, setOauthEnterpriseUrl] = useState("");
  const [oauthSession, setOauthSession] = useState<OAuthLoginSessionView | null>(null);
  const [oauthManualInput, setOauthManualInput] = useState("");
  const [oauthStarting, setOauthStarting] = useState(false);
  const [oauthError, setOauthError] = useState<string | null>(null);
  const [copiedCode, setCopiedCode] = useState(false);

  const loadSeqRef = useRef(0);
  const loadAbortRef = useRef<AbortController | null>(null);
  const formRequestEpochRef = useRef(0);

  const applyAuthoritativeState = useCallback((next: ModelChannelsStateView) => {
    loadSeqRef.current += 1;
    loadAbortRef.current?.abort();
    loadAbortRef.current = null;
    prevCompanyPhaseRef.current = next.companyAuth.phase;
    setState(next);
    setLoadError(null);
    emitModelChannelsChanged();
  }, []);

  const applyAuthoritativeCompanyAuth = useCallback((nextCompanyAuth: CompanyAuthStateView) => {
    loadSeqRef.current += 1;
    loadAbortRef.current?.abort();
    loadAbortRef.current = null;
    prevCompanyPhaseRef.current = nextCompanyAuth.phase;
    setState((prev) => (prev ? { ...prev, companyAuth: nextCompanyAuth } : prev));
    emitModelChannelsChanged();
  }, []);

  const loadState = useCallback(async (silent = false) => {
    const seq = ++loadSeqRef.current;
    loadAbortRef.current?.abort();
    const controller = new AbortController();
    loadAbortRef.current = controller;

    const finishLoad = () => {
      if (seq === loadSeqRef.current) {
        if (loadAbortRef.current === controller) {
          loadAbortRef.current = null;
        }
        if (!silent) setLoading(false);
      }
    };
    if (!silent) setLoading(true);
    try {
      const next = await loadModelChannels(controller.signal);
      // Ignore superseded / out-of-order responses so slow polls never overwrite newer state.
      if (seq !== loadSeqRef.current) {
        finishLoad();
        return;
      }
      setState(next);
      setLoadError(null);
      const eligible = hasCompanyAccess(next);
      if (!eligible) {
        prevCompanyPhaseRef.current = "signed-out";
        setCompanyFeedback(null);
        setCompanyLogoutOpen(false);
        finishLoad();
        return;
      }
      const prevPhase = prevCompanyPhaseRef.current;
      prevCompanyPhaseRef.current = next.companyAuth.phase;
      const loginSettled =
        (prevPhase === "waiting" || prevPhase === "connecting") &&
        (next.companyAuth.phase === "signed-in" || next.companyAuth.phase === "signed-out");
      if (loginSettled && next.companyAuth.phase === "signed-in") {
        revealDesktopWindow();
      }
      if (next.companyAuth.error && next.companyAuth.phase !== "waiting") {
        setCompanyFeedback({ tone: "error", message: next.companyAuth.error });
      } else if (loginSettled) {
        setCompanyFeedback(null);
      }
    } catch (error) {
      if (seq !== loadSeqRef.current || controller.signal.aborted) {
        finishLoad();
        return;
      }
      if (!silent) {
        setLoadError(error instanceof Error ? error.message : "加载模型渠道配置失败");
      }
    }
    finishLoad();
  }, []);

  useEffect(() => {
    void loadState(false);
    return () => {
      loadSeqRef.current += 1;
      loadAbortRef.current?.abort();
      loadAbortRef.current = null;
    };
  }, [loadState]);

  const companyEligible = hasCompanyAccess(state);
  const companyPhase = companyEligible ? state?.companyAuth.phase : undefined;
  useEffect(() => {
    if (!companyEligible || (companyPhase !== "waiting" && companyPhase !== "connecting")) return;
    const timer = window.setInterval(() => {
      if (loadAbortRef.current) return;
      void loadState(true);
    }, 1200);
    return () => window.clearInterval(timer);
  }, [companyEligible, companyPhase, loadState]);

  // Poll while an OAuth subscription login session is in progress
  useEffect(() => {
    if (
      !oauthSession ||
      (oauthSession.phase !== "starting" &&
        oauthSession.phase !== "awaiting_user" &&
        oauthSession.phase !== "exchanging")
    ) {
      return;
    }
    const timer = window.setInterval(() => {
      void (async () => {
        try {
          const res = await channelsApi<{ readonly session: OAuthLoginSessionView }>(
            `oauth/status?sessionId=${encodeURIComponent(oauthSession.sessionId)}`,
          );
          setOauthSession(res.session);
          if (res.session.phase === "succeeded") {
            revealDesktopWindow();
            await loadState(true);
          } else if (res.session.phase === "failed") {
            setOauthError(res.session.error ?? "OAuth 订阅登录失败，请重试。");
          }
        } catch {
          // ignore transient poll hiccup
        }
      })();
    }, 1000);
    return () => window.clearInterval(timer);
  }, [oauthSession, loadState]);

  const catalogByType = useMemo(() => {
    const map = new Map<string, ProviderCapabilitySpecView>();
    for (const item of state?.catalog ?? []) {
      map.set(item.type, item);
    }
    return map;
  }, [state?.catalog]);

  const selectableProviders = useMemo(
    () => (state?.catalog ?? []).filter((spec) => spec.selectable && spec.category !== "company"),
    [state?.catalog],
  );

  const teamChannel = useMemo(
    () => (companyEligible ? (state?.channels.find((ch) => ch.isTeamChannel) ?? null) : null),
    [companyEligible, state?.channels],
  );
  const memberChannels = useMemo(
    () => (state?.channels ?? []).filter((ch) => !ch.isTeamChannel),
    [state?.channels],
  );

  // ============================================================================
  // Company WeCom Actions
  // ============================================================================

  const handleStartCompanyLogin = async () => {
    if (
      companyBusy ||
      state?.companyAuth.phase === "waiting" ||
      state?.companyAuth.phase === "connecting"
    ) {
      return;
    }
    setCompanyBusy(true);
    setCompanyFeedback(null);
    try {
      const res = await startCompanyLogin();
      applyAuthoritativeCompanyAuth(res.state);
      const authUrl = typeof res.authUrl === "string" ? res.authUrl.trim() : "";
      if (authUrl) {
        void openExternalUrl(authUrl);
      } else {
        setCompanyFeedback(res.state.error ? { tone: "error", message: res.state.error } : null);
        if (res.state.phase === "signed-in") {
          void loadState(true);
        }
      }
    } catch (error) {
      const portConflict =
        error instanceof Error &&
        (error.cause === "CALLBACK_PORT_IN_USE" || error.cause === 409);
      setCompanyFeedback({
        tone: "error",
        message: error instanceof Error ? error.message : "启动企业微信登录失败",
        portConflict,
      });
    } finally {
      setCompanyBusy(false);
    }
  };

  const handleCancelCompanyLogin = async () => {
    if (companyBusy) return;
    setCompanyBusy(true);
    setCompanyFeedback(null);
    try {
      const res = await cancelCompanyLogin();
      applyAuthoritativeCompanyAuth(res.companyAuth);
      setCompanyFeedback(
        res.companyAuth.error ? { tone: "error", message: res.companyAuth.error } : null,
      );
    } catch (error) {
      setCompanyFeedback({
        tone: "error",
        message: error instanceof Error ? error.message : "取消企业微信登录失败，请重试。",
      });
    } finally {
      setCompanyBusy(false);
    }
  };

  const handleSyncCompanyModels = async () => {
    if (companyBusy) return;
    setCompanyBusy(true);
    setCompanyFeedback(null);
    try {
      const res = await syncCompanyModels();
      const outcome = resolveCompanySyncOutcome(res);
      applyAuthoritativeState(res.state);
      if (!outcome.ok) {
        const message = outcome.error ?? "同步公司模型失败，请重试。";
        if (!hasCompanyAccess(res.state)) {
          setCompanyFeedback(null);
          setCompanyLogoutOpen(false);
          toastManager.add({
            type: "error",
            title: "同步失败",
            description: message,
          });
        } else {
          setCompanyFeedback({ tone: "error", message });
        }
      } else if (res.models.length > 0) {
        setCompanyFeedback({
          tone: "success",
          message: `已同步 ${res.models.length} 个公司团队模型。`,
        });
      } else {
        setCompanyFeedback({
          tone: "info",
          message: "本次同步未返回公司模型。",
        });
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : "同步公司模型失败，请重试。";
      const refreshed = await loadModelChannels(new AbortController().signal).catch(() => null);
      if (refreshed) {
        applyAuthoritativeState(refreshed);
        if (!hasCompanyAccess(refreshed)) {
          setCompanyFeedback(null);
          setCompanyLogoutOpen(false);
          toastManager.add({
            type: "error",
            title: "同步失败",
            description: message,
          });
          return;
        }
      }
      setCompanyFeedback({
        tone: "error",
        message,
      });
    } finally {
      setCompanyBusy(false);
    }
  };

  const runCompanyLogout = async (mode: "logout" | "return-badge") => {
    if (companyBusy) return;
    const returningBadge = mode === "return-badge";
    setCompanyBusy(true);
    setCompanyFeedback(null);
    try {
      const res = await channelsApi<{ readonly state: ModelChannelsStateView }>("company/logout", {
        method: "POST",
        body: returningBadge ? { onlyWhenSignedOut: true } : {},
      });
      applyAuthoritativeState(res.state);
      setCompanyLogoutOpen(false);
      if (!hasCompanyAccess(res.state)) {
        setCompanyFeedback(null);
        toastManager.add({
          type: "info",
          title: returningBadge ? "已交还工牌" : "已退出登录",
          description: returningBadge
            ? "已收起公司渠道入口。"
            : "已清除本机登录凭据并断开原渠道。",
        });
      } else {
        setCompanyFeedback(
          res.state.companyAuth.error
            ? { tone: "error", message: res.state.companyAuth.error }
            : {
                tone: "info",
                message: returningBadge
                  ? "已收起公司渠道入口。"
                  : "已清除本机公司登录凭据并断开公司团队渠道。",
              },
        );
      }
    } catch (error) {
      const message =
        error instanceof Error
          ? error.message
          : returningBadge
            ? "交还工牌失败，请重试。"
            : "退出公司登录失败，请重试。";
      setCompanyLogoutOpen(false);
      const refreshed = await loadModelChannels(new AbortController().signal).catch(() => null);
      if (refreshed) {
        applyAuthoritativeState(refreshed);
        if (!hasCompanyAccess(refreshed)) {
          setCompanyFeedback(null);
          toastManager.add({
            type: "error",
            title: returningBadge ? "交还工牌未完全保存" : "退出登录未完全保存",
            description: message,
          });
          return;
        }
      }
      setCompanyFeedback({
        tone: "error",
        message,
      });
    } finally {
      setCompanyBusy(false);
    }
  };

  const handleConfirmCompanyLogout = () => runCompanyLogout("logout");
  const handleReturnCompanyBadge = () => runCompanyLogout("return-badge");

  // ============================================================================
  // Channel Quick Actions (Toggle, Test, Quota, Delete, OAuth Logout)
  // ============================================================================

  const handleToggleChannelEnabled = async (channel: RedactedChannelView, enabled: boolean) => {
    setChannelActionError(null);
    try {
      const res = await channelsApi<{ readonly state: ModelChannelsStateView }>("update", {
        method: "POST",
        body: { id: channel.id, enabled },
      });
      applyAuthoritativeState(res.state);
    } catch (error) {
      setChannelActionError(error instanceof Error ? error.message : "更新渠道状态失败");
    }
  };

  const handleToggleChannelModel = async (
    channel: RedactedChannelView,
    modelId: string,
    enabled: boolean,
  ) => {
    setChannelActionError(null);
    const nextModels = channel.models.map((m) => (m.id === modelId ? { ...m, enabled } : m));
    try {
      const res = await channelsApi<{ readonly state: ModelChannelsStateView }>("update", {
        method: "POST",
        body: { id: channel.id, models: nextModels },
      });
      applyAuthoritativeState(res.state);
    } catch (error) {
      setChannelActionError(error instanceof Error ? error.message : "更新模型启用状态失败");
    }
  };

  const handleTestChannel = async (channel: RedactedChannelView) => {
    if (testingIds[channel.id]) return;
    setTestingIds((prev) => ({ ...prev, [channel.id]: true }));
    setChannelActionError(null);
    try {
      const res = await channelsApi<ChannelTestResultView>("test", {
        method: "POST",
        body: { id: channel.id },
      });
      setTestResults((prev) => ({ ...prev, [channel.id]: res }));
    } catch (error) {
      setTestResults((prev) => ({
        ...prev,
        [channel.id]: {
          success: false,
          message: error instanceof Error ? error.message : "连接测试失败",
        },
      }));
    } finally {
      setTestingIds((prev) => {
        if (!prev[channel.id]) return prev;
        const next = { ...prev };
        delete next[channel.id];
        return next;
      });
    }
  };

  const handleQueryQuota = async (channel: RedactedChannelView) => {
    if (quotaLoadingIds[channel.id]) return;
    setQuotaLoadingIds((prev) => ({ ...prev, [channel.id]: true }));
    try {
      const res = await channelsApi<{ readonly quota: ChannelPlanQuotaView }>("quota", {
        method: "POST",
        body: { id: channel.id },
      });
      setQuotas((prev) => ({ ...prev, [channel.id]: res.quota }));
    } catch (error) {
      setQuotas((prev) => ({
        ...prev,
        [channel.id]: {
          supported: false,
          provider: channel.provider,
          windows: [],
          updatedAt: Date.now(),
          error: error instanceof Error ? error.message : "查询额度失败",
        },
      }));
    } finally {
      setQuotaLoadingIds((prev) => {
        if (!prev[channel.id]) return prev;
        const next = { ...prev };
        delete next[channel.id];
        return next;
      });
    }
  };

  const handleConfirmDeleteChannel = async () => {
    if (!deleteTarget) return;
    setDeleteBusy(true);
    setChannelActionError(null);
    try {
      const res = await channelsApi<{ readonly state: ModelChannelsStateView }>("delete", {
        method: "POST",
        body: { id: deleteTarget.id },
      });
      applyAuthoritativeState(res.state);
      setDeleteTarget(null);
    } catch (error) {
      setChannelActionError(error instanceof Error ? error.message : "删除渠道失败");
      setDeleteTarget(null);
    }
    setDeleteBusy(false);
  };

  const handleLogoutOAuthChannel = async (channel: RedactedChannelView) => {
    setChannelActionError(null);
    try {
      const res = await channelsApi<{ readonly state: ModelChannelsStateView }>("oauth/logout", {
        method: "POST",
        body: { id: channel.id },
      });
      applyAuthoritativeState(res.state);
    } catch (error) {
      setChannelActionError(error instanceof Error ? error.message : "退出订阅登录失败");
    }
  };

  // ============================================================================
  // Add / Edit Member Channel Form Dialog
  // ============================================================================

  const openCreateDialog = (initialProvider = "anthropic") => {
    formRequestEpochRef.current += 1;
    setFormTesting(false);
    setFormFetching(false);
    const spec = catalogByType.get(initialProvider) ?? selectableProviders[0];
    const providerType = spec?.type ?? initialProvider;
    const nextDraft: ChannelFormDraft = {
      mode: "create",
      hasCredentials: false,
      name: spec?.labelZh ?? "",
      provider: providerType,
      baseUrl: spec?.defaultBaseUrl ?? "",
      apiKey: "",
      zhipuOrg: "",
      zhipuProject: "",
      enterpriseUrl: "",
      enabled: true,
      mixEnabled: false,
      models: (spec?.presetModels ?? []).map((m) => ({
        id: m.id,
        name: m.name,
        enabled: m.enabled,
        source: "preset",
      })),
    };
    initialDraftSnapshotRef.current = JSON.stringify(nextDraft);
    setDraft(nextDraft);
    setFormTestResult(null);
    setFormError(null);
    setModelSearch("");
    setCustomModelId("");
    setFormDiscardArmed(false);
    setFormOpen(true);
  };

  const openEditDialog = (channel: RedactedChannelView) => {
    formRequestEpochRef.current += 1;
    setFormTesting(false);
    setFormFetching(false);
    const nextDraft: ChannelFormDraft = {
      mode: "edit",
      channelId: channel.id,
      hasCredentials: channel.hasCredentials,
      name: channel.name,
      provider: channel.provider,
      baseUrl: channel.baseUrl,
      apiKey: "",
      zhipuOrg: "",
      zhipuProject: "",
      enterpriseUrl: channel.enterpriseUrl ?? "",
      enabled: channel.enabled,
      mixEnabled: channel.mixEnabled,
      models: channel.models.map((m) => ({ ...m })),
    };
    initialDraftSnapshotRef.current = JSON.stringify(nextDraft);
    setDraft(nextDraft);
    setFormTestResult(null);
    setFormError(null);
    setModelSearch("");
    setCustomModelId("");
    setFormDiscardArmed(false);
    setFormOpen(true);
  };

  const isFormDirty = () =>
    draft !== null &&
    initialDraftSnapshotRef.current !== null &&
    JSON.stringify(draft) !== initialDraftSnapshotRef.current;

  const resetFormDialog = () => {
    formRequestEpochRef.current += 1;
    setFormTesting(false);
    setFormFetching(false);
    setFormTestResult(null);
    setFormError(null);
    setFormOpen(false);
    setDraft(null);
    setFormDiscardArmed(false);
    initialDraftSnapshotRef.current = null;
  };

  const requestCloseForm = () => {
    if (!formOpen) return;
    if (formDiscardArmed || !isFormDirty()) {
      resetFormDialog();
      return;
    }
    setFormDiscardArmed(true);
  };

  const handleDraftProviderChange = (nextProvider: string) => {
    if (!draft) return;
    formRequestEpochRef.current += 1;
    setFormTesting(false);
    setFormFetching(false);
    const spec = catalogByType.get(nextProvider);
    const prevSpec = catalogByType.get(draft.provider);
    const shouldReplaceName = !draft.name.trim() || draft.name === prevSpec?.labelZh;
    setDraft({
      ...draft,
      provider: nextProvider,
      name: shouldReplaceName ? (spec?.labelZh ?? nextProvider) : draft.name,
      baseUrl: spec?.defaultBaseUrl ?? "",
      models: (spec?.presetModels ?? []).map((m) => ({
        id: m.id,
        name: m.name,
        enabled: m.enabled,
        source: "preset",
      })),
    });
    setFormTestResult(null);
    setFormError(null);
  };

  const buildCredentialPayload = (d: ChannelFormDraft) => {
    if (d.provider === "zhipu-coding-team") {
      if (!d.apiKey.trim()) return {};
      return {
        zhipuTeam: {
          apiKey: d.apiKey.trim(),
          ...(d.zhipuOrg.trim() ? { organization: d.zhipuOrg.trim() } : {}),
          ...(d.zhipuProject.trim() ? { project: d.zhipuProject.trim() } : {}),
        },
      };
    }
    return d.apiKey.trim() ? { apiKey: d.apiKey.trim() } : {};
  };

  const handleFormTestConnection = async () => {
    if (!draft || formTesting) return;
    const epoch = formRequestEpochRef.current;
    setFormTesting(true);
    setFormTestResult(null);
    setFormError(null);
    try {
      const res = await channelsApi<ChannelTestResultView>("test", {
        method: "POST",
        body: {
          ...(draft.channelId ? { channelId: draft.channelId } : {}),
          provider: draft.provider,
          baseUrl: draft.baseUrl,
          models: draft.models,
          ...buildCredentialPayload(draft),
        },
      });
      if (formRequestEpochRef.current !== epoch) return;
      setFormTestResult(res);
    } catch (error) {
      if (formRequestEpochRef.current !== epoch) return;
      setFormTestResult({
        success: false,
        message: error instanceof Error ? error.message : "连接测试失败",
      });
    } finally {
      if (formRequestEpochRef.current === epoch) {
        setFormTesting(false);
      }
    }
  };

  const handleFormFetchModels = async () => {
    if (!draft || formFetching) return;
    const epoch = formRequestEpochRef.current;
    setFormFetching(true);
    setFormError(null);
    try {
      const res = await channelsApi<{
        readonly success: boolean;
        readonly message: string;
        readonly models: ReadonlyArray<ChannelModelView>;
      }>("fetch-models", {
        method: "POST",
        body: {
          ...(draft.channelId ? { channelId: draft.channelId } : {}),
          provider: draft.provider,
          baseUrl: draft.baseUrl,
          ...buildCredentialPayload(draft),
        },
      });
      if (formRequestEpochRef.current !== epoch) return;
      if (!res.success) {
        setFormError(res.message);
        return;
      }
      setDraft((current) => {
        if (!current) return current;
        const existingEnabled = new Map(current.models.map((m) => [m.id, m.enabled]));
        const merged: ChannelModelView[] = res.models.map((m, idx) => ({
          ...m,
          enabled: existingEnabled.has(m.id)
            ? Boolean(existingEnabled.get(m.id))
            : m.enabled || (existingEnabled.size === 0 && idx === 0),
        }));
        for (const m of current.models) {
          if (m.source === "manual" && !merged.some((item) => item.id === m.id)) {
            merged.push(m);
          }
        }
        return { ...current, models: merged };
      });
      setFormTestResult({ success: true, message: res.message });
    } catch (error) {
      if (formRequestEpochRef.current !== epoch) return;
      setFormError(error instanceof Error ? error.message : "拉取模型列表失败");
    } finally {
      if (formRequestEpochRef.current === epoch) {
        setFormFetching(false);
      }
    }
  };

  const handleAddCustomModel = () => {
    if (!draft) return;
    const id = customModelId.trim();
    if (!id) return;
    if (draft.models.some((m) => m.id.toLowerCase() === id.toLowerCase())) {
      setCustomModelId("");
      return;
    }
    setDraft({
      ...draft,
      models: [{ id, name: id, enabled: true, source: "manual" }, ...draft.models],
    });
    setCustomModelId("");
  };

  const handleSaveForm = async () => {
    if (!draft) return;
    setFormSaving(true);
    setFormError(null);
    try {
      const payload = {
        ...(draft.channelId ? { id: draft.channelId } : {}),
        name: draft.name.trim(),
        provider: draft.provider,
        baseUrl: draft.baseUrl.trim(),
        enabled: draft.enabled,
        mixEnabled: draft.mixEnabled,
        models: draft.models,
        ...(draft.enterpriseUrl.trim() ? { enterpriseUrl: draft.enterpriseUrl.trim() } : {}),
        ...buildCredentialPayload(draft),
      };
      const res = await channelsApi<{ readonly state: ModelChannelsStateView }>(
        draft.mode === "create" ? "create" : "update",
        { method: "POST", body: payload },
      );
      applyAuthoritativeState(res.state);
      resetFormDialog();
    } catch (error) {
      setFormError(error instanceof Error ? error.message : "保存渠道失败");
    }
    setFormSaving(false);
  };

  // ============================================================================
  // OAuth Subscription Login Dialog Actions
  // ============================================================================

  const openOAuthDialog = (provider: OAuthProviderId, channel?: RedactedChannelView) => {
    setOauthProvider(provider);
    setOauthTargetChannelId(channel?.id);
    setOauthEnterpriseUrl(channel?.enterpriseUrl ?? "");
    setOauthCodexMethod("browser");
    setOauthSession(null);
    setOauthManualInput("");
    setOauthError(null);
    setCopiedCode(false);
    setOauthDialogOpen(true);
  };

  const handleStartOAuthSession = async () => {
    setOauthStarting(true);
    setOauthError(null);
    try {
      const res = await channelsApi<{ readonly session: OAuthLoginSessionView }>("oauth/start", {
        method: "POST",
        body: {
          provider: oauthProvider,
          ...(oauthTargetChannelId ? { channelId: oauthTargetChannelId } : {}),
          ...(oauthProvider === "openai-codex" ? { method: oauthCodexMethod } : {}),
          ...(oauthProvider === "github-copilot" && oauthEnterpriseUrl.trim()
            ? { enterpriseUrl: oauthEnterpriseUrl.trim() }
            : {}),
        },
      });
      setOauthSession(res.session);
      if (res.session.authUrl) {
        openExternalUrl(res.session.authUrl);
      }
    } catch (error) {
      setOauthError(error instanceof Error ? error.message : "启动 OAuth 订阅登录失败");
    }
    setOauthStarting(false);
  };

  const handleSubmitOAuthManualCallback = async () => {
    if (!oauthSession || !oauthManualInput.trim()) return;
    setOauthError(null);
    try {
      await channelsApi("oauth/submit-callback", {
        method: "POST",
        body: { sessionId: oauthSession.sessionId, input: oauthManualInput.trim() },
      });
      setOauthManualInput("");
    } catch (error) {
      setOauthError(error instanceof Error ? error.message : "提交手动回调失败");
    }
  };

  const handleCancelOAuthSession = async () => {
    if (oauthSession) {
      await channelsApi("oauth/cancel", {
        method: "POST",
        body: { sessionId: oauthSession.sessionId },
      }).catch(() => undefined);
    }
    setOauthSession(null);
    setOauthDialogOpen(false);
  };

  const handleCopyUserCode = (code: string) => {
    void navigator.clipboard?.writeText(code).catch(() => undefined);
    setCopiedCode(true);
    window.setTimeout(() => setCopiedCode(false), 1800);
  };

  const draftSpec = draft ? catalogByType.get(draft.provider) : undefined;
  const draftIsOAuth = draftSpec?.category === "oauth";
  const filteredDraftModels = useMemo(() => {
    if (!draft) return [];
    const q = modelSearch.trim().toLowerCase();
    if (!q) return draft.models;
    return draft.models.filter(
      (m) => m.id.toLowerCase().includes(q) || m.name.toLowerCase().includes(q),
    );
  }, [draft, modelSearch]);

  const teamTotalModels = teamChannel?.models.length ?? 0;
  const teamEnabledModels = teamChannel?.models.filter((m) => m.enabled).length ?? 0;
  const teamChannelDisabled = Boolean(teamChannel && !teamChannel.enabled);
  const teamModelsAllOff = Boolean(
    teamChannel && teamChannel.enabled && teamTotalModels > 0 && teamEnabledModels === 0,
  );
  const hasActiveTeamModels = Boolean(teamChannel && teamChannel.enabled && teamEnabledModels > 0);
  const hasMemberChannels = memberChannels.length > 0;

  const zeroChannelDescription = !companyEligible
    ? hasMemberChannels
      ? "请开启下方个人渠道中的模型，或添加新的个人渠道。"
      : "请添加个人 API 密钥或订阅渠道后开始对话。"
    : companyPhase === "waiting" || companyPhase === "connecting"
      ? "正在完成公司账号登录，也可以先添加个人渠道。"
      : teamChannelDisabled || teamModelsAllOff
        ? "请打开下方团队渠道或模型开关，也可添加个人渠道。"
        : companyPhase === "signed-in"
          ? "可在下方同步公司模型，或添加个人渠道。"
          : hasMemberChannels
            ? "请开启下方个人渠道中的模型，也可登录公司团队渠道。"
            : "可在下方登录公司团队渠道，或添加个人 API / 订阅渠道。";

  const companyAuthDescription =
    companyPhase === "signed-in"
      ? hasActiveTeamModels
        ? `已启用 ${teamEnabledModels} 个公司模型 · 凭据受本机系统钥匙串保护`
        : teamChannelDisabled
          ? "公司团队渠道已关闭，可在下方重新开启 · 凭据受本机系统钥匙串保护"
          : teamModelsAllOff
            ? "公司团队模型均已关闭，可在下方开启 · 凭据受本机系统钥匙串保护"
            : "尚未获取到公司模型 · 凭据受本机系统钥匙串保护"
      : companyPhase === "waiting"
        ? "已打开浏览器，等待企业微信扫码完成"
        : companyPhase === "connecting"
          ? "正在验证企业身份并获取公司模型..."
          : "通过企业微信扫码登录公司团队渠道 · 凭据仅存于本机系统钥匙串";

  const visibleCompanyFeedback = companyBusy ? null : companyFeedback;

  return (
    <SettingsPageContainer>
      {loading && !state ? (
        <div className="flex items-center gap-2 py-8 text-sm text-muted-foreground">
          <Loader2Icon className="size-4 motion-safe:animate-spin" />
          <span>正在加载模型渠道配置...</span>
        </div>
      ) : null}

      {loadError ? (
        <div
          role="alert"
          className="mb-4 rounded-xl border border-destructive/40 bg-destructive/10 px-4 py-3 text-sm text-destructive-foreground wrap-anywhere"
        >
          {loadError}
        </div>
      ) : null}

      {state?.zeroChannelState ? (
        <div
          data-testid="zero-channel-onboarding-card"
          className="mb-5 min-w-0 rounded-xl border border-warning/40 bg-warning/10 p-4"
        >
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="min-w-0 flex-[1_1_15rem] space-y-1">
              <div className="flex items-start gap-2 text-sm font-semibold text-foreground">
                <SparklesIcon className="mt-0.5 size-4 shrink-0 text-warning-foreground" />
                <span className="min-w-0 wrap-anywhere">还没有启用模型</span>
              </div>
              <p className="min-w-0 text-xs leading-relaxed text-muted-foreground wrap-anywhere">
                {zeroChannelDescription}
              </p>
            </div>
            <Button size="sm" variant="outline" onClick={() => openCreateDialog("anthropic")}>
              <PlusIcon className="size-3.5" />
              添加个人渠道
            </Button>
          </div>
        </div>
      ) : null}

      {companyEligible ? (
        <SettingsSection id="company-team-channel" title="公司团队渠道" className="min-w-0">
        <SettingsRow
          className="min-w-0 [&_h3]:min-w-0 [&_h3]:wrap-anywhere [&_p]:wrap-anywhere"
          title={
            companyPhase === "signed-in" && state?.companyAuth.member
              ? `${state.companyAuth.member.name}（${state.companyAuth.member.username}）`
              : "小瞳 Work 团队账号"
          }
          description={companyAuthDescription}
        >
          <div className="mt-2.5 flex flex-wrap items-center gap-2 pb-2">
            {companyPhase === "signed-in" ? (
              <>
                <Badge role="status" variant="success">
                  <ShieldCheckIcon className="size-3 shrink-0" />
                  已登录
                </Badge>
                <Button
                  size="sm"
                  variant={!teamChannel || teamTotalModels === 0 ? "default" : "outline"}
                  aria-busy={companyBusy}
                  disabled={companyBusy}
                  onClick={() => void handleSyncCompanyModels()}
                >
                  <RefreshCwIcon className={companyBusy ? "size-3.5 motion-safe:animate-spin" : "size-3.5"} />
                  同步模型
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={companyBusy}
                  onClick={() => setCompanyLogoutOpen(true)}
                >
                  <LogOutIcon className="size-3.5" />
                  退出登录
                </Button>
              </>
            ) : companyPhase === "waiting" || companyPhase === "connecting" ? (
              <>
                <Badge role="status" variant="info">
                  <Loader2Icon className="size-3 shrink-0 motion-safe:animate-spin" />
                  {companyPhase === "connecting" ? "连接中" : "等待扫码"}
                </Badge>
                {state?.companyAuth.authUrl?.trim() ? (
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => openExternalUrl(state.companyAuth.authUrl!.trim())}
                  >
                    <ExternalLinkIcon className="size-3.5" />
                    重新打开浏览器
                  </Button>
                ) : null}
                <Button
                  size="sm"
                  variant="outline"
                  aria-busy={companyBusy}
                  disabled={companyBusy}
                  onClick={() => void handleCancelCompanyLogin()}
                >
                  取消登录
                </Button>
              </>
            ) : (
              <>
                <Button
                  size="sm"
                  variant="default"
                  aria-busy={companyBusy}
                  disabled={companyBusy}
                  onClick={() => void handleStartCompanyLogin()}
                >
                  <Building2Icon className="size-3.5" />
                  企业微信扫码登录
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  className="text-muted-foreground hover:text-foreground"
                  data-testid="company-return-badge-btn"
                  aria-busy={companyBusy}
                  disabled={companyBusy}
                  onClick={() => void handleReturnCompanyBadge()}
                >
                  交还工牌
                </Button>
              </>
            )}
          </div>
        </SettingsRow>

        {visibleCompanyFeedback?.tone === "success" ? (
          <div
            role="status"
            data-testid="company-auth-notice"
            className="mx-4 mb-3 flex min-w-0 items-start gap-2 rounded-lg border border-success/35 bg-success/10 px-3 py-2 text-xs text-success-foreground"
          >
            <CheckCircle2Icon className="mt-0.5 size-3.5 shrink-0" />
            <p className="min-w-0 flex-1 wrap-anywhere">{visibleCompanyFeedback.message}</p>
          </div>
        ) : visibleCompanyFeedback?.tone === "info" ? (
          <div
            role="status"
            data-testid="company-auth-notice"
            className="mx-4 mb-3 rounded-lg border border-border/70 bg-muted/40 px-3 py-2 text-xs text-muted-foreground wrap-anywhere"
          >
            {visibleCompanyFeedback.message}
          </div>
        ) : visibleCompanyFeedback?.tone === "error" ? (
          <div
            role="alert"
            data-testid="company-auth-error"
            className="mx-4 mb-3 rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive-foreground"
          >
            <div className="flex min-w-0 items-start gap-2">
              <AlertTriangleIcon className="mt-0.5 size-3.5 shrink-0" />
              <div className="min-w-0 flex-1 space-y-1">
                <p className="min-w-0 wrap-anywhere">{visibleCompanyFeedback.message}</p>
                {visibleCompanyFeedback.portConflict ? (
                  <p className="min-w-0 wrap-anywhere text-muted-foreground">
                    提示：请先关闭旧版 Electron 小瞳 Work 或其他占用本机 49160 端口的程序后再点击重试。
                  </p>
                ) : null}
              </div>
            </div>
          </div>
        ) : null}

        {teamChannel ? (
          <div
            data-testid="company-team-channel-card"
            className="mx-4 mb-4 min-w-0 rounded-xl border border-border/70 bg-card/50 p-4"
          >
            <div className="space-y-1.5">
              <div className="flex items-start justify-between gap-3">
                <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
                  <span className="min-w-0 max-w-full wrap-anywhere text-sm font-semibold">
                    {teamChannel.name}
                  </span>
                  <Badge variant="info">
                    <LockIcon className="size-3 shrink-0" />
                    企业统一管理
                  </Badge>
                  {!teamChannel.enabled ? <Badge variant="secondary">已关闭</Badge> : null}
                  <Badge variant="secondary">
                    已启用 <span className="xtwork-tabular">{teamEnabledModels} / {teamTotalModels}</span> 个模型
                  </Badge>
                </div>
                <div className="shrink-0 pt-0.5">
                  <Switch
                    aria-label="启用公司团队渠道"
                    checked={teamChannel.enabled}
                    onCheckedChange={(checked) => void handleToggleChannelEnabled(teamChannel, checked)}
                  />
                </div>
              </div>
              <p className="min-w-0 wrap-anywhere text-xs text-muted-foreground">
                服务地址：{teamChannel.baseUrl}（地址、密钥与删除由企业账号锁定，仅支持开关模型）
              </p>
            </div>

            {teamChannel.models.length > 0 ? (
              <div className="mt-3 grid grid-cols-1 gap-2 border-t border-border/50 pt-3 sm:grid-cols-2">
                {teamChannel.models.map((model) => (
                  <div
                    key={model.id}
                    className="flex min-w-0 items-center justify-between gap-2 rounded-lg border border-border/50 bg-background/60 px-3 py-2 text-xs"
                  >
                    <div className="min-w-0 flex-1 wrap-anywhere">
                      <span className="font-medium text-foreground">{model.name}</span>
                      {model.name !== model.id ? (
                        <span className="ml-1.5 text-muted-foreground">{model.id}</span>
                      ) : null}
                    </div>
                    <Switch
                      size="sm"
                      className="shrink-0"
                      aria-label={`启用公司模型 ${model.id}`}
                      checked={model.enabled}
                      onCheckedChange={(checked) =>
                        void handleToggleChannelModel(teamChannel, model.id, checked)
                      }
                    />
                  </div>
                ))}
              </div>
            ) : null}
          </div>
        ) : null}
        </SettingsSection>
      ) : null}

      <SettingsSection
        id="member-model-channels"
        title="个人模型渠道（19 类供应商与订阅登录）"
      >
        <p className="px-4 pt-3 text-xs leading-relaxed text-muted-foreground">
          支持 Anthropic、OpenAI、DeepSeek、Google Gemini、Kimi、智谱、豆包、MiniMax、通义千问、小米
          MiMo、自定义端点，以及 ChatGPT Codex / GitHub Copilot / xAI 订阅 OAuth 登录。
        </p>
        <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-3">
          <div className="flex flex-wrap items-center gap-2">
            <Button size="sm" variant="default" onClick={() => openCreateDialog("anthropic")}>
              <PlusIcon className="size-3.5" />
              添加 API 渠道
            </Button>
            <Button
              size="sm"
              variant="outline"
              onClick={() => openOAuthDialog("openai-codex")}
            >
              <ModelProviderIcon provider="openai-codex" className="size-3.5" />
              ChatGPT Codex 订阅
            </Button>
            <Button
              size="sm"
              variant="outline"
              onClick={() => openOAuthDialog("github-copilot")}
            >
              <ModelProviderIcon provider="github-copilot" className="size-3.5" />
              GitHub Copilot 订阅
            </Button>
            <Button size="sm" variant="outline" onClick={() => openOAuthDialog("xai")}>
              <ModelProviderIcon provider="xai" className="size-3.5" />
              xAI Grok 订阅
            </Button>
          </div>
          {state ? (
            <Badge variant="outline">
              目录版本 {state.catalogVersion} · 可用模型 {state.enabledModelCount} 个
            </Badge>
          ) : null}
        </div>

        {channelActionError ? (
          <div
            role="alert"
            data-testid="channel-action-error"
            className="mx-4 mb-3 rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive-foreground"
          >
            {channelActionError}
          </div>
        ) : null}

        {memberChannels.length === 0 ? (
          <div className="mx-4 mb-4 rounded-xl border border-dashed border-border/70 px-4 py-6 text-center text-xs text-muted-foreground">
            暂未添加个人模型渠道。点击上方「添加 API 渠道」或任一 OAuth 订阅按钮开始配置。
          </div>
        ) : (
          <div className="space-y-3 px-4 pb-4">
            {memberChannels.map((channel) => {
              const spec = catalogByType.get(channel.provider);
              const isOAuth = spec?.category === "oauth";
              const testResult = testResults[channel.id];
              const quota = quotas[channel.id];
              const enabledCount = channel.models.filter((m) => m.enabled).length;

              return (
                <div
                  key={channel.id}
                  data-testid={`channel-card-${channel.id}`}
                  className="min-w-0 rounded-xl border border-border/70 bg-card/50 p-4"
                >
                  <div className="space-y-2.5">
                    <div className="space-y-1.5">
                      <div className="flex items-start justify-between gap-3">
                        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
                          <ModelProviderIcon provider={channel.provider} className="size-4 shrink-0" />
                          <span className="min-w-0 max-w-full wrap-anywhere text-sm font-semibold text-foreground">
                            {channel.name}
                          </span>
                          <Badge className="max-w-full" variant="secondary">
                            {spec?.labelZh ?? channel.provider}
                          </Badge>
                          {spec ? (
                            <Badge variant="outline">{formatProtocolBadge(spec.api)}</Badge>
                          ) : null}
                          <Badge
                            className="h-auto max-w-full py-0.5 text-left whitespace-normal wrap-anywhere"
                            variant={channel.hasCredentials ? "success" : "warning"}
                          >
                            <KeyRoundIcon className="size-3 shrink-0" />
                            <span>
                              {channel.hasCredentials
                                ? isOAuth
                                  ? `已订阅${channel.accountLabel ? ` · ${channel.accountLabel}` : ""}`
                                  : "密钥已加密保存"
                                : "未配置凭据"}
                            </span>
                          </Badge>
                          {channel.mixEnabled ? <Badge variant="outline">Mix</Badge> : null}
                        </div>
                        <div className="shrink-0 pt-0.5">
                          <Switch
                            aria-label={`启用渠道 ${channel.name}`}
                            checked={channel.enabled}
                            onCheckedChange={(checked) =>
                              void handleToggleChannelEnabled(channel, checked)
                            }
                          />
                        </div>
                      </div>
                      <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 text-xs text-muted-foreground">
                        <span className="min-w-0 wrap-anywhere">
                          {channel.baseUrl || (isOAuth ? "通过本机安全代理网关路由" : "使用默认地址")}
                        </span>
                        <span className="shrink-0">
                          已启用 <span className="xtwork-tabular">{enabledCount} / {channel.models.length}</span> 个模型
                        </span>
                      </div>
                    </div>

                    <div className="grid grid-cols-2 gap-1.5 min-[350px]:flex min-[350px]:flex-wrap min-[350px]:items-center min-[350px]:gap-1 sm:gap-1.5 max-sm:[&>button]:px-1.5">
                      <Button
                        size="xs"
                        variant="outline"
                        aria-busy={Boolean(testingIds[channel.id])}
                        disabled={Boolean(testingIds[channel.id])}
                        onClick={() => void handleTestChannel(channel)}
                      >
                        {testingIds[channel.id] ? (
                          <Loader2Icon className="size-3 motion-safe:animate-spin" />
                        ) : (
                          <CheckCircle2Icon className="size-3" />
                        )}
                        测试
                      </Button>
                      {spec?.supportsPlanQuota ? (
                        <Button
                          size="xs"
                          variant="outline"
                          aria-busy={Boolean(quotaLoadingIds[channel.id])}
                          disabled={Boolean(quotaLoadingIds[channel.id])}
                          onClick={() => void handleQueryQuota(channel)}
                        >
                          {quotaLoadingIds[channel.id] ? (
                            <Loader2Icon className="size-3 motion-safe:animate-spin" />
                          ) : (
                            <GaugeIcon className="size-3" />
                          )}
                          额度
                        </Button>
                      ) : null}
                      {isOAuth && spec?.oauthProvider ? (
                        <>
                          <Button
                            size="xs"
                            variant="outline"
                            onClick={() => openOAuthDialog(spec.oauthProvider!, channel)}
                          >
                            {channel.hasCredentials ? "重新登录" : "订阅登录"}
                          </Button>
                          {channel.hasCredentials ? (
                            <Button
                              size="xs"
                              variant="outline"
                              onClick={() => void handleLogoutOAuthChannel(channel)}
                            >
                              退出订阅
                            </Button>
                          ) : null}
                        </>
                      ) : null}
                      <Button
                        size="xs"
                        variant="outline"
                        aria-label={`编辑渠道 ${channel.name}`}
                        onClick={() => openEditDialog(channel)}
                      >
                        <PencilIcon className="size-3" />
                        编辑
                      </Button>
                      <Button
                        size="xs"
                        variant="outline"
                        aria-label={`删除渠道 ${channel.name}`}
                        onClick={() => setDeleteTarget(channel)}
                      >
                        <Trash2Icon className="size-3" />
                        删除
                      </Button>
                    </div>
                  </div>

                  {channel.provider === "github-copilot" &&
                  channel.hasCredentials &&
                  Array.isArray(channel.availableModelIds) &&
                  channel.availableModelIds.length === 0 ? (
                    <div
                      data-testid={`copilot-empty-allowlist-${channel.id}`}
                      className="mt-2.5 rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-warning-foreground"
                    >
                      当前 GitHub Copilot 组织或订阅策略未授权任何可用模型（availableModelIds 为空），请联系管理员在 Copilot 策略中启用模型后重试。
                    </div>
                  ) : null}

                  <div className="xtwork-collapse" data-open={testResult !== undefined && testResult !== null}>
                    <div className="xtwork-collapse-inner">
                      {testResult ? (
                        <div
                          role={testResult.success ? "status" : "alert"}
                          className={`mt-2.5 rounded-lg border px-3 py-1.5 text-xs wrap-anywhere ${
                            testResult.success
                              ? "border-success/30 bg-success/10 text-success-foreground"
                              : "border-destructive/30 bg-destructive/10 text-destructive-foreground"
                          }`}
                        >
                          {testResult.message}
                        </div>
                      ) : null}
                    </div>
                  </div>

                  <div className="xtwork-collapse" data-open={quota !== undefined && quota !== null}>
                    <div className="xtwork-collapse-inner">
                      {quota ? (
                        <div
                          data-testid={`channel-quota-${channel.id}`}
                          className="mt-2.5 rounded-lg border border-border/50 bg-background/60 p-3 text-xs"
                        >
                          {quota.supported && quota.windows.length > 0 ? (
                            <div className="space-y-2">
                              <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-0.5 font-medium">
                                <span className="min-w-0 wrap-anywhere">{quota.planName ?? "订阅额度"}</span>
                                <span className="xtwork-tabular shrink-0 text-muted-foreground">
                                  更新于 {formatResetTime(quota.updatedAt)}
                                </span>
                              </div>
                              {quota.windows.map((w, idx) => (
                                <div key={`${w.type}-${idx}`} className="space-y-1">
                                  <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-0.5">
                                    <span className="min-w-0 wrap-anywhere">{w.label}</span>
                                    <span className="xtwork-tabular shrink-0 font-medium">
                                      {w.remainingLabel ?? `剩余 ${w.remainingPercent}%`}
                                      {w.resetAt ? ` · 重置 ${formatResetTime(w.resetAt)}` : ""}
                                    </span>
                                  </div>
                                  {w.showProgress !== false ? (
                                    <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
                                      <div
                                        className="xtwork-tabular h-full rounded-full bg-primary transition-[width] duration-300 ease-(--xtwork-ease-out) motion-reduce:transition-none"
                                        style={{ width: `${Math.max(0, Math.min(100, w.remainingPercent))}%` }}
                                      />
                                    </div>
                                  ) : null}
                                </div>
                              ))}
                            </div>
                          ) : quota.error ? (
                            <p
                              role="alert"
                              className="rounded-md border border-destructive/25 bg-destructive/10 px-2.5 py-1.5 text-destructive-foreground wrap-anywhere"
                            >
                              {quota.error}
                            </p>
                          ) : (
                            <p className="text-muted-foreground">
                              {quota.message ?? "暂不支持额度查询"}
                            </p>
                          )}
                        </div>
                      ) : null}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </SettingsSection>

      {companyEligible ? (
        <AlertDialog open={companyLogoutOpen} onOpenChange={setCompanyLogoutOpen}>
          <AlertDialogPopup>
            <AlertDialogHeader>
              <AlertDialogTitle>确认退出公司团队账号？</AlertDialogTitle>
              <AlertDialogDescription>
                退出登录将按以下顺序执行：
                {"\n"}1. 优先从本机系统钥匙串校验删除已保存的公司凭据（若钥匙串删除失败，将保留当前登录状态并报错）；
                {"\n"}2. 立即从模型列表移除「小瞳 Work 团队模型」并尝试吊销本次 OIDC refresh_token；
                {"\n"}3. 说明：公司网关签发的长期 sk- API Key 仍受服务端生命周期管理，如需在服务端彻底作废，请联系管理员。
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogClose render={<Button variant="outline">取消</Button>} />
              <Button
                variant="destructive"
                disabled={companyBusy}
                onClick={() => void handleConfirmCompanyLogout()}
              >
                {companyBusy ? "正在退出..." : "确认退出登录"}
              </Button>
            </AlertDialogFooter>
          </AlertDialogPopup>
        </AlertDialog>
      ) : null}

      {/* ================================================================== */}
      {/* Delete Member Channel Confirmation Dialog                          */}
      {/* ================================================================== */}
      <AlertDialog
        open={deleteTarget !== null}
        onOpenChange={(open) => {
          if (!open) setDeleteTarget(null);
        }}
      >
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>删除渠道「{deleteTarget?.name}」？</AlertDialogTitle>
            <AlertDialogDescription>
              删除前将先从本机系统钥匙串校验清除该渠道的所有 API Key 或 OAuth 令牌。若钥匙串删除失败，将中止删除并保留原渠道。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="outline">取消</Button>} />
            <Button
              variant="destructive"
              disabled={deleteBusy}
              onClick={() => void handleConfirmDeleteChannel()}
            >
              {deleteBusy ? "正在删除..." : "确认删除"}
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>

      {/* ================================================================== */}
      {/* Add / Edit Channel Dialog                                          */}
      {/* ================================================================== */}
      <Dialog
        open={formOpen}
        onOpenChange={(open) => {
          if (open) {
            setFormOpen(true);
            return;
          }
          requestCloseForm();
        }}
      >
        <DialogPopup className="max-w-2xl">
          <DialogHeader>
            <DialogTitle>{draft?.mode === "edit" ? "编辑模型渠道" : "添加模型渠道"}</DialogTitle>
            <DialogDescription>
              所有 API Key 均为只写模式，直接加密存入本机系统钥匙串，不会回显也不会写入配置文件。
            </DialogDescription>
          </DialogHeader>
          {formDiscardArmed ? (
            <div
              role="alert"
              className="mx-6 mb-2 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-800 dark:text-amber-200"
            >
              <span className="font-medium">有未保存的修改，关闭后将丢失。</span>
              <span className="flex items-center gap-2">
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  onClick={() => setFormDiscardArmed(false)}
                >
                  继续编辑
                </Button>
                <Button
                  type="button"
                  size="xs"
                  variant="destructive"
                  onClick={() => resetFormDialog()}
                >
                  放弃修改
                </Button>
              </span>
            </div>
          ) : null}
          {draft ? (
            <DialogPanel>
              <div className="space-y-4">
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <div className="space-y-1.5 text-xs">
                    <span className="block font-medium text-foreground">供应商类型</span>
                    <Select
                      disabled={draft.mode === "edit"}
                      value={draft.provider}
                      onValueChange={(value) => {
                        if (typeof value === "string") handleDraftProviderChange(value);
                      }}
                    >
                      <SelectTrigger aria-label="供应商类型" className="w-full min-w-0">
                        <SelectValue className="flex min-w-0 items-center gap-2">
                          <ModelProviderIcon provider={draft.provider} className="size-4 shrink-0" />
                          <span className="truncate">{draftSpec?.labelZh ?? draft.provider}</span>
                        </SelectValue>
                      </SelectTrigger>
                      <SelectPopup align="start" alignItemWithTrigger={false} className="max-h-72">
                        {selectableProviders.map((spec) => (
                          <SelectItem key={spec.type} value={spec.type}>
                            <span className="flex min-w-0 items-center gap-2">
                              <ModelProviderIcon provider={spec.type} className="size-4 shrink-0" />
                              <span className="truncate">{spec.labelZh}</span>
                            </span>
                          </SelectItem>
                        ))}
                      </SelectPopup>
                    </Select>
                  </div>
                  <label className="block space-y-1.5 text-xs">
                    <span className="block font-medium text-foreground">渠道名称</span>
                    <Input
                      aria-label="渠道名称"
                      value={draft.name}
                      onChange={(e) => setDraft({ ...draft, name: e.target.value })}
                      placeholder="例如：我的 Claude API"
                    />
                  </label>
                </div>

                {draftSpec ? (
                  <p className="text-xs text-muted-foreground">
                    协议：{formatProtocolBadge(draftSpec.api)} · {draftSpec.verificationNote}
                  </p>
                ) : null}

                <div className="flex items-center justify-between gap-3 rounded-lg border border-border/60 px-3 py-2">
                  <div className="min-w-0 space-y-0.5">
                    <span className="block text-xs font-medium text-foreground">Mix 模式</span>
                    <span className="block text-xs text-muted-foreground">
                      启用后提供「混合」模型，按本渠道实测连通性与首字节延迟自动选择同协议模型；网络错误、408、429 或 5xx 会在响应开始前改试其他模型。
                    </span>
                  </div>
                  <Switch
                    data-testid="mix-mode-switch"
                    aria-label="启用 Mix 模式"
                    checked={draft.mixEnabled}
                    onCheckedChange={(checked) => setDraft({ ...draft, mixEnabled: checked })}
                  />
                </div>

                {!draftIsOAuth ? (
                  <>
                    <label className="block space-y-1.5 text-xs">
                      <span className="font-medium text-foreground">
                        {draftSpec?.urlMode === "full-endpoint"
                          ? "完整请求地址（Full Endpoint URL）"
                          : "接口地址（Base URL）"}
                      </span>
                      <Input
                        aria-label="接口地址"
                        value={draft.baseUrl}
                        onChange={(e) => setDraft({ ...draft, baseUrl: e.target.value })}
                        placeholder={draftSpec?.defaultBaseUrl || "https://api.example.com/v1"}
                      />
                    </label>

                    <label className="block space-y-1.5 text-xs">
                      <span className="font-medium text-foreground">API Key（只写，不回显）</span>
                      <Input
                        aria-label="API Key"
                        type="password"
                        autoComplete="new-password"
                        value={draft.apiKey}
                        onChange={(e) => setDraft({ ...draft, apiKey: e.target.value })}
                        placeholder={
                          draft.hasCredentials
                            ? "已安全保存在系统钥匙串；留空则保持不变"
                            : "输入你的 API Key（如 sk-...）"
                        }
                      />
                    </label>

                    {draft.provider === "zhipu-coding-team" ? (
                      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                        <label className="space-y-1.5 text-xs">
                          <span className="font-medium text-foreground">
                            组织 ID（bigmodel-organization）
                          </span>
                          <Input
                            aria-label="智谱组织 ID"
                            value={draft.zhipuOrg}
                            onChange={(e) => setDraft({ ...draft, zhipuOrg: e.target.value })}
                            placeholder="选填，留空则沿用已保存值"
                          />
                        </label>
                        <label className="space-y-1.5 text-xs">
                          <span className="font-medium text-foreground">
                            项目 ID（bigmodel-project）
                          </span>
                          <Input
                            aria-label="智谱项目 ID"
                            value={draft.zhipuProject}
                            onChange={(e) => setDraft({ ...draft, zhipuProject: e.target.value })}
                            placeholder="选填，留空则沿用已保存值"
                          />
                        </label>
                      </div>
                    ) : null}

                    <div className="flex flex-wrap items-center gap-2">
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        aria-busy={formTesting}
                        disabled={formTesting}
                        onClick={() => void handleFormTestConnection()}
                      >
                        {formTesting ? (
                          <Loader2Icon className="size-3.5 motion-safe:animate-spin" />
                        ) : (
                          <CheckCircle2Icon className="size-3.5" />
                        )}
                        测试连接
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        aria-busy={formFetching}
                        disabled={formFetching}
                        onClick={() => void handleFormFetchModels()}
                      >
                        {formFetching ? (
                          <Loader2Icon className="size-3.5 motion-safe:animate-spin" />
                        ) : (
                          <RefreshCwIcon className="size-3.5" />
                        )}
                        {draftSpec?.supportsFetchModels ? "拉取模型列表" : "加载预设模型"}
                      </Button>
                    </div>
                  </>
                ) : (
                  <div className="rounded-lg border border-border/60 bg-muted/40 p-3 text-xs text-muted-foreground">
                    该供应商使用 OAuth 订阅登录，请在外部渠道卡片或上方订阅登录按钮完成授权。
                  </div>
                )}

                {formTestResult ? (
                  <div
                    className={`xtwork-panel-enter-fade rounded-lg px-3 py-2 text-xs ${
                      formTestResult.success
                        ? "bg-success/10 text-success-foreground"
                        : "bg-destructive/10 text-destructive-foreground"
                    }`}
                  >
                    {formTestResult.message}
                  </div>
                ) : null}

                {formError ? (
                  <div
                    role="alert"
                    className="xtwork-panel-enter-fade rounded-lg bg-destructive/10 px-3 py-2 text-xs text-destructive-foreground"
                  >
                    {formError}
                  </div>
                ) : null}

                {/* Model list & custom model ID editor */}
                <div className="space-y-2 border-t border-border/60 pt-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-xs font-medium text-foreground">
                      模型列表（已启用 {draft.models.filter((m) => m.enabled).length} /{" "}
                      {draft.models.length}）
                    </span>
                    <div className="flex items-center gap-1.5">
                      <Input
                        aria-label="添加自定义模型 ID"
                        className="h-7 w-44 text-xs"
                        value={customModelId}
                        onChange={(e) => setCustomModelId(e.target.value)}
                        placeholder="自定义模型 ID"
                      />
                      <Button
                        type="button"
                        size="xs"
                        variant="outline"
                        onClick={handleAddCustomModel}
                      >
                        添加
                      </Button>
                    </div>
                  </div>

                  {draft.models.length > 4 ? (
                    <div className="relative">
                      <SearchIcon className="pointer-events-none absolute top-2 left-2.5 size-3.5 text-muted-foreground" />
                      <Input
                        aria-label="筛选模型"
                        className="h-8 pl-8 text-xs"
                        value={modelSearch}
                        onChange={(e) => setModelSearch(e.target.value)}
                        placeholder="搜索模型 ID 或名称..."
                      />
                    </div>
                  ) : null}

                  <div className="max-h-52 space-y-1.5 overflow-y-auto pr-1">
                    {filteredDraftModels.map((model) => (
                      <div
                        key={model.id}
                        className="flex items-center justify-between rounded-lg border border-border/50 px-3 py-1.5 text-xs"
                      >
                        <div className="min-w-0 truncate">
                          <span className="font-medium">{model.name}</span>
                          {model.name !== model.id ? (
                            <span className="ml-1.5 text-muted-foreground">{model.id}</span>
                          ) : null}
                        </div>
                        <Switch
                          size="sm"
                          aria-label={`选择模型 ${model.id}`}
                          checked={model.enabled}
                          onCheckedChange={(checked) =>
                            setDraft({
                              ...draft,
                              models: draft.models.map((item) =>
                                item.id === model.id ? { ...item, enabled: checked } : item,
                              ),
                            })
                          }
                        />
                      </div>
                    ))}
                  </div>
                </div>
              </div>
            </DialogPanel>
          ) : null}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => requestCloseForm()}>
              取消
            </Button>
            <Button
              disabled={formSaving || !draft}
              onClick={() => void handleSaveForm()}
            >
              {formSaving ? "保存中..." : "保存渠道"}
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>

      {/* ================================================================== */}
      {/* OAuth Subscription Login Dialog (Codex / GitHub Copilot / xAI)     */}
      {/* ================================================================== */}
      <Dialog
        open={oauthDialogOpen}
        onOpenChange={(open) => {
          if (!open) {
            void handleCancelOAuthSession();
          }
        }}
      >
        <DialogPopup className="max-w-lg">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <ModelProviderIcon provider={oauthProvider} className="size-4" />
              {oauthProvider === "openai-codex"
                ? "ChatGPT Subscription (Codex) OAuth 登录"
                : oauthProvider === "github-copilot"
                  ? "GitHub Copilot 订阅登录"
                  : "xAI Subscription (Grok) 订阅登录"}
            </DialogTitle>
            <DialogDescription>
              所有 OAuth 令牌均由本机安全代理托管并加密存储在系统钥匙串中，绝不暴露给底层子进程或前端页面。
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <div className="space-y-4">
              {!oauthSession ? (
                <>
                  {oauthProvider === "openai-codex" ? (
                    <div className="flex gap-2">
                      <Button
                        type="button"
                        size="sm"
                        variant={oauthCodexMethod === "browser" ? "default" : "outline"}
                        onClick={() => setOauthCodexMethod("browser")}
                      >
                        浏览器登录（推荐）
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant={oauthCodexMethod === "device_code" ? "default" : "outline"}
                        onClick={() => setOauthCodexMethod("device_code")}
                      >
                        设备码登录
                      </Button>
                    </div>
                  ) : null}

                  {oauthProvider === "github-copilot" ? (
                    <label className="block space-y-1.5 text-xs">
                      <span className="font-medium text-foreground">
                        GitHub Enterprise 域名（个人账号请留空）
                      </span>
                      <Input
                        aria-label="GitHub Enterprise 域名"
                        value={oauthEnterpriseUrl}
                        onChange={(e) => setOauthEnterpriseUrl(e.target.value)}
                        placeholder="例如：github.mycompany.com"
                      />
                    </label>
                  ) : null}

                  <Button
                    disabled={oauthStarting}
                    onClick={() => void handleStartOAuthSession()}
                  >
                    {oauthStarting ? (
                      <Loader2Icon className="size-4 motion-safe:animate-spin" />
                    ) : (
                      <ModelProviderIcon provider={oauthProvider} className="size-4" />
                    )}
                    开始授权登录
                  </Button>
                </>
              ) : oauthSession.phase === "succeeded" ? (
                <div
                  data-testid="oauth-login-succeeded"
                  className="rounded-xl border border-success/40 bg-success/10 p-4 text-xs text-success-foreground"
                >
                  <p className="font-semibold">订阅登录成功！</p>
                  <p className="mt-1">
                    账号：{oauthSession.accountLabel ?? "已认证"}
                    {oauthSession.availableModelCount !== undefined
                      ? ` · 已同步 ${oauthSession.availableModelCount} 个可用模型`
                      : ""}
                  </p>
                </div>
              ) : (
                <div className="space-y-3">
                  {oauthSession.userCode && oauthSession.verificationUri ? (
                    <div
                      data-testid="oauth-device-code-panel"
                      className="rounded-xl border border-border/70 bg-muted/40 p-4 text-center"
                    >
                      <p className="text-xs text-muted-foreground">
                        请打开下方验证页面，并输入一次性设备验证码：
                      </p>
                      <div className="my-3 flex items-center justify-center gap-2">
                        <code
                          data-testid="oauth-user-code"
                          className="rounded-lg bg-background px-4 py-2 font-mono text-xl font-bold tracking-widest"
                        >
                          {oauthSession.userCode}
                        </code>
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          onClick={() => handleCopyUserCode(oauthSession.userCode!)}
                        >
                          <CopyIcon className="size-3.5" />
                          {copiedCode ? "已复制" : "复制"}
                        </Button>
                      </div>
                      <div className="my-3 flex justify-center">
                        <QRCodeSvg
                          value={oauthSession.verificationUri}
                          size={140}
                          className="rounded-lg bg-white p-2"
                        />
                      </div>
                      <Button
                        type="button"
                        size="sm"
                        variant="default"
                        onClick={() => openExternalUrl(oauthSession.verificationUri!)}
                      >
                        <ExternalLinkIcon className="size-3.5" />
                        打开验证页面
                      </Button>
                    </div>
                  ) : null}

                  {oauthSession.authUrl && oauthSession.manualCallbackSupported ? (
                    <div className="space-y-2 rounded-xl border border-border/70 bg-muted/40 p-4 text-xs">
                      <p className="font-medium text-foreground">
                        已打开浏览器授权页，完成后会自动回跳。
                      </p>
                      <Button
                        type="button"
                        size="xs"
                        variant="outline"
                        onClick={() => openExternalUrl(oauthSession.authUrl!)}
                      >
                        <ExternalLinkIcon className="size-3" />
                        重新打开授权页
                      </Button>
                      <div className="pt-2">
                        <p className="mb-1.5 text-muted-foreground">
                          若本地 1455 回调端口被占用，请粘贴浏览器重定向后的完整回调 URL 或授权码：
                        </p>
                        <div className="flex gap-2">
                          <Input
                            aria-label="手动回调 URL 或授权码"
                            value={oauthManualInput}
                            onChange={(e) => setOauthManualInput(e.target.value)}
                            placeholder="http://localhost:1455/auth/callback?code=..."
                          />
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            onClick={() => void handleSubmitOAuthManualCallback()}
                          >
                            提交
                          </Button>
                        </div>
                      </div>
                    </div>
                  ) : null}

                  <div className="flex items-center gap-2 text-xs text-muted-foreground">
                    <Loader2Icon className="size-3.5 motion-safe:animate-spin" />
                    <span>
                      {oauthSession.phase === "exchanging"
                        ? "正在交换并加密保存订阅凭据..."
                        : "等待授权确认中..."}
                    </span>
                  </div>
                </div>
              )}

              {oauthError ? (
                <div
                  role="alert"
                  className="rounded-lg bg-destructive/10 px-3 py-2 text-xs text-destructive-foreground"
                >
                  {oauthError}
                </div>
              ) : null}
            </div>
          </DialogPanel>
          <DialogFooter>
            {oauthSession?.phase === "succeeded" ? (
              <Button onClick={() => setOauthDialogOpen(false)}>完成</Button>
            ) : (
              <Button variant="outline" onClick={() => void handleCancelOAuthSession()}>
                取消
              </Button>
            )}
          </DialogFooter>
        </DialogPopup>
      </Dialog>
    </SettingsPageContainer>
  );
}
