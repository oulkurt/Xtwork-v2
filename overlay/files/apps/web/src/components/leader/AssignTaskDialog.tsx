import { useEffect, useState, type FormEvent } from "react";
import { createPortal } from "react-dom";
import { Loader2Icon, SendIcon, XIcon } from "lucide-react";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { toastManager } from "../ui/toast";
import { dispatchPluginViewsNotify } from "../plugins/pluginClient";
import {
  closeAssignTaskDialog,
  ensureLeaderDirectoryLoaded,
  useAssignTaskDialogState,
  useLeaderDirectory,
} from "./leaderDirectoryStore";
import {
  emitNavigatorsChanged,
  leaderRequest,
  useNavigatorLang,
  type LeaderTaskItem,
} from "./leaderTypes";
import { NavigatorBotAvatar } from "./NavigatorBotAvatar";

export function AssignTaskDialog() {
  const target = useAssignTaskDialogState();
  const { leaders, loaded } = useLeaderDirectory();
  const lang = useNavigatorLang();
  const isEn = lang === "en";

  const activeLeaders = leaders.filter((leader) => leader.status !== "archived");
  const [selectedLeaderId, setSelectedLeaderId] = useState("");
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [tagsText, setTagsText] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    if (target && !loaded) {
      ensureLeaderDirectoryLoaded();
    }
  }, [target, loaded]);

  useEffect(() => {
    if (!target) return;
    setTitle(target.title);
    setDescription(target.description ?? "");
    setTagsText((target.tags ?? []).join(", "));
    setError("");
    setSubmitting(false);
    const preferred =
      (target.defaultLeaderId &&
        activeLeaders.find((l) => l.id === target.defaultLeaderId)?.id) ||
      activeLeaders.find((l) => l.status === "active")?.id ||
      activeLeaders[0]?.id ||
      "leader-default";
    setSelectedLeaderId(preferred);
  }, [target]);

  useEffect(() => {
    if (!target || selectedLeaderId) return;
    const fallback =
      activeLeaders.find((l) => l.status === "active")?.id ?? activeLeaders[0]?.id ?? "";
    if (fallback) setSelectedLeaderId(fallback);
  }, [target, selectedLeaderId, activeLeaders]);

  useEffect(() => {
    if (!target) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !submitting) {
        event.preventDefault();
        closeAssignTaskDialog();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [target, submitting]);

  if (!target) return null;

  const selectedLeader = activeLeaders.find((l) => l.id === selectedLeaderId) ?? activeLeaders[0];

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    const trimmedTitle = title.trim();
    const targetLeaderId = selectedLeader?.id || selectedLeaderId || "leader-default";
    if (!trimmedTitle || !targetLeaderId || submitting) return;
    setSubmitting(true);
    setError("");
    const tags = tagsText
      .split(/[,，\s]+/)
      .map((item) => item.trim())
      .filter(Boolean);
    try {
      const res = await leaderRequest<{ task: LeaderTaskItem; deduped?: boolean }>(
        `leaders/${targetLeaderId}/tasks`,
        {
          title: trimmedTitle,
          description: description.trim(),
          ...(target.todoItemId ? { todoItemId: target.todoItemId } : {}),
          tags,
        },
      );
      emitNavigatorsChanged();
      dispatchPluginViewsNotify("todo");
      closeAssignTaskDialog();
      toastManager.add({
        type: "success",
        title: res.deduped
          ? isEn
            ? `Task already queued with "${res.task.leaderName}"`
            : `该待办已在「${res.task.leaderName}」队列中`
          : isEn
            ? `Queued for Navigator "${res.task.leaderName}"`
            : `已派发给领航员「${res.task.leaderName}」后台执行`,
        description: res.task.title,
      });
    } catch (cause) {
      setError(
        cause instanceof Error
          ? cause.message
          : isEn
            ? "Failed to queue Navigator task."
            : "派发后台任务失败。",
      );
      setSubmitting(false);
    }
  };

  const modal = (
    <div
      data-testid="assign-task-dialog-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={isEn ? "Assign task to Navigator" : "派发给领航员后台执行"}
      className="fixed inset-0 z-[60] flex items-center justify-center bg-black/45 p-4 backdrop-blur-xs [-webkit-app-region:no-drag]"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !submitting) {
          closeAssignTaskDialog();
        }
      }}
    >
      <div
        data-testid="assign-task-dialog"
        className="max-h-[85vh] w-full max-w-md overflow-x-hidden overflow-y-auto rounded-2xl border border-border bg-popover p-5 shadow-xl"
      >
        <div className="mb-4 flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <SendIcon className="size-4 text-primary" aria-hidden="true" />
            <h2 className="text-sm font-semibold text-foreground">
              {isEn ? "Assign to Navigator queue" : "派给领航员后台执行"}
            </h2>
          </div>
          <button
            type="button"
            aria-label={isEn ? "Close dialog" : "关闭弹窗"}
            disabled={submitting}
            onClick={closeAssignTaskDialog}
            className="rounded-md p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            <XIcon className="size-4" aria-hidden="true" />
          </button>
        </div>

        <form className="space-y-3.5" onSubmit={(event) => void handleSubmit(event)}>
          <div className="space-y-1.5">
            <div className="text-xs font-medium text-foreground">
              {isEn ? "Choose Navigator" : "选择执行领航员"}
            </div>
            <div className="flex max-h-48 flex-col gap-1.5 overflow-y-auto">
              {activeLeaders.map((leader) => {
                const selected = leader.id === (selectedLeader?.id ?? selectedLeaderId);
                return (
                  <button
                    key={leader.id}
                    type="button"
                    data-testid={`assign-task-leader-${leader.id}`}
                    onClick={() => setSelectedLeaderId(leader.id)}
                    className={`flex w-full min-w-0 items-center gap-2.5 overflow-hidden rounded-xl border px-3 py-2 text-left text-xs transition-colors ${
                      selected
                        ? "border-primary bg-primary/8 text-foreground"
                        : "border-border/75 bg-background/80 text-foreground hover:bg-accent/50"
                    }`}
                  >
                    <span className="flex size-6 shrink-0 items-center justify-center rounded-md bg-muted/70">
                      <NavigatorBotAvatar
                        avatar={leader.avatar}
                        leaderId={leader.id}
                        state="idle"
                        mood="neutral"
                        size={20}
                      />
                    </span>
                    <span className="min-w-0 flex-1 overflow-hidden">
                      <span className="block truncate font-medium">{leader.name}</span>
                      {leader.role ? (
                        <span className="block truncate text-[11px] text-muted-foreground">
                          {leader.role}
                        </span>
                      ) : null}
                    </span>
                    {leader.status === "paused" ? (
                      <span className="shrink-0 rounded-full bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium text-amber-700 dark:text-amber-300">
                        {isEn ? "Paused (will wait)" : "已暂停（将排队）"}
                      </span>
                    ) : null}
                  </button>
                );
              })}
            </div>
          </div>

          <label className="grid gap-1 text-xs font-medium text-foreground">
            {isEn ? "Task title" : "任务标题"}
            <Input
              data-testid="assign-task-title"
              value={title}
              onChange={(event) => setTitle(event.target.value)}
              required
            />
          </label>

          <label className="grid gap-1 text-xs font-medium text-foreground">
            {isEn ? "Additional context (optional)" : "补充说明 / 验收要求（可选）"}
            <textarea
              data-testid="assign-task-description"
              rows={3}
              value={description}
              onChange={(event) => setDescription(event.target.value)}
              placeholder={
                isEn
                  ? "Context, constraints, or expected output..."
                  : "补充背景、限制条件或期望交付物..."
              }
              className="w-full rounded-xl border border-input bg-background px-3 py-2 text-xs text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring"
            />
          </label>

          <label className="grid gap-1 text-xs font-medium text-foreground">
            {isEn ? "Tags (comma separated)" : "标签（逗号分隔，用于状态与交接追踪）"}
            <Input
              data-testid="assign-task-tags"
              value={tagsText}
              onChange={(event) => setTagsText(event.target.value)}
              placeholder={isEn ? "todo, research, urgent" : "todo, 调研, 紧急"}
            />
          </label>

          {error ? (
            <div
              data-testid="assign-task-error"
              className="rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive"
            >
              {error}
            </div>
          ) : null}

          <div className="flex items-center justify-end gap-2 pt-1">
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={submitting}
              onClick={closeAssignTaskDialog}
            >
              {isEn ? "Cancel" : "取消"}
            </Button>
            <Button
              type="submit"
              size="sm"
              data-testid="assign-task-confirm"
              disabled={submitting || !title.trim()}
            >
              {submitting ? <Loader2Icon className="mr-1 size-3.5 animate-spin" aria-hidden="true" /> : null}
              {isEn ? "Add to background queue" : "加入后台队列"}
            </Button>
          </div>
        </form>
      </div>
    </div>
  );

  return typeof document !== "undefined" ? createPortal(modal, document.body) : modal;
}
