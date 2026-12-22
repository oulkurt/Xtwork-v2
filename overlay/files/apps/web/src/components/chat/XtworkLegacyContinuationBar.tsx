import {
  AlertCircleIcon,
  CheckCircle2Icon,
  Loader2Icon,
  RefreshCwIcon,
  ShieldCheckIcon,
  ZapIcon,
} from "lucide-react";
import { memo, useCallback, useEffect, useState } from "react";
import { useNavigatorLang } from "../leader/leaderTypes";
import {
  fetchLegacyThreadContinuationPolicy,
  type LegacyThreadContinuationScope,
} from "../settings/legacyImportClient";
import { Button } from "../ui/button";
import "../xtwork/xtworkMotion.css";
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

  if (freshSessionArmed) {
    const freshText = readiness.ready
      ? isEn
        ? `Fresh topic armed: your next message to "${channelLabel}" will not include the imported history above.`
        : `已开启「新话题」：下一条发给「${channelLabel}」的消息不会带上上方旧版记录。`
      : isEn
        ? `Fresh topic armed (${readiness.shortReason ?? "no model ready"}): imported history above will not be sent once ready.`
        : `已开启「新话题」（${readiness.shortReason ?? "尚未就绪可用模型"}）：就绪后发送也不会带上上方旧版记录。`;

    return (
      <div
        role="status"
        data-testid="xtwork-legacy-continuation-bar"
        data-legacy-state="fresh-topic"
        className="xtwork-panel-enter-bottom mx-3 mb-1.5 flex flex-col items-stretch gap-2 rounded-xl border border-emerald-500/30 bg-emerald-500/8 px-3 py-2 text-xs text-foreground sm:flex-row sm:flex-wrap sm:items-center sm:justify-between"
      >
        <div className="flex min-w-0 items-start gap-2 sm:min-w-[14rem] sm:flex-1 sm:items-center">
          <CheckCircle2Icon
            className="mt-0.5 size-3.5 shrink-0 text-emerald-700 dark:text-emerald-300 sm:mt-0"
            aria-hidden="true"
          />
          <span className="xtwork-cjk-prose min-w-0 flex-1 break-words leading-snug">
            {freshText}
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {!readiness.ready ? readinessActions : null}
          <Button
            type="button"
            size="xs"
            variant="ghost"
            data-testid="legacy-cancel-fresh-topic-btn"
            onClick={onCancelFreshTopic}
          >
            {isEn ? "Cancel fresh topic" : "取消新话题"}
          </Button>
        </div>
      </div>
    );
  }

  if (policy.status === "loading") {
    return (
      <div
        role="status"
        data-testid="xtwork-legacy-continuation-bar"
        data-legacy-state="loading"
        className="xtwork-panel-enter-bottom mx-3 mb-1.5 flex flex-col items-stretch gap-2 rounded-xl border border-border/80 bg-muted/45 px-3 py-2 text-xs text-muted-foreground sm:flex-row sm:flex-wrap sm:items-center sm:justify-between"
      >
        <div className="flex min-w-0 items-start gap-2 sm:min-w-[14rem] sm:flex-1 sm:items-center">
          <Loader2Icon
            className="mt-0.5 size-3.5 shrink-0 motion-safe:animate-spin sm:mt-0"
            aria-hidden="true"
          />
          <span className="xtwork-cjk-prose min-w-0 flex-1 break-words leading-snug">
            {isEn ? "Checking imported history range…" : "正在确认这条旧记录可带入的历史范围…"}
          </span>
        </div>
        {freshSessionAvailable ? (
          <div className="flex flex-wrap items-center gap-1.5">
            <Button
              type="button"
              size="xs"
              variant="outline"
              data-testid="legacy-start-fresh-topic-btn"
              onClick={onStartFreshTopic}
            >
              {isEn ? "Start fresh topic" : "改开新话题"}
            </Button>
          </div>
        ) : null}
      </div>
    );
  }

  const scope: LegacyThreadContinuationScope =
    policy.status === "loaded" ? policy.scope : "unavailable";

  if (!readiness.ready) {
    const leadText = syncingCompany
      ? isEn
        ? "Syncing company models… Viewing locally only — nothing is sent."
        : "正在同步公司模型… 当前仅本地回看，不会发给模型。"
      : readiness.kind === "signed-in-no-model"
        ? isEn
          ? "Verified with WeCom, but no models are enabled; viewing locally only."
          : "已验证企业微信，但暂无可用模型；当前仅本地回看，不会发给模型。"
        : readiness.kind === "company-sync-failed"
          ? isEn
            ? "Verified with WeCom, model sync failed; viewing locally only."
            : "已验证企业微信，模型同步失败；当前仅本地回看，不会发给模型。"
          : readiness.kind === "selected-model-unavailable"
            ? isEn
              ? "Previous model unavailable; viewing locally only — choose a model before continuing."
              : "原选模型已移除或停用；当前仅本地回看，不会自动改发给其他渠道。"
            : isEn
              ? "Local review only — imported records are never sent automatically."
              : "当前仅本地回看，不会自动发给模型。";

    const detailText =
      scope === "partial"
        ? isEn
          ? "After connecting a model, continuing sends only the allowed messages after the legacy divider/context limit (earlier history stays local). Click 'Start fresh topic' to exclude all imported history."
          : "连接模型后，直接在这条旧对话续聊仅会带上分隔线或上下文范围之后的允许历史给所选渠道（更早记录仍仅留本地）；不想带旧记录可点「改开新话题」。"
        : scope === "none_boundary_unclear"
          ? isEn
            ? "The original context range for this legacy chat could not be confirmed, so imported history above will not be sent — only your new message."
            : "这条旧记录无法确认上下文范围，续聊时不会把上方旧记录发给模型，只会发送你新写的内容。"
          : scope === "unavailable"
            ? isEn
              ? "Could not confirm the history range for this imported chat. Continue reading locally, retry, or click 'Start fresh topic' before sending."
              : "暂未确认这条旧记录的历史范围，目前无法带旧历史续聊；你可以重试确认、继续本地回看，或先点「改开新话题」。"
            : isEn
              ? "After connecting a model, continuing may send this imported history to the selected channel. Click 'Start fresh topic' to send only new messages."
              : "连接模型后，直接续聊可能会带上这段对话中的旧版历史给所选渠道；不想带旧记录可先点「改开新话题」。";

    return (
      <div
        role="status"
        data-testid="xtwork-legacy-continuation-bar"
        data-legacy-state="local-review"
        data-legacy-scope={scope}
        className="xtwork-panel-enter-bottom mx-3 mb-1.5 flex flex-col rounded-xl border border-amber-500/35 bg-amber-500/8 text-xs text-foreground"
      >
        <div className="flex flex-col items-stretch gap-2 px-3 py-2 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between">
          <div className="flex min-w-0 items-start gap-2 sm:min-w-[14rem] sm:flex-1 sm:items-center">
            <ShieldCheckIcon
              className="mt-0.5 size-3.5 shrink-0 text-amber-700 dark:text-amber-300 sm:mt-0"
              aria-hidden="true"
            />
            <span className="xtwork-cjk-prose min-w-0 flex-1 break-words leading-snug font-medium">
              {leadText}
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            {readinessActions}
            {scope === "unavailable" && onRetryPolicy ? (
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
            ) : null}
            {freshSessionAvailable && scope !== "none_boundary_unclear" ? (
              <Button
                type="button"
                size="xs"
                variant="outline"
                data-testid="legacy-start-fresh-topic-btn"
                onClick={onStartFreshTopic}
              >
                {isEn ? "Start fresh topic" : "改开新话题"}
              </Button>
            ) : null}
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
          </div>
        </div>
        {detailExpanded ? (
          <div
            data-testid="legacy-detail-panel"
            className="xtwork-cjk-prose break-words border-t border-amber-500/20 px-3 py-2 leading-relaxed text-muted-foreground"
          >
            {detailText}
          </div>
        ) : null}
      </div>
    );
  }

  if (scope === "unavailable") {
    return (
      <div
        role="alert"
        data-testid="xtwork-legacy-continuation-bar"
        data-legacy-state="boundary-unavailable"
        data-legacy-scope="unavailable"
        className="xtwork-panel-enter-bottom mx-3 mb-1.5 flex flex-col items-stretch gap-2 rounded-xl border border-amber-500/35 bg-amber-500/8 px-3 py-2 text-xs text-foreground sm:flex-row sm:flex-wrap sm:items-center sm:justify-between"
      >
        <div className="flex min-w-0 items-start gap-2 sm:min-w-[14rem] sm:flex-1 sm:items-center">
          <AlertCircleIcon
            className="mt-0.5 size-3.5 shrink-0 text-amber-700 dark:text-amber-300 sm:mt-0"
            aria-hidden="true"
          />
          <span className="xtwork-cjk-prose min-w-0 flex-1 break-words leading-snug">
            {isEn
              ? `Could not confirm the history range for this imported chat. Retry or click 'Start fresh topic' first to message "${channelLabel}" without the history above.`
              : `暂未确认这条旧记录的历史范围，为避免带入旧内容，请重试确认或先点「改开新话题」，再向「${channelLabel}」发送新消息。`}
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {onRetryPolicy ? (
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
          ) : null}
          {freshSessionAvailable ? (
            <Button
              type="button"
              size="xs"
              variant="default"
              data-testid="legacy-start-fresh-topic-btn"
              onClick={onStartFreshTopic}
            >
              {isEn ? "Start fresh topic" : "改开新话题"}
            </Button>
          ) : null}
        </div>
      </div>
    );
  }

  const readyText =
    scope === "partial"
      ? isEn
        ? `First continuation sends only the allowed history after the legacy divider/context limit to "${channelLabel}" (earlier history stays local).`
        : `续聊仅会带上分隔线或上下文范围之后的允许历史发给「${channelLabel}」（更早记录仅本地查看）。`
      : scope === "none_boundary_unclear"
        ? isEn
          ? `Original context range could not be confirmed: continuing will NOT send imported history above to "${channelLabel}", only your new message.`
          : `这条旧记录无法确认上下文范围：续聊不会把上方旧记录发给「${channelLabel}」，只发送你新写的内容。`
        : isEn
          ? `First continuation may send this imported history to "${channelLabel}".`
          : `续聊可能带上这段对话中的旧版历史发给「${channelLabel}」。`;

  return (
    <div
      role="status"
      data-testid="xtwork-legacy-continuation-bar"
      data-legacy-state="ready-disclosure"
      data-legacy-scope={scope}
      className="xtwork-panel-enter-bottom mx-3 mb-1.5 flex flex-col items-stretch gap-2 rounded-xl border border-blue-500/30 bg-blue-500/8 px-3 py-2 text-xs text-foreground sm:flex-row sm:flex-wrap sm:items-center sm:justify-between"
    >
      <div className="flex min-w-0 items-start gap-2 sm:min-w-[14rem] sm:flex-1 sm:items-center">
        <ZapIcon
          className="mt-0.5 size-3.5 shrink-0 text-blue-700 dark:text-blue-300 sm:mt-0"
          aria-hidden="true"
        />
        <span className="xtwork-cjk-prose min-w-0 flex-1 break-words leading-snug">
          {readyText}
        </span>
      </div>
      {freshSessionAvailable && scope !== "none_boundary_unclear" ? (
        <div className="flex flex-wrap items-center gap-1.5">
          <Button
            type="button"
            size="xs"
            variant="outline"
            data-testid="legacy-start-fresh-topic-btn"
            onClick={onStartFreshTopic}
          >
            {isEn ? "Start fresh topic" : "改开新话题"}
          </Button>
        </div>
      ) : null}
    </div>
  );
});
