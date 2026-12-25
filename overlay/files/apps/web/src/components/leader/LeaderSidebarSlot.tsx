import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type FormEvent } from "react";
import { useNavigate, useRouterState } from "@tanstack/react-router";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  CrownIcon,
  DicesIcon,
  EllipsisIcon,
  FolderIcon,
  Link2Icon,
  Loader2Icon,
  PauseCircleIcon,
  PlusIcon,
  RefreshCwIcon,
  RotateCwIcon,
  XIcon,
} from "lucide-react";
import { ThreadId, type EnvironmentId } from "@t3tools/contracts";
import { useProjects, useQuietThreadShells } from "../../state/entities";
import { usePrimaryEnvironmentId } from "../../state/environments";
import { useUiStateStore } from "../../uiStateStore";
import {
  TrazoSticker,
  findCuratedTrazoSticker,
} from "../../vendor/brand-assets/trazo.mjs";
import { resolveThreadLastVisitedAt } from "../Sidebar.logic";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { useDelayedBusy } from "../xtwork/useDelayedBusy";
import { formatXtworkError } from "../xtwork/xtworkErrorMessages";
import "../xtwork/xtworkBrand.css";
import "../xtwork/xtworkMotion.css";
import {
  emitNavigatorsChanged,
  leaderApiRequest,
  leaderRequest,
  matchNavigatorRoleTemplate,
  useNavigatorLang,
  type CreatePrimaryLeaderResponse,
  type DispatchedWorkThreadSummary,
  type LeaderListItem,
  type LeaderProfile,
  type NavigatorLang,
  type NavigatorRoleTemplate,
} from "./leaderTypes";
import {
  acknowledgeLeaderCompletion,
  beginLeaderThreadOpen,
  fetchDispatchedWorkThreads,
  fetchLeaderDirectory,
  fetchPrimaryLeaderState,
  readLeaderCompletionState,
  readLeaderDirectorySnapshot,
  setPrimaryLeaderState,
  subscribeLeaderCompletion,
  syncLeaderCompletionSignals,
  upsertDirectoryLeader,
  useLeaderDirectory,
} from "./leaderDirectoryStore";
import { createClientRequestId } from "./leaderWorkCardsStore";
import { AssignTaskDialog } from "./AssignTaskDialog";
import { PromoteToNavigatorDialog } from "./PromoteToNavigatorDialog";
import {
  NavigatorRoleTemplatePicker,
  applyNavigatorRoleTemplateSelection,
} from "./NavigatorRoleTemplatePicker";
import {
  INITIAL_LEADER_COMPLETION_STATE,
  extractActiveRouteThreadId,
  extractPinnedThreadSignal,
  isLightAvatarBodyColor,
  parseNavigatorAvatar,
  parseServerCompletedKey,
  parseTimestampMs,
  pickRandomNavigatorAvatar,
  pickRandomNavigatorName,
  resolveLeaderCompletionPresentation,
  resolveNavigatorBoundChannels,
  type LeaderCompletionSignals,
  type LeaderSubordinateThreadSignal,
  type NavigatorThreadSignal,
  type NavigatorWorkSignals,
} from "./navigatorAvatarModel";
import { NavigatorBotAvatar, useNavigatorAvatarPresentation } from "./NavigatorBotAvatar";

const EXCLAMATION_STICKER = findCuratedTrazoSticker("exclamation-mark");
const EMPTY_SUBORDINATE_THREADS: readonly LeaderSubordinateThreadSignal[] = [];

function resolveLastVisitedTimestampMs(
  environmentId: EnvironmentId | null | undefined,
  threadId: string | null | undefined,
  shell: EnvironmentThreadShell | undefined,
  localLastVisitedAtById: Readonly<Record<string, string>>,
): number | null {
  if (!threadId) return null;
  const scopedKey = environmentId
    ? scopedThreadKey(scopeThreadRef(environmentId, ThreadId.make(threadId)))
    : null;
  const localLastVisitedAt = scopedKey ? localLastVisitedAtById[scopedKey] : undefined;
  const resolved = resolveThreadLastVisitedAt(shell?.lastVisitedAt, localLastVisitedAt);
  return parseTimestampMs(resolved);
}

function buildSubordinateThreadSignal(
  meta: DispatchedWorkThreadSummary,
  shell: EnvironmentThreadShell | undefined,
  lastVisitedAtMs: number | null,
): LeaderSubordinateThreadSignal {
  if (shell) {
    const signal = extractPinnedThreadSignal(shell);
    const effectiveStatus =
      typeof signal.runtimeStatus === "string" && signal.runtimeStatus.length > 0
        ? signal.runtimeStatus
        : typeof signal.status === "string" && signal.status.length > 0
          ? signal.status
          : null;
    const runId =
      typeof signal.latestRunId === "string" && signal.latestRunId.trim().length > 0
        ? signal.latestRunId.trim()
        : null;
    const awaitsBg =
      signal.hasAwaitedBackgroundWork === true ||
      (signal.status === "completed" && signal.runtimeStatus === "idle");
    const isFailed =
      effectiveStatus === "failed" ||
      signal.status === "failed" ||
      signal.latestRunStatus === "failed" ||
      meta.status === "blocked" ||
      meta.outcomeKind === "failed" ||
      meta.outcomeKind === "needs_user";
    const isStopped =
      signal.latestRunStopRequested === true ||
      signal.latestRunStatus === "interrupted" ||
      signal.latestRunStatus === "cancelled" ||
      meta.status === "cancelled" ||
      meta.outcomeKind === "stopped";
    if (isFailed) {
      return {
        threadId: meta.threadId,
        originThreadId: meta.originThreadId,
        status: "failed",
        completionKey: null,
        completedAtMs: null,
        lastVisitedAtMs,
      };
    }
    if (isStopped) {
      return {
        threadId: meta.threadId,
        originThreadId: meta.originThreadId,
        status: "stopped",
        completionKey: null,
        completedAtMs: null,
        lastVisitedAtMs,
      };
    }
    if (effectiveStatus === "completed" && runId !== null && !awaitsBg) {
      return {
        threadId: meta.threadId,
        originThreadId: meta.originThreadId,
        status: "completed",
        completionKey: `thread:${meta.threadId}:${runId}`,
        completedAtMs: parseTimestampMs(signal.latestRunCompletedAt ?? shell.latestRun?.completedAt),
        lastVisitedAtMs,
      };
    }
    return {
      threadId: meta.threadId,
      originThreadId: meta.originThreadId,
      status: "active",
      completionKey: null,
      completedAtMs: null,
      lastVisitedAtMs,
    };
  }

  if (meta.status === "cancelled" || meta.outcomeKind === "stopped") {
    return {
      threadId: meta.threadId,
      originThreadId: meta.originThreadId,
      status: "stopped",
      completionKey: null,
      completedAtMs: null,
      lastVisitedAtMs,
    };
  }
  if (
    meta.status === "blocked" ||
    meta.outcomeKind === "failed" ||
    meta.outcomeKind === "needs_user"
  ) {
    return {
      threadId: meta.threadId,
      originThreadId: meta.originThreadId,
      status: "failed",
      completionKey: null,
      completedAtMs: null,
      lastVisitedAtMs,
    };
  }
  if (meta.status === "done" && (meta.outcomeKind === null || meta.outcomeKind === "completed")) {
    return {
      threadId: meta.threadId,
      originThreadId: meta.originThreadId,
      status: "completed",
      completionKey: `work-done:${meta.threadId}:${meta.taskId}`,
      completedAtMs: null,
      lastVisitedAtMs,
      baselineOnly: true,
    };
  }
  return {
    threadId: meta.threadId,
    originThreadId: meta.originThreadId,
    status: "active",
    completionKey: null,
    completedAtMs: null,
    lastVisitedAtMs,
  };
}

export interface LeaderSidebarSlotProps {
  readonly onOpenThread?: (environmentId: EnvironmentId, threadId: string) => void;
  readonly availableProjects?: readonly { readonly id: string; readonly title: string }[];
}

interface LeaderSidebarRowProps {
  readonly item: LeaderListItem;
  readonly isPrimary: boolean;
  readonly pinnedThread: NavigatorThreadSignal | null;
  readonly pinnedLastVisitedAtMs: number | null;
  readonly subordinateThreads: readonly LeaderSubordinateThreadSignal[];
  readonly filteredCompletedKey: string | null;
  readonly filteredCompletedAtMs: number | null;
  readonly filteredCompletedLastVisitedAtMs: number | null;
  readonly activeRouteThreadId: string | null;
  readonly isPageVisible: boolean;
  readonly isActiveRoute: boolean;
  readonly isOpening?: boolean;
  readonly disabled: boolean;
  readonly actionBusy: boolean;
  readonly lang: NavigatorLang;
  readonly onOpen: (leaderId: string) => void;
  readonly onSetPrimary: (leaderId: string) => void;
  readonly onEditDefaultProject: (leaderId: string) => void;
}

function LeaderSidebarRow({
  item,
  isPrimary,
  pinnedThread,
  pinnedLastVisitedAtMs,
  subordinateThreads,
  filteredCompletedKey,
  filteredCompletedAtMs,
  filteredCompletedLastVisitedAtMs,
  activeRouteThreadId,
  isPageVisible,
  isActiveRoute,
  isOpening = false,
  disabled,
  actionBusy,
  lang,
  onOpen,
  onSetPrimary,
  onEditDefaultProject,
}: LeaderSidebarRowProps) {
  const isPaused = item.leader.status === "paused";
  const isActiveLeader = item.leader.status === "active";
  const isEn = lang === "en";
  const [rowHovered, setRowHovered] = useState(false);
  const [rowMenuOpen, setRowMenuOpen] = useState(false);
  const [completionNowMs, setCompletionNowMs] = useState(() => Date.now());
  const showOpeningSpinner = useDelayedBusy(isOpening, { delayMs: 120, minVisibleMs: 320 });
  const boundChannels = useMemo(
    () =>
      resolveNavigatorBoundChannels({
        connections: item.connections,
        boundPlatforms: item.boundPlatforms,
        bindings: item.bindings,
        lang,
      }),
    [item.connections, item.boundPlatforms, item.bindings, lang],
  );
  const awarenessScopeKey = useMemo(
    () => JSON.stringify(item.leader.awarenessScope),
    [item.leader.awarenessScope],
  );
  const signals = useMemo<NavigatorWorkSignals>(
    () => ({
      leaderStatus: item.leader.status,
      pinnedThread,
      runningCount: item.runningCount,
      startingCount: item.startingCount,
      waitingCount: item.waitingCount,
      failedCount: item.failedCount,
      pendingApprovalCount: item.pendingApprovalCount,
      pausedPendingCount: item.pausedPendingCount,
      needsYouCount: item.needsYouCount,
      latestCompletedKey: filteredCompletedKey,
      latestCompletedAtMs: filteredCompletedAtMs,
      awarenessScopeKey,
    }),
    [item, pinnedThread, filteredCompletedKey, filteredCompletedAtMs, awarenessScopeKey],
  );
  const presentation = useNavigatorAvatarPresentation(signals);

  const completionSignals = useMemo<LeaderCompletionSignals>(
    () => ({
      leaderId: item.leader.id,
      pinnedThreadId: item.leader.pinnedThreadId,
      pinnedThread,
      pinnedLastVisitedAtMs,
      subordinateThreads,
      latestCompletedKey: filteredCompletedKey,
      latestCompletedAtMs: filteredCompletedAtMs,
      latestCompletedLastVisitedAtMs: filteredCompletedLastVisitedAtMs,
      awarenessScopeKey,
      activeRouteThreadId,
      isPageVisible,
    }),
    [
      item.leader.id,
      item.leader.pinnedThreadId,
      pinnedThread,
      pinnedLastVisitedAtMs,
      subordinateThreads,
      filteredCompletedKey,
      filteredCompletedAtMs,
      filteredCompletedLastVisitedAtMs,
      awarenessScopeKey,
      activeRouteThreadId,
      isPageVisible,
    ],
  );
  const latestCompletionSignalsRef = useRef(completionSignals);
  latestCompletionSignalsRef.current = completionSignals;

  const completionState = useSyncExternalStore(
    subscribeLeaderCompletion,
    () => readLeaderCompletionState(item.leader.id),
    () => INITIAL_LEADER_COMPLETION_STATE,
  );

  useEffect(() => {
    const now = Date.now();
    setCompletionNowMs(now);
    syncLeaderCompletionSignals(completionSignals, now);
  }, [completionSignals]);

  const completionPresentation = resolveLeaderCompletionPresentation(
    completionState,
    completionNowMs,
  );

  useEffect(() => {
    if (completionPresentation.nextWakeMs === null) return;
    const delay = Math.max(16, completionPresentation.nextWakeMs + 20);
    const timer = setTimeout(() => {
      const now = Date.now();
      setCompletionNowMs(now);
      syncLeaderCompletionSignals(latestCompletionSignalsRef.current, now);
    }, delay);
    return () => clearTimeout(timer);
  }, [completionPresentation.nextWakeMs, completionState]);

  return (
    <div
      data-testid={`leader-row-${item.leader.id}`}
      data-primary={isPrimary ? "true" : "false"}
      className="group/leader-row relative flex items-center gap-0.5"
    >
      <button
        type="button"
        data-testid={`leader-slot-${item.leader.id}`}
        data-completion-phase={completionPresentation.phase}
        data-completion-mode={completionPresentation.mode}
        data-completion-sweep-nonce={String(completionPresentation.sweepNonce)}
        disabled={disabled}
        onPointerEnter={(event) => {
          if (event.pointerType === "mouse") {
            setRowHovered(true);
          }
        }}
        onPointerLeave={() => {
          setRowHovered(false);
        }}
        onClick={() => onOpen(item.leader.id)}
        className={`xtwork-press group relative flex min-w-0 flex-1 items-center gap-2.5 rounded-xl px-2 py-2 text-left transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60 ${
          isActiveRoute
            ? "bg-sidebar-accent text-sidebar-accent-foreground"
            : "text-sidebar-foreground hover:bg-sidebar-row-hover"
        }`}
      >
        {completionPresentation.showOutline ? (
          <span
            aria-hidden="true"
            data-testid={`leader-completion-outline-${item.leader.id}`}
            className="xtwork-leader-complete-outline"
          />
        ) : null}
        {completionPresentation.showMarquee ? (
          <span
            key={completionPresentation.sweepNonce}
            aria-hidden="true"
            data-testid={`leader-completion-marquee-${item.leader.id}`}
            data-completion-mode={completionPresentation.mode}
            className="xtwork-leader-complete-marquee"
          />
        ) : null}
        <span className="relative flex size-8 shrink-0 items-center justify-center">
          <NavigatorBotAvatar
            avatar={item.leader.avatar}
            leaderId={item.leader.id}
            state={presentation.state}
            mood={presentation.mood}
            activeHover={rowHovered}
            size={30}
            testId={`leader-avatar-${item.leader.id}`}
          />
          {completionPresentation.showSticker && EXCLAMATION_STICKER ? (
            <span
              aria-hidden="true"
              data-testid={`leader-completion-sticker-${item.leader.id}`}
              data-sticker-id={EXCLAMATION_STICKER.id}
              className="xtwork-leader-complete-sticker pointer-events-none absolute -top-1 -right-1.5 z-10 inline-flex items-center justify-center"
            >
              <TrazoSticker
                def={EXCLAMATION_STICKER.def}
                size={16}
                rotate={16}
                className="xtwork-brand-sticker"
              />
            </span>
          ) : null}
        </span>

        <span className="min-w-0 flex-1">
          <span className="flex items-center gap-1.5">
            <span className="truncate text-[13px] font-medium leading-tight">
              {item.leader.name}
            </span>
            {isPrimary ? (
              <span
                data-testid={`leader-primary-badge-${item.leader.id}`}
                className="inline-flex shrink-0 items-center rounded bg-primary/12 px-1.5 py-0.5 text-[10px] font-medium leading-none text-primary"
              >
                {isEn ? "Chief" : "总主管"}
              </span>
            ) : null}
            {isPaused ? (
              <PauseCircleIcon className="size-3.5 shrink-0 text-amber-500" aria-hidden="true" />
            ) : null}
          </span>
          {boundChannels.length > 0 ? (
            <span
              data-testid={`leader-channels-${item.leader.id}`}
              className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] leading-tight text-sidebar-muted-foreground"
            >
              {boundChannels.map((ch) => (
                <span
                  key={ch.platform}
                  data-testid={`leader-channel-${item.leader.id}-${ch.platform}`}
                  data-online={ch.online ? "true" : "false"}
                  title={`${ch.label} · ${ch.online ? (isEn ? "Online" : "在线") : isEn ? "Offline" : "离线"}`}
                  className="inline-flex items-center gap-1 truncate"
                >
                  <span
                    data-testid={`leader-channel-dot-${item.leader.id}-${ch.platform}`}
                    className={
                      ch.online
                        ? "size-1.5 shrink-0 rounded-full bg-emerald-500"
                        : "size-1.5 shrink-0 rounded-[1.5px] bg-rose-500 ring-1 ring-rose-500/40"
                    }
                    aria-hidden="true"
                  />
                  <span className="truncate">{ch.label}</span>
                  <span className="sr-only">
                    {ch.online ? (isEn ? " online" : " 在线") : isEn ? " offline" : " 离线"}
                  </span>
                </span>
              ))}
            </span>
          ) : null}
        </span>

        {showOpeningSpinner ? (
          <Loader2Icon
            className="size-3.5 shrink-0 motion-safe:animate-spin text-sidebar-muted-foreground"
            aria-hidden="true"
          />
        ) : null}

        {completionPresentation.showSticker ? (
          <span className="sr-only">
            {isEn ? "Has newly completed result" : "有新完成的结果"}
          </span>
        ) : null}

        {item.needsYouCount > 0 ? (
          <>
            <span
              data-testid={`leader-needs-you-badge-${item.leader.id}`}
              title={isEn ? `${item.needsYouCount} items need you` : `${item.needsYouCount} 项待处理`}
              aria-hidden="true"
              className="xtwork-tabular inline-flex h-5 min-w-5 shrink-0 items-center justify-center rounded-md bg-sidebar-border/65 px-1.5 text-[11px] font-semibold tabular-nums text-sidebar-foreground"
            >
              {item.needsYouCount}
            </span>
            <span className="sr-only">
              {isEn ? `${item.needsYouCount} items need you` : `${item.needsYouCount} 项待处理`}
            </span>
          </>
        ) : null}
      </button>

      {item.leader.status !== "archived" ? (
        <Menu open={rowMenuOpen} onOpenChange={setRowMenuOpen}>
          <MenuTrigger
            render={
              <button
                type="button"
                data-testid={`leader-row-actions-${item.leader.id}`}
                disabled={actionBusy}
                aria-label={isEn ? `Actions for ${item.leader.name}` : `管理「${item.leader.name}」`}
                title={isEn ? `Actions for ${item.leader.name}` : `管理「${item.leader.name}」`}
                className={`xtwork-press inline-flex size-6 shrink-0 items-center justify-center rounded-md text-sidebar-muted-foreground transition-opacity hover:bg-sidebar-row-hover hover:text-sidebar-foreground focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                  rowMenuOpen ? "opacity-100" : "opacity-0 group-hover/leader-row:opacity-100"
                }`}
              />
            }
          >
            <EllipsisIcon className="size-3.5" aria-hidden="true" />
          </MenuTrigger>
          <MenuPopup
            data-testid={`leader-row-menu-${item.leader.id}`}
            align="end"
            side="bottom"
            sideOffset={4}
            className="w-44"
          >
            {!isPrimary && isActiveLeader ? (
              <MenuItem
                data-testid={`leader-set-primary-${item.leader.id}`}
                onClick={() => onSetPrimary(item.leader.id)}
              >
                <CrownIcon aria-hidden="true" />
                {isEn ? "Set as Chief" : "设为总主管"}
              </MenuItem>
            ) : null}
            <MenuItem
              data-testid={`leader-edit-default-project-${item.leader.id}`}
              onClick={() => onEditDefaultProject(item.leader.id)}
            >
              <FolderIcon aria-hidden="true" />
              {isEn ? "Default project" : "设置默认项目"}
            </MenuItem>
          </MenuPopup>
        </Menu>
      ) : null}
    </div>
  );
}

export function LeaderSidebarSlot({
  onOpenThread,
  availableProjects,
}: LeaderSidebarSlotProps) {
  const desktop = typeof window !== "undefined" && Boolean(window.desktopBridge);
  const lang = useNavigatorLang();
  const isEn = lang === "en";
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const storeProjects = useProjects();
  const threadShells = useQuietThreadShells();
  const threadLastVisitedAtById = useUiStateStore((state) => state.threadLastVisitedAtById);
  const navigate = useNavigate();
  const pathname = useRouterState({ select: (state) => state.location.pathname });
  const [isPageVisible, setIsPageVisible] = useState(
    () => typeof document === "undefined" || document.visibilityState !== "hidden",
  );
  const {
    primaryLeaderId,
    items: leaders,
    leaderByPinnedThreadId,
    workTaskByThreadId,
    loaded: hasLoaded,
  } = useLeaderDirectory();
  const [loadError, setLoadError] = useState("");
  const [openError, setOpenError] = useState("");
  const [openingId, setOpeningId] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [newName, setNewName] = useState("");
  const [autoFilledName, setAutoFilledName] = useState<string | null>(null);
  const [newAvatar, setNewAvatar] = useState(() => pickRandomNavigatorAvatar().encoded);
  const [createAvatarPopKey, setCreateAvatarPopKey] = useState(0);
  const [newRole, setNewRole] = useState("");
  const [newDefaultProjectId, setNewDefaultProjectId] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [createError, setCreateError] = useState("");
  const [actionBusyId, setActionBusyId] = useState<string | null>(null);
  const [editingProjectLeaderId, setEditingProjectLeaderId] = useState<string | null>(null);
  const [editingProjectValue, setEditingProjectValue] = useState<string>("");
  const refreshAfterCreateRef = useRef(false);
  const createSubmitEpochRef = useRef(0);
  const createAsFirstPrimaryRef = useRef(false);
  const createClientRequestIdRef = useRef<string>(createClientRequestId("sidebar-primary"));
  const fetchNowRef = useRef<(() => void) | null>(null);

  const selectableProjects = useMemo(() => {
    if (availableProjects) return availableProjects;
    return storeProjects
      .filter(
        (project) =>
          (!primaryEnvironmentId || project.environmentId === primaryEnvironmentId) &&
          project.archivedAt === null &&
          !project.isScratch,
      )
      .map((project) => ({ id: project.id, title: project.title }));
  }, [availableProjects, storeProjects, primaryEnvironmentId]);

  const sortedLeaders = useMemo(() => {
    if (!primaryLeaderId || leaders.length <= 1) return leaders;
    const primaryIndex = leaders.findIndex(
      (item) => item.leader.id === primaryLeaderId && item.leader.status !== "archived",
    );
    if (primaryIndex <= 0) return leaders;
    const primaryItem = leaders[primaryIndex]!;
    return [primaryItem, ...leaders.slice(0, primaryIndex), ...leaders.slice(primaryIndex + 1)];
  }, [leaders, primaryLeaderId]);

  const rawThreadShellById = useMemo(() => {
    const map = new Map<string, EnvironmentThreadShell>();
    for (const shell of threadShells) {
      if (primaryEnvironmentId && shell.environmentId !== primaryEnvironmentId) continue;
      map.set(shell.id, shell);
    }
    return map;
  }, [threadShells, primaryEnvironmentId]);

  const threadShellById = useMemo(() => {
    const map = new Map<string, NavigatorThreadSignal>();
    for (const [id, shell] of rawThreadShellById.entries()) {
      map.set(id, extractPinnedThreadSignal(shell));
    }
    return map;
  }, [rawThreadShellById]);

  const subordinateThreadsByLeaderId = useMemo(() => {
    const grouped = new Map<string, LeaderSubordinateThreadSignal[]>();
    for (const meta of workTaskByThreadId.values()) {
      const ownerId = meta.assigneeLeaderId || meta.originLeaderId;
      if (!ownerId) continue;
      const shell = rawThreadShellById.get(meta.threadId);
      const lastVisitedAtMs = resolveLastVisitedTimestampMs(
        primaryEnvironmentId,
        meta.threadId,
        shell,
        threadLastVisitedAtById,
      );
      const signal = buildSubordinateThreadSignal(meta, shell, lastVisitedAtMs);
      const list = grouped.get(ownerId);
      if (list) list.push(signal);
      else grouped.set(ownerId, [signal]);
    }
    return grouped;
  }, [workTaskByThreadId, rawThreadShellById, primaryEnvironmentId, threadLastVisitedAtById]);

  const activeRouteThreadId = useMemo(
    () => extractActiveRouteThreadId(pathname, primaryEnvironmentId),
    [pathname, primaryEnvironmentId],
  );

  useEffect(() => {
    if (typeof document === "undefined") return;
    const onVisibilityChange = () => {
      setIsPageVisible(document.visibilityState !== "hidden");
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, []);

  const usedShapeIds = useMemo(
    () => leaders.map((item) => parseNavigatorAvatar(item.leader.avatar, item.leader.id).shapeId),
    [leaders],
  );

  const createAvatarLight = isLightAvatarBodyColor(parseNavigatorAvatar(newAvatar).color);
  const selectedTemplateId = useMemo(
    () => matchNavigatorRoleTemplate(newRole)?.id ?? null,
    [newRole],
  );

  useEffect(() => {
    if (!desktop) return;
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
        void runFetch();
      }, 3000);
    };

    const runFetch = async () => {
      if (controller.signal.aborted) return;
      if (inFlight) {
        rerunRequested = true;
        return;
      }
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      inFlight = true;
      const afterCreate = refreshAfterCreateRef.current;
      refreshAfterCreateRef.current = false;
      try {
        await fetchLeaderDirectory(controller.signal);
        if (!controller.signal.aborted) {
          setLoadError("");
          void fetchPrimaryLeaderState(controller.signal).catch(() => undefined);
          void fetchDispatchedWorkThreads(controller.signal).catch(() => undefined);
        }
      } catch (cause) {
        if (!controller.signal.aborted) {
          const detail = formatXtworkError(cause, {
            lang,
            fallback: isEn ? "Failed to load Navigators." : "加载领航员列表失败。",
          });
          setLoadError(
            afterCreate
              ? isEn
                ? `Navigator created, but refreshing the list failed: ${detail}`
                : `领航员已创建，但刷新列表失败：${detail}`
              : detail,
          );
        }
      }
      inFlight = false;
      if (!controller.signal.aborted) {
        if (rerunRequested) {
          rerunRequested = false;
          void runFetch();
        } else {
          scheduleNext();
        }
      }
    };

    const onChanged = () => {
      void runFetch();
    };
    const onVisibility = () => {
      if (isHidden()) {
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
      } else {
        void runFetch();
      }
    };
    fetchNowRef.current = () => {
      void runFetch();
    };
    window.addEventListener("xtwork:leaders-changed", onChanged);
    document.addEventListener("visibilitychange", onVisibility);
    void runFetch();
    return () => {
      fetchNowRef.current = null;
      window.removeEventListener("xtwork:leaders-changed", onChanged);
      document.removeEventListener("visibilitychange", onVisibility);
      controller.abort();
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [desktop, isEn, lang]);

  if (!desktop) return null;
  if (!hasLoaded && leaders.length === 0 && !loadError && !creating) {
    return (
      <>
        <PromoteToNavigatorDialog />
        <AssignTaskDialog />
      </>
    );
  }

  function openCreateForm() {
    createSubmitEpochRef.current += 1;
    createAsFirstPrimaryRef.current = primaryLeaderId === null && leaders.length === 0;
    createClientRequestIdRef.current = createClientRequestId("sidebar-primary");
    const picked = pickRandomNavigatorAvatar({ usedAvatarIds: usedShapeIds });
    setNewName("");
    setAutoFilledName(null);
    setNewRole("");
    setNewDefaultProjectId("");
    setNewAvatar(picked.encoded);
    setCreateAvatarPopKey(0);
    setCreateError("");
    setSubmitting(false);
    setCreating(true);
  }

  function closeCreateForm() {
    createSubmitEpochRef.current += 1;
    createAsFirstPrimaryRef.current = false;
    setCreating(false);
    setSubmitting(false);
    setNewName("");
    setAutoFilledName(null);
    setNewRole("");
    setNewDefaultProjectId("");
    setCreateAvatarPopKey(0);
    setCreateError("");
  }

  function randomizeCreateAvatar() {
    const current = parseNavigatorAvatar(newAvatar);
    const picked = pickRandomNavigatorAvatar({
      currentAvatarId: current.avatarId,
      currentPack: current.pack,
      usedAvatarIds: usedShapeIds,
    });
    setNewAvatar(picked.encoded);
    setCreateAvatarPopKey((prev) => prev + 1);
  }

  function randomizeCreateName() {
    setAutoFilledName(null);
    setNewName(
      pickRandomNavigatorName({
        lang,
        existingNames: leaders.map((item) => item.leader.name),
        currentName: newName,
      }),
    );
  }

  function handleSelectCreateTemplate(tpl: NavigatorRoleTemplate) {
    const next = applyNavigatorRoleTemplateSelection({
      template: tpl,
      lang,
      currentName: newName,
      currentRole: newRole,
      autoFilledName,
      selectedTemplateId,
      allowToggleClear: true,
    });
    setNewName(next.name);
    setAutoFilledName(next.autoFilledName);
    setNewRole(next.role);
  }

  function navigateToThread(threadId: string) {
    if (!primaryEnvironmentId || !threadId) return;
    if (onOpenThread) {
      onOpenThread(primaryEnvironmentId, threadId);
    } else {
      void navigate({
        to: "/$environmentId/$threadId",
        params: { environmentId: primaryEnvironmentId, threadId },
      });
    }
  }

  async function openLeaderById(leaderId: string) {
    if (openingId) return;
    setOpeningId(leaderId);
    setOpenError("");
    const finishOpen = beginLeaderThreadOpen(leaderId, threadShellById);
    try {
      const res = await leaderRequest<{ threadId: string; leader?: LeaderProfile }>(
        `leaders/${leaderId}/open-thread`,
        {},
      );
      if (res.threadId) {
        const leader =
          res.leader ?? readLeaderDirectorySnapshot().leaders.find((item) => item.id === leaderId);
        if (leader) upsertDirectoryLeader({ ...leader, pinnedThreadId: res.threadId });
        acknowledgeLeaderCompletion(leaderId);
        navigateToThread(res.threadId);
      }
    } catch (cause) {
      setOpenError(
        formatXtworkError(cause, {
          lang,
          fallback: isEn ? "Failed to open Navigator thread." : "打开领航员对话失败。",
        }),
      );
    } finally {
      finishOpen();
      setOpeningId(null);
    }
  }

  async function handleSetPrimary(leaderId: string) {
    if (actionBusyId) return;
    setActionBusyId(leaderId);
    setOpenError("");
    try {
      const res = await leaderApiRequest<{ readonly primaryLeaderId: string }>("leaders/primary", {
        method: "PATCH",
        body: { primaryLeaderId: leaderId },
      });
      setPrimaryLeaderState({
        primaryLeaderId: res.primaryLeaderId || leaderId,
        onboardingRequired: false,
      });
      emitNavigatorsChanged();
    } catch (cause) {
      setOpenError(
        formatXtworkError(cause, {
          lang,
          fallback: isEn ? "Failed to set Chief Navigator." : "设为总主管失败。",
        }),
      );
    }
    setActionBusyId(null);
  }

  function openProjectEditorForLeader(leaderId: string) {
    const target = leaders.find((item) => item.leader.id === leaderId)?.leader;
    setEditingProjectLeaderId(leaderId);
    setEditingProjectValue(target?.defaultProjectId ?? "");
    setOpenError("");
  }

  async function handleSaveDefaultProject(event: FormEvent, leaderId: string) {
    event.preventDefault();
    if (actionBusyId) return;
    setActionBusyId(leaderId);
    setOpenError("");
    const nextProjectId = editingProjectValue ? editingProjectValue : null;
    try {
      const res = await leaderApiRequest<{ readonly leader?: LeaderProfile }>(
        `leaders/${encodeURIComponent(leaderId)}`,
        {
          method: "PATCH",
          body: { defaultProjectId: nextProjectId },
        },
      );
      const current = readLeaderDirectorySnapshot().leaders.find((leader) => leader.id === leaderId);
      if (current) {
        upsertDirectoryLeader({
          ...current,
          defaultProjectId: res.leader?.defaultProjectId ?? nextProjectId,
        });
      }
      setEditingProjectLeaderId(null);
      emitNavigatorsChanged();
    } catch (cause) {
      setOpenError(
        formatXtworkError(cause, {
          lang,
          fallback: isEn ? "Failed to update default project." : "更新默认项目失败。",
        }),
      );
    }
    setActionBusyId(null);
  }

  async function handleCreateSubmit(event: FormEvent) {
    event.preventDefault();
    const trimmed = newName.trim();
    if (!trimmed || submitting) return;
    const submitEpoch = createSubmitEpochRef.current;
    setSubmitting(true);
    setCreateError("");
    setOpenError("");
    const creatingFirstPrimary = createAsFirstPrimaryRef.current;
    const finishPrimary = creatingFirstPrimary ? beginLeaderThreadOpen(null, threadShellById) : null;
    let createdId: string | undefined;
    let createdThreadId: string | undefined;
    try {
      if (creatingFirstPrimary) {
        const submittedAvatar = newAvatar.trim();
        const submittedRole = newRole.trim();
        const submittedDefaultProjectId = newDefaultProjectId ? newDefaultProjectId : null;
        const created = await leaderApiRequest<CreatePrimaryLeaderResponse>("leaders/primary", {
          method: "POST",
          body: {
            clientRequestId: createClientRequestIdRef.current,
            name: trimmed,
            ...(submittedAvatar ? { avatar: submittedAvatar } : {}),
            ...(submittedRole ? { role: submittedRole } : {}),
            defaultProjectId: submittedDefaultProjectId,
          },
        });
        const returnedLeader = created.leader;
        createdId = created.primaryLeaderId || returnedLeader?.id;
        createdThreadId = created.threadId;
        if (returnedLeader && createdId) {
          upsertDirectoryLeader({ ...returnedLeader, pinnedThreadId: createdThreadId });
          const patchBody: Record<string, unknown> = {};
          if (returnedLeader.name !== trimmed) patchBody.name = trimmed;
          if (submittedAvatar && returnedLeader.avatar !== submittedAvatar) {
            patchBody.avatar = submittedAvatar;
          }
          if (submittedRole && returnedLeader.role !== submittedRole) {
            patchBody.role = submittedRole;
          }
          if ((returnedLeader.defaultProjectId ?? null) !== submittedDefaultProjectId) {
            patchBody.defaultProjectId = submittedDefaultProjectId;
          }
          if (Object.keys(patchBody).length > 0) {
            const patched = await leaderApiRequest<{ readonly leader?: LeaderProfile }>(
              `leaders/${encodeURIComponent(createdId)}`,
              {
                method: "PATCH",
                body: patchBody,
              },
            );
            if (patched.leader) upsertDirectoryLeader(patched.leader);
          }
        }
        if (createdId) {
          setPrimaryLeaderState({
            primaryLeaderId: createdId,
            onboardingRequired: false,
          });
        }
      } else {
        const created = await leaderRequest<{ leader: LeaderProfile }>("leaders", {
          name: trimmed,
          ...(newAvatar.trim() ? { avatar: newAvatar.trim() } : {}),
          ...(newRole.trim() ? { role: newRole.trim() } : {}),
          ...(newDefaultProjectId ? { defaultProjectId: newDefaultProjectId } : {}),
        });
        createdId = created.leader?.id;
        if (createdId) upsertDirectoryLeader(created.leader);
      }
    } catch (cause) {
      if (createSubmitEpochRef.current === submitEpoch) {
        setCreateError(
          formatXtworkError(cause, {
            lang,
            draftPreserved: true,
            fallback: isEn ? "Failed to create Navigator." : "创建领航员失败。",
          }),
        );
        setSubmitting(false);
      }
      return;
    } finally {
      finishPrimary?.();
    }

    const ownsDraft = createSubmitEpochRef.current === submitEpoch;
    if (ownsDraft) {
      createAsFirstPrimaryRef.current = false;
      setNewName("");
      setAutoFilledName(null);
      setNewAvatar(pickRandomNavigatorAvatar({ usedAvatarIds: usedShapeIds }).encoded);
      setCreateAvatarPopKey(0);
      setNewRole("");
      setNewDefaultProjectId("");
      setCreateError("");
      setCreating(false);
      setSubmitting(false);
    }
    refreshAfterCreateRef.current = true;
    emitNavigatorsChanged();

    if (createdThreadId && ownsDraft) {
      navigateToThread(createdThreadId);
    } else if (createdId && ownsDraft) {
      await openLeaderById(createdId);
    }
  }

  return (
    <>
      <PromoteToNavigatorDialog />
      <AssignTaskDialog />
      <div
        data-testid="leader-sidebar-slot"
        className="mb-2.5 flex flex-col gap-1.5 border-b border-sidebar-border/45 pb-3"
        aria-label={isEn ? "Navigators" : "领航员"}
      >
        <div className="flex items-center justify-between gap-1 px-1">
          <span
            data-testid="sidebar-navigators-heading"
            className="text-[13px] font-semibold tracking-tight text-sidebar-foreground/90"
          >
            {isEn ? "Navigators" : "领航员"}
          </span>
          <div className="flex shrink-0 items-center gap-0.5">
            <button
              type="button"
              data-testid="leader-create-trigger"
              aria-label={
                creating
                  ? isEn
                    ? "Close new Navigator form"
                    : "关闭新建领航员"
                  : isEn
                    ? "New Navigator"
                    : "新建领航员"
              }
              aria-expanded={creating}
              aria-controls="leader-create-form"
              title={
                creating
                  ? isEn
                    ? "Close new Navigator form"
                    : "关闭新建领航员"
                  : isEn
                    ? "New Navigator"
                    : "新建领航员"
              }
              onClick={() => {
                setMenuOpen(false);
                if (creating) {
                  closeCreateForm();
                } else {
                  openCreateForm();
                }
              }}
              className="xtwork-press inline-flex size-7 items-center justify-center rounded-md text-sidebar-muted-foreground transition-colors hover:bg-sidebar-row-hover hover:text-sidebar-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              {creating ? <XIcon className="size-3.5" aria-hidden="true" /> : <PlusIcon className="size-4" aria-hidden="true" />}
            </button>
            <Menu open={menuOpen} onOpenChange={setMenuOpen}>
              <MenuTrigger
                render={
                  <button
                    type="button"
                    data-testid="leader-more-trigger"
                    aria-label={isEn ? "Navigator options" : "领航员选项"}
                    title={isEn ? "Navigator options" : "领航员选项"}
                    className="xtwork-press inline-flex size-7 items-center justify-center rounded-md text-sidebar-muted-foreground transition-colors hover:bg-sidebar-row-hover hover:text-sidebar-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  />
                }
              >
                <EllipsisIcon className="size-4" aria-hidden="true" />
              </MenuTrigger>
              <MenuPopup
                id="leader-more-menu"
                data-testid="leader-more-menu"
                align="end"
                side="bottom"
                sideOffset={4}
                className="w-44"
              >
                <MenuItem
                  onClick={() => {
                    openCreateForm();
                  }}
                >
                  <PlusIcon aria-hidden="true" />
                  {isEn ? "New Navigator" : "新建领航员"}
                </MenuItem>
                <MenuItem
                  onClick={() => {
                    void navigate({ to: "/settings/remote-connections" });
                  }}
                >
                  <Link2Icon aria-hidden="true" />
                  {isEn ? "Remote connections" : "管理远程连接"}
                </MenuItem>
              </MenuPopup>
            </Menu>
          </div>
        </div>

        {loadError ? (
          <div
            data-testid="leader-sidebar-error"
            role="alert"
            className="flex items-center justify-between gap-2 rounded-lg border border-destructive/30 bg-destructive/5 px-2 py-1.5 text-[11px] text-destructive"
          >
            <span className="min-w-0 flex-1 break-words">{loadError}</span>
            <button
              type="button"
              data-testid="leader-sidebar-retry"
              onClick={() => fetchNowRef.current?.()}
              className="xtwork-press inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 font-medium hover:bg-destructive/10"
            >
              <RotateCwIcon className="size-3" aria-hidden="true" />
              {isEn ? "Retry" : "重试"}
            </button>
          </div>
        ) : null}

        {openError ? (
          <p data-testid="leader-sidebar-open-error" role="alert" className="px-1 text-[11px] text-destructive">
            {openError}
          </p>
        ) : null}

        {creating ? (
          <form
            id="leader-create-form"
            data-testid="leader-create-form"
            onKeyDown={(event) => {
              if (event.key === "Escape") {
                event.preventDefault();
                closeCreateForm();
              }
            }}
            onSubmit={(event) => void handleCreateSubmit(event)}
            className="xtwork-panel-enter-top flex max-h-[min(360px,max(168px,calc(100dvh-220px)))] min-h-0 flex-col overflow-hidden rounded-xl border border-sidebar-border/80 bg-background/85 shadow-xs"
          >
            <div className="flex shrink-0 items-center gap-1.5 px-2.5 pt-2.5 pb-1.5">
              <button
                type="button"
                data-testid="leader-create-avatar-randomize"
                aria-label={isEn ? "Randomize avatar" : "随机生成头像"}
                title={isEn ? "Randomize avatar" : "随机生成头像"}
                onClick={randomizeCreateAvatar}
                className={`xtwork-press relative flex size-9 shrink-0 items-center justify-center rounded-lg border border-border/70 shadow-2xs transition-colors hover:border-border hover:bg-accent/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                  createAvatarLight ? "bg-foreground/[0.08] dark:bg-white/10" : "bg-background"
                }`}
              >
                <span
                  key={createAvatarPopKey}
                  className={createAvatarPopKey > 0 ? "xtwork-avatar-done-pop inline-flex" : "inline-flex"}
                >
                  <NavigatorBotAvatar
                    avatar={newAvatar}
                    size={28}
                    testId="leader-create-avatar-preview"
                  />
                </span>
                <span
                  aria-hidden="true"
                  className="pointer-events-none absolute -right-1 -bottom-1 flex size-3.5 items-center justify-center rounded-full border border-border/80 bg-background text-muted-foreground shadow-2xs"
                >
                  <RefreshCwIcon className="size-2" />
                </span>
              </button>
              <input
                type="text"
                data-testid="leader-create-name"
                value={newName}
                onChange={(event) => {
                  setNewName(event.target.value);
                  setAutoFilledName(null);
                }}
                placeholder={isEn ? "Navigator name" : "领航员名字"}
                aria-label={isEn ? "Navigator name" : "领航员名字"}
                autoFocus
                required
                className="h-8 min-w-0 flex-1 rounded-md border border-input bg-background px-2 text-xs text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring"
              />
              <button
                type="button"
                data-testid="leader-create-name-randomize"
                aria-label={isEn ? "Randomize name" : "随机生成名字"}
                title={isEn ? "Randomize name" : "随机生成名字"}
                onClick={randomizeCreateName}
                className="xtwork-press inline-flex size-8 shrink-0 items-center justify-center rounded-md border border-input bg-background text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <DicesIcon className="size-3.5" aria-hidden="true" />
              </button>
            </div>
            <div
              data-testid="leader-create-scroll-body"
              className="min-h-0 flex-1 space-y-2 overflow-y-auto px-2.5 py-1.5"
            >
              <NavigatorRoleTemplatePicker
                lang={lang}
                selectedTemplateId={selectedTemplateId}
                onSelect={handleSelectCreateTemplate}
                testIdPrefix="leader-create-template"
                disabled={submitting}
                compact
              />
              <div className="space-y-1">
                <div className="flex items-center justify-between gap-1">
                  <label
                    htmlFor="leader-create-role"
                    className="text-[11px] font-medium text-muted-foreground"
                  >
                    {isEn ? "Role instructions (ROLE.md)" : "角色说明（ROLE.md）"}
                  </label>
                  {newRole ? (
                    <button
                      type="button"
                      data-testid="leader-create-role-clear"
                      onClick={() => {
                        if (autoFilledName !== null && newName === autoFilledName) {
                          setNewName("");
                          setAutoFilledName(null);
                        }
                        setNewRole("");
                      }}
                      className="shrink-0 text-[10px] text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      {isEn ? "Clear" : "清空"}
                    </button>
                  ) : null}
                </div>
                <textarea
                  id="leader-create-role"
                  data-testid="leader-create-role"
                  rows={3}
                  value={newRole}
                  disabled={submitting}
                  onChange={(event) => setNewRole(event.target.value)}
                  placeholder={
                    createAsFirstPrimaryRef.current
                      ? isEn
                        ? "Leave blank to use the default Chief Navigator instructions..."
                        : "留空默认使用最新总主管职责，也可自行填写..."
                      : isEn
                        ? "Optional: describe role, deliverables, and boundaries..."
                        : "可选：描述角色职责、交付与边界..."
                  }
                  className="max-h-32 w-full resize-y rounded-md border border-input bg-background px-2 py-1.5 text-[11px] leading-relaxed text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring"
                />
              </div>
              <select
                data-testid="leader-create-default-project"
                aria-label={isEn ? "Default project" : "默认项目"}
                value={newDefaultProjectId}
                onChange={(event) => setNewDefaultProjectId(event.target.value)}
                className="h-7 w-full rounded-md border border-input bg-background px-2 text-[11px] text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <option value="">
                  {isEn ? "Default project: No project" : "默认项目：无项目"}
                </option>
                {selectableProjects.map((project) => (
                  <option key={project.id} value={project.id}>
                    {project.title}
                  </option>
                ))}
              </select>
              {createError ? (
                <p className="text-[11px] text-destructive" role="alert">
                  {createError}
                </p>
              ) : null}
            </div>
            <div
              data-testid="leader-create-actions"
              className="flex shrink-0 items-center justify-end gap-1.5 border-t border-sidebar-border/50 px-2.5 py-2"
            >
              <button
                type="button"
                onClick={closeCreateForm}
                className="xtwork-press h-6 rounded-md px-2 text-[11px] text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                {isEn ? "Cancel" : "取消"}
              </button>
              <button
                type="submit"
                disabled={submitting || !newName.trim()}
                className="xtwork-press inline-flex h-6 items-center gap-1 rounded-md bg-primary px-2.5 text-[11px] font-medium text-primary-foreground transition-opacity focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
              >
                {submitting ? <Loader2Icon className="size-3 motion-safe:animate-spin" aria-hidden="true" /> : null}
                {isEn ? "Create" : "创建"}
              </button>
            </div>
          </form>
        ) : null}

        {hasLoaded && sortedLeaders.length === 0 && !creating && !loadError ? (
          <button
            type="button"
            data-testid="leader-create-chief-empty"
            onClick={openCreateForm}
            className="xtwork-press flex w-full items-center justify-center gap-1.5 rounded-lg border border-dashed border-sidebar-border/80 bg-background/60 px-2.5 py-2 text-xs font-medium text-sidebar-foreground/85 transition-colors hover:border-primary/50 hover:bg-sidebar-row-hover hover:text-sidebar-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none"
          >
            <CrownIcon className="size-3.5 shrink-0 text-primary" aria-hidden="true" />
            <span>{isEn ? "Create Chief Navigator" : "创建总主管"}</span>
          </button>
        ) : null}

        <div className="flex max-h-[36vh] flex-col gap-1 overflow-y-auto">
          {sortedLeaders.map((item) => {
            const isPrimary = item.leader.id === primaryLeaderId;
            const isActiveRoute =
              Boolean(item.leader.pinnedThreadId) &&
              (activeRouteThreadId !== null
                ? activeRouteThreadId === item.leader.pinnedThreadId
                : pathname.includes(item.leader.pinnedThreadId!));
            const pinnedThread = item.leader.pinnedThreadId
              ? (threadShellById.get(item.leader.pinnedThreadId) ?? null)
              : null;
            const pinnedShell = item.leader.pinnedThreadId
              ? rawThreadShellById.get(item.leader.pinnedThreadId)
              : undefined;
            const pinnedLastVisitedAtMs = resolveLastVisitedTimestampMs(
              primaryEnvironmentId,
              item.leader.pinnedThreadId,
              pinnedShell,
              threadLastVisitedAtById,
            );
            const parsedServer = parseServerCompletedKey(
              item.latestCompletedKey,
              item.latestCompletedAtMs,
            );
            const serverOwnedByOther =
              parsedServer?.threadId !== null &&
              parsedServer?.threadId !== undefined &&
              ((leaderByPinnedThreadId.has(parsedServer.threadId) &&
                leaderByPinnedThreadId.get(parsedServer.threadId)?.id !== item.leader.id) ||
                (workTaskByThreadId.has(parsedServer.threadId) &&
                  workTaskByThreadId.get(parsedServer.threadId)?.assigneeLeaderId !==
                    item.leader.id));
            const filteredCompletedKey = serverOwnedByOther
              ? null
              : (item.latestCompletedKey ?? null);
            const filteredCompletedAtMs = serverOwnedByOther
              ? null
              : (item.latestCompletedAtMs ?? parsedServer?.completedAtMs ?? null);
            const filteredCompletedLastVisitedAtMs =
              !serverOwnedByOther && parsedServer?.threadId
                ? resolveLastVisitedTimestampMs(
                    primaryEnvironmentId,
                    parsedServer.threadId,
                    rawThreadShellById.get(parsedServer.threadId),
                    threadLastVisitedAtById,
                  )
                : null;
            const subordinateThreads =
              subordinateThreadsByLeaderId.get(item.leader.id) ?? EMPTY_SUBORDINATE_THREADS;
            const editingProject = editingProjectLeaderId === item.leader.id;
            return (
              <div key={item.leader.id} className="flex flex-col gap-1">
                <LeaderSidebarRow
                  item={item}
                  isPrimary={isPrimary}
                  pinnedThread={pinnedThread}
                  pinnedLastVisitedAtMs={pinnedLastVisitedAtMs}
                  subordinateThreads={subordinateThreads}
                  filteredCompletedKey={filteredCompletedKey}
                  filteredCompletedAtMs={filteredCompletedAtMs}
                  filteredCompletedLastVisitedAtMs={filteredCompletedLastVisitedAtMs}
                  activeRouteThreadId={activeRouteThreadId}
                  isPageVisible={isPageVisible}
                  isActiveRoute={isActiveRoute}
                  isOpening={openingId === item.leader.id}
                  disabled={openingId !== null}
                  actionBusy={actionBusyId === item.leader.id}
                  lang={lang}
                  onOpen={(id) => void openLeaderById(id)}
                  onSetPrimary={(id) => void handleSetPrimary(id)}
                  onEditDefaultProject={openProjectEditorForLeader}
                />
                {editingProject ? (
                  <form
                    data-testid={`leader-default-project-form-${item.leader.id}`}
                    onSubmit={(event) => void handleSaveDefaultProject(event, item.leader.id)}
                    onKeyDown={(event) => {
                      if (event.key === "Escape") {
                        event.preventDefault();
                        setEditingProjectLeaderId(null);
                      }
                    }}
                    className="xtwork-panel-enter-top mx-1 flex items-center gap-1 rounded-lg border border-sidebar-border/80 bg-background/90 p-1.5"
                  >
                    <select
                      data-testid={`leader-default-project-select-${item.leader.id}`}
                      aria-label={isEn ? "Default project" : "默认项目"}
                      value={editingProjectValue}
                      onChange={(event) => setEditingProjectValue(event.target.value)}
                      className="h-6 min-w-0 flex-1 rounded border border-input bg-background px-1.5 text-[11px] text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      <option value="">{isEn ? "No project" : "无项目"}</option>
                      {selectableProjects.map((project) => (
                        <option key={project.id} value={project.id}>
                          {project.title}
                        </option>
                      ))}
                    </select>
                    <button
                      type="submit"
                      data-testid={`leader-default-project-save-${item.leader.id}`}
                      disabled={actionBusyId === item.leader.id}
                      className="xtwork-press h-6 shrink-0 rounded bg-primary px-2 text-[10px] font-medium text-primary-foreground disabled:opacity-50"
                    >
                      {isEn ? "Save" : "保存"}
                    </button>
                    <button
                      type="button"
                      onClick={() => setEditingProjectLeaderId(null)}
                      className="xtwork-press h-6 shrink-0 rounded px-1.5 text-[10px] text-muted-foreground hover:bg-accent hover:text-foreground"
                    >
                      {isEn ? "Cancel" : "取消"}
                    </button>
                  </form>
                ) : null}
              </div>
            );
          })}
        </div>
      </div>
    </>
  );
}
