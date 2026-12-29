import type {
  TeamArtifactSummary,
  TeamChannel,
  TeamMessage,
  TeamMessagesResponse,
} from "@t3tools/shared/xtworkTeam";
import { ChevronDownIcon, SquareIcon } from "lucide-react";
import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from "react";
import { Button } from "../ui/button";
import { KubaiHeroIcon } from "../ui/KubaiHeroIcon";
import { useDelayedBusy } from "../xtwork/useDelayedBusy";
import {
  notifyScrollProviderUpdated,
  registerScrollProvider,
  type ScrollLandmarkItem,
} from "../xtwork/xtworkScrollbars";
import { fetchTeamChannelMessages, getTeamErrorMessage, isTeamApiError } from "./teamApiClient";
import { TeamAvatar } from "./TeamControls";
import { TeamMessageMarkdown } from "./TeamMessageMarkdown";
import {
  OptimisticRows,
  TeamMessageRow,
  TeamSelectionQuote,
  type TeamReply,
} from "./TeamMessageRow";
import {
  loadTeamScroll,
  saveTeamScroll,
  type TeamHistory,
  type TeamNicknames,
  type TeamStreamingDelta,
} from "./teamViewHelpers";
import type { TeamOutbox } from "./useTeamOutbox";

export interface GenerationControl {
  active: boolean;
  pending: boolean;
  stop: () => void;
}

const emptyMessages: readonly TeamMessage[] = [];

export function TeamTimeline({
  teamKey,
  channel,
  unread,
  obscured,
  history,
  deltas,
  outbox,
  name,
  aliases,
  readOnly,
  onReply,
  generation,
  onPage,
  onMissing,
  jump,
  onJumped,
  refresh,
  onRead,
  teamMode,
  onOpenArtifactSnapshot,
}: {
  teamKey: string;
  unread: number;
  obscured: boolean;
  channel: TeamChannel;
  history: TeamHistory | undefined;
  deltas: readonly TeamStreamingDelta[];
  outbox: TeamOutbox;
  name: string;
  aliases: TeamNicknames;
  readOnly: boolean;
  onReply: TeamReply;
  generation: GenerationControl;
  onPage: (page: TeamMessagesResponse & { offlineCached?: boolean }, beforeSeq?: number) => void;
  onMissing: (id: string) => void;
  jump: TeamMessage | null;
  onJumped: () => void;
  refresh: number;
  onRead: () => void;
  teamMode?: "host" | "member" | undefined;
  onOpenArtifactSnapshot?: ((artifact: TeamArtifactSummary) => void) | undefined;
}) {
  const messageListRef = useRef<HTMLDivElement>(null);
  const [initial] = useState(() => loadTeamScroll(teamKey, channel.id));
  const position = useRef(initial);
  const restored = useRef(false);
  const anchor = useRef<{ node: HTMLElement; top: number } | null>(null);
  const [pinned, setPinned] = useState(initial.pinned);
  const [loading, setLoading] = useState(true);
  const [older, setOlder] = useState(false);
  const [error, setError] = useState("");
  const [highlighted, setHighlighted] = useState<string | null>(null);
  const activeMessages = history?.messages ?? emptyMessages;
  const showSkeleton = useDelayedBusy(loading && !activeMessages.length);
  const lastLocalId = outbox.entries.at(-1)?.id;
  const previousLocalId = useRef(lastLocalId);
  const fetchPage = useEffectEvent(async (signal: AbortSignal, beforeSeq?: number) => {
    const setBusy = beforeSeq === undefined ? setLoading : setOlder;
    setError("");
    setBusy(true);
    try {
      const page = await fetchTeamChannelMessages(channel.id, { limit: 100, beforeSeq }, signal);
      if (signal.aborted) return;
      if (beforeSeq !== undefined) {
        const node = messageListRef.current?.querySelector<HTMLElement>("[data-team-message-id]");
        if (node) anchor.current = { node, top: node.getBoundingClientRect().top };
      }
      onPage(page, beforeSeq);
    } catch (cause) {
      if (!signal.aborted) {
        if (isTeamApiError(cause) && cause.status === 404) onMissing(channel.id);
        else setError(getTeamErrorMessage(cause, "无法加载消息，请重试。"));
        if (jump) onJumped();
      }
    } finally {
      if (!signal.aborted) setBusy(false);
    }
  });

  const [request, setRequest] = useState<{ beforeSeq?: number }>({});
  useEffect(() => {
    const controller = new AbortController();
    void fetchPage(controller.signal);
    return () => controller.abort();
  }, [refresh]);
  useEffect(() => {
    if (request.beforeSeq === undefined) return;
    const controller = new AbortController();
    void fetchPage(controller.signal, request.beforeSeq);
    return () => controller.abort();
  }, [request]);

  const remember = useEffectEvent(() => {
    if (restored.current) saveTeamScroll(teamKey, channel.id, position.current);
  });
  useLayoutEffect(() => () => remember(), []);
  useEffect(() => {
    window.addEventListener("pagehide", remember);
    return () => window.removeEventListener("pagehide", remember);
  }, []);

  function trackScroll(list: HTMLDivElement) {
    const bottom = list.scrollHeight - list.scrollTop - list.clientHeight < 32;
    position.current = { top: list.scrollTop, pinned: bottom };
    setPinned(bottom);
  }

  const read = useEffectEvent(onRead);
  useEffect(() => {
    if (!pinned || !history || loading || jump || obscured) return;
    function readWhenVisible() {
      if (!document.hidden) read();
    }
    readWhenVisible();
    document.addEventListener("visibilitychange", readWhenVisible);
    return () => document.removeEventListener("visibilitychange", readWhenVisible);
  }, [pinned, loading, history, channel.lastMessageSeq, channel.messageCount, jump, obscured]);

  useLayoutEffect(() => {
    const list = messageListRef.current;
    if (!list || (!history && loading)) return;
    const saved = position.current;
    if (!restored.current) {
      restored.current = true;
      list.scrollTop = saved.pinned ? list.scrollHeight : saved.top;
    } else if (anchor.current) {
      const { node, top } = anchor.current;
      list.scrollTop += node.getBoundingClientRect().top - top;
      anchor.current = null;
    } else if (saved.pinned || (lastLocalId && lastLocalId !== previousLocalId.current)) {
      list.scrollTop = list.scrollHeight;
    }
    previousLocalId.current = lastLocalId;
    trackScroll(list);
    notifyScrollProviderUpdated(list);
  }, [activeMessages, history, loading, lastLocalId, deltas, generation.active]);

  const completeJump = useEffectEvent(onJumped);
  useEffect(() => {
    if (!jump || loading || older || !history) return;
    const target = messageListRef.current?.querySelector<HTMLElement>(
      `[data-team-message-id="${CSS.escape(jump.id)}"]`,
    );
    if (target) {
      target.scrollIntoView({ block: "center" });
      setHighlighted(jump.id);
    } else if (history.hasMore && history.oldestSeq && jump.seq < history.oldestSeq) {
      setRequest({ beforeSeq: history.oldestSeq });
      return;
    } else {
      setError("找不到这条消息，请刷新频道。");
    }
    completeJump();
  }, [history, jump, older, loading]);
  useEffect(() => {
    if (!highlighted) return;
    const timer = window.setTimeout(() => setHighlighted(null), 2600);
    return () => window.clearTimeout(timer);
  }, [highlighted]);

  useEffect(() => {
    const scroller = messageListRef.current;
    if (!scroller) return;
    return registerScrollProvider(scroller, {
      getLandmarks: (): readonly ScrollLandmarkItem[] => {
        if (activeMessages.length < 3) return [];
        const scrollerRect = scroller.getBoundingClientRect();
        const baseTop = scroller.scrollTop - scrollerRect.top;
        const totalHeight = Math.max(1, scroller.scrollHeight);
        const items: ScrollLandmarkItem[] = [];
        const byId = new Map<string, TeamMessage>();
        for (const msg of activeMessages) byId.set(msg.id, msg);
        const nodes = scroller.querySelectorAll<HTMLElement>("[data-team-message-id]");
        for (let i = 0; i < nodes.length; i += 1) {
          const node = nodes[i]!;
          const id = node.dataset.teamMessageId;
          if (!id) continue;
          const msg = byId.get(id);
          if (!msg || msg.role === "assistant") continue;
          const pos = Math.max(0, node.getBoundingClientRect().top + baseTop);
          const nextMsg = activeMessages[activeMessages.indexOf(msg) + 1];
          const primary = `${msg.author.name}: ${msg.text}`.replace(/\s+/g, " ").trim();
          const secondary =
            nextMsg && nextMsg.role === "assistant" ? nextMsg.text.replace(/\s+/g, " ").trim() : "";
          items.push({
            id: `team-msg-${msg.id}`,
            ratio: Math.max(0, Math.min(1, pos / totalHeight)),
            position: pos,
            primary,
            secondary,
            targetTop: Math.max(0, pos - 24),
          });
        }
        return items;
      },
    });
  }, [activeMessages]);

  return (
    <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
      <div
        ref={messageListRef}
        className="xtwork-team-scroll min-h-0 flex-1 overflow-y-auto px-3 py-2 [overflow-anchor:none] @[720px]:px-6 @[720px]:py-4"
        onScroll={(event) => trackScroll(event.currentTarget)}
        onLoadCapture={(event) => {
          if (position.current.pinned)
            event.currentTarget.scrollTop = event.currentTarget.scrollHeight;
        }}
      >
        {history?.hasMore && history.oldestSeq != null && (
          <div className="flex justify-center pb-3">
            <Button
              size="xs"
              variant="outline"
              disabled={loading || older}
              aria-busy={older}
              onClick={() => setRequest({ beforeSeq: history.oldestSeq! })}
            >
              {older ? "正在加载…" : "加载更早消息"}
            </Button>
          </div>
        )}
        {error && (
          <p role="alert" className="text-center text-sm text-destructive">
            {error}
          </p>
        )}
        {loading && !activeMessages.length && showSkeleton && (
          <div className="space-y-5 py-2">
            {[1, 2, 3].map((row) => (
              <div
                key={row}
                className="h-12 w-3/4 rounded-lg bg-muted motion-safe:animate-skeleton"
              />
            ))}
          </div>
        )}
        {!loading &&
          !error &&
          !activeMessages.length &&
          !outbox.entries.length &&
          !generation.active && (
            <div className="flex min-h-full flex-col items-center justify-center gap-3 py-4 text-center">
              <KubaiHeroIcon name="message-circle" size={34} />
              <p className="max-w-full truncate text-sm font-medium">#{channel.name} 还没有消息</p>
            </div>
          )}
        <div className="space-y-1">
          {activeMessages.map((message) => (
            <TeamMessageRow
              key={message.id}
              message={message}
              highlighted={highlighted === message.id}
              aliases={aliases}
              readOnly={readOnly}
              onReply={onReply}
              teamMode={teamMode}
              channelLinkedThreadId={channel.linkedThreadId}
              onOpenArtifactSnapshot={onOpenArtifactSnapshot}
            />
          ))}
          <OptimisticRows outbox={outbox} readOnly={readOnly} name={name} />
          {generation.active && (
            <article className="flex gap-2.5 rounded-xl bg-primary/[0.03] py-2">
              <TeamAvatar name="小瞳" isAssistant />
              <div className="min-w-0 flex-1 space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-1">
                  <span className="xtwork-shimmer-text text-xs font-medium text-muted-foreground">
                    正在思考回复
                  </span>
                  <Button
                    variant="ghost"
                    size="xs"
                    onClick={generation.stop}
                    disabled={generation.pending || readOnly}
                  >
                    <SquareIcon className="size-3" />
                    停止生成
                  </Button>
                </div>
                {deltas.map((delta) => (
                  <div key={delta.messageId} data-xtwork-team-bubble="assistant">
                    <TeamMessageMarkdown text={delta.text} />
                    <span className="xtwork-team-stream-cursor" />
                  </div>
                ))}
              </div>
            </article>
          )}
        </div>
      </div>
      {!readOnly && (
        <TeamSelectionQuote list={messageListRef} messages={activeMessages} onReply={onReply} />
      )}
      {!pinned && (
        <Button
          size="xs"
          variant="outline"
          className="absolute right-4 bottom-3 bg-background"
          data-testid="team-scroll-to-bottom"
          onClick={() => {
            const list = messageListRef.current;
            if (list) {
              list.scrollTop = list.scrollHeight;
              trackScroll(list);
            }
          }}
        >
          <ChevronDownIcon />
          {unread > 0 ? `${unread} 条新消息` : "回到底部"}
        </Button>
      )}
    </div>
  );
}
