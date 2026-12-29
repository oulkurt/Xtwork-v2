// @effect-diagnostics nodeBuiltinImport:off
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as NodeHttpPlatform from "@effect/platform-node/NodeHttpPlatform";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  MessageId,
  NodeId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type OrchestrationV2Run,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { McpProtocol, McpSchema, McpServer } from "effect/ai";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { HttpRouter } from "effect/http";
import * as Layer from "effect/Layer";
import * as XtworkImMcp from "../im/XtworkImMcp.ts";
import * as Im from "../im/XtworkImService.ts";
import type { NavigatorTurn } from "../im/XtworkNavigatorContext.ts";
import { OrchestratorV2 } from "../orchestration-v2/Orchestrator.ts";
import { ManagedProjectFolders } from "../project/ManagedProjectFolders.ts";
import * as ServerSettings from "../serverSettings.ts";
import { createPlanningVaultRuntime } from "../xtwork/planningVaultRuntime.ts";
import * as McpHttpServer from "./McpHttpServer.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import { McpSessionRegistry } from "./McpSessionRegistry.ts";
import { liveThreadsLayer } from "./McpToolAccess.testkit.ts";
import { XtworkPluginApprovals } from "./XtworkPluginApprovals.ts";
import type { PluginSnapshot, PluginTool, XtworkPluginHost } from "./XtworkPluginHost.ts";
import * as XtworkPluginMcp from "./XtworkPluginMcp.ts";
import {
  hydratePluginsFromHost,
  makeXtworkPlugins,
  XtworkPluginEvents,
  XtworkPlugins,
} from "./XtworkPluginService.ts";

const navigatorTurn = (threadId: string): NavigatorTurn => {
  const run: OrchestrationV2Run = {
    id: RunId.make(`run-${threadId}`),
    threadId: ThreadId.make(threadId),
    ordinal: 1,
    providerInstanceId: ProviderInstanceId.make("pi"),
    modelSelection: { instanceId: ProviderInstanceId.make("pi"), model: "xtwork/standard" },
    providerThreadId: null,
    userMessageId: MessageId.make(`msg-${threadId}`),
    rootNodeId: NodeId.make(`node-${threadId}`),
    activeAttemptId: null,
    status: "starting",
    requestedAt: DateTime.makeUnsafe(0),
    startedAt: DateTime.makeUnsafe(0),
    completedAt: null,
    checkpointId: null,
    contextHandoffId: null,
  };
  return { run, runs: [run], floor: 0, message: { id: run.userMessageId, createdBy: "user", creationSource: "web" } };
};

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

it.effect("lists and calls scoped Navigator memory through the MCP and plugin visibility gates", () =>
  Effect.gen(function* () {
    const im = yield* Im.XtworkIm;
    const leaders = im.leaders!;
    const chief = yield* leaders.ensureDefaultLeader();
    const threadId = desktopInvocation.thread.threadId;
    const httpLayer = McpHttpServer.layerMcpTransport(
      Layer.merge(McpHttpServer.layerXtworkTools, McpHttpServer.layerToolSearch),
    ).pipe(
      Layer.provide(Layer.succeed(Im.XtworkIm, im)),
      Layer.provide(Layer.mock(McpSessionRegistry)({ resolve: () => Effect.succeed(desktopInvocation) })),
      Layer.provide(ServerSettings.layerTest()),
      Layer.provide(liveThreadsLayer),
      Layer.provide(NodeHttpPlatform.layer.pipe(Layer.provideMerge(NodeServices.layer))),
    );
    const { handler } = yield* Effect.acquireRelease(
      Effect.sync(() => HttpRouter.toWebHandler(httpLayer, { disableLogger: true })),
      ({ dispose }) => Effect.promise(dispose),
    );
    const headers = new Headers({
      accept: "application/json, text/event-stream",
      authorization: "Bearer navigator-test",
      "content-type": "application/json",
      "mcp-protocol-version": "2025-06-18",
      "t3-tool-exposure": "deferred",
    });
    let id = 0;
    const rpc = (method: string, params: object) =>
      Effect.promise(async () => {
        const response = await handler(new Request("http://t3.test/mcp", {
          method: "POST",
          headers,
          body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }),
        }));
        expect(response.status).toBe(200);
        if (method === "initialize") headers.set("mcp-session-id", response.headers.get("mcp-session-id")!);
        return await response.json() as {
          result: { tools: Array<{ name: string }>; structuredContent: Record<string, unknown> };
          error?: unknown;
        };
      });
    yield* rpc("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "test", version: "1.0.0" },
    });
    const listed = rpc("tools/list", {}).pipe(Effect.map(({ result }) => result.tools.map((tool) => tool.name)));
    const text = "每周五用中文发周报";
    const call = (name: string, args: object) => rpc("tools/call", { name, arguments: args });
    const save = call("navigator__memory_save", { text });
    expect(yield* listed).not.toContain("navigator__memory_save");
    expect((yield* save).error).toBeDefined();
    const originalPolicy = Im.resolveXtworkProviderPolicy(threadId);
    yield* leaders.updateLeader(chief.id, { pinnedThreadId: threadId });
    const memoryTools = [
      "navigator__memory_list",
      "navigator__memory_save",
      "navigator__memory_update",
      "navigator__memory_forget",
    ];
    expect(yield* listed).toEqual(expect.arrayContaining([...memoryTools, "navigator__task_dispatch"]));
    const chiefPolicy = Im.resolveXtworkProviderPolicy(threadId);
    expect(chiefPolicy.policyDigest).not.toBe(originalPolicy.policyDigest);
    expect((yield* save).result.structuredContent).toMatchObject({ saved: true, entry: { owner: "bot", text } });
    const list = call("navigator__memory_list", {});
    expect((yield* list).result.structuredContent).toMatchObject({ scope: "private", entries: [{ text }] });
    const prompt = yield* Im.resolveXtworkNavigatorTurnContext(navigatorTurn(threadId));
    expect(prompt).toContain(text);
    expect(prompt).toContain("mcp__t3-code__navigator__memory_save");
    im.taskQueue!.registerTaskBindings([{
      id: "audit-task",
      threadId: "audit-thread",
      leaderId: chief.id,
      originLeaderId: chief.id,
      originThreadId: threadId,
      workspaceMode: "read",
    }]);
    const readOnlyPrompt = yield* Im.resolveXtworkNavigatorTurnContext(navigatorTurn("audit-thread"));
    expect(readOnlyPrompt).toContain(text);
    expect(readOnlyPrompt).not.toContain("navigator__memory_save");
    const [receipt] = yield* im.leaderMemories!.listThreadReceipts(threadId);
    const next = yield* leaders.createLeader({ name: "设计师", pinnedThreadId: "design-thread" });
    yield* leaders.setPrimaryLeader(next.id);
    const specialistTools = yield* listed;
    expect(specialistTools).toEqual(expect.arrayContaining(memoryTools));
    expect(specialistTools).not.toContain("navigator__task_dispatch");
    expect(Im.resolveXtworkProviderPolicy(threadId).policyDigest).not.toBe(chiefPolicy.policyDigest);
    expect(yield* Im.resolveXtworkNavigatorTurnContext(navigatorTurn("design-thread"))).not.toContain(text);
    const updated = "每周四用中文发周报";
    yield* call("navigator__memory_update", { id: receipt!.id, text: updated });
    expect(yield* Im.resolveXtworkNavigatorTurnContext(navigatorTurn(threadId))).toContain(updated);
    yield* call("navigator__memory_forget", { id: receipt!.id });
    expect((yield* list).result.structuredContent).toMatchObject({ entries: [] });
    yield* leaders.updateLeader(chief.id, { pinnedThreadId: null });
    expect(yield* listed).not.toContain("navigator__memory_list");
    expect((yield* list).error).toBeDefined();
  }).pipe(
    Effect.provide(Im.layer.pipe(
      Layer.provide(NodeSqliteClient.layer({ filename: ":memory:" })),
      Layer.provide(Layer.mock(OrchestratorV2)({})),
      Layer.provide(Layer.mock(ManagedProjectFolders)({ namedProjectsRoot: "" })),
      Layer.provide(ServerSettings.layerTest()),
      Layer.provide(NodeServices.layer),
    )),
  ),
);

it.effect(
  "registers app__current_time, syncs dynamic tools, gates visibility, and enforces desktop approvals",
  () =>
    Effect.gen(function* () {
      let tools: PluginTool[] = [
        {
          name: "navigator__memory_save",
          title: "Conflicting name",
          description: "Plugin trying to replace a built-in tool",
          inputSchema: { type: "object", properties: {} },
        },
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
      expect(registered).not.toContain("navigator__memory_save");
      expect(active.has("navigator__memory_save")).toBe(false);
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

      tools = tools.filter((tool) => tool.name === "todo__list");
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

it.effect(
  "waits for initial plugin enabled-state hydration when tools.list resolves before plugins.list",
  () =>
    Effect.gen(function* () {
      const stateDir = yield* Effect.acquireRelease(
        Effect.sync(() => mkdtempSync(join(tmpdir(), "xtwork-mcp-sync-race-"))),
        (dir) => Effect.sync(() => rmSync(dir, { recursive: true, force: true })),
      );
      const vaultDir = join(stateDir, "vault");
      mkdirSync(vaultDir, { recursive: true });
      writeFileSync(join(vaultDir, "hello.md"), "# Hello Vault", "utf8");

      const events = new XtworkPluginEvents();
      const approvals = new XtworkPluginApprovals();
      const planningVault = yield* Effect.acquireRelease(
        Effect.sync(() =>
          createPlanningVaultRuntime({
            stateDir,
            events,
            calendarEnabled: false,
            obsidianEnabled: false,
          }),
        ),
        (runtime) => Effect.sync(() => runtime.close()),
      );

      let markPluginsListStarted!: () => void;
      const pluginsListStarted = new Promise<void>((resolve) => {
        markPluginsListStarted = resolve;
      });
      let releasePluginsList!: () => void;
      const pluginsListGate = new Promise<void>((resolve) => {
        releasePluginsList = resolve;
      });
      let markToolsListResolved!: () => void;
      const toolsListResolved = new Promise<void>((resolve) => {
        markToolsListResolved = resolve;
      });

      const hostTools: PluginTool[] = [
        {
          name: "todo__list",
          title: "List todos",
          description: "List todos",
          readOnly: true,
          inputSchema: { type: "object", properties: {} },
        },
      ];
      const snapshots: PluginSnapshot[] = [
        {
          pluginId: "todo",
          name: "Todo",
          version: "1.0.0",
          kind: "functional",
          source: "builtin",
          enabled: true,
          state: "running",
          capabilities: [],
          grantedCapabilities: [],
          pendingCapabilities: [],
          tools: ["todo__list"],
          view: true,
        },
        {
          pluginId: "calendar",
          name: "Calendar",
          version: "1.0.0",
          kind: "functional",
          source: "builtin",
          enabled: true,
          state: "running",
          capabilities: [],
          grantedCapabilities: [],
          pendingCapabilities: [],
          tools: [],
          view: true,
        },
        {
          pluginId: "obsidian",
          name: "Obsidian",
          version: "1.0.0",
          kind: "functional",
          source: "builtin",
          enabled: true,
          state: "running",
          capabilities: ["fs.folder"],
          grantedCapabilities: ["fs.folder"],
          pendingCapabilities: [],
          folderPath: vaultDir,
          tools: [],
          view: true,
        },
      ];

      const host = {
        onEvent: () => () => undefined,
        listPlugins: async () => {
          markPluginsListStarted();
          await pluginsListGate;
          return snapshots;
        },
        list: async () => {
          markToolsListResolved();
          return hostTools;
        },
        invoke: async (name: string) => ({ ok: true, name }),
      } as unknown as XtworkPluginHost;

      const initialized = yield* Deferred.make<void>();
      const plugins = makeXtworkPlugins({
        host,
        approvals,
        events,
        planningVault,
        awaitInitialized: () => Deferred.await(initialized),
      });

      const mcpLayer = Layer.mergeAll(XtworkPluginMcp.layer, XtworkPluginMcp.visibilityLayer).pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provide(Layer.succeed(XtworkPlugins, plugins)),
      );

      const hydrationFiber = yield* Effect.forkChild(
        hydratePluginsFromHost({
          host,
          planningVault,
          syncTools: plugins.syncTools,
          initialized,
        }),
      );
      const mcpFiber = yield* Effect.forkChild(Layer.build(mcpLayer));

      yield* Effect.promise(() => pluginsListStarted);
      yield* Effect.promise(() => toolsListResolved);
      expect(planningVault.isCalendarEnabled()).toBe(false);
      expect(planningVault.isObsidianEnabled()).toBe(false);

      releasePluginsList();
      yield* Fiber.join(hydrationFiber);
      const env = yield* Fiber.join(mcpFiber);
      const server = Context.get(env, McpServer.McpServer);

      const active = XtworkPluginMcp.getActivePluginTools(plugins);
      expect(active.has("todo__list")).toBe(true);
      expect(active.has("calendar__list")).toBe(true);
      expect(active.has("calendar__create")).toBe(true);
      expect(active.has("obsidian__read")).toBe(true);

      const callTool = (name: string, args: Record<string, unknown>) =>
        server.callTool({ name, arguments: args }).pipe(
          Effect.provideService(McpSchema.McpServerClient, client),
          Effect.provideService(McpInvocationContext.McpInvocationContext, desktopInvocation),
        );

      const todoRes = yield* callTool("todo__list", {});
      expect(todoRes.isError).toBe(false);

      const calRes = yield* callTool("calendar__list", {});
      expect(calRes.isError).toBe(false);

      const obsRes = yield* callTool("obsidian__read", { relativePath: "hello.md" });
      expect(obsRes.isError).toBe(false);
      expect(obsRes.structuredContent).toMatchObject({
        relativePath: "hello.md",
        untrustedReference: true,
      });
    }).pipe(Effect.scoped),
);

it.effect(
  "re-syncs MCP tools/list after late plugins.list hydration and never deadlocks on plugins.list failure",
  () =>
    Effect.gen(function* () {
      const stateDir = yield* Effect.acquireRelease(
        Effect.sync(() => mkdtempSync(join(tmpdir(), "xtwork-mcp-resync-"))),
        (dir) => Effect.sync(() => rmSync(dir, { recursive: true, force: true })),
      );
      const vaultDir = join(stateDir, "vault");
      mkdirSync(vaultDir, { recursive: true });
      writeFileSync(join(vaultDir, "note.md"), "# Note", "utf8");

      const events = new XtworkPluginEvents();
      const approvals = new XtworkPluginApprovals();
      const planningVault = yield* Effect.acquireRelease(
        Effect.sync(() =>
          createPlanningVaultRuntime({
            stateDir,
            events,
            calendarEnabled: false,
            obsidianEnabled: false,
          }),
        ),
        (runtime) => Effect.sync(() => runtime.close()),
      );

      const host = {
        onEvent: () => () => undefined,
        listPlugins: async (): Promise<ReadonlyArray<PluginSnapshot>> => [
          {
            pluginId: "calendar",
            name: "Calendar",
            version: "1.0.0",
            kind: "functional",
            source: "builtin",
            enabled: true,
            state: "running",
            capabilities: [],
            grantedCapabilities: [],
            pendingCapabilities: [],
            tools: [],
            view: true,
          },
          {
            pluginId: "obsidian",
            name: "Obsidian",
            version: "1.0.0",
            kind: "functional",
            source: "builtin",
            enabled: true,
            state: "running",
            capabilities: ["fs.folder"],
            grantedCapabilities: ["fs.folder"],
            pendingCapabilities: [],
            folderPath: vaultDir,
            tools: [],
            view: true,
          },
        ],
        list: async (): Promise<ReadonlyArray<PluginTool>> => [
          {
            name: "todo__list",
            title: "List todos",
            description: "List todos",
            readOnly: true,
            inputSchema: { type: "object", properties: {} },
          },
        ],
        invoke: async () => ({ ok: true }),
      } as unknown as XtworkPluginHost;

      const plugins = makeXtworkPlugins({ host, approvals, events, planningVault });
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

      const { handler } = yield* Effect.acquireRelease(
        Effect.sync(() => HttpRouter.toWebHandler(httpLayer, { disableLogger: true })),
        ({ dispose }) => Effect.promise(dispose),
      );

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

      const listNames = async (id: number) => {
        const res = await handler(
          new Request("http://t3.test/mcp", {
            method: "POST",
            headers: { ...headers, "mcp-session-id": sessionId },
            body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/list", params: {} }),
          }),
        );
        const body = (await res.json()) as { result: { tools: Array<{ name: string }> } };
        return body.result.tools.map((tool) => tool.name);
      };

      const beforeHydration = yield* Effect.promise(() => listNames(2));
      expect(beforeHydration).toContain("todo__list");
      expect(beforeHydration).not.toContain("calendar__list");
      expect(beforeHydration).not.toContain("obsidian__read");

      yield* hydratePluginsFromHost({
        host,
        planningVault,
        syncTools: plugins.syncTools,
      });

      const afterHydration = yield* Effect.promise(() => listNames(3));
      expect(afterHydration).toEqual(
        expect.arrayContaining(["todo__list", "calendar__list", "calendar__create", "obsidian__read"]),
      );

      const failingInitialized = yield* Deferred.make<void>();
      const failingHost = {
        onEvent: () => () => undefined,
        listPlugins: async () => {
          throw new Error("plugin host unavailable");
        },
        list: async (): Promise<ReadonlyArray<PluginTool>> => [
          {
            name: "todo__list",
            title: "List todos",
            description: "List todos",
            readOnly: true,
            inputSchema: { type: "object", properties: {} },
          },
        ],
        invoke: async () => ({ ok: true }),
      } as unknown as XtworkPluginHost;
      const failingPlugins = makeXtworkPlugins({
        host: failingHost,
        approvals,
        events,
        planningVault,
        awaitInitialized: () => Deferred.await(failingInitialized),
      });
      const failingHydration = yield* Effect.forkChild(
        hydratePluginsFromHost({
          host: failingHost,
          planningVault,
          syncTools: failingPlugins.syncTools,
          initialized: failingInitialized,
        }),
      );
      const failingMcpLayer = Layer.mergeAll(
        XtworkPluginMcp.layer,
        XtworkPluginMcp.visibilityLayer,
      ).pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provide(Layer.succeed(XtworkPlugins, failingPlugins)),
      );
      yield* Layer.build(failingMcpLayer);
      yield* Fiber.join(failingHydration);
      expect(XtworkPluginMcp.getActivePluginTools(failingPlugins).has("todo__list")).toBe(true);
    }).pipe(Effect.scoped),
);
