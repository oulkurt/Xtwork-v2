import { useEffect, useState } from "react";
import { useNavigate } from "@tanstack/react-router";
import type { EnvironmentId } from "@t3tools/contracts";
import {
  AlertCircleIcon,
  ArrowUpRightIcon,
  CheckCircle2Icon,
  ChevronDownIcon,
  ChevronUpIcon,
  Loader2Icon,
  LockIcon,
  SparklesIcon,
} from "lucide-react";
import {
  emitOpenNavigatorConfig,
  leaderRequest,
  useNavigatorLang,
  type LeaderMemoryReceiptItem,
  type LeaderMentionItem,
  type NavigatorThreadCardsResponse,
} from "./leaderTypes";
import { NavigatorBotAvatar } from "./NavigatorBotAvatar";

export interface LeaderThreadCardsProps {
  readonly threadId: string;
  readonly environmentId: EnvironmentId;
  readonly onOpenThread?: (environmentId: EnvironmentId, threadId: string) => void;
}

export function LeaderThreadCards({ threadId, environmentId, onOpenThread }: LeaderThreadCardsProps) {
  const desktop = typeof window !== "undefined" && Boolean(window.desktopBridge);
  const lang = useNavigatorLang();
  const isEn = lang === "en";
  const navigate = useNavigate();
  const [mentions, setMentions] = useState<readonly LeaderMentionItem[]>([]);
  const [memoryReceipts, setMemoryReceipts] = useState<readonly LeaderMemoryReceiptItem[]>([]);
  const [collapsed, setCollapsed] = useState(false);

  const hasActiveMention = mentions.some((m) => m.status === "queued" || m.status === "running");

  useEffect(() => {
    if (!desktop || !threadId) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;

    const load = async () => {
      try {
        const res = await leaderRequest<NavigatorThreadCardsResponse>(
          `threads/${encodeURIComponent(threadId)}/navigator-cards`,
          undefined,
          controller.signal,
        );
        if (controller.signal.aborted) return;
        const nextMentions = Array.isArray(res.mentions) ? res.mentions : [];
        const nextReceipts = Array.isArray(res.memoryReceipts) ? res.memoryReceipts : [];
        setMentions(nextMentions);
        setMemoryReceipts(nextReceipts);
        const stillPending = nextMentions.some((m) => m.status === "queued" || m.status === "running");
        if (stillPending && !controller.signal.aborted) {
          timer = setTimeout(() => void load(), 1500);
        }
      } catch {}
    };

    const onRefresh = (event: Event) => {
      const detail = (event as CustomEvent<{ threadId?: string }>).detail;
      if (detail?.threadId && detail.threadId !== threadId) return;
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      void load();
    };

    window.addEventListener("xtwork:navigator-cards-changed", onRefresh);
    window.addEventListener("xtwork:leaders-changed", onRefresh);
    void load();
    return () => {
      window.removeEventListener("xtwork:navigator-cards-changed", onRefresh);
      window.removeEventListener("xtwork:leaders-changed", onRefresh);
      controller.abort();
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [desktop, threadId]);

  useEffect(() => {
    if (!hasActiveMention) return;
    setCollapsed(false);
  }, [hasActiveMention]);

  if (!desktop || (mentions.length === 0 && memoryReceipts.length === 0)) return null;

  const openTargetThread = (targetThreadId: string) => {
    if (onOpenThread) {
      onOpenThread(environmentId, targetThreadId);
    } else {
      void navigate({
        to: "/$environmentId/$threadId",
        params: { environmentId, threadId: targetThreadId },
      });
    }
  };

  const recentMentions = mentions.slice(0, 4);
  const recentReceipts = memoryReceipts.slice(0, 4);

  return (
    <div
      data-testid="leader-thread-cards"
      className="mx-auto mb-1.5 w-full max-w-[var(--chat-column-max-width,48rem)] px-3 sm:px-5"
    >
      <div className="rounded-2xl border border-border/75 bg-card/85 shadow-2xs backdrop-blur-xs">
        <button
          type="button"
          data-testid="leader-thread-cards-toggle"
          onClick={() => setCollapsed((prev) => !prev)}
          className="flex w-full items-center justify-between gap-2 px-3 py-1.5 text-left text-[11px] font-medium text-muted-foreground hover:text-foreground"
        >
          <span className="flex items-center gap-2">
            {hasActiveMention ? (
              <Loader2Icon className="size-3 animate-spin text-primary" aria-hidden="true" />
            ) : (
              <SparklesIcon className="size-3 text-primary" aria-hidden="true" />
            )}
            <span>
              {recentMentions.length > 0 && recentReceipts.length > 0
                ? isEn
                  ? `Navigator replies (${mentions.length}) · Saved memories (${memoryReceipts.length})`
                  : `领航员回复（${mentions.length}）· 已记录记忆（${memoryReceipts.length}）`
                : recentMentions.length > 0
                  ? isEn
                    ? `Navigator @mentions (${mentions.length})`
                    : `领航员跨对话回复（${mentions.length}）`
                  : isEn
                    ? `Memories saved in this chat (${memoryReceipts.length})`
                    : `本对话已记住（${memoryReceipts.length}）`}
            </span>
          </span>
          {collapsed ? (
            <ChevronUpIcon className="size-3.5" aria-hidden="true" />
          ) : (
            <ChevronDownIcon className="size-3.5" aria-hidden="true" />
          )}
        </button>

        {!collapsed ? (
          <div className="space-y-2 border-t border-border/60 px-3 py-2">
            {recentReceipts.length > 0 ? (
              <div data-testid="leader-memory-receipts" className="space-y-1">
                {recentReceipts.map((receipt) => {
                  const isLocked = receipt.owner === "user";
                  return (
                    <div
                      key={receipt.id}
                      data-testid={`leader-memory-receipt-${receipt.id}`}
                      className="flex items-center justify-between gap-2 rounded-lg bg-muted/45 px-2.5 py-1.5 text-xs"
                    >
                      <div className="flex min-w-0 flex-1 items-center gap-1.5">
                        {isLocked ? (
                          <LockIcon className="size-3 shrink-0 text-primary" aria-hidden="true" />
                        ) : (
                          <SparklesIcon className="size-3 shrink-0 text-muted-foreground" aria-hidden="true" />
                        )}
                        <span className="shrink-0 font-medium text-foreground">
                          {isLocked
                            ? isEn
                              ? "Remembered:"
                              : "已锁定记住："
                            : isEn
                              ? `${receipt.leaderName} noted:`
                              : `${receipt.leaderName} 默默记住了：`}
                        </span>
                        <span className="min-w-0 truncate text-muted-foreground">
                          {receipt.text}
                        </span>
                      </div>
                      <button
                        type="button"
                        onClick={() => emitOpenNavigatorConfig(receipt.leaderId)}
                        className="shrink-0 rounded px-1.5 py-0.5 text-[11px] font-medium text-primary hover:bg-primary/10"
                      >
                        {isEn ? "Manage" : "管理"}
                      </button>
                    </div>
                  );
                })}
              </div>
            ) : null}

            {recentMentions.length > 0 ? (
              <div data-testid="leader-mention-cards" className="space-y-1.5">
                {recentMentions.map((item) => {
                  const isPending = item.status === "queued" || item.status === "running";
                  const isFailed = item.status === "failed";
                  return (
                    <div
                      key={item.id}
                      data-testid={`leader-mention-card-${item.id}`}
                      data-status={item.status}
                      className="space-y-1.5 rounded-xl border border-border/70 bg-background/85 px-3 py-2 text-xs"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex min-w-0 items-center gap-1.5">
                          <span className="flex size-5 shrink-0 items-center justify-center rounded-md bg-muted/70">
                            <NavigatorBotAvatar
                              avatar={item.leaderAvatar}
                              leaderId={item.leaderId}
                              state={isPending ? "working" : "idle"}
                              mood={isFailed ? "worried" : "neutral"}
                              size={18}
                            />
                          </span>
                          <span className="font-medium text-foreground">@{item.leaderName}</span>
                          <span
                            className={`inline-flex items-center gap-1 rounded-full px-1.5 py-0.5 text-[10px] font-medium ${
                              isPending
                                ? "bg-primary/12 text-primary"
                                : isFailed
                                  ? "bg-destructive/12 text-destructive"
                                  : "bg-emerald-500/12 text-emerald-700 dark:text-emerald-300"
                            }`}
                          >
                            {isPending ? (
                              <Loader2Icon className="size-2.5 animate-spin" aria-hidden="true" />
                            ) : isFailed ? (
                              <AlertCircleIcon className="size-2.5" aria-hidden="true" />
                            ) : (
                              <CheckCircle2Icon className="size-2.5" aria-hidden="true" />
                            )}
                            {item.status === "queued"
                              ? isEn
                                ? "Queued"
                                : "排队中"
                              : item.status === "running"
                                ? isEn
                                  ? "Thinking"
                                  : "处理中"
                                : isFailed
                                  ? isEn
                                    ? "Failed"
                                    : "未完成"
                                  : isEn
                                    ? "Replied"
                                    : "已回复"}
                          </span>
                        </div>
                        {item.targetThreadId ? (
                          <button
                            type="button"
                            data-testid={`leader-mention-open-${item.id}`}
                            onClick={() => openTargetThread(item.targetThreadId!)}
                            className="inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 text-[11px] font-medium text-primary hover:bg-primary/10"
                          >
                            <span>{isEn ? `Open ${item.leaderName}` : `前往「${item.leaderName}」`}</span>
                            <ArrowUpRightIcon className="size-3" aria-hidden="true" />
                          </button>
                        ) : null}
                      </div>
                      <p className="truncate text-[11px] text-muted-foreground">
                        {isEn ? "Asked: " : "问题："}
                        {item.prompt}
                      </p>
                      {item.replyText ? (
                        <p className="max-h-36 overflow-y-auto whitespace-pre-wrap break-words rounded-lg bg-muted/35 px-2.5 py-1.5 text-xs leading-relaxed text-foreground">
                          {item.replyText}
                        </p>
                      ) : item.error ? (
                        <p className="rounded-lg bg-destructive/10 px-2.5 py-1.5 text-[11px] text-destructive">
                          {item.error}
                        </p>
                      ) : null}
                    </div>
                  );
                })}
              </div>
            ) : null}
          </div>
        ) : null}
      </div>
    </div>
  );
}
