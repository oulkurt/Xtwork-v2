// @effect-diagnostics nodeBuiltinImport:off globalDate:off globalTimers:off effectTryWithoutCatch:off
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer as createHttpServer, type Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { HttpRouter, HttpServerRequest } from "effect/http";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { EnvironmentAuth } from "../auth/EnvironmentAuth.ts";
import {
  XtworkMcpService,
  route as mcpRouteLayer,
  serveMcp,
  makeMcpService,
  type McpServiceShape,
} from "./mcpRoutes.ts";
import { McpAuthChallengeError, type McpClientConnection } from "./mcpTransports.ts";
import { memorySecrets, type SecretStore } from "./secretStore.ts";

const tempDirs: string[] = [];
const servers: HttpServer[] = [];

afterEach(async () => {
  while (servers.length > 0) {
    const server = servers.pop()!;
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections?.();
    });
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function createTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "xtwork-mcp-routes-"));
  tempDirs.push(dir);
  return dir;
}

function makeFakeAuth(subject: string, scopes: readonly string[]) {
  return Layer.succeed(EnvironmentAuth, {
    authenticateHttpRequest: () =>
      Effect.succeed({
        sessionId: "sess-1",
        subject,
        scopes,
        method: "bearer-session-token",
        role: "owner",
        client: {},
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      }),
  } as unknown as Context.Service.Shape<typeof EnvironmentAuth>);
}

async function invokeRoute(
  service: McpServiceShape,
  options: {
    readonly method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
    readonly path: string;
    readonly token?: string;
    readonly body?: unknown;
    readonly subject?: string;
    readonly scopes?: readonly string[];
  },
) {
  const headers: Record<string, string> = {};
  if (options.token !== undefined) headers.authorization = `Bearer ${options.token}`;
  if (options.body !== undefined) headers["content-type"] = "application/json";
  const webReq = new Request(`http://127.0.0.1:3773${options.path}`, {
    method: options.method,
    headers,
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
  });
  const serverReq = HttpServerRequest.fromWeb(webReq);
  const authLayer = makeFakeAuth(
    options.subject ?? "desktop-bootstrap",
    options.scopes ?? [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
  );
  const res = await Effect.runPromise(
    serveMcp(service).pipe(
      Effect.provideService(HttpServerRequest.HttpServerRequest, serverReq),
      Effect.provide(authLayer),
    ),
  );
  const text = res.body._tag === "Uint8Array" ? new TextDecoder().decode(res.body.body) : undefined;
  const body = (() => {
    if (text === undefined) return undefined;
    try {
      return JSON.parse(text);
    } catch {
      return undefined;
    }
  })();
  return { status: res.status, headers: res.headers, body, text, rawBody: res.body };
}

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
    resources: [{ uri: "fake://one", name: "one", mimeType: "text/plain" }],
    resourceTemplates: [],
    supportsResourceSubscription: false,
    callTool: async (toolName, args) => ({
      content: [{ type: "text", text: `called:${toolName}:${JSON.stringify(args)}` }],
      isError: false,
    }),
    readResource: async (uri) => ({ uri, kind: "text", text: `content-of:${uri}`, mimeType: "text/plain" }),
    close: async () => undefined,
  };
}

type RoutesHarness = {
  service: McpServiceShape;
  secrets: SecretStore;
  stateDir: string;
};

function withMcpService<T>(
  fn: (harness: RoutesHarness) => Promise<T>,
  options?: {
    connectStdio?: (opts: Record<string, unknown>) => Promise<McpClientConnection>;
    connectRemote?: (opts: Record<string, unknown>) => Promise<McpClientConnection>;
  },
): Promise<T> {
  const stateDir = createTempDir();
  const secrets = memorySecrets();
  const program = Effect.gen(function* () {
    const service = yield* makeMcpService({
      stateDir,
      secrets,
      connectStdio: (options?.connectStdio ?? (() => Promise.resolve(makeFakeConnection()))) as never,
      connectRemote: (options?.connectRemote ??
        (() => Promise.resolve({ ...makeFakeConnection(), negotiatedTransport: "streamable-http" as const }))) as never,
    });
    return yield* Effect.promise(() => fn({ service, secrets, stateDir }));
  });
  return Effect.runPromise(Effect.scoped(program)) as Promise<T>;
}

const TOKEN = "desktop-test-token";

const stdioInput = () => ({
  name: "Echo Server",
  transport: {
    type: "stdio",
    command: "node",
    args: ["fixture.mjs"],
    env: { PLAIN_FLAG: "on" },
  },
});

describe("mcp routes authentication and authorization", () => {
  it("returns 401 without a bearer token and 403 for non-desktop writers", async () => {
    await withMcpService(async ({ service }) => {
      const unauthenticated = await invokeRoute(service, { method: "GET", path: "/api/xtwork/mcp" });
      expect(unauthenticated.status).toBe(401);

      const writeDenied = await invokeRoute(service, {
        method: "POST",
        path: "/api/xtwork/mcp/servers",
        token: TOKEN,
        subject: "remote-browser",
        body: stdioInput(),
      });
      expect(writeDenied.status).toBe(403);

      const writeWithoutOperateScope = await invokeRoute(service, {
        method: "POST",
        path: "/api/xtwork/mcp/servers",
        token: TOKEN,
        scopes: [AuthOrchestrationReadScope],
        body: stdioInput(),
      });
      expect(writeWithoutOperateScope.status).toBe(403);

      const readDenied = await invokeRoute(service, {
        method: "GET",
        path: "/api/xtwork/mcp",
        token: TOKEN,
        subject: "remote-browser",
        scopes: [],
      });
      expect(readDenied.status).toBe(403);

      const readOk = await invokeRoute(service, {
        method: "GET",
        path: "/api/xtwork/mcp",
        token: TOKEN,
        subject: "remote-browser",
        scopes: [AuthOrchestrationReadScope],
      });
      expect(readOk.status).toBe(200);
    });
  });

  it("requires the local desktop operator scope for local-configs", async () => {
    await withMcpService(async ({ service }) => {
      const readOnlyRemote = await invokeRoute(service, {
        method: "GET",
        path: "/api/xtwork/mcp/local-configs",
        token: TOKEN,
        subject: "remote-browser",
        scopes: [AuthOrchestrationReadScope],
      });
      expect(readOnlyRemote.status).toBe(403);

      const readOnlyDesktop = await invokeRoute(service, {
        method: "GET",
        path: "/api/xtwork/mcp/local-configs",
        token: TOKEN,
        subject: "desktop-bootstrap",
        scopes: [AuthOrchestrationReadScope],
      });
      expect(readOnlyDesktop.status).toBe(403);

      const operator = await invokeRoute(service, {
        method: "GET",
        path: "/api/xtwork/mcp/local-configs",
        token: TOKEN,
        subject: "desktop-bootstrap",
        scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
      });
      expect(operator.status).toBe(200);
      expect(Array.isArray(operator.body.detected)).toBe(true);
    });
  });

  it("accepts localSelections on the import route", async () => {
    await withMcpService(async ({ service }) => {
      const imported = await invokeRoute(service, {
        method: "POST",
        path: "/api/xtwork/mcp/servers/import",
        token: TOKEN,
        body: {
          localSelections: [{ source: "alma", name: "Definitely Missing Server" }],
        },
      });
      expect(imported.status).toBe(200);
      expect(imported.body.importedIds).toEqual([]);
      expect(imported.body.errors.length).toBeGreaterThan(0);
      expect(imported.body.errors[0].error).toMatch(/Definitely Missing Server|alma/);

      const malformed = await invokeRoute(service, {
        method: "POST",
        path: "/api/xtwork/mcp/servers/import",
        token: TOKEN,
        body: {
          localSelections: [{ source: 42 }, "nope", null],
        },
      });
      expect(malformed.status).toBe(400);
    });
  });
});

describe("mcp routes CRUD lifecycle", () => {
  it("creates, reads, updates, toggles tools, reconnects, and deletes servers", async () => {
    await withMcpService(async ({ service }) => {
      const created = await invokeRoute(service, {
        method: "POST",
        path: "/api/xtwork/mcp/servers",
        token: TOKEN,
        body: stdioInput(),
      });
      expect(created.status).toBe(201);
      expect(created.body.server.connection.status).toBe("connected");
      expect(created.body.server.tools).toHaveLength(2);
      expect(created.body.server.config.id).toBe("echo-server");

      const snapshot = await invokeRoute(service, { method: "GET", path: "/api/xtwork/mcp", token: TOKEN });
      expect(snapshot.status).toBe(200);
      expect(snapshot.body.servers).toHaveLength(1);
      expect(snapshot.body.connectedCount).toBe(1);
      expect(snapshot.body.activeToolCount).toBe(2);

      const fetched = await invokeRoute(service, {
        method: "GET",
        path: "/api/xtwork/mcp/servers/echo-server",
        token: TOKEN,
      });
      expect(fetched.status).toBe(200);
      expect(fetched.body.config.name).toBe("Echo Server");

      const missing = await invokeRoute(service, {
        method: "GET",
        path: "/api/xtwork/mcp/servers/ghost",
        token: TOKEN,
      });
      expect(missing.status).toBe(404);

      const disabled = await invokeRoute(service, {
        method: "PUT",
        path: "/api/xtwork/mcp/servers/echo-server",
        token: TOKEN,
        body: { enabled: false },
      });
      expect(disabled.status).toBe(200);
      expect(disabled.body.server.connection.status).toBe("disabled");

      const reenabled = await invokeRoute(service, {
        method: "PUT",
        path: "/api/xtwork/mcp/servers/echo-server",
        token: TOKEN,
        body: { enabled: true },
      });
      expect(reenabled.body.server.connection.status).toBe("connected");

      const toggled = await invokeRoute(service, {
        method: "PATCH",
        path: "/api/xtwork/mcp/servers/echo-server/tools",
        token: TOKEN,
        body: { toolName: "echo", enabled: false },
      });
      expect(toggled.status).toBe(200);
      expect(toggled.body.server.tools.find((tool: { name: string }) => tool.name === "echo").enabled).toBe(false);

      const badToggle = await invokeRoute(service, {
        method: "PATCH",
        path: "/api/xtwork/mcp/servers/echo-server/tools",
        token: TOKEN,
        body: { toolName: "echo" },
      });
      expect(badToggle.status).toBe(400);

      const reconnected = await invokeRoute(service, {
        method: "POST",
        path: "/api/xtwork/mcp/servers/echo-server/reconnect",
        token: TOKEN,
      });
      expect(reconnected.status).toBe(200);
      expect(reconnected.body.server.connection.status).toBe("connected");

      const resource = await invokeRoute(service, {
        method: "POST",
        path: "/api/xtwork/mcp/servers/echo-server/resources/read",
        token: TOKEN,
        body: { uri: "fake://one" },
      });
      expect(resource.status).toBe(200);
      expect(resource.body.text).toBe("content-of:fake://one");

      const missingResource = await invokeRoute(service, {
        method: "POST",
        path: "/api/xtwork/mcp/servers/echo-server/resources/read",
        token: TOKEN,
        body: {},
      });
      expect(missingResource.status).toBe(400);

      const deleted = await invokeRoute(service, {
        method: "DELETE",
        path: "/api/xtwork/mcp/servers/echo-server",
        token: TOKEN,
      });
      expect(deleted.status).toBe(200);
      expect(deleted.body.deletedId).toBe("echo-server");
      expect(deleted.body.snapshot.servers).toHaveLength(0);
    });
  });

  it("rejects writes with invalid payloads", async () => {
    await withMcpService(async ({ service }) => {
      const invalid = await invokeRoute(service, {
        method: "POST",
        path: "/api/xtwork/mcp/servers",
        token: TOKEN,
        body: { name: "" },
      });
      expect(invalid.status).toBe(400);

      const duplicateSetup = await invokeRoute(service, {
        method: "POST",
        path: "/api/xtwork/mcp/servers",
        token: TOKEN,
        body: stdioInput(),
      });
      expect(duplicateSetup.status).toBe(201);
      const duplicate = await invokeRoute(service, {
        method: "POST",
        path: "/api/xtwork/mcp/servers",
        token: TOKEN,
        body: stdioInput(),
      });
      expect(duplicate.status).toBe(409);
    });
  });
});

describe("mcp routes import, export, marketplace, local configs", () => {
  it("imports a mcpServers json document and exports redacted json", async () => {
    await withMcpService(async ({ service }) => {
      const imported = await invokeRoute(service, {
        method: "POST",
        path: "/api/xtwork/mcp/servers/import",
        token: TOKEN,
        body: {
          json: JSON.stringify({
            mcpServers: {
              "Echo Server": { command: "node", args: ["fixture.mjs"] },
            },
          }),
        },
      });
      expect(imported.status).toBe(200);
      expect(imported.body.importedIds).toEqual(["echo-server"]);

      const skipped = await invokeRoute(service, {
        method: "POST",
        path: "/api/xtwork/mcp/servers/import",
        token: TOKEN,
        body: {
          json: JSON.stringify({ mcpServers: { "Echo Server": { command: "node" } } }),
        },
      });
      expect(skipped.body.skippedIds).toEqual(["echo-server"]);

      const exported = await invokeRoute(service, {
        method: "GET",
        path: "/api/xtwork/mcp/export",
        token: TOKEN,
      });
      expect(exported.status).toBe(200);
      expect(exported.body.json).toContain("Echo Server");

      const marketplace = await invokeRoute(service, {
        method: "GET",
        path: "/api/xtwork/mcp/marketplace",
        token: TOKEN,
      });
      expect(marketplace.status).toBe(200);
      expect(Array.isArray(marketplace.body.servers)).toBe(true);

      const localConfigs = await invokeRoute(service, {
        method: "GET",
        path: "/api/xtwork/mcp/local-configs",
        token: TOKEN,
      });
      expect(localConfigs.status).toBe(200);
      expect(Array.isArray(localConfigs.body.detected)).toBe(true);

      const refresh = await invokeRoute(service, {
        method: "POST",
        path: "/api/xtwork/mcp/refresh",
        token: TOKEN,
      });
      expect(refresh.status).toBe(200);
      expect(Array.isArray(refresh.body.servers)).toBe(true);
    });
  });
});

describe("mcp routes oauth endpoints", () => {
  const base64url = (input: Buffer): string =>
    input.toString("base64").replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/u, "");

  async function listen(server: HttpServer): Promise<number> {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    servers.push(server);
    return (server.address() as AddressInfo).port;
  }

  function createMockAuthorizationServer() {
    const codes = new Map<string, string>();
    let origin = "";
    const readBody = (req: NodeJS.ReadableStream): Promise<string> =>
      new Promise((resolve) => {
        let body = "";
        req.on("data", (chunk) => {
          body += chunk;
        });
        req.on("end", () => resolve(body));
      });
    const server = createHttpServer((req, res) => {
      void (async () => {
        const url = new URL(req.url ?? "/", "http://127.0.0.1");
        const sendJson = (status: number, payload: unknown) => {
          res.writeHead(status, { "content-type": "application/json" });
          res.end(JSON.stringify(payload));
        };
        if (req.method === "GET" && url.pathname === "/.well-known/oauth-protected-resource/mcp") {
          sendJson(200, { resource: `${origin}/mcp`, authorization_servers: [origin] });
          return;
        }
        if (req.method === "GET" && url.pathname === "/.well-known/oauth-authorization-server") {
          sendJson(200, {
            issuer: origin,
            authorization_endpoint: `${origin}/authorize`,
            token_endpoint: `${origin}/token`,
            registration_endpoint: `${origin}/register`,
          });
          return;
        }
        if (req.method === "POST" && url.pathname === "/register") {
          await readBody(req);
          sendJson(201, { client_id: "client-1" });
          return;
        }
        if (req.method === "POST" && url.pathname === "/token") {
          const body = await readBody(req);
          const params = Object.fromEntries(new URLSearchParams(body).entries());
          const expected = codes.get(params.code ?? "");
          const actual = base64url(createHash("sha256").update(params.code_verifier ?? "").digest());
          if (expected === undefined || expected !== actual) {
            sendJson(400, { error: "invalid_grant" });
            return;
          }
          sendJson(200, {
            access_token: "route-access-token",
            refresh_token: "route-refresh-token",
            expires_in: 3600,
            token_type: "Bearer",
          });
          return;
        }
        sendJson(404, { error: "not_found" });
      })().catch(() => {
        if (!res.headersSent) res.writeHead(500).end();
      });
    });
    return {
      server,
      bindOrigin(value: string) {
        origin = value;
      },
      registerPkceCode(code: string, challenge: string) {
        codes.set(code, challenge);
      },
    };
  }

  it("runs the full oauth start, callback, status, and revoke loop over http", async () => {
    const mock = createMockAuthorizationServer();
    const port = await listen(mock.server);
    const origin = `http://127.0.0.1:${port}`;
    mock.bindOrigin(origin);

    await withMcpService(async ({ service }) => {
      const created = await invokeRoute(service, {
        method: "POST",
        path: "/api/xtwork/mcp/servers",
        token: TOKEN,
        body: {
          name: "Oauth Server",
          transport: { type: "remote", url: `${origin}/mcp`, requiresOAuth: true },
        },
      });
      expect(created.status).toBe(201);
      expect(created.body.server.connection.status).toBe("needs_auth");

      const started = await invokeRoute(service, {
        method: "POST",
        path: "/api/xtwork/mcp/servers/oauth-server/oauth/start",
        token: TOKEN,
        body: {},
      });
      expect(started.status).toBe(200);
      expect(started.body.status).toBe("redirect");
      expect(typeof started.body.authUrl).toBe("string");
      expect(started.body.oauth.status).toBe("authorizing");

      const authUrl = new URL(started.body.authUrl as string);
      const state = authUrl.searchParams.get("state") ?? "";
      const challenge = authUrl.searchParams.get("code_challenge") ?? "";
      mock.registerPkceCode("route-code", challenge);

      const callback = await invokeRoute(service, {
        method: "GET",
        path: `/api/xtwork/mcp/oauth/callback?state=${encodeURIComponent(state)}&code=route-code`,
      });
      expect(callback.status).toBe(200);
      expect(callback.text).toContain("Authorization successful");
      expect(callback.headers["content-type"]).toContain("text/html");

      const status = await invokeRoute(service, {
        method: "GET",
        path: "/api/xtwork/mcp/servers/oauth-server/oauth/status",
        token: TOKEN,
      });
      expect(status.status).toBe(200);
      expect(status.body.status).toBe("authorized");

      const revoked = await invokeRoute(service, {
        method: "DELETE",
        path: "/api/xtwork/mcp/servers/oauth-server/oauth",
        token: TOKEN,
      });
      expect(revoked.status).toBe(200);
      expect(revoked.body.revoked).toBe(true);

      const afterRevoke = await invokeRoute(service, {
        method: "GET",
        path: "/api/xtwork/mcp/servers/oauth-server/oauth/status",
        token: TOKEN,
      });
      expect(afterRevoke.body.status).toBe("not_authorized");
    }, {
      connectRemote: async (opts) => {
        if (typeof opts.accessToken !== "string") {
          throw new McpAuthChallengeError("unauthorized", {
            resourceMetadataUrl: `${new URL(String(opts.url)).origin}/.well-known/oauth-protected-resource/mcp`,
          });
        }
        return { ...makeFakeConnection(), negotiatedTransport: "streamable-http" };
      },
    });
  });

  it("serves html error pages for unknown or missing callback state without auth", async () => {
    await withMcpService(async ({ service }) => {
      const missing = await invokeRoute(service, {
        method: "GET",
        path: "/api/xtwork/mcp/oauth/callback",
      });
      expect(missing.status).toBe(400);

      const unknown = await invokeRoute(service, {
        method: "GET",
        path: "/api/xtwork/mcp/oauth/callback?state=nope&code=x",
      });
      expect(unknown.status).toBe(400);
    });
  });

  it("cancels in-progress oauth flows", async () => {
    const mock = createMockAuthorizationServer();
    const port = await listen(mock.server);
    const origin = `http://127.0.0.1:${port}`;
    mock.bindOrigin(origin);

    await withMcpService(async ({ service }) => {
      await invokeRoute(service, {
        method: "POST",
        path: "/api/xtwork/mcp/servers",
        token: TOKEN,
        body: {
          name: "Oauth Server",
          transport: { type: "remote", url: `${origin}/mcp`, requiresOAuth: true },
        },
      });
      await invokeRoute(service, {
        method: "POST",
        path: "/api/xtwork/mcp/servers/oauth-server/oauth/start",
        token: TOKEN,
        body: {},
      });
      const cancelled = await invokeRoute(service, {
        method: "POST",
        path: "/api/xtwork/mcp/servers/oauth-server/oauth/cancel",
        token: TOKEN,
      });
      expect(cancelled.status).toBe(200);
      expect(cancelled.body.cancelled).toBe(true);
    }, {
      connectRemote: async (opts) => {
        if (typeof opts.accessToken !== "string") {
          throw new McpAuthChallengeError("unauthorized", {
            resourceMetadataUrl: `${new URL(String(opts.url)).origin}/.well-known/oauth-protected-resource/mcp`,
          });
        }
        return { ...makeFakeConnection(), negotiatedTransport: "streamable-http" };
      },
    });
  });
});

describe("mcp routes sse events", () => {
  it("streams connected marker and lifecycle events as server-sent events", async () => {
    await withMcpService(async ({ service }) => {
      const response = await invokeRoute(service, {
        method: "GET",
        path: "/api/xtwork/mcp/events",
        token: TOKEN,
      });
      expect(response.status).toBe(200);
      expect(response.headers["content-type"]).toContain("text/event-stream");
      expect(response.rawBody._tag).toBe("Stream");

      const stream = (response.rawBody as unknown as { readonly stream: Stream.Stream<Uint8Array> }).stream;
      const chunks: Uint8Array[] = [];
      let resolveFirst!: () => void;
      const firstChunkGate = new Promise<void>((resolve) => {
        resolveFirst = resolve;
      });
      const fiber = Effect.runFork(
        Stream.runForEach(stream, (chunk) =>
          Effect.sync(() => {
            chunks.push(chunk);
            resolveFirst();
          }),
        ).pipe(Effect.scoped),
      );

      await firstChunkGate;
      const deadline = Date.now() + 2_000;
      while (!new TextDecoder().decode(concatBytes(chunks)).includes("event: snapshot_updated")) {
        if (Date.now() > deadline) break;
        await new Promise((resolve) => setTimeout(resolve, 15));
      }

      const preambleText = new TextDecoder().decode(concatBytes(chunks));
      expect(preambleText).toContain(": connected");
      expect(preambleText).toContain("event: snapshot_updated");
      expect(preambleText).toContain('"servers":[]');

      await invokeRoute(service, {
        method: "POST",
        path: "/api/xtwork/mcp/servers",
        token: TOKEN,
        body: stdioInput(),
      });

      await new Promise((resolve) => setTimeout(resolve, 50));
      await Effect.runPromise(Fiber.interrupt(fiber).pipe(Effect.asVoid));

      const text = new TextDecoder().decode(concatBytes(chunks));
      expect(text).toContain(": connected");
      expect(text).toContain("event: server_updated");
      expect(text).toContain("event: snapshot_updated");
    });
  });

  it("mounts HttpRouter wildcard routes without duplicate declarations and serves base and subpaths", async () => {
    await withMcpService(async ({ service }) => {
      const authLayer = makeFakeAuth("desktop-bootstrap", [
        AuthOrchestrationReadScope,
        AuthOrchestrationOperateScope,
      ]);
      const mounted = Layer.mergeAll(
        mcpRouteLayer.pipe(Layer.provide(Layer.succeed(XtworkMcpService, service))),
        authLayer,
      );
      const { handler, dispose } = HttpRouter.toWebHandler(mounted);
      try {
        const baseRes = await handler(
          new Request("http://127.0.0.1:3773/api/xtwork/mcp", {
            method: "GET",
            headers: { authorization: `Bearer ${TOKEN}` },
          }),
        );
        expect(baseRes.status).toBe(200);
        expect(await baseRes.json()).toMatchObject({ servers: [] });

        const createRes = await handler(
          new Request("http://127.0.0.1:3773/api/xtwork/mcp/servers", {
            method: "POST",
            headers: {
              authorization: `Bearer ${TOKEN}`,
              "content-type": "application/json",
            },
            body: JSON.stringify(stdioInput()),
          }),
        );
        expect(createRes.status).toBe(201);

        const listRes = await handler(
          new Request("http://127.0.0.1:3773/api/xtwork/mcp", {
            method: "GET",
            headers: { authorization: `Bearer ${TOKEN}` },
          }),
        );
        expect(listRes.status).toBe(200);
        const listed = (await listRes.json()) as { servers: Array<{ config: { id: string } }> };
        expect(listed.servers.map((entry) => entry.config.id)).toEqual(["echo-server"]);
      } finally {
        await dispose();
      }
    });
  });
});

function concatBytes(chunks: readonly Uint8Array[]): Uint8Array {
  const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}
