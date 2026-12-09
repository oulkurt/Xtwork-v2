import { useEffect, useState, type FormEvent, type KeyboardEvent } from "react";
import { BrainIcon, CheckIcon, Loader2Icon, LockIcon, PencilIcon, PlusIcon, SparklesIcon, Trash2Icon, XIcon } from "lucide-react";
import { Button } from "../ui/button";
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
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [newText, setNewText] = useState("");
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingText, setEditingText] = useState("");
  const [editingWasBot, setEditingWasBot] = useState(false);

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
        cause instanceof Error
          ? cause.message
          : isEn
            ? "Failed to load memories."
            : "加载记忆失败。",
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
    if (!trimmed || busy) return;
    setBusy(true);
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
        cause instanceof Error
          ? cause.message
          : isEn
            ? "Failed to save memory."
            : "保存记忆失败。",
      );
    }
    setBusy(false);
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
    if (!trimmed || busy) return;
    setBusy(true);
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
        cause instanceof Error
          ? cause.message
          : isEn
            ? "Failed to update memory."
            : "更新记忆失败。",
      );
    }
    setBusy(false);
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

  const handleDelete = async (memoryId: string) => {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      const res = await leaderRequest<LeaderMemoryListResponse>(
        `leaders/${leaderId}/memories/${encodeURIComponent(memoryId)}/delete`,
        {},
      );
      applyBudgetResponse(res);
      if (editingId === memoryId) cancelEdit();
      emitNavigatorsChanged();
      emitNavigatorCardsChanged();
    } catch (cause) {
      setError(
        cause instanceof Error
          ? cause.message
          : isEn
            ? "Failed to delete memory."
            : "删除记忆失败。",
      );
    }
    setBusy(false);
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
          <span className="rounded-full bg-background/80 px-1.5 py-0.5 text-[10px] text-muted-foreground tabular-nums">
            {entries.length}
          </span>
        </div>
        <div
          data-testid="leader-memory-budget"
          className={`text-[11px] tabular-nums ${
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
          className={`h-full rounded-full transition-all ${
            nearBudget ? "bg-amber-500" : "bg-primary/70"
          }`}
          style={{ width: `${Math.round(usageRatio * 100)}%` }}
        />
      </div>

      <p className="text-[11px] leading-relaxed text-muted-foreground">
        {isEn
          ? `${leaderName} quietly saves useful facts during chats. User-locked memories always load first and cannot be edited or forgotten by ${leaderName}. You can also start a chat message with "Remember:" to lock a fact.`
          : `${leaderName} 会在日常对话中默默记住重要偏好与事实。带有「用户锁定」的记忆始终优先注入，且领航员不可覆盖或遗忘；对话里也可以直接发「记住：…」永久写入。`}
      </p>

      <div className="flex items-start gap-1.5">
        <textarea
          data-testid="leader-memory-add-input"
          rows={2}
          value={newText}
          disabled={busy}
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
          data-testid="leader-memory-add-btn"
          disabled={busy || !newText.trim()}
          onClick={() => void handleAdd()}
        >
          <PlusIcon className="mr-1 size-3.5" aria-hidden="true" />
          {isEn ? "Add" : "记住"}
        </Button>
      </div>

      {error ? (
        <div
          data-testid="leader-memory-error"
          className="rounded-lg border border-destructive/40 bg-destructive/10 px-2.5 py-1.5 text-[11px] text-destructive"
        >
          {error}
        </div>
      ) : null}

      {loading ? (
        <div className="flex items-center gap-1.5 py-2 text-[11px] text-muted-foreground">
          <Loader2Icon className="size-3.5 animate-spin" aria-hidden="true" />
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
                        disabled={busy}
                        onClick={() => startEdit(entry)}
                        className="rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-50"
                      >
                        <PencilIcon className="size-3" aria-hidden="true" />
                      </button>
                      <button
                        type="button"
                        data-testid={`leader-memory-delete-${entry.id}`}
                        aria-label={isEn ? "Delete memory" : "删除记忆"}
                        disabled={busy}
                        onClick={() => void handleDelete(entry.id)}
                        className="rounded p-1 text-muted-foreground hover:bg-destructive/15 hover:text-destructive disabled:opacity-50"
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
                      disabled={busy}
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
                          disabled={busy}
                          onClick={cancelEdit}
                        >
                          <XIcon className="mr-0.5 size-3" aria-hidden="true" />
                          {isEn ? "Cancel" : "取消"}
                        </Button>
                        <Button
                          type="button"
                          size="xs"
                          data-testid={`leader-memory-save-edit-${entry.id}`}
                          disabled={busy || !editingText.trim()}
                          onClick={() => void commitEdit(entry.id)}
                        >
                          <CheckIcon className="mr-0.5 size-3" aria-hidden="true" />
                          {isEn ? "Save" : "保存"}
                        </Button>
                      </div>
                    </div>
                  </div>
                ) : (
                  <p className="whitespace-pre-wrap break-words text-xs leading-relaxed text-foreground">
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
