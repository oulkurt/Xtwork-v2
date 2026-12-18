import type { PluginSnapshot, PluginViewDescriptor } from "./pluginClient";

export interface SidebarPluginEntry {
  readonly pluginId: string;
  readonly viewId: string;
  readonly title: string;
  readonly shortTitle: string;
  readonly iconKey: string | undefined;
  readonly defaultSurface: "modal" | "right-panel";
}

export const BUILTIN_PLUGIN_TITLES: Readonly<Record<string, string>> = {
  todo: "待办",
  calendar: "日程",
  obsidian: "笔记",
};

const toolbarPlacements = new Set(["sidebar", "sidebar-top", "sidebar-bottom", "panel"]);

export function defaultSurfaceLabel(defaultSurface?: string): string | null {
  return defaultSurface === "right-panel" ? "默认右侧并排" : null;
}

export function primaryInteractiveViewForPlugin(plugin: PluginSnapshot): PluginViewDescriptor | null {
  if (plugin.views?.length) {
    return plugin.views.find((view) => toolbarPlacements.has(view.placement)) ?? null;
  }
  if (!plugin.view) return null;
  return { id: plugin.pluginId, title: plugin.name, placement: "sidebar", entry: "" };
}

export function sidebarPlugins(plugins: ReadonlyArray<PluginSnapshot>): SidebarPluginEntry[] {
  const entries: SidebarPluginEntry[] = [];
  for (const plugin of plugins) {
    if (!plugin.enabled) continue;
    const view = primaryInteractiveViewForPlugin(plugin);
    if (!view) continue;
    const title = view.title || plugin.name;
    entries.push({
      pluginId: plugin.pluginId,
      viewId: view.id,
      title,
      shortTitle: view.shortTitle?.trim() || title,
      iconKey: plugin.icon,
      defaultSurface: view.defaultSurface ?? "modal",
    });
  }
  return entries;
}

export function toolbarLayout(
  catalog: ReadonlyArray<SidebarPluginEntry>,
  order: ReadonlyArray<string>,
  hidden: ReadonlyArray<string>,
  width: number,
) {
  const capacity = Math.max(1, Math.floor((width + 4) / 52));
  const byId = new Map(catalog.map((entry) => [entry.pluginId, entry]));
  const sorted = order.flatMap((id) => byId.get(id) ?? []);
  const pinned = sorted.filter((entry) => !hidden.includes(entry.pluginId));
  const showMore = sorted.length > pinned.length || pinned.length > capacity;
  const visible = pinned.slice(0, showMore ? capacity - 1 : capacity);
  const more = sorted.filter((entry) => !visible.includes(entry));
  return { visible, more, pinned };
}
