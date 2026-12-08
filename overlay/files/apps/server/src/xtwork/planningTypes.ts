export type TodoStatus = "open" | "completed";
export type TodoPriority = "low" | "medium" | "high";
export type PlanningGroupScope = "todo" | "calendar";
export type PlanningReminderTargetType = "todo" | "calendar_event";
export type PlanningReminderStatus = "pending" | "acknowledged" | "completed";
export type PlanningReminderOrigin = "manual" | "todo_due_at";
export type PlanningNativeSyncEntity = "calendar" | "reminder";
export type PlanningNativeSyncPermission =
  | "full-access"
  | "write-only"
  | "denied"
  | "restricted"
  | "not-determined"
  | "unsupported"
  | "unavailable";

export const PLANNING_CONFLICT_ERROR = "日程已被其他窗口修改，请重新加载后再试";

export type PlanningChangeResource =
  | "todos"
  | "calendar_events"
  | "todo_groups"
  | "calendar_groups"
  | "tags"
  | "reminders";

export interface PlanningChange {
  readonly resources: ReadonlyArray<PlanningChangeResource>;
}

export interface PlanningNativeSyncTarget {
  readonly id: string;
  readonly title: string;
  readonly sourceTitle: string;
  readonly sourceType:
    | "caldav"
    | "exchange"
    | "local"
    | "birthdays"
    | "mobileme"
    | "subscribed"
    | "unknown";
  readonly canWrite: boolean;
  readonly isCloudBacked: boolean;
}

export interface PlanningNativeSyncPermissionResult {
  readonly entity: PlanningNativeSyncEntity;
  readonly status: PlanningNativeSyncPermission;
  readonly granted?: boolean;
  readonly error?: string;
}

export interface PlanningNativeSyncStatus {
  readonly supported: boolean;
  readonly calendar: PlanningNativeSyncPermissionResult;
  readonly reminder: PlanningNativeSyncPermissionResult;
}

export type PlanningNativeConnectionRole = "managed" | "linked";

export interface PlanningSyncProfile {
  readonly id: string;
  readonly entity: PlanningNativeSyncEntity;
  readonly targetId: string;
  readonly targetTitle: string;
  readonly sourceTitle: string;
  readonly enabled: boolean;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface SavePlanningSyncProfileInput {
  readonly entity: PlanningNativeSyncEntity;
  readonly target: Pick<PlanningNativeSyncTarget, "id" | "title" | "sourceTitle">;
  readonly enabled?: boolean;
}

export interface PlanningNativeConnection {
  readonly id: string;
  readonly entity: PlanningNativeSyncEntity;
  readonly targetId: string;
  readonly targetTitle: string;
  readonly sourceTitle: string;
  readonly sourceType: PlanningNativeSyncTarget["sourceType"];
  readonly canWrite: boolean;
  readonly connectedAt: number;
  readonly updatedAt: number;
}

export interface ConnectPlanningNativeConnectionInput {
  readonly entity: PlanningNativeSyncEntity;
  readonly target: PlanningNativeSyncTarget;
}

export interface PlanningNativeOrigin {
  readonly connectionId: string;
  readonly targetTitle: string;
  readonly sourceTitle: string;
  readonly canWrite: boolean;
}

export interface PlanningNativeSyncConflict {
  readonly id: string;
  readonly connectionId?: string;
  readonly profileId?: string;
  readonly entity: PlanningNativeSyncEntity;
  readonly promaEntityId: string;
  readonly title: string;
  readonly kind: "changed" | "deleted";
  readonly detectedAt: number;
}

export interface ResolvePlanningNativeSyncConflictInput {
  readonly id: string;
  readonly resolution: "keep_proma" | "keep_system";
}

export interface PlanningGroup {
  readonly id: string;
  readonly scope: PlanningGroupScope;
  readonly name: string;
  readonly color?: string;
  readonly sortOrder: number;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface PlanningTag {
  readonly id: string;
  readonly name: string;
  readonly color?: string;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface TodoSessionLink {
  readonly sessionId: string;
  readonly firstTouchedAt: number;
  readonly lastTouchedAt: number;
}

export interface PlanningReminder {
  readonly id: string;
  readonly targetType: PlanningReminderTargetType;
  readonly targetId: string;
  readonly triggerAt: number;
  readonly snoozedUntil?: number;
  readonly status: PlanningReminderStatus;
  readonly origin: PlanningReminderOrigin;
  readonly acknowledgedAt?: number;
  readonly lastNotifiedAt?: number;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface ActivePlanningReminder extends PlanningReminder {
  readonly targetTitle: string;
  readonly group?: PlanningGroup;
  readonly tags: ReadonlyArray<PlanningTag>;
}

export interface Todo {
  readonly id: string;
  readonly title: string;
  readonly notes?: string;
  readonly status: TodoStatus;
  readonly priority: TodoPriority;
  readonly dueAt?: number;
  readonly groupId?: string;
  readonly group?: PlanningGroup;
  readonly tags: ReadonlyArray<PlanningTag>;
  readonly reminders: ReadonlyArray<PlanningReminder>;
  readonly sessionLinks: ReadonlyArray<TodoSessionLink>;
  readonly workspaceId?: string;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly completedAt?: number;
  readonly nativeOrigin?: PlanningNativeOrigin;
}

export interface CalendarEvent {
  readonly id: string;
  readonly title: string;
  readonly notes?: string;
  readonly startAt: number;
  readonly endAt?: number;
  readonly allDay: boolean;
  readonly groupId?: string;
  readonly group?: PlanningGroup;
  readonly tags: ReadonlyArray<PlanningTag>;
  readonly reminders: ReadonlyArray<PlanningReminder>;
  readonly workspaceId?: string;
  readonly todoId?: string;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly nativeOrigin?: PlanningNativeOrigin;
}

export interface TodoListQuery {
  readonly status?: TodoStatus;
  readonly dueBefore?: number;
  readonly limit?: number;
}

export interface CalendarEventListQuery {
  readonly from?: number;
  readonly to?: number;
  readonly limit?: number;
}

export interface CreatePlanningReminderInput {
  readonly triggerAt: number;
}

export interface CreateTodoInput {
  readonly title: string;
  readonly notes?: string;
  readonly priority?: TodoPriority;
  readonly dueAt?: number;
  readonly groupId?: string;
  readonly tagIds?: ReadonlyArray<string>;
  readonly reminders?: ReadonlyArray<CreatePlanningReminderInput>;
  readonly sessionId?: string;
  readonly workspaceId?: string;
}

export interface UpdateTodoInput {
  readonly id: string;
  readonly title?: string;
  readonly notes?: string;
  readonly priority?: TodoPriority;
  readonly dueAt?: number | null;
  readonly groupId?: string | null;
  readonly tagIds?: ReadonlyArray<string>;
  readonly workspaceId?: string | null;
  readonly expectedUpdatedAt?: number;
  readonly status?: TodoStatus;
}

export interface CreateCalendarEventInput {
  readonly title: string;
  readonly notes?: string;
  readonly startAt: number;
  readonly endAt?: number;
  readonly allDay?: boolean;
  readonly groupId?: string;
  readonly tagIds?: ReadonlyArray<string>;
  readonly reminders?: ReadonlyArray<CreatePlanningReminderInput>;
  readonly workspaceId?: string;
  readonly todoId?: string;
}

export interface UpdateCalendarEventInput {
  readonly id: string;
  readonly title?: string;
  readonly notes?: string;
  readonly startAt?: number;
  readonly endAt?: number | null;
  readonly allDay?: boolean;
  readonly groupId?: string | null;
  readonly tagIds?: ReadonlyArray<string>;
  readonly workspaceId?: string | null;
  readonly todoId?: string | null;
  readonly expectedUpdatedAt?: number;
}

export interface CreatePlanningGroupInput {
  readonly scope: PlanningGroupScope;
  readonly name: string;
  readonly color?: string;
  readonly sortOrder?: number;
}

export interface UpdatePlanningGroupInput {
  readonly id: string;
  readonly scope: PlanningGroupScope;
  readonly name?: string;
  readonly color?: string | null;
  readonly sortOrder?: number;
}

export interface CreatePlanningTagInput {
  readonly name: string;
  readonly color?: string;
}

export interface UpdatePlanningTagInput {
  readonly id: string;
  readonly name?: string;
  readonly color?: string | null;
}

export interface CreatePlanningReminderRequest extends CreatePlanningReminderInput {
  readonly targetType: PlanningReminderTargetType;
  readonly targetId: string;
}

export interface SnoozePlanningReminderInput {
  readonly id: string;
  readonly minutes: number;
}

export interface PlanningSyncOutboxItem {
  readonly id: string;
  readonly profile: PlanningSyncProfile;
  readonly operation: "upsert" | "delete";
  readonly promaEntityId: string;
  readonly attempts: number;
  readonly revision: number;
  readonly calendarItemIdentifier?: string;
  readonly nativeStartAt?: number;
}

export interface PlanningNativeExternalItem {
  readonly calendarItemIdentifier: string;
  readonly calendarItemExternalIdentifier?: string;
  readonly promaIdentity?: string;
  readonly title: string;
  readonly notes?: string;
  readonly startAt?: number;
  readonly endAt?: number;
  readonly allDay?: boolean;
  readonly dueAt?: number;
  readonly priority?: TodoPriority;
  readonly completed?: boolean;
  readonly completedAt?: number;
  readonly dueDateOnly?: boolean;
  readonly isRecurring?: boolean;
  readonly lastModifiedAt: number;
}

export interface PlanningNativeSyncItem {
  readonly targetId: string;
  readonly identity: string;
  readonly calendarItemIdentifier?: string;
  readonly allowRecreate?: boolean;
  readonly title: string;
  readonly notes?: string;
  readonly startAt?: number;
  readonly endAt?: number;
  readonly allDay?: boolean;
  readonly dueAt?: number;
  readonly dueDateOnly?: boolean;
  readonly priority?: TodoPriority;
  readonly completed?: boolean;
  readonly completedAt?: number;
}

export interface PlanningNativeSyncIdentifiers {
  readonly calendarItemIdentifier?: string;
  readonly calendarItemExternalIdentifier?: string;
}

export interface PlanningNativeOutboxItem {
  readonly id: string;
  readonly connection: PlanningNativeConnection;
  readonly operation: "upsert" | "hide";
  readonly promaEntityId: string;
  readonly calendarItemIdentifier: string;
  readonly dueDateOnly?: boolean;
  readonly recreatePending?: boolean;
  readonly attempts: number;
  readonly revision: number;
}

export interface PlanningSyncCleanupItem {
  readonly id: string;
  readonly entity: PlanningNativeSyncEntity;
  readonly targetId: string;
  readonly promaEntityId: string;
  readonly calendarItemIdentifier?: string;
  readonly nativeStartAt?: number;
  readonly attempts: number;
}

export interface PlanningAgentOperation {
  readonly sessionId: string;
  readonly target: "todo" | "calendar_event";
  readonly action: "created" | "updated" | "deleted";
  readonly title: string;
}
