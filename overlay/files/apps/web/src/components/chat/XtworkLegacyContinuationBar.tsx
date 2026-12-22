import {
  AlertCircleIcon,
  CheckCircle2Icon,
  Loader2Icon,
  ShieldCheckIcon,
  ZapIcon,
} from "lucide-react";
import { memo, useEffect, useState } from "react";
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

export function useLegacyThreadContinuationPolicy(
  threadId: string | null,
  enabled: boolean,
): LegacyContinuationPolicySnapshot | null {
  const [settled, setSettled] = useState<{
    readonly threadId: string;
    readonly snapshot: Exclude<LegacyContinuationPolicySnapshot, { readonly status: "loading" }>;
  } | null>(null);

  useEffect(() => {
    if (!enabled || !threadId) return;
    const controller = new AbortController();
    const targetThreadId = threadId;
    void fetchLegacyThreadContinuationPolicy(targetThreadId, controller.signal).then(
      (result) => {
        if (controller.signal.aborted) return;
        setSettled({
          threadId: targetThreadId,
          snapshot: { status: "loaded", scope: result.scope },
        });
      },
      () => {
        if (controller.signal.aborted) return;
        setSettled({
          threadId: targetThreadId,
          snapshot: { status: "error" },
        });
      },
    );
    return () => controller.abort();
  }, [enabled, threadId]);

  if (!enabled || !threadId) return null;
  if (settled && settled.threadId === threadId) return settled.snapshot;
  return { status: "loading" };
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
        className="xtwork-panel-enter-bottom mx-3 mb-1.5 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-emerald-500/30 bg-emerald-500/8 px-3 py-2 text-xs text-foreground"
      >
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <CheckCircle2Icon
            className="size-3.5 shrink-0 text-emerald-700 dark:text-emerald-300"
            aria-hidden="true"
          />
          <span className="xtwork-cjk-prose min-w-0 break-words">{freshText}</span>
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
        className="xtwork-panel-enter-bottom mx-3 mb-1.5 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border/80 bg-muted/45 px-3 py-2 text-xs text-muted-foreground"
      >
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <Loader2Icon className="size-3.5 shrink-0 motion-safe:animate-spin" aria-hidden="true" />
          <span className="xtwork-cjk-prose min-w-0 break-words">
            {isEn ? "Checking imported history range…" : "正在确认这条旧记录可带入的历史范围…"}
          </span>
        </div>
        {freshSessionAvailable ? (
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
      </div>
    );
  }

  const scope: LegacyThreadContinuationScope =
    policy.status === "loaded" ? policy.scope : "unavailable";

  if (!readiness.ready) {
    const leadText =
      readiness.kind === "signed-in-no-model"
        ? isEn
          ? "Signed in to WeCom with no enabled models; viewing locally only — nothing is sent."
          : "已登录企业微信，但暂无可用模型；当前仅本地回看，不会发给模型。"
        : readiness.kind === "company-sync-failed"
          ? isEn
            ? "Company model sync failed; viewing locally only — nothing is sent."
            : "公司模型同步失败；当前仅本地回看，不会发给模型。"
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
              ? "Could not confirm the history range for this imported chat. Continue reading locally, or click 'Start fresh topic' before sending."
              : "暂未确认这条旧记录的历史范围，目前无法带旧历史续聊；你可以继续本地回看，或先点「改开新话题」。"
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
        <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1.5 px-3 py-2">
          <div className="flex min-w-0 flex-1 items-center gap-2">
            <ShieldCheckIcon
              className="size-3.5 shrink-0 text-amber-700 dark:text-amber-300"
              aria-hidden="true"
            />
            <span className="xtwork-cjk-prose min-w-0 break-words font-medium">{leadText}</span>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            {readinessActions}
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
            className="border-t border-amber-500/20 px-3 py-2 leading-relaxed text-muted-foreground"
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
        className="xtwork-panel-enter-bottom mx-3 mb-1.5 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-500/35 bg-amber-500/8 px-3 py-2 text-xs text-foreground"
      >
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <AlertCircleIcon
            className="size-3.5 shrink-0 text-amber-700 dark:text-amber-300"
            aria-hidden="true"
          />
          <span className="xtwork-cjk-prose min-w-0 break-words">
            {isEn
              ? `Could not confirm the history range for this imported chat. Click 'Start fresh topic' first to message "${channelLabel}" without the history above.`
              : `暂未确认这条旧记录的历史范围，为避免带入旧内容，请先点「改开新话题」，再向「${channelLabel}」发送新消息。`}
          </span>
        </div>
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
      className="xtwork-panel-enter-bottom mx-3 mb-1.5 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-blue-500/30 bg-blue-500/8 px-3 py-2 text-xs text-foreground"
    >
      <div className="flex min-w-0 flex-1 items-center gap-2">
        <ZapIcon
          className="size-3.5 shrink-0 text-blue-700 dark:text-blue-300"
          aria-hidden="true"
        />
        <span className="xtwork-cjk-prose min-w-0 break-words">{readyText}</span>
      </div>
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
    </div>
  );
});
