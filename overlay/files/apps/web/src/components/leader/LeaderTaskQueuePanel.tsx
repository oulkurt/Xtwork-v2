import { useState, type FormEvent } from "react";
import {
  AlertCircleIcon,
  ArrowRightLeftIcon,
  ArrowUpRightIcon,
  CheckCircle2Icon,
  ClockIcon,
  ListChecksIcon,
  Loader2Icon,
  PlayIcon,
  PlusIcon,
  XCircleIcon,
} from "lucide-react";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { dispatchPluginViewsNotify } from "../plugins/pluginClient";
import {
  emitNavigatorsChanged,
  leaderRequest,
  type LeaderListItem,
  type LeaderTaskItem,
  type LeaderTaskListResponse,
  type LeaderTaskStatus,
  type NavigatorLang,
} from "./leaderTypes";

export interface LeaderTaskQueuePanelProps {
  readonly leaderId: string;
  readonly leaderName: string;
  readonly tasks: readonly LeaderTaskItem[];
  readonly allLeaders: readonly LeaderListItem[];
  readonly lang: NavigatorLang;
  readonly onOpenThread: (threadId: string) => void;
  readonly onChanged?: () => void;
}

type TaskFilter = "active" | "blocked" | "done" | "all";

export function LeaderTaskQueuePanel({
  leaderId,
  leaderName,
  tasks,
  allLeaders,
  lang,
  onOpenThread,
  onChanged,
}: LeaderTaskQueuePanelProps) {
  const isEn = lang === "en";
  const [filter, setFilter] = useState<TaskFilter>("active");
  const [newTitle, setNewTitle] = useState("");
  const [newTags, setNewTags] = useState("");
  const [busyTaskId, setBusyTaskId] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [error, setError] = useState("");
  const [wakeDraftById, setWakeDraftById] = useState<Record<string, string>>({});
  const [handoffOpenId, setHandoffOpenId] = useState<string | null>(null);
  const [handoffTargetId, setHandoffTargetId] = useState("");
  const [handoffNote, setHandoffNote] = useState("");
  const [handoffTags, setHandoffTags] = useState("");

  const otherLeaders = allLeaders.filter(
    (entry) => entry.leader.id !== leaderId && entry.leader.status !== "archived",
  );

  const visibleTasks = tasks.filter((task) => {
    if (filter === "all") return true;
    if (filter === "blocked") return task.status === "blocked";
    if (filter === "done") return task.status === "done" || task.status === "cancelled";
    return task.status === "blocked" || task.status === "in_progress" || task.status === "queued";
  });

  const blockedCount = tasks.filter((t) => t.status === "blocked").length;
  const activeCount = tasks.filter(
    (t) => t.status === "blocked" || t.status === "in_progress" || t.status === "queued",
  ).length;

  const notifyAfterMutation = () => {
    emitNavigatorsChanged();
    dispatchPluginViewsNotify("todo");
    onChanged?.();
  };

  const handleQuickAdd = async (event: FormEvent) => {
    event.preventDefault();
    const trimmed = newTitle.trim();
    if (!trimmed || adding) return;
    setAdding(true);
    setError("");
    const tags = newTags
      .split(/[,，\s]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    try {
      await leaderRequest<LeaderTaskListResponse>(`leaders/${leaderId}/tasks`, {
        title: trimmed,
        tags,
      });
      setNewTitle("");
      setNewTags("");
      setFilter("active");
      notifyAfterMutation();
    } catch (cause) {
      setError(
        cause instanceof Error
          ? cause.message
          : isEn
            ? "Failed to enqueue task."
            : "派发任务失败。",
      );
    }
    setAdding(false);
  };

  const handleWake = async (taskId: string) => {
    if (busyTaskId) return;
    setBusyTaskId(taskId);
    setError("");
    try {
      await leaderRequest<LeaderTaskListResponse>(
        `leaders/${leaderId}/tasks/${encodeURIComponent(taskId)}/wake`,
        { replyText: (wakeDraftById[taskId] ?? "").trim() },
      );
      setWakeDraftById((prev) => {
        const next = { ...prev };
        delete next[taskId];
        return next;
      });
      notifyAfterMutation();
    } catch (cause) {
      setError(
        cause instanceof Error
          ? cause.message
          : isEn
            ? "Failed to wake task."
            : "唤醒任务失败。",
      );
    }
    setBusyTaskId(null);
  };

  const openHandoffForm = (taskId: string) => {
    setHandoffOpenId(taskId);
    setHandoffTargetId(otherLeaders[0]?.leader.id ?? "");
    setHandoffNote("");
    setHandoffTags("");
    setError("");
  };

  const handleHandoff = async (taskId: string) => {
    if (!handoffTargetId || busyTaskId) return;
    setBusyTaskId(taskId);
    setError("");
    const addTags = handoffTags
      .split(/[,，\s]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    try {
      await leaderRequest<LeaderTaskListResponse>(
        `leaders/${leaderId}/tasks/${encodeURIComponent(taskId)}/handoff`,
        {
          targetLeaderId: handoffTargetId,
          note: handoffNote.trim(),
          addTags,
        },
      );
      setHandoffOpenId(null);
      notifyAfterMutation();
    } catch (cause) {
      setError(
        cause instanceof Error
          ? cause.message
          : isEn
            ? "Failed to hand off task."
            : "转交任务失败。",
      );
    }
    setBusyTaskId(null);
  };

  const handleCancel = async (taskId: string) => {
    if (busyTaskId) return;
    setBusyTaskId(taskId);
    setError("");
    try {
      await leaderRequest<LeaderTaskListResponse>(
        `leaders/${leaderId}/tasks/${encodeURIComponent(taskId)}/cancel`,
        {},
      );
      notifyAfterMutation();
    } catch (cause) {
      setError(
        cause instanceof Error
          ? cause.message
          : isEn
            ? "Failed to cancel task."
            : "取消任务失败。",
      );
    }
    setBusyTaskId(null);
  };

  const statusMeta = (status: LeaderTaskStatus) => {
    if (status === "blocked") {
      return {
        label: isEn ? "Blocked · Needs you" : "阻塞 · 待确认",
        cls: "bg-amber-500/15 text-amber-700 dark:text-amber-300",
        icon: <AlertCircleIcon className="size-3" aria-hidden="true" />,
      };
    }
    if (status === "in_progress") {
      return {
        label: isEn ? "Running" : "执行中",
        cls: "bg-primary/15 text-primary",
        icon: <Loader2Icon className="size-3 animate-spin" aria-hidden="true" />,
      };
    }
    if (status === "queued") {
      return {
        label: isEn ? "Queued" : "排队中",
        cls: "bg-muted text-muted-foreground",
        icon: <ClockIcon className="size-3" aria-hidden="true" />,
      };
    }
    if (status === "done") {
      return {
        label: isEn ? "Done" : "已完成",
        cls: "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300",
        icon: <CheckCircle2Icon className="size-3" aria-hidden="true" />,
      };
    }
    return {
      label: isEn ? "Cancelled" : "已取消",
      cls: "bg-muted text-muted-foreground",
      icon: <XCircleIcon className="size-3" aria-hidden="true" />,
    };
  };

  return (
    <div data-testid="leader-task-queue-panel" className="space-y-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5">
          <ListChecksIcon className="size-3.5 text-primary" aria-hidden="true" />
          <h3 className="text-xs font-semibold text-foreground">
            {isEn ? `Background task queue (${activeCount})` : `后台任务队列（${activeCount}）`}
          </h3>
          {blockedCount > 0 ? (
            <span
              data-testid="leader-task-blocked-count"
              className="rounded-full bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium text-amber-700 dark:text-amber-300"
            >
              {isEn ? `${blockedCount} blocked` : `${blockedCount} 项阻塞`}
            </span>
          ) : null}
        </div>
        <div className="flex items-center gap-1 text-[11px]">
          {(
            [
              ["active", isEn ? "Active" : "进行中"],
              ["blocked", isEn ? "Blocked" : "阻塞"],
              ["done", isEn ? "Done" : "已完成"],
              ["all", isEn ? "All" : "全部"],
            ] as const
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              data-testid={`leader-task-filter-${id}`}
              onClick={() => setFilter(id)}
              className={`rounded-md px-2 py-0.5 transition-colors ${
                filter === id
                  ? "bg-primary/15 font-medium text-primary"
                  : "text-muted-foreground hover:bg-accent hover:text-foreground"
              }`}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      <form className="flex flex-wrap items-center gap-1.5" onSubmit={(event) => void handleQuickAdd(event)}>
        <Input
          data-testid="leader-task-quick-input"
          value={newTitle}
          disabled={adding}
          onChange={(event) => setNewTitle(event.target.value)}
          placeholder={
            isEn
              ? `Queue a background task for ${leaderName}...`
              : `给「${leaderName}」派发一条后台任务...`
          }
          className="h-8 min-w-[180px] flex-1 text-xs"
        />
        <Input
          data-testid="leader-task-quick-tags"
          value={newTags}
          disabled={adding}
          onChange={(event) => setNewTags(event.target.value)}
          placeholder={isEn ? "Tags" : "标签（可选）"}
          className="h-8 w-28 text-xs"
        />
        <Button
          type="submit"
          size="sm"
          data-testid="leader-task-quick-submit"
          disabled={adding || !newTitle.trim()}
        >
          {adding ? <Loader2Icon className="mr-1 size-3 animate-spin" aria-hidden="true" /> : <PlusIcon className="mr-1 size-3" aria-hidden="true" />}
          {isEn ? "Queue" : "派发"}
        </Button>
      </form>

      {error ? (
        <div
          data-testid="leader-task-queue-error"
          className="rounded-lg border border-destructive/40 bg-destructive/10 px-2.5 py-1.5 text-[11px] text-destructive"
        >
          {error}
        </div>
      ) : null}

      {visibleTasks.length === 0 ? (
        <p data-testid="leader-task-queue-empty" className="text-xs text-muted-foreground">
          {isEn
            ? "No tasks in this view. Queue one above or assign directly from the Todo planner."
            : "当前筛选下暂无后台任务。你可以在上方直接派发，或在右侧待办规划器点击「派给领航员」。"}
        </p>
      ) : (
        <div className="space-y-2">
          {visibleTasks.map((task) => {
            const meta = statusMeta(task.status);
            const isBusy = busyTaskId === task.id;
            const isActive =
              task.status === "queued" || task.status === "in_progress" || task.status === "blocked";
            const isHandoffOpen = handoffOpenId === task.id;
            return (
              <div
                key={task.id}
                data-testid={`leader-task-item-${task.id}`}
                data-status={task.status}
                className={`space-y-2 rounded-xl border px-3 py-2.5 text-xs ${
                  task.status === "blocked"
                    ? "border-amber-500/45 bg-amber-500/8"
                    : "border-border/75 bg-card/60"
                }`}
              >
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span
                        className={`inline-flex items-center gap-1 rounded-full px-1.5 py-0.5 text-[10px] font-medium ${meta.cls}`}
                      >
                        {meta.icon}
                        {meta.label}
                      </span>
                      <span className="font-medium text-foreground">{task.title}</span>
                    </div>
                    {task.tags.length > 0 ? (
                      <div className="flex flex-wrap gap-1">
                        {task.tags.map((tag) => (
                          <span
                            key={tag}
                            className="rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground"
                          >
                            #{tag}
                          </span>
                        ))}
                      </div>
                    ) : null}
                  </div>
                  <div className="flex shrink-0 items-center gap-1">
                    {task.threadId ? (
                      <Button
                        type="button"
                        size="xs"
                        variant="ghost"
                        data-testid={`leader-task-open-thread-${task.id}`}
                        onClick={() => onOpenThread(task.threadId!)}
                      >
                        {isEn ? "Open chat" : "查看对话"}
                        <ArrowUpRightIcon className="ml-0.5 size-3" aria-hidden="true" />
                      </Button>
                    ) : null}
                    {isActive && otherLeaders.length > 0 ? (
                      <Button
                        type="button"
                        size="xs"
                        variant="outline"
                        data-testid={`leader-task-handoff-btn-${task.id}`}
                        disabled={isBusy}
                        onClick={() =>
                          isHandoffOpen ? setHandoffOpenId(null) : openHandoffForm(task.id)
                        }
                      >
                        <ArrowRightLeftIcon className="mr-1 size-3" aria-hidden="true" />
                        {isEn ? "Handoff" : "转交"}
                      </Button>
                    ) : null}
                    {isActive ? (
                      <Button
                        type="button"
                        size="xs"
                        variant="ghost"
                        data-testid={`leader-task-cancel-btn-${task.id}`}
                        disabled={isBusy}
                        onClick={() => void handleCancel(task.id)}
                      >
                        {isEn ? "Cancel" : "取消"}
                      </Button>
                    ) : null}
                  </div>
                </div>

                {task.status === "blocked" ? (
                  <div
                    data-testid={`leader-task-blocked-box-${task.id}`}
                    className="space-y-2 rounded-lg border border-amber-500/30 bg-background/85 p-2.5"
                  >
                    <p className="whitespace-pre-wrap text-xs text-foreground">
                      {task.blockedReason ||
                        (isEn ? "Waiting for your input to continue." : "任务已阻塞，等待你的补充说明。")}
                    </p>
                    <div className="flex items-center gap-1.5">
                      <Input
                        data-testid={`leader-task-wake-input-${task.id}`}
                        value={wakeDraftById[task.id] ?? ""}
                        disabled={isBusy}
                        onChange={(event) =>
                          setWakeDraftById((prev) => ({ ...prev, [task.id]: event.target.value }))
                        }
                        placeholder={
                          isEn
                            ? "Type your answer or decision to resume..."
                            : "输入回复或决策，唤醒领航员继续执行..."
                        }
                        className="h-7 flex-1 text-xs"
                      />
                      <Button
                        type="button"
                        size="xs"
                        data-testid={`leader-task-wake-btn-${task.id}`}
                        disabled={isBusy}
                        onClick={() => void handleWake(task.id)}
                      >
                        {isBusy ? (
                          <Loader2Icon className="mr-1 size-3 animate-spin" aria-hidden="true" />
                        ) : (
                          <PlayIcon className="mr-1 size-3" aria-hidden="true" />
                        )}
                        {isEn ? "Wake" : "回复并唤醒"}
                      </Button>
                    </div>
                  </div>
                ) : null}

                {task.status === "done" && task.resultSummary ? (
                  <p className="max-h-24 overflow-y-auto whitespace-pre-wrap rounded-lg bg-muted/40 px-2.5 py-1.5 text-[11px] text-muted-foreground">
                    {task.resultSummary}
                  </p>
                ) : null}

                {isHandoffOpen && otherLeaders.length > 0 ? (
                  <div
                    data-testid={`leader-task-handoff-form-${task.id}`}
                    className="space-y-1.5 rounded-lg border border-border bg-background/90 p-2.5"
                  >
                    <div className="flex flex-wrap items-center gap-1.5">
                      <select
                        data-testid={`leader-task-handoff-select-${task.id}`}
                        aria-label={isEn ? "Target Navigator" : "转交目标领航员"}
                        value={handoffTargetId}
                        onChange={(event) => setHandoffTargetId(event.target.value)}
                        className="h-7 rounded-md border border-input bg-background px-2 text-xs text-foreground"
                      >
                        {otherLeaders.map((entry) => (
                          <option key={entry.leader.id} value={entry.leader.id}>
                            {entry.leader.name}
                          </option>
                        ))}
                      </select>
                      <Input
                        data-testid={`leader-task-handoff-tags-${task.id}`}
                        value={handoffTags}
                        onChange={(event) => setHandoffTags(event.target.value)}
                        placeholder={isEn ? "Add tags" : "附加标签"}
                        className="h-7 w-28 text-xs"
                      />
                    </div>
                    <div className="flex items-center gap-1.5">
                      <Input
                        data-testid={`leader-task-handoff-note-${task.id}`}
                        value={handoffNote}
                        onChange={(event) => setHandoffNote(event.target.value)}
                        placeholder={isEn ? "Handoff note for the next Navigator..." : "写给接手领航员的交接说明..."}
                        className="h-7 flex-1 text-xs"
                      />
                      <Button
                        type="button"
                        size="xs"
                        data-testid={`leader-task-handoff-confirm-${task.id}`}
                        disabled={isBusy || !handoffTargetId}
                        onClick={() => void handleHandoff(task.id)}
                      >
                        {isEn ? "Confirm" : "确认转交"}
                      </Button>
                    </div>
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
