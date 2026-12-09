import { describe, expect, it } from "vite-plus/test";
import type { PluginSnapshot } from "./pluginClient";
import {
  defaultSurfaceLabel,
  partitionSidebarPlugins,
  primaryInteractiveViewForPlugin,
  resolveDefaultSurface,
  resolveSidebarPosition,
  sidebarPlacementLabel,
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
  it("maps sidebar-top and sidebar to top, and sidebar-bottom and panel to bottom", () => {
    expect(resolveSidebarPosition("sidebar-top")).toBe("top");
    expect(resolveSidebarPosition("sidebar")).toBe("top");
    expect(resolveSidebarPosition("sidebar-bottom")).toBe("bottom");
    expect(resolveSidebarPosition("panel")).toBe("bottom");
    expect(resolveSidebarPosition("settings")).toBeNull();
    expect(resolveSidebarPosition("unknown")).toBeNull();

    expect(sidebarPlacementLabel("sidebar-top")).toBe("边栏顶部");
    expect(sidebarPlacementLabel("sidebar-bottom")).toBe("边栏底部");
    expect(sidebarPlacementLabel("panel")).toBe("边栏底部");
    expect(sidebarPlacementLabel("settings")).toBeNull();

    expect(resolveDefaultSurface("right-panel")).toBe("right-panel");
    expect(resolveDefaultSurface("modal")).toBe("modal");
    expect(resolveDefaultSurface(undefined)).toBe("modal");
    expect(defaultSurfaceLabel("right-panel")).toBe("默认右侧并排");
    expect(defaultSurfaceLabel("modal")).toBeNull();
  });

  it("partitions enabled plugins into top and bottom slots while preserving legacy view fallback", () => {
    const plugins: ReadonlyArray<PluginSnapshot> = [
      makePlugin({
        pluginId: "custom-top",
        name: "项目看板",
        source: "local",
        views: [{ id: "board", title: "项目看板", placement: "sidebar-top", entry: "ui/board.html" }],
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

    const partitioned = partitionSidebarPlugins(plugins);
    expect(partitioned.top.map((entry) => entry.pluginId)).toEqual(["todo", "custom-top"]);
    expect(partitioned.bottom.map((entry) => entry.pluginId)).toEqual([
      "calendar",
      "legacy-v1",
      "legacy-panel",
    ]);
    expect(primaryInteractiveViewForPlugin(plugins[6]!)).toBeNull();
  });
});
