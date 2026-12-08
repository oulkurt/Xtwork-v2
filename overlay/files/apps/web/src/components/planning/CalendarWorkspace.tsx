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
import { Input } from "../ui/input";
import { Textarea } from "../ui/textarea";
import { toastManager } from "../ui/toast";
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
import { PlanningNativeSyncControl } from "./PlanningNativeSyncControl";

const DEFAULT_DURATION_MS = 60 * 60 * 1_000;
const DRAG_SNAP_MINUTES = 15;
const HOUR_HEIGHT = 52;

type CalendarMode = "week" | "month";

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
  readonly startClientY: number;
  readonly origStartAt: number;
  readonly origEndAt: number;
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

export function CalendarWorkspace() {
  const [events, setEvents] = useState<CalendarEvent[]>([]);
  const [groups, setGroups] = useState<PlanningGroup[]>([]);
  const [tags, setTags] = useState<PlanningTag[]>([]);
  const [loading, setLoading] = useState(true);
  const [mode, setMode] = useState<CalendarMode>("week");
  const [cursor, setCursor] = useState(() => Date.now());
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [createDraft, setCreateDraft] = useState<EventDraft>(() => draftFromEvent());
  const [createReminderOffsetMin, setCreateReminderOffsetMin] = useState<string>("none");
  const [creating, setCreating] = useState(false);
  const [confirmDeleteEvent, setConfirmDeleteEvent] = useState<CalendarEvent | null>(null);

  const [slotPreview, setSlotPreview] = useState<{
    readonly day: number;
    readonly startMinute: number;
    readonly endMinute: number;
  } | null>(null);
  const [eventDragPreview, setEventDragPreview] = useState<{
    readonly id: string;
    readonly startAt: number;
    readonly endAt: number;
  } | null>(null);

  const slotDragRef = useRef<SlotDragState | null>(null);
  const eventDragRef = useRef<EventDragState | null>(null);
  const weekScrollRef = useRef<HTMLDivElement>(null);
  const scrolledWeekRef = useRef<number | null>(null);
  const today = useMemo(() => startOfDay(Date.now()), []);

  const loadAll = useCallback(async () => {
    try {
      const [nextEvents, nextGroups, nextTags] = await Promise.all([
        listCalendarEvents(),
        listCalendarGroups(),
        listPlanningTags(),
      ]);
      setEvents(nextEvents);
      setGroups(nextGroups);
      setTags(nextTags);
    } catch {
      toastManager.add({ type: "error", title: "加载日程数据失败" });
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
    if (!pendingFocusEventId) return;
    const match = events.find((item) => item.id === pendingFocusEventId);
    if (!match) return;
    setSelectedId(match.id);
    setCursor(startOfDay(match.startAt));
    scrolledWeekRef.current = null;
    setPendingFocusEventId(null);
  }, [events, pendingFocusEventId]);

  const weekStart = useMemo(() => startOfWeek(cursor), [cursor]);
  const weekDays = useMemo(
    () => Array.from({ length: 7 }, (_, index) => addDays(weekStart, index)),
    [weekStart],
  );
  const monthStart = useMemo(() => {
    const d = new Date(cursor);
    return new Date(d.getFullYear(), d.getMonth(), 1).getTime();
  }, [cursor]);

  useLayoutEffect(() => {
    if (mode !== "week") {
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
  }, [mode, today, weekStart]);

  const heading =
    mode === "week"
      ? `${formatDayShort(weekStart)} - ${formatDayShort(addDays(weekStart, 6))}`
      : new Intl.DateTimeFormat("zh-CN", { year: "numeric", month: "long" }).format(monthStart);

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
        notes: createDraft.notes.trim() || undefined,
        startAt: createDraft.startAt,
        endAt: createDraft.endAt,
        allDay: createDraft.allDay,
        groupId: createDraft.groupId === "__none__" ? undefined : createDraft.groupId,
        tagIds: createDraft.tagIds,
        reminders,
        todoId: createDraft.todoId.trim() || undefined,
      });
      setEvents((current) => [...current, created].sort((a, b) => a.startAt - b.startAt));
      setCreateOpen(false);
      setSlotPreview(null);
      setSelectedId(created.id);
      toastManager.add({ type: "success", title: "已创建日程" });
    } catch (error) {
      toastManager.add({
        type: "error",
        title: error instanceof Error ? error.message : "创建日程失败",
      });
    } finally {
      setCreating(false);
    }
  };

  const handleDeleteConfirmed = async () => {
    if (!confirmDeleteEvent) return;
    const target = confirmDeleteEvent;
    try {
      await deleteCalendarEvent(target.id);
      setEvents((current) => current.filter((item) => item.id !== target.id));
      if (selectedId === target.id) setSelectedId(null);
      setConfirmDeleteEvent(null);
      toastManager.add({ type: "success", title: "已删除日程" });
    } catch (error) {
      toastManager.add({
        type: "error",
        title: error instanceof Error ? error.message : "删除日程失败",
      });
    }
  };

  const handleCreateGroup = async (name: string, color: string) => {
    try {
      const created = await createCalendarGroup({ name, color });
      setGroups((current) => [...current, created]);
      toastManager.add({ type: "success", title: `已创建分组「${created.name}」` });
    } catch (error) {
      toastManager.add({
        type: "error",
        title: error instanceof Error ? error.message : "创建分组失败",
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
        title: error instanceof Error ? error.message : "重命名分组失败",
      });
    }
  };

  const handleDeleteGroup = async (group: PlanningGroup) => {
    try {
      await deleteCalendarGroup(group.id);
      setGroups((current) => current.filter((item) => item.id !== group.id));
      setEvents((current) =>
        current.map((ev) =>
          ev.groupId === group.id ? { ...ev, groupId: undefined, group: undefined } : ev,
        ),
      );
      toastManager.add({ type: "success", title: `已删除分组「${group.name}」` });
    } catch (error) {
      toastManager.add({
        type: "error",
        title: error instanceof Error ? error.message : "删除分组失败",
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
        title: error instanceof Error ? error.message : "创建标签失败",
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
        title: error instanceof Error ? error.message : "删除标签失败",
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

  const startEventDrag = (
    pointerEvent: ReactPointerEvent<HTMLElement>,
    calendarEvent: CalendarEvent,
    dragMode: "move" | "resize",
  ) => {
    if (pointerEvent.button !== 0) return;
    if (calendarEvent.nativeOrigin?.canWrite === false) return;
    pointerEvent.stopPropagation();
    pointerEvent.currentTarget.setPointerCapture(pointerEvent.pointerId);
    eventDragRef.current = {
      event: calendarEvent,
      mode: dragMode,
      pointerId: pointerEvent.pointerId,
      startClientY: pointerEvent.clientY,
      origStartAt: calendarEvent.startAt,
      origEndAt: eventEndAt(calendarEvent),
      deltaMinutes: 0,
      moved: false,
    };
  };

  const moveEventDrag = (pointerEvent: ReactPointerEvent<HTMLElement>) => {
    const drag = eventDragRef.current;
    if (!drag || drag.pointerId !== pointerEvent.pointerId) return;
    const dy = pointerEvent.clientY - drag.startClientY;
    if (!drag.moved && Math.abs(dy) < 4) return;
    drag.moved = true;
    const rawMinutes = (dy / HOUR_HEIGHT) * 60;
    const snapped = Math.round(rawMinutes / DRAG_SNAP_MINUTES) * DRAG_SNAP_MINUTES;
    drag.deltaMinutes = snapped;
    const deltaMs = snapped * 60_000;
    const nextStartAt = drag.mode === "move" ? drag.origStartAt + deltaMs : drag.origStartAt;
    const nextEndAt =
      drag.mode === "move"
        ? drag.origEndAt + deltaMs
        : Math.max(drag.origStartAt + DRAG_SNAP_MINUTES * 60_000, drag.origEndAt + deltaMs);
    setEventDragPreview({ id: drag.event.id, startAt: nextStartAt, endAt: nextEndAt });
  };

  const endEventDrag = async (
    pointerEvent: ReactPointerEvent<HTMLElement>,
    cancelled = false,
  ) => {
    const drag = eventDragRef.current;
    if (!drag || drag.pointerId !== pointerEvent.pointerId) return;
    if (pointerEvent.currentTarget.hasPointerCapture(pointerEvent.pointerId)) {
      pointerEvent.currentTarget.releasePointerCapture(pointerEvent.pointerId);
    }
    eventDragRef.current = null;
    setEventDragPreview(null);
    if (cancelled || !drag.moved || drag.deltaMinutes === 0) {
      if (!drag.moved) setSelectedId(drag.event.id);
      return;
    }
    const deltaMs = drag.deltaMinutes * 60_000;
    const nextStartAt = drag.mode === "move" ? drag.origStartAt + deltaMs : drag.origStartAt;
    const nextEndAt =
      drag.mode === "move"
        ? drag.origEndAt + deltaMs
        : Math.max(drag.origStartAt + DRAG_SNAP_MINUTES * 60_000, drag.origEndAt + deltaMs);
    try {
      const updated = await updateCalendarEvent({
        id: drag.event.id,
        startAt: nextStartAt,
        endAt: nextEndAt,
        expectedUpdatedAt: drag.event.updatedAt,
      });
      setEvents((current) =>
        current.map((item) => (item.id === updated.id ? updated : item)).sort((a, b) => a.startAt - b.startAt),
      );
    } catch (error) {
      toastManager.add({
        type: "error",
        title: error instanceof Error ? error.message : "拖拽调整日程时间失败",
      });
      void loadAll();
    }
  };

  const displayEvents = useMemo(() => {
    if (!eventDragPreview) return events;
    return events.map((ev) =>
      ev.id === eventDragPreview.id
        ? { ...ev, startAt: eventDragPreview.startAt, endAt: eventDragPreview.endAt }
        : ev,
    );
  }, [eventDragPreview, events]);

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
      mode === "week" ? addDays(current, delta * 7) : addMonths(current, delta),
    );
  };

  const hours = useMemo(() => Array.from({ length: 24 }, (_, hour) => hour), []);
  const currentMinute = minuteOffset(Date.now(), today);

  return (
    <section
      data-testid="calendar-workspace"
      className="relative flex h-full min-h-[520px] flex-col overflow-hidden bg-background text-foreground"
    >
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-2.5">
        <div className="flex flex-wrap items-center gap-2">
          <div className="flex items-center gap-0.5 rounded-md border border-border bg-muted/40 p-0.5">
            <Button
              type="button"
              variant={mode === "week" ? "secondary" : "ghost"}
              size="xs"
              onClick={() => setMode("week")}
            >
              周
            </Button>
            <Button
              type="button"
              variant={mode === "month" ? "secondary" : "ghost"}
              size="xs"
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

        <div className="flex items-center gap-1.5">
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label="上一段时间"
            onClick={() => navigate(-1)}
          >
            <ChevronLeftIcon className="size-4" />
          </Button>
          <h2 className="min-w-44 text-center text-sm font-semibold tabular-nums">{heading}</h2>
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
            onClick={() => openCreateModal()}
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
            <div className="flex flex-1 items-center justify-center text-sm text-muted-foreground">
              正在加载日程…
            </div>
          ) : mode === "month" ? (
            <div data-testid="calendar-month-grid" className="flex h-full min-h-0 flex-col">
              <div className="grid shrink-0 grid-cols-7 border-b border-border text-center text-xs font-medium text-muted-foreground">
                {["日", "一", "二", "三", "四", "五", "六"].map((label) => (
                  <div key={label} className="py-2">
                    {label}
                  </div>
                ))}
              </div>
              <div className="grid min-h-0 flex-1 auto-rows-fr grid-cols-7 overflow-y-auto">
                {monthCells.map((dayTimestamp, idx) => {
                  const dayEvents =
                    dayTimestamp !== null
                      ? displayEvents.filter((ev) => eventOccursOnDay(ev, dayTimestamp))
                      : [];
                  return (
                    <div
                      key={idx}
                      onClick={() => {
                        if (dayTimestamp !== null) {
                          openCreateModal(atLocalMinute(dayTimestamp, 9 * 60), atLocalMinute(dayTimestamp, 10 * 60));
                        }
                      }}
                      className={cn(
                        "flex min-h-24 flex-col border-r border-b border-border/60 p-1.5 transition-colors",
                        dayTimestamp !== null ? "cursor-pointer hover:bg-muted/25" : "bg-muted/15",
                      )}
                    >
                      {dayTimestamp !== null ? (
                        <>
                          <time
                            className={cn(
                              "inline-flex size-6 items-center justify-center rounded-full text-xs tabular-nums",
                              dayTimestamp === today
                                ? "bg-primary font-semibold text-primary-foreground"
                                : "text-foreground",
                            )}
                          >
                            {new Date(dayTimestamp).getDate()}
                          </time>
                          <div className="mt-1 space-y-1 overflow-y-auto">
                            {dayEvents.map((ev) => {
                              const color = calendarGroupColor(ev.group);
                              return (
                                <button
                                  key={ev.id}
                                  type="button"
                                  data-calendar-event={ev.id}
                                  onClick={(click) => {
                                    click.stopPropagation();
                                    setSelectedId(ev.id);
                                  }}
                                  className={cn(
                                    "flex w-full items-center gap-1 rounded px-1.5 py-0.5 text-left text-[11px] font-medium transition-opacity hover:opacity-90",
                                    color
                                      ? "text-white"
                                      : "bg-primary/90 text-primary-foreground",
                                  )}
                                  style={color ? { backgroundColor: color } : undefined}
                                >
                                  <CalendarDaysIcon className="size-3 shrink-0" />
                                  <span className="truncate">{ev.title}</span>
                                </button>
                              );
                            })}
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
              <div className="flex shrink-0 border-b border-border">
                <div className="w-14 shrink-0 border-r border-border" />
                <div className="grid min-w-0 flex-1 grid-cols-7">
                  {weekDays.map((day) => (
                    <div
                      key={day}
                      className={cn(
                        "border-r border-border/60 px-2 py-2 text-center text-xs font-medium last:border-r-0",
                        day === today && "bg-primary/8 text-primary",
                      )}
                    >
                      <span className="block">
                        {new Intl.DateTimeFormat("zh-CN", { weekday: "short" }).format(day)}
                      </span>
                      <span
                        className={cn(
                          "mt-0.5 inline-flex size-6 items-center justify-center rounded-full tabular-nums",
                          day === today && "bg-primary text-primary-foreground",
                        )}
                      >
                        {new Date(day).getDate()}
                      </span>
                    </div>
                  ))}
                </div>
              </div>

              <div className="flex shrink-0 border-b border-border">
                <div className="flex w-14 shrink-0 items-center justify-end border-r border-border px-2 py-1.5 text-[11px] text-muted-foreground">
                  全天
                </div>
                <div className="grid min-w-0 flex-1 grid-cols-7">
                  {weekDays.map((day) => {
                    const allDayEvents = displayEvents.filter(
                      (ev) => ev.allDay && eventOccursOnDay(ev, day),
                    );
                    return (
                      <div
                        key={day}
                        className="min-h-9 border-r border-border/60 p-1 last:border-r-0"
                      >
                        {allDayEvents.map((ev) => {
                          const color = calendarGroupColor(ev.group);
                          return (
                            <button
                              key={ev.id}
                              type="button"
                              data-calendar-event={ev.id}
                              onClick={() => setSelectedId(ev.id)}
                              className={cn(
                                "mb-1 flex w-full items-center gap-1 rounded px-1.5 py-0.5 text-left text-[11px] font-medium",
                                color ? "text-white" : "bg-primary/90 text-primary-foreground",
                              )}
                              style={color ? { backgroundColor: color } : undefined}
                            >
                              <span className="truncate">{ev.title}</span>
                            </button>
                          );
                        })}
                      </div>
                    );
                  })}
                </div>
              </div>

              <div ref={weekScrollRef} className="min-h-0 flex-1 overflow-y-auto">
                <div className="flex min-w-0" style={{ height: `${HOUR_HEIGHT * 24}px` }}>
                  <div className="relative w-14 shrink-0 border-r border-border">
                    {hours.map((hour) => (
                      <div
                        key={hour}
                        className="absolute right-0 left-0 border-t border-border/40 pr-2 text-right text-[11px] tabular-nums text-muted-foreground"
                        style={{ top: `${hour * HOUR_HEIGHT}px` }}
                      >
                        <span className={cn("relative", hour === 0 ? "top-0.5" : "-top-2")}>
                          {String(hour).padStart(2, "0")}:00
                        </span>
                      </div>
                    ))}
                  </div>
                  <div className="grid min-w-0 flex-1 grid-cols-7">
                    {weekDays.map((day) => {
                      const segments = buildDayTimedSegments(displayEvents, day);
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

                          {segments.map((seg) => {
                            const top = (minuteOffset(seg.startAt, day) / 60) * HOUR_HEIGHT;
                            const height = Math.max(
                              20,
                              ((minuteOffset(seg.endAt, day) - minuteOffset(seg.startAt, day)) /
                                60) *
                                HOUR_HEIGHT,
                            );
                            const laneWidth = 100 / seg.laneCount;
                            const color = calendarGroupColor(seg.event.group);
                            const isReadOnly = seg.event.nativeOrigin?.canWrite === false;
                            return (
                              <div
                                key={seg.event.id}
                                data-calendar-event={seg.event.id}
                                role="button"
                                tabIndex={0}
                                onClick={(click) => {
                                  click.stopPropagation();
                                  setSelectedId(seg.event.id);
                                }}
                                onKeyDown={(keyEvent) => {
                                  if (keyEvent.key === "Enter" || keyEvent.key === " ") {
                                    keyEvent.preventDefault();
                                    setSelectedId(seg.event.id);
                                  }
                                }}
                                onPointerDown={(pe) => startEventDrag(pe, seg.event, "move")}
                                onPointerMove={moveEventDrag}
                                onPointerUp={(pe) => void endEventDrag(pe)}
                                onPointerCancel={(pe) => void endEventDrag(pe, true)}
                                className={cn(
                                  "group absolute z-10 flex flex-col overflow-hidden rounded-md border-l-2 px-1.5 py-0.5 text-left text-[11px] shadow-sm transition-shadow hover:shadow-md",
                                  color
                                    ? "border-white/50 text-white"
                                    : "border-primary-foreground/50 bg-primary/90 text-primary-foreground",
                                  selectedId === seg.event.id && "ring-2 ring-ring",
                                  !isReadOnly && "cursor-grab active:cursor-grabbing",
                                )}
                                style={{
                                  top: `${top}px`,
                                  height: `${height}px`,
                                  left: `calc(${seg.lane * laneWidth}% + 2px)`,
                                  width: `calc(${laneWidth}% - 4px)`,
                                  ...(color ? { backgroundColor: color } : {}),
                                }}
                              >
                                <span className="flex items-center gap-1 truncate font-medium">
                                  {isReadOnly ? <LockIcon className="size-2.5 shrink-0" /> : null}
                                  <span className="truncate">{seg.event.title}</span>
                                </span>
                                {height >= 32 ? (
                                  <span className="truncate text-[10px] opacity-80 tabular-nums">
                                    {formatTime(seg.startAt)}-{formatTime(seg.endAt)}
                                  </span>
                                ) : null}
                                {!isReadOnly ? (
                                  <div
                                    data-calendar-resize={seg.event.id}
                                    onPointerDown={(pe) => startEventDrag(pe, seg.event, "resize")}
                                    onPointerMove={moveEventDrag}
                                    onPointerUp={(pe) => void endEventDrag(pe)}
                                    onPointerCancel={(pe) => void endEventDrag(pe, true)}
                                    className="absolute right-0 bottom-0 left-0 h-2 cursor-ns-resize opacity-0 group-hover:opacity-100"
                                  />
                                ) : null}
                              </div>
                            );
                          })}

                          {slotPreview && slotPreview.day === day ? (
                            <div
                              className="pointer-events-none absolute right-1 left-1 z-20 rounded-md border border-primary bg-primary/15 px-1.5 py-0.5 text-[11px] font-medium text-primary"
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
                              className="pointer-events-none absolute right-0 left-0 z-30 flex -translate-y-1/2 items-center"
                              style={{ top: `${(currentMinute / 60) * HOUR_HEIGHT}px` }}
                            >
                              <span className="size-2 shrink-0 rounded-full bg-red-500" />
                              <span className="h-px flex-1 bg-red-500" />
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

        {selectedEvent ? (
          <CalendarEventInspector
            event={selectedEvent}
            groups={groups}
            tags={tags}
            onClose={() => setSelectedId(null)}
            onEventUpdated={(updated) => {
              setEvents((current) =>
                current
                  .map((item) => (item.id === updated.id ? updated : item))
                  .sort((a, b) => a.startAt - b.startAt),
              );
            }}
            onRequestReload={() => void loadAll()}
            onRequestDelete={() => setConfirmDeleteEvent(selectedEvent)}
          />
        ) : null}
      </div>

      {createOpen ? (
        <div
          data-testid="calendar-create-dialog"
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4"
          onClick={() => {
            setCreateOpen(false);
            setSlotPreview(null);
          }}
        >
          <form
            onClick={(event) => event.stopPropagation()}
            onSubmit={(event) => {
              event.preventDefault();
              void handleCreateSubmit();
            }}
            className="w-full max-w-md space-y-3.5 rounded-xl border border-border bg-background p-4 shadow-2xl"
          >
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-semibold">新建日程</h3>
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                onClick={() => {
                  setCreateOpen(false);
                  setSlotPreview(null);
                }}
                aria-label="关闭新建日程"
              >
                <XIcon className="size-4" />
              </Button>
            </div>

            <Input
              autoFocus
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

            <div className="flex justify-end gap-2 pt-1">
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
            </div>
          </form>
        </div>
      ) : null}

      {confirmDeleteEvent ? (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4"
          onClick={() => setConfirmDeleteEvent(null)}
        >
          <div
            onClick={(event) => event.stopPropagation()}
            className="w-full max-w-sm space-y-3 rounded-xl border border-border bg-background p-4 shadow-2xl"
          >
            <h3 className="text-sm font-semibold">确认删除日程</h3>
            <p className="text-xs text-muted-foreground">
              删除「{confirmDeleteEvent.title}」后无法恢复。
            </p>
            <div className="flex justify-end gap-2">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => setConfirmDeleteEvent(null)}
              >
                取消
              </Button>
              <Button
                type="button"
                variant="destructive"
                size="sm"
                onClick={() => void handleDeleteConfirmed()}
              >
                确认删除
              </Button>
            </div>
          </div>
        </div>
      ) : null}
    </section>
  );
}

function CalendarEventInspector({
  event,
  groups,
  tags,
  onClose,
  onEventUpdated,
  onRequestReload,
  onRequestDelete,
}: {
  readonly event: CalendarEvent;
  readonly groups: ReadonlyArray<PlanningGroup>;
  readonly tags: ReadonlyArray<PlanningTag>;
  readonly onClose: () => void;
  readonly onEventUpdated: (event: CalendarEvent) => void;
  readonly onRequestReload: () => void;
  readonly onRequestDelete: () => void;
}) {
  const isReadOnly = event.nativeOrigin?.canWrite === false;
  const [draft, setDraft] = useState<EventDraft>(() => draftFromEvent(event));
  const [saveState, setSaveState] = useState<"saved" | "saving" | "conflict" | "error">("saved");
  const [customReminderAt, setCustomReminderAt] = useState("");
  const baseUpdatedAtRef = useRef(event.updatedAt);
  const savedJsonRef = useRef(JSON.stringify(draftFromEvent(event)));
  const eventIdRef = useRef(event.id);
  const savingRef = useRef(false);

  useEffect(() => {
    const next = draftFromEvent(event);
    const nextJson = JSON.stringify(next);
    if (eventIdRef.current !== event.id) {
      eventIdRef.current = event.id;
      baseUpdatedAtRef.current = event.updatedAt;
      savedJsonRef.current = nextJson;
      setDraft(next);
      setSaveState("saved");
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
  }, [draft, event]);

  const serializedDraft = JSON.stringify(draft);

  const persistDraft = useCallback(async () => {
    if (isReadOnly || savingRef.current || saveState === "conflict") return;
    if (!draft.title.trim() || draft.endAt < draft.startAt) return;
    if (serializedDraft === savedJsonRef.current) return;
    savingRef.current = true;
    setSaveState("saving");
    try {
      const updated = await updateCalendarEvent({
        id: event.id,
        title: draft.title.trim(),
        notes: draft.notes,
        startAt: draft.startAt,
        endAt: draft.endAt,
        allDay: draft.allDay,
        groupId: draft.groupId === "__none__" ? null : draft.groupId,
        tagIds: draft.tagIds,
        todoId: draft.todoId.trim() ? draft.todoId.trim() : null,
        expectedUpdatedAt: baseUpdatedAtRef.current,
      });
      baseUpdatedAtRef.current = updated.updatedAt;
      savedJsonRef.current = serializedDraft;
      setSaveState("saved");
      onEventUpdated(updated);
    } catch (error) {
      if (isCalendarConflictError(error)) {
        setSaveState("conflict");
      } else {
        setSaveState("error");
      }
    } finally {
      savingRef.current = false;
    }
  }, [draft, event.id, isReadOnly, onEventUpdated, saveState, serializedDraft]);

  useEffect(() => {
    if (isReadOnly || serializedDraft === savedJsonRef.current || saveState === "conflict") return;
    const timer = window.setTimeout(() => {
      void persistDraft();
    }, 600);
    return () => window.clearTimeout(timer);
  }, [isReadOnly, persistDraft, saveState, serializedDraft]);

  const handleReloadLatest = () => {
    const next = draftFromEvent(event);
    baseUpdatedAtRef.current = event.updatedAt;
    savedJsonRef.current = JSON.stringify(next);
    setDraft(next);
    setSaveState("saved");
    onRequestReload();
  };

  const handleAddReminder = async (triggerAt: number) => {
    try {
      const reminder = await createPlanningReminder({
        targetType: "calendar_event",
        targetId: event.id,
        triggerAt,
      });
      onEventUpdated({
        ...event,
        reminders: [...event.reminders, reminder],
      });
      setCustomReminderAt("");
      toastManager.add({ type: "success", title: "已添加日程提醒" });
    } catch (error) {
      toastManager.add({
        type: "error",
        title: error instanceof Error ? error.message : "添加提醒失败",
      });
    }
  };

  const handleDeleteReminder = async (reminderId: string) => {
    try {
      await deletePlanningReminder(reminderId);
      onEventUpdated({
        ...event,
        reminders: event.reminders.filter((item) => item.id !== reminderId),
      });
    } catch {
      toastManager.add({ type: "error", title: "删除提醒失败" });
    }
  };

  return (
    <aside
      data-testid="calendar-event-inspector"
      className="flex h-full w-88 shrink-0 flex-col border-l border-border bg-card text-card-foreground shadow-lg"
    >
      <div className="flex items-center justify-between border-b border-border px-4 py-3">
        <div>
          <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
            日程详情
          </p>
          <p className="text-[11px] text-muted-foreground">
            {isReadOnly
              ? `只读系统日历 · ${event.nativeOrigin?.targetTitle}`
              : saveState === "saving"
                ? "正在保存…"
                : saveState === "conflict"
                  ? "此日程已在其他窗口更新"
                  : saveState === "error"
                    ? "保存失败，请重试"
                    : "已自动保存"}
          </p>
        </div>
        <Button type="button" variant="ghost" size="icon-xs" onClick={onClose} aria-label="关闭详情">
          <XIcon className="size-4" />
        </Button>
      </div>

      {saveState === "conflict" ? (
        <div
          data-testid="calendar-conflict-banner"
          className="flex items-center justify-between gap-2 border-b border-amber-500/40 bg-amber-500/10 px-4 py-2 text-xs text-amber-800 dark:text-amber-200"
        >
          <span>检测到并发更新冲突</span>
          <Button type="button" variant="outline" size="xs" onClick={handleReloadLatest}>
            <RefreshCwIcon className="mr-1 size-3" />
            重新加载
          </Button>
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
              提醒 ({event.reminders.length})
            </span>
          </div>
          {event.reminders.length > 0 ? (
            <div className="space-y-1">
              {event.reminders.map((rem) => (
                <div
                  key={rem.id}
                  className="flex items-center justify-between rounded bg-muted/40 px-2 py-1"
                >
                  <span className="tabular-nums">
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
            variant="ghost"
            size="sm"
            className="text-destructive hover:text-destructive"
            onClick={onRequestDelete}
          >
            <Trash2Icon className="mr-1 size-3.5" />
            删除
          </Button>
        ) : (
          <span className="text-[11px] text-muted-foreground">只读日历不可编辑</span>
        )}
        {!isReadOnly ? (
          <Button
            type="button"
            size="sm"
            disabled={saveState === "saving" || serializedDraft === savedJsonRef.current}
            onClick={() => void persistDraft()}
          >
            保存
          </Button>
        ) : null}
      </div>
    </aside>
  );
}
