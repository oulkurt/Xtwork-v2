import {
  CheckCircle2Icon,
  ChevronDownIcon,
  Loader2Icon,
  RefreshCwIcon,
  SearchIcon,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { channelsApi } from "../xtwork/modelChannelsApi";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import "../xtwork/xtworkMotion.css";
import type {
  ChannelModelView,
  ChannelTestResultView,
  ModelChannelsStateView,
  ProviderCapabilitySpecView,
  RedactedChannelView,
} from "./XtworkModelChannelsSettings";
import { ModelProviderIcon } from "./XtworkModelProviderIcon";

export interface ChannelFormDraft {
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

export function formatProtocolBadge(api: string): string {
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

export function createChannelFormDraft(
  spec: ProviderCapabilitySpecView | undefined,
  fallbackProvider: string,
): ChannelFormDraft {
  const providerType = spec?.type ?? fallbackProvider;
  return {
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
}

export function createEditChannelFormDraft(channel: RedactedChannelView): ChannelFormDraft {
  return {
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
}

export function buildChannelCredentialPayload(d: ChannelFormDraft): Record<string, unknown> {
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
}

export interface ChannelFormController {
  readonly draft: ChannelFormDraft | null;
  readonly saving: boolean;
  readonly testing: boolean;
  readonly fetching: boolean;
  readonly testResult: ChannelTestResultView | null;
  readonly error: string | null;
  readonly modelSearch: string;
  readonly customModelId: string;
  readonly discardArmed: boolean;
  readonly setDraft: (
    next: ChannelFormDraft | null | ((current: ChannelFormDraft | null) => ChannelFormDraft | null),
  ) => void;
  readonly setModelSearch: (value: string) => void;
  readonly setCustomModelId: (value: string) => void;
  readonly setDiscardArmed: (armed: boolean) => void;
  readonly isDirty: () => boolean;
  readonly openCreate: (initialProvider?: string) => void;
  readonly openEdit: (channel: RedactedChannelView) => void;
  readonly reset: () => void;
  readonly handleProviderChange: (nextProvider: string) => void;
  readonly handleTestConnection: () => Promise<void>;
  readonly handleFetchModels: () => Promise<void>;
  readonly handleAddCustomModel: () => void;
  readonly handleSave: () => Promise<{
    readonly saved: boolean;
    readonly state?: ModelChannelsStateView;
    readonly channel?: RedactedChannelView;
  }>;
}

export function useChannelFormController(options: {
  readonly catalogByType: ReadonlyMap<string, ProviderCapabilitySpecView>;
  readonly selectableProviders: ReadonlyArray<ProviderCapabilitySpecView>;
  readonly onSaved: (state: ModelChannelsStateView, channel?: RedactedChannelView) => void;
}): ChannelFormController {
  const { catalogByType, selectableProviders, onSaved } = options;

  const [draft, setDraft] = useState<ChannelFormDraft | null>(null);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [fetching, setFetching] = useState(false);
  const [testResult, setTestResult] = useState<ChannelTestResultView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [modelSearch, setModelSearch] = useState("");
  const [customModelId, setCustomModelId] = useState("");
  const [discardArmed, setDiscardArmed] = useState(false);

  const initialDraftSnapshotRef = useRef<string | null>(null);
  const requestEpochRef = useRef(0);
  const savingRef = useRef(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      requestEpochRef.current += 1;
    };
  }, []);

  const setDraftGuarded = useCallback(
    (
      next:
        | ChannelFormDraft
        | null
        | ((current: ChannelFormDraft | null) => ChannelFormDraft | null),
    ) => {
      if (savingRef.current) return;
      setDraft(next);
    },
    [],
  );

  const setDiscardArmedGuarded = useCallback((armed: boolean) => {
    if (savingRef.current) return;
    setDiscardArmed(armed);
  }, []);

  const openCreate = useCallback(
    (initialProvider = "anthropic") => {
      if (savingRef.current) return;
      requestEpochRef.current += 1;
      setTesting(false);
      setFetching(false);
      const spec = catalogByType.get(initialProvider) ?? selectableProviders[0];
      const nextDraft = createChannelFormDraft(spec, initialProvider);
      initialDraftSnapshotRef.current = JSON.stringify(nextDraft);
      setDraft(nextDraft);
      setTestResult(null);
      setError(null);
      setModelSearch("");
      setCustomModelId("");
      setDiscardArmed(false);
    },
    [catalogByType, selectableProviders],
  );

  const openEdit = useCallback((channel: RedactedChannelView) => {
    if (savingRef.current) return;
    requestEpochRef.current += 1;
    setTesting(false);
    setFetching(false);
    const nextDraft = createEditChannelFormDraft(channel);
    initialDraftSnapshotRef.current = JSON.stringify(nextDraft);
    setDraft(nextDraft);
    setTestResult(null);
    setError(null);
    setModelSearch("");
    setCustomModelId("");
    setDiscardArmed(false);
  }, []);

  const reset = useCallback(() => {
    if (savingRef.current) return;
    requestEpochRef.current += 1;
    setTesting(false);
    setFetching(false);
    setTestResult(null);
    setError(null);
    setDraft(null);
    setDiscardArmed(false);
    initialDraftSnapshotRef.current = null;
  }, []);

  const isDirty = useCallback(
    () =>
      draft !== null &&
      initialDraftSnapshotRef.current !== null &&
      JSON.stringify(draft) !== initialDraftSnapshotRef.current,
    [draft],
  );

  const handleProviderChange = useCallback(
    (nextProvider: string) => {
      if (!draft || savingRef.current) return;
      requestEpochRef.current += 1;
      setTesting(false);
      setFetching(false);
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
      setTestResult(null);
      setError(null);
    },
    [catalogByType, draft],
  );

  const handleTestConnection = useCallback(async () => {
    if (!draft || testing || savingRef.current) return;
    const epoch = requestEpochRef.current;
    setTesting(true);
    setTestResult(null);
    setError(null);
    try {
      const res = await channelsApi<ChannelTestResultView>("test", {
        method: "POST",
        body: {
          ...(draft.channelId ? { channelId: draft.channelId } : {}),
          provider: draft.provider,
          baseUrl: draft.baseUrl,
          models: draft.models,
          ...buildChannelCredentialPayload(draft),
        },
      });
      if (!mountedRef.current || requestEpochRef.current !== epoch) return;
      setTestResult(res);
    } catch (cause) {
      if (!mountedRef.current || requestEpochRef.current !== epoch) return;
      setTestResult({
        success: false,
        message: cause instanceof Error ? cause.message : "连接测试失败",
      });
    } finally {
      if (mountedRef.current && requestEpochRef.current === epoch) {
        setTesting(false);
      }
    }
  }, [draft, testing]);

  const handleFetchModels = useCallback(async () => {
    if (!draft || fetching || savingRef.current) return;
    const epoch = requestEpochRef.current;
    setFetching(true);
    setTestResult(null);
    setError(null);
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
          ...buildChannelCredentialPayload(draft),
        },
      });
      if (!mountedRef.current || requestEpochRef.current !== epoch) return;
      if (!res.success) {
        setError(res.message);
        return;
      }
      setDraft((current) => {
        if (!current || savingRef.current) return current;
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
      setTestResult({ success: true, message: res.message });
    } catch (cause) {
      if (!mountedRef.current || requestEpochRef.current !== epoch) return;
      setError(cause instanceof Error ? cause.message : "拉取模型列表失败");
    } finally {
      if (mountedRef.current && requestEpochRef.current === epoch) {
        setFetching(false);
      }
    }
  }, [draft, fetching]);

  const handleAddCustomModel = useCallback(() => {
    if (!draft || savingRef.current) return;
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
  }, [customModelId, draft]);

  const handleSave = useCallback(async () => {
    if (!draft || savingRef.current) return { saved: false as const };
    requestEpochRef.current += 1;
    const epoch = requestEpochRef.current;
    savingRef.current = true;
    setSaving(true);
    setTesting(false);
    setFetching(false);
    setDiscardArmed(false);
    setTestResult(null);
    setError(null);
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
        ...buildChannelCredentialPayload(draft),
      };
      const res = await channelsApi<{
        readonly channel?: RedactedChannelView;
        readonly state: ModelChannelsStateView;
      }>(draft.mode === "create" ? "create" : "update", { method: "POST", body: payload });
      if (!mountedRef.current) {
        return { saved: false as const };
      }
      onSaved(res.state, res.channel);
      if (requestEpochRef.current !== epoch) {
        return { saved: false as const };
      }
      return {
        saved: true as const,
        state: res.state,
        ...(res.channel ? { channel: res.channel } : {}),
      };
    } catch (cause) {
      if (mountedRef.current && requestEpochRef.current === epoch) {
        setError(cause instanceof Error ? cause.message : "保存渠道失败");
      }
      return { saved: false as const };
    } finally {
      savingRef.current = false;
      if (mountedRef.current) {
        setSaving(false);
      }
    }
  }, [draft, onSaved]);

  return {
    draft,
    saving,
    testing,
    fetching,
    testResult,
    error,
    modelSearch,
    customModelId,
    discardArmed,
    setDraft: setDraftGuarded,
    setModelSearch,
    setCustomModelId,
    setDiscardArmed: setDiscardArmedGuarded,
    isDirty,
    openCreate,
    openEdit,
    reset,
    handleProviderChange,
    handleTestConnection,
    handleFetchModels,
    handleAddCustomModel,
    handleSave,
  };
}

export interface XtworkChannelFormFieldsProps {
  readonly controller: ChannelFormController;
  readonly catalogByType: ReadonlyMap<string, ProviderCapabilitySpecView>;
  readonly providers: ReadonlyArray<ProviderCapabilitySpecView>;
  readonly compact?: boolean | undefined;
}

export function XtworkChannelFormFields({
  controller,
  catalogByType,
  providers,
  compact = false,
}: XtworkChannelFormFieldsProps) {
  const {
    draft,
    saving,
    testing,
    fetching,
    testResult,
    error,
    modelSearch,
    customModelId,
    setDraft,
    setModelSearch,
    setCustomModelId,
    handleProviderChange,
    handleTestConnection,
    handleFetchModels,
    handleAddCustomModel,
  } = controller;

  const draftSpec = draft ? catalogByType.get(draft.provider) : undefined;
  const draftIsOAuth = draftSpec?.category === "oauth";
  const requiresEndpointUpfront =
    !compact ||
    draft?.mode === "edit" ||
    draftSpec?.category === "custom" ||
    !draftSpec?.defaultBaseUrl;
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const showAdvanced = !compact || requiresEndpointUpfront || advancedOpen;
  const filteredDraftModels = useMemo(() => {
    if (!draft) return [];
    const q = modelSearch.trim().toLowerCase();
    if (!q) return draft.models;
    return draft.models.filter(
      (m) => m.id.toLowerCase().includes(q) || m.name.toLowerCase().includes(q),
    );
  }, [draft, modelSearch]);

  if (!draft) return null;

  return (
    <div className={compact ? "space-y-3" : "space-y-4"}>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <div className="space-y-1.5 text-xs">
          <span className="block font-medium text-foreground">供应商类型</span>
          <Select
            disabled={saving || draft.mode === "edit" || providers.length === 0}
            value={draft.provider}
            onValueChange={(value) => {
              if (typeof value === "string") handleProviderChange(value);
            }}
          >
            <SelectTrigger aria-label="供应商类型" className="w-full min-w-0">
              <SelectValue className="flex min-w-0 items-center gap-2">
                <ModelProviderIcon provider={draft.provider} className="size-4 shrink-0" />
                <span className="truncate">{draftSpec?.labelZh ?? draft.provider}</span>
              </SelectValue>
            </SelectTrigger>
            <SelectPopup align="start" alignItemWithTrigger={false} className="max-h-72">
              {providers.map((spec) => (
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
            disabled={saving}
            value={draft.name}
            onChange={(e) => setDraft({ ...draft, name: e.target.value })}
            placeholder="例如：我的 Claude API"
          />
        </label>
      </div>

      {draftSpec && !compact ? (
        <p className="text-xs text-muted-foreground">
          协议：{formatProtocolBadge(draftSpec.api)} · {draftSpec.verificationNote}
        </p>
      ) : null}

      {!compact ? (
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
            disabled={saving}
            checked={draft.mixEnabled}
            onCheckedChange={(checked) => setDraft({ ...draft, mixEnabled: checked })}
          />
        </div>
      ) : null}

      {compact && draft.mode === "edit" ? (
        <div className="flex items-center justify-between gap-3 rounded-lg border border-border/60 px-3 py-2">
          <span className="text-xs font-medium text-foreground">启用该渠道</span>
          <Switch
            aria-label="启用该渠道"
            disabled={saving}
            checked={draft.enabled}
            onCheckedChange={(checked) => setDraft({ ...draft, enabled: checked })}
          />
        </div>
      ) : null}

      {!draftIsOAuth ? (
        <>
          <label className="block space-y-1.5 text-xs">
            <span className="font-medium text-foreground">API Key（只写，不回显）</span>
            <Input
              aria-label="API Key"
              type="password"
              autoComplete="new-password"
              disabled={saving}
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
                  disabled={saving}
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
                  disabled={saving}
                  value={draft.zhipuProject}
                  onChange={(e) => setDraft({ ...draft, zhipuProject: e.target.value })}
                  placeholder="选填，留空则沿用已保存值"
                />
              </label>
            </div>
          ) : null}

          {showAdvanced ? (
            <label className="block space-y-1.5 text-xs">
              <span className="font-medium text-foreground">
                {draftSpec?.urlMode === "full-endpoint"
                  ? "完整请求地址（Full Endpoint URL）"
                  : "接口地址（Base URL）"}
              </span>
              <Input
                aria-label="接口地址"
                disabled={saving}
                value={draft.baseUrl}
                onChange={(e) => setDraft({ ...draft, baseUrl: e.target.value })}
                placeholder={draftSpec?.defaultBaseUrl || "https://api.example.com/v1"}
              />
            </label>
          ) : null}

          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              size="sm"
              variant="outline"
              aria-busy={testing}
              disabled={saving || testing}
              onClick={() => void handleTestConnection()}
            >
              {testing ? (
                <Loader2Icon className="size-3.5 motion-safe:animate-spin" aria-hidden="true" />
              ) : (
                <CheckCircle2Icon className="size-3.5" aria-hidden="true" />
              )}
              测试连接
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              aria-busy={fetching}
              disabled={saving || fetching}
              onClick={() => void handleFetchModels()}
            >
              {fetching ? (
                <Loader2Icon className="size-3.5 motion-safe:animate-spin" aria-hidden="true" />
              ) : (
                <RefreshCwIcon className="size-3.5" aria-hidden="true" />
              )}
              {draftSpec?.supportsFetchModels ? "拉取模型列表" : "加载预设模型"}
            </Button>
            {compact && !requiresEndpointUpfront ? (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                aria-expanded={advancedOpen}
                data-testid="onboarding-channel-advanced-btn"
                className="ml-auto text-xs text-muted-foreground hover:text-foreground"
                onClick={() => setAdvancedOpen((prev) => !prev)}
              >
                <span>更多选项</span>
                <ChevronDownIcon
                  className={`size-3.5 transition-transform duration-150 ${advancedOpen ? "rotate-180" : ""}`}
                  aria-hidden="true"
                />
              </Button>
            ) : null}
          </div>
        </>
      ) : (
        <div className="rounded-lg border border-border/60 bg-muted/40 p-3 text-xs text-muted-foreground">
          该供应商使用 OAuth 订阅登录，请在外部渠道卡片或上方订阅登录按钮完成授权。
        </div>
      )}

      {testResult &&
      !(error && !testResult.success && testResult.message.trim() === error.trim()) ? (
        <div
          role={testResult.success ? "status" : "alert"}
          className={`xtwork-panel-enter-fade rounded-lg px-3 py-2 text-xs wrap-anywhere ${
            testResult.success
              ? "bg-success/10 text-success-foreground"
              : "bg-destructive/10 text-destructive-foreground"
          }`}
        >
          {testResult.message}
        </div>
      ) : null}

      {error ? (
        <div
          role="alert"
          className="xtwork-panel-enter-fade rounded-lg bg-destructive/10 px-3 py-2 text-xs text-destructive-foreground wrap-anywhere"
        >
          {error}
        </div>
      ) : null}

      <div className="space-y-2 border-t border-border/60 pt-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-xs font-medium text-foreground">
            模型列表（已启用 <span className="xtwork-tabular">{draft.models.filter((m) => m.enabled).length}</span> /{" "}
            <span className="xtwork-tabular">{draft.models.length}</span>）
          </span>
          {showAdvanced ? (
            <div className="flex min-w-0 items-center gap-1.5">
              <Input
                aria-label="添加自定义模型 ID"
                className="h-7 w-36 text-xs sm:w-44"
                disabled={saving}
                value={customModelId}
                onChange={(e) => setCustomModelId(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    handleAddCustomModel();
                  }
                }}
                placeholder="自定义模型 ID"
              />
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={saving}
                onClick={handleAddCustomModel}
              >
                添加
              </Button>
            </div>
          ) : null}
        </div>

        {draft.models.length > 4 ? (
          <div className="relative">
            <SearchIcon
              className="pointer-events-none absolute top-2 left-2.5 size-3.5 text-muted-foreground"
              aria-hidden="true"
            />
            <Input
              aria-label="筛选模型"
              className="h-8 pl-8 text-xs"
              value={modelSearch}
              onChange={(e) => setModelSearch(e.target.value)}
              placeholder="搜索模型 ID 或名称..."
            />
          </div>
        ) : null}

        <div className={compact ? "max-h-36 space-y-1.5 overflow-y-auto pr-1" : "max-h-52 space-y-1.5 overflow-y-auto pr-1"}>
          {filteredDraftModels.map((model) => (
            <div
              key={model.id}
              className="flex min-w-0 items-center justify-between gap-2 rounded-lg border border-border/50 px-3 py-1.5 text-xs"
            >
              <div className="min-w-0 flex-1 truncate">
                <span className="font-medium">{model.name}</span>
                {model.name !== model.id ? (
                  <span className="ml-1.5 text-muted-foreground">{model.id}</span>
                ) : null}
              </div>
              <Switch
                size="sm"
                className="shrink-0"
                aria-label={`选择模型 ${model.id}`}
                disabled={saving}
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

      {compact && showAdvanced ? (
        <div className="flex items-center justify-between gap-3 rounded-lg border border-border/60 px-3 py-2">
          <div className="min-w-0 space-y-0.5">
            <span className="block text-xs font-medium text-foreground">Mix 混合模式</span>
            <span className="block text-xs text-muted-foreground">
              自动在同协议模型间择优切换。
            </span>
          </div>
          <Switch
            data-testid="mix-mode-switch"
            aria-label="启用 Mix 模式"
            disabled={saving}
            checked={draft.mixEnabled}
            onCheckedChange={(checked) => setDraft({ ...draft, mixEnabled: checked })}
          />
        </div>
      ) : null}
    </div>
  );
}
