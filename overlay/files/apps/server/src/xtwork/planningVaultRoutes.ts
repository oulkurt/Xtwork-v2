// @effect-diagnostics nodeBuiltinImport:off
import { readFileSync, statSync } from "node:fs";
import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts";
import * as ByteSize from "effect/ByteSize";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { Headers, HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import { EnvironmentAuth, parseBearerToken } from "../auth/EnvironmentAuth.ts";
import { isRecord } from "../mcp/XtworkPluginHost.ts";
import { requestUrl } from "../requestUrl.ts";
import {
  detectElectronSources,
  importElectronCalendar,
  importElectronVault,
  isPlanningDbReadError,
} from "./electronImporter.ts";
import {
  PLANNING_CONFLICT_ERROR,
  type PlanningNativeSyncEntity,
  type PlanningNativeSyncTarget,
} from "./planningTypes.ts";
import type { PlanningVaultRuntime } from "./planningVaultRuntime.ts";
import { imageMimeTypeForPath } from "./vaultFileKind.ts";
import type { VaultFocus } from "./vaultTypes.ts";

const decodeJson = Schema.decodeUnknownEffect(Schema.Json);
const decodeJsonText = Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown));
const MAX_STREAM_MEDIA_BYTES = 25 * 1024 * 1024;

const jsonResponse = (payload: unknown, status = 200) =>
  HttpServerResponse.jsonUnsafe(payload, { status, headers: { "cache-control": "no-store" } });

const errorResponse = (message: string, status: number, extra?: Record<string, unknown>) =>
  jsonResponse({ error: message, ...(extra ?? {}) }, status);

const authorize = Effect.fn("XtworkPlanningVault.authorize")(function* (writing: boolean) {
  const request = yield* HttpServerRequest.HttpServerRequest;
  if (parseBearerToken(request) === null) {
    return { ok: false as const, response: errorResponse("请先登录后访问日程与笔记。", 401) };
  }
  const auth = yield* EnvironmentAuth;
  const bearerRequest = request.modify({ headers: Headers.remove(request.headers, "cookie") });
  const session = yield* auth.authenticateHttpRequest(bearerRequest).pipe(Effect.option);
  if (Option.isNone(session)) {
    return { ok: false as const, response: errorResponse("请先登录后访问日程与笔记。", 401) };
  }
  if (
    !session.value.scopes.includes(
      writing ? AuthOrchestrationOperateScope : AuthOrchestrationReadScope,
    ) ||
    (writing && session.value.subject !== "desktop-bootstrap")
  ) {
    return {
      ok: false as const,
      response: errorResponse("当前会话无权访问该资源。", 403),
    };
  }
  return { ok: true as const, request, session: session.value };
});

const readJsonObject = Effect.fn("XtworkPlanningVault.readJsonObject")(function* (
  request: HttpServerRequest.HttpServerRequest,
  maxKiB = 128,
) {
  const decoded = yield* request.json.pipe(
    Effect.provideService(HttpServerRequest.MaxBodySize, ByteSize.kibibytes(maxKiB)),
    Effect.flatMap(decodeJson),
    Effect.option,
  );
  if (Option.isNone(decoded) || !isRecord(decoded.value)) {
    return Option.none<Record<string, unknown>>();
  }
  return Option.some(decoded.value);
});

const readOptionalJsonObject = Effect.fn("XtworkPlanningVault.readOptionalJsonObject")(function* (
  request: HttpServerRequest.HttpServerRequest,
  maxKiB = 64,
) {
  const text = yield* request.text.pipe(
    Effect.provideService(HttpServerRequest.MaxBodySize, ByteSize.kibibytes(maxKiB)),
    Effect.option,
  );
  if (Option.isNone(text)) return Option.none<Record<string, unknown>>();
  const trimmed = text.value.trim();
  if (!trimmed) return Option.some<Record<string, unknown>>({});
  const parsed = yield* decodeJsonText(trimmed).pipe(Effect.option);
  return Option.filter(parsed, isRecord);
});

function parseOptionalNumberParam(raw: string | null): number | undefined {
  if (raw === null || raw.trim() === "") return undefined;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function handleDomainError(error: unknown) {
  if (isPlanningDbReadError(error)) {
    if (error.code === "source_unstable") {
      return errorResponse(error.message, 409, { code: error.code });
    }
    if (error.code === "symlink_blocked" || error.code === "unreadable") {
      return errorResponse(error.message, 403, { code: error.code });
    }
    if (error.code === "missing") {
      return errorResponse(error.message, 404, { code: error.code });
    }
    return errorResponse(error.message, 400, { code: error.code });
  }
  const message = error instanceof Error ? error.message : String(error);
  if (message === PLANNING_CONFLICT_ERROR || message.includes("刷新后再")) {
    return errorResponse(message, 409, { code: "conflict" });
  }
  if (message.includes("目标文件夹已发生变化")) {
    return errorResponse(message, 409, { code: "vault_path_changed" });
  }
  if (message.includes("备份指向另一个文件夹")) {
    return errorResponse(message, 403, { code: "vault_external_backup_path" });
  }
  if (message.includes("尚未选择 Vault") || message.includes("不存在")) {
    return errorResponse(message, 404);
  }
  if (message.includes("只读")) {
    return errorResponse(message, 403);
  }
  return errorResponse(message, 400);
}

function domainResponse(run: () => HttpServerResponse.HttpServerResponse) {
  return Effect.try({ try: run, catch: handleDomainError }).pipe(Effect.catch(Effect.succeed));
}

function optionalString(obj: Record<string, unknown>, key: string): string | undefined {
  return typeof obj[key] === "string" ? obj[key] : undefined;
}

function optionalNullableString(
  obj: Record<string, unknown>,
  key: string,
): string | null | undefined {
  if (obj[key] === null) return null;
  return typeof obj[key] === "string" ? obj[key] : undefined;
}

function optionalNumber(obj: Record<string, unknown>, key: string): number | undefined {
  return typeof obj[key] === "number" && Number.isFinite(obj[key]) ? obj[key] : undefined;
}

function optionalNullableNumber(
  obj: Record<string, unknown>,
  key: string,
): number | null | undefined {
  if (obj[key] === null) return null;
  return typeof obj[key] === "number" && Number.isFinite(obj[key]) ? obj[key] : undefined;
}

function optionalStringArray(obj: Record<string, unknown>, key: string): string[] | undefined {
  if (!Array.isArray(obj[key])) return undefined;
  return obj[key].filter((item): item is string => typeof item === "string");
}

function decodeHeaderValue(raw: string | undefined): string {
  if (!raw) return "";
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

export function makePlanningVaultRoutes(runtime: PlanningVaultRuntime) {
  const listEvents = Effect.fn("XtworkCalendar.listEvents")(function* () {
    const auth = yield* authorize(false);
    if (!auth.ok) return auth.response;
    const url = requestUrl(auth.request);
    if (Option.isNone(url)) return errorResponse("Invalid request URL.", 400);
    return yield* domainResponse(() => {
      const events = runtime.store.listCalendarEvents({
        from: parseOptionalNumberParam(url.value.searchParams.get("from")),
        to: parseOptionalNumberParam(url.value.searchParams.get("to")),
        limit: parseOptionalNumberParam(url.value.searchParams.get("limit")),
      });
      return jsonResponse({ events });
    });
  });

  const createEvent = Effect.fn("XtworkCalendar.createEvent")(function* () {
    const auth = yield* authorize(true);
    if (!auth.ok) return auth.response;
    const body = yield* readJsonObject(auth.request, 256);
    if (Option.isNone(body)) return errorResponse("无效的 JSON 请求体", 400);
    const data = body.value;
    const title = optionalString(data, "title");
    const startAt = optionalNumber(data, "startAt");
    if (!title || startAt === undefined) return errorResponse("缺少 title 或 startAt", 400);
    const reminders = Array.isArray(data.reminders)
      ? data.reminders.flatMap((entry) => {
          if (!isRecord(entry)) return [];
          const triggerAt = optionalNumber(entry, "triggerAt");
          return triggerAt !== undefined ? [{ triggerAt }] : [];
        })
      : undefined;
    return yield* domainResponse(() => {
      const event = runtime.store.createCalendarEvent({
        title,
        notes: optionalString(data, "notes"),
        startAt,
        endAt: optionalNumber(data, "endAt"),
        allDay: typeof data.allDay === "boolean" ? data.allDay : undefined,
        groupId: optionalString(data, "groupId"),
        tagIds: optionalStringArray(data, "tagIds"),
        reminders,
        workspaceId: optionalString(data, "workspaceId"),
        todoId: optionalString(data, "todoId"),
      });
      runtime.emitPlanningChanged(["calendar_events", "reminders"]);
      runtime.syncCoordinator.notifyLocalChanged();
      return jsonResponse({ event }, 201);
    });
  });

  const updateEvent = Effect.fn("XtworkCalendar.updateEvent")(function* () {
    const auth = yield* authorize(true);
    if (!auth.ok) return auth.response;
    const params = yield* HttpRouter.params;
    const id = params.id;
    if (!id) return errorResponse("缺少日程 id", 400);
    const body = yield* readJsonObject(auth.request, 256);
    if (Option.isNone(body)) return errorResponse("无效的 JSON 请求体", 400);
    const data = body.value;
    return yield* domainResponse(() => {
      const event = runtime.store.updateCalendarEvent({
        id,
        title: optionalString(data, "title"),
        notes: optionalString(data, "notes"),
        startAt: optionalNumber(data, "startAt"),
        endAt: optionalNullableNumber(data, "endAt"),
        allDay: typeof data.allDay === "boolean" ? data.allDay : undefined,
        groupId: optionalNullableString(data, "groupId"),
        tagIds: optionalStringArray(data, "tagIds"),
        workspaceId: optionalNullableString(data, "workspaceId"),
        todoId: optionalNullableString(data, "todoId"),
        expectedUpdatedAt: optionalNumber(data, "expectedUpdatedAt"),
      });
      if (!event) return errorResponse("日程不存在", 404);
      runtime.emitPlanningChanged(["calendar_events"]);
      runtime.syncCoordinator.notifyLocalChanged();
      return jsonResponse({ event });
    });
  });

  const deleteEvent = Effect.fn("XtworkCalendar.deleteEvent")(function* () {
    const auth = yield* authorize(true);
    if (!auth.ok) return auth.response;
    const params = yield* HttpRouter.params;
    const id = params.id;
    if (!id) return errorResponse("缺少日程 id", 400);
    return yield* domainResponse(() => {
      const deleted = runtime.store.deleteCalendarEvent(id);
      if (deleted) {
        runtime.emitPlanningChanged(["calendar_events", "reminders"]);
        runtime.syncCoordinator.notifyLocalChanged();
      }
      return jsonResponse({ deleted });
    });
  });

  const listGroups = Effect.fn("XtworkCalendar.listGroups")(function* () {
    const auth = yield* authorize(false);
    if (!auth.ok) return auth.response;
    const url = requestUrl(auth.request);
    const scope =
      Option.isSome(url) && url.value.searchParams.get("scope") === "todo" ? "todo" : "calendar";
    return jsonResponse({ groups: runtime.store.listPlanningGroups(scope) });
  });

  const createGroup = Effect.fn("XtworkCalendar.createGroup")(function* () {
    const auth = yield* authorize(true);
    if (!auth.ok) return auth.response;
    const body = yield* readJsonObject(auth.request, 32);
    if (Option.isNone(body)) return errorResponse("无效的 JSON 请求体", 400);
    const name = optionalString(body.value, "name");
    if (!name) return errorResponse("缺少分组名称", 400);
    const scope = body.value.scope === "todo" ? "todo" : "calendar";
    return yield* domainResponse(() => {
      const group = runtime.store.createPlanningGroup({
        scope,
        name,
        color: optionalString(body.value, "color"),
        sortOrder: optionalNumber(body.value, "sortOrder"),
      });
      runtime.emitPlanningChanged([scope === "todo" ? "todo_groups" : "calendar_groups"]);
      return jsonResponse({ group }, 201);
    });
  });

  const updateGroup = Effect.fn("XtworkCalendar.updateGroup")(function* () {
    const auth = yield* authorize(true);
    if (!auth.ok) return auth.response;
    const params = yield* HttpRouter.params;
    const id = params.id;
    if (!id) return errorResponse("缺少分组 id", 400);
    const body = yield* readJsonObject(auth.request, 32);
    if (Option.isNone(body)) return errorResponse("无效的 JSON 请求体", 400);
    const scope = body.value.scope === "todo" ? "todo" : "calendar";
    return yield* domainResponse(() => {
      const group = runtime.store.updatePlanningGroup({
        id,
        scope,
        name: optionalString(body.value, "name"),
        color: optionalNullableString(body.value, "color"),
        sortOrder: optionalNumber(body.value, "sortOrder"),
      });
      if (!group) return errorResponse("分组不存在", 404);
      runtime.emitPlanningChanged([scope === "todo" ? "todo_groups" : "calendar_groups"]);
      return jsonResponse({ group });
    });
  });

  const deleteGroup = Effect.fn("XtworkCalendar.deleteGroup")(function* () {
    const auth = yield* authorize(true);
    if (!auth.ok) return auth.response;
    const params = yield* HttpRouter.params;
    const id = params.id;
    if (!id) return errorResponse("缺少分组 id", 400);
    const url = requestUrl(auth.request);
    const scope =
      Option.isSome(url) && url.value.searchParams.get("scope") === "todo" ? "todo" : "calendar";
    const deleted = runtime.store.deletePlanningGroup(scope, id);
    if (deleted) {
      runtime.emitPlanningChanged([
        scope === "todo" ? "todo_groups" : "calendar_groups",
        scope === "todo" ? "todos" : "calendar_events",
      ]);
    }
    return jsonResponse({ deleted });
  });

  const listTags = Effect.fn("XtworkCalendar.listTags")(function* () {
    const auth = yield* authorize(false);
    if (!auth.ok) return auth.response;
    return jsonResponse({ tags: runtime.store.listPlanningTags() });
  });

  const createTag = Effect.fn("XtworkCalendar.createTag")(function* () {
    const auth = yield* authorize(true);
    if (!auth.ok) return auth.response;
    const body = yield* readJsonObject(auth.request, 32);
    if (Option.isNone(body)) return errorResponse("无效的 JSON 请求体", 400);
    const name = optionalString(body.value, "name");
    if (!name) return errorResponse("缺少标签名称", 400);
    return yield* domainResponse(() => {
      const tag = runtime.store.createPlanningTag({
        name,
        color: optionalString(body.value, "color"),
      });
      runtime.emitPlanningChanged(["tags"]);
      return jsonResponse({ tag }, 201);
    });
  });

  const updateTag = Effect.fn("XtworkCalendar.updateTag")(function* () {
    const auth = yield* authorize(true);
    if (!auth.ok) return auth.response;
    const params = yield* HttpRouter.params;
    const id = params.id;
    if (!id) return errorResponse("缺少标签 id", 400);
    const body = yield* readJsonObject(auth.request, 32);
    if (Option.isNone(body)) return errorResponse("无效的 JSON 请求体", 400);
    return yield* domainResponse(() => {
      const tag = runtime.store.updatePlanningTag({
        id,
        name: optionalString(body.value, "name"),
        color: optionalNullableString(body.value, "color"),
      });
      if (!tag) return errorResponse("标签不存在", 404);
      runtime.emitPlanningChanged(["tags"]);
      return jsonResponse({ tag });
    });
  });

  const deleteTag = Effect.fn("XtworkCalendar.deleteTag")(function* () {
    const auth = yield* authorize(true);
    if (!auth.ok) return auth.response;
    const params = yield* HttpRouter.params;
    const id = params.id;
    if (!id) return errorResponse("缺少标签 id", 400);
    const deleted = runtime.store.deletePlanningTag(id);
    if (deleted) runtime.emitPlanningChanged(["tags", "calendar_events"]);
    return jsonResponse({ deleted });
  });

  const listActiveReminders = Effect.fn("XtworkCalendar.listActiveReminders")(function* () {
    const auth = yield* authorize(false);
    if (!auth.ok) return auth.response;
    return jsonResponse({ reminders: runtime.store.listActivePlanningReminders() });
  });

  const createReminder = Effect.fn("XtworkCalendar.createReminder")(function* () {
    const auth = yield* authorize(true);
    if (!auth.ok) return auth.response;
    const body = yield* readJsonObject(auth.request, 32);
    if (Option.isNone(body)) return errorResponse("无效的 JSON 请求体", 400);
    const targetId = optionalString(body.value, "targetId");
    const triggerAt = optionalNumber(body.value, "triggerAt");
    if (!targetId || triggerAt === undefined) return errorResponse("缺少 targetId 或 triggerAt", 400);
    const targetType = body.value.targetType === "todo" ? "todo" : "calendar_event";
    return yield* domainResponse(() => {
      const reminder = runtime.store.createPlanningReminder({ targetType, targetId, triggerAt });
      runtime.emitPlanningChanged(["reminders", "calendar_events"]);
      return jsonResponse({ reminder }, 201);
    });
  });

  const updateReminder = Effect.fn("XtworkCalendar.updateReminder")(function* () {
    const auth = yield* authorize(true);
    if (!auth.ok) return auth.response;
    const params = yield* HttpRouter.params;
    const id = params.id;
    if (!id) return errorResponse("缺少提醒 id", 400);
    const body = yield* readJsonObject(auth.request, 32);
    if (Option.isNone(body)) return errorResponse("无效的 JSON 请求体", 400);
    const triggerAt = optionalNumber(body.value, "triggerAt");
    if (triggerAt === undefined) return errorResponse("缺少 triggerAt", 400);
    return yield* domainResponse(() => {
      const reminder = runtime.store.updatePlanningReminder(id, triggerAt);
      if (!reminder) return errorResponse("提醒不存在或已完成", 404);
      runtime.emitPlanningChanged(["reminders", "calendar_events"]);
      return jsonResponse({ reminder });
    });
  });

  const acknowledgeReminder = Effect.fn("XtworkCalendar.acknowledgeReminder")(function* () {
    const auth = yield* authorize(true);
    if (!auth.ok) return auth.response;
    const params = yield* HttpRouter.params;
    const id = params.id;
    if (!id) return errorResponse("缺少提醒 id", 400);
    const reminder = runtime.store.acknowledgePlanningReminder(id);
    if (!reminder) return errorResponse("提醒不存在或已处理", 404);
    runtime.emitPlanningChanged(["reminders"]);
    return jsonResponse({ reminder });
  });

  const snoozeReminder = Effect.fn("XtworkCalendar.snoozeReminder")(function* () {
    const auth = yield* authorize(true);
    if (!auth.ok) return auth.response;
    const params = yield* HttpRouter.params;
    const id = params.id;
    if (!id) return errorResponse("缺少提醒 id", 400);
    const body = yield* readJsonObject(auth.request, 16);
    if (Option.isNone(body)) return errorResponse("无效的 JSON 请求体", 400);
    const minutes = optionalNumber(body.value, "minutes");
    if (minutes === undefined) return errorResponse("缺少 minutes", 400);
    return yield* domainResponse(() => {
      const reminder = runtime.store.snoozePlanningReminder(id, minutes);
      if (!reminder) return errorResponse("提醒不存在或已处理", 404);
      runtime.emitPlanningChanged(["reminders"]);
      return jsonResponse({ reminder });
    });
  });

  const deleteReminder = Effect.fn("XtworkCalendar.deleteReminder")(function* () {
    const auth = yield* authorize(true);
    if (!auth.ok) return auth.response;
    const params = yield* HttpRouter.params;
    const id = params.id;
    if (!id) return errorResponse("缺少提醒 id", 400);
    const deleted = runtime.store.deletePlanningReminder(id);
    if (deleted) runtime.emitPlanningChanged(["reminders", "calendar_events"]);
    return jsonResponse({ deleted });
  });

  const nativeStatus = Effect.fn("XtworkCalendar.nativeStatus")(function* () {
    const auth = yield* authorize(false);
    if (!auth.ok) return auth.response;
    const status = yield* Effect.promise(() => runtime.nativeClient.getStatus());
    return jsonResponse(status);
  });

  const nativeRequestAccess = Effect.fn("XtworkCalendar.nativeRequestAccess")(function* () {
    const auth = yield* authorize(true);
    if (!auth.ok) return auth.response;
    const body = yield* readOptionalJsonObject(auth.request, 16);
    const entity: PlanningNativeSyncEntity =
      Option.isSome(body) && body.value.entity === "reminder" ? "reminder" : "calendar";
    const result = yield* Effect.promise(() => runtime.nativeClient.requestAccess(entity));
    return jsonResponse(result);
  });

  const nativeOpenPrivacy = Effect.fn("XtworkCalendar.nativeOpenPrivacy")(function* () {
    const auth = yield* authorize(true);
    if (!auth.ok) return auth.response;
    const body = yield* readOptionalJsonObject(auth.request, 16);
    const entity: PlanningNativeSyncEntity =
      Option.isSome(body) && body.value.entity === "reminder" ? "reminder" : "calendar";
    const opened = yield* Effect.promise(() => runtime.nativeClient.openPrivacySettings(entity));
    return jsonResponse({ opened });
  });

  const nativeTargets = Effect.fn("XtworkCalendar.nativeTargets")(function* () {
    const auth = yield* authorize(false);
    if (!auth.ok) return auth.response;
    const url = requestUrl(auth.request);
    const entity: PlanningNativeSyncEntity =
      Option.isSome(url) && url.value.searchParams.get("entity") === "reminder"
        ? "reminder"
        : "calendar";
    const writableOnly =
      Option.isSome(url) && url.value.searchParams.get("writableOnly") === "true";
    const targets = yield* Effect.promise(() =>
      writableOnly
        ? runtime.nativeClient.listWritableTargets(entity)
        : runtime.nativeClient.listTargets(entity),
    );
    return jsonResponse({ targets });
  });

  const listSyncProfiles = Effect.fn("XtworkCalendar.listSyncProfiles")(function* () {
    const auth = yield* authorize(false);
    if (!auth.ok) return auth.response;
    return jsonResponse({ profiles: runtime.store.listPlanningSyncProfiles() });
  });

  const saveSyncProfile = Effect.fn("XtworkCalendar.saveSyncProfile")(function* () {
    const auth = yield* authorize(true);
    if (!auth.ok) return auth.response;
    const body = yield* readJsonObject(auth.request, 32);
    if (Option.isNone(body) || !isRecord(body.value.target)) {
      return errorResponse("缺少同步目标配置", 400);
    }
    const entity: PlanningNativeSyncEntity =
      body.value.entity === "reminder" ? "reminder" : "calendar";
    const target = body.value.target;
    const id = optionalString(target, "id");
    const title = optionalString(target, "title");
    const sourceTitle = optionalString(target, "sourceTitle") ?? "";
    if (!id || !title) return errorResponse("同步目标缺少 id 或 title", 400);
    return yield* domainResponse(() => {
      const profile = runtime.store.savePlanningSyncProfile({
        entity,
        target: { id, title, sourceTitle },
        enabled: typeof body.value.enabled === "boolean" ? body.value.enabled : undefined,
      });
      runtime.syncCoordinator.notifyLocalChanged();
      return jsonResponse({ profile });
    });
  });

  const listNativeConnections = Effect.fn("XtworkCalendar.listNativeConnections")(function* () {
    const auth = yield* authorize(false);
    if (!auth.ok) return auth.response;
    const url = requestUrl(auth.request);
    const rawEntity = Option.isSome(url) ? url.value.searchParams.get("entity") : null;
    const entity =
      rawEntity === "calendar" || rawEntity === "reminder" ? rawEntity : undefined;
    return jsonResponse({ connections: runtime.store.listPlanningNativeConnections(entity) });
  });

  const connectNativeConnection = Effect.fn("XtworkCalendar.connectNativeConnection")(function* () {
    const auth = yield* authorize(true);
    if (!auth.ok) return auth.response;
    const body = yield* readJsonObject(auth.request, 32);
    if (Option.isNone(body) || !isRecord(body.value.target)) {
      return errorResponse("缺少系统集合信息", 400);
    }
    const entity: PlanningNativeSyncEntity =
      body.value.entity === "reminder" ? "reminder" : "calendar";
    const rawTarget = body.value.target;
    const id = optionalString(rawTarget, "id");
    const title = optionalString(rawTarget, "title");
    const sourceTitle = optionalString(rawTarget, "sourceTitle");
    if (!id || !title || sourceTitle === undefined) {
      return errorResponse("系统集合字段不完整", 400);
    }
    const rawSourceType = optionalString(rawTarget, "sourceType");
    const allowedSourceTypes = new Set([
      "caldav",
      "exchange",
      "local",
      "birthdays",
      "mobileme",
      "subscribed",
      "unknown",
    ]);
    const sourceType = (
      rawSourceType && allowedSourceTypes.has(rawSourceType) ? rawSourceType : "unknown"
    ) as PlanningNativeSyncTarget["sourceType"];
    const target: PlanningNativeSyncTarget = {
      id,
      title,
      sourceTitle,
      sourceType,
      canWrite: rawTarget.canWrite === true,
      isCloudBacked: rawTarget.isCloudBacked === true,
    };
    return yield* domainResponse(() => {
      const connection = runtime.store.connectPlanningNativeConnection({ entity, target });
      void runtime.syncCoordinator.runSync(true);
      return jsonResponse({ connection }, 201);
    });
  });

  const disconnectNativeConnection = Effect.fn("XtworkCalendar.disconnectNativeConnection")(
    function* () {
      const auth = yield* authorize(true);
      if (!auth.ok) return auth.response;
      const params = yield* HttpRouter.params;
      const id = params.id;
      if (!id) return errorResponse("缺少连接 id", 400);
      const disconnected = runtime.store.disconnectPlanningNativeConnection(id);
      if (disconnected) runtime.emitPlanningChanged(["calendar_events", "todos"]);
      return jsonResponse({ disconnected });
    },
  );

  const listNativeConflicts = Effect.fn("XtworkCalendar.listNativeConflicts")(function* () {
    const auth = yield* authorize(false);
    if (!auth.ok) return auth.response;
    return jsonResponse({ conflicts: runtime.store.listPlanningNativeSyncConflicts() });
  });

  const resolveNativeConflict = Effect.fn("XtworkCalendar.resolveNativeConflict")(function* () {
    const auth = yield* authorize(true);
    if (!auth.ok) return auth.response;
    const params = yield* HttpRouter.params;
    const id = params.id;
    if (!id) return errorResponse("缺少冲突 id", 400);
    const body = yield* readJsonObject(auth.request, 16);
    if (
      Option.isNone(body) ||
      (body.value.resolution !== "keep_proma" && body.value.resolution !== "keep_system")
    ) {
      return errorResponse("无效的冲突解决方案", 400);
    }
    const resolved = runtime.store.resolvePlanningNativeSyncConflict({
      id,
      resolution: body.value.resolution,
    });
    if (resolved) {
      runtime.emitPlanningChanged(["calendar_events", "todos"]);
      runtime.syncCoordinator.notifyLocalChanged();
    }
    return jsonResponse({ resolved });
  });

  const triggerNativeSync = Effect.fn("XtworkCalendar.triggerNativeSync")(function* () {
    const auth = yield* authorize(true);
    if (!auth.ok) return auth.response;
    yield* Effect.promise(() => runtime.syncCoordinator.runSync(true));
    return jsonResponse({ ok: true });
  });

  const notifyNativeChanged = Effect.fn("XtworkCalendar.notifyNativeChanged")(function* () {
    const auth = yield* authorize(true);
    if (!auth.ok) return auth.response;
    runtime.syncCoordinator.notifyNativeChanged();
    return jsonResponse({ ok: true });
  });

  const listElectronSources = Effect.fn("XtworkImport.listElectronSources")(function* () {
    const auth = yield* authorize(false);
    if (!auth.ok) return auth.response;
    const url = requestUrl(auth.request);
    const customDir = Option.isSome(url)
      ? url.value.searchParams.get("sourceDir") ?? undefined
      : undefined;
    return jsonResponse({ sources: detectElectronSources({ customDir }) });
  });

  const importElectronCalendarHandler = Effect.fn("XtworkImport.calendar")(function* () {
    const auth = yield* authorize(true);
    if (!auth.ok) return auth.response;
    const body = yield* readJsonObject(auth.request, 16);
    if (Option.isNone(body)) return errorResponse("无效的 JSON 请求体", 400);
    const sourceDir = optionalString(body.value, "sourceDir");
    if (!sourceDir) return errorResponse("缺少 sourceDir", 400);
    return yield* domainResponse(() => {
      const result = importElectronCalendar({ store: runtime.store, sourceDir });
      runtime.emitPlanningChanged(["calendar_groups", "tags", "calendar_events", "reminders"]);
      runtime.syncCoordinator.notifyLocalChanged();
      return jsonResponse(result);
    });
  });

  const getVaultConfigHandler = Effect.fn("XtworkVault.getConfig")(function* () {
    const auth = yield* authorize(false);
    if (!auth.ok) return auth.response;
    const summary = runtime.vaultService.getSummary();
    return jsonResponse({ summary, configured: summary !== null });
  });

  const updateVaultConfigHandler = Effect.fn("XtworkVault.updateConfig")(function* () {
    const auth = yield* authorize(true);
    if (!auth.ok) return auth.response;
    const body = yield* readJsonObject(auth.request, 16);
    if (Option.isNone(body)) return errorResponse("无效的 JSON 请求体", 400);
    return yield* domainResponse(() => {
      const summary = runtime.vaultService.updateConfig({
        inboxPath: optionalString(body.value, "inboxPath"),
        allowAgentWrites:
          typeof body.value.allowAgentWrites === "boolean"
            ? body.value.allowAgentWrites
            : undefined,
      });
      return jsonResponse({ summary });
    });
  });

  const selectDefaultVaultHandler = Effect.fn("XtworkVault.selectDefault")(function* () {
    const auth = yield* authorize(true);
    if (!auth.ok) return auth.response;
    return yield* domainResponse(() => {
      const summary = runtime.vaultService.selectDefaultVault();
      return jsonResponse({ summary });
    });
  });

  const listVaultCandidatesHandler = Effect.fn("XtworkVault.listCandidates")(function* () {
    const auth = yield* authorize(false);
    if (!auth.ok) return auth.response;
    return jsonResponse({ candidates: runtime.vaultService.discoverVaultCandidates() });
  });

  const selectVaultHandler = Effect.fn("XtworkVault.select")(function* () {
    const auth = yield* authorize(true);
    if (!auth.ok) return auth.response;
    const body = yield* readJsonObject(auth.request, 32);
    if (Option.isNone(body)) return errorResponse("无效的 JSON 请求体", 400);
    const rootPath = optionalString(body.value, "rootPath");
    if (!rootPath) return errorResponse("缺少 rootPath", 400);
    return yield* domainResponse(() => {
      const summary = runtime.vaultService.configureVault(rootPath, {
        inboxPath: optionalString(body.value, "inboxPath"),
        allowAgentWrites:
          typeof body.value.allowAgentWrites === "boolean"
            ? body.value.allowAgentWrites
            : undefined,
      });
      return jsonResponse({ summary });
    });
  });

  const authorizeCandidateHandler = Effect.fn("XtworkVault.authorizeCandidate")(function* () {
    const auth = yield* authorize(true);
    if (!auth.ok) return auth.response;
    const body = yield* readJsonObject(auth.request, 32);
    if (Option.isNone(body)) return errorResponse("无效的 JSON 请求体", 400);
    const rootPath = optionalString(body.value, "rootPath");
    if (!rootPath) return errorResponse("缺少 rootPath", 400);
    return yield* domainResponse(() => {
      const summary = runtime.vaultService.authorizeDiscoveredVault(rootPath, {
        inboxPath: optionalString(body.value, "inboxPath"),
        allowAgentWrites:
          typeof body.value.allowAgentWrites === "boolean"
            ? body.value.allowAgentWrites
            : undefined,
      });
      return jsonResponse({ summary });
    });
  });

  const listVaultFilesHandler = Effect.fn("XtworkVault.listFiles")(function* () {
    const auth = yield* authorize(false);
    if (!auth.ok) return auth.response;
    return yield* domainResponse(() => {
      const entries = runtime.vaultService.getFileSystem().listFiles();
      return jsonResponse({ entries });
    });
  });

  const searchVaultHandler = Effect.fn("XtworkVault.search")(function* () {
    const auth = yield* authorize(false);
    if (!auth.ok) return auth.response;
    const url = requestUrl(auth.request);
    if (Option.isNone(url)) return errorResponse("Invalid request URL.", 400);
    const query = url.value.searchParams.get("query") ?? "";
    const limit = parseOptionalNumberParam(url.value.searchParams.get("limit")) ?? 30;
    return yield* domainResponse(() => {
      const hits = runtime.vaultService.getFileSystem().searchNotes(query, limit);
      return jsonResponse({ hits });
    });
  });

  const readVaultFileHandler = Effect.fn("XtworkVault.readFile")(function* () {
    const auth = yield* authorize(false);
    if (!auth.ok) return auth.response;
    const url = requestUrl(auth.request);
    if (Option.isNone(url)) return errorResponse("Invalid request URL.", 400);
    const path = url.value.searchParams.get("path");
    if (!path) return errorResponse("缺少 path 参数", 400);
    return yield* domainResponse(() => {
      const note = runtime.vaultService.getFileSystem().readFile(path);
      return jsonResponse(note);
    });
  });

  const writeVaultFileHandler = Effect.fn("XtworkVault.writeFile")(function* () {
    const auth = yield* authorize(true);
    if (!auth.ok) return auth.response;
    const body = yield* readJsonObject(auth.request, 3072);
    if (Option.isNone(body)) return errorResponse("无效的 JSON 请求体", 400);
    const relativePath = optionalString(body.value, "relativePath");
    const content = optionalString(body.value, "content");
    if (!relativePath || content === undefined) {
      return errorResponse("缺少 relativePath 或 content", 400);
    }
    return yield* domainResponse(() => {
      const result = runtime.vaultService.getFileSystem().writeFile({
        relativePath,
        content,
        expectedSha256: optionalString(body.value, "expectedSha256"),
        createOnly: body.value.createOnly === true,
      });
      if (!result.ok) {
        return jsonResponse(result, 409);
      }
      runtime.emitVaultChanged();
      return jsonResponse(result);
    });
  });

  const createUntitledHandler = Effect.fn("XtworkVault.createUntitled")(function* () {
    const auth = yield* authorize(true);
    if (!auth.ok) return auth.response;
    const body = yield* readOptionalJsonObject(auth.request, 128);
    if (Option.isNone(body)) return errorResponse("无效的 JSON 请求体", 400);
    const folderPath = optionalString(body.value, "folderPath");
    const content = optionalString(body.value, "content") ?? "";
    return yield* domainResponse(() => {
      const result =
        folderPath !== undefined
          ? runtime.vaultService.getFileSystem().createUntitledNoteInFolder(folderPath, content)
          : runtime.vaultService.createUntitledVaultFile();
      runtime.emitVaultChanged();
      return jsonResponse(result, 201);
    });
  });

  const createFolderHandler = Effect.fn("XtworkVault.createFolder")(function* () {
    const auth = yield* authorize(true);
    if (!auth.ok) return auth.response;
    const body = yield* readJsonObject(auth.request, 16);
    if (Option.isNone(body)) return errorResponse("无效的 JSON 请求体", 400);
    const relativePath = optionalString(body.value, "relativePath");
    if (!relativePath) return errorResponse("缺少 relativePath", 400);
    return yield* domainResponse(() => {
      runtime.vaultService.createVaultFolder(relativePath);
      runtime.emitVaultChanged();
      return jsonResponse({ created: true, relativePath }, 201);
    });
  });

  const renameVaultFileHandler = Effect.fn("XtworkVault.renameFile")(function* () {
    const auth = yield* authorize(true);
    if (!auth.ok) return auth.response;
    const body = yield* readJsonObject(auth.request, 32);
    if (Option.isNone(body)) return errorResponse("无效的 JSON 请求体", 400);
    const relativePath = optionalString(body.value, "relativePath");
    const name = optionalString(body.value, "name");
    if (!relativePath || !name) return errorResponse("缺少 relativePath 或 name", 400);
    return yield* domainResponse(() => {
      const note = runtime.vaultService.getFileSystem().renameFile({
        relativePath,
        name,
        expectedSha256: optionalString(body.value, "expectedSha256"),
      });
      runtime.emitVaultChanged();
      return jsonResponse(note);
    });
  });

  const deleteVaultFileHandler = Effect.fn("XtworkVault.deleteFile")(function* () {
    const auth = yield* authorize(true);
    if (!auth.ok) return auth.response;
    const url = requestUrl(auth.request);
    const body = yield* readOptionalJsonObject(auth.request, 16);
    const relativePath =
      (Option.isSome(body) ? optionalString(body.value, "relativePath") : undefined) ??
      (Option.isSome(url) ? url.value.searchParams.get("path") ?? undefined : undefined);
    const expectedSha256 =
      (Option.isSome(body) ? optionalString(body.value, "expectedSha256") : undefined) ??
      (Option.isSome(url) ? url.value.searchParams.get("expectedSha256") ?? undefined : undefined);
    if (!relativePath) return errorResponse("缺少 relativePath", 400);
    return yield* domainResponse(() => {
      runtime.vaultService.getFileSystem().deleteFile({ relativePath, expectedSha256 });
      runtime.emitVaultChanged();
      return jsonResponse({ deleted: true });
    });
  });

  const serveBinaryFile = (absolutePath: string | null) => {
    if (!absolutePath) return errorResponse("文件不存在或不在 Vault 范围内", 404);
    try {
      const stats = statSync(absolutePath);
      if (!stats.isFile() || stats.size > MAX_STREAM_MEDIA_BYTES) {
        return errorResponse("媒体文件不可读取或超过大小上限", 404);
      }
      const bytes = new Uint8Array(readFileSync(absolutePath));
      return HttpServerResponse.uint8Array(bytes, {
        status: 200,
        contentType: imageMimeTypeForPath(absolutePath),
        headers: {
          "cache-control": "no-store",
          "content-security-policy": "default-src 'none'; sandbox",
          "x-content-type-options": "nosniff",
        },
      });
    } catch {
      return errorResponse("无法读取媒体文件", 404);
    }
  };

  const getVaultMediaHandler = Effect.fn("XtworkVault.getMedia")(function* () {
    const auth = yield* authorize(false);
    if (!auth.ok) return auth.response;
    const url = requestUrl(auth.request);
    if (Option.isNone(url)) return errorResponse("Invalid request URL.", 400);
    const notePath = url.value.searchParams.get("notePath");
    const src = url.value.searchParams.get("src");
    if (!notePath || !src) return errorResponse("缺少 notePath 或 src", 400);
    return yield* domainResponse(() => {
      const resolved = runtime.vaultService.getFileSystem().resolveMedia(notePath, src);
      return serveBinaryFile(resolved);
    });
  });

  const getVaultImageHandler = Effect.fn("XtworkVault.getImage")(function* () {
    const auth = yield* authorize(false);
    if (!auth.ok) return auth.response;
    const url = requestUrl(auth.request);
    if (Option.isNone(url)) return errorResponse("Invalid request URL.", 400);
    const path = url.value.searchParams.get("path");
    if (!path) return errorResponse("缺少 path", 400);
    return yield* domainResponse(() => {
      const resolved = runtime.vaultService.getFileSystem().resolveImage(path);
      return serveBinaryFile(resolved);
    });
  });

  const pasteVaultImageHandler = Effect.fn("XtworkVault.pasteImage")(function* () {
    const auth = yield* authorize(true);
    if (!auth.ok) return auth.response;
    const contentType = (auth.request.headers["content-type"] ?? "").toLowerCase();
    if (contentType.includes("application/json")) {
      const body = yield* readJsonObject(auth.request, 15_360);
      if (Option.isNone(body)) return errorResponse("无效的 JSON 请求体", 400);
      const noteRelativePath = optionalString(body.value, "noteRelativePath");
      const mimeType = optionalString(body.value, "mimeType");
      const base64 = optionalString(body.value, "base64");
      if (!noteRelativePath || !mimeType || !base64) {
        return errorResponse("缺少粘贴图片参数", 400);
      }
      return yield* domainResponse(() => {
        const saved = runtime.vaultService.getFileSystem().savePastedImage({
          noteRelativePath,
          mimeType,
          base64,
        });
        if (!saved) return errorResponse("图片格式非法或超过 10 MB 上限", 400);
        runtime.emitVaultChanged();
        return jsonResponse(saved, 201);
      });
    }
    const noteRelativePath = decodeHeaderValue(auth.request.headers["x-xtwork-note-path"]);
    const mimeType = contentType.split(";")[0]?.trim() || "image/png";
    if (!noteRelativePath) return errorResponse("缺少 x-xtwork-note-path 请求头", 400);
    const bufferOpt = yield* auth.request.arrayBuffer.pipe(
      Effect.provideService(HttpServerRequest.MaxBodySize, ByteSize.mebibytes(10)),
      Effect.option,
    );
    if (Option.isNone(bufferOpt)) return errorResponse("图片超过 10 MB 上限或读取失败", 413);
    return yield* domainResponse(() => {
      const saved = runtime.vaultService.getFileSystem().savePastedImageBytes({
        noteRelativePath,
        mimeType,
        bytes: Buffer.from(bufferOpt.value),
      });
      if (!saved) return errorResponse("图片内容校验失败或格式不受支持", 400);
      runtime.emitVaultChanged();
      return jsonResponse(saved, 201);
    });
  });

  const importVaultImageHandler = Effect.fn("XtworkVault.importImage")(function* () {
    const auth = yield* authorize(true);
    if (!auth.ok) return auth.response;
    const contentType = (auth.request.headers["content-type"] ?? "").toLowerCase();
    if (contentType.includes("application/json")) {
      const body = yield* readJsonObject(auth.request, 64);
      if (Option.isNone(body)) return errorResponse("无效的 JSON 请求体", 400);
      const folderPath = optionalString(body.value, "folderPath") ?? "";
      const sourcePath = optionalString(body.value, "sourcePath");
      if (!sourcePath) return errorResponse("缺少 sourcePath", 400);
      return yield* domainResponse(() => {
        const result = runtime.vaultService.getFileSystem().importImage({ folderPath, sourcePath });
        runtime.emitVaultChanged();
        return jsonResponse(result, 201);
      });
    }
    const folderPath = decodeHeaderValue(auth.request.headers["x-xtwork-folder-path"]);
    const fileName = decodeHeaderValue(auth.request.headers["x-xtwork-file-name"]);
    if (!fileName) return errorResponse("缺少 x-xtwork-file-name 请求头", 400);
    const bufferOpt = yield* auth.request.arrayBuffer.pipe(
      Effect.provideService(HttpServerRequest.MaxBodySize, ByteSize.mebibytes(20)),
      Effect.option,
    );
    if (Option.isNone(bufferOpt)) return errorResponse("图片超过 20 MB 导入上限", 413);
    return yield* domainResponse(() => {
      const result = runtime.vaultService.getFileSystem().importImageBytes({
        folderPath,
        fileName,
        bytes: Buffer.from(bufferOpt.value),
      });
      runtime.emitVaultChanged();
      return jsonResponse(result, 201);
    });
  });

  const setVaultFocusHandler = Effect.fn("XtworkVault.setFocus")(function* () {
    const auth = yield* authorize(true);
    if (!auth.ok) return auth.response;
    const body = yield* readJsonObject(auth.request, 16);
    if (Option.isNone(body)) return errorResponse("无效的 JSON 请求体", 400);
    const sessionId = optionalString(body.value, "sessionId") || "default";
    const focusRaw = body.value.focus;
    return yield* domainResponse(() => {
      if (focusRaw === null || focusRaw === undefined) {
        runtime.vaultService.setUserContext(sessionId, null);
        return jsonResponse({ focus: null });
      }
      if (!isRecord(focusRaw)) return errorResponse("无效的 focus 结构", 400);
      const focus: VaultFocus = {
        kind: focusRaw.kind === "folder" ? "folder" : "file",
        relativePath: optionalString(focusRaw, "relativePath") ?? "",
        sequence: optionalNumber(focusRaw, "sequence") ?? 0,
      };
      runtime.vaultService.setUserContext(sessionId, focus);
      return jsonResponse({ context: runtime.vaultService.getUserContext(sessionId) });
    });
  });

  const getVaultFocusHandler = Effect.fn("XtworkVault.getFocus")(function* () {
    const auth = yield* authorize(false);
    if (!auth.ok) return auth.response;
    const url = requestUrl(auth.request);
    const sessionId = Option.isSome(url) ? url.value.searchParams.get("sessionId") : null;
    const context = sessionId
      ? runtime.vaultService.getUserContext(sessionId)
      : runtime.vaultService.getLatestUserContext();
    return jsonResponse({ context });
  });

  const importElectronVaultHandler = Effect.fn("XtworkImport.vault")(function* () {
    const auth = yield* authorize(true);
    if (!auth.ok) return auth.response;
    const body = yield* readJsonObject(auth.request, 16);
    if (Option.isNone(body)) return errorResponse("无效的 JSON 请求体", 400);
    const sourceDir = optionalString(body.value, "sourceDir");
    if (!sourceDir) return errorResponse("缺少 sourceDir", 400);
    const expectedRootPath = optionalString(body.value, "expectedRootPath");
    if (!expectedRootPath) return errorResponse("请先确认要连接的本机笔记库文件夹路径", 400);
    return yield* domainResponse(() => {
      const result = importElectronVault({
        vaultService: runtime.vaultService,
        sourceDir,
        expectedRootPath,
      });
      return jsonResponse(result);
    });
  });

  return Layer.mergeAll(
    HttpRouter.add("GET", "/api/xtwork/calendar/events", listEvents()),
    HttpRouter.add("POST", "/api/xtwork/calendar/events", createEvent()),
    HttpRouter.add("PATCH", "/api/xtwork/calendar/events/:id", updateEvent()),
    HttpRouter.add("DELETE", "/api/xtwork/calendar/events/:id", deleteEvent()),
    HttpRouter.add("GET", "/api/xtwork/calendar/groups", listGroups()),
    HttpRouter.add("POST", "/api/xtwork/calendar/groups", createGroup()),
    HttpRouter.add("PATCH", "/api/xtwork/calendar/groups/:id", updateGroup()),
    HttpRouter.add("DELETE", "/api/xtwork/calendar/groups/:id", deleteGroup()),
    HttpRouter.add("GET", "/api/xtwork/calendar/tags", listTags()),
    HttpRouter.add("POST", "/api/xtwork/calendar/tags", createTag()),
    HttpRouter.add("PATCH", "/api/xtwork/calendar/tags/:id", updateTag()),
    HttpRouter.add("DELETE", "/api/xtwork/calendar/tags/:id", deleteTag()),
    HttpRouter.add("GET", "/api/xtwork/calendar/reminders/active", listActiveReminders()),
    HttpRouter.add("POST", "/api/xtwork/calendar/reminders", createReminder()),
    HttpRouter.add("PATCH", "/api/xtwork/calendar/reminders/:id", updateReminder()),
    HttpRouter.add("POST", "/api/xtwork/calendar/reminders/:id/acknowledge", acknowledgeReminder()),
    HttpRouter.add("POST", "/api/xtwork/calendar/reminders/:id/snooze", snoozeReminder()),
    HttpRouter.add("DELETE", "/api/xtwork/calendar/reminders/:id", deleteReminder()),
    HttpRouter.add("GET", "/api/xtwork/calendar/native/status", nativeStatus()),
    HttpRouter.add("POST", "/api/xtwork/calendar/native/request-access", nativeRequestAccess()),
    HttpRouter.add("POST", "/api/xtwork/calendar/native/open-privacy-settings", nativeOpenPrivacy()),
    HttpRouter.add("GET", "/api/xtwork/calendar/native/targets", nativeTargets()),
    HttpRouter.add("GET", "/api/xtwork/calendar/native/profiles", listSyncProfiles()),
    HttpRouter.add("POST", "/api/xtwork/calendar/native/profiles", saveSyncProfile()),
    HttpRouter.add("GET", "/api/xtwork/calendar/native/connections", listNativeConnections()),
    HttpRouter.add("POST", "/api/xtwork/calendar/native/connections", connectNativeConnection()),
    HttpRouter.add(
      "DELETE",
      "/api/xtwork/calendar/native/connections/:id",
      disconnectNativeConnection(),
    ),
    HttpRouter.add("GET", "/api/xtwork/calendar/native/conflicts", listNativeConflicts()),
    HttpRouter.add(
      "POST",
      "/api/xtwork/calendar/native/conflicts/:id/resolve",
      resolveNativeConflict(),
    ),
    HttpRouter.add("POST", "/api/xtwork/calendar/native/sync", triggerNativeSync()),
    HttpRouter.add("POST", "/api/xtwork/calendar/native/changed", notifyNativeChanged()),
    HttpRouter.add("GET", "/api/xtwork/calendar/import-electron/sources", listElectronSources()),
    HttpRouter.add("POST", "/api/xtwork/calendar/import-electron", importElectronCalendarHandler()),
    HttpRouter.add("GET", "/api/xtwork/vault/config", getVaultConfigHandler()),
    HttpRouter.add("PATCH", "/api/xtwork/vault/config", updateVaultConfigHandler()),
    HttpRouter.add("POST", "/api/xtwork/vault/select-default", selectDefaultVaultHandler()),
    HttpRouter.add("GET", "/api/xtwork/vault/candidates", listVaultCandidatesHandler()),
    HttpRouter.add("POST", "/api/xtwork/vault/select", selectVaultHandler()),
    HttpRouter.add("POST", "/api/xtwork/vault/authorize-candidate", authorizeCandidateHandler()),
    HttpRouter.add("GET", "/api/xtwork/vault/files", listVaultFilesHandler()),
    HttpRouter.add("GET", "/api/xtwork/vault/search", searchVaultHandler()),
    HttpRouter.add("GET", "/api/xtwork/vault/file", readVaultFileHandler()),
    HttpRouter.add("PUT", "/api/xtwork/vault/file", writeVaultFileHandler()),
    HttpRouter.add("POST", "/api/xtwork/vault/untitled", createUntitledHandler()),
    HttpRouter.add("POST", "/api/xtwork/vault/folder", createFolderHandler()),
    HttpRouter.add("POST", "/api/xtwork/vault/rename", renameVaultFileHandler()),
    HttpRouter.add("DELETE", "/api/xtwork/vault/file", deleteVaultFileHandler()),
    HttpRouter.add("GET", "/api/xtwork/vault/media", getVaultMediaHandler()),
    HttpRouter.add("GET", "/api/xtwork/vault/image", getVaultImageHandler()),
    HttpRouter.add("POST", "/api/xtwork/vault/images/paste", pasteVaultImageHandler()),
    HttpRouter.add("POST", "/api/xtwork/vault/images/import", importVaultImageHandler()),
    HttpRouter.add("POST", "/api/xtwork/vault/focus", setVaultFocusHandler()),
    HttpRouter.add("GET", "/api/xtwork/vault/focus", getVaultFocusHandler()),
    HttpRouter.add("GET", "/api/xtwork/vault/import-electron/sources", listElectronSources()),
    HttpRouter.add("POST", "/api/xtwork/vault/import-electron", importElectronVaultHandler()),
  );
}
