import "~/index.css";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { useState } from "react";
import { render } from "../../../test/render";
import { isMacPlatform } from "../../lib/utils";
import { SidebarProvider } from "../ui/sidebar";
import { TooltipProvider } from "../ui/tooltip";
import {
  pluginInsertContextEvent,
  type PluginInsertContextDetail,
  type PluginSnapshot,
} from "./pluginClient";
import { PluginDockHost } from "./PluginDockHost";
import { usePluginDockStore } from "./pluginDockStore";
import { PluginRuntimeSync } from "./PluginRuntimeSync";
import { PluginSidebarTopSlot } from "./PluginSidebarSlots";

vi.mock(import("../../environments/primary/desktopAuth"), () => ({
  readDesktopPrimaryBearerToken: async () => "test-token",
}));

beforeEach(() => {
  window.localStorage.removeItem("xtwork:plugin-dock:v1");
  window.localStorage.removeItem("xtwork:plugin-dock-width");
  usePluginDockStore.setState({
    catalog: [],
    dockHostAvailable: false,
    dockOpen: false,
    dockTabs: [],
    activeDockKey: null,
    warmDockKeys: [],
    modalPanel: null,
    dockActivationTick: 0,
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function DockHarness({ threadLabel }: { readonly threadLabel: string }) {
  const [rowEl, setRowEl] = useState<HTMLDivElement | null>(null);
  return (
    <TooltipProvider>
      <SidebarProvider>
        <PluginRuntimeSync />
        <div className="w-56 shrink-0 border-r p-2">
          <PluginSidebarTopSlot />
        </div>
        <div ref={setRowEl} className="flex h-screen min-w-0 flex-1 overflow-hidden">
          <div className="min-w-[360px] flex-1 p-4" data-testid="chat-column">
            {threadLabel}
          </div>
          <PluginDockHost container={rowEl} available />
        </div>
      </SidebarProvider>
    </TooltipProvider>
  );
}

function makeTestPlugins(): ReadonlyArray<PluginSnapshot> {
  return [
    {
      pluginId: "todo",
      name: "待办",
      version: "2.0.0",
      description: "任务规划",
      icon: "list-todo",
      kind: "functional",
      source: "builtin",
      enabled: true,
      state: "running",
      capabilities: ["storage", "context"],
      grantedCapabilities: ["storage", "context"],
      pendingCapabilities: [],
      tools: [],
      view: true,
      views: [
        {
          id: "todo",
          title: "待办",
          placement: "sidebar-top",
          defaultSurface: "right-panel",
          entry: "ui/todo.html",
        },
      ],
    },
    {
      pluginId: "ai-notes",
      name: "AI 速记",
      version: "1.0.0",
      description: "AI 生成插件",
      icon: "sparkles",
      kind: "functional",
      source: "local",
      enabled: true,
      state: "running",
      capabilities: ["storage"],
      grantedCapabilities: ["storage"],
      pendingCapabilities: [],
      tools: [],
      view: true,
      views: [
        {
          id: "notes",
          title: "AI 速记",
          placement: "sidebar-bottom",
          entry: "ui/notes.html",
        },
      ],
    },
  ];
}

it("docks todo inline at wide viewport, keeps iframe warm across thread switches, supports shortcut, pop-out, and insertContext", async () => {
  await page.viewport(1280, 800);
  const plugins = makeTestPlugins();
  let todoFetchCount = 0;
  const todoHtml = `<!doctype html><html><body>
    <input id="draft" type="text" placeholder="draft" />
    <button id="quote-btn" type="button">引用到当前对话</button>
    <script>
      document.getElementById("quote-btn").addEventListener("click", () => {
        parent.postMessage({
          channel: "xtwork:plugin-view",
          id: 1,
          type: "insertContext",
          kind: "todo-item",
          itemId: "task-99",
          label: "打通右侧停靠闭环"
        }, "*");
      });
    </script>
  </body></html>`;

  vi.stubGlobal("desktopBridge", { xtwork: true });

  const baseFetch = window.fetch.bind(window);
  vi.spyOn(window, "fetch").mockImplementation(async (input, init) => {
    const url =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url === "/api/xtwork/plugins") {
      return Response.json({ plugins });
    }
    if (url === "/api/xtwork/plugins/events") {
      return new Response("", { status: 200, headers: { "Content-Type": "text/event-stream" } });
    }
    if (url === "/api/xtwork/plugins/todo/view/todo") {
      todoFetchCount += 1;
      return new Response(todoHtml, { status: 200, headers: { "Content-Type": "text/html" } });
    }
    if (url === "/api/xtwork/plugins/ai-notes/view/notes") {
      return new Response("<!doctype html><html><body><div>ai-notes-ready</div></body></html>", {
        status: 200,
        headers: { "Content-Type": "text/html" },
      });
    }
    if (url.startsWith("/api/xtwork/plugins/context/resolve")) {
      return Response.json({
        pluginId: "todo",
        kind: "todo-item",
        id: "task-99",
        label: "打通右侧停靠闭环",
        payload: { id: "task-99", title: "打通右侧停靠闭环" },
      });
    }
    return baseFetch(input, init);
  });

  const quotedContexts: PluginInsertContextDetail[] = [];
  const onInsertContext = (event: Event) => {
    const detail = (event as CustomEvent<PluginInsertContextDetail>).detail;
    if (detail) quotedContexts.push(detail);
  };
  window.addEventListener(pluginInsertContextEvent, onInsertContext);

  try {
    await using screen = await render(<DockHarness threadLabel="对话 A" />);

    await expect.element(screen.getByTestId("plugin-sidebar-top-todo")).toBeVisible();
    await screen.getByTestId("plugin-sidebar-top-todo").click();

    await expect.element(screen.getByTestId("plugin-dock-host")).toBeVisible();
    await expect.element(page.getByTitle("待办")).toBeVisible();
    expect(document.querySelectorAll("[data-app-modal]").length).toBe(0);

    const todoFrame = page.frameLocator(page.getByTitle("待办"));
    await todoFrame.getByRole("button", { name: "引用到当前对话" }).click();
    await vi.waitFor(() => {
      expect(quotedContexts).toHaveLength(1);
    });
    expect(quotedContexts[0]).toEqual({
      pluginId: "todo",
      kind: "todo-item",
      id: "task-99",
      label: "打通右侧停靠闭环",
    });

    await screen.rerender(<DockHarness threadLabel="对话 B" />);
    await expect.element(screen.getByTestId("chat-column")).toHaveTextContent("对话 B");
    await expect.element(page.getByTitle("待办")).toBeVisible();
    expect(todoFetchCount).toBe(1);

    const isMac = isMacPlatform(navigator.platform);
    window.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "k",
        code: "KeyK",
        altKey: true,
        metaKey: isMac,
        ctrlKey: !isMac,
        bubbles: true,
        cancelable: true,
      }),
    );
    await expect.element(page.getByTitle("待办")).not.toBeVisible();

    window.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "k",
        code: "KeyK",
        altKey: true,
        metaKey: isMac,
        ctrlKey: !isMac,
        bubbles: true,
        cancelable: true,
      }),
    );
    await expect.element(page.getByTitle("待办")).toBeVisible();
    expect(todoFetchCount).toBe(1);

    await screen.getByTestId("plugin-dock-add-btn").click();
    await page.getByRole("menuitem", { name: "AI 速记" }).click();
    await expect.element(page.getByTitle("AI 速记")).toBeVisible();
    await page.frameLocator(page.getByTitle("AI 速记")).getByText("ai-notes-ready").click();

    await screen.getByTestId("plugin-dock-popout-btn").click();
    expect(document.querySelectorAll("[data-app-modal]").length).toBe(1);
    expect(document.querySelectorAll('iframe[title="AI 速记"]').length).toBe(1);

    await page.getByTestId("plugin-modal-dock-btn").click();
    expect(document.querySelectorAll("[data-app-modal]").length).toBe(0);
    await expect.element(screen.getByTestId("plugin-dock-host")).toBeVisible();

    await screen.getByTestId("plugin-dock-close-btn").click();
    await expect.element(page.getByTitle("AI 速记")).not.toBeVisible();
  } finally {
    window.removeEventListener(pluginInsertContextEvent, onInsertContext);
  }
});

it("falls back to right-panel sheet drawer on narrow viewports (<= 980px)", async () => {
  await page.viewport(820, 760);
  const plugins = makeTestPlugins();
  vi.stubGlobal("desktopBridge", { xtwork: true });

  const baseFetch = window.fetch.bind(window);
  vi.spyOn(window, "fetch").mockImplementation(async (input, init) => {
    const url =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url === "/api/xtwork/plugins") {
      return Response.json({ plugins });
    }
    if (url === "/api/xtwork/plugins/events") {
      return new Response("", { status: 200, headers: { "Content-Type": "text/event-stream" } });
    }
    if (url === "/api/xtwork/plugins/todo/view/todo") {
      return new Response("<!doctype html><html><body><div>sheet-todo-ready</div></body></html>", {
        status: 200,
        headers: { "Content-Type": "text/html" },
      });
    }
    return baseFetch(input, init);
  });

  await using screen = await render(<DockHarness threadLabel="窄窗对话" />);
  await expect.element(screen.getByTestId("plugin-sidebar-top-todo")).toBeVisible();
  await screen.getByTestId("plugin-sidebar-top-todo").click();

  await expect.element(page.getByTitle("待办")).toBeVisible();
  expect(document.querySelector('[data-testid="plugin-dock-host"]')).toBeNull();
  await page.frameLocator(page.getByTitle("待办")).getByText("sheet-todo-ready").click();
  await page.getByTestId("plugin-dock-close-btn").click();
  await expect.element(page.getByTitle("待办")).not.toBeVisible();
});
