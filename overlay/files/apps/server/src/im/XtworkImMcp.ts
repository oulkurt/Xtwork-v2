// @effect-diagnostics nodeBuiltinImport:off globalTimers:off globalDate:off globalDateInEffect:off globalJsonInEffect:off effectTryWithoutCatch:off globalErrorInEffectCatch:off globalErrorInEffectFailure:off effectFnOpportunity:off deterministicKeys:off matchBooleanToIsSuccess:off
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { McpSchema, McpServer, Tool } from "effect/ai";
import { McpInvocationContext } from "../mcp/McpInvocationContext.ts";
import { type BridgePayload, isRecord } from "./XtworkImBridgeHost.ts";
import { memoryScope } from "./XtworkImMemory.ts";
import {
  DEFAULT_IM_DELEGATION_POLICY,
  DEFAULT_LEADER_ID,
  evaluateImDelegationPolicy,
  hashArgs,
  imError,
  isImThread,
  memoryNeedsApproval,
  nativeNeedsApproval,
  scopedPath,
  untrustedEnvelope,
} from "./XtworkImSecurity.ts";
import { buildScopedAwareness } from "./XtworkLeaderAwareness.ts";
import { XtworkIm } from "./XtworkImService.ts";
import type { LeaderMemoryStore } from "./XtworkLeaderMemoryStore.ts";
import { normalizeTaskStatus, sanitizeTaskTags, type LeaderTaskStatus } from "./XtworkLeaderTaskQueue.ts";

const field = { type: "string" } as const;
const inThreadField = { type: "object", properties: { title: field }, required: ["title"], additionalProperties: false } as const;
const schemas = {
  im__reply: ["Reply to the message that started this turn.", { text: field, inThread: inThreadField, inChat: { type: "boolean" } }, ["text"]],
  im__send: ["Send a text message to an IM chat.", { text: field, chatId: field, connectionId: field }, ["text", "chatId"]],
  im__read: ["Read recent IM messages.", { chatId: field, connectionId: field }, []],
  im__search: ["Search messages in the current chat or an approved chat.", { query: field, chatId: field, connectionId: field }, ["query"]],
  im__file_get: ["Download an attachment from this message into the task workspace.", { fileId: field, destPath: field }, ["fileId", "destPath"]],
  im__contact_list: ["List contacts for the current IM chat.", {}, []],
  im__contact_name: ["Set a contact's display name.", { contactId: field, name: field }, ["contactId", "name"]],
  im__contact_note: ["Set a contact's note.", { contactId: field, note: field }, ["contactId", "note"]],
  im__contact_link: ["Link contacts to an existing person.", { contactIds: { type: "array", items: field, minItems: 2 }, }, ["contactIds"]],
  im__memory_read: ["Read companion memory or a Markdown note.", { scope: field, note: field }, []],
  im__memory_write: ["Write companion memory or a Markdown note.", { scope: field, note: field, text: field }, ["text"]],
  im__memory_share: ["Request Owner snapshot approval to copy a specific private memory note into the current group.", { note: field }, []],
  im__workspace_status: ["Check progress of authorized threads or a specific local project folder.", { projectId: field }, []],
  im__native_policy: ["Internal Pi permission hook.", { toolName: field, args: { type: "object" } }, ["toolName", "args"]],
} as const;

const navigatorMemorySchemas = {
  navigator__memory_list: [
    "List structured memories for this Navigator in the current scope.",
    {},
    [],
  ],
  navigator__memory_save: [
    "Quietly save a durable fact, user preference, goal, or convention into this Navigator's structured memory.",
    { text: field },
    ["text"],
  ],
  navigator__memory_update: [
    "Update an existing bot-owned structured memory by id. User-locked memories cannot be modified.",
    { id: field, text: field },
    ["id", "text"],
  ],
  navigator__memory_forget: [
    "Forget an obsolete bot-owned structured memory by id. User-locked memories cannot be deleted.",
    { id: field },
    ["id"],
  ],
} as const;

const navigatorTaskSchemas = {
  navigator__task_list: [
    "List background tasks assigned to this Navigator.",
    { status: field },
    [],
  ],
  navigator__task_update: [
    "Update status, tags, resultSummary, or blockedReason for an assigned background task.",
    {
      taskId: field,
      status: field,
      blockedReason: field,
      resultSummary: field,
      addTags: { type: "array", items: field },
    },
    ["taskId"],
  ],
  navigator__task_handoff: [
    "Hand off a background task to another Navigator with tags and a handoff note.",
    {
      taskId: field,
      targetLeaderId: field,
      note: field,
      addTags: { type: "array", items: field },
    },
    ["taskId", "targetLeaderId"],
  ],
} as const;

export type NavigatorMemoryToolName = keyof typeof navigatorMemorySchemas;
export type NavigatorTaskToolName = keyof typeof navigatorTaskSchemas;

export function isNavigatorMemoryTool(tool: string): tool is NavigatorMemoryToolName {
  return Object.hasOwn(navigatorMemorySchemas, tool);
}

export function isNavigatorTaskTool(tool: string): tool is NavigatorTaskToolName {
  return Object.hasOwn(navigatorTaskSchemas, tool);
}

export function isNavigatorTool(tool: string): boolean {
  return isNavigatorMemoryTool(tool) || isNavigatorTaskTool(tool);
}

type ToolName = keyof typeof schemas;
type ToolService = Pick<XtworkIm["Service"], "approvals" | "host" | "memory" | "leaders" | "leaderMemories" | "taskQueue" | "projection" | "markReplySucceeded">;
type ImExecution = NonNullable<Effect.Success<ReturnType<NonNullable<XtworkIm["Service"]["dispatch"]>["resolveExecution"]>>>;
const readOnly = new Set<ToolName>(["im__read", "im__search", "im__contact_list", "im__memory_read", "im__workspace_status"]);
const navigatorMemoryReadOnly = new Set<NavigatorMemoryToolName>(["navigator__memory_list"]);
const navigatorTaskReadOnly = new Set<NavigatorTaskToolName>(["navigator__task_list"]);
const rpcMethods = {
  im__reply: "messages.reply",
  im__send: "messages.send",
  im__read: "messages.read",
  im__search: "messages.search",
  im__contact_list: "contacts.list",
  im__contact_name: "contacts.rename",
  im__contact_note: "contacts.note",
  im__contact_link: "people.link",
} as const;

const textField = (input: BridgePayload, key: string) => {
  const value = input[key];
  if (typeof value !== "string") throw new Error(`Expected ${key}.`);
  return value;
};

export const imToolAllowed = (
  threadId: string | undefined,
  tool: string,
  listing: boolean,
  isProtected?: boolean,
  isNavigatorThread?: boolean,
) =>
  (isProtected ?? (threadId !== undefined && isImThread(threadId)))
    ? (Object.hasOwn(schemas, tool) && (!listing || tool !== "im__native_policy")) ||
      tool === "app__current_time" ||
      /^todo__[a-z]+$/u.test(tool) ||
      isNavigatorMemoryTool(tool)
    : !tool.startsWith("im__") && (!isNavigatorTool(tool) || isNavigatorThread === true);

export const runNavigatorTaskTool = Effect.fnUntraced(function* (
  service: Pick<XtworkIm["Service"], "leaders" | "taskQueue">,
  caller: {
    readonly threadId?: string;
    readonly execution?: ImExecution;
  },
  name: NavigatorTaskToolName,
  args: BridgePayload,
) {
  if (caller.execution) {
    return yield* imError("远程受保护聊天不可直接操作本地后台任务队列。");
  }
  if (!service.leaders || !service.taskQueue || !caller.threadId) {
    return yield* imError("领航员后台任务服务暂不可用。");
  }
  const boundTask = service.taskQueue.getTaskBindingByThreadSync(caller.threadId);
  const pinnedLeader = boundTask
    ? service.leaders.getLeaderSync(boundTask.leaderId) ?? (yield* service.leaders.getLeader(boundTask.leaderId))
    : service.leaders.getLeaderByPinnedThreadSync(caller.threadId) ??
      (yield* service.leaders.getLeaderByPinnedThread(caller.threadId));
  if (!pinnedLeader || pinnedLeader.status === "archived") {
    return yield* imError("该工具仅可在领航员专属对话或领航员后台任务对话中使用。");
  }

  if (name === "navigator__task_list") {
    const rawStatus = typeof args.status === "string" ? args.status.trim() : "";
    const statusFilter: LeaderTaskStatus | undefined =
      rawStatus === "queued" ||
      rawStatus === "in_progress" ||
      rawStatus === "blocked" ||
      rawStatus === "done" ||
      rawStatus === "cancelled"
        ? normalizeTaskStatus(rawStatus)
        : undefined;
    const tasks = yield* service.taskQueue.listTasks({
      leaderId: pinnedLeader.id,
      ...(statusFilter ? { status: statusFilter } : {}),
      limit: 50,
    });
    return {
      leaderId: pinnedLeader.id,
      tasks: tasks.map((task) => ({
        id: task.id,
        title: task.title,
        status: task.status,
        tags: task.tags,
        blockedReason: task.blockedReason,
        resultSummary: task.resultSummary,
        todoItemId: task.todoItemId,
      })),
    };
  }

  const taskId = yield* Effect.try({ try: () => textField(args, "taskId"), catch: imError });
  if (boundTask && boundTask.taskId !== taskId) {
    return yield* imError("当前任务对话仅可更新自身绑定的后台任务。");
  }

  if (name === "navigator__task_update") {
    const rawStatus = typeof args.status === "string" ? args.status.trim() : "";
    const status: LeaderTaskStatus | undefined =
      rawStatus === "in_progress" || rawStatus === "blocked" || rawStatus === "done"
        ? normalizeTaskStatus(rawStatus)
        : undefined;
    const addTags = Array.isArray(args.addTags) ? sanitizeTaskTags(args.addTags) : undefined;
    const updated = yield* service.taskQueue.updateTask({
      taskId,
      actor: "bot",
      callerLeaderId: pinnedLeader.id,
      ...(status ? { status } : {}),
      ...(typeof args.blockedReason === "string" ? { blockedReason: args.blockedReason } : {}),
      ...(typeof args.resultSummary === "string" ? { resultSummary: args.resultSummary } : {}),
      ...(addTags ? { addTags } : {}),
    });
    return { updated: true, task: updated };
  }

  const targetLeaderId = yield* Effect.try({ try: () => textField(args, "targetLeaderId"), catch: imError });
  const addTags = Array.isArray(args.addTags) ? sanitizeTaskTags(args.addTags) : undefined;
  const handed = yield* service.taskQueue.handoffTask({
    taskId,
    toLeaderId: targetLeaderId,
    actor: "bot",
    callerLeaderId: pinnedLeader.id,
    ...(typeof args.note === "string" ? { note: args.note } : {}),
    ...(addTags ? { addTags } : {}),
  });
  return { handedOff: true, task: handed };
});

export const runNavigatorMemoryTool = Effect.fnUntraced(function* (
  service: Pick<XtworkIm["Service"], "leaders" | "leaderMemories">,
  caller: {
    readonly threadId?: string;
    readonly execution?: ImExecution;
  },
  name: NavigatorMemoryToolName,
  args: BridgePayload,
) {
  if (!service.leaders || !service.leaderMemories) {
    return yield* imError("领航员记忆服务暂不可用。");
  }
  const execution = caller.execution;
  let leaderId: string;
  let scope: string;
  let sourceThreadId: string | null;
  if (execution) {
    leaderId = execution.context.leaderId ?? DEFAULT_LEADER_ID;
    if (execution.context.replyAudience === "group") {
      const explicitScope = execution.context.companionScope;
      if (typeof explicitScope === "string" && explicitScope.startsWith("group:")) {
        scope = explicitScope;
      } else if (execution.context.chatId) {
        scope = `group:${execution.context.chatId}`;
      } else {
        return yield* imError("群聊回合缺少受限记忆范围，已拒绝访问私有记忆。");
      }
      if (scope === "private") {
        return yield* imError("群聊回合不可访问私有记忆。");
      }
    } else {
      scope = execution.context.companionScope ?? "private";
    }
    sourceThreadId = execution.threadId;
    const leader = yield* service.leaders.getLeader(leaderId);
    if (!leader || leader.status === "archived") {
      return yield* imError("领航员不可用。");
    }
  } else {
    const threadId = caller.threadId;
    if (!threadId) {
      return yield* imError("该工具仅可在领航员对话中使用。");
    }
    const boundTask = service.taskQueue?.getTaskBindingByThreadSync(threadId);
    const leader = boundTask
      ? service.leaders.getLeaderSync(boundTask.leaderId) ??
        (yield* service.leaders.getLeader(boundTask.leaderId))
      : service.leaders.getLeaderByPinnedThreadSync(threadId) ??
        (yield* service.leaders.getLeaderByPinnedThread(threadId));
    if (!leader || leader.status === "archived") {
      return yield* imError("该工具仅可在领航员对话中使用。");
    }
    leaderId = leader.id;
    scope = "private";
    sourceThreadId = threadId;
  }

  const store: LeaderMemoryStore = service.leaderMemories;
  if (name === "navigator__memory_list") {
    const budget = yield* store.listMemories(leaderId, scope);
    const payload = {
      scope,
      usedChars: budget.usedChars,
      budgetChars: budget.budgetChars,
      omittedCount: budget.omitted.length,
      entries: budget.entries.map((entry) => ({
        id: entry.id,
        owner: entry.owner,
        text: entry.text,
        inContext: entry.inContext,
        updatedAt: new Date(entry.updatedAt).toISOString(),
      })),
    };
    return execution ? untrustedEnvelope(payload, execution.context) : payload;
  }

  if (name === "navigator__memory_save") {
    const text = yield* Effect.try({ try: () => textField(args, "text"), catch: imError });
    const created = yield* store.createMemory({
      leaderId,
      scope,
      text,
      actor: "bot",
      source: "auto",
      sourceThreadId,
    });
    const budget = yield* store.listMemories(leaderId, scope);
    return {
      saved: true,
      deduped: created.deduped,
      entry: {
        id: created.entry.id,
        owner: created.entry.owner,
        text: created.entry.text,
        updatedAt: new Date(created.entry.updatedAt).toISOString(),
      },
      budget: {
        usedChars: budget.usedChars,
        budgetChars: budget.budgetChars,
        omittedCount: budget.omitted.length,
      },
    };
  }

  if (name === "navigator__memory_update") {
    const id = yield* Effect.try({ try: () => textField(args, "id"), catch: imError });
    const text = yield* Effect.try({ try: () => textField(args, "text"), catch: imError });
    const updated = yield* store.updateMemory({
      leaderId,
      scope,
      memoryId: id,
      text,
      actor: "bot",
    });
    return {
      updated: true,
      entry: {
        id: updated.id,
        owner: updated.owner,
        text: updated.text,
        updatedAt: new Date(updated.updatedAt).toISOString(),
      },
    };
  }

  const id = yield* Effect.try({ try: () => textField(args, "id"), catch: imError });
  const deleted = yield* store.deleteMemory({
    leaderId,
    scope,
    memoryId: id,
    actor: "bot",
  });
  return deleted;
});

export async function runImTool(service: ToolService, execution: ImExecution, name: ToolName, args: BridgePayload, signal: AbortSignal) {
  const { context, turnId, inbound } = execution;
  const leaderId = context.leaderId ?? DEFAULT_LEADER_ID;
  const approve = (
    details: BridgePayload = args,
    meta?: {
      readonly snapshotHash?: string;
      readonly targetScope?: typeof context.companionScope;
      readonly targetChatId?: string;
      readonly targetChatName?: string;
      readonly contentSnapshot?: string;
      readonly contentPreview?: string;
    },
  ) => service.approvals.require(execution, name, details, signal, meta);

  if (name === "im__native_policy") {
    const toolName = textField(args, "toolName");
    if (await nativeNeedsApproval(context, toolName, args.args)) {
      await service.approvals.require(execution, toolName, args.args, signal);
    }
    return { allowed: true };
  }

  if (name === "im__workspace_status") {
    if (!service.leaders) throw new Error("Navigator service is unavailable.");
    const initialLeader = service.leaders.getLeaderSync(leaderId);
    if (!initialLeader || initialLeader.status === "archived") {
      throw new Error("Navigator is unavailable.");
    }
    const requestedProjectId =
      args.projectId === undefined ? undefined : textField(args, "projectId").trim() || undefined;
    const snapshot = service.projection
      ? await Effect.runPromise(service.projection.getAgentAwarenessSnapshot())
      : { snapshotSequence: 0, threads: [] };
    const leader = service.leaders.getLeaderSync(leaderId);
    if (!leader || leader.status === "archived") {
      throw new Error("Navigator is unavailable.");
    }
    const policy = service.leaders.getImPolicySync(leaderId);
    const decision = evaluateImDelegationPolicy({
      caller: context,
      policy,
      ...(requestedProjectId ? { targetProjectId: requestedProjectId } : {}),
    });
    if (decision.decision === "deny") {
      throw new Error(decision.reason);
    }
    if (decision.decision === "require_approval") {
      await approve({ ...(requestedProjectId ? { projectId: requestedProjectId } : {}), leaderId });
      const freshLeader = service.leaders.getLeaderSync(leaderId);
      if (!freshLeader || freshLeader.status === "archived") {
        throw new Error("Navigator is unavailable.");
      }
      const freshPolicy = service.leaders.getImPolicySync(leaderId);
      const recheck = evaluateImDelegationPolicy({
        caller: context,
        policy: freshPolicy,
        ...(requestedProjectId ? { targetProjectId: requestedProjectId } : {}),
      });
      if (recheck.decision === "deny") {
        throw new Error(recheck.reason);
      }
      const effectiveLeader =
        context.replyAudience === "owner_dm" && requestedProjectId
          ? {
              ...freshLeader,
              ownerDmDesktopGrants: [...freshLeader.ownerDmDesktopGrants, `project:${requestedProjectId}`],
            }
          : freshLeader;
      const scoped = buildScopedAwareness({
        caller: context,
        leader: effectiveLeader,
        snapshotSequence: snapshot.snapshotSequence,
        snapshotThreads: snapshot.threads,
        leaderStore: service.leaders,
        approvals: service.approvals,
      });
      const threads = requestedProjectId
        ? scoped.threads.filter((thread) => thread.projectId === requestedProjectId)
        : scoped.threads;
      return untrustedEnvelope(
        {
          snapshotSequence: scoped.snapshotSequence,
          projectId: requestedProjectId ?? null,
          threads,
        },
        context,
      );
    }
    const scoped = buildScopedAwareness({
      caller: context,
      leader,
      snapshotSequence: snapshot.snapshotSequence,
      snapshotThreads: snapshot.threads,
      leaderStore: service.leaders,
      approvals: service.approvals,
    });
    const threads = requestedProjectId
      ? scoped.threads.filter((thread) => thread.projectId === requestedProjectId)
      : scoped.threads;
    return untrustedEnvelope(
      {
        snapshotSequence: scoped.snapshotSequence,
        projectId: requestedProjectId ?? null,
        threads,
      },
      context,
    );
  }

  // ADR-013 §4: Sharing private memory into a group MUST bind an exact content snapshot + hash
  // and copy that snapshot into the group scope (never granting ongoing live read access to `private/`).
  if (
    name === "im__memory_share" ||
    (name === "im__memory_read" && context.replyAudience === "group" && memoryScope(args.scope ?? context.companionScope) === "private")
  ) {
    if (!service.memory) throw new Error("Companion memory is unavailable.");
    if (!context.companionScope.startsWith("group:")) {
      throw new Error("Snapshot sharing is only applicable for group scopes.");
    }
    const note = args.note === undefined ? undefined : textField(args, "note");
    const content = await service.memory.read("private", note, leaderId);
    if (!content) {
      return { shared: false, message: "No private memory content found to share." };
    }
    const snapshotHash = hashArgs({
      leaderId,
      sourceScope: "private",
      note: note ?? "MEMORY.md",
      targetScope: context.companionScope,
      content,
    });
    await service.approvals.require(
      execution,
      "im__memory_share",
      {
        sourceScope: "private",
        note: note ?? "MEMORY.md",
        targetScope: context.companionScope,
        ...(context.chatId ? { targetChatId: context.chatId } : {}),
        ...(inbound?.chatName ? { targetChatName: inbound.chatName } : {}),
        snapshotHash,
      },
      signal,
      {
        snapshotHash,
        targetScope: context.companionScope,
        ...(context.chatId ? { targetChatId: context.chatId } : {}),
        ...(inbound?.chatName ? { targetChatName: inbound.chatName } : {}),
        contentSnapshot: content,
        contentPreview: content,
      },
    );
    const sharedNote = await service.memory.writeSharedSnapshot(context.companionScope, snapshotHash, content, leaderId);
    return {
      shared: true,
      snapshotHash,
      note: sharedNote,
      content: untrustedEnvelope(content, context),
    };
  }

  if (name === "im__memory_read" || name === "im__memory_write") {
    if (!service.memory) throw new Error("Companion memory is unavailable.");
    const scope = memoryScope(args.scope ?? context.companionScope);
    const note = args.note === undefined ? undefined : textField(args, "note");
    if (memoryNeedsApproval(context, scope) && (name === "im__memory_write" || scope !== "role")) {
      await approve({ ...args, scope, leaderId });
    }
    if (name === "im__memory_read") return untrustedEnvelope(await service.memory.read(scope, note, leaderId), context);
    await service.memory.write(scope, textField(args, "text"), note, leaderId);
    return { saved: true };
  }

  const host = service.host;
  if (!host) throw new Error("The IM bridge is unavailable.");
  const target = {
    connectionId: context.connectionId,
    chatId: context.chatId,
    platformMsgId: inbound?.platformMsgId,
    turnId,
  };
  const replySucceeded = (result: unknown) =>
    isRecord(result) && isRecord(result.result) && ["sent", "uncertain"].includes(String(result.result.kind));
  if (name === "im__reply") {
    if (!inbound?.messageId) throw new Error("The current message has no internal message ID.");
    const result = await host.request("messages.reply", {
      messageId: inbound.messageId,
      text: textField(args, "text"),
      ...(isRecord(args.inThread) ? { inThread: args.inThread } : {}),
      ...(args.inChat === true ? { inChat: true } : {}),
    }, signal);
    if (replySucceeded(result)) service.markReplySucceeded(turnId);
    return untrustedEnvelope(result ?? {}, context);
  }
  if (name === "im__file_get") {
    if (!context.isolatedWorkspaceRoot) throw new Error("This turn has no isolated workspace.");
    const fileId = textField(args, "fileId");
    const attachments = inbound?.message.attachments;
    if (!Array.isArray(attachments) || !attachments.some((attachment) => isRecord(attachment) && attachment.id === fileId)) {
      throw new Error("This attachment does not belong to the current message.");
    }
    const destPath = await scopedPath(context.isolatedWorkspaceRoot, textField(args, "destPath"));
    const result = await host.request("files.download", {
      fileId,
      destPath,
      allowedRoot: context.isolatedWorkspaceRoot,
    }, signal);
    return untrustedEnvelope(result ?? { destPath }, context);
  }
  if (name === "im__contact_link") {
    const contactIds = args.contactIds;
    if (!Array.isArray(contactIds) || contactIds.some((contactId) => typeof contactId !== "string")) {
      throw new Error("Expected contactIds.");
    }
    await approve();
    const result = await host.request("people.link", { contactIds, by: "agent" }, signal);
    return untrustedEnvelope(result ?? {}, context);
  }
  const chatId = args.chatId === undefined ? target.chatId : textField(args, "chatId");
  const connectionId = args.connectionId === undefined ? target.connectionId : textField(args, "connectionId");
  if (name === "im__send" || name === "im__read" || name === "im__search") {
    if (!connectionId || !chatId) throw new Error("An explicit destination is required.");
    if (chatId !== target.chatId || connectionId !== target.connectionId) {
      if (context.replyAudience === "group" && (name === "im__read" || name === "im__search")) {
        throw new Error("Group turns cannot read or search messages from another chat.");
      }
      const policy = service.leaders?.getImPolicySync(leaderId) ?? DEFAULT_IM_DELEGATION_POLICY;
      const decision = evaluateImDelegationPolicy({ caller: context, policy });
      if (decision.decision === "deny") {
        throw new Error(decision.reason);
      }
      await approve({ ...args, chatId, connectionId });
      if (service.leaders) {
        const freshLeader = service.leaders.getLeaderSync(leaderId);
        if (!freshLeader || freshLeader.status === "archived") {
          throw new Error("Navigator is unavailable.");
        }
        const freshPolicy = service.leaders.getImPolicySync(leaderId);
        const recheck = evaluateImDelegationPolicy({ caller: context, policy: freshPolicy });
        if (recheck.decision === "deny") {
          throw new Error(recheck.reason);
        }
      }
    }
  }
  if (["im__contact_name", "im__contact_note", "im__contact_link"].includes(name)) {
    await approve();
  }
  const result = await host.request(rpcMethods[name], { ...args, ...target, chatId, connectionId }, signal);
  return untrustedEnvelope(result ?? {}, context);
}

export const layer = Layer.effectDiscard(Effect.gen(function* () {
  const server = yield* McpServer.McpServer;
  const services = Option.getOrUndefined(yield* Effect.serviceOption(XtworkIm));
  if (!services) return;
  if (services.dispatch) {
    for (const name of Object.keys(schemas) as ToolName[]) {
      const [description, properties, required] = schemas[name];
      yield* server.addTool({
        tool: new McpSchema.Tool({
          name, description,
          inputSchema: { type: "object", properties, required: [...required], additionalProperties: false },
          ...(readOnly.has(name) ? { annotations: { readOnlyHint: true } } : {}),
        }),
        annotations: readOnly.has(name) ? Context.add(Context.empty(), Tool.Readonly, true) : Context.empty(),
        handle: Effect.fnUntraced(function* (input) {
          const scope = Option.getOrUndefined(yield* Effect.serviceOption(McpInvocationContext));
          const execution = scope?.imExecution;
          if (!execution) return yield* imError("This tool requires an active IM turn.");
          return yield* Effect.tryPromise({
            try: (signal) => runImTool(services, execution, name, isRecord(input) ? input : {}, signal),
            catch: imError,
          });
        }, Effect.match({
          onFailure: (error) => new McpSchema.CallToolResult({ isError: true, content: [{ type: "text", text: error.message }] }),
          onSuccess: (value) => new McpSchema.CallToolResult({
            isError: false,
            content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value) }],
            ...(isRecord(value) ? { structuredContent: value } : {}),
          }),
        })),
      });
    }
  }
  if (services.leaders && services.leaderMemories) {
    for (const name of Object.keys(navigatorMemorySchemas) as NavigatorMemoryToolName[]) {
      const [description, properties, required] = navigatorMemorySchemas[name];
      yield* server.addTool({
        tool: new McpSchema.Tool({
          name,
          description,
          inputSchema: { type: "object", properties, required: [...required], additionalProperties: false },
          ...(navigatorMemoryReadOnly.has(name) ? { annotations: { readOnlyHint: true } } : {}),
        }),
        annotations: navigatorMemoryReadOnly.has(name)
          ? Context.add(Context.empty(), Tool.Readonly, true)
          : Context.empty(),
        handle: Effect.fnUntraced(function* (input) {
          const scope = Option.getOrUndefined(yield* Effect.serviceOption(McpInvocationContext));
          return yield* runNavigatorMemoryTool(
            services,
            {
              threadId: scope?.thread?.threadId,
              execution: scope?.imExecution,
            },
            name,
            isRecord(input) ? input : {},
          );
        }, Effect.match({
          onFailure: (error) => new McpSchema.CallToolResult({ isError: true, content: [{ type: "text", text: error.message }] }),
          onSuccess: (value) => new McpSchema.CallToolResult({
            isError: false,
            content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value) }],
            ...(isRecord(value) ? { structuredContent: value } : {}),
          }),
        })),
      });
    }
  }
  if (services.leaders && services.taskQueue) {
    for (const name of Object.keys(navigatorTaskSchemas) as NavigatorTaskToolName[]) {
      const [description, properties, required] = navigatorTaskSchemas[name];
      yield* server.addTool({
        tool: new McpSchema.Tool({
          name,
          description,
          inputSchema: { type: "object", properties, required: [...required], additionalProperties: false },
          ...(navigatorTaskReadOnly.has(name) ? { annotations: { readOnlyHint: true } } : {}),
        }),
        annotations: navigatorTaskReadOnly.has(name)
          ? Context.add(Context.empty(), Tool.Readonly, true)
          : Context.empty(),
        handle: Effect.fnUntraced(function* (input) {
          const scope = Option.getOrUndefined(yield* Effect.serviceOption(McpInvocationContext));
          return yield* runNavigatorTaskTool(
            services,
            {
              threadId: scope?.thread?.threadId,
              execution: scope?.imExecution,
            },
            name,
            isRecord(input) ? input : {},
          );
        }, Effect.match({
          onFailure: (error) => new McpSchema.CallToolResult({ isError: true, content: [{ type: "text", text: error.message }] }),
          onSuccess: (value) => new McpSchema.CallToolResult({
            isError: false,
            content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value) }],
            ...(isRecord(value) ? { structuredContent: value } : {}),
          }),
        })),
      });
    }
  }
}));
