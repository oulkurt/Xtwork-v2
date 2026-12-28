import {
  TEAM_MAX_IMAGES_PER_POST,
  TEAM_MAX_MESSAGE_LENGTH,
  TEAM_MAX_QUOTE_LENGTH,
  matchesTeamMention,
  type TeamChannel,
  type TeamDraft,
  type TeamImageUploadInput,
  type TeamMembersView,
  type TeamMessage,
  type TeamPolicy,
} from "@t3tools/shared/xtworkTeam";
import {
  ImagePlusIcon,
  Loader2Icon,
  SendHorizontalIcon,
  SparklesIcon,
  SquareIcon,
  XIcon,
} from "lucide-react";
import {
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type Ref,
} from "react";
import { cn } from "~/lib/utils";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Textarea } from "../ui/textarea";
import { toastManager } from "../ui/toast";
import { compressTeamImageFile } from "./teamApiClient";
import { useTeamAction } from "./TeamControls";
import type { TeamReply } from "./TeamMessageRow";
import type { GenerationControl } from "./TeamTimeline";
import {
  applyMentionSelection,
  buildQuoteSnippet,
  detectActiveMention,
  resolveTeammateDisplayName,
  teamMentionCandidates,
  type TeamNicknames,
} from "./teamViewHelpers";
import type { TeamOutbox } from "./useTeamOutbox";

interface Editor {
  text: string;
  files: readonly TeamImageUploadInput[];
  reply: { id: string; quote: string; ask: boolean | null } | null;
  appliedDraft: string | null;
}

const emptyEditor: Editor = { text: "", files: [], reply: null, appliedDraft: null };

export function TeamComposer({
  channel,
  readOnly,
  host,
  policy,
  members,
  selfId,
  aliases,
  messages,
  replyRef,
  outbox,
  generation,
  onRestore,
  draft,
  liveDraftId,
  clearDraft,
  restoreDraft,
}: {
  channel: TeamChannel;
  readOnly: boolean;
  host: boolean;
  policy: TeamPolicy;
  members: TeamMembersView | null;
  selfId: string | null;
  aliases: TeamNicknames;
  messages: readonly TeamMessage[];
  replyRef: Ref<TeamReply>;
  outbox: TeamOutbox;
  generation: GenerationControl;
  onRestore: () => Promise<void>;
  draft: TeamDraft | null;
  liveDraftId: string | null;
  clearDraft: (draft: TeamDraft) => Promise<void>;
  restoreDraft: (draft: TeamDraft) => Promise<void>;
}) {
  const id = channel.id;
  const input = useRef<HTMLTextAreaElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const [editors, setEditors] = useState<Record<string, Editor>>({});
  const editor = editors[id] ?? emptyEditor;
  const { text, files, reply } = editor;
  const [askTeamAi, setAskTeamAi] = useState(false);
  const silent = policy.mode === "silent";
  const [cursor, setCursor] = useState<number | null>(null);
  const [selected, setSelected] = useState(0);
  const mention = cursor === null || readOnly ? null : detectActiveMention(text, cursor);
  const candidates = mention
    ? teamMentionCandidates(mention.query, policy, members, selfId, aliases)
    : [];
  const index = Math.min(selected, candidates.length - 1);
  const activeOption = useRef<HTMLButtonElement>(null);
  const caret = useRef<number | null>(null);
  const upload = useTeamAction();
  const discard = useTeamAction();
  const restore = useTeamAction();
  const undoToast = useRef<string | null>(null);
  const targetId = reply?.id;
  const target = targetId ? messages.find((message) => message.id === targetId) : null;
  const defaultAsk = target ? target.role === "assistant" : askTeamAi;
  const ask = !silent && (reply?.ask ?? defaultAsk);
  const activeDraft = draft && draft.createdAt === editor.appliedDraft ? draft : null;

  function update(changes: Partial<Editor>) {
    setEditors((current) => ({
      ...current,
      [id]: { ...(current[id] ?? emptyEditor), ...changes },
    }));
  }

  useEffect(() => {
    setCursor(null);
    setSelected(0);
  }, [id]);

  useEffect(
    () => () => {
      if (undoToast.current) toastManager.close(undoToast.current);
    },
    [],
  );

  useEffect(() => {
    if (!draft || editor.appliedDraft === draft.createdAt) return;
    const referenced = messages.find((message) => message.id === draft.replyToId);
    update({
      text: !text.trim() || text === draft.text ? draft.text : `${text}\n${draft.text}`,
      appliedDraft: draft.createdAt,
      reply: draft.replyToId
        ? {
            id: draft.replyToId,
            quote: referenced ? buildQuoteSnippet(referenced.text) : "",
            ask: null,
          }
        : null,
    });
    setCursor(null);
  }, [draft, editor.appliedDraft, messages, text]);

  useImperativeHandle(replyRef, () => (message, quote) => {
    update({
      reply: {
        id: message.id,
        quote: (quote ?? buildQuoteSnippet(message.text || "[图片]")).slice(
          0,
          TEAM_MAX_QUOTE_LENGTH,
        ),
        ask: message.role === "assistant",
      },
    });
    setCursor(null);
    input.current?.focus();
  });

  useLayoutEffect(() => {
    if (caret.current !== null && input.current) {
      input.current.setSelectionRange(caret.current, caret.current);
      caret.current = null;
    }
    activeOption.current?.scrollIntoView({ block: "nearest" });
  }, [index, text]);

  function insertMention(name: string) {
    if (!mention) return;
    const next = applyMentionSelection(text, mention, name);
    update({ text: next.text });
    caret.current = next.cursor;
    setCursor(null);
    input.current?.focus();
  }

  const canSend =
    !readOnly &&
    !upload.pending &&
    text.length <= TEAM_MAX_MESSAGE_LENGTH &&
    Boolean(text.trim() || files.length);
  function send() {
    if (!canSend) return;
    outbox.send(
      {
        text: text.trim(),
        ...(files.length ? { files } : {}),
        ...(reply
          ? { replyToId: reply.id, quote: reply.quote || buildQuoteSnippet(target?.text ?? "") }
          : {}),
        askTeamAi: ask || matchesTeamMention(text),
      },
      activeDraft,
    );
    update({ ...emptyEditor, appliedDraft: editor.appliedDraft });
    setCursor(null);
    input.current?.focus();
  }

  function syncCursor(node: HTMLTextAreaElement) {
    setCursor(node.selectionStart === node.selectionEnd ? node.selectionStart : null);
    setSelected(0);
  }

  function keyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (
      candidates.length &&
      ["ArrowUp", "ArrowDown", "Enter", "Tab", "Escape"].includes(event.key)
    ) {
      event.preventDefault();
      event.stopPropagation();
      if (event.key === "Escape") setCursor(null);
      else if (event.key === "Tab" || event.key === "Enter") insertMention(candidates[index]!.name);
      else
        setSelected(
          (index + (event.key === "ArrowDown" ? 1 : -1) + candidates.length) % candidates.length,
        );
    } else if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      send();
    } else if (event.key === "Escape" && reply) {
      event.preventDefault();
      event.stopPropagation();
      update({ reply: null });
    }
  }

  function appendImages(images: File[]) {
    if (readOnly || !images.length) return;
    const space = TEAM_MAX_IMAGES_PER_POST - files.length;
    if (images.length > space)
      toastManager.add({
        type: "info",
        title: `每条消息最多添加 ${TEAM_MAX_IMAGES_PER_POST} 张图片`,
      });
    void upload.run(async () => {
      const added = await Promise.all(images.slice(0, space).map(compressTeamImageFile));
      setEditors((current) => {
        const previous = current[id] ?? emptyEditor;
        return { ...current, [id]: { ...previous, files: [...previous.files, ...added] } };
      });
    });
  }

  function discardDraft(snapshot: TeamDraft) {
    void discard.run(async () => {
      await clearDraft(snapshot);
      setEditors((current) => {
        const previous = current[id];
        if (!previous || previous.text !== text || previous.appliedDraft !== snapshot.createdAt)
          return current;
        return { ...current, [id]: { ...previous, text: "", reply: null, appliedDraft: null } };
      });
      if (undoToast.current) toastManager.close(undoToast.current);
      const toastId = toastManager.add({
        type: "info",
        title: "已放弃 AI 回复草稿",
        actionProps: {
          children: "撤销",
          onClick: () => {
            if (undoToast.current !== toastId) return;
            undoToast.current = null;
            toastManager.close(toastId);
            void discard.run(() =>
              restoreDraft({
                ...snapshot,
                text: text || snapshot.text,
                replyToId: reply?.id ?? null,
              }),
            );
          },
        },
      });
      undoToast.current = toastId;
    });
  }

  if (channel.archivedAt) {
    return (
      <div className="flex shrink-0 flex-wrap items-center justify-center gap-2 border-t bg-muted/30 p-3 text-sm text-muted-foreground">
        <span>此频道已归档，仅可查看历史消息</span>
        {host && (
          <Button
            size="sm"
            variant="outline"
            disabled={restore.pending || readOnly}
            onClick={() => void restore.run(onRestore)}
          >
            恢复频道
          </Button>
        )}
      </div>
    );
  }

  return (
    <div className="relative flex max-h-[65%] min-h-0 shrink-0 flex-col border-t border-border/60 bg-background">
      {candidates.length > 0 && (
        <div
          id="team-mentions"
          role="listbox"
          aria-label="提及"
          className="absolute bottom-full left-3 z-20 mb-1 max-h-[min(14rem,32vh)] w-[min(19rem,90%)] overflow-y-auto rounded-xl border bg-popover p-1 text-sm text-popover-foreground"
        >
          {candidates.map((candidate, i) => (
            <button
              key={candidate.id}
              id={`team-mention-${i}`}
              role="option"
              aria-selected={i === index}
              type="button"
              tabIndex={-1}
              ref={i === index ? activeOption : null}
              className="flex w-full items-center gap-2 rounded-lg px-2 py-2 text-left hover:bg-muted aria-selected:bg-primary/10 aria-selected:text-primary"
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => insertMention(candidate.name)}
            >
              <span className="truncate">
                @{candidate.label}
                {candidate.label !== candidate.name && ` (${candidate.name})`}
              </span>
              <span className="ml-auto shrink-0 text-xs text-muted-foreground">
                {candidate.type}
              </span>
            </button>
          ))}
        </div>
      )}
      <div className="min-h-0 space-y-2 overflow-y-auto px-3 pt-2 @[720px]:px-5">
        {outbox.notice && (
          <div
            role="status"
            className="flex items-center justify-between gap-2 text-xs text-amber-700 dark:text-amber-300"
          >
            {outbox.notice}
            <Button
              size="icon-xs"
              variant="ghost"
              aria-label="关闭提示"
              onClick={outbox.dismissNotice}
            >
              <XIcon />
            </Button>
          </div>
        )}
        {activeDraft && (
          <div
            key={liveDraftId ?? "draft-banner"}
            className={cn(
              "flex flex-wrap items-center gap-1 rounded-lg bg-primary/5 px-2 py-1 text-xs text-primary",
              liveDraftId && "xtwork-ai-reveal",
            )}
          >
            <SparklesIcon className="size-3.5" />
            小瞳已起草回复
            <Button
              className="ml-auto"
              size="xs"
              variant="ghost"
              disabled={discard.pending || readOnly}
              onClick={() => discardDraft(activeDraft)}
            >
              放弃草稿
            </Button>
          </div>
        )}
        {reply && (
          <div className="flex items-center gap-2 rounded-lg border-l-2 border-primary/60 bg-muted/50 px-2 py-1 text-xs">
            <span className="min-w-0 flex-1 truncate">
              <strong className="mr-2">
                {target
                  ? resolveTeammateDisplayName(target.author.memberId, target.author.name, aliases)
                  : "引用回复"}
              </strong>
              <span>{reply.quote || target?.text}</span>
            </span>
            <Button
              size="icon-xs"
              variant="ghost"
              aria-label="取消引用"
              onClick={() => {
                update({ reply: null });
                input.current?.focus();
              }}
            >
              <XIcon />
            </Button>
          </div>
        )}
        {files.length > 0 && (
          <div className="flex gap-2 overflow-x-auto">
            {files.map((file, i) => (
              <div key={i} className="relative shrink-0 overflow-hidden rounded-lg">
                <img
                  src={file.dataUrl}
                  alt={file.filename ?? "待发送图片"}
                  className="size-14 object-cover"
                />
                <Button
                  size="icon-xs"
                  variant="secondary"
                  className="absolute top-0 right-0"
                  aria-label="移除图片"
                  onClick={() => update({ files: files.filter((_, j) => i !== j) })}
                >
                  <XIcon />
                </Button>
              </div>
            ))}
          </div>
        )}
        <Textarea
          ref={input}
          rows={2}
          disabled={readOnly}
          className="[&_textarea]:max-h-[min(12rem,24vh)]"
          placeholder={
            readOnly
              ? "当前为只读模式，恢复连接后可继续发言"
              : `发消息到 #${channel.name}（Enter 发送，Shift+Enter 换行，支持粘贴截图）`
          }
          value={text}
          onKeyDown={keyDown}
          aria-autocomplete="list"
          aria-controls={candidates.length ? "team-mentions" : undefined}
          aria-activedescendant={index >= 0 ? `team-mention-${index}` : undefined}
          onChange={(event) => {
            update({ text: event.currentTarget.value });
            setSelected(0);
            setCursor(event.currentTarget.selectionStart);
          }}
          onClick={(event) => syncCursor(event.currentTarget)}
          onKeyUp={(event) => {
            if (["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key))
              syncCursor(event.currentTarget);
          }}
          onBlur={() => setCursor(null)}
          onPaste={(event) => {
            const images = Array.from(event.clipboardData.files).filter((file) =>
              file.type.startsWith("image/"),
            );
            if (images.length) {
              event.preventDefault();
              appendImages(images);
            }
          }}
        />
      </div>
      <div className="flex shrink-0 flex-wrap items-center gap-2 px-3 py-2 @[720px]:px-5">
        <input
          type="file"
          ref={fileInput}
          accept="image/*"
          multiple
          hidden
          onChange={(event) => {
            appendImages(Array.from(event.currentTarget.files ?? []));
            event.currentTarget.value = "";
          }}
        />
        <Button
          aria-label="添加图片"
          title="添加图片"
          size="icon-sm"
          variant="ghost"
          disabled={readOnly || upload.pending || files.length >= TEAM_MAX_IMAGES_PER_POST}
          onClick={() => fileInput.current?.click()}
        >
          {upload.pending ? (
            <Loader2Icon className="motion-safe:animate-spin" />
          ) : (
            <ImagePlusIcon />
          )}
        </Button>
        {!silent && (
          <label className="flex cursor-pointer items-center gap-1.5 text-xs text-muted-foreground select-none">
            <Checkbox
              aria-label="问 @小瞳"
              checked={ask}
              disabled={readOnly}
              onCheckedChange={(checked) => {
                if (reply) update({ reply: { ...reply, ask: checked } });
                else setAskTeamAi(checked);
              }}
            />
            问 @小瞳
          </label>
        )}
        <div className="ml-auto flex items-center gap-1">
          {text.length > TEAM_MAX_MESSAGE_LENGTH * 0.85 && (
            <span
              className={cn(
                "text-xs tabular-nums",
                text.length > TEAM_MAX_MESSAGE_LENGTH && "text-destructive",
              )}
            >
              {text.length}/{TEAM_MAX_MESSAGE_LENGTH}
            </span>
          )}
          {generation.active && (
            <Button
              size="sm"
              variant="ghost"
              aria-label="停止回复"
              title="停止回复"
              disabled={readOnly || generation.pending}
              onClick={generation.stop}
            >
              <SquareIcon className="size-3" />
              <span className="hidden @[520px]:inline">停止回复</span>
            </Button>
          )}
          <Button size="sm" onClick={send} disabled={!canSend}>
            <SendHorizontalIcon className="size-3.5" />
            发送
          </Button>
        </div>
      </div>
    </div>
  );
}
