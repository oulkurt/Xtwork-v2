import { memo, useEffect, useRef, useState, type TransitionEvent } from "react";
import { useNavigate } from "@tanstack/react-router";
import { ThreadId, type EnvironmentId } from "@t3tools/contracts";
import {
  AlertCircleIcon,
  ArrowUpRightIcon,
  CheckCircle2Icon,
  ChevronDownIcon,
  ChevronRightIcon,
  ClockIcon,
  EyeIcon,
  FileTextIcon,
  FolderPlusIcon,
  Loader2Icon,
  ReplyIcon,
  SquareIcon,
} from "lucide-react";
import {
  ARTIFACT_TYPE_META,
  extractArtifactIdFromUrl,
} from "@t3tools/shared/xtworkArtifacts";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { usePrimaryEnvironmentId } from "../../state/environments";
import { useRightPanelStore } from "../../rightPanelStore";
import { ArtifactTypeIcon } from "../artifacts/XtworkArtifactCard";
import { formatXtworkError } from "../xtwork/xtworkErrorMessages";
import "../xtwork/xtworkMotion.css";
import "./leaderSpatialTile.css";
import { isPrimaryDesktopEnvironment } from "./leaderDirectoryStore";
import { useLeaderWorkCardsContext } from "./LeaderWorkCardsContext";
import {
  useNavigatorLang,
  type NavigatorLang,
  type WorkCard,
  type WorkCardDeliverable,
  type WorkCardReportState,
} from "./leaderTypes";
import {
  promoteWorkThread,
  setReplyQuote,
  stopWorkTask,
  useActiveReplyQuote,
  useMessageWorkCards,
} from "./leaderWorkCardsStore";

export const MAX_INLINE_SPATIAL_CARDS = 3;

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

export function formatDeliverableLabel(title: string, path: string): string {
  const raw = title.trim() || path.trim();
  if (raw.length <= 36) return raw;
  const slashIdx = raw.lastIndexOf("/");
  if (slashIdx > 0 && raw.length - slashIdx <= 28) {
    const tail = raw.slice(slashIdx + 1);
    const headLen = Math.max(6, 34 - tail.length - 2);
    return `${raw.slice(0, headLen)}…/${tail}`;
  }
  return `${raw.slice(0, 18)}…${raw.slice(-14)}`;
}

function StatusGlyph({
  tone,
  sizeClass,
}: {
  readonly tone: WorkCardStatusPresentation["tone"];
  readonly sizeClass: string;
}) {
  if (tone === "active") {
    return <Loader2Icon aria-hidden="true" className={`${sizeClass} xtwork-spatial-spin`} />;
  }
  if (tone === "waiting") {
    return <ClockIcon aria-hidden="true" className={sizeClass} />;
  }
  if (tone === "done") {
    return <CheckCircle2Icon aria-hidden="true" className={sizeClass} />;
  }
  if (tone === "stopped") {
    return <SquareIcon aria-hidden="true" className={sizeClass} />;
  }
  return <AlertCircleIcon aria-hidden="true" className={sizeClass} />;
}

interface RetainedDetailSnapshot {
  readonly kind: "callout" | "progress";
  readonly tone: WorkCardStatusPresentation["tone"];
  readonly text: string;
}

interface RetainedDoneSnapshot {
  readonly summary: string;
  readonly deliverables: WorkCard["deliverables"];
  readonly actionError: string;
  readonly canPromote: boolean;
  readonly isQuoted: boolean;
}

interface RetainedBodySnapshot {
  readonly showDecision: boolean;
  readonly decisionText: string | null;
  readonly showDetail: boolean;
  readonly detail: RetainedDetailSnapshot | null;
  readonly deliverables: WorkCard["deliverables"];
  readonly actionError: string;
  readonly isNoProject: boolean;
  readonly canPromote: boolean;
  readonly canStop: boolean;
  readonly isApprovalWaiting: boolean;
  readonly isAttention: boolean;
  readonly isQuoted: boolean;
}

const COLLAPSE_CLEANUP_MS = 240;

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
  const prevToneRef = useRef(statusMeta.tone);
  const [liveCompleted, setLiveCompleted] = useState(false);

  useEffect(() => {
    const prev = prevToneRef.current;
    if (prev !== statusMeta.tone) {
      if ((prev === "active" || prev === "waiting") && statusMeta.tone === "done") {
        setLiveCompleted(true);
      } else if (statusMeta.tone !== "done") {
        setLiveCompleted(false);
      }
      prevToneRef.current = statusMeta.tone;
    }
  }, [statusMeta.tone]);
  const reportLabel = resolveReportStateLabel(card.reportState, lang);
  const isDone = statusMeta.tone === "done";
  const isAttention = statusMeta.tone === "attention";
  const isApprovalWaiting = card.waitingReason === "approval";
  const isFailedOrStopped = statusMeta.tone === "failed" || statusMeta.tone === "stopped";
  const isActiveOrWaiting = statusMeta.tone === "active" || statusMeta.tone === "waiting";
  const canStop =
    (card.status === "in_progress" || card.status === "queued") &&
    card.waitingReason !== "stopping";
  const canPromote =
    card.isNoProject && card.status !== "in_progress" && card.status !== "queued";
  const assigneeLabel = card.assigneeName.trim() || (isEn ? "Chief Navigator" : "总主管");
  const projectLabel = card.isNoProject
    ? isEn
      ? "No project"
      : "无项目"
    : card.projectTitle?.trim() || (isEn ? "Project" : "项目");
  const primaryText = (card.blockedReason ?? card.resultSummary ?? "").trim();
  const attentionText =
    primaryText ||
    (isApprovalWaiting
      ? isEn
        ? "This work thread is waiting for a native approval. Open it to approve or deny."
        : "该工作线程正在等待原生审批，请打开工作线程完成确认。"
      : isEn
        ? "Waiting for your decision before continuing."
        : "等待你确认下一步方向后再继续执行。");
  const showDecision = isAttention && !isDone;
  const activeDetail: RetainedDetailSnapshot | null =
    !isDone && !isAttention && primaryText
      ? isFailedOrStopped
        ? { kind: "callout", tone: statusMeta.tone, text: primaryText }
        : isActiveOrWaiting
          ? { kind: "progress", tone: statusMeta.tone, text: primaryText }
          : null
      : null;

  const [retainedDecisionText, setRetainedDecisionText] = useState<string | null>(() =>
    showDecision ? attentionText : null,
  );
  if (showDecision && retainedDecisionText !== attentionText) {
    setRetainedDecisionText(attentionText);
  }

  const [retainedDetail, setRetainedDetail] = useState<RetainedDetailSnapshot | null>(
    () => activeDetail,
  );
  if (
    activeDetail &&
    (retainedDetail === null ||
      retainedDetail.kind !== activeDetail.kind ||
      retainedDetail.tone !== activeDetail.tone ||
      retainedDetail.text !== activeDetail.text)
  ) {
    setRetainedDetail(activeDetail);
  }

  const doneSnapshotKey = isDone
    ? [
        card.revision,
        primaryText,
        card.deliverables
          .map((item) => `${item.path}:${item.title}:${item.artifactUrl ?? ""}`)
          .join(","),
        actionError,
        canPromote ? "1" : "0",
        isQuoted ? "1" : "0",
      ].join("|")
    : "";

  const currentDoneSnapshot: RetainedDoneSnapshot | null = isDone
    ? {
        summary: primaryText,
        deliverables: card.deliverables,
        actionError,
        canPromote,
        isQuoted,
      }
    : null;

  const [retainedDone, setRetainedDone] = useState<RetainedDoneSnapshot | null>(
    () => currentDoneSnapshot,
  );
  const [retainedDoneKey, setRetainedDoneKey] = useState<string>(() => doneSnapshotKey);
  if (isDone && currentDoneSnapshot && retainedDoneKey !== doneSnapshotKey) {
    setRetainedDoneKey(doneSnapshotKey);
    setRetainedDone(currentDoneSnapshot);
  }

  const bodySnapshotKey = isDone
    ? ""
    : [
        card.revision,
        card.status,
        card.waitingReason ?? "",
        card.outcomeKind ?? "",
        statusMeta.tone,
        showDecision ? "1" : "0",
        attentionText,
        activeDetail?.kind ?? "",
        activeDetail?.text ?? "",
        card.deliverables
          .map((item) => `${item.path}:${item.title}:${item.artifactUrl ?? ""}`)
          .join(","),
        actionError,
        card.isNoProject ? "1" : "0",
        canPromote ? "1" : "0",
        canStop ? "1" : "0",
        isApprovalWaiting ? "1" : "0",
        isQuoted ? "1" : "0",
      ].join("|");

  const currentBodySnapshot: RetainedBodySnapshot | null = isDone
    ? null
    : {
        showDecision,
        decisionText: showDecision ? attentionText : retainedDecisionText,
        showDetail: activeDetail !== null,
        detail: activeDetail ?? retainedDetail,
        deliverables: card.deliverables,
        actionError,
        isNoProject: card.isNoProject,
        canPromote,
        canStop,
        isApprovalWaiting,
        isAttention,
        isQuoted,
      };

  const [retainedBody, setRetainedBody] = useState<RetainedBodySnapshot | null>(
    () => currentBodySnapshot,
  );
  const [retainedBodyKey, setRetainedBodyKey] = useState<string>(() => bodySnapshotKey);
  if (!isDone && currentBodySnapshot && retainedBodyKey !== bodySnapshotKey) {
    setRetainedBodyKey(bodySnapshotKey);
    setRetainedBody(currentBodySnapshot);
  }

  useEffect(() => {
    if (showDecision || retainedDecisionText === null) return;
    const timer = window.setTimeout(() => {
      setRetainedDecisionText(null);
    }, COLLAPSE_CLEANUP_MS);
    return () => window.clearTimeout(timer);
  }, [showDecision, retainedDecisionText]);

  useEffect(() => {
    if (activeDetail !== null || retainedDetail === null) return;
    const timer = window.setTimeout(() => {
      setRetainedDetail(null);
    }, COLLAPSE_CLEANUP_MS);
    return () => window.clearTimeout(timer);
  }, [activeDetail, retainedDetail]);

  useEffect(() => {
    if (isDone || retainedDone === null) return;
    const timer = window.setTimeout(() => {
      setRetainedDone(null);
      setRetainedDoneKey("");
    }, COLLAPSE_CLEANUP_MS);
    return () => window.clearTimeout(timer);
  }, [isDone, retainedDone]);

  useEffect(() => {
    if (!isDone || retainedBody === null) return;
    const timer = window.setTimeout(() => {
      setRetainedBody(null);
      setRetainedBodyKey("");
    }, COLLAPSE_CLEANUP_MS);
    return () => window.clearTimeout(timer);
  }, [isDone, retainedBody]);

  const handleDoneTransitionEnd = (event: TransitionEvent<HTMLDivElement>) => {
    if (
      event.target === event.currentTarget &&
      event.propertyName === "grid-template-rows" &&
      !isDone
    ) {
      setRetainedDone(null);
      setRetainedDoneKey("");
    }
  };

  const handleDecisionTransitionEnd = (event: TransitionEvent<HTMLDivElement>) => {
    if (
      event.target === event.currentTarget &&
      event.propertyName === "grid-template-rows" &&
      !showDecision
    ) {
      setRetainedDecisionText(null);
    }
  };

  const handleDetailTransitionEnd = (event: TransitionEvent<HTMLDivElement>) => {
    if (
      event.target === event.currentTarget &&
      event.propertyName === "grid-template-rows" &&
      activeDetail === null
    ) {
      setRetainedDetail(null);
    }
  };

  const handleBodyTransitionEnd = (event: TransitionEvent<HTMLDivElement>) => {
    if (
      event.target === event.currentTarget &&
      event.propertyName === "grid-template-rows" &&
      isDone
    ) {
      setRetainedBody(null);
      setRetainedBodyKey("");
    }
  };

  const renderedDone = isDone ? currentDoneSnapshot : retainedDone;
  const renderedBody = isDone ? retainedBody : currentBodySnapshot;
  const renderedDecisionOpen = isDone ? Boolean(renderedBody?.showDecision) : showDecision;
  const renderedDecisionText = isDone
    ? (renderedBody?.decisionText ?? null)
    : showDecision
      ? attentionText
      : retainedDecisionText;
  const renderedDetailOpen = isDone ? Boolean(renderedBody?.showDetail) : activeDetail !== null;
  const renderedDetail = isDone ? (renderedBody?.detail ?? null) : (activeDetail ?? retainedDetail);

  const handleReply = () => {
    if (!isPrimaryDesktopEnvironment(environmentId, primaryEnvironmentId)) return;
    setActionError("");
    setReplyQuote({
      environmentId,
      originThreadId,
      taskId: card.taskId,
      threadId: card.threadId,
      title: card.title,
      assigneeName: assigneeLabel,
    });
    onFocusComposer?.();
  };

  const handleOpenArtifactDeliverable = (item: WorkCardDeliverable) => {
    if (item.artifactUrl === undefined) return;
    const artifactId = extractArtifactIdFromUrl(item.artifactUrl);
    if (artifactId === null) return;
    const targetThreadId = originThreadId || card.threadId;
    if (!targetThreadId) return;
    const artifactType = item.artifactType ?? "docs";
    useRightPanelStore.getState().openArtifact(
      scopeThreadRef(environmentId, ThreadId.make(targetThreadId)),
      {
        artifactId,
        artifactUrl: item.artifactUrl,
        title: item.title,
        artifactType,
      },
    );
  };

  const renderDeliverableItem = (item: WorkCardDeliverable) => {
    const artifactId =
      item.artifactUrl !== undefined ? extractArtifactIdFromUrl(item.artifactUrl) : null;
    if (item.artifactUrl !== undefined && artifactId !== null) {
      const artifactType = item.artifactType ?? "docs";
      const typeLabel = ARTIFACT_TYPE_META[artifactType]?.labelZh ?? artifactType;
      return (
        <li key={`${item.path}:${item.title}:${item.artifactUrl}`}>
          <button
            type="button"
            data-artifact-deliverable={artifactId}
            title={item.artifactUrl}
            onClick={() => handleOpenArtifactDeliverable(item)}
            className="inline-flex max-w-full min-w-0 cursor-pointer items-center gap-1 rounded-md border border-border/90 bg-background/75 px-[7px] py-[2px] text-[11px] leading-[1.35] text-foreground hover:bg-muted/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <ArtifactTypeIcon artifactType={artifactType} className="size-3 shrink-0" />
            <span className="truncate">{formatDeliverableLabel(item.title, item.path)}</span>
            <span className="shrink-0 text-[9px] text-muted-foreground/80">{typeLabel}</span>
          </button>
        </li>
      );
    }
    return (
      <li
        key={`${item.path}:${item.title}`}
        title={item.path}
        className="xtwork-spatial-deliverable"
      >
        <FileTextIcon aria-hidden="true" className="size-3 shrink-0 text-muted-foreground" />
        <span className="truncate">{formatDeliverableLabel(item.title, item.path)}</span>
      </li>
    );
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
      data-variant="spatial-tile"
      data-tone={statusMeta.tone}
      data-done-compact={isDone ? "true" : "false"}
      data-quoted={isQuoted ? "true" : "false"}
      data-status={card.status}
      data-waiting-reason={card.waitingReason ?? ""}
      data-outcome-kind={card.outcomeKind ?? ""}
      data-workspace-mode={card.workspaceMode}
      data-report-state={card.reportState ?? ""}
      className={liveCompleted ? "xtwork-spatial-card xtwork-ai-reveal text-xs" : "xtwork-spatial-card text-xs"}
    >
      <div className="xtwork-spatial-head">
        <div className="xtwork-spatial-head-left">
          <span className="xtwork-spatial-medallion" aria-hidden="true">
            <StatusGlyph tone={statusMeta.tone} sizeClass="size-3.5" />
          </span>

          <div className="xtwork-spatial-identity">
            <div className="xtwork-spatial-title-row">
              <h4
                data-testid={`work-card-title-${card.taskId}`}
                title={card.title}
                className="xtwork-spatial-title"
              >
                {card.title}
              </h4>
              {card.workspaceMode === "read" ? (
                <span
                  data-testid={`work-card-readonly-${card.taskId}`}
                  className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-md border border-border/80 bg-background/75 px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground"
                >
                  <EyeIcon aria-hidden="true" className="size-2.5 shrink-0" />
                  {isEn ? "Read-only" : "只读"}
                </span>
              ) : null}
            </div>

            <div className="xtwork-spatial-meta">
              <span
                data-testid={`work-card-assignee-${card.taskId}`}
                title={assigneeLabel}
                className="xtwork-spatial-assignee"
              >
                {assigneeLabel}
              </span>
              <span aria-hidden="true" className="shrink-0">
                ·
              </span>
              <span
                data-testid={`work-card-project-${card.taskId}`}
                title={projectLabel}
                className="xtwork-spatial-project"
              >
                {projectLabel}
              </span>
              {reportLabel ? (
                <>
                  <span aria-hidden="true" className="shrink-0">
                    ·
                  </span>
                  <span
                    data-testid={`work-card-report-state-${card.taskId}`}
                    className={
                      card.reportState === "failed"
                        ? "shrink-0 whitespace-nowrap font-medium text-destructive"
                        : "shrink-0 whitespace-nowrap"
                    }
                  >
                    {reportLabel}
                  </span>
                </>
              ) : null}
            </div>
          </div>
        </div>

        <div className="xtwork-spatial-head-right">
          <span
            data-testid={`work-card-status-${card.taskId}`}
            data-tone={statusMeta.tone}
            className="xtwork-spatial-pill"
          >
            <StatusGlyph tone={statusMeta.tone} sizeClass="size-2.5 shrink-0" />
            <span>{statusMeta.label}</span>
          </span>
        </div>
      </div>

      <div
        className="xtwork-spatial-collapse"
        data-collapse-slot="done"
        data-open={isDone ? "true" : "false"}
        inert={!isDone}
        onTransitionEnd={handleDoneTransitionEnd}
      >
        <div className="xtwork-spatial-collapse-inner">
          {renderedDone ? (
            <div className="xtwork-spatial-done-pane">
              <div className="xtwork-spatial-done-row">
                {renderedDone.summary ? (
                  <p
                    data-testid={isDone ? `work-card-summary-${card.taskId}` : undefined}
                    title={renderedDone.summary}
                    className="xtwork-spatial-done-summary"
                  >
                    {renderedDone.summary}
                  </p>
                ) : null}

                <div className="xtwork-spatial-done-actions">
                  {renderedDone.canPromote ? (
                    <button
                      type="button"
                      data-testid={isDone ? `work-card-promote-${card.taskId}` : undefined}
                      disabled={!isDone || busyAction !== null}
                      onClick={() => void handlePromote()}
                      className="xtwork-spatial-btn focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      {busyAction === "promote" ? (
                        <Loader2Icon aria-hidden="true" className="size-3 shrink-0 xtwork-spatial-spin" />
                      ) : (
                        <FolderPlusIcon aria-hidden="true" className="size-3 shrink-0" />
                      )}
                      <span>{isEn ? "Save as project" : "保存为项目"}</span>
                    </button>
                  ) : null}

                  <button
                    type="button"
                    data-testid={isDone ? `work-card-reply-${card.taskId}` : undefined}
                    aria-pressed={isDone ? renderedDone.isQuoted : undefined}
                    disabled={!isDone}
                    onClick={handleReply}
                    className={`xtwork-spatial-btn focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                      renderedDone.isQuoted ? "xtwork-spatial-btn-quoted" : ""
                    }`}
                  >
                    <ReplyIcon aria-hidden="true" className="size-3 shrink-0" />
                    <span>{isEn ? "Reply" : "回复"}</span>
                  </button>

                  <button
                    type="button"
                    data-testid={isDone ? `work-card-open-${card.taskId}` : undefined}
                    disabled={!isDone}
                    onClick={() => onOpenThread(card.threadId)}
                    className="xtwork-spatial-btn xtwork-spatial-btn-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <span>{isEn ? "Open" : "打开"}</span>
                    <ArrowUpRightIcon aria-hidden="true" className="size-3 shrink-0" />
                  </button>
                </div>
              </div>

              {renderedDone.deliverables.length > 0 ? (
                <ul
                  data-testid={isDone ? `work-card-deliverables-${card.taskId}` : undefined}
                  className="xtwork-spatial-deliverables"
                >
                  {renderedDone.deliverables.map(renderDeliverableItem)}
                </ul>
              ) : null}

              {renderedDone.actionError ? (
                <p
                  data-testid={isDone ? `work-card-error-${card.taskId}` : undefined}
                  role={isDone ? "alert" : undefined}
                  className="rounded-md border border-destructive/30 bg-destructive/5 px-2 py-1 text-[11px] text-destructive [overflow-wrap:anywhere]"
                >
                  {renderedDone.actionError}
                </p>
              ) : null}
            </div>
          ) : null}
        </div>
      </div>

      <div
        className="xtwork-spatial-collapse"
        data-collapse-slot="body"
        data-open={isDone ? "false" : "true"}
        inert={isDone}
        onTransitionEnd={handleBodyTransitionEnd}
      >
        <div className="xtwork-spatial-collapse-inner">
          {renderedBody ? (
            <>
              <div
                className="xtwork-spatial-collapse"
                data-collapse-slot="decision"
                data-open={renderedDecisionOpen ? "true" : "false"}
                inert={isDone || !renderedDecisionOpen}
                onTransitionEnd={handleDecisionTransitionEnd}
              >
                <div className="xtwork-spatial-collapse-inner">
                  {renderedDecisionText ? (
                    <div
                      data-testid={!isDone && showDecision ? `work-card-decision-${card.taskId}` : undefined}
                      className="xtwork-spatial-decision"
                    >
                      <p
                        data-testid={!isDone && showDecision ? `work-card-summary-${card.taskId}` : undefined}
                        title={renderedDecisionText}
                        className="xtwork-cjk-prose xtwork-spatial-decision-text"
                      >
                        {renderedDecisionText}
                      </p>
                    </div>
                  ) : null}
                </div>
              </div>

              <div
                className="xtwork-spatial-collapse"
                data-collapse-slot="detail"
                data-open={renderedDetailOpen ? "true" : "false"}
                inert={isDone || !renderedDetailOpen}
                onTransitionEnd={handleDetailTransitionEnd}
              >
                <div className="xtwork-spatial-collapse-inner">
                  {renderedDetail ? (
                    renderedDetail.kind === "callout" ? (
                      <p
                        data-testid={!isDone && activeDetail !== null ? `work-card-summary-${card.taskId}` : undefined}
                        data-tone={renderedDetail.tone}
                        title={renderedDetail.text}
                        className="xtwork-cjk-prose xtwork-spatial-callout"
                      >
                        {renderedDetail.text}
                      </p>
                    ) : (
                      <p
                        data-testid={!isDone && activeDetail !== null ? `work-card-summary-${card.taskId}` : undefined}
                        title={renderedDetail.text}
                        className="xtwork-cjk-prose xtwork-spatial-progress"
                      >
                        {renderedDetail.text}
                      </p>
                    )
                  ) : null}
                </div>
              </div>

              {renderedBody.deliverables.length > 0 ? (
                <ul
                  data-testid={!isDone ? `work-card-deliverables-${card.taskId}` : undefined}
                  className="xtwork-spatial-deliverables"
                >
                  {renderedBody.deliverables.map(renderDeliverableItem)}
                </ul>
              ) : null}

              {renderedBody.actionError ? (
                <p
                  data-testid={!isDone ? `work-card-error-${card.taskId}` : undefined}
                  role={!isDone ? "alert" : undefined}
                  className="mt-2 rounded-md border border-destructive/30 bg-destructive/5 px-2 py-1 text-[11px] text-destructive [overflow-wrap:anywhere]"
                >
                  {renderedBody.actionError}
                </p>
              ) : null}

              <div className="xtwork-spatial-footer">
                <div className="xtwork-spatial-footer-left">
                  {renderedBody.isNoProject ? (
                    <span className="xtwork-spatial-no-project">
                      {isEn ? "No project" : "未归属项目"}
                    </span>
                  ) : null}

                  {renderedBody.canPromote ? (
                    <button
                      type="button"
                      data-testid={!isDone ? `work-card-promote-${card.taskId}` : undefined}
                      disabled={isDone || busyAction !== null}
                      onClick={() => void handlePromote()}
                      className="xtwork-spatial-btn focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      {busyAction === "promote" ? (
                        <Loader2Icon aria-hidden="true" className="size-3 shrink-0 xtwork-spatial-spin" />
                      ) : (
                        <FolderPlusIcon aria-hidden="true" className="size-3 shrink-0" />
                      )}
                      <span>{isEn ? "Save as project" : "保存为项目"}</span>
                    </button>
                  ) : null}

                  {renderedBody.canStop ? (
                    <button
                      type="button"
                      data-testid={!isDone ? `work-card-stop-${card.taskId}` : undefined}
                      disabled={isDone || busyAction !== null}
                      onClick={() => void handleStop()}
                      className="xtwork-spatial-btn xtwork-spatial-btn-danger focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      {busyAction === "stop" ? (
                        <Loader2Icon aria-hidden="true" className="size-3 shrink-0 xtwork-spatial-spin" />
                      ) : (
                        <SquareIcon aria-hidden="true" className="size-2.5 shrink-0 fill-current" />
                      )}
                      <span>{isEn ? "Stop" : "停止"}</span>
                    </button>
                  ) : null}
                </div>

                <div className="xtwork-spatial-footer-actions">
                  <button
                    type="button"
                    data-testid={!isDone ? `work-card-open-${card.taskId}` : undefined}
                    disabled={isDone}
                    onClick={() => onOpenThread(card.threadId)}
                    className={`xtwork-spatial-btn focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                      renderedBody.isApprovalWaiting ? "xtwork-spatial-btn-attention" : ""
                    }`}
                  >
                    <span>
                      {renderedBody.isApprovalWaiting
                        ? isEn
                          ? "Review approval"
                          : "前往审批"
                        : isEn
                          ? "Open"
                          : "打开"}
                    </span>
                    <ArrowUpRightIcon aria-hidden="true" className="size-3 shrink-0" />
                  </button>

                  <button
                    type="button"
                    data-testid={!isDone ? `work-card-reply-${card.taskId}` : undefined}
                    aria-pressed={!isDone ? renderedBody.isQuoted : undefined}
                    disabled={isDone}
                    onClick={handleReply}
                    className={`xtwork-spatial-btn focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                      renderedBody.isQuoted
                        ? "xtwork-spatial-btn-quoted"
                        : renderedBody.isAttention && !renderedBody.isApprovalWaiting
                          ? "xtwork-spatial-btn-attention"
                          : "xtwork-spatial-btn-primary"
                    }`}
                  >
                    <ReplyIcon aria-hidden="true" className="size-3 shrink-0" />
                    <span>{isEn ? "Reply" : "回复"}</span>
                  </button>
                </div>
              </div>
            </>
          ) : null}
        </div>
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
  const isEn = lang === "en";
  const [batchExpanded, setBatchExpanded] = useState(false);
  const [autoExpandedQuoteTaskId, setAutoExpandedQuoteTaskId] = useState<string | null>(null);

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

  const hasOverflow = cards.length > MAX_INLINE_SPATIAL_CARDS;
  const primaryCards = hasOverflow ? cards.slice(0, MAX_INLINE_SPATIAL_CARDS) : cards;
  const overflowCards = hasOverflow ? cards.slice(MAX_INLINE_SPATIAL_CARDS) : [];
  const quotedOverflowTaskId =
    activeQuote && overflowCards.some((card) => card.taskId === activeQuote.taskId)
      ? activeQuote.taskId
      : null;

  if (quotedOverflowTaskId !== autoExpandedQuoteTaskId) {
    setAutoExpandedQuoteTaskId(quotedOverflowTaskId);
    if (quotedOverflowTaskId !== null) {
      setBatchExpanded(true);
    }
  }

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
  const overflowOpen = batchExpanded;
  const overflowAttentionCount = overflowCards.filter((card) => {
    const tone = resolveWorkCardStatusPresentation(card, lang).tone;
    return tone === "attention" || tone === "failed";
  }).length;

  const renderCard = (card: WorkCard) => (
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
  );

  return (
    <div
      data-testid={`leader-inline-work-cards-${messageId}`}
      data-variant="spatial-tile"
      className="xtwork-spatial-anchor"
    >
      {primaryCards.map(renderCard)}

      {hasOverflow ? (
        <>
          <div
            className="xtwork-spatial-collapse"
            data-open={overflowOpen ? "true" : "false"}
            inert={!overflowOpen}
          >
            <div className="xtwork-spatial-collapse-inner">
              <div className="xtwork-spatial-batch-rest">
                {overflowCards.map(renderCard)}
              </div>
            </div>
          </div>

          <button
            type="button"
            data-testid={`leader-work-cards-batch-toggle-${messageId}`}
            aria-expanded={overflowOpen}
            onClick={() => setBatchExpanded((prev) => !prev)}
            className="xtwork-spatial-stack-btn focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <span className="min-w-0 truncate">
              {overflowOpen ? (
                isEn ? (
                  <>
                    Collapse <span className="xtwork-tabular">{overflowCards.length}</span> more{" "}
                    {overflowCards.length === 1 ? "task" : "tasks"}
                  </>
                ) : (
                  <>
                    收起其余 <span className="xtwork-tabular">{overflowCards.length}</span> 项任务
                  </>
                )
              ) : isEn ? (
                <>
                  Show <span className="xtwork-tabular">{overflowCards.length}</span> more dispatched{" "}
                  {overflowCards.length === 1 ? "task" : "tasks"}
                  {overflowAttentionCount > 0 ? (
                    <span className="ml-1.5 font-semibold text-amber-700 dark:text-amber-300">
                      · <span className="xtwork-tabular">{overflowAttentionCount}</span> need attention
                    </span>
                  ) : null}
                </>
              ) : (
                <>
                  展开其余 <span className="xtwork-tabular">{overflowCards.length}</span> 项派发任务
                  {overflowAttentionCount > 0 ? (
                    <span className="ml-1.5 font-semibold text-amber-700 dark:text-amber-300">
                      · <span className="xtwork-tabular">{overflowAttentionCount}</span> 项需处理
                    </span>
                  ) : null}
                </>
              )}
            </span>
            {overflowOpen ? (
              <ChevronDownIcon aria-hidden="true" className="size-3.5 shrink-0" />
            ) : (
              <ChevronRightIcon aria-hidden="true" className="size-3.5 shrink-0" />
            )}
          </button>
        </>
      ) : null}
    </div>
  );
});
