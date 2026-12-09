import type { PluginSnapshot, PluginViewDescriptor } from "./pluginClient";

export type PluginSidebarPosition = "top" | "bottom";
export type PluginDefaultSurface = "modal" | "right-panel";

export interface SidebarPluginEntry {
  readonly pluginId: string;
  readonly viewId: string;
  readonly title: string;
  readonly iconKey: string | undefined;
  readonly position: PluginSidebarPosition;
  readonly placement: string;
  readonly defaultSurface: PluginDefaultSurface;
}

export interface PartitionedSidebarPlugins {
  readonly top: ReadonlyArray<SidebarPluginEntry>;
  readonly bottom: ReadonlyArray<SidebarPluginEntry>;
  readonly all: ReadonlyArray<SidebarPluginEntry>;
}

const BUILTIN_ORDER = ["todo", "calendar", "obsidian"];

export const BUILTIN_PLUGIN_TITLES: Readonly<Record<string, string>> = {
  todo: "待办",
  calendar: "日程",
  obsidian: "Obsidian 笔记",
};

function pluginOrder(pluginId: string): number {
  const index = BUILTIN_ORDER.indexOf(pluginId);
  return index === -1 ? BUILTIN_ORDER.length : index;
}

export function resolveSidebarPosition(placement: string): PluginSidebarPosition | null {
  switch (placement) {
    case "sidebar-top":
    case "sidebar":
      return "top";
    case "sidebar-bottom":
    case "panel":
      return "bottom";
    default:
      return null;
  }
}

export function sidebarPlacementLabel(placement: string): string | null {
  const position = resolveSidebarPosition(placement);
  if (position === "top") return "边栏顶部";
  if (position === "bottom") return "边栏底部";
  return null;
}

export function resolveDefaultSurface(defaultSurface?: string): PluginDefaultSurface {
  return defaultSurface === "right-panel" ? "right-panel" : "modal";
}

export function defaultSurfaceLabel(defaultSurface?: string): string | null {
  return defaultSurface === "right-panel" ? "默认右侧并排" : null;
}

export function primaryInteractiveViewForPlugin(
  plugin: PluginSnapshot,
): (PluginViewDescriptor & { readonly position: PluginSidebarPosition }) | null {
  if (Array.isArray(plugin.views)) {
    for (const view of plugin.views) {
      const position = resolveSidebarPosition(view.placement);
      if (position !== null) {
        return { ...view, position };
      }
    }
  }
  if (plugin.view && (!plugin.views || plugin.views.length === 0)) {
    return {
      id: plugin.pluginId,
      title: plugin.name,
      placement: "sidebar-bottom",
      entry: "",
      position: "bottom",
    };
  }
  return null;
}

export function partitionSidebarPlugins(
  plugins: ReadonlyArray<PluginSnapshot>,
): PartitionedSidebarPlugins {
  const sorted = plugins.toSorted((left, right) => {
    const orderDiff = pluginOrder(left.pluginId) - pluginOrder(right.pluginId);
    return orderDiff !== 0 ? orderDiff : left.name.localeCompare(right.name);
  });

  const top: SidebarPluginEntry[] = [];
  const bottom: SidebarPluginEntry[] = [];

  for (const plugin of sorted) {
    if (!plugin.enabled) continue;
    const view = primaryInteractiveViewForPlugin(plugin);
    if (!view) continue;
    const entry: SidebarPluginEntry = {
      pluginId: plugin.pluginId,
      viewId: view.id,
      title: view.title || plugin.name,
      iconKey: plugin.icon,
      position: view.position,
      placement: view.placement,
      defaultSurface: resolveDefaultSurface(view.defaultSurface),
    };
    if (entry.position === "top") {
      top.push(entry);
    } else {
      bottom.push(entry);
    }
  }

  return {
    top,
    bottom,
    all: [...top, ...bottom],
  };
}
