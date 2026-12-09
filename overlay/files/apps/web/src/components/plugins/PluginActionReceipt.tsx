import type { PluginActionReceipt as PluginActionReceiptData } from "@t3tools/shared/xtworkPluginReceipt";
import { useRouter } from "@tanstack/react-router";
import {
  BookOpenIcon,
  CalendarIcon,
  CheckCircle2Icon,
  LightbulbIcon,
  ListTodoIcon,
  ShieldCheckIcon,
} from "lucide-react";
import { useState } from "react";
import { cn } from "~/lib/utils";
import {
  FEEDBACK_CATEGORY_BADGE_CLASSES,
  FEEDBACK_CATEGORY_LABELS,
} from "../feedback/feedbackClient";
import {
  isFeedbackComposerHostMounted,
  openFeedbackComposer,
} from "../feedback/feedbackComposerHost";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { callPluginView, dispatchPluginViewsNotify, openPluginPanel } from "./pluginClient";

type UndoStatus = "ready" | "pending" | "undone" | "changed" | "failed";

function formatCalendarRange(
  allDay: boolean,
  startDate: string,
  startAt: string,
  endAt: string,
): string {
  if (allDay) return `${startDate} 全天`;
  const start = new Date(startAt);
  if (Number.isNaN(start.getTime())) return startDate || startAt;
  const pad = (value: number) => String(value).padStart(2, "0");
  const startLabel = `${start.getFullYear()}-${pad(start.getMonth() + 1)}-${pad(start.getDate())} ${pad(start.getHours())}:${pad(start.getMinutes())}`;
  const end = new Date(endAt);
  if (Number.isNaN(end.getTime())) return startLabel;
  const sameDay =
    start.getFullYear() === end.getFullYear() &&
    start.getMonth() === end.getMonth() &&
    start.getDate() === end.getDate();
  const endLabel = sameDay
    ? `${pad(end.getHours())}:${pad(end.getMinutes())}`
    : `${end.getFullYear()}-${pad(end.getMonth() + 1)}-${pad(end.getDate())} ${pad(end.getHours())}:${pad(end.getMinutes())}`;
  return `${startLabel} - ${endLabel}`;
}

function TodoReceipt({
  item,
}: {
  readonly item: Extract<PluginActionReceiptData, { kind: "todo__create" }>;
}) {
  const [status, setStatus] = useState<UndoStatus>("ready");

  async function undo() {
    setStatus("pending");
    try {
      const result = (await callPluginView("todo", "delete", {
        id: item.id,
        undoCreatedAt: item.createdAt,
      })) as { deleted?: boolean };
      if (result.deleted === true) {
        setStatus("undone");
        dispatchPluginViewsNotify("todo");
      } else {
        setStatus("changed");
      }
    } catch {
      setStatus("failed");
    }
  }

  return (
    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 rounded-xl border border-border/80 bg-card/85 px-3 py-2 text-sm shadow-2xs">
      <ListTodoIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
      <span className="min-w-0 flex-1 break-words" role="status">
        {status === "undone"
          ? `已撤销待办：${item.title}`
          : status === "changed"
            ? `该待办已变更：${item.title}`
            : status === "failed"
              ? `无法撤销待办：${item.title}`
              : `已添加到待办：${item.title}`}
      </span>
      {status === "undone" ? null : (
        <div className="ms-auto flex items-center gap-1">
          <Button variant="ghost" size="xs" onClick={() => openPluginPanel("todo")}>
            打开待办
          </Button>
          {status === "changed" ? null : (
            <Button
              variant="ghost"
              size="xs"
              disabled={status === "pending"}
              onClick={() => void undo()}
            >
              撤销
            </Button>
          )}
        </div>
      )}
    </div>
  );
}

function CalendarReceipt({
  item,
}: {
  readonly item: Extract<PluginActionReceiptData, { kind: "calendar__create" }>;
}) {
  const [status, setStatus] = useState<UndoStatus>("ready");

  async function undo() {
    setStatus("pending");
    try {
      const result = (await callPluginView("calendar", "delete", {
        id: item.id,
        undoCreatedAt: item.createdAt,
      })) as { deleted?: boolean };
      if (result.deleted === true) {
        setStatus("undone");
        dispatchPluginViewsNotify("calendar");
      } else {
        setStatus("changed");
      }
    } catch {
      setStatus("failed");
    }
  }

  const timeSummary = formatCalendarRange(item.allDay, item.startDate, item.startAt, item.endAt);

  return (
    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 rounded-xl border border-border/80 bg-card/85 px-3 py-2 text-sm shadow-2xs">
      <CalendarIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
      <div className="min-w-0 flex-1 space-y-0.5">
        <div className="flex flex-wrap items-center gap-1.5" role="status">
          <span className="break-words">
            {status === "undone"
              ? `已撤销日程：${item.title}`
              : status === "changed"
                ? `该日程已变更：${item.title}`
                : status === "failed"
                  ? `无法撤销日程：${item.title}`
                  : `已添加到日程：${item.title}`}
          </span>
          {item.defaultDurationApplied === true && status !== "undone" ? (
            <Badge variant="secondary" size="sm">
              默认 30 分钟
            </Badge>
          ) : null}
        </div>
        {status === "undone" ? null : (
          <div className="flex flex-wrap items-center gap-x-2 text-xs tabular-nums text-muted-foreground">
            <span>{timeSummary}</span>
            {item.location ? <span>{item.location}</span> : null}
          </div>
        )}
      </div>
      {status === "undone" ? null : (
        <div className="ms-auto flex items-center gap-1">
          <Button variant="ghost" size="xs" onClick={() => openPluginPanel("calendar")}>
            打开日程
          </Button>
          {status === "changed" ? null : (
            <Button
              variant="ghost"
              size="xs"
              disabled={status === "pending"}
              onClick={() => void undo()}
            >
              撤销
            </Button>
          )}
        </div>
      )}
    </div>
  );
}

function ObsidianReceipt({
  item,
}: {
  readonly item: Extract<PluginActionReceiptData, { kind: "obsidian__write" }>;
}) {
  const hasConflict = item.conflict || !item.written;
  return (
    <div
      className={
        hasConflict
          ? "flex flex-wrap items-center gap-x-2 gap-y-1 rounded-xl border border-warning/40 bg-warning-surface px-3 py-2 text-sm shadow-2xs"
          : "flex flex-wrap items-center gap-x-2 gap-y-1 rounded-xl border border-border/80 bg-card/85 px-3 py-2 text-sm shadow-2xs"
      }
    >
      <BookOpenIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
      <div className="min-w-0 flex-1 space-y-0.5">
        <div role="status" className="break-words">
          {hasConflict
            ? `笔记写入冲突（文件已变更，未覆盖）：${item.path}`
            : `已写入 Obsidian 笔记：${item.path}`}
        </div>
      </div>
      <div className="ms-auto flex items-center gap-1">
        <Button variant="ghost" size="xs" onClick={() => openPluginPanel("obsidian")}>
          打开笔记库
        </Button>
      </div>
    </div>
  );
}

function FeedbackDraftReceipt({
  item,
}: {
  readonly item: Extract<PluginActionReceiptData, { kind: "app__prepare_feedback" }>;
}) {
  const router = useRouter({ warn: false }) as ReturnType<typeof useRouter> | undefined;
  const [submittedNumber, setSubmittedNumber] = useState<number | null>(null);
  const bodyPreview = item.bodyPreview.trim();
  const canOpenComposer = isFeedbackComposerHostMounted() || Boolean(router);

  const handleOpenFeedback = () => {
    const openedInPlace = openFeedbackComposer({
      draftId: item.draftId,
      ...(item.threadId !== undefined ? { threadId: item.threadId } : {}),
      fallbackDraft: {
        category: item.category,
        title: item.title,
        body: item.bodyPreview,
        ...(item.threadId !== undefined ? { threadId: item.threadId } : {}),
      },
      onSubmitted: (response) => {
        setSubmittedNumber(response.item.number);
      },
    });
    if (!openedInPlace && router) {
      void router.navigate({
        to: "/settings/feedback",
        search: { draftId: item.draftId, compose: "1" },
      });
    }
  };

  return (
    <div
      data-testid="feedback-draft-receipt"
      className="flex flex-wrap items-start gap-x-2.5 gap-y-2 rounded-xl border border-border/80 bg-card/85 px-3 py-2.5 text-sm shadow-2xs"
    >
      {submittedNumber !== null ? (
        <CheckCircle2Icon
          aria-hidden
          className="mt-0.5 size-4 shrink-0 text-emerald-600 dark:text-emerald-400"
        />
      ) : (
        <LightbulbIcon aria-hidden className="mt-0.5 size-4 shrink-0 text-amber-600 dark:text-amber-400" />
      )}
      <div className="min-w-0 flex-1 space-y-1">
        <div className="flex flex-wrap items-center gap-1.5" role="status">
          <span
            className={cn(
              "inline-flex shrink-0 items-center rounded-full border px-2 py-0.5 text-[11px] font-medium leading-none",
              FEEDBACK_CATEGORY_BADGE_CLASSES[item.category],
            )}
          >
            {FEEDBACK_CATEGORY_LABELS[item.category]}
          </span>
          <span className="min-w-0 break-words font-medium text-foreground">
            {submittedNumber !== null
              ? `已提交至意见箱 #${submittedNumber}：${item.title}`
              : `已整理反馈草稿：${item.title}`}
          </span>
        </div>
        {bodyPreview.length > 0 ? (
          <p className="line-clamp-2 break-words text-xs leading-relaxed text-muted-foreground">
            {bodyPreview}
          </p>
        ) : null}
        {item.attachSession && submittedNumber === null ? (
          <div className="flex items-center gap-1 text-xs text-muted-foreground">
            <ShieldCheckIcon aria-hidden className="size-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" />
            <span>已关联当前对话（提交时可手动勾选脱敏附带，仅开发者可见）</span>
          </div>
        ) : null}
      </div>
      {submittedNumber !== null ? (
        router ? (
          <div className="ms-auto flex shrink-0 items-center self-center">
            <Button
              variant="outline"
              size="xs"
              onClick={() =>
                void router.navigate({
                  to: "/settings/feedback",
                  search: { item: String(submittedNumber) },
                })
              }
            >
              {`查看 #${submittedNumber}`}
            </Button>
          </div>
        ) : null
      ) : canOpenComposer ? (
        <div className="ms-auto flex shrink-0 items-center self-center">
          <Button variant="outline" size="xs" onClick={handleOpenFeedback}>
            查看并提交反馈
          </Button>
        </div>
      ) : null}
    </div>
  );
}

export function PluginActionReceipt({ item }: { readonly item: PluginActionReceiptData }) {
  switch (item.kind) {
    case "todo__create":
      return <TodoReceipt item={item} />;
    case "calendar__create":
      return <CalendarReceipt item={item} />;
    case "obsidian__write":
      return <ObsidianReceipt item={item} />;
    case "app__prepare_feedback":
      return <FeedbackDraftReceipt item={item} />;
  }
}
