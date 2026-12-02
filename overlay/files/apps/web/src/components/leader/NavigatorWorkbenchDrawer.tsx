import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import {
  ActivityIcon,
  CheckCircle2Icon,
  ClockIcon,
  FolderCogIcon,
  ListChecksIcon,
  LockIcon,
  PauseCircleIcon,
  PlayIcon,
  PlusIcon,
  RotateCcwIcon,
  SaveIcon,
  SendIcon,
  Trash2Icon,
  UnlockIcon,
  UsersIcon,
  XCircleIcon,
  XIcon,
} from "lucide-react";
import { Button } from "../ui/button";
import {
  leaderRequest,
  type CrewRunRecord,
  type CrewSlotBudgetView,
  type ItemPriority,
  type ItemStatus,
  type LeaderListItem,
  type NavigatorHomeSnapshot,
  type NavigatorItemEventRecord,
  type NavigatorItemRecord,
  type NavigatorItemsSummary,
  type NavigatorPatrolRecord,
  type NavigatorPatrolRunRecord,
  type NavigatorPatrolSummary,
  type PatrolKind,
  type SquadHandoffAction,
  type SquadHandoffRecord,
  type SquadRecord,
  type SquadTopology,
} from "./leaderTypes";

export interface NavigatorWorkbenchDrawerProps {
  readonly open: boolean;
  readonly leaderId: string;
  readonly leaderName: string;
  readonly projects: readonly { readonly id: string; readonly title: string }[];
  readonly isEn: boolean;
  readonly onClose: () => void;
  readonly onChanged?: () => Promise<void>;
}

type WorkbenchTab = "items" | "crew_patrols" | "squads" | "home";

export function NavigatorWorkbenchDrawer({
  open,
  leaderId,
  leaderName,
  projects,
  isEn,
  onClose,
  onChanged,
}: NavigatorWorkbenchDrawerProps) {
  const [tab, setTab] = useState<WorkbenchTab>("items");
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  const [items, setItems] = useState<readonly NavigatorItemRecord[]>([]);
  const [itemsSummary, setItemsSummary] = useState<NavigatorItemsSummary | null>(null);
  const [includeClosed, setIncludeClosed] = useState(false);
  const [newItemTitle, setNewItemTitle] = useState("");
  const [newItemDoneMeans, setNewItemDoneMeans] = useState("");
  const [newItemPriority, setNewItemPriority] = useState<ItemPriority>("normal");
  const [expandedEventsByItem, setExpandedEventsByItem] = useState<
    Readonly<Record<string, readonly NavigatorItemEventRecord[]>>
  >({});

  const [crews, setCrews] = useState<readonly CrewRunRecord[]>([]);
  const [crewBudget, setCrewBudget] = useState<CrewSlotBudgetView | null>(null);
  const [dispatchProjectId, setDispatchProjectId] = useState(() => projects[0]?.id ?? "");
  const [dispatchTitle, setDispatchTitle] = useState("");
  const [dispatchPrompt, setDispatchPrompt] = useState("");

  const [patrols, setPatrols] = useState<readonly NavigatorPatrolRecord[]>([]);
  const [runsByPatrolId, setRunsByPatrolId] = useState<
    Readonly<Record<string, readonly NavigatorPatrolRunRecord[]>>
  >({});
  const [patrolSummary, setPatrolSummary] = useState<NavigatorPatrolSummary | null>(null);
  const [newPatrolName, setNewPatrolName] = useState("");
  const [newPatrolKind, setNewPatrolKind] = useState<PatrolKind>("items_due");
  const [newPatrolInterval, setNewPatrolInterval] = useState(30);

  const [homeSnapshot, setHomeSnapshot] = useState<NavigatorHomeSnapshot | null>(null);
  const [homeConflict, setHomeConflict] = useState(false);
  const [draftSoul, setDraftSoul] = useState("");
  const [draftCrewManual, setDraftCrewManual] = useState("");
  const [draftMemory, setDraftMemory] = useState("");
  const dirtyHomeRef = useRef<{ soul: boolean; crew: boolean; memory: boolean }>({
    soul: false,
    crew: false,
    memory: false,
  });
  const draftValuesRef = useRef<{ soul: string; crew: string; memory: string }>({
    soul: "",
    crew: "",
    memory: "",
  });
  const draftBaseShaRef = useRef<{ soul: string; crew: string; memory: string }>({
    soul: "",
    crew: "",
    memory: "",
  });
  const homeLoadSeqRef = useRef(0);
  const fullLoadSeqRef = useRef(0);
  const liveTabsLoadSeqRef = useRef(0);
  const leaderSessionRef = useRef(0);
  const mountedRef = useRef(true);
  const activeLeaderIdRef = useRef(leaderId);
  activeLeaderIdRef.current = leaderId;
  const projectsRef = useRef(projects);
  projectsRef.current = projects;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const [squads, setSquads] = useState<readonly SquadRecord[]>([]);
  const [squadBudget, setSquadBudget] = useState<CrewSlotBudgetView | null>(null);
  const [allLeaders, setAllLeaders] = useState<readonly LeaderListItem[]>([]);
  const [newSquadName, setNewSquadName] = useState("");
  const [newSquadTopology, setNewSquadTopology] = useState<SquadTopology>("hub_only");
  const [newSquadMembers, setNewSquadMembers] = useState<readonly string[]>([]);
  const [freezeInputBySquad, setFreezeInputBySquad] = useState<Readonly<Record<string, string>>>({});
  const [handoffDraftBySquad, setHandoffDraftBySquad] = useState<
    Readonly<
      Record<
        string,
        {
          readonly toLeaderId: string;
          readonly title: string;
          readonly message: string;
          readonly requestedAction: SquadHandoffAction;
          readonly itemId: string;
          readonly projectId: string;
        }
      >
    >
  >({});

  useEffect(() => {
    leaderSessionRef.current += 1;
    fullLoadSeqRef.current += 1;
    liveTabsLoadSeqRef.current += 1;
    homeLoadSeqRef.current += 1;
    dirtyHomeRef.current = { soul: false, crew: false, memory: false };
    draftValuesRef.current = { soul: "", crew: "", memory: "" };
    draftBaseShaRef.current = { soul: "", crew: "", memory: "" };
    setItems([]);
    setItemsSummary(null);
    setExpandedEventsByItem({});
    setNewItemTitle("");
    setNewItemDoneMeans("");
    setNewItemPriority("normal");
    setCrews([]);
    setCrewBudget(null);
    setDispatchProjectId(projectsRef.current[0]?.id ?? "");
    setDispatchTitle("");
    setDispatchPrompt("");
    setPatrols([]);
    setRunsByPatrolId({});
    setPatrolSummary(null);
    setNewPatrolName("");
    setNewPatrolKind("items_due");
    setNewPatrolInterval(30);
    setSquads([]);
    setSquadBudget(null);
    setNewSquadName("");
    setNewSquadTopology("hub_only");
    setNewSquadMembers([]);
    setFreezeInputBySquad({});
    setHandoffDraftBySquad({});
    setHomeConflict(false);
    setHomeSnapshot(null);
    setDraftSoul("");
    setDraftCrewManual("");
    setDraftMemory("");
    setBusy(false);
    setLoading(false);
    setError("");
    setNotice("");
  }, [leaderId]);

  const loadAll = useCallback(
    async (silent = false, options?: { readonly syncMemoryBaseSha?: boolean }) => {
      if (!open) return;
      const targetLeaderId = leaderId;
      const session = leaderSessionRef.current;
      const fullSeq = ++fullLoadSeqRef.current;
      const liveSeq = ++liveTabsLoadSeqRef.current;
      const homeSeq = ++homeLoadSeqRef.current;
      if (!silent) {
        setLoading(true);
        setError("");
      }
      try {
        const [itemsRes, crewsRes, patrolsRes, homeRes, squadsRes, leadersRes] = await Promise.all([
          leaderRequest<{ items?: NavigatorItemRecord[]; summary?: NavigatorItemsSummary }>(
            `leaders/${targetLeaderId}/items?includeClosed=${includeClosed ? "true" : "false"}`,
          ),
          leaderRequest<{ crews?: CrewRunRecord[]; budget?: CrewSlotBudgetView }>(
            `leaders/${targetLeaderId}/crews`,
          ),
          leaderRequest<{
            patrols?: NavigatorPatrolRecord[];
            runsByPatrolId?: Record<string, NavigatorPatrolRunRecord[]>;
            summary?: NavigatorPatrolSummary;
          }>(`leaders/${targetLeaderId}/patrols`),
          leaderRequest<{ home?: NavigatorHomeSnapshot }>(`leaders/${targetLeaderId}/home`),
          leaderRequest<{ squads?: SquadRecord[]; budget?: CrewSlotBudgetView }>(
            `squads?leaderId=${encodeURIComponent(targetLeaderId)}`,
          ).catch(() => ({ squads: undefined, budget: undefined })),
          leaderRequest<{ leaders?: LeaderListItem[] }>("leaders").catch(() => ({ leaders: undefined })),
        ]);
        if (
          !mountedRef.current ||
          leaderSessionRef.current !== session ||
          activeLeaderIdRef.current !== targetLeaderId
        ) {
          return;
        }
        if (fullLoadSeqRef.current === fullSeq) {
          setItems(Array.isArray(itemsRes.items) ? itemsRes.items : []);
          setItemsSummary(itemsRes.summary ?? null);
        }
        if (liveTabsLoadSeqRef.current === liveSeq) {
          setCrews(Array.isArray(crewsRes.crews) ? crewsRes.crews : []);
          setCrewBudget(crewsRes.budget ?? null);
          setPatrols(Array.isArray(patrolsRes.patrols) ? patrolsRes.patrols : []);
          setRunsByPatrolId(patrolsRes.runsByPatrolId ?? {});
          setPatrolSummary(patrolsRes.summary ?? null);
          setSquads(Array.isArray(squadsRes.squads) ? squadsRes.squads : []);
          setSquadBudget(squadsRes.budget ?? crewsRes.budget ?? null);
          setAllLeaders(Array.isArray(leadersRes.leaders) ? leadersRes.leaders : []);
        }
        if (homeRes.home && homeLoadSeqRef.current === homeSeq) {
          setHomeSnapshot(homeRes.home);
          if (!dirtyHomeRef.current.soul) {
            draftBaseShaRef.current.soul = homeRes.home.soulSha256;
            draftValuesRef.current.soul = homeRes.home.soul;
            setDraftSoul(homeRes.home.soul);
          }
          if (!dirtyHomeRef.current.crew) {
            draftBaseShaRef.current.crew = homeRes.home.crewSha256;
            draftValuesRef.current.crew = homeRes.home.crew;
            setDraftCrewManual(homeRes.home.crew);
          }
          if (!dirtyHomeRef.current.memory) {
            draftBaseShaRef.current.memory = homeRes.home.privateMemorySha256;
            draftValuesRef.current.memory = homeRes.home.privateMemory;
            setDraftMemory(homeRes.home.privateMemory);
          } else if (options?.syncMemoryBaseSha) {
            draftBaseShaRef.current.memory = homeRes.home.privateMemorySha256;
          }
        }
      } catch (cause) {
        if (
          !silent &&
          mountedRef.current &&
          leaderSessionRef.current === session &&
          activeLeaderIdRef.current === targetLeaderId &&
          fullLoadSeqRef.current === fullSeq
        ) {
          setError(cause instanceof Error ? cause.message : isEn ? "Failed to load workbench." : "加载工作台失败。");
        }
      }
      if (
        !silent &&
        mountedRef.current &&
        leaderSessionRef.current === session &&
        activeLeaderIdRef.current === targetLeaderId &&
        fullLoadSeqRef.current === fullSeq
      ) {
        setLoading(false);
      }
    },
    [open, leaderId, includeClosed, isEn],
  );

  const loadQuietLiveTabs = useCallback(async () => {
    if (!open) return;
    const targetLeaderId = leaderId;
    const session = leaderSessionRef.current;
    const liveSeq = ++liveTabsLoadSeqRef.current;
    try {
      const [crewsRes, patrolsRes, squadsRes, leadersRes] = await Promise.all([
        leaderRequest<{ crews?: CrewRunRecord[]; budget?: CrewSlotBudgetView }>(
          `leaders/${targetLeaderId}/crews`,
        ),
        leaderRequest<{
          patrols?: NavigatorPatrolRecord[];
          runsByPatrolId?: Record<string, NavigatorPatrolRunRecord[]>;
          summary?: NavigatorPatrolSummary;
        }>(`leaders/${targetLeaderId}/patrols`),
        leaderRequest<{ squads?: SquadRecord[]; budget?: CrewSlotBudgetView }>(
          `squads?leaderId=${encodeURIComponent(targetLeaderId)}`,
        ).catch(() => ({ squads: undefined, budget: undefined })),
        leaderRequest<{ leaders?: LeaderListItem[] }>("leaders").catch(() => ({ leaders: undefined })),
      ]);
      if (
        !mountedRef.current ||
        leaderSessionRef.current !== session ||
        activeLeaderIdRef.current !== targetLeaderId ||
        liveTabsLoadSeqRef.current !== liveSeq
      ) {
        return;
      }
      setCrews(Array.isArray(crewsRes.crews) ? crewsRes.crews : []);
      setCrewBudget(crewsRes.budget ?? null);
      setPatrols(Array.isArray(patrolsRes.patrols) ? patrolsRes.patrols : []);
      setRunsByPatrolId(patrolsRes.runsByPatrolId ?? {});
      setPatrolSummary(patrolsRes.summary ?? null);
      setSquads(Array.isArray(squadsRes.squads) ? squadsRes.squads : []);
      setSquadBudget(squadsRes.budget ?? crewsRes.budget ?? null);
      setAllLeaders(Array.isArray(leadersRes.leaders) ? leadersRes.leaders : []);
    } catch {
      return;
    }
  }, [open, leaderId]);

  useEffect(() => {
    if (!open) return;
    void loadAll();
  }, [open, loadAll]);

  useEffect(() => {
    if (!open || (tab !== "crew_patrols" && tab !== "squads")) return;
    const timer = setInterval(() => {
      void loadQuietLiveTabs();
    }, 4_000);
    return () => clearInterval(timer);
  }, [open, tab, loadQuietLiveTabs]);

  useEffect(() => {
    if (!dispatchProjectId && projects[0]?.id) {
      setDispatchProjectId(projects[0].id);
    }
  }, [dispatchProjectId, projects]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        onClose();
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  async function runWork(fn: (isCurrent: () => boolean) => Promise<string | void>) {
    const targetLeaderId = leaderId;
    const session = leaderSessionRef.current;
    const isCurrent = () =>
      mountedRef.current &&
      leaderSessionRef.current === session &&
      activeLeaderIdRef.current === targetLeaderId;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const msg = await fn(isCurrent);
      if (!isCurrent()) {
        return;
      }
      if (msg) setNotice(msg);
      await loadAll();
      if (isCurrent()) {
        await onChanged?.();
      }
    } catch (cause) {
      if (!isCurrent()) {
        return;
      }
      setError(cause instanceof Error ? cause.message : isEn ? "Operation failed." : "操作失败。");
    }
    if (isCurrent()) {
      setBusy(false);
    }
  }

  async function handleCreateItem(e: FormEvent) {
    e.preventDefault();
    if (!newItemTitle.trim() || !newItemDoneMeans.trim()) return;
    const targetLeaderId = leaderId;
    const title = newItemTitle.trim();
    const doneMeans = newItemDoneMeans.trim();
    const priority = newItemPriority;
    await runWork(async (isCurrent) => {
      await leaderRequest(`leaders/${targetLeaderId}/items`, {
        title,
        doneMeans,
        priority,
      });
      if (isCurrent()) {
        setNewItemTitle("");
        setNewItemDoneMeans("");
      }
      return isEn ? "Item created." : "事项已创建。";
    });
  }

  async function handleTransitionItem(item: NavigatorItemRecord, nextStatus: ItemStatus) {
    const targetLeaderId = leaderId;
    await runWork(async () => {
      await leaderRequest(`leaders/${targetLeaderId}/items/${item.id}/update`, {
        expectedVersion: item.version,
        status: nextStatus,
      });
      return isEn ? `Updated to ${nextStatus}.` : `事项状态已更新为 ${nextStatus}。`;
    });
  }

  async function handleSnoozeItem(item: NavigatorItemRecord, hours: number) {
    const targetLeaderId = leaderId;
    await runWork(async () => {
      await leaderRequest(`leaders/${targetLeaderId}/items/${item.id}/snooze`, {
        expectedVersion: item.version,
        snoozedUntil: Date.now() + hours * 3_600_000,
      });
      return isEn ? `Snoozed for ${hours}h.` : `已延后 ${hours} 小时。`;
    });
  }

  async function handleToggleEvents(itemId: string) {
    if (expandedEventsByItem[itemId]) {
      setExpandedEventsByItem((prev) => {
        const next = { ...prev };
        delete next[itemId];
        return next;
      });
      return;
    }
    const targetLeaderId = leaderId;
    const session = leaderSessionRef.current;
    try {
      const detail = await leaderRequest<{ events?: NavigatorItemEventRecord[] }>(
        `leaders/${targetLeaderId}/items/${itemId}`,
      );
      if (
        !mountedRef.current ||
        leaderSessionRef.current !== session ||
        activeLeaderIdRef.current !== targetLeaderId
      ) {
        return;
      }
      setExpandedEventsByItem((prev) => ({
        ...prev,
        [itemId]: Array.isArray(detail.events) ? detail.events : [],
      }));
    } catch (cause) {
      if (
        mountedRef.current &&
        leaderSessionRef.current === session &&
        activeLeaderIdRef.current === targetLeaderId
      ) {
        setError(cause instanceof Error ? cause.message : "Failed to load timeline.");
      }
    }
  }

  async function handleReloadMemoryConflict() {
    const targetLeaderId = leaderId;
    const session = leaderSessionRef.current;
    const reloadSeq = ++homeLoadSeqRef.current;
    const draftBeforeReload = draftValuesRef.current.memory;
    setBusy(true);
    setError("");
    try {
      const homeRes = await leaderRequest<{ home?: NavigatorHomeSnapshot }>(
        `leaders/${targetLeaderId}/home`,
      );
      if (
        !mountedRef.current ||
        leaderSessionRef.current !== session ||
        activeLeaderIdRef.current !== targetLeaderId
      ) {
        return;
      }
      if (!homeRes.home) {
        throw new Error(isEn ? "Failed to reload MEMORY.md." : "重新加载 MEMORY.md 失败。");
      }
      if (homeLoadSeqRef.current === reloadSeq) {
        setHomeSnapshot(homeRes.home);
        draftBaseShaRef.current.memory = homeRes.home.privateMemorySha256;
        if (draftValuesRef.current.memory === draftBeforeReload) {
          draftValuesRef.current.memory = homeRes.home.privateMemory;
          setDraftMemory(homeRes.home.privateMemory);
          dirtyHomeRef.current.memory = false;
        } else {
          dirtyHomeRef.current.memory = true;
        }
        setHomeConflict(false);
      }
    } catch (cause) {
      if (
        !mountedRef.current ||
        leaderSessionRef.current !== session ||
        activeLeaderIdRef.current !== targetLeaderId
      ) {
        return;
      }
      setError(
        cause instanceof Error
          ? cause.message
          : isEn
            ? "Failed to reload MEMORY.md."
            : "重新加载 MEMORY.md 失败。",
      );
    }
    if (
      mountedRef.current &&
      leaderSessionRef.current === session &&
      activeLeaderIdRef.current === targetLeaderId
    ) {
      setBusy(false);
    }
  }

  async function handleDispatchCrew(e: FormEvent) {
    e.preventDefault();
    if (!dispatchProjectId || !dispatchTitle.trim() || !dispatchPrompt.trim()) return;
    const targetLeaderId = leaderId;
    const projectId = dispatchProjectId;
    const title = dispatchTitle.trim();
    const prompt = dispatchPrompt.trim();
    await runWork(async (isCurrent) => {
      const res = await leaderRequest<{ status: string }>(`leaders/${targetLeaderId}/crews/dispatch`, {
        projectId,
        title,
        prompt,
      });
      if (isCurrent()) {
        setDispatchTitle("");
        setDispatchPrompt("");
      }
      return res.status === "pending_approval"
        ? isEn
          ? "Crew dispatch queued in Needs You for approval."
          : "该目录未在白名单中，已转入 Needs You 等待批准。"
        : isEn
          ? `Crew state: ${res.status}`
          : `Crew 已提交（状态：${res.status}）。`;
    });
  }

  async function handleCreatePatrol(e: FormEvent) {
    e.preventDefault();
    if (!newPatrolName.trim()) return;
    const targetLeaderId = leaderId;
    const name = newPatrolName.trim();
    const kind = newPatrolKind;
    const intervalMinutes = newPatrolInterval;
    await runWork(async (isCurrent) => {
      await leaderRequest(`leaders/${targetLeaderId}/patrols`, {
        name,
        kind,
        intervalMinutes,
        enabled: true,
      });
      if (isCurrent()) {
        setNewPatrolName("");
      }
      return isEn ? "Patrol created." : "巡检任务已添加。";
    });
  }

  async function handleSaveHomeFile(
    kind: "soul" | "crew" | "memory",
    content: string,
    expectedSha256?: string,
  ) {
    const targetLeaderId = leaderId;
    const session = leaderSessionRef.current;
    const isCurrent = () =>
      mountedRef.current &&
      leaderSessionRef.current === session &&
      activeLeaderIdRef.current === targetLeaderId;
    homeLoadSeqRef.current += 1;
    setBusy(true);
    setError("");
    setNotice("");
    if (kind === "memory") {
      setHomeConflict(false);
    }
    try {
      const savedRes = await leaderRequest<{ readonly sha256?: string }>(
        `leaders/${targetLeaderId}/home/write`,
        {
          kind,
          content,
          ...(kind === "memory"
            ? {
                scope: "private",
                expectedSha256,
              }
            : {}),
        },
      );
      if (!isCurrent()) {
        return;
      }
      homeLoadSeqRef.current += 1;
      if (draftValuesRef.current[kind] === content) {
        dirtyHomeRef.current = { ...dirtyHomeRef.current, [kind]: false };
      }
      if (typeof savedRes?.sha256 === "string" && savedRes.sha256.length > 0) {
        draftBaseShaRef.current[kind] = savedRes.sha256;
      }
      if (kind === "memory") {
        setHomeConflict(false);
      }
      setNotice(isEn ? `Saved ${kind} file.` : "档案已保存。");
      await loadAll(false, {
        syncMemoryBaseSha:
          kind === "memory" && !(typeof savedRes?.sha256 === "string" && savedRes.sha256.length > 0),
      });
      if (isCurrent()) {
        await onChanged?.();
      }
    } catch (cause) {
      if (!isCurrent()) {
        return;
      }
      const errRec = cause as { status?: number; data?: { code?: string } } | null;
      if (errRec?.status === 409 && errRec?.data?.code === "memory_guard_required") {
        setNotice(
          isEn
            ? "Large memory shrink detected; confirmation card sent to Needs You."
            : "检测到大幅记忆重写，已生成 Needs You 确认卡片，批准后才会应用。",
        );
        if (isCurrent()) {
          await onChanged?.();
        }
      } else {
        if (errRec?.status === 409) {
          setHomeConflict(true);
        }
        setError(cause instanceof Error ? cause.message : isEn ? "Operation failed." : "操作失败。");
      }
    }
    if (isCurrent()) {
      setBusy(false);
    }
  }

  async function handleCreateSquad(e: FormEvent) {
    e.preventDefault();
    if (!newSquadName.trim()) return;
    const hubLeaderId = leaderId;
    const name = newSquadName.trim();
    const topology = newSquadTopology;
    const memberLeaderIds = newSquadMembers;
    await runWork(async (isCurrent) => {
      await leaderRequest("squads", {
        name,
        topology,
        hubLeaderId,
        memberLeaderIds,
      });
      if (isCurrent()) {
        setNewSquadName("");
        setNewSquadMembers([]);
      }
      return isEn ? "Squad created." : "Squad 小队已创建。";
    });
  }

  async function handleToggleSquadTopology(squad: SquadRecord) {
    const nextTopology: SquadTopology = squad.topology === "hub_only" ? "bounded_handoff" : "hub_only";
    await runWork(async () => {
      await leaderRequest(`squads/${squad.id}/update`, { topology: nextTopology });
      return isEn ? `Topology set to ${nextTopology}.` : `协作拓扑已切换为 ${nextTopology}。`;
    });
  }

  async function handleFreezeSquadItem(squadId: string, itemId: string, frozen: boolean) {
    if (!itemId.trim()) return;
    const trimmed = itemId.trim();
    await runWork(async (isCurrent) => {
      await leaderRequest(`squads/${squadId}/freeze-item`, { itemId: trimmed, frozen });
      if (isCurrent()) {
        setFreezeInputBySquad((prev) => ({ ...prev, [squadId]: "" }));
      }
      return frozen
        ? isEn
          ? `Froze item ${trimmed}.`
          : `已冻结事项 ${trimmed}。`
        : isEn
          ? `Unfroze item ${trimmed}.`
          : `已解冻事项 ${trimmed}。`;
    });
  }

  async function handleSendSquadHandoff(squad: SquadRecord, e: FormEvent) {
    e.preventDefault();
    const fromLeaderId = leaderId;
    const peers = squad.members.filter((m) => m.leaderId !== fromLeaderId);
    const draft = handoffDraftBySquad[squad.id] ?? {
      toLeaderId: peers[0]?.leaderId ?? "",
      title: "",
      message: "",
      requestedAction: "consult" as SquadHandoffAction,
      itemId: "",
      projectId: "",
    };
    const targetId = draft.toLeaderId || peers[0]?.leaderId || "";
    if (!targetId || !draft.title.trim() || !draft.message.trim()) return;
    await runWork(async (isCurrent) => {
      const res = await leaderRequest<{ status?: string; handoff?: SquadHandoffRecord }>(`squads/${squad.id}/handoffs`, {
        fromLeaderId,
        toLeaderId: targetId,
        title: draft.title.trim(),
        message: draft.message.trim(),
        requestedAction: draft.requestedAction,
        ...(draft.itemId.trim() ? { itemId: draft.itemId.trim() } : {}),
        ...(draft.projectId.trim() ? { projectId: draft.projectId.trim() } : {}),
      });
      if (
        res.handoff &&
        (res.handoff.state === "failed" || res.handoff.state === "cancelled" || res.handoff.state === "rejected")
      ) {
        throw new Error(
          res.handoff.lastError || res.handoff.outcome || `Squad 交接未能执行（${res.handoff.state}）。`,
        );
      }
      if (isCurrent()) {
        setHandoffDraftBySquad((prev) => ({
          ...prev,
          [squad.id]: {
            ...draft,
            toLeaderId: targetId,
            title: "",
            message: "",
          },
        }));
      }
      return res.status === "pending_approval"
        ? isEn
          ? "Escalated to Needs You for approval."
          : "触发跨权/跨项目，已转入 Needs You 等待批准。"
        : isEn
          ? `Handoff ${res.status ?? "submitted"}.`
          : `Squad 交接已提交（${res.status ?? "ok"}）。`;
    });
  }

  return (
    <div
      data-testid="navigator-workbench-drawer"
      role="dialog"
      aria-label={isEn ? `${leaderName} Workbench` : `${leaderName} 控制工作台`}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-3"
    >
      <div className="flex max-h-[min(88vh,calc(100vh-24px))] w-full max-w-3xl flex-col overflow-hidden rounded-2xl border border-border bg-popover text-popover-foreground shadow-xl">
        <div className="flex items-center justify-between gap-2 border-b border-border px-4 py-3">
          <div className="min-w-0">
            <h2 className="truncate text-sm font-semibold text-foreground">
              {leaderName} · {isEn ? "Control Workbench" : "领航员控制工作台"}
            </h2>
            {homeSnapshot ? (
              <p className="truncate font-mono text-[10px] text-muted-foreground">{homeSnapshot.rootDir}</p>
            ) : null}
          </div>
          <Button type="button" size="sm" variant="ghost" onClick={onClose} aria-label={isEn ? "Close" : "关闭"}>
            <XIcon className="size-4" aria-hidden="true" />
          </Button>
        </div>

        <div className="flex flex-wrap items-center gap-1 border-b border-border/70 bg-muted/25 px-4 py-2">
          <Button
            type="button"
            size="sm"
            variant={tab === "items" ? "default" : "ghost"}
            data-testid="workbench-tab-items"
            onClick={() => setTab("items")}
          >
            <ListChecksIcon className="mr-1 size-3.5" aria-hidden="true" />
            {isEn ? "Items" : "事项 Items"}
            {itemsSummary ? ` (${itemsSummary.openCount + itemsSummary.inProgressCount + itemsSummary.waitingUserCount})` : ""}
          </Button>
          <Button
            type="button"
            size="sm"
            variant={tab === "crew_patrols" ? "default" : "ghost"}
            data-testid="workbench-tab-crew-patrols"
            onClick={() => setTab("crew_patrols")}
          >
            <ActivityIcon className="mr-1 size-3.5" aria-hidden="true" />
            {isEn ? "Crew & Patrols" : "Crew & 巡检"}
            {crewBudget ? ` (${crewBudget.activeGlobal}/${crewBudget.maxGlobal})` : ""}
          </Button>
          <Button
            type="button"
            size="sm"
            variant={tab === "squads" ? "default" : "ghost"}
            data-testid="workbench-tab-squads"
            onClick={() => setTab("squads")}
          >
            <UsersIcon className="mr-1 size-3.5" aria-hidden="true" />
            {isEn ? "Squads" : "小队 Squad"}
            {squads.length > 0 ? ` (${squads.length})` : ""}
          </Button>
          <Button
            type="button"
            size="sm"
            variant={tab === "home" ? "default" : "ghost"}
            data-testid="workbench-tab-home"
            onClick={() => setTab("home")}
          >
            <FolderCogIcon className="mr-1 size-3.5" aria-hidden="true" />
            {isEn ? "Home Files" : "档案 Home"}
          </Button>
        </div>

        <div className="flex-1 space-y-3 overflow-y-auto p-4 text-xs">
          {notice ? (
            <p className="rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-3 py-1.5 text-emerald-700 dark:text-emerald-300" role="status">
              {notice}
            </p>
          ) : null}
          {error ? (
            <p className="rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-1.5 text-destructive" role="alert">
              {error}
            </p>
          ) : null}
          {loading ? (
            <p className="text-muted-foreground">{isEn ? "Loading..." : "正在加载…"}</p>
          ) : null}

          {tab === "items" ? (
            <div data-testid="workbench-panel-items" className="space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                {itemsSummary ? (
                  <div className="flex flex-wrap gap-2 text-[11px] text-muted-foreground">
                    <span>open: {itemsSummary.openCount}</span>
                    <span>in_progress: {itemsSummary.inProgressCount}</span>
                    <span>waiting_user: {itemsSummary.waitingUserCount}</span>
                    <span>snoozed: {itemsSummary.snoozedCount}</span>
                    <span>owed_mail: {itemsSummary.owedMailCount}</span>
                  </div>
                ) : null}
                <label className="flex cursor-pointer items-center gap-1.5 text-[11px]">
                  <input
                    type="checkbox"
                    checked={includeClosed}
                    onChange={(e) => setIncludeClosed(e.target.checked)}
                  />
                  <span>{isEn ? "Show done/cancelled" : "显示已完结"}</span>
                </label>
              </div>

              <form onSubmit={(e) => void handleCreateItem(e)} className="grid grid-cols-1 gap-2 rounded-xl border border-border bg-muted/20 p-3 sm:grid-cols-12">
                <input
                  type="text"
                  data-testid="workbench-item-title-input"
                  value={newItemTitle}
                  onChange={(e) => setNewItemTitle(e.target.value)}
                  placeholder={isEn ? "Item title" : "事项标题"}
                  className="h-7 rounded-md border border-input bg-background px-2 text-xs sm:col-span-4"
                  required
                />
                <input
                  type="text"
                  data-testid="workbench-item-done-means-input"
                  value={newItemDoneMeans}
                  onChange={(e) => setNewItemDoneMeans(e.target.value)}
                  placeholder={isEn ? "done_means (required acceptance criteria)" : "完成标准 done_means（必填）"}
                  className="h-7 rounded-md border border-input bg-background px-2 text-xs sm:col-span-5"
                  required
                />
                <select
                  value={newItemPriority}
                  onChange={(e) => setNewItemPriority(e.target.value as ItemPriority)}
                  className="h-7 rounded-md border border-input bg-background px-2 text-xs sm:col-span-2"
                >
                  <option value="low">low</option>
                  <option value="normal">normal</option>
                  <option value="high">high</option>
                  <option value="urgent">urgent</option>
                </select>
                <Button type="submit" size="sm" data-testid="workbench-item-create-btn" disabled={busy} className="h-7 sm:col-span-1">
                  <PlusIcon className="size-3.5" aria-hidden="true" />
                </Button>
              </form>

              {items.length === 0 ? (
                <p className="text-muted-foreground">{isEn ? "No tracked items." : "暂无跟踪事项。"}</p>
              ) : (
                <div className="space-y-2">
                  {items.map((item) => {
                    const timeline = expandedEventsByItem[item.id];
                    return (
                      <div
                        key={item.id}
                        data-testid={`workbench-item-${item.id}`}
                        className="space-y-2 rounded-xl border border-border bg-card p-3"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="font-semibold text-foreground">{item.title}</span>
                            <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-[10px]">{item.status}</span>
                            <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-[10px]">v{item.version}</span>
                            <span className="rounded bg-muted px-1.5 py-0.5 text-[10px]">{item.priority}</span>
                            {item.cancelledBy === "owner" ? (
                              <span className="rounded bg-rose-500/15 px-1.5 py-0.5 text-[10px] text-rose-600">
                                {isEn ? "Owner locked" : "主人已锁定取消"}
                              </span>
                            ) : null}
                          </div>
                          <div className="flex flex-wrap items-center gap-1">
                            {item.status !== "done" && item.status !== "cancelled" ? (
                              <Button
                                type="button"
                                size="sm"
                                variant="outline"
                                data-testid={`workbench-item-done-${item.id}`}
                                disabled={busy}
                                onClick={() => void handleTransitionItem(item, "done")}
                              >
                                <CheckCircle2Icon className="mr-1 size-3" aria-hidden="true" />
                                {isEn ? "Done" : "完成"}
                              </Button>
                            ) : null}
                            {item.status === "done" || item.status === "cancelled" || item.status === "snoozed" ? (
                              <Button
                                type="button"
                                size="sm"
                                variant="outline"
                                data-testid={`workbench-item-reopen-${item.id}`}
                                disabled={busy}
                                onClick={() => void handleTransitionItem(item, "open")}
                              >
                                <RotateCcwIcon className="mr-1 size-3" aria-hidden="true" />
                                {isEn ? "Reopen" : "重开"}
                              </Button>
                            ) : null}
                            {item.status !== "cancelled" && item.status !== "done" ? (
                              <>
                                <Button
                                  type="button"
                                  size="sm"
                                  variant="outline"
                                  data-testid={`workbench-item-snooze-${item.id}`}
                                  disabled={busy}
                                  onClick={() => void handleSnoozeItem(item, 1)}
                                >
                                  <ClockIcon className="mr-1 size-3" aria-hidden="true" />
                                  +1h
                                </Button>
                                <Button
                                  type="button"
                                  size="sm"
                                  variant="outline"
                                  data-testid={`workbench-item-cancel-${item.id}`}
                                  disabled={busy}
                                  onClick={() => void handleTransitionItem(item, "cancelled")}
                                >
                                  <XCircleIcon className="mr-1 size-3" aria-hidden="true" />
                                  {isEn ? "Cancel" : "取消"}
                                </Button>
                              </>
                            ) : null}
                            <Button
                              type="button"
                              size="sm"
                              variant="ghost"
                              data-testid={`workbench-item-events-toggle-${item.id}`}
                              onClick={() => void handleToggleEvents(item.id)}
                            >
                              {isEn ? `Events (${item.latestEventSeq})` : `流水 (${item.latestEventSeq})`}
                            </Button>
                          </div>
                        </div>
                        <div className="text-[11px] text-muted-foreground">
                          <span className="font-medium text-foreground">{isEn ? "done_means: " : "完成标准："}</span>
                          {item.doneMeans}
                        </div>
                        {timeline ? (
                          <div className="space-y-1 rounded-lg bg-muted/40 p-2 font-mono text-[10px]">
                            {timeline.map((evt) => (
                              <div key={evt.eventId}>
                                #{evt.seq} [{evt.actorKind}] {evt.action} (mail={evt.mail})
                              </div>
                            ))}
                          </div>
                        ) : null}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          ) : null}

          {tab === "crew_patrols" ? (
            <div data-testid="workbench-panel-crew-patrols" className="space-y-4">
              <div className="space-y-2 rounded-xl border border-border bg-muted/20 p-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="font-semibold text-foreground">
                    {isEn ? "Crew Execution Queue" : "Crew 派单队列"}
                  </div>
                  {crewBudget ? (
                    <span data-testid="workbench-crew-budget" className="rounded bg-background px-2 py-0.5 font-mono text-[11px]">
                      {isEn
                        ? `Slots ${crewBudget.activeGlobal}/${crewBudget.maxGlobal} · Queued ${crewBudget.queuedCount}`
                        : `并发槽位 ${crewBudget.activeGlobal}/${crewBudget.maxGlobal} · 排队 ${crewBudget.queuedCount}`}
                    </span>
                  ) : null}
                </div>
                {projects.length > 0 ? (
                  <form onSubmit={(e) => void handleDispatchCrew(e)} className="space-y-2 pt-1">
                    <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                      <select
                        data-testid="workbench-crew-project"
                        value={dispatchProjectId}
                        onChange={(e) => setDispatchProjectId(e.target.value)}
                        className="h-7 rounded-md border border-input bg-background px-2 text-xs"
                      >
                        {projects.map((p) => (
                          <option key={p.id} value={p.id}>
                            {p.title}
                          </option>
                        ))}
                      </select>
                      <input
                        type="text"
                        data-testid="workbench-crew-title"
                        value={dispatchTitle}
                        onChange={(e) => setDispatchTitle(e.target.value)}
                        placeholder={isEn ? "Crew task title" : "工单标题"}
                        className="h-7 rounded-md border border-input bg-background px-2 text-xs"
                        required
                      />
                    </div>
                    <div className="flex gap-2">
                      <input
                        type="text"
                        data-testid="workbench-crew-prompt"
                        value={dispatchPrompt}
                        onChange={(e) => setDispatchPrompt(e.target.value)}
                        placeholder={isEn ? "Task instructions for isolated Crew" : "Crew 执行指令"}
                        className="h-7 flex-1 rounded-md border border-input bg-background px-2 text-xs"
                        required
                      />
                      <Button type="submit" size="sm" data-testid="workbench-crew-dispatch-btn" disabled={busy}>
                        {isEn ? "Dispatch" : "派发 Crew"}
                      </Button>
                    </div>
                  </form>
                ) : null}
                <div className="space-y-1.5 pt-1">
                  {crews.length === 0 ? (
                    <p className="text-[11px] text-muted-foreground">{isEn ? "No Crew runs recorded." : "暂无 Crew 运行记录。"}</p>
                  ) : (
                    crews.map((crew) => {
                      const canCancel =
                        crew.state === "queued" ||
                        crew.state === "launching" ||
                        crew.state === "running" ||
                        crew.state === "pending_approval";
                      return (
                        <div
                          key={crew.crewId}
                          data-testid={`workbench-crew-${crew.crewId}`}
                          className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/80 bg-background px-2.5 py-1.5"
                        >
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-1.5 font-medium text-foreground">
                              <span className="truncate">{crew.title}</span>
                              <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-[10px]">{crew.state}</span>
                              <span className="text-[10px] text-muted-foreground">auto:{crew.autoCodingUsed}/1</span>
                            </div>
                            {crew.terminalOutcome ? (
                              <div className="text-[11px] text-muted-foreground">{crew.terminalOutcome}</div>
                            ) : null}
                          </div>
                          {canCancel ? (
                            <Button
                              type="button"
                              size="sm"
                              variant="outline"
                              data-testid={`workbench-crew-cancel-${crew.crewId}`}
                              disabled={busy}
                              onClick={() =>
                                void runWork(async () => {
                                  await leaderRequest(`leaders/${leaderId}/crews/${crew.crewId}/cancel`, {});
                                  return isEn ? "Crew cancelled." : "Crew 已取消。";
                                })
                              }
                            >
                              {isEn ? "Cancel" : "取消"}
                            </Button>
                          ) : null}
                        </div>
                      );
                    })
                  )}
                </div>
              </div>

              <div className="space-y-2 rounded-xl border border-border bg-muted/20 p-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="font-semibold text-foreground">{isEn ? "Background Patrols" : "确定性零唤醒巡检"}</div>
                  {patrolSummary ? (
                    <span data-testid="workbench-patrol-savings" className="rounded bg-background px-2 py-0.5 font-mono text-[11px]">
                      {isEn
                        ? `Enabled ${patrolSummary.enabledCount}/${patrolSummary.totalCount} · LLM turns avoided: ${patrolSummary.tokensAvoidedTotal}`
                        : `已启用 ${patrolSummary.enabledCount}/${patrolSummary.totalCount} · 已节省无效唤醒 ${patrolSummary.tokensAvoidedTotal} 次`}
                    </span>
                  ) : null}
                </div>
                <form onSubmit={(e) => void handleCreatePatrol(e)} className="grid grid-cols-1 gap-2 sm:grid-cols-12">
                  <input
                    type="text"
                    data-testid="workbench-patrol-name-input"
                    value={newPatrolName}
                    onChange={(e) => setNewPatrolName(e.target.value)}
                    placeholder={isEn ? "Patrol name" : "巡检名称"}
                    className="h-7 rounded-md border border-input bg-background px-2 text-xs sm:col-span-5"
                    required
                  />
                  <select
                    data-testid="workbench-patrol-kind-select"
                    value={newPatrolKind}
                    onChange={(e) => setNewPatrolKind(e.target.value as PatrolKind)}
                    className="h-7 rounded-md border border-input bg-background px-2 text-xs sm:col-span-4"
                  >
                    <option value="items_due">items_due</option>
                    <option value="threads_attention">threads_attention</option>
                    <option value="git_repo_health">git_repo_health</option>
                    <option value="pr_ci_watch">pr_ci_watch</option>
                    <option value="custom_digest">custom_digest</option>
                  </select>
                  <input
                    type="number"
                    min={1}
                    max={10080}
                    value={newPatrolInterval}
                    onChange={(e) => setNewPatrolInterval(Number(e.target.value) || 30)}
                    className="h-7 rounded-md border border-input bg-background px-2 text-xs sm:col-span-2"
                  />
                  <Button type="submit" size="sm" data-testid="workbench-patrol-add-btn" disabled={busy} className="h-7 sm:col-span-1">
                    <PlusIcon className="size-3.5" aria-hidden="true" />
                  </Button>
                </form>

                <div className="space-y-1.5 pt-1">
                  {patrols.length === 0 ? (
                    <p className="text-[11px] text-muted-foreground">{isEn ? "No patrols configured." : "暂未配置定时巡检。"}</p>
                  ) : (
                    patrols.map((patrol) => {
                      const recentRun = runsByPatrolId[patrol.id]?.[0];
                      return (
                        <div
                          key={patrol.id}
                          data-testid={`workbench-patrol-${patrol.id}`}
                          className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/80 bg-background px-2.5 py-1.5"
                        >
                          <div className="min-w-0 flex-1">
                            <div className="flex flex-wrap items-center gap-1.5 font-medium text-foreground">
                              <span>{patrol.name}</span>
                              <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-[10px]">{patrol.kind}</span>
                              <span className="text-[10px] text-muted-foreground">{patrol.intervalMinutes}m</span>
                              <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-[10px]">{patrol.lastStatus}</span>
                            </div>
                            {recentRun ? (
                              <div className="text-[11px] text-muted-foreground">
                                {recentRun.outcome}: {recentRun.summary}
                              </div>
                            ) : null}
                          </div>
                          <div className="flex items-center gap-1">
                            <Button
                              type="button"
                              size="sm"
                              variant="outline"
                              data-testid={`workbench-patrol-run-${patrol.id}`}
                              disabled={busy}
                              onClick={() =>
                                void runWork(async () => {
                                  const res = await leaderRequest<{ run?: NavigatorPatrolRunRecord }>(
                                    `leaders/${leaderId}/patrols/${patrol.id}/run`,
                                    { force: true },
                                  );
                                  return res.run ? `${res.run.outcome}: ${res.run.summary}` : "OK";
                                })
                              }
                            >
                              <PlayIcon className="mr-1 size-3" aria-hidden="true" />
                              {isEn ? "Run now" : "立即巡检"}
                            </Button>
                            <Button
                              type="button"
                              size="sm"
                              variant="outline"
                              data-testid={`workbench-patrol-toggle-${patrol.id}`}
                              disabled={busy}
                              onClick={() =>
                                void runWork(async () => {
                                  await leaderRequest(`leaders/${leaderId}/patrols/${patrol.id}/update`, {
                                    enabled: !patrol.enabled,
                                  });
                                })
                              }
                            >
                              {patrol.enabled ? (isEn ? "Disable" : "停用") : isEn ? "Enable" : "启用"}
                            </Button>
                            <Button
                              type="button"
                              size="sm"
                              variant="ghost"
                              data-testid={`workbench-patrol-delete-${patrol.id}`}
                              disabled={busy}
                              onClick={() =>
                                void runWork(async () => {
                                  await leaderRequest(`leaders/${leaderId}/patrols/${patrol.id}/delete`, {});
                                })
                              }
                            >
                              <Trash2Icon className="size-3.5 text-destructive" aria-hidden="true" />
                            </Button>
                          </div>
                        </div>
                      );
                    })
                  )}
                </div>
              </div>
            </div>
          ) : null}

          {tab === "squads" ? (
            <div data-testid="workbench-squads-panel" className="space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border bg-muted/20 p-3">
                <div>
                  <div className="font-semibold text-foreground">
                    {isEn ? "Orthogonal Squad Routing (Phase 2)" : "正交 Squad 小队路由层"}
                  </div>
                  <div className="text-[11px] text-muted-foreground">
                    {isEn
                      ? "Permissions stay separate per Navigator. Low-to-high or cross-project handoffs escalate to Needs You."
                      : "成员权限严格正交不合并；跨档位或跨项目交接自动进 Needs You 单次确认，交接上限 max_hops=1。"}
                  </div>
                </div>
                {squadBudget ? (
                  <span data-testid="workbench-squad-budget" className="rounded bg-background px-2 py-0.5 font-mono text-[11px]">
                    {isEn
                      ? `Shared Slots ${squadBudget.activeGlobal}/${squadBudget.maxGlobal} · Queued ${squadBudget.queuedCount}`
                      : `全局共用槽位 ${squadBudget.activeGlobal}/${squadBudget.maxGlobal} · 排队 ${squadBudget.queuedCount}`}
                  </span>
                ) : null}
              </div>

              <form onSubmit={(e) => void handleCreateSquad(e)} className="space-y-2 rounded-xl border border-border bg-muted/15 p-3">
                <div className="flex flex-wrap gap-2">
                  <input
                    type="text"
                    data-testid="workbench-squad-name-input"
                    value={newSquadName}
                    onChange={(e) => setNewSquadName(e.target.value)}
                    placeholder={isEn ? "New Squad name" : "新建 Squad 小队名称"}
                    className="h-7 min-w-44 flex-1 rounded-md border border-input bg-background px-2 text-xs"
                    required
                  />
                  <select
                    data-testid="workbench-squad-topology-select"
                    value={newSquadTopology}
                    onChange={(e) => setNewSquadTopology(e.target.value as SquadTopology)}
                    className="h-7 rounded-md border border-input bg-background px-2 text-xs"
                  >
                    <option value="hub_only">hub_only</option>
                    <option value="bounded_handoff">bounded_handoff</option>
                  </select>
                  <Button
                    type="submit"
                    size="sm"
                    data-testid="workbench-squad-create-btn"
                    disabled={busy || !newSquadName.trim()}
                  >
                    <PlusIcon className="mr-1 size-3.5" aria-hidden="true" />
                    {isEn ? "Create Squad" : "创建 Squad"}
                  </Button>
                </div>
                {allLeaders.some((entry) => entry.leader.id !== leaderId && entry.leader.status !== "archived") ? (
                  <div className="flex flex-wrap gap-1.5">
                    {allLeaders
                      .filter((entry) => entry.leader.id !== leaderId && entry.leader.status !== "archived")
                      .map((entry) => {
                        const checked = newSquadMembers.includes(entry.leader.id);
                        return (
                          <label
                            key={entry.leader.id}
                            className="inline-flex cursor-pointer items-center gap-1 rounded border border-border bg-background px-2 py-0.5 text-[11px]"
                          >
                            <input
                              type="checkbox"
                              data-testid={`workbench-squad-member-checkbox-${entry.leader.id}`}
                              checked={checked}
                              onChange={() =>
                                setNewSquadMembers((prev) =>
                                  prev.includes(entry.leader.id)
                                    ? prev.filter((id) => id !== entry.leader.id)
                                    : [...prev, entry.leader.id],
                                )
                              }
                            />
                            <span>
                              {entry.leader.name} ({entry.leader.capabilityTier ?? "propose"})
                            </span>
                          </label>
                        );
                      })}
                  </div>
                ) : null}
              </form>

              {squads.length === 0 ? (
                <p className="py-3 text-center text-muted-foreground">
                  {isEn ? "This Navigator is not in any Squad yet." : "当前领航员尚未加入任何 Squad 小队。"}
                </p>
              ) : (
                <div className="space-y-3">
                  {squads.map((squad) => {
                    const peers = squad.members.filter((m) => m.leaderId !== leaderId);
                    const draft = handoffDraftBySquad[squad.id] ?? {
                      toLeaderId: peers[0]?.leaderId ?? "",
                      title: "",
                      message: "",
                      requestedAction: "consult" as SquadHandoffAction,
                      itemId: "",
                      projectId: "",
                    };
                    const freezeText = freezeInputBySquad[squad.id] ?? "";
                    const memberName = (id: string) =>
                      allLeaders.find((entry) => entry.leader.id === id)?.leader.name ?? id;
                    const memberTier = (id: string) =>
                      allLeaders.find((entry) => entry.leader.id === id)?.leader.capabilityTier ?? "propose";

                    return (
                      <div
                        key={squad.id}
                        data-testid={`workbench-squad-${squad.id}`}
                        className="space-y-2.5 rounded-xl border border-border bg-background/80 p-3"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="font-semibold text-foreground">{squad.name}</span>
                            <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-[10px]">
                              {squad.topology}
                            </span>
                            <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-[10px]">
                              max_hops={squad.maxHops} · seq={squad.sequence}
                            </span>
                            <span className="text-[10px] text-muted-foreground">
                              hub: {memberName(squad.hubLeaderId)}
                            </span>
                          </div>
                          <div className="flex items-center gap-1.5">
                            <Button
                              type="button"
                              size="sm"
                              variant="outline"
                              data-testid={`workbench-squad-toggle-topology-${squad.id}`}
                              disabled={busy}
                              onClick={() => void handleToggleSquadTopology(squad)}
                            >
                              {squad.topology === "hub_only"
                                ? isEn
                                  ? "Enable bounded_handoff"
                                  : "开放 bounded_handoff"
                                : isEn
                                  ? "Restrict to hub_only"
                                  : "收紧为 hub_only"}
                            </Button>
                          </div>
                        </div>

                        <div className="space-y-1">
                          {squad.members.map((member) => (
                            <div
                              key={member.leaderId}
                              data-testid={`workbench-squad-member-${squad.id}-${member.leaderId}`}
                              className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/70 bg-muted/20 px-2.5 py-1.5"
                            >
                              <div className="flex flex-wrap items-center gap-1.5">
                                <span className="font-medium text-foreground">{memberName(member.leaderId)}</span>
                                <span className="rounded bg-background px-1.5 py-0.5 font-mono text-[10px]">
                                  {memberTier(member.leaderId)}
                                </span>
                                <span
                                  className={`rounded px-1.5 py-0.5 font-mono text-[10px] ${
                                    member.status === "stopped"
                                      ? "bg-amber-500/15 text-amber-700 dark:text-amber-300"
                                      : "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300"
                                  }`}
                                >
                                  {member.status} · stop&lt;={member.stoppedThroughSequence}
                                </span>
                              </div>
                              <div>
                                {member.status === "active" ? (
                                  <Button
                                    type="button"
                                    size="sm"
                                    variant="outline"
                                    data-testid={`workbench-squad-stop-${squad.id}-${member.leaderId}`}
                                    disabled={busy}
                                    onClick={() =>
                                      void runWork(async () => {
                                        await leaderRequest(`squads/${squad.id}/members/${member.leaderId}/stop`, {});
                                        return isEn ? "Member stopped cleanly." : "已局部停止该成员。";
                                      })
                                    }
                                  >
                                    <PauseCircleIcon className="mr-1 size-3" aria-hidden="true" />
                                    {isEn ? "Stop member" : "停止成员"}
                                  </Button>
                                ) : (
                                  <Button
                                    type="button"
                                    size="sm"
                                    variant="outline"
                                    data-testid={`workbench-squad-resume-${squad.id}-${member.leaderId}`}
                                    disabled={busy}
                                    onClick={() =>
                                      void runWork(async () => {
                                        await leaderRequest(`squads/${squad.id}/members/${member.leaderId}/resume`, {});
                                        return isEn ? "Member resumed." : "已恢复成员接单。";
                                      })
                                    }
                                  >
                                    <PlayIcon className="mr-1 size-3" aria-hidden="true" />
                                    {isEn ? "Resume" : "恢复"}
                                  </Button>
                                )}
                              </div>
                            </div>
                          ))}
                        </div>

                        <div className="space-y-1.5 rounded-lg border border-border/60 bg-muted/15 p-2">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <input
                              type="text"
                              data-testid={`workbench-squad-freeze-input-${squad.id}`}
                              value={freezeText}
                              onChange={(e) =>
                                setFreezeInputBySquad((prev) => ({ ...prev, [squad.id]: e.target.value }))
                              }
                              placeholder={isEn ? "Freeze itemId" : "输入要冻结的事项 itemId"}
                              className="h-7 min-w-36 flex-1 rounded-md border border-input bg-background px-2 font-mono text-[11px]"
                            />
                            <Button
                              type="button"
                              size="sm"
                              variant="outline"
                              data-testid={`workbench-squad-freeze-btn-${squad.id}`}
                              disabled={busy || !freezeText.trim()}
                              onClick={() => void handleFreezeSquadItem(squad.id, freezeText, true)}
                            >
                              <LockIcon className="mr-1 size-3" aria-hidden="true" />
                              {isEn ? "Freeze item" : "冻结事项"}
                            </Button>
                          </div>
                          {squad.frozenItems.length > 0 ? (
                            <div className="flex flex-wrap gap-1">
                              {squad.frozenItems.map((fid) => (
                                <button
                                  key={fid}
                                  type="button"
                                  data-testid={`workbench-squad-unfreeze-${squad.id}-${fid}`}
                                  disabled={busy}
                                  onClick={() => void handleFreezeSquadItem(squad.id, fid, false)}
                                  className="inline-flex items-center gap-1 rounded border border-amber-500/40 bg-amber-500/10 px-1.5 py-0.5 font-mono text-[10px] text-amber-800 dark:text-amber-300"
                                >
                                  <UnlockIcon className="size-2.5" aria-hidden="true" />
                                  {fid}
                                </button>
                              ))}
                            </div>
                          ) : null}
                        </div>

                        {peers.length > 0 ? (
                          <form
                            onSubmit={(e) => void handleSendSquadHandoff(squad, e)}
                            className="grid grid-cols-1 gap-1.5 rounded-lg border border-border/60 bg-muted/15 p-2 sm:grid-cols-12"
                          >
                            <select
                              data-testid={`workbench-squad-handoff-target-${squad.id}`}
                              value={draft.toLeaderId}
                              onChange={(e) =>
                                setHandoffDraftBySquad((prev) => ({
                                  ...prev,
                                  [squad.id]: { ...draft, toLeaderId: e.target.value },
                                }))
                              }
                              className="h-7 rounded-md border border-input bg-background px-2 text-xs sm:col-span-4"
                            >
                              {peers.map((peer) => (
                                <option key={peer.leaderId} value={peer.leaderId}>
                                  {memberName(peer.leaderId)} ({memberTier(peer.leaderId)})
                                </option>
                              ))}
                            </select>
                            <select
                              data-testid={`workbench-squad-handoff-action-${squad.id}`}
                              value={draft.requestedAction}
                              onChange={(e) =>
                                setHandoffDraftBySquad((prev) => ({
                                  ...prev,
                                  [squad.id]: {
                                    ...draft,
                                    requestedAction: e.target.value as SquadHandoffAction,
                                  },
                                }))
                              }
                              className="h-7 rounded-md border border-input bg-background px-2 text-xs sm:col-span-3"
                            >
                              <option value="consult">consult</option>
                              <option value="review">review</option>
                              <option value="dispatch">dispatch</option>
                            </select>
                            <select
                              data-testid={`workbench-squad-handoff-project-${squad.id}`}
                              value={draft.projectId}
                              onChange={(e) =>
                                setHandoffDraftBySquad((prev) => ({
                                  ...prev,
                                  [squad.id]: { ...draft, projectId: e.target.value },
                                }))
                              }
                              className="h-7 rounded-md border border-input bg-background px-2 text-xs sm:col-span-3"
                            >
                              <option value="">{isEn ? "No project" : "不限定项目"}</option>
                              {projects.map((proj) => (
                                <option key={proj.id} value={proj.id}>
                                  {proj.title}
                                </option>
                              ))}
                            </select>
                            <input
                              type="text"
                              data-testid={`workbench-squad-handoff-item-${squad.id}`}
                              value={draft.itemId}
                              onChange={(e) =>
                                setHandoffDraftBySquad((prev) => ({
                                  ...prev,
                                  [squad.id]: { ...draft, itemId: e.target.value },
                                }))
                              }
                              placeholder={isEn ? "itemId (optional)" : "itemId（可选）"}
                              className="h-7 rounded-md border border-input bg-background px-2 font-mono text-[11px] sm:col-span-2"
                            />
                            <input
                              type="text"
                              data-testid={`workbench-squad-handoff-title-${squad.id}`}
                              value={draft.title}
                              onChange={(e) =>
                                setHandoffDraftBySquad((prev) => ({
                                  ...prev,
                                  [squad.id]: { ...draft, title: e.target.value },
                                }))
                              }
                              placeholder={isEn ? "Handoff title" : "交接任务标题"}
                              className="h-7 rounded-md border border-input bg-background px-2 text-xs sm:col-span-4"
                              required
                            />
                            <input
                              type="text"
                              data-testid={`workbench-squad-handoff-msg-${squad.id}`}
                              value={draft.message}
                              onChange={(e) =>
                                setHandoffDraftBySquad((prev) => ({
                                  ...prev,
                                  [squad.id]: { ...draft, message: e.target.value },
                                }))
                              }
                              placeholder={isEn ? "Structured handoff instructions" : "交接内容说明"}
                              className="h-7 rounded-md border border-input bg-background px-2 text-xs sm:col-span-6"
                              required
                            />
                            <Button
                              type="submit"
                              size="sm"
                              data-testid={`workbench-squad-handoff-send-${squad.id}`}
                              disabled={busy || !draft.title.trim() || !draft.message.trim()}
                              className="sm:col-span-2"
                            >
                              <SendIcon className="mr-1 size-3" aria-hidden="true" />
                              {isEn ? "Send" : "交接"}
                            </Button>
                          </form>
                        ) : null}

                        {squad.handoffs.length > 0 ? (
                          <div className="space-y-1">
                            {squad.handoffs.slice(0, 6).map((h) => (
                              <div
                                key={h.handoffId}
                                data-testid={`workbench-squad-handoff-${h.handoffId}`}
                                className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/60 px-2 py-1 text-[11px]"
                              >
                                <div className="flex flex-wrap items-center gap-1.5">
                                  <span className="font-mono text-[10px]">seq#{h.squadSequence}</span>
                                  <span className="font-medium text-foreground">{h.title}</span>
                                  <span className="text-muted-foreground">
                                    {memberName(h.fromLeaderId)} -&gt; {memberName(h.toLeaderId)}
                                  </span>
                                  <span className="rounded bg-muted px-1 py-0.2 font-mono text-[10px]">
                                    {h.state}
                                  </span>
                                </div>
                                {h.state === "running" || h.state === "launching" || h.state === "queued" || h.state === "pending_approval" ? (
                                  <Button
                                    type="button"
                                    size="sm"
                                    variant="ghost"
                                    data-testid={`workbench-squad-handoff-cancel-${h.handoffId}`}
                                    disabled={busy}
                                    onClick={() =>
                                      void runWork(async () => {
                                        await leaderRequest(`squads/${squad.id}/handoffs/${h.handoffId}/cancel`, {});
                                        return isEn ? "Handoff cancelled." : "交接已取消。";
                                      })
                                    }
                                  >
                                    {isEn ? "Cancel" : "取消"}
                                  </Button>
                                ) : null}
                              </div>
                            ))}
                          </div>
                        ) : null}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          ) : null}

          {tab === "home" && homeSnapshot ? (
            <div data-testid="workbench-panel-home" className="space-y-3">
              {homeConflict ? (
                <div
                  data-testid="workbench-home-conflict-banner"
                  className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-[11px] text-amber-700 dark:text-amber-300"
                >
                  <span>
                    {isEn
                      ? "Memory changed remotely since your draft started. Reload the latest snapshot before reapplying your edits."
                      : "远端记忆文件在你编辑期间已更新，请重新载入最新快照后再保存修改。"}
                  </span>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    data-testid="workbench-home-reload-btn"
                    disabled={busy}
                    onClick={() => {
                      void handleReloadMemoryConflict();
                    }}
                  >
                    {isEn ? "Reload Latest" : "重新载入最新"}
                  </Button>
                </div>
              ) : null}
              <div className="space-y-1">
                <div className="flex items-center justify-between">
                  <span className="font-semibold text-foreground">
                    NAVIGATOR.md ({isEn ? "Host-managed read-only" : "宿主只读能力清单"})
                  </span>
                </div>
                <pre
                  data-testid="workbench-home-manifest"
                  className="max-h-36 overflow-auto whitespace-pre-wrap rounded-lg border border-border bg-muted/35 p-2 font-mono text-[11px] text-foreground"
                >
                  {homeSnapshot.navigatorManifest}
                </pre>
              </div>

              <div className="space-y-1">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-semibold text-foreground">SOUL.md</span>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    data-testid="workbench-home-save-soul"
                    disabled={busy}
                    onClick={() => void handleSaveHomeFile("soul", draftSoul)}
                  >
                    <SaveIcon className="mr-1 size-3" aria-hidden="true" />
                    {isEn ? "Save SOUL.md" : "保存 SOUL.md"}
                  </Button>
                </div>
                <textarea
                  data-testid="workbench-home-soul-input"
                  rows={3}
                  value={draftSoul}
                  onChange={(e) => {
                    dirtyHomeRef.current.soul = true;
                    draftValuesRef.current.soul = e.target.value;
                    setDraftSoul(e.target.value);
                  }}
                  className="w-full rounded-lg border border-input bg-background p-2 font-mono text-[11px]"
                />
              </div>

              <div className="space-y-1">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-semibold text-foreground">
                    CREW.md ({isEn ? "Desktop-only Crew manual" : "仅桌面端可见的 Crew 手册"})
                  </span>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    data-testid="workbench-home-save-crew"
                    disabled={busy}
                    onClick={() => void handleSaveHomeFile("crew", draftCrewManual)}
                  >
                    <SaveIcon className="mr-1 size-3" aria-hidden="true" />
                    {isEn ? "Save CREW.md" : "保存 CREW.md"}
                  </Button>
                </div>
                <textarea
                  data-testid="workbench-home-crew-input"
                  rows={3}
                  value={draftCrewManual}
                  onChange={(e) => {
                    dirtyHomeRef.current.crew = true;
                    draftValuesRef.current.crew = e.target.value;
                    setDraftCrewManual(e.target.value);
                  }}
                  className="w-full rounded-lg border border-input bg-background p-2 font-mono text-[11px]"
                />
              </div>

              <div className="space-y-1">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-semibold text-foreground">
                    private/MEMORY.md ({homeSnapshot.privateMemorySha256.slice(0, 8)})
                  </span>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    data-testid="workbench-home-save-memory"
                    disabled={busy}
                    onClick={() =>
                      void handleSaveHomeFile(
                        "memory",
                        draftMemory,
                        draftBaseShaRef.current.memory || homeSnapshot.privateMemorySha256,
                      )
                    }
                  >
                    <SaveIcon className="mr-1 size-3" aria-hidden="true" />
                    {isEn ? "Save MEMORY.md" : "保存 MEMORY.md"}
                  </Button>
                </div>
                <textarea
                  data-testid="workbench-home-memory-input"
                  rows={4}
                  value={draftMemory}
                  onChange={(e) => {
                    if (!dirtyHomeRef.current.memory) {
                      draftBaseShaRef.current.memory =
                        draftBaseShaRef.current.memory || homeSnapshot.privateMemorySha256;
                      dirtyHomeRef.current.memory = true;
                    }
                    draftValuesRef.current.memory = e.target.value;
                    setDraftMemory(e.target.value);
                  }}
                  className="w-full rounded-lg border border-input bg-background p-2 font-mono text-[11px]"
                />
              </div>

              <div className="flex flex-wrap gap-3 text-[11px] text-muted-foreground">
                <span>private/memory/: {homeSnapshot.privateNotes.length}</span>
                <span>groups/: {homeSnapshot.groupScopes.length}</span>
                <span>skills/: {homeSnapshot.skills.length}</span>
              </div>
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}
