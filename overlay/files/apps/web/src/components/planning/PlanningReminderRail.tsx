import { BellRingIcon, CalendarDaysIcon, XIcon } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { openPluginPanel } from "../plugins/pluginClient";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";
import { formatXtworkError } from "../xtwork/xtworkErrorMessages";
import "../xtwork/xtworkMotion.css";
import {
  acknowledgePlanningReminder,
  dispatchCalendarSelectEvent,
  listActivePlanningReminders,
  planningChangedEvent,
  planningRemindersDueEvent,
  snoozePlanningReminder,
  type ActivePlanningReminder,
} from "./calendarClient";

function formatTriggerTime(timestamp: number): string {
  return new Intl.DateTimeFormat("zh-CN", {
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(timestamp);
}

function mergeReminders(
  current: ReadonlyArray<ActivePlanningReminder>,
  incoming: ReadonlyArray<ActivePlanningReminder>,
): ActivePlanningReminder[] {
  const map = new Map(current.map((item) => [item.id, item]));
  for (const item of incoming) map.set(item.id, item);
  return [...map.values()].sort(
    (a, b) => (a.snoozedUntil ?? a.triggerAt) - (b.snoozedUntil ?? b.triggerAt),
  );
}

export interface PlanningReminderRailProps {
  readonly enabled?: boolean;
}

export function PlanningReminderRail({ enabled = true }: PlanningReminderRailProps) {
  const [reminders, setReminders] = useState<ActivePlanningReminder[]>([]);
  const [busyIds, setBusyIds] = useState<ReadonlySet<string>>(() => new Set());
  const busyIdsRef = useRef<Set<string>>(new Set());

  const setItemBusy = useCallback((id: string, busy: boolean) => {
    if (busy) {
      busyIdsRef.current.add(id);
    } else {
      busyIdsRef.current.delete(id);
    }
    setBusyIds(new Set(busyIdsRef.current));
  }, []);

  const load = useCallback(async () => {
    if (!enabled) {
      setReminders([]);
      return;
    }
    try {
      const active = await listActivePlanningReminders();
      setReminders(active);
    } catch {}
  }, [enabled]);

  useEffect(() => {
    if (!enabled) {
      setReminders([]);
      return;
    }
    void load();

    const onDue = (event: Event) => {
      const detail = (
        event as CustomEvent<{ reminders?: ReadonlyArray<ActivePlanningReminder> } | undefined>
      ).detail;
      if (Array.isArray(detail?.reminders) && detail.reminders.length > 0) {
        setReminders((current) => mergeReminders(current, detail.reminders!));
      }
    };

    const onChanged = (event: Event) => {
      const detail = (event as CustomEvent<{ resources?: ReadonlyArray<string> } | undefined>)
        .detail;
      if (!detail?.resources || detail.resources.includes("reminders")) {
        void load();
      }
    };

    window.addEventListener(planningRemindersDueEvent, onDue);
    window.addEventListener(planningChangedEvent, onChanged);
    return () => {
      window.removeEventListener(planningRemindersDueEvent, onDue);
      window.removeEventListener(planningChangedEvent, onChanged);
    };
  }, [enabled, load]);

  const handleAcknowledge = async (id: string) => {
    if (busyIdsRef.current.has(id)) return;
    setItemBusy(id, true);
    try {
      await acknowledgePlanningReminder(id);
      setReminders((current) => current.filter((item) => item.id !== id));
    } catch (error) {
      toastManager.add({
        type: "error",
        title: formatXtworkError(error, { fallback: "确认提醒失败" }),
      });
    } finally {
      setItemBusy(id, false);
    }
  };

  const handleSnooze = async (id: string, minutes: number) => {
    if (busyIdsRef.current.has(id)) return;
    setItemBusy(id, true);
    try {
      await snoozePlanningReminder(id, minutes);
      setReminders((current) => current.filter((item) => item.id !== id));
      toastManager.add({ type: "info", title: `已推迟 ${minutes} 分钟提醒` });
    } catch (error) {
      toastManager.add({
        type: "error",
        title: formatXtworkError(error, { fallback: "推迟提醒失败" }),
      });
    } finally {
      setItemBusy(id, false);
    }
  };

  const handleOpenTarget = (reminder: ActivePlanningReminder) => {
    if (reminder.targetType === "calendar_event") {
      dispatchCalendarSelectEvent(reminder.targetId);
    }
    openPluginPanel(reminder.targetType === "todo" ? "todo" : "calendar");
  };

  if (!enabled || reminders.length === 0) return null;

  return (
    <aside
      data-testid="planning-reminder-rail"
      className="xtwork-panel-enter-bottom fixed right-4 bottom-16 z-[100] flex w-[min(380px,calc(100vw-2rem))] flex-col-reverse gap-2"
      aria-live="polite"
    >
      {reminders.slice(0, 3).map((reminder) => {
        const itemBusy = busyIds.has(reminder.id);
        return (
          <section
            key={reminder.id}
            className="overflow-hidden rounded-lg border border-border bg-background shadow-lg"
          >
            <div className="flex items-start gap-3 px-3 py-3">
              <BellRingIcon
                className="mt-0.5 size-4 shrink-0 text-amber-500"
                aria-hidden="true"
              />
              <div className="min-w-0 flex-1">
                <div className="flex items-start justify-between gap-2">
                  <p className="truncate text-sm font-medium text-foreground">
                    {reminder.targetTitle}
                  </p>
                  <span className="xtwork-tabular shrink-0 text-xs text-muted-foreground">
                    {formatTriggerTime(reminder.snoozedUntil ?? reminder.triggerAt)}
                  </span>
                </div>
                <div className="mt-1 flex flex-wrap gap-1.5 text-xs text-muted-foreground">
                  <span>{reminder.targetType === "todo" ? "待办" : "日程"}</span>
                  {reminder.group ? <span>{reminder.group.name}</span> : null}
                  {reminder.tags.map((tag) => (
                    <span key={tag.id}>#{tag.name}</span>
                  ))}
                </div>
              </div>
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                disabled={itemBusy}
                onClick={() => void handleAcknowledge(reminder.id)}
                aria-label="关闭提醒"
                title="关闭提醒"
              >
                <XIcon className="size-3.5" />
              </Button>
            </div>
            <div className="flex flex-wrap items-center gap-1 border-t border-border/60 bg-muted/30 px-3 py-1.5">
              <Button
                type="button"
                variant="secondary"
                size="xs"
                disabled={itemBusy}
                onClick={() => handleOpenTarget(reminder)}
              >
                <CalendarDaysIcon className="mr-1 size-3" />
                查看日程
              </Button>
              {[5, 10, 30, 60].map((minutes) => (
                <Button
                  key={minutes}
                  type="button"
                  variant="ghost"
                  size="xs"
                  disabled={itemBusy}
                  onClick={() => void handleSnooze(reminder.id, minutes)}
                >
                  {minutes} 分钟
                </Button>
              ))}
            </div>
          </section>
        );
      })}
      {reminders.length > 3 ? (
        <p className="xtwork-tabular px-2 text-right text-xs text-muted-foreground">
          另有 {reminders.length - 3} 条待处理提醒
        </p>
      ) : null}
    </aside>
  );
}
