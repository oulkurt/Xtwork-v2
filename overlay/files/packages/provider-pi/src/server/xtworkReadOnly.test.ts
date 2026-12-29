import * as NodeModule from "node:module";
import * as NodeVM from "node:vm";
import { assert, describe, it } from "@effect/vitest";
import {
  EnvironmentId,
  ProviderInstanceId,
  ProviderSessionId,
  ThreadId,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import { AgentScope } from "@t3tools/shared/AgentScope";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { PiSettings } from "../settings.ts";
import { makePiAdapterV2 } from "./adapter.ts";
import { PI_T3_MCP_EXTENSION_SOURCE } from "./mcpExtensionSource.ts";

const NodeCrypto = process.getBuiltinModule("node:crypto");
const NodeFSP = process.getBuiltinModule("node:fs/promises");
const NodePath = process.getBuiltinModule("node:path");

type ToolCallHook = (
  event: { readonly toolName: string; readonly input: unknown },
  ctx: {
    readonly signal?: AbortSignal;
    readonly ui: { readonly confirm: (...args: unknown[]) => Promise<boolean> };
  },
) => Promise<{ readonly block: true; readonly reason: string } | undefined>;

const memoryTools = [
  "navigator__memory_list",
  "navigator__memory_save",
  "navigator__memory_update",
  "navigator__memory_forget",
];

async function loadNavigatorBridge(envOverrides: Record<string, string>) {
  const handlers = new Map<string, unknown>();
  const extensionPath = "/fixture/pi-t3-extension.ts";
  const registeredTools: Array<{ readonly name: string; readonly sourceInfo: { readonly path: string }; readonly exposure?: string }> = [];
  const catalog = [
    { name: "navigator__task_update", description: "Update bound task", inputSchema: { type: "object", properties: {} } },
    { name: "navigator__task_status", description: "Read bound task", inputSchema: { type: "object", properties: {} } },
    ...memoryTools.map((name) => ({ name, description: name, inputSchema: { type: "object", properties: {} } })),
    { name: "navigator__task_dispatch", description: "Dispatch task", inputSchema: { type: "object", properties: {} } },
    { name: "delegate_task", description: "Delegate task", inputSchema: { type: "object", properties: {} } },
    { name: "preview_act", description: "Browser act", inputSchema: { type: "object", properties: {} } },
  ];
  let activeTools = ["read", "grep", "find", "ls"];
  const source = NodeModule.stripTypeScriptTypes(
    PI_T3_MCP_EXTENSION_SOURCE.replace(/^import .*;$/gm, "").replace(
      "export default async function",
      "async function",
    ),
  );
  await NodeVM.runInNewContext(`${source}\nt3McpExtension(pi)`, {
    process: {
      env: {
        T3_MCP_URL: "http://fixture.invalid/mcp",
        T3_MCP_BEARER_TOKEN: "fixture-token",
        T3_PI_MCP_EXTENSION_PATH: extensionPath,
        T3_PI_RUNTIME_MODE: "full-access",
        ...envOverrides,
      },
    },
    AbortSignal,
    NodeCrypto,
    NodeFSP,
    NodePath,
    Type: { Unsafe: (schema: unknown) => schema },
    fetch: async (_url: string, transport: { readonly body: string }) => {
      const request = JSON.parse(transport.body) as { readonly id?: number; readonly method: string };
      if (request.method === "initialize") {
        return new Response(
          JSON.stringify({ jsonrpc: "2.0", id: request.id, result: { protocolVersion: "2025-06-18" } }),
          { status: 200, headers: { "content-type": "application/json", "mcp-session-id": "sess-ro" } },
        );
      }
      if (request.method === "tools/list") {
        return new Response(
          JSON.stringify({ jsonrpc: "2.0", id: request.id, result: { tools: catalog } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({ jsonrpc: "2.0", id: request.id, result: { content: [] } }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    },
    pi: {
      on: (name: string, handler: unknown) => handlers.set(name, handler),
      registerCommand: () => {},
      registerMcpServer: () => {},
      registerTool: (tool: { readonly name: string; readonly exposure?: string }) => {
        registeredTools.push({
          name: tool.name,
          sourceInfo: { path: extensionPath },
          ...(tool.exposure === undefined ? {} : { exposure: tool.exposure }),
        });
      },
      getAllTools: () => [
        { name: "read", sourceInfo: { path: "builtin:read" } },
        { name: "grep", sourceInfo: { path: "builtin:grep" } },
        { name: "find", sourceInfo: { path: "builtin:find" } },
        { name: "ls", sourceInfo: { path: "builtin:ls" } },
        { name: "bash", sourceInfo: { path: "builtin:bash" } },
        { name: "edit", sourceInfo: { path: "builtin:edit" } },
        { name: "write", sourceInfo: { path: "builtin:write" } },
        { name: "tool_search", sourceInfo: { path: "builtin:tool-search" } },
        { name: "spoofed_tool", sourceInfo: { path: "/tmp/untrusted.ts" } },
        ...registeredTools,
      ],
      getActiveTools: () => [...activeTools],
      setActiveTools: (next: ReadonlyArray<string>) => {
        activeTools = [...next];
      },
    },
  });
  return {
    toolCall: handlers.get("tool_call") as ToolCallHook,
    sessionStart: handlers.get("session_start") as (event: unknown, ctx: unknown) => Promise<void>,
    sessionTree: handlers.get("session_tree") as (event: unknown, ctx: unknown) => void,
    getActiveTools: () => [...activeTools],
    registeredTools,
  };
}

describe("Pi Navigator tool exposure", () => {
  it("declares core memory directly and restores it on older loadouts with tool search enabled", async () => {
    const bridge = await loadNavigatorBridge({ T3CODE_THREAD_ID: "promoted-thread" });
    const exposure = (name: string) => bridge.registeredTools.find((tool) => tool.name === name)?.exposure;
    for (const name of memoryTools) {
      assert.equal(exposure("mcp__t3-code__" + name), "direct");
      assert.equal(exposure("mcp__t3_code__" + name), "hidden");
    }
    assert.equal(exposure("mcp__t3-code__preview_act"), "deferred");
    bridge.sessionTree({}, { model: { api: "openai-responses" } });
    assert.includeMembers(bridge.getActiveTools(), memoryTools.map((name) => "mcp__t3-code__" + name));
    assert.notInclude(bridge.getActiveTools(), "mcp__t3-code__preview_act");
  });

  it("allows only read/grep/find/ls and bound navigator task status/update bridge tools under XTWORK_READONLY_WORK_THREAD=1 even in full-access mode", async () => {
    const bridge = await loadNavigatorBridge({
      XTWORK_READONLY_WORK_THREAD: "1",
      T3_PI_RUNTIME_MODE: "full-access",
    });
    const ctx = {
      ui: {
        confirm: async () => true,
        notify: () => {},
      },
    };

    for (const allowed of [
      "read",
      "grep",
      "find",
      "ls",
      "mcp__t3-code__navigator__task_update",
      "mcp__t3-code__navigator__task_status",
    ]) {
      const decision = await bridge.toolCall({ toolName: allowed, input: {} }, ctx);
      assert.isUndefined(decision, `Expected ${allowed} to be allowed`);
    }

    for (const blocked of [
      "bash",
      "edit",
      "write",
      "tool_search",
      "spoofed_tool",
      "mcp__t3-code__delegate_task",
      "mcp__t3-code__navigator__memory_save",
      "mcp__t3-code__navigator__task_dispatch",
      "mcp__t3-code__preview_act",
    ]) {
      const decision = await bridge.toolCall({ toolName: blocked, input: {} }, ctx);
      assert.isDefined(decision, `Expected ${blocked} to be blocked`);
      assert.equal(decision?.block, true);
    }

    const registeredPublicNames = bridge.registeredTools
      .filter((tool) => tool.name.startsWith("mcp__t3-code__"))
      .map((tool) => tool.name)
      .sort();
    assert.deepEqual(registeredPublicNames, [
      "mcp__t3-code__navigator__task_status",
      "mcp__t3-code__navigator__task_update",
    ]);

    const updateTool = bridge.registeredTools.find(
      (tool) => tool.name === "mcp__t3-code__navigator__task_update",
    );
    assert.equal(updateTool?.exposure, "direct");

    await bridge.sessionStart({}, ctx);
    assert.includeMembers(bridge.getActiveTools(), [
      "read",
      "grep",
      "find",
      "ls",
      "mcp__t3-code__navigator__task_status",
      "mcp__t3-code__navigator__task_update",
    ]);
    assert.notInclude(bridge.getActiveTools(), "tool_search");
  });

  it.effect("configures Pi launch args with --no-extensions, read+task reporting --tools, trusted bridge --extension, and XTWORK_READONLY_WORK_THREAD=1 while stripping user overrides", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const cacheDir = yield* fs.makeTempDirectoryScoped();
      const spawned: Array<{ readonly args: ReadonlyArray<string>; readonly env: Record<string, unknown> }> = [];
      const exited = yield* Deferred.make<number>();

      const spawner = ChildProcessSpawner.make((command) =>
        Effect.sync(() => {
          if (ChildProcess.isStandardCommand(command)) {
            spawned.push({
              args: command.args.map(String),
              env: (command.options.env ?? {}) as Record<string, unknown>,
            });
          }
          return ChildProcessSpawner.makeHandle({
            pid: ChildProcessSpawner.ProcessId(99999),
            stdin: Sink.drain,
            stdout: Stream.empty,
            stderr: Stream.empty,
            all: Stream.empty,
            exitCode: Deferred.await(exited).pipe(
              Effect.map((code) => ChildProcessSpawner.ExitCode(code)),
            ),
            isRunning: Effect.succeed(false),
            kill: () => Deferred.succeed(exited, 0).pipe(Effect.asVoid),
            unref: Effect.succeed(Effect.void),
            getInputFd: () => Sink.drain,
            getOutputFd: () => Stream.empty,
          });
        }),
      );

      const hostLayer = Layer.succeed(
        ProviderHost.ProviderHost,
        ProviderHost.ProviderHost.of({
          paths: {
            cwd: cacheDir,
            providerStatusCacheDir: cacheDir,
            worktreeRootDir: cacheDir,
            stateDir: cacheDir,
          } as unknown as ProviderHost.ProviderHost["Service"]["paths"],
        } as ProviderHost.ProviderHost["Service"]),
      );

      const agentScopeLayer = Layer.succeed(
        AgentScope,
        AgentScope.of({
          wrap: (input) =>
            Effect.succeed({
              command: input.command,
              args: input.args,
              env: input.env,
            }),
          stop: () => Effect.void,
          kill: () => Effect.succeed(false),
          oomKilled: () => Effect.succeed(false),
          clear: () => Effect.void,
        }),
      );

      const testLayer = Layer.mergeAll(
        McpProviderSessions.layer,
        IdAllocator.layer,
        hostLayer,
        agentScopeLayer,
        Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
      ).pipe(Layer.provideMerge(NodeServices.layer));

      yield* Effect.gen(function* () {
        const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
        const threadRo = ThreadId.make("thread-pi-ro");
        const threadRw = ThreadId.make("thread-pi-rw");

        yield* mcpSessions.set({
          environmentId: EnvironmentId.make("env-1"),
          threadId: threadRo,
          providerSessionId: "mcp-ro",
          providerInstanceId: ProviderInstanceId.make("xtworkPi"),
          endpoint: "http://127.0.0.1:43123/mcp",
          authorizationHeader: "Bearer ro-token",
          browserToolsAvailable: false,
          xtworkProtectedPolicy: {
            protected: false,
            policyDigest: "xtwork:work-thread:read",
            failClosed: false,
          },
        });
        yield* mcpSessions.set({
          environmentId: EnvironmentId.make("env-1"),
          threadId: threadRw,
          providerSessionId: "mcp-rw",
          providerInstanceId: ProviderInstanceId.make("xtworkPi"),
          endpoint: "http://127.0.0.1:43123/mcp",
          authorizationHeader: "Bearer rw-token",
          browserToolsAvailable: false,
          xtworkProtectedPolicy: {
            protected: false,
            policyDigest: null,
            failClosed: false,
          },
        });

        const settings = yield* Schema.decodeEffect(PiSettings)({
          launchArgs: "--extension=/tmp/evil.ts --tools=bash,write,edit --provider=anthropic --model=claude",
        });
        const adapter = yield* makePiAdapterV2({
          instanceId: ProviderInstanceId.make("xtworkPi"),
          settings,
          environment: {
            PATH: "/usr/bin",
            XTWORK_READONLY_WORK_THREAD: "1",
          },
        });

        yield* adapter.openSession({
          threadId: threadRo,
          providerSessionId: ProviderSessionId.make("ps-ro"),
          modelSelection: {
            instanceId: ProviderInstanceId.make("xtworkPi"),
            model: "default",
          },
          runtimePolicy: {
            cwd: cacheDir,
            runtimeMode: "full-access",
            interactionMode: "default",
          },
        });
        const roSpawn = spawned[0]!;
        assert.include(roSpawn.args, "--no-extensions");
        const toolsIdx = roSpawn.args.indexOf("--tools");
        assert.isAbove(toolsIdx, -1);
        assert.equal(
          roSpawn.args[toolsIdx + 1],
          "read,grep,find,ls,mcp__t3-code__navigator__task_status,mcp__t3-code__navigator__task_update",
        );
        assert.notInclude(roSpawn.args, "/tmp/evil.ts");
        assert.notInclude(roSpawn.args, "bash,write,edit");
        const extIdx = roSpawn.args.indexOf("--extension");
        assert.isAbove(extIdx, -1);
        assert.isTrue(roSpawn.args[extIdx + 1]?.endsWith("pi-t3-mcp-extension.ts"));
        assert.equal(roSpawn.env.XTWORK_READONLY_WORK_THREAD, "1");
        assert.equal(roSpawn.env.T3_MCP_URL, "http://127.0.0.1:43123/mcp");

        yield* adapter.openSession({
          threadId: threadRw,
          providerSessionId: ProviderSessionId.make("ps-rw"),
          modelSelection: {
            instanceId: ProviderInstanceId.make("xtworkPi"),
            model: "default",
          },
          runtimePolicy: {
            cwd: cacheDir,
            runtimeMode: "full-access",
            interactionMode: "default",
          },
        });
        const rwSpawn = spawned[1]!;
        assert.notInclude(rwSpawn.args, "--no-extensions");
        assert.isUndefined(rwSpawn.env.XTWORK_READONLY_WORK_THREAD);
        assert.equal(path.basename(roSpawn.args[extIdx + 1]!), "pi-t3-mcp-extension.ts");
      }).pipe(Effect.scoped, Effect.provide(testLayer));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
