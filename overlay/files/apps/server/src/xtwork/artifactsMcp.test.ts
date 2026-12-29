import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import { OPEN_ARTIFACTS_BUILTIN_TYPES } from "@t3tools/shared/xtworkArtifacts";
import { McpProtocol, McpSchema, McpServer } from "effect/ai";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { HttpRouter } from "effect/http";
import * as Layer from "effect/Layer";
import * as NodeHttpPlatform from "@effect/platform-node/NodeHttpPlatform";

import { startFakeDaemon } from "../vendor/open-artifacts/testing.mjs";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as ArtifactsMcp from "./artifactsMcp.ts";
import { makeService, XtworkArtifacts, type ArtifactsService } from "./artifactsService.ts";

const client = McpSchema.McpServerClient.of({
  clientId: 1,
  clientCapabilities: {},
  clientInfo: { name: "mcp-artifacts-test", version: "1.0.0" },
  protocolVersion: "2025-06-18",
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "mcp-artifacts-test", version: "1.0.0" },
  },
  getClient: Effect.die("unused"),
});

const makeInvocation = (threadId: string) =>
  ({
    environmentId: EnvironmentId.make("env-1"),
    capabilities: new Set(),
    issuedAt: 0,
    requestNamespace: "ns",
    thread: {
      threadId: ThreadId.make(threadId),
      providerSessionId: "sess-1",
      providerInstanceId: ProviderInstanceId.make("pi"),
    },
    client: undefined,
  }) as unknown as McpInvocationContext.McpInvocationScope;

const fakeHostDeclaration = {
  harness: "xtwork",
  title: "小瞳 Work",
  types: {
    builtins: [...OPEN_ARTIFACTS_BUILTIN_TYPES],
    thirdParty: "scriptless" as const,
    local: false,
  },
  marketplaces: { default: [], userAdded: false },
};

const dummyHtmlRenderLayer = Layer.effectDiscard(
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    yield* server.addTool({
      tool: new McpSchema.Tool({
        name: "html_render",
        title: "HTML Render",
        description: "legacy raw html renderer",
        inputSchema: { type: "object", properties: {} },
      }),
      annotations: Context.empty(),
      handle: () =>
        Effect.succeed(
          new McpSchema.CallToolResult({ isError: false, content: [{ type: "text", text: "ok" }] }),
        ),
    });
  }),
);

const bootService = Effect.fnUntraced(function* (dir: string) {
  const home = `${dir}/oa-home`;
  const fake = yield* Effect.acquireRelease(
    Effect.promise(() => startFakeDaemon({ home, host: fakeHostDeclaration })),
    (daemon) => Effect.promise(() => daemon.close()),
  );
  const service = yield* Effect.acquireRelease(
    makeService({ stateDir: dir, homeDir: home, serverOrigin: "http://127.0.0.1:3999" }),
    (s) => s.dispose(),
  );
  return { fake, service };
});

const buildInProcessServer = Effect.fnUntraced(function* (
  service: ArtifactsService,
  options?: { readonly includeVisibility?: boolean },
) {
  const registrations = options?.includeVisibility === false
    ? ArtifactsMcp.layer
    : Layer.mergeAll(ArtifactsMcp.layer, ArtifactsMcp.visibilityLayer);
  const mcpLayer = registrations.pipe(
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provide(Layer.succeed(XtworkArtifacts, service)),
  );
  const env = yield* Layer.build(mcpLayer);
  return Context.get(env, McpServer.McpServer);
});

it.layer(NodeServices.layer)("artifactsMcp", (it) => {
  it.effect("registers the three artifact tools and internal hooks, routing calls to the daemon", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "xtwork-art-mcp-" });
      const { fake, service } = yield* bootService(dir);

      const server = yield* buildInProcessServer(service);
      const names = server.tools.map((entry) => entry.tool.name);
      expect(names).toContain("Artifact");
      expect(names).toContain("ArtifactData");
      expect(names).toContain("ArtifactComments");
      expect(names).toContain("artifact__native_policy");
      expect(names).toContain("artifact__report_writes");

      const artifactTool = server.tools.find((entry) => entry.tool.name === "Artifact");
      expect(artifactTool?.tool.description ?? "").not.toBe("");
      expect(artifactTool?.tool.inputSchema).toBeDefined();

      const publishResult = yield* server
        .callTool({
          name: "Artifact",
          arguments: {
            action: "publish",
            type_url: "open-artifacts://type/docs",
            title: "MCP 测试文档",
          },
        })
        .pipe(
          Effect.provideService(McpSchema.McpServerClient, client),
          Effect.provideService(McpInvocationContext.McpInvocationContext, makeInvocation("thread-mcp-1")),
        );
      expect(publishResult.isError).toBe(false);
      const toolCalls = fake.calls.filter((call) => call.method === "tools.call");
      expect(toolCalls.length).toBeGreaterThanOrEqual(1);

      const { thread: _removedThread, ...noThreadScope } = makeInvocation("thread-mcp-1");
      const noThreadResult = yield* server
        .callTool({ name: "Artifact", arguments: { action: "list" } })
        .pipe(
          Effect.provideService(McpSchema.McpServerClient, client),
          Effect.provideService(McpInvocationContext.McpInvocationContext, noThreadScope),
        );
      expect(noThreadResult.isError).toBe(true);
      expect(JSON.stringify(noThreadResult.content)).toContain("只能在小瞳会话内调用");
    }).pipe(Effect.scoped),
  );

  it.effect("artifact__native_policy allows in balanced mode and blocks raw deliverables in strict mode", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "xtwork-art-policy-" });
      const { service } = yield* bootService(dir);
      const server = yield* buildInProcessServer(service);

      const callPolicy = (args: Record<string, unknown>) =>
        server
          .callTool({ name: "artifact__native_policy", arguments: args })
          .pipe(
            Effect.provideService(McpSchema.McpServerClient, client),
            Effect.provideService(McpInvocationContext.McpInvocationContext, makeInvocation("thread-pol-1")),
          );

      const balancedVerdict = yield* callPolicy({
        tool_name: "write",
        file_path: "/proj/outputs/report.md",
      });
      expect(balancedVerdict.isError).toBe(false);
      expect((balancedVerdict.structuredContent as { allowed: boolean }).allowed).toBe(true);

      yield* service.updateSettings({ enforcementMode: "strict" });

      const strictBlocked = yield* callPolicy({
        tool_name: "write",
        file_path: "/proj/outputs/report.md",
      });
      const strictPayload = strictBlocked.structuredContent as { allowed: boolean; reason?: string };
      expect(strictPayload.allowed).toBe(false);
      expect(strictPayload.reason).toContain("Artifact {action:'publish'");

      const strictBlockedDeck = yield* callPolicy({
        toolName: "edit",
        filePath: "/proj/site/demo.deck.html",
      });
      expect((strictBlockedDeck.structuredContent as { allowed: boolean }).allowed).toBe(false);

      const strictSourceAllowed = yield* callPolicy({
        tool_name: "write",
        file_path: "/proj/src/index.ts",
      });
      expect((strictSourceAllowed.structuredContent as { allowed: boolean }).allowed).toBe(true);

      const strictNonWriteTool = yield* callPolicy({
        tool_name: "bash",
        file_path: "/proj/outputs/report.md",
      });
      expect((strictNonWriteTool.structuredContent as { allowed: boolean }).allowed).toBe(true);

      yield* service.recordArtifact({
        artifactId: "art_rooted",
        artifactUrl: "open-artifacts://artifact/art_rooted",
        artifactType: "docs",
        title: "已注册作品",
        rootPath: "/proj/.xtwork/artifacts/2026-12-30-x-artroo",
        workspaceRoot: "/proj",
        projectId: null,
        threadId: "thread-pol-1",
        runId: null,
        messageId: null,
        teamChannelId: null,
        teamMessageId: null,
        leaderTaskId: null,
        discussionGroupId: null,
        sourceMode: "native_tool",
        validationStatus: "pending",
        validationSummary: null,
        viewUrl: null,
        thumbnailUrl: null,
        createdAt: 1,
        updatedAt: 1,
      });
      const insideRoot = yield* callPolicy({
        tool_name: "write",
        file_path: "/proj/.xtwork/artifacts/2026-12-30-x-artroo/doc/doc.json",
      });
      expect((insideRoot.structuredContent as { allowed: boolean }).allowed).toBe(true);
    }).pipe(Effect.scoped),
  );

  it.effect("artifact__report_writes filters to registered artifact roots before forwarding agent.wrote", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "xtwork-art-writes-" });
      const { fake, service } = yield* bootService(dir);
      const server = yield* buildInProcessServer(service);

      yield* service.attachSession({ threadId: "thread-writes-1", workspace: "/tmp/ws-writes" });
      yield* service.recordArtifact({
        artifactId: "art_rooted_writes",
        artifactUrl: "open-artifacts://artifact/art_rooted_writes",
        artifactType: "docs",
        title: "已注册作品",
        rootPath: "/tmp/ws-writes/art",
        workspaceRoot: "/tmp/ws-writes",
        projectId: null,
        threadId: "thread-writes-1",
        runId: null,
        messageId: null,
        teamChannelId: null,
        teamMessageId: null,
        leaderTaskId: null,
        discussionGroupId: null,
        sourceMode: "native_tool",
        validationStatus: "pending",
        validationSummary: null,
        viewUrl: null,
        thumbnailUrl: null,
        createdAt: 1,
        updatedAt: 1,
      });

      const insideResult = yield* server
        .callTool({
          name: "artifact__report_writes",
          arguments: { paths: ["/tmp/ws-writes/art/doc/doc.json"] },
        })
        .pipe(
          Effect.provideService(McpSchema.McpServerClient, client),
          Effect.provideService(McpInvocationContext.McpInvocationContext, makeInvocation("thread-writes-1")),
        );
      expect(insideResult.isError).toBe(false);
      const insidePayload = insideResult.structuredContent as {
        ok: boolean;
        paths: string[];
        skipped: number;
      };
      expect(insidePayload.paths).toEqual(["/tmp/ws-writes/art/doc/doc.json"]);
      expect(insidePayload.skipped).toBe(0);

      const mixedWait = fake.waitFor("agent.wrote");
      const mixedResult = yield* server
        .callTool({
          name: "artifact__report_writes",
          arguments: {
            paths: ["/tmp/ws-writes/art/doc/doc.json", "/tmp/ws-writes/stray/file.txt"],
          },
        })
        .pipe(
          Effect.provideService(McpSchema.McpServerClient, client),
          Effect.provideService(McpInvocationContext.McpInvocationContext, makeInvocation("thread-writes-1")),
        );
      expect(mixedResult.isError).toBe(false);
      const mixedPayload = mixedResult.structuredContent as {
        ok: boolean;
        paths: string[];
        skipped: number;
      };
      expect(mixedPayload.paths).toEqual(["/tmp/ws-writes/art/doc/doc.json"]);
      expect(mixedPayload.skipped).toBe(1);
      yield* Effect.promise(() => mixedWait);

      const strayOnlyResult = yield* server
        .callTool({
          name: "artifact__report_writes",
          arguments: { paths: ["/tmp/ws-writes/stray/file.txt"] },
        })
        .pipe(
          Effect.provideService(McpSchema.McpServerClient, client),
          Effect.provideService(McpInvocationContext.McpInvocationContext, makeInvocation("thread-writes-1")),
        );
      expect(strayOnlyResult.isError).toBe(false);
      const strayPayload = strayOnlyResult.structuredContent as {
        ok: boolean;
        paths: string[];
        skipped: number;
      };
      expect(strayPayload.paths).toEqual([]);
      expect(strayPayload.skipped).toBe(1);

      const wroteCalls = fake.calls.filter((call) => call.method === "agent.wrote");
      expect(wroteCalls).toHaveLength(2);

      const emptyResult = yield* server
        .callTool({ name: "artifact__report_writes", arguments: { paths: [] } })
        .pipe(
          Effect.provideService(McpSchema.McpServerClient, client),
          Effect.provideService(McpInvocationContext.McpInvocationContext, makeInvocation("thread-writes-1")),
        );
      expect(emptyResult.isError).toBe(true);
    }).pipe(Effect.scoped),
  );

  it.effect("internal tools stay callable with the visibility layer installed", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "xtwork-art-vis-" });
      const { service } = yield* bootService(dir);
      const server = yield* buildInProcessServer(service, { includeVisibility: true });

      const result = yield* server
        .callTool({
          name: "artifact__native_policy",
          arguments: { tool_name: "write", file_path: "/x/outputs/a.md" },
        })
        .pipe(
          Effect.provideService(McpSchema.McpServerClient, client),
          Effect.provideService(McpInvocationContext.McpInvocationContext, makeInvocation("thread-vis-1")),
        );
      expect(result.isError).toBe(false);
      expect((result.structuredContent as { allowed: boolean }).allowed).toBe(true);
    }).pipe(Effect.scoped),
  );

  it.effect("tools/list hides html_render and internal hooks while listing the public artifact tools", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "xtwork-art-list-" });
      const { service } = yield* bootService(dir);

      const httpLayer = McpServer.layerHttp({
        name: "test-artifacts-mcp",
        version: "1.0.0",
        path: "/mcp",
        protocols: [McpProtocol.v2025_06_18],
        registrations: Layer.mergeAll(
          dummyHtmlRenderLayer,
          ArtifactsMcp.layer,
          ArtifactsMcp.visibilityLayer,
        ),
      }).pipe(
        Layer.provide(Layer.succeed(XtworkArtifacts, service)),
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
      const sessionId = initRes.headers.get("mcp-session-id");
      expect(typeof sessionId).toBe("string");

      const listNames = async () => {
        const res = await handler(
          new Request("http://t3.test/mcp", {
            method: "POST",
            headers: { ...headers, "mcp-session-id": sessionId ?? "" },
            body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
          }),
        );
        const body = (await res.json()) as { result: { tools: Array<{ name: string }> } };
        return body.result.tools.map((tool) => tool.name);
      };

      const hiddenNames = yield* Effect.promise(() => listNames());
      expect(hiddenNames).toContain("Artifact");
      expect(hiddenNames).toContain("ArtifactData");
      expect(hiddenNames).toContain("ArtifactComments");
      expect(hiddenNames).not.toContain("artifact__native_policy");
      expect(hiddenNames).not.toContain("artifact__report_writes");
      expect(hiddenNames).not.toContain("html_render");

      yield* service.updateSettings({ hideHtmlRenderTool: false });
      const visibleNames = yield* Effect.promise(() => listNames());
      expect(visibleNames).toContain("html_render");
      expect(visibleNames).not.toContain("artifact__native_policy");
    }).pipe(Effect.scoped),
  );
});
