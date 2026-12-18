import "~/index.css";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import { SidebarProvider } from "../ui/sidebar";
import { TooltipProvider } from "../ui/tooltip";
import { PluginRuntimeSync } from "./PluginRuntimeSync";
import { PluginSidebarTopSlot } from "./PluginSidebarSlots";
import type { PluginSnapshot } from "./pluginClient";

vi.mock(import("../../environments/primary/desktopAuth"), () => ({
  readDesktopPrimaryBearerToken: async () => "test-token",
}));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("opens legacy views from a single toolbar and restores hidden built-ins", async () => {
  const plugins: ReadonlyArray<PluginSnapshot> = [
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
      capabilities: ["storage"],
      grantedCapabilities: ["storage"],
      pendingCapabilities: [],
      tools: [],
      view: true,
      views: [{ id: "todo", title: "待办", placement: "sidebar-top", entry: "ui/todo.html" }],
    },
    {
      pluginId: "calendar",
      name: "日程",
      version: "1.0.0",
      description: "日程安排",
      icon: "calendar",
      kind: "functional",
      source: "builtin",
      enabled: true,
      state: "running",
      capabilities: ["storage"],
      grantedCapabilities: ["storage"],
      pendingCapabilities: [],
      tools: [],
      view: true,
      views: [{ id: "calendar", title: "日程", placement: "sidebar-bottom", entry: "ui/calendar.html" }],
    },
    {
      pluginId: "custom-board",
      name: "项目看板",
      version: "1.0.0",
      description: "AI 生成的顶部插件",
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
      views: [{ id: "board", title: "项目看板", placement: "sidebar-top", entry: "ui/board.html" }],
    },
  ];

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
      return new Response("<!doctype html><html><body><div>todo-top-view</div></body></html>", {
        status: 200,
        headers: { "Content-Type": "text/html" },
      });
    }
    if (url === "/api/xtwork/plugins/calendar/view/calendar") {
      return new Response("<!doctype html><html><body><div>calendar-bottom-view</div></body></html>", {
        status: 200,
        headers: { "Content-Type": "text/html" },
      });
    }
    return baseFetch(input, init);
  });

  await using screen = await render(
    <TooltipProvider>
      <SidebarProvider>
        <PluginRuntimeSync />
        <div style={{ width: 240 }}>
          <PluginSidebarTopSlot />
        </div>
      </SidebarProvider>
    </TooltipProvider>,
  );

  await expect.element(screen.getByTestId("plugin-sidebar-top-todo")).toBeVisible();
  await expect.element(screen.getByTestId("plugin-sidebar-top-custom-board")).toBeVisible();
  const calendar = screen.getByTestId("plugin-sidebar-top-calendar");
  await expect.element(calendar).toBeVisible();
  const toolbar = screen.getByRole("toolbar", { name: "插件工具栏" });
  await calendar.click({ button: "right" });
  await page.getByRole("button", { name: "左移" }).click();
  await expect.element(toolbar.getByRole("button").first()).toHaveAttribute("aria-label", "日程");
  await calendar.click({ button: "right" });
  await page.getByRole("button", { name: "右移" }).click();
  await expect.element(toolbar.getByRole("button").first()).toHaveAttribute("aria-label", "待办");
  await calendar.click({ button: "right" });
  await page.getByRole("button", { name: "从工具栏隐藏" }).click();
  await expect.element(calendar).not.toBeInTheDocument();
  await screen.getByRole("button", { name: /更多工具/ }).click();
  await page.getByRole("button", { name: "固定日程到工具栏" }).click();
  await expect.element(calendar).toBeVisible();

  await screen.getByTestId("plugin-sidebar-top-todo").click();
  await expect.element(page.getByTitle("待办")).toBeVisible();
  await page.frameLocator(page.getByTitle("待办")).getByText("todo-top-view").click();
  expect(document.querySelectorAll('[data-app-modal]').length).toBe(1);

  await page.getByRole("button", { name: "Close" }).click();
  await expect.element(page.getByTitle("待办")).not.toBeInTheDocument();

  await calendar.click();
  await expect.element(page.getByTestId("calendar-workspace")).toBeVisible();
  expect(document.querySelectorAll('[data-app-modal]').length).toBe(1);
});
