import {
  DEFAULT_TEAM_POLICY,
  TEAM_ORGANIZER_ID,
  type TeamDraft,
  type TeamMembersView,
  type TeamMessage,
  type TeamStatusResponse,
  type TeamWireEvent,
} from "@t3tools/shared/xtworkTeam";
import {
  AlertCircleIcon,
  HashIcon,
  Loader2Icon,
  LockKeyholeIcon,
  MessageSquareIcon,
  PanelRightCloseIcon,
  PanelRightOpenIcon,
  RefreshCwIcon,
  UsersIcon,
} from "lucide-react";
import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from "react";
import { cn } from "~/lib/utils";
import { isElectron } from "../../env";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";
import { useDelayedBusy } from "../xtwork/useDelayedBusy";
import {
  clearTeamDraft,
  dispatchTeamStatusChanged,
  fetchTeamMembers,
  fetchTeamPolicy,
  fetchTeamStatus,
  getTeamErrorMessage,
  leaveTeam,
  saveTeamDraft,
  stopTeamChannelGeneration,
  subscribeTeamEvents,
  unarchiveTeamChannel,
} from "./teamApiClient";
import { TeamChannelRail } from "./TeamChannelRail";
import { TeamComposer } from "./TeamComposer";
import { ArmedButton, TeamStatusBadge, useTeamAction } from "./TeamControls";
import type { TeamReply } from "./TeamMessageRow";
import { TeamOnboardingView } from "./TeamOnboardingView";
import { TeamSideDrawer, type TeamDrawerMode } from "./TeamSideDrawer";
import { TeamTimeline } from "./TeamTimeline";
import {
  computeChannelUnreadCount,
  deriveTeamConnectionSummary,
  getStreamingDeltasForChannel,
  loadTeamNicknames,
  saveTeamNicknames,
  teamStorageKey,
} from "./teamViewHelpers";
import { useTeamChannels } from "./useTeamChannels";
import { useTeamOutbox } from "./useTeamOutbox";
import "./teamStyles.css";

export interface XtworkTeamViewProps {
  readonly initialChannelId?: string;
  readonly initialInviteLink?: string;
}

function TeamLoadingHeader() {
  return (
    <WorkspacePageHeader electron={isElectron} className="border-b border-border/60 bg-background">
      <div className="flex items-center gap-2 text-sm font-medium text-foreground">
        <UsersIcon className="size-4 text-muted-foreground" />
        <span>团队</span>
      </div>
    </WorkspacePageHeader>
  );
}

function TeamLoadingSkeleton() {
  return (
    <div className="xtwork-team-root flex h-full min-h-0 flex-1 flex-col bg-background">
      <TeamLoadingHeader />
      <div className="flex min-h-0 flex-1 items-center justify-center p-6">
        <div className="w-full max-w-lg space-y-6">
          <div className="space-y-2">
            <div className="h-7 w-28 motion-safe:animate-skeleton rounded-md bg-muted" />
            <div className="h-4 w-80 motion-safe:animate-skeleton rounded-md bg-muted/70" />
          </div>
          <div className="h-64 w-full motion-safe:animate-skeleton rounded-2xl border border-border/60 bg-muted/30" />
        </div>
      </div>
    </div>
  );
}

export function XtworkTeamView({ initialChannelId, initialInviteLink }: XtworkTeamViewProps) {
  const [status, setStatus] = useState<TeamStatusResponse | null>(null);
  const [loadError, setLoadError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const [rejoining, setRejoining] = useState(false);
  const [showInvites, setShowInvites] = useState(false);
  const loading = !loadError && !status;
  const skeleton = useDelayedBusy(loading && !status);

  function updateStatus(next: TeamStatusResponse) {
    setStatus(next);
    dispatchTeamStatusChanged(next);
  }
  useEffect(() => {
    const controller = new AbortController();
    void fetchTeamStatus(controller.signal)
      .then((next) => {
        if (!controller.signal.aborted) updateStatus(next);
      })
      .catch((error) => {
        if (!controller.signal.aborted)
          setLoadError(getTeamErrorMessage(error, "无法读取团队状态。"));
      });
    return () => controller.abort();
  }, [attempt]);

  if (loading && !status) {
    return skeleton ? <TeamLoadingSkeleton /> : <TeamLoadingHeader />;
  }
  if (!status) {
    return (
      <div className="xtwork-team-root flex h-full min-h-0 flex-1 flex-col bg-background">
        <TeamLoadingHeader />
        <div className="flex flex-1 flex-col items-center justify-center gap-3 px-6 text-sm text-muted-foreground">
          <AlertCircleIcon className="size-8" />
          <p role="alert">{loadError}</p>
          <Button
            variant="outline"
            onClick={() => {
              setLoadError("");
              setAttempt((n) => n + 1);
            }}
          >
            重试
          </Button>
        </div>
      </div>
    );
  }
  if (status.mode === "none" || rejoining) {
    return (
      <TeamOnboardingView
        key={initialInviteLink}
        initialInviteLink={initialInviteLink}
        joinInitially={rejoining}
        onStatus={(next) => {
          setRejoining(false);
          setShowInvites(next.mode === "host");
          updateStatus(next);
        }}
        onCancel={rejoining ? () => setRejoining(false) : undefined}
      />
    );
  }
  const teamKey = teamStorageKey(status);
  return (
    <TeamWorkspace
      key={teamKey}
      teamKey={teamKey}
      status={status}
      initialChannelId={initialChannelId}
      showInvites={showInvites}
      onRejoin={() => setRejoining(true)}
      onStatus={updateStatus}
    />
  );
}

function draftId(draft: TeamDraft | null) {
  return draft ? `${draft.channelId}:${draft.createdAt}` : null;
}

function TeamWorkspace({
  teamKey,
  status,
  initialChannelId,
  showInvites,
  onRejoin,
  onStatus,
}: {
  teamKey: string;
  status: TeamStatusResponse;
  initialChannelId: string | undefined;
  showInvites: boolean;
  onRejoin: () => void;
  onStatus: (next: TeamStatusResponse) => void;
}) {
  const { host, client } = status;
  const summary = deriveTeamConnectionSummary(status);
  const teamName = host?.teamName || client?.teamName || "团队";
  const name = host?.hostName || client?.name || (host ? "托管者" : "成员");
  const selfId = host ? TEAM_ORGANIZER_ID : (client?.memberId ?? null);
  const [members, setMembers] = useState<TeamMembersView | null>(null);
  const [policy, setPolicy] = useState(status.policy ?? DEFAULT_TEAM_POLICY);
  const [aliases, setAliases] = useState(() => loadTeamNicknames(teamKey));
  const [refresh, setRefresh] = useState(0);
  const [connected, setConnected] = useState(false);
  const [selected, setSelected] = useState(initialChannelId ?? status.draft?.channelId);
  const [jump, setJump] = useState<TeamMessage | null>(null);
  const [drawer, setDrawer] = useState<TeamDrawerMode | null>(showInvites ? "members" : null);
  const [narrow, setNarrow] = useState(false);
  const [draft, setDraft] = useState(status.draft);
  const [liveDraftId, setLiveDraftId] = useState<string | null>(null);
  const draftRef = useRef(status.draft);
  const undoing = useRef<TeamDraft | null>(null);
  const previousDraftId = useRef(draftId(status.draft));
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLElement | null>(null);
  const reply = useRef<TeamReply>(null);
  const onReply = useCallback<TeamReply>((message, quote) => reply.current?.(message, quote), []);
  const refreshing = useTeamAction();
  const stopping = useTeamAction();
  const data = useTeamChannels(teamKey, refresh, summary.revoked);
  const active =
    data.channels.find((item) => item.id === selected) ??
    data.channels.find((item) => !item.archivedAt) ??
    data.channels[0];
  const history = active ? data.histories[active.id] : undefined;
  const deltas = active ? getStreamingDeltasForChannel(data.deltas, active.id) : [];
  const overlay = Boolean(drawer && narrow);
  const readOnly = summary.readOnly || Boolean(history?.offlineCached);
  const roster = members?.members.filter((member) => member.status === "active") ?? [];
  const online =
    roster.filter((member) => member.online).length +
    (host?.running || client?.state === "connected" ? 1 : 0);
  const isInfoOpen = drawer === "members" || drawer === "settings";

  function select(id: string, message?: TeamMessage) {
    setSelected(id);
    setJump(message ?? null);
    setLiveDraftId(null);
  }
  useEffect(() => {
    if (active && active.id !== selected) setSelected(active.id);
  }, [active?.id, selected]);
  useEffect(() => {
    if (initialChannelId) select(initialChannelId);
  }, [initialChannelId]);

  function receiveDraft(next: TeamDraft | null, live: boolean) {
    const id = draftId(next);
    if (id === draftId(draftRef.current)) return;
    const undo = undoing.current;
    const restored = next && undo && next.channelId === undo.channelId && next.text === undo.text;
    const reveal = live && next && id !== previousDraftId.current && !restored;
    draftRef.current = next;
    if (next) previousDraftId.current = id;
    setDraft(next);
    if (next && (reveal || restored)) select(next.channelId);
    setLiveDraftId(reveal ? id : null);
  }

  async function clearDraft(snapshot: TeamDraft) {
    if (draftId(draftRef.current) !== draftId(snapshot)) return;
    await clearTeamDraft(snapshot.channelId);
    if (draftId(draftRef.current) === draftId(snapshot)) receiveDraft(null, false);
  }

  async function restoreDraft(snapshot: TeamDraft) {
    undoing.current = snapshot;
    try {
      const saved = await saveTeamDraft({
        channelId: snapshot.channelId,
        text: snapshot.text,
        ...(snapshot.replyToId ? { replyToId: snapshot.replyToId } : {}),
      });
      receiveDraft(saved.draft, false);
    } finally {
      undoing.current = null;
    }
  }

  const outbox = useTeamOutbox(active?.id, (message, snapshot) => {
    data.addMessage(message, false);
    if (snapshot)
      void clearDraft(snapshot).catch((error) => {
        toastManager.add({
          type: "error",
          title: getTeamErrorMessage(error, "消息已发送，未能清除草稿。"),
        });
      });
  });

  function syncStatus(next: TeamStatusResponse) {
    if (next.policy) setPolicy(next.policy);
    receiveDraft(next.draft, false);
    if (next.client?.state === "connected" && client?.state !== "connected")
      setRefresh((n) => n + 1);
    onStatus(next);
  }

  const receive = useEffectEvent((event: TeamWireEvent) => {
    if (event.type === "team_status") {
      syncStatus(event.data);
      return;
    }
    if (summary.revoked) return;
    switch (event.type) {
      case "team_hello":
        setConnected(true);
        break;
      case "team_members_changed":
        setMembers(event.data);
        break;
      case "team_policy_changed":
        setPolicy(event.data);
        break;
      case "team_draft":
        receiveDraft(event.data, true);
        break;
      default:
        data.accept(event);
    }
  });

  useEffect(() => {
    let established = false;
    const subscription = subscribeTeamEvents({
      onEvent: (event) => receive(event),
      onConnectionChange: (next) => {
        setConnected(next);
        if (next && established) setRefresh((n) => n + 1);
        if (next) established = true;
      },
    });
    return () => subscription.close();
  }, []);

  useEffect(() => {
    if (summary.revoked) return;
    const controller = new AbortController();
    const { signal } = controller;
    const failed = (cause: unknown) => {
      if (!signal.aborted && !summary.readOnly)
        toastManager.add({
          type: "error",
          title: getTeamErrorMessage(cause, "无法读取团队信息，请刷新重试。"),
        });
    };
    void fetchTeamMembers(signal)
      .then((result) => {
        if (!signal.aborted) setMembers(result);
      })
      .catch(failed);
    if (!status.policy)
      void fetchTeamPolicy(signal)
        .then((result) => {
          if (!signal.aborted) setPolicy(result.policy);
        })
        .catch(failed);
    return () => controller.abort();
  }, [refresh, summary.revoked, summary.readOnly]);

  useLayoutEffect(() => {
    const node = root.current!;
    setNarrow(node.getBoundingClientRect().width < 960);
    const observer = new ResizeObserver(([entry]) => {
      if (entry) setNarrow(entry.contentRect.width < 960);
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  useLayoutEffect(() => {
    if (drawer === null) {
      trigger.current?.focus({ preventScroll: true });
      trigger.current = null;
    }
  }, [drawer]);

  function toggleDrawer(next: TeamDrawerMode, button: HTMLElement) {
    trigger.current = button;
    setDrawer(next === "members" ? (isInfoOpen ? null : next) : drawer === next ? null : next);
  }
  const generation = {
    active: Boolean(active?.generating || deltas.length),
    pending: stopping.pending,
    stop: () =>
      void stopping.run(async () => {
        if (!active || readOnly) return;
        const { stopped } = await stopTeamChannelGeneration(active.id);
        if (stopped) data.generating(active.id, false);
      }),
  };

  return (
    <div
      ref={root}
      className="xtwork-team-root @container flex h-full min-h-0 flex-1 flex-col overflow-hidden bg-background text-foreground"
      data-testid="xtwork-team-workspace"
    >
      <div className="shrink-0" inert={overlay}>
        <WorkspacePageHeader
          electron={isElectron}
          className="border-b border-border/60 bg-background"
        >
          <div className="flex min-w-0 flex-1 items-center gap-2.5 overflow-hidden">
            <div className="flex min-w-0 items-center gap-2">
              <UsersIcon className="size-4 shrink-0 text-muted-foreground" />
              <h1 className="truncate text-sm font-semibold">{teamName}</h1>
            </div>
            <div className="hidden min-w-0 items-center gap-2 @[640px]:flex">
              <TeamStatusBadge pill={summary.primary} />
              {summary.secondary && (
                <span className="hidden min-w-0 @[940px]:inline-flex">
                  <TeamStatusBadge pill={summary.secondary} />
                </span>
              )}
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-1.5 [-webkit-app-region:no-drag]">
            {!connected && (
              <span className="hidden items-center gap-1 text-xs text-amber-700 @[720px]:inline-flex dark:text-amber-300">
                <Loader2Icon className="size-3 motion-safe:animate-spin" />
                同步中
              </span>
            )}
            <Button
              size="icon-sm"
              variant="ghost"
              aria-label="刷新团队状态"
              disabled={refreshing.pending}
              aria-busy={refreshing.pending}
              onClick={() =>
                void refreshing.run(async () => {
                  syncStatus(await fetchTeamStatus());
                  setRefresh((n) => n + 1);
                })
              }
            >
              <RefreshCwIcon
                className={cn("size-3.5", refreshing.pending && "motion-safe:animate-spin")}
              />
            </Button>
            <Button
              size="icon-sm"
              variant={drawer === "private" ? "secondary" : "ghost"}
              aria-label="私密侧栏"
              title="私密侧栏 · 仅自己可见"
              aria-expanded={drawer === "private"}
              onClick={(event) => toggleDrawer("private", event.currentTarget)}
            >
              <LockKeyholeIcon className="size-3.5" />
            </Button>
            <Button
              className="shrink-0 whitespace-nowrap"
              size="sm"
              variant={isInfoOpen ? "secondary" : "outline"}
              aria-expanded={isInfoOpen}
              onClick={(event) => toggleDrawer("members", event.currentTarget)}
            >
              {isInfoOpen ? (
                <PanelRightCloseIcon className="size-3.5" />
              ) : (
                <PanelRightOpenIcon className="size-3.5" />
              )}
              <span>{host ? "管理与成员" : "团队信息"}</span>
              {members && (
                <span className="hidden rounded bg-muted px-1 font-mono text-[10.5px] tabular-nums @[520px]:inline-flex">
                  {online}/{roster.length + 1}
                </span>
              )}
            </Button>
          </div>
        </WorkspacePageHeader>
      </div>
      <div className="relative flex min-h-0 flex-1 overflow-hidden">
        <div
          className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden @[720px]:flex-row"
          inert={overlay}
        >
          <TeamChannelRail
            channels={data.channels}
            active={active}
            marks={data.marks}
            host={Boolean(host)}
            name={name}
            avatar={host?.hostAvatar ?? client?.avatar ?? null}
            onSelect={select}
            onChannel={data.upsert}
            onUnshare={data.remove}
            onProfile={(button) => toggleDrawer("settings", button)}
          />
          <section className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-background">
            {active && (
              <div className="flex h-10 shrink-0 items-center gap-2 border-b border-border/60 px-3 @[720px]:h-12 @[720px]:px-6">
                {active.kind === "thread" ? (
                  <MessageSquareIcon className="size-4 shrink-0 text-muted-foreground" />
                ) : (
                  <HashIcon className="size-4 shrink-0 text-muted-foreground" />
                )}
                <h2 className="truncate text-sm font-semibold">{active.name}</h2>
                <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
                  {active.messageCount} 条消息
                </span>
              </div>
            )}
            {summary.revoked ? (
              <div
                role="alert"
                className="flex shrink-0 flex-wrap items-center gap-2 bg-destructive/10 px-3 py-2 text-xs text-destructive"
              >
                <span className="mr-auto">成员资格已撤销，请向托管者索取新邀请。</span>
                <Button variant="outline" size="xs" onClick={onRejoin}>
                  重新加入
                </Button>
                <ArmedButton label="退出团队" onConfirm={async () => onStatus(await leaveTeam())} />
              </div>
            ) : host?.hostError ? (
              <div
                role="alert"
                className="shrink-0 break-words bg-destructive/10 px-3 py-2 text-xs text-destructive"
              >
                宿主启动失败，{host.hostError}
              </div>
            ) : readOnly ? (
              <div
                role="status"
                className="shrink-0 bg-amber-500/10 px-3 py-2 text-xs text-amber-800 dark:text-amber-300"
              >
                {client?.state === "connecting"
                  ? "重连中… 连接恢复后即可发言。"
                  : "宿主当前离线，正在浏览本地缓存内容（只读）。"}
              </div>
            ) : null}
            {data.error && !summary.readOnly && (
              <p role="alert" className="p-3 text-xs text-destructive">
                {data.error}
              </p>
            )}
            {active && !summary.revoked ? (
              <>
                <TeamTimeline
                  key={active.id}
                  teamKey={teamKey}
                  channel={active}
                  unread={computeChannelUnreadCount(active, data.marks[active.id])}
                  history={history}
                  deltas={deltas}
                  outbox={outbox}
                  name={name}
                  aliases={aliases}
                  readOnly={readOnly || Boolean(active.archivedAt)}
                  generation={generation}
                  onReply={onReply}
                  onRead={() => data.read(active)}
                  onPage={(page) => data.page(active.id, page)}
                  refresh={refresh}
                  jump={jump}
                  onJumped={() => setJump(null)}
                />
                <TeamComposer
                  channel={active}
                  host={Boolean(host)}
                  readOnly={readOnly}
                  policy={policy}
                  members={members}
                  selfId={selfId}
                  aliases={aliases}
                  messages={history?.messages ?? []}
                  replyRef={reply}
                  outbox={outbox}
                  generation={generation}
                  onRestore={async () =>
                    data.upsert((await unarchiveTeamChannel(active.id)).channel)
                  }
                  draft={draft?.channelId === active.id ? draft : null}
                  liveDraftId={liveDraftId}
                  clearDraft={clearDraft}
                  restoreDraft={restoreDraft}
                />
              </>
            ) : (
              !data.loading &&
              !data.error &&
              !summary.revoked && (
                <p className="m-auto p-4 text-center text-sm text-muted-foreground">
                  {host ? "新建频道或共享对话，开始团队讨论。" : "等待托管者创建频道。"}
                </p>
              )
            )}
          </section>
        </div>
        {drawer && (
          <TeamSideDrawer
            key={drawer}
            mode={drawer}
            overlay={overlay}
            teamKey={teamKey}
            status={status}
            policy={policy}
            roster={members}
            channels={data.channels}
            aliases={aliases}
            selfId={selfId}
            onStatus={syncStatus}
            onPolicy={setPolicy}
            onAlias={(id, alias) => {
              const next = { ...aliases };
              if (alias) next[id] = alias;
              else delete next[id];
              setAliases(next);
              if (!saveTeamNicknames(teamKey, next))
                toastManager.add({
                  type: "error",
                  title: "备注只在本次打开时有效，本机无法保存。",
                });
            }}
            onRevoke={(id) =>
              setMembers(
                (current) =>
                  current && {
                    ...current,
                    members: current.members.map((person) =>
                      person.id === id ? { ...person, online: false, status: "revoked" } : person,
                    ),
                  },
              )
            }
            onShare={(channel) => {
              data.upsert(channel);
              select(channel.id);
              setDrawer(null);
            }}
            onClose={() => setDrawer(null)}
          />
        )}
      </div>
    </div>
  );
}
