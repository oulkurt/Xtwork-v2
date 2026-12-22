import type { ToolJson } from "effect/ai/McpSchema";
import type { PluginTool, PluginToolDetail } from "../mcp/XtworkPluginHost.ts";
import {
  assertExternalPlanningWriteAllowed,
  assertPlanningDeleteAllowed,
  resolvePlanningDeletionPermission,
  type PlanningTriggerSource,
} from "./planningPermissionPolicy.ts";
import type { PlanningVaultRuntime } from "./planningVaultRuntime.ts";

export interface FirstPartyToolSpec extends PluginTool {
  readonly pluginId: "calendar" | "obsidian";
  readonly destructiveHint?: boolean;
  readonly openWorldHint?: boolean;
}

export interface FirstPartyToolInvokeContext {
  readonly threadId: string;
  readonly runId?: string;
  readonly operationKey?: string;
  readonly signal?: AbortSignal;
  readonly triggeredBy?: PlanningTriggerSource;
  readonly requestApproval: (
    pluginId: string,
    toolName: string,
    input: unknown,
  ) => Promise<void>;
}

const CALENDAR_TOOL_SPECS: ReadonlyArray<FirstPartyToolSpec> = [
  {
    pluginId: "calendar",
    name: "calendar__list",
    title: "列出日程",
    description: "按可选时间范围列出本地及已连接系统日历的日程事件。",
    readOnly: true,
    inputSchema: {
      type: "object",
      properties: {
        from: { type: "number", description: "起始时间戳（毫秒）" },
        to: { type: "number", description: "截止时间戳（毫秒）" },
        limit: { type: "integer", minimum: 1, maximum: 500 },
      },
    } as ToolJson,
  },
  {
    pluginId: "calendar",
    name: "calendar__get",
    title: "获取日程详情",
    description: "按 ID 获取单个日程事件详情、分组、标签与提醒列表。",
    readOnly: true,
    inputSchema: {
      type: "object",
      required: ["id"],
      properties: {
        id: { type: "string" },
      },
    } as ToolJson,
  },
  {
    pluginId: "calendar",
    name: "calendar__create",
    title: "创建日程",
    description: "创建一个新的日程事件，可选设置结束时间、全天标记、分组、标签、提醒和关联待办 ID。",
    inputSchema: {
      type: "object",
      required: ["title", "startAt"],
      properties: {
        title: { type: "string" },
        notes: { type: "string" },
        startAt: { type: "number" },
        endAt: { type: "number" },
        allDay: { type: "boolean" },
        groupId: { type: "string" },
        tagIds: { type: "array", items: { type: "string" } },
        reminders: {
          type: "array",
          items: { type: "object", required: ["triggerAt"], properties: { triggerAt: { type: "number" } } },
        },
        workspaceId: { type: "string" },
        todoId: { type: "string" },
      },
    } as ToolJson,
  },
  {
    pluginId: "calendar",
    name: "calendar__update",
    title: "更新日程",
    description: "更新已有日程的标题、时间、备注、分组、标签或关联待办，支持 expectedUpdatedAt 并发校验。",
    inputSchema: {
      type: "object",
      required: ["id"],
      properties: {
        id: { type: "string" },
        title: { type: "string" },
        notes: { type: "string" },
        startAt: { type: "number" },
        endAt: { type: ["number", "null"] },
        allDay: { type: "boolean" },
        groupId: { type: ["string", "null"] },
        tagIds: { type: "array", items: { type: "string" } },
        workspaceId: { type: ["string", "null"] },
        todoId: { type: ["string", "null"] },
        expectedUpdatedAt: { type: "number" },
      },
    } as ToolJson,
  },
  {
    pluginId: "calendar",
    name: "calendar__delete",
    title: "删除日程",
    description: "删除指定 ID 的日程事件及其关联提醒。",
    destructiveHint: true,
    inputSchema: {
      type: "object",
      required: ["id"],
      properties: {
        id: { type: "string" },
      },
    } as ToolJson,
  },
  {
    pluginId: "calendar",
    name: "calendar__list_groups",
    title: "列出日程分组",
    description: "列出所有日程分组及排序与颜色。",
    readOnly: true,
    inputSchema: {
      type: "object",
      properties: {
        scope: { type: "string", enum: ["calendar", "todo"] },
      },
    } as ToolJson,
  },
  {
    pluginId: "calendar",
    name: "calendar__create_group",
    title: "创建日程分组",
    description: "创建新的日程分组。",
    inputSchema: {
      type: "object",
      required: ["name"],
      properties: {
        name: { type: "string" },
        color: { type: "string" },
        sortOrder: { type: "integer" },
        scope: { type: "string", enum: ["calendar", "todo"] },
      },
    } as ToolJson,
  },
  {
    pluginId: "calendar",
    name: "calendar__update_group",
    title: "更新日程分组",
    description: "修改日程分组的名称、颜色或排序。",
    inputSchema: {
      type: "object",
      required: ["id"],
      properties: {
        id: { type: "string" },
        name: { type: "string" },
        color: { type: ["string", "null"] },
        sortOrder: { type: "integer" },
        scope: { type: "string", enum: ["calendar", "todo"] },
      },
    } as ToolJson,
  },
  {
    pluginId: "calendar",
    name: "calendar__delete_group",
    title: "删除日程分组",
    description: "删除日程分组（需要用户确认；关联日程会被保留并解除分组归属）。",
    confirm: true,
    destructiveHint: true,
    inputSchema: {
      type: "object",
      required: ["id"],
      properties: {
        id: { type: "string" },
        scope: { type: "string", enum: ["calendar", "todo"] },
      },
    } as ToolJson,
  },
  {
    pluginId: "calendar",
    name: "calendar__list_tags",
    title: "列出标签",
    description: "列出所有日程与规划标签。",
    readOnly: true,
    inputSchema: {
      type: "object",
      properties: {},
    } as ToolJson,
  },
  {
    pluginId: "calendar",
    name: "calendar__create_tag",
    title: "创建标签",
    description: "创建一个新标签。",
    inputSchema: {
      type: "object",
      required: ["name"],
      properties: {
        name: { type: "string" },
        color: { type: "string" },
      },
    } as ToolJson,
  },
  {
    pluginId: "calendar",
    name: "calendar__update_tag",
    title: "更新标签",
    description: "修改已有标签的名称或颜色。",
    inputSchema: {
      type: "object",
      required: ["id"],
      properties: {
        id: { type: "string" },
        name: { type: "string" },
        color: { type: ["string", "null"] },
      },
    } as ToolJson,
  },
  {
    pluginId: "calendar",
    name: "calendar__delete_tag",
    title: "删除标签",
    description: "删除指定标签（需要用户确认）。",
    confirm: true,
    destructiveHint: true,
    inputSchema: {
      type: "object",
      required: ["id"],
      properties: {
        id: { type: "string" },
      },
    } as ToolJson,
  },
  {
    pluginId: "calendar",
    name: "calendar__list_active_reminders",
    title: "列出到期提醒",
    description: "列出当前已到期且待确认的日程与规划提醒。",
    readOnly: true,
    inputSchema: {
      type: "object",
      properties: {},
    } as ToolJson,
  },
  {
    pluginId: "calendar",
    name: "calendar__create_reminder",
    title: "创建日程提醒",
    description: "为指定日程添加一个新的手动提醒时间。",
    inputSchema: {
      type: "object",
      required: ["targetId", "triggerAt"],
      properties: {
        targetType: { type: "string", enum: ["calendar_event", "todo"] },
        targetId: { type: "string" },
        triggerAt: { type: "number" },
      },
    } as ToolJson,
  },
  {
    pluginId: "calendar",
    name: "calendar__update_reminder",
    title: "修改提醒时间",
    description: "更新待处理提醒的触发时间戳。",
    inputSchema: {
      type: "object",
      required: ["id", "triggerAt"],
      properties: {
        id: { type: "string" },
        triggerAt: { type: "number" },
      },
    } as ToolJson,
  },
  {
    pluginId: "calendar",
    name: "calendar__acknowledge_reminder",
    title: "确认提醒",
    description: "将指定到期提醒标记为已确认。",
    inputSchema: {
      type: "object",
      required: ["id"],
      properties: {
        id: { type: "string" },
      },
    } as ToolJson,
  },
  {
    pluginId: "calendar",
    name: "calendar__snooze_reminder",
    title: "推迟提醒",
    description: "将指定提醒推迟 1 到 10080 分钟。",
    inputSchema: {
      type: "object",
      required: ["id", "minutes"],
      properties: {
        id: { type: "string" },
        minutes: { type: "integer", minimum: 1, maximum: 10080 },
      },
    } as ToolJson,
  },
  {
    pluginId: "calendar",
    name: "calendar__delete_reminder",
    title: "删除提醒",
    description: "删除指定提醒（需要用户确认）。",
    confirm: true,
    destructiveHint: true,
    inputSchema: {
      type: "object",
      required: ["id"],
      properties: {
        id: { type: "string" },
      },
    } as ToolJson,
  },
];

const OBSIDIAN_TOOL_SPECS: ReadonlyArray<FirstPartyToolSpec> = [
  {
    pluginId: "obsidian",
    name: "obsidian__list",
    title: "列出笔记与文件夹",
    description: "列出当前已授权 Obsidian Vault 中的所有可见文件夹、Markdown 笔记与图片。",
    readOnly: true,
    inputSchema: {
      type: "object",
      properties: {
        folderPath: { type: "string", description: "可选前缀过滤目录" },
      },
    } as ToolJson,
  },
  {
    pluginId: "obsidian",
    name: "obsidian__search",
    title: "搜索笔记",
    description: "在当前 Vault 的 Markdown 笔记中全文搜索关键词并返回匹配片段。",
    readOnly: true,
    inputSchema: {
      type: "object",
      required: ["query"],
      properties: {
        query: { type: "string" },
        limit: { type: "integer", minimum: 1, maximum: 100 },
      },
    } as ToolJson,
  },
  {
    pluginId: "obsidian",
    name: "obsidian__read",
    title: "读取笔记",
    description: "读取当前 Vault 中指定相对路径 Markdown 笔记内容与 SHA-256 指纹。",
    readOnly: true,
    inputSchema: {
      type: "object",
      required: ["relativePath"],
      properties: {
        relativePath: { type: "string" },
        path: { type: "string" },
      },
    } as ToolJson,
  },
  {
    pluginId: "obsidian",
    name: "obsidian__write",
    title: "写入笔记",
    description: "写入或覆盖 Vault 中的 Markdown 笔记（需开启 Vault Agent 写入权限，支持 expectedSha256 并发校验）。",
    inputSchema: {
      type: "object",
      required: ["content"],
      properties: {
        relativePath: { type: "string" },
        path: { type: "string" },
        content: { type: "string" },
        expectedSha256: { type: "string" },
        createOnly: { type: "boolean" },
      },
    } as ToolJson,
  },
  {
    pluginId: "obsidian",
    name: "obsidian__create",
    title: "新建笔记",
    description: "在 Vault 指定路径或 Inbox 中新建 Markdown 笔记（需开启 Vault Agent 写入权限）。",
    inputSchema: {
      type: "object",
      properties: {
        relativePath: { type: "string" },
        folderPath: { type: "string" },
        content: { type: "string" },
      },
    } as ToolJson,
  },
  {
    pluginId: "obsidian",
    name: "obsidian__create_folder",
    title: "新建文件夹",
    description: "在 Vault 中新建子文件夹（需开启 Vault Agent 写入权限）。",
    inputSchema: {
      type: "object",
      required: ["relativePath"],
      properties: {
        relativePath: { type: "string" },
      },
    } as ToolJson,
  },
  {
    pluginId: "obsidian",
    name: "obsidian__rename",
    title: "重命名笔记",
    description: "在同一目录下重命名 Vault Markdown 笔记（需开启 Vault Agent 写入权限，支持 expectedSha256 校验）。",
    inputSchema: {
      type: "object",
      required: ["relativePath", "name"],
      properties: {
        relativePath: { type: "string" },
        name: { type: "string" },
        expectedSha256: { type: "string" },
      },
    } as ToolJson,
  },
  {
    pluginId: "obsidian",
    name: "obsidian__delete",
    title: "删除笔记或图片",
    description: "删除 Vault 中的 Markdown 笔记或图片（需开启 Vault Agent 写入权限并经用户确认）。",
    confirm: true,
    destructiveHint: true,
    inputSchema: {
      type: "object",
      required: ["relativePath"],
      properties: {
        relativePath: { type: "string" },
        expectedSha256: { type: "string" },
      },
    } as ToolJson,
  },
];

export const FIRST_PARTY_PLANNING_VAULT_TOOLS: ReadonlyArray<FirstPartyToolSpec> = [
  ...CALENDAR_TOOL_SPECS,
  ...OBSIDIAN_TOOL_SPECS,
];

export function isFirstPartyPlanningVaultTool(name: string): boolean {
  return name.startsWith("calendar__") || name.startsWith("obsidian__");
}

export function getFirstPartyToolDetails(
  pluginId: "calendar" | "obsidian",
): ReadonlyArray<PluginToolDetail> {
  const source = pluginId === "calendar" ? CALENDAR_TOOL_SPECS : OBSIDIAN_TOOL_SPECS;
  return source.map((spec) => ({
    name: spec.name,
    title: spec.title,
    description: spec.description,
    ...(spec.confirm ? { confirm: true } : {}),
    ...(spec.readOnly ? { readOnly: true } : {}),
  }));
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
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

function assertVaultAgentWriteAllowed(runtime: PlanningVaultRuntime): void {
  const config = runtime.vaultService.getConfig();
  if (!config) {
    throw new Error("尚未选择 Vault，请先在 Obsidian 笔记页面或设置中选择 Vault 目录。");
  }
  if (!config.allowAgentWrites) {
    throw new Error(
      "当前 Vault 未开启 Agent 写入权限（allowAgentWrites=false）。请在 Obsidian 笔记页面或插件设置中开启后再试。",
    );
  }
}

export async function invokeFirstPartyPlanningVaultTool(
  runtime: PlanningVaultRuntime,
  toolName: string,
  rawInput: unknown,
  ctx: FirstPartyToolInvokeContext,
): Promise<unknown> {
  const args = asRecord(rawInput);

  if (toolName.startsWith("calendar__")) {
    if (!runtime.isCalendarEnabled()) {
      throw new Error("日程功能当前已关闭。");
    }
    const store = runtime.store;
    switch (toolName) {
      case "calendar__list":
        return {
          events: store.listCalendarEvents({
            from: optionalNumber(args, "from"),
            to: optionalNumber(args, "to"),
            limit: optionalNumber(args, "limit"),
          }),
        };
      case "calendar__get": {
        const id = optionalString(args, "id");
        if (!id) throw new Error("缺少日程 id");
        const event = store.getCalendarEvent(id);
        if (!event) throw new Error("日程不存在");
        return { event };
      }
      case "calendar__create": {
        if (ctx.signal?.aborted) {
          throw new Error("The plugin tool call was canceled.");
        }
        const title = optionalString(args, "title");
        const startAt = optionalNumber(args, "startAt");
        if (!title || startAt === undefined) throw new Error("缺少 title 或 startAt");
        const remindersRaw = Array.isArray(args.reminders) ? args.reminders : undefined;
        const reminders = remindersRaw?.flatMap((item) => {
          const rec = asRecord(item);
          const triggerAt = optionalNumber(rec, "triggerAt");
          return triggerAt !== undefined ? [{ triggerAt }] : [];
        });
        const createInput = {
          title,
          notes: optionalString(args, "notes"),
          startAt,
          endAt: optionalNumber(args, "endAt"),
          allDay: typeof args.allDay === "boolean" ? args.allDay : undefined,
          groupId: optionalString(args, "groupId"),
          tagIds: optionalStringArray(args, "tagIds"),
          reminders,
          workspaceId: optionalString(args, "workspaceId"),
          todoId: optionalString(args, "todoId"),
        };
        const operationKey = ctx.operationKey?.trim() || undefined;
        const { event, replayed } = operationKey
          ? store.createCalendarEventIdempotent(createInput, {
              threadId: ctx.threadId,
              operationKey,
            })
          : { event: store.createCalendarEvent(createInput), replayed: false };
        if (!replayed) {
          runtime.emitPlanningChanged(["calendar_events", "reminders"]);
          runtime.syncCoordinator.notifyLocalChanged();
        }
        return { event };
      }
      case "calendar__update": {
        const id = optionalString(args, "id");
        if (!id) throw new Error("缺少日程 id");
        const existing = store.getCalendarEvent(id);
        if (!existing) throw new Error("日程不存在");
        const isExternal = Boolean(existing.nativeOrigin);
        assertExternalPlanningWriteAllowed(ctx.triggeredBy, isExternal);
        if (existing.nativeOrigin && !existing.nativeOrigin.canWrite) {
          throw new Error("该系统集合为只读，不能在小瞳 Work 中修改或删除");
        }
        if (isExternal) {
          await ctx.requestApproval("calendar", toolName, args);
          if (!runtime.isCalendarEnabled()) {
            throw new Error("日程功能当前已关闭。");
          }
          const refreshed = store.getCalendarEvent(id);
          if (!refreshed) throw new Error("日程不存在");
          if (refreshed.nativeOrigin && !refreshed.nativeOrigin.canWrite) {
            throw new Error("该系统集合为只读，不能在小瞳 Work 中修改或删除");
          }
        }
        const updated = store.updateCalendarEvent({
          id,
          title: optionalString(args, "title"),
          notes: optionalString(args, "notes"),
          startAt: optionalNumber(args, "startAt"),
          endAt: optionalNullableNumber(args, "endAt"),
          allDay: typeof args.allDay === "boolean" ? args.allDay : undefined,
          groupId: optionalNullableString(args, "groupId"),
          tagIds: optionalStringArray(args, "tagIds"),
          workspaceId: optionalNullableString(args, "workspaceId"),
          todoId: optionalNullableString(args, "todoId"),
          expectedUpdatedAt: optionalNumber(args, "expectedUpdatedAt"),
        });
        if (!updated) throw new Error("日程不存在");
        runtime.emitPlanningChanged(["calendar_events"]);
        runtime.syncCoordinator.notifyLocalChanged();
        return { event: updated };
      }
      case "calendar__delete": {
        assertPlanningDeleteAllowed(ctx.triggeredBy);
        const id = optionalString(args, "id");
        if (!id) throw new Error("缺少日程 id");
        const existing = store.getCalendarEvent(id);
        if (!existing) return { deleted: false };
        const isExternal = Boolean(existing.nativeOrigin);
        assertExternalPlanningWriteAllowed(ctx.triggeredBy, isExternal);
        if (existing.nativeOrigin && !existing.nativeOrigin.canWrite) {
          throw new Error("该系统集合为只读，不能在小瞳 Work 中修改或删除");
        }
        const decision = resolvePlanningDeletionPermission(toolName, "auto", ctx.triggeredBy);
        if (decision === "deny-unattended") {
          throw new Error("定时任务和协作子 Agent 不能删除本地规划数据，请由用户主会话发起并确认。");
        }
        if (isExternal || decision === "require-single-approval") {
          await ctx.requestApproval("calendar", toolName, { id, title: existing.title });
          if (!runtime.isCalendarEnabled()) {
            throw new Error("日程功能当前已关闭。");
          }
          const refreshed = store.getCalendarEvent(id);
          if (!refreshed) return { deleted: false };
          if (refreshed.nativeOrigin && !refreshed.nativeOrigin.canWrite) {
            throw new Error("该系统集合为只读，不能在小瞳 Work 中修改或删除");
          }
        }
        const deleted = store.deleteCalendarEvent(id);
        if (deleted) {
          runtime.emitPlanningChanged(["calendar_events", "reminders"]);
          runtime.syncCoordinator.notifyLocalChanged();
        }
        return { deleted };
      }
      case "calendar__list_groups": {
        const scope = args.scope === "todo" ? "todo" : "calendar";
        return { groups: store.listPlanningGroups(scope) };
      }
      case "calendar__create_group": {
        const name = optionalString(args, "name");
        if (!name) throw new Error("缺少分组名称");
        const scope = args.scope === "todo" ? "todo" : "calendar";
        const group = store.createPlanningGroup({
          scope,
          name,
          color: optionalString(args, "color"),
          sortOrder: optionalNumber(args, "sortOrder"),
        });
        runtime.emitPlanningChanged([scope === "todo" ? "todo_groups" : "calendar_groups"]);
        return { group };
      }
      case "calendar__update_group": {
        const id = optionalString(args, "id");
        if (!id) throw new Error("缺少分组 id");
        const scope = args.scope === "todo" ? "todo" : "calendar";
        const group = store.updatePlanningGroup({
          id,
          scope,
          name: optionalString(args, "name"),
          color: optionalNullableString(args, "color"),
          sortOrder: optionalNumber(args, "sortOrder"),
        });
        if (!group) throw new Error("分组不存在");
        runtime.emitPlanningChanged([scope === "todo" ? "todo_groups" : "calendar_groups"]);
        return { group };
      }
      case "calendar__delete_group": {
        assertPlanningDeleteAllowed(ctx.triggeredBy);
        const id = optionalString(args, "id");
        if (!id) throw new Error("缺少分组 id");
        const scope = args.scope === "todo" ? "todo" : "calendar";
        await ctx.requestApproval("calendar", toolName, { id, scope });
        if (!runtime.isCalendarEnabled()) {
          throw new Error("日程功能当前已关闭。");
        }
        const deleted = store.deletePlanningGroup(scope, id);
        if (deleted) {
          runtime.emitPlanningChanged([
            scope === "todo" ? "todo_groups" : "calendar_groups",
            scope === "todo" ? "todos" : "calendar_events",
          ]);
        }
        return { deleted };
      }
      case "calendar__list_tags":
        return { tags: store.listPlanningTags() };
      case "calendar__create_tag": {
        const name = optionalString(args, "name");
        if (!name) throw new Error("缺少标签名称");
        const tag = store.createPlanningTag({ name, color: optionalString(args, "color") });
        runtime.emitPlanningChanged(["tags"]);
        return { tag };
      }
      case "calendar__update_tag": {
        const id = optionalString(args, "id");
        if (!id) throw new Error("缺少标签 id");
        const tag = store.updatePlanningTag({
          id,
          name: optionalString(args, "name"),
          color: optionalNullableString(args, "color"),
        });
        if (!tag) throw new Error("标签不存在");
        runtime.emitPlanningChanged(["tags"]);
        return { tag };
      }
      case "calendar__delete_tag": {
        assertPlanningDeleteAllowed(ctx.triggeredBy);
        const id = optionalString(args, "id");
        if (!id) throw new Error("缺少标签 id");
        await ctx.requestApproval("calendar", toolName, { id });
        if (!runtime.isCalendarEnabled()) {
          throw new Error("日程功能当前已关闭。");
        }
        const deleted = store.deletePlanningTag(id);
        if (deleted) runtime.emitPlanningChanged(["tags", "calendar_events"]);
        return { deleted };
      }
      case "calendar__list_active_reminders":
        return { reminders: store.listActivePlanningReminders() };
      case "calendar__create_reminder": {
        const targetId = optionalString(args, "targetId");
        const triggerAt = optionalNumber(args, "triggerAt");
        if (!targetId || triggerAt === undefined) throw new Error("缺少 targetId 或 triggerAt");
        const targetType = args.targetType === "todo" ? "todo" : "calendar_event";
        const reminder = store.createPlanningReminder({ targetType, targetId, triggerAt });
        runtime.emitPlanningChanged(["reminders", "calendar_events"]);
        return { reminder };
      }
      case "calendar__update_reminder": {
        const id = optionalString(args, "id");
        const triggerAt = optionalNumber(args, "triggerAt");
        if (!id || triggerAt === undefined) throw new Error("缺少 id 或 triggerAt");
        const reminder = store.updatePlanningReminder(id, triggerAt);
        if (!reminder) throw new Error("提醒不存在或已完成");
        runtime.emitPlanningChanged(["reminders", "calendar_events"]);
        return { reminder };
      }
      case "calendar__acknowledge_reminder": {
        const id = optionalString(args, "id");
        if (!id) throw new Error("缺少提醒 id");
        const reminder = store.acknowledgePlanningReminder(id);
        if (!reminder) throw new Error("提醒不存在或已处理");
        runtime.emitPlanningChanged(["reminders"]);
        return { reminder };
      }
      case "calendar__snooze_reminder": {
        const id = optionalString(args, "id");
        const minutes = optionalNumber(args, "minutes");
        if (!id || minutes === undefined) throw new Error("缺少 id 或 minutes");
        const reminder = store.snoozePlanningReminder(id, minutes);
        if (!reminder) throw new Error("提醒不存在或已处理");
        runtime.emitPlanningChanged(["reminders"]);
        return { reminder };
      }
      case "calendar__delete_reminder": {
        assertPlanningDeleteAllowed(ctx.triggeredBy);
        const id = optionalString(args, "id");
        if (!id) throw new Error("缺少提醒 id");
        await ctx.requestApproval("calendar", toolName, { id });
        if (!runtime.isCalendarEnabled()) {
          throw new Error("日程功能当前已关闭。");
        }
        const deleted = store.deletePlanningReminder(id);
        if (deleted) runtime.emitPlanningChanged(["reminders", "calendar_events"]);
        return { deleted };
      }
      default:
        throw new Error(`未知日程工具: ${toolName}`);
    }
  }

  if (toolName.startsWith("obsidian__")) {
    if (!runtime.isObsidianEnabled()) {
      throw new Error("Obsidian 笔记功能当前已关闭。");
    }
    const vaultService = runtime.vaultService;
    switch (toolName) {
      case "obsidian__list": {
        const fs = vaultService.getFileSystem();
        const prefix = optionalString(args, "folderPath")?.trim().replace(/\/+$/, "");
        const entries = fs.listFiles().filter((entry) => {
          if (!prefix) return true;
          return entry.relativePath === prefix || entry.relativePath.startsWith(`${prefix}/`);
        });
        return {
          summary: vaultService.getSummary(),
          entries,
        };
      }
      case "obsidian__search": {
        const query = optionalString(args, "query") ?? "";
        const limit = optionalNumber(args, "limit") ?? 30;
        const fs = vaultService.getFileSystem();
        return {
          hits: fs.searchNotes(query, limit),
        };
      }
      case "obsidian__read": {
        const relativePath = optionalString(args, "relativePath") ?? optionalString(args, "path");
        if (!relativePath) throw new Error("缺少 relativePath");
        const note = vaultService.getFileSystem().readFile(relativePath);
        return {
          ...note,
          untrustedReference: true,
        };
      }
      case "obsidian__write": {
        assertVaultAgentWriteAllowed(runtime);
        const relativePath = optionalString(args, "relativePath") ?? optionalString(args, "path");
        const content = optionalString(args, "content");
        if (!relativePath || content === undefined) throw new Error("缺少 relativePath 或 content");
        const result = vaultService.getFileSystem().writeFile({
          relativePath,
          content,
          expectedSha256: optionalString(args, "expectedSha256"),
          createOnly: args.createOnly === true,
        });
        if (result.ok) runtime.emitVaultChanged();
        return result;
      }
      case "obsidian__create": {
        assertVaultAgentWriteAllowed(runtime);
        const relativePath = optionalString(args, "relativePath");
        const folderPath = optionalString(args, "folderPath");
        const content = optionalString(args, "content") ?? "";
        const fs = vaultService.getFileSystem();
        const result = relativePath
          ? fs.writeFile({ relativePath, content, createOnly: true })
          : folderPath !== undefined
            ? fs.createUntitledNoteInFolder(folderPath, content)
            : fs.createUntitledNote(vaultService.getConfig()!.inboxPath, content);
        if (result.ok) runtime.emitVaultChanged();
        return result;
      }
      case "obsidian__create_folder": {
        assertVaultAgentWriteAllowed(runtime);
        const relativePath = optionalString(args, "relativePath");
        if (!relativePath) throw new Error("缺少 relativePath");
        vaultService.getFileSystem().createFolder(relativePath);
        runtime.emitVaultChanged();
        return { created: true, relativePath };
      }
      case "obsidian__rename": {
        assertVaultAgentWriteAllowed(runtime);
        const relativePath = optionalString(args, "relativePath");
        const name = optionalString(args, "name");
        if (!relativePath || !name) throw new Error("缺少 relativePath 或 name");
        const renamed = vaultService.getFileSystem().renameFile({
          relativePath,
          name,
          expectedSha256: optionalString(args, "expectedSha256"),
        });
        runtime.emitVaultChanged();
        return { note: renamed };
      }
      case "obsidian__delete": {
        assertVaultAgentWriteAllowed(runtime);
        const relativePath = optionalString(args, "relativePath");
        if (!relativePath) throw new Error("缺少 relativePath");
        await ctx.requestApproval("obsidian", toolName, { relativePath });
        if (!runtime.isObsidianEnabled()) {
          throw new Error("Obsidian 笔记功能当前已关闭。");
        }
        assertVaultAgentWriteAllowed(runtime);
        vaultService.getFileSystem().deleteFile({
          relativePath,
          expectedSha256: optionalString(args, "expectedSha256"),
        });
        runtime.emitVaultChanged();
        return { deleted: true, relativePath };
      }
      default:
        throw new Error(`未知 Obsidian 工具: ${toolName}`);
    }
  }

  throw new Error(`未知工具: ${toolName}`);
}
