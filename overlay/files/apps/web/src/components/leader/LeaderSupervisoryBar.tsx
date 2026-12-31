import { useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";
import { useNavigate } from "@tanstack/react-router";
import {
  AlertCircleIcon,
  ArchiveIcon,
  ArrowUpRightIcon,
  CheckCircle2Icon,
  ChevronDownIcon,
  ChevronUpIcon,
  ClipboardCopyIcon,
  DicesIcon,
  FileSearchIcon,
  Link2Icon,
  Loader2Icon,
  PauseIcon,
  PlayIcon,
  RotateCcwIcon,
  RotateCwIcon,
  Settings2Icon,
  ShieldAlertIcon,
  ShieldCheckIcon,
  XIcon,
} from "lucide-react";
import type { EnvironmentId } from "@t3tools/contracts";
import { useProjects, useQuietThreadShells } from "../../state/entities";
import { usePrimaryEnvironmentId } from "../../state/environments";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { toastManager } from "../ui/toast";
import { formatXtworkError } from "../xtwork/xtworkErrorMessages";
import "../xtwork/xtworkMotion.css";
import {
  DEFAULT_IM_DELEGATION_POLICY,
  emitNavigatorsChanged,
  leaderApiRequest,
  leaderRequest,
  matchNavigatorRoleTemplate,
  navigatorChannelLabel,
  normalizeImPolicy,
  useNavigatorLang,
  type ImDelegationMode,
  type ImDelegationPolicy,
  type ImProgressReportMode,
  type LeaderListItem,
  type LeaderOverview,
  type NavigatorAutonomyMode,
  type NavigatorRoleTemplate,
  type ProactivePendingTodoItem,
  type ProactiveTodoFactKind,
} from "./leaderTypes";
import {
  fetchLeaderDirectory,
  isPrimaryDesktopEnvironment,
  setPrimaryLeaderState,
  useLeaderDirectory,
} from "./leaderDirectoryStore";
import {
  extractPinnedThreadSignal,
  isConnectionStrictlyOnline,
  parseNavigatorAvatar,
  pickRandomNavigatorName,
  resolveNavigatorBoundChannels,
  type NavigatorThreadSignal,
  type NavigatorWorkSignals,
} from "./navigatorAvatarModel";
import { NavigatorBotAvatar, useNavigatorAvatarPresentation } from "./NavigatorBotAvatar";
import { NavigatorAvatarEditor } from "./NavigatorAvatarEditor";
import { LeaderAutonomyControl } from "./LeaderAutonomyControl";
import { LeaderMemoryPanel } from "./LeaderMemoryPanel";
import { LeaderTaskQueuePanel } from "./LeaderTaskQueuePanel";
import {
  NavigatorRoleTemplatePicker,
  applyNavigatorRoleTemplateSelection,
} from "./NavigatorRoleTemplatePicker";

export interface LeaderSupervisoryBarProps {
  readonly threadId: string;
  readonly environmentId: EnvironmentId;
  readonly rightPanelOpen?: boolean;
  readonly renderHeader?: (headerContent: ReactNode) => ReactNode;
  readonly fallbackHeader?: ReactNode;
  readonly onOpenThread?: (threadId: string) => void;
  readonly availableProjects?: readonly { readonly id: string; readonly title: string }[];
}

interface ConfigSnapshot {
  readonly name: string;
  readonly avatar: string;
  readonly role: string;
  readonly defaultProjectId: string | null;
  readonly awarenessKind: "all_local" | "projects" | "none";
  readonly projectIds: readonly string[];
  readonly imPolicy: ImDelegationPolicy;
}

function hasUnsavedConfigChanges(
  snapshot: ConfigSnapshot | null,
  draft: ConfigSnapshot,
): boolean {
  if (!snapshot) return false;
  if (draft.name.trim() !== snapshot.name.trim()) return true;
  if (draft.avatar !== snapshot.avatar) return true;
  if (draft.role !== snapshot.role) return true;
  if ((draft.defaultProjectId ?? null) !== (snapshot.defaultProjectId ?? null)) return true;
  const draftProjects = draft.awarenessKind === "projects" ? [...new Set(draft.projectIds)].sort() : [];
  const snapProjects = snapshot.awarenessKind === "projects" ? [...new Set(snapshot.projectIds)].sort() : [];
  if (draft.awarenessKind !== snapshot.awarenessKind) return true;
  if (
    draftProjects.length !== snapProjects.length ||
    draftProjects.some((id, idx) => snapProjects[idx] !== id)
  ) {
    return true;
  }
  const nextPolicy = normalizeImPolicy(draft.imPolicy);
  const basePolicy = normalizeImPolicy(snapshot.imPolicy);
  if (
    nextPolicy.ownerDm.delegationMode !== basePolicy.ownerDm.delegationMode ||
    nextPolicy.ownerDm.progressReportMode !== basePolicy.ownerDm.progressReportMode ||
    [...nextPolicy.ownerDm.allowedProjectIds].sort().join("\0") !==
      [...basePolicy.ownerDm.allowedProjectIds].sort().join("\0")
  ) {
    return true;
  }
  if (
    nextPolicy.group.delegationMode !== basePolicy.group.delegationMode ||
    nextPolicy.group.progressReportMode !== basePolicy.group.progressReportMode
  ) {
    return true;
  }
  return false;
}

function PausedMessageBody({
  id,
  body,
  expanded,
  isEn,
  onToggle,
}: {
  readonly id: string;
  readonly body: string;
  readonly expanded: boolean;
  readonly isEn: boolean;
  readonly onToggle: () => void;
}) {
  const textRef = useRef<HTMLParagraphElement>(null);
  const [truncated, setTruncated] = useState(false);

  useEffect(() => {
    const el = textRef.current;
    if (!el || expanded) return;
    const check = () => {
      setTruncated(body.includes("\n") || el.scrollWidth > el.clientWidth + 1);
    };
    check();
    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(check) : null;
    observer?.observe(el);
    window.addEventListener("resize", check);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", check);
    };
  }, [body, expanded]);

  return (
    <>
      <p
        ref={textRef}
        data-testid={`paused-message-body-${id}`}
        title={expanded ? undefined : body}
        className={
          expanded
            ? "whitespace-pre-wrap break-words text-muted-foreground"
            : "truncate text-muted-foreground"
        }
      >
        {body}
      </p>
      {truncated || expanded ? (
        <button
          type="button"
          data-testid={`paused-message-toggle-${id}`}
          onClick={onToggle}
          className="mt-0.5 text-[11px] text-primary hover:underline"
        >
          {expanded ? (isEn ? "Collapse" : "收起") : isEn ? "Show full message" : "展开全文"}
        </button>
      ) : null}
    </>
  );
}

const pendingNavigatorNoticeByLeaderId = new Map<string, string>();

const PROACTIVE_INTERACTIVE_FACT_KINDS: ReadonlySet<ProactiveTodoFactKind> = new Set([
  "approval",
  "user_input",
  "auth_refresh",
  "dynamic_tool_call",
  "unknown_blocker",
]);

function NavigatorHeaderAvatar({
  overview,
  totalAttention,
  pinnedThread,
}: {
  readonly overview: LeaderOverview;
  readonly totalAttention: number;
  readonly pinnedThread: NavigatorThreadSignal | null;
}) {
  const awarenessScopeKey = useMemo(
    () => JSON.stringify(overview.leader.awarenessScope),
    [overview.leader.awarenessScope],
  );
  const signals = useMemo<NavigatorWorkSignals>(
    () => ({
      leaderStatus: overview.leader.status,
      pinnedThread,
      runningCount: overview.needsYou.runningCount,
      startingCount: overview.needsYou.startingCount,
      waitingCount: overview.needsYou.waitingCount,
      failedCount: overview.needsYou.failedCount,
      pendingApprovalCount: overview.approvals.length,
      pausedPendingCount: overview.pausedPending.length,
      needsYouCount: totalAttention,
      latestCompletedKey: overview.needsYou.latestCompletedKey,
      latestCompletedAtMs: overview.needsYou.latestCompletedAtMs,
      awarenessScopeKey,
    }),
    [overview, totalAttention, pinnedThread, awarenessScopeKey],
  );
  const presentation = useNavigatorAvatarPresentation(signals);
  return (
    <span className="relative flex size-7 shrink-0 items-center justify-center">
      <NavigatorBotAvatar
        avatar={overview.leader.avatar}
        leaderId={overview.leader.id}
        state={presentation.state}
        mood={presentation.mood}
        size={26}
        testId="leader-header-avatar"
      />
    </span>
  );
}

export function LeaderSupervisoryBar({
  threadId,
  environmentId,
  rightPanelOpen = false,
  renderHeader,
  fallbackHeader,
  onOpenThread,
  availableProjects,
}: LeaderSupervisoryBarProps) {
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const isPrimaryDesktop = isPrimaryDesktopEnvironment(environmentId, primaryEnvironmentId);
  const lang = useNavigatorLang();
  const isEn = lang === "en";
  const navigate = useNavigate();
  const storeProjects = useProjects();
  const threadShells = useQuietThreadShells();
  const { primaryLeaderId } = useLeaderDirectory();
  const selectableProjects =
    availableProjects ??
    storeProjects
      .filter((project) => project.environmentId === environmentId && project.archivedAt === null && !project.isScratch)
      .map((project) => ({ id: project.id, title: project.title }));

  const [allLeaders, setAllLeaders] = useState<readonly LeaderListItem[]>([]);
  const [matchedLeaderId, setMatchedLeaderId] = useState<string | null>(null);
  const [overview, setOverview] = useState<LeaderOverview | null>(null);
  const [loadedThreadId, setLoadedThreadId] = useState<string | null>(null);
  const [loadError, setLoadError] = useState("");
  const [expanded, setExpanded] = useState(false);
  const [configOpen, setConfigOpen] = useState(false);
  const [busyActionKey, setBusyActionKey] = useState<string | null>(null);
  const [pausedNotice, setPausedNotice] = useState("");
  const [error, setError] = useState("");
  const [confirmingArchive, setConfirmingArchive] = useState(false);
  const [pendingConfigExit, setPendingConfigExit] = useState<"close" | "attention" | null>(null);
  const [showAllThreads, setShowAllThreads] = useState(false);
  const [expandedPausedIds, setExpandedPausedIds] = useState<ReadonlySet<string>>(() => new Set());
  const [diagnosticsFallback, setDiagnosticsFallback] = useState("");
  const [drawerMaxHeight, setDrawerMaxHeight] = useState<number | null>(null);

  const [draftName, setDraftName] = useState("");
  const [autoFilledName, setAutoFilledName] = useState<string | null>(null);
  const [draftAvatar, setDraftAvatar] = useState("");
  const [draftRole, setDraftRole] = useState("");
  const [draftDefaultProjectId, setDraftDefaultProjectId] = useState("");
  const [draftAwarenessKind, setDraftAwarenessKind] = useState<"all_local" | "projects" | "none">("all_local");
  const [draftProjectIds, setDraftProjectIds] = useState<readonly string[]>([]);
  const [draftImPolicy, setDraftImPolicy] = useState<ImDelegationPolicy>(DEFAULT_IM_DELEGATION_POLICY);

  const openedSnapshotRef = useRef<ConfigSnapshot | null>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const needsYouTriggerRef = useRef<HTMLButtonElement>(null);
  const manageTriggerRef = useRef<HTMLButtonElement>(null);
  const syncNowRef = useRef<(() => void) | null>(null);

  const audienceLabel = (audience: "local_only" | "owner_dm" | "group") => {
    if (isEn) {
      return audience === "local_only" ? "Local" : audience === "owner_dm" ? "DM" : "Group";
    }
    return audience === "local_only" ? "本机" : audience === "owner_dm" ? "私聊" : "群聊";
  };

  const phaseLabel = (phase: string, fallback: string) => {
    if (isEn) {
      const map: Record<string, string> = {
        waiting_for_approval: "Needs approval",
        waiting_for_input: "Needs input",
        failed: "Failed",
        running: "Running",
        starting: "Starting",
        completed: "Done",
      };
      return map[phase] ?? fallback;
    }
    const map: Record<string, string> = {
      waiting_for_approval: "等待批准",
      waiting_for_input: "等你决定",
      failed: "失败",
      running: "进行中",
      starting: "启动中",
      completed: "已完成",
    };
    return map[phase] ?? fallback;
  };

  useEffect(() => {
    setMatchedLeaderId(null);
    setOverview(null);
    setLoadedThreadId(null);
    setLoadError("");
    setExpanded(false);
    setConfigOpen(false);
    setConfirmingArchive(false);
    setPendingConfigExit(null);
    setShowAllThreads(false);
    setExpandedPausedIds(new Set());
    setDiagnosticsFallback("");
    setError("");
    setPausedNotice("");
    openedSnapshotRef.current = null;
    if (!isPrimaryDesktop) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let inFlight = false;
    let rerunRequested = false;

    const isHidden = () => typeof document !== "undefined" && document.visibilityState === "hidden";

    const scheduleNext = () => {
      if (controller.signal.aborted || isHidden()) return;
      if (timer !== undefined) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = undefined;
        void runSync();
      }, 2500);
    };

    const runSync = async () => {
      if (controller.signal.aborted) return;
      if (inFlight) {
        rerunRequested = true;
        return;
      }
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      const finishSync = () => {
        inFlight = false;
        if (!controller.signal.aborted) {
          if (rerunRequested) {
            rerunRequested = false;
            void runSync();
          } else {
            scheduleNext();
          }
        }
      };
      inFlight = true;
      try {
        const list = await fetchLeaderDirectory(controller.signal);
        if (controller.signal.aborted) {
          finishSync();
          return;
        }
        setAllLeaders(list);
        const match = list.find((item) => item.leader.pinnedThreadId === threadId);
        if (!match) {
          setMatchedLeaderId(null);
          setOverview(null);
          setLoadedThreadId(null);
          setLoadError("");
          finishSync();
          return;
        }
        setMatchedLeaderId(match.leader.id);
        const detail = await leaderRequest<LeaderOverview>(
          `leaders/${match.leader.id}/overview`,
          undefined,
          controller.signal,
        );
        if (!controller.signal.aborted) {
          setOverview(detail);
          setLoadedThreadId(threadId);
          setLoadError("");
          const pendingNotice = pendingNavigatorNoticeByLeaderId.get(detail.leader.id);
          if (pendingNotice) {
            pendingNavigatorNoticeByLeaderId.delete(detail.leader.id);
            toastManager.add({
              type: "info",
              title: pendingNotice,
            });
          }
        }
      } catch (cause) {
        if (!controller.signal.aborted) {
          setLoadError(
            formatXtworkError(cause, {
              lang,
              fallback: isEn ? "Failed to load Navigator controls." : "加载领航员控制栏失败。",
            }),
          );
        }
      }
      finishSync();
    };

    const onChanged = () => {
      void runSync();
    };
    const onVisibility = () => {
      if (isHidden()) {
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
      } else {
        void runSync();
      }
    };
    syncNowRef.current = () => {
      void runSync();
    };
    window.addEventListener("xtwork:leaders-changed", onChanged);
    document.addEventListener("visibilitychange", onVisibility);
    void runSync();
    return () => {
      syncNowRef.current = null;
      window.removeEventListener("xtwork:leaders-changed", onChanged);
      document.removeEventListener("visibilitychange", onVisibility);
      controller.abort();
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [isPrimaryDesktop, threadId, isEn]);

  useEffect(() => {
    if (!overview || configOpen) return;
    setDraftName(overview.leader.name);
    setDraftAvatar(overview.leader.avatar);
    setDraftRole(overview.leader.role);
    setDraftAwarenessKind(overview.leader.awarenessScope.kind);
    setDraftProjectIds(overview.leader.awarenessScope.projectIds);
    setDraftImPolicy(normalizeImPolicy(overview.leader.imPolicy));
  }, [overview, configOpen]);

  useEffect(() => {
    if (!isPrimaryDesktop) return;
    const onOpenConfig = (event: Event) => {
      const detail = (event as CustomEvent<{ leaderId?: string }>).detail;
      if (detail?.leaderId && overview?.leader.id && detail.leaderId !== overview.leader.id) {
        return;
      }
      if (overview) {
        const normalizedPolicy = normalizeImPolicy(overview.leader.imPolicy);
        const projectIds = [...overview.leader.awarenessScope.projectIds];
        openedSnapshotRef.current = {
          name: overview.leader.name,
          avatar: overview.leader.avatar,
          role: overview.leader.role,
          defaultProjectId: overview.leader.defaultProjectId ?? null,
          awarenessKind: overview.leader.awarenessScope.kind,
          projectIds,
          imPolicy: normalizedPolicy,
        };
        setDraftName(overview.leader.name);
        setAutoFilledName(null);
        setDraftAvatar(overview.leader.avatar);
        setDraftRole(overview.leader.role);
        setDraftDefaultProjectId(overview.leader.defaultProjectId ?? "");
        setDraftAwarenessKind(overview.leader.awarenessScope.kind);
        setDraftProjectIds(projectIds);
        setDraftImPolicy(normalizedPolicy);
      }
      setPendingConfigExit(null);
      setConfirmingArchive(false);
      setDiagnosticsFallback("");
      setExpanded(false);
      setConfigOpen(true);
    };
    window.addEventListener("xtwork:open-navigator-config", onOpenConfig);
    return () => {
      window.removeEventListener("xtwork:open-navigator-config", onOpenConfig);
    };
  }, [isPrimaryDesktop, overview]);

  const isConfigDirty = useMemo(
    () =>
      configOpen &&
      hasUnsavedConfigChanges(openedSnapshotRef.current, {
        name: draftName,
        avatar: draftAvatar,
        role: draftRole,
        defaultProjectId: draftDefaultProjectId || null,
        awarenessKind: draftAwarenessKind,
        projectIds: draftProjectIds,
        imPolicy: draftImPolicy,
      }),
    [configOpen, draftName, draftAvatar, draftRole, draftDefaultProjectId, draftAwarenessKind, draftProjectIds, draftImPolicy],
  );

  useEffect(() => {
    if (!isConfigDirty && pendingConfigExit !== null) {
      setPendingConfigExit(null);
    }
  }, [isConfigDirty, pendingConfigExit]);

  useEffect(() => {
    if (!expanded && !configOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      event.preventDefault();
      if (configOpen) {
        if (pendingConfigExit !== null) {
          setPendingConfigExit(null);
          return;
        }
        if (isConfigDirty) {
          setPendingConfigExit("close");
          panelRef.current?.scrollTo({ top: 0 });
          return;
        }
        setConfigOpen(false);
        setConfirmingArchive(false);
        setDiagnosticsFallback("");
        openedSnapshotRef.current = null;
        manageTriggerRef.current?.focus();
      } else if (expanded) {
        setExpanded(false);
        setShowAllThreads(false);
        needsYouTriggerRef.current?.focus();
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [expanded, configOpen, isConfigDirty, pendingConfigExit]);

  useEffect(() => {
    if (!expanded && !configOpen) {
      setDrawerMaxHeight(null);
      return;
    }
    const measure = () => {
      const panel = panelRef.current;
      if (!panel) return;
      const panelTop = panel.getBoundingClientRect().top;
      const column = panel.closest("[data-chat-column]") as HTMLElement | null;
      const composerTarget =
        (column?.querySelector("[data-chat-composer-stack='true']") as HTMLElement | null) ??
        (column?.querySelector("[data-chat-composer-overlay='true']") as HTMLElement | null) ??
        (document.querySelector("[data-chat-composer-stack='true']") as HTMLElement | null) ??
        (document.querySelector("[data-chat-composer-overlay='true']") as HTMLElement | null);
      const columnRect = column?.getBoundingClientRect();
      const viewportBottom = columnRect ? columnRect.bottom : window.innerHeight;
      const viewportHeight = columnRect ? columnRect.height : window.innerHeight;
      const ceiling = Math.floor(viewportHeight * 0.72);
      const composerTop = composerTarget ? composerTarget.getBoundingClientRect().top : viewportBottom - 16;
      const available = Math.floor(composerTop - panelTop - 12);
      if (available > 0) {
        setDrawerMaxHeight(Math.max(120, Math.min(ceiling, available)));
      }
    };
    measure();
    const rafId = typeof requestAnimationFrame !== "undefined" ? requestAnimationFrame(measure) : 0;
    const panel = panelRef.current;
    const column = panel?.closest("[data-chat-column]") as HTMLElement | null;
    const composerTarget =
      (column?.querySelector("[data-chat-composer-stack='true']") as HTMLElement | null) ??
      (column?.querySelector("[data-chat-composer-overlay='true']") as HTMLElement | null) ??
      (document.querySelector("[data-chat-composer-stack='true']") as HTMLElement | null) ??
      (document.querySelector("[data-chat-composer-overlay='true']") as HTMLElement | null);
    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(measure) : null;
    if (observer) {
      if (column) observer.observe(column);
      if (composerTarget) observer.observe(composerTarget);
    }
    window.addEventListener("resize", measure);
    return () => {
      if (rafId) cancelAnimationFrame(rafId);
      observer?.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, [expanded, configOpen, pausedNotice, error, confirmingArchive, diagnosticsFallback, pendingConfigExit]);

  const proactiveTodos = overview?.proactiveTodos ?? [];
  const seenProactiveKeys = new Set<string>();
  const uniqueProactiveTodos = proactiveTodos.filter((todo) => {
    if (seenProactiveKeys.has(todo.todoKey)) return false;
    seenProactiveKeys.add(todo.todoKey);
    return true;
  });
  const approvalIds = new Set((overview?.approvals ?? []).map((a) => a.id));
  const approvalThreadIds = new Set(
    (overview?.approvals ?? [])
      .map((a) => a.threadId)
      .filter((id): id is string => typeof id === "string" && id.length > 0),
  );
  const pausedIds = new Set((overview?.pausedPending ?? []).map((p) => p.id));
  const nonOverlappingProactiveTodos = uniqueProactiveTodos.filter((todo) => {
    if (todo.requestId && (approvalIds.has(todo.requestId) || pausedIds.has(todo.requestId))) {
      return false;
    }
    if (approvalIds.has(todo.todoKey) || pausedIds.has(todo.todoKey)) {
      return false;
    }
    if (!todo.requestId && todo.factKind === "approval" && approvalThreadIds.has(todo.sourceThreadId)) {
      return false;
    }
    return true;
  });
  const proactiveThreadIds = new Set<string>();
  const proactiveTaskIds = new Set<string>();
  for (const todo of nonOverlappingProactiveTodos) {
    if (todo.sourceThreadId) proactiveThreadIds.add(todo.sourceThreadId);
    if (todo.targetThreadId) proactiveThreadIds.add(todo.targetThreadId);
    if (todo.taskId) proactiveTaskIds.add(todo.taskId);
  }
  const nonApprovalNeedsYouThreads =
    overview?.needsYou.threads.filter(
      (t) =>
        t.pendingApprovalCount === 0 &&
        !proactiveThreadIds.has(t.threadId) &&
        (t.phase === "waiting_for_approval" || t.phase === "waiting_for_input" || t.phase === "failed"),
    ) ?? [];
  const needsYouThreadIds = new Set(nonApprovalNeedsYouThreads.map((t) => t.threadId));
  const nonOverlappingBlockedTasks = overview?.tasks
    ? overview.tasks.filter(
        (task) =>
          task.status === "blocked" &&
          !proactiveTaskIds.has(task.id) &&
          (!task.threadId || (!needsYouThreadIds.has(task.threadId) && !proactiveThreadIds.has(task.threadId))),
      ).length
    : Math.max(0, (overview?.taskCounts?.blockedCount ?? 0) - proactiveTaskIds.size);
  const totalAttention =
    (overview?.approvals.length ?? 0) +
    (overview?.pausedPending.length ?? 0) +
    nonApprovalNeedsYouThreads.length +
    nonOverlappingBlockedTasks +
    nonOverlappingProactiveTodos.length;

  if (
    !isPrimaryDesktop ||
    !matchedLeaderId ||
    !overview ||
    loadedThreadId !== threadId ||
    overview.leader.pinnedThreadId !== threadId
  ) {
    const loadErrorBanner =
      isPrimaryDesktop && matchedLeaderId && loadError ? (
        <div
          data-testid="leader-overview-error"
          role="alert"
          className="flex shrink-0 items-center justify-between gap-2 px-3 pb-1.5 text-xs text-destructive sm:px-5"
        >
          <span className="min-w-0 flex-1 truncate">{loadError}</span>
          <button
            type="button"
            data-testid="leader-overview-retry"
            onClick={() => syncNowRef.current?.()}
            className="inline-flex shrink-0 items-center gap-1 rounded px-2 py-0.5 font-medium hover:bg-destructive/10"
          >
            <RotateCwIcon className="size-3" aria-hidden="true" />
            {isEn ? "Retry" : "重试"}
          </button>
        </div>
      ) : null;
    return renderHeader ? (
      <>
        {renderHeader(fallbackHeader ?? null)}
        {loadErrorBanner}
      </>
    ) : (
      loadErrorBanner
    );
  }

  const leader = overview.leader;
  const isPaused = leader.status === "paused";
  const isDefaultNavigator = leader.id === "leader-default";
  const autonomyMode: NavigatorAutonomyMode = leader.autonomyMode === "observe" ? "observe" : "assist";
  const defaultLeaderName =
    allLeaders.find((item) => item.leader.id === "leader-default")?.leader.name ?? (isEn ? "Default Navigator" : "小瞳");
  const matchedShell = threadShells.find(
    (shell) => shell.id === threadId && shell.environmentId === environmentId,
  );
  const pinnedThreadSignal: NavigatorThreadSignal | null = matchedShell
    ? extractPinnedThreadSignal(matchedShell)
    : null;
  const headerBoundChannels = resolveNavigatorBoundChannels({
    connections: overview.connections,
    boundPlatforms: overview.boundPlatforms,
    bindings: overview.bindings,
    lang,
  });
  const missingBoundPlatforms = headerBoundChannels.filter(
    (ch) =>
      !overview.connections.some(
        (conn) =>
          conn.platform === ch.platform &&
          conn.lifecycleState !== "pairing" &&
          conn.lifecycleState !== "idle",
      ),
  );
  const archiveAffectedChannels = Array.from(
    new Set([
      ...overview.connections
        .filter((conn) => conn.lifecycleState !== "pairing" && conn.lifecycleState !== "idle")
        .map((conn) => navigatorChannelLabel(conn.platform, lang)),
      ...headerBoundChannels.map((ch) => ch.label),
    ]),
  );
  const otherUsedShapeIds = allLeaders
    .filter((item) => item.leader.id !== leader.id)
    .map((item) => parseNavigatorAvatar(item.leader.avatar, item.leader.id).shapeId);

  function openConfigPanel() {
    const normalizedPolicy = normalizeImPolicy(leader.imPolicy);
    const projectIds = [...leader.awarenessScope.projectIds];
    openedSnapshotRef.current = {
      name: leader.name,
      avatar: leader.avatar,
      role: leader.role,
      defaultProjectId: leader.defaultProjectId ?? null,
      awarenessKind: leader.awarenessScope.kind,
      projectIds,
      imPolicy: normalizedPolicy,
    };
    setDraftName(leader.name);
    setAutoFilledName(null);
    setDraftAvatar(leader.avatar);
    setDraftRole(leader.role);
    setDraftDefaultProjectId(leader.defaultProjectId ?? "");
    setDraftAwarenessKind(leader.awarenessScope.kind);
    setDraftProjectIds(projectIds);
    setDraftImPolicy(normalizedPolicy);
    setConfirmingArchive(false);
    setDiagnosticsFallback("");
    setExpanded(false);
    setConfigOpen(true);
  }

  function closeConfigPanel() {
    setConfigOpen(false);
    setAutoFilledName(null);
    setConfirmingArchive(false);
    setPendingConfigExit(null);
    setDiagnosticsFallback("");
    openedSnapshotRef.current = null;
  }

  function resetDraftsToSnapshot() {
    setAutoFilledName(null);
    const snap = openedSnapshotRef.current;
    if (snap) {
      setDraftName(snap.name);
      setDraftAvatar(snap.avatar);
      setDraftRole(snap.role);
      setDraftDefaultProjectId(snap.defaultProjectId ?? "");
      setDraftAwarenessKind(snap.awarenessKind);
      setDraftProjectIds(snap.projectIds);
      setDraftImPolicy(snap.imPolicy);
    } else {
      setDraftName(leader.name);
      setDraftAvatar(leader.avatar);
      setDraftRole(leader.role);
      setDraftDefaultProjectId(leader.defaultProjectId ?? "");
      setDraftAwarenessKind(leader.awarenessScope.kind);
      setDraftProjectIds(leader.awarenessScope.projectIds);
      setDraftImPolicy(normalizeImPolicy(leader.imPolicy));
    }
  }

  function requestConfigExit(target: "close" | "attention") {
    if (!configOpen) {
      if (target === "attention") {
        setExpanded((value) => {
          if (value) setShowAllThreads(false);
          return !value;
        });
      }
      return;
    }
    if (isConfigDirty) {
      setPendingConfigExit(target);
      panelRef.current?.scrollTo({ top: 0 });
      return;
    }
    closeConfigPanel();
    if (target === "attention") {
      setExpanded(true);
    }
  }

  function confirmDiscardConfigExit() {
    const target = pendingConfigExit;
    resetDraftsToSnapshot();
    setError("");
    closeConfigPanel();
    if (target === "attention") {
      setExpanded(true);
    } else {
      manageTriggerRef.current?.focus();
    }
  }

  async function refreshOverview() {
    if (!matchedLeaderId) return;
    const [listRes, detail] = await Promise.all([
      leaderRequest<{ leaders?: LeaderListItem[] }>("leaders"),
      leaderRequest<LeaderOverview>(`leaders/${matchedLeaderId}/overview`),
    ]);
    if (Array.isArray(listRes.leaders)) setAllLeaders(listRes.leaders);
    setOverview(detail);
    emitNavigatorsChanged();
  }

  async function runAction(
    actionKey: string,
    work: () => Promise<string | { readonly message: string; readonly inline?: boolean; readonly variant?: "success" | "info" | "warning" } | void>,
    successMessage?: string,
    options?: { readonly skipRefresh?: boolean; readonly notifyVariant?: "success" | "info" | "warning" },
  ) {
    if (busyActionKey === actionKey) return;
    setBusyActionKey(actionKey);
    setError("");
    setPausedNotice("");
    let customOutcome: string | { readonly message: string; readonly inline?: boolean; readonly variant?: "success" | "info" | "warning" } | void;
    try {
      customOutcome = await work();
    } catch (cause) {
      setError(
        formatXtworkError(cause, {
          lang,
          draftPreserved: configOpen,
          fallback: isEn ? "Action failed. Please try again." : "操作失败，请重试。",
        }),
      );
      setBusyActionKey((prev) => (prev === actionKey ? null : prev));
      return;
    }

    const message =
      typeof customOutcome === "string"
        ? customOutcome
        : customOutcome && typeof customOutcome === "object"
          ? customOutcome.message
          : successMessage;
    const isInline = typeof customOutcome === "object" && customOutcome !== null && Boolean(customOutcome.inline);
    const variant =
      typeof customOutcome === "object" && customOutcome !== null && customOutcome.variant
        ? customOutcome.variant
        : (options?.notifyVariant ?? "success");

    if (message) {
      if (isInline) {
        setPausedNotice(message);
      } else {
        toastManager.add({
          type: variant,
          title: message,
        });
      }
    }

    if (options?.skipRefresh) {
      setBusyActionKey((prev) => (prev === actionKey ? null : prev));
      return;
    }

    try {
      await refreshOverview();
    } catch (refreshCause) {
      setError(
        formatXtworkError(refreshCause, {
          lang,
          draftPreserved: configOpen,
          fallback: isEn
            ? "Action succeeded, but refreshing status failed. Please retry."
            : "操作已生效，但刷新状态失败，请稍后重试。",
        }),
      );
    }
    setBusyActionKey((prev) => (prev === actionKey ? null : prev));
  }

  async function handleSaveConfig(event: FormEvent) {
    event.preventDefault();
    const trimmedName = draftName.trim();
    if (!trimmedName) {
      setError(isEn ? "Navigator name cannot be empty." : "领航员名字不能为空。");
      return;
    }
    const base: ConfigSnapshot = openedSnapshotRef.current ?? {
      name: leader.name,
      avatar: leader.avatar,
      role: leader.role,
      defaultProjectId: leader.defaultProjectId ?? null,
      awarenessKind: leader.awarenessScope.kind,
      projectIds: leader.awarenessScope.projectIds,
      imPolicy: normalizeImPolicy(leader.imPolicy),
    };
    const normalizedProjects = draftAwarenessKind === "projects" ? [...new Set(draftProjectIds)] : [];
    const nameChanged = trimmedName !== base.name.trim();
    const avatarChanged = draftAvatar !== base.avatar;
    const roleChanged = draftRole !== base.role;
    const nextDefaultProjectId = draftDefaultProjectId ? draftDefaultProjectId : null;
    const defaultProjectChanged = nextDefaultProjectId !== (base.defaultProjectId ?? null);
    const scopeChanged =
      draftAwarenessKind !== base.awarenessKind ||
      normalizedProjects.length !== base.projectIds.length ||
      normalizedProjects.some((id, idx) => base.projectIds[idx] !== id);
    const nextPolicy = normalizeImPolicy(draftImPolicy);
    const ownerDmDelegationChanged = nextPolicy.ownerDm.delegationMode !== base.imPolicy.ownerDm.delegationMode;
    const ownerDmProjectsChanged =
      nextPolicy.ownerDm.allowedProjectIds.length !== base.imPolicy.ownerDm.allowedProjectIds.length ||
      nextPolicy.ownerDm.allowedProjectIds.some((id, idx) => base.imPolicy.ownerDm.allowedProjectIds[idx] !== id);
    const ownerDmReportChanged = nextPolicy.ownerDm.progressReportMode !== base.imPolicy.ownerDm.progressReportMode;
    const ownerDmPatch: Record<string, unknown> = {
      ...(ownerDmDelegationChanged ? { delegationMode: nextPolicy.ownerDm.delegationMode } : {}),
      ...(ownerDmDelegationChanged || ownerDmProjectsChanged
        ? { allowedProjectIds: nextPolicy.ownerDm.allowedProjectIds }
        : {}),
      ...(ownerDmReportChanged ? { progressReportMode: nextPolicy.ownerDm.progressReportMode } : {}),
    };
    const groupDelegationChanged = nextPolicy.group.delegationMode !== base.imPolicy.group.delegationMode;
    const groupReportChanged = nextPolicy.group.progressReportMode !== base.imPolicy.group.progressReportMode;
    const groupPatch: Record<string, unknown> = {
      ...(groupDelegationChanged ? { delegationMode: nextPolicy.group.delegationMode } : {}),
      ...(groupReportChanged ? { progressReportMode: nextPolicy.group.progressReportMode } : {}),
    };
    const imPolicyPatch: Record<string, unknown> = {
      ...(Object.keys(ownerDmPatch).length > 0 ? { ownerDm: ownerDmPatch } : {}),
      ...(Object.keys(groupPatch).length > 0 ? { group: groupPatch } : {}),
    };
    const policyChanged = Object.keys(imPolicyPatch).length > 0;

    const patch: Record<string, unknown> = {
      ...(nameChanged ? { name: trimmedName } : {}),
      ...(avatarChanged ? { avatar: draftAvatar } : {}),
      ...(roleChanged ? { role: draftRole } : {}),
      ...(defaultProjectChanged ? { defaultProjectId: nextDefaultProjectId } : {}),
      ...(scopeChanged ? { awarenessScope: { kind: draftAwarenessKind, projectIds: normalizedProjects } } : {}),
      ...(policyChanged ? { imPolicy: imPolicyPatch } : {}),
    };

    if (Object.keys(patch).length === 0) {
      closeConfigPanel();
      toastManager.add({
        type: "info",
        title: isEn ? "No changes to save." : "未检测到设置变更。",
      });
      return;
    }

    await runAction("save-config", async () => {
      await leaderRequest(`leaders/${leader.id}/update`, patch);
      closeConfigPanel();
    }, isEn ? "Navigator settings saved." : "领航员设置已保存。");
  }

  async function handleRebindConnection(connectionId: string, nextLeaderId: string) {
    if (!nextLeaderId || nextLeaderId === leader.id) return;
    await runAction(`rebind:${connectionId}`, async () => {
      const res = await leaderRequest<{ syncPending?: boolean }>("connections/rebind", {
        connectionId,
        leaderId: nextLeaderId,
      });
      const target = allLeaders.find((item) => item.leader.id === nextLeaderId)?.leader.name ?? nextLeaderId;
      if (res.syncPending) {
        return {
          message: isEn
            ? `Rebind to ${target} saved; waiting for IM bridge sync retry.`
            : `已保存换绑至「${target}」，远程桥接同步待重试确认。`,
          variant: "warning",
        };
      }
      return isEn
        ? `Connection rebound to ${target}. New messages route there while history stays preserved.`
        : `连接已换绑至「${target}」，新消息将由该领航员承接，历史归属保持不变。`;
    });
  }

  async function handleArchiveNavigator() {
    if (isDefaultNavigator || !overview || busyActionKey === "archive") return;
    setBusyActionKey("archive");
    setError("");
    setPausedNotice("");
    try {
      const hasBoundChannels =
        overview.connections.length > 0 ||
        (overview.bindings?.length ?? 0) > 0 ||
        headerBoundChannels.length > 0;
      const payload = hasBoundChannels ? { rebindToLeaderId: "leader-default" } : {};
      const archiveRes = await leaderRequest<{ syncPending?: boolean }>(`leaders/${leader.id}/archive`, payload);
      if (archiveRes.syncPending) {
        pendingNavigatorNoticeByLeaderId.set(
          "leader-default",
          isEn
            ? "Navigator archived and rebind saved to default Navigator; waiting for IM bridge sync retry."
            : "已归档领航员并保存换绑至默认领航员，远程桥接同步待重试确认。",
        );
      }
      emitNavigatorsChanged();
      closeConfigPanel();
      const fallback = await leaderRequest<{ threadId: string }>("leaders/leader-default/open-thread", {});
      if (fallback.threadId) {
        jumpToThread(fallback.threadId);
      }
    } catch (cause) {
      setError(
        formatXtworkError(cause, {
          lang,
          draftPreserved: configOpen,
          fallback: isEn ? "Failed to archive Navigator." : "归档领航员失败。",
        }),
      );
    }
    setBusyActionKey((prev) => (prev === "archive" ? null : prev));
  }

  async function handleCopyDiagnostics() {
    await runAction(
      "copy-diagnostics",
      async () => {
        const res = await leaderRequest<{ text: string }>(`leaders/${leader.id}/diagnostics`);
        if (typeof navigator !== "undefined" && typeof navigator.clipboard?.writeText === "function") {
          try {
            await navigator.clipboard.writeText(res.text);
            setDiagnosticsFallback("");
            return isEn ? "Redacted diagnostics copied." : "已复制脱敏诊断信息。";
          } catch {
          }
        }
        setDiagnosticsFallback(res.text);
        return {
          message: isEn
            ? "Clipboard unavailable; copy the redacted diagnostics below."
            : "当前环境不支持自动复制，请手动选择下方脱敏诊断信息复制。",
          variant: "info",
        };
      },
      undefined,
      { skipRefresh: true },
    );
  }

  async function handleSelectAutonomy(nextMode: NavigatorAutonomyMode) {
    if (busyActionKey === "set-autonomy" || busyActionKey === "archive") return;
    await runAction(
      "set-autonomy",
      async () => {
        const res = await leaderRequest<{
          readonly leader?: LeaderOverview["leader"];
          readonly autonomyMode?: NavigatorAutonomyMode;
        }>(`leaders/${leader.id}/autonomy`, { autonomyMode: nextMode });
        const resolvedMode: NavigatorAutonomyMode =
          res.autonomyMode === "observe" || res.leader?.autonomyMode === "observe" ? "observe" : "assist";
        setOverview((prev) =>
          prev
            ? {
                ...prev,
                leader: {
                  ...prev.leader,
                  ...(res.leader ?? {}),
                  autonomyMode: resolvedMode,
                },
              }
            : prev,
        );
      },
      nextMode === "observe"
        ? isEn
          ? "Switched to Observe mode."
          : "已切换为静默观察。"
        : isEn
          ? "Switched to Assist mode."
          : "已切换为主动协助。",
    );
  }

  async function handleResetSession() {
    const resetNotice = isEn
      ? "Started a fresh model context. History, memory, todos, and IM bindings remain intact."
      : "已开启全新模型上下文，历史消息、记忆、待办与聊天软件连接均已保留。";
    await runAction("reset-session", async () => {
      const res = await leaderRequest<{ threadId: string }>(`leaders/${leader.id}/reset-session`, {});
      if (res.threadId) {
        pendingNavigatorNoticeByLeaderId.set(leader.id, resetNotice);
        closeConfigPanel();
        jumpToThread(res.threadId);
      }
      return { message: resetNotice, variant: "info" };
    });
  }

  function jumpToThread(targetThreadId: string) {
    if (onOpenThread) {
      onOpenThread(targetThreadId);
    } else {
      void navigate({
        to: "/$environmentId/$threadId",
        params: { environmentId, threadId: targetThreadId },
      });
    }
  }

  const allSelectableProjects = [
    ...selectableProjects,
    ...draftProjectIds
      .filter((id) => !selectableProjects.some((p) => p.id === id))
      .map((id) => ({ id, title: id })),
  ];

  const allOwnerDmPolicyProjects = [
    ...selectableProjects,
    ...draftImPolicy.ownerDm.allowedProjectIds
      .filter((id) => !selectableProjects.some((p) => p.id === id))
      .map((id) => ({ id, title: id })),
  ];

  const visibleNeedsYouThreads = showAllThreads
    ? overview.needsYou.threads
    : overview.needsYou.threads.slice(0, 8);

  const headerRow = (
    <div
      data-testid="leader-supervisory-bar"
      aria-label={isEn ? "Navigator supervisory header" : "领航员控制栏"}
      className={`@container flex h-full min-w-0 flex-1 items-center justify-between gap-2 ${
        rightPanelOpen ? "pr-10" : "pr-24"
      }`}
    >
      <div
        data-testid="leader-header-identity"
        className="flex min-w-0 flex-1 items-center gap-2 overflow-hidden"
      >
        <NavigatorHeaderAvatar
          key={leader.id}
          overview={overview}
          totalAttention={totalAttention}
          pinnedThread={pinnedThreadSignal}
        />
        <div className="flex min-w-0 flex-1 items-center gap-2 overflow-hidden">
          <span
            data-testid="leader-header-name"
            className="min-w-[36px] truncate text-sm font-semibold leading-none text-foreground"
          >
            {leader.name}
          </span>
          <span
            className={`hidden h-5 shrink-0 items-center gap-1 rounded-full px-2 text-[11px] font-medium leading-none ${
              isPaused
                ? "@[340px]:inline-flex bg-amber-500/15 text-amber-700 dark:text-amber-300"
                : "@[380px]:inline-flex bg-emerald-500/15 text-emerald-700 dark:text-emerald-300"
            }`}
          >
            <span
              className={`size-1.5 rounded-full ${isPaused ? "bg-amber-500" : "bg-emerald-500"}`}
              aria-hidden="true"
            />
            {isPaused ? (isEn ? "Paused" : "已暂停") : isEn ? "Active" : "活跃"}
          </span>
          {headerBoundChannels.map((ch) => (
            <span
              key={ch.platform}
              data-testid={`leader-header-channel-${ch.platform}`}
              data-online={ch.online ? "true" : "false"}
              title={`${ch.label} · ${ch.online ? (isEn ? "Online" : "在线") : isEn ? "Offline" : "离线"}`}
              className="hidden h-5 shrink-0 items-center gap-1.5 rounded-full border border-foreground/10 bg-background/50 px-2 text-[11px] leading-none text-muted-foreground @[520px]:inline-flex"
            >
              <span
                className={
                  ch.online
                    ? "size-1.5 shrink-0 rounded-full bg-emerald-500"
                    : "size-1.5 shrink-0 rounded-[1.5px] bg-rose-500 ring-1 ring-rose-500/40"
                }
                aria-hidden="true"
              />
              {ch.label}
              <span className="sr-only">
                {ch.online ? (isEn ? " online" : " 在线") : isEn ? " offline" : " 离线"}
              </span>
            </span>
          ))}
          {overview.needsYou.runningCount > 0 ? (
            <span className="hidden shrink-0 text-xs leading-none text-muted-foreground @[640px]:inline">
              {isEn ? (
                <>
                  <span className="xtwork-tabular">{overview.needsYou.runningCount}</span> running
                </>
              ) : (
                <>
                  <span className="xtwork-tabular">{overview.needsYou.runningCount}</span> 项进行中
                </>
              )}
            </span>
          ) : null}
        </div>
      </div>

      <div className="flex shrink-0 items-center gap-1 [-webkit-app-region:no-drag]">
        <div
          data-testid="leader-header-autonomy"
          className="hidden shrink-0 items-center @[520px]:flex"
        >
          <LeaderAutonomyControl
            value={autonomyMode}
            busy={busyActionKey === "set-autonomy"}
            disabled={busyActionKey === "archive"}
            compact
            lang={lang}
            onSelect={(mode) => void handleSelectAutonomy(mode)}
          />
        </div>
        <Button
          ref={needsYouTriggerRef}
          size="sm"
          variant={totalAttention > 0 ? "default" : "outline"}
          aria-label={isEn ? `Needs You (${totalAttention})` : `待你处理 (${totalAttention})`}
          aria-expanded={expanded}
          aria-controls="leader-needs-you-panel"
          title={isEn ? `Needs You (${totalAttention})` : `待你处理 (${totalAttention})`}
          className={`xtwork-press h-7 min-h-7 px-2 text-xs @[470px]:px-2.5 ${
            expanded && totalAttention === 0 ? "border-primary/60 bg-accent ring-1 ring-primary" : ""
          }`}
          onClick={() => {
            if (configOpen) {
              requestConfigExit("attention");
              return;
            }
            setExpanded((value) => {
              if (value) setShowAllThreads(false);
              return !value;
            });
          }}
        >
          {totalAttention > 0 ? (
            <ShieldAlertIcon className="mr-1 size-3.5" aria-hidden="true" />
          ) : (
            <CheckCircle2Icon className="mr-1 size-3.5" aria-hidden="true" />
          )}
          <span className="hidden @[470px]:inline">
            {isEn ? "Needs You" : "待你处理"}{" "}
            <span className="xtwork-tabular">({totalAttention})</span>
          </span>
          <span className="xtwork-tabular @[470px]:hidden">{totalAttention}</span>
          {expanded ? (
            <ChevronUpIcon className="ml-1 size-3.5" aria-hidden="true" />
          ) : (
            <ChevronDownIcon className="ml-1 size-3.5" aria-hidden="true" />
          )}
        </Button>
        <Button
          size="sm"
          variant="outline"
          aria-label={isPaused ? (isEn ? "Resume" : "恢复") : isEn ? "Pause" : "暂停"}
          title={isPaused ? (isEn ? "Resume" : "恢复") : isEn ? "Pause" : "暂停"}
          className="xtwork-press h-7 min-h-7 px-2 text-xs @[410px]:px-2.5"
          disabled={busyActionKey === "toggle-pause" || busyActionKey === "archive"}
          onClick={() =>
            void runAction(
              "toggle-pause",
              async () => {
                await leaderRequest(`leaders/${leader.id}/${isPaused ? "resume" : "pause"}`, {});
              },
              isPaused
                ? isEn
                  ? "Navigator resumed. Review queued messages below to replay or dismiss."
                  : "领航员已恢复接单，可在下方选择重投暂停期间的消息。"
                : isEn
                  ? "Navigator paused. In-flight tasks will finish and /stop remains available."
                  : "领航员已暂停接单，在途任务将继续完成且 /stop 保持可用。",
            )
          }
        >
          {busyActionKey === "toggle-pause" ? (
            <>
              <Loader2Icon className="size-3.5 motion-safe:animate-spin @[410px]:mr-1" aria-hidden="true" />
              <span className="hidden @[410px]:inline">
                {isPaused ? (isEn ? "Resume" : "恢复") : isEn ? "Pause" : "暂停"}
              </span>
            </>
          ) : isPaused ? (
            <>
              <PlayIcon className="size-3.5 @[410px]:mr-1" aria-hidden="true" />
              <span className="hidden @[410px]:inline">{isEn ? "Resume" : "恢复"}</span>
            </>
          ) : (
            <>
              <PauseIcon className="size-3.5 @[410px]:mr-1" aria-hidden="true" />
              <span className="hidden @[410px]:inline">{isEn ? "Pause" : "暂停"}</span>
            </>
          )}
        </Button>
        <Button
          ref={manageTriggerRef}
          size="sm"
          variant="outline"
          aria-label={isEn ? "Manage" : "管理"}
          title={isEn ? "Manage" : "管理"}
          aria-expanded={configOpen}
          aria-controls="leader-config-panel"
          className={`xtwork-press h-7 min-h-7 px-2 text-xs @[350px]:px-2.5 ${
            configOpen ? "border-primary/60 bg-accent ring-1 ring-primary" : ""
          }`}
          onClick={() => {
            if (configOpen) {
              requestConfigExit("close");
            } else {
              openConfigPanel();
            }
          }}
        >
          <Settings2Icon className="size-3.5 @[350px]:mr-1" aria-hidden="true" />
          <span className="hidden @[350px]:inline">{isEn ? "Manage" : "管理"}</span>
        </Button>
      </div>
    </div>
  );

  const inlineErrorBanner = error ? (
    <div
      data-testid="leader-bar-error"
      role="alert"
      className="flex items-start justify-between gap-2 rounded-xl border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive"
    >
      <span className="min-w-0 flex-1 break-words">{error}</span>
      <button
        type="button"
        aria-label={isEn ? "Dismiss error" : "关闭错误提示"}
        onClick={() => setError("")}
        className="shrink-0 rounded p-0.5 text-destructive/80 hover:bg-destructive/15 hover:text-destructive"
      >
        <XIcon className="size-3.5" aria-hidden="true" />
      </button>
    </div>
  ) : null;

  const activePanel = expanded ? (
    <div
      id="leader-needs-you-panel"
      ref={panelRef}
      data-testid="leader-needs-you-panel"
      style={drawerMaxHeight !== null ? { maxHeight: drawerMaxHeight } : undefined}
      className="xtwork-panel-enter-top max-h-[min(70vh,calc(100vh-220px))] overflow-y-auto space-y-3 rounded-2xl border border-border/80 bg-popover/95 p-4 shadow-lg backdrop-blur-md"
    >
      {inlineErrorBanner}
      {overview.proactiveConsumerStatus === "degraded" ? (
        <div className="flex items-center">
          <span
            data-testid="leader-proactive-degraded-pill"
            role="status"
            className="inline-flex items-center gap-1 rounded-full border border-amber-500/40 bg-amber-500/12 px-2 py-0.5 text-[11px] font-medium text-amber-800 dark:text-amber-200"
          >
            <AlertCircleIcon className="size-3 shrink-0" aria-hidden="true" />
            {isEn ? "Sync degraded" : "同步降级"}
          </span>
        </div>
      ) : null}
      {uniqueProactiveTodos.length > 0 ? (
        <div data-testid="leader-proactive-todos" className="space-y-2">
          <h3 className="text-xs font-semibold text-foreground">
            {isEn ? (
              <>
                Proactive attention (<span className="xtwork-tabular">{uniqueProactiveTodos.length}</span>)
              </>
            ) : (
              <>
                主动待办（<span className="xtwork-tabular">{uniqueProactiveTodos.length}</span>）
              </>
            )}
          </h3>
          {uniqueProactiveTodos.map((todo: ProactivePendingTodoItem) => {
            const interactive = PROACTIVE_INTERACTIVE_FACT_KINDS.has(todo.factKind);
            const Icon = interactive ? ShieldAlertIcon : AlertCircleIcon;
            const todoActionKey = `proactive-ack:${todo.todoKey}`;
            const todoBusy = busyActionKey === todoActionKey || busyActionKey === "archive";
            const badgeId = todo.requestId;
            return (
              <div
                key={todo.todoKey}
                data-testid={`leader-proactive-todo-${todo.todoKey}`}
                data-fact-kind={todo.factKind}
                data-request-id={todo.requestId ?? undefined}
                className={`min-w-0 space-y-1.5 rounded-xl border p-3 text-xs ${
                  interactive
                    ? "border-amber-500/35 bg-amber-500/6"
                    : "border-rose-500/30 bg-rose-500/5"
                }`}
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
                    <Icon
                      className={`size-3.5 shrink-0 ${
                        interactive ? "text-amber-600 dark:text-amber-300" : "text-rose-600 dark:text-rose-300"
                      }`}
                      aria-hidden="true"
                    />
                    {badgeId ? (
                      <span className="shrink-0 rounded bg-muted px-1 py-0.5 font-mono text-[10px] font-semibold text-foreground">
                        {badgeId}
                      </span>
                    ) : null}
                    <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
                      {todo.priority}
                    </span>
                    <span className="min-w-0 break-words font-medium text-foreground">{todo.title}</span>
                  </div>
                  <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                    {interactive ? (
                      <Button
                        size="sm"
                        data-testid={`leader-proactive-todo-review-${todo.todoKey}`}
                        onClick={() => jumpToThread(todo.sourceThreadId)}
                      >
                        {isEn ? "Review" : "前往审批"}
                        <ArrowUpRightIcon className="ml-1 size-3.5" aria-hidden="true" />
                      </Button>
                    ) : (
                      <>
                        <Button
                          size="sm"
                          variant="outline"
                          data-testid={`leader-proactive-todo-ack-${todo.todoKey}`}
                          disabled={todoBusy}
                          aria-busy={todoBusy || undefined}
                          onClick={() =>
                            void runAction(
                              todoActionKey,
                              async () => {
                                await leaderRequest<{ todo?: ProactivePendingTodoItem }>(
                                  `proactive/todos/${encodeURIComponent(todo.todoKey)}/acknowledge`,
                                  { expectedStateVersion: todo.stateVersion },
                                );
                              },
                              isEn ? "Acknowledged." : "已确认已知。",
                            )
                          }
                        >
                          {todoBusy ? (
                            <Loader2Icon className="mr-1 size-3.5 motion-safe:animate-spin" aria-hidden="true" />
                          ) : null}
                          {isEn ? "Acknowledge" : "确认已知"}
                        </Button>
                        {todo.sourceThreadId && todo.sourceThreadId !== threadId ? (
                          <Button
                            size="sm"
                            variant="outline"
                            data-testid={`leader-proactive-todo-open-${todo.todoKey}`}
                            onClick={() => jumpToThread(todo.sourceThreadId)}
                          >
                            {isEn ? "Open" : "查看"}
                            <ArrowUpRightIcon className="ml-1 size-3.5" aria-hidden="true" />
                          </Button>
                        ) : null}
                      </>
                    )}
                  </div>
                </div>
                {todo.detail ? (
                  <p className="xtwork-cjk-prose break-words text-[11px] leading-relaxed text-muted-foreground">
                    {todo.detail}
                  </p>
                ) : null}
                {todo.evidenceRef ? (
                  <div className="flex flex-wrap items-center gap-1">
                    <span
                      data-testid={`leader-proactive-todo-evidence-${todo.todoKey}`}
                      className="inline-flex min-w-0 max-w-full items-center gap-1 rounded-full bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground"
                    >
                      <FileSearchIcon className="size-2.5 shrink-0" aria-hidden="true" />
                      <span className="min-w-0 truncate">{todo.evidenceRef}</span>
                    </span>
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>
      ) : null}
      {overview.approvals.length > 0 ? (
        <div className="space-y-2">
          <h3 className="text-xs font-semibold text-foreground">
            {isEn ? "Pending approvals" : "待你批准的操作"}
          </h3>
          {overview.approvals.map((item) => {
            const isSnapshotShare = Boolean(item.snapshotHash);
            const fullSnapshot = item.contentSnapshot ?? item.contentPreview;
            const destinationLabel =
              item.targetChatName || item.targetChatId || item.targetScope || audienceLabel(item.replyAudience);
            const approvalKey = `approval:${item.id}`;
            const itemBusy = busyActionKey === approvalKey || busyActionKey === "archive";
            const canApprove =
              !itemBusy &&
              Boolean(item.turnId) &&
              (!isSnapshotShare || (typeof fullSnapshot === "string" && fullSnapshot.length > 0));
            return (
              <div
                key={item.id}
                className="flex flex-col gap-2 rounded-xl border border-amber-500/30 bg-amber-500/5 p-3"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2 text-xs">
                    <AlertCircleIcon className="size-3.5 text-amber-600" aria-hidden="true" />
                    <span className="font-mono font-semibold text-foreground">{item.toolName}</span>
                    <span className="rounded bg-muted px-1.5 py-0.5 text-[11px] text-muted-foreground">
                      {audienceLabel(item.replyAudience)}
                    </span>
                    {item.targetChatName || item.targetChatId || item.targetScope ? (
                      <span
                        data-testid={`approval-destination-${item.id}`}
                        className="rounded bg-amber-500/15 px-1.5 py-0.5 text-[11px] font-medium text-amber-800 dark:text-amber-200"
                      >
                        {isEn ? `Target: ${destinationLabel}` : `目标：${destinationLabel}`}
                      </span>
                    ) : null}
                    {item.snapshotHash ? (
                      <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
                        {isEn ? `Snapshot ${item.snapshotHash.slice(0, 8)}` : `快照 ${item.snapshotHash.slice(0, 8)}`}
                      </span>
                    ) : null}
                  </div>
                  <div className="flex items-center gap-1.5">
                    <Button
                      size="sm"
                      className="xtwork-press"
                      disabled={!canApprove}
                      onClick={() =>
                        void runAction(
                          approvalKey,
                          async () => {
                            await leaderRequest("approvals/decide", {
                              id: item.id,
                              approved: true,
                              expectedRunId: item.turnId,
                              expectedAudience: item.replyAudience,
                              ...(item.snapshotHash ? { expectedSnapshotHash: item.snapshotHash } : {}),
                            });
                          },
                          isEn ? "Approved once." : "已单次批准该操作。",
                        )
                      }
                    >
                      {isEn ? "Allow once" : "允许一次"}
                    </Button>
                    <Button
                      size="sm"
                      variant="outline"
                      className="xtwork-press"
                      disabled={itemBusy || !item.turnId}
                      onClick={() =>
                        void runAction(
                          approvalKey,
                          async () => {
                            await leaderRequest("approvals/decide", {
                              id: item.id,
                              approved: false,
                              expectedRunId: item.turnId,
                              expectedAudience: item.replyAudience,
                            });
                          },
                          isEn ? "Declined." : "已拒绝该操作。",
                        )
                      }
                    >
                      {isEn ? "Decline" : "拒绝"}
                    </Button>
                  </div>
                </div>
                {isSnapshotShare ? (
                  <div className="space-y-1">
                    <div className="text-[11px] text-amber-800 dark:text-amber-200">
                      {isEn ? (
                        <>
                          This complete immutable snapshot (
                          <span className="xtwork-tabular">{fullSnapshot?.length ?? 0}</span> chars)
                          will be copied once to the target group without granting live private memory access:
                        </>
                      ) : (
                        <>
                          以下完整不可变快照（共{" "}
                          <span className="xtwork-tabular">{fullSnapshot?.length ?? 0}</span> 字符）将在批准后一次性复制到目标群聊，不会开放私有记忆实时读取：
                        </>
                      )}
                    </div>
                    <pre
                      data-testid={`approval-snapshot-${item.id}`}
                      className="max-h-60 overflow-auto whitespace-pre-wrap break-all rounded-lg bg-muted/60 p-2 font-mono text-[11px] text-foreground"
                    >
                      {fullSnapshot ?? ""}
                    </pre>
                  </div>
                ) : (
                  <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-all rounded-lg bg-muted/60 p-2 font-mono text-[11px] text-foreground">
                    {item.details}
                  </pre>
                )}
              </div>
            );
          })}
        </div>
      ) : null}

      {overview.pausedPending.length > 0 ? (
        <div className="space-y-2">
          <h3 className="text-xs font-semibold text-foreground">
            {isEn ? "Queued while paused" : "暂停期间积压消息（待审重投）"}
          </h3>
          {pausedNotice ? (
            <p className="text-xs text-amber-700 dark:text-amber-300" role="status">
              {pausedNotice}
            </p>
          ) : null}
          {overview.pausedPending.map((item) => {
            const isBodyExpanded = expandedPausedIds.has(item.id);
            const pausedKey = `paused:${item.id}`;
            const pausedBusy = busyActionKey === pausedKey || busyActionKey === "archive";
            return (
              <div
                key={item.id}
                className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border bg-card/70 px-3 py-2 text-xs"
              >
                <div className="min-w-0 flex-1">
                  <div className="font-medium text-foreground">
                    {navigatorChannelLabel(item.platform, lang)} ·{" "}
                    {item.chatName || item.senderName || (isEn ? "Remote message" : "远程消息")}
                  </div>
                  <PausedMessageBody
                    id={item.id}
                    body={item.body}
                    expanded={isBodyExpanded}
                    isEn={isEn}
                    onToggle={() =>
                      setExpandedPausedIds((prev) => {
                        const next = new Set(prev);
                        if (next.has(item.id)) next.delete(item.id);
                        else next.add(item.id);
                        return next;
                      })
                    }
                  />
                </div>
                <div className="flex gap-1.5">
                  <Button
                    size="sm"
                    variant="outline"
                    className="xtwork-press"
                    disabled={pausedBusy || isPaused}
                    onClick={() =>
                      void runAction(pausedKey, async () => {
                        const res = await leaderRequest<{
                          count?: number;
                          blockedIds?: string[];
                          heldIds?: string[];
                          skippedIds?: string[];
                        }>(`leaders/${leader.id}/paused-decide`, {
                          messageIds: [item.id],
                          decision: "replay",
                        });
                        if ((res.count ?? 0) > 0) {
                          return isEn ? "Replayed with original idempotency key." : "已按原幂等键重新投递。";
                        }
                        if (res.blockedIds && res.blockedIds.length > 0) {
                          return {
                            message: isEn
                              ? "Chat or contact is blocked; replay refused."
                              : "该消息所属聊天或联系人已被屏蔽，已拒绝重投。",
                            inline: true,
                          };
                        }
                        if (res.heldIds && res.heldIds.length > 0) {
                          return {
                            message: isEn
                              ? "Access policy changed to require approval; returned to held list."
                              : "该消息权限已变更为需审批，已退回待批准列表。",
                            inline: true,
                          };
                        }
                        if (res.skippedIds && res.skippedIds.length > 0) {
                          return {
                            message: isEn
                              ? "Connection or Navigator is paused/inactive; message stays queued."
                              : "当前连接或领航员处于暂停/未激活状态，消息仍保留在暂停积压队列中。",
                            inline: true,
                          };
                        }
                        return {
                          message: isEn ? "No replayable message found." : "未找到可重投的积压消息。",
                          inline: true,
                        };
                      })
                    }
                  >
                    {isEn ? "Replay" : "重投"}
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    className="xtwork-press"
                    disabled={pausedBusy}
                    onClick={() =>
                      void runAction(
                        pausedKey,
                        async () => {
                          await leaderRequest(`leaders/${leader.id}/paused-decide`, {
                            messageIds: [item.id],
                            decision: "dismiss",
                          });
                        },
                        isEn ? "Queued message dismissed." : "已忽略该积压消息。",
                      )
                    }
                  >
                    {isEn ? "Dismiss" : "忽略"}
                  </Button>
                </div>
              </div>
            );
          })}
        </div>
      ) : null}

      <LeaderTaskQueuePanel
        leaderId={leader.id}
        leaderName={leader.name}
        tasks={overview.tasks ?? []}
        allLeaders={allLeaders}
        lang={lang}
        onOpenThread={jumpToThread}
        onChanged={() => syncNowRef.current?.()}
      />

      <div className="space-y-1.5">
        <h3 className="text-xs font-semibold text-foreground">
          {isEn ? (
            <>
              Scoped task activity (<span className="xtwork-tabular">{overview.needsYou.threads.length}</span>)
            </>
          ) : (
            <>
              受权范围任务动态（<span className="xtwork-tabular">{overview.needsYou.threads.length}</span>）
            </>
          )}
        </h3>
        {overview.needsYou.threads.length === 0 ? (
          <p className="text-xs text-muted-foreground">
            {isEn ? "No active or blocked tasks need your attention right now." : "当前没有需要关注的进行中或待处理任务。"}
          </p>
        ) : (
          <div className="grid gap-1.5">
            {visibleNeedsYouThreads.map((item) => (
              <button
                key={item.threadId}
                type="button"
                onClick={() => jumpToThread(item.threadId)}
                className="flex items-center justify-between gap-2 rounded-xl border border-border/70 bg-card/50 px-3 py-2 text-left text-xs transition-colors hover:bg-accent/50"
              >
                <span className="min-w-0 flex-1 truncate font-medium text-foreground">
                  {item.title}
                </span>
                <span className="flex shrink-0 items-center gap-1.5 text-[11px] text-muted-foreground">
                  <span>{audienceLabel(item.replyAudience)}</span>
                  <span className="rounded bg-muted px-1.5 py-0.5 text-foreground">
                    {phaseLabel(item.phase, item.headline)}
                  </span>
                </span>
              </button>
            ))}
            {overview.needsYou.threads.length > 8 ? (
              <button
                type="button"
                data-testid="leader-needs-you-toggle-all"
                onClick={() => setShowAllThreads((prev) => !prev)}
                className="self-start rounded-md px-2 py-1 text-xs font-medium text-primary hover:bg-accent"
              >
                {showAllThreads
                  ? isEn
                    ? "Show fewer"
                    : "收起（仅显示前 8 项）"
                  : isEn
                    ? `Show all ${overview.needsYou.threads.length} tasks`
                    : `显示全部 ${overview.needsYou.threads.length} 项任务`}
              </button>
            ) : null}
          </div>
        )}
      </div>
    </div>
  ) : configOpen ? (
    <div
      id="leader-config-panel"
      ref={panelRef}
      data-testid="leader-config-panel"
      style={drawerMaxHeight !== null ? { maxHeight: drawerMaxHeight } : undefined}
      className="xtwork-panel-enter-top max-h-[min(72vh,calc(100vh-220px))] overflow-y-auto space-y-4 rounded-2xl border border-border/80 bg-popover/95 p-4 shadow-lg backdrop-blur-md"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <h3 className="xtwork-cjk-heading min-w-0 truncate text-sm font-semibold text-foreground">
            {isEn ? `Navigator settings · ${leader.name}` : `领航员设置 · ${leader.name}`}
          </h3>
          {primaryLeaderId === leader.id ? (
            <span className="inline-flex shrink-0 items-center rounded bg-primary/12 px-1.5 py-0.5 text-[10px] font-medium text-primary">
              {isEn ? "Chief" : "总主管"}
            </span>
          ) : leader.status === "active" && primaryLeaderId !== null ? (
            <button
              type="button"
              data-testid="leader-config-set-primary"
              disabled={busyActionKey !== null}
              onClick={() =>
                void runAction(
                  "set-primary",
                  async () => {
                    const res = await leaderApiRequest<{ readonly primaryLeaderId: string }>(
                      "leaders/primary",
                      {
                        method: "PATCH",
                        body: { primaryLeaderId: leader.id },
                      },
                    );
                    setPrimaryLeaderState({
                      primaryLeaderId: res.primaryLeaderId || leader.id,
                      onboardingRequired: false,
                    });
                  },
                  isEn ? `${leader.name} is now your Chief Navigator.` : `已将「${leader.name}」设为总主管。`,
                )
              }
              className="xtwork-press shrink-0 rounded-md border border-border bg-background px-2 py-0.5 text-[11px] font-medium text-foreground transition-colors hover:bg-accent disabled:opacity-50"
            >
              {isEn ? "Set as Chief" : "设为总主管"}
            </button>
          ) : null}
        </div>
        <button
          type="button"
          aria-label={isEn ? "Close Navigator settings" : "关闭领航员设置"}
          onClick={() => requestConfigExit("close")}
          className="xtwork-press shrink-0 rounded-md p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          <XIcon className="size-4" aria-hidden="true" />
        </button>
      </div>

      {pendingConfigExit !== null ? (
        <div
          data-testid="leader-config-discard-guard"
          role="alertdialog"
          aria-label={isEn ? "Unsaved changes" : "有未保存的设置更改"}
          className="xtwork-panel-enter-top flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs"
        >
          <span className="xtwork-cjk-prose font-medium text-foreground">
            {pendingConfigExit === "attention"
              ? isEn
                ? "Discard unsaved Navigator settings and switch to Needs You?"
                : "当前有未保存的设置修改，放弃更改并切换到待处理面板吗？"
              : isEn
                ? "Discard unsaved Navigator settings?"
                : "当前有未保存的设置修改，确定放弃更改并关闭吗？"}
          </span>
          <div className="flex items-center gap-1.5">
            <Button
              type="button"
              size="xs"
              variant="outline"
              className="xtwork-press"
              data-testid="leader-config-keep-editing"
              onClick={() => setPendingConfigExit(null)}
            >
              {isEn ? "Keep editing" : "继续编辑"}
            </Button>
            <Button
              type="button"
              size="xs"
              variant="destructive"
              className="xtwork-press"
              data-testid="leader-config-confirm-discard"
              onClick={confirmDiscardConfigExit}
            >
              {pendingConfigExit === "attention"
                ? isEn
                  ? "Discard & switch"
                  : "放弃并切换"
                : isEn
                  ? "Discard changes"
                  : "放弃更改"}
            </Button>
          </div>
        </div>
      ) : null}

      {inlineErrorBanner}

      <div
        data-testid="leader-config-autonomy"
        className="flex min-w-0 flex-wrap items-center justify-between gap-2 rounded-xl border border-border/70 bg-muted/25 px-3.5 py-2.5 text-xs"
      >
        <span className="font-medium text-foreground">
          {isEn ? "Autonomy" : "自主程度"}
        </span>
        <LeaderAutonomyControl
          value={autonomyMode}
          busy={busyActionKey === "set-autonomy"}
          disabled={busyActionKey === "archive"}
          lang={lang}
          onSelect={(mode) => void handleSelectAutonomy(mode)}
        />
      </div>

      <LeaderMemoryPanel
        leaderId={leader.id}
        leaderName={leader.name}
        lang={lang}
      />

      <form className="min-w-0 space-y-4" onSubmit={(event) => void handleSaveConfig(event)}>
        <div className="grid min-w-0 gap-1 text-xs font-medium text-foreground">
          <label htmlFor={`leader-name-${leader.id}`}>{isEn ? "Name" : "名字"}</label>
          <div className="flex min-w-0 items-center gap-1.5">
            <Input
              id={`leader-name-${leader.id}`}
              value={draftName}
              onChange={(e) => {
                setDraftName(e.target.value);
                setAutoFilledName(null);
              }}
              placeholder={isEn ? "Name this Navigator" : "给领航员起个名字"}
              required
              className="min-w-0 flex-1"
            />
            <button
              type="button"
              data-testid="leader-config-name-randomize"
              aria-label={isEn ? "Randomize name" : "随机生成名字"}
              title={isEn ? "Randomize name" : "随机生成名字"}
              onClick={() => {
                setAutoFilledName(null);
                setDraftName(
                  pickRandomNavigatorName({
                    lang,
                    existingNames: allLeaders
                      .filter((item) => item.leader.id !== leader.id)
                      .map((item) => item.leader.name),
                    currentName: draftName,
                  }),
                );
              }}
              className="xtwork-press inline-flex size-8 shrink-0 items-center justify-center rounded-lg border border-input bg-background text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <DicesIcon className="size-3.5" aria-hidden="true" />
            </button>
          </div>
        </div>

        <NavigatorAvatarEditor
          value={draftAvatar}
          leaderId={leader.id}
          usedShapeIds={otherUsedShapeIds}
          lang={lang}
          onChange={setDraftAvatar}
        />

        <div className="min-w-0 space-y-1.5">
          <div className="flex flex-wrap items-center justify-between gap-1">
            <label className="text-xs font-medium text-foreground" htmlFor={`leader-role-${leader.id}`}>
              {isEn ? "Public role profile (ROLE.md)" : "公开角色介绍（ROLE.md）"}
            </label>
            <span className="text-[11px] text-amber-700 dark:text-amber-300">
              {isEn
                ? "Shared across all connected chats; keep private notes in private memory"
                : "所有已连接聊天都会使用这份角色介绍；私人背景请写入私有记忆"}
            </span>
          </div>
          <textarea
            id={`leader-role-${leader.id}`}
            rows={4}
            value={draftRole}
            onChange={(e) => setDraftRole(e.target.value)}
            placeholder={isEn ? "Describe who this Navigator is and what it owns..." : "告诉它它是谁、负责什么..."}
            className="w-full rounded-xl border border-input bg-background px-3 py-2 text-xs leading-relaxed text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring"
          />
          <NavigatorRoleTemplatePicker
            lang={lang}
            selectedTemplateId={matchNavigatorRoleTemplate(draftRole)?.id ?? null}
            heading={isEn ? "Quick fill from template" : "从模板快速填充"}
            testIdPrefix="leader-config-template"
            onSelect={(tpl: NavigatorRoleTemplate) => {
              const next = applyNavigatorRoleTemplateSelection({
                template: tpl,
                lang,
                currentName: draftName,
                currentRole: draftRole,
                autoFilledName,
                selectedTemplateId: matchNavigatorRoleTemplate(draftRole)?.id ?? null,
                allowToggleClear: false,
              });
              setDraftName(next.name);
              setAutoFilledName(next.autoFilledName);
              setDraftRole(next.role);
            }}
          />
        </div>

        <div className="min-w-0 space-y-1.5 rounded-xl border border-border/70 bg-muted/25 px-3.5 py-3 text-xs">
          <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
            <div className="min-w-0 flex-1">
              <label htmlFor={`leader-default-project-${leader.id}`} className="font-medium text-foreground">
                {isEn ? "Default project" : "默认项目"}
              </label>
              <p className="text-[11px] text-muted-foreground">
                {isEn
                  ? "Used when dispatching work threads without specifying a project"
                  : "派发工作线程未指定项目时默认归属此项目"}
              </p>
            </div>
            <select
              id={`leader-default-project-${leader.id}`}
              data-testid="leader-config-default-project"
              value={draftDefaultProjectId}
              onChange={(e) => setDraftDefaultProjectId(e.target.value)}
              className="w-full min-w-0 max-w-full rounded-lg border border-input bg-background px-2.5 py-1.5 text-xs text-foreground sm:w-auto"
            >
              <option value="">{isEn ? "No project" : "无项目"}</option>
              {allSelectableProjects.map((project) => (
                <option key={project.id} value={project.id}>
                  {project.title}
                </option>
              ))}
            </select>
          </div>
        </div>

        <div className="min-w-0 space-y-2 rounded-xl border border-border/70 bg-muted/25 px-3.5 py-3 text-xs">
          <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
            <div className="min-w-0 flex-1">
              <div className="font-medium text-foreground">
                {isEn ? "Desktop cross-thread status awareness" : "桌面跨对话状态感知"}
              </div>
              <p className="text-[11px] text-muted-foreground">
                {isEn
                  ? "Controls which local desktop threads appear in Needs You; remote IM chats remain isolated by default"
                  : "仅授权桌面控制面主动聚合本机任务进展与待你处理事项；群聊与私聊默认保持隔离"}
              </p>
            </div>
            <select
              aria-label={isEn ? "Desktop cross-thread status awareness" : "桌面跨对话状态感知"}
              value={draftAwarenessKind}
              onChange={(e) => {
                const value = e.target.value;
                setDraftAwarenessKind(
                  value === "none" ? "none" : value === "projects" ? "projects" : "all_local",
                );
              }}
              className="w-full min-w-0 max-w-full rounded-lg border border-input bg-background px-2.5 py-1.5 text-xs text-foreground sm:w-auto"
            >
              <option value="all_local">{isEn ? "All local tasks" : "全部本机任务"}</option>
              <option value="projects">{isEn ? "Selected folders" : "指定文件夹"}</option>
              <option value="none">{isEn ? "Remote tasks only" : "仅此领航员远程任务"}</option>
            </select>
          </div>
          {draftAwarenessKind === "projects" ? (
            <div data-testid="leader-project-scope-picker" className="space-y-1.5 border-t border-border/60 pt-2">
              <div className="text-[11px] text-muted-foreground">
                {isEn ? "Select folders visible to this Navigator:" : "选择允许此领航员感知状态的文件夹："}
              </div>
              {allSelectableProjects.length === 0 ? (
                <p className="text-[11px] text-muted-foreground">
                  {isEn ? "No local folders available." : "暂无可选本机文件夹。"}
                </p>
              ) : (
                <div className="flex flex-wrap gap-2">
                  {allSelectableProjects.map((project) => {
                    const checked = draftProjectIds.includes(project.id);
                    return (
                      <label
                        key={project.id}
                        className="inline-flex cursor-pointer items-center gap-1.5 rounded-md border border-border bg-background px-2 py-1 text-[11px] text-foreground"
                      >
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() =>
                            setDraftProjectIds((prev) =>
                              prev.includes(project.id)
                                ? prev.filter((id) => id !== project.id)
                                : [...prev, project.id],
                            )
                          }
                        />
                        <span>{project.title}</span>
                      </label>
                    );
                  })}
                </div>
              )}
            </div>
          ) : null}
        </div>

        <div
          data-testid="leader-bindings-section"
          className="min-w-0 space-y-2 rounded-xl border border-border/70 bg-muted/25 px-3.5 py-3 text-xs"
        >
          <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
            <div className="min-w-0 flex-1">
              <div className="font-medium text-foreground">
                {isEn ? "Bound IM channels" : "已绑定的远程渠道"}
              </div>
              <p className="text-[11px] text-muted-foreground">
                {isEn
                  ? "Rebinding starts a fresh binding epoch for new messages while preserving historical ownership"
                  : "换绑后仅新消息路由至目标领航员，历史任务与暂停积压保留原领航员归属"}
              </p>
            </div>
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => void navigate({ to: "/settings/remote-connections" })}
            >
              <Link2Icon className="mr-1 size-3.5" aria-hidden="true" />
              {isEn ? "Add / Manage channels" : "管理 / 添加聊天软件"}
            </Button>
          </div>
          {overview.connections.length === 0 && missingBoundPlatforms.length === 0 ? (
            <p className="text-[11px] text-muted-foreground">
              {isEn ? "No IM channels bound to this Navigator yet." : "当前领航员暂未绑定任何聊天软件连接。"}
            </p>
          ) : (
            <div className="space-y-1.5 pt-1">
              {overview.connections.map((conn, idx) => {
                const connId = conn.id ?? `${conn.platform}-${idx}`;
                const isPairing = conn.lifecycleState === "pairing";
                const online = isConnectionStrictlyOnline(conn);
                const bridgeOwnerMismatch = Boolean(conn.syncPending && conn.leaderId && conn.leaderId !== leader.id);
                return (
                  <div
                    key={connId}
                    className="flex min-w-0 flex-wrap items-center justify-between gap-2 rounded-lg border border-border/70 bg-background/80 px-2.5 py-1.5"
                  >
                    <div className="flex min-w-0 flex-wrap items-center gap-2">
                      <span
                        className={
                          isPairing
                            ? "size-1.5 shrink-0 rounded-full bg-amber-500"
                            : online
                              ? "size-1.5 shrink-0 rounded-full bg-emerald-500"
                              : "size-1.5 shrink-0 rounded-[1.5px] bg-rose-500 ring-1 ring-rose-500/40"
                        }
                        aria-hidden="true"
                      />
                      <span className="font-medium text-foreground">
                        {navigatorChannelLabel(conn.platform, lang)}
                      </span>
                      {conn.botName ? (
                        <span className="truncate text-[11px] text-muted-foreground">{conn.botName}</span>
                      ) : null}
                      {isPairing ? (
                        <span
                          data-testid={`leader-conn-pairing-${connId}`}
                          className="rounded-full bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium text-amber-700 dark:text-amber-300"
                        >
                          {isEn ? "Awaiting claim" : "待认领"}
                        </span>
                      ) : !online ? (
                        <span className="rounded-full bg-rose-500/15 px-1.5 py-0.5 text-[10px] font-medium text-rose-700 dark:text-rose-300">
                          {isEn ? "Offline" : "离线"}
                        </span>
                      ) : null}
                      {conn.syncPending ? (
                        <span
                          data-testid={`leader-conn-sync-pending-${connId}`}
                          className="rounded-full bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium text-amber-700 dark:text-amber-300"
                        >
                          {isEn ? "Sync pending" : "同步中…"}
                        </span>
                      ) : null}
                      {bridgeOwnerMismatch ? (
                        <span className="text-[10px] text-amber-700/90 dark:text-amber-300/90">
                          {isEn
                            ? "Bridge still routing to previous Navigator until synced"
                            : "桥接同步完成前仍向原领航员投递"}
                        </span>
                      ) : null}
                    </div>
                    {conn.id && !isPairing && allLeaders.length > 1 ? (
                      <label className="flex min-w-0 items-center gap-1.5 text-[11px] text-muted-foreground">
                        <span className="shrink-0">{isEn ? "Assign to" : "换绑至"}</span>
                        <select
                          data-testid={`leader-rebind-select-${conn.id}`}
                          aria-label={isEn ? `Rebind ${conn.platform} connection` : `换绑 ${navigatorChannelLabel(conn.platform, lang)} 连接`}
                          value={conn.desiredLeaderId ?? leader.id}
                          disabled={busyActionKey === `rebind:${conn.id}` || busyActionKey === "archive"}
                          onChange={(event) => void handleRebindConnection(conn.id!, event.target.value)}
                          className="min-w-0 max-w-full rounded-md border border-input bg-background px-2 py-1 text-[11px] text-foreground"
                        >
                          {allLeaders.map((candidate) => (
                            <option key={candidate.leader.id} value={candidate.leader.id}>
                              {candidate.leader.name}
                            </option>
                          ))}
                        </select>
                      </label>
                    ) : null}
                  </div>
                );
              })}
              {missingBoundPlatforms.map((ch) => (
                <div
                  key={`offline-${ch.platform}`}
                  data-testid={`leader-bound-offline-${ch.platform}`}
                  className="flex min-w-0 flex-wrap items-center justify-between gap-2 rounded-lg border border-border/70 bg-background/60 px-2.5 py-1.5"
                >
                  <div className="flex min-w-0 items-center gap-2">
                    <span
                      className="size-1.5 shrink-0 rounded-[1.5px] bg-rose-500 ring-1 ring-rose-500/40"
                      aria-hidden="true"
                    />
                    <span className="font-medium text-foreground">{ch.label}</span>
                    <span className="rounded-full bg-rose-500/15 px-1.5 py-0.5 text-[10px] font-medium text-rose-700 dark:text-rose-300">
                      {isEn ? "Offline / live status unavailable" : "离线 / 实时状态不可用"}
                    </span>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>

        <div
          data-testid="leader-im-policy-section"
          className="min-w-0 space-y-3 rounded-xl border border-border/70 bg-muted/25 px-3.5 py-3 text-xs"
        >
          <div className="flex min-w-0 items-start gap-2">
            <ShieldCheckIcon className="mt-0.5 size-4 shrink-0 text-primary" aria-hidden="true" />
            <div className="min-w-0 flex-1">
              <div className="font-medium text-foreground">
                {isEn ? "IM delegation & progress reporting policy" : "IM 跨对话委派与进展汇报审批策略"}
              </div>
              <p className="text-[11px] text-muted-foreground">
                {isEn
                  ? "Restricted by default. Group chats strictly enforce capability attenuation and can never auto-delegate or read private memory."
                  : "默认最小权限：所有跨对话操作均需桌面确认；群聊遵循权限收窄原则，不可开启自动委派或读取私有记忆。"}
              </p>
            </div>
          </div>

          <div className="grid min-w-0 grid-cols-[repeat(auto-fit,minmax(min(100%,240px),1fr))] gap-3">
            <div className="min-w-0 space-y-2 rounded-lg border border-border/70 bg-background/80 p-3">
              <div className="font-medium text-foreground">
                {isEn ? "Owner DM (owner_dm)" : "我的私聊（Owner 私聊）"}
              </div>
              <label className="grid min-w-0 gap-1 text-[11px] text-muted-foreground">
                {isEn ? "Cross-thread delegation" : "跨对话委派审批"}
                <select
                  data-testid="im-policy-owner-dm-delegation"
                  aria-label={isEn ? "Owner DM delegation policy" : "私聊跨对话委派策略"}
                  value={draftImPolicy.ownerDm.delegationMode}
                  onChange={(e) => {
                    const mode = e.target.value as ImDelegationMode;
                    setDraftImPolicy((prev) => ({
                      ...prev,
                      ownerDm: {
                        ...prev.ownerDm,
                        delegationMode: mode,
                        allowedProjectIds: mode === "scoped_auto" ? prev.ownerDm.allowedProjectIds : [],
                      },
                    }));
                  }}
                  className="w-full min-w-0 max-w-full rounded-md border border-input bg-background px-2 py-1 text-xs text-foreground"
                >
                  <option value="always_ask">{isEn ? "Always ask on desktop (Default)" : "每次询问桌面确认（默认）"}</option>
                  <option value="scoped_auto">{isEn ? "Auto-allow status checks for selected folders" : "仅指定文件夹内免审批查进度"}</option>
                  <option value="deny">{isEn ? "Deny cross-thread queries & actions" : "禁止跨对话查询与跨群操作"}</option>
                </select>
              </label>
              {draftImPolicy.ownerDm.delegationMode === "scoped_auto" ? (
                <div data-testid="im-policy-owner-dm-projects" className="space-y-1 pt-1">
                  <div className="text-[11px] text-muted-foreground">
                    {isEn ? "Authorized folders for Owner DM auto-delegation:" : "允许私聊自动委派的文件夹："}
                  </div>
                  {allOwnerDmPolicyProjects.length === 0 ? (
                    <p className="text-[11px] text-muted-foreground">
                      {isEn ? "No folders available." : "暂无可选文件夹。"}
                    </p>
                  ) : (
                    <div className="flex flex-wrap gap-1.5">
                      {allOwnerDmPolicyProjects.map((project) => {
                        const checked = draftImPolicy.ownerDm.allowedProjectIds.includes(project.id);
                        return (
                          <label
                            key={project.id}
                            className="inline-flex cursor-pointer items-center gap-1 rounded border border-border bg-background px-2 py-0.5 text-[11px] text-foreground"
                          >
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={() =>
                                setDraftImPolicy((prev) => ({
                                  ...prev,
                                  ownerDm: {
                                    ...prev.ownerDm,
                                    allowedProjectIds: prev.ownerDm.allowedProjectIds.includes(project.id)
                                      ? prev.ownerDm.allowedProjectIds.filter((id) => id !== project.id)
                                      : [...prev.ownerDm.allowedProjectIds, project.id],
                                  },
                                }))
                              }
                            />
                            <span>{project.title}</span>
                          </label>
                        );
                      })}
                    </div>
                  )}
                </div>
              ) : null}
              <label className="grid min-w-0 gap-1 text-[11px] text-muted-foreground">
                {isEn ? "Progress reporting" : "进度汇报频率"}
                <select
                  data-testid="im-policy-owner-dm-report"
                  aria-label={isEn ? "Owner DM progress report mode" : "私聊进度汇报模式"}
                  value={draftImPolicy.ownerDm.progressReportMode}
                  onChange={(e) => {
                    const mode = e.target.value as ImProgressReportMode;
                    setDraftImPolicy((prev) => ({
                      ...prev,
                      ownerDm: { ...prev.ownerDm, progressReportMode: mode },
                    }));
                  }}
                  className="w-full min-w-0 max-w-full rounded-md border border-input bg-background px-2 py-1 text-xs text-foreground"
                >
                  <option value="completion_and_blocked">{isEn ? "Completion & blocked only (Default)" : "仅回报完成与阻塞（默认）"}</option>
                  <option value="phase_summary">{isEn ? "Live phase summaries" : "实时回报阶段进展"}</option>
                  <option value="silent">{isEn ? "Final reply only (Silent)" : "静默（仅发送最终结果）"}</option>
                </select>
              </label>
            </div>

            <div className="min-w-0 space-y-2 rounded-lg border border-border/70 bg-background/80 p-3">
              <div className="font-medium text-foreground">
                {isEn ? "Group chats (group)" : "群聊（受限受众）"}
              </div>
              <label className="grid min-w-0 gap-1 text-[11px] text-muted-foreground">
                {isEn ? "Cross-thread delegation" : "跨对话委派审批"}
                <select
                  data-testid="im-policy-group-delegation"
                  aria-label={isEn ? "Group delegation policy" : "群聊跨对话委派策略"}
                  value={draftImPolicy.group.delegationMode}
                  onChange={(e) => {
                    const mode: ImDelegationMode = e.target.value === "deny" ? "deny" : "always_ask";
                    setDraftImPolicy((prev) => ({
                      ...prev,
                      group: { ...prev.group, delegationMode: mode, allowedProjectIds: [] },
                    }));
                  }}
                  className="w-full min-w-0 max-w-full rounded-md border border-input bg-background px-2 py-1 text-xs text-foreground"
                >
                  <option value="always_ask">{isEn ? "Always ask on desktop (Default)" : "每次询问桌面确认（默认）"}</option>
                  <option value="deny">{isEn ? "Deny cross-thread delegation" : "禁止跨对话委派"}</option>
                </select>
              </label>
              <label className="grid min-w-0 gap-1 text-[11px] text-muted-foreground">
                {isEn ? "Progress reporting" : "进度汇报频率"}
                <select
                  data-testid="im-policy-group-report"
                  aria-label={isEn ? "Group progress report mode" : "群聊进度汇报模式"}
                  value={draftImPolicy.group.progressReportMode}
                  onChange={(e) => {
                    const mode = e.target.value as ImProgressReportMode;
                    setDraftImPolicy((prev) => ({
                      ...prev,
                      group: { ...prev.group, progressReportMode: mode },
                    }));
                  }}
                  className="w-full min-w-0 max-w-full rounded-md border border-input bg-background px-2 py-1 text-xs text-foreground"
                >
                  <option value="completion_and_blocked">{isEn ? "Completion & blocked only (Default)" : "仅回报完成与阻塞（默认）"}</option>
                  <option value="phase_summary">{isEn ? "Live phase summaries" : "实时回报阶段进展"}</option>
                  <option value="silent">{isEn ? "Final reply only (Silent)" : "静默（仅发送最终结果）"}</option>
                </select>
              </label>
            </div>
          </div>
        </div>

        {diagnosticsFallback ? (
          <div
            data-testid="leader-diagnostics-fallback-box"
            className="space-y-1.5 rounded-xl border border-border bg-muted/30 p-3 text-xs"
          >
            <div className="flex items-center justify-between gap-2">
              <span className="font-medium text-foreground">
                {isEn ? "Redacted diagnostics (select and copy)" : "脱敏诊断信息（请全选手动复制）"}
              </span>
              <button
                type="button"
                onClick={() => setDiagnosticsFallback("")}
                className="text-[11px] text-muted-foreground hover:text-foreground"
              >
                {isEn ? "Dismiss" : "关闭"}
              </button>
            </div>
            <textarea
              data-testid="leader-diagnostics-fallback"
              readOnly
              rows={4}
              value={diagnosticsFallback}
              onFocus={(event) => event.currentTarget.select()}
              className="w-full rounded-lg border border-input bg-background p-2 font-mono text-[11px] text-foreground"
            />
          </div>
        ) : null}

        <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="xtwork-press"
              disabled={busyActionKey === "reset-session" || busyActionKey === "archive"}
              onClick={() => void handleResetSession()}
            >
              {busyActionKey === "reset-session" ? (
                <Loader2Icon className="mr-1 size-3.5 motion-safe:animate-spin" aria-hidden="true" />
              ) : (
                <RotateCcwIcon className="mr-1 size-3.5" aria-hidden="true" />
              )}
              {isEn ? "Reset context" : "重置对话"}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="xtwork-press"
              disabled={busyActionKey === "copy-diagnostics"}
              onClick={() => void handleCopyDiagnostics()}
            >
              {busyActionKey === "copy-diagnostics" ? (
                <Loader2Icon className="mr-1 size-3.5 motion-safe:animate-spin" aria-hidden="true" />
              ) : (
                <ClipboardCopyIcon className="mr-1 size-3.5" aria-hidden="true" />
              )}
              {isEn ? "Copy diagnostics" : "复制脱敏诊断"}
            </Button>
          </div>
          <Button
            type="submit"
            size="sm"
            className="xtwork-press"
            disabled={busyActionKey === "save-config" || busyActionKey === "archive" || !draftName.trim()}
          >
            {busyActionKey === "save-config" ? (
              <Loader2Icon className="mr-1 size-3.5 motion-safe:animate-spin" aria-hidden="true" />
            ) : null}
            {isEn ? "Save settings" : "保存设置"}
          </Button>
        </div>

        {!isDefaultNavigator ? (
          <div
            data-testid="leader-danger-zone"
            className="space-y-2 border-t border-destructive/25 pt-3 text-xs"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="min-w-0 flex-1">
                <div className="font-medium text-destructive">
                  {isEn ? "Danger zone" : "危险操作"}
                </div>
                <p className="text-[11px] text-muted-foreground">
                  {overview.pausedPending.length > 0
                    ? isEn
                      ? "Resolve queued paused messages in Needs You before archiving."
                      : "请先在「待你处理」中处理暂停积压消息后再归档。"
                    : isEn
                      ? "Archiving stops this Navigator from accepting new work; historical threads stay readable."
                      : "归档后该领航员不再接单，历史消息仍保留可查。"}
                </p>
              </div>
              {!confirmingArchive ? (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  data-testid="leader-archive-button"
                  disabled={busyActionKey === "archive" || overview.pausedPending.length > 0}
                  title={
                    overview.pausedPending.length > 0
                      ? isEn
                        ? "Resolve queued paused messages in Needs You before archiving"
                        : "请先在「待你处理」中处理暂停积压消息后再归档"
                      : undefined
                  }
                  onClick={() => setConfirmingArchive(true)}
                  className="xtwork-press border-destructive/40 text-destructive hover:bg-destructive/10"
                >
                  <ArchiveIcon className="mr-1 size-3.5" aria-hidden="true" />
                  {isEn ? "Archive Navigator" : "归档领航员"}
                </Button>
              ) : null}
            </div>

            {confirmingArchive ? (
              <div
                data-testid="leader-archive-confirm-box"
                className="space-y-2 rounded-xl border border-destructive/35 bg-destructive/5 p-3"
              >
                <p className="text-xs text-foreground">
                  {archiveAffectedChannels.length > 0
                    ? isEn
                      ? `Confirm archiving "${leader.name}"? Bound channels (${archiveAffectedChannels.join(", ")}) will be handed over to "${defaultLeaderName}" for new messages.`
                      : `确认归档「${leader.name}」？已绑定的渠道（${archiveAffectedChannels.join("、")}）将立即换绑并移交给默认领航员「${defaultLeaderName}」承接新消息。`
                    : isEn
                      ? `Confirm archiving "${leader.name}"? It will no longer appear in the active Navigator list.`
                      : `确认归档「${leader.name}」？归档后将从活跃领航员列表中移除。`}
                </p>
                <div className="flex flex-wrap items-center justify-end gap-2">
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="xtwork-press"
                    data-testid="leader-archive-cancel"
                    disabled={busyActionKey === "archive"}
                    onClick={() => setConfirmingArchive(false)}
                  >
                    {isEn ? "Cancel" : "取消"}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="destructive"
                    className="xtwork-press"
                    data-testid="leader-archive-confirm"
                    disabled={busyActionKey === "archive" || overview.pausedPending.length > 0}
                    onClick={() => void handleArchiveNavigator()}
                  >
                    {busyActionKey === "archive" ? (
                      <Loader2Icon className="mr-1 size-3.5 motion-safe:animate-spin" aria-hidden="true" />
                    ) : null}
                    {isEn ? "Confirm archive" : "确认归档"}
                  </Button>
                </div>
              </div>
            ) : null}
          </div>
        ) : null}
      </form>
    </div>
  ) : null;

  const hasDrawer = expanded || configOpen;

  const drawersContent =
    renderHeader ? (
      hasDrawer ? (
        <div className="relative z-30 h-0 shrink-0">
          <div className="absolute inset-x-3 top-0 z-30 sm:inset-x-5">
            {activePanel}
          </div>
        </div>
      ) : inlineErrorBanner ? (
        <div className="shrink-0 px-3 pb-1.5 sm:px-5">{inlineErrorBanner}</div>
      ) : null
    ) : activePanel || inlineErrorBanner ? (
      <div className="mt-2">
        {hasDrawer ? activePanel : inlineErrorBanner}
      </div>
    ) : null;

  if (renderHeader) {
    return (
      <>
        {renderHeader(headerRow)}
        {drawersContent}
      </>
    );
  }

  return (
    <section className="w-full px-3 py-1.5 sm:px-5">
      {headerRow}
      {drawersContent}
    </section>
  );
}
