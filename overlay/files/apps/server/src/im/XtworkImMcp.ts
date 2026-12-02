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
import { buildCountsOnlyAwareness } from "./XtworkLeaderAwareness.ts";
import { normalizeMemoryGuardPathKey, syncLeaderSoulFilesAndDb } from "./XtworkNavigatorHome.ts";
import { getXtworkRunPolicy, XtworkIm } from "./XtworkImService.ts";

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

type ToolName = keyof typeof schemas;
type ToolService = Pick<XtworkIm["Service"], "approvals" | "host" | "memory" | "home" | "inquiries" | "leaders" | "projection" | "projectStore" | "markReplySucceeded">;
type ImExecution = NonNullable<Effect.Success<ReturnType<NonNullable<XtworkIm["Service"]["dispatch"]>["resolveExecution"]>>>;
const readOnly = new Set<ToolName>(["im__read", "im__search", "im__contact_list", "im__memory_read", "im__workspace_status"]);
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

const READ_ONLY_NATIVE_TOOLS = new Set(["read", "grep", "find", "ls"]);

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
) =>
  (isProtected ?? (threadId !== undefined && isImThread(threadId)))
    ? (Object.hasOwn(schemas, tool) && (!listing || tool !== "im__native_policy")) ||
      tool === "tool_search" ||
      tool === "app__current_time" ||
      /^todo__[a-z]+$/u.test(tool)
    : !tool.startsWith("im__");

export async function runImTool(service: ToolService, execution: ImExecution, name: ToolName, args: BridgePayload, signal: AbortSignal) {
  const { context, turnId, inbound } = execution;
  const leaderId = context.leaderId ?? DEFAULT_LEADER_ID;
  const exactPolicy = turnId ? getXtworkRunPolicy(turnId) : undefined;
  const exactOrigin =
    exactPolicy && execution.threadId && exactPolicy.threadId === execution.threadId
      ? exactPolicy.triggerOrigin
      : undefined;
  const effectiveOrigin = exactOrigin ?? context.triggerOrigin ?? "im_inbound";
  if (effectiveOrigin === "auto" && !readOnly.has(name) && name !== "im__native_policy") {
    throw new Error(`IM tool "${name}" is disabled during automated turns.`);
  }
  const effectiveContext =
    effectiveOrigin !== context.triggerOrigin
      ? { ...context, triggerOrigin: effectiveOrigin }
      : context;
  const effectiveExecution =
    effectiveContext !== context ? { ...execution, context: effectiveContext } : execution;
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
    toolNameOverride: string = name,
  ) => {
    if (effectiveOrigin === "auto") {
      throw new Error(`IM approval for "${toolNameOverride}" is disabled during automated turns.`);
    }
    return service.approvals.require(effectiveExecution, toolNameOverride, details, signal, meta);
  };

  if (name === "im__native_policy") {
    const toolName = textField(args, "toolName");
    if (effectiveOrigin === "auto" && !READ_ONLY_NATIVE_TOOLS.has(toolName)) {
      throw new Error(`Native tool "${toolName}" is disabled during automated turns.`);
    }
    if (await nativeNeedsApproval(effectiveContext, toolName, args.args)) {
      if (effectiveOrigin === "auto") {
        throw new Error(`Native tool "${toolName}" is disabled during automated turns.`);
      }
      await service.approvals.require(effectiveExecution, toolName, args.args, signal);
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
    const projectTitleById = service.projectStore
      ? await Effect.runPromise(
          service.projectStore.listShells().pipe(
            Effect.map((shells) => new Map<string, string>(shells.map((shell) => [shell.id, shell.title]))),
            Effect.orElseSucceed(() => new Map<string, string>()),
          ),
        )
      : undefined;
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
      const scoped = buildCountsOnlyAwareness({
        caller: context,
        leader: effectiveLeader,
        snapshotSequence: snapshot.snapshotSequence,
        snapshotThreads: requestedProjectId
          ? snapshot.threads.filter((thread) => thread.projectId === requestedProjectId)
          : snapshot.threads,
        ...(projectTitleById ? { projectTitleById } : {}),
        leaderStore: service.leaders,
        approvals: service.approvals,
      });
      const {
        latestCompletedKey: _latestCompletedKey,
        latestCompletedAtMs: _latestCompletedAtMs,
        ...safeScoped
      } = scoped;
      return untrustedEnvelope(
        {
          ...safeScoped,
          projectId: requestedProjectId ?? null,
        },
        context,
      );
    }
    const scoped = buildCountsOnlyAwareness({
      caller: context,
      leader,
      snapshotSequence: snapshot.snapshotSequence,
      snapshotThreads: requestedProjectId
        ? snapshot.threads.filter((thread) => thread.projectId === requestedProjectId)
        : snapshot.threads,
      ...(projectTitleById ? { projectTitleById } : {}),
      leaderStore: service.leaders,
      approvals: service.approvals,
    });
    const {
      latestCompletedKey: _latestCompletedKey,
      latestCompletedAtMs: _latestCompletedAtMs,
      ...safeScoped
    } = scoped;
    return untrustedEnvelope(
      {
        ...safeScoped,
        projectId: requestedProjectId ?? null,
      },
      context,
    );
  }

  if (
    name === "im__memory_share" ||
    (name === "im__memory_read" && context.replyAudience === "group" && memoryScope(args.scope ?? context.companionScope) === "private")
  ) {
    if (effectiveOrigin === "auto") {
      throw new Error(`IM tool "${name}" is disabled for private memory sharing during automated turns.`);
    }
    if (!service.memory) throw new Error("Companion memory is unavailable.");
    if (!context.companionScope.startsWith("group:")) {
      throw new Error("Snapshot sharing is only applicable for group scopes.");
    }
    const note = args.note === undefined ? undefined : textField(args, "note");
    const content = service.home
      ? (
          await service.home.readFile({
            leaderId,
            kind: "memory",
            scope: "private",
            ...(note ? { name: note } : {}),
          })
        ).content
      : await service.memory.read("private", note, leaderId);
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
    await approve(
      {
        sourceScope: "private",
        note: note ?? "MEMORY.md",
        targetScope: context.companionScope,
        ...(context.chatId ? { targetChatId: context.chatId } : {}),
        ...(inbound?.chatName ? { targetChatName: inbound.chatName } : {}),
        snapshotHash,
      },
      {
        snapshotHash,
        targetScope: context.companionScope,
        ...(context.chatId ? { targetChatId: context.chatId } : {}),
        ...(inbound?.chatName ? { targetChatName: inbound.chatName } : {}),
        contentSnapshot: content,
        contentPreview: content,
      },
      "im__memory_share",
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
    if (name === "im__memory_write" && scope === "role" && note !== undefined && note.length > 0) {
      throw new Error("Role memory does not support named notes.");
    }
    if (memoryNeedsApproval(context, scope) && (name === "im__memory_write" || scope !== "role")) {
      await approve({ ...args, scope, leaderId });
    }
    if (name === "im__memory_read") {
      if (service.home && scope !== "role") {
        const readRes = await service.home.readFile({
          leaderId,
          kind: "memory",
          scope,
          ...(note ? { name: note } : {}),
        });
        return untrustedEnvelope(readRes.content, context);
      }
      return untrustedEnvelope(await service.memory.read(scope, note, leaderId), context);
    }
    const nextText = textField(args, "text");
    if (service.home && scope !== "role") {
      const writeRes = await service.home.writeMemoryChecked({
        leaderId,
        scope,
        ...(note ? { note } : {}),
        nextText,
      });
      if (writeRes.status === "needs_approval") {
        const inquiry = service.inquiries
          ? await Effect.runPromise(
              service.inquiries.createInquiry({
                leaderId,
                threadId: execution.threadId ?? `xtwork-leader-${leaderId}`,
                runId: execution.turnId,
                kind: "memory_guard",
                title: `IM 记忆防误删确认 (${writeRes.relativePath})`,
                summary: `删减比例 ${Math.round(writeRes.report.shrinkRatio * 100)}%，标题变化 ${writeRes.report.previousHeadings} -> ${writeRes.report.nextHeadings}`,
                payload: {
                  scope,
                  ...(note ? { note } : {}),
                  relativePath: writeRes.relativePath,
                  previousSha256: writeRes.report.previousSha256,
                  nextSha256: writeRes.report.nextSha256,
                  proposedText: nextText,
                  shrinkRatio: writeRes.report.shrinkRatio,
                  previousChars: writeRes.report.previousChars,
                  nextChars: writeRes.report.nextChars,
                  previousHeadings: writeRes.report.previousHeadings,
                  nextHeadings: writeRes.report.nextHeadings,
                  diffPreview: writeRes.report.diffPreview,
                },
                idempotencyKey: `memory_guard:${leaderId}:${normalizeMemoryGuardPathKey(writeRes.relativePath)}:${writeRes.report.previousSha256}:${writeRes.report.nextSha256}`,
              }),
            )
          : undefined;
        return {
          saved: false,
          needsApproval: true,
          ...(inquiry ? { inquiryId: inquiry.id } : {}),
          message: "Memory shrink exceeded degradation guard; waiting for Owner confirmation.",
        };
      }
      return { saved: writeRes.status === "written" };
    }
    if (scope === "role") {
      if (note !== undefined && note.length > 0) {
        throw new Error("Role memory does not support named notes.");
      }
      if (service.home) {
        const synced = await syncLeaderSoulFilesAndDb({
          home: service.home,
          ...(service.leaders ? { leaders: service.leaders } : {}),
          leaderId,
          content: nextText,
        });
        if (!synced.ok) {
          throw new Error(synced.message);
        }
        return { saved: true };
      }
      await service.memory.write(scope, nextText, undefined, leaderId);
      if (service.leaders) {
        await Effect.runPromise(service.leaders.updateLeader(leaderId, { role: nextText }));
      }
      return { saved: true };
    }
    await service.memory.write(scope, nextText, note, leaderId);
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
  if (!services?.dispatch) return;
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
        const runId = scope?.thread?.runId ?? execution.turnId;
        const threadId = scope?.thread?.threadId ?? execution.threadId;
        const exactPolicy = runId ? getXtworkRunPolicy(runId) : undefined;
        const exactOrigin =
          exactPolicy && threadId && exactPolicy.threadId === threadId ? exactPolicy.triggerOrigin : undefined;
        const effectiveOrigin = exactOrigin ?? execution.context.triggerOrigin ?? "im_inbound";
        if (effectiveOrigin === "auto" && !readOnly.has(name) && name !== "im__native_policy") {
          return yield* imError(`IM tool "${name}" is disabled during automated turns.`);
        }
        const effectiveExecution =
          effectiveOrigin !== execution.context.triggerOrigin
            ? {
                ...execution,
                context: {
                  ...execution.context,
                  triggerOrigin: effectiveOrigin,
                },
              }
            : execution;
        return yield* Effect.tryPromise({
          try: (signal) => runImTool(services, effectiveExecution, name, isRecord(input) ? input : {}, signal),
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
}));
