import type { TeamChannel, TeamMessage } from "@t3tools/shared/xtworkTeam";
import {
  ArchiveIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  HashIcon,
  MessageSquareIcon,
  PencilIcon,
  PlusIcon,
  RotateCcwIcon,
  SearchIcon,
  Share2Icon,
  UnlinkIcon,
  XIcon,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { cn } from "~/lib/utils";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import {
  archiveTeamChannel,
  createTeamChannel,
  getTeamErrorMessage,
  renameTeamChannel,
  searchTeamMessages,
  unarchiveTeamChannel,
  unshareTeamThread,
  type TeamSearchResult,
} from "./teamApiClient";
import { ArmedButton, TeamAvatar, useTeamAction } from "./TeamControls";
import { TeamThreadPicker, type TeamThreads } from "./TeamThreadPicker";
import { computeChannelUnreadCount, type TeamReadMarks } from "./teamViewHelpers";

function SearchResults({
  channels,
  query,
  onPick,
}: {
  channels: readonly TeamChannel[];
  query: string;
  onPick: (message: TeamMessage) => void;
}) {
  const [results, setResults] = useState<readonly TeamSearchResult[] | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    const controller = new AbortController();
    setError("");
    setResults(null);
    const timer = window.setTimeout(() => {
      void searchTeamMessages(query, controller.signal)
        .then((res) => {
          if (!controller.signal.aborted) setResults(res.results);
        })
        .catch((cause) => {
          if (!controller.signal.aborted)
            setError(getTeamErrorMessage(cause, "搜索失败，请重试。"));
        });
    }, 240);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [query]);
  if (error)
    return (
      <p className="p-2 text-xs text-destructive" role="alert">
        {error}
      </p>
    );
  const visible = results?.filter((result) =>
    channels.some((channel) => channel.id === result.channelId),
  );
  if (!visible?.length)
    return (
      <p className="p-2 text-xs text-muted-foreground">
        {results ? "没有匹配的消息" : "正在搜索…"}
      </p>
    );
  return visible.map((message) => (
    <button
      key={message.id}
      type="button"
      className="block w-full rounded-lg p-2 text-left text-xs hover:bg-accent focus-visible:outline-ring"
      onClick={() => onPick(message)}
    >
      <span className="block truncate font-medium">
        #{message.channelName} · {message.author.name}
      </span>
      <span className="mt-1 line-clamp-2 break-all text-muted-foreground">{message.text}</span>
    </button>
  ));
}

function ChannelEditor({
  channel,
  onSave,
  onCancel,
}: {
  channel?: TeamChannel;
  onSave: (channel: TeamChannel) => void;
  onCancel: () => void;
}) {
  const [name, setName] = useState(channel?.name ?? "");
  const { run, pending } = useTeamAction();
  return (
    <form
      className="flex min-w-0 items-center gap-1 py-1"
      onSubmit={(event) => {
        event.preventDefault();
        void run(async () => {
          const result = channel
            ? await renameTeamChannel(channel.id, name.trim())
            : await createTeamChannel({ name: name.trim() });
          onSave(result.channel);
        });
      }}
    >
      <Input
        size="compact"
        autoFocus
        maxLength={64}
        value={name}
        placeholder="频道名称，如 release"
        aria-label="频道名称"
        onChange={(event) => setName(event.target.value)}
      />
      <Button
        type="submit"
        aria-label={channel ? "保存频道名称" : "创建频道"}
        size="icon-xs"
        disabled={pending || !name.trim() || name.trim() === channel?.name}
      >
        <CheckIcon />
      </Button>
      <Button type="button" aria-label="取消编辑" size="icon-xs" variant="ghost" onClick={onCancel}>
        <XIcon />
      </Button>
    </form>
  );
}

export function TeamChannelRail({
  compact = false,
  channels,
  active,
  marks,
  threads,
  host,
  name,
  avatar,
  onSelect,
  onChannel,
  onUnshare,
  onProfile,
}: {
  compact?: boolean;
  channels: readonly TeamChannel[];
  active: TeamChannel | undefined;
  marks: TeamReadMarks;
  threads: TeamThreads;
  host: boolean;
  name: string;
  avatar: string | null;
  onSelect: (id: string, message?: TeamMessage) => void;
  onChannel: (channel: TeamChannel) => void;
  onUnshare: (id: string) => void;
  onProfile: (trigger: HTMLElement) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const [archivedOpen, setArchivedOpen] = useState(Boolean(active?.archivedAt));
  const [editing, setEditing] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const toggle = useRef<HTMLButtonElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const trigger = useRef<HTMLElement | null>(null);
  const nav = useRef<HTMLElement>(null);
  const { pending, run } = useTeamAction();
  const live = channels.filter((item) => !item.archivedAt);
  const archived = channels.filter((item) => item.archivedAt);
  useEffect(() => {
    if (active?.archivedAt) setArchivedOpen(true);
  }, [active?.id, active?.archivedAt]);

  useEffect(() => {
    if (expanded && !editing) search.current?.focus();
  }, [expanded]);

  function closeEditor() {
    setEditing(null);
    requestAnimationFrame(() => trigger.current?.focus({ preventScroll: true }));
  }
  function closePanel() {
    setExpanded(false);
    setEditing(null);
    setQuery("");
    if (expanded) toggle.current?.focus({ preventScroll: true });
  }
  function edit(key: string, button: HTMLElement) {
    trigger.current = button;
    setEditing((value) => (value === key ? null : key));
  }
  function select(id: string, message?: TeamMessage) {
    closePanel();
    onSelect(id, message);
  }
  function created(channel: TeamChannel) {
    onChannel(channel);
    select(channel.id);
  }
  function link(channel: TeamChannel, compact: boolean) {
    const selected = active?.id === channel.id;
    const unread = selected ? 0 : computeChannelUnreadCount(channel, marks[channel.id]);
    const Icon = channel.kind === "thread" ? MessageSquareIcon : HashIcon;
    return (
      <button
        key={channel.id}
        type="button"
        aria-current={selected ? "true" : undefined}
        data-xtwork-scroll-group={`#${channel.name}`}
        title={channel.name}
        className={cn(
          "flex cursor-pointer items-center gap-1.5 rounded-lg px-2 text-left text-[13px] outline-none transition-colors focus-visible:outline-2 focus-visible:outline-ring",
          compact ? "h-7 max-w-40 shrink-0" : "h-9 min-w-0 flex-1",
          selected
            ? "font-semibold text-foreground"
            : "text-muted-foreground hover:text-foreground",
          selected && compact && "bg-accent",
        )}
        onClick={() => select(channel.id)}
      >
        <Icon className="size-3.5 shrink-0" />
        <span className="min-w-0 flex-1 truncate">{channel.name}</span>
        {channel.generating && (
          <span
            aria-label="团队小瞳回复中"
            className="size-1.5 shrink-0 rounded-full bg-primary motion-safe:animate-pulse"
          />
        )}
        {unread > 0 && (
          <span className="rounded-full bg-primary px-1.5 text-[10px] text-primary-foreground tabular-nums">
            {unread > 99 ? "99+" : unread}
          </span>
        )}
      </button>
    );
  }
  function row(channel: TeamChannel) {
    if (editing === channel.id)
      return (
        <ChannelEditor
          key={channel.id}
          channel={channel}
          onCancel={closeEditor}
          onSave={(saved) => {
            onChannel(saved);
            closeEditor();
          }}
        />
      );
    return (
      <div
        className={cn(
          "group/rail flex min-w-0 items-center rounded-lg pr-1 hover:bg-accent/60",
          channel.id === active?.id && "bg-accent",
        )}
        key={channel.id}
      >
        {link(channel, false)}
        {host && (
          <div className="flex shrink-0 items-center text-muted-foreground opacity-65 group-focus-within/rail:opacity-100 group-hover/rail:opacity-100">
            {channel.archivedAt ? (
              <Button
                size="icon-xs"
                variant="ghost"
                aria-label={`恢复频道 ${channel.name}`}
                title="恢复频道"
                disabled={pending}
                onClick={() =>
                  void run(async () => onChannel((await unarchiveTeamChannel(channel.id)).channel))
                }
              >
                <RotateCcwIcon />
              </Button>
            ) : channel.kind === "thread" ? (
              <ArmedButton
                label="取消共享"
                icon={<UnlinkIcon />}
                onConfirm={async () => {
                  if ((await unshareTeamThread(channel.id)).unshared) onUnshare(channel.id);
                }}
              />
            ) : (
              <>
                <Button
                  aria-label={`重命名 ${channel.name}`}
                  title="重命名"
                  size="icon-xs"
                  variant="ghost"
                  onClick={(event) => edit(channel.id, event.currentTarget)}
                >
                  <PencilIcon />
                </Button>
                <Button
                  aria-label={`归档 ${channel.name}`}
                  title="归档"
                  size="icon-xs"
                  variant="ghost"
                  disabled={pending}
                  onClick={() =>
                    void run(async () => onChannel((await archiveTeamChannel(channel.id)).channel))
                  }
                >
                  <ArchiveIcon />
                </Button>
              </>
            )}
          </div>
        )}
      </div>
    );
  }
  const add = (
    <Button
      aria-label="新建频道"
      title="新建频道"
      variant="ghost"
      size="icon-xs"
      onClick={(event) => {
        if (!nav.current?.offsetWidth) setExpanded(true);
        edit("new", event.currentTarget);
      }}
    >
      <PlusIcon />
    </Button>
  );

  return (
    <>
      {compact && (
        <div className="flex shrink-0 items-center gap-1.5 border-b border-border/60 bg-muted/20 px-3 py-1.5">
          <Button
            ref={toggle}
            size="icon-xs"
            variant="ghost"
            aria-label={expanded ? "收起频道与搜索" : "展开频道与搜索"}
            aria-expanded={expanded}
            onClick={() => (expanded ? closePanel() : setExpanded(true))}
          >
            {expanded ? <XIcon /> : <SearchIcon />}
          </Button>
          {expanded ? (
            <span className="text-xs font-medium">频道与消息搜索</span>
          ) : (
            <>
              <div
                aria-label="快速切换频道"
                className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto py-0.5"
              >
                {live.map((channel) => link(channel, true))}
              </div>
              {host && add}
            </>
          )}
        </div>
      )}
      <aside
        ref={nav}
        aria-label="团队频道"
        className={cn(
          "min-h-0 shrink-0 flex-col overflow-hidden border-border/60 bg-muted/15",
          compact
            ? cn("max-h-[48%] border-b", expanded ? "flex" : "hidden")
            : "flex w-60 border-r",
        )}
        onKeyDown={(event) => {
          if (event.key !== "Escape" || event.nativeEvent.isComposing || event.defaultPrevented)
            return;
          if (query) setQuery("");
          else if (editing) closeEditor();
          else if (expanded) closePanel();
          else return;
          event.preventDefault();
          event.stopPropagation();
        }}
      >
        <div className="xtwork-team-scroll min-h-0 flex-1 overflow-y-auto p-2.5">
          <div className="relative mb-3">
            <Input
              ref={search}
              type="search"
              size="sm"
              value={query}
              onChange={(event) => {
                setEditing(null);
                setQuery(event.currentTarget.value);
              }}
              placeholder="搜索频道消息..."
              className="[&_input]:pr-7"
            />
            {query && (
              <Button
                size="icon-xs"
                variant="ghost"
                aria-label="清除搜索"
                className="absolute top-0.5 right-0.5"
                onClick={() => setQuery("")}
              >
                <XIcon />
              </Button>
            )}
          </div>
          {query.trim() ? (
            <SearchResults
              channels={channels}
              query={query.trim()}
              onPick={(message) => select(message.channelId, message)}
            />
          ) : (
            <div className="space-y-4">
              <section>
                <div className="flex items-center justify-between px-1.5 text-xs font-medium text-muted-foreground">
                  频道{host && add}
                </div>
                {editing === "new" && <ChannelEditor onCancel={closeEditor} onSave={created} />}
                {live.filter((channel) => channel.kind === "channel").map(row)}
              </section>
              <section>
                <div className="flex items-center justify-between px-1.5 text-xs font-medium text-muted-foreground">
                  共享对话
                  {host && (
                    <Button
                      size="icon-xs"
                      variant="ghost"
                      aria-label="共享对话"
                      title="共享对话"
                      aria-expanded={editing === "share"}
                      onClick={(event) => edit("share", event.currentTarget)}
                    >
                      {editing === "share" ? <XIcon /> : <Share2Icon />}
                    </Button>
                  )}
                </div>
                {editing === "share" && (
                  <div className="rounded-lg bg-muted/50 p-2">
                    <TeamThreadPicker source={threads} onShare={created} />
                  </div>
                )}
                {live.filter((channel) => channel.kind === "thread").map(row)}
              </section>
              {archived.length > 0 && (
                <section>
                  <Button
                    className="w-full justify-start text-muted-foreground"
                    variant="ghost"
                    size="xs"
                    aria-expanded={archivedOpen}
                    onClick={() => setArchivedOpen(!archivedOpen)}
                  >
                    {archivedOpen ? <ChevronDownIcon /> : <ChevronRightIcon />}已归档{" "}
                    <span className="tabular-nums">{archived.length}</span>
                  </Button>
                  {archivedOpen && archived.map(row)}
                </section>
              )}
            </div>
          )}
        </div>
        <button
          type="button"
          className="flex shrink-0 items-center gap-2 border-t border-border/60 px-4 py-3 text-left text-xs hover:bg-accent/60 focus-visible:outline-ring"
          onClick={(event) => onProfile(event.currentTarget)}
        >
          <TeamAvatar name={name} avatarHash={avatar} size="sm" />
          <span className="truncate font-medium">{name}</span>
          <span className="ml-auto shrink-0 text-muted-foreground">
            {host ? "托管者" : "团队成员"}
          </span>
        </button>
      </aside>
    </>
  );
}
