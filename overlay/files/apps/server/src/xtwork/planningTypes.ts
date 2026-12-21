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
  readonly granted?: boolean | undefined;
  readonly error?: string | undefined;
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
  readonly enabled?: boolean | undefined;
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
  readonly connectionId?: string | undefined;
  readonly profileId?: string | undefined;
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
  readonly color?: string | undefined;
  readonly sortOrder: number;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface PlanningTag {
  readonly id: string;
  readonly name: string;
  readonly color?: string | undefined;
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
  readonly snoozedUntil?: number | undefined;
  readonly status: PlanningReminderStatus;
  readonly origin: PlanningReminderOrigin;
  readonly acknowledgedAt?: number | undefined;
  readonly lastNotifiedAt?: number | undefined;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface ActivePlanningReminder extends PlanningReminder {
  readonly targetTitle: string;
  readonly group?: PlanningGroup | undefined;
  readonly tags: ReadonlyArray<PlanningTag>;
}

export interface Todo {
  readonly id: string;
  readonly title: string;
  readonly notes?: string | undefined;
  readonly status: TodoStatus;
  readonly priority: TodoPriority;
  readonly dueAt?: number | undefined;
  readonly groupId?: string | undefined;
  readonly group?: PlanningGroup | undefined;
  readonly tags: ReadonlyArray<PlanningTag>;
  readonly reminders: ReadonlyArray<PlanningReminder>;
  readonly sessionLinks: ReadonlyArray<TodoSessionLink>;
  readonly workspaceId?: string | undefined;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly completedAt?: number | undefined;
  readonly nativeOrigin?: PlanningNativeOrigin | undefined;
}

export interface CalendarEvent {
  readonly id: string;
  readonly title: string;
  readonly notes?: string | undefined;
  readonly startAt: number;
  readonly endAt?: number | undefined;
  readonly allDay: boolean;
  readonly groupId?: string | undefined;
  readonly group?: PlanningGroup | undefined;
  readonly tags: ReadonlyArray<PlanningTag>;
  readonly reminders: ReadonlyArray<PlanningReminder>;
  readonly workspaceId?: string | undefined;
  readonly todoId?: string | undefined;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly nativeOrigin?: PlanningNativeOrigin | undefined;
}

export interface TodoListQuery {
  readonly status?: TodoStatus | undefined;
  readonly dueBefore?: number | undefined;
  readonly limit?: number | undefined;
}

export interface CalendarEventListQuery {
  readonly from?: number | undefined;
  readonly to?: number | undefined;
  readonly limit?: number | undefined;
}

export interface CreatePlanningReminderInput {
  readonly triggerAt: number;
}

export interface CreateTodoInput {
  readonly title: string;
  readonly notes?: string | undefined;
  readonly priority?: TodoPriority | undefined;
  readonly dueAt?: number | undefined;
  readonly groupId?: string | undefined;
  readonly tagIds?: ReadonlyArray<string> | undefined;
  readonly reminders?: ReadonlyArray<CreatePlanningReminderInput> | undefined;
  readonly sessionId?: string | undefined;
  readonly workspaceId?: string | undefined;
}

export interface UpdateTodoInput {
  readonly id: string;
  readonly title?: string | undefined;
  readonly notes?: string | undefined;
  readonly priority?: TodoPriority | undefined;
  readonly dueAt?: number | null | undefined;
  readonly groupId?: string | null | undefined;
  readonly tagIds?: ReadonlyArray<string> | undefined;
  readonly workspaceId?: string | null | undefined;
  readonly expectedUpdatedAt?: number | undefined;
  readonly status?: TodoStatus | undefined;
}

export interface CreateCalendarEventInput {
  readonly title: string;
  readonly notes?: string | undefined;
  readonly startAt: number;
  readonly endAt?: number | undefined;
  readonly allDay?: boolean | undefined;
  readonly groupId?: string | undefined;
  readonly tagIds?: ReadonlyArray<string> | undefined;
  readonly reminders?: ReadonlyArray<CreatePlanningReminderInput> | undefined;
  readonly workspaceId?: string | undefined;
  readonly todoId?: string | undefined;
}

export interface UpdateCalendarEventInput {
  readonly id: string;
  readonly title?: string | undefined;
  readonly notes?: string | undefined;
  readonly startAt?: number | undefined;
  readonly endAt?: number | null | undefined;
  readonly allDay?: boolean | undefined;
  readonly groupId?: string | null | undefined;
  readonly tagIds?: ReadonlyArray<string> | undefined;
  readonly workspaceId?: string | null | undefined;
  readonly todoId?: string | null | undefined;
  readonly expectedUpdatedAt?: number | undefined;
}

export interface CreatePlanningGroupInput {
  readonly scope: PlanningGroupScope;
  readonly name: string;
  readonly color?: string | undefined;
  readonly sortOrder?: number | undefined;
}

export interface UpdatePlanningGroupInput {
  readonly id: string;
  readonly scope: PlanningGroupScope;
  readonly name?: string | undefined;
  readonly color?: string | null | undefined;
  readonly sortOrder?: number | undefined;
}

export interface CreatePlanningTagInput {
  readonly name: string;
  readonly color?: string | undefined;
}

export interface UpdatePlanningTagInput {
  readonly id: string;
  readonly name?: string | undefined;
  readonly color?: string | null | undefined;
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
  readonly calendarItemIdentifier?: string | undefined;
  readonly nativeStartAt?: number | undefined;
}

export interface PlanningNativeExternalItem {
  readonly calendarItemIdentifier: string;
  readonly calendarItemExternalIdentifier?: string | undefined;
  readonly promaIdentity?: string | undefined;
  readonly title: string;
  readonly notes?: string | undefined;
  readonly startAt?: number | undefined;
  readonly endAt?: number | undefined;
  readonly allDay?: boolean | undefined;
  readonly dueAt?: number | undefined;
  readonly priority?: TodoPriority | undefined;
  readonly completed?: boolean | undefined;
  readonly completedAt?: number | undefined;
  readonly dueDateOnly?: boolean | undefined;
  readonly isRecurring?: boolean | undefined;
  readonly lastModifiedAt: number;
}

export interface PlanningNativeSyncItem {
  readonly targetId: string;
  readonly identity: string;
  readonly calendarItemIdentifier?: string | undefined;
  readonly allowRecreate?: boolean | undefined;
  readonly title: string;
  readonly notes?: string | undefined;
  readonly startAt?: number | undefined;
  readonly endAt?: number | undefined;
  readonly allDay?: boolean | undefined;
  readonly dueAt?: number | undefined;
  readonly dueDateOnly?: boolean | undefined;
  readonly priority?: TodoPriority | undefined;
  readonly completed?: boolean | undefined;
  readonly completedAt?: number | undefined;
}

export interface PlanningNativeSyncIdentifiers {
  readonly calendarItemIdentifier?: string | undefined;
  readonly calendarItemExternalIdentifier?: string | undefined;
}

export interface PlanningNativeOutboxItem {
  readonly id: string;
  readonly connection: PlanningNativeConnection;
  readonly operation: "upsert" | "hide";
  readonly promaEntityId: string;
  readonly calendarItemIdentifier: string;
  readonly dueDateOnly?: boolean | undefined;
  readonly recreatePending?: boolean | undefined;
  readonly attempts: number;
  readonly revision: number;
}

export interface PlanningSyncCleanupItem {
  readonly id: string;
  readonly entity: PlanningNativeSyncEntity;
  readonly targetId: string;
  readonly promaEntityId: string;
  readonly calendarItemIdentifier?: string | undefined;
  readonly nativeStartAt?: number | undefined;
  readonly attempts: number;
}

export interface PlanningAgentOperation {
  readonly sessionId: string;
  readonly target: "todo" | "calendar_event";
  readonly action: "created" | "updated" | "deleted";
  readonly title: string;
}
