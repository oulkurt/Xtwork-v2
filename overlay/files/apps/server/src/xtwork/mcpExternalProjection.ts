// @effect-diagnostics effectTryWithoutCatch:off
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";
import { McpSchema, McpServer } from "effect/ai";
import { isExternalMcpToolName } from "@t3tools/shared/xtworkMcp";
import { isImThread } from "../im/XtworkImSecurity.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import type { XtworkMcpToolCallResult, XtworkMcpToolResultContent } from "./mcpTransports.ts";
import { McpTransportError } from "./mcpTransports.ts";
import { XtworkMcpService, type McpServiceShape, type XtworkMcpProjectedTool } from "./mcpService.ts";

const activeToolsByService = new WeakMap<object, Map<string, XtworkMcpProjectedTool>>();
const defaultActiveTools = new Map<string, XtworkMcpProjectedTool>();

export const getActiveExternalMcpTools = (
  service: McpServiceShape | undefined,
): Map<string, XtworkMcpProjectedTool> => {
  if (service === undefined) return defaultActiveTools;
  let map = activeToolsByService.get(service);
  if (map === undefined) {
    map = new Map<string, XtworkMcpProjectedTool>();
    activeToolsByService.set(service, map);
  }
  return map;
};

const toolError = (message: string) =>
  new McpSchema.CallToolResult({ isError: true, content: [{ type: "text", text: message }] });

const toMcpContent = (content: readonly XtworkMcpToolResultContent[]) => {
  const out: Array<
    | { type: "text"; text: string }
    | { type: "image"; data: Uint8Array; mimeType: string }
    | { type: "audio"; data: Uint8Array; mimeType: string }
    | {
        type: "resource";
        resource:
          | { uri: string; mimeType?: string; text: string }
          | { uri: string; mimeType?: string; blob: Uint8Array };
      }
    | { type: "resource_link"; uri: string; name: string; description?: string; mimeType?: string }
  > = [];
  for (const block of content) {
    if (block.type === "text") {
      out.push({ type: "text", text: block.text });
    } else if (block.type === "image") {
      out.push({ type: "image", data: new Uint8Array(Buffer.from(block.data, "base64")), mimeType: block.mimeType });
    } else if (block.type === "audio") {
      out.push({ type: "audio", data: new Uint8Array(Buffer.from(block.data, "base64")), mimeType: block.mimeType });
    } else if (block.type === "resource") {
      if (typeof block.resource.text === "string") {
        out.push({
          type: "resource",
          resource: {
            uri: block.resource.uri,
            ...(block.resource.mimeType !== undefined ? { mimeType: block.resource.mimeType } : {}),
            text: block.resource.text,
          },
        });
      } else if (typeof block.resource.blob === "string") {
        out.push({
          type: "resource",
          resource: {
            uri: block.resource.uri,
            ...(block.resource.mimeType !== undefined ? { mimeType: block.resource.mimeType } : {}),
            blob: new Uint8Array(Buffer.from(block.resource.blob, "base64")),
          },
        });
      }
    } else if (block.type === "resource_link") {
      out.push({
        type: "resource_link",
        uri: block.uri,
        name: block.name ?? block.uri,
        ...(block.description !== undefined ? { description: block.description } : {}),
        ...(block.mimeType !== undefined ? { mimeType: block.mimeType } : {}),
      });
    }
  }
  return out;
};

const toCallToolResult = (result: XtworkMcpToolCallResult) =>
  new McpSchema.CallToolResult({
    isError: result.isError,
    content: toMcpContent(result.content) as never,
    ...(result.structuredContent !== undefined ? { structuredContent: result.structuredContent } : {}),
  });

const nonEmptyDescription = (tool: XtworkMcpProjectedTool): string =>
  tool.description.length > 0
    ? tool.description
    : `External MCP tool "${tool.toolName}" from server "${tool.serverId}".`;

export const visibilityLayer = McpServer.visibility(
  Effect.gen(function* () {
    const serviceOption = yield* Effect.serviceOption(XtworkMcpService);
    const service = Option.getOrUndefined(serviceOption);
    return ({ target }: McpServer.MiddlewareOptions) =>
      Effect.gen(function* () {
        if (!isExternalMcpToolName(target)) return true;
        const activeTools = getActiveExternalMcpTools(service);
        if (!activeTools.has(target)) return false;
        const invocation = Option.getOrUndefined(
          yield* Effect.serviceOption(McpInvocationContext.McpInvocationContext),
        );
        const thread = invocation?.thread;
        if (thread === undefined) return false;
        if (isImThread(thread.threadId) || invocation?.imExecution !== undefined) return false;
        return true;
      });
  }),
  { global: true },
);

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const serviceOption = yield* Effect.serviceOption(XtworkMcpService);
    const service = Option.getOrUndefined(serviceOption);
    if (service === undefined) return;

    const server = yield* McpServer.McpServer;
    const activeTools = getActiveExternalMcpTools(service);
    const syncLock = Semaphore.makeUnsafe(1);

    const syncToolsOnce = Effect.gen(function* () {
      const projected = service.getActiveProjectedTools();
      const nextNames = new Set(projected.map((tool) => tool.projectedName));
      for (const existingName of [...activeTools.keys()]) {
        if (!nextNames.has(existingName)) {
          activeTools.delete(existingName);
        }
      }
      for (const tool of projected) {
        activeTools.set(tool.projectedName, tool);
        const annotations: Record<string, unknown> = {};
        if (tool.annotations?.readOnlyHint === true) annotations.readOnlyHint = true;
        if (tool.annotations?.destructiveHint === true) annotations.destructiveHint = true;
        if (tool.annotations?.idempotentHint === true) annotations.idempotentHint = true;
        if (tool.annotations?.openWorldHint === true) annotations.openWorldHint = true;
        if (tool.annotations?.title !== undefined) annotations.title = tool.annotations.title;
        yield* server.addTool({
          tool: new McpSchema.Tool({
            name: tool.projectedName,
            ...(tool.title !== undefined ? { title: tool.title } : {}),
            description: nonEmptyDescription(tool),
            inputSchema: tool.inputSchema as never,
            ...(Object.keys(annotations).length > 0 ? { annotations: annotations as never } : {}),
          }),
          annotations: Context.empty(),
          handle: (input) =>
            Effect.withFiber((fiber) => {
              const currentTool = activeTools.get(tool.projectedName);
              if (currentTool === undefined) {
                return Effect.succeed(
                  toolError(`External MCP tool "${tool.projectedName}" is no longer active.`),
                );
              }
              const invocation = Option.getOrUndefined(
                Context.getOption(fiber.context, McpInvocationContext.McpInvocationContext),
              );
              const thread = invocation?.thread;
              if (thread === undefined) {
                return Effect.succeed(toolError("External MCP tools require a local chat session."));
              }
              if (isImThread(thread.threadId) || invocation?.imExecution !== undefined) {
                return Effect.succeed(toolError("External MCP tools are unavailable on IM threads."));
              }
              return Effect.tryPromise({
                try: (signal) =>
                  service.callProjectedTool(
                    tool.projectedName,
                    typeof input === "object" && input !== null ? (input as Record<string, unknown>) : {},
                    signal,
                  ),
                catch: (error) =>
                  error instanceof McpTransportError
                    ? error
                    : new McpTransportError(error instanceof Error ? error.message : String(error)),
              }).pipe(
                Effect.match({
                  onFailure: (error) =>
                    toolError(error instanceof Error ? error.message : String(error)),
                  onSuccess: (result) => toCallToolResult(result),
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
        .pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Could not sync external MCP tools", cause),
          ),
        );

    const services = yield* Effect.context<never>();
    const runSync = Effect.runPromiseWith(services);

    yield* Effect.acquireRelease(
      Effect.sync(() => {
        const unsubscribe = service.onToolsChanged(() => {
          void runSync(syncTools());
        });
        return () => {
          unsubscribe();
        };
      }),
      (dispose) => Effect.sync(dispose),
    );

    yield* syncTools();
  }),
);

export const internalUtilsForTests = {
  toCallToolResult,
  toMcpContent,
} as const;
