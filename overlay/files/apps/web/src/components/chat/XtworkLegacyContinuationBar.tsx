import {
  AlertCircleIcon,
  CheckCircle2Icon,
  Loader2Icon,
  RefreshCwIcon,
  ShieldCheckIcon,
  ZapIcon,
} from "lucide-react";
import { memo, useCallback, useEffect, useState, type ReactNode } from "react";
import { useNavigatorLang } from "../leader/leaderTypes";
import {
  fetchLegacyThreadContinuationPolicy,
  type LegacyThreadContinuationScope,
} from "../settings/legacyImportClient";
import { Button } from "../ui/button";
import "../xtwork/xtworkMotion.css";
import { ComposerFloatNotice, type ComposerFloatTone } from "./ComposerFloatNotice";
import { XtworkReadinessActions } from "./XtworkComposerReadinessBar";
import type { ModelReadinessEvaluation } from "./xtworkModelReadiness";

export type LegacyContinuationPolicySnapshot =
  | { readonly status: "loading" }
  | { readonly status: "loaded"; readonly scope: LegacyThreadContinuationScope }
  | { readonly status: "error" };

export interface UseLegacyThreadContinuationPolicyOptions {
  readonly environmentId?: string | null | undefined;
  readonly connectionOnline?: boolean | undefined;
}

export interface LegacyThreadContinuationPolicyState {
  readonly policy: LegacyContinuationPolicySnapshot | null;
  readonly retry: () => void;
}

export function useLegacyThreadContinuationPolicy(
  threadId: string | null,
  enabled: boolean,
  options?: UseLegacyThreadContinuationPolicyOptions,
): LegacyThreadContinuationPolicyState {
  const environmentKey = options?.environmentId ?? "primary";
  const connectionOnline = options?.connectionOnline ?? true;
  const targetKey = enabled && threadId ? `${environmentKey}:${threadId}` : null;

  const [retryNonce, setRetryNonce] = useState(0);
  const [connectionState, setConnectionState] = useState<{
    readonly online: boolean;
    readonly epoch: number;
  }>({ online: connectionOnline, epoch: 0 });
  if (connectionState.online !== connectionOnline) {
    setConnectionState({
      online: connectionOnline,
      epoch: connectionOnline ? connectionState.epoch + 1 : connectionState.epoch,
    });
  }

  const refreshToken = `${connectionState.epoch}:${retryNonce}`;
  const [requestState, setRequestState] = useState<{
    readonly targetKey: string | null;
    readonly refreshToken: string;
    readonly requestId: number;
  }>(() => ({
    targetKey,
    refreshToken,
    requestId: targetKey ? 1 : 0,
  }));
  if (requestState.targetKey !== targetKey || requestState.refreshToken !== refreshToken) {
    setRequestState({
      targetKey,
      refreshToken,
      requestId: requestState.requestId + 1,
    });
  }

  const [settled, setSettled] = useState<{
    readonly requestId: number;
    readonly targetKey: string;
    readonly snapshot: Exclude<LegacyContinuationPolicySnapshot, { readonly status: "loading" }>;
  } | null>(null);

  const activeRequestId = requestState.requestId;

  useEffect(() => {
    if (!enabled || !threadId || !targetKey || !connectionOnline) return;
    const controller = new AbortController();
    const requestIdForFetch = activeRequestId;
    const keyForFetch = targetKey;
    void fetchLegacyThreadContinuationPolicy(threadId, controller.signal).then(
      (result) => {
        if (controller.signal.aborted) return;
        setSettled({
          requestId: requestIdForFetch,
          targetKey: keyForFetch,
          snapshot: { status: "loaded", scope: result.scope },
        });
      },
      () => {
        if (controller.signal.aborted) return;
        setSettled({
          requestId: requestIdForFetch,
          targetKey: keyForFetch,
          snapshot: { status: "error" },
        });
      },
    );
    return () => controller.abort();
  }, [activeRequestId, connectionOnline, enabled, targetKey, threadId]);

  const retry = useCallback(() => {
    setRetryNonce((value) => value + 1);
  }, []);

  if (!enabled || !threadId || !targetKey) {
    return { policy: null, retry };
  }
  if (!connectionOnline) {
    return { policy: { status: "error" }, retry };
  }
  if (settled && settled.requestId === activeRequestId && settled.targetKey === targetKey) {
    return { policy: settled.snapshot, retry };
  }
  return { policy: { status: "loading" }, retry };
}

export function getLegacyBoundaryBlockReason(input: {
  readonly enabled: boolean;
  readonly isPrimaryDesktop: boolean;
  readonly freshSessionArmed: boolean;
  readonly policy: LegacyContinuationPolicySnapshot | null;
  readonly lang?: "zh" | "en";
}): string | null {
  if (!input.enabled || input.freshSessionArmed) return null;
  const isEn = input.lang === "en";
  if (!input.isPrimaryDesktop || input.policy === null) {
    return isEn
      ? "Could not confirm the imported history range yet. Start a fresh topic before sending."
      : "暂未确认这条旧记录的历史范围，请先点「改开新话题」后再发送。";
  }
  if (input.policy.status === "loading") {
    return isEn
      ? "Checking which imported history will be included. Wait a moment or start a fresh topic."
      : "正在确认这条旧记录会带入的历史范围，请稍候或先改开新话题。";
  }
  if (input.policy.status === "error" || input.policy.scope === "unavailable") {
    return isEn
      ? "Could not confirm the imported history range yet. Start a fresh topic before sending."
      : "暂未确认这条旧记录的历史范围，请先点「改开新话题」后再发送。";
  }
  return null;
}

export interface XtworkLegacyContinuationBarProps {
  readonly policy: LegacyContinuationPolicySnapshot;
  readonly readiness: ModelReadinessEvaluation;
  readonly freshSessionAvailable: boolean;
  readonly freshSessionArmed: boolean;
  readonly badgeOpen: boolean;
  readonly hideReadinessActions?: boolean | undefined;
  readonly canOpenBadge: boolean;
  readonly syncingCompany: boolean;
  readonly onStartFreshTopic: () => void;
  readonly onCancelFreshTopic: () => void;
  readonly onOpenBadge: () => void;
  readonly onOpenProviderSetup?: (() => void) | undefined;
  readonly onOpenModelPicker?: (() => void) | undefined;
  readonly onRefreshProvider?: (() => void) | undefined;
  readonly onRetryPolicy?: (() => void) | undefined;
}

export const XtworkLegacyContinuationBar = memo(function XtworkLegacyContinuationBar({
  policy,
  readiness,
  freshSessionAvailable,
  freshSessionArmed,
  badgeOpen,
  hideReadinessActions = false,
  canOpenBadge,
  syncingCompany,
  onStartFreshTopic,
  onCancelFreshTopic,
  onOpenBadge,
  onOpenProviderSetup,
  onOpenModelPicker,
  onRefreshProvider,
  onRetryPolicy,
}: XtworkLegacyContinuationBarProps) {
  const isEn = useNavigatorLang() === "en";
  const [detailExpanded, setDetailExpanded] = useState(false);

  if (badgeOpen) return null;

  const channelLabel =
    readiness.activeSourceLabel ?? (isEn ? "the selected model channel" : "当前所选模型渠道");

  const readinessActions = (
    <XtworkReadinessActions
      readiness={readiness}
      canOpenBadge={canOpenBadge}
      syncingCompany={syncingCompany}
      testIdPrefix="legacy"
      onOpenBadge={onOpenBadge}
      onOpenProviderSetup={onOpenProviderSetup}
      onOpenModelPicker={onOpenModelPicker}
      onRefreshProvider={onRefreshProvider}
    />
  );

  const retryPolicyButton = onRetryPolicy ? (
    <Button
      type="button"
      size="xs"
      variant="outline"
      data-testid="legacy-retry-policy-btn"
      onClick={onRetryPolicy}
    >
      <RefreshCwIcon className="size-3" aria-hidden="true" />
      <span>{isEn ? "Retry" : "重试"}</span>
    </Button>
  ) : null;

  const freshTopicButton = (variant: "outline" | "default") => (
    <Button
      type="button"
      size="xs"
      variant={variant}
      data-testid="legacy-start-fresh-topic-btn"
      onClick={onStartFreshTopic}
    >
      {isEn ? "Start fresh topic" : "改开新话题"}
    </Button>
  );

  let tone: ComposerFloatTone;
  let role: "status" | "alert";
  let legacyState: string;
  let scope: LegacyThreadContinuationScope | undefined;
  let icon: ReactNode;
  let text: string;
  let strongText = false;
  let actions: ReactNode = null;
  let detail: ReactNode = null;

  if (freshSessionArmed) {
    tone = "success";
    role = "status";
    legacyState = "fresh-topic";
    icon = <CheckCircle2Icon aria-hidden="true" />;
    text = readiness.ready
      ? isEn
        ? `Fresh topic armed: your next message to "${channelLabel}" won't include the imported history above.`
        : `已开启新话题：接下来发给「${channelLabel}」的消息不会带上上方旧版记录。`
      : isEn
        ? "Fresh topic armed: once a model is ready, sending won't include the imported history above."
        : "已开启新话题：模型就绪后发送，不会带上上方旧版记录。";
    actions = (
      <>
        {!readiness.ready && !hideReadinessActions ? readinessActions : null}
        <Button
          type="button"
          size="xs"
          variant="ghost"
          data-testid="legacy-cancel-fresh-topic-btn"
          onClick={onCancelFreshTopic}
        >
          {isEn ? "Cancel fresh topic" : "取消新话题"}
        </Button>
      </>
    );
  } else if (policy.status === "loading") {
    tone = "neutral";
    role = "status";
    legacyState = "loading";
    icon = <Loader2Icon className="motion-safe:animate-spin" aria-hidden="true" />;
    text = isEn
      ? "Checking imported history range…"
      : "正在确认这条旧记录可带入的历史范围…";
    actions = freshSessionAvailable ? freshTopicButton("outline") : null;
  } else if (!readiness.ready) {
    tone = "amber";
    role = "status";
    legacyState = "local-review";
    scope = policy.status === "loaded" ? policy.scope : "unavailable";
    strongText = true;
    icon = <ShieldCheckIcon aria-hidden="true" />;
    text = syncingCompany
      ? isEn
        ? "Syncing company models — viewing locally only."
        : "正在同步公司模型，当前只在本机回看。"
      : readiness.kind === "signed-in-no-model"
        ? isEn
          ? "Verified with WeCom, but no models are enabled; viewing locally only."
          : "已验证企业微信，但暂无可用模型；当前只在本机回看。"
        : readiness.kind === "company-sync-failed"
          ? isEn
            ? "Verified with WeCom, model sync failed; viewing locally only."
            : "已验证企业微信，模型同步失败；当前只在本机回看。"
          : readiness.kind === "selected-model-unavailable"
            ? isEn
              ? "Previous model unavailable — viewing locally only; choose a model to continue."
              : "原选模型已不可用，当前只在本机回看，请重选模型后再续聊。"
            : isEn
              ? "No model connected — viewing locally only."
              : "未连接模型，当前只在本机回看。";
    const detailText =
      scope === "partial"
        ? isEn
          ? "After connecting a model, continuing sends only the usable part of this legacy chat (earlier messages stay on this device). Click 'Start fresh topic' to start clean."
          : "连接模型后，续聊只会把这段旧对话中可用的部分发给所选渠道，更早的记录只在本机显示；不想带旧记录可点「改开新话题」。"
        : scope === "none_boundary_unclear"
          ? isEn
            ? "The history range for this legacy chat is unclear, so only your new message will be sent after connecting a model."
            : "这段旧对话的范围不明确，连接模型后也只会发你新写的内容，不会发上方旧记录。"
          : scope === "unavailable"
            ? isEn
              ? "History range not confirmed yet. Retry, keep reading locally, or click 'Start fresh topic'."
              : "暂未确认这段旧对话的范围，可重试、继续本地回看，或点「改开新话题」。"
            : isEn
              ? "After connecting a model, continuing may send this legacy chat to the selected channel. Click 'Start fresh topic' to start clean."
              : "连接模型后，续聊可能会把这段旧对话发给所选渠道；不想带旧记录可点「改开新话题」。";
    actions = (
      <>
        {!hideReadinessActions ? readinessActions : null}
        {scope === "unavailable" ? retryPolicyButton : null}
        {freshSessionAvailable && scope !== "none_boundary_unclear" ? freshTopicButton("outline") : null}
        <Button
          type="button"
          size="xs"
          variant="ghost"
          data-testid="legacy-toggle-detail-btn"
          aria-expanded={detailExpanded}
          onClick={() => setDetailExpanded((prev) => !prev)}
        >
          {detailExpanded ? (isEn ? "Hide" : "收起") : isEn ? "Details" : "说明"}
        </Button>
      </>
    );
    detail = detailExpanded ? (
      <p data-testid="legacy-detail-panel" className="leading-relaxed">
        {detailText}
      </p>
    ) : null;
  } else {
    scope = policy.status === "loaded" ? policy.scope : "unavailable";
    if (scope === "unavailable") {
      tone = "amber";
      role = "alert";
      legacyState = "boundary-unavailable";
      icon = <AlertCircleIcon aria-hidden="true" />;
      text = isEn
        ? `Could not confirm the history range for this imported chat. Retry or click 'Start fresh topic' first to message "${channelLabel}" without the history above.`
        : `暂未确认这条旧记录的历史范围，为避免带入旧内容，请重试确认或先点「改开新话题」，再向「${channelLabel}」发送新消息。`;
      actions = (
        <>
          {retryPolicyButton}
          {freshSessionAvailable ? freshTopicButton("default") : null}
        </>
      );
    } else {
      tone = "info";
      role = "status";
      legacyState = "ready-disclosure";
      icon = <ZapIcon aria-hidden="true" />;
      text =
        scope === "partial"
          ? isEn
            ? `Continuing sends only the usable part of this legacy chat to "${channelLabel}". Earlier messages stay on this device.`
            : `续聊时，只会把这段旧对话中可用的部分发给「${channelLabel}」，更早的记录只在本机显示。`
          : scope === "none_boundary_unclear"
            ? isEn
              ? `The history range for this legacy chat is unclear. Continuing won't send the messages above to "${channelLabel}"—only your new message.`
              : `这段旧对话的范围不明确，续聊时不会把上方记录发给「${channelLabel}」，只会发你新写的内容。`
            : isEn
              ? `Continuing may send this legacy chat to "${channelLabel}".`
              : `续聊时，可能会把这段旧对话发给「${channelLabel}」。`;
      actions =
        freshSessionAvailable && scope !== "none_boundary_unclear" ? freshTopicButton("outline") : null;
    }
  }

  return (
    <ComposerFloatNotice
      role={role}
      tone={tone}
      data-testid="xtwork-legacy-continuation-bar"
      data-legacy-state={legacyState}
      data-legacy-scope={scope}
      icon={icon}
      textClassName={strongText ? "font-medium" : undefined}
      detail={detail}
      actions={actions}
    >
      {text}
    </ComposerFloatNotice>
  );
});
