import { useCallback, useEffect, useRef, useState } from "react";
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
  RotateCwIcon,
  SparklesIcon,
} from "lucide-react";
import { usePrimaryEnvironmentId } from "../../state/environments";
import { formatXtworkError } from "../xtwork/xtworkErrorMessages";
import "../xtwork/xtworkMotion.css";
import { isPrimaryDesktopEnvironment } from "./leaderDirectoryStore";
import {
  emitOpenNavigatorConfig,
  leaderRequest,
  useNavigatorLang,
  type LeaderMemoryReceiptItem,
  type LeaderMentionItem,
  type NavigatorThreadCardsResponse,
} from "./leaderTypes";
import { NavigatorBotAvatar } from "./NavigatorBotAvatar";
import { ProactiveThreadPanel } from "./ProactiveThreadPanel";

export interface LeaderThreadCardsProps {
  readonly threadId: string;
  readonly environmentId: EnvironmentId;
  readonly onOpenThread?: (environmentId: EnvironmentId, threadId: string) => void;
}

export function LeaderThreadCards({ threadId, environmentId, onOpenThread }: LeaderThreadCardsProps) {
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const isPrimaryDesktop = isPrimaryDesktopEnvironment(environmentId, primaryEnvironmentId);
  const lang = useNavigatorLang();
  const isEn = lang === "en";
  const navigate = useNavigate();
  const [mentions, setMentions] = useState<readonly LeaderMentionItem[]>([]);
  const [memoryReceipts, setMemoryReceipts] = useState<readonly LeaderMemoryReceiptItem[]>([]);
  const [collapsed, setCollapsed] = useState(false);
  const [showAll, setShowAll] = useState(false);
  const [loadError, setLoadError] = useState("");
  const reloadRef = useRef<(() => void) | null>(null);

  const hasActiveMention = mentions.some((m) => m.status === "queued" || m.status === "running");

  const runLoad = useCallback(
    async (signal: AbortSignal, schedulePoll: (fn: () => void) => void) => {
      try {
        const res = await leaderRequest<NavigatorThreadCardsResponse>(
          `threads/${encodeURIComponent(threadId)}/navigator-cards`,
          undefined,
          signal,
        );
        if (signal.aborted) return;
        const nextMentions = Array.isArray(res.mentions) ? res.mentions : [];
        const nextReceipts = Array.isArray(res.memoryReceipts) ? res.memoryReceipts : [];
        setMentions(nextMentions);
        setMemoryReceipts(nextReceipts);
        setLoadError("");
        const stillPending = nextMentions.some((m) => m.status === "queued" || m.status === "running");
        if (stillPending && !signal.aborted) {
          schedulePoll(() => {
            void runLoad(signal, schedulePoll);
          });
        }
      } catch (cause) {
        if (signal.aborted) return;
        setLoadError(
          formatXtworkError(cause, {
            lang,
            fallback: isEn ? "Failed to load Navigator updates." : "加载领航员动态失败。",
          }),
        );
      }
    },
    [threadId, lang, isEn],
  );

  useEffect(() => {
    setMentions([]);
    setMemoryReceipts([]);
    setShowAll(false);
    setLoadError("");
    if (!isPrimaryDesktop || !threadId) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;

    const schedulePoll = (fn: () => void) => {
      if (timer !== undefined) clearTimeout(timer);
      timer = setTimeout(fn, 1500);
    };

    const triggerLoad = () => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      void runLoad(controller.signal, schedulePoll);
    };

    reloadRef.current = triggerLoad;

    const onRefresh = (event: Event) => {
      const detail = (event as CustomEvent<{ threadId?: string }>).detail;
      if (detail?.threadId && detail.threadId !== threadId) return;
      triggerLoad();
    };

    window.addEventListener("xtwork:navigator-cards-changed", onRefresh);
    window.addEventListener("xtwork:leaders-changed", onRefresh);
    triggerLoad();
    return () => {
      reloadRef.current = null;
      window.removeEventListener("xtwork:navigator-cards-changed", onRefresh);
      window.removeEventListener("xtwork:leaders-changed", onRefresh);
      controller.abort();
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [isPrimaryDesktop, threadId, runLoad]);

  useEffect(() => {
    if (!hasActiveMention) return;
    setCollapsed(false);
  }, [hasActiveMention]);

  if (!isPrimaryDesktop) return null;

  const proactivePanel = threadId ? (
    <ProactiveThreadPanel
      threadId={threadId}
      environmentId={environmentId}
      {...(onOpenThread ? { onOpenThread } : {})}
    />
  ) : null;
  const hasLeaderCards = mentions.length > 0 || memoryReceipts.length > 0 || Boolean(loadError);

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

  const visibleMentions = showAll ? mentions : mentions.slice(0, 4);
  const visibleReceipts = showAll ? memoryReceipts : memoryReceipts.slice(0, 4);
  const hasOverflowItems = mentions.length > 4 || memoryReceipts.length > 4;
  const totalCount = mentions.length + memoryReceipts.length;

  return (
    <>
      {proactivePanel}
      {hasLeaderCards ? (
    <div
      data-testid="leader-thread-cards"
      className="xtwork-panel-enter-bottom mx-auto mb-1.5 w-full max-w-[var(--chat-column-max-width,48rem)] px-3 sm:px-5"
    >
      <div className="xtwork-floating-card rounded-2xl border border-border/75 bg-card/85 p-2 shadow-2xs backdrop-blur-xs">
        <button
          type="button"
          data-testid="leader-thread-cards-toggle"
          aria-expanded={!collapsed}
          onClick={() => setCollapsed((prev) => !prev)}
          className="xtwork-press flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1 text-left text-[11px] font-medium text-muted-foreground hover:text-foreground"
        >
          <span className="flex items-center gap-2">
            {hasActiveMention ? (
              <Loader2Icon className="size-3 motion-safe:animate-spin text-primary" aria-hidden="true" />
            ) : (
              <SparklesIcon className="size-3 text-primary" aria-hidden="true" />
            )}
            <span>
              {mentions.length > 0 && memoryReceipts.length > 0 ? (
                isEn ? (
                  <>
                    Navigator replies (<span className="xtwork-tabular">{mentions.length}</span>) · Saved memories (
                    <span className="xtwork-tabular">{memoryReceipts.length}</span>)
                  </>
                ) : (
                  <>
                    领航员回复（<span className="xtwork-tabular">{mentions.length}</span>）· 已记录记忆（
                    <span className="xtwork-tabular">{memoryReceipts.length}</span>）
                  </>
                )
              ) : mentions.length > 0 ? (
                isEn ? (
                  <>
                    Navigator @mentions (<span className="xtwork-tabular">{mentions.length}</span>)
                  </>
                ) : (
                  <>
                    领航员跨对话回复（<span className="xtwork-tabular">{mentions.length}</span>）
                  </>
                )
              ) : memoryReceipts.length > 0 ? (
                isEn ? (
                  <>
                    Memories saved in this chat (<span className="xtwork-tabular">{memoryReceipts.length}</span>)
                  </>
                ) : (
                  <>
                    本对话已记住（<span className="xtwork-tabular">{memoryReceipts.length}</span>）
                  </>
                )
              ) : isEn ? (
                "Navigator updates"
              ) : (
                "领航员动态"
              )}
            </span>
          </span>
          {collapsed ? (
            <ChevronUpIcon className="size-3.5" aria-hidden="true" />
          ) : (
            <ChevronDownIcon className="size-3.5" aria-hidden="true" />
          )}
        </button>

        {!collapsed ? (
          <div className="mt-1.5 space-y-1.5 border-t border-border/60 pt-2">
            {loadError ? (
              <div
                data-testid="leader-thread-cards-error"
                role="alert"
                className="flex items-center justify-between gap-2 rounded-lg border border-destructive/30 bg-destructive/5 px-2.5 py-1.5 text-[11px] text-destructive"
              >
                <span className="min-w-0 flex-1 break-words">{loadError}</span>
                <button
                  type="button"
                  data-testid="leader-thread-cards-retry"
                  onClick={() => reloadRef.current?.()}
                  className="xtwork-press inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 font-medium hover:bg-destructive/10"
                >
                  <RotateCwIcon className="size-3" aria-hidden="true" />
                  {isEn ? "Retry" : "重试"}
                </button>
              </div>
            ) : null}

            {visibleReceipts.length > 0 ? (
              <div data-testid="leader-memory-receipts" className="space-y-1.5">
                {visibleReceipts.map((receipt) => {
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
                        className="xtwork-press shrink-0 rounded px-1.5 py-0.5 text-[11px] font-medium text-primary hover:bg-primary/10"
                      >
                        {isEn ? "Manage" : "管理"}
                      </button>
                    </div>
                  );
                })}
              </div>
            ) : null}

            {visibleMentions.length > 0 ? (
              <div data-testid="leader-mention-cards" className="space-y-1.5">
                {visibleMentions.map((item) => {
                  const isPending = item.status === "queued" || item.status === "running";
                  const isFailed = item.status === "failed";
                  return (
                    <div
                      key={item.id}
                      data-testid={`leader-mention-card-${item.id}`}
                      data-status={item.status}
                      className="space-y-1.5 rounded-lg border border-border/70 bg-background/85 px-3 py-2 text-xs"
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
                              <Loader2Icon className="size-2.5 motion-safe:animate-spin" aria-hidden="true" />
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
                            className="xtwork-press inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 text-[11px] font-medium text-primary hover:bg-primary/10"
                          >
                            <span>{isEn ? `Open ${item.leaderName}` : `前往「${item.leaderName}」`}</span>
                            <ArrowUpRightIcon className="size-3" aria-hidden="true" />
                          </button>
                        ) : null}
                      </div>
                      <p className="xtwork-cjk-prose line-clamp-2 text-[11px] text-muted-foreground">
                        {isEn ? "Asked: " : "问题："}
                        {item.prompt}
                      </p>
                      {item.replyText ? (
                        <p className="xtwork-cjk-prose max-h-36 overflow-y-auto whitespace-pre-wrap break-words rounded-lg bg-muted/35 px-2.5 py-1.5 text-xs leading-relaxed text-foreground">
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

            {hasOverflowItems ? (
              <button
                type="button"
                data-testid="leader-thread-cards-expand-all"
                onClick={() => setShowAll((prev) => !prev)}
                className="xtwork-press rounded-md px-2 py-1 text-[11px] font-medium text-primary hover:bg-accent"
              >
                {showAll ? (
                  isEn ? (
                    "Show fewer"
                  ) : (
                    "收起（仅显示最近 4 项）"
                  )
                ) : isEn ? (
                  <>
                    Show all (<span className="xtwork-tabular">{totalCount}</span>)
                  </>
                ) : (
                  <>
                    展开全部（共 <span className="xtwork-tabular">{totalCount}</span> 项）
                  </>
                )}
              </button>
            ) : null}
          </div>
        ) : null}
      </div>
    </div>
      ) : null}
    </>
  );
}
