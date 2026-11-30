// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { PluginHostRpcError, XtworkPluginHost } from "./XtworkPluginHost.ts";

const mockHostScript = () => `#!${process.execPath}
import * as NodeReadline from "node:readline";
const rl = NodeReadline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const req = JSON.parse(line);
  if (req.method === "tools.list") {
    process.stdout.write(JSON.stringify({
      event: "server.notify",
      payload: { pluginId: "todo", id: "n1", title: "Reminder", body: "Pay rent" },
    }) + "\\n");
    process.stdout.write(JSON.stringify({
      id: req.id,
      result: [{
        name: "todo__list",
        title: "List todos",
        description: "List todo items",
        readOnly: true,
        inputSchema: { type: "object", properties: {} },
      }],
    }) + "\\n");
    return;
  }
  if (req.method === "plugins.list") {
    process.stdout.write(JSON.stringify({
      event: "server.viewsNotify",
      payload: { pluginId: "todo", payload: { refresh: true } },
    }) + "\\n");
    process.stdout.write(JSON.stringify({
      event: "server.snapshotChanged",
      payload: { plugins: [{ pluginId: "todo", tools: ["todo__list"] }] },
    }) + "\\n");
    process.stdout.write(JSON.stringify({
      id: req.id,
      result: [{
        pluginId: "todo",
        name: "Todo",
        version: "1.0.0",
        kind: "functional",
        source: "builtin",
        enabled: true,
        state: "running",
        capabilities: ["storage", "agent.tools"],
        grantedCapabilities: ["storage", "agent.tools"],
        pendingCapabilities: [],
        tools: ["todo__list"],
        view: true,
      }],
    }) + "\\n");
    return;
  }
  if (req.method === "plugins.setEnabled" && req.params.enabled && !req.params.approveCapabilities) {
    process.stdout.write(JSON.stringify({
      id: req.id,
      error: {
        code: "capabilities_changed",
        message: "Capabilities require approval",
        recovery: "none",
        retryable: false,
        details: { pendingCapabilities: ["fs.folder"] },
      },
    }) + "\\n");
    return;
  }
  if (req.method === "plugins.install" && req.params.sourceDir === "/bad") {
    process.stdout.write(JSON.stringify({
      id: req.id,
      error: {
        code: "plugin_manifest_invalid",
        message: "Invalid manifest",
        details: { diagnostics: [{ field: "id", message: "bad id" }] },
      },
    }) + "\\n");
    return;
  }
  if (req.method === "plugins.uninstall") {
    process.stdout.write(JSON.stringify({ id: req.id, result: { uninstalled: true } }) + "\\n");
    return;
  }
  if (req.method === "plugins.audit") {
    process.stdout.write(JSON.stringify({
      id: req.id,
      result: [{ ts: "2026-01-01T00:00:00Z", pluginId: "todo", kind: "tool", name: "todo__list", ok: true }],
    }) + "\\n");
    return;
  }
  if (req.method === "views.asset") {
    process.stdout.write(JSON.stringify({
      id: req.id,
      result: { contentType: "text/html; charset=utf-8", bodyBase64: Buffer.from("<h1>ok</h1>").toString("base64") },
    }) + "\\n");
    return;
  }
  if (req.method === "context.search" || req.method === "context.suggest") {
    process.stdout.write(JSON.stringify({
      id: req.id,
      result: [{ pluginId: "obsidian", kind: "obsidian-note", id: "a.md", label: "Note A", description: "a.md" }],
    }) + "\\n");
    return;
  }
  if (req.method === "context.resolve") {
    process.stdout.write(JSON.stringify({
      id: req.id,
      result: {
        pluginId: req.params.pluginId,
        kind: req.params.kind,
        id: req.params.id,
        label: "Note A",
        payload: { path: req.params.id, text: "hello" },
      },
    }) + "\\n");
    return;
  }
  process.stdout.write(JSON.stringify({ id: req.id, result: { method: req.method, params: req.params } }) + "\\n");
});
`;

const hosts: XtworkPluginHost[] = [];

afterEach(async () => {
  while (hosts.length > 0) {
    const host = hosts.pop();
    if (host) await host.close();
  }
});

describe("XtworkPluginHost", () => {
  it("handles async host events alongside RPC responses and preserves structured errors", async () => {
    const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "xtwork-plugin-host-"));
    const bin = NodePath.join(dir, "mock-host.mjs");
    await NodeFSP.writeFile(bin, mockHostScript(), { mode: 0o755 });

    const host = new XtworkPluginHost({
      executable: bin,
      pluginsDir: dir,
      dataDir: NodePath.join(dir, "data"),
      disabled: "",
    });
    hosts.push(host);

    const received: Array<{ event: string; payload: unknown }> = [];
    const unsubscribe = host.onEvent((event, payload) => {
      received.push({ event, payload });
    });

    const signal = AbortSignal.timeout(10_000);
    const tools = await host.list(signal);
    expect(tools).toHaveLength(1);
    expect(tools[0]?.readOnly).toBe(true);
    expect(received).toEqual([
      {
        event: "server.notify",
        payload: { pluginId: "todo", id: "n1", title: "Reminder", body: "Pay rent" },
      },
    ]);

    const snapshots = await host.listPlugins(signal);
    expect(snapshots[0]?.pluginId).toBe("todo");
    expect(received.map((item) => item.event)).toEqual([
      "server.notify",
      "server.viewsNotify",
      "server.snapshotChanged",
    ]);

    let rpcError: unknown;
    try {
      await host.setPluginEnabled("obsidian", true, false, signal);
    } catch (error) {
      rpcError = error;
    }
    expect(rpcError).toBeInstanceOf(PluginHostRpcError);
    expect((rpcError as PluginHostRpcError).code).toBe("capabilities_changed");
    expect((rpcError as PluginHostRpcError).details).toEqual({ pendingCapabilities: ["fs.folder"] });

    let installError: unknown;
    try {
      await host.installPlugin("/bad", false, signal);
    } catch (error) {
      installError = error;
    }
    expect(installError).toBeInstanceOf(PluginHostRpcError);
    expect((installError as PluginHostRpcError).details).toEqual({
      diagnostics: [{ field: "id", message: "bad id" }],
    });

    await expect(host.setPluginFolder("obsidian", "/vault", signal)).resolves.toMatchObject({
      method: "plugins.setFolder",
      params: { pluginId: "obsidian", folderPath: "/vault" },
    });
    await expect(host.reloadPlugin("custom", signal)).resolves.toMatchObject({
      method: "plugins.reload",
      params: { pluginId: "custom" },
    });
    await expect(host.uninstallPlugin("custom", true, signal)).resolves.toEqual({
      uninstalled: true,
    });
    await expect(host.auditPlugins("todo", 10, signal)).resolves.toHaveLength(1);
    await expect(host.callView("todo__list", { filter: "all" }, signal)).resolves.toMatchObject({
      method: "views.call",
      params: { name: "todo__list", input: { filter: "all" } },
    });
    await expect(
      host.callView({ pluginId: "calendar", method: "list" }, { filter: "today" }, signal),
    ).resolves.toMatchObject({
      method: "views.call",
      params: { pluginId: "calendar", method: "list", input: { filter: "today" } },
    });
    await expect(host.getViewAsset("calendar", "calendar", undefined, signal)).resolves.toEqual({
      contentType: "text/html; charset=utf-8",
      bodyBase64: Buffer.from("<h1>ok</h1>").toString("base64"),
    });
    await expect(host.searchContext({ query: "note" }, signal)).resolves.toHaveLength(1);
    await expect(host.suggestContext({ text: "read note" }, signal)).resolves.toHaveLength(1);
    await expect(
      host.resolveContext({ pluginId: "obsidian", kind: "obsidian-note", id: "a.md" }, signal),
    ).resolves.toMatchObject({
      pluginId: "obsidian",
      kind: "obsidian-note",
      id: "a.md",
      payload: { path: "a.md", text: "hello" },
    });
    await expect(
      host.invoke("obsidian__write", { path: "a.md" }, { threadId: "t1", operationKey: "op1" }, signal, true),
    ).resolves.toMatchObject({
      method: "tools.invoke",
      params: { name: "obsidian__write", approved: true },
    });

    unsubscribe();
    await host.close();
    await expect(host.list(signal)).rejects.toThrow(/stopped/u);
  });
});
