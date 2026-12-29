import "~/index.css";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { render } from "../../../test/render";
import { clearAppearancePluginTheme } from "../plugins/appearanceSync";
import { openPluginPanelEvent, type PluginSnapshot } from "../plugins/pluginClient";
import { XtworkPluginsSettings } from "./XtworkPluginsSettings";

const devState = vi.hoisted(() => ({
  enabled: false,
}));

vi.mock("../../environments/primary/desktopAuth", () => ({
  readDesktopPrimaryBearerToken: async () => "test-token",
}));

vi.mock("../../hooks/useDeveloperFeatures", () => ({
  useDeveloperFeatures: () => devState.enabled,
  useDesktopDeveloperFeatures: () => devState.enabled,
  useDeveloperFeaturesEnvironmentId: () => "local",
}));

afterEach(() => {
  devState.enabled = false;
  clearAppearancePluginTheme();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function basePlugins(): PluginSnapshot[] {
  return [
    {
      pluginId: "todo",
      name: "待办",
      version: "1.0.0",
      description: "管理待办事项",
      kind: "functional",
      source: "builtin",
      enabled: true,
      state: "running",
      capabilities: ["storage", "agent.tools", "context"],
      grantedCapabilities: ["storage", "agent.tools", "context"],
      pendingCapabilities: [],
      tools: ["todo__create"],
      view: true,
      views: [{ id: "todo", title: "待办", placement: "sidebar-top", entry: "ui/todo.html" }],
    },
    {
      pluginId: "obsidian",
      name: "笔记",
      version: "1.0.0",
      description: "读写本地笔记库",
      kind: "functional",
      source: "builtin",
      enabled: false,
      state: "stopped",
      capabilities: ["fs.folder", "context"],
      grantedCapabilities: [],
      pendingCapabilities: ["fs.folder", "context"],
      tools: [],
      view: true,
      views: [{ id: "obsidian", title: "笔记", placement: "panel", entry: "ui/obsidian.html" }],
    },
    {
      pluginId: "theme-one",
      name: "晨曦主题",
      version: "1.0.0",
      description: "柔和浅色主题",
      kind: "appearance",
      source: "builtin",
      enabled: false,
      state: "stopped",
      capabilities: [],
      grantedCapabilities: [],
      pendingCapabilities: [],
      tools: [],
      view: false,
      theme: {
        id: "theme-one",
        tokens: {
          canvas: "#112233",
          surface: "#223344",
          text: "#f8f9fa",
        },
      },
    },
    {
      pluginId: "theme-two",
      name: "夜幕主题",
      version: "1.0.0",
      description: "深邃主题",
      kind: "appearance",
      source: "builtin",
      enabled: true,
      state: "running",
      capabilities: [],
      grantedCapabilities: [],
      pendingCapabilities: [],
      tools: [],
      view: false,
      theme: {
        id: "theme-two",
        tokens: {
          canvas: "#0a0a0a",
          text: "#eeeeee",
        },
      },
    },
  ];
}

it("manages functional, fs.folder, appearance plugins, and audit logs while hiding developer section in ordinary mode", async () => {
  devState.enabled = false;
  let plugins = basePlugins();
  const openedPanels: string[] = [];
  const onOpen = (event: Event) => {
    const detail = (event as CustomEvent<{ pluginId?: string }>).detail;
    if (detail?.pluginId) openedPanels.push(detail.pluginId);
  };
  window.addEventListener(openPluginPanelEvent, onOpen);

  vi.stubGlobal("desktopBridge", {
    xtwork: true,
    pickFolder: vi.fn(async () => "/Users/test/ObsidianVault"),
  });

  const enableRequests: Array<{ pluginId: string; enabled: boolean; approveCapabilities: boolean }> = [];
  const folderRequests: Array<{ pluginId: string; folderPath: string }> = [];

  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === "/api/xtwork/plugins") {
        return Response.json({ plugins });
      }
      if (url.startsWith("/api/xtwork/plugins/audit")) {
        return Response.json({
          records: [
            {
              ts: "2026-11-30T09:00:00Z",
              pluginId: "todo",
              kind: "tool",
              name: "todo__create",
              ok: true,
              summary: "Created todo",
            },
          ],
        });
      }
      const folderMatch = /^\/api\/xtwork\/plugins\/([^/]+)\/folder$/.exec(url);
      if (folderMatch) {
        const pluginId = decodeURIComponent(folderMatch[1]!);
        const body = JSON.parse(String(init?.body ?? "{}")) as { folderPath: string };
        folderRequests.push({ pluginId, folderPath: body.folderPath });
        plugins = plugins.map((p) => {
          if (p.pluginId !== pluginId) return p;
          const { folderPath: _previousFolder, ...rest } = p;
          return body.folderPath ? { ...rest, folderPath: body.folderPath } : rest;
        });
        return Response.json({ plugin: plugins.find((p) => p.pluginId === pluginId) });
      }
      const enableMatch = /^\/api\/xtwork\/plugins\/([^/]+)\/enable$/.exec(url);
      if (enableMatch) {
        const pluginId = decodeURIComponent(enableMatch[1]!);
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          enabled: boolean;
          approveCapabilities: boolean;
        };
        enableRequests.push({ pluginId, ...body });
        if (pluginId === "obsidian" && body.enabled && !body.approveCapabilities) {
          return Response.json(
            {
              error: "Capabilities changed",
              code: "capabilities_changed",
              details: { pendingCapabilities: ["fs.folder", "context"] },
            },
            { status: 409 },
          );
        }
        plugins = plugins.map((p) =>
          p.pluginId === pluginId
            ? {
                ...p,
                enabled: body.enabled,
                state: body.enabled ? "running" : "stopped",
                pendingCapabilities: [],
              }
            : p,
        );
        return Response.json({ plugin: plugins.find((p) => p.pluginId === pluginId) });
      }
      return Response.json({});
    }),
  );

  try {
    await using screen = await render(<XtworkPluginsSettings />);

    await expect.element(screen.getByText("待办").first()).toBeVisible();
    await expect.element(screen.getByText("在工具栏显示").first()).toBeVisible();
    await expect.element(screen.getByText("在对话中检索与引用上下文 (@)").first()).toBeVisible();
    await expect.element(screen.getByText("云端模型出站隐私说明")).toBeVisible();
    await expect.element(screen.getByText("todo__create")).toBeVisible();
    expect(document.body.textContent).not.toContain("本地开发插件");

    await screen.getByRole("button", { name: "打开面板" }).click();
    expect(openedPanels).toEqual(["todo"]);

    await screen.getByRole("button", { name: "选择文件夹" }).click();
    await vi.waitFor(() => {
      expect(folderRequests).toContainEqual({
        pluginId: "obsidian",
        folderPath: "/Users/test/ObsidianVault",
      });
    });
    await expect.element(screen.getByText("/Users/test/ObsidianVault")).toBeVisible();

    await screen.getByRole("switch", { name: "启用 笔记" }).click();
    await expect.element(screen.getByText("确认授予插件权限")).toBeVisible();
    await screen.getByRole("button", { name: "确认并授予" }).click();
    await vi.waitFor(() => {
      expect(enableRequests).toContainEqual({
        pluginId: "obsidian",
        enabled: true,
        approveCapabilities: true,
      });
    });

    await screen.getByRole("button", { name: "断开连接" }).click();
    await vi.waitFor(() => {
      expect(folderRequests).toContainEqual({ pluginId: "obsidian", folderPath: "" });
    });

    await screen.getByRole("switch", { name: "启用主题 晨曦主题" }).click();
    await vi.waitFor(() => {
      expect(enableRequests).toContainEqual({
        pluginId: "theme-one",
        enabled: true,
        approveCapabilities: false,
      });
      expect(enableRequests).toContainEqual({
        pluginId: "theme-two",
        enabled: false,
        approveCapabilities: false,
      });
    });
    await vi.waitFor(() => {
      expect(document.documentElement.style.getPropertyValue("--app-theme-canvas")).toBe("#112233");
    });
  } finally {
    window.removeEventListener(openPluginPanelEvent, onOpen);
  }
});

it("shows developer local plugins section when developer features are enabled and displays reload diagnostics and uninstall", async () => {
  devState.enabled = true;
  let plugins: PluginSnapshot[] = [
    ...basePlugins(),
    {
      pluginId: "my-local",
      name: "本地测试插件",
      version: "0.1.0",
      description: "Local dev plugin",
      kind: "functional",
      source: "local",
      enabled: true,
      state: "running",
      capabilities: ["storage"],
      grantedCapabilities: ["storage"],
      pendingCapabilities: [],
      tools: [],
      view: false,
    },
  ];
  const uninstallCalls: Array<{ pluginId: string; deleteData: boolean }> = [];

  vi.stubGlobal("desktopBridge", {
    xtwork: true,
    pickFolder: vi.fn(async () => "/Users/test/dev-plugin"),
  });

  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === "/api/xtwork/plugins") {
        return Response.json({ plugins });
      }
      if (url.startsWith("/api/xtwork/plugins/audit")) {
        return Response.json({ records: [] });
      }
      if (url === "/api/xtwork/plugins/install") {
        const installed: PluginSnapshot = {
          pluginId: "installed-local",
          name: "新安装插件",
          version: "0.2.0",
          kind: "functional",
          source: "local",
          enabled: false,
          state: "stopped",
          capabilities: [],
          grantedCapabilities: [],
          pendingCapabilities: [],
          tools: [],
          view: false,
        };
        plugins = [...plugins, installed];
        return Response.json({ plugin: installed }, { status: 201 });
      }
      if (url === "/api/xtwork/plugins/my-local/reload") {
        return Response.json(
          {
            error: "Manifest validation failed",
            code: "invalid_manifest",
            details: {
              diagnostics: [
                {
                  file: "plugin.json",
                  pointer: "/contributes/tools/0",
                  message: "Invalid tool schema",
                },
              ],
            },
          },
          { status: 400 },
        );
      }
      if (url === "/api/xtwork/plugins/my-local" && init?.method === "DELETE") {
        const body = JSON.parse(String(init.body ?? "{}")) as { deleteData?: boolean };
        uninstallCalls.push({ pluginId: "my-local", deleteData: body.deleteData === true });
        plugins = plugins.filter((p) => p.pluginId !== "my-local");
        return Response.json({ uninstalled: true });
      }
      return Response.json({});
    }),
  );

  await using screen = await render(<XtworkPluginsSettings />);
  await expect.element(screen.getByText("本地开发插件")).toBeVisible();

  await screen.getByRole("button", { name: "安装本地插件" }).click();
  await expect.element(screen.getByText("新安装插件").first()).toBeVisible();

  await screen.getByRole("button", { name: "重载" }).first().click();
  await expect
    .element(screen.getByText("[plugin.json] /contributes/tools/0: Invalid tool schema").first())
    .toBeVisible();

  await screen.getByRole("checkbox", { name: "卸载 本地测试插件 时同时删除数据" }).click();
  await screen.getByRole("button", { name: "卸载" }).first().click();
  await expect.element(screen.getByText("确认卸载插件「本地测试插件」？")).toBeVisible();
  await expect.element(screen.getByText(/全部本地数据将被一并永久删除/)).toBeVisible();
  expect(uninstallCalls).toEqual([]);
  await screen.getByTestId("confirm-uninstall-plugin").click();
  await vi.waitFor(() => {
    expect(uninstallCalls).toEqual([{ pluginId: "my-local", deleteData: true }]);
  });
});

it("hides empty appearance plugins section in ordinary mode", async () => {
  devState.enabled = false;
  vi.stubGlobal("desktopBridge", {
    xtwork: true,
    pickFolder: vi.fn(async () => "/Users/test/ObsidianVault"),
  });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "/api/xtwork/plugins") {
        return Response.json({
          plugins: basePlugins().filter((p) => p.kind !== "appearance"),
        });
      }
      if (url === "/api/xtwork/plugins/audit?limit=100") {
        return Response.json({ records: [] });
      }
      return Response.json({});
    }),
  );

  await using screen = await render(<XtworkPluginsSettings />);
  await expect.element(screen.getByText("待办")).toBeVisible();
  expect(document.body.textContent).not.toContain("外观插件");
});

it("toggles obsidian allowAgentWrites and triggers manual Electron calendar and vault imports", async () => {
  devState.enabled = false;
  let allowAgentWrites = false;
  const importedCalendarDirs: string[] = [];
  const importedVaultRequests: Array<{ readonly sourceDir: string; readonly expectedRootPath?: string }> = [];
  vi.stubGlobal("desktopBridge", {
    xtwork: true,
    pickFolder: vi.fn(async () => "/Users/test/.xiaotong-work"),
  });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === "/api/xtwork/plugins") {
        return Response.json({
          plugins: basePlugins().filter((p) => p.kind !== "appearance"),
        });
      }
      if (url.startsWith("/api/xtwork/plugins/audit")) {
        return Response.json({ records: [] });
      }
      if (url === "/api/xtwork/vault/config" && (!init?.method || init.method === "GET")) {
        return Response.json({
          configured: true,
          summary: {
            vaultId: "vault-1",
            displayName: "MyNotes",
            inboxPath: "Inbox",
            allowAgentWrites,
            configuredAt: 1700000000000,
          },
        });
      }
      if (url === "/api/xtwork/vault/config" && init?.method === "PATCH") {
        const body = JSON.parse(String(init.body ?? "{}")) as { allowAgentWrites?: boolean };
        allowAgentWrites = body.allowAgentWrites === true;
        return Response.json({
          summary: {
            vaultId: "vault-1",
            displayName: "MyNotes",
            inboxPath: "Inbox",
            allowAgentWrites,
            configuredAt: 1700000000000,
          },
        });
      }
      if (url === "/api/xtwork/legacy-import/sources") {
        return Response.json({
          sources: [
            {
              sourceDir: "/Users/test/.xiaotong-work",
              label: "小瞳 Work (Electron)",
              sourceKind: "xiaotong-work",
              hasConversations: false,
              hasAgentSessions: false,
              chatConversationCount: 0,
              agentSessionCount: 0,
              indexDiagnostics: [],
              planningDbPath: "/Users/test/.xiaotong-work/planning.db",
              calendarEventCount: 5,
              calendarGroupCount: 2,
              tagCount: 1,
              calendarReminderCount: 3,
              vaultConfigPath: "/Users/test/.xiaotong-work/vault.json",
              vaultRootPath: "/Users/test/ObsidianVault",
              vaultDisplayName: "ObsidianVault",
            },
          ],
        });
      }
      if (url === "/api/xtwork/calendar/import-electron") {
        const body = JSON.parse(String(init?.body ?? "{}")) as { sourceDir: string };
        importedCalendarDirs.push(body.sourceDir);
        return Response.json({
          sourceDir: body.sourceDir,
          groupsImported: 2,
          tagsImported: 1,
          eventsImported: 5,
          remindersImported: 3,
          skippedExisting: 0,
        });
      }
      if (url === "/api/xtwork/vault/import-electron") {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          sourceDir: string;
          expectedRootPath?: string;
        };
        importedVaultRequests.push(body);
        return Response.json({
          sourceDir: body.sourceDir,
          alreadyConfigured: false,
          summary: {
            vaultId: "vault-2",
            displayName: "ObsidianVault",
            inboxPath: "Inbox",
            allowAgentWrites: false,
            configuredAt: 1700000000000,
          },
        });
      }
      return Response.json({});
    }),
  );

  await using screen = await render(<XtworkPluginsSettings />);
  await expect.element(screen.getByText("允许智能体写入笔记库")).toBeVisible();
  await expect.element(screen.getByText("从旧版小瞳 Work 手动导入")).toBeVisible();

  await screen.getByRole("switch", { name: "允许智能体写入笔记库" }).click();
  await vi.waitFor(() => {
    expect(allowAgentWrites).toBe(true);
  });

  await screen.getByRole("button", { name: "检测本机旧版目录" }).click();
  await expect.element(screen.getByText("小瞳 Work (Electron)")).toBeVisible();

  await screen.getByRole("button", { name: /导入日程/ }).click();
  await vi.waitFor(() => {
    expect(importedCalendarDirs).toEqual(["/Users/test/.xiaotong-work"]);
  });
  await expect.element(screen.getByText(/5 条日程/)).toBeVisible();

  await screen.getByRole("button", { name: /连接笔记库/ }).click();
  await expect.element(screen.getByText("连接已有笔记库文件夹")).toBeVisible();
  await expect.element(screen.getByTestId("vault-confirm-root-path")).toHaveTextContent(
    "/Users/test/ObsidianVault",
  );
  await expect.element(screen.getByText(/使用原文件夹，不复制笔记/)).toBeVisible();
  expect(importedVaultRequests).toEqual([]);

  await screen.getByRole("button", { name: "连接", exact: true }).click();
  await vi.waitFor(() => {
    expect(importedVaultRequests).toEqual([
      {
        sourceDir: "/Users/test/.xiaotong-work",
        expectedRootPath: "/Users/test/ObsidianVault",
      },
    ]);
  });
  await expect.element(screen.getByText(/已只读连接「ObsidianVault」/)).toBeVisible();
});

it("binds approval to the exact domains, model destination and peer shown in the dialog", async () => {
  const plugin = {
    ...basePlugins()[0], pluginId: "provider", name: "模型助手", enabled: false,
    source: "local",
    capabilities: ["network.http", "openExternal", "channels.write", "services.provide"],
  };
  const approved: unknown[] = [];
  vi.stubGlobal("desktopBridge", { xtwork: true });
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    if (url === "/api/xtwork/plugins") return Response.json({ plugins: [plugin] });
    if (url !== "/api/xtwork/plugins/provider/enable") return Response.json({});
    const body = JSON.parse(String(init?.body));
    if (body.approveCapabilities) {
      approved.push(body);
      return Response.json({ plugin: { ...plugin, enabled: true } });
    }
    return Response.json({
      error: "Capabilities changed", code: "capabilities_changed",
      details: {
        pendingCapabilities: plugin.capabilities, permissionKey: "reviewed-scope",
        permissions: {
          httpOrigins: ["https://auth.example.com"],
          externalOrigins: ["https://login.example.com"],
          channel: { baseUrl: "https://models.example.com/v1", models: ["model-a"] },
          provides: [{ pluginId: "reports", method: "identity" }],
        },
      },
    }, { status: 409 });
  }));
  await using screen = await render(<XtworkPluginsSettings />);
  await screen.getByRole("switch", { name: "启用 模型助手" }).click();
  const dialog = screen.getByRole("alertdialog");
  await expect.element(dialog.getByText(/auth\.example\.com/)).toBeVisible();
  await expect.element(dialog.getByText(/login\.example\.com/)).toBeVisible();
  await expect.element(dialog.getByText(/models\.example\.com.*model-a/)).toBeVisible();
  await expect.element(dialog.getByText(/reports.*identity/)).toBeVisible();
  expect(approved).toEqual([]);
  await dialog.getByRole("button", { name: "确认并授予" }).click();
  await vi.waitFor(() => expect(approved).toEqual([
    { enabled: true, approveCapabilities: true, permissionKey: "reviewed-scope" },
  ]));
});
