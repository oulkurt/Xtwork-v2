// @effect-diagnostics nodeBuiltinImport:off globalTimers:off globalDate:off effectTryWithoutCatch:off
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "@effect/vitest";
import { EnvironmentId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import { McpSchema, McpServer } from "effect/ai";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import {
  getActiveExternalMcpTools,
  internalUtilsForTests,
  layer as externalProjectionLayer,
  visibilityLayer as externalVisibilityLayer,
} from "./mcpExternalProjection.ts";
import { makeMcpService, XtworkMcpService, type McpServiceShape } from "./mcpService.ts";
import type { McpClientConnection } from "./mcpTransports.ts";
import { memorySecrets } from "./secretStore.ts";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function createTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "xtwork-mcp-projection-"));
  tempDirs.push(dir);
  return dir;
}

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

const imInvocation = {
  ...desktopInvocation,
  thread: {
    ...desktopInvocation.thread,
    threadId: ThreadId.make("xtwork-im-thread-9"),
  },
} satisfies McpInvocationContext.McpInvocationScope;

const imExecutionInvocation = {
  ...desktopInvocation,
  imExecution: { id: "im-exec-1" },
} as unknown as McpInvocationContext.McpInvocationScope;

const threadlessInvocation = {
  ...desktopInvocation,
  thread: undefined,
} satisfies McpInvocationContext.McpInvocationScope;

function makeFakeConnection(): McpClientConnection {
  return {
    negotiatedTransport: "stdio",
    protocolVersion: "2025-06-18",
    serverInfo: { name: "fake", version: "1.0.0" },
    capabilities: { tools: {} },
    tools: [
      { name: "echo", description: "Echo input", inputSchema: { type: "object" } },
      { name: "extra", description: "Extra tool", inputSchema: { type: "object" } },
    ],
    resources: [],
    resourceTemplates: [],
    supportsResourceSubscription: false,
    callTool: async (toolName, args) => ({
      content: [{ type: "text", text: `called:${toolName}:${JSON.stringify(args)}` }],
      structuredContent: { echoed: args },
      isError: false,
    }),
    readResource: async (uri) => ({ uri, kind: "text", text: "text", mimeType: "text/plain" }),
    close: async () => undefined,
  };
}

const stdioInput = () => ({
  name: "Echo Server",
  transport: {
    type: "stdio",
    command: "node",
    args: ["fixture.mjs"],
  },
});

async function waitFor(condition: () => boolean, timeoutMs = 2_000): Promise<void> {
  const startedAt = Date.now();
  while (!condition()) {
    if (Date.now() - startedAt > timeoutMs) {
      throw new Error("Timed out waiting for projection sync");
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function buildProjectionTestLayer(service: McpServiceShape, options?: { includeVisibility?: boolean }) {
  const registrations = options?.includeVisibility === false
    ? externalProjectionLayer
    : Layer.mergeAll(externalProjectionLayer, externalVisibilityLayer);
  return registrations.pipe(
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provide(Layer.succeed(XtworkMcpService, service)),
  );
}

type InProcessServer = Context.Service.Shape<typeof McpServer.McpServer>;

function withServiceAndServer<T, E>(
  fn: (harness: {
    service: McpServiceShape;
    server: InProcessServer;
  }) => Effect.Effect<T, E, never>,
  options?: { includeVisibility?: boolean },
) {
  return Effect.gen(function* () {
    const service = yield* makeMcpService({
      stateDir: createTempDir(),
      secrets: memorySecrets(),
      connectStdio: (() => Promise.resolve(makeFakeConnection())) as never,
      connectRemote: (() => Promise.resolve({ ...makeFakeConnection(), negotiatedTransport: "streamable-http" as const })) as never,
    });
    const env = yield* Layer.build(buildProjectionTestLayer(service, options));
    const server = Context.get(env, McpServer.McpServer);
    return yield* fn({ service, server });
  }).pipe(Effect.scoped) as Effect.Effect<T, E, never>;
}

describe("mcpExternalProjection in-process integration", () => {
  it.effect("projects no external tools while the catalog is empty", () =>
    withServiceAndServer(({ service, server }) =>
      Effect.gen(function* () {
        const registered = server.tools.map((entry) => entry.tool.name);
        expect(registered.filter((name) => name.startsWith("extmcp__"))).toEqual([]);
        expect(getActiveExternalMcpTools(service).size).toBe(0);
      })));

  it.effect("lists and calls projected tools for local desktop threads once connected", () =>
    withServiceAndServer(({ service, server }) =>
      Effect.gen(function* () {
        yield* service.createServer(stdioInput());
        const active = getActiveExternalMcpTools(service);
        yield* Effect.promise(() => waitFor(() => active.has("extmcp__echo-server__echo")));

        const registered = server.tools.map((entry) => entry.tool.name);
        expect(registered).toEqual(
          expect.arrayContaining(["extmcp__echo-server__echo", "extmcp__echo-server__extra"]),
        );

        const result = yield* server
          .callTool({ name: "extmcp__echo-server__echo", arguments: { text: "hello" } })
          .pipe(
            Effect.provideService(McpSchema.McpServerClient, client),
            Effect.provideService(McpInvocationContext.McpInvocationContext, desktopInvocation),
          );
        expect(result.isError).toBe(false);
        expect(result.structuredContent).toEqual({ echoed: { text: "hello" } });
        const textBlock = result.content.find((block) => block.type === "text");
        expect(textBlock).toMatchObject({ type: "text", text: 'called:echo:{"text":"hello"}' });
      })));

  it.effect("hides tools immediately when a tool or the server is disabled", () =>
    withServiceAndServer(({ service, server }) =>
      Effect.gen(function* () {
        yield* service.createServer(stdioInput());
        const active = getActiveExternalMcpTools(service);
        yield* Effect.promise(() => waitFor(() => active.has("extmcp__echo-server__echo")));

        yield* service.toggleTool("echo-server", "echo", false);
        yield* Effect.promise(() => waitFor(() => !active.has("extmcp__echo-server__echo")));
        expect(active.has("extmcp__echo-server__extra")).toBe(true);

        const hiddenCall = yield* server
          .callTool({ name: "extmcp__echo-server__echo", arguments: {} })
          .pipe(
            Effect.provideService(McpSchema.McpServerClient, client),
            Effect.provideService(McpInvocationContext.McpInvocationContext, desktopInvocation),
            Effect.result,
          );
        expect(hiddenCall._tag).toBe("Failure");

        yield* service.updateServer("echo-server", { enabled: false });
        yield* Effect.promise(() => waitFor(() => active.size === 0));

        const disabledCall = yield* server
          .callTool({ name: "extmcp__echo-server__extra", arguments: {} })
          .pipe(
            Effect.provideService(McpSchema.McpServerClient, client),
            Effect.provideService(McpInvocationContext.McpInvocationContext, desktopInvocation),
            Effect.result,
          );
        expect(disabledCall._tag).toBe("Failure");
      })));

  it.effect("fails closed for IM threads, IM executions, and threadless invocations", () =>
    withServiceAndServer(({ service, server }) =>
      Effect.gen(function* () {
        yield* service.createServer(stdioInput());
        const active = getActiveExternalMcpTools(service);
        yield* Effect.promise(() => waitFor(() => active.has("extmcp__echo-server__echo")));

        for (const invocation of [imInvocation, imExecutionInvocation, threadlessInvocation]) {
          const denied = yield* server
            .callTool({ name: "extmcp__echo-server__echo", arguments: {} })
            .pipe(
              Effect.provideService(McpSchema.McpServerClient, client),
              Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
              Effect.result,
            );
          expect(denied._tag).toBe("Failure");
        }

        const allowed = yield* server
          .callTool({ name: "extmcp__echo-server__echo", arguments: {} })
          .pipe(
            Effect.provideService(McpSchema.McpServerClient, client),
            Effect.provideService(McpInvocationContext.McpInvocationContext, desktopInvocation),
            Effect.result,
          );
        expect(allowed._tag).toBe("Success");
      })));

  it.effect("denies IM invocations inside the handler even without the visibility layer", () =>
    withServiceAndServer(({ service, server }) =>
      Effect.gen(function* () {
        yield* service.createServer(stdioInput());
        const active = getActiveExternalMcpTools(service);
        yield* Effect.promise(() => waitFor(() => active.has("extmcp__echo-server__echo")));

        const denied = yield* server
          .callTool({ name: "extmcp__echo-server__echo", arguments: {} })
          .pipe(
            Effect.provideService(McpSchema.McpServerClient, client),
            Effect.provideService(McpInvocationContext.McpInvocationContext, imInvocation),
          );
        expect(denied.isError).toBe(true);
        const textBlock = denied.content.find((block) => block.type === "text");
        expect(textBlock).toMatchObject({ type: "text" });
        if (textBlock?.type === "text") {
          expect(textBlock.text).toMatch(/IM threads/);
        }

        const threadless = yield* server
          .callTool({ name: "extmcp__echo-server__echo", arguments: {} })
          .pipe(
            Effect.provideService(McpSchema.McpServerClient, client),
            Effect.provideService(McpInvocationContext.McpInvocationContext, threadlessInvocation),
          );
        expect(threadless.isError).toBe(true);
      }), { includeVisibility: false }));

  it.effect("visibility layer does not misclassify the malformed extmcp__ping name", () =>
    withServiceAndServer(({ server }) =>
      Effect.gen(function* () {
        const registerTool = (name: string) =>
          server.addTool({
            tool: new McpSchema.Tool({
              name,
              title: name,
              description: `test tool ${name}`,
              inputSchema: { type: "object", properties: {} },
            }),
            annotations: Context.empty(),
            handle: () =>
              Effect.succeed(
                new McpSchema.CallToolResult({
                  isError: false,
                  content: [{ type: "text", text: `ok:${name}` }],
                }),
              ),
          });
        yield* registerTool("extmcp__ping");
        yield* registerTool("extmcp__ghostsrv__echo");

        const malformedResult = yield* server
          .callTool({ name: "extmcp__ping", arguments: {} })
          .pipe(
            Effect.provideService(McpSchema.McpServerClient, client),
            Effect.provideService(McpInvocationContext.McpInvocationContext, desktopInvocation),
            Effect.result,
          );
        expect(malformedResult._tag).toBe("Success");

        const inactiveExternal = yield* server
          .callTool({ name: "extmcp__ghostsrv__echo", arguments: {} })
          .pipe(
            Effect.provideService(McpSchema.McpServerClient, client),
            Effect.provideService(McpInvocationContext.McpInvocationContext, desktopInvocation),
            Effect.result,
          );
        expect(inactiveExternal._tag).toBe("Failure");
      })));
});

describe("mcpExternalProjection content mapping", () => {
  it("maps binary and resource blocks into MCP content shapes", () => {
    const imageB64 = Buffer.from("png-bytes").toString("base64");
    const audioB64 = Buffer.from("wav-bytes").toString("base64");
    const blobB64 = Buffer.from("blob-bytes").toString("base64");
    const out = internalUtilsForTests.toMcpContent([
      { type: "text", text: "hello" },
      { type: "image", data: imageB64, mimeType: "image/png" },
      { type: "audio", data: audioB64, mimeType: "audio/wav" },
      { type: "resource", resource: { uri: "file://a.txt", mimeType: "text/plain", text: "inside" } },
      { type: "resource", resource: { uri: "file://b.bin", mimeType: "application/octet-stream", blob: blobB64 } },
      { type: "resource_link", uri: "file://c.txt", name: "c", description: "desc", mimeType: "text/plain" },
    ]);
    expect(out).toHaveLength(6);
    expect(out[0]).toEqual({ type: "text", text: "hello" });
    const image = out[1] as { type: "image"; data: Uint8Array; mimeType: string };
    expect(image.type).toBe("image");
    expect(Buffer.from(image.data).toString()).toBe("png-bytes");
    const audio = out[2] as { type: "audio"; data: Uint8Array; mimeType: string };
    expect(Buffer.from(audio.data).toString()).toBe("wav-bytes");
    expect(out[3]).toEqual({
      type: "resource",
      resource: { uri: "file://a.txt", mimeType: "text/plain", text: "inside" },
    });
    const embedded = out[4] as { type: "resource"; resource: { blob: Uint8Array } };
    expect(Buffer.from(embedded.resource.blob).toString()).toBe("blob-bytes");
    expect(out[5]).toEqual({
      type: "resource_link",
      uri: "file://c.txt",
      name: "c",
      description: "desc",
      mimeType: "text/plain",
    });
  });

  it("falls back to the uri when a resource link has no name", () => {
    const out = internalUtilsForTests.toMcpContent([{ type: "resource_link", uri: "file://only-uri" }]);
    expect(out[0]).toEqual({ type: "resource_link", uri: "file://only-uri", name: "file://only-uri" });
  });
});
