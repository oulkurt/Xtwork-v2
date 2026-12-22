import { useEffect, useState, type FormEvent } from "react";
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
import { toastManager } from "../ui/toast";
import { dispatchPluginViewsNotify } from "../plugins/pluginClient";
import { handleRovingKeyDown } from "../xtwork/useRovingTabIndex";
import { formatXtworkError } from "../xtwork/xtworkErrorMessages";
import "../xtwork/xtworkMotion.css";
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
  const [optimisticStatusById, setOptimisticStatusById] = useState<
    Readonly<Record<string, LeaderTaskStatus>>
  >({});

  useEffect(() => {
    setOptimisticStatusById((prev) => {
      const entries = Object.entries(prev);
      if (entries.length === 0) return prev;
      let changed = false;
      const next: Record<string, LeaderTaskStatus> = {};
      for (const [taskId, status] of entries) {
        const serverTask = tasks.find((t) => t.id === taskId);
        if (serverTask && serverTask.status === status) {
          changed = true;
          continue;
        }
        next[taskId] = status;
      }
      return changed ? next : prev;
    });
  }, [tasks]);

  const effectiveTasks = tasks.map((task) => {
    const override = optimisticStatusById[task.id];
    return override ? { ...task, status: override } : task;
  });

  const otherLeaders = allLeaders.filter(
    (entry) => entry.leader.id !== leaderId && entry.leader.status !== "archived",
  );

  const visibleTasks = effectiveTasks.filter((task) => {
    if (filter === "all") return true;
    if (filter === "blocked") return task.status === "blocked";
    if (filter === "done") return task.status === "done" || task.status === "cancelled";
    return task.status === "blocked" || task.status === "in_progress" || task.status === "queued";
  });

  const blockedCount = effectiveTasks.filter((t) => t.status === "blocked").length;
  const activeCount = effectiveTasks.filter(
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
        formatXtworkError(cause, {
          lang,
          draftPreserved: true,
          fallback: isEn ? "Failed to enqueue task." : "派发任务失败。",
        }),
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
        formatXtworkError(cause, {
          lang,
          draftPreserved: true,
          fallback: isEn ? "Failed to wake task." : "唤醒任务失败。",
        }),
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
        formatXtworkError(cause, {
          lang,
          draftPreserved: true,
          fallback: isEn ? "Failed to hand off task." : "转交任务失败。",
        }),
      );
    }
    setBusyTaskId(null);
  };

  const handleRestoreCancelled = async (taskId: string) => {
    setOptimisticStatusById((prev) => ({ ...prev, [taskId]: "queued" }));
    setError("");
    try {
      await leaderRequest<LeaderTaskListResponse>(
        `leaders/${leaderId}/tasks/${encodeURIComponent(taskId)}/update`,
        { status: "queued" },
      );
      notifyAfterMutation();
    } catch (cause) {
      setOptimisticStatusById((prev) => ({ ...prev, [taskId]: "cancelled" }));
      const message = formatXtworkError(cause, {
        lang,
        fallback: isEn ? "Failed to restore task." : "恢复任务失败。",
      });
      setError(message);
      toastManager.add({
        type: "error",
        title: isEn ? "Could not restore cancelled task" : "撤销取消失败",
        description: message,
      });
    }
  };

  const handleCancel = async (task: LeaderTaskItem) => {
    if (busyTaskId) return;
    const canUndoRestore = task.status === "queued";
    setBusyTaskId(task.id);
    setError("");
    setOptimisticStatusById((prev) => ({ ...prev, [task.id]: "cancelled" }));
    try {
      await leaderRequest<LeaderTaskListResponse>(
        `leaders/${leaderId}/tasks/${encodeURIComponent(task.id)}/cancel`,
        {},
      );
      notifyAfterMutation();
      if (canUndoRestore) {
        const toastId = toastManager.add({
          type: "info",
          title: isEn ? `Cancelled "${task.title}"` : `已取消任务「${task.title}」`,
          timeout: 5000,
          actionProps: {
            children: isEn ? "Undo" : "撤销",
            onClick: () => {
              toastManager.close(toastId);
              void handleRestoreCancelled(task.id);
            },
          },
        });
      } else {
        toastManager.add({
          type: "info",
          title: isEn ? `Cancelled "${task.title}"` : `已取消任务「${task.title}」`,
          timeout: 4000,
        });
      }
    } catch (cause) {
      setOptimisticStatusById((prev) => {
        const next = { ...prev };
        delete next[task.id];
        return next;
      });
      const message = formatXtworkError(cause, {
        lang,
        fallback: isEn ? "Failed to cancel task." : "取消任务失败。",
      });
      setError(message);
      toastManager.add({
        type: "error",
        title: isEn ? "Cancel failed — task restored" : "取消任务失败，已恢复原状态",
        description: message,
      });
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
        icon: <Loader2Icon className="size-3 motion-safe:animate-spin" aria-hidden="true" />,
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

  const filterTabs = [
    ["active", isEn ? "Active" : "进行中"],
    ["blocked", isEn ? "Blocked" : "阻塞"],
    ["done", isEn ? "Done" : "已完成"],
    ["all", isEn ? "All" : "全部"],
  ] as const;

  return (
    <div data-testid="leader-task-queue-panel" className="space-y-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5">
          <ListChecksIcon className="size-3.5 text-primary" aria-hidden="true" />
          <h3 className="text-xs font-semibold text-foreground">
            {isEn ? (
              <>
                Background task queue (<span className="xtwork-tabular">{activeCount}</span>)
              </>
            ) : (
              <>
                后台任务队列（<span className="xtwork-tabular">{activeCount}</span>）
              </>
            )}
          </h3>
          {blockedCount > 0 ? (
            <span
              data-testid="leader-task-blocked-count"
              className="xtwork-tabular rounded-full bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium text-amber-700 dark:text-amber-300"
            >
              {isEn ? `${blockedCount} blocked` : `${blockedCount} 项阻塞`}
            </span>
          ) : null}
        </div>
        <div
          role="tablist"
          aria-label={isEn ? "Filter tasks" : "筛选后台任务"}
          className="flex items-center gap-1 text-[11px]"
        >
          {filterTabs.map(([id, label], index) => (
            <button
              key={id}
              type="button"
              role="tab"
              aria-selected={filter === id}
              tabIndex={filter === id ? 0 : -1}
              data-testid={`leader-task-filter-${id}`}
              onClick={() => setFilter(id)}
              onKeyDown={(event) =>
                handleRovingKeyDown(
                  event,
                  index,
                  filterTabs.length,
                  (nextIndex) => {
                    const next = filterTabs[nextIndex];
                    if (next) setFilter(next[0]);
                  },
                  "horizontal",
                )
              }
              className={`xtwork-press rounded-md px-2 py-0.5 transition-colors ${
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
          className="xtwork-press"
          data-testid="leader-task-quick-submit"
          disabled={adding || !newTitle.trim()}
        >
          {adding ? <Loader2Icon className="mr-1 size-3 motion-safe:animate-spin" aria-hidden="true" /> : <PlusIcon className="mr-1 size-3" aria-hidden="true" />}
          {isEn ? "Queue" : "派发"}
        </Button>
      </form>

      {error ? (
        <div
          data-testid="leader-task-queue-error"
          role="alert"
          className="rounded-lg border border-destructive/40 bg-destructive/10 px-2.5 py-1.5 text-[11px] text-destructive"
        >
          {error}
        </div>
      ) : null}

      {visibleTasks.length === 0 ? (
        <p data-testid="leader-task-queue-empty" className="xtwork-cjk-prose text-xs text-muted-foreground">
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
                        className="xtwork-press"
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
                        className="xtwork-press"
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
                        className="xtwork-press"
                        data-testid={`leader-task-cancel-btn-${task.id}`}
                        disabled={isBusy}
                        onClick={() => void handleCancel(task)}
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
                    <p className="xtwork-cjk-prose whitespace-pre-wrap text-xs text-foreground">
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
                        onKeyDown={(event) => {
                          if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                          if (event.key === "Enter" && !event.shiftKey) {
                            event.preventDefault();
                            void handleWake(task.id);
                          }
                        }}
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
                        className="xtwork-press"
                        data-testid={`leader-task-wake-btn-${task.id}`}
                        disabled={isBusy}
                        onClick={() => void handleWake(task.id)}
                      >
                        {isBusy ? (
                          <Loader2Icon className="mr-1 size-3 motion-safe:animate-spin" aria-hidden="true" />
                        ) : (
                          <PlayIcon className="mr-1 size-3" aria-hidden="true" />
                        )}
                        {isEn ? "Wake" : "回复并唤醒"}
                      </Button>
                    </div>
                  </div>
                ) : null}

                {task.status === "done" && task.resultSummary ? (
                  <p className="xtwork-cjk-prose max-h-24 overflow-y-auto whitespace-pre-wrap rounded-lg bg-muted/40 px-2.5 py-1.5 text-[11px] text-muted-foreground">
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
                        className="xtwork-press"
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
