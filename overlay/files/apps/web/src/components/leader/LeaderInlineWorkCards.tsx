import { memo, useState } from "react";
import { useNavigate } from "@tanstack/react-router";
import type { EnvironmentId } from "@t3tools/contracts";
import {
  AlertCircleIcon,
  ArrowUpRightIcon,
  CheckCircle2Icon,
  ClockIcon,
  EyeIcon,
  FileTextIcon,
  FolderPlusIcon,
  Loader2Icon,
  ReplyIcon,
  SquareIcon,
} from "lucide-react";
import { usePrimaryEnvironmentId } from "../../state/environments";
import { formatXtworkError } from "../xtwork/xtworkErrorMessages";
import "../xtwork/xtworkMotion.css";
import { isPrimaryDesktopEnvironment } from "./leaderDirectoryStore";
import { useLeaderWorkCardsContext } from "./LeaderWorkCardsContext";
import {
  useNavigatorLang,
  type NavigatorLang,
  type WorkCard,
  type WorkCardReportState,
} from "./leaderTypes";
import {
  promoteWorkThread,
  setReplyQuote,
  stopWorkTask,
  useActiveReplyQuote,
  useMessageWorkCards,
} from "./leaderWorkCardsStore";

export interface WorkCardStatusPresentation {
  readonly label: string;
  readonly tone: "active" | "waiting" | "attention" | "done" | "stopped" | "failed";
}

export function resolveWorkCardStatusPresentation(
  card: Pick<WorkCard, "status" | "outcomeKind" | "waitingReason">,
  lang: NavigatorLang,
): WorkCardStatusPresentation {
  const isEn = lang === "en";
  if (card.waitingReason === "stopping") {
    return { label: isEn ? "Stopping" : "正在停止", tone: "waiting" };
  }
  if (card.waitingReason === "approval") {
    return { label: isEn ? "Awaiting approval" : "等待审批", tone: "attention" };
  }
  if (card.waitingReason === "user_input") {
    return { label: isEn ? "Needs you" : "需要你", tone: "attention" };
  }
  if (card.waitingReason === "checkout_busy") {
    return { label: isEn ? "Waiting for workspace write" : "等待同目录写入", tone: "waiting" };
  }
  if (card.waitingReason === "capacity") {
    return { label: isEn ? "Waiting for slot" : "等待并发名额", tone: "waiting" };
  }
  if (card.waitingReason === "navigator_paused") {
    return { label: isEn ? "Navigator paused" : "领航员已暂停", tone: "waiting" };
  }
  if (card.waitingReason === "preparing") {
    return { label: isEn ? "Preparing" : "准备中", tone: "waiting" };
  }
  if (card.status === "queued") {
    return { label: isEn ? "Preparing" : "准备中", tone: "waiting" };
  }
  if (card.status === "in_progress") {
    return { label: isEn ? "Running" : "进行中", tone: "active" };
  }
  if (card.status === "done") {
    return { label: isEn ? "Done" : "已完成", tone: "done" };
  }
  if (card.status === "cancelled" || card.outcomeKind === "stopped") {
    return { label: isEn ? "Stopped" : "已停止", tone: "stopped" };
  }
  if (card.outcomeKind === "needs_user") {
    return { label: isEn ? "Needs you" : "需要你", tone: "attention" };
  }
  return { label: isEn ? "Failed" : "执行失败", tone: "failed" };
}

function resolveReportStateLabel(
  reportState: WorkCardReportState,
  lang: NavigatorLang,
): string | null {
  const isEn = lang === "en";
  if (reportState === "pending") return isEn ? "Reporting" : "待汇报";
  if (reportState === "delivered") return isEn ? "Reported" : "已汇报";
  if (reportState === "failed") return isEn ? "Report failed" : "汇报失败";
  return null;
}

function statusBadgeClass(tone: WorkCardStatusPresentation["tone"]): string {
  switch (tone) {
    case "active":
      return "bg-primary/12 text-primary";
    case "waiting":
      return "bg-muted text-muted-foreground";
    case "attention":
      return "bg-amber-500/14 text-amber-700 dark:text-amber-300";
    case "done":
      return "bg-emerald-500/12 text-emerald-700 dark:text-emerald-300";
    case "failed":
      return "bg-destructive/12 text-destructive";
    case "stopped":
      return "bg-muted text-muted-foreground";
  }
}

interface InlineWorkCardItemProps {
  readonly card: WorkCard;
  readonly environmentId: EnvironmentId;
  readonly primaryEnvironmentId: EnvironmentId | null;
  readonly originThreadId: string;
  readonly isQuoted: boolean;
  readonly lang: NavigatorLang;
  readonly onOpenThread: (threadId: string) => void;
  readonly onFocusComposer?: () => void;
}

const InlineWorkCardItem = memo(function InlineWorkCardItem({
  card,
  environmentId,
  primaryEnvironmentId,
  originThreadId,
  isQuoted,
  lang,
  onOpenThread,
  onFocusComposer,
}: InlineWorkCardItemProps) {
  const isEn = lang === "en";
  const [busyAction, setBusyAction] = useState<"stop" | "promote" | null>(null);
  const [actionError, setActionError] = useState("");

  const statusMeta = resolveWorkCardStatusPresentation(card, lang);
  const reportLabel = resolveReportStateLabel(card.reportState, lang);
  const canStop =
    (card.status === "in_progress" || card.status === "queued") &&
    card.waitingReason !== "stopping";
  const canPromote =
    card.isNoProject && card.status !== "in_progress" && card.status !== "queued";
  const projectLabel = card.isNoProject
    ? isEn
      ? "No project"
      : "无项目"
    : card.projectTitle || (isEn ? "Project" : "项目");
  const primaryText = card.blockedReason ?? card.resultSummary;

  const handleReply = () => {
    if (!isPrimaryDesktopEnvironment(environmentId, primaryEnvironmentId)) return;
    setActionError("");
    setReplyQuote({
      environmentId,
      originThreadId,
      taskId: card.taskId,
      threadId: card.threadId,
      title: card.title,
      assigneeName: card.assigneeName || (isEn ? "Navigator" : "领航员"),
    });
    onFocusComposer?.();
  };

  const handleStop = async () => {
    if (busyAction !== null) return;
    if (!isPrimaryDesktopEnvironment(environmentId, primaryEnvironmentId)) return;
    setBusyAction("stop");
    setActionError("");
    try {
      await stopWorkTask({
        originThreadId,
        taskId: card.taskId,
        environmentId,
        primaryEnvironmentId,
      });
    } catch (cause) {
      setActionError(
        formatXtworkError(cause, {
          lang,
          fallback: isEn ? "Failed to stop work thread." : "停止工作线程失败。",
        }),
      );
    }
    setBusyAction(null);
  };

  const handlePromote = async () => {
    if (busyAction !== null) return;
    if (!isPrimaryDesktopEnvironment(environmentId, primaryEnvironmentId)) return;
    setBusyAction("promote");
    setActionError("");
    try {
      await promoteWorkThread({
        originThreadId,
        taskId: card.taskId,
        environmentId,
        primaryEnvironmentId,
      });
    } catch (cause) {
      setActionError(
        formatXtworkError(cause, {
          lang,
          fallback: isEn ? "Failed to save as project." : "保存为项目失败。",
        }),
      );
    }
    setBusyAction(null);
  };

  return (
    <article
      data-testid={`leader-work-card-${card.taskId}`}
      data-status={card.status}
      data-waiting-reason={card.waitingReason ?? ""}
      data-outcome-kind={card.outcomeKind ?? ""}
      data-workspace-mode={card.workspaceMode}
      data-report-state={card.reportState ?? ""}
      className={`rounded-xl border px-3.5 py-2.5 text-xs transition-colors motion-reduce:transition-none ${
        isQuoted
          ? "border-primary/50 bg-primary/[0.04]"
          : "border-border/80 bg-card/75 hover:border-border"
      }`}
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <h4
              data-testid={`work-card-title-${card.taskId}`}
              className="min-w-0 truncate text-[13px] font-medium text-foreground"
            >
              {card.title}
            </h4>
            {card.workspaceMode === "read" ? (
              <span
                data-testid={`work-card-readonly-${card.taskId}`}
                className="inline-flex shrink-0 items-center gap-1 rounded border border-border/80 bg-muted/50 px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground"
              >
                <EyeIcon aria-hidden="true" className="size-2.5" />
                {isEn ? "Read-only" : "只读"}
              </span>
            ) : null}
          </div>
          <div className="mt-0.5 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[11px] text-muted-foreground">
            <span data-testid={`work-card-assignee-${card.taskId}`} className="truncate">
              {card.assigneeName || (isEn ? "Chief Navigator" : "总主管")}
            </span>
            <span aria-hidden="true">·</span>
            <span data-testid={`work-card-project-${card.taskId}`} className="truncate">
              {projectLabel}
            </span>
            {reportLabel ? (
              <>
                <span aria-hidden="true">·</span>
                <span
                  data-testid={`work-card-report-state-${card.taskId}`}
                  className={
                    card.reportState === "failed"
                      ? "font-medium text-destructive"
                      : "text-muted-foreground"
                  }
                >
                  {reportLabel}
                </span>
              </>
            ) : null}
          </div>
        </div>

        <span
          data-testid={`work-card-status-${card.taskId}`}
          className={`inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium ${statusBadgeClass(
            statusMeta.tone,
          )}`}
        >
          {statusMeta.tone === "active" ? (
            <Loader2Icon aria-hidden="true" className="size-3 animate-spin motion-reduce:animate-none" />
          ) : statusMeta.tone === "waiting" ? (
            <ClockIcon aria-hidden="true" className="size-3" />
          ) : statusMeta.tone === "done" ? (
            <CheckCircle2Icon aria-hidden="true" className="size-3" />
          ) : statusMeta.tone === "attention" || statusMeta.tone === "failed" ? (
            <AlertCircleIcon aria-hidden="true" className="size-3" />
          ) : null}
          <span>{statusMeta.label}</span>
        </span>
      </div>

      {primaryText ? (
        <p
          data-testid={`work-card-summary-${card.taskId}`}
          className={`xtwork-cjk-prose mt-2 line-clamp-3 whitespace-pre-wrap break-words text-xs leading-relaxed ${
            card.blockedReason ? "text-amber-800 dark:text-amber-200" : "text-foreground/85"
          }`}
        >
          {primaryText}
        </p>
      ) : null}

      {card.deliverables.length > 0 ? (
        <ul
          data-testid={`work-card-deliverables-${card.taskId}`}
          className="mt-2 flex flex-wrap gap-1.5"
        >
          {card.deliverables.map((item) => (
            <li
              key={`${item.path}:${item.title}`}
              title={item.path}
              className="inline-flex max-w-full items-center gap-1 rounded-md border border-border/70 bg-muted/40 px-2 py-0.5 text-[11px] text-foreground/85"
            >
              <FileTextIcon aria-hidden="true" className="size-3 shrink-0 text-muted-foreground" />
              <span className="truncate">{item.title || item.path}</span>
            </li>
          ))}
        </ul>
      ) : null}

      {actionError ? (
        <p
          data-testid={`work-card-error-${card.taskId}`}
          role="alert"
          className="mt-2 rounded-md border border-destructive/30 bg-destructive/5 px-2 py-1 text-[11px] text-destructive"
        >
          {actionError}
        </p>
      ) : null}

      <div className="mt-2.5 flex flex-wrap items-center justify-between gap-1.5 border-t border-border/50 pt-2">
        <div className="flex flex-wrap items-center gap-1">
          <button
            type="button"
            data-testid={`work-card-reply-${card.taskId}`}
            aria-pressed={isQuoted}
            onClick={handleReply}
            className={`xtwork-press inline-flex h-7 items-center gap-1 rounded-md px-2 text-[11px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none ${
              isQuoted
                ? "bg-primary/14 text-primary"
                : "text-foreground/85 hover:bg-accent hover:text-foreground"
            }`}
          >
            <ReplyIcon aria-hidden="true" className="size-3" />
            <span>{isEn ? "Reply" : "回复"}</span>
          </button>

          {canStop ? (
            <button
              type="button"
              data-testid={`work-card-stop-${card.taskId}`}
              disabled={busyAction !== null}
              onClick={() => void handleStop()}
              className="xtwork-press inline-flex h-7 items-center gap-1 rounded-md px-2 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-destructive/10 hover:text-destructive focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50 motion-reduce:transition-none"
            >
              {busyAction === "stop" ? (
                <Loader2Icon aria-hidden="true" className="size-3 animate-spin motion-reduce:animate-none" />
              ) : (
                <SquareIcon aria-hidden="true" className="size-2.5 fill-current" />
              )}
              <span>{isEn ? "Stop" : "停止"}</span>
            </button>
          ) : null}

          {canPromote ? (
            <button
              type="button"
              data-testid={`work-card-promote-${card.taskId}`}
              disabled={busyAction !== null}
              onClick={() => void handlePromote()}
              className="xtwork-press inline-flex h-7 items-center gap-1 rounded-md px-2 text-[11px] font-medium text-foreground/85 transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50 motion-reduce:transition-none"
            >
              {busyAction === "promote" ? (
                <Loader2Icon aria-hidden="true" className="size-3 animate-spin motion-reduce:animate-none" />
              ) : (
                <FolderPlusIcon aria-hidden="true" className="size-3" />
              )}
              <span>{isEn ? "Save as project" : "保存为项目"}</span>
            </button>
          ) : null}
        </div>

        <button
          type="button"
          data-testid={`work-card-open-${card.taskId}`}
          onClick={() => onOpenThread(card.threadId)}
          className="xtwork-press inline-flex h-7 items-center gap-1 rounded-md px-2 text-[11px] font-medium text-primary transition-colors hover:bg-primary/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none"
        >
          <span>{isEn ? "Open" : "打开"}</span>
          <ArrowUpRightIcon aria-hidden="true" className="size-3" />
        </button>
      </div>
    </article>
  );
});

export interface LeaderInlineWorkCardsProps {
  readonly messageId: string;
  readonly environmentId?: EnvironmentId;
  readonly originThreadId?: string;
  readonly onOpenThread?: (threadId: string) => void;
  readonly onFocusComposer?: () => void;
}

export const LeaderInlineWorkCards = memo(function LeaderInlineWorkCards({
  messageId,
  environmentId: environmentIdProp,
  originThreadId: originThreadIdProp,
  onOpenThread: onOpenThreadProp,
  onFocusComposer: onFocusComposerProp,
}: LeaderInlineWorkCardsProps) {
  const ctx = useLeaderWorkCardsContext();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const navigate = useNavigate();
  const lang = useNavigatorLang();
  const environmentId = environmentIdProp ?? ctx?.environmentId ?? null;
  const originThreadId = originThreadIdProp ?? ctx?.originThreadId ?? null;
  const isPrimaryDesktop =
    isPrimaryDesktopEnvironment(environmentId, primaryEnvironmentId) &&
    (ctx ? ctx.enabled : true);

  const cards = useMessageWorkCards(
    isPrimaryDesktop ? environmentId : null,
    isPrimaryDesktop ? originThreadId : null,
    isPrimaryDesktop ? messageId : null,
  );
  const activeQuote = useActiveReplyQuote(
    isPrimaryDesktop ? environmentId : null,
    isPrimaryDesktop && cards.length > 0 ? originThreadId : null,
  );

  if (!isPrimaryDesktop || !environmentId || !originThreadId || cards.length === 0) {
    return null;
  }

  const handleOpenThread = (targetThreadId: string) => {
    if (onOpenThreadProp) {
      onOpenThreadProp(targetThreadId);
    } else if (ctx) {
      ctx.openThread(targetThreadId);
    } else {
      void navigate({
        to: "/$environmentId/$threadId",
        params: { environmentId, threadId: targetThreadId },
      });
    }
  };

  const handleFocusComposer = onFocusComposerProp ?? ctx?.focusComposer;

  return (
    <div
      data-testid={`leader-inline-work-cards-${messageId}`}
      className="mt-2.5 flex flex-col gap-2"
    >
      {cards.map((card) => (
        <InlineWorkCardItem
          key={card.taskId}
          card={card}
          environmentId={environmentId}
          primaryEnvironmentId={primaryEnvironmentId}
          originThreadId={originThreadId}
          isQuoted={activeQuote?.taskId === card.taskId}
          lang={lang}
          onOpenThread={handleOpenThread}
          {...(handleFocusComposer ? { onFocusComposer: handleFocusComposer } : {})}
        />
      ))}
    </div>
  );
});
