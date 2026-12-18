import { describe, expect, it } from "vite-plus/test";
import type { PluginSnapshot } from "./pluginClient";
import {
  defaultSurfaceLabel,
  sidebarPlugins,
  toolbarLayout,
  primaryInteractiveViewForPlugin,
} from "./pluginSidebarModel";

function makePlugin(overrides: Partial<PluginSnapshot> & { readonly pluginId: string; readonly name: string }): PluginSnapshot {
  return {
    version: "1.0.0",
    kind: "functional",
    source: "builtin",
    enabled: true,
    state: "running",
    capabilities: [],
    grantedCapabilities: [],
    pendingCapabilities: [],
    tools: [],
    view: true,
    ...overrides,
  };
}

describe("pluginSidebarModel", () => {
  it("labels docked plugins", () => {
    expect(defaultSurfaceLabel("right-panel")).toBe("默认右侧并排");
    expect(defaultSurfaceLabel("modal")).toBeNull();
  });

  it("unifies old placements, skips disabled and settings views, and reserves room for hidden tools", () => {
    const plugins: ReadonlyArray<PluginSnapshot> = [
      makePlugin({
        pluginId: "custom-top",
        name: "项目看板",
        source: "local",
        views: [{ id: "board", title: "项目看板", shortTitle: "看板", placement: "sidebar-top", entry: "ui/board.html" }],
      }),
      makePlugin({
        pluginId: "todo",
        name: "待办",
        views: [{ id: "todo", title: "待办", placement: "sidebar-top", entry: "ui/todo.html" }],
      }),
      makePlugin({
        pluginId: "calendar",
        name: "日程",
        views: [{ id: "calendar", title: "日程", placement: "sidebar-bottom", entry: "ui/calendar.html" }],
      }),
      makePlugin({
        pluginId: "legacy-panel",
        name: "旧面板",
        source: "local",
        views: [{ id: "main", title: "旧面板", placement: "panel", entry: "ui/main.html" }],
      }),
      makePlugin({
        pluginId: "legacy-v1",
        name: "兼容插件",
        source: "local",
        view: true,
      }),
      makePlugin({
        pluginId: "disabled-top",
        name: "已停用",
        enabled: false,
        views: [{ id: "main", title: "已停用", placement: "sidebar-top", entry: "ui/main.html" }],
      }),
      makePlugin({
        pluginId: "settings-only",
        name: "仅设置",
        views: [{ id: "cfg", title: "仅设置", placement: "settings", entry: "ui/cfg.html" }],
      }),
    ];

    const entries = sidebarPlugins(plugins);
    const order = ["todo", "calendar", "custom-top", "legacy-panel", "legacy-v1"];
    expect(entries).toHaveLength(5);
    const layout = toolbarLayout(entries, order, [], 240);
    expect(layout.visible.map((entry) => entry.shortTitle)).toEqual(["待办", "日程", "看板"]);
    expect(layout.more.map((entry) => entry.pluginId)).toEqual(["legacy-panel", "legacy-v1"]);
    expect(toolbarLayout(entries, order, [], 304).more).toHaveLength(0);
    expect(toolbarLayout(entries, order, ["todo"], 304).more.map((entry) => entry.pluginId)).toEqual(["todo"]);
    expect(toolbarLayout(entries, order, order, 240).more).toHaveLength(5);
    expect(primaryInteractiveViewForPlugin(plugins[6]!)).toBeNull();
  });
});
