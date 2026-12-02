// @effect-diagnostics nodeBuiltinImport:off - hashes an MCP request identity for plugin storage.
import * as NodeCrypto from "node:crypto";
import { ThreadId, type OrchestrationV2ThreadShell } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";
import { McpSchema, McpServer, Tool } from "effect/ai";
import { HttpServerRequest } from "effect/http";
import {
  desktopContext,
  isCrewThreadId,
  isLeaderDesktopThread,
  isNavigatorPluginToolAllowed,
  pluginNeedsApproval,
  type CompanionScope,
  type TriggerOrigin,
} from "../im/XtworkImSecurity.ts";
import {
  findXtworkLeaderByCrewThread,
  findXtworkLeaderByDesktopThread,
  findXtworkLeaderById,
  getXtworkCrewRunByThread,
  getXtworkRunPolicy,
  isProtectedXtworkThread,
  resolveXtworkRunTriggerOrigin,
  XtworkIm,
} from "../im/XtworkImService.ts";
import { ProjectionStoreV2 } from "../orchestration-v2/ProjectionStore.ts";
import { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import { isPluginToolName, isRecord, type PluginTool } from "./XtworkPluginHost.ts";
import {
  pluginHostError,
  registerPluginToolSync,
  XtworkPlugins,
  type XtworkPluginsValue,
} from "./XtworkPluginService.ts";

const activeToolsByService = new WeakMap<object, Map<string, PluginTool>>();
const defaultActiveTools = new Map<string, PluginTool>();

export const getActivePluginTools = (
  plugins: XtworkPluginsValue | undefined,
): Map<string, PluginTool> => {
  if (plugins === undefined) return defaultActiveTools;
  let map = activeToolsByService.get(plugins);
  if (map === undefined) {
    map = new Map<string, PluginTool>();
    activeToolsByService.set(plugins, map);
  }
  return map;
};

const toolError = (message: string) =>
  new McpSchema.CallToolResult({ isError: true, content: [{ type: "text", text: message }] });

const isReadOnlyPluginTool = (tool: PluginTool): boolean => tool.readOnly === true;

const equalPluginValue = (left: unknown, right: unknown): boolean => {
  if (Object.is(left, right)) return true;
  if (typeof left !== typeof right || left === null || right === null) return false;
  if (typeof left !== "object") return false;
  if (Array.isArray(left)) {
    if (!Array.isArray(right) || left.length !== right.length) return false;
    return left.every((item, index) => equalPluginValue(item, right[index]));
  }
  if (Array.isArray(right)) return false;
  const leftObj = left as Record<string, unknown>;
  const rightObj = right as Record<string, unknown>;
  const leftKeys = Object.keys(leftObj).filter((key) => leftObj[key] !== undefined);
  const rightKeys = Object.keys(rightObj).filter((key) => rightObj[key] !== undefined);
  if (leftKeys.length !== rightKeys.length) return false;
  return leftKeys.every(
    (key) => Object.hasOwn(rightObj, key) && equalPluginValue(leftObj[key], rightObj[key]),
  );
};

type AncestorClassification =
  | { readonly kind: "none" }
  | { readonly kind: "unverified_subagent"; readonly reason: string }
  | { readonly kind: "protected"; readonly ancestorId: string }
  | { readonly kind: "desktop"; readonly ancestorId: string }
  | { readonly kind: "crew"; readonly ancestorId: string };

const classifyScopedThreadId = (
  id: string,
): Exclude<AncestorClassification, { readonly kind: "none" | "unverified_subagent" }> | undefined => {
  if (isProtectedXtworkThread(id)) return { kind: "protected", ancestorId: id };
  if (isLeaderDesktopThread(id)) return { kind: "desktop", ancestorId: id };
  if (
    isCrewThreadId(id) ||
    getXtworkCrewRunByThread(id) !== undefined ||
    findXtworkLeaderByCrewThread(id) !== undefined
  ) {
    return { kind: "crew", ancestorId: id };
  }
  return undefined;
};

type ThreadShellLookup = {
  readonly getThreadShell: (
    threadId: ThreadId,
  ) => Effect.Effect<OrchestrationV2ThreadShell | null, { readonly _tag: "ShellLookupFailed" }>;
};

function wrapShellLookup<E>(
  service:
    | {
        readonly getThreadShell: (
          threadId: ThreadId,
        ) => Effect.Effect<OrchestrationV2ThreadShell | null, E>;
      }
    | undefined,
): ThreadShellLookup | undefined {
  if (!service) return undefined;
  return {
    getThreadShell: (threadId: ThreadId) =>
      service.getThreadShell(threadId).pipe(
        Effect.mapError(() => ({ _tag: "ShellLookupFailed" as const })),
      ),
  };
}

const scopedClassRank = (
  value: AncestorClassification | undefined,
): number => {
  if (!value) return 0;
  if (value.kind === "protected") return 3;
  if (value.kind === "desktop") return 2;
  if (value.kind === "crew") return 1;
  return 0;
};

function inspectAncestorChain(
  projection: ThreadShellLookup | undefined,
  threadId: string,
  subagentClaim: boolean,
): Effect.Effect<AncestorClassification> {
  return Effect.gen(function* () {
    if (projection === undefined) {
      return subagentClaim
        ? {
            kind: "unverified_subagent",
            reason: "Plugin tools require lineage verification for delegated child threads.",
          }
        : { kind: "none" };
    }
    const rootRes = yield* Effect.result(projection.getThreadShell(ThreadId.make(threadId)));
    if (rootRes._tag === "Failure") {
      return {
        kind: "unverified_subagent",
        reason: "Plugin tools are disabled because subagent lineage could not be verified.",
      };
    }
    const rootShell = rootRes.success;
    if (rootShell === null) {
      return subagentClaim
        ? {
            kind: "unverified_subagent",
            reason: "Plugin tools are disabled because delegated parent lineage is unavailable.",
          }
        : { kind: "none" };
    }
    if (rootShell.delegatedFrom != null) {
      return {
        kind: "unverified_subagent",
        reason: "Plugin tools are disabled for cross-environment delegated threads.",
      };
    }
    let isSubagentLineage =
      subagentClaim || rootShell.lineage?.relationshipToParent === "subagent";
    const visited = new Set<string>([threadId]);
    const queue: Array<string> = [];
    const rootForked =
      rootShell.forkedFrom?.type === "run" ? rootShell.forkedFrom.threadId : undefined;
    for (const parentId of [
      rootForked,
      rootShell.lineage?.parentThreadId,
      rootShell.lineage?.rootThreadId,
    ]) {
      if (!parentId || parentId === threadId || visited.has(parentId)) continue;
      visited.add(parentId);
      queue.push(parentId);
    }
    let hops = 0;
    let matched: AncestorClassification | undefined;
    while (queue.length > 0 && hops < 16) {
      const currentId = queue.shift()!;
      hops += 1;
      const directClass = classifyScopedThreadId(currentId);
      if (directClass && scopedClassRank(directClass) > scopedClassRank(matched)) {
        matched = directClass;
      }
      const shellRes = yield* Effect.result(projection.getThreadShell(ThreadId.make(currentId)));
      if (shellRes._tag === "Failure") {
        return {
          kind: "unverified_subagent",
          reason: "Plugin tools are disabled because subagent lineage could not be verified.",
        };
      }
      const shell = shellRes.success;
      if (shell === null) {
        if (directClass !== undefined) {
          continue;
        }
        return {
          kind: "unverified_subagent",
          reason: isSubagentLineage
            ? "Plugin tools are disabled because delegated parent lineage is unavailable."
            : "Plugin tools are disabled because thread parent lineage is unavailable.",
        };
      }
      if (shell.delegatedFrom != null) {
        return {
          kind: "unverified_subagent",
          reason: "Plugin tools are disabled for cross-environment delegated threads.",
        };
      }
      if (shell.lineage?.relationshipToParent === "subagent") {
        isSubagentLineage = true;
      }
      const forkedThreadId = shell.forkedFrom?.type === "run" ? shell.forkedFrom.threadId : undefined;
      const parents = [forkedThreadId, shell.lineage?.parentThreadId, shell.lineage?.rootThreadId];
      for (const parentId of parents) {
        if (!parentId || parentId === currentId || visited.has(parentId)) continue;
        visited.add(parentId);
        queue.push(parentId);
      }
    }
    if (queue.length > 0) {
      return {
        kind: "unverified_subagent",
        reason: "Plugin tools are disabled because thread lineage depth exceeded limit.",
      };
    }
    return matched ?? { kind: "none" };
  });
}

function resolvePluginCallerPolicy(input: {
  readonly threadId: string;
  readonly runId?: string | undefined;
  readonly subagent?: boolean | undefined;
  readonly execution: McpInvocationContext.McpInvocationScope["imExecution"];
  readonly projection: ThreadShellLookup | undefined;
  readonly toolName: string;
  readonly readOnly: boolean;
}): Effect.Effect<
  | { readonly allowed: false; readonly reason: string }
  | { readonly allowed: true; readonly triggerOrigin: TriggerOrigin }
> {
  return Effect.gen(function* () {
  const { threadId, runId, execution, projection, toolName, readOnly } = input;
  const protectedDirect = isProtectedXtworkThread(threadId);
  if (protectedDirect && !execution) {
    return { allowed: false, reason: "No active IM turn was found." };
  }
  const leaderDesktopDirect = !protectedDirect && isLeaderDesktopThread(threadId);
  const directCrewEntry =
    !protectedDirect && !leaderDesktopDirect ? getXtworkCrewRunByThread(threadId) : undefined;
  const directLegacyCrewLeader =
    !protectedDirect && !leaderDesktopDirect && !directCrewEntry
      ? findXtworkLeaderByCrewThread(threadId)
      : undefined;
  const isDirectCrew =
    !protectedDirect &&
    !leaderDesktopDirect &&
    (isCrewThreadId(threadId) ||
      directCrewEntry !== undefined ||
      directLegacyCrewLeader !== undefined);

  const ancestor =
    !protectedDirect && !leaderDesktopDirect && !isDirectCrew
      ? yield* inspectAncestorChain(projection, threadId, input.subagent === true)
      : ({ kind: "none" } as const);

  if (ancestor.kind === "protected" && !execution) {
    return {
      allowed: false,
      reason: "Protected Navigator child threads require an active IM turn.",
    };
  }
  if (ancestor.kind === "unverified_subagent" && !execution) {
    return { allowed: false, reason: ancestor.reason };
  }

  const leaderDesktopThreadId = leaderDesktopDirect
    ? threadId
    : ancestor.kind === "desktop"
      ? ancestor.ancestorId
      : undefined;
  const crewThreadId = isDirectCrew
    ? threadId
    : ancestor.kind === "crew"
      ? ancestor.ancestorId
      : undefined;
  const crewEntry = crewThreadId
    ? crewThreadId === threadId
      ? directCrewEntry
      : getXtworkCrewRunByThread(crewThreadId)
    : undefined;
  const legacyCrewLeader =
    crewThreadId && !crewEntry
      ? crewThreadId === threadId
        ? directLegacyCrewLeader
        : findXtworkLeaderByCrewThread(crewThreadId)
      : undefined;
  const crewLeader = crewEntry ? crewEntry.leader : legacyCrewLeader;

  const leader = execution?.context.leaderId
    ? findXtworkLeaderById(execution.context.leaderId)
    : leaderDesktopThreadId
      ? findXtworkLeaderByDesktopThread(leaderDesktopThreadId)
      : crewLeader;

  if (leaderDesktopThreadId) {
    if (!leader || leader.status !== "active" || leader.pinnedThreadId !== leaderDesktopThreadId) {
      return {
        allowed: false,
        reason: "Plugin tools are disabled for unpinned or archived Navigator threads.",
      };
    }
  }
  if (crewThreadId) {
    if (crewEntry !== undefined) {
      if (
        (crewEntry.crew.state !== "launching" && crewEntry.crew.state !== "running") ||
        !crewEntry.leader ||
        crewEntry.leader.status !== "active"
      ) {
        return {
          allowed: false,
          reason: "Plugin tools are disabled because the Crew run or Navigator is unavailable.",
        };
      }
    } else if (!legacyCrewLeader || legacyCrewLeader.status !== "active") {
      return {
        allowed: false,
        reason: "Plugin tools are disabled because the owning Navigator is unavailable.",
      };
    }
  }
  if (leader?.status === "archived") {
    return {
      allowed: false,
      reason: "Plugin tools are disabled because the Navigator is archived.",
    };
  }
  const exactRunPolicy = runId ? getXtworkRunPolicy(runId) : undefined;
  const exactOrigin =
    exactRunPolicy && exactRunPolicy.threadId === threadId
      ? exactRunPolicy.triggerOrigin
      : undefined;
  const triggerOrigin: TriggerOrigin = execution
    ? (exactOrigin ?? execution.context.triggerOrigin ?? "im_inbound")
    : crewThreadId || ancestor.kind !== "none"
      ? (exactOrigin ?? "auto")
      : leaderDesktopThreadId
        ? runId !== undefined
          ? (resolveXtworkRunTriggerOrigin(threadId, runId) ?? "auto")
          : (resolveXtworkRunTriggerOrigin(threadId) ?? "desktop_user")
        : (resolveXtworkRunTriggerOrigin(threadId, runId) ?? "desktop_user");
  if (leader) {
    if (
      !isNavigatorPluginToolAllowed({
        policy: leader.pluginToolPolicy,
        capabilityTier: leader.capabilityTier,
        triggerOrigin,
        toolName,
        readOnly,
      })
    ) {
      return {
        allowed: false,
        reason: `Plugin tool "${toolName}" is not authorized for this Navigator.`,
      };
    }
  }
  return { allowed: true, triggerOrigin };
  });
}

const buildCurrentTimeResult = (nowMs: number) => {
  const dt = DateTime.makeUnsafe(nowMs);
  const now = DateTime.toDate(dt);
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).formatToParts(now);
  const part = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((entry) => entry.type === type)?.value ?? "00";
  const rawHour = part("hour");
  const hour = rawHour === "24" ? "00" : rawHour;
  const localDate = `${part("year")}-${part("month")}-${part("day")}`;
  const localTime = `${hour}:${part("minute")}:${part("second")}`;
  const weekday = new Intl.DateTimeFormat("en-US", { weekday: "long", timeZone }).format(now);
  const offsetMinutes = -now.getTimezoneOffset();
  const payload = {
    iso: DateTime.formatIso(dt),
    localDate,
    localTime,
    timeZone,
    weekday,
    offsetMinutes,
  };
  return new McpSchema.CallToolResult({
    isError: false,
    content: [{ type: "text", text: JSON.stringify(payload) }],
    structuredContent: payload,
  });
};

const requestOperationKey = (
  request: HttpServerRequest.HttpServerRequest | undefined,
  thread: McpInvocationContext.McpThreadCaller,
  tool: string,
) => {
  const sessionId = request?.headers["mcp-session-id"];
  if (sessionId === undefined || request === undefined) return Effect.undefined;
  return request.json.pipe(
    Effect.map((message) => {
      if (
        !isRecord(message) ||
        message.method !== "tools/call" ||
        (typeof message.id !== "string" && typeof message.id !== "number")
      ) {
        return undefined;
      }
      return NodeCrypto.createHash("sha256")
        .update(JSON.stringify([thread.providerSessionId, sessionId, tool, message.id]))
        .digest("hex");
    }),
    Effect.orElseSucceed(() => undefined),
  );
};

export const isPluginToolVisibleForCaller = Effect.fnUntraced(function* (input: {
  readonly target: string;
  readonly plugins: XtworkPlugins["Service"] | undefined;
  readonly projection: ThreadShellLookup | undefined;
}) {
  const { target, plugins, projection } = input;
  if (
    !isPluginToolName(target) ||
    target === "app__current_time" ||
    target.startsWith("im__") ||
    target.startsWith("navigator__")
  ) {
    return true;
  }
  const activeTools = getActivePluginTools(plugins);
  const tool = activeTools.get(target);
  if (!tool) return false;
  const invocation = Option.getOrUndefined(
    yield* Effect.serviceOption(McpInvocationContext.McpInvocationContext),
  );
  const threadId = invocation?.thread?.threadId ?? invocation?.imExecution?.threadId;
  if (!threadId) return true;
  const policy = yield* resolvePluginCallerPolicy({
    threadId,
    runId: invocation?.thread?.runId,
    subagent: invocation?.thread?.subagent,
    execution: invocation?.imExecution,
    projection,
    toolName: target,
    readOnly: isReadOnlyPluginTool(tool),
  });
  return policy.allowed;
});

export const visibilityLayer = McpServer.visibility(
  Effect.gen(function* () {
    const plugins = Option.getOrUndefined(yield* Effect.serviceOption(XtworkPlugins));
    const projection =
      wrapShellLookup(Option.getOrUndefined(yield* Effect.serviceOption(ProjectionStoreV2))) ??
      wrapShellLookup(Option.getOrUndefined(yield* Effect.serviceOption(ThreadManagementService)));
    return ({ target }: McpServer.MiddlewareOptions) =>
      isPluginToolVisibleForCaller({ target, plugins, projection });
  }),
  { global: true },
);

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    yield* server.addTool({
      tool: new McpSchema.Tool({
        name: "app__current_time",
        title: "Current Time",
        description:
          "Get the current local date, time, weekday, IANA time zone, and UTC offset on this machine.",
        inputSchema: { type: "object", properties: {}, additionalProperties: false },
        annotations: { readOnlyHint: true },
      }),
      annotations: Context.add(Context.empty(), Tool.Readonly, true),
      handle: () => Effect.map(Clock.currentTimeMillis, buildCurrentTimeResult),
    });

    const im = Option.getOrUndefined(yield* Effect.serviceOption(XtworkIm));
    const plugins = Option.getOrUndefined(yield* Effect.serviceOption(XtworkPlugins));
    const projection =
      wrapShellLookup(Option.getOrUndefined(yield* Effect.serviceOption(ProjectionStoreV2))) ??
      wrapShellLookup(Option.getOrUndefined(yield* Effect.serviceOption(ThreadManagementService)));
    const host = plugins?.host;
    if (plugins === undefined || host === undefined) return;

    const activeTools = getActivePluginTools(plugins);
    const pluginIdByTool = new Map<string, string>();
    const syncLock = Semaphore.makeUnsafe(1);

    const recordSnapshotPluginIds = (payload: unknown) => {
      if (!isRecord(payload) || !Array.isArray(payload.plugins)) return;
      for (const snapshot of payload.plugins) {
        if (!isRecord(snapshot) || typeof snapshot.pluginId !== "string") continue;
        if (!Array.isArray(snapshot.tools)) continue;
        for (const toolName of snapshot.tools) {
          if (typeof toolName === "string") {
            pluginIdByTool.set(toolName, snapshot.pluginId);
          }
        }
      }
    };

    const syncToolsOnce = Effect.gen(function* () {
      const tools = yield* Effect.tryPromise({
        try: (signal) => host.list(signal),
        catch: pluginHostError,
      });
      const nextNames = new Set(tools.map((tool) => tool.name));
      for (const existingName of [...activeTools.keys()]) {
        if (!nextNames.has(existingName)) {
          activeTools.delete(existingName);
        }
      }
      for (const tool of tools) {
        activeTools.set(tool.name, tool);
        const readOnly = isReadOnlyPluginTool(tool);
        const scoped = tool.name.startsWith("todo__");
        const inputSchema = scoped
          ? {
              ...tool.inputSchema,
              properties: {
                ...(isRecord(tool.inputSchema.properties) ? tool.inputSchema.properties : {}),
                scope: {
                  type: "string",
                  enum: ["current", "private"],
                  description:
                    "Use the current chat's records by default. Private records need a local approval in group chats.",
                },
              },
            }
          : tool.inputSchema;
        yield* server.addTool({
          tool: new McpSchema.Tool({
            name: tool.name,
            title: tool.title,
            description: tool.description,
            inputSchema,
            ...(readOnly ? { annotations: { readOnlyHint: true } } : {}),
          }),
          annotations: readOnly
            ? Context.add(Context.empty(), Tool.Readonly, true)
            : Context.empty(),
          handle: (input) =>
            Effect.withFiber((fiber) => {
              const currentTool = activeTools.get(tool.name);
              if (currentTool === undefined) {
                return Effect.succeed(toolError(`Plugin tool "${tool.name}" is disabled.`));
              }
              const initialReadOnly = isReadOnlyPluginTool(currentTool);
              const initialConfirm = currentTool.confirm === true;
              const initialDescription = currentTool.description;
              const initialInputSchema = currentTool.inputSchema;
              const initialDescriptorHash = currentTool.descriptorHash;
              const invocation = Option.getOrUndefined(
                Context.getOption(fiber.context, McpInvocationContext.McpInvocationContext),
              );
              const thread = invocation?.thread;
              if (thread === undefined) {
                return Effect.succeed(toolError("This plugin tool requires a local chat session."));
              }
              const execution = invocation?.imExecution;
              const request = Context.getOrUndefined(
                fiber.context,
                HttpServerRequest.HttpServerRequest,
              );
              const pluginId =
                pluginIdByTool.get(currentTool.name) ??
                currentTool.name.split("__")[0] ??
                currentTool.name;
              return resolvePluginCallerPolicy({
                threadId: thread.threadId,
                runId: thread.runId,
                subagent: thread.subagent,
                execution,
                projection,
                toolName: currentTool.name,
                readOnly: initialReadOnly,
              }).pipe(
                Effect.flatMap((policy) => {
                  if (!policy.allowed) {
                    return Effect.succeed(toolError(policy.reason));
                  }
                  const context = execution?.context ?? desktopContext;
                  const effectiveContext =
                    context.triggerOrigin === policy.triggerOrigin
                      ? context
                      : { ...context, triggerOrigin: policy.triggerOrigin };
                  const effectiveExecution =
                    execution === undefined
                      ? undefined
                      : effectiveContext === context
                        ? execution
                        : { ...execution, context: effectiveContext };
                  const inputObject = isRecord(input) ? input : {};
                  const { scope: requestedScope, ...toolArgs } = inputObject;
                  const scope: CompanionScope =
                    scoped && requestedScope !== "private" ? effectiveContext.companionScope : "private";
                  const needsApproval = pluginNeedsApproval(
                    effectiveContext,
                    scope,
                    initialConfirm,
                  );
                  return Effect.context<never>().pipe(
                    Effect.flatMap((effectContext) => {
                      const runRecheck = Effect.runPromiseWith(effectContext);
                      return requestOperationKey(request, thread, currentTool.name).pipe(
                        Effect.flatMap((operationKey) =>
                          Effect.tryPromise({
                            try: async (signal) => {
                              if (needsApproval) {
                                if (policy.triggerOrigin === "auto") {
                                  throw new Error(
                                    `Plugin tool "${currentTool.name}" requires interactive approval and is disabled during automated turns.`,
                                  );
                                }
                                if (isProtectedXtworkThread(thread.threadId) || effectiveExecution !== undefined) {
                                  if (!im) throw new Error("Local approval is unavailable.");
                                  await im.approvals.require(
                                    effectiveExecution ?? { turnId: thread.threadId, context: effectiveContext },
                                    currentTool.name,
                                    { input, scope },
                                    signal,
                                  );
                                } else {
                                  await plugins.approvals.require(
                                    {
                                      threadId: thread.threadId,
                                      ...(thread.runId !== undefined ? { runId: thread.runId } : {}),
                                      pluginId,
                                      toolName: currentTool.name,
                                      input,
                                    },
                                    signal,
                                  );
                                }
                              }
                              const cachedTool = activeTools.get(currentTool.name);
                              if (cachedTool === undefined) {
                                throw new Error(`Plugin tool "${currentTool.name}" is disabled.`);
                              }
                              const latestTool = (await host.list(signal)).find(
                                (entry) => entry.name === currentTool.name,
                              );
                              if (latestTool === undefined) {
                                throw new Error(`Plugin tool "${currentTool.name}" is disabled.`);
                              }
                              const latestReadOnly = isReadOnlyPluginTool(latestTool);
                              const latestConfirm = latestTool.confirm === true;
                              const latestDescription = latestTool.description;
                              const latestDescriptorHash = latestTool.descriptorHash;
                              if (
                                latestReadOnly !== initialReadOnly ||
                                latestConfirm !== initialConfirm ||
                                latestDescription !== initialDescription ||
                                !equalPluginValue(latestTool.inputSchema, initialInputSchema) ||
                                (initialDescriptorHash !== undefined &&
                                  latestDescriptorHash !== initialDescriptorHash)
                              ) {
                                throw new Error(
                                  `Plugin tool "${currentTool.name}" changed while executing. Please re-run the tool.`,
                                );
                              }
                              const recheckedPolicy = await runRecheck(
                                resolvePluginCallerPolicy({
                                  threadId: thread.threadId,
                                  runId: thread.runId,
                                  subagent: thread.subagent,
                                  execution,
                                  projection,
                                  toolName: latestTool.name,
                                  readOnly: latestReadOnly,
                                }),
                              );
                              if (!recheckedPolicy.allowed) {
                                throw new Error(recheckedPolicy.reason);
                              }
                              if (needsApproval && recheckedPolicy.triggerOrigin === "auto") {
                                throw new Error(
                                  `Plugin tool "${latestTool.name}" requires interactive approval and is disabled during automated turns.`,
                                );
                              }
                              return host.invoke(
                                latestTool.name,
                                (scoped ? toolArgs : input ?? {}) as typeof input & {},
                                {
                                  threadId: thread.threadId,
                                  operationKey,
                                  ...(scoped ? { scope } : {}),
                                },
                                signal,
                                needsApproval,
                                latestReadOnly,
                                latestDescriptorHash ?? initialDescriptorHash,
                              );
                            },
                            catch: pluginHostError,
                          }),
                        ),
                        Effect.match({
                          onFailure: (error) => toolError(error.message),
                          onSuccess: (value) =>
                            new McpSchema.CallToolResult({
                          isError: false,
                          content: [
                            {
                              type: "text",
                              text: typeof value === "string" ? value : JSON.stringify(value),
                            },
                          ],
                          ...(isRecord(value) ? { structuredContent: value } : {}),
                        }),
                    }),
                  );
                    }),
                  );
                }),
              );
            }),
        });
      }
      yield* server.notifications["notifications/tools/list_changed"]({}).pipe(Effect.ignore);
    });

    const syncTools = () =>
      syncLock
        .withPermits(1)(syncToolsOnce)
        .pipe(Effect.catch((error) => Effect.logWarning("Could not sync Xtwork plugin tools", error)));
    registerPluginToolSync(plugins, syncTools);

    const services = yield* Effect.context<never>();
    const runSync = Effect.runPromiseWith(services);

    yield* Effect.acquireRelease(
      Effect.sync(() => {
        const unsubEvents = plugins.events.subscribe((event) => {
          if (event.event === "plugin.snapshotChanged") {
            recordSnapshotPluginIds(event.data);
            void runSync(syncTools());
          }
        });
        const unsubHost = host.onEvent((event, payload) => {
          if (event === "server.snapshotChanged") {
            recordSnapshotPluginIds(payload);
            void runSync(syncTools());
          }
        });
        return () => {
          unsubHost();
          unsubEvents();
        };
      }),
      (dispose) => Effect.sync(dispose),
    );

    yield* syncTools();
  }),
);
