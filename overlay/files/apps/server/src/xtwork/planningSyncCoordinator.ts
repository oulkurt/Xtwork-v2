import type { PlanningNativeSyncClient } from "./planningNativeSyncClient.ts";
import { planningNativeCalendarHash, type PlanningStore } from "./planningStore.ts";
import type {
  PlanningChangeResource,
  PlanningNativeOutboxItem,
  PlanningSyncCleanupItem,
  PlanningSyncOutboxItem,
} from "./planningTypes.ts";

const DEFAULT_POLL_INTERVAL_MS = 30_000;
const NATIVE_CHANGE_DEBOUNCE_MS = 800;

function isTodoDueDateOnly(dueAt: number | undefined): boolean {
  if (!dueAt) return false;
  const date = new Date(dueAt);
  return date.getHours() === 23 && date.getMinutes() === 59;
}

export interface PlanningSyncCoordinator {
  readonly start: () => void;
  readonly stop: () => void;
  readonly runSync: (forceExternalReconcile?: boolean) => Promise<void>;
  readonly notifyLocalChanged: () => void;
  readonly notifyNativeChanged: () => void;
}

export function createPlanningSyncCoordinator(options: {
  readonly store: PlanningStore;
  readonly nativeClient: PlanningNativeSyncClient;
  readonly onChanged?: (resources: ReadonlyArray<PlanningChangeResource>) => void;
  readonly pollIntervalMs?: number;
  readonly debounceMs?: number;
}): PlanningSyncCoordinator {
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const debounceMs = options.debounceMs ?? NATIVE_CHANGE_DEBOUNCE_MS;
  let timer: ReturnType<typeof setInterval> | null = null;
  let nativeChangeDebounce: ReturnType<typeof setTimeout> | null = null;
  let syncing = false;
  let queued = false;
  let queuedForceReconcile = false;
  let lastExternalReconcileAt = 0;
  let lastManagedCalendarReconcileAt = 0;

  const cleanupItem = async (item: PlanningSyncCleanupItem): Promise<void> => {
    await options.nativeClient.remove(item.entity, {
      targetId: item.targetId,
      identity: item.promaEntityId,
      ...(item.calendarItemIdentifier !== undefined
        ? { calendarItemIdentifier: item.calendarItemIdentifier }
        : {}),
      ...(item.nativeStartAt !== undefined ? { startAt: item.nativeStartAt } : {}),
    });
    options.store.completePlanningSyncCleanup(item);
  };

  const syncNativeItem = async (item: PlanningNativeOutboxItem): Promise<void> => {
    if (item.operation === "hide") {
      if (item.connection.canWrite) {
        await options.nativeClient.remove(item.connection.entity, {
          targetId: item.connection.targetId,
          identity: item.promaEntityId,
          ...(item.calendarItemIdentifier !== undefined
            ? { calendarItemIdentifier: item.calendarItemIdentifier }
            : {}),
        });
      }
      options.store.completePlanningNativeOutbox(item);
      return;
    }
    if (!item.connection.canWrite) {
      throw new Error("该系统集合为只读，不能写入");
    }
    if (item.connection.entity === "calendar") {
      const event = options.store.getCalendarEvent(item.promaEntityId);
      if (!event) {
        options.store.completePlanningNativeOutbox({ ...item, operation: "hide" });
        return;
      }
      const identifiers = await options.nativeClient.upsert("calendar", {
        targetId: item.connection.targetId,
        identity: item.promaEntityId,
        calendarItemIdentifier: item.calendarItemIdentifier,
        allowRecreate: item.recreatePending,
        title: event.title,
        notes: event.notes,
        startAt: event.startAt,
        endAt: event.endAt,
        allDay: event.allDay,
      });
      options.store.completePlanningNativeOutbox(item, identifiers);
      return;
    }
    const todo = options.store.getTodo(item.promaEntityId);
    if (!todo) {
      options.store.completePlanningNativeOutbox({ ...item, operation: "hide" });
      return;
    }
    const identifiers = await options.nativeClient.upsert("reminder", {
      targetId: item.connection.targetId,
      identity: item.promaEntityId,
      calendarItemIdentifier: item.calendarItemIdentifier,
      allowRecreate: item.recreatePending,
      title: todo.title,
      notes: todo.notes,
      dueAt: todo.dueAt,
      dueDateOnly: item.dueDateOnly ?? isTodoDueDateOnly(todo.dueAt),
      priority: todo.priority,
      completed: todo.status === "completed",
      completedAt: todo.completedAt,
    });
    options.store.completePlanningNativeOutbox(item, identifiers);
  };

  const reconcileExternalConnections = async (
    status: {
      readonly calendar: { readonly status: string };
      readonly reminder: { readonly status: string };
    },
    force = false,
  ): Promise<void> => {
    const now = Date.now();
    if (!force && now - lastExternalReconcileAt < pollIntervalMs) return;
    lastExternalReconcileAt = now;
    for (const connection of options.store.listPlanningNativeConnections()) {
      const entityStatus =
        connection.entity === "calendar" ? status.calendar.status : status.reminder.status;
      if (entityStatus !== "full-access") continue;
      try {
        const range =
          connection.entity === "calendar"
            ? {
                from: now - 30 * 24 * 60 * 60 * 1_000,
                to: now + 12 * 30 * 24 * 60 * 60 * 1_000,
              }
            : undefined;
        const items = await options.nativeClient.listItems(
          connection.entity,
          connection.targetId,
          range,
        );
        options.store.applyPlanningNativeConnectionItems(connection.id, items, {
          fullSnapshot: connection.entity === "reminder",
        });
        if (connection.entity === "calendar") {
          const boundIds = options.store.listPlanningNativeBindingIdentifiers(connection.id);
          const boundItems = await options.nativeClient.listItemsByIdentifier(
            connection.entity,
            connection.targetId,
            boundIds,
          );
          options.store.applyPlanningNativeConnectionItems(connection.id, boundItems, {
            fullSnapshot: false,
          });
          options.store.hideMissingPlanningNativeConnectionItems(
            connection.id,
            boundItems.map((item) => item.calendarItemIdentifier),
          );
        }
        options.onChanged?.([connection.entity === "calendar" ? "calendar_events" : "todos"]);
      } catch {}
    }
  };

  const reconcileManagedCalendarProfiles = async (
    status: {
      readonly calendar: { readonly status: string };
    },
    force = false,
  ): Promise<void> => {
    if (status.calendar.status !== "full-access") return;
    const now = Date.now();
    if (!force && now - lastManagedCalendarReconcileAt < pollIntervalMs) return;
    lastManagedCalendarReconcileAt = now;
    for (const profile of options.store.listEnabledManagedCalendarProfiles()) {
      try {
        const range = {
          from: now - 30 * 24 * 60 * 60 * 1_000,
          to: now + 12 * 30 * 24 * 60 * 60 * 1_000,
        };
        const items = await options.nativeClient.listItems("calendar", profile.targetId, range);
        options.store.applyManagedCalendarProfileItems(profile.id, items);
        const boundIds = options.store.listPlanningSyncBindingIdentifiers(
          profile.id,
          profile.targetId,
        );
        const boundItems = await options.nativeClient.listItemsByIdentifier(
          "calendar",
          profile.targetId,
          boundIds,
        );
        options.store.applyManagedCalendarProfileItems(profile.id, boundItems);
        options.store.hideMissingManagedCalendarProfileItems(
          profile.id,
          profile.targetId,
          boundItems.map((item) => item.calendarItemIdentifier),
        );
        options.onChanged?.(["calendar_events", "reminders"]);
      } catch {}
    }
  };

  const syncItem = async (item: PlanningSyncOutboxItem): Promise<void> => {
    const entity = item.profile.entity;
    if (item.operation === "delete") {
      await options.nativeClient.remove(entity, {
        targetId: item.profile.targetId,
        identity: item.promaEntityId,
        calendarItemIdentifier: item.calendarItemIdentifier,
        startAt: item.nativeStartAt,
      });
      options.store.completePlanningSyncOutbox(item);
      return;
    }

    if (entity === "calendar") {
      const event = options.store.getCalendarEvent(item.promaEntityId);
      if (!event) {
        options.store.completePlanningSyncOutbox({ ...item, operation: "delete" });
        return;
      }
      const identifiers = await options.nativeClient.upsert("calendar", {
        targetId: item.profile.targetId,
        identity: item.promaEntityId,
        ...(item.calendarItemIdentifier !== undefined
          ? { calendarItemIdentifier: item.calendarItemIdentifier }
          : {}),
        title: event.title,
        notes: event.notes,
        startAt: event.startAt,
        endAt: event.endAt,
        allDay: event.allDay,
      });
      options.store.completePlanningSyncOutbox(item, identifiers, planningNativeCalendarHash(event));
      return;
    }

    const todo = options.store.getTodo(item.promaEntityId);
    if (!todo) {
      options.store.completePlanningSyncOutbox({ ...item, operation: "delete" });
      return;
    }
    const identifiers = await options.nativeClient.upsert("reminder", {
      targetId: item.profile.targetId,
      identity: item.promaEntityId,
      ...(item.calendarItemIdentifier !== undefined
        ? { calendarItemIdentifier: item.calendarItemIdentifier }
        : {}),
      title: todo.title,
      notes: todo.notes,
      dueAt: todo.dueAt,
      dueDateOnly: isTodoDueDateOnly(todo.dueAt),
      priority: todo.priority,
      completed: todo.status === "completed",
      completedAt: todo.completedAt,
    });
    options.store.completePlanningSyncOutbox(item, identifiers);
  };

  const runSync = async (forceExternalReconcile = false): Promise<void> => {
    if (syncing) {
      queued = true;
      queuedForceReconcile = queuedForceReconcile || forceExternalReconcile;
      return;
    }
    syncing = true;
    try {
      const status = await options.nativeClient.getStatus();
      if (!status.supported) return;
      await reconcileExternalConnections(status, forceExternalReconcile);
      await reconcileManagedCalendarProfiles(status, forceExternalReconcile);
      for (const item of options.store.listDuePlanningSyncCleanup()) {
        if ((item.entity === "calendar" ? status.calendar : status.reminder).status !== "full-access") {
          continue;
        }
        try {
          await cleanupItem(item);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          options.store.failPlanningSyncCleanup(item, message);
        }
      }
      for (const item of options.store.listDuePlanningNativeOutbox()) {
        if (
          (item.connection.entity === "calendar" ? status.calendar : status.reminder).status !==
          "full-access"
        ) {
          continue;
        }
        try {
          await syncNativeItem(item);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          options.store.failPlanningNativeOutbox(item, message);
        }
      }
      for (const item of options.store.listDuePlanningSyncOutbox()) {
        if (
          (item.profile.entity === "calendar" ? status.calendar : status.reminder).status !==
          "full-access"
        ) {
          continue;
        }
        try {
          await syncItem(item);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          options.store.failPlanningSyncOutbox(item, message);
        }
      }
    } finally {
      syncing = false;
      if (queued) {
        const force = queuedForceReconcile;
        queued = false;
        queuedForceReconcile = false;
        void runSync(force);
      }
    }
  };

  return {
    start: () => {
      if (timer) return;
      void runSync();
      timer = setInterval(() => {
        void runSync();
      }, pollIntervalMs);
    },
    stop: () => {
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
      if (nativeChangeDebounce) {
        clearTimeout(nativeChangeDebounce);
        nativeChangeDebounce = null;
      }
    },
    runSync,
    notifyLocalChanged: () => {
      if (syncing) {
        queued = true;
      } else {
        void runSync(false);
      }
    },
    notifyNativeChanged: () => {
      if (nativeChangeDebounce) clearTimeout(nativeChangeDebounce);
      nativeChangeDebounce = setTimeout(() => {
        nativeChangeDebounce = null;
        void runSync(true);
      }, debounceMs);
    },
  };
}
