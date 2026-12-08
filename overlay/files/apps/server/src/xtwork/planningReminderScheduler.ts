import type { PlanningStore } from "./planningStore.ts";
import type { ActivePlanningReminder, PlanningChangeResource } from "./planningTypes.ts";

const DEFAULT_POLL_INTERVAL_MS = 30_000;

export interface PlanningReminderScheduler {
  readonly start: () => void;
  readonly stop: () => void;
  readonly checkNow: (now?: number) => ReadonlyArray<ActivePlanningReminder>;
}

export function createPlanningReminderScheduler(options: {
  readonly store: PlanningStore;
  readonly onRemindersDue?: (reminders: ReadonlyArray<ActivePlanningReminder>) => void;
  readonly onChanged?: (resources: ReadonlyArray<PlanningChangeResource>) => void;
  readonly pollIntervalMs?: number;
}): PlanningReminderScheduler {
  const intervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  let timer: ReturnType<typeof setInterval> | null = null;
  let checking = false;

  const checkNow = (now = Date.now()): ReadonlyArray<ActivePlanningReminder> => {
    if (checking) return [];
    checking = true;
    try {
      const due = options.store.claimDuePlanningReminders(now);
      if (due.length > 0) {
        options.onRemindersDue?.(due);
        options.onChanged?.(["reminders"]);
      }
      return due;
    } finally {
      checking = false;
    }
  };

  return {
    start: () => {
      if (timer) return;
      checkNow();
      timer = setInterval(() => {
        checkNow();
      }, intervalMs);
    },
    stop: () => {
      if (!timer) return;
      clearInterval(timer);
      timer = null;
    },
    checkNow,
  };
}
