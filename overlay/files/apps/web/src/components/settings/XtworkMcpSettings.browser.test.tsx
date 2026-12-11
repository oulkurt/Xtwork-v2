import "~/index.css";
import {
  KEEP_MCP_SECRET_SENTINEL,
  type XtworkMcpCatalogSnapshot,
  type XtworkMcpOAuthState,
  type XtworkMcpServerSnapshot,
} from "@t3tools/shared/xtworkMcp";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import { toastManager } from "../ui/toast";
import { XtworkMcpSettings } from "./XtworkMcpSettings";

vi.mock("../../environments/primary/desktopAuth", () => ({
  readDesktopPrimaryBearerToken: async () => "test-mcp-bearer",
}));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function connectedStdioServer(): XtworkMcpServerSnapshot {
  return {
    config: {
      id: "fs-local",
      name: "filesystem",
      description: "本地文件系统访问",
      enabled: true,
      transport: {
        type: "stdio",
        command: "npx",
        args: ["-y", "@modelcontextprotocol/server-filesystem", "~/docs"],
        env: { LOG_LEVEL: "debug" },
        secretEnvKeys: ["API_TOKEN"],
      },
      startupTimeoutSec: 60,
      toolTimeoutSec: 120,
      disabledTools: [],
      installedAt: "2026-12-01T08:00:00.000Z",
      updatedAt: "2026-12-01T08:00:00.000Z",
    },
    connection: {
      status: "connected",
      connectedAt: "2026-12-10T08:00:00.000Z",
      negotiatedTransport: "stdio",
      protocolVersion: "2025-06-18",
      serverInfo: { name: "filesystem", version: "1.0.0" },
    },
    oauth: { status: "no_auth" },
    tools: [
      {
        name: "read_file",
        projectedName: "extmcp__fs-local__read_file",
        description: "读取文件内容",
        inputSchema: {
          type: "object",
          properties: { path: { type: "string" } },
          required: ["path"],
        },
        annotations: { readOnlyHint: true },
        enabled: true,
      },
      {
        name: "write_file",
        projectedName: "extmcp__fs-local__write_file",
        description: "写入文件内容",
        inputSchema: {
          type: "object",
          properties: { path: { type: "string" }, content: { type: "string" } },
        },
        annotations: { destructiveHint: true },
        enabled: true,
      },
    ],
    resources: [
      {
        uri: "file:///notes/readme.txt",
        name: "readme",
        title: "项目说明",
        mimeType: "text/plain",
        size: 128,
      },
      {
        uri: "file:///assets/logo.png",
        name: "logo",
        mimeType: "image/png",
        size: 4096,
      },
    ],
    resourceTemplates: [
      {
        uriTemplate: "file:///notes/{path}",
        name: "notes",
        description: "笔记文件模板",
      },
    ],
    supportsResourceSubscription: false,
  };
}

function remoteOAuthServer(): XtworkMcpServerSnapshot {
  return {
    config: {
      id: "craft-remote",
      name: "craft",
      description: "Craft 文档服务",
      enabled: true,
      transport: {
        type: "remote",
        url: "https://mcp.craft.do/links/abc/mcp",
        transport: "streamable-http",
        headers: {},
        secretHeaderKeys: [],
        requiresOAuth: true,
      },
      startupTimeoutSec: 30,
      toolTimeoutSec: 120,
      disabledTools: [],
      installedAt: "2026-12-02T08:00:00.000Z",
      updatedAt: "2026-12-02T08:00:00.000Z",
    },
    connection: {
      status: "needs_auth",
      message: "需要完成 OAuth 授权",
    },
    oauth: { status: "not_authorized", message: "尚未完成授权" },
    tools: [],
    resources: [],
    resourceTemplates: [],
    supportsResourceSubscription: false,
  };
}

function buildCatalog(
  servers: readonly XtworkMcpServerSnapshot[],
  overrides?: Partial<XtworkMcpCatalogSnapshot>,
): XtworkMcpCatalogSnapshot {
  const connectedCount = servers.filter((entry) => entry.connection.status === "connected").length;
  const activeToolCount = servers.reduce(
    (total, entry) =>
      total +
      (entry.config.enabled ? entry.tools.filter((tool) => tool.enabled !== false).length : 0),
    0,
  );
  return {
    servers,
    configPath: "/Users/test/.xtwork/mcp.json",
    activeToolCount,
    connectedCount,
    updatedAt: "2026-12-10T08:00:00.000Z",
    ...overrides,
  };
}

function createHoldOpenSseResponse(
  signal?: AbortSignal | null,
  onController?: (controller: ReadableStreamDefaultController<Uint8Array>) => void,
): Response {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      onController?.(controller);
      if (signal) {
        const handleAbort = () => {
          try {
            controller.close();
          } catch {
            return;
          }
        };
        if (signal.aborted) {
          handleAbort();
        } else {
          signal.addEventListener("abort", handleAbort, { once: true });
        }
      }
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "Content-Type": "text/event-stream" },
  });
}

function parseUrl(input: RequestInfo | URL): URL {
  const raw =
    typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
  return new URL(raw, "http://localhost");
}

function parseBody(init?: RequestInit): Record<string, unknown> {
  if (typeof init?.body !== "string") return {};
  try {
    const parsed: unknown = JSON.parse(init.body);
    return typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function serverUpdatedEvent(server: XtworkMcpServerSnapshot): string {
  return `data: ${JSON.stringify({ type: "server_updated", timestamp: "2026-12-10T10:00:01.000Z", serverId: server.config.id, snapshot: server })}\n\n`;
}

it("loads the catalog snapshot with stats, then applies a live SSE server update", async () => {
  const stdio = connectedStdioServer();
  let sseController: ReadableStreamDefaultController<Uint8Array> | null = null;
  const authHeaders: string[] = [];

  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = parseUrl(input);
      const auth = new Headers(init?.headers).get("Authorization");
      if (auth) authHeaders.push(auth);
      if (url.pathname === "/api/xtwork/mcp/events") {
        return createHoldOpenSseResponse(init?.signal, (controller) => {
          sseController = controller;
        });
      }
      if (url.pathname === "/api/xtwork/mcp" && (!init?.method || init.method === "GET")) {
        return Response.json(buildCatalog([stdio]));
      }
      return Response.json({ error: "not found" }, { status: 404 });
    }),
  );

  await using screen = await render(<XtworkMcpSettings />);

  await expect.element(screen.getByTestId("mcp-server-fs-local")).toBeVisible();
  await expect.element(screen.getByTestId("mcp-connected-count")).toMatchTextContent(/已连接 1/);
  await expect.element(screen.getByTestId("mcp-active-tools")).toMatchTextContent(/可用工具 2/);
  await expect.element(screen.getByTestId("mcp-config-path")).toMatchTextContent(/mcp\.json/);
  await expect.element(screen.getByTestId("mcp-status-fs-local")).toMatchTextContent(/已连接/);
  await expect.element(screen.getByTestId("mcp-tab-installed")).toMatchTextContent(/已安装/);
  expect(authHeaders).toContain("Bearer test-mcp-bearer");

  await vi.waitFor(() => {
    expect(sseController).not.toBeNull();
  });

  const erroredServer: XtworkMcpServerSnapshot = {
    ...stdio,
    connection: {
      status: "error",
      error: "进程异常退出 (code 1)",
      failedAt: "2026-12-10T10:00:00.000Z",
      stderrTail: "Error: ENOENT missing module",
    },
  };
  sseController!.enqueue(new TextEncoder().encode(serverUpdatedEvent(erroredServer)));

  await expect.element(screen.getByTestId("mcp-status-fs-local")).toMatchTextContent(/连接错误/);
  await expect.element(screen.getByTestId("mcp-error-fs-local")).toMatchTextContent(/进程异常退出/);
  await expect.element(screen.getByTestId("mcp-stderr-fs-local")).toMatchTextContent(/ENOENT/);
  await expect.element(screen.getByTestId("mcp-connected-count")).toMatchTextContent(/已连接 0/);
});

it("creates a stdio server and a remote SSE server through the add dialog", async () => {
  const created: Array<Record<string, unknown>> = [];
  let servers: XtworkMcpServerSnapshot[] = [];

  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = parseUrl(input);
      if (url.pathname === "/api/xtwork/mcp/events") {
        return createHoldOpenSseResponse(init?.signal);
      }
      if (url.pathname === "/api/xtwork/mcp" && (!init?.method || init.method === "GET")) {
        return Response.json(buildCatalog(servers));
      }
      if (url.pathname === "/api/xtwork/mcp/servers" && init?.method === "POST") {
        const body = parseBody(init);
        created.push(body);
        const transport = (body.transport ?? {}) as Record<string, unknown>;
        const name = typeof body.name === "string" ? body.name : "server";
        const id = name.toLowerCase().replace(/[^a-z0-9-]/g, "-");
        const isStdio = transport.type === "stdio";
        const server: XtworkMcpServerSnapshot = {
          config: {
            id,
            name,
            enabled: body.enabled !== false,
            transport: isStdio
              ? {
                  type: "stdio",
                  command: String(transport.command ?? ""),
                  args: Array.isArray(transport.args) ? (transport.args as string[]) : [],
                  env: (transport.env ?? {}) as Record<string, string>,
                  secretEnvKeys: [],
                }
              : {
                  type: "remote",
                  url: String(transport.url ?? ""),
                  transport: transport.transport === "sse" ? "sse" : "streamable-http",
                  headers: (transport.headers ?? {}) as Record<string, string>,
                  secretHeaderKeys: [],
                  requiresOAuth: transport.requiresOAuth === true,
                },
            startupTimeoutSec: typeof body.startupTimeoutSec === "number" ? body.startupTimeoutSec : 60,
            toolTimeoutSec: typeof body.toolTimeoutSec === "number" ? body.toolTimeoutSec : 120,
            disabledTools: [],
            installedAt: "2026-12-10T10:00:00.000Z",
            updatedAt: "2026-12-10T10:00:00.000Z",
            ...(typeof body.description === "string" ? { description: body.description } : {}),
          },
          connection: { status: "disconnected" },
          oauth: { status: "no_auth" },
          tools: [],
          resources: [],
          resourceTemplates: [],
          supportsResourceSubscription: false,
        };
        servers = [...servers, server];
        return Response.json({ server, snapshot: buildCatalog(servers) }, { status: 201 });
      }
      return Response.json({ error: "not found" }, { status: 404 });
    }),
  );

  await using screen = await render(<XtworkMcpSettings />);

  await expect.element(screen.getByTestId("mcp-empty-state")).toBeVisible();
  await screen.getByTestId("mcp-empty-add").click();

  await expect.element(page.getByTestId("mcp-server-dialog")).toBeVisible();
  await page.getByTestId("mcp-form-name").fill("filesystem");
  await page.getByTestId("mcp-form-command").fill("npx");
  await page.getByTestId("mcp-form-args").fill("-y @modelcontextprotocol/server-filesystem ~/docs");
  await page.getByTestId("mcp-form-env").fill("API_KEY=sk-test\nLOG_LEVEL=debug");
  await page.getByTestId("mcp-form-save").click();

  await vi.waitFor(() => {
    expect(created.length).toBe(1);
  });
  const stdioBody = created[0] as { transport?: { type?: string; command?: string; args?: string[]; env?: Record<string, string> } };
  expect(stdioBody.transport?.type).toBe("stdio");
  expect(stdioBody.transport?.command).toBe("npx");
  expect(stdioBody.transport?.args).toEqual(["-y", "@modelcontextprotocol/server-filesystem", "~/docs"]);
  expect(stdioBody.transport?.env).toEqual({ API_KEY: "sk-test", LOG_LEVEL: "debug" });
  await expect.element(screen.getByTestId("mcp-server-filesystem")).toBeVisible();

  await screen.getByTestId("mcp-add-server").click();
  await expect.element(page.getByTestId("mcp-server-dialog")).toBeVisible();
  await page.getByTestId("mcp-form-name").fill("craft-sse");
  await page.getByTestId("mcp-form-transport").click();
  await page.getByRole("option", { name: "远程服务 (HTTP / SSE)" }).click();
  await page.getByTestId("mcp-form-url").fill("https://mcp.example.com/sse");
  await page.getByTestId("mcp-form-remote-transport").click();
  await page.getByRole("option", { name: "SSE" }).click();
  await page.getByTestId("mcp-form-headers").fill("Authorization: Bearer tok123\nX-Team: research");
  await page.getByTestId("mcp-form-save").click();

  await vi.waitFor(() => {
    expect(created.length).toBe(2);
  });
  const remoteBody = created[1] as {
    transport?: {
      type?: string;
      url?: string;
      transport?: string;
      headers?: Record<string, string>;
      requiresOAuth?: boolean;
    };
  };
  expect(remoteBody.transport?.type).toBe("remote");
  expect(remoteBody.transport?.url).toBe("https://mcp.example.com/sse");
  expect(remoteBody.transport?.transport).toBe("sse");
  expect(remoteBody.transport?.headers).toEqual({ Authorization: "Bearer tok123", "X-Team": "research" });
  await expect.element(screen.getByTestId("mcp-server-craft-sse")).toBeVisible();
});

it("edits a server preserving stored secrets via the keep sentinel", async () => {
  const stdio = connectedStdioServer();
  const remote: XtworkMcpServerSnapshot = {
    ...remoteOAuthServer(),
    oauth: { status: "authorized", expiresAt: 1799000000000, scope: "read write" },
    connection: {
      status: "connected",
      connectedAt: "2026-12-10T08:00:00.000Z",
      negotiatedTransport: "streamable-http",
    },
    config: {
      ...remoteOAuthServer().config,
      transport: {
        type: "remote",
        url: "https://mcp.craft.do/links/abc/mcp",
        transport: "streamable-http",
        headers: { "X-Team": "research" },
        secretHeaderKeys: ["Authorization"],
        requiresOAuth: true,
      },
    },
  };
  const updates: Array<{ id: string; body: Record<string, unknown> }> = [];

  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = parseUrl(input);
      if (url.pathname === "/api/xtwork/mcp/events") {
        return createHoldOpenSseResponse(init?.signal);
      }
      if (url.pathname === "/api/xtwork/mcp" && (!init?.method || init.method === "GET")) {
        return Response.json(buildCatalog([stdio, remote]));
      }
      if (url.pathname.startsWith("/api/xtwork/mcp/servers/") && init?.method === "PUT") {
        const id = decodeURIComponent(url.pathname.slice("/api/xtwork/mcp/servers/".length));
        const body = parseBody(init);
        updates.push({ id, body });
        const base = [stdio, remote].find((entry) => entry.config.id === id) ?? stdio;
        return Response.json({ server: base, snapshot: buildCatalog([stdio, remote]) });
      }
      return Response.json({ error: "not found" }, { status: 404 });
    }),
  );

  await using screen = await render(<XtworkMcpSettings />);

  await expect.element(screen.getByTestId("mcp-server-fs-local")).toBeVisible();
  await screen.getByTestId("mcp-edit-fs-local").click();

  await expect.element(page.getByTestId("mcp-server-dialog")).toBeVisible();
  await expect.element(page.getByTestId("mcp-env-secret-pill-API_TOKEN")).toBeVisible();
  await expect.element(page.getByTestId("mcp-form-command")).toHaveValue("npx");
  await page.getByTestId("mcp-form-description").fill("更新后的描述");
  await page.getByTestId("mcp-form-save").click();

  await vi.waitFor(() => {
    expect(updates.length).toBe(1);
  });
  expect(updates[0]?.id).toBe("fs-local");
  const stdioTransport = updates[0]?.body.transport as { env?: Record<string, string> } | undefined;
  expect(stdioTransport?.env?.API_TOKEN).toBe(KEEP_MCP_SECRET_SENTINEL);
  expect(stdioTransport?.env?.LOG_LEVEL).toBe("debug");

  await screen.getByTestId("mcp-edit-craft-remote").click();
  await expect.element(page.getByTestId("mcp-server-dialog")).toBeVisible();
  await expect.element(page.getByTestId("mcp-header-secret-pill-Authorization")).toBeVisible();
  await page.getByTestId("mcp-header-secret-remove-Authorization").click();
  await expect.element(page.getByTestId("mcp-header-secret-value-Authorization")).not.toBeInTheDocument();
  await page.getByTestId("mcp-form-save").click();

  await vi.waitFor(() => {
    expect(updates.length).toBe(2);
  });
  const remoteTransport = updates[1]?.body.transport as { headers?: Record<string, string> } | undefined;
  expect(remoteTransport?.headers?.Authorization).toBeUndefined();
  expect(remoteTransport?.headers?.["X-Team"]).toBe("research");
});

it("imports servers from pasted JSON and from detected local configs", async () => {
  let servers: XtworkMcpServerSnapshot[] = [];
  const importBodies: Array<Record<string, unknown>> = [];
  const detectedFixture = [
    {
      source: "alma",
      sourcePath: "~/.config/alma/mcp.json",
      name: "magpie",
      input: {
        name: "magpie",
        transport: { type: "remote", url: "http://127.0.0.1:3425/mcp/magpie/hub/alma" },
      },
      alreadyConfigured: false,
    },
    {
      source: "claude-code",
      sourcePath: "~/.claude.json",
      name: "github",
      input: {
        name: "github",
        transport: {
          type: "stdio",
          command: "npx",
          args: ["-y", "@github/mcp"],
          env: { GITHUB_TOKEN: "" },
        },
      },
      alreadyConfigured: true,
    },
    {
      source: "cursor",
      sourcePath: "~/.cursor/mcp.json",
      name: "linear",
      input: {
        name: "linear",
        transport: { type: "remote", url: "https://mcp.linear.app/sse", transport: "sse" },
      },
      alreadyConfigured: false,
      hasRedactedSecrets: true,
    },
  ];

  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = parseUrl(input);
      if (url.pathname === "/api/xtwork/mcp/events") {
        return createHoldOpenSseResponse(init?.signal);
      }
      if (url.pathname === "/api/xtwork/mcp" && (!init?.method || init.method === "GET")) {
        return Response.json(buildCatalog(servers));
      }
      if (url.pathname === "/api/xtwork/mcp/servers/import" && init?.method === "POST") {
        const body = parseBody(init);
        importBodies.push(body);
        const pasted = Array.isArray(body.servers) ? (body.servers as Array<Record<string, unknown>>) : [];
        const selections = Array.isArray(body.localSelections)
          ? (body.localSelections as Array<Record<string, unknown>>)
          : [];
        const list: Array<Record<string, unknown>> =
          pasted.length > 0
            ? pasted
            : selections
                .map((selection) => {
                  const match = detectedFixture.find(
                    (entry) => entry.source === selection.source && entry.name === selection.name,
                  );
                  return match?.input as Record<string, unknown> | undefined;
                })
                .filter((entry): entry is Record<string, unknown> => entry !== undefined);
        const imported = list.map((entry) => {
          const transport = (entry.transport ?? {}) as Record<string, unknown>;
          const isStdio = transport.type === "stdio";
          const name = String(entry.name ?? "server");
          const id = name.toLowerCase().replace(/[^a-z0-9-]/g, "-");
          return {
            config: {
              id,
              name,
              enabled: true,
              transport: isStdio
                ? {
                    type: "stdio" as const,
                    command: String(transport.command ?? ""),
                    args: [],
                    env: {},
                    secretEnvKeys: [],
                  }
                : {
                    type: "remote" as const,
                    url: String(transport.url ?? ""),
                    transport: "streamable-http" as const,
                    headers: {},
                    secretHeaderKeys: [],
                    requiresOAuth: false,
                  },
              startupTimeoutSec: 60,
              toolTimeoutSec: 120,
              disabledTools: [],
              installedAt: "2026-12-10T10:00:00.000Z",
              updatedAt: "2026-12-10T10:00:00.000Z",
            },
            connection: { status: "disconnected" as const },
            oauth: { status: "no_auth" as const },
            tools: [],
            resources: [],
            resourceTemplates: [],
            supportsResourceSubscription: false,
          } satisfies XtworkMcpServerSnapshot;
        });
        servers = [...servers, ...imported];
        return Response.json({
          importedIds: imported.map((entry) => entry.config.id),
          skippedIds: [],
          errors: [],
          snapshot: buildCatalog(servers),
        });
      }
      if (url.pathname === "/api/xtwork/mcp/local-configs") {
        return Response.json({ detected: detectedFixture });
      }
      return Response.json({ error: "not found" }, { status: 404 });
    }),
  );

  await using screen = await render(<XtworkMcpSettings />);
  await expect.element(screen.getByTestId("mcp-empty-state")).toBeVisible();

  await screen.getByTestId("mcp-open-import").click();
  await expect.element(screen.getByTestId("mcp-import-dialog")).toBeVisible();

  await page.getByTestId("mcp-import-json-input").fill(
    '{"mcpServers":{"context7":{"url":"https://mcp.context7.com/mcp"},"exa":{"command":"npx","args":["-y","exa-mcp-server"],"env":{"EXA_KEY":"k1"}}}}',
  );
  await expect.element(page.getByTestId("mcp-import-preview")).toMatchTextContent(/将导入 2 台服务器/);
  await page.getByTestId("mcp-import-json-submit").click();

  await vi.waitFor(() => {
    expect(importBodies.length).toBe(1);
  });
  expect(Array.isArray(importBodies[0]?.servers)).toBe(true);
  expect((importBodies[0]?.servers as Array<{ name?: string }>).map((entry) => entry.name)).toEqual([
    "context7",
    "exa",
  ]);
  expect(importBodies[0]?.overwrite).toBeUndefined();
  expect(importBodies[0]?.localSelections).toBeUndefined();
  await expect.element(page.getByTestId("mcp-import-summary")).toMatchTextContent(/成功导入 2 台服务器/);
  await expect.element(screen.getByTestId("mcp-server-context7")).toBeVisible();

  await page.getByTestId("mcp-import-mode-local").click();
  await vi.waitFor(() => {
    expect(page.getByTestId("mcp-import-local-alma-magpie").element()).toBeTruthy();
  });
  await expect.element(page.getByTestId("mcp-import-local-alma-magpie")).toBeVisible();
  await expect.element(page.getByTestId("mcp-import-local-claude-code-github")).toMatchTextContent(/已存在/);
  await expect.element(page.getByTestId("mcp-import-local-cursor-linear")).toBeVisible();
  await expect.element(page.getByTestId("mcp-import-local-secrets-hint")).toBeVisible();
  await expect.element(page.getByTestId("mcp-import-local-secrets-claude-code-github")).toBeVisible();
  await expect.element(page.getByTestId("mcp-import-local-secrets-cursor-linear")).toBeVisible();
  await expect.element(page.getByTestId("mcp-import-local-secrets-alma-magpie")).not.toBeInTheDocument();

  await page.getByTestId("mcp-import-local-cursor-linear").click();
  await page.getByTestId("mcp-import-local-submit").click();

  await vi.waitFor(() => {
    expect(importBodies.length).toBe(2);
  });
  expect(importBodies[1]?.servers).toBeUndefined();
  expect(importBodies[1]?.localSelections).toEqual([{ source: "alma", name: "magpie" }]);
  expect(importBodies[1]?.overwrite).toBe(true);
  expect(JSON.stringify(importBodies[1])).not.toContain("GITHUB_TOKEN");
  expect(JSON.stringify(importBodies[1])).not.toContain("mcp.linear.app");
  await expect.element(screen.getByTestId("mcp-server-magpie")).toBeVisible();
});

it("toggles server and tool switches with optimistic rollback and triggers reconnect", async () => {
  const stdio = connectedStdioServer();
  const puts: Array<{ id: string; body: Record<string, unknown> }> = [];
  const patches: Array<{ id: string; body: Record<string, unknown> }> = [];
  const reconnects: string[] = [];
  const refreshes: number[] = [];

  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = parseUrl(input);
      if (url.pathname === "/api/xtwork/mcp/events") {
        return createHoldOpenSseResponse(init?.signal);
      }
      if (url.pathname === "/api/xtwork/mcp" && (!init?.method || init.method === "GET")) {
        return Response.json(buildCatalog([stdio]));
      }
      if (url.pathname === "/api/xtwork/mcp/refresh" && init?.method === "POST") {
        refreshes.push(1);
        return Response.json(buildCatalog([stdio]));
      }
      if (url.pathname.endsWith("/reconnect") && init?.method === "POST") {
        reconnects.push(url.pathname);
        return Response.json({ server: stdio, snapshot: buildCatalog([stdio]) });
      }
      if (url.pathname.endsWith("/tools") && init?.method === "PATCH") {
        const id = decodeURIComponent(
          url.pathname.slice("/api/xtwork/mcp/servers/".length, -"/tools".length),
        );
        const body = parseBody(init);
        patches.push({ id, body });
        const enabled = body.enabled === true;
        const toolName = String(body.toolName ?? "");
        const updated: XtworkMcpServerSnapshot = {
          ...stdio,
          tools: stdio.tools.map((tool) => (tool.name === toolName ? { ...tool, enabled } : tool)),
        };
        return Response.json({ server: updated, snapshot: buildCatalog([updated]) });
      }
      if (url.pathname.startsWith("/api/xtwork/mcp/servers/") && init?.method === "PUT") {
        const id = decodeURIComponent(url.pathname.slice("/api/xtwork/mcp/servers/".length));
        const body = parseBody(init);
        puts.push({ id, body });
        const updated: XtworkMcpServerSnapshot = {
          ...stdio,
          config: { ...stdio.config, enabled: body.enabled !== false },
          connection:
            body.enabled === false
              ? { status: "disabled" }
              : stdio.connection,
        };
        return Response.json({ server: updated, snapshot: buildCatalog([updated]) });
      }
      return Response.json({ error: "not found" }, { status: 404 });
    }),
  );

  await using screen = await render(<XtworkMcpSettings />);

  await expect.element(screen.getByTestId("mcp-server-fs-local")).toBeVisible();

  await screen.getByRole("switch", { name: "启用服务器 filesystem" }).click();
  await vi.waitFor(() => {
    expect(puts.length).toBe(1);
  });
  expect(puts[0]?.body.enabled).toBe(false);
  expect(puts[0]?.body.name).toBe("filesystem");
  expect(puts[0]?.body.transport).toBeUndefined();
  await expect.element(screen.getByTestId("mcp-status-fs-local")).toMatchTextContent(/已停用/);

  await screen.getByRole("switch", { name: "启用服务器 filesystem" }).click();
  await vi.waitFor(() => {
    expect(puts.length).toBe(2);
  });

  await screen.getByTestId("mcp-tools-toggle-fs-local").click();
  await expect.element(screen.getByTestId("mcp-tool-fs-local-read_file")).toBeVisible();
  await expect.element(screen.getByTestId("mcp-tools-panel-fs-local")).toMatchTextContent(/extmcp__fs-local__read_file/);
  await expect.element(screen.getByTestId("mcp-tool-fs-local-read_file")).toMatchTextContent(/只读/);
  await expect.element(screen.getByTestId("mcp-tool-fs-local-write_file")).toMatchTextContent(/破坏性/);

  await screen.getByTestId("mcp-tool-schema-toggle-fs-local-read_file").click();
  await expect.element(screen.getByTestId("mcp-tool-schema-fs-local-read_file")).toMatchTextContent(/"path"/);

  await screen.getByRole("switch", { name: "启用工具 write_file" }).click();
  await vi.waitFor(() => {
    expect(patches.length).toBe(1);
  });
  expect(patches[0]).toEqual({ id: "fs-local", body: { toolName: "write_file", enabled: false } });

  await screen.getByTestId("mcp-reconnect-fs-local").click();
  await vi.waitFor(() => {
    expect(reconnects.length).toBe(1);
  });

  await screen.getByTestId("mcp-refresh-all").click();
  await vi.waitFor(() => {
    expect(refreshes.length).toBe(1);
  });
});

it("runs the oauth authorize and revoke flow with confirmation", async () => {
  const remote = remoteOAuthServer();
  const windowOpen = vi.fn();
  vi.stubGlobal("open", windowOpen);
  const oauthStarts: string[] = [];
  const oauthDeletes: string[] = [];

  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = parseUrl(input);
      if (url.pathname === "/api/xtwork/mcp/events") {
        return createHoldOpenSseResponse(init?.signal);
      }
      if (url.pathname === "/api/xtwork/mcp" && (!init?.method || init.method === "GET")) {
        return Response.json(buildCatalog([remote]));
      }
      if (url.pathname.endsWith("/oauth/start") && init?.method === "POST") {
        oauthStarts.push(url.pathname);
        const authorizing: XtworkMcpOAuthState = {
          status: "authorizing",
          authUrl: "https://auth.example.com/authorize?client=mcp",
          startedAt: "2026-12-10T10:00:00.000Z",
        };
        return Response.json({
          status: "redirect",
          authUrl: "https://auth.example.com/authorize?client=mcp",
          oauth: authorizing,
        });
      }
      if (url.pathname.endsWith("/oauth") && init?.method === "DELETE") {
        oauthDeletes.push(url.pathname);
        return Response.json({
          revoked: true,
          oauth: { status: "no_auth" },
          snapshot: buildCatalog([
            {
              ...remote,
              oauth: { status: "no_auth" },
              connection: { status: "disconnected" },
            },
          ]),
        });
      }
      return Response.json({ error: "not found" }, { status: 404 });
    }),
  );

  await using screen = await render(<XtworkMcpSettings />);

  await expect.element(screen.getByTestId("mcp-server-craft-remote")).toBeVisible();
  await expect.element(screen.getByTestId("mcp-status-craft-remote")).toMatchTextContent(/需要授权/);
  await expect.element(screen.getByTestId("mcp-oauth-craft-remote")).toBeVisible();
  await expect.element(screen.getByTestId("mcp-oauth-status-craft-remote")).toMatchTextContent(/尚未授权/);

  await screen.getByTestId("mcp-oauth-authorize-craft-remote").click();
  await vi.waitFor(() => {
    expect(oauthStarts.length).toBe(1);
    expect(windowOpen).toHaveBeenCalledWith("https://auth.example.com/authorize?client=mcp", "_blank", "noopener,noreferrer");
  });
  await expect.element(screen.getByTestId("mcp-oauth-status-craft-remote")).toMatchTextContent(/授权中/);
  await expect.element(screen.getByTestId("mcp-oauth-cancel-craft-remote")).toBeVisible();
});

it("blocks a javascript: oauth authUrl and never opens it externally", async () => {
  const remote = remoteOAuthServer();
  const windowOpen = vi.fn();
  vi.stubGlobal("open", windowOpen);
  const openExternal = vi.fn(async () => true);
  vi.stubGlobal("desktopBridge", { openExternal });
  const toastAdd = vi.spyOn(toastManager, "add");

  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = parseUrl(input);
      if (url.pathname === "/api/xtwork/mcp/events") {
        return createHoldOpenSseResponse(init?.signal);
      }
      if (url.pathname === "/api/xtwork/mcp" && (!init?.method || init.method === "GET")) {
        return Response.json(buildCatalog([remote]));
      }
      if (url.pathname.endsWith("/oauth/start") && init?.method === "POST") {
        const authorizing: XtworkMcpOAuthState = {
          status: "authorizing",
          authUrl: "javascript:alert(1)",
          startedAt: "2026-12-10T10:00:00.000Z",
        };
        return Response.json({
          status: "redirect",
          authUrl: "javascript:alert(1)",
          oauth: authorizing,
        });
      }
      return Response.json({ error: "not found" }, { status: 404 });
    }),
  );

  await using screen = await render(<XtworkMcpSettings />);

  await expect.element(screen.getByTestId("mcp-server-craft-remote")).toBeVisible();
  await screen.getByTestId("mcp-oauth-authorize-craft-remote").click();

  await vi.waitFor(() => {
    expect(
      toastAdd.mock.calls.some(
        (call) =>
          typeof call[0]?.title === "string" && call[0].title.includes("授权链接协议不受支持，已阻止打开"),
      ),
    ).toBe(true);
  });
  expect(windowOpen).not.toHaveBeenCalled();
  expect(openExternal).not.toHaveBeenCalled();
  expect(
    toastAdd.mock.calls.some((call) => typeof call[0]?.title === "string" && call[0].title.includes("已打开授权页面")),
  ).toBe(false);
});

it("reports a failure toast when the desktop bridge cannot open the oauth page", async () => {
  const remote = remoteOAuthServer();
  const windowOpen = vi.fn();
  vi.stubGlobal("open", windowOpen);
  const openExternal = vi.fn(async () => false);
  vi.stubGlobal("desktopBridge", { openExternal });
  const toastAdd = vi.spyOn(toastManager, "add");

  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = parseUrl(input);
      if (url.pathname === "/api/xtwork/mcp/events") {
        return createHoldOpenSseResponse(init?.signal);
      }
      if (url.pathname === "/api/xtwork/mcp" && (!init?.method || init.method === "GET")) {
        return Response.json(buildCatalog([remote]));
      }
      if (url.pathname.endsWith("/oauth/start") && init?.method === "POST") {
        const authorizing: XtworkMcpOAuthState = {
          status: "authorizing",
          authUrl: "https://auth.example.com/authorize?client=mcp",
          startedAt: "2026-12-10T10:00:00.000Z",
        };
        return Response.json({
          status: "redirect",
          authUrl: "https://auth.example.com/authorize?client=mcp",
          oauth: authorizing,
        });
      }
      return Response.json({ error: "not found" }, { status: 404 });
    }),
  );

  await using screen = await render(<XtworkMcpSettings />);

  await expect.element(screen.getByTestId("mcp-server-craft-remote")).toBeVisible();
  await screen.getByTestId("mcp-oauth-authorize-craft-remote").click();

  await vi.waitFor(() => {
    expect(openExternal).toHaveBeenCalledWith("https://auth.example.com/authorize?client=mcp");
    expect(
      toastAdd.mock.calls.some((call) => typeof call[0]?.title === "string" && call[0].title.includes("无法打开外部链接")),
    ).toBe(true);
  });
  expect(windowOpen).not.toHaveBeenCalled();
  expect(
    toastAdd.mock.calls.some((call) => typeof call[0]?.title === "string" && call[0].title.includes("已打开授权页面")),
  ).toBe(false);
});

it("reports a failure toast when the browser popup fallback is blocked", async () => {
  const remote = remoteOAuthServer();
  const windowOpen = vi.fn(() => null);
  vi.stubGlobal("open", windowOpen);
  const toastAdd = vi.spyOn(toastManager, "add");

  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = parseUrl(input);
      if (url.pathname === "/api/xtwork/mcp/events") {
        return createHoldOpenSseResponse(init?.signal);
      }
      if (url.pathname === "/api/xtwork/mcp" && (!init?.method || init.method === "GET")) {
        return Response.json(buildCatalog([remote]));
      }
      if (url.pathname.endsWith("/oauth/start") && init?.method === "POST") {
        const authorizing: XtworkMcpOAuthState = {
          status: "authorizing",
          authUrl: "https://auth.example.com/authorize?client=mcp",
          startedAt: "2026-12-10T10:00:00.000Z",
        };
        return Response.json({
          status: "redirect",
          authUrl: "https://auth.example.com/authorize?client=mcp",
          oauth: authorizing,
        });
      }
      return Response.json({ error: "not found" }, { status: 404 });
    }),
  );

  await using screen = await render(<XtworkMcpSettings />);

  await expect.element(screen.getByTestId("mcp-server-craft-remote")).toBeVisible();
  await screen.getByTestId("mcp-oauth-authorize-craft-remote").click();

  await vi.waitFor(() => {
    expect(windowOpen).toHaveBeenCalledWith(
      "https://auth.example.com/authorize?client=mcp",
      "_blank",
      "noopener,noreferrer",
    );
    expect(
      toastAdd.mock.calls.some((call) => typeof call[0]?.title === "string" && call[0].title.includes("无法打开外部链接")),
    ).toBe(true);
  });
  expect(
    toastAdd.mock.calls.some((call) => typeof call[0]?.title === "string" && call[0].title.includes("已打开授权页面")),
  ).toBe(false);
});

it("opens a loopback http oauth authUrl because it is an allowed local address", async () => {
  const remote = remoteOAuthServer();
  const windowOpen = vi.fn(() => ({}));
  vi.stubGlobal("open", windowOpen);
  const toastAdd = vi.spyOn(toastManager, "add");
  const loopbackUrl = "http://127.0.0.1:8931/authorize?client=mcp";

  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = parseUrl(input);
      if (url.pathname === "/api/xtwork/mcp/events") {
        return createHoldOpenSseResponse(init?.signal);
      }
      if (url.pathname === "/api/xtwork/mcp" && (!init?.method || init.method === "GET")) {
        return Response.json(buildCatalog([remote]));
      }
      if (url.pathname.endsWith("/oauth/start") && init?.method === "POST") {
        const authorizing: XtworkMcpOAuthState = {
          status: "authorizing",
          authUrl: loopbackUrl,
          startedAt: "2026-12-10T10:00:00.000Z",
        };
        return Response.json({
          status: "redirect",
          authUrl: loopbackUrl,
          oauth: authorizing,
        });
      }
      return Response.json({ error: "not found" }, { status: 404 });
    }),
  );

  await using screen = await render(<XtworkMcpSettings />);

  await expect.element(screen.getByTestId("mcp-server-craft-remote")).toBeVisible();
  await screen.getByTestId("mcp-oauth-authorize-craft-remote").click();

  await vi.waitFor(() => {
    expect(windowOpen).toHaveBeenCalledWith(loopbackUrl, "_blank", "noopener,noreferrer");
    expect(
      toastAdd.mock.calls.some((call) => typeof call[0]?.title === "string" && call[0].title.includes("已打开授权页面")),
    ).toBe(true);
  });
  expect(
    toastAdd.mock.calls.some((call) => typeof call[0]?.title === "string" && call[0].title.includes("授权链接协议不受支持")),
  ).toBe(false);
});

it("revokes an authorized server's oauth after inline confirmation", async () => {
  const authorizedServer: XtworkMcpServerSnapshot = {
    ...remoteOAuthServer(),
    oauth: { status: "authorized", expiresAt: 1799000000000, scope: "read write" },
    connection: {
      status: "connected",
      connectedAt: "2026-12-10T08:00:00.000Z",
      negotiatedTransport: "streamable-http",
    },
  };
  const oauthDeletes: string[] = [];

  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = parseUrl(input);
      if (url.pathname === "/api/xtwork/mcp/events") {
        return createHoldOpenSseResponse(init?.signal);
      }
      if (url.pathname === "/api/xtwork/mcp" && (!init?.method || init.method === "GET")) {
        return Response.json(buildCatalog([authorizedServer]));
      }
      if (url.pathname.endsWith("/oauth") && init?.method === "DELETE") {
        oauthDeletes.push(url.pathname);
        return Response.json({
          revoked: true,
          oauth: { status: "no_auth" },
          snapshot: buildCatalog([
            {
              ...authorizedServer,
              oauth: { status: "no_auth" },
              connection: { status: "disconnected" },
            },
          ]),
        });
      }
      return Response.json({ error: "not found" }, { status: 404 });
    }),
  );

  await using screen = await render(<XtworkMcpSettings />);

  await expect.element(screen.getByTestId("mcp-server-craft-remote")).toBeVisible();
  await expect.element(screen.getByTestId("mcp-oauth-status-craft-remote")).toMatchTextContent(/已授权/);
  await expect.element(screen.getByTestId("mcp-oauth-craft-remote")).toMatchTextContent(/read write/);

  await screen.getByTestId("mcp-oauth-revoke-craft-remote").click();
  await expect.element(screen.getByTestId("mcp-oauth-confirm-revoke-craft-remote")).toBeVisible();
  expect(oauthDeletes.length).toBe(0);

  await screen.getByRole("button", { name: "取消" }).click();
  await expect.element(screen.getByTestId("mcp-oauth-revoke-craft-remote")).toBeVisible();
  expect(oauthDeletes.length).toBe(0);

  await screen.getByTestId("mcp-oauth-revoke-craft-remote").click();
  await screen.getByTestId("mcp-oauth-confirm-revoke-craft-remote").click();
  await vi.waitFor(() => {
    expect(oauthDeletes.length).toBe(1);
  });
  await expect.element(screen.getByTestId("mcp-oauth-status-craft-remote")).toMatchTextContent(/未授权/);
  await expect.element(screen.getByTestId("mcp-oauth-authorize-craft-remote")).toBeVisible();
});

it("previews text and binary mcp resources", async () => {
  const stdio = connectedStdioServer();
  const reads: Array<{ id: string; uri: string }> = [];

  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = parseUrl(input);
      if (url.pathname === "/api/xtwork/mcp/events") {
        return createHoldOpenSseResponse(init?.signal);
      }
      if (url.pathname === "/api/xtwork/mcp" && (!init?.method || init.method === "GET")) {
        return Response.json(buildCatalog([stdio]));
      }
      if (url.pathname.endsWith("/resources/read") && init?.method === "POST") {
        const id = decodeURIComponent(
          url.pathname.slice("/api/xtwork/mcp/servers/".length, -"/resources/read".length),
        );
        const body = parseBody(init);
        const uri = String(body.uri ?? "");
        reads.push({ id, uri });
        if (uri === "file:///notes/readme.txt") {
          return Response.json({
            uri,
            mimeType: "text/plain",
            kind: "text",
            text: "# 项目说明\n这是 readme 内容。",
          });
        }
        return Response.json({
          uri,
          mimeType: "image/png",
          kind: "blob",
          byteLength: 4096,
        });
      }
      return Response.json({ error: "not found" }, { status: 404 });
    }),
  );

  await using screen = await render(<XtworkMcpSettings />);

  await expect.element(screen.getByTestId("mcp-server-fs-local")).toBeVisible();
  await screen.getByTestId("mcp-resources-toggle-fs-local").click();

  await expect.element(screen.getByTestId("mcp-resource-fs-local-file:///notes/readme.txt")).toBeVisible();
  await expect.element(screen.getByTestId("mcp-resources-panel-fs-local")).toMatchTextContent(/资源模板/);
  expect(reads.length).toBe(0);

  await screen.getByTestId("mcp-resource-read-fs-local-file:///notes/readme.txt").click();
  await vi.waitFor(() => {
    expect(reads.length).toBe(1);
  });
  expect(reads[0]).toEqual({ id: "fs-local", uri: "file:///notes/readme.txt" });
  await expect
    .element(screen.getByTestId("mcp-resource-preview-fs-local-file:///notes/readme.txt"))
    .toMatchTextContent(/这是 readme 内容。/);

  await screen.getByTestId("mcp-resource-read-fs-local-file:///assets/logo.png").click();
  await vi.waitFor(() => {
    expect(reads.length).toBe(2);
  });
  await expect
    .element(screen.getByTestId("mcp-resource-preview-fs-local-file:///assets/logo.png"))
    .toMatchTextContent(/二进制资源/);
  await expect
    .element(screen.getByTestId("mcp-resource-preview-fs-local-file:///assets/logo.png"))
    .toMatchTextContent(/4\.0 KB/);
});

it("searches, filters categories and installs a marketplace server with required params", async () => {
  const marketplaceSnapshot = {
    servers: [
      {
        id: "registry:exa",
        name: "exa",
        description: "Exa 搜索服务，实时网页检索",
        author: "exa-labs",
        category: "search",
        verified: true,
        featured: true,
        docsUrl: "https://docs.exa.ai/mcp",
        installMethods: [
          {
            id: "stdio-default",
            label: "本地运行 (npx)",
            transport: "stdio" as const,
            command: "npx",
            args: ["-y", "exa-mcp-server"],
            envTemplate: { EXA_API_KEY: "${EXA_API_KEY}" },
            prerequisites: ["需要 Node.js 18+", "需要 Exa API Key"],
            params: [
              {
                key: "EXA_API_KEY",
                label: "Exa API Key",
                description: "在 dashboard.exa.ai 获取",
                required: true,
                secret: true,
                target: "env" as const,
              },
              {
                key: "EXA_REGION",
                label: "区域",
                required: false,
                defaultValue: "us",
                target: "env" as const,
              },
            ],
          },
          {
            id: "remote-default",
            label: "远程托管",
            transport: "remote" as const,
            url: "https://mcp.exa.ai/mcp",
            remoteTransport: "streamable-http" as const,
            headersTemplate: { Authorization: "Bearer ${EXA_API_KEY}" },
            prerequisites: [],
            params: [
              {
                key: "EXA_API_KEY",
                label: "Exa API Key",
                required: true,
                secret: true,
                target: "header" as const,
              },
            ],
          },
        ],
      },
      {
        id: "registry:sqlite",
        name: "sqlite",
        description: "SQLite 数据库查询工具",
        author: "community",
        category: "database",
        verified: false,
        featured: false,
        installMethods: [
          {
            id: "stdio-default",
            label: "本地运行",
            transport: "stdio" as const,
            command: "uvx",
            args: ["mcp-server-sqlite"],
            prerequisites: [],
            params: [],
          },
        ],
      },
    ],
    lastUpdated: "2026-12-09T08:00:00.000Z",
  };
  const created: Array<Record<string, unknown>> = [];
  const marketplaceRequests: string[] = [];

  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = parseUrl(input);
      if (url.pathname === "/api/xtwork/mcp/events") {
        return createHoldOpenSseResponse(init?.signal);
      }
      if (url.pathname === "/api/xtwork/mcp" && (!init?.method || init.method === "GET")) {
        return Response.json(buildCatalog([]));
      }
      if (url.pathname.startsWith("/api/xtwork/mcp/marketplace")) {
        marketplaceRequests.push(url.search);
        return Response.json(marketplaceSnapshot);
      }
      if (url.pathname === "/api/xtwork/mcp/servers" && init?.method === "POST") {
        const body = parseBody(init);
        created.push(body);
        const name = String(body.name ?? "server");
        const id = name.toLowerCase().replace(/[^a-z0-9-]/g, "-");
        const transport = (body.transport ?? {}) as Record<string, unknown>;
        const server: XtworkMcpServerSnapshot = {
          config: {
            id,
            name,
            enabled: true,
            transport: {
              type: "stdio",
              command: String(transport.command ?? ""),
              args: Array.isArray(transport.args) ? (transport.args as string[]) : [],
              env: (transport.env ?? {}) as Record<string, string>,
              secretEnvKeys: [],
            },
            startupTimeoutSec: 60,
            toolTimeoutSec: 120,
            disabledTools: [],
            installedAt: "2026-12-10T10:00:00.000Z",
            updatedAt: "2026-12-10T10:00:00.000Z",
            ...(typeof body.description === "string" ? { description: body.description } : {}),
            ...(typeof body.registryId === "string" ? { registryId: body.registryId } : {}),
          },
          connection: { status: "disconnected" },
          oauth: { status: "no_auth" },
          tools: [],
          resources: [],
          resourceTemplates: [],
          supportsResourceSubscription: false,
        };
        return Response.json({ server, snapshot: buildCatalog([server]) }, { status: 201 });
      }
      return Response.json({ error: "not found" }, { status: 404 });
    }),
  );

  await using screen = await render(<XtworkMcpSettings />);
  await expect.element(screen.getByTestId("mcp-empty-state")).toBeVisible();

  await screen.getByTestId("mcp-empty-marketplace").click();
  await expect.element(screen.getByTestId("mcp-market-registry:exa")).toBeVisible();
  await expect.element(screen.getByTestId("mcp-market-registry:exa")).toMatchTextContent(/已验证/);
  await expect.element(screen.getByTestId("mcp-market-registry:exa")).toMatchTextContent(/精选/);
  await expect.element(screen.getByTestId("mcp-market-registry:sqlite")).toBeVisible();

  await screen.getByTestId("mcp-marketplace-cat-database").click();
  await expect.element(screen.getByTestId("mcp-market-registry:exa")).not.toBeInTheDocument();
  await expect.element(screen.getByTestId("mcp-market-registry:sqlite")).toBeVisible();

  await screen.getByTestId("mcp-marketplace-cat-all").click();
  await screen.getByTestId("mcp-marketplace-search").fill("网页检索");
  await expect.element(screen.getByTestId("mcp-market-registry:exa")).toBeVisible();
  await expect.element(screen.getByTestId("mcp-market-registry:sqlite")).not.toBeInTheDocument();

  await screen.getByTestId("mcp-install-registry:exa").click();
  await expect.element(page.getByTestId("mcp-install-dialog")).toBeVisible();
  await expect.element(page.getByTestId("mcp-install-dialog")).toMatchTextContent(/需要 Node\.js 18\+/);
  await expect.element(page.getByTestId("mcp-install-method")).toBeVisible();

  await page.getByTestId("mcp-install-submit").click();
  await expect.element(page.getByTestId("mcp-install-error")).toMatchTextContent(/EXA_API_KEY/);
  expect(created.length).toBe(0);

  await page.getByTestId("mcp-install-param-EXA_API_KEY").fill("secret-key-1");
  await page.getByTestId("mcp-install-name").fill("my-exa");
  await page.getByTestId("mcp-install-submit").click();

  await vi.waitFor(() => {
    expect(created.length).toBe(1);
  });
  expect(created[0]?.name).toBe("my-exa");
  expect(created[0]?.registryId).toBe("registry:exa");
  const transport = created[0]?.transport as { type?: string; command?: string; env?: Record<string, string> };
  expect(transport.type).toBe("stdio");
  expect(transport.command).toBe("npx");
  expect(transport.env?.EXA_API_KEY).toBe("secret-key-1");

  await expect.element(screen.getByTestId("mcp-server-my-exa")).toBeVisible();

  await screen.getByTestId("mcp-tab-marketplace").click();
  await screen.getByTestId("mcp-marketplace-refresh").click();
  await vi.waitFor(() => {
    expect(marketplaceRequests).toContain("?refresh=1");
  });
});

it("requires confirmation before deleting a server", async () => {
  const stdio = connectedStdioServer();
  const deletes: string[] = [];

  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = parseUrl(input);
      if (url.pathname === "/api/xtwork/mcp/events") {
        return createHoldOpenSseResponse(init?.signal);
      }
      if (url.pathname === "/api/xtwork/mcp" && (!init?.method || init.method === "GET")) {
        return Response.json(buildCatalog([stdio]));
      }
      if (url.pathname.startsWith("/api/xtwork/mcp/servers/") && init?.method === "DELETE") {
        const id = decodeURIComponent(url.pathname.slice("/api/xtwork/mcp/servers/".length));
        deletes.push(id);
        return Response.json({ deletedId: id, snapshot: buildCatalog([]) });
      }
      return Response.json({ error: "not found" }, { status: 404 });
    }),
  );

  await using screen = await render(<XtworkMcpSettings />);

  await expect.element(screen.getByTestId("mcp-server-fs-local")).toBeVisible();
  await screen.getByTestId("mcp-delete-fs-local").click();

  await expect.element(page.getByTestId("mcp-delete-dialog")).toBeVisible();
  await expect.element(page.getByTestId("mcp-delete-dialog")).toMatchTextContent(/filesystem/);
  expect(deletes.length).toBe(0);

  await page.getByRole("button", { name: "取消" }).click();
  await expect.element(page.getByTestId("mcp-delete-dialog")).not.toBeInTheDocument();
  expect(deletes.length).toBe(0);

  await screen.getByTestId("mcp-delete-fs-local").click();
  await page.getByTestId("mcp-delete-confirm").click();
  await vi.waitFor(() => {
    expect(deletes).toEqual(["fs-local"]);
  });
  await expect.element(screen.getByTestId("mcp-server-fs-local")).not.toBeInTheDocument();
  await expect.element(screen.getByTestId("mcp-empty-state")).toBeVisible();
});

it("searches servers by name, description and tool names", async () => {
  const stdio = connectedStdioServer();
  const remote = remoteOAuthServer();

  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = parseUrl(input);
      if (url.pathname === "/api/xtwork/mcp/events") {
        return createHoldOpenSseResponse(init?.signal);
      }
      if (url.pathname === "/api/xtwork/mcp" && (!init?.method || init.method === "GET")) {
        return Response.json(buildCatalog([stdio, remote]));
      }
      return Response.json({ error: "not found" }, { status: 404 });
    }),
  );

  await using screen = await render(<XtworkMcpSettings />);

  await expect.element(screen.getByTestId("mcp-server-fs-local")).toBeVisible();
  await expect.element(screen.getByTestId("mcp-server-craft-remote")).toBeVisible();

  await screen.getByTestId("mcp-search-input").fill("read_file");
  await expect.element(screen.getByTestId("mcp-server-fs-local")).toBeVisible();
  await expect.element(screen.getByTestId("mcp-server-craft-remote")).not.toBeInTheDocument();

  await screen.getByTestId("mcp-search-input").fill("文档服务");
  await expect.element(screen.getByTestId("mcp-server-craft-remote")).toBeVisible();
  await expect.element(screen.getByTestId("mcp-server-fs-local")).not.toBeInTheDocument();

  await screen.getByTestId("mcp-search-input").fill("不存在的服务器");
  await expect.element(screen.getByTestId("mcp-empty-state")).toMatchTextContent(/未找到匹配的服务器/);
});

it("sends an explicit empty description when clearing it in the edit dialog", async () => {
  const stdio = connectedStdioServer();
  const updates: Array<{ id: string; body: Record<string, unknown> }> = [];

  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = parseUrl(input);
      if (url.pathname === "/api/xtwork/mcp/events") {
        return createHoldOpenSseResponse(init?.signal);
      }
      if (url.pathname === "/api/xtwork/mcp" && (!init?.method || init.method === "GET")) {
        return Response.json(buildCatalog([stdio]));
      }
      if (url.pathname.startsWith("/api/xtwork/mcp/servers/") && init?.method === "PUT") {
        const id = decodeURIComponent(url.pathname.slice("/api/xtwork/mcp/servers/".length));
        const body = parseBody(init);
        updates.push({ id, body });
        const description = typeof body.description === "string" ? body.description : undefined;
        const nextConfig: XtworkMcpServerSnapshot["config"] = {
          ...stdio.config,
          ...(description !== undefined && description.length > 0 ? { description } : {}),
        };
        if (description === "") {
          delete (nextConfig as { description?: string }).description;
        }
        const updated: XtworkMcpServerSnapshot = { ...stdio, config: nextConfig };
        return Response.json({ server: updated, snapshot: buildCatalog([updated]) });
      }
      return Response.json({ error: "not found" }, { status: 404 });
    }),
  );

  await using screen = await render(<XtworkMcpSettings />);

  await expect.element(screen.getByTestId("mcp-server-fs-local")).toBeVisible();
  await expect.element(screen.getByTestId("mcp-server-fs-local")).toMatchTextContent(/本地文件系统访问/);

  await screen.getByTestId("mcp-edit-fs-local").click();
  await expect.element(page.getByTestId("mcp-server-dialog")).toBeVisible();
  await expect.element(page.getByTestId("mcp-form-description")).toHaveValue("本地文件系统访问");

  await page.getByTestId("mcp-form-description").fill("");
  await page.getByTestId("mcp-form-save").click();

  await vi.waitFor(() => {
    expect(updates.length).toBe(1);
  });
  expect(updates[0]?.id).toBe("fs-local");
  expect(Object.prototype.hasOwnProperty.call(updates[0]?.body ?? {}, "description")).toBe(true);
  expect(updates[0]?.body.description).toBe("");
});

it("resyncs the catalog when the sse stream reconnects after a drop", async () => {
  const remote = remoteOAuthServer();
  const authorizedServer: XtworkMcpServerSnapshot = {
    ...remote,
    oauth: { status: "authorized", expiresAt: 1799000000000, scope: "read write" },
    connection: {
      status: "connected",
      connectedAt: "2026-12-10T10:00:00.000Z",
      negotiatedTransport: "streamable-http",
    },
  };
  const catalogFetches: number[] = [];
  let sseAttempts = 0;

  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = parseUrl(input);
      if (url.pathname === "/api/xtwork/mcp/events") {
        sseAttempts += 1;
        if (sseAttempts === 1) {
          return Response.json({ error: "stream unavailable" }, { status: 500 });
        }
        return createHoldOpenSseResponse(init?.signal);
      }
      if (url.pathname === "/api/xtwork/mcp" && (!init?.method || init.method === "GET")) {
        catalogFetches.push(1);
        const snapshot = catalogFetches.length === 1 ? buildCatalog([remote]) : buildCatalog([authorizedServer]);
        return Response.json(snapshot);
      }
      return Response.json({ error: "not found" }, { status: 404 });
    }),
  );

  await using screen = await render(<XtworkMcpSettings />);

  await expect.element(screen.getByTestId("mcp-server-craft-remote")).toBeVisible();
  await expect.element(screen.getByTestId("mcp-oauth-status-craft-remote")).toMatchTextContent(/尚未授权/);

  await vi.waitFor(
    () => {
      expect(sseAttempts).toBeGreaterThanOrEqual(2);
      expect(catalogFetches.length).toBeGreaterThanOrEqual(2);
    },
    { timeout: 8000 },
  );

  await expect
    .element(screen.getByTestId("mcp-oauth-status-craft-remote"), { timeout: 8000 })
    .toMatchTextContent(/已授权/);
  await expect.element(screen.getByTestId("mcp-status-craft-remote")).toMatchTextContent(/已连接/);
}, 15000);

it("does not regress to a stale catalog when a slow reconnect fetch resolves after a newer sse event", async () => {
  const remote = remoteOAuthServer();
  const authorizedServer: XtworkMcpServerSnapshot = {
    ...remote,
    oauth: { status: "authorized", expiresAt: 1799000000000, scope: "read write" },
    connection: {
      status: "connected",
      connectedAt: "2026-12-10T10:00:00.000Z",
      negotiatedTransport: "streamable-http",
    },
  };
  const encoder = new TextEncoder();
  const sseControllers: ReadableStreamDefaultController<Uint8Array>[] = [];
  const gatedGetResolvers: Array<(response: Response) => void> = [];
  let catalogGets = 0;
  let sseAttempts = 0;

  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = parseUrl(input);
      if (url.pathname === "/api/xtwork/mcp/events") {
        sseAttempts += 1;
        return createHoldOpenSseResponse(init?.signal, (controller) => {
          sseControllers.push(controller);
        });
      }
      if (url.pathname === "/api/xtwork/mcp" && (!init?.method || init.method === "GET")) {
        catalogGets += 1;
        if (catalogGets === 1) {
          return Response.json(buildCatalog([remote]));
        }
        return new Promise<Response>((resolve) => {
          gatedGetResolvers.push(resolve);
        });
      }
      return Response.json({ error: "not found" }, { status: 404 });
    }),
  );

  await using screen = await render(<XtworkMcpSettings />);

  await expect.element(screen.getByTestId("mcp-server-craft-remote")).toBeVisible();
  await expect.element(screen.getByTestId("mcp-oauth-status-craft-remote")).toMatchTextContent(/尚未授权/);

  const firstStream = sseControllers[0];
  expect(firstStream).toBeDefined();
  firstStream?.close();

  await vi.waitFor(
    () => {
      expect(sseAttempts).toBeGreaterThanOrEqual(2);
      expect(catalogGets).toBeGreaterThanOrEqual(2);
    },
    { timeout: 10000 },
  );

  const reconnectStream = sseControllers[sseControllers.length - 1];
  expect(reconnectStream).toBeDefined();
  reconnectStream?.enqueue(encoder.encode(serverUpdatedEvent(authorizedServer)));

  await expect
    .element(screen.getByTestId("mcp-oauth-status-craft-remote"), { timeout: 8000 })
    .toMatchTextContent(/已授权/);

  const staleResolver = gatedGetResolvers[gatedGetResolvers.length - 1];
  expect(staleResolver).toBeDefined();
  staleResolver?.(Response.json(buildCatalog([remote])));

  await expect
    .element(screen.getByTestId("mcp-oauth-status-craft-remote"), { timeout: 8000 })
    .toMatchTextContent(/已授权/);
  await expect.element(screen.getByTestId("mcp-status-craft-remote")).toMatchTextContent(/已连接/);
}, 20000);
