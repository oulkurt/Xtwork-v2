import {
  DEFAULT_ARTIFACT_COLLAB_MODE,
  TEAM_MAX_QUOTE_LENGTH,
  TEAM_ORGANIZER_ID,
  isArtifactCollabSupportedType,
  type ArtifactCollabMode,
  type TeamArtifactSummary,
  type TeamMessage,
} from "@t3tools/shared/xtworkTeam";
import { ARTIFACT_TYPE_META } from "@t3tools/shared/xtworkArtifacts";
import {
  CornerUpLeftIcon,
  EyeIcon,
  LockKeyholeIcon,
  MessageSquareIcon,
  PencilIcon,
  XIcon,
} from "lucide-react";
import {
  createContext,
  memo,
  useContext,
  useEffect,
  useState,
  type ComponentType,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";
import { cn } from "~/lib/utils";
import { ArtifactTypeIcon } from "../artifacts/XtworkArtifactCard";
import { Badge } from "../ui/badge";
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

export interface TeamArtifactCollabContextValue {
  readonly collabMode?: ArtifactCollabMode | undefined;
  readonly onOpenArtifactCollab?: ((artifact: TeamArtifactSummary) => void) | undefined;
}

export const TeamArtifactCollabContext = createContext<TeamArtifactCollabContextValue>({});

interface CollabModeMeta {
  readonly label: string;
  readonly actionLabel: string;
  readonly description: string;
  readonly variant: "outline" | "info" | "success";
  readonly Icon: ComponentType<{ className?: string }>;
}

const COLLAB_MODE_META: Readonly<Record<ArtifactCollabMode, CollabModeMeta>> = {
  readonly: {
    label: "只读",
    actionLabel: "打开协作",
    description: "只读预览模式",
    variant: "outline",
    Icon: EyeIcon,
  },
  commenter: {
    label: "评论",
    actionLabel: "评论查看",
    description: "允许评论模式",
    variant: "info",
    Icon: MessageSquareIcon,
  },
  editor: {
    label: "协同编辑",
    actionLabel: "协同编辑",
    description: "实时协同编辑模式",
    variant: "success",
    Icon: PencilIcon,
  },
};

export function TeamCollabModeBadge({
  mode,
  className,
}: {
  readonly mode: ArtifactCollabMode;
  readonly className?: string;
}) {
  const meta = COLLAB_MODE_META[mode] ?? COLLAB_MODE_META.commenter;
  const Icon = meta.Icon;
  return (
    <Badge
      size="sm"
      variant={meta.variant}
      className={cn("shrink-0 gap-1", className)}
      title={meta.description}
      data-team-collab-mode={mode}
    >
      <Icon className="size-3" />
      <span>{meta.label}</span>
    </Badge>
  );
}

function TeamArtifactCards({
  message,
  teamMode,
  collabMode,
  onOpenArtifactSnapshot,
  onOpenArtifactCollab,
}: {
  message: TeamMessage;
  teamMode: "host" | "member" | undefined;
  collabMode: ArtifactCollabMode;
  onOpenArtifactSnapshot: ((artifact: TeamArtifactSummary) => void) | undefined;
  onOpenArtifactCollab: ((artifact: TeamArtifactSummary) => void) | undefined;
}) {
  const artifacts = message.artifacts ?? [];
  if (artifacts.length === 0) return null;
  const modeMeta = COLLAB_MODE_META[collabMode] ?? COLLAB_MODE_META.commenter;
  const ModeActionIcon = modeMeta.Icon;

  return (
    <div className="flex flex-col gap-2 pt-1.5" data-team-message-artifacts={message.id}>
      {artifacts.map((summary) => {
        const typeMeta = ARTIFACT_TYPE_META[summary.artifactType];
        const collabSupported = isArtifactCollabSupportedType(summary.artifactType);
        const actionLabel =
          teamMode === "host" && collabMode === "readonly" ? "打开协作" : modeMeta.actionLabel;
        return (
          <div
            key={summary.artifactId}
            data-artifact-card={summary.artifactId}
            className="flex min-w-0 flex-wrap items-center gap-2 rounded-lg border border-border/70 bg-muted/20 px-2.5 py-2"
          >
            <span className="flex size-6 shrink-0 items-center justify-center rounded-md border border-border/60 bg-background/80 text-foreground/80">
              <ArtifactTypeIcon artifactType={summary.artifactType} className="size-3" />
            </span>
            <span
              className="min-w-0 flex-1 truncate text-xs font-medium text-foreground"
              title={summary.title}
            >
              {summary.title}
            </span>
            <div className="flex shrink-0 flex-wrap items-center gap-1.5">
              <Badge size="sm" variant="outline">
                {typeMeta ? typeMeta.labelZh : summary.artifactType}
              </Badge>
              {collabSupported ? (
                <TeamCollabModeBadge mode={collabMode} />
              ) : (
                <Badge
                  size="sm"
                  variant="secondary"
                  className="gap-1"
                  data-team-artifact-sandbox={summary.artifactId}
                >
                  <LockKeyholeIcon className="size-3" />
                  <span>只读沙箱</span>
                </Badge>
              )}
              {collabSupported ? (
                <>
                  <Button
                    type="button"
                    size="xs"
                    variant="default"
                    data-team-artifact-collab-open={summary.artifactId}
                    onClick={() => {
                      if (onOpenArtifactCollab) {
                        onOpenArtifactCollab(summary);
                      } else {
                        onOpenArtifactSnapshot?.(summary);
                      }
                    }}
                  >
                    <ModeActionIcon className="size-3" />
                    <span>{actionLabel}</span>
                  </Button>
                  {onOpenArtifactSnapshot !== undefined ? (
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      onClick={() => onOpenArtifactSnapshot(summary)}
                    >
                      快照
                    </Button>
                  ) : null}
                </>
              ) : (
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  data-team-artifact-snapshot-open={summary.artifactId}
                  onClick={() => onOpenArtifactSnapshot?.(summary)}
                >
                  <EyeIcon className="size-3" />
                  <span>查看快照</span>
                </Button>
              )}
            </div>
          </div>
        );
      })}
    </div>
  );
}

export const TeamMessageRow = memo(function TeamMessageRow({
  message,
  highlighted,
  aliases,
  readOnly,
  onReply,
  teamMode,
  channelLinkedThreadId,
  onOpenArtifactSnapshot,
  collabMode,
  onOpenArtifactCollab,
}: {
  message: TeamMessage;
  highlighted: boolean;
  aliases: TeamNicknames;
  readOnly: boolean;
  onReply: TeamReply;
  teamMode?: "host" | "member" | undefined;
  channelLinkedThreadId?: string | null | undefined;
  onOpenArtifactSnapshot?: ((artifact: TeamArtifactSummary) => void) | undefined;
  collabMode?: ArtifactCollabMode | undefined;
  onOpenArtifactCollab?: ((artifact: TeamArtifactSummary) => void) | undefined;
}) {
  void channelLinkedThreadId;
  const collabContext = useContext(TeamArtifactCollabContext);
  const effectiveCollabMode =
    collabMode ?? collabContext.collabMode ?? DEFAULT_ARTIFACT_COLLAB_MODE;
  const effectiveOnOpenArtifactCollab =
    onOpenArtifactCollab ?? collabContext.onOpenArtifactCollab;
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
        {message.artifacts !== undefined && message.artifacts.length > 0 && (
          <TeamArtifactCards
            message={message}
            teamMode={teamMode}
            collabMode={effectiveCollabMode}
            onOpenArtifactSnapshot={onOpenArtifactSnapshot}
            onOpenArtifactCollab={effectiveOnOpenArtifactCollab}
          />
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
