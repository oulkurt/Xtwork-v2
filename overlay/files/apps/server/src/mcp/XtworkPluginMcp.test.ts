import * as NodeHttpPlatform from "@effect/platform-node/NodeHttpPlatform";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { EnvironmentId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import { McpProtocol, McpSchema, McpServer } from "effect/ai";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { HttpRouter } from "effect/http";
import * as Layer from "effect/Layer";
import * as XtworkImMcp from "../im/XtworkImMcp.ts";
import * as McpHttpServer from "./McpHttpServer.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import { XtworkPluginApprovals } from "./XtworkPluginApprovals.ts";
import type { PluginTool, XtworkPluginHost } from "./XtworkPluginHost.ts";
import * as XtworkPluginMcp from "./XtworkPluginMcp.ts";
import { makeXtworkPlugins, XtworkPluginEvents, XtworkPlugins } from "./XtworkPluginService.ts";

const client = McpSchema.McpServerClient.of({
  clientId: 1,
  clientCapabilities: {},
  clientInfo: { name: "mcp-test", version: "1.0.0" },
  protocolVersion: "2025-06-18",
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "mcp-test", version: "1.0.0" },
  },
  getClient: Effect.die("unused"),
});

const desktopInvocation = {
  environmentId: EnvironmentId.make("env-1"),
  capabilities: new Set(),
  issuedAt: 0,
  requestNamespace: "ns",
  thread: {
    threadId: ThreadId.make("thread-1"),
    providerSessionId: "sess-1",
    providerInstanceId: ProviderInstanceId.make("pi"),
  },
  client: undefined,
} satisfies McpInvocationContext.McpInvocationScope;

it.effect(
  "registers app__current_time, syncs dynamic tools, gates visibility, and enforces desktop approvals",
  () =>
    Effect.gen(function* () {
      let tools: PluginTool[] = [
        {
          name: "todo__list",
          title: "List todos",
          description: "List todos",
          readOnly: true,
          inputSchema: { type: "object", properties: {} },
        },
        {
          name: "obsidian__write",
          title: "Write note",
          description: "Write markdown note",
          confirm: true,
          inputSchema: {
            type: "object",
            properties: { path: { type: "string" } },
          },
        },
      ];
      const invocations: Array<{ name: string; approved: boolean }> = [];
      let eventListener: ((event: string, payload: unknown) => void) | undefined;

      const host = {
        onEvent: (listener: (event: string, payload: unknown) => void) => {
          eventListener = listener;
          return () => {
            eventListener = undefined;
          };
        },
        list: async () => tools,
        invoke: async (
          name: string,
          _input: unknown,
          _context: unknown,
          _signal: AbortSignal,
          approved = false,
        ) => {
          invocations.push({ name, approved });
          return { ok: true, name, approved };
        },
      } as unknown as XtworkPluginHost;

      const approvals = new XtworkPluginApprovals();
      const events = new XtworkPluginEvents();
      const plugins = makeXtworkPlugins({ host, approvals, events });

      const mcpLayer = Layer.mergeAll(XtworkPluginMcp.layer, XtworkPluginMcp.visibilityLayer).pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provide(Layer.succeed(XtworkPlugins, plugins)),
      );

      const env = yield* Layer.build(mcpLayer);
      const server = Context.get(env, McpServer.McpServer);
      const registered = server.tools.map((entry) => entry.tool.name);
      expect(registered).toContain("app__current_time");
      expect(registered).toContain("todo__list");
      expect(registered).toContain("obsidian__write");

      const active = XtworkPluginMcp.getActivePluginTools(plugins);
      expect(active.has("todo__list")).toBe(true);
      expect(active.has("obsidian__write")).toBe(true);

      const timeResult = yield* server
        .callTool({ name: "app__current_time", arguments: {} })
        .pipe(
          Effect.provideService(McpSchema.McpServerClient, client),
          Effect.provideService(McpInvocationContext.McpInvocationContext, desktopInvocation),
        );
      expect(timeResult.isError).toBe(false);
      expect(timeResult.structuredContent).toMatchObject({
        timeZone: expect.any(String),
        localDate: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/u),
        localTime: expect.stringMatching(/^\d{2}:\d{2}:\d{2}$/u),
        offsetMinutes: expect.any(Number),
      });

      const writeFiber = yield* server
        .callTool({ name: "obsidian__write", arguments: { path: "daily.md" } })
        .pipe(
          Effect.provideService(McpSchema.McpServerClient, client),
          Effect.provideService(McpInvocationContext.McpInvocationContext, desktopInvocation),
          Effect.forkChild,
        );

      yield* Effect.yieldNow;
      const pending = approvals.list("thread-1");
      expect(pending).toHaveLength(1);
      expect(pending[0]?.toolName).toBe("obsidian__write");
      expect(approvals.decide(pending[0]!.id, true)).toBe(true);
      const writeResult = yield* Fiber.join(writeFiber);
      expect(writeResult.isError).toBe(false);
      expect(invocations).toEqual([{ name: "obsidian__write", approved: true }]);

      tools = [tools[0]!];
      eventListener?.("server.snapshotChanged", {
        plugins: [{ pluginId: "todo", tools: ["todo__list"] }],
      });
      yield* plugins.syncTools();
      expect(active.has("todo__list")).toBe(true);
      expect(active.has("obsidian__write")).toBe(false);

      const disabledCall = yield* server
        .callTool({ name: "obsidian__write", arguments: { path: "daily.md" } })
        .pipe(
          Effect.provideService(McpSchema.McpServerClient, client),
          Effect.provideService(McpInvocationContext.McpInvocationContext, desktopInvocation),
          Effect.result,
        );
      expect(disabledCall._tag).toBe("Failure");
    }).pipe(Effect.scoped),
);

it.effect("rejects disabled tool inside handle even without visibilityLayer", () =>
  Effect.gen(function* () {
    let tools: PluginTool[] = [
      {
        name: "obsidian__write",
        title: "Write note",
        description: "Write markdown note",
        inputSchema: { type: "object", properties: { path: { type: "string" } } },
      },
    ];
    const host = {
      onEvent: () => () => undefined,
      list: async () => tools,
      invoke: async () => ({ ok: true }),
    } as unknown as XtworkPluginHost;
    const plugins = makeXtworkPlugins({ host });
    const mcpLayer = XtworkPluginMcp.layer.pipe(
      Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
      Layer.provide(Layer.succeed(XtworkPlugins, plugins)),
    );
    const env = yield* Layer.build(mcpLayer);
    const server = Context.get(env, McpServer.McpServer);

    tools = [];
    yield* plugins.syncTools();

    const disabledCall = yield* server
      .callTool({ name: "obsidian__write", arguments: { path: "daily.md" } })
      .pipe(
        Effect.provideService(McpSchema.McpServerClient, client),
        Effect.provideService(McpInvocationContext.McpInvocationContext, desktopInvocation),
      );
    expect(disabledCall.isError).toBe(true);
  }).pipe(Effect.scoped),
);

it.effect("keeps external and built-in team tools visible through the plugin filter on MCP tools/list", () =>
  Effect.gen(function* () {
    const tools: PluginTool[] = [];
    const host = {
      onEvent: () => () => undefined,
      list: async () => tools,
      invoke: async () => ({ ok: true }),
    } as unknown as XtworkPluginHost;
    const plugins = makeXtworkPlugins({ host });

    const externalToolLayer = Layer.effectDiscard(
      Effect.gen(function* () {
        const server = yield* McpServer.McpServer;
        yield* server.addTool({
          tool: new McpSchema.Tool({
            name: "extmcp__demo__ping",
            title: "Ping",
            description: "Ping the demo server",
            inputSchema: { type: "object", properties: {} },
          }),
          annotations: Context.empty(),
          handle: () =>
            Effect.succeed(
              new McpSchema.CallToolResult({
                isError: false,
                content: [{ type: "text", text: "pong" }],
              }),
            ),
        });
      }),
    );

    const httpLayer = McpServer.layerHttp({
      name: "test-mcp",
      version: "1.0.0",
      path: "/mcp",
      protocols: [McpProtocol.v2025_06_18],
      registrations: Layer.mergeAll(
        XtworkPluginMcp.layer,
        XtworkPluginMcp.visibilityLayer,
        externalToolLayer,
        XtworkImMcp.layer,
      ),
    }).pipe(
      Layer.provide(Layer.succeed(XtworkPlugins, plugins)),
      Layer.provide(NodeHttpPlatform.layer.pipe(Layer.provideMerge(NodeServices.layer))),
    );

    const { handler, dispose } = yield* Effect.acquireRelease(
      Effect.sync(() => HttpRouter.toWebHandler(httpLayer, { disableLogger: true })),
      ({ dispose }) => Effect.promise(dispose),
    );
    void dispose;

    const headers = {
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
    };

    const initRes = yield* Effect.promise(() =>
      handler(
        new Request("http://t3.test/mcp", {
          method: "POST",
          headers,
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: {
              protocolVersion: "2025-06-18",
              capabilities: {},
              clientInfo: { name: "test", version: "1.0.0" },
            },
          }),
        }),
      ),
    );
    expect(initRes.status).toBe(200);
    const sessionId = initRes.headers.get("mcp-session-id")!;

    const listRes = yield* Effect.promise(() =>
      handler(
        new Request("http://t3.test/mcp", {
          method: "POST",
          headers: { ...headers, "mcp-session-id": sessionId },
          body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
        }),
      ),
    );
    const body = (yield* Effect.promise(() => listRes.json())) as {
      result: { tools: Array<{ name: string }> };
    };
    const names = body.result.tools.map((tool) => tool.name);
    expect(names).toContain("extmcp__demo__ping");
    expect(names.filter((name) => name.startsWith("team__")).sort()).toEqual([
      "team__channels_list", "team__draft_stage", "team__messages_read", "team__messages_search",
    ]);
  }).pipe(Effect.scoped),
);

it.effect("treats the malformed extmcp__ping name as an inactive plugin tool on MCP tools/list", () =>
  Effect.gen(function* () {
    const tools: PluginTool[] = [];
    const host = {
      onEvent: () => () => undefined,
      list: async () => tools,
      invoke: async () => ({ ok: true }),
    } as unknown as XtworkPluginHost;
    const plugins = makeXtworkPlugins({ host });

    const strayToolLayer = Layer.effectDiscard(
      Effect.gen(function* () {
        const server = yield* McpServer.McpServer;
        yield* server.addTool({
          tool: new McpSchema.Tool({
            name: "extmcp__ping",
            title: "Stray ping",
            description: "A malformed external-looking tool name",
            inputSchema: { type: "object", properties: {} },
          }),
          annotations: Context.empty(),
          handle: () =>
            Effect.succeed(
              new McpSchema.CallToolResult({
                isError: false,
                content: [{ type: "text", text: "pong" }],
              }),
            ),
        });
      }),
    );

    const httpLayer = McpServer.layerHttp({
      name: "test-mcp",
      version: "1.0.0",
      path: "/mcp",
      protocols: [McpProtocol.v2025_06_18],
      registrations: Layer.mergeAll(
        XtworkPluginMcp.layer,
        XtworkPluginMcp.visibilityLayer,
        strayToolLayer,
      ),
    }).pipe(
      Layer.provide(Layer.succeed(XtworkPlugins, plugins)),
      Layer.provide(NodeHttpPlatform.layer.pipe(Layer.provideMerge(NodeServices.layer))),
    );

    const { handler, dispose } = yield* Effect.acquireRelease(
      Effect.sync(() => HttpRouter.toWebHandler(httpLayer, { disableLogger: true })),
      ({ dispose }) => Effect.promise(dispose),
    );
    void dispose;

    const headers = {
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
    };

    const initRes = yield* Effect.promise(() =>
      handler(
        new Request("http://t3.test/mcp", {
          method: "POST",
          headers,
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: {
              protocolVersion: "2025-06-18",
              capabilities: {},
              clientInfo: { name: "test", version: "1.0.0" },
            },
          }),
        }),
      ),
    );
    expect(initRes.status).toBe(200);
    const sessionId = initRes.headers.get("mcp-session-id")!;

    const listRes = yield* Effect.promise(() =>
      handler(
        new Request("http://t3.test/mcp", {
          method: "POST",
          headers: { ...headers, "mcp-session-id": sessionId },
          body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
        }),
      ),
    );
    const body = (yield* Effect.promise(() => listRes.json())) as {
      result: { tools: Array<{ name: string }> };
    };
    expect(body.result.tools.map((tool) => tool.name)).not.toContain("extmcp__ping");
    expect(body.result.tools.map((tool) => tool.name)).toContain("app__current_time");
  }).pipe(Effect.scoped),
);

it.effect("hides disabled plugin tools via visibilityLayer on MCP tools/list", () =>
  Effect.gen(function* () {
    let tools: PluginTool[] = [
      {
        name: "todo__list",
        title: "List todos",
        description: "List todos",
        readOnly: true,
        inputSchema: { type: "object", properties: {} },
      },
      {
        name: "calendar__create",
        title: "Create event",
        description: "Create calendar event",
        inputSchema: { type: "object", properties: {} },
      },
    ];
    const host = {
      onEvent: () => () => undefined,
      list: async () => tools,
      invoke: async () => ({ ok: true }),
    } as unknown as XtworkPluginHost;
    const plugins = makeXtworkPlugins({ host });

    const httpLayer = McpServer.layerHttp({
      name: "test-mcp",
      version: "1.0.0",
      path: "/mcp",
      protocols: [McpProtocol.v2025_06_18],
      registrations: Layer.mergeAll(XtworkPluginMcp.layer, XtworkPluginMcp.visibilityLayer),
    }).pipe(
      Layer.provide(Layer.succeed(XtworkPlugins, plugins)),
      Layer.provide(NodeHttpPlatform.layer.pipe(Layer.provideMerge(NodeServices.layer))),
    );

    const { handler, dispose } = yield* Effect.acquireRelease(
      Effect.sync(() => HttpRouter.toWebHandler(httpLayer, { disableLogger: true })),
      ({ dispose }) => Effect.promise(dispose),
    );
    void dispose;

    const headers = {
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
    };

    const initRes = yield* Effect.promise(() =>
      handler(
        new Request("http://t3.test/mcp", {
          method: "POST",
          headers,
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: {
              protocolVersion: "2025-06-18",
              capabilities: {},
              clientInfo: { name: "test", version: "1.0.0" },
            },
          }),
        }),
      ),
    );
    expect(initRes.status).toBe(200);
    const sessionId = initRes.headers.get("mcp-session-id")!;

    const listNames = async () => {
      const res = await handler(
        new Request("http://t3.test/mcp", {
          method: "POST",
          headers: { ...headers, "mcp-session-id": sessionId },
          body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
        }),
      );
      const body = (await res.json()) as { result: { tools: Array<{ name: string }> } };
      return body.result.tools.map((tool) => tool.name);
    };

    expect(yield* Effect.promise(() => listNames())).toEqual(
      expect.arrayContaining(["app__current_time", "todo__list", "calendar__create"]),
    );

    tools = [tools[0]!];
    yield* plugins.syncTools();

    const afterDisable = yield* Effect.promise(() => listNames());
    expect(afterDisable).toContain("app__current_time");
    expect(afterDisable).toContain("todo__list");
    expect(afterDisable).not.toContain("calendar__create");
  }).pipe(Effect.scoped),
);
