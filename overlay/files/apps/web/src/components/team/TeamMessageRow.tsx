import {
  TEAM_MAX_QUOTE_LENGTH,
  TEAM_ORGANIZER_ID,
  type TeamMessage,
} from "@t3tools/shared/xtworkTeam";
import { CornerUpLeftIcon, XIcon } from "lucide-react";
import { memo, useEffect, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import { cn } from "~/lib/utils";
import { Button } from "../ui/button";
import { TeamAttachmentImage } from "./TeamAttachmentImage";
import type { TeamOutbox } from "./useTeamOutbox";
import { TeamAvatar, TeamCopyButton } from "./TeamControls";
import { TeamMessageMarkdown } from "./TeamMessageMarkdown";
import {
  formatTeamMessageTime,
  formatTeamMessageTimeTooltip,
  resolveTeammateDisplayName,
  type TeamNicknames,
} from "./teamViewHelpers";

export type TeamReply = (message: TeamMessage, quote?: string) => void;

export const TeamMessageRow = memo(function TeamMessageRow({
  message,
  highlighted,
  aliases,
  readOnly,
  onReply,
}: {
  message: TeamMessage;
  highlighted: boolean;
  aliases: TeamNicknames;
  readOnly: boolean;
  onReply: TeamReply;
}) {
  const { author, text, quote, role, attachments, createdAt } = message;
  const assistant = role === "assistant";
  const name = assistant
    ? author.name || "小瞳"
    : resolveTeammateDisplayName(author.memberId, author.name, aliases);
  return (
    <article
      data-team-message-id={message.id}
      className={cn(
        "group/row relative -mx-2 flex items-start gap-2.5 rounded-xl px-2 py-2.5 hover:bg-muted/35",
        assistant && "bg-primary/[0.03] hover:bg-primary/[0.05]",
        highlighted && "bg-primary/10 outline-2 outline-primary/45",
      )}
    >
      <TeamAvatar avatarHash={author.avatar} isAssistant={assistant} name={name} />
      <div className="min-w-0 flex-1 space-y-1">
        <div className="flex flex-wrap items-center gap-2">
          <span
            className="truncate text-[13px] font-semibold"
            title={name !== author.name ? `原名 ${author.name}` : undefined}
          >
            {name}
          </span>
          {assistant || author.memberId === TEAM_ORGANIZER_ID ? (
            <span className="rounded bg-muted px-1 text-[10px] font-medium text-muted-foreground">
              {assistant ? "团队 AI" : "托管者"}
            </span>
          ) : null}
          <time
            dateTime={createdAt}
            title={formatTeamMessageTimeTooltip(createdAt, message.sentAtTimeZone)}
            className="text-[11px] text-muted-foreground tabular-nums"
          >
            {formatTeamMessageTime(createdAt)}
          </time>
        </div>
        {quote && (
          <blockquote className="line-clamp-3 rounded-lg border-l-2 border-border bg-muted/45 px-3 py-1.5 text-xs whitespace-pre-wrap text-muted-foreground [overflow-wrap:anywhere]">
            {quote}
          </blockquote>
        )}
        {text && (
          <div data-xtwork-team-bubble={role} className="xtwork-cjk-prose">
            <TeamMessageMarkdown text={text} />
          </div>
        )}
        {attachments.length > 0 && (
          <div className="flex flex-wrap gap-2 pt-1">
            {attachments.map((attachment) => (
              <TeamAttachmentImage key={attachment.id} attachment={attachment} />
            ))}
          </div>
        )}
      </div>
      <div className="absolute -top-1 right-1 flex items-center gap-1 rounded-lg border border-border/70 bg-background p-0.5 opacity-0 transition-opacity group-focus-within/row:opacity-100 group-hover/row:opacity-100 pointer-coarse:opacity-100 motion-reduce:transition-none">
        {text && <TeamCopyButton value={text} label="复制消息" />}
        {!readOnly && (
          <Button onClick={() => onReply(message)} size="xs" variant="ghost">
            <CornerUpLeftIcon className="size-3" />
            引用回复
          </Button>
        )}
      </div>
    </article>
  );
});

export function TeamSelectionQuote({
  list,
  messages,
  onReply,
}: {
  list: RefObject<HTMLDivElement | null>;
  messages: readonly TeamMessage[];
  onReply: TeamReply;
}) {
  const [selection, setSelection] = useState<{
    left: number;
    top: number;
    id: string;
    quote: string;
  } | null>(null);
  useEffect(() => {
    function hide() {
      setSelection(null);
    }
    function escape(event: KeyboardEvent) {
      if (event.key === "Escape") hide();
    }
    function update() {
      const current = window.getSelection();
      if (!current?.rangeCount || current.isCollapsed) return hide();
      const range = current.getRangeAt(0);
      const node = range.commonAncestorContainer;
      const body = (node instanceof Element ? node : node.parentElement)?.closest(
        "[data-xtwork-team-bubble]",
      );
      const id = body?.closest<HTMLElement>("[data-team-message-id]")?.dataset.teamMessageId;
      if (!body || !id || !list.current?.contains(body)) return hide();
      const quote = current.toString().trim();
      if (quote.length < 3 || quote.length > TEAM_MAX_QUOTE_LENGTH) return hide();
      const rect = range.getBoundingClientRect();
      setSelection({
        id,
        quote,
        left: Math.min(window.innerWidth - 108, Math.max(8, rect.left + rect.width / 2 - 48)),
        top: rect.top > 45 ? rect.top - 38 : Math.min(window.innerHeight - 40, rect.bottom + 6),
      });
    }
    document.addEventListener("selectionchange", update);
    document.addEventListener("scroll", hide, true);
    window.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("selectionchange", update);
      document.removeEventListener("scroll", hide, true);
      window.removeEventListener("keydown", escape);
    };
  }, [list]);
  if (!selection) return null;
  return createPortal(
    <Button
      className="fixed z-50"
      style={{ left: selection.left, top: selection.top }}
      size="sm"
      onMouseDown={(event) => event.preventDefault()}
      onClick={() => {
        const target = messages.find((message) => message.id === selection.id);
        window.getSelection()?.removeAllRanges();
        setSelection(null);
        if (target) onReply(target, selection.quote);
      }}
    >
      <CornerUpLeftIcon className="size-3.5" />
      引用所选
    </Button>,
    document.body,
  );
}

export function OptimisticRows({
  outbox,
  readOnly,
  name,
}: {
  outbox: TeamOutbox;
  readOnly: boolean;
  name: string;
}) {
  return outbox.entries.map(({ id, input, error }) => (
    <article data-testid={`team-optimistic-message-${id}`} key={id} className="flex gap-2.5 py-2">
      <TeamAvatar name={name} />
      <div className="min-w-0 flex-1 space-y-1">
        <div className="flex items-center gap-2 text-xs">
          <strong className="truncate">{name}</strong>
          {error ? (
            <>
              <span className="shrink-0 text-destructive">发送失败</span>
              <Button
                variant="outline"
                size="xs"
                disabled={readOnly}
                onClick={() => outbox.retry(id)}
              >
                重试
              </Button>
              <Button
                variant="ghost"
                size="icon-xs"
                aria-label="移除失败消息"
                onClick={() => outbox.dismiss(id)}
              >
                <XIcon />
              </Button>
            </>
          ) : (
            <span className="shrink-0 text-muted-foreground">发送中</span>
          )}
        </div>
        {input.quote && (
          <blockquote className="line-clamp-2 border-l-2 pl-2 text-xs text-muted-foreground">
            {input.quote}
          </blockquote>
        )}
        <div data-xtwork-team-bubble="user">
          <TeamMessageMarkdown text={input.text} />
        </div>
        <div className="flex flex-wrap gap-1">
          {input.files?.map((file, index) => (
            <img
              key={index}
              src={file.dataUrl}
              className="max-h-32 max-w-full rounded-lg"
              alt={file.filename ?? "待发送图片"}
            />
          ))}
        </div>
        {error && <p className="text-xs text-destructive">{error}</p>}
      </div>
    </article>
  ));
}
