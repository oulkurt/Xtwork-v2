import {
  DEFAULT_ARTIFACT_COLLAB_MODE,
  DEFAULT_TEAM_POLICY,
  TEAM_ORGANIZER_ID,
  isArtifactCollabSupportedType,
  type ArtifactCollabSessionInfo,
  type TeamArtifactSummary,
  type TeamMembersView,
  type TeamMessage,
  type TeamPolicy,
  type TeamStatusResponse,
  type TeamWireEvent,
} from "@t3tools/shared/xtworkTeam";
import { ARTIFACT_TYPE_META } from "@t3tools/shared/xtworkArtifacts";
import {
  AlertCircleIcon,
  CloudIcon,
  ExternalLinkIcon,
  EyeIcon,
  HashIcon,
  Loader2Icon,
  LockKeyholeIcon,
  MessageSquareIcon,
  MonitorIcon,
  PanelRightCloseIcon,
  PanelRightOpenIcon,
  PencilIcon,
  RefreshCwIcon,
  ShieldCheckIcon,
  UsersIcon,
  WifiIcon,
  XIcon,
} from "lucide-react";
import {
  useCallback,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentType,
  type RefObject,
  type SetStateAction,
} from "react";
import { cn } from "~/lib/utils";
import { isElectron } from "../../env";
import { isLegacyWebView2Chromium } from "../artifacts/ArtifactPanel";
import { ArtifactTypeIcon, openArtifactExternalUrl } from "../artifacts/XtworkArtifactCard";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";
import { useDelayedBusy } from "../xtwork/useDelayedBusy";
import {
  disableTeamHost,
  dispatchTeamStatusChanged,
  fetchTeamArtifactSnapshot,
  fetchTeamMembers,
  fetchTeamPolicy,
  fetchTeamStatus,
  getTeamErrorMessage,
  leaveTeam,
  openTeamArtifactCollabSession,
  stopTeamChannelGeneration,
  subscribeTeamEvents,
  unarchiveTeamChannel,
} from "./teamApiClient";
import { TeamChannelRail } from "./TeamChannelRail";
import { TeamComposer } from "./TeamComposer";
import { ArmedButton, TeamStatusBadge, useTeamAction } from "./TeamControls";
import {
  TeamArtifactCollabContext,
  TeamCollabModeBadge,
  type TeamReply,
} from "./TeamMessageRow";
import { TeamOnboardingView } from "./TeamOnboardingView";
import { TeamSideDrawer, type TeamArtifactTarget, type TeamDrawerMode } from "./TeamSideDrawer";
import { useTeamThreads } from "./TeamThreadPicker";
import { TeamTimeline } from "./TeamTimeline";
import {
  computeChannelUnreadCount,
  deriveTeamConnectionSummary,
  getStreamingDeltasForChannel,
  isTeamClientRevoked,
  loadTeamNicknames,
  saveTeamNicknames,
  teamStatusUpdates,
  teamStorageKey,
  type TeamStatusEpochs,
} from "./teamViewHelpers";
import { useTeamChannels } from "./useTeamChannels";
import { useTeamDrafts } from "./useTeamDrafts";
import { useTeamOutbox } from "./useTeamOutbox";
import "./teamStyles.css";

export interface XtworkTeamViewProps {
  readonly initialChannelId?: string;
  readonly initialInviteLink?: string;
}

interface ActiveCollabSessionState {
  readonly artifact: TeamArtifactSummary;
  readonly channelId: string;
  readonly loading: boolean;
  readonly session: ArtifactCollabSessionInfo | null;
  readonly error: string;
}

const COLLAB_ROLE_BADGE: Readonly<
  Record<
    ArtifactCollabSessionInfo["role"],
    {
      readonly label: string;
      readonly variant: "secondary" | "success" | "info" | "outline";
      readonly Icon: ComponentType<{ className?: string }>;
    }
  >
> = {
  owner: { label: "所有者", variant: "secondary", Icon: ShieldCheckIcon },
  editor: { label: "协同编辑", variant: "success", Icon: PencilIcon },
  commenter: { label: "评论者", variant: "info", Icon: MessageSquareIcon },
  viewer: { label: "只读", variant: "outline", Icon: EyeIcon },
};

const COLLAB_TRANSPORT_BADGE: Readonly<
  Record<
    ArtifactCollabSessionInfo["transport"],
    {
      readonly label: string;
      readonly Icon: ComponentType<{ className?: string }>;
    }
  >
> = {
  local: { label: "本机", Icon: MonitorIcon },
  lan: { label: "局域网", Icon: WifiIcon },
  relay: { label: "中继", Icon: CloudIcon },
};

function TeamArtifactCollabSnapshotFallback({
  artifactId,
  channelId,
  title,
}: {
  readonly artifactId: string;
  readonly channelId: string;
  readonly title: string;
}) {
  const [html, setHtml] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError("");
    setHtml(null);
    void fetchTeamArtifactSnapshot(artifactId, "html", {
      channelId,
      signal: controller.signal,
    })
      .then((snapshot) => {
        if (!controller.signal.aborted) setHtml(snapshot.body);
      })
      .catch((cause) => {
        if (!controller.signal.aborted) {
          setError(getTeamErrorMessage(cause, "无法读取产物只读快照。"));
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [artifactId, channelId]);

  if (error) {
    return (
      <div className="flex flex-1 items-center justify-center p-4">
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      </div>
    );
  }
  if (loading || html === null) {
    return (
      <div className="flex flex-1 items-center justify-center gap-2 p-4 text-xs text-muted-foreground">
        <Loader2Icon className="size-4 motion-safe:animate-spin" />
        <span>正在加载只读快照…</span>
      </div>
    );
  }
  return (
    <iframe
      title={`产物只读快照 ${title}`}
      sandbox=""
      srcDoc={html}
      className="min-h-0 flex-1 border-0 bg-white"
      data-team-collab-snapshot-iframe={artifactId}
    />
  );
}

function TeamArtifactCollabModal({
  state,
  onClose,
  onRetry,
  onOpenSnapshotDrawer,
}: {
  readonly state: ActiveCollabSessionState;
  readonly onClose: () => void;
  readonly onRetry: () => void;
  readonly onOpenSnapshotDrawer: () => void;
}) {
  const modalRef = useRef<HTMLDivElement>(null);
  const { artifact, channelId, loading, session, error } = state;
  const legacyWebView =
    typeof navigator !== "undefined" && isLegacyWebView2Chromium(navigator.userAgent);
  const artifactType = session?.artifactType ?? artifact.artifactType;
  const title = session?.title ?? artifact.title;
  const typeMeta = ARTIFACT_TYPE_META[artifactType];
  const roleMeta = session ? COLLAB_ROLE_BADGE[session.role] : null;
  const transportMeta = session ? COLLAB_TRANSPORT_BADGE[session.transport] : null;
  const bridgeUrl = session?.bridgeUrl ?? null;
  const isReadOnlyFallback =
    session !== null &&
    (session.pageReadOnlySandbox ||
      session.artifactType === "page" ||
      !session.collaborative ||
      !bridgeUrl);

  useLayoutEffect(() => {
    modalRef.current?.focus({ preventScroll: true });
  }, []);

  useEffect(() => {
    function handleKeyDown(event: KeyboardEvent) {
      if (event.defaultPrevented || event.isComposing) return;
      if (event.key === "Escape") {
        event.preventDefault();
        onClose();
      }
    }
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [onClose]);

  return (
    <div
      ref={modalRef}
      tabIndex={-1}
      role="dialog"
      aria-modal="true"
      aria-label={`作品协作：${title}`}
      data-testid="team-artifact-collab-modal"
      className="absolute inset-0 z-40 flex flex-col bg-background outline-none"
    >
      <header className="flex min-h-12 shrink-0 flex-wrap items-center gap-2 border-b border-border/70 bg-background px-4 py-2">
        <span className="flex size-6 shrink-0 items-center justify-center rounded-md border border-border/60 bg-muted/40 text-foreground/80">
          <ArtifactTypeIcon artifactType={artifactType} className="size-3.5" />
        </span>
        <h2 className="min-w-0 flex-1 truncate text-sm font-semibold" title={title}>
          {title}
        </h2>
        <div className="flex shrink-0 flex-wrap items-center gap-1.5">
          <Badge size="sm" variant="outline">
            {typeMeta ? typeMeta.labelZh : artifactType}
          </Badge>
          {roleMeta ? (
            <Badge
              size="sm"
              variant={roleMeta.variant}
              className="gap-1"
              data-team-collab-role={session?.role}
            >
              <roleMeta.Icon className="size-3" />
              <span>{roleMeta.label}</span>
            </Badge>
          ) : null}
          {transportMeta ? (
            <Badge
              size="sm"
              variant="outline"
              className="gap-1"
              data-team-collab-transport={session?.transport}
            >
              <transportMeta.Icon className="size-3" />
              <span>{transportMeta.label}</span>
            </Badge>
          ) : null}
          {bridgeUrl && !isReadOnlyFallback ? (
            <Button
              type="button"
              size="xs"
              variant="outline"
              onClick={() => openArtifactExternalUrl(bridgeUrl)}
            >
              <ExternalLinkIcon className="size-3" />
              <span>在浏览器打开</span>
            </Button>
          ) : null}
          <Button
            type="button"
            size="icon-xs"
            variant="ghost"
            aria-label="关闭协作窗口"
            onClick={onClose}
          >
            <XIcon />
          </Button>
        </div>
      </header>
      <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
        {loading ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-2.5 p-6 text-xs text-muted-foreground">
            <Loader2Icon className="size-5 motion-safe:animate-spin" />
            <span>正在建立实时协作会话…</span>
          </div>
        ) : error ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
            <AlertCircleIcon className="size-7 text-destructive" />
            <p role="alert" className="max-w-md text-xs text-destructive">
              {error}
            </p>
            <div className="flex flex-wrap items-center justify-center gap-2">
              <Button type="button" size="sm" variant="default" onClick={onRetry}>
                <RefreshCwIcon className="size-3.5" />
                重试
              </Button>
              <Button type="button" size="sm" variant="outline" onClick={onOpenSnapshotDrawer}>
                <EyeIcon className="size-3.5" />
                查看只读快照
              </Button>
            </div>
          </div>
        ) : session && isReadOnlyFallback ? (
          <div className="flex min-h-0 flex-1 flex-col">
            <div
              role="status"
              className="flex shrink-0 items-center gap-2 border-b border-border/60 bg-muted/40 px-4 py-2 text-xs text-muted-foreground"
            >
              <LockKeyholeIcon className="size-3.5 shrink-0" />
              <span>
                {session.pageReadOnlySandbox || session.artifactType === "page"
                  ? "交互页面在团队频道中以只读沙箱方式预览，不支持实时协同编辑。"
                  : "实时协作地址暂不可用，已切换为只读沙箱快照预览。"}
              </span>
            </div>
            <TeamArtifactCollabSnapshotFallback
              artifactId={session.artifactId}
              channelId={channelId}
              title={title}
            />
          </div>
        ) : session && bridgeUrl && legacyWebView ? (
          <div className="flex min-h-0 flex-1 flex-col">
            <div className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b border-border/60 bg-muted/30 px-4 py-3">
              <div className="min-w-0 space-y-0.5">
                <p className="text-xs font-medium text-foreground">
                  当前 Windows WebView2 内核版本较低，内嵌协同编辑器已自动降级。
                </p>
                <p className="text-[11px] text-muted-foreground">
                  点击右侧按钮可在系统浏览器中打开实时协作，下方为只读快照参考。
                </p>
              </div>
              <Button
                type="button"
                size="sm"
                variant="default"
                onClick={() => openArtifactExternalUrl(bridgeUrl)}
              >
                <ExternalLinkIcon className="size-3.5" />
                <span>在系统浏览器中打开</span>
              </Button>
            </div>
            <TeamArtifactCollabSnapshotFallback
              artifactId={session.artifactId}
              channelId={channelId}
              title={title}
            />
          </div>
        ) : session && bridgeUrl ? (
          <iframe
            src={bridgeUrl}
            title={session.title}
            className="size-full border-0 bg-background"
            data-team-collab-iframe={session.artifactId}
          />
        ) : null}
      </div>
    </div>
  );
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
  const statusEpochRef = useRef(0);
  const [loadError, setLoadError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const [rejoining, setRejoining] = useState(false);
  const [showInvites, setShowInvites] = useState(false);
  const loading = !loadError && !status;
  const skeleton = useDelayedBusy(loading && !status);

  function updateStatus(next: TeamStatusResponse) {
    statusEpochRef.current++;
    const safe =
      isTeamClientRevoked(next.client) || next.mode === "none"
        ? { ...next, policy: null, draft: null }
        : next;
    setStatus(safe);
    dispatchTeamStatusChanged(safe);
  }
  useEffect(() => {
    const controller = new AbortController();
    const epoch = ++statusEpochRef.current;
    void fetchTeamStatus(controller.signal)
      .then((next) => {
        if (!controller.signal.aborted && statusEpochRef.current === epoch) updateStatus(next);
      })
      .catch((error) => {
        if (!controller.signal.aborted && statusEpochRef.current === epoch)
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
        onConnect={async (connect) => {
          const epoch = ++statusEpochRef.current;
          const next = await connect();
          if (epoch !== statusEpochRef.current) return;
          setRejoining(false);
          setShowInvites(next.mode === "host");
          updateStatus(next);
        }}
        onCancel={
          rejoining
            ? () => {
                statusEpochRef.current++;
                setRejoining(false);
              }
            : undefined
        }
      />
    );
  }
  const teamKey = teamStorageKey(status);
  return (
    <TeamWorkspace
      key={`${teamKey}:${isTeamClientRevoked(status.client)}`}
      statusEpochRef={statusEpochRef}
      teamKey={teamKey}
      status={status}
      initialChannelId={initialChannelId}
      showInvites={showInvites}
      onRejoin={() => setRejoining(true)}
      onStatus={updateStatus}
    />
  );
}

function TeamWorkspace({
  statusEpochRef,
  teamKey,
  status,
  initialChannelId,
  showInvites,
  onRejoin,
  onStatus,
}: {
  statusEpochRef: RefObject<number>;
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
  const membersEpoch = useRef(0);
  const policyEpoch = useRef(0);
  const latestPolicy = useRef(status.policy);
  const [members, setMembers] = useState<TeamMembersView | null>(null);
  const [policy, setPolicy] = useState(status.policy ?? DEFAULT_TEAM_POLICY);
  const [aliases, setAliases] = useState(() => loadTeamNicknames(teamKey));
  const [refresh, setRefresh] = useState(0);
  const [connected, setConnected] = useState(false);
  const [selected, setSelected] = useState(initialChannelId ?? status.draft?.channelId);
  const [jump, setJump] = useState<TeamMessage | null>(null);
  const [drawer, setDrawer] = useState<TeamDrawerMode | null>(
    showInvites && host ? "members" : null,
  );
  const [artifactTarget, setArtifactTarget] = useState<TeamArtifactTarget | null>(null);
  const [collabModal, setCollabModal] = useState<ActiveCollabSessionState | null>(null);
  const collabRequestEpochRef = useRef(0);
  const collabAbortRef = useRef<AbortController | null>(null);
  const [rootWidth, setRootWidth] = useState(1200);
  const narrow = rootWidth < 960;
  const compactRail = rootWidth < 720;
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
  const drafts = useTeamDrafts(active?.id, status.draft);
  const threads = useTeamThreads(data.channels);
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
  }
  useEffect(() => {
    if (active && active.id !== selected) setSelected(active.id);
  }, [active?.id, selected]);
  useEffect(() => {
    if (initialChannelId) select(initialChannelId);
  }, [initialChannelId]);

  const outbox = useTeamOutbox(active, selfId, (message, snapshot) => {
    if (!root.current) return;
    data.addMessage(message);
    if (snapshot)
      void drafts.clear(snapshot).catch((error) => {
        toastManager.add({
          type: "error",
          title: getTeamErrorMessage(error, "消息已发送，未能清除草稿。"),
        });
      });
  });

  function updateMembers(next: SetStateAction<TeamMembersView | null>) {
    membersEpoch.current++;
    setMembers(next);
  }

  function updatePolicy(next: TeamPolicy) {
    policyEpoch.current++;
    latestPolicy.current = next;
    setPolicy(next);
  }

  function statusEpochs(): TeamStatusEpochs {
    return { policy: policyEpoch.current, draft: drafts.getEpoch() };
  }

  function syncStatus(next: TeamStatusResponse, captured?: TeamStatusEpochs) {
    if (!root.current) return;
    const updates =
      captured && teamStorageKey(next) === teamKey
        ? teamStatusUpdates(next, captured, statusEpochs())
        : next;
    if (updates.policy) updatePolicy(updates.policy);
    if (updates.draft !== undefined) drafts.receive(updates.draft, false);
    if (next.client?.state === "connected" && client?.state !== "connected")
      setRefresh((n) => n + 1);
    onStatus({ policy: latestPolicy.current, draft: drafts.latest(), ...updates });
  }

  async function refreshStatus() {
    const epoch = ++statusEpochRef.current;
    const captured = statusEpochs();
    try {
      const next = await fetchTeamStatus();
      if (!root.current || epoch !== statusEpochRef.current) return;
      syncStatus(next, captured);
      setRefresh((n) => n + 1);
    } catch (cause) {
      if (root.current && epoch === statusEpochRef.current) throw cause;
    }
  }

  async function exitTeam() {
    statusEpochRef.current++;
    const next = await (host ? disableTeamHost() : leaveTeam());
    if (root.current) onStatus(next);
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
        updateMembers(event.data);
        break;
      case "team_policy_changed":
        updatePolicy(event.data);
        break;
      case "team_draft":
        drafts.receive(event.data, true);
        break;
      case "team_message_added":
        outbox.reconcile(event.data);
        data.addMessage(event.data);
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
    return () => {
      statusEpochRef.current++;
      subscription.close();
    };
  }, [statusEpochRef]);

  useEffect(() => {
    if (summary.revoked) return;
    const controller = new AbortController();
    const { signal } = controller;
    const membersRequest = ++membersEpoch.current;
    const failed = (cause: unknown) => {
      if (!signal.aborted && !summary.readOnly)
        toastManager.add({
          type: "error",
          title: getTeamErrorMessage(cause, "无法读取团队信息，请刷新重试。"),
        });
    };
    void fetchTeamMembers(signal)
      .then((result) => {
        if (!signal.aborted && membersRequest === membersEpoch.current) setMembers(result);
      })
      .catch((cause) => {
        if (membersRequest === membersEpoch.current) failed(cause);
      });
    if (!status.policy) {
      const policyRequest = ++policyEpoch.current;
      void fetchTeamPolicy(signal)
        .then((result) => {
          if (!signal.aborted && policyRequest === policyEpoch.current) updatePolicy(result.policy);
        })
        .catch((cause) => {
          if (policyRequest === policyEpoch.current) failed(cause);
        });
    }
    return () => controller.abort();
  }, [refresh, summary.revoked, summary.readOnly]);

  useLayoutEffect(() => {
    const node = root.current!;
    const syncWidth = (width: number) => {
      if (width > 0) setRootWidth(width);
    };
    syncWidth(node.getBoundingClientRect().width);
    const observer = new ResizeObserver(([entry]) => {
      if (entry) syncWidth(entry.contentRect.width);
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

  function closeDrawer() {
    setDrawer(null);
    setArtifactTarget(null);
  }

  function openArtifactSnapshot(summary: TeamArtifactSummary, channelId: string) {
    setArtifactTarget({ artifact: summary, channelId });
    setDrawer("artifact");
  }

  const closeCollabModal = useCallback(() => {
    collabRequestEpochRef.current += 1;
    collabAbortRef.current?.abort();
    collabAbortRef.current = null;
    setCollabModal(null);
  }, []);

  const openArtifactCollab = useCallback(
    (artifact: TeamArtifactSummary, channelId: string) => {
      if (!isArtifactCollabSupportedType(artifact.artifactType)) {
        openArtifactSnapshot(artifact, channelId);
        return;
      }
      setDrawer(null);
      setArtifactTarget(null);
      collabAbortRef.current?.abort();
      const controller = new AbortController();
      collabAbortRef.current = controller;
      const epoch = ++collabRequestEpochRef.current;
      setCollabModal({
        artifact,
        channelId,
        loading: true,
        session: null,
        error: "",
      });
      void openTeamArtifactCollabSession(artifact.artifactId, {
        channelId,
        signal: controller.signal,
      })
        .then((session) => {
          if (controller.signal.aborted || collabRequestEpochRef.current !== epoch) return;
          setCollabModal({
            artifact,
            channelId,
            loading: false,
            session,
            error: "",
          });
        })
        .catch((cause) => {
          if (controller.signal.aborted || collabRequestEpochRef.current !== epoch) return;
          const message = getTeamErrorMessage(cause, "无法开启实时协作会话，请稍后重试。");
          setCollabModal({
            artifact,
            channelId,
            loading: false,
            session: null,
            error: message,
          });
        });
    },
    [],
  );

  useEffect(() => {
    return () => {
      collabAbortRef.current?.abort();
      collabAbortRef.current = null;
    };
  }, []);

  useEffect(() => {
    if (summary.revoked) {
      closeCollabModal();
    }
  }, [summary.revoked, closeCollabModal]);

  const activeCollabMode = active?.artifactCollabMode ?? DEFAULT_ARTIFACT_COLLAB_MODE;
  const activeChannelId = active?.id ?? null;
  const collabContextValue = useMemo(
    () => ({
      collabMode: activeCollabMode,
      onOpenArtifactCollab: activeChannelId
        ? (artifact: TeamArtifactSummary) => openArtifactCollab(artifact, activeChannelId)
        : undefined,
    }),
    [activeCollabMode, activeChannelId, openArtifactCollab],
  );
  const generation = {
    active: Boolean(active?.generating || deltas.length),
    pending: stopping.pending,
    stop: () =>
      void stopping.run(async () => {
        if (!active || readOnly) return;
        const epoch = data.getGenerationEpoch(active.id);
        await stopTeamChannelGeneration(active.id);
        if (data.getGenerationEpoch(active.id) === epoch) data.generating(active.id, false);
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
            <div className={cn("min-w-0 items-center gap-2", rootWidth >= 640 ? "flex" : "hidden")}>
              <TeamStatusBadge pill={summary.primary} />
              {summary.secondary && (
                <span className={cn("min-w-0", rootWidth >= 940 ? "inline-flex" : "hidden")}>
                  <TeamStatusBadge pill={summary.secondary} />
                </span>
              )}
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-1.5 [-webkit-app-region:no-drag]">
            {!connected && (
              <span
                className={cn(
                  "items-center gap-1 text-xs text-amber-700 dark:text-amber-300",
                  rootWidth >= 720 ? "inline-flex" : "hidden",
                )}
              >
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
              onClick={() => void refreshing.run(refreshStatus)}
            >
              <RefreshCwIcon
                className={cn("size-3.5", refreshing.pending && "motion-safe:animate-spin")}
              />
            </Button>
            <Button
              size="icon-sm"
              variant={drawer === "private" ? "secondary" : "ghost"}
              disabled={summary.revoked}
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
              disabled={summary.revoked}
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
                <span
                  className={cn(
                    "rounded bg-muted px-1 font-mono text-[10.5px] tabular-nums",
                    rootWidth >= 520 ? "inline-flex" : "hidden",
                  )}
                >
                  {online}/{roster.length + 1}
                </span>
              )}
            </Button>
          </div>
        </WorkspacePageHeader>
      </div>
      <div className="relative flex min-h-0 flex-1 overflow-hidden">
        <div
          className={cn(
            "flex min-h-0 min-w-0 flex-1 overflow-hidden",
            compactRail ? "flex-col" : "flex-row",
          )}
          inert={overlay || collabModal !== null}
        >
          {!summary.revoked && (
            <TeamChannelRail
              compact={compactRail}
              threads={threads}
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
          )}
          <section className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-background">
            {active && (
              <div
                className={cn(
                  "flex shrink-0 items-center gap-2 border-b border-border/60",
                  compactRail ? "h-10 px-3" : "h-12 px-6",
                )}
              >
                {active.kind === "thread" ? (
                  <MessageSquareIcon className="size-4 shrink-0 text-muted-foreground" />
                ) : (
                  <HashIcon className="size-4 shrink-0 text-muted-foreground" />
                )}
                <h2 className="truncate text-sm font-semibold">{active.name}</h2>
                <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
                  {active.messageCount} 条消息
                </span>
                {host ? (
                  <button
                    type="button"
                    className="ml-auto inline-flex shrink-0 items-center rounded-md outline-none focus-visible:outline-2 focus-visible:outline-ring"
                    title="点击调整频道作品协作权限"
                    onClick={(event) => toggleDrawer("settings", event.currentTarget)}
                  >
                    <TeamCollabModeBadge mode={activeCollabMode} />
                  </button>
                ) : (
                  <div className="ml-auto shrink-0">
                    <TeamCollabModeBadge mode={activeCollabMode} />
                  </div>
                )}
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
                <ArmedButton label="退出团队" onConfirm={exitTeam} />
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
                <TeamArtifactCollabContext.Provider value={collabContextValue}>
                  <TeamTimeline
                    key={active.id}
                    teamKey={teamKey}
                    channel={active}
                    obscured={overlay || collabModal !== null}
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
                    onPage={(page, beforeSeq) => data.page(active.id, page, beforeSeq)}
                    onMissing={data.remove}
                    refresh={refresh}
                    jump={jump}
                    onJumped={() => setJump(null)}
                    teamMode={host ? "host" : "member"}
                    onOpenArtifactSnapshot={(summary) => openArtifactSnapshot(summary, active.id)}
                  />
                </TeamArtifactCollabContext.Provider>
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
                  draft={drafts.draft}
                  liveDraftId={drafts.liveDraftId}
                  clearDraft={drafts.clear}
                  restoreDraft={drafts.restore}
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
            key={drawer === "artifact" ? `artifact:${artifactTarget?.artifact.artifactId ?? "none"}` : drawer}
            mode={drawer}
            artifactTarget={artifactTarget}
            overlay={overlay}
            teamKey={teamKey}
            status={status}
            policy={policy}
            roster={members}
            channels={data.channels}
            activeChannel={active}
            aliases={aliases}
            selfId={selfId}
            threads={threads}
            onExit={exitTeam}
            onStatus={syncStatus}
            onPolicy={updatePolicy}
            onChannelUpdated={data.upsert}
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
              updateMembers(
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
              closeDrawer();
            }}
            onClose={closeDrawer}
          />
        )}
        {collabModal && (
          <TeamArtifactCollabModal
            state={collabModal}
            onClose={closeCollabModal}
            onRetry={() => openArtifactCollab(collabModal.artifact, collabModal.channelId)}
            onOpenSnapshotDrawer={() => {
              const { artifact, channelId } = collabModal;
              closeCollabModal();
              openArtifactSnapshot(artifact, channelId);
            }}
          />
        )}
      </div>
    </div>
  );
}
