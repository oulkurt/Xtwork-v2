import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { useNavigate, useRouterState } from "@tanstack/react-router";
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
import type { EnvironmentId } from "@t3tools/contracts";
import { useProjects, useQuietThreadShells } from "../../state/entities";
import { usePrimaryEnvironmentId } from "../../state/environments";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { useDelayedBusy } from "../xtwork/useDelayedBusy";
import { formatXtworkError } from "../xtwork/xtworkErrorMessages";
import "../xtwork/xtworkMotion.css";
import {
  LEADER_ROLE_TEMPLATES,
  emitNavigatorsChanged,
  leaderApiRequest,
  leaderRequest,
  useNavigatorLang,
  type CreatePrimaryLeaderResponse,
  type LeaderListItem,
  type LeaderProfile,
  type NavigatorLang,
} from "./leaderTypes";
import {
  fetchDispatchedWorkThreads,
  fetchPrimaryLeaderState,
  setLeaderDirectorySnapshot,
  setPrimaryLeaderState,
  useLeaderDirectory,
} from "./leaderDirectoryStore";
import { createClientRequestId } from "./leaderWorkCardsStore";
import { AssignTaskDialog } from "./AssignTaskDialog";
import { PromoteToNavigatorDialog } from "./PromoteToNavigatorDialog";
import {
  extractPinnedThreadSignal,
  isLightAvatarBodyColor,
  parseNavigatorAvatar,
  pickRandomNavigatorAvatar,
  pickRandomNavigatorName,
  resolveNavigatorBoundChannels,
  type NavigatorThreadSignal,
  type NavigatorWorkSignals,
} from "./navigatorAvatarModel";
import { NavigatorBotAvatar, useNavigatorAvatarPresentation } from "./NavigatorBotAvatar";

export interface LeaderSidebarSlotProps {
  readonly onOpenThread?: (environmentId: EnvironmentId, threadId: string) => void;
  readonly onPinnedThreadIdsChange?: (ids: ReadonlySet<string>) => void;
  readonly availableProjects?: readonly { readonly id: string; readonly title: string }[];
}

interface LeaderSidebarRowProps {
  readonly item: LeaderListItem;
  readonly isPrimary: boolean;
  readonly pinnedThread: NavigatorThreadSignal | null;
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
      latestCompletedKey: item.latestCompletedKey,
      latestCompletedAtMs: item.latestCompletedAtMs,
      awarenessScopeKey,
    }),
    [item, pinnedThread, awarenessScopeKey],
  );
  const presentation = useNavigatorAvatarPresentation(signals);

  return (
    <div
      data-testid={`leader-row-${item.leader.id}`}
      data-primary={isPrimary ? "true" : "false"}
      className="group/leader-row relative flex items-center gap-0.5"
    >
      <button
        type="button"
        data-testid={`leader-slot-${item.leader.id}`}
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
        className={`xtwork-press group flex min-w-0 flex-1 items-center gap-2.5 rounded-xl px-2 py-2 text-left transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60 ${
          isActiveRoute
            ? "bg-sidebar-accent text-sidebar-accent-foreground"
            : "text-sidebar-foreground hover:bg-sidebar-row-hover"
        }`}
      >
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
  onPinnedThreadIdsChange,
  availableProjects,
}: LeaderSidebarSlotProps) {
  const desktop = typeof window !== "undefined" && Boolean(window.desktopBridge);
  const lang = useNavigatorLang();
  const isEn = lang === "en";
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const storeProjects = useProjects();
  const threadShells = useQuietThreadShells();
  const navigate = useNavigate();
  const pathname = useRouterState({ select: (state) => state.location.pathname });
  const { primaryLeaderId } = useLeaderDirectory();
  const [leaders, setLeaders] = useState<readonly LeaderListItem[]>([]);
  const [hasLoaded, setHasLoaded] = useState(false);
  const [loadError, setLoadError] = useState("");
  const [openError, setOpenError] = useState("");
  const [openingId, setOpeningId] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [newName, setNewName] = useState("");
  const [newAvatar, setNewAvatar] = useState(() => pickRandomNavigatorAvatar().encoded);
  const [createAvatarPopKey, setCreateAvatarPopKey] = useState(0);
  const [newRole, setNewRole] = useState("");
  const [newDefaultProjectId, setNewDefaultProjectId] = useState("");
  const [selectedTemplateId, setSelectedTemplateId] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [createError, setCreateError] = useState("");
  const [actionBusyId, setActionBusyId] = useState<string | null>(null);
  const [editingProjectLeaderId, setEditingProjectLeaderId] = useState<string | null>(null);
  const [editingProjectValue, setEditingProjectValue] = useState<string>("");
  const lastPinnedKeyRef = useRef("");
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

  const threadShellById = useMemo(() => {
    const map = new Map<string, NavigatorThreadSignal>();
    for (const shell of threadShells) {
      if (primaryEnvironmentId && shell.environmentId !== primaryEnvironmentId) continue;
      map.set(shell.id, extractPinnedThreadSignal(shell));
    }
    return map;
  }, [threadShells, primaryEnvironmentId]);

  const usedShapeIds = useMemo(
    () => leaders.map((item) => parseNavigatorAvatar(item.leader.avatar, item.leader.id).shapeId),
    [leaders],
  );

  const createAvatarLight = isLightAvatarBodyColor(parseNavigatorAvatar(newAvatar).color);

  const notifyPinnedIds = (items: readonly LeaderListItem[]) => {
    setLeaderDirectorySnapshot(items);
    if (!onPinnedThreadIdsChange) return;
    const ids = items
      .map((item) => item.leader.pinnedThreadId)
      .filter((id): id is string => typeof id === "string" && id.length > 0)
      .sort();
    const key = ids.join("\0");
    if (key === lastPinnedKeyRef.current) return;
    lastPinnedKeyRef.current = key;
    onPinnedThreadIdsChange(new Set(ids));
  };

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
      try {
        const res = await leaderRequest<{ leaders?: LeaderListItem[] }>("leaders", undefined, controller.signal);
        if (!controller.signal.aborted && Array.isArray(res.leaders)) {
          setLeaders(res.leaders);
          setHasLoaded(true);
          notifyPinnedIds(res.leaders);
          setLoadError("");
        }
        if (!controller.signal.aborted) {
          void fetchPrimaryLeaderState(controller.signal).catch(() => undefined);
          void fetchDispatchedWorkThreads(controller.signal).catch(() => undefined);
        }
      } catch (cause) {
        if (!controller.signal.aborted) {
          setLoadError(
            formatXtworkError(cause, {
              lang,
              fallback: isEn ? "Failed to load Navigators." : "加载领航员列表失败。",
            }),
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
    setNewRole("");
    setNewDefaultProjectId("");
    setSelectedTemplateId(null);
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
    setNewRole("");
    setNewDefaultProjectId("");
    setSelectedTemplateId(null);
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
    setNewName(
      pickRandomNavigatorName({
        lang,
        existingNames: leaders.map((item) => item.leader.name),
        currentName: newName,
      }),
    );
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
    try {
      const res = await leaderRequest<{ threadId: string }>(`leaders/${leaderId}/open-thread`, {});
      if (res.threadId && primaryEnvironmentId) {
        const nextLeaders = leaders.map((entry) =>
          entry.leader.id === leaderId
            ? { ...entry, leader: { ...entry.leader, pinnedThreadId: res.threadId } }
            : entry,
        );
        setLeaders(nextLeaders);
        notifyPinnedIds(nextLeaders);
        navigateToThread(res.threadId);
      }
    } catch (cause) {
      setOpenError(
        formatXtworkError(cause, {
          lang,
          fallback: isEn ? "Failed to open Navigator thread." : "打开领航员对话失败。",
        }),
      );
    }
    setOpeningId(null);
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
      fetchNowRef.current?.();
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
      const nextLeaders = leaders.map((entry) =>
        entry.leader.id === leaderId
          ? {
              ...entry,
              leader: {
                ...entry.leader,
                ...(res.leader ?? {}),
                defaultProjectId: nextProjectId,
              },
            }
          : entry,
      );
      setLeaders(nextLeaders);
      notifyPinnedIds(nextLeaders);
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
            await leaderApiRequest<{ readonly leader?: LeaderProfile }>(
              `leaders/${encodeURIComponent(createdId)}`,
              {
                method: "PATCH",
                body: patchBody,
              },
            );
          }
        }
        if (createdId) {
          setPrimaryLeaderState({
            primaryLeaderId: createdId,
            onboardingRequired: false,
          });
        }
      } else {
        const created = await leaderRequest<{ leader: { id: string } }>("leaders", {
          name: trimmed,
          ...(newAvatar.trim() ? { avatar: newAvatar.trim() } : {}),
          ...(newRole.trim() ? { role: newRole.trim() } : {}),
          ...(newDefaultProjectId ? { defaultProjectId: newDefaultProjectId } : {}),
        });
        createdId = created.leader?.id;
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
    }

    const ownsDraft = createSubmitEpochRef.current === submitEpoch;
    if (ownsDraft) {
      createAsFirstPrimaryRef.current = false;
      setNewName("");
      setNewAvatar(pickRandomNavigatorAvatar({ usedAvatarIds: usedShapeIds }).encoded);
      setCreateAvatarPopKey(0);
      setNewRole("");
      setNewDefaultProjectId("");
      setSelectedTemplateId(null);
      setCreateError("");
      setCreating(false);
    }
    emitNavigatorsChanged();

    try {
      const listRes = await leaderRequest<{ leaders?: LeaderListItem[] }>("leaders");
      if (Array.isArray(listRes.leaders)) {
        setLeaders(listRes.leaders);
        notifyPinnedIds(listRes.leaders);
        setLoadError("");
      }
    } catch (refreshCause) {
      const detail = formatXtworkError(refreshCause, { lang });
      setLoadError(
        isEn
          ? `Navigator created, but refreshing the list failed: ${detail}`
          : `领航员已创建，但刷新列表失败：${detail}`,
      );
    }
    if (createSubmitEpochRef.current === submitEpoch) {
      setSubmitting(false);
    }

    if (createdThreadId && createSubmitEpochRef.current === submitEpoch) {
      navigateToThread(createdThreadId);
    } else if (createdId && createSubmitEpochRef.current === submitEpoch) {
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
            className="xtwork-panel-enter-top space-y-2 rounded-xl border border-sidebar-border/80 bg-background/85 p-2.5 shadow-xs"
          >
            <div className="flex items-center gap-1.5">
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
                onChange={(event) => setNewName(event.target.value)}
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
            <div className="flex flex-wrap gap-1">
              {LEADER_ROLE_TEMPLATES.slice(0, 3).map((tpl) => {
                const selected = selectedTemplateId === tpl.id;
                return (
                  <button
                    key={tpl.id}
                    type="button"
                    data-testid={`leader-create-template-${tpl.id}`}
                    aria-pressed={selected}
                    onClick={() => {
                      if (selected) {
                        setSelectedTemplateId(null);
                        setNewRole("");
                      } else {
                        setSelectedTemplateId(tpl.id);
                        setNewRole(isEn ? tpl.promptEn : tpl.prompt);
                      }
                    }}
                    className={`rounded-full border px-2 py-0.5 text-[10px] transition-colors ${
                      selected
                        ? "border-primary bg-primary/10 font-medium text-foreground"
                        : "border-border/80 bg-muted/40 text-muted-foreground hover:bg-accent hover:text-foreground"
                    }`}
                  >
                    {isEn ? tpl.labelEn : tpl.label}
                  </button>
                );
              })}
            </div>
            {newRole ? (
              <div className="flex items-center justify-between gap-1 rounded-md bg-muted/40 px-2 py-1 text-[10px] text-muted-foreground">
                <span className="min-w-0 flex-1 truncate">{newRole}</span>
                <button
                  type="button"
                  data-testid="leader-create-role-clear"
                  onClick={() => {
                    setSelectedTemplateId(null);
                    setNewRole("");
                  }}
                  className="shrink-0 text-foreground/70 hover:text-foreground"
                >
                  {isEn ? "Clear" : "清除"}
                </button>
              </div>
            ) : null}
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
            <div className="flex items-center justify-end gap-1.5">
              <button
                type="button"
                onClick={closeCreateForm}
                className="xtwork-press h-6 rounded-md px-2 text-[11px] text-muted-foreground hover:bg-accent hover:text-foreground"
              >
                {isEn ? "Cancel" : "取消"}
              </button>
              <button
                type="submit"
                disabled={submitting || !newName.trim()}
                className="xtwork-press inline-flex h-6 items-center gap-1 rounded-md bg-primary px-2.5 text-[11px] font-medium text-primary-foreground transition-opacity disabled:opacity-50"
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
              Boolean(item.leader.pinnedThreadId) && pathname.includes(item.leader.pinnedThreadId!);
            const pinnedThread = item.leader.pinnedThreadId
              ? (threadShellById.get(item.leader.pinnedThreadId) ?? null)
              : null;
            const editingProject = editingProjectLeaderId === item.leader.id;
            return (
              <div key={item.leader.id} className="flex flex-col gap-1">
                <LeaderSidebarRow
                  item={item}
                  isPrimary={isPrimary}
                  pinnedThread={pinnedThread}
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
