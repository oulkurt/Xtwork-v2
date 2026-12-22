import { readDesktopPrimaryBearerToken } from "../../environments/primary/desktopAuth";
import { formatXtworkError } from "../xtwork/xtworkErrorMessages";

export const planningChangedEvent = "xtwork:planning-changed";
export const planningRemindersDueEvent = "xtwork:planning-reminders-due";
export const calendarSelectEventName = "xtwork:calendar-select-event";
export const PLANNING_CONFLICT_ERROR = "日程已被其他窗口修改，请重新加载后再试";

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

export interface PlanningNativeOrigin {
  readonly connectionId: string;
  readonly targetTitle: string;
  readonly sourceTitle: string;
  readonly canWrite: boolean;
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

export interface ElectronDataSourceInfo {
  readonly sourceDir: string;
  readonly label: string;
  readonly planningDbPath?: string;
  readonly planningDbError?: string;
  readonly planningDbErrorCode?: string;
  readonly calendarEventCount: number;
  readonly calendarGroupCount: number;
  readonly tagCount: number;
  readonly calendarReminderCount: number;
  readonly vaultConfigPath?: string;
  readonly vaultRootPath?: string;
  readonly vaultDisplayName?: string;
  readonly vaultInboxPath?: string;
  readonly vaultAllowAgentWrites?: boolean;
  readonly vaultRootOutsideSourceDir?: boolean;
  readonly vaultRequiresManualSelection?: boolean;
}

export interface ElectronCalendarImportResult {
  readonly sourceDir: string;
  readonly groupsImported: number;
  readonly tagsImported: number;
  readonly eventsImported: number;
  readonly remindersImported: number;
  readonly skippedExisting: number;
}

export interface CalendarApiError extends Error {
  readonly status: number;
  readonly code?: string;
}

export function isCalendarConflictError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return (
    error.message.includes(PLANNING_CONFLICT_ERROR) ||
    ("status" in error && (error as CalendarApiError).status === 409) ||
    ("code" in error && (error as CalendarApiError).code === "conflict")
  );
}

export function dispatchPlanningChanged(resources: ReadonlyArray<string>): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent(planningChangedEvent, { detail: { resources } }));
}

export function dispatchPlanningRemindersDue(
  reminders: ReadonlyArray<ActivePlanningReminder>,
): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent(planningRemindersDueEvent, { detail: { reminders } }));
}

let pendingCalendarSelectEventId: string | null = null;

export function dispatchCalendarSelectEvent(eventId: string): void {
  pendingCalendarSelectEventId = eventId;
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent(calendarSelectEventName, { detail: { eventId } }));
}

export function consumePendingCalendarSelectEvent(): string | null {
  const id = pendingCalendarSelectEventId;
  pendingCalendarSelectEventId = null;
  return id;
}

async function requestCalendarJson<T>(
  url: string,
  options?: { readonly method?: string; readonly body?: unknown; readonly signal?: AbortSignal },
): Promise<T> {
  const token = await readDesktopPrimaryBearerToken();
  if (!token) {
    throw Object.assign(new Error("请先连接本机服务"), { status: 401 });
  }
  const headers = new Headers({ Authorization: `Bearer ${token}` });
  if (options?.body !== undefined) {
    headers.set("Content-Type", "application/json");
  }
  let response: Response;
  try {
    response = await fetch(url, {
      headers,
      ...(options?.method ? { method: options.method } : {}),
      ...(options?.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
      ...(options?.signal ? { signal: options.signal } : {}),
    });
  } catch (error) {
    throw new Error(formatXtworkError(error, { fallback: "连接本机服务失败，请稍后重试。" }));
  }
  let payload: unknown = null;
  try {
    payload = await response.json();
  } catch {}
  if (!response.ok) {
    const rec =
      typeof payload === "object" && payload !== null ? (payload as Record<string, unknown>) : {};
    const rawMessage =
      typeof rec.error === "string" && rec.error.trim().length > 0
        ? rec.error.trim()
        : `HTTP ${response.status}`;
    const message = formatXtworkError(rawMessage, {
      fallback: formatXtworkError(`HTTP ${response.status}`),
    });
    throw Object.assign(new Error(message), {
      status: response.status,
      code: typeof rec.code === "string" ? rec.code : undefined,
    });
  }
  return payload as T;
}

export async function listCalendarEvents(query?: {
  readonly from?: number;
  readonly to?: number;
  readonly limit?: number;
}): Promise<CalendarEvent[]> {
  const params = new URLSearchParams();
  if (query?.from !== undefined) params.set("from", String(query.from));
  if (query?.to !== undefined) params.set("to", String(query.to));
  if (query?.limit !== undefined) params.set("limit", String(query.limit));
  const qs = params.toString();
  const data = await requestCalendarJson<{ readonly events: CalendarEvent[] }>(
    `/api/xtwork/calendar/events${qs ? `?${qs}` : ""}`,
  );
  return data.events ?? [];
}

export async function createCalendarEvent(input: {
  readonly title: string;
  readonly notes?: string;
  readonly startAt: number;
  readonly endAt?: number;
  readonly allDay?: boolean;
  readonly groupId?: string;
  readonly tagIds?: ReadonlyArray<string>;
  readonly reminders?: ReadonlyArray<{ readonly triggerAt: number }>;
  readonly workspaceId?: string;
  readonly todoId?: string;
}): Promise<CalendarEvent> {
  const data = await requestCalendarJson<{ readonly event: CalendarEvent }>(
    "/api/xtwork/calendar/events",
    { method: "POST", body: input },
  );
  return data.event;
}

export async function updateCalendarEvent(input: {
  readonly id: string;
  readonly title?: string;
  readonly notes?: string;
  readonly startAt?: number;
  readonly endAt?: number | null;
  readonly allDay?: boolean;
  readonly groupId?: string | null;
  readonly tagIds?: ReadonlyArray<string>;
  readonly todoId?: string | null;
  readonly expectedUpdatedAt?: number;
}): Promise<CalendarEvent> {
  const { id, ...body } = input;
  const data = await requestCalendarJson<{ readonly event: CalendarEvent }>(
    `/api/xtwork/calendar/events/${encodeURIComponent(id)}`,
    { method: "PATCH", body },
  );
  return data.event;
}

export async function deleteCalendarEvent(id: string): Promise<boolean> {
  const data = await requestCalendarJson<{ readonly deleted: boolean }>(
    `/api/xtwork/calendar/events/${encodeURIComponent(id)}`,
    { method: "DELETE" },
  );
  return data.deleted;
}

export async function listCalendarGroups(): Promise<PlanningGroup[]> {
  const data = await requestCalendarJson<{ readonly groups: PlanningGroup[] }>(
    "/api/xtwork/calendar/groups?scope=calendar",
  );
  return data.groups ?? [];
}

export async function createCalendarGroup(input: {
  readonly name: string;
  readonly color?: string;
}): Promise<PlanningGroup> {
  const data = await requestCalendarJson<{ readonly group: PlanningGroup }>(
    "/api/xtwork/calendar/groups",
    { method: "POST", body: { scope: "calendar", ...input } },
  );
  return data.group;
}

export async function updateCalendarGroup(input: {
  readonly id: string;
  readonly name?: string;
  readonly color?: string | null;
}): Promise<PlanningGroup> {
  const { id, ...body } = input;
  const data = await requestCalendarJson<{ readonly group: PlanningGroup }>(
    `/api/xtwork/calendar/groups/${encodeURIComponent(id)}`,
    { method: "PATCH", body: { scope: "calendar", ...body } },
  );
  return data.group;
}

export async function deleteCalendarGroup(id: string): Promise<boolean> {
  const data = await requestCalendarJson<{ readonly deleted: boolean }>(
    `/api/xtwork/calendar/groups/${encodeURIComponent(id)}?scope=calendar`,
    { method: "DELETE" },
  );
  return data.deleted;
}

export async function listPlanningTags(): Promise<PlanningTag[]> {
  const data = await requestCalendarJson<{ readonly tags: PlanningTag[] }>(
    "/api/xtwork/calendar/tags",
  );
  return data.tags ?? [];
}

export async function createPlanningTag(input: {
  readonly name: string;
  readonly color?: string;
}): Promise<PlanningTag> {
  const data = await requestCalendarJson<{ readonly tag: PlanningTag }>(
    "/api/xtwork/calendar/tags",
    { method: "POST", body: input },
  );
  return data.tag;
}

export async function updatePlanningTag(input: {
  readonly id: string;
  readonly name?: string;
  readonly color?: string | null;
}): Promise<PlanningTag> {
  const { id, ...body } = input;
  const data = await requestCalendarJson<{ readonly tag: PlanningTag }>(
    `/api/xtwork/calendar/tags/${encodeURIComponent(id)}`,
    { method: "PATCH", body },
  );
  return data.tag;
}

export async function deletePlanningTag(id: string): Promise<boolean> {
  const data = await requestCalendarJson<{ readonly deleted: boolean }>(
    `/api/xtwork/calendar/tags/${encodeURIComponent(id)}`,
    { method: "DELETE" },
  );
  return data.deleted;
}

export async function listActivePlanningReminders(): Promise<ActivePlanningReminder[]> {
  const data = await requestCalendarJson<{ readonly reminders: ActivePlanningReminder[] }>(
    "/api/xtwork/calendar/reminders/active",
  );
  return data.reminders ?? [];
}

export async function createPlanningReminder(input: {
  readonly targetType?: PlanningReminderTargetType;
  readonly targetId: string;
  readonly triggerAt: number;
}): Promise<PlanningReminder> {
  const data = await requestCalendarJson<{ readonly reminder: PlanningReminder }>(
    "/api/xtwork/calendar/reminders",
    { method: "POST", body: { targetType: input.targetType ?? "calendar_event", ...input } },
  );
  return data.reminder;
}

export async function updatePlanningReminder(
  id: string,
  triggerAt: number,
): Promise<PlanningReminder> {
  const data = await requestCalendarJson<{ readonly reminder: PlanningReminder }>(
    `/api/xtwork/calendar/reminders/${encodeURIComponent(id)}`,
    { method: "PATCH", body: { triggerAt } },
  );
  return data.reminder;
}

export async function acknowledgePlanningReminder(id: string): Promise<PlanningReminder> {
  const data = await requestCalendarJson<{ readonly reminder: PlanningReminder }>(
    `/api/xtwork/calendar/reminders/${encodeURIComponent(id)}/acknowledge`,
    { method: "POST", body: {} },
  );
  return data.reminder;
}

export async function snoozePlanningReminder(
  id: string,
  minutes: number,
): Promise<PlanningReminder> {
  const data = await requestCalendarJson<{ readonly reminder: PlanningReminder }>(
    `/api/xtwork/calendar/reminders/${encodeURIComponent(id)}/snooze`,
    { method: "POST", body: { minutes } },
  );
  return data.reminder;
}

export async function deletePlanningReminder(id: string): Promise<boolean> {
  const data = await requestCalendarJson<{ readonly deleted: boolean }>(
    `/api/xtwork/calendar/reminders/${encodeURIComponent(id)}`,
    { method: "DELETE" },
  );
  return data.deleted;
}

export async function getPlanningNativeSyncStatus(): Promise<PlanningNativeSyncStatus> {
  return await requestCalendarJson<PlanningNativeSyncStatus>("/api/xtwork/calendar/native/status");
}

export async function requestPlanningNativeSyncAccess(
  entity: PlanningNativeSyncEntity,
): Promise<PlanningNativeSyncPermissionResult> {
  return await requestCalendarJson<PlanningNativeSyncPermissionResult>(
    "/api/xtwork/calendar/native/request-access",
    { method: "POST", body: { entity } },
  );
}

export async function openPlanningNativeSyncPrivacySettings(
  entity: PlanningNativeSyncEntity,
): Promise<boolean> {
  const data = await requestCalendarJson<{ readonly opened: boolean }>(
    "/api/xtwork/calendar/native/open-privacy-settings",
    { method: "POST", body: { entity } },
  );
  return data.opened === true;
}

export async function listPlanningNativeSyncTargets(
  entity: PlanningNativeSyncEntity,
  writableOnly = true,
): Promise<PlanningNativeSyncTarget[]> {
  const data = await requestCalendarJson<{ readonly targets: PlanningNativeSyncTarget[] }>(
    `/api/xtwork/calendar/native/targets?entity=${encodeURIComponent(entity)}&writableOnly=${writableOnly ? "true" : "false"}`,
  );
  return data.targets ?? [];
}

export async function listPlanningSyncProfiles(): Promise<PlanningSyncProfile[]> {
  const data = await requestCalendarJson<{ readonly profiles: PlanningSyncProfile[] }>(
    "/api/xtwork/calendar/native/profiles",
  );
  return data.profiles ?? [];
}

export async function savePlanningSyncProfile(input: {
  readonly entity: PlanningNativeSyncEntity;
  readonly target: Pick<PlanningNativeSyncTarget, "id" | "title" | "sourceTitle">;
  readonly enabled?: boolean;
}): Promise<PlanningSyncProfile> {
  const data = await requestCalendarJson<{ readonly profile: PlanningSyncProfile }>(
    "/api/xtwork/calendar/native/profiles",
    { method: "POST", body: input },
  );
  return data.profile;
}

export async function listPlanningNativeConnections(
  entity?: PlanningNativeSyncEntity,
): Promise<PlanningNativeConnection[]> {
  const qs = entity ? `?entity=${encodeURIComponent(entity)}` : "";
  const data = await requestCalendarJson<{ readonly connections: PlanningNativeConnection[] }>(
    `/api/xtwork/calendar/native/connections${qs}`,
  );
  return data.connections ?? [];
}

export async function connectPlanningNativeConnection(input: {
  readonly entity: PlanningNativeSyncEntity;
  readonly target: PlanningNativeSyncTarget;
}): Promise<PlanningNativeConnection> {
  const data = await requestCalendarJson<{ readonly connection: PlanningNativeConnection }>(
    "/api/xtwork/calendar/native/connections",
    { method: "POST", body: input },
  );
  return data.connection;
}

export async function disconnectPlanningNativeConnection(id: string): Promise<boolean> {
  const data = await requestCalendarJson<{ readonly disconnected: boolean }>(
    `/api/xtwork/calendar/native/connections/${encodeURIComponent(id)}`,
    { method: "DELETE" },
  );
  return data.disconnected;
}

export async function listPlanningNativeSyncConflicts(): Promise<PlanningNativeSyncConflict[]> {
  const data = await requestCalendarJson<{ readonly conflicts: PlanningNativeSyncConflict[] }>(
    "/api/xtwork/calendar/native/conflicts",
  );
  return data.conflicts ?? [];
}

export async function resolvePlanningNativeSyncConflict(input: {
  readonly id: string;
  readonly resolution: "keep_proma" | "keep_system";
}): Promise<boolean> {
  const data = await requestCalendarJson<{ readonly resolved: boolean }>(
    `/api/xtwork/calendar/native/conflicts/${encodeURIComponent(input.id)}/resolve`,
    { method: "POST", body: { resolution: input.resolution } },
  );
  return data.resolved;
}

export async function triggerPlanningNativeSync(): Promise<void> {
  await requestCalendarJson<{ readonly ok: boolean }>("/api/xtwork/calendar/native/sync", {
    method: "POST",
    body: {},
  });
}

export async function listElectronImportSources(
  customDir?: string,
): Promise<ElectronDataSourceInfo[]> {
  const qs = customDir ? `?sourceDir=${encodeURIComponent(customDir)}` : "";
  const data = await requestCalendarJson<{ readonly sources: ElectronDataSourceInfo[] }>(
    `/api/xtwork/calendar/import-electron/sources${qs}`,
  );
  return data.sources ?? [];
}

export async function importElectronCalendarData(
  sourceDir: string,
): Promise<ElectronCalendarImportResult> {
  return await requestCalendarJson<ElectronCalendarImportResult>(
    "/api/xtwork/calendar/import-electron",
    { method: "POST", body: { sourceDir } },
  );
}
