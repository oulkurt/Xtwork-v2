import { useEffect, useState, type FormEvent, type KeyboardEvent } from "react";
import { BrainIcon, CheckIcon, Loader2Icon, LockIcon, PencilIcon, PlusIcon, SparklesIcon, Trash2Icon, XIcon } from "lucide-react";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";
import { formatXtworkError } from "../xtwork/xtworkErrorMessages";
import "../xtwork/xtworkMotion.css";
import {
  emitNavigatorCardsChanged,
  emitNavigatorsChanged,
  leaderRequest,
  type LeaderMemoryItem,
  type LeaderMemoryListResponse,
  type NavigatorLang,
} from "./leaderTypes";

export interface LeaderMemoryPanelProps {
  readonly leaderId: string;
  readonly leaderName: string;
  readonly lang: NavigatorLang;
}

export function LeaderMemoryPanel({ leaderId, leaderName, lang }: LeaderMemoryPanelProps) {
  const isEn = lang === "en";
  const [entries, setEntries] = useState<readonly LeaderMemoryItem[]>([]);
  const [usedChars, setUsedChars] = useState(0);
  const [budgetChars, setBudgetChars] = useState(11_998);
  const [omittedCount, setOmittedCount] = useState(0);
  const [loading, setLoading] = useState(true);
  const [adding, setAdding] = useState(false);
  const [busyIds, setBusyIds] = useState<ReadonlySet<string>>(() => new Set());
  const [error, setError] = useState("");
  const [newText, setNewText] = useState("");
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingText, setEditingText] = useState("");
  const [editingWasBot, setEditingWasBot] = useState(false);

  const markItemBusy = (memoryId: string, active: boolean) => {
    setBusyIds((prev) => {
      const next = new Set(prev);
      if (active) next.add(memoryId);
      else next.delete(memoryId);
      return next;
    });
  };

  const applyBudgetResponse = (res: Partial<LeaderMemoryListResponse>) => {
    if (Array.isArray(res.entries)) setEntries(res.entries);
    if (typeof res.usedChars === "number") setUsedChars(res.usedChars);
    if (typeof res.budgetChars === "number") setBudgetChars(res.budgetChars);
    if (typeof res.omittedCount === "number") setOmittedCount(res.omittedCount);
  };

  const loadMemories = async (signal?: AbortSignal) => {
    setLoading(true);
    try {
      const res = await leaderRequest<LeaderMemoryListResponse>(
        `leaders/${leaderId}/memories`,
        undefined,
        signal,
      );
      if (signal?.aborted) return;
      applyBudgetResponse(res);
      setError("");
    } catch (cause) {
      if (signal?.aborted) return;
      setError(
        formatXtworkError(cause, {
          lang,
          fallback: isEn ? "Failed to load memories." : "加载记忆失败。",
        }),
      );
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  };

  useEffect(() => {
    const controller = new AbortController();
    void loadMemories(controller.signal);
    const onChanged = () => {
      void loadMemories(controller.signal);
    };
    window.addEventListener("xtwork:leaders-changed", onChanged);
    return () => {
      window.removeEventListener("xtwork:leaders-changed", onChanged);
      controller.abort();
    };
  }, [leaderId]);

  const handleAdd = async (event?: FormEvent) => {
    event?.preventDefault();
    const trimmed = newText.trim();
    if (!trimmed || adding) return;
    setAdding(true);
    setError("");
    try {
      const res = await leaderRequest<LeaderMemoryListResponse>(`leaders/${leaderId}/memories`, {
        text: trimmed,
        source: "manual",
      });
      applyBudgetResponse(res);
      setNewText("");
      emitNavigatorsChanged();
      emitNavigatorCardsChanged();
    } catch (cause) {
      setError(
        formatXtworkError(cause, {
          lang,
          draftPreserved: true,
          fallback: isEn ? "Failed to save memory." : "保存记忆失败。",
        }),
      );
    }
    setAdding(false);
  };

  const handleAddKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      void handleAdd();
    }
  };

  const startEdit = (entry: LeaderMemoryItem) => {
    setEditingId(entry.id);
    setEditingText(entry.text);
    setEditingWasBot(entry.owner === "bot");
    setError("");
  };

  const cancelEdit = () => {
    setEditingId(null);
    setEditingText("");
    setEditingWasBot(false);
  };

  const commitEdit = async (memoryId: string) => {
    const trimmed = editingText.trim();
    if (!trimmed || busyIds.has(memoryId)) return;
    markItemBusy(memoryId, true);
    setError("");
    try {
      const res = await leaderRequest<LeaderMemoryListResponse>(
        `leaders/${leaderId}/memories/${encodeURIComponent(memoryId)}/update`,
        { text: trimmed },
      );
      applyBudgetResponse(res);
      cancelEdit();
      emitNavigatorsChanged();
      emitNavigatorCardsChanged();
    } catch (cause) {
      setError(
        formatXtworkError(cause, {
          lang,
          draftPreserved: true,
          fallback: isEn ? "Failed to update memory." : "更新记忆失败。",
        }),
      );
    }
    markItemBusy(memoryId, false);
  };

  const handleEditKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>, memoryId: string) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "Escape") {
      event.preventDefault();
      cancelEdit();
    } else if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      void commitEdit(memoryId);
    }
  };

  const handleRestoreDeleted = async (entry: LeaderMemoryItem) => {
    setError("");
    try {
      const res = await leaderRequest<LeaderMemoryListResponse>(`leaders/${leaderId}/memories`, {
        text: entry.text,
        source: entry.source === "remember_command" ? "remember_command" : "manual",
        ...(entry.sourceThreadId ? { sourceThreadId: entry.sourceThreadId } : {}),
      });
      if (Array.isArray(res.entries)) {
        applyBudgetResponse(res);
      } else {
        await loadMemories();
      }
      emitNavigatorsChanged();
      emitNavigatorCardsChanged();
    } catch (cause) {
      const message = formatXtworkError(cause, {
        lang,
        fallback: isEn ? "Failed to restore memory." : "恢复记忆失败。",
      });
      setError(message);
      toastManager.add({
        type: "error",
        title: isEn ? "Could not restore memory" : "撤销删除失败",
        description: message,
      });
    }
  };

  const handleDelete = async (entry: LeaderMemoryItem) => {
    const memoryId = entry.id;
    if (busyIds.has(memoryId)) return;
    const snapshot = {
      entries,
      usedChars,
      budgetChars,
      omittedCount,
    };
    markItemBusy(memoryId, true);
    setError("");
    if (editingId === memoryId) cancelEdit();
    setEntries((prev) => prev.filter((item) => item.id !== memoryId));
    setUsedChars((prev) => Math.max(0, prev - entry.text.length));
    try {
      const res = await leaderRequest<LeaderMemoryListResponse>(
        `leaders/${leaderId}/memories/${encodeURIComponent(memoryId)}/delete`,
        {},
      );
      applyBudgetResponse(res);
      emitNavigatorsChanged();
      emitNavigatorCardsChanged();
      const canUndoRestore = entry.owner === "user";
      if (canUndoRestore) {
        const toastId = toastManager.add({
          type: "info",
          title: isEn ? "Locked memory deleted" : "已删除锁定记忆",
          description: entry.text.slice(0, 60),
          timeout: 5000,
          actionProps: {
            children: isEn ? "Undo" : "撤销",
            onClick: () => {
              toastManager.close(toastId);
              void handleRestoreDeleted(entry);
            },
          },
        });
      } else {
        toastManager.add({
          type: "info",
          title: isEn ? "Memory deleted" : "已删除领航员记忆",
          description: entry.text.slice(0, 60),
          timeout: 4000,
        });
      }
    } catch (cause) {
      setEntries(snapshot.entries);
      setUsedChars(snapshot.usedChars);
      setBudgetChars(snapshot.budgetChars);
      setOmittedCount(snapshot.omittedCount);
      setError(
        formatXtworkError(cause, {
          lang,
          fallback: isEn ? "Failed to delete memory." : "删除记忆失败。",
        }),
      );
    } finally {
      markItemBusy(memoryId, false);
    }
  };

  const usageRatio = budgetChars > 0 ? Math.min(1, usedChars / budgetChars) : 0;
  const nearBudget = usageRatio >= 0.85 || omittedCount > 0;

  return (
    <div
      data-testid="leader-memory-panel"
      className="min-w-0 space-y-2.5 rounded-xl border border-border/70 bg-muted/25 px-3.5 py-3 text-xs"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5">
          <BrainIcon className="size-3.5 shrink-0 text-primary" aria-hidden="true" />
          <span className="font-medium text-foreground">
            {isEn ? "Core memory" : "核心记忆"}
          </span>
          <span className="xtwork-tabular rounded-full bg-background/80 px-1.5 py-0.5 text-[10px] text-muted-foreground tabular-nums">
            {entries.length}
          </span>
        </div>
        <div
          data-testid="leader-memory-budget"
          className={`xtwork-tabular text-[11px] tabular-nums ${
            nearBudget ? "text-amber-700 dark:text-amber-300" : "text-muted-foreground"
          }`}
        >
          {usedChars.toLocaleString()} / {budgetChars.toLocaleString()} {isEn ? "chars" : "字符"}
          {omittedCount > 0
            ? isEn
              ? ` · ${omittedCount} over budget`
              : ` · ${omittedCount} 条超出预算未注入`
            : ""}
        </div>
      </div>

      <div className="h-1.5 w-full overflow-hidden rounded-full bg-border/60">
        <div
          className={`h-full rounded-full motion-safe:transition-[width,background-color] motion-reduce:transition-colors duration-200 ease-out ${
            nearBudget ? "bg-amber-500" : "bg-primary/70"
          }`}
          style={{ width: `${Math.round(usageRatio * 100)}%` }}
        />
      </div>

      <p className="xtwork-cjk-prose text-[11px] leading-relaxed text-muted-foreground">
        {isEn
          ? `${leaderName} quietly saves useful facts during chats. User-locked memories always load first and cannot be edited or forgotten by ${leaderName}. You can also start a chat message with "Remember:" to lock a fact.`
          : `${leaderName} 会在日常对话中默默记住重要偏好与事实。带有「用户锁定」的记忆始终优先注入，且领航员不可覆盖或遗忘；对话里也可以直接发「记住：…」永久写入。`}
      </p>

      <div className="flex items-start gap-1.5">
        <textarea
          data-testid="leader-memory-add-input"
          rows={2}
          value={newText}
          disabled={adding}
          onChange={(event) => setNewText(event.target.value)}
          onKeyDown={handleAddKeyDown}
          placeholder={
            isEn
              ? "Add a locked fact for this Navigator (Enter to save)..."
              : "添加一条领航员必须记住的事实（Enter 保存，Shift+Enter 换行）..."
          }
          className="min-w-0 flex-1 resize-none rounded-lg border border-input bg-background px-2.5 py-1.5 text-xs text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring"
        />
        <Button
          type="button"
          size="sm"
          className="xtwork-press"
          data-testid="leader-memory-add-btn"
          disabled={adding || !newText.trim()}
          onClick={() => void handleAdd()}
        >
          {adding ? (
            <Loader2Icon className="mr-1 size-3.5 motion-safe:animate-spin" aria-hidden="true" />
          ) : (
            <PlusIcon className="mr-1 size-3.5" aria-hidden="true" />
          )}
          {isEn ? "Add" : "记住"}
        </Button>
      </div>

      {error ? (
        <div
          data-testid="leader-memory-error"
          role="alert"
          className="rounded-lg border border-destructive/40 bg-destructive/10 px-2.5 py-1.5 text-[11px] text-destructive"
        >
          {error}
        </div>
      ) : null}

      {loading ? (
        <div className="flex items-center gap-1.5 py-2 text-[11px] text-muted-foreground">
          <Loader2Icon className="size-3.5 motion-safe:animate-spin" aria-hidden="true" />
          {isEn ? "Loading memories..." : "正在加载记忆..."}
        </div>
      ) : entries.length === 0 ? (
        <div
          data-testid="leader-memory-empty"
          className="rounded-lg border border-dashed border-border/70 px-3 py-2.5 text-[11px] text-muted-foreground"
        >
          {isEn
            ? "No saved memories yet. Add one above or chat naturally."
            : "还没有记录任何记忆。你可以在上方手动添加，或在对话中直接发送「记住：…」。"}
        </div>
      ) : (
        <div data-testid="leader-memory-list" className="max-h-60 space-y-1.5 overflow-y-auto pr-0.5">
          {entries.map((entry) => {
            const isEditing = editingId === entry.id;
            const isUser = entry.owner === "user";
            const itemBusy = busyIds.has(entry.id);
            return (
              <div
                key={entry.id}
                data-testid={`leader-memory-item-${entry.id}`}
                data-owner={entry.owner}
                data-in-context={entry.inContext ? "true" : "false"}
                className={`rounded-lg border px-2.5 py-2 transition-colors ${
                  entry.inContext
                    ? "border-border/70 bg-background/85"
                    : "border-dashed border-border/60 bg-background/40 opacity-55"
                }`}
              >
                <div className="mb-1 flex flex-wrap items-center justify-between gap-1.5">
                  <div className="flex flex-wrap items-center gap-1.5">
                    {isUser ? (
                      <span className="inline-flex items-center gap-1 rounded-full bg-primary/12 px-1.5 py-0.5 text-[10px] font-medium text-primary">
                        <LockIcon className="size-2.5" aria-hidden="true" />
                        {isEn ? "User locked" : "用户锁定"}
                      </span>
                    ) : (
                      <span className="inline-flex items-center gap-1 rounded-full bg-muted px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
                        <SparklesIcon className="size-2.5" aria-hidden="true" />
                        {isEn ? "Learned" : "自动记住"}
                      </span>
                    )}
                    {!entry.inContext ? (
                      <span className="rounded-full bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium text-amber-700 dark:text-amber-300">
                        {isEn ? "Over budget (not loaded)" : "超出预算（未注入）"}
                      </span>
                    ) : null}
                  </div>
                  {!isEditing ? (
                    <div className="flex items-center gap-0.5">
                      <button
                        type="button"
                        data-testid={`leader-memory-edit-${entry.id}`}
                        aria-label={isEn ? "Edit memory" : "编辑记忆"}
                        disabled={itemBusy}
                        onClick={() => startEdit(entry)}
                        className="xtwork-press rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-50"
                      >
                        <PencilIcon className="size-3" aria-hidden="true" />
                      </button>
                      <button
                        type="button"
                        data-testid={`leader-memory-delete-${entry.id}`}
                        aria-label={isEn ? "Delete memory" : "删除记忆"}
                        disabled={itemBusy}
                        onClick={() => void handleDelete(entry)}
                        className="xtwork-press rounded p-1 text-muted-foreground hover:bg-destructive/15 hover:text-destructive disabled:opacity-50"
                      >
                        <Trash2Icon className="size-3" aria-hidden="true" />
                      </button>
                    </div>
                  ) : null}
                </div>

                {isEditing ? (
                  <div className="space-y-1.5">
                    <textarea
                      data-testid={`leader-memory-edit-input-${entry.id}`}
                      rows={2}
                      value={editingText}
                      autoFocus
                      disabled={itemBusy}
                      onChange={(event) => setEditingText(event.target.value)}
                      onKeyDown={(event) => handleEditKeyDown(event, entry.id)}
                      className="w-full resize-none rounded-md border border-input bg-background px-2 py-1 text-xs text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    />
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="text-[10px] text-muted-foreground">
                        {editingWasBot
                          ? isEn
                            ? "Saving promotes this memory to User locked."
                            : "保存后将自动升级为「用户锁定」记忆。"
                          : isEn
                            ? "Enter to save · Esc to cancel"
                            : "Enter 保存 · Esc 取消"}
                      </span>
                      <div className="flex items-center gap-1">
                        <Button
                          type="button"
                          size="xs"
                          variant="ghost"
                          className="xtwork-press"
                          disabled={itemBusy}
                          onClick={cancelEdit}
                        >
                          <XIcon className="mr-0.5 size-3" aria-hidden="true" />
                          {isEn ? "Cancel" : "取消"}
                        </Button>
                        <Button
                          type="button"
                          size="xs"
                          className="xtwork-press"
                          data-testid={`leader-memory-save-edit-${entry.id}`}
                          disabled={itemBusy || !editingText.trim()}
                          onClick={() => void commitEdit(entry.id)}
                        >
                          {itemBusy ? (
                            <Loader2Icon className="mr-0.5 size-3 motion-safe:animate-spin" aria-hidden="true" />
                          ) : (
                            <CheckIcon className="mr-0.5 size-3" aria-hidden="true" />
                          )}
                          {isEn ? "Save" : "保存"}
                        </Button>
                      </div>
                    </div>
                  </div>
                ) : (
                  <p className="xtwork-cjk-prose whitespace-pre-wrap break-words text-xs leading-relaxed text-foreground">
                    {entry.text}
                  </p>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
