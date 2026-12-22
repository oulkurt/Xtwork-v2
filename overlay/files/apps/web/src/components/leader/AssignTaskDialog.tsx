import { useEffect, useRef, useState, type FormEvent } from "react";
import { Loader2Icon, SendIcon, SparklesIcon, XIcon } from "lucide-react";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogClose,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { toastManager } from "../ui/toast";
import { dispatchPluginViewsNotify } from "../plugins/pluginClient";
import { formatXtworkError } from "../xtwork/xtworkErrorMessages";
import "../xtwork/xtworkMotion.css";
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

interface AssignTaskSnapshot {
  readonly leaderId: string;
  readonly title: string;
  readonly description: string;
  readonly tagsText: string;
}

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
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const initialSnapshotRef = useRef<AssignTaskSnapshot | null>(null);

  useEffect(() => {
    if (target && !loaded) {
      ensureLeaderDirectoryLoaded();
    }
  }, [target, loaded]);

  useEffect(() => {
    if (!target) {
      initialSnapshotRef.current = null;
      setConfirmDiscard(false);
      return;
    }
    const nextTitle = target.title;
    const nextDescription = target.description ?? "";
    const nextTagsText = (target.tags ?? []).join(", ");
    const preferred =
      (target.defaultLeaderId &&
        activeLeaders.find((l) => l.id === target.defaultLeaderId)?.id) ||
      activeLeaders.find((l) => l.status === "active")?.id ||
      activeLeaders[0]?.id ||
      "";
    setTitle(nextTitle);
    setDescription(nextDescription);
    setTagsText(nextTagsText);
    setSelectedLeaderId(preferred);
    setError("");
    setSubmitting(false);
    setConfirmDiscard(false);
    initialSnapshotRef.current = {
      leaderId: preferred,
      title: nextTitle,
      description: nextDescription,
      tagsText: nextTagsText,
    };
  }, [target]);

  useEffect(() => {
    if (!target || selectedLeaderId) return;
    const fallback =
      activeLeaders.find((l) => l.status === "active")?.id ?? activeLeaders[0]?.id ?? "";
    if (fallback) {
      setSelectedLeaderId(fallback);
      if (initialSnapshotRef.current && initialSnapshotRef.current.leaderId === "") {
        initialSnapshotRef.current = {
          ...initialSnapshotRef.current,
          leaderId: fallback,
        };
      }
    }
  }, [target, selectedLeaderId, activeLeaders]);

  const snap = initialSnapshotRef.current;
  const isDirty =
    Boolean(target) &&
    snap !== null &&
    (title !== snap.title ||
      description !== snap.description ||
      tagsText !== snap.tagsText ||
      selectedLeaderId !== snap.leaderId);

  useEffect(() => {
    if (!isDirty && confirmDiscard) {
      setConfirmDiscard(false);
    }
  }, [isDirty, confirmDiscard]);

  const requestClose = () => {
    if (submitting) return;
    if (isDirty) {
      setConfirmDiscard(true);
      return;
    }
    setConfirmDiscard(false);
    closeAssignTaskDialog();
  };

  const selectedLeader = activeLeaders.find((l) => l.id === selectedLeaderId) ?? activeLeaders[0];
  const hasActiveLeaders = activeLeaders.length > 0;

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    const trimmedTitle = title.trim();
    const targetLeaderId = selectedLeader?.id || selectedLeaderId;
    if (!trimmedTitle || !targetLeaderId || !hasActiveLeaders || submitting) return;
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
          ...(target?.todoItemId ? { todoItemId: target.todoItemId } : {}),
          tags,
        },
      );
      emitNavigatorsChanged();
      dispatchPluginViewsNotify("todo");
      setConfirmDiscard(false);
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
        formatXtworkError(cause, {
          lang,
          draftPreserved: true,
          fallback: isEn ? "Failed to queue Navigator task." : "派发后台任务失败。",
        }),
      );
      setSubmitting(false);
    }
  };

  return (
    <Dialog
      open={Boolean(target)}
      onOpenChange={(open) => {
        if (!open) requestClose();
      }}
    >
      <DialogPopup
        data-testid="assign-task-dialog"
        aria-label={isEn ? "Assign task to Navigator" : "派发给领航员后台执行"}
        className="max-h-[85vh] max-w-md"
        showCloseButton={false}
      >
        <form className="flex min-h-0 flex-1 flex-col" onSubmit={(event) => void handleSubmit(event)}>
          <DialogHeader className="flex-row items-center justify-between gap-2 border-b border-border/60 px-5 py-3.5">
            <div className="flex min-w-0 items-center gap-2">
              <SendIcon className="size-4 shrink-0 text-primary" aria-hidden="true" />
              <DialogTitle className="xtwork-cjk-heading text-sm font-semibold text-foreground">
                {isEn ? "Assign to Navigator queue" : "派给领航员后台执行"}
              </DialogTitle>
            </div>
            <DialogClose
              aria-label={isEn ? "Close dialog" : "关闭弹窗"}
              disabled={submitting}
              className="xtwork-press shrink-0"
              render={<Button size="icon-xs" variant="ghost" />}
            >
              <XIcon className="size-4" aria-hidden="true" />
            </DialogClose>
          </DialogHeader>

          <DialogPanel className="space-y-3.5 px-5 py-4">
            {confirmDiscard ? (
              <div
                data-testid="assign-task-discard-guard"
                role="alertdialog"
                aria-label={isEn ? "Unsaved task edits" : "有未保存的任务内容"}
                className="xtwork-panel-enter-top flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs"
              >
                <span className="xtwork-cjk-prose font-medium text-foreground">
                  {isEn ? "Discard unsaved task edits?" : "当前有未提交的编辑内容，确定放弃并关闭吗？"}
                </span>
                <div className="flex items-center gap-1.5">
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    className="xtwork-press"
                    data-testid="assign-task-keep-editing"
                    onClick={() => setConfirmDiscard(false)}
                  >
                    {isEn ? "Keep editing" : "继续编辑"}
                  </Button>
                  <Button
                    type="button"
                    size="xs"
                    variant="destructive"
                    className="xtwork-press"
                    data-testid="assign-task-confirm-discard"
                    onClick={() => {
                      setConfirmDiscard(false);
                      closeAssignTaskDialog();
                    }}
                  >
                    {isEn ? "Discard" : "放弃关闭"}
                  </Button>
                </div>
              </div>
            ) : null}

            <div className="space-y-1.5">
              <div className="text-xs font-medium text-foreground">
                {isEn ? "Choose Navigator" : "选择执行领航员"}
              </div>
              {!loaded && activeLeaders.length === 0 ? (
                <div className="flex items-center gap-2 rounded-xl border border-border/70 bg-muted/30 px-3 py-2.5 text-xs text-muted-foreground">
                  <Loader2Icon className="size-3.5 motion-safe:animate-spin" aria-hidden="true" />
                  {isEn ? "Loading Navigators..." : "正在加载领航员列表..."}
                </div>
              ) : !hasActiveLeaders ? (
                <div
                  data-testid="assign-task-empty-leaders"
                  className="space-y-1 rounded-xl border border-dashed border-border/80 bg-muted/25 px-3 py-3 text-xs"
                >
                  <div className="flex items-center gap-1.5 font-medium text-foreground">
                    <SparklesIcon className="size-3.5 text-muted-foreground" aria-hidden="true" />
                    {isEn ? "No active Navigators available" : "暂无可用的领航员"}
                  </div>
                  <p className="xtwork-cjk-prose text-[11px] leading-relaxed text-muted-foreground">
                    {isEn
                      ? "Create or unarchive a Navigator from the sidebar before assigning background tasks."
                      : "请先在左侧「领航员」分区创建或恢复一位领航员，然后再派发后台执行任务。"}
                  </p>
                </div>
              ) : (
                <div className="flex max-h-48 flex-col gap-1.5 overflow-y-auto">
                  {activeLeaders.map((leader) => {
                    const selected = leader.id === (selectedLeader?.id ?? selectedLeaderId);
                    return (
                      <button
                        key={leader.id}
                        type="button"
                        data-testid={`assign-task-leader-${leader.id}`}
                        onClick={() => {
                          setSelectedLeaderId(leader.id);
                          setConfirmDiscard(false);
                        }}
                        className={`xtwork-press flex w-full min-w-0 items-center gap-2.5 overflow-hidden rounded-xl border px-3 py-2 text-left text-xs transition-colors ${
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
              )}
            </div>

            <label className="grid gap-1 text-xs font-medium text-foreground">
              {isEn ? "Task title" : "任务标题"}
              <Input
                data-testid="assign-task-title"
                value={title}
                onChange={(event) => {
                  setTitle(event.target.value);
                  setConfirmDiscard(false);
                }}
                required
              />
            </label>

            <label className="grid gap-1 text-xs font-medium text-foreground">
              {isEn ? "Additional context (optional)" : "补充说明 / 验收要求（可选）"}
              <textarea
                data-testid="assign-task-description"
                rows={3}
                value={description}
                onChange={(event) => {
                  setDescription(event.target.value);
                  setConfirmDiscard(false);
                }}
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
                onChange={(event) => {
                  setTagsText(event.target.value);
                  setConfirmDiscard(false);
                }}
                placeholder={isEn ? "todo, research, urgent" : "todo, 调研, 紧急"}
              />
            </label>

            {error ? (
              <div
                data-testid="assign-task-error"
                role="alert"
                className="rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive"
              >
                {error}
              </div>
            ) : null}
          </DialogPanel>

          <DialogFooter className="px-5 py-3">
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="xtwork-press"
              disabled={submitting}
              onClick={requestClose}
            >
              {isEn ? "Cancel" : "取消"}
            </Button>
            <Button
              type="submit"
              size="sm"
              className="xtwork-press"
              data-testid="assign-task-confirm"
              disabled={submitting || !title.trim() || !hasActiveLeaders}
            >
              {submitting ? <Loader2Icon className="mr-1 size-3.5 motion-safe:animate-spin" aria-hidden="true" /> : null}
              {isEn ? "Add to background queue" : "加入后台队列"}
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}
