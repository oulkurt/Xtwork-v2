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
import { isExternalMcpToolName } from "@t3tools/shared/xtworkMcp";
import { isOpenArtifactsToolName } from "@t3tools/shared/xtworkArtifacts";
import { isNavigatorTool, isTeamTool } from "../im/XtworkImMcp.ts";
import {
  desktopContext,
  isImThread,
  pluginNeedsApproval,
  type CompanionScope,
} from "../im/XtworkImSecurity.ts";
import { XtworkIm } from "../im/XtworkImService.ts";
import {
  FIRST_PARTY_PLANNING_VAULT_TOOLS,
  invokeFirstPartyPlanningVaultTool,
  isFirstPartyPlanningVaultTool,
} from "../xtwork/planningVaultMcp.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import { forkParked, ServerActivation } from "../serverActivation.ts";
import { isPluginToolName, isRecord, type PluginTool } from "./XtworkPluginHost.ts";
import {
  pluginHostError,
  registerPluginToolSync,
  XtworkPlugins,
  type XtworkPluginsValue,
} from "./XtworkPluginService.ts";

const activeToolsByService = new WeakMap<object, Map<string, PluginTool>>();
const defaultActiveTools = new Map<string, PluginTool>();

const ALWAYS_RESERVED_PLUGIN_TOOL_PREFIXES = [
  "im__",
  "app__",
  "team__",
  "navigator__",
  "extmcp__",
  "artifact__",
] as const;

const FIRST_PARTY_PLUGIN_TOOL_PREFIXES = [
  "calendar__",
  "obsidian__",
  "todo__",
] as const;

const PLANNING_VAULT_TOOL_PREFIXES = [
  "calendar__",
  "obsidian__",
] as const;

export const isReservedBuiltinPluginToolName = (
  name: string,
  options?: {
    readonly hasPlanningVault?: boolean | undefined;
    readonly pluginSource?: string | undefined;
  },
): boolean => {
  if (
    isTeamTool(name) ||
    isNavigatorTool(name) ||
    isExternalMcpToolName(name) ||
    ALWAYS_RESERVED_PLUGIN_TOOL_PREFIXES.some((prefix) => name.startsWith(prefix))
  ) {
    return true;
  }
  if (
    options?.hasPlanningVault === true &&
    (isFirstPartyPlanningVaultTool(name) ||
      PLANNING_VAULT_TOOL_PREFIXES.some((prefix) => name.startsWith(prefix)))
  ) {
    return true;
  }
  if (
    options?.pluginSource !== undefined &&
    options.pluginSource !== "builtin" &&
    options.pluginSource !== "bundled" &&
    FIRST_PARTY_PLUGIN_TOOL_PREFIXES.some((prefix) => name.startsWith(prefix))
  ) {
    return true;
  }
  return false;
};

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

const buildToolSuccessResult = (value: unknown): McpSchema.CallToolResult => {
  if (typeof value === "string") {
    return new McpSchema.CallToolResult({
      isError: false,
      content: [{ type: "text", text: value }],
    });
  }
  const text = JSON.stringify(value);
  if (text === undefined) {
    return new McpSchema.CallToolResult({
      isError: false,
      content: [{ type: "text", text: "null" }],
    });
  }
  const parsed: unknown = JSON.parse(text);
  return new McpSchema.CallToolResult({
    isError: false,
    content: [{ type: "text", text }],
    ...(isRecord(parsed) ? { structuredContent: parsed } : {}),
  });
};

const isReadOnlyPluginTool = (tool: PluginTool): boolean =>
  tool.readOnly === true ||
  tool.name.endsWith("__list") ||
  tool.name.endsWith("__search") ||
  tool.name.endsWith("__read");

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
      Effect.succeed(
        isPluginToolName(target) &&
        target !== "app__current_time" &&
        target !== "app__prepare_feedback" &&
        !target.startsWith("im__") &&
        !isTeamTool(target) &&
        !isNavigatorTool(target) &&
        !isExternalMcpToolName(target) &&
        !isOpenArtifactsToolName(target)
          ? activeTools.has(target)
          : true,
      );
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
    const planningVault = plugins?.planningVault;
    if (plugins === undefined || (host === undefined && planningVault === undefined)) return;

    const activeTools = getActivePluginTools(plugins);
    const pluginIdByTool = new Map<string, string>();
    const pluginSourceById = new Map<string, string>();
    const syncLock = Semaphore.makeUnsafe(1);

    if (planningVault !== undefined) {
      for (const spec of FIRST_PARTY_PLANNING_VAULT_TOOLS) {
        const annotations = {
          ...(spec.readOnly ? { readOnlyHint: true } : {}),
          ...(spec.destructiveHint ? { destructiveHint: true } : {}),
          ...(spec.openWorldHint ? { openWorldHint: true } : {}),
        };
        yield* server.addTool({
          tool: new McpSchema.Tool({
            name: spec.name,
            title: spec.title,
            description: spec.description,
            inputSchema: spec.inputSchema,
            ...(Object.keys(annotations).length > 0 ? { annotations } : {}),
          }),
          annotations: spec.readOnly
            ? Context.add(Context.empty(), Tool.Readonly, true)
            : Context.empty(),
          handle: (input) =>
            Effect.withFiber((fiber) => {
              if (!activeTools.has(spec.name)) {
                return Effect.succeed(toolError(`Plugin tool "${spec.name}" is disabled.`));
              }
              const invocation = Option.getOrUndefined(
                Context.getOption(fiber.context, McpInvocationContext.McpInvocationContext),
              );
              const thread = invocation?.thread;
              if (thread === undefined) {
                return Effect.succeed(toolError("This plugin tool requires a local chat session."));
              }
              const execution = invocation?.imExecution;
              if (isImThread(thread.threadId) || execution !== undefined) {
                return Effect.succeed(
                  toolError("Calendar and Obsidian tools are unavailable on IM threads."),
                );
              }
              const request = Context.getOrUndefined(
                fiber.context,
                HttpServerRequest.HttpServerRequest,
              );
              return requestOperationKey(request, thread, spec.name).pipe(
                Effect.flatMap((operationKey) =>
                  Effect.tryPromise({
                    try: (signal) =>
                      invokeFirstPartyPlanningVaultTool(planningVault, spec.name, input, {
                        threadId: thread.threadId,
                        ...(thread.runId !== undefined ? { runId: thread.runId } : {}),
                        ...(operationKey !== undefined ? { operationKey } : {}),
                        signal,
                        triggeredBy: thread.subagent === true ? "delegation" : "user",
                        requestApproval: (pluginId, toolName, approvalInput) =>
                          plugins.approvals.require(
                            {
                              threadId: thread.threadId,
                              ...(thread.runId !== undefined ? { runId: thread.runId } : {}),
                              pluginId,
                              toolName,
                              input: approvalInput,
                            },
                            signal,
                          ),
                      }),
                    catch: pluginHostError,
                  }),
                ),
                Effect.match({
                  onFailure: (error) => toolError(error.message),
                  onSuccess: buildToolSuccessResult,
                }),
              );
            }),
        });
      }
    }

    const recordSnapshotPluginIds = (payload: unknown) => {
      if (!isRecord(payload) || !Array.isArray(payload.plugins)) return;
      for (const snapshot of payload.plugins) {
        if (!isRecord(snapshot) || typeof snapshot.pluginId !== "string") continue;
        if (typeof snapshot.source === "string") {
          pluginSourceById.set(snapshot.pluginId, snapshot.source);
        }
        if (planningVault !== undefined) {
          if (snapshot.pluginId === "calendar" && typeof snapshot.enabled === "boolean") {
            planningVault.setEnabledState({ calendarEnabled: snapshot.enabled });
          } else if (snapshot.pluginId === "obsidian" && typeof snapshot.enabled === "boolean") {
            planningVault.setEnabledState({ obsidianEnabled: snapshot.enabled });
          }
        }
        if (!Array.isArray(snapshot.tools)) continue;
        for (const toolName of snapshot.tools) {
          if (typeof toolName === "string") {
            pluginIdByTool.set(toolName, snapshot.pluginId);
          }
        }
      }
    };

    const syncToolsOnce = Effect.gen(function* () {
      const hostToolsRaw =
        host !== undefined
          ? yield* Effect.tryPromise({
              try: (signal) => host.list(signal),
              catch: pluginHostError,
            })
          : [];
      if (plugins.awaitInitialized !== undefined) {
        yield* plugins.awaitInitialized();
      }
      const hostTools = hostToolsRaw.filter((tool) => {
        const pluginId = pluginIdByTool.get(tool.name) ?? tool.name.split("__")[0] ?? tool.name;
        return !isReservedBuiltinPluginToolName(tool.name, {
          hasPlanningVault: planningVault !== undefined,
          pluginSource: pluginSourceById.get(pluginId),
        });
      });
      const enabledFirstPartyTools =
        planningVault !== undefined
          ? FIRST_PARTY_PLANNING_VAULT_TOOLS.filter((spec) =>
              spec.pluginId === "calendar"
                ? planningVault.isCalendarEnabled()
                : planningVault.isObsidianEnabled(),
            )
          : [];
      const nextNames = new Set([
        ...hostTools.map((tool) => tool.name),
        ...enabledFirstPartyTools.map((tool) => tool.name),
      ]);
      for (const existingName of [...activeTools.keys()]) {
        if (!nextNames.has(existingName)) {
          activeTools.delete(existingName);
        }
      }
      for (const spec of enabledFirstPartyTools) {
        activeTools.set(spec.name, spec);
      }
      for (const tool of hostTools) {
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
              if (isImThread(thread.threadId) && !execution) {
                return Effect.succeed(toolError("No active IM turn was found."));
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
                      if (host === undefined) {
                        throw new Error("The plugin host is unavailable.");
                      }
                      if (needsApproval) {
                        if (isImThread(thread.threadId) || execution !== undefined) {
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
                  onSuccess: buildToolSuccessResult,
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
        const unsubHost =
          host === undefined
            ? () => undefined
            : host.onEvent((event, payload) => {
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

    const activation = yield* ServerActivation;
    if (activation !== undefined) {
      yield* forkParked(syncTools());
    } else {
      yield* syncTools();
    }
  }),
);
