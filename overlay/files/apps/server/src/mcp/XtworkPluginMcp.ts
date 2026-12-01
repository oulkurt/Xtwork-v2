// @effect-diagnostics nodeBuiltinImport:off - hashes an MCP request identity for plugin storage.
import * as NodeCrypto from "node:crypto";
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
  isLeaderDesktopThread,
  isNavigatorPluginToolAllowed,
  pluginNeedsApproval,
  type CompanionScope,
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

export const visibilityLayer = McpServer.visibility(
  Effect.gen(function* () {
    const plugins = Option.getOrUndefined(yield* Effect.serviceOption(XtworkPlugins));
    const activeTools = getActivePluginTools(plugins);
    return ({ target }: McpServer.MiddlewareOptions) =>
      Effect.gen(function* () {
        if (
          !isPluginToolName(target) ||
          target === "app__current_time" ||
          target.startsWith("im__") ||
          target.startsWith("navigator__")
        ) {
          return true;
        }
        const tool = activeTools.get(target);
        if (!tool) return false;
        const invocation = Option.getOrUndefined(
          yield* Effect.serviceOption(McpInvocationContext.McpInvocationContext),
        );
        const threadId = invocation?.thread?.threadId;
        if (!threadId) return true;
        const execution = invocation?.imExecution;
        const protectedThread = isProtectedXtworkThread(threadId);
        if (protectedThread && !execution) return false;
        const leaderDesktop = !protectedThread && isLeaderDesktopThread(threadId);
        const crewEntry =
          !protectedThread && !leaderDesktop ? getXtworkCrewRunByThread(threadId) : undefined;
        const legacyCrewLeader =
          !protectedThread && !leaderDesktop && !crewEntry
            ? findXtworkLeaderByCrewThread(threadId)
            : undefined;
        const isCrewThread =
          !protectedThread &&
          !leaderDesktop &&
          (threadId.startsWith("xtwork-crew-") || crewEntry !== undefined || legacyCrewLeader !== undefined);
        const crewLeader = crewEntry ? crewEntry.leader : legacyCrewLeader;
        const leader = execution?.context.leaderId
          ? findXtworkLeaderById(execution.context.leaderId)
          : leaderDesktop
            ? findXtworkLeaderByDesktopThread(threadId)
            : crewLeader;
        if (leaderDesktop) {
          if (!leader || leader.status !== "active" || leader.pinnedThreadId !== threadId) {
            return false;
          }
        }
        if (isCrewThread) {
          if (crewEntry !== undefined) {
            if (
              (crewEntry.crew.state !== "launching" && crewEntry.crew.state !== "running") ||
              !crewEntry.leader ||
              crewEntry.leader.status !== "active"
            ) {
              return false;
            }
          } else if (!legacyCrewLeader || legacyCrewLeader.status !== "active") {
            return false;
          }
        }
        if (!leader) return !protectedThread && !isCrewThread;
        if (leader.status === "archived") return false;
        const runId = invocation?.thread?.runId;
        const exactRunPolicy = runId ? getXtworkRunPolicy(runId) : undefined;
        const exactOrigin =
          exactRunPolicy && exactRunPolicy.threadId === threadId ? exactRunPolicy.triggerOrigin : undefined;
        const triggerOrigin = execution
          ? (exactOrigin ?? execution.context.triggerOrigin ?? "im_inbound")
          : isCrewThread
            ? (exactOrigin ?? resolveXtworkRunTriggerOrigin(threadId) ?? "desktop_user")
            : runId !== undefined
              ? (resolveXtworkRunTriggerOrigin(threadId, runId) ?? "auto")
              : (resolveXtworkRunTriggerOrigin(threadId) ?? "desktop_user");
        return isNavigatorPluginToolAllowed({
          policy: leader.pluginToolPolicy,
          capabilityTier: leader.capabilityTier,
          triggerOrigin,
          toolName: target,
          readOnly: isReadOnlyPluginTool(tool),
        });
      });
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
              const invocation = Option.getOrUndefined(
                Context.getOption(fiber.context, McpInvocationContext.McpInvocationContext),
              );
              const thread = invocation?.thread;
              if (thread === undefined) {
                return Effect.succeed(toolError("This plugin tool requires a local chat session."));
              }
              const execution = invocation?.imExecution;
              if (isProtectedXtworkThread(thread.threadId) && !execution) {
                return Effect.succeed(toolError("No active IM turn was found."));
              }
              const protectedThread = isProtectedXtworkThread(thread.threadId);
              const leaderDesktop = !protectedThread && isLeaderDesktopThread(thread.threadId);
              const crewEntry =
                !protectedThread && !leaderDesktop ? getXtworkCrewRunByThread(thread.threadId) : undefined;
              const legacyCrewLeader =
                !protectedThread && !leaderDesktop && !crewEntry
                  ? findXtworkLeaderByCrewThread(thread.threadId)
                  : undefined;
              const isCrewThread =
                !protectedThread &&
                !leaderDesktop &&
                (thread.threadId.startsWith("xtwork-crew-") ||
                  crewEntry !== undefined ||
                  legacyCrewLeader !== undefined);
              const crewLeader = crewEntry ? crewEntry.leader : legacyCrewLeader;
              const leader = execution?.context.leaderId
                ? findXtworkLeaderById(execution.context.leaderId)
                : leaderDesktop
                  ? findXtworkLeaderByDesktopThread(thread.threadId)
                  : crewLeader;
              if (leaderDesktop && (!leader || leader.status !== "active" || leader.pinnedThreadId !== thread.threadId)) {
                return Effect.succeed(toolError("Plugin tools are disabled for unpinned or archived Navigator threads."));
              }
              if (isCrewThread) {
                if (crewEntry !== undefined) {
                  if (
                    (crewEntry.crew.state !== "launching" && crewEntry.crew.state !== "running") ||
                    !crewEntry.leader ||
                    crewEntry.leader.status !== "active"
                  ) {
                    return Effect.succeed(
                      toolError("Plugin tools are disabled because the Crew run or Navigator is unavailable."),
                    );
                  }
                } else if (!legacyCrewLeader || legacyCrewLeader.status !== "active") {
                  return Effect.succeed(
                    toolError("Plugin tools are disabled because the owning Navigator is unavailable."),
                  );
                }
              }
              if (leader?.status === "archived") {
                return Effect.succeed(toolError("Plugin tools are disabled because the Navigator is archived."));
              }
              if (leader) {
                const exactRunPolicy = thread.runId ? getXtworkRunPolicy(thread.runId) : undefined;
                const exactOrigin =
                  exactRunPolicy && exactRunPolicy.threadId === thread.threadId
                    ? exactRunPolicy.triggerOrigin
                    : undefined;
                const triggerOrigin = execution
                  ? (exactOrigin ?? execution.context.triggerOrigin ?? "im_inbound")
                  : isCrewThread
                    ? (exactOrigin ?? resolveXtworkRunTriggerOrigin(thread.threadId) ?? "desktop_user")
                    : thread.runId !== undefined
                      ? (resolveXtworkRunTriggerOrigin(thread.threadId, thread.runId) ?? "auto")
                      : (resolveXtworkRunTriggerOrigin(thread.threadId) ?? "desktop_user");
                if (
                  !isNavigatorPluginToolAllowed({
                    policy: leader.pluginToolPolicy,
                    capabilityTier: leader.capabilityTier,
                    triggerOrigin,
                    toolName: currentTool.name,
                    readOnly,
                  })
                ) {
                  return Effect.succeed(
                    toolError(`Plugin tool "${currentTool.name}" is not authorized for this Navigator.`),
                  );
                }
              }
              const context = execution?.context ?? desktopContext;
              const inputObject = isRecord(input) ? input : {};
              const { scope: requestedScope, ...toolArgs } = inputObject;
              const scope: CompanionScope =
                scoped && requestedScope !== "private" ? context.companionScope : "private";
              const needsApproval = pluginNeedsApproval(
                context,
                scope,
                currentTool.confirm === true,
              );
              const request = Context.getOrUndefined(
                fiber.context,
                HttpServerRequest.HttpServerRequest,
              );
              const pluginId =
                pluginIdByTool.get(currentTool.name) ??
                currentTool.name.split("__")[0] ??
                currentTool.name;
              return requestOperationKey(request, thread, currentTool.name).pipe(
                Effect.flatMap((operationKey) =>
                  Effect.tryPromise({
                    try: async (signal) => {
                      if (needsApproval) {
                        if (isProtectedXtworkThread(thread.threadId) || execution !== undefined) {
                          if (!im) throw new Error("Local approval is unavailable.");
                          await im.approvals.require(
                            execution ?? { turnId: thread.threadId, context },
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
                      return host.invoke(
                        currentTool.name,
                        (scoped ? toolArgs : input ?? {}) as typeof input & {},
                        {
                          threadId: thread.threadId,
                          operationKey,
                          ...(scoped ? { scope } : {}),
                        },
                        signal,
                        needsApproval,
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
