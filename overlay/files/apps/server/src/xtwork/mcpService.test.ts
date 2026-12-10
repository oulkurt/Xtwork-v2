// @effect-diagnostics nodeBuiltinImport:off globalTimers:off globalDate:off effectTryWithoutCatch:off
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KEEP_MCP_SECRET_SENTINEL } from "@t3tools/shared/xtworkMcp";
import * as Effect from "effect/Effect";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { McpAuthChallengeError, McpTransportError, type McpClientConnection } from "./mcpTransports.ts";
import { makeMcpService, type McpServiceShape } from "./mcpService.ts";
import { memorySecrets, type SecretStore } from "./secretStore.ts";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function createTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "xtwork-mcp-service-"));
  tempDirs.push(dir);
  return dir;
}

function makeFakeConnection(options?: {
  tools?: McpClientConnection["tools"];
  serverName?: string;
}): McpClientConnection {
  const tools = options?.tools ?? [
    { name: "echo", description: "Echo input", inputSchema: { type: "object" } },
    { name: "extra", description: "Extra tool", inputSchema: { type: "object" } },
  ];
  return {
    negotiatedTransport: "stdio",
    protocolVersion: "2025-06-18",
    serverInfo: { name: options?.serverName ?? "fake", version: "1.0.0" },
    capabilities: { tools: {} },
    tools,
    resources: [
      { uri: "fake://one", name: "one", mimeType: "text/plain" },
    ],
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

type ServiceHarness = {
  service: McpServiceShape;
  secrets: SecretStore;
  stateDir: string;
  stdioCalls: Array<Record<string, unknown>>;
  remoteCalls: Array<Record<string, unknown>>;
};

function runFx<A, E>(effect: Effect.Effect<A, E, never>): Promise<A> {
  return Effect.runPromise(effect);
}

function runService<T>(
  fn: (harness: ServiceHarness) => Promise<T>,
  options?: {
    stateDir?: string;
    secrets?: SecretStore;
    connectStdioImpl?: (
      opts: Record<string, unknown>,
      harness: { stdioCalls: Array<Record<string, unknown>> },
    ) => Promise<McpClientConnection>;
    connectRemoteImpl?: (
      opts: Record<string, unknown>,
      harness: { remoteCalls: Array<Record<string, unknown>> },
    ) => Promise<McpClientConnection>;
    fetchFn?: typeof fetch;
    homeDir?: string;
    localConfigPaths?: { alma?: string; claudeCode?: string; cursor?: string };
  },
): Promise<T> {
  const stateDir = options?.stateDir ?? createTempDir();
  const secrets = options?.secrets ?? memorySecrets();
  const stdioCalls: Array<Record<string, unknown>> = [];
  const remoteCalls: Array<Record<string, unknown>> = [];
  const connectStdio = (opts: Record<string, unknown>): Promise<McpClientConnection> => {
    if (options?.connectStdioImpl !== undefined) {
      return options.connectStdioImpl(opts, { stdioCalls });
    }
    stdioCalls.push(opts);
    return Promise.resolve(makeFakeConnection());
  };
  const connectRemote = (opts: Record<string, unknown>): Promise<McpClientConnection> => {
    if (options?.connectRemoteImpl !== undefined) {
      return options.connectRemoteImpl(opts, { remoteCalls });
    }
    remoteCalls.push(opts);
    return Promise.resolve({ ...makeFakeConnection(), negotiatedTransport: "streamable-http" });
  };
  const program = Effect.gen(function* () {
    const service = yield* makeMcpService({
      stateDir,
      secrets,
      ...(options?.fetchFn !== undefined ? { fetchFn: options.fetchFn } : {}),
      ...(options?.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
      ...(options?.localConfigPaths !== undefined ? { localConfigPaths: options.localConfigPaths } : {}),
      connectStdio: connectStdio as never,
      connectRemote: connectRemote as never,
    });
    return yield* Effect.promise(() => fn({ service, secrets, stateDir, stdioCalls, remoteCalls }));
  });
  return Effect.runPromise(Effect.scoped(program)) as Promise<T>;
}

const stdioInput = (overrides?: Record<string, unknown>) => ({
  name: "Echo Server",
  transport: {
    type: "stdio",
    command: "node",
    args: ["fixture.mjs"],
    env: {
      PLAIN_FLAG: "on",
      MCP_API_KEY: "super-secret-key",
    },
  },
  ...(overrides ?? {}),
});

describe("mcpService config persistence", () => {
  it("creates a server, connects it, and never writes secrets to mcp-servers.json", async () => {
    await runService(async ({ service, secrets, stateDir, stdioCalls }) => {
      const created = await runFx(service.createServer(stdioInput()));
      expect(created.server.connection.status).toBe("connected");
      expect(created.server.tools.map((tool) => tool.name)).toEqual(["echo", "extra"]);
      expect(created.server.tools[0]?.projectedName).toBe("extmcp__echo-server__echo");
      expect(created.server.config.transport.type).toBe("stdio");
      if (created.server.config.transport.type === "stdio") {
        expect(created.server.config.transport.secretEnvKeys).toEqual(["MCP_API_KEY"]);
        expect(created.server.config.transport.env).toEqual({ PLAIN_FLAG: "on" });
      }

      expect(stdioCalls).toHaveLength(1);
      const spawnEnv = stdioCalls[0]?.env as Record<string, string>;
      expect(spawnEnv.PLAIN_FLAG).toBe("on");
      expect(spawnEnv.MCP_API_KEY).toBe("super-secret-key");

      expect(await secrets.get("env:echo-server:MCP_API_KEY")).toBe("super-secret-key");

      const raw = await readFile(join(stateDir, "mcp-servers.json"), "utf8");
      expect(raw).not.toContain("super-secret-key");
      expect(raw).toContain("PLAIN_FLAG");
      const persisted = JSON.parse(raw) as {
        servers: Array<{ transport: { env: Record<string, string>; secretEnvKeys: string[] } }>;
      };
      expect(persisted.servers[0]?.transport.env.MCP_API_KEY).toBeUndefined();
      expect(persisted.servers[0]?.transport.secretEnvKeys).toEqual(["MCP_API_KEY"]);
    });
  });

  it("reloads persisted config into a fresh service instance and reconnects on initialize", async () => {
    const stateDir = createTempDir();
    const secrets = memorySecrets();
    await runService(async ({ service }) => {
      await runFx(service.createServer(stdioInput()));
    }, { stateDir, secrets });

    await runService(async ({ service, stdioCalls }) => {
      const snapshot = await runFx(service.getSnapshot());
      expect(snapshot.servers).toHaveLength(1);
      expect(snapshot.servers[0]?.config.id).toBe("echo-server");
      expect(snapshot.servers[0]?.connection.status).toBe("disconnected");

      await runFx(service.initialize());
      const after = await runFx(service.getSnapshot());
      expect(after.servers[0]?.connection.status).toBe("connected");
      expect(stdioCalls).toHaveLength(1);
      const spawnEnv = stdioCalls[0]?.env as Record<string, string>;
      expect(spawnEnv.MCP_API_KEY).toBe("super-secret-key");
    }, { stateDir, secrets });
  });

  it("rejects duplicate ids with 409 and invalid payloads with 400", async () => {
    await runService(async ({ service }) => {
      await runFx(service.createServer(stdioInput()));
      await expect(runFx(service.createServer(stdioInput()))).rejects.toMatchObject({
        status: 409,
        code: "SERVER_EXISTS",
      });
      await expect(runFx(service.createServer({ name: "" }))).rejects.toMatchObject({ status: 400 });
      await expect(runFx(service.getServer("nope"))).rejects.toMatchObject({ status: 404 });
    });
  });
});

describe("mcpService secret lifecycle", () => {
  it("retains existing secrets when the edit payload carries the sentinel", async () => {
    await runService(async ({ service, secrets, stdioCalls }) => {
      await runFx(service.createServer(stdioInput()));
      expect(await secrets.get("env:echo-server:MCP_API_KEY")).toBe("super-secret-key");

      const updated = await runFx(
        service.updateServer("echo-server", {
          transport: {
            type: "stdio",
            command: "node",
            args: ["fixture.mjs"],
            env: {
              PLAIN_FLAG: "off",
              MCP_API_KEY: KEEP_MCP_SECRET_SENTINEL,
            },
          },
        }),
      );
      expect(await secrets.get("env:echo-server:MCP_API_KEY")).toBe("super-secret-key");
      expect(stdioCalls).toHaveLength(2);
      const spawnEnv = stdioCalls[1]?.env as Record<string, string>;
      expect(spawnEnv.MCP_API_KEY).toBe("super-secret-key");
      expect(spawnEnv.PLAIN_FLAG).toBe("off");
      if (updated.server.config.transport.type === "stdio") {
        expect(updated.server.config.transport.env).toEqual({ PLAIN_FLAG: "off" });
        expect(updated.server.config.transport.secretEnvKeys).toEqual(["MCP_API_KEY"]);
      }

      await runFx(
        service.updateServer("echo-server", {
          transport: {
            type: "stdio",
            command: "node",
            args: ["fixture.mjs"],
            env: { PLAIN_FLAG: "off", MCP_API_KEY: "rotated-key" },
          },
        }),
      );
      expect(await secrets.get("env:echo-server:MCP_API_KEY")).toBe("rotated-key");
      const rotatedEnv = stdioCalls[2]?.env as Record<string, string>;
      expect(rotatedEnv.MCP_API_KEY).toBe("rotated-key");
    });
  });

  it("deletes all server secrets on delete", async () => {
    await runService(async ({ service, secrets, stateDir }) => {
      await runFx(service.createServer(stdioInput()));
      expect(await secrets.get("env:echo-server:MCP_API_KEY")).toBe("super-secret-key");
      await runFx(service.deleteServer("echo-server"));
      expect(await secrets.get("env:echo-server:MCP_API_KEY")).toBeUndefined();
      expect(await secrets.get("oauth:echo-server")).toBeUndefined();
      const snapshot = await runFx(service.getSnapshot());
      expect(snapshot.servers).toHaveLength(0);
      const raw = await readFile(join(stateDir, "mcp-servers.json"), "utf8");
      expect(raw).not.toContain("echo-server");
    });
  });

  it("moves sensitive remote headers into the secret store on create", async () => {
    await runService(async ({ service, secrets, remoteCalls }) => {
      const created = await runFx(
        service.createServer({
          name: "Remote One",
          transport: {
            type: "remote",
            url: "http://127.0.0.1:9/mcp",
            headers: {
              "x-plain": "yes",
              Authorization: "Bearer live-token",
            },
          },
        }),
      );
      if (created.server.config.transport.type === "remote") {
        expect(created.server.config.transport.headers).toEqual({ "x-plain": "yes" });
        expect(created.server.config.transport.secretHeaderKeys).toEqual(["Authorization"]);
      }
      expect(await secrets.get("header:remote-one:Authorization")).toBe("Bearer live-token");
      const sentHeaders = remoteCalls[0]?.headers as Record<string, string>;
      expect(sentHeaders.Authorization).toBe("Bearer live-token");
      expect(sentHeaders["x-plain"]).toBe("yes");
    });
  });
});

describe("mcpService enable, disable, and tool toggles", () => {
  it("disconnects when disabled and reconnects when re-enabled", async () => {
    await runService(async ({ service, stdioCalls }) => {
      await runFx(service.createServer(stdioInput()));
      expect(stdioCalls).toHaveLength(1);

      const disabled = await runFx(service.updateServer("echo-server", { enabled: false }));
      expect(disabled.server.connection.status).toBe("disabled");
      expect(disabled.snapshot.activeToolCount).toBe(0);
      expect(service.getActiveProjectedTools()).toHaveLength(0);

      const enabled = await runFx(service.updateServer("echo-server", { enabled: true }));
      expect(enabled.server.connection.status).toBe("connected");
      expect(stdioCalls).toHaveLength(2);
      expect(service.getActiveProjectedTools().map((tool) => tool.projectedName)).toEqual([
        "extmcp__echo-server__echo",
        "extmcp__echo-server__extra",
      ]);
    });
  });

  it("honors per-tool toggles across projection and calls", async () => {
    await runService(async ({ service }) => {
      await runFx(service.createServer(stdioInput()));

      const toggled = await runFx(service.toggleTool("echo-server", "echo", false));
      expect(toggled.server.tools.find((tool) => tool.name === "echo")?.enabled).toBe(false);
      expect(service.getActiveProjectedTools().map((tool) => tool.projectedName)).toEqual([
        "extmcp__echo-server__extra",
      ]);

      await expect(service.callProjectedTool("extmcp__echo-server__echo", {})).rejects.toThrow(/disabled/);
      const ok = await service.callProjectedTool("extmcp__echo-server__extra", { a: 1 });
      expect(ok.content).toEqual([{ type: "text", text: 'called:extra:{"a":1}' }]);

      await runFx(service.toggleTool("echo-server", "echo", true));
      expect(service.getActiveProjectedTools()).toHaveLength(2);

      const snapshot = await runFx(service.getServer("echo-server"));
      expect(snapshot.config.disabledTools).toEqual([]);
    });
  });

  it("rejects tool calls on disconnected or unknown tools", async () => {
    await runService(async ({ service }) => {
      await runFx(service.createServer(stdioInput({ enabled: false })));
      await expect(service.callProjectedTool("extmcp__echo-server__echo", {})).rejects.toThrow(/disabled/);
      await expect(service.callProjectedTool("not-external", {})).rejects.toThrow(/not an external MCP tool/);
      await expect(service.callProjectedTool("extmcp__ghost__x", {})).rejects.toThrow(/no longer available/);
    });
  });

  it("reconnect re-runs the connector", async () => {
    await runService(async ({ service, stdioCalls }) => {
      await runFx(service.createServer(stdioInput()));
      await runFx(service.reconnectServer("echo-server"));
      expect(stdioCalls).toHaveLength(2);
      await expect(runFx(service.reconnectServer("nope"))).rejects.toMatchObject({ status: 404 });
    });
  });
});

describe("mcpService connection state mapping", () => {
  it("maps auth challenges to needs_auth with metadata", async () => {
    await runService(async ({ service }) => {
      const created = await runFx(
        service.createServer({
          name: "Remote Auth",
          transport: { type: "remote", url: "http://127.0.0.1:9/mcp", requiresOAuth: true },
        }),
      );
      expect(created.server.connection.status).toBe("needs_auth");
      if (created.server.connection.status === "needs_auth") {
        expect(created.server.connection.resourceMetadataUrl).toBe("http://meta.example/prm");
        expect(created.server.connection.scope).toBe("mcp");
      }
    }, {
      connectRemoteImpl: async () => {
        throw new McpAuthChallengeError("unauthorized", {
          resourceMetadataUrl: "http://meta.example/prm",
          scope: "mcp",
        });
      },
    });
  });

  it("maps transport failures to error state including the stderr tail", async () => {
    await runService(async ({ service }) => {
      const created = await runFx(service.createServer(stdioInput()));
      expect(created.server.connection.status).toBe("error");
      if (created.server.connection.status === "error") {
        expect(created.server.connection.error).toMatch(/spawn exploded/);
        expect(created.server.connection.stderrTail).toBe("boom-trace");
      }
    }, {
      connectStdioImpl: async () => {
        throw new McpTransportError("spawn exploded", { stderrTail: "boom-trace" });
      },
    });
  });

  it("blocks resource reads with 409 for disabled or disconnected servers", async () => {
    await runService(async ({ service }) => {
      await runFx(service.createServer(stdioInput()));
      const result = await runFx(service.readResource("echo-server", "fake://one"));
      expect(result.kind).toBe("text");
      if (result.kind === "text") {
        expect(result.text).toBe("content-of:fake://one");
      }

      await runFx(service.updateServer("echo-server", { enabled: false }));
      await expect(runFx(service.readResource("echo-server", "fake://one"))).rejects.toMatchObject({
        status: 409,
        code: "SERVER_DISABLED",
      });
    });
  });
});

describe("mcpService import and export", () => {
  it("imports servers from mcpServers json with skip and overwrite semantics", async () => {
    const json = JSON.stringify({
      mcpServers: {
        "Echo Server": {
          command: "node",
          args: ["fixture.mjs"],
          env: { PLAIN_FLAG: "on" },
        },
        "Other Tools": {
          type: "sse",
          url: "http://127.0.0.1:9/sse",
          headers: { "X-API-Key": "imported-key" },
        },
      },
    });
    await runService(async ({ service, secrets }) => {
      const first = await runFx(service.importServers({ json }));
      expect([...first.importedIds].sort()).toEqual(["echo-server", "other-tools"]);
      expect(first.errors).toEqual([]);
      expect(await secrets.get("header:other-tools:X-API-Key")).toBe("imported-key");

      const second = await runFx(service.importServers({ json }));
      expect(second.importedIds).toEqual([]);
      expect([...second.skippedIds].sort()).toEqual(["echo-server", "other-tools"]);

      const third = await runFx(service.importServers({ json, overwrite: true }));
      expect([...third.importedIds].sort()).toEqual(["echo-server", "other-tools"]);

      await expect(runFx(service.importServers({ json: "not json" }))).rejects.toMatchObject({ status: 400 });
      await expect(runFx(service.importServers({}))).rejects.toMatchObject({ status: 400 });
    });
  });

  it("exports a redacted mcpServers json document", async () => {
    await runService(async ({ service }) => {
      await runFx(service.createServer(stdioInput()));
      const exported = await runFx(service.exportConfigJson());
      expect(exported.json).not.toContain("super-secret-key");
      expect(exported.json).toContain("<REDACTED>");
      expect(exported.configPath.endsWith("mcp-servers.json")).toBe(true);
      const parsed = JSON.parse(exported.json) as { mcpServers: Record<string, { command?: string }> };
      expect(parsed.mcpServers["Echo Server"]?.command).toBe("node");
    });
  });
});

describe("mcpService local config detection", () => {
  it("discovers alma, claude-code, and cursor config files with alreadyConfigured flags", async () => {
    const home = createTempDir();
    const almaPath = join(home, "alma.json");
    const claudePath = join(home, "claude.json");
    const cursorPath = join(home, "cursor.json");
    writeFileSync(almaPath, JSON.stringify({ mcpServers: { "Echo Server": { command: "node", args: [] } } }));
    writeFileSync(claudePath, JSON.stringify({ mcpServers: { "Claude Only": { command: "deno", args: ["run"] } } }));
    writeFileSync(cursorPath, JSON.stringify({ mcpServers: { "Cursor Tools": { url: "http://127.0.0.1:9/mcp" } } }));

    await runService(async ({ service }) => {
      await runFx(service.createServer(stdioInput()));
      const detected = await runFx(service.detectLocalConfigs());
      expect(detected.detected).toHaveLength(3);
      const echo = detected.detected.find((entry) => entry.name === "Echo Server");
      expect(echo?.source).toBe("alma");
      expect(echo?.alreadyConfigured).toBe(true);
      const claude = detected.detected.find((entry) => entry.name === "Claude Only");
      expect(claude?.source).toBe("claude-code");
      expect(claude?.alreadyConfigured).toBe(false);
      const cursor = detected.detected.find((entry) => entry.name === "Cursor Tools");
      expect(cursor?.source).toBe("cursor");
      expect(cursor?.input.transport?.type).toBe("remote");
    }, { localConfigPaths: { alma: almaPath, claudeCode: claudePath, cursor: cursorPath } });
  });
});

describe("mcpService marketplace caching", () => {
  const registryPayload = (marker: string) => ({
    generatedAt: 1_700_000_000,
    servers: [
      {
        id: "registry-one",
        name: `Registry One ${marker}`,
        description: "First registry entry",
        command: "npx",
        args: ["-y", "registry-one"],
      },
    ],
  });

  const makeFetchResponse = (payload: unknown) =>
    new Response(JSON.stringify(payload), { status: 200, headers: { "content-type": "application/json" } });

  it("caches the registry payload inside the TTL and honors force refresh", async () => {
    let calls = 0;
    const fetchFn = (async () => {
      calls += 1;
      return makeFetchResponse(registryPayload(String(calls)));
    }) as typeof fetch;

    await runService(async ({ service }) => {
      const first = await runFx(service.getMarketplace());
      expect(first.servers[0]?.name).toBe("Registry One 1");
      expect(first.stale).toBeUndefined();

      const second = await runFx(service.getMarketplace());
      expect(second.servers[0]?.name).toBe("Registry One 1");
      expect(calls).toBe(1);

      const third = await runFx(service.getMarketplace(true));
      expect(third.servers[0]?.name).toBe("Registry One 2");
      expect(calls).toBe(2);
    }, { fetchFn });
  });

  it("falls back to the stale cache when the refresh fetch fails", async () => {
    let calls = 0;
    const fetchFn = (async () => {
      calls += 1;
      if (calls > 1) throw new Error("network down");
      return makeFetchResponse(registryPayload("cached"));
    }) as typeof fetch;

    await runService(async ({ service }) => {
      const first = await runFx(service.getMarketplace());
      expect(first.servers[0]?.name).toBe("Registry One cached");
      const failed = await runFx(service.getMarketplace(true));
      expect(failed.stale).toBe(true);
      expect(failed.error).toMatch(/network down/);
      expect(failed.servers[0]?.name).toBe("Registry One cached");
    }, { fetchFn });
  });

  it("returns an empty stale snapshot when the first fetch fails", async () => {
    const fetchFn = (async () => {
      throw new Error("offline");
    }) as typeof fetch;
    await runService(async ({ service }) => {
      const snapshot = await runFx(service.getMarketplace());
      expect(snapshot.stale).toBe(true);
      expect(snapshot.servers).toEqual([]);
      expect(snapshot.error).toMatch(/offline/);
    }, { fetchFn });
  });
});

describe("mcpService oauth facade", () => {
  it("rejects oauth start for unknown servers without a url and reports discovery errors", async () => {
    await runService(async ({ service }) => {
      await expect(runFx(service.startOAuth("ghost", "http://localhost:3773"))).rejects.toMatchObject({
        status: 404,
      });
      const result = await runFx(
        service.startOAuth("pre-save", "http://localhost:3773", "http://127.0.0.1:9/mcp"),
      );
      expect(result.status).toBe("error");
    });
  });
});

describe("mcpService change notifications", () => {
  it("fires onToolsChanged listeners across the server lifecycle", async () => {
    await runService(async ({ service }) => {
      let calls = 0;
      const unsubscribe = service.onToolsChanged(() => {
        calls += 1;
      });
      await runFx(service.createServer(stdioInput()));
      const afterCreate = calls;
      expect(afterCreate).toBeGreaterThan(0);

      await runFx(service.toggleTool("echo-server", "echo", false));
      expect(calls).toBeGreaterThan(afterCreate);

      const beforeDisable = calls;
      await runFx(service.updateServer("echo-server", { enabled: false }));
      expect(calls).toBeGreaterThan(beforeDisable);

      unsubscribe();
      const beforeUnsub = calls;
      await runFx(service.updateServer("echo-server", { enabled: true }));
      expect(calls).toBe(beforeUnsub);
    });
  });
});
