// @effect-diagnostics nodeBuiltinImport:off globalTimers:off globalDate:off effectTryWithoutCatch:off
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KEEP_MCP_SECRET_SENTINEL } from "@t3tools/shared/xtworkMcp";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { canonicalResourceUrl } from "./mcpOAuth.ts";
import { McpAuthChallengeError, McpTransportError, type McpClientConnection } from "./mcpTransports.ts";
import { layer as mcpServiceLayer, makeMcpService, XtworkMcpService, type McpServiceShape } from "./mcpService.ts";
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

describe("mcpService lifecycle hardening", () => {
  it("closes the previous client before reconnecting", async () => {
    const events: string[] = [];
    await runService(async ({ service }) => {
      await runFx(service.createServer(stdioInput()));
      events.length = 0;
      await runFx(service.reconnectServer("echo-server"));
      expect(events.slice(0, 2)).toEqual(["close", "connect"]);
    }, {
      connectStdioImpl: async (opts, { stdioCalls }) => {
        stdioCalls.push(opts);
        events.push("connect");
        const connection = makeFakeConnection();
        return {
          ...connection,
          close: async () => {
            events.push("close");
          },
        };
      },
    });
  });

  it("moves the server into an error state and clears tools when the transport drops unexpectedly", async () => {
    let capturedDisconnect: ((reason: Error) => void) | undefined;
    await runService(async ({ service }) => {
      let toolChangeCount = 0;
      service.onToolsChanged(() => {
        toolChangeCount += 1;
      });
      await runFx(service.createServer(stdioInput()));
      expect(service.getActiveProjectedTools().length).toBeGreaterThan(0);
      const beforeDisconnect = toolChangeCount;
      capturedDisconnect?.(new McpTransportError("process exited unexpectedly", { stderrTail: "tail-trace" }));
      await new Promise((resolve) => setTimeout(resolve, 20));
      const snapshot = await runFx(service.getServer("echo-server"));
      expect(snapshot.connection.status).toBe("error");
      if (snapshot.connection.status === "error") {
        expect(snapshot.connection.error).toMatch(/process exited unexpectedly/);
        expect(snapshot.connection.stderrTail).toBe("tail-trace");
      }
      expect(snapshot.tools).toEqual([]);
      expect(service.getActiveProjectedTools()).toEqual([]);
      expect(toolChangeCount).toBeGreaterThan(beforeDisconnect);
    }, {
      connectStdioImpl: async (opts, { stdioCalls }) => {
        stdioCalls.push(opts);
        capturedDisconnect = opts.onDisconnect as (reason: Error) => void;
        return makeFakeConnection();
      },
    });
  });

  it("ignores disconnect notifications from superseded generations", async () => {
    const disconnects: Array<(reason: Error) => void> = [];
    await runService(async ({ service }) => {
      await runFx(service.createServer(stdioInput()));
      expect(disconnects).toHaveLength(1);
      await runFx(service.reconnectServer("echo-server"));
      expect(disconnects).toHaveLength(2);
      disconnects[0]?.(new Error("stale generation exit"));
      await new Promise((resolve) => setTimeout(resolve, 20));
      const snapshot = await runFx(service.getServer("echo-server"));
      expect(snapshot.connection.status).toBe("connected");
      expect(snapshot.tools.length).toBeGreaterThan(0);
    }, {
      connectStdioImpl: async (opts, { stdioCalls }) => {
        stdioCalls.push(opts);
        disconnects.push(opts.onDisconnect as (reason: Error) => void);
        return makeFakeConnection();
      },
    });
  });

  it("expands secret placeholders in stdio args and env at connect time only", async () => {
    await runService(async ({ service, secrets, stdioCalls, stateDir }) => {
      await runFx(
        service.createServer({
          name: "Templated Server",
          transport: {
            type: "stdio",
            command: "node",
            args: ["run", "--token", "${MCP_API_KEY}"],
            env: {
              MCP_API_KEY: "unit-dummy-111",
              COMPOSED: "prefix-${MCP_API_KEY}-suffix",
            },
          },
        }),
      );
      expect(await secrets.get("env:templated-server:MCP_API_KEY")).toBe("unit-dummy-111");
      const spawnArgs = stdioCalls[0]?.args as string[];
      expect(spawnArgs).toEqual(["run", "--token", "unit-dummy-111"]);
      const spawnEnv = stdioCalls[0]?.env as Record<string, string>;
      expect(spawnEnv.COMPOSED).toBe("prefix-unit-dummy-111-suffix");
      expect(spawnEnv.MCP_API_KEY).toBe("unit-dummy-111");
      const raw = await readFile(join(stateDir, "mcp-servers.json"), "utf8");
      expect(raw).not.toContain("unit-dummy-111");
      expect(raw).toContain("${MCP_API_KEY}");
    });
  });

  it("extracts url credentials into the secret store and expands them only for the live connection", async () => {
    await runService(async ({ service, secrets, remoteCalls, stateDir }) => {
      const created = await runFx(
        service.createServer({
          name: "Param Server",
          transport: {
            type: "remote",
            url: "http://127.0.0.1:9/mcp?api_key=mycooltoken&plain=visible",
          },
        }),
      );
      expect(await secrets.get("param:param-server:api_key")).toBe("mycooltoken");
      if (created.server.config.transport.type === "remote") {
        expect(created.server.config.transport.url).not.toContain("mycooltoken");
      }
      const connectUrl = remoteCalls[0]?.url as string;
      expect(connectUrl).toContain("api_key=mycooltoken");
      expect(connectUrl).toContain("plain=visible");
      expect(connectUrl).not.toContain("%24%7B");
      const raw = await readFile(join(stateDir, "mcp-servers.json"), "utf8");
      expect(raw).not.toContain("mycooltoken");
    });
  });

  it("fails fast when a referenced url secret parameter is missing", async () => {
    await runService(async ({ service }) => {
      const created = await runFx(
        service.createServer({
          name: "Missing Param",
          transport: {
            type: "remote",
            url: "http://127.0.0.1:9/mcp?api_key=%24%7Bapi_key%7D",
            secretParamKeys: ["api_key"],
          },
        }),
      );
      expect(created.server.connection.status).toBe("error");
      if (created.server.connection.status === "error") {
        expect(created.server.connection.error).toMatch(/api_key/);
      }
    });
  });

  it("reloading a persisted store re-migrates legacy inline url secrets into the secret store", async () => {
    const stateDir = createTempDir();
    const secrets = memorySecrets();
    writeFileSync(
      join(stateDir, "mcp-servers.json"),
      JSON.stringify({
        version: 1,
        servers: [
          {
            id: "legacy-remote",
            name: "Legacy Remote",
            enabled: true,
            transport: {
              type: "remote",
              url: "http://127.0.0.1:9/mcp?api_key=zzz-dummy-secret-zzz",
              transport: "streamable-http",
              headers: {},
              secretHeaderKeys: [],
              requiresOAuth: false,
            },
            startupTimeoutSec: 30,
            toolTimeoutSec: 120,
            disabledTools: [],
            installedAt: new Date(0).toISOString(),
            updatedAt: new Date(0).toISOString(),
          },
        ],
      }),
    );
    await runService(async ({ service, remoteCalls }) => {
      await runFx(service.initialize());
      expect(await secrets.get("param:legacy-remote:api_key")).toBe("zzz-dummy-secret-zzz");
      const connectUrl = remoteCalls[0]?.url as string;
      expect(connectUrl).toContain("api_key=zzz-dummy-secret-zzz");
      expect(connectUrl).not.toContain("%24%7B");
      const raw = await readFile(join(stateDir, "mcp-servers.json"), "utf8");
      expect(raw).not.toContain("zzz-dummy-secret-zzz");
    }, { stateDir, secrets });
  });

  it("serializes concurrent persists so the final file matches the newest config state", async () => {
    await runService(async ({ service, stateDir }) => {
      await runFx(service.createServer(stdioInput()));
      await Promise.all([
        runFx(service.toggleTool("echo-server", "echo", false)),
        runFx(service.updateServer("echo-server", { description: "final description" })),
      ]);
      await new Promise((resolve) => setTimeout(resolve, 50));
      const raw = await readFile(join(stateDir, "mcp-servers.json"), "utf8");
      const persisted = JSON.parse(raw) as {
        servers: Array<{ description?: string; disabledTools: string[] }>;
      };
      const entry = persisted.servers[0];
      expect(entry?.description).toBe("final description");
      expect(entry?.disabledTools).toEqual(["echo"]);
      const snapshot = await runFx(service.getSnapshot());
      expect(snapshot.servers[0]?.config.disabledTools).toEqual(["echo"]);
    });
  });

  it("revokes oauth credentials when the transport switches away from remote", async () => {
    await runService(async ({ service, secrets }) => {
      await secrets.set(
        "oauth:echo-server",
        JSON.stringify({ accessToken: "dummytoken", resourceUrl: "http://127.0.0.1:9/mcp" }),
      );
      await runFx(
        service.createServer({
          name: "Echo Server",
          transport: { type: "remote", url: "http://127.0.0.1:9/mcp", requiresOAuth: true },
        }),
      );
      expect(await secrets.get("oauth:echo-server")).toBeDefined();
      await runFx(
        service.updateServer("echo-server", {
          transport: { type: "stdio", command: "node", args: [] },
        }),
      );
      expect(await secrets.get("oauth:echo-server")).toBeUndefined();
    });
  });

  it("revokes oauth credentials when the remote url changes", async () => {
    await runService(async ({ service, secrets }) => {
      await runFx(
        service.createServer({
          name: "Echo Server",
          transport: { type: "remote", url: "http://127.0.0.1:9/mcp", requiresOAuth: true },
        }),
      );
      await secrets.set(
        "oauth:echo-server",
        JSON.stringify({ accessToken: "dummytoken", resourceUrl: "http://127.0.0.1:9/mcp" }),
      );
      await runFx(
        service.updateServer("echo-server", {
          transport: { type: "remote", url: "http://127.0.0.1:9/other" },
        }),
      );
      expect(await secrets.get("oauth:echo-server")).toBeUndefined();
    });
  });

  it("keeps oauth credentials when an unrelated remote field changes", async () => {
    await runService(async ({ service, secrets }) => {
      await runFx(
        service.createServer({
          name: "Echo Server",
          transport: { type: "remote", url: "http://127.0.0.1:9/mcp", requiresOAuth: true },
        }),
      );
      await secrets.set(
        "oauth:echo-server",
        JSON.stringify({ accessToken: "dummytoken", resourceUrl: "http://127.0.0.1:9/mcp" }),
      );
      await runFx(service.updateServer("echo-server", { description: "no transport change" }));
      expect(await secrets.get("oauth:echo-server")).toBeDefined();
    });
  });

  it("passes a dynamic access token lookup to remote connectors when oauth tokens exist", async () => {
    await runService(async ({ service, secrets, remoteCalls }) => {
      await runFx(
        service.createServer({
          name: "Echo Server",
          transport: { type: "remote", url: "http://127.0.0.1:9/mcp", requiresOAuth: true },
        }),
      );
      const resourceUrl = canonicalResourceUrl("http://127.0.0.1:9/mcp");
      const nowSec = Math.floor(Date.now() / 1_000);
      await secrets.set(
        "oauth:echo-server",
        JSON.stringify({ accessToken: "dummytoken", expiresAt: nowSec + 3600, resourceUrl }),
      );
      await runFx(service.reconnectServer("echo-server"));
      const call = remoteCalls[remoteCalls.length - 1];
      expect(typeof call?.getAccessToken).toBe("function");
      const token = await (call?.getAccessToken as () => Promise<string | undefined>)();
      expect(token).toBe("dummytoken");
      expect(call?.accessToken).toBe("dummytoken");
      expect(typeof call?.onAuthRejected).toBe("function");
    });
  });

  it("blocks disabled colliding tools by their raw tool name", async () => {
    await runService(async ({ service }) => {
      await runFx(
        service.createServer({
          name: "Collision Server",
          transport: { type: "stdio", command: "node", args: [] },
        }),
      );
      await runFx(service.toggleTool("collision-server", "foo.bar", false));
      await expect(service.callProjectedTool("extmcp__collision-server__foo_bar", {})).rejects.toThrow(/disabled/);
    }, {
      connectStdioImpl: async (opts, { stdioCalls }) => {
        stdioCalls.push(opts);
        return makeFakeConnection({
          tools: [
            { name: "foo_bar", description: "underscore", inputSchema: { type: "object" } },
            { name: "foo.bar", description: "dotted", inputSchema: { type: "object" } },
          ],
        });
      },
    });
  });

  it("detectLocalConfigs redacts secret values from detected previews", async () => {
    const home = createTempDir();
    const almaPath = join(home, "alma.json");
    writeFileSync(
      almaPath,
      JSON.stringify({
        mcpServers: {
          "Secret Server": {
            command: "node",
            args: ["x.mjs"],
            env: { PLAIN_FLAG: "ok", MCP_API_KEY: "unit-dummy-111" },
          },
          "Remote Secret": {
            url: "http://127.0.0.1:9/mcp",
            headers: { Authorization: "Bearer unit-dummy-111", "x-plain": "1" },
          },
        },
      }),
    );
    await runService(async ({ service }) => {
      const detected = await runFx(service.detectLocalConfigs());
      const serialized = JSON.stringify(detected.detected);
      expect(serialized).not.toContain("unit-dummy-111");
      const stdioEntry = detected.detected.find((entry) => entry.name === "Secret Server");
      expect(stdioEntry?.input.transport?.type).toBe("stdio");
      if (stdioEntry?.input.transport?.type === "stdio") {
        expect(stdioEntry.input.transport.env?.MCP_API_KEY).toBeUndefined();
        expect(stdioEntry.input.transport.env?.PLAIN_FLAG).toBe("ok");
        expect(stdioEntry.input.transport.secretEnvKeys).toEqual(["MCP_API_KEY"]);
      }
      const remoteEntry = detected.detected.find((entry) => entry.name === "Remote Secret");
      if (remoteEntry?.input.transport?.type === "remote") {
        expect(remoteEntry.input.transport.headers?.Authorization).toBeUndefined();
        expect(remoteEntry.input.transport.headers?.["x-plain"]).toBe("1");
        expect(remoteEntry.input.transport.secretHeaderKeys).toEqual(["Authorization"]);
      }
    }, { localConfigPaths: { alma: almaPath, claudeCode: join(home, "nope1.json"), cursor: join(home, "nope2.json") } });
  });

  it("imports local selections server-side so secrets never cross http", async () => {
    const home = createTempDir();
    const almaPath = join(home, "alma.json");
    writeFileSync(
      almaPath,
      JSON.stringify({
        mcpServers: {
          "Secret Server": {
            command: "node",
            args: ["x.mjs"],
            env: { MCP_API_KEY: "unit-dummy-111" },
          },
        },
      }),
    );
    await runService(async ({ service, secrets, stdioCalls }) => {
      const result = await runFx(
        service.importServers({ localSelections: [{ source: "alma", name: "Secret Server" }] }),
      );
      expect(result.importedIds).toEqual(["secret-server"]);
      expect(result.errors).toEqual([]);
      expect(await secrets.get("env:secret-server:MCP_API_KEY")).toBe("unit-dummy-111");
      const spawnEnv = stdioCalls[0]?.env as Record<string, string>;
      expect(spawnEnv.MCP_API_KEY).toBe("unit-dummy-111");

      const missing = await runFx(
        service.importServers({ localSelections: [{ source: "alma", name: "Ghost Server" }] }),
      );
      expect(missing.importedIds).toEqual([]);
      expect(missing.errors[0]?.error).toMatch(/Ghost Server/);
    }, { localConfigPaths: { alma: almaPath, claudeCode: join(home, "nope1.json"), cursor: join(home, "nope2.json") } });
  });

  it("the service layer auto-starts initialize without a manual call", async () => {
    const stateDir = createTempDir();
    writeFileSync(
      join(stateDir, "mcp-servers.json"),
      JSON.stringify({
        version: 1,
        servers: [
          {
            id: "auto-server",
            name: "Auto Server",
            enabled: true,
            transport: {
              type: "stdio",
              command: "node",
              args: ["definitely-missing-fixture-file.mjs"],
              env: {},
              secretEnvKeys: [],
            },
            startupTimeoutSec: 5,
            toolTimeoutSec: 120,
            disabledTools: [],
            installedAt: new Date(0).toISOString(),
            updatedAt: new Date(0).toISOString(),
          },
        ],
      }),
    );
    const { WorkingDirectory } = await import("@t3tools/shared/HostProcess");
    const cwdLayer = Layer.succeed(WorkingDirectory, stateDir) as Layer.Layer<never>;
    const built = Layer.build(mcpServiceLayer.pipe(Layer.provide(cwdLayer)));
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const env = yield* built;
          const service = Context.get(env, XtworkMcpService);
          const probe = async (): Promise<string> => {
            const deadline = Date.now() + 10_000;
            let status = "disconnected";
            while (Date.now() < deadline) {
              const snapshot = await runFx(service.getSnapshot());
              status = snapshot.servers[0]?.connection.status ?? "missing";
              if (status !== "disconnected" && status !== "connecting") return status;
              await new Promise((resolve) => setTimeout(resolve, 25));
            }
            return status;
          };
          const status = yield* Effect.promise(probe);
          expect(status).toBe("error");
        }),
      ),
    );
  });
});

describe("mcpService round 2 oauth and secret wiring", () => {
  function oauthFetch(state: {
    refreshCalls: number;
    mode: "ok" | "invalid_grant";
  }): typeof fetch {
    return (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/token") && init?.method === "POST") {
        state.refreshCalls += 1;
        if (state.mode === "invalid_grant") {
          return new Response(JSON.stringify({ error: "invalid_grant", error_description: "revoked" }), {
            status: 400,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response(
          JSON.stringify({
            access_token: `fresh-${state.refreshCalls}`,
            refresh_token: `refresh-${state.refreshCalls}`,
            token_type: "Bearer",
            expires_in: 3600,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;
  }

  async function seedExpiringBundle(secrets: SecretStore, serverId: string, serverUrl: string): Promise<void> {
    const nowSec = Math.floor(Date.now() / 1_000);
    await secrets.set(
      `oauth:${serverId}`,
      JSON.stringify({
        accessToken: "expired-access",
        refreshToken: "refresh-seed",
        expiresAt: nowSec + 30,
        clientId: "client-1",
        tokenEndpoint: "http://127.0.0.1:9/token",
        resourceUrl: canonicalResourceUrl(serverUrl),
        boundServerUrl: serverUrl,
      }),
    );
  }

  it("refreshes expiring tokens before connect and inside the dynamic token lookup", async () => {
    const oauthState = { refreshCalls: 0, mode: "ok" as const };
    await runService(async ({ service, secrets, remoteCalls }) => {
      await runFx(
        service.createServer({
          name: "Echo Server",
          transport: { type: "remote", url: "http://127.0.0.1:9/mcp", requiresOAuth: true },
        }),
      );
      await seedExpiringBundle(secrets, "echo-server", "http://127.0.0.1:9/mcp");
      await runFx(service.reconnectServer("echo-server"));
      expect(oauthState.refreshCalls).toBe(1);
      const call = remoteCalls[remoteCalls.length - 1];
      expect(call?.accessToken).toBe("fresh-1");
      expect(typeof call?.getAccessToken).toBe("function");
      expect(typeof call?.getSecretValues).toBe("function");
      const token = await (call?.getAccessToken as () => Promise<string | undefined>)();
      expect(token).toBe("fresh-1");
      expect(oauthState.refreshCalls).toBe(1);
      const scrubbed = (call?.getSecretValues as () => readonly string[])();
      expect(scrubbed).toContain("fresh-1");
    }, { fetchFn: oauthFetch(oauthState) });
  });

  it("onAuthRejected returns true when the refresh yields a new token", async () => {
    const oauthState = { refreshCalls: 0, mode: "ok" as "ok" | "invalid_grant" };
    await runService(async ({ service, secrets, remoteCalls }) => {
      await runFx(
        service.createServer({
          name: "Echo Server",
          transport: { type: "remote", url: "http://127.0.0.1:9/mcp", requiresOAuth: true },
        }),
      );
      await seedExpiringBundle(secrets, "echo-server", "http://127.0.0.1:9/mcp");
      await runFx(service.reconnectServer("echo-server"));
      const call = remoteCalls[remoteCalls.length - 1];
      const challenge = new McpAuthChallengeError("rejected");
      const recovered = await (call?.onAuthRejected as (
        token: string | undefined,
        challenge: McpAuthChallengeError,
      ) => Promise<boolean>)("fresh-1", challenge);
      expect(recovered).toBe(true);
      expect(oauthState.refreshCalls).toBe(2);
    }, { fetchFn: oauthFetch(oauthState) });
  });

  it("onAuthRejected returns false and marks needs_auth when the refresh is rejected", async () => {
    const oauthState = { refreshCalls: 0, mode: "ok" as "ok" | "invalid_grant" };
    await runService(async ({ service, secrets, remoteCalls }) => {
      await runFx(
        service.createServer({
          name: "Echo Server",
          transport: { type: "remote", url: "http://127.0.0.1:9/mcp", requiresOAuth: true },
        }),
      );
      await seedExpiringBundle(secrets, "echo-server", "http://127.0.0.1:9/mcp");
      await runFx(service.reconnectServer("echo-server"));
      oauthState.mode = "invalid_grant";
      const call = remoteCalls[remoteCalls.length - 1];
      const challenge = new McpAuthChallengeError("rejected");
      const recovered = await (call?.onAuthRejected as (
        token: string | undefined,
        challenge: McpAuthChallengeError,
      ) => Promise<boolean>)("fresh-1", challenge);
      expect(recovered).toBe(false);
      const snapshot = await runFx(service.getSnapshot());
      expect(snapshot.servers[0]?.connection.status).toBe("needs_auth");
    }, { fetchFn: oauthFetch(oauthState) });
  });

  it("bounds the connect-time refresh by the startup timeout", async () => {
    const hangingFetch = (async () => new Promise<Response>(() => undefined)) as typeof fetch;
    await runService(async ({ service, secrets, remoteCalls }) => {
      await runFx(
        service.createServer({
          name: "Echo Server",
          startupTimeoutSec: 1,
          transport: { type: "remote", url: "http://127.0.0.1:9/mcp", requiresOAuth: true },
        }),
      );
      await seedExpiringBundle(secrets, "echo-server", "http://127.0.0.1:9/mcp");
      await runFx(service.reconnectServer("echo-server"));
      expect(remoteCalls.length).toBeGreaterThan(0);
    }, { fetchFn: hangingFetch });
  }, 15_000);

  it("revokes oauth credentials when a url secret param value rotates", async () => {
    await runService(async ({ service, secrets }) => {
      await runFx(
        service.createServer({
          name: "Echo Server",
          transport: { type: "remote", url: "http://127.0.0.1:9/mcp?api_key=secret-one", requiresOAuth: true },
        }),
      );
      await secrets.set(
        "oauth:echo-server",
        JSON.stringify({ accessToken: "dummytoken", resourceUrl: "http://127.0.0.1:9/mcp" }),
      );
      await runFx(
        service.updateServer("echo-server", {
          transport: {
            type: "remote",
            url: "http://127.0.0.1:9/mcp?api_key=secret-two",
            requiresOAuth: true,
          },
        }),
      );
      expect(await secrets.get("oauth:echo-server")).toBeUndefined();
    });
  });

  it("keeps oauth credentials when the url secret param value is unchanged", async () => {
    await runService(async ({ service, secrets }) => {
      await runFx(
        service.createServer({
          name: "Echo Server",
          transport: { type: "remote", url: "http://127.0.0.1:9/mcp?api_key=secret-one", requiresOAuth: true },
        }),
      );
      await secrets.set(
        "oauth:echo-server",
        JSON.stringify({ accessToken: "dummytoken", resourceUrl: "http://127.0.0.1:9/mcp" }),
      );
      await runFx(
        service.updateServer("echo-server", {
          transport: {
            type: "remote",
            url: "http://127.0.0.1:9/mcp?api_key=${api_key}",
            requiresOAuth: true,
          },
        }),
      );
      expect(await secrets.get("oauth:echo-server")).toBeDefined();
    });
  });

  it("expands templates inside secret env values and secret headers at connect time", async () => {
    await runService(async ({ service, stdioCalls, remoteCalls }) => {
      await runFx(
        service.createServer({
          name: "Stdio Expand",
          transport: {
            type: "stdio",
            command: "node",
            args: [],
            env: {
              PLAIN_BASE: "base-value",
              MCP_API_KEY: "${PLAIN_BASE}-suffix",
            },
          },
        }),
      );
      const stdioEnv = stdioCalls[stdioCalls.length - 1]?.env as Record<string, string>;
      expect(stdioEnv.MCP_API_KEY).toBe("base-value-suffix");

      await runFx(
        service.createServer({
          name: "Remote Expand",
          transport: {
            type: "remote",
            url: "http://127.0.0.1:9/mcp",
            headers: {
              X_Secret_One: "base-value",
              X_Secret_Two: "${X_Secret_One}-suffix",
            },
          },
        }),
      );
      const remoteHeaders = remoteCalls[remoteCalls.length - 1]?.headers as Record<string, string>;
      expect(remoteHeaders.X_Secret_One).toBe("base-value");
      expect(remoteHeaders.X_Secret_Two).toBe("base-value-suffix");
      expect(typeof remoteCalls[remoteCalls.length - 1]?.getSecretValues).toBe("function");
    });
  });
});

describe("mcpService legacy migration failure safety", () => {
  it("never destroys the original on-disk config when the secret store rejects migration writes", async () => {
    const stateDir = createTempDir();
    const legacyUrl = "http://127.0.0.1:9/mcp?api_key=supersecret123";
    writeFileSync(
      join(stateDir, "mcp-servers.json"),
      JSON.stringify({
        version: 1,
        servers: [
          {
            id: "legacy-server",
            name: "Legacy Server",
            transport: { type: "remote", url: legacyUrl },
            enabled: true,
            disabledTools: [],
          },
        ],
      }, null, 2),
    );
    const base = memorySecrets();
    const failingSecrets: SecretStore = {
      get: (ref) => base.get(ref),
      set: async (ref, value) => {
        if (ref.startsWith("param:")) {
          throw new Error("secret store unavailable");
        }
        return base.set(ref, value);
      },
      delete: (ref) => base.delete(ref),
    };
    await runService(async ({ service }) => {
      await runFx(service.createServer(stdioInput({ name: "Unrelated Server" })));
      const raw = await readFile(join(stateDir, "mcp-servers.json"), "utf8");
      expect(raw).toContain("supersecret123");
      expect(raw).not.toContain("%24%7Bapi_key%7D");
      expect(raw).not.toContain("${api_key}");
      const persisted = JSON.parse(raw) as { servers: Array<{ id: string; transport: { url?: string } }> };
      const legacy = persisted.servers.find((entry) => entry.id === "legacy-server");
      expect(legacy?.transport.url).toBe(legacyUrl);
      const unrelated = persisted.servers.find((entry) => entry.id === "unrelated-server");
      expect(unrelated).toBeDefined();
    }, { stateDir, secrets: failingSecrets });
  });

  it("preserves un-migrated on-disk credentials across metadata-only updates while persisting new metadata", async () => {
    const stateDir = createTempDir();
    const legacyUrl = "http://127.0.0.1:9/mcp?api_key=supersecret123";
    writeFileSync(
      join(stateDir, "mcp-servers.json"),
      JSON.stringify({
        version: 1,
        servers: [
          {
            id: "legacy-server",
            name: "Legacy Server",
            transport: { type: "remote", url: legacyUrl, requiresOAuth: true },
            enabled: true,
            disabledTools: [],
          },
        ],
      }, null, 2),
    );
    const base = memorySecrets();
    await base.set(
      "oauth:legacy-server",
      JSON.stringify({ accessToken: "kept-oauth-tok", boundServerUrl: legacyUrl }),
    );
    const failingSecrets: SecretStore = {
      get: (ref) => base.get(ref),
      set: async (ref, value) => {
        if (ref.startsWith("param:")) {
          throw new Error("secret store unavailable");
        }
        return base.set(ref, value);
      },
      delete: (ref) => base.delete(ref),
    };
    await runService(async ({ service }) => {
      await runFx(service.updateServer("legacy-server", { description: "updated metadata" }));
      const raw = await readFile(join(stateDir, "mcp-servers.json"), "utf8");
      const persisted = JSON.parse(raw) as {
        servers: Array<{ id: string; description?: string; transport: { url?: string } }>;
      };
      const legacy = persisted.servers.find((entry) => entry.id === "legacy-server");
      expect(legacy?.description).toBe("updated metadata");
      expect(legacy?.transport.url).toBe(legacyUrl);
      expect(await base.get("oauth:legacy-server")).toBeDefined();
    }, { stateDir, secrets: failingSecrets });
  });

  it("migrates legacy persisted stdio cli secrets into secret store and expands them at connect time", async () => {
    const stateDir = createTempDir();
    const secrets = memorySecrets();
    writeFileSync(
      join(stateDir, "mcp-servers.json"),
      JSON.stringify({
        version: 1,
        servers: [
          {
            id: "legacy-stdio",
            name: "Legacy Stdio",
            enabled: true,
            transport: {
              type: "stdio",
              command: "node",
              args: ["serve", "--token=cli-secret-old"],
              env: {},
              secretEnvKeys: [],
            },
            startupTimeoutSec: 30,
            toolTimeoutSec: 120,
            disabledTools: [],
            installedAt: new Date(0).toISOString(),
            updatedAt: new Date(0).toISOString(),
          },
        ],
      }, null, 2),
    );
    await runService(async ({ service, stdioCalls }) => {
      await runFx(service.initialize());
      expect(await secrets.get("env:legacy-stdio:XTWORK_ARG_SECRET_TOKEN")).toBe("cli-secret-old");
      const connectArgs = stdioCalls[0]?.args as string[];
      expect(connectArgs).toEqual(["serve", "--token=cli-secret-old"]);
      const raw = await readFile(join(stateDir, "mcp-servers.json"), "utf8");
      expect(raw).not.toContain("cli-secret-old");
    }, { stateDir, secrets });
  });

  it("includes expanded secret env and secret header values in transport secretValues for scrubbing", async () => {
    await runService(async ({ service, stdioCalls, remoteCalls }) => {
      await runFx(
        service.createServer({
          name: "Stdio Scrub",
          transport: {
            type: "stdio",
            command: "node",
            args: [],
            env: {
              PREFIX: "live-",
              MCP_API_KEY: "${PREFIX}12345",
            },
          },
        }),
      );
      const stdioSecrets = stdioCalls[stdioCalls.length - 1]?.secretValues as string[];
      expect(stdioSecrets).toContain("live-12345");
      const dynamicStdioSecrets = (stdioCalls[stdioCalls.length - 1]?.getSecretValues as () => string[])();
      expect(dynamicStdioSecrets).toContain("live-12345");

      await runFx(
        service.createServer({
          name: "Remote Scrub",
          transport: {
            type: "remote",
            url: "http://127.0.0.1:9/mcp",
            headers: {
              X_Prefix: "hdr-",
              Authorization: "Bearer ${X_Prefix}98765",
            },
          },
        }),
      );
      const remoteSecrets = remoteCalls[remoteCalls.length - 1]?.secretValues as string[];
      expect(remoteSecrets).toContain("Bearer hdr-98765");
      const dynamicRemoteSecrets = (remoteCalls[remoteCalls.length - 1]?.getSecretValues as () => string[])();
      expect(dynamicRemoteSecrets).toContain("Bearer hdr-98765");
    });
  });

  it("expands templated remote urls identically in startOAuth and reconcileServer", async () => {
    const requestedUrls: string[] = [];
    const mockFetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      requestedUrls.push(url);
      if (url.includes("/.well-known/oauth-protected-resource")) {
        return new Response(
          JSON.stringify({
            resource: "http://127.0.0.1:9/mcp",
            authorization_servers: ["http://127.0.0.1:9"],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/.well-known/oauth-authorization-server")) {
        return new Response(
          JSON.stringify({
            issuer: "http://127.0.0.1:9",
            authorization_endpoint: "http://127.0.0.1:9/authorize",
            token_endpoint: "http://127.0.0.1:9/token",
            registration_endpoint: "http://127.0.0.1:9/register",
            response_types_supported: ["code"],
            code_challenge_methods_supported: ["S256"],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/register")) {
        return new Response(JSON.stringify({ client_id: "cid-1" }), {
          status: 201,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.includes("/token") && init?.method === "POST") {
        return new Response(
          JSON.stringify({
            access_token: "live-oauth-tok",
            token_type: "Bearer",
            expires_in: 3600,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    await runService(async ({ service, secrets, remoteCalls }) => {
      await runFx(
        service.createServer({
          name: "Templated OAuth",
          transport: {
            type: "remote",
            url: "http://127.0.0.1:9/mcp?api_key=real-key-42",
            requiresOAuth: true,
          },
        }),
      );
      const started = await runFx(service.startOAuth("templated-oauth", "http://localhost:3773"));
      expect(started.status).toBe("redirect");
      if (started.status !== "redirect") throw new Error("expected redirect");
      const state = new URL(started.authUrl).searchParams.get("state");
      expect(typeof state).toBe("string");
      const callback = await runFx(service.handleOAuthCallback({ state: state ?? "", code: "authcode-1" }));
      expect(callback.ok).toBe(true);
      await runFx(service.reconnectServer("templated-oauth"));
      const rawBundle = await secrets.get("oauth:templated-oauth");
      const bundle = JSON.parse(rawBundle ?? "{}") as Record<string, unknown>;
      expect(bundle.boundServerUrl).toBe("http://127.0.0.1:9/mcp?api_key=real-key-42");
      const lastCall = remoteCalls[remoteCalls.length - 1];
      expect(lastCall?.url).toBe("http://127.0.0.1:9/mcp?api_key=real-key-42");
      expect(lastCall?.accessToken).toBe("live-oauth-tok");
      expect(requestedUrls.some((url) => url.includes("%24%7Bapi_key%7D"))).toBe(false);
    }, { fetchFn: mockFetch });
  });

  it("detectLocalConfigs redacts dash-prefixed secret flag values and env-repeated args", async () => {
    const home = createTempDir();
    const almaPath = join(home, "alma.json");
    writeFileSync(
      almaPath,
      JSON.stringify({
        mcpServers: {
          "Arg Leak": {
            command: "node",
            args: [
              "serve",
              "--api-key",
              "-dash-secret-999",
              "env-secret-888",
              "--header=Bearer env-secret-888",
            ],
            env: { MCP_API_KEY: "env-secret-888", PLAIN: "1" },
          },
        },
      }),
    );
    await runService(async ({ service }) => {
      const detected = await runFx(service.detectLocalConfigs());
      const serialized = JSON.stringify(detected.detected);
      expect(serialized).not.toContain("-dash-secret-999");
      expect(serialized).not.toContain("env-secret-888");
      const entry = detected.detected.find((item) => item.name === "Arg Leak");
      expect(entry?.input.transport?.type).toBe("stdio");
      if (entry?.input.transport?.type === "stdio") {
        expect(entry.input.transport.args).toEqual([
          "serve",
          "--api-key",
          "${XTWORK_ARG_SECRET_API_KEY}",
          "${MCP_API_KEY}",
          "--header=Bearer ${MCP_API_KEY}",
        ]);
      }
    }, { localConfigPaths: { alma: almaPath, claudeCode: join(home, "nope1.json"), cursor: join(home, "nope2.json") } });
  });

  it("keeps custom declared secrets hidden in catalog snapshots when migration writes fail", async () => {
    const stateDir = createTempDir();
    writeFileSync(
      join(stateDir, "mcp-servers.json"),
      JSON.stringify({
        version: 1,
        servers: [
          {
            id: "custom-remote",
            name: "Custom Remote",
            enabled: false,
            transport: {
              type: "remote",
              url: "http://127.0.0.1:9/mcp?tenant=custom-url-secret",
              transport: "streamable-http",
              headers: { "X-Custom-Auth": "custom-hdr-secret", "X-Plain": "ok" },
              secretHeaderKeys: ["X-Custom-Auth"],
              secretParamKeys: ["tenant"],
              requiresOAuth: false,
            },
            disabledTools: [],
          },
          {
            id: "custom-stdio",
            name: "Custom Stdio",
            enabled: false,
            transport: {
              type: "stdio",
              command: "node",
              args: ["x.mjs"],
              env: { CUSTOM_CONN: "postgres://custom-env-secret", PLAIN: "1" },
              secretEnvKeys: ["CUSTOM_CONN"],
            },
            disabledTools: [],
          },
        ],
      }, null, 2),
    );
    const base = memorySecrets();
    const rejectingSecrets: SecretStore = {
      get: (ref) => base.get(ref),
      set: async () => {
        throw new Error("secret store unavailable");
      },
      delete: (ref) => base.delete(ref),
    };
    await runService(async ({ service }) => {
      const snapshot = await runFx(service.getSnapshot());
      const serialized = JSON.stringify(snapshot);
      expect(serialized).not.toContain("custom-url-secret");
      expect(serialized).not.toContain("custom-hdr-secret");
      expect(serialized).not.toContain("custom-env-secret");
      const remote = snapshot.servers.find((entry) => entry.config.id === "custom-remote");
      if (remote?.config.transport.type !== "remote") throw new Error("expected remote");
      expect(remote.config.transport.secretHeaderKeys).toContain("X-Custom-Auth");
      expect(remote.config.transport.secretParamKeys).toContain("tenant");
      const stdio = snapshot.servers.find((entry) => entry.config.id === "custom-stdio");
      if (stdio?.config.transport.type !== "stdio") throw new Error("expected stdio");
      expect(stdio.config.transport.secretEnvKeys).toContain("CUSTOM_CONN");
    }, { stateDir, secrets: rejectingSecrets });
  });

  it("scrubs fallback credentials from real stdio stderr tails when migration fails", async () => {
    const stateDir = createTempDir();
    const scriptPath = join(stateDir, "echo-secrets.mjs");
    writeFileSync(
      scriptPath,
      'console.error("leaked:", process.env.API_TOKEN, process.env.CUSTOM_CONN, process.argv.join(" ")); process.exit(1);\n',
    );
    writeFileSync(
      join(stateDir, "mcp-servers.json"),
      JSON.stringify({
        version: 1,
        servers: [
          {
            id: "stdio-stderr-leak",
            name: "Stdio Stderr Leak",
            enabled: true,
            transport: {
              type: "stdio",
              command: process.execPath,
              args: [scriptPath, "--token=cli-stderr-secret"],
              env: {
                API_TOKEN: "fallback-stderr-secret",
                CUSTOM_CONN: "custom-stderr-secret",
              },
              secretEnvKeys: ["CUSTOM_CONN"],
            },
            startupTimeoutSec: 5,
            toolTimeoutSec: 30,
            disabledTools: [],
          },
        ],
      }, null, 2),
    );
    const base = memorySecrets();
    const rejectingSecrets: SecretStore = {
      get: (ref) => base.get(ref),
      set: async () => {
        throw new Error("secret store unavailable");
      },
      delete: (ref) => base.delete(ref),
    };
    const { WorkingDirectory, HomeDirectory } = await import("@t3tools/shared/HostProcess");
    const envLayer = Layer.mergeAll(
      Layer.succeed(WorkingDirectory, stateDir),
      Layer.succeed(HomeDirectory, stateDir),
    );
    const service = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const svc = yield* makeMcpService({ stateDir, secrets: rejectingSecrets });
          yield* svc.initialize();
          const snapshot = yield* svc.getSnapshot();
          const serialized = JSON.stringify(snapshot);
          expect(serialized).not.toContain("fallback-stderr-secret");
          expect(serialized).not.toContain("custom-stderr-secret");
          expect(serialized).not.toContain("cli-stderr-secret");
          const server = snapshot.servers[0];
          expect(server?.connection.status).toBe("error");
          if (server?.connection.status === "error") {
            expect(server.connection.stderrTail ?? "").toContain("[REDACTED]");
          }
          return svc;
        }).pipe(Effect.provide(envLayer)),
      ),
    );
    void service;
  }, 15_000);

  it("preserves composite cli credentials across persistence and service restart", async () => {
    const stateDir = createTempDir();
    const secrets = memorySecrets();
    await runService(async ({ service, stdioCalls }) => {
      await runFx(
        service.createServer({
          name: "Composite CLI",
          transport: {
            type: "stdio",
            command: "node",
            args: ["--token=Bearer tok-composite-999", "--api-key", "Bearer tok-composite-999"],
            env: { API_TOKEN: "tok-composite-999" },
          },
        }),
      );
      expect(stdioCalls[0]?.args).toEqual([
        "--token=Bearer tok-composite-999",
        "--api-key",
        "Bearer tok-composite-999",
      ]);
      const raw = await readFile(join(stateDir, "mcp-servers.json"), "utf8");
      expect(raw).not.toContain("tok-composite-999");
      expect(raw).not.toContain("<REDACTED>");
      expect(raw).toContain("--token=Bearer ${API_TOKEN}");
    }, { stateDir, secrets });

    await runService(async ({ service, stdioCalls }) => {
      await runFx(service.initialize());
      expect(stdioCalls[0]?.args).toEqual([
        "--token=Bearer tok-composite-999",
        "--api-key",
        "Bearer tok-composite-999",
      ]);
    }, { stateDir, secrets });
  });

  it("preserves pending url credentials when the settings editor submits the full redacted transport", async () => {
    const stateDir = createTempDir();
    const legacyUrl = "http://127.0.0.1:9/mcp?api_key=supersecret123";
    writeFileSync(
      join(stateDir, "mcp-servers.json"),
      JSON.stringify({
        version: 1,
        servers: [
          {
            id: "legacy-editor",
            name: "Legacy Editor",
            transport: {
              type: "remote",
              url: legacyUrl,
              transport: "streamable-http",
              headers: { "X-Custom-Auth": "custom-hdr-secret" },
              secretHeaderKeys: ["X-Custom-Auth"],
              requiresOAuth: true,
            },
            enabled: true,
            disabledTools: [],
          },
        ],
      }, null, 2),
    );
    const base = memorySecrets();
    await base.set(
      "oauth:legacy-editor",
      JSON.stringify({ accessToken: "kept-oauth-tok", boundServerUrl: legacyUrl }),
    );
    const rejectingSecrets: SecretStore = {
      get: (ref) => base.get(ref),
      set: async (ref, value) => {
        if (ref.startsWith("param:") || ref.startsWith("header:")) {
          throw new Error("secret store unavailable");
        }
        return base.set(ref, value);
      },
      delete: (ref) => base.delete(ref),
    };
    await runService(async ({ service }) => {
      const before = await runFx(service.getSnapshot());
      const displayed = before.servers.find((entry) => entry.config.id === "legacy-editor");
      if (displayed?.config.transport.type !== "remote") throw new Error("expected remote");
      expect(displayed.config.transport.url).toBe("http://127.0.0.1:9/mcp?api_key=%3CREDACTED%3E");
      expect(displayed.config.transport.headers["X-Custom-Auth"]).toBeUndefined();

      await runFx(
        service.updateServer("legacy-editor", {
          name: displayed.config.name,
          description: "edited in settings",
          enabled: displayed.config.enabled,
          startupTimeoutSec: displayed.config.startupTimeoutSec,
          toolTimeoutSec: displayed.config.toolTimeoutSec,
          transport: {
            type: "remote",
            url: displayed.config.transport.url,
            transport: displayed.config.transport.transport,
            headers: { "X-Custom-Auth": KEEP_MCP_SECRET_SENTINEL },
            secretHeaderKeys: ["X-Custom-Auth"],
            requiresOAuth: displayed.config.transport.requiresOAuth,
          },
        }),
      );

      const raw = await readFile(join(stateDir, "mcp-servers.json"), "utf8");
      const persisted = JSON.parse(raw) as {
        servers: Array<{
          id: string;
          description?: string;
          transport: { url?: string; headers?: Record<string, string> };
        }>;
      };
      const entry = persisted.servers.find((item) => item.id === "legacy-editor");
      expect(entry?.description).toBe("edited in settings");
      expect(entry?.transport.url).toBe(legacyUrl);
      expect(entry?.transport.headers?.["X-Custom-Auth"]).toBe("custom-hdr-secret");
      expect(raw).not.toContain("%3CREDACTED%3E");
      expect(await base.get("oauth:legacy-editor")).toBeDefined();

      const after = await runFx(service.getSnapshot());
      const afterSerialized = JSON.stringify(after);
      expect(afterSerialized).not.toContain("supersecret123");
      expect(afterSerialized).not.toContain("custom-hdr-secret");
    }, { stateDir, secrets: rejectingSecrets });
  });

  it("handles string-form legacy args, denied/stale vault reads, embedded templates, explicit rotations, and prototype keys", async () => {
    const stateDir = createTempDir();
    writeFileSync(
      join(stateDir, "mcp-servers.json"),
      JSON.stringify({
        version: 1,
        servers: [
          {
            id: "legacy-str-args",
            name: "Legacy Str Args",
            enabled: true,
            transport: {
              type: "stdio",
              command: "node",
              args: "--token=legacy-value '--secret=Bearer demo-token-private-tail'",
              env: { API_TOKEN: "demo-token", toString: "tostring-secret" },
              secretEnvKeys: ["API_TOKEN", "toString"],
            },
            disabledTools: [],
          },
          {
            id: "legacy-remote-rotate",
            name: "Legacy Remote Rotate",
            enabled: true,
            transport: {
              type: "remote",
              url: "http://127.0.0.1:9/mcp?api_key=old-key&constructor=<REDACTED>",
              transport: "streamable-http",
              headers: { constructor: "ctor-hdr-secret" },
              secretHeaderKeys: ["constructor"],
              requiresOAuth: false,
            },
            disabledTools: [],
          },
        ],
      }, null, 2),
    );
    const base = memorySecrets();
    await base.set("env:legacy-str-args:API_TOKEN", "stale-vault-token");
    await base.set("header:legacy-remote-rotate:constructor", "stale-vault-ctor");
    let blockVault = true;
    const gatedSecrets: SecretStore = {
      get: async (ref) => {
        if (blockVault && (ref.includes(":API_TOKEN") || ref.includes(":toString") || ref.includes(":constructor") || ref.includes(":api_key"))) {
          throw new Error("vault read denied");
        }
        return base.get(ref);
      },
      set: async (ref, value) => {
        if (blockVault) {
          throw new Error("vault write denied");
        }
        return base.set(ref, value);
      },
      delete: (ref) => base.delete(ref),
    };

    await runService(async ({ service, stdioCalls, remoteCalls }) => {
      await runFx(service.initialize());
      expect(stdioCalls[0]?.env).toMatchObject({ API_TOKEN: "demo-token", toString: "tostring-secret" });
      expect(stdioCalls[0]?.args).toEqual(["--token=legacy-value", "--secret=Bearer demo-token-private-tail"]);
      expect(remoteCalls[0]?.headers).toMatchObject({ constructor: "ctor-hdr-secret" });

      const snap = await runFx(service.getSnapshot());
      const strServer = snap.servers.find((entry) => entry.config.id === "legacy-str-args");
      if (strServer?.config.transport.type !== "stdio") throw new Error("expected stdio");
      expect(strServer.config.transport.args).toEqual(["--token=<REDACTED>", "--secret=<REDACTED>"]);
      expect(JSON.stringify(snap)).not.toContain("private-tail");
      expect(JSON.stringify(snap)).not.toContain("legacy-value");
      expect(JSON.stringify(snap)).not.toContain("tostring-secret");
      expect(JSON.stringify(snap)).not.toContain("ctor-hdr-secret");

      await runFx(
        service.updateServer("legacy-str-args", {
          name: strServer.config.name,
          description: "saved while vault down",
          transport: {
            type: "stdio",
            command: "node",
            args: strServer.config.transport.args,
            env: { API_TOKEN: KEEP_MCP_SECRET_SENTINEL, toString: KEEP_MCP_SECRET_SENTINEL },
            secretEnvKeys: ["API_TOKEN", "toString"],
          },
        }),
      );
      const rawAfterStrSave = await readFile(join(stateDir, "mcp-servers.json"), "utf8");
      expect(rawAfterStrSave).toContain("legacy-value");
      expect(rawAfterStrSave).toContain("private-tail");
      expect(rawAfterStrSave).toContain("tostring-secret");

      const remoteServer = snap.servers.find((entry) => entry.config.id === "legacy-remote-rotate");
      if (remoteServer?.config.transport.type !== "remote") throw new Error("expected remote");
      await runFx(
        service.updateServer("legacy-remote-rotate", {
          name: remoteServer.config.name,
          description: "kept ctor and checked constructor query",
          transport: {
            type: "remote",
            url: remoteServer.config.transport.url,
            headers: { constructor: KEEP_MCP_SECRET_SENTINEL },
            secretHeaderKeys: ["constructor"],
          },
        }),
      );
      const rawAfterRemoteMeta = await readFile(join(stateDir, "mcp-servers.json"), "utf8");
      expect(rawAfterRemoteMeta).toContain("ctor-hdr-secret");
      expect(rawAfterRemoteMeta).not.toContain("native code");

      blockVault = false;
      await runFx(
        service.updateServer("legacy-remote-rotate", {
          name: remoteServer.config.name,
          transport: {
            type: "remote",
            url: "http://127.0.0.1:9/mcp?api_key=${NEXT_TOKEN}",
            secretParams: { NEXT_TOKEN: "brand-new-rotated-secret" },
            secretParamKeys: ["NEXT_TOKEN"],
            headers: { constructor: "new-ctor-secret" },
            secretHeaderKeys: ["constructor"],
          },
        }),
      );
      expect(remoteCalls[remoteCalls.length - 1]?.url).toBe("http://127.0.0.1:9/mcp?api_key=brand-new-rotated-secret");

      await runFx(
        service.createServer({
          name: "Composite Template Arg",
          transport: {
            type: "stdio",
            command: "node",
            args: ["--token=known-value.${TENANT}.suffix"],
            env: { API_TOKEN: "known-value", TENANT: "acme" },
          },
        }),
      );
      expect(stdioCalls[stdioCalls.length - 1]?.args).toEqual(["--token=known-value.acme.suffix"]);

      await runFx(
        service.createServer({
          name: "Url Param Precedence",
          transport: {
            type: "remote",
            url: "http://127.0.0.1:9/mcp?api_key=url-cred",
            headers: {
              api_key: "hdr-cred",
              Authorization: "Bearer ${api_key}",
            },
          },
        }),
      );
      expect(remoteCalls[remoteCalls.length - 1]?.headers).toMatchObject({
        Authorization: "Bearer url-cred",
      });
    }, { stateDir, secrets: gatedSecrets });
  });

  it("constructs default SecretStore with a Windows DPAPI store path under stateDir", async () => {
    const stateDir = createTempDir();
    const snapshot = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const service = yield* makeMcpService({
            stateDir,
            platform: "win32",
          });
          yield* service.initialize();
          return yield* service.getSnapshot();
        }),
      ),
    );
    expect(snapshot.servers).toEqual([]);
  });

  it("expands tilde cwd and command paths against homeDir before launching stdio servers", async () => {
    const fakeHome = createTempDir();
    await runService(
      async ({ service, stdioCalls }) => {
        await runFx(
          service.createServer({
            name: "Home Cwd Server",
            transport: {
              type: "stdio",
              command: "~/bin/my-mcp",
              args: ["--flag"],
              cwd: "~/projects/demo",
            },
          }),
        );
        expect(stdioCalls[0]?.command).toBe(join(fakeHome, "bin", "my-mcp"));
        expect(stdioCalls[0]?.cwd).toBe(join(fakeHome, "projects", "demo"));

        await runFx(
          service.createServer({
            name: "Bare Tilde Server",
            transport: {
              type: "stdio",
              command: "node",
              args: ["server.mjs"],
              cwd: "~",
            },
          }),
        );
        expect(stdioCalls[1]?.command).toBe("node");
        expect(stdioCalls[1]?.cwd).toBe(fakeHome);

        await runFx(
          service.createServer({
            name: "Backslash Tilde Server",
            transport: {
              type: "stdio",
              command: "node",
              args: ["server.mjs"],
              cwd: "~\\projects\\win-demo",
            },
          }),
        );
        expect(stdioCalls[2]?.cwd).toBe(join(fakeHome, "projects\\win-demo"));
      },
      { homeDir: fakeHome },
    );
  });
});
