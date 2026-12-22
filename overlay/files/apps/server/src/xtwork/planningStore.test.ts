// @effect-diagnostics nodeBuiltinImport:off
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "@effect/vitest";
import {
  createPlanningNativeSyncClient,
  type PlanningNativeEventKitTransport,
} from "./planningNativeSyncClient.ts";
import {
  assertExternalPlanningWriteAllowed,
  assertPlanningDeleteAllowed,
  resolvePlanningDeletionPermission,
} from "./planningPermissionPolicy.ts";
import { createPlanningReminderScheduler } from "./planningReminderScheduler.ts";
import {
  createPlanningStore,
  PLANNING_OPERATION_CONFLICT_ERROR,
  planningNativeCalendarHash,
} from "./planningStore.ts";
import { createPlanningSyncCoordinator } from "./planningSyncCoordinator.ts";
import {
  PLANNING_CONFLICT_ERROR,
  type PlanningNativeExternalItem,
  type PlanningNativeSyncTarget,
} from "./planningTypes.ts";

const tempDirs: string[] = [];

function createTempDbPath(): string {
  const dir = mkdtempSync(join(tmpdir(), "xtwork-planning-"));
  tempDirs.push(dir);
  return join(dir, "planning.db");
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("planningStore", () => {
  it("isolates group scopes, enforces atomic transactions, reminders, and optimistic versions", () => {
    const dbPath = createTempDbPath();
    const store = createPlanningStore(dbPath);
    try {
      const now = Date.now();
      const todoGroup = store.createPlanningGroup({ scope: "todo", name: "工作" });
      const calendarGroup = store.createPlanningGroup({ scope: "calendar", name: "工作" });
      expect(todoGroup.id).not.toBe(calendarGroup.id);
      expect(store.listPlanningGroups("todo")).toHaveLength(1);
      expect(store.listPlanningGroups("calendar")).toHaveLength(1);

      expect(() =>
        store.createTodo({ title: "错误 Todo", groupId: calendarGroup.id }),
      ).toThrow(/Todo 分组不存在/);
      expect(() =>
        store.createCalendarEvent({ title: "错误日程", startAt: now, groupId: todoGroup.id }),
      ).toThrow(/日程分组不存在/);

      const tagged = store.createPlanningTag({ name: "重要", color: "#ef4444" });
      expect(() =>
        store.createTodo({ title: "不应部分创建", tagIds: [tagged.id, "missing-tag"] }),
      ).toThrow(/标签不存在/);
      expect(store.listTodos().some((todo) => todo.title === "不应部分创建")).toBe(false);

      expect(() =>
        store.createCalendarEvent({
          title: "不应部分创建的日程",
          startAt: now,
          reminders: [{ triggerAt: Number.NaN }],
        }),
      ).toThrow(/triggerAt/);
      expect(store.listCalendarEvents().some((event) => event.title === "不应部分创建的日程")).toBe(
        false,
      );

      const todo = store.createTodo({
        title: "稳定 Todo",
        groupId: todoGroup.id,
        tagIds: [tagged.id],
      });
      expect(() =>
        store.updateTodo({
          id: todo.id,
          title: "不应写入",
          tagIds: ["missing-tag"],
          expectedUpdatedAt: todo.updatedAt,
        }),
      ).toThrow(/标签不存在/);
      const unchangedTodo = store.getTodo(todo.id);
      expect(unchangedTodo?.title).toBe("稳定 Todo");
      expect(unchangedTodo?.tags.map((tag) => tag.id)).toEqual([tagged.id]);

      const dueAt = now + 2 * 60 * 60 * 1_000;
      const snoozedTodo = store.createTodo({ title: "推迟提醒", dueAt });
      const defaultReminder = store
        .getTodo(snoozedTodo.id)
        ?.reminders.find((item) => item.origin === "todo_due_at");
      expect(defaultReminder).toBeDefined();
      const snoozed = store.snoozePlanningReminder(defaultReminder!.id, 10);
      expect(snoozed?.origin).toBe("manual");
      store.updateTodo({
        id: snoozedTodo.id,
        dueAt: null,
        expectedUpdatedAt: snoozedTodo.updatedAt,
      });
      expect(
        store.getTodo(snoozedTodo.id)?.reminders.some((item) => item.id === defaultReminder!.id),
      ).toBe(true);

      const movedTodo = store.createTodo({ title: "手动改期提醒", dueAt: dueAt + 60_000 });
      const movedDefault = store
        .getTodo(movedTodo.id)
        ?.reminders.find((item) => item.origin === "todo_due_at");
      expect(movedDefault).toBeDefined();
      const manuallyMoved = store.updatePlanningReminder(movedDefault!.id, dueAt + 90 * 60_000);
      expect(manuallyMoved?.origin).toBe("manual");
      store.updateTodo({
        id: movedTodo.id,
        dueAt: dueAt + 3 * 60 * 60 * 1_000,
        expectedUpdatedAt: movedTodo.updatedAt,
      });
      expect(
        store.getTodo(movedTodo.id)?.reminders.find((item) => item.id === movedDefault!.id)
          ?.triggerAt,
      ).toBe(dueAt + 90 * 60_000);

      const firstTodoUpdate = store.updateTodo({
        id: todo.id,
        title: "Todo 新版本",
        expectedUpdatedAt: todo.updatedAt,
      });
      expect(firstTodoUpdate?.title).toBe("Todo 新版本");
      expect(() =>
        store.updateTodo({
          id: todo.id,
          title: "Todo 旧版本",
          expectedUpdatedAt: todo.updatedAt,
        }),
      ).toThrow(PLANNING_CONFLICT_ERROR);

      const calendarEvent = store.createCalendarEvent({
        title: "稳定日程",
        startAt: now,
        endAt: now + 3_600_000,
        groupId: calendarGroup.id,
        tagIds: [tagged.id],
      });
      const firstEventUpdate = store.updateCalendarEvent({
        id: calendarEvent.id,
        title: "日程新版本",
        expectedUpdatedAt: calendarEvent.updatedAt,
      });
      expect(firstEventUpdate?.title).toBe("日程新版本");
      expect(() =>
        store.updateCalendarEvent({
          id: calendarEvent.id,
          title: "日程旧版本",
          expectedUpdatedAt: calendarEvent.updatedAt,
        }),
      ).toThrow(PLANNING_CONFLICT_ERROR);

      expect(store.deletePlanningGroup("todo", todoGroup.id)).toBe(true);
      expect(store.getTodo(todo.id)?.groupId).toBeUndefined();
      expect(store.getCalendarEvent(calendarEvent.id)?.groupId).toBe(calendarGroup.id);
      expect(store.deletePlanningGroup("calendar", calendarGroup.id)).toBe(true);
      expect(store.getCalendarEvent(calendarEvent.id)?.groupId).toBeUndefined();

      const linkedEvent = store.createCalendarEvent({
        title: "关联 Todo 的日程",
        startAt: now,
        todoId: todo.id,
      });
      expect(store.deleteTodo(todo.id)).toBe(true);
      expect(store.getCalendarEvent(linkedEvent.id)?.todoId).toBeUndefined();

      const externalTodoLinked = store.createCalendarEvent({
        title: "关联插件 Todo 的日程",
        startAt: now,
        todoId: "plugin-todo-123",
      });
      expect(externalTodoLinked.todoId).toBe("plugin-todo-123");

      const rawDb = new DatabaseSync(dbPath);
      const eventColumns = (
        rawDb.prepare("PRAGMA table_info(calendar_events)").all() as Array<{ name: string }>
      ).map((column) => column.name);
      expect(eventColumns).toContain("calendar_group_id");
      expect(eventColumns).not.toContain("group_id");
      expect(eventColumns).not.toContain("scratch_excerpt");
      expect(rawDb.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
      rawDb.close();
    } finally {
      store.close();
    }
  });

  it("claims due reminders once, re-notifies after snooze, and clears on acknowledge", () => {
    const store = createPlanningStore(":memory:");
    try {
      const base = 1_700_000_000_000;
      const event = store.createCalendarEvent({
        title: "版本评审",
        startAt: base + 600_000,
        reminders: [{ triggerAt: base }],
      });
      const dueEvents: string[] = [];
      const changedResources: string[][] = [];
      const scheduler = createPlanningReminderScheduler({
        store,
        onRemindersDue: (items) => {
          for (const item of items) dueEvents.push(item.targetTitle);
        },
        onChanged: (resources) => {
          changedResources.push([...resources]);
        },
      });

      const firstClaim = scheduler.checkNow(base + 1_000);
      expect(firstClaim).toHaveLength(1);
      expect(firstClaim[0]?.targetId).toBe(event.id);
      expect(dueEvents).toEqual(["版本评审"]);
      expect(changedResources).toEqual([["reminders"]]);

      expect(scheduler.checkNow(base + 2_000)).toHaveLength(0);
      expect(store.listActivePlanningReminders(base + 2_000)).toHaveLength(1);

      const reminderId = firstClaim[0]!.id;
      const snoozed = store.snoozePlanningReminder(reminderId, 15);
      expect(snoozed?.snoozedUntil).toBeGreaterThan(Date.now());
      expect(store.listActivePlanningReminders(snoozed!.snoozedUntil! - 1_000)).toHaveLength(0);
      expect(scheduler.checkNow(snoozed!.snoozedUntil! + 1_000)).toHaveLength(1);

      const acked = store.acknowledgePlanningReminder(reminderId);
      expect(acked?.status).toBe("acknowledged");
      expect(store.listActivePlanningReminders(snoozed!.snoozedUntil! + 5_000)).toHaveLength(0);
    } finally {
      store.close();
    }
  });

  it("manages EventKit sync profiles, outbox revision fencing, target switch cleanup, and conflict resolution", () => {
    const store = createPlanningStore(":memory:");
    try {
      const now = Date.now();
      const event = store.createCalendarEvent({
        title: "设计评审",
        startAt: now + 3_600_000,
        endAt: now + 7_200_000,
      });

      const profile = store.savePlanningSyncProfile({
        entity: "calendar",
        target: { id: "cal-a", title: "小瞳日程", sourceTitle: "iCloud" },
        enabled: true,
      });

      const dueFirst = store.listDuePlanningSyncOutbox();
      expect(dueFirst).toHaveLength(1);
      expect(dueFirst[0]?.promaEntityId).toBe(event.id);
      expect(dueFirst[0]?.revision).toBe(1);

      store.updateCalendarEvent({
        id: event.id,
        title: "设计评审 v2",
        expectedUpdatedAt: event.updatedAt,
      });
      store.completePlanningSyncOutbox(
        dueFirst[0]!,
        { calendarItemIdentifier: "ek-stale" },
        "stale-hash",
      );
      const dueAfterStale = store.listDuePlanningSyncOutbox();
      expect(dueAfterStale).toHaveLength(1);
      expect(dueAfterStale[0]?.revision).toBe(2);

      const latestEvent = store.getCalendarEvent(event.id)!;
      store.completePlanningSyncOutbox(
        dueAfterStale[0]!,
        { calendarItemIdentifier: "ek-1", calendarItemExternalIdentifier: "ext-1" },
        planningNativeCalendarHash(latestEvent),
      );
      expect(store.listDuePlanningSyncOutbox()).toHaveLength(0);

      store.updateCalendarEvent({
        id: event.id,
        title: "本地编辑",
        expectedUpdatedAt: latestEvent.updatedAt,
      });
      const remoteConflictItem: PlanningNativeExternalItem = {
        calendarItemIdentifier: "ek-1",
        calendarItemExternalIdentifier: "ext-1",
        title: "系统日历编辑",
        startAt: latestEvent.startAt,
        endAt: latestEvent.endAt,
        allDay: false,
        lastModifiedAt: Date.now() + 1_000,
      };
      store.applyManagedCalendarProfileItems(profile.id, [remoteConflictItem]);
      const conflicts = store.listPlanningNativeSyncConflicts();
      expect(conflicts).toHaveLength(1);
      expect(conflicts[0]?.kind).toBe("changed");
      expect(store.listDuePlanningSyncOutbox()).toHaveLength(0);

      expect(
        store.resolvePlanningNativeSyncConflict({
          id: conflicts[0]!.id,
          resolution: "keep_system",
        }),
      ).toBe(true);
      expect(store.listPlanningNativeSyncConflicts()).toHaveLength(0);
      expect(store.getCalendarEvent(event.id)?.title).toBe("系统日历编辑");

      store.savePlanningSyncProfile({
        entity: "calendar",
        target: { id: "cal-b", title: "工作日程", sourceTitle: "iCloud" },
        enabled: true,
      });
      const cleanup = store.listDuePlanningSyncCleanup();
      expect(cleanup).toHaveLength(1);
      expect(cleanup[0]?.targetId).toBe("cal-a");
      expect(cleanup[0]?.calendarItemIdentifier).toBe("ek-1");
      store.completePlanningSyncCleanup(cleanup[0]!);
      expect(store.listDuePlanningSyncCleanup()).toHaveLength(0);
    } finally {
      store.close();
    }
  });

  it("enforces read-only external connections, conflict handling, and safe disconnect", () => {
    const store = createPlanningStore(":memory:");
    try {
      const now = Date.now();
      const readOnlyTarget: PlanningNativeSyncTarget = {
        id: "cal-holidays",
        title: "中国节假日",
        sourceTitle: "Subscribed",
        sourceType: "subscribed",
        canWrite: false,
        isCloudBacked: true,
      };
      const writableTarget: PlanningNativeSyncTarget = {
        id: "cal-work",
        title: "工作日历",
        sourceTitle: "iCloud",
        sourceType: "caldav",
        canWrite: true,
        isCloudBacked: true,
      };

      const roConn = store.connectPlanningNativeConnection({
        entity: "calendar",
        target: readOnlyTarget,
      });
      store.applyPlanningNativeConnectionItems(roConn.id, [
        {
          calendarItemIdentifier: "ek-holiday-1",
          title: "元旦",
          startAt: now,
          endAt: now + 86_400_000,
          allDay: true,
          lastModifiedAt: now,
        },
      ]);
      const holiday = store.listCalendarEvents().find((item) => item.title === "元旦");
      expect(holiday?.nativeOrigin?.canWrite).toBe(false);
      expect(() => store.updateCalendarEvent({ id: holiday!.id, title: "修改节假日" })).toThrow(
        /只读/,
      );
      expect(() => store.deleteCalendarEvent(holiday!.id)).toThrow(/只读/);

      const rwConn = store.connectPlanningNativeConnection({
        entity: "calendar",
        target: writableTarget,
      });
      store.applyPlanningNativeConnectionItems(rwConn.id, [
        {
          calendarItemIdentifier: "ek-work-1",
          title: "周会",
          startAt: now + 3_600_000,
          endAt: now + 7_200_000,
          allDay: false,
          lastModifiedAt: now,
        },
      ]);
      const workEvent = store.listCalendarEvents().find((item) => item.title === "周会");
      expect(workEvent?.nativeOrigin?.canWrite).toBe(true);
      store.updateCalendarEvent({ id: workEvent!.id, title: "周会（本地调整）" });
      store.hideMissingPlanningNativeConnectionItems(rwConn.id, []);
      const conflicts = store.listPlanningNativeSyncConflicts();
      expect(conflicts).toHaveLength(1);
      expect(conflicts[0]?.kind).toBe("deleted");

      store.resolvePlanningNativeSyncConflict({
        id: conflicts[0]!.id,
        resolution: "keep_proma",
      });
      const outbox = store.listDuePlanningNativeOutbox();
      expect(outbox).toHaveLength(1);
      expect(outbox[0]?.recreatePending).toBe(true);

      expect(store.disconnectPlanningNativeConnection(rwConn.id)).toBe(true);
      expect(store.listCalendarEvents().some((item) => item.id === workEvent!.id)).toBe(false);
      expect(store.listDuePlanningNativeOutbox()).toHaveLength(0);
    } finally {
      store.close();
    }
  });

  it("reconciles managed and external calendars through PlanningSyncCoordinator", async () => {
    const store = createPlanningStore(":memory:");
    try {
      const now = Date.now();
      const upsertCalls: Array<Record<string, unknown>> = [];
      const remoteItems: PlanningNativeExternalItem[] = [
        {
          calendarItemIdentifier: "ek-ext-100",
          title: "团队同步",
          startAt: now + 3_600_000,
          endAt: now + 5_400_000,
          allDay: false,
          lastModifiedAt: now,
        },
      ];

      const transport: PlanningNativeEventKitTransport = {
        isSupported: () => true,
        openPrivacySettings: async () => true,
        command: async <T>(action: string, entity: "calendar" | "reminder", payload: Record<string, unknown> = {}) => {
          if (action === "authorizationStatus") {
            return { entity, status: "full-access" } as T;
          }
          if (action === "listItems") {
            if (payload.targetId === "cal-external") {
              return remoteItems as T;
            }
            return [] as T;
          }
          if (action === "upsert") {
            upsertCalls.push(payload);
            return {
              calendarItemIdentifier: "ek-created-1",
              calendarItemExternalIdentifier: "ext-created-1",
            } as T;
          }
          return {} as T;
        },
      };

      const nativeClient = createPlanningNativeSyncClient(transport);
      const changedBatches: string[][] = [];
      const coordinator = createPlanningSyncCoordinator({
        store,
        nativeClient,
        onChanged: (resources) => changedBatches.push([...resources]),
      });

      store.connectPlanningNativeConnection({
        entity: "calendar",
        target: {
          id: "cal-external",
          title: "外部日历",
          sourceTitle: "iCloud",
          sourceType: "caldav",
          canWrite: true,
          isCloudBacked: true,
        },
      });
      store.savePlanningSyncProfile({
        entity: "calendar",
        target: { id: "cal-managed", title: "小瞳日程", sourceTitle: "iCloud" },
        enabled: true,
      });
      store.createCalendarEvent({
        title: "本地新建日程",
        startAt: now + 7_200_000,
        endAt: now + 10_800_000,
      });

      await coordinator.runSync(true);

      expect(store.listCalendarEvents().some((item) => item.title === "团队同步")).toBe(true);
      expect(upsertCalls).toHaveLength(1);
      expect(upsertCalls[0]?.title).toBe("本地新建日程");
      expect(store.listDuePlanningSyncOutbox()).toHaveLength(0);
      expect(changedBatches.length).toBeGreaterThan(0);

      const spy = vi.fn();
      expect(spy).not.toHaveBeenCalled();
    } finally {
      store.close();
    }
  });

  it("deduplicates calendar__create by thread and operationKey across restarts, rejects payload mismatch, and cascade-cleans on delete", () => {
    const dbPath = createTempDbPath();
    const now = Date.now();
    let store = createPlanningStore(dbPath);
    try {
      expect(() =>
        store.createCalendarEventIdempotent(
          { title: "失败回滚日程", startAt: now, groupId: "missing-group" },
          { threadId: "thread-a", operationKey: "op-fail" },
        ),
      ).toThrow(/日程分组不存在/);

      const first = store.createCalendarEventIdempotent(
        { title: "幂等日程", startAt: now },
        { threadId: "thread-a", operationKey: "op-1" },
      );
      expect(first.replayed).toBe(false);

      const otherThread = store.createCalendarEventIdempotent(
        { title: "幂等日程", startAt: now },
        { threadId: "thread-b", operationKey: "op-1" },
      );
      expect(otherThread.replayed).toBe(false);
      expect(otherThread.event.id).not.toBe(first.event.id);
      store.close();

      store = createPlanningStore(dbPath);
      const replayed = store.createCalendarEventIdempotent(
        { startAt: now, title: "幂等日程" },
        { threadId: "thread-a", operationKey: "op-1" },
      );
      expect(replayed.replayed).toBe(true);
      expect(replayed.event.id).toBe(first.event.id);

      expect(() =>
        store.createCalendarEventIdempotent(
          { title: "不同内容", startAt: now },
          { threadId: "thread-a", operationKey: "op-1" },
        ),
      ).toThrow(PLANNING_OPERATION_CONFLICT_ERROR);

      expect(store.deleteCalendarEvent(first.event.id)).toBe(true);
      const rawDb = new DatabaseSync(dbPath, { readOnly: true });
      const keyCount = rawDb
        .prepare("SELECT COUNT(*) AS count FROM calendar_event_operation_keys WHERE thread_id = ? AND operation_key = ?")
        .get("thread-a", "op-1") as { count: number };
      rawDb.close();
      expect(keyCount.count).toBe(0);
    } finally {
      store.close();
    }
  });
});

describe("planningPermissionPolicy", () => {
  it("applies exact tiered deletion and unattended guard decisions", () => {
    expect(resolvePlanningDeletionPermission("calendar__list", "auto", "user")).toBe(
      "not-planning-deletion",
    );
    expect(resolvePlanningDeletionPermission("calendar__delete", "auto", "user")).toBe("allow");
    expect(resolvePlanningDeletionPermission("calendar__delete_group", "auto", "user")).toBe(
      "require-single-approval",
    );
    expect(resolvePlanningDeletionPermission("calendar__delete_tag", "smart", "user")).toBe(
      "require-single-approval",
    );
    expect(resolvePlanningDeletionPermission("calendar__delete_reminder", "auto", "user")).toBe(
      "require-single-approval",
    );
    expect(resolvePlanningDeletionPermission("calendar__delete", "plan", "user")).toBe(
      "defer-to-plan-mode",
    );
    expect(resolvePlanningDeletionPermission("calendar__delete", "auto", "automation")).toBe(
      "deny-unattended",
    );
    expect(resolvePlanningDeletionPermission("calendar__delete", "auto", "delegation")).toBe(
      "deny-unattended",
    );
    expect(() => assertPlanningDeleteAllowed("automation")).toThrow(/定时任务和协作子 Agent/);
    expect(() => assertExternalPlanningWriteAllowed("delegation", true)).toThrow(/已连接的系统项目/);
    expect(() => assertExternalPlanningWriteAllowed("user", true)).not.toThrow();
  });

  it("never deletes synced local calendar events when EventKit permission is revoked or unavailable", async () => {
    const store = createPlanningStore(":memory:");
    try {
      const now = Date.now();
      const profile = store.savePlanningSyncProfile({
        entity: "calendar",
        target: { id: "cal-a", title: "小瞳日程", sourceTitle: "iCloud" },
        enabled: true,
      });
      const event = store.createCalendarEvent({
        title: "受保护的本地日程",
        startAt: now,
        endAt: now + 3_600_000,
      });
      const outbox = store.listDuePlanningSyncOutbox();
      expect(outbox).toHaveLength(1);
      store.completePlanningSyncOutbox(outbox[0]!, {
        calendarItemIdentifier: "ek-keep-1",
        calendarItemExternalIdentifier: "ek-ext-keep-1",
      });

      const coordinator = createPlanningSyncCoordinator({
        store,
        nativeClient: {
          getStatus: async () => ({
            supported: true,
            calendar: { entity: "calendar", status: "denied" },
            reminder: { entity: "reminder", status: "denied" },
          }),
          requestAccess: async (entity) => ({ entity, status: "denied" }),
          openPrivacySettings: async () => false,
          listWritableTargets: async () => [],
          listTargets: async () => [],
          listItems: async () => [],
          listItemsByIdentifier: async () => [],
          upsert: async () => ({ calendarItemIdentifier: "x" }),
          remove: async () => {},
        },
      });

      await coordinator.runSync(true);
      expect(store.getCalendarEvent(event.id)?.title).toBe("受保护的本地日程");
      expect(store.listPlanningSyncProfiles().find((p) => p.id === profile.id)?.enabled).toBe(true);
    } finally {
      store.close();
    }
  });
});
