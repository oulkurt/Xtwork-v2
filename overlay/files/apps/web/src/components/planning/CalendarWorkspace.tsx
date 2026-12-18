import {
  BellIcon,
  CalendarDaysIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  LockIcon,
  PlusIcon,
  RefreshCwIcon,
  Trash2Icon,
  XIcon,
} from "lucide-react";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { cn } from "../../lib/utils";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Skeleton } from "../ui/skeleton";
import { Textarea } from "../ui/textarea";
import { toastManager } from "../ui/toast";
import { useDelayedBusy } from "../xtwork/useDelayedBusy";
import { formatXtworkError } from "../xtwork/xtworkErrorMessages";
import "../xtwork/xtworkMotion.css";
import {
  calendarSelectEventName,
  consumePendingCalendarSelectEvent,
  createCalendarEvent,
  createCalendarGroup,
  createPlanningReminder,
  createPlanningTag,
  deleteCalendarEvent,
  deleteCalendarGroup,
  deletePlanningReminder,
  deletePlanningTag,
  isCalendarConflictError,
  listCalendarEvents,
  listCalendarGroups,
  listPlanningTags,
  planningChangedEvent,
  updateCalendarEvent,
  updateCalendarGroup,
  type CalendarEvent,
  type PlanningGroup,
  type PlanningTag,
} from "./calendarClient";
import { calendarGroupColor, PlanningGroupTagManager } from "./PlanningGroupTagManager";
import { usePluginDockStore } from "../plugins/pluginDockStore";
import { rescheduleTodo, TodoScheduleDialog, useScheduledTodos } from "./TodoSchedule";
import { PlanningNativeSyncControl } from "./PlanningNativeSyncControl";

const DEFAULT_DURATION_MS = 60 * 60 * 1_000;
const DRAG_SNAP_MINUTES = 15;
const HOUR_HEIGHT = 52;

const eventClass =
  "@container/event rounded-lg text-left font-medium hover:brightness-[.97] dark:hover:brightness-110 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring";

function eventStyle(event: CalendarEvent, isTodo: boolean) {
  const color = calendarGroupColor(event.group) ?? (isTodo ? "#00a576" : "#008deb");
  return {
    backgroundColor: `color-mix(in srgb, ${color} 14%, var(--card))`,
    color: `color-mix(in srgb, ${color} 35%, var(--foreground))`,
  };
}

type CalendarMode = "day" | "week" | "month";

interface EventDraft {
  readonly title: string;
  readonly notes: string;
  readonly startAt: number;
  readonly endAt: number;
  readonly allDay: boolean;
  readonly groupId: string;
  readonly tagIds: ReadonlyArray<string>;
  readonly todoId: string;
}

interface TimedSegment {
  readonly event: CalendarEvent;
  readonly startAt: number;
  readonly endAt: number;
  lane: number;
  laneCount: number;
}

interface SlotDragState {
  readonly day: number;
  readonly anchorMinute: number;
  readonly pointerId: number;
  readonly startClientY: number;
  isDragging: boolean;
}

interface EventDragState {
  readonly event: CalendarEvent;
  readonly mode: "move" | "resize";
  readonly pointerId: number;
  readonly startClientX: number;
  readonly startClientY: number;
  readonly origStartAt: number;
  readonly origEndAt: number;
  readonly origColumnDay: number;
  targetDay: number;
  deltaMinutes: number;
  moved: boolean;
}

function startOfDay(value: number | Date): number {
  const date = new Date(value);
  date.setHours(0, 0, 0, 0);
  return date.getTime();
}

function startOfWeek(value: number | Date): number {
  const date = new Date(value);
  date.setHours(0, 0, 0, 0);
  date.setDate(date.getDate() - ((date.getDay() + 6) % 7));
  return date.getTime();
}

function addDays(value: number, amount: number): number {
  const date = new Date(value);
  date.setDate(date.getDate() + amount);
  return date.getTime();
}

function addMonths(value: number, amount: number): number {
  const date = new Date(value);
  date.setMonth(date.getMonth() + amount, 1);
  return date.getTime();
}

function nextDayStart(value: number): number {
  return addDays(startOfDay(value), 1);
}

function atLocalMinute(day: number, minute: number): number {
  const date = new Date(day);
  date.setHours(0, minute, 0, 0);
  return date.getTime();
}

function eventEndAt(event: CalendarEvent): number {
  return event.endAt ?? (event.allDay ? nextDayStart(event.startAt) : event.startAt + 30 * 60 * 1_000);
}

function eventOccursOnDay(event: CalendarEvent, day: number): boolean {
  const dayEnd = nextDayStart(day);
  return event.startAt < dayEnd && eventEndAt(event) > day;
}

function minuteOffset(value: number, day: number): number {
  if (value <= day) return 0;
  if (value >= nextDayStart(day)) return 24 * 60;
  const date = new Date(value);
  return date.getHours() * 60 + date.getMinutes();
}

function formatTime(value: number): string {
  return new Intl.DateTimeFormat("zh-CN", {
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(value);
}

function formatDayShort(value: number): string {
  return new Intl.DateTimeFormat("zh-CN", {
    month: "numeric",
    day: "numeric",
    weekday: "short",
  }).format(value);
}

function toDatetimeLocalValue(timestamp: number): string {
  const d = new Date(timestamp);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function toDateLocalValue(timestamp: number): string {
  const d = new Date(timestamp);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function parseDatetimeLocalValue(value: string): number | undefined {
  if (!value) return undefined;
  const parsed = new Date(value).getTime();
  return Number.isFinite(parsed) ? parsed : undefined;
}

function parseDateLocalValue(value: string): number | undefined {
  if (!value) return undefined;
  const parts = value.split("-").map(Number);
  if (parts.length !== 3 || parts.some((n) => !Number.isFinite(n))) return undefined;
  return new Date(parts[0]!, parts[1]! - 1, parts[2]!, 0, 0, 0, 0).getTime();
}

function draftFromEvent(
  event?: CalendarEvent,
  defaultStart = Math.ceil(Date.now() / DEFAULT_DURATION_MS) * DEFAULT_DURATION_MS,
  defaultEnd = defaultStart + DEFAULT_DURATION_MS,
): EventDraft {
  return {
    title: event?.title ?? "",
    notes: event?.notes ?? "",
    startAt: event?.startAt ?? defaultStart,
    endAt: event?.endAt ?? (event ? eventEndAt(event) : defaultEnd),
    allDay: event?.allDay ?? false,
    groupId: event?.groupId ?? "__none__",
    tagIds: event?.tags.map((tag) => tag.id) ?? [],
    todoId: event?.todoId ?? "",
  };
}

function buildDayTimedSegments(events: ReadonlyArray<CalendarEvent>, day: number): TimedSegment[] {
  const dayEnd = nextDayStart(day);
  const raw = events
    .filter((event) => !event.allDay && event.startAt < dayEnd && eventEndAt(event) > day)
    .sort((a, b) => a.startAt - b.startAt || eventEndAt(a) - eventEndAt(b));

  const result: TimedSegment[] = [];
  let active: TimedSegment[] = [];
  let cluster: TimedSegment[] = [];
  let clusterEnd = -Infinity;
  let clusterLaneCount = 1;

  const finishCluster = () => {
    for (const seg of cluster) seg.laneCount = clusterLaneCount;
  };

  for (const event of raw) {
    const segStart = Math.max(event.startAt, day);
    const segEnd = Math.min(eventEndAt(event), dayEnd);
    if (segStart >= clusterEnd) {
      finishCluster();
      active = [];
      cluster = [];
      clusterEnd = -Infinity;
      clusterLaneCount = 1;
    }
    active = active.filter((seg) => seg.endAt > segStart);
    const occupied = new Set(active.map((seg) => seg.lane));
    let lane = 0;
    while (occupied.has(lane)) lane += 1;

    const seg: TimedSegment = { event, startAt: segStart, endAt: segEnd, lane, laneCount: 1 };
    active.push(seg);
    cluster.push(seg);
    clusterEnd = Math.max(clusterEnd, segEnd);
    clusterLaneCount = Math.max(clusterLaneCount, ...active.map((item) => item.lane + 1));
    result.push(seg);
  }
  finishCluster();
  return result;
}

export function CalendarWorkspace({
  docked = false,
  active = true,
}: { docked?: boolean; active?: boolean } = {}) {
  const todos = useScheduledTodos(active);
  const todoById = useMemo(() => new Map(todos.map((todo) => [todo.id, todo])), [todos]);
  const focusDay = usePluginDockStore((state) => state.calendarFocusDay);
  const [events, setEvents] = useState<CalendarEvent[]>([]);
  const [groups, setGroups] = useState<PlanningGroup[]>([]);
  const [tags, setTags] = useState<PlanningTag[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [mode, setMode] = useState<CalendarMode>(docked ? "day" : "week");
  const [cursor, setCursor] = useState(() => Date.now());
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [createDraft, setCreateDraft] = useState<EventDraft>(() => draftFromEvent());
  const [createReminderOffsetMin, setCreateReminderOffsetMin] = useState<string>("none");
  const [creating, setCreating] = useState(false);

  const [slotPreview, setSlotPreview] = useState<{
    readonly day: number;
    readonly startMinute: number;
    readonly endMinute: number;
  } | null>(null);
  const [eventDragPreview, setEventDragPreview] = useState<{
    readonly id: string;
    readonly origStartAt: number;
    readonly origEndAt: number;
    readonly startAt: number;
    readonly endAt: number;
  } | null>(null);

  const slotDragRef = useRef<SlotDragState | null>(null);
  const eventDragRef = useRef<EventDragState | null>(null);
  const dragCleanupRef = useRef<(() => void) | null>(null);
  const suppressClickRef = useRef(false);
  const weekScrollRef = useRef<HTMLDivElement>(null);
  const scrolledWeekRef = useRef<number | null>(null);
  const createTitleInputRef = useRef<HTMLInputElement>(null);
  const today = useMemo(() => startOfDay(Date.now()), []);
  const showLoadingSkeleton = useDelayedBusy(loading, { delayMs: 300, minVisibleMs: 500 });

  const loadAll = useCallback(async () => {
    setLoadError(null);
    try {
      const [nextEvents, nextGroups, nextTags] = await Promise.all([
        listCalendarEvents(),
        listCalendarGroups(),
        listPlanningTags(),
      ]);
      setEvents(nextEvents);
      setGroups(nextGroups);
      setTags(nextTags);
    } catch (error) {
      const message = formatXtworkError(error, { fallback: "加载日程数据失败" });
      setLoadError(message);
      toastManager.add({ type: "error", title: message });
    } finally {
      setLoading(false);
    }
  }, []);

  const [pendingFocusEventId, setPendingFocusEventId] = useState<string | null>(() =>
    consumePendingCalendarSelectEvent(),
  );

  useEffect(() => {
    void loadAll();
    const onChanged = () => {
      void loadAll();
    };
    const onSelectEvent = (event: Event) => {
      const detail = (event as CustomEvent<{ eventId?: string } | undefined>).detail;
      const targetId = detail?.eventId ?? consumePendingCalendarSelectEvent();
      if (!targetId) return;
      consumePendingCalendarSelectEvent();
      setSelectedId(targetId);
      setPendingFocusEventId(targetId);
    };
    window.addEventListener(planningChangedEvent, onChanged);
    window.addEventListener(calendarSelectEventName, onSelectEvent);
    return () => {
      window.removeEventListener(planningChangedEvent, onChanged);
      window.removeEventListener(calendarSelectEventName, onSelectEvent);
    };
  }, [loadAll]);

  useEffect(() => {
    return () => {
      dragCleanupRef.current?.();
      dragCleanupRef.current = null;
    };
  }, []);

  useEffect(() => {
    if (!slotPreview) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || createOpen || !slotDragRef.current) return;
      event.preventDefault();
      event.stopPropagation();
      slotDragRef.current = null;
      setSlotPreview(null);
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [createOpen, slotPreview]);

  useEffect(() => {
    if (!pendingFocusEventId) return;
    const match = events.find((item) => item.id === pendingFocusEventId);
    if (!match) return;
    setSelectedId(match.id);
    setCursor(startOfDay(match.startAt));
    scrolledWeekRef.current = null;
    setPendingFocusEventId(null);
  }, [events, pendingFocusEventId]);

  useEffect(() => {
    if (!active || focusDay === null) return;
    setCursor(focusDay);
    setMode("day");
    setSelectedId(null);
    usePluginDockStore.setState({ calendarFocusDay: null });
  }, [active, focusDay]);

  const dayCount = mode === "day" ? 1 : 7;
  const weekStart = mode === "day" ? startOfDay(cursor) : startOfWeek(cursor);
  const weekDays = useMemo(
    () => Array.from({ length: dayCount }, (_, index) => addDays(weekStart, index)),
    [dayCount, weekStart],
  );
  const monthStart = useMemo(() => {
    const d = new Date(cursor);
    return new Date(d.getFullYear(), d.getMonth(), 1).getTime();
  }, [cursor]);

  useLayoutEffect(() => {
    if (mode === "month" || !active) {
      scrolledWeekRef.current = null;
      return;
    }
    if (scrolledWeekRef.current === weekStart) return;
    const scroller = weekScrollRef.current;
    if (!scroller) return;
    const nowMin = minuteOffset(Date.now(), today);
    const targetTop = Math.max(0, (nowMin / 60 - 2) * HOUR_HEIGHT);
    scroller.scrollTop = targetTop;
    scrolledWeekRef.current = weekStart;
  }, [active, loading, mode, today, weekStart]);

  const heading =
    mode === "day"
      ? formatDayShort(cursor)
      : mode === "week"
      ? `${formatDayShort(weekStart)} - ${formatDayShort(addDays(weekStart, 6))}`
      : new Intl.DateTimeFormat("zh-CN", { year: "numeric", month: "long" }).format(monthStart);

  const selectedTodo = selectedId ? todoById.get(selectedId) : undefined;
  const selectedEvent = useMemo(
    () => events.find((item) => item.id === selectedId) ?? null,
    [events, selectedId],
  );

  const groupUsageCounts = useMemo(() => {
    const map = new Map<string, number>();
    for (const event of events) {
      if (event.groupId) map.set(event.groupId, (map.get(event.groupId) ?? 0) + 1);
    }
    return map;
  }, [events]);

  const openCreateModal = useCallback((startAt?: number, endAt?: number, allDay = false) => {
    const base =
      startAt ?? Math.ceil(Date.now() / DEFAULT_DURATION_MS) * DEFAULT_DURATION_MS;
    const finish = endAt && endAt > base ? endAt : base + DEFAULT_DURATION_MS;
    setCreateDraft({
      ...draftFromEvent(undefined, base, finish),
      allDay,
    });
    setCreateReminderOffsetMin("none");
    setCreateOpen(true);
  }, []);

  const handleCreateSubmit = async () => {
    if (!createDraft.title.trim() || creating) return;
    if (createDraft.endAt < createDraft.startAt) {
      toastManager.add({ type: "error", title: "结束时间不能早于开始时间" });
      return;
    }
    setCreating(true);
    try {
      const reminders =
        createReminderOffsetMin === "none"
          ? undefined
          : [
              {
                triggerAt: Math.max(
                  1_000,
                  createDraft.startAt - Number(createReminderOffsetMin) * 60_000,
                ),
              },
            ];
      const created = await createCalendarEvent({
        title: createDraft.title.trim(),
        ...(createDraft.notes.trim() ? { notes: createDraft.notes.trim() } : {}),
        startAt: createDraft.startAt,
        endAt: createDraft.endAt,
        allDay: createDraft.allDay,
        ...(createDraft.groupId !== "__none__" ? { groupId: createDraft.groupId } : {}),
        tagIds: createDraft.tagIds,
        ...(reminders ? { reminders } : {}),
        ...(createDraft.todoId.trim() ? { todoId: createDraft.todoId.trim() } : {}),
      });
      setEvents((current) => [...current, created].sort((a, b) => a.startAt - b.startAt));
      setCreateOpen(false);
      setSlotPreview(null);
      setSelectedId(created.id);
      toastManager.add({ type: "success", title: "已创建日程" });
    } catch (error) {
      toastManager.add({
        type: "error",
        title: formatXtworkError(error, { fallback: "创建日程失败" }),
      });
    } finally {
      setCreating(false);
    }
  };

  const handleDeleteEvent = useCallback(
    async (target: CalendarEvent) => {
      if (target.nativeOrigin?.canWrite === false) return;
      const wasSelected = selectedId === target.id;
      setEvents((current) => current.filter((item) => item.id !== target.id));
      if (wasSelected) setSelectedId(null);
      const canUndoRestore = target.nativeOrigin === undefined;
      try {
        await deleteCalendarEvent(target.id);
        if (!canUndoRestore) {
          toastManager.add({
            type: "info",
            title: `已删除同步日程「${target.title}」`,
            timeout: 4_000,
          });
          return;
        }
        let undone = false;
        const toastId = toastManager.add({
          type: "info",
          title: `已删除日程「${target.title}」`,
          timeout: 6_000,
          actionProps: {
            children: "撤销",
            onClick: () => {
              if (undone) return;
              undone = true;
              toastManager.close(toastId);
              void (async () => {
                try {
                  const restored = await createCalendarEvent({
                    title: target.title,
                    ...(target.notes !== undefined ? { notes: target.notes } : {}),
                    startAt: target.startAt,
                    ...(target.endAt !== undefined ? { endAt: target.endAt } : {}),
                    allDay: target.allDay,
                    ...(target.groupId !== undefined ? { groupId: target.groupId } : {}),
                    tagIds: target.tags.map((item) => item.id),
                    ...(target.reminders.length > 0
                      ? {
                          reminders: target.reminders.map((rem) => ({
                            triggerAt: rem.snoozedUntil ?? rem.triggerAt,
                          })),
                        }
                      : {}),
                    ...(target.workspaceId !== undefined ? { workspaceId: target.workspaceId } : {}),
                    ...(target.todoId !== undefined ? { todoId: target.todoId } : {}),
                  });
                  setEvents((current) =>
                    [...current.filter((item) => item.id !== restored.id), restored].sort(
                      (a, b) => a.startAt - b.startAt,
                    ),
                  );
                  setSelectedId(restored.id);
                  toastManager.add({ type: "success", title: `已恢复日程「${restored.title}」` });
                } catch (restoreError) {
                  toastManager.add({
                    type: "error",
                    title: formatXtworkError(restoreError, { fallback: "撤销删除失败" }),
                  });
                }
              })();
            },
          },
        });
      } catch (error) {
        setEvents((current) =>
          current.some((item) => item.id === target.id)
            ? current
            : [...current, target].sort((a, b) => a.startAt - b.startAt),
        );
        if (wasSelected) {
          setSelectedId((current) => current ?? target.id);
        }
        toastManager.add({
          type: "error",
          title: formatXtworkError(error, { fallback: "删除日程失败" }),
        });
      }
    },
    [selectedId],
  );

  const handleCreateGroup = async (name: string, color: string) => {
    try {
      const created = await createCalendarGroup({ name, color });
      setGroups((current) => [...current, created]);
      toastManager.add({ type: "success", title: `已创建分组「${created.name}」` });
    } catch (error) {
      toastManager.add({
        type: "error",
        title: formatXtworkError(error, { fallback: "创建分组失败" }),
      });
    }
  };

  const handleRenameGroup = async (group: PlanningGroup, name: string) => {
    try {
      const updated = await updateCalendarGroup({ id: group.id, name });
      setGroups((current) => current.map((item) => (item.id === updated.id ? updated : item)));
      setEvents((current) =>
        current.map((ev) => (ev.groupId === updated.id ? { ...ev, group: updated } : ev)),
      );
      toastManager.add({ type: "success", title: "已重命名分组" });
    } catch (error) {
      toastManager.add({
        type: "error",
        title: formatXtworkError(error, { fallback: "重命名分组失败" }),
      });
    }
  };

  const handleDeleteGroup = async (group: PlanningGroup) => {
    try {
      await deleteCalendarGroup(group.id);
      setGroups((current) => current.filter((item) => item.id !== group.id));
      setEvents((current) =>
        current.map((ev) => {
          if (ev.groupId !== group.id) return ev;
          const { groupId: _gId, group: _g, ...rest } = ev;
          return rest;
        }),
      );
      toastManager.add({ type: "success", title: `已删除分组「${group.name}」` });
    } catch (error) {
      toastManager.add({
        type: "error",
        title: formatXtworkError(error, { fallback: "删除分组失败" }),
      });
    }
  };

  const handleCreateTag = async (name: string, color: string) => {
    try {
      const created = await createPlanningTag({ name, color });
      setTags((current) => [...current, created]);
      toastManager.add({ type: "success", title: `已创建标签 #${created.name}` });
    } catch (error) {
      toastManager.add({
        type: "error",
        title: formatXtworkError(error, { fallback: "创建标签失败" }),
      });
    }
  };

  const handleDeleteTag = async (tag: PlanningTag) => {
    try {
      await deletePlanningTag(tag.id);
      setTags((current) => current.filter((item) => item.id !== tag.id));
      setEvents((current) =>
        current.map((ev) => ({ ...ev, tags: ev.tags.filter((item) => item.id !== tag.id) })),
      );
      toastManager.add({ type: "success", title: `已删除标签 #${tag.name}` });
    } catch (error) {
      toastManager.add({
        type: "error",
        title: formatXtworkError(error, { fallback: "删除标签失败" }),
      });
    }
  };

  const minuteAtClientY = (clientY: number, container: HTMLElement): number => {
    const bounds = container.getBoundingClientRect();
    const rawMinutes = ((clientY - bounds.top) / bounds.height) * 24 * 60;
    return Math.max(
      0,
      Math.min(
        24 * 60 - DRAG_SNAP_MINUTES,
        Math.round(rawMinutes / DRAG_SNAP_MINUTES) * DRAG_SNAP_MINUTES,
      ),
    );
  };

  const handleSlotPointerDown = (
    event: ReactPointerEvent<HTMLDivElement>,
    day: number,
  ) => {
    if (
      event.button !== 0 ||
      (event.target instanceof Element && event.target.closest("[data-calendar-event]"))
    ) {
      return;
    }
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    slotDragRef.current = {
      day,
      anchorMinute: minuteAtClientY(event.clientY, event.currentTarget),
      pointerId: event.pointerId,
      startClientY: event.clientY,
      isDragging: false,
    };
  };

  const handleSlotPointerMove = (
    event: ReactPointerEvent<HTMLDivElement>,
    day: number,
  ) => {
    const drag = slotDragRef.current;
    if (!drag || drag.day !== day || drag.pointerId !== event.pointerId) return;
    if (!drag.isDragging && Math.abs(event.clientY - drag.startClientY) < 6) return;
    drag.isDragging = true;
    const currentMin = minuteAtClientY(event.clientY, event.currentTarget);
    setSlotPreview({
      day,
      startMinute: Math.min(drag.anchorMinute, currentMin),
      endMinute: Math.min(24 * 60, Math.max(drag.anchorMinute, currentMin) + DRAG_SNAP_MINUTES),
    });
  };

  const handleSlotPointerUp = (
    event: ReactPointerEvent<HTMLDivElement>,
    day: number,
    cancelled = false,
  ) => {
    const drag = slotDragRef.current;
    if (!drag || drag.day !== day || drag.pointerId !== event.pointerId) return;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    slotDragRef.current = null;
    if (cancelled) {
      setSlotPreview(null);
      return;
    }
    const endMin = minuteAtClientY(event.clientY, event.currentTarget);
    const startMinute = drag.isDragging ? Math.min(drag.anchorMinute, endMin) : drag.anchorMinute;
    const endMinute = drag.isDragging
      ? Math.min(24 * 60, Math.max(drag.anchorMinute, endMin) + DRAG_SNAP_MINUTES)
      : Math.min(24 * 60, startMinute + 60);
    setSlotPreview({ day, startMinute, endMinute });
    openCreateModal(atLocalMinute(day, startMinute), atLocalMinute(day, endMinute), false);
  };

  const resolveDragTargetDay = useCallback((clientX: number, fallbackDay: number): number => {
    const container = weekScrollRef.current;
    if (!container) return fallbackDay;
    const dayColumns = Array.from(container.querySelectorAll<HTMLElement>("[data-calendar-day]"));
    if (dayColumns.length === 0) return fallbackDay;
    const matched = dayColumns.find((col) => {
      const rect = col.getBoundingClientRect();
      return clientX >= rect.left && clientX <= rect.right;
    });
    if (matched) {
      const parsed = Number(matched.dataset.calendarDay);
      return Number.isFinite(parsed) ? parsed : fallbackDay;
    }
    const firstRect = dayColumns[0]!.getBoundingClientRect();
    if (clientX < firstRect.left) {
      const parsed = Number(dayColumns[0]!.dataset.calendarDay);
      return Number.isFinite(parsed) ? parsed : fallbackDay;
    }
    const lastRect = dayColumns[dayColumns.length - 1]!.getBoundingClientRect();
    if (clientX > lastRect.right) {
      const parsed = Number(dayColumns[dayColumns.length - 1]!.dataset.calendarDay);
      return Number.isFinite(parsed) ? parsed : fallbackDay;
    }
    return fallbackDay;
  }, []);

  const computeDragRange = useCallback((drag: EventDragState) => {
    const dayDelta =
      drag.mode === "move" ? Math.round((drag.targetDay - drag.origColumnDay) / 86_400_000) : 0;
    const shiftedStart = dayDelta !== 0 ? addDays(drag.origStartAt, dayDelta) : drag.origStartAt;
    const shiftedEnd = dayDelta !== 0 ? addDays(drag.origEndAt, dayDelta) : drag.origEndAt;
    const deltaMs = drag.deltaMinutes * 60_000;
    const nextStartAt = drag.mode === "move" ? shiftedStart + deltaMs : drag.origStartAt;
    const nextEndAt =
      drag.mode === "move"
        ? shiftedEnd + deltaMs
        : Math.max(drag.origStartAt + DRAG_SNAP_MINUTES * 60_000, drag.origEndAt + deltaMs);
    return { nextStartAt, nextEndAt };
  }, []);

  const startEventDrag = (
    pointerEvent: ReactPointerEvent<HTMLElement>,
    calendarEvent: CalendarEvent,
    dragMode: "move" | "resize",
    columnDay: number,
  ) => {
    if (pointerEvent.button !== 0) return;
    if (calendarEvent.nativeOrigin?.canWrite === false) return;
    pointerEvent.stopPropagation();
    dragCleanupRef.current?.();
    const drag: EventDragState = {
      event: calendarEvent,
      mode: dragMode,
      pointerId: pointerEvent.pointerId,
      startClientX: pointerEvent.clientX,
      startClientY: pointerEvent.clientY,
      origStartAt: calendarEvent.startAt,
      origEndAt: eventEndAt(calendarEvent),
      origColumnDay: columnDay,
      targetDay: columnDay,
      deltaMinutes: 0,
      moved: false,
    };
    eventDragRef.current = drag;

    const finishDrag = async (cancelled: boolean) => {
      const active = eventDragRef.current;
      if (!active) return;
      eventDragRef.current = null;
      dragCleanupRef.current?.();
      dragCleanupRef.current = null;
      if (cancelled) {
        setEventDragPreview(null);
        return;
      }
      if (!active.moved) {
        setEventDragPreview(null);
        setSelectedId(active.event.id);
        return;
      }
      suppressClickRef.current = true;
      window.setTimeout(() => {
        suppressClickRef.current = false;
      }, 0);
      const { nextStartAt, nextEndAt } = computeDragRange(active);
      if (nextStartAt === active.origStartAt && nextEndAt === active.origEndAt) {
        setEventDragPreview(null);
        return;
      }
      const originalEvent = active.event;
      const todo = todoById.get(originalEvent.id);
      if (todo) {
        setEventDragPreview(null);
        try {
          await rescheduleTodo(
            todo.entry,
            toDateLocalValue(nextStartAt),
            toDatetimeLocalValue(nextStartAt).slice(11),
            Math.round((nextEndAt - nextStartAt) / 60_000),
          );
        } catch (error) {
          toastManager.add({ type: "error", title: formatXtworkError(error, { fallback: "调整待办排期失败" }) });
        }
        return;
      }
      const optimisticEvent: CalendarEvent = {
        ...originalEvent,
        startAt: nextStartAt,
        endAt: nextEndAt,
      };
      setEvents((current) =>
        current
          .map((item) => (item.id === originalEvent.id ? optimisticEvent : item))
          .sort((a, b) => a.startAt - b.startAt),
      );
      setEventDragPreview(null);
      try {
        const updated = await updateCalendarEvent({
          id: originalEvent.id,
          startAt: nextStartAt,
          endAt: nextEndAt,
          expectedUpdatedAt: originalEvent.updatedAt,
        });
        setEvents((current) =>
          current
            .map((item) => (item.id === updated.id ? updated : item))
            .sort((a, b) => a.startAt - b.startAt),
        );
      } catch (error) {
        setEvents((current) =>
          current
            .map((item) => (item.id === originalEvent.id ? originalEvent : item))
            .sort((a, b) => a.startAt - b.startAt),
        );
        toastManager.add({
          type: "error",
          title: formatXtworkError(error, { fallback: "拖拽调整日程时间失败" }),
        });
        if (isCalendarConflictError(error)) {
          void loadAll();
        }
      }
    };

    const onWindowPointerMove = (moveEvent: PointerEvent) => {
      const active = eventDragRef.current;
      if (!active || moveEvent.pointerId !== active.pointerId) return;
      const dx = moveEvent.clientX - active.startClientX;
      const dy = moveEvent.clientY - active.startClientY;
      if (!active.moved && Math.hypot(dx, dy) < 4) return;
      active.moved = true;
      const rawMinutes = (dy / HOUR_HEIGHT) * 60;
      active.deltaMinutes = Math.round(rawMinutes / DRAG_SNAP_MINUTES) * DRAG_SNAP_MINUTES;
      if (active.mode === "move") {
        active.targetDay = resolveDragTargetDay(moveEvent.clientX, active.origColumnDay);
      }
      const { nextStartAt, nextEndAt } = computeDragRange(active);
      setEventDragPreview({
        id: active.event.id,
        origStartAt: active.origStartAt,
        origEndAt: active.origEndAt,
        startAt: nextStartAt,
        endAt: nextEndAt,
      });
    };

    const onWindowPointerUp = (upEvent: PointerEvent) => {
      const active = eventDragRef.current;
      if (!active || upEvent.pointerId !== active.pointerId) return;
      void finishDrag(false);
    };

    const onWindowPointerCancel = (cancelEvent: PointerEvent) => {
      const active = eventDragRef.current;
      if (!active || cancelEvent.pointerId !== active.pointerId) return;
      void finishDrag(true);
    };

    const onWindowKeyDown = (keyEvent: KeyboardEvent) => {
      if (keyEvent.key !== "Escape" || !eventDragRef.current) return;
      keyEvent.preventDefault();
      keyEvent.stopPropagation();
      void finishDrag(true);
    };

    const onWindowBlur = () => {
      if (!eventDragRef.current) return;
      void finishDrag(true);
    };

    window.addEventListener("pointermove", onWindowPointerMove);
    window.addEventListener("pointerup", onWindowPointerUp);
    window.addEventListener("pointercancel", onWindowPointerCancel);
    window.addEventListener("keydown", onWindowKeyDown, true);
    window.addEventListener("blur", onWindowBlur);
    dragCleanupRef.current = () => {
      window.removeEventListener("pointermove", onWindowPointerMove);
      window.removeEventListener("pointerup", onWindowPointerUp);
      window.removeEventListener("pointercancel", onWindowPointerCancel);
      window.removeEventListener("keydown", onWindowKeyDown, true);
      window.removeEventListener("blur", onWindowBlur);
    };
  };

  const displayEvents = useMemo(() => {
    const combined = [...events, ...todos].sort((a, b) => a.startAt - b.startAt);
    if (!eventDragPreview) return combined;
    return combined.map((ev) =>
      ev.id === eventDragPreview.id
        ? { ...ev, startAt: eventDragPreview.startAt, endAt: eventDragPreview.endAt }
        : ev,
    );
  }, [eventDragPreview, events, todos]);

  const monthCells = useMemo(() => {
    const d = new Date(monthStart);
    const firstWeekday = d.getDay();
    const daysInMonth = new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate();
    const totalCells = Math.ceil((firstWeekday + daysInMonth) / 7) * 7;
    return Array.from({ length: totalCells }, (_, idx) => {
      const dayNum = idx - firstWeekday + 1;
      if (dayNum <= 0 || dayNum > daysInMonth) return null;
      return startOfDay(new Date(d.getFullYear(), d.getMonth(), dayNum, 9).getTime());
    });
  }, [monthStart]);

  const navigate = (delta: number) => {
    setCursor((current) =>
      mode === "month" ? addMonths(current, delta) : addDays(current, delta * dayCount),
    );
  };

  function eventTitle(event: CalendarEvent) {
    const todo = todoById.get(event.id);
    if (!todo) return <span className="truncate">{event.title}</span>;
    return (
      <>
        <span className="truncate @max-[80px]/event:sr-only">{todo.title}</span>
        <span
          aria-hidden="true"
          className={cn(
            "hidden truncate @max-[80px]/event:block",
            todo.entry.status !== "open" && "line-through",
          )}
        >
          {todo.taskTitle}
        </span>
      </>
    );
  }

  const hours = useMemo(() => Array.from({ length: 24 }, (_, hour) => hour), []);
  const currentMinute = minuteOffset(Date.now(), today);

  return (
    <section
      data-testid="calendar-workspace"
      className="@container/calendar-workspace relative flex h-full min-h-0 flex-col overflow-hidden bg-background text-foreground"
    >
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-2.5 @max-[400px]/calendar-workspace:px-2 [&_button]:text-xs">
        <div className={cn("flex flex-wrap items-center gap-2 @max-[400px]/calendar-workspace:gap-1", docked && "w-full")}>
          <div className="flex items-center gap-0.5 rounded-md border border-border bg-muted/40 p-0.5 [&_button]:min-w-[30px] [&_button]:text-muted-foreground [&_button[aria-pressed=true]]:bg-background [&_button[aria-pressed=true]]:font-semibold [&_button[aria-pressed=true]]:text-foreground [&_button[aria-pressed=true]]:shadow-sm">
            <Button
              type="button"
              variant={mode === "day" ? "secondary" : "ghost"}
              size="xs"
              aria-pressed={mode === "day"}
              onClick={() => setMode("day")}
            >
              日
            </Button>
            <Button
              type="button"
              variant={mode === "week" ? "secondary" : "ghost"}
              size="xs"
              aria-pressed={mode === "week"}
              onClick={() => setMode("week")}
            >
              周
            </Button>
            <Button
              type="button"
              variant={mode === "month" ? "secondary" : "ghost"}
              size="xs"
              aria-pressed={mode === "month"}
              onClick={() => setMode("month")}
            >
              月
            </Button>
          </div>
          <Button type="button" variant="outline" size="sm" onClick={() => setCursor(Date.now())}>
            今天
          </Button>
          <PlanningGroupTagManager
            groups={groups}
            tags={tags}
            getGroupUsageCount={(id) => groupUsageCounts.get(id) ?? 0}
            onCreateGroup={handleCreateGroup}
            onRenameGroup={handleRenameGroup}
            onDeleteGroup={handleDeleteGroup}
            onCreateTag={handleCreateTag}
            onDeleteTag={handleDeleteTag}
          />
          <PlanningNativeSyncControl entity="calendar" onSynced={() => void loadAll()} />
        </div>

        <div className={cn("flex items-center gap-1.5", docked && "w-full min-w-0 gap-1")}>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label="上一段时间"
            onClick={() => navigate(-1)}
          >
            <ChevronLeftIcon className="size-4" />
          </Button>
          <h2 className={cn(
            "xtwork-tabular text-center font-semibold",
            docked ? "min-w-0 text-[13px] @max-[400px]/calendar-workspace:text-xs" : "min-w-44 text-sm @max-[560px]/calendar-workspace:min-w-28 @max-[560px]/calendar-workspace:text-xs",
          )}>
            {heading}
          </h2>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label="下一段时间"
            onClick={() => navigate(1)}
          >
            <ChevronRightIcon className="size-4" />
          </Button>
          <Button
            type="button"
            size="sm"
            onClick={() => openCreateModal(startOfDay(cursor) === today ? undefined : atLocalMinute(cursor, 9 * 60))}
            className={docked ? "ml-auto shrink-0 @max-[400px]/calendar-workspace:px-1.5" : undefined}
            data-testid="calendar-new-event-btn"
          >
            <PlusIcon className="mr-1 size-3.5" />
            新建日程
          </Button>
        </div>
      </div>

      <div className="relative flex min-h-0 flex-1 overflow-hidden">
        <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
          {loading ? (
            showLoadingSkeleton ? (
              <div
                data-testid="calendar-loading-skeleton"
                className="xtwork-panel-enter-fade flex min-h-0 flex-1 flex-col gap-3 p-4"
                aria-busy="true"
              >
                <div className="flex gap-2">
                  <Skeleton className="h-8 w-12 shrink-0" />
                  <div className="grid flex-1 grid-cols-7 gap-2">
                    {Array.from({ length: 7 }, (_, idx) => (
                      <Skeleton key={idx} className="h-8 w-full" />
                    ))}
                  </div>
                </div>
                <div className="flex min-h-0 flex-1 gap-2">
                  <Skeleton className="h-full w-12 shrink-0" />
                  <div className="grid flex-1 grid-cols-7 gap-2">
                    {Array.from({ length: 7 }, (_, idx) => (
                      <Skeleton key={idx} shape="card" className="h-full min-h-40 w-full" />
                    ))}
                  </div>
                </div>
              </div>
            ) : (
              <div className="flex-1" aria-busy="true" />
            )
          ) : loadError && displayEvents.length === 0 ? (
            <div
              data-testid="calendar-load-error"
              className="xtwork-panel-enter-fade flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center"
            >
              <p className="text-sm font-medium text-foreground">无法加载日程数据</p>
              <p className="max-w-sm text-xs text-muted-foreground">{loadError}</p>
              <Button type="button" size="sm" onClick={() => void loadAll()}>
                <RefreshCwIcon className="mr-1.5 size-3.5" />
                重试
              </Button>
            </div>
          ) : mode === "month" ? (
            <div data-testid="calendar-month-grid" className="flex h-full min-h-0 flex-col">
              <div className="grid shrink-0 grid-cols-7 border-b border-border text-center text-xs font-medium text-muted-foreground [scrollbar-gutter:stable]">
                {["日", "一", "二", "三", "四", "五", "六"].map((label) => (
                  <div key={label} className="py-2">
                    {label}
                  </div>
                ))}
              </div>
              <div className="grid min-h-0 flex-1 auto-rows-[minmax(114px,1fr)] grid-cols-7 overflow-y-auto [scrollbar-gutter:stable]">
                {monthCells.map((dayTimestamp, idx) => {
                  const dayEvents =
                    dayTimestamp !== null
                      ? displayEvents.filter((ev) => eventOccursOnDay(ev, dayTimestamp))
                      : [];
                  return (
                    <div
                      key={idx}
                      role={dayTimestamp !== null ? "button" : undefined}
                      tabIndex={dayTimestamp !== null ? 0 : undefined}
                      aria-label={
                        dayTimestamp !== null
                          ? `${formatDayShort(dayTimestamp)}，新建日程`
                          : undefined
                      }
                      onClick={() => {
                        if (dayTimestamp !== null) {
                          openCreateModal(atLocalMinute(dayTimestamp, 9 * 60), atLocalMinute(dayTimestamp, 10 * 60));
                        }
                      }}
                      onKeyDown={(keyEvent) => {
                        if (
                          dayTimestamp !== null &&
                          keyEvent.target === keyEvent.currentTarget &&
                          (keyEvent.key === "Enter" || keyEvent.key === " ")
                        ) {
                          keyEvent.preventDefault();
                          openCreateModal(
                            atLocalMinute(dayTimestamp, 9 * 60),
                            atLocalMinute(dayTimestamp, 10 * 60),
                          );
                        }
                      }}
                      className={cn(
                        "flex min-h-0 min-w-0 flex-col border-r border-b border-border/60 p-1.5 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                        docked && "items-center px-0.5",
                        dayTimestamp !== null ? "cursor-pointer hover:bg-muted/25" : "bg-muted/15",
                      )}
                    >
                      {dayTimestamp !== null ? (
                        <>
                          <time
                            className={cn(
                              "xtwork-tabular inline-flex size-6 shrink-0 items-center justify-center rounded-full text-xs",
                              dayTimestamp === today
                                ? "bg-primary font-semibold text-primary-foreground"
                                : "text-foreground",
                            )}
                          >
                            {new Date(dayTimestamp).getDate()}
                          </time>
                          <div className="mt-1 w-full space-y-1 overflow-y-auto">
                            {dayEvents.map((ev) => (
                              <button
                                key={ev.id}
                                type="button"
                                data-calendar-event={ev.id}
                                title={ev.title}
                                onClick={(click) => {
                                  click.stopPropagation();
                                  setSelectedId(ev.id);
                                }}
                                className={cn(
                                  "flex w-full items-center gap-1 px-1.5 py-0.5 text-[11px]",
                                  docked && "px-0.5",
                                  eventClass,
                                )}
                                style={eventStyle(ev, todoById.has(ev.id))}
                              >
                                {!docked && <CalendarDaysIcon className="size-3 shrink-0" />}
                                {eventTitle(ev)}
                              </button>
                            ))}
                          </div>
                        </>
                      ) : null}
                    </div>
                  );
                })}
              </div>
            </div>
          ) : (
            <div data-testid="calendar-week-grid" className="flex h-full min-h-0 flex-col">
              {mode === "week" && (
                <div className="flex shrink-0 overflow-y-auto border-b border-border [scrollbar-gutter:stable]">
                  <div className="w-14 shrink-0 border-r border-border @max-[520px]/calendar-workspace:w-11" />
                  <div className="grid min-w-0 flex-1 grid-cols-7">
                    {weekDays.map((day) => (
                      <div
                        key={day}
                        className={cn(
                          "border-r border-border/60 py-2 text-center text-xs font-medium last:border-r-0",
                          day === today && "bg-primary/8 text-primary",
                        )}
                      >
                        <span className="block">
                          {new Intl.DateTimeFormat("zh-CN", { weekday: "short" }).format(day)}
                        </span>
                        <span
                          className={cn(
                            "xtwork-tabular mt-0.5 inline-flex size-6 items-center justify-center rounded-full",
                            day === today && "bg-primary text-primary-foreground",
                          )}
                        >
                          {new Date(day).getDate()}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              <div className="flex max-h-[30%] shrink-0 overflow-y-auto border-b border-border [scrollbar-gutter:stable]">
                <div className="flex w-14 shrink-0 items-center justify-end border-r border-border px-2 py-1.5 text-[11px] text-muted-foreground @max-[520px]/calendar-workspace:w-11">
                  全天
                </div>
                <div className={cn("grid min-w-0 flex-1", mode === "day" ? "grid-cols-1" : "grid-cols-7")}>
                  {weekDays.map((day) => {
                    const allDayEvents = displayEvents.filter(
                      (ev) => ev.allDay && eventOccursOnDay(ev, day),
                    );
                    return (
                      <div
                        key={day}
                        className="min-h-9 space-y-1 border-r border-border/60 p-1 last:border-r-0"
                      >
                        {allDayEvents.map((ev) => (
                          <button
                            key={ev.id}
                            type="button"
                            data-calendar-event={ev.id}
                            title={ev.title}
                            onClick={() => setSelectedId(ev.id)}
                            className={cn(
                              "flex min-h-[26px] w-full items-center",
                              mode === "day" ? "px-2 text-xs" : "px-0.5 text-[11px]",
                              eventClass,
                            )}
                            style={eventStyle(ev, todoById.has(ev.id))}
                          >
                            {eventTitle(ev)}
                          </button>
                        ))}
                      </div>
                    );
                  })}
                </div>
              </div>

              <div ref={weekScrollRef} className="min-h-0 flex-1 overflow-y-auto [scrollbar-gutter:stable]">
                <div className="flex min-w-0" style={{ height: `${HOUR_HEIGHT * 24}px` }}>
                  <div className="relative w-14 shrink-0 border-r border-border @max-[520px]/calendar-workspace:w-11">
                    {hours.map((hour) => (
                      <div
                        key={hour}
                        className="xtwork-tabular absolute right-0 left-0 border-t border-border/40 pr-2 text-right text-[11px] text-muted-foreground"
                        style={{ top: `${hour * HOUR_HEIGHT}px` }}
                      >
                        <span className={cn("relative", hour === 0 ? "top-0.5" : "-top-2")}>
                          {String(hour).padStart(2, "0")}:00
                        </span>
                      </div>
                    ))}
                  </div>
                  <div className={cn("grid min-w-0 flex-1", mode === "day" ? "grid-cols-1" : "grid-cols-7")}>
                    {weekDays.map((day) => {
                      const dayEnd = nextDayStart(day);
                      const segments = buildDayTimedSegments(displayEvents, day);
                      const showGhost =
                        eventDragPreview !== null &&
                        eventDragPreview.origStartAt < dayEnd &&
                        eventDragPreview.origEndAt > day;
                      const ghostTop = showGhost
                        ? (minuteOffset(Math.max(eventDragPreview.origStartAt, day), day) / 60) *
                          HOUR_HEIGHT
                        : 0;
                      const ghostHeight = showGhost
                        ? Math.max(
                            20,
                            ((minuteOffset(Math.min(eventDragPreview.origEndAt, dayEnd), day) -
                              minuteOffset(Math.max(eventDragPreview.origStartAt, day), day)) /
                              60) *
                              HOUR_HEIGHT,
                          )
                        : 0;
                      return (
                        <div
                          key={day}
                          data-calendar-day={day}
                          onPointerDown={(event) => handleSlotPointerDown(event, day)}
                          onPointerMove={(event) => handleSlotPointerMove(event, day)}
                          onPointerUp={(event) => handleSlotPointerUp(event, day)}
                          onPointerCancel={(event) => handleSlotPointerUp(event, day, true)}
                          className="relative cursor-crosshair select-none border-r border-border/60 last:border-r-0"
                        >
                          {hours.map((hour) => (
                            <div
                              key={hour}
                              className="pointer-events-none absolute right-0 left-0 border-t border-border/40"
                              style={{ top: `${hour * HOUR_HEIGHT}px` }}
                            />
                          ))}

                          {showGhost ? (
                            <div
                              data-testid="calendar-drag-ghost"
                              aria-hidden="true"
                              className="pointer-events-none absolute right-1 left-1 z-[5] rounded-md border border-dashed border-primary/60 bg-primary/10"
                              style={{ top: `${ghostTop}px`, height: `${ghostHeight}px` }}
                            />
                          ) : null}

                          {segments.map((seg) => {
                            const top = (minuteOffset(seg.startAt, day) / 60) * HOUR_HEIGHT;
                            const height = Math.max(
                              20,
                              ((minuteOffset(seg.endAt, day) - minuteOffset(seg.startAt, day)) /
                                60) *
                                HOUR_HEIGHT,
                            );
                            const laneWidth = 100 / seg.laneCount;
                            const startLabel = formatTime(seg.startAt);
                            const endLabel = formatTime(seg.endAt);
                            const isReadOnly = seg.event.nativeOrigin?.canWrite === false;
                            const isDraggingThis = eventDragPreview?.id === seg.event.id;
                            return (
                              <div
                                key={seg.event.id}
                                data-calendar-event={seg.event.id}
                                title={`${seg.event.title} · ${startLabel}–${endLabel}`}
                                role="button"
                                tabIndex={0}
                                onClick={(click) => {
                                  click.stopPropagation();
                                  if (suppressClickRef.current) return;
                                  setSelectedId(seg.event.id);
                                }}
                                onKeyDown={(keyEvent) => {
                                  if (keyEvent.key === "Enter" || keyEvent.key === " ") {
                                    keyEvent.preventDefault();
                                    setSelectedId(seg.event.id);
                                  }
                                }}
                                onPointerDown={(pe) => startEventDrag(pe, seg.event, "move", day)}
                                className={cn(
                                  "group absolute flex flex-col py-0.5 leading-4",
                                  mode === "day" ? "px-2 text-xs" : "px-0.5 text-[11px]",
                                  isDraggingThis
                                    ? "z-30 overflow-visible shadow-xl ring-2 ring-primary/70 opacity-95"
                                    : "z-10 overflow-hidden",
                                  eventClass,
                                  height < 44 ? "justify-center" : "pt-1.5",
                                  selectedId === seg.event.id && !isDraggingThis && "ring-2 ring-ring",
                                  !isReadOnly && (isDraggingThis ? "cursor-grabbing" : "cursor-grab"),
                                )}
                                style={{
                                  top: `${top}px`,
                                  height: `${height}px`,
                                  left: `calc(${seg.lane * laneWidth}% + 2px)`,
                                  width: `calc(${laneWidth}% - 4px)`,
                                  ...eventStyle(seg.event, todoById.has(seg.event.id)),
                                }}
                              >
                                {isDraggingThis && eventDragPreview ? (
                                  <span
                                    data-testid="calendar-drag-time-badge"
                                    className={cn(
                                      "xtwork-tabular pointer-events-none absolute z-40 rounded bg-popover px-1.5 py-0.5 text-[10px] font-semibold whitespace-nowrap text-popover-foreground shadow-md ring-1 ring-border",
                                      top < 22 ? "top-0.5 right-1" : "-top-5 left-0",
                                    )}
                                  >
                                    {formatTime(eventDragPreview.startAt)}–
                                    {formatTime(eventDragPreview.endAt)}
                                  </span>
                                ) : null}
                                <span
                                  className={cn(
                                    "flex min-w-0 items-center gap-1.5",
                                    height >= 34 && "@max-[104px]/event:flex-col @max-[104px]/event:items-start @max-[104px]/event:gap-0",
                                  )}
                                >
                                  <span className="flex min-w-0 max-w-full items-center gap-1 font-semibold">
                                    {isReadOnly ? <LockIcon className="size-2.5 shrink-0" /> : null}
                                    {eventTitle(seg.event)}
                                  </span>
                                  <span
                                    className={cn(
                                      "xtwork-tabular shrink-0 text-[11px] leading-3.5 font-normal opacity-90",
                                      height < 34 ? "@max-[104px]/event:hidden" : "@max-[30px]/event:hidden",
                                    )}
                                  >
                                    {startLabel}
                                    <span className="@max-[172px]/event:hidden">–{endLabel}</span>
                                  </span>
                                </span>
                                {!isReadOnly ? (
                                  <div
                                    data-calendar-resize={seg.event.id}
                                    onClick={(click) => click.stopPropagation()}
                                    onPointerDown={(pe) =>
                                      startEventDrag(pe, seg.event, "resize", day)
                                    }
                                    className="absolute right-0 bottom-0 left-0 flex h-2.5 cursor-ns-resize items-center justify-center opacity-0 transition-opacity duration-150 group-focus-within:opacity-100 group-hover:opacity-100 motion-reduce:transition-none"
                                  >
                                    <span className="h-0.5 w-6 rounded-full bg-current opacity-85" />
                                  </div>
                                ) : null}
                              </div>
                            );
                          })}

                          {slotPreview && slotPreview.day === day ? (
                            <div
                              className="xtwork-tabular pointer-events-none absolute right-1 left-1 z-20 rounded-md border border-primary bg-primary/15 px-1.5 py-0.5 text-[11px] font-medium text-primary"
                              style={{
                                top: `${(slotPreview.startMinute / 60) * HOUR_HEIGHT}px`,
                                height: `${Math.max(18, ((slotPreview.endMinute - slotPreview.startMinute) / 60) * HOUR_HEIGHT)}px`,
                              }}
                            >
                              {formatTime(atLocalMinute(day, slotPreview.startMinute))}-
                              {formatTime(atLocalMinute(day, slotPreview.endMinute))}
                            </div>
                          ) : null}

                          {day === today ? (
                            <div
                              className="pointer-events-none absolute right-0 -left-1 z-[5] flex -translate-y-1/2 items-center"
                              style={{ top: `${(currentMinute / 60) * HOUR_HEIGHT}px` }}
                            >
                              <span className="size-2 shrink-0 rounded-full bg-red-500" />
                              <span className="h-px flex-1 bg-red-500/80" />
                            </div>
                          ) : null}
                        </div>
                      );
                    })}
                  </div>
                </div>
              </div>
            </div>
          )}
        </div>

        {selectedTodo && (
          <TodoScheduleDialog key={selectedTodo.id} todo={selectedTodo} onClose={() => setSelectedId(null)} />
        )}
        {selectedEvent ? (
          <CalendarEventInspector
            key={selectedEvent.id}
            event={selectedEvent}
            groups={groups}
            tags={tags}
            createOpen={createOpen}
            onClose={() => setSelectedId(null)}
            onEventUpdated={(updated) => {
              setEvents((current) =>
                current
                  .map((item) => (item.id === updated.id ? updated : item))
                  .sort((a, b) => a.startAt - b.startAt),
              );
            }}
            onPatchEvent={(eventId, updater) => {
              setEvents((current) =>
                current
                  .map((item) => (item.id === eventId ? updater(item) : item))
                  .sort((a, b) => a.startAt - b.startAt),
              );
            }}
            onRequestReload={() => void loadAll()}
            onRequestDelete={() => void handleDeleteEvent(selectedEvent)}
          />
        ) : null}
      </div>

      <Dialog
        open={createOpen}
        onOpenChange={(nextOpen) => {
          setCreateOpen(nextOpen);
          if (!nextOpen) {
            setSlotPreview(null);
          }
        }}
      >
        <DialogPopup
          data-testid="calendar-create-dialog"
          className="max-w-md"
          initialFocus={createTitleInputRef}
        >
          <form
            className="flex min-h-0 flex-1 flex-col"
            onSubmit={(event) => {
              event.preventDefault();
              void handleCreateSubmit();
            }}
          >
            <DialogHeader>
              <DialogTitle className="text-base">新建日程</DialogTitle>
            </DialogHeader>

            <DialogPanel className="space-y-3.5">
              <Input
                ref={createTitleInputRef}
                aria-label="日程标题"
                value={createDraft.title}
                onChange={(event) =>
                  setCreateDraft((current) => ({ ...current, title: event.target.value }))
                }
                placeholder="输入日程标题，例如：产品评审"
              />

              <div className="flex items-center justify-between text-xs">
                <label className="flex items-center gap-2 text-muted-foreground">
                  <input
                    type="checkbox"
                    checked={createDraft.allDay}
                    onChange={(event) => {
                      const checked = event.target.checked;
                      setCreateDraft((current) => {
                        const s = checked ? startOfDay(current.startAt) : current.startAt;
                        const e = checked
                          ? Math.max(nextDayStart(s), nextDayStart(current.endAt))
                          : Math.max(current.endAt, s + DEFAULT_DURATION_MS);
                        return { ...current, allDay: checked, startAt: s, endAt: e };
                      });
                    }}
                  />
                  全天日程
                </label>
                <select
                  aria-label="选择分组"
                  value={createDraft.groupId}
                  onChange={(event) =>
                    setCreateDraft((current) => ({ ...current, groupId: event.target.value }))
                  }
                  className="h-8 rounded-md border border-input bg-background px-2 text-xs"
                >
                  <option value="__none__">未分组</option>
                  {groups.map((group) => (
                    <option key={group.id} value={group.id}>
                      {group.name}
                    </option>
                  ))}
                </select>
              </div>

              <div className="grid grid-cols-2 gap-2.5 text-xs">
                <label className="grid gap-1">
                  <span className="text-muted-foreground">开始</span>
                  <input
                    type={createDraft.allDay ? "date" : "datetime-local"}
                    value={
                      createDraft.allDay
                        ? toDateLocalValue(createDraft.startAt)
                        : toDatetimeLocalValue(createDraft.startAt)
                    }
                    onChange={(event) => {
                      const parsed = createDraft.allDay
                        ? parseDateLocalValue(event.target.value)
                        : parseDatetimeLocalValue(event.target.value);
                      if (parsed !== undefined) {
                        setCreateDraft((current) => ({
                          ...current,
                          startAt: parsed,
                          endAt:
                            current.endAt < parsed
                              ? parsed + (current.allDay ? 86_400_000 : DEFAULT_DURATION_MS)
                              : current.endAt,
                        }));
                      }
                    }}
                    className="h-8 rounded-md border border-input bg-background px-2 text-xs text-foreground"
                  />
                </label>
                <label className="grid gap-1">
                  <span className="text-muted-foreground">结束</span>
                  <input
                    type={createDraft.allDay ? "date" : "datetime-local"}
                    value={
                      createDraft.allDay
                        ? toDateLocalValue(Math.max(createDraft.startAt, createDraft.endAt - 1))
                        : toDatetimeLocalValue(createDraft.endAt)
                    }
                    onChange={(event) => {
                      const parsed = createDraft.allDay
                        ? parseDateLocalValue(event.target.value)
                        : parseDatetimeLocalValue(event.target.value);
                      if (parsed !== undefined) {
                        setCreateDraft((current) => ({
                          ...current,
                          endAt: current.allDay ? nextDayStart(parsed) : parsed,
                        }));
                      }
                    }}
                    className="h-8 rounded-md border border-input bg-background px-2 text-xs text-foreground"
                  />
                </label>
              </div>

              <div className="grid gap-1 text-xs">
                <span className="text-muted-foreground">提醒</span>
                <select
                  aria-label="创建时提醒"
                  value={createReminderOffsetMin}
                  onChange={(event) => setCreateReminderOffsetMin(event.target.value)}
                  className="h-8 rounded-md border border-input bg-background px-2 text-xs"
                >
                  <option value="none">不提醒</option>
                  <option value="0">日程开始时</option>
                  <option value="10">开始前 10 分钟</option>
                  <option value="30">开始前 30 分钟</option>
                  <option value="60">开始前 1 小时</option>
                </select>
              </div>

              <Textarea
                value={createDraft.notes}
                onChange={(event) =>
                  setCreateDraft((current) => ({ ...current, notes: event.target.value }))
                }
                placeholder="备注、地点或会议链接（可选）"
                className="min-h-20 text-xs"
              />
            </DialogPanel>

            <DialogFooter>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => {
                  setCreateOpen(false);
                  setSlotPreview(null);
                }}
              >
                取消
              </Button>
              <Button type="submit" size="sm" disabled={creating || !createDraft.title.trim()}>
                {creating ? "创建中…" : "创建"}
              </Button>
            </DialogFooter>
          </form>
        </DialogPopup>
      </Dialog>
    </section>
  );
}

function CalendarEventInspector({
  event,
  groups,
  tags,
  createOpen,
  onClose,
  onEventUpdated,
  onPatchEvent,
  onRequestReload,
  onRequestDelete,
}: {
  readonly event: CalendarEvent;
  readonly groups: ReadonlyArray<PlanningGroup>;
  readonly tags: ReadonlyArray<PlanningTag>;
  readonly createOpen: boolean;
  readonly onClose: () => void;
  readonly onEventUpdated: (event: CalendarEvent) => void;
  readonly onPatchEvent: (eventId: string, updater: (event: CalendarEvent) => CalendarEvent) => void;
  readonly onRequestReload: () => void;
  readonly onRequestDelete: () => void;
}) {
  const isReadOnly = event.nativeOrigin?.canWrite === false;
  const isNativeSynced = event.nativeOrigin !== undefined;
  const [draft, setDraft] = useState<EventDraft>(() => draftFromEvent(event));
  const [saveState, setSaveState] = useState<"saved" | "saving" | "conflict" | "error">("saved");
  const [confirmReloadArmed, setConfirmReloadArmed] = useState(false);
  const [confirmNativeDeleteArmed, setConfirmNativeDeleteArmed] = useState(false);
  const [customReminderAt, setCustomReminderAt] = useState("");
  const baseUpdatedAtRef = useRef(event.updatedAt);
  const savedJsonRef = useRef(JSON.stringify(draftFromEvent(event)));
  const eventIdRef = useRef(event.id);
  const savingRef = useRef(false);
  const mountedRef = useRef(true);
  const suppressUnmountFlushRef = useRef(false);
  const latestFlushPayloadRef = useRef<{
    readonly dirty: boolean;
    readonly canPersist: boolean;
    readonly draft: EventDraft;
    readonly serialized: string;
  } | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    const next = draftFromEvent(event);
    const nextJson = JSON.stringify(next);
    if (eventIdRef.current !== event.id) {
      eventIdRef.current = event.id;
      baseUpdatedAtRef.current = event.updatedAt;
      savedJsonRef.current = nextJson;
      setDraft(next);
      setSaveState("saved");
      setConfirmReloadArmed(false);
      return;
    }
    if (event.updatedAt === baseUpdatedAtRef.current || savingRef.current) return;
    if (JSON.stringify(draft) !== savedJsonRef.current) {
      setSaveState("conflict");
      return;
    }
    baseUpdatedAtRef.current = event.updatedAt;
    savedJsonRef.current = nextJson;
    setDraft(next);
    setSaveState("saved");
    setConfirmReloadArmed(false);
  }, [draft, event]);

  const serializedDraft = JSON.stringify(draft);
  const isDirty = serializedDraft !== savedJsonRef.current;

  useEffect(() => {
    if (saveState !== "conflict") {
      setConfirmReloadArmed(false);
    }
  }, [saveState]);

  const persistDraft = useCallback(
    async (overrideDraft?: EventDraft, overrideSerialized?: string) => {
      const targetDraft = overrideDraft ?? draft;
      const targetSerialized = overrideSerialized ?? serializedDraft;
      if (isReadOnly || savingRef.current || saveState === "conflict") return;
      if (!targetDraft.title.trim() || targetDraft.endAt < targetDraft.startAt) return;
      if (targetSerialized === savedJsonRef.current) return;
      savingRef.current = true;
      if (mountedRef.current) {
        setSaveState("saving");
      }
      try {
        const updated = await updateCalendarEvent({
          id: event.id,
          title: targetDraft.title.trim(),
          notes: targetDraft.notes,
          startAt: targetDraft.startAt,
          endAt: targetDraft.endAt,
          allDay: targetDraft.allDay,
          groupId: targetDraft.groupId === "__none__" ? null : targetDraft.groupId,
          tagIds: targetDraft.tagIds,
          todoId: targetDraft.todoId.trim() ? targetDraft.todoId.trim() : null,
          expectedUpdatedAt: baseUpdatedAtRef.current,
        });
        baseUpdatedAtRef.current = updated.updatedAt;
        savedJsonRef.current = targetSerialized;
        if (mountedRef.current) {
          setSaveState("saved");
        }
        onEventUpdated(updated);
      } catch (error) {
        if (!mountedRef.current) return;
        if (isCalendarConflictError(error)) {
          setSaveState("conflict");
        } else {
          setSaveState("error");
          toastManager.add({
            type: "error",
            title: formatXtworkError(error, { fallback: "保存日程失败" }),
          });
        }
      } finally {
        savingRef.current = false;
      }
    },
    [draft, event.id, isReadOnly, onEventUpdated, saveState, serializedDraft],
  );

  latestFlushPayloadRef.current = {
    dirty: isDirty,
    canPersist: !isReadOnly && !savingRef.current && saveState !== "conflict",
    draft,
    serialized: serializedDraft,
  };

  useEffect(() => {
    if (isReadOnly || !isDirty || saveState === "conflict") return;
    const timer = window.setTimeout(() => {
      void persistDraft();
    }, 600);
    return () => window.clearTimeout(timer);
  }, [isDirty, isReadOnly, persistDraft, saveState]);

  const unmountFlushFnRef = useRef<() => void>(() => {});
  unmountFlushFnRef.current = () => {
    if (suppressUnmountFlushRef.current) return;
    const latest = latestFlushPayloadRef.current;
    if (latest && latest.dirty && latest.canPersist) {
      void persistDraft(latest.draft, latest.serialized);
    }
  };

  useEffect(() => {
    return () => {
      unmountFlushFnRef.current();
    };
  }, []);

  const flushAndClose = useCallback(() => {
    const latest = latestFlushPayloadRef.current;
    if (latest && latest.dirty && latest.canPersist) {
      suppressUnmountFlushRef.current = true;
      void persistDraft(latest.draft, latest.serialized);
    }
    onClose();
  }, [onClose, persistDraft]);

  useEffect(() => {
    const onKeyDown = (keyEvent: KeyboardEvent) => {
      if (keyEvent.key !== "Escape" || keyEvent.defaultPrevented || keyEvent.isComposing) return;
      if (createOpen) return;
      if (
        document.querySelector(
          '[data-slot="dialog-popup"][data-open], [data-slot="popover-popup"][data-open], [data-slot="alert-dialog-popup"][data-open]',
        )
      ) {
        return;
      }
      keyEvent.preventDefault();
      keyEvent.stopPropagation();
      if (confirmReloadArmed) {
        setConfirmReloadArmed(false);
        return;
      }
      flushAndClose();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [confirmReloadArmed, createOpen, flushAndClose]);

  const handleReloadLatest = () => {
    suppressUnmountFlushRef.current = true;
    const next = draftFromEvent(event);
    baseUpdatedAtRef.current = event.updatedAt;
    savedJsonRef.current = JSON.stringify(next);
    setDraft(next);
    setSaveState("saved");
    setConfirmReloadArmed(false);
    onRequestReload();
  };

  const handleAddReminder = async (triggerAt: number) => {
    try {
      const reminder = await createPlanningReminder({
        targetType: "calendar_event",
        targetId: event.id,
        triggerAt,
      });
      onPatchEvent(event.id, (current) => ({
        ...current,
        reminders: [...current.reminders, reminder],
      }));
      setCustomReminderAt("");
      toastManager.add({ type: "success", title: "已添加日程提醒" });
    } catch (error) {
      toastManager.add({
        type: "error",
        title: formatXtworkError(error, { fallback: "添加提醒失败" }),
      });
    }
  };

  const handleDeleteReminder = async (reminderId: string) => {
    const targetReminder = event.reminders.find((item) => item.id === reminderId);
    if (!targetReminder) return;
    onPatchEvent(event.id, (current) => ({
      ...current,
      reminders: current.reminders.filter((item) => item.id !== reminderId),
    }));
    try {
      await deletePlanningReminder(reminderId);
      let undone = false;
      const toastId = toastManager.add({
        type: "info",
        title: "已删除提醒",
        timeout: 6_000,
        actionProps: {
          children: "撤销",
          onClick: () => {
            if (undone) return;
            undone = true;
            toastManager.close(toastId);
            void (async () => {
              try {
                const restored = await createPlanningReminder({
                  targetType: targetReminder.targetType,
                  targetId: targetReminder.targetId,
                  triggerAt: targetReminder.snoozedUntil ?? targetReminder.triggerAt,
                });
                onPatchEvent(event.id, (current) => ({
                  ...current,
                  reminders: current.reminders.some((item) => item.id === restored.id)
                    ? current.reminders
                    : [...current.reminders, restored],
                }));
                toastManager.add({ type: "success", title: "已恢复日程提醒" });
              } catch (restoreError) {
                toastManager.add({
                  type: "error",
                  title: formatXtworkError(restoreError, { fallback: "撤销删除提醒失败" }),
                });
              }
            })();
          },
        },
      });
    } catch (error) {
      onPatchEvent(event.id, (current) => ({
        ...current,
        reminders: current.reminders.some((item) => item.id === targetReminder.id)
          ? current.reminders
          : [...current.reminders, targetReminder],
      }));
      toastManager.add({
        type: "error",
        title: formatXtworkError(error, { fallback: "删除提醒失败" }),
      });
    }
  };

  const statusLabel = isReadOnly
    ? `只读系统日历 · ${event.nativeOrigin?.targetTitle}`
    : saveState === "saving"
      ? "正在保存…"
      : saveState === "conflict"
        ? "此日程已在其他窗口更新"
        : saveState === "error"
          ? "保存失败，请重试"
          : isDirty
            ? "待自动保存…"
            : "已自动保存";

  const saveButtonLabel =
    saveState === "saving"
      ? "保存中…"
      : saveState === "conflict"
        ? "存在冲突"
        : isDirty || saveState === "error"
          ? "保存"
          : "已保存";

  const saveButtonDisabled =
    saveState === "saving" || saveState === "conflict" || (!isDirty && saveState !== "error");

  return (
    <>
      <div
        aria-hidden="true"
        onClick={flushAndClose}
        className="xtwork-panel-enter-fade hidden @max-[720px]/calendar-workspace:absolute @max-[720px]/calendar-workspace:inset-0 @max-[720px]/calendar-workspace:z-30 @max-[720px]/calendar-workspace:block @max-[720px]/calendar-workspace:bg-black/25"
      />
      <aside
        data-testid="calendar-event-inspector"
        role="dialog"
        aria-label="日程详情"
        className={cn(
          "xtwork-panel-enter-right flex h-full w-88 shrink-0 flex-col border-l border-border bg-card text-card-foreground shadow-lg",
          "@max-[720px]/calendar-workspace:absolute @max-[720px]/calendar-workspace:inset-y-0 @max-[720px]/calendar-workspace:right-0 @max-[720px]/calendar-workspace:z-40 @max-[720px]/calendar-workspace:w-[min(22rem,100%)] @max-[720px]/calendar-workspace:shadow-2xl",
        )}
      >
        <div className="flex items-center justify-between border-b border-border px-4 py-3">
          <div>
            <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
              日程详情
            </p>
            <p className="text-[11px] text-muted-foreground">{statusLabel}</p>
          </div>
          <Button type="button" variant="ghost" size="icon-xs" onClick={flushAndClose} aria-label="关闭详情">
            <XIcon className="size-4" />
          </Button>
        </div>

        {saveState === "conflict" ? (
          <div
            data-testid="calendar-conflict-banner"
            className="flex flex-wrap items-center justify-between gap-2 border-b border-amber-500/40 bg-amber-500/10 px-4 py-2 text-xs text-amber-800 dark:text-amber-200"
          >
            <span>{confirmReloadArmed ? "覆盖当前未保存修改？" : "检测到并发更新冲突"}</span>
            {confirmReloadArmed ? (
              <div className="flex items-center gap-1">
                <Button type="button" variant="destructive" size="xs" onClick={handleReloadLatest}>
                  确认覆盖
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  onClick={() => setConfirmReloadArmed(false)}
                >
                  取消
                </Button>
              </div>
            ) : (
              <Button
                type="button"
                variant="outline"
                size="xs"
                onClick={() => {
                  if (isDirty) {
                    setConfirmReloadArmed(true);
                  } else {
                    handleReloadLatest();
                  }
                }}
              >
                <RefreshCwIcon className="mr-1 size-3" />
                重新加载
              </Button>
            )}
          </div>
        ) : null}

        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-4 text-xs">
          <div className="space-y-1.5">
            <label className="block font-medium text-foreground">标题</label>
            <Input
              aria-label="编辑日程标题"
              disabled={isReadOnly}
              value={draft.title}
              onChange={(e) => setDraft((current) => ({ ...current, title: e.target.value }))}
            />
          </div>

          <label className="flex items-center justify-between rounded-md border border-border px-3 py-2">
            <span className="font-medium">全天</span>
            <input
              type="checkbox"
              disabled={isReadOnly}
              checked={draft.allDay}
              onChange={(e) => {
                const checked = e.target.checked;
                setDraft((current) => {
                  const s = checked ? startOfDay(current.startAt) : current.startAt;
                  const en = checked
                    ? Math.max(nextDayStart(s), nextDayStart(current.endAt))
                    : Math.max(current.endAt, s + DEFAULT_DURATION_MS);
                  return { ...current, allDay: checked, startAt: s, endAt: en };
                });
              }}
            />
          </label>

          <div className="grid grid-cols-1 gap-2.5">
            <label className="grid gap-1">
              <span className="font-medium">开始时间</span>
              <input
                type={draft.allDay ? "date" : "datetime-local"}
                disabled={isReadOnly}
                value={
                  draft.allDay ? toDateLocalValue(draft.startAt) : toDatetimeLocalValue(draft.startAt)
                }
                onChange={(e) => {
                  const parsed = draft.allDay
                    ? parseDateLocalValue(e.target.value)
                    : parseDatetimeLocalValue(e.target.value);
                  if (parsed !== undefined) {
                    setDraft((current) => ({
                      ...current,
                      startAt: parsed,
                      endAt:
                        current.endAt < parsed
                          ? parsed + (current.allDay ? 86_400_000 : DEFAULT_DURATION_MS)
                          : current.endAt,
                    }));
                  }
                }}
                className="h-8 rounded-md border border-input bg-background px-2 text-xs"
              />
            </label>
            <label className="grid gap-1">
              <span className="font-medium">结束时间</span>
              <input
                type={draft.allDay ? "date" : "datetime-local"}
                disabled={isReadOnly}
                value={
                  draft.allDay
                    ? toDateLocalValue(Math.max(draft.startAt, draft.endAt - 1))
                    : toDatetimeLocalValue(draft.endAt)
                }
                onChange={(e) => {
                  const parsed = draft.allDay
                    ? parseDateLocalValue(e.target.value)
                    : parseDatetimeLocalValue(e.target.value);
                  if (parsed !== undefined) {
                    setDraft((current) => ({
                      ...current,
                      endAt: current.allDay ? nextDayStart(parsed) : parsed,
                    }));
                  }
                }}
                className="h-8 rounded-md border border-input bg-background px-2 text-xs"
              />
            </label>
          </div>

          <label className="grid gap-1">
            <span className="font-medium">分组</span>
            <select
              aria-label="编辑日程分组"
              disabled={isReadOnly}
              value={draft.groupId}
              onChange={(e) => setDraft((current) => ({ ...current, groupId: e.target.value }))}
              className="h-8 rounded-md border border-input bg-background px-2 text-xs"
            >
              <option value="__none__">不分组</option>
              {groups.map((group) => (
                <option key={group.id} value={group.id}>
                  {group.name}
                </option>
              ))}
            </select>
          </label>

          <div className="space-y-1.5">
            <span className="block font-medium">标签</span>
            <div className="flex flex-wrap gap-1.5">
              {tags.length === 0 ? (
                <span className="text-muted-foreground">暂无标签，可在顶部「分组与标签」创建</span>
              ) : (
                tags.map((tag) => {
                  const active = draft.tagIds.includes(tag.id);
                  return (
                    <button
                      key={tag.id}
                      type="button"
                      disabled={isReadOnly}
                      onClick={() =>
                        setDraft((current) => ({
                          ...current,
                          tagIds: active
                            ? current.tagIds.filter((id) => id !== tag.id)
                            : [...current.tagIds, tag.id],
                        }))
                      }
                      className={cn(
                        "rounded-md border px-2 py-0.5 text-xs transition-colors",
                        active
                          ? "border-primary bg-primary text-primary-foreground"
                          : "border-border bg-muted/40 text-muted-foreground hover:bg-muted",
                      )}
                    >
                      #{tag.name}
                    </button>
                  );
                })
              )}
            </div>
          </div>

          <div className="space-y-2 rounded-lg border border-border/80 p-2.5">
            <div className="flex items-center justify-between">
              <span className="flex items-center gap-1 font-medium">
                <BellIcon className="size-3.5" />
                提醒 (<span className="xtwork-tabular">{event.reminders.length}</span>)
              </span>
            </div>
            {event.reminders.length > 0 ? (
              <div className="space-y-1">
                {event.reminders.map((rem) => (
                  <div
                    key={rem.id}
                    className="flex items-center justify-between rounded bg-muted/40 px-2 py-1"
                  >
                    <span className="xtwork-tabular">
                      {new Intl.DateTimeFormat("zh-CN", {
                        month: "numeric",
                        day: "numeric",
                        hour: "2-digit",
                        minute: "2-digit",
                        hour12: false,
                      }).format(rem.snoozedUntil ?? rem.triggerAt)}
                      {rem.status === "acknowledged" ? "（已确认）" : ""}
                    </span>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-xs"
                      onClick={() => void handleDeleteReminder(rem.id)}
                      aria-label="删除此提醒"
                    >
                      <Trash2Icon className="size-3 text-destructive" />
                    </Button>
                  </div>
                ))}
              </div>
            ) : (
              <p className="text-[11px] text-muted-foreground">尚未设置提醒</p>
            )}
            <div className="flex flex-wrap gap-1 pt-1">
              <Button
                type="button"
                variant="outline"
                size="xs"
                onClick={() => void handleAddReminder(event.startAt - 10 * 60_000)}
              >
                + 提前 10 分钟
              </Button>
              <Button
                type="button"
                variant="outline"
                size="xs"
                onClick={() => void handleAddReminder(event.startAt - 30 * 60_000)}
              >
                + 提前 30 分钟
              </Button>
            </div>
            <div className="flex items-center gap-1.5 pt-1">
              <input
                type="datetime-local"
                aria-label="自定义提醒时间"
                value={customReminderAt}
                onChange={(e) => setCustomReminderAt(e.target.value)}
                className="h-7 flex-1 rounded-md border border-input bg-background px-1.5 text-[11px]"
              />
              <Button
                type="button"
                size="xs"
                disabled={!customReminderAt}
                onClick={() => {
                  const ts = parseDatetimeLocalValue(customReminderAt);
                  if (ts) void handleAddReminder(ts);
                }}
              >
                添加
              </Button>
            </div>
          </div>

          <label className="grid gap-1">
            <span className="font-medium">更多信息</span>
            <Textarea
              disabled={isReadOnly}
              value={draft.notes}
              onChange={(e) => setDraft((current) => ({ ...current, notes: e.target.value }))}
              placeholder="补充地点、议程或会议链接"
              className="min-h-24 text-xs"
            />
          </label>

          <label className="grid gap-1">
            <span className="font-medium">关联待办 ID（可选）</span>
            <Input
              disabled={isReadOnly}
              value={draft.todoId}
              onChange={(e) => setDraft((current) => ({ ...current, todoId: e.target.value }))}
              placeholder="可选填待办条目 ID"
              className="h-8 text-xs"
            />
          </label>
        </div>

        <div className="flex items-center justify-between border-t border-border px-4 py-2.5">
          {!isReadOnly ? (
            <Button
              type="button"
              variant={confirmNativeDeleteArmed ? "destructive" : "ghost"}
              size="sm"
              className={
                confirmNativeDeleteArmed ? undefined : "text-destructive hover:text-destructive"
              }
              onClick={() => {
                if (isNativeSynced && !confirmNativeDeleteArmed) {
                  setConfirmNativeDeleteArmed(true);
                  return;
                }
                suppressUnmountFlushRef.current = true;
                setConfirmNativeDeleteArmed(false);
                onRequestDelete();
              }}
              onBlur={() => {
                if (confirmNativeDeleteArmed) setConfirmNativeDeleteArmed(false);
              }}
            >
              <Trash2Icon className="mr-1 size-3.5" />
              {confirmNativeDeleteArmed ? "确认删除同步日程" : "删除"}
            </Button>
          ) : (
            <span className="text-[11px] text-muted-foreground">只读日历不可编辑</span>
          )}
          {!isReadOnly ? (
            <Button
              type="button"
              size="sm"
              disabled={saveButtonDisabled}
              onClick={() => void persistDraft()}
            >
              {saveButtonLabel}
            </Button>
          ) : null}
        </div>
      </aside>
    </>
  );
}
