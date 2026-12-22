import {
  AlertCircleIcon,
  ArrowRightIcon,
  CheckCircle2Icon,
  DownloadIcon,
  Loader2Icon,
  PencilIcon,
  RefreshCwIcon,
  ScanLineIcon,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useNavigatorLang } from "../leader/leaderTypes";
import { isLightAvatarBodyColor, parseNavigatorAvatar } from "../leader/navigatorAvatarModel";
import { NavigatorBotAvatar } from "../leader/NavigatorBotAvatar";
import { Button } from "../ui/button";
import { XtworkBrandWordmark } from "../xtwork/XtworkBrandWordmark";
import {
  refreshModelChannelsState,
  useModelChannelsState,
} from "../xtwork/modelChannelsStore";
import "../xtwork/xtworkMotion.css";
import type { ChiefProfileDraft } from "./XtworkChiefPersonalizeDialog";
import { XtworkOnboardingConnectDialog } from "./XtworkOnboardingConnectDialog";
import { XtworkWalkthroughStage } from "./XtworkWalkthroughStage";
import { isValidChannelsState, resolveOnboardingModelStatus } from "./xtworkOnboardingContent";

export interface XtworkOnboardingScreenProps {
  readonly mode: "initial" | "reopened";
  readonly chiefDraft: ChiefProfileDraft;
  readonly submitting: boolean;
  readonly submittingLabel?: string | undefined;
  readonly submitError?: string | undefined;
  readonly retrySubmitLabel?: string | undefined;
  readonly onRetrySubmit?: (() => void) | undefined;
  readonly onOpenCustomize: () => void;
  readonly onOpenLegacyImport: () => void;
  readonly onOpenChannels?: (() => void) | undefined;
  readonly onPickStarter: (promptText: string) => void;
  readonly onPrimaryAction: () => void;
}

export function XtworkOnboardingScreen({
  mode,
  chiefDraft,
  submitting,
  submittingLabel = "",
  submitError = "",
  retrySubmitLabel = "",
  onRetrySubmit,
  onOpenCustomize,
  onOpenLegacyImport,
  onOpenChannels,
  onPickStarter,
  onPrimaryAction,
}: XtworkOnboardingScreenProps) {
  const isEn = useNavigatorLang() === "en";
  const modelStore = useModelChannelsState(true);
  const modelStatus = resolveOnboardingModelStatus(modelStore, isEn);
  const [connectOpen, setConnectOpen] = useState(false);
  const connectButtonRef = useRef<HTMLButtonElement | null>(null);
  const postSyncFocusRef = useRef<HTMLButtonElement | null>(null);
  const errorAlertRef = useRef<HTMLDivElement | null>(null);
  const retrySubmitButtonRef = useRef<HTMLButtonElement | null>(null);
  const retryFocusPendingRef = useRef(false);

  useEffect(() => {
    if (!submitError) return;
    errorAlertRef.current?.scrollIntoView({ block: "nearest", behavior: "auto" });
    if (!onRetrySubmit) return;
    const frame = window.requestAnimationFrame(() => {
      const active = document.activeElement;
      if (active instanceof Element && active.closest('[role="dialog"]:not([data-ending-style])')) {
        return;
      }
      retrySubmitButtonRef.current?.focus({ preventScroll: true });
    });
    return () => window.cancelAnimationFrame(frame);
  }, [submitError, onRetrySubmit]);

  useEffect(() => {
    if (
      !retryFocusPendingRef.current ||
      modelStatus.kind === "error" ||
      modelStatus.kind === "checking"
    ) {
      return;
    }
    retryFocusPendingRef.current = false;
    const active = document.activeElement;
    if (active && active !== document.body && active !== document.documentElement) {
      return;
    }
    const target = connectButtonRef.current?.isConnected
      ? connectButtonRef.current
      : postSyncFocusRef.current?.isConnected
        ? postSyncFocusRef.current
        : null;
    target?.focus({ preventScroll: true });
  }, [modelStatus.kind]);

  const avatarLight = isLightAvatarBodyColor(parseNavigatorAvatar(chiefDraft.avatar).color);
  const chiefDisplayName = chiefDraft.name.trim() || (isEn ? "Xiaotong" : "小瞳");
  const needsModelAction =
    modelStatus.kind === "disconnected" ||
    modelStatus.kind === "waiting" ||
    modelStatus.kind === "signed-in-no-model" ||
    modelStatus.kind === "sync-failed";

  const connectButtonLabel =
    modelStatus.kind === "waiting"
      ? isEn
        ? "View verification"
        : "查看工牌验证"
      : modelStatus.kind === "sync-failed"
        ? isEn
          ? "Retry or manage models"
          : "重试同步或连接模型"
        : isEn
          ? "Connect a model"
          : "连接模型";

  return (
    <div
      data-testid={mode === "initial" ? "chief-navigator-onboarding" : "reopened-onboarding-view"}
      className="xtwork-panel-enter-fade mx-auto flex w-full max-w-[1120px] flex-col gap-5"
    >
      {mode === "reopened" ? (
        <div
          role="status"
          data-testid="reopened-onboarding-notice"
          className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border/80 bg-muted/40 px-4 py-2.5 text-[13px] text-foreground"
        >
          <span className="xtwork-cjk-prose min-w-0 flex-1">
            {isEn
              ? "Your conversation, pending items, and drafts stay untouched."
              : "正在重看引导，原有对话、待处理与草稿都会保留。"}
          </span>
          <Button
            ref={postSyncFocusRef}
            type="button"
            size="sm"
            variant="default"
            data-testid="onboarding-return-btn"
            onClick={onPrimaryAction}
          >
            {isEn ? "Return to conversation" : "返回原对话"}
          </Button>
        </div>
      ) : null}

      <div className="grid grid-cols-1 items-start gap-7 min-[900px]:grid-cols-[316px_minmax(0,1fr)] min-[900px]:gap-7 lg:grid-cols-[364px_minmax(0,1fr)] lg:gap-10">
        <div className="flex min-w-0 flex-col gap-5 min-[900px]:pt-2">
          <XtworkBrandWordmark size="standalone" classicOverride />

          <div className="space-y-2.5">
            <h1
              data-testid="chief-onboarding-title"
              className="xtwork-cjk-heading text-[26px] font-semibold tracking-tight text-foreground sm:text-[32px] sm:leading-[1.18]"
            >
              {isEn ? "Welcome to Xiaotong Work" : "欢迎来到小瞳 Work"}
            </h1>
            <p className="xtwork-cjk-prose text-[15px] leading-relaxed text-muted-foreground">
              {isEn
                ? "Hand tasks to Xiaotong and keep progress and schedule in one place."
                : "把任务交给小瞳，随时跟进进度和日程。"}
            </p>
          </div>

          <div
            data-testid="chief-onboarding-persona"
            className="flex flex-wrap items-center justify-between gap-2 py-0.5"
          >
            <div className="flex min-w-0 items-center gap-2.5">
              <div
                aria-hidden="true"
                className={`flex size-9 shrink-0 items-center justify-center rounded-xl ${
                  avatarLight
                    ? "bg-foreground/[0.06] ring-1 ring-border/70 dark:bg-white/10"
                    : "bg-muted/70"
                }`}
              >
                <NavigatorBotAvatar
                  avatar={chiefDraft.avatar}
                  size={28}
                  still
                  testId="chief-onboarding-avatar-preview"
                />
              </div>
              <div className="flex min-w-0 items-center gap-1.5 text-[14px]">
                <span className="text-muted-foreground">
                  {isEn ? "Assistant" : "你的助手"}
                </span>
                <span
                  data-testid="chief-onboarding-persona-name"
                  className="truncate font-semibold text-foreground"
                >
                  {chiefDisplayName}
                </span>
              </div>
            </div>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              data-testid="chief-onboarding-customize-btn"
              disabled={submitting}
              className="h-8 px-2.5 text-[13px] text-muted-foreground hover:text-foreground"
              onClick={onOpenCustomize}
            >
              <PencilIcon className="size-3.5" aria-hidden="true" />
              <span>{isEn ? "Customize" : "修改"}</span>
            </Button>
          </div>

          <div className="flex flex-col gap-3">
            <div
              role="status"
              data-testid="onboarding-model-status"
              data-model-status={modelStatus.kind}
              className="flex flex-col gap-1 text-[13.5px]"
            >
              <div className="flex items-start gap-2">
                {modelStatus.kind === "ready" ? (
                  <CheckCircle2Icon
                    className="mt-0.5 size-4 shrink-0 text-emerald-700 dark:text-emerald-300"
                    aria-hidden="true"
                  />
                ) : modelStatus.kind === "checking" || modelStatus.kind === "waiting" ? (
                  <Loader2Icon
                    className="mt-0.5 size-4 shrink-0 text-muted-foreground motion-safe:animate-spin"
                    aria-hidden="true"
                  />
                ) : modelStatus.kind === "error" || modelStatus.kind === "sync-failed" ? (
                  <AlertCircleIcon
                    className="mt-0.5 size-4 shrink-0 text-amber-700 dark:text-amber-300"
                    aria-hidden="true"
                  />
                ) : (
                  <ScanLineIcon
                    className="mt-0.5 size-4 shrink-0 text-muted-foreground"
                    aria-hidden="true"
                  />
                )}
                <span
                  className={`xtwork-cjk-prose min-w-0 flex-1 leading-relaxed ${
                    modelStatus.kind === "ready" ||
                    modelStatus.kind === "error" ||
                    modelStatus.kind === "sync-failed"
                      ? "font-medium text-foreground"
                      : "text-muted-foreground"
                  }`}
                >
                  {modelStatus.summaryText}
                </span>
                {modelStatus.kind === "error" ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    data-testid="onboarding-model-retry-btn"
                    className="h-7 shrink-0 px-2 text-[13px]"
                    onClick={() => {
                      retryFocusPendingRef.current = true;
                      void refreshModelChannelsState().then((next) => {
                        if (!isValidChannelsState(next)) retryFocusPendingRef.current = false;
                      });
                    }}
                  >
                    <RefreshCwIcon className="size-3.5" aria-hidden="true" />
                    <span>{isEn ? "Retry" : "重试"}</span>
                  </Button>
                ) : null}
              </div>
              {modelStatus.detailError && modelStatus.kind === "sync-failed" ? (
                <p className="xtwork-cjk-prose pl-6 text-[12.5px] text-muted-foreground">
                  {modelStatus.detailError}
                </p>
              ) : null}
            </div>

            {mode === "initial" ? (
              <div className="flex flex-col gap-2.5 sm:flex-row sm:flex-wrap sm:items-center">
                {needsModelAction ? (
                  <>
                    <Button
                      ref={connectButtonRef}
                      type="button"
                      size="default"
                      variant="default"
                      data-testid="chief-onboarding-connect-btn"
                      disabled={submitting}
                      className="h-10 w-full px-5 text-[14px] font-medium sm:w-auto"
                      onClick={() => setConnectOpen(true)}
                    >
                      <ScanLineIcon className="size-4" aria-hidden="true" />
                      <span>{connectButtonLabel}</span>
                    </Button>
                    <Button
                      type="button"
                      size="default"
                      variant="outline"
                      data-testid="chief-onboarding-submit"
                      disabled={submitting || !chiefDraft.name.trim()}
                      className="h-10 w-full px-4 text-[14px] sm:w-auto"
                      onClick={onPrimaryAction}
                    >
                      {submitting ? (
                        <Loader2Icon
                          className="size-4 motion-safe:animate-spin"
                          aria-hidden="true"
                        />
                      ) : (
                        <ArrowRightIcon className="size-4" aria-hidden="true" />
                      )}
                      <span>{isEn ? "Enter workspace first" : "先进入工作区"}</span>
                    </Button>
                  </>
                ) : (
                  <>
                    <Button
                      ref={postSyncFocusRef}
                      type="button"
                      size="default"
                      variant="default"
                      data-testid="chief-onboarding-submit"
                      disabled={submitting || !chiefDraft.name.trim()}
                      className="h-10 w-full px-5 text-[14px] font-medium sm:w-auto"
                      onClick={onPrimaryAction}
                    >
                      {submitting ? (
                        <Loader2Icon
                          className="size-4 motion-safe:animate-spin"
                          aria-hidden="true"
                        />
                      ) : (
                        <ArrowRightIcon className="size-4" aria-hidden="true" />
                      )}
                      <span>
                        {modelStatus.kind === "ready"
                          ? isEn
                            ? "Start chatting"
                            : "开始对话"
                          : isEn
                            ? "Enter workspace"
                            : "进入工作区"}
                      </span>
                    </Button>
                    {modelStatus.kind === "error" ? (
                      <Button
                        ref={connectButtonRef}
                        type="button"
                        size="default"
                        variant="outline"
                        data-testid="chief-onboarding-connect-btn"
                        disabled={submitting}
                        className="h-10 w-full px-4 text-[14px] sm:w-auto"
                        onClick={() => setConnectOpen(true)}
                      >
                        <ScanLineIcon className="size-4" aria-hidden="true" />
                        <span>{isEn ? "Connect a model" : "连接模型"}</span>
                      </Button>
                    ) : null}
                  </>
                )}
              </div>
            ) : needsModelAction ? (
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  ref={connectButtonRef}
                  type="button"
                  size="sm"
                  variant="default"
                  data-testid="chief-onboarding-connect-btn"
                  className="h-9 px-4 text-[13.5px]"
                  onClick={() => setConnectOpen(true)}
                >
                  <ScanLineIcon className="size-4" aria-hidden="true" />
                  <span>{connectButtonLabel}</span>
                </Button>
              </div>
            ) : null}
          </div>

          {submitting && submittingLabel ? (
            <div
              role="status"
              data-testid="chief-onboarding-submitting"
              className="flex items-center gap-2 rounded-xl border border-border/80 bg-muted/40 px-3.5 py-2.5 text-[13px] text-foreground"
            >
              <Loader2Icon
                className="size-4 shrink-0 motion-safe:animate-spin"
                aria-hidden="true"
              />
              <span className="xtwork-cjk-prose min-w-0 flex-1 break-words">
                {submittingLabel}
              </span>
            </div>
          ) : null}

          {submitError ? (
            <div
              ref={errorAlertRef}
              data-testid="chief-onboarding-error"
              role="alert"
              className="flex flex-col gap-2.5 rounded-xl border border-destructive/30 bg-destructive/8 px-3.5 py-3 text-[13px] text-destructive"
            >
              <div className="flex items-start gap-2">
                <AlertCircleIcon className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
                <span className="xtwork-cjk-prose min-w-0 flex-1 break-words leading-relaxed">
                  {submitError}
                </span>
              </div>
              {onRetrySubmit && retrySubmitLabel ? (
                <div className="flex flex-wrap items-center gap-2 pl-6">
                  <Button
                    ref={retrySubmitButtonRef}
                    type="button"
                    size="sm"
                    variant="outline"
                    data-testid="chief-onboarding-retry-target-btn"
                    disabled={submitting || !chiefDraft.name.trim()}
                    className="h-8 border-destructive/35 bg-background text-[13px] text-foreground hover:bg-accent"
                    onClick={onRetrySubmit}
                  >
                    <RefreshCwIcon className="size-3.5" aria-hidden="true" />
                    <span>{retrySubmitLabel}</span>
                  </Button>
                </div>
              ) : null}
            </div>
          ) : null}

          <section
            aria-label={isEn ? "Import from legacy Xiaotong Work" : "从旧版小瞳 Work 导入"}
            data-testid="onboarding-legacy-return-banner"
            className="flex flex-col gap-2.5 border-t border-border/60 pt-4 sm:flex-row sm:items-center sm:justify-between"
          >
            <div className="min-w-0">
              <div className="xtwork-cjk-heading text-[13.5px] font-medium text-foreground">
                {isEn ? "Legacy Xiaotong Work" : "旧版小瞳 Work"}
              </div>
              <p className="xtwork-cjk-prose mt-0.5 text-[13px] leading-snug text-muted-foreground">
                {isEn ? "Original files stay untouched." : "不改旧文件，没配模型也能回看。"}
              </p>
            </div>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              data-testid="chief-onboarding-legacy-import-btn"
              disabled={submitting}
              className="h-9 shrink-0 self-start border border-border/75 px-3 text-[13px] sm:self-center"
              onClick={onOpenLegacyImport}
            >
              <DownloadIcon className="size-3.5" aria-hidden="true" />
              <span>{isEn ? "Import legacy chats" : "导入旧版对话"}</span>
            </Button>
          </section>
        </div>

        <XtworkWalkthroughStage
          chiefName={chiefDisplayName}
          chiefAvatar={chiefDraft.avatar}
          submitting={submitting}
          onFillDemoDraft={onPickStarter}
        />
      </div>

      <XtworkOnboardingConnectDialog
        open={connectOpen}
        onOpenChange={setConnectOpen}
        chiefDraft={chiefDraft}
        submitting={submitting}
        postSyncFocusRef={postSyncFocusRef}
        cancelFocusRef={connectButtonRef}
        onOpenChannels={() => {
          onOpenChannels?.();
        }}
      />
    </div>
  );
}
