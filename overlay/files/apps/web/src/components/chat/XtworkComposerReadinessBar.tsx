import { useNavigate } from "@tanstack/react-router";
import {
  AlertCircleIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CpuIcon,
  KeyRoundIcon,
  Loader2Icon,
  RefreshCwIcon,
  ScanLineIcon,
  XIcon,
} from "lucide-react";
import { memo, useState } from "react";
import { useNavigatorLang } from "../leader/leaderTypes";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";
import { syncCompanyModelsFromClient } from "../xtwork/modelChannelsStore";
import "../xtwork/xtworkMotion.css";
import type { ModelReadinessEvaluation } from "./xtworkModelReadiness";

export interface XtworkReadinessActionsProps {
  readonly readiness: ModelReadinessEvaluation;
  readonly canOpenBadge: boolean;
  readonly syncingCompany: boolean;
  readonly testIdPrefix?: string | undefined;
  readonly onOpenBadge: () => void;
  readonly onOpenProviderSetup?: (() => void) | undefined;
  readonly onOpenModelPicker?: (() => void) | undefined;
  readonly onRefreshProvider?: (() => void) | undefined;
}

export function XtworkReadinessActions({
  readiness,
  canOpenBadge,
  syncingCompany,
  testIdPrefix = "readiness",
  onOpenBadge,
  onOpenProviderSetup,
  onOpenModelPicker,
  onRefreshProvider,
}: XtworkReadinessActionsProps) {
  const isEn = useNavigatorLang() === "en";
  const navigate = useNavigate();

  const openChannels = () => {
    void navigate({ to: "/settings/channels" });
  };

  const handleSync = async () => {
    const result = await syncCompanyModelsFromClient();
    onRefreshProvider?.();
    if (result.ok) {
      toastManager.add({
        type: "success",
        title: isEn ? "Company models refreshed" : "公司模型状态已更新",
        description: isEn
          ? "Your draft is unchanged and was not sent automatically."
          : "当前草稿与附件已保留，不会自动发送。",
      });
    } else if (result.error) {
      toastManager.add({
        type: "error",
        title: isEn ? "Company model sync failed" : "公司模型同步失败",
        description: result.error,
      });
    }
  };

  if (readiness.action === "sync" && canOpenBadge) {
    return (
      <>
        <Button
          type="button"
          size="xs"
          variant="outline"
          data-testid={`${testIdPrefix}-sync-company-btn`}
          disabled={syncingCompany}
          aria-busy={syncingCompany || undefined}
          onClick={() => void handleSync()}
        >
          {syncingCompany ? (
            <Loader2Icon className="size-3 motion-safe:animate-spin" aria-hidden="true" />
          ) : (
            <RefreshCwIcon className="size-3" aria-hidden="true" />
          )}
          <span>
            {syncingCompany
              ? isEn
                ? "Syncing…"
                : "同步中…"
              : isEn
                ? "Sync again"
                : "重新同步"}
          </span>
        </Button>
        <Button
          type="button"
          size="xs"
          variant="default"
          data-testid={`${testIdPrefix}-open-channels-btn`}
          onClick={openChannels}
        >
          {isEn ? "View channels" : "查看渠道"}
        </Button>
      </>
    );
  }

  if (readiness.action === "pick-model") {
    return (
      <>
        {onOpenModelPicker ? (
          <Button
            type="button"
            size="xs"
            variant="default"
            data-testid={`${testIdPrefix}-pick-model-btn`}
            onClick={onOpenModelPicker}
          >
            {isEn ? "Choose model" : readiness.kind === "model-unselected" ? "选择模型" : "重选模型"}
          </Button>
        ) : null}
        <Button
          type="button"
          size="xs"
          variant={onOpenModelPicker ? "outline" : "default"}
          data-testid={`${testIdPrefix}-open-channels-btn`}
          onClick={openChannels}
        >
          {isEn ? "Model channels" : "模型渠道"}
        </Button>
      </>
    );
  }

  if (readiness.action === "badge" && canOpenBadge) {
    return (
      <>
        <Button
          type="button"
          size="xs"
          variant="default"
          data-testid={`${testIdPrefix}-open-badge-btn`}
          onClick={onOpenBadge}
        >
          <ScanLineIcon className="size-3" aria-hidden="true" />
          <span>{isEn ? "WeCom badge" : "查看工牌"}</span>
        </Button>
        <Button
          type="button"
          size="xs"
          variant="outline"
          data-testid={`${testIdPrefix}-open-channels-btn`}
          onClick={openChannels}
        >
          {isEn ? "Model channels" : "模型渠道"}
        </Button>
      </>
    );
  }

  if (readiness.action === "provider-setup" && onOpenProviderSetup) {
    return (
      <>
        {onOpenModelPicker ? (
          <Button
            type="button"
            size="xs"
            variant="outline"
            data-testid={`${testIdPrefix}-pick-model-btn`}
            onClick={onOpenModelPicker}
          >
            {isEn ? "Choose model" : "重选模型"}
          </Button>
        ) : null}
        {onRefreshProvider ? (
          <Button
            type="button"
            size="xs"
            variant="outline"
            data-testid={`${testIdPrefix}-refresh-provider-btn`}
            onClick={onRefreshProvider}
          >
            <RefreshCwIcon className="size-3" aria-hidden="true" />
            <span>{isEn ? "Refresh" : "刷新状态"}</span>
          </Button>
        ) : null}
        <Button
          type="button"
          size="xs"
          variant="default"
          data-testid={`${testIdPrefix}-open-provider-btn`}
          onClick={onOpenProviderSetup}
        >
          {isEn ? "Configure" : "前往配置"}
        </Button>
      </>
    );
  }

  if (readiness.action === "connect" && canOpenBadge) {
    return (
      <Button
        type="button"
        size="xs"
        variant="default"
        data-testid={`${testIdPrefix}-connect-btn`}
        onClick={onOpenBadge}
      >
        {isEn ? "Connect model" : "连接模型"}
      </Button>
    );
  }

  if (readiness.action !== "none") {
    return (
      <Button
        type="button"
        size="xs"
        variant="default"
        data-testid={`${testIdPrefix}-open-channels-btn`}
        onClick={openChannels}
      >
        {isEn ? "Model channels" : "配置模型渠道"}
      </Button>
    );
  }

  return null;
}

export interface XtworkComposerReadinessBarProps {
  readonly readiness: ModelReadinessEvaluation;
  readonly blockedAttemptNotice: string | null;
  readonly hideCompactBar?: boolean | undefined;
  readonly badgeOpen: boolean;
  readonly canOpenBadge: boolean;
  readonly syncingCompany: boolean;
  readonly onOpenBadge: () => void;
  readonly onOpenProviderSetup?: (() => void) | undefined;
  readonly onOpenModelPicker?: (() => void) | undefined;
  readonly onRefreshProvider?: (() => void) | undefined;
  readonly onDismissBlockedAttempt: () => void;
}

let sessionCompactReadinessDismissed = false;

export function resetComposerReadinessDismissalForTests(): void {
  sessionCompactReadinessDismissed = false;
}

export const XtworkComposerReadinessBar = memo(function XtworkComposerReadinessBar({
  readiness,
  blockedAttemptNotice,
  hideCompactBar = false,
  badgeOpen,
  canOpenBadge,
  syncingCompany,
  onOpenBadge,
  onOpenProviderSetup,
  onOpenModelPicker,
  onRefreshProvider,
  onDismissBlockedAttempt,
}: XtworkComposerReadinessBarProps) {
  const isEn = useNavigatorLang() === "en";
  const navigate = useNavigate();
  const [expanded, setExpanded] = useState(false);
  const [dismissed, setDismissed] = useState(() => sessionCompactReadinessDismissed);

  const isAmber =
    readiness.kind === "signed-in-no-model" ||
    readiness.kind === "company-sync-failed" ||
    readiness.kind === "selected-model-unavailable" ||
    readiness.kind === "model-unselected" ||
    readiness.kind === "provider-unavailable";

  const showAlert = Boolean(blockedAttemptNotice) && !badgeOpen;

  const showCompactStrip =
    !readiness.ready &&
    !hideCompactBar &&
    !badgeOpen &&
    !showAlert &&
    readiness.kind !== "checking" &&
    (isAmber || !dismissed);

  if (!showCompactStrip && !showAlert) return null;

  const dismissCompact = () => {
    sessionCompactReadinessDismissed = true;
    setDismissed(true);
    setExpanded(false);
  };

  const headline =
    readiness.kind === "no-channel"
      ? isEn
        ? "No model connected yet"
        : "尚未连接模型"
      : readiness.kind === "signed-in-no-model"
        ? syncingCompany
          ? isEn
            ? "Syncing company models…"
            : "正在同步公司模型…"
          : isEn
            ? "Verified with WeCom, but no company models are available"
            : "已验证企业微信，暂无可用公司模型"
        : readiness.kind === "company-sync-failed"
          ? syncingCompany
            ? isEn
              ? "Syncing company models…"
              : "正在同步公司模型…"
            : isEn
              ? "Verified with WeCom, model sync failed"
              : "已验证，模型同步失败"
          : readiness.shortReason ?? (isEn ? "Selected model is not ready" : "当前所选模型暂不可用");

  const renderConnectActions = (includeDismissCompact: boolean) => (
    <>
      {canOpenBadge ? (
        <Button
          type="button"
          size="xs"
          variant="default"
          data-testid="readiness-toggle-setup"
          aria-expanded={expanded}
          onClick={() => setExpanded((prev) => !prev)}
        >
          <span>
            {expanded
              ? isEn
                ? "Collapse"
                : "收起"
              : isEn
                ? "Connect model"
                : "连接模型"}
          </span>
          {expanded ? (
            <ChevronDownIcon className="size-3" aria-hidden="true" />
          ) : (
            <ChevronRightIcon className="size-3" aria-hidden="true" />
          )}
        </Button>
      ) : (
        <Button
          type="button"
          size="xs"
          variant="default"
          data-testid="readiness-open-channels-btn"
          onClick={() => void navigate({ to: "/settings/channels" })}
        >
          <KeyRoundIcon className="size-3" aria-hidden="true" />
          <span>{isEn ? "Connect model" : "配置模型渠道"}</span>
        </Button>
      )}
      {includeDismissCompact ? (
        <Button
          type="button"
          size="xs"
          variant="ghost"
          data-testid="readiness-dismiss-btn"
          onClick={dismissCompact}
        >
          {isEn ? "Later" : "稍后再说"}
        </Button>
      ) : null}
    </>
  );

  const renderConnectExpandedPanel = () => (
    <div
      data-testid="readiness-expanded-panel"
      className="flex flex-col gap-2 border-t border-border/70 px-3 py-2.5 text-muted-foreground"
    >
      <p className="xtwork-cjk-prose break-words leading-relaxed">
        {isEn
          ? "Use a WeCom badge for company models or set up a personal channel. Your draft and attachments stay saved."
          : "可领企业微信工牌用公司模型，或配置个人渠道；草稿和附件会保留。"}
      </p>
      <div className="flex flex-wrap items-center gap-1.5">
        {canOpenBadge ? (
          <Button
            type="button"
            size="xs"
            variant="default"
            data-testid="readiness-open-badge-btn"
            onClick={() => {
              setExpanded(false);
              onOpenBadge();
            }}
          >
            <ScanLineIcon className="size-3" aria-hidden="true" />
            <span>{isEn ? "WeCom badge" : "企业微信领工牌"}</span>
          </Button>
        ) : null}
        <Button
          type="button"
          size="xs"
          variant={canOpenBadge ? "outline" : "default"}
          data-testid="readiness-open-channels-btn"
          onClick={() => void navigate({ to: "/settings/channels" })}
        >
          <KeyRoundIcon className="size-3" aria-hidden="true" />
          <span>{isEn ? "Personal channels" : "个人渠道"}</span>
        </Button>
      </div>
    </div>
  );

  return (
    <div
      className="mx-3 mb-1.5 flex flex-col gap-1.5"
      data-testid="xtwork-composer-readiness-container"
    >
      {showCompactStrip ? (
        <div
          role="status"
          data-testid="xtwork-composer-readiness-bar"
          data-readiness-kind={readiness.kind}
          className={`xtwork-panel-enter-bottom flex flex-col rounded-xl border text-xs ${
            isAmber
              ? "border-amber-500/35 bg-amber-500/8 text-foreground"
              : "border-border/80 bg-muted/45 text-foreground"
          }`}
        >
          <div className="flex flex-col items-stretch gap-2 px-3 py-2 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between">
            <div className="flex min-w-0 items-start gap-2 sm:min-w-[14rem] sm:flex-1 sm:items-center">
              {isAmber ? (
                <AlertCircleIcon
                  className="mt-0.5 size-3.5 shrink-0 text-amber-700 dark:text-amber-300 sm:mt-0"
                  aria-hidden="true"
                />
              ) : (
                <CpuIcon
                  className="mt-0.5 size-3.5 shrink-0 text-muted-foreground sm:mt-0"
                  aria-hidden="true"
                />
              )}
              <span className="xtwork-cjk-prose min-w-0 flex-1 break-words leading-snug font-medium">
                {headline}
              </span>
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              {readiness.kind === "no-channel" ? (
                renderConnectActions(true)
              ) : (
                <XtworkReadinessActions
                  readiness={readiness}
                  canOpenBadge={canOpenBadge}
                  syncingCompany={syncingCompany}
                  onOpenBadge={onOpenBadge}
                  onOpenProviderSetup={onOpenProviderSetup}
                  onOpenModelPicker={onOpenModelPicker}
                  onRefreshProvider={onRefreshProvider}
                />
              )}
            </div>
          </div>

          {expanded && canOpenBadge && readiness.kind === "no-channel"
            ? renderConnectExpandedPanel()
            : null}

          {!syncingCompany &&
          readiness.kind === "company-sync-failed" &&
          readiness.detailMessage ? (
            <div className="xtwork-cjk-prose break-words border-t border-amber-500/20 px-3 py-1.5 text-[11px] leading-relaxed text-amber-900 dark:text-amber-200">
              {readiness.detailMessage}
            </div>
          ) : null}
        </div>
      ) : null}

      {showAlert ? (
        <div
          role="alert"
          data-testid="composer-model-blocked-alert"
          className="xtwork-panel-enter-bottom flex flex-col rounded-xl border border-destructive/30 bg-destructive/8 text-xs text-destructive"
        >
          <div className="flex flex-col items-stretch gap-2 px-3 py-2 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between">
            <div className="flex min-w-0 items-start gap-2 sm:min-w-[14rem] sm:flex-1 sm:items-center">
              <AlertCircleIcon className="mt-0.5 size-3.5 shrink-0 sm:mt-0" aria-hidden="true" />
              <span className="xtwork-cjk-prose min-w-0 flex-1 break-words leading-snug">
                {blockedAttemptNotice}
              </span>
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              {!readiness.ready ? (
                readiness.kind === "no-channel" ? (
                  renderConnectActions(false)
                ) : (
                  <XtworkReadinessActions
                    readiness={readiness}
                    canOpenBadge={canOpenBadge}
                    syncingCompany={syncingCompany}
                    testIdPrefix="blocked-alert"
                    onOpenBadge={onOpenBadge}
                    onOpenProviderSetup={onOpenProviderSetup}
                    onOpenModelPicker={onOpenModelPicker}
                    onRefreshProvider={onRefreshProvider}
                  />
                )
              ) : null}
              <Button
                type="button"
                size="icon-xs"
                variant="ghost-muted"
                aria-label={isEn ? "Dismiss notice" : "收起提示"}
                onClick={() => {
                  setExpanded(false);
                  onDismissBlockedAttempt();
                }}
              >
                <XIcon className="size-3" />
              </Button>
            </div>
          </div>
          {expanded && canOpenBadge && readiness.kind === "no-channel"
            ? renderConnectExpandedPanel()
            : null}
        </div>
      ) : null}
    </div>
  );
});
