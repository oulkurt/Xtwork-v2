import { applyAppearancePluginTheme, type AppearanceApplication } from "../../appearancePlugin";
import type { PluginSnapshot } from "./pluginClient";

let activeApplication: AppearanceApplication | null = null;
let activeKey: string | null = null;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isValidThemeManifest(
  value: unknown,
): value is { readonly id: string; readonly tokens: Readonly<Record<string, string>> } {
  if (!isRecord(value) || typeof value.id !== "string" || !isRecord(value.tokens)) {
    return false;
  }
  return Object.values(value.tokens).every((token) => typeof token === "string");
}

export function clearAppearancePluginTheme(): void {
  if (activeApplication !== null) {
    activeApplication.dispose();
    activeApplication = null;
  }
  activeKey = null;
}

export function syncAppearancePluginTheme(plugins: ReadonlyArray<PluginSnapshot>): void {
  if (typeof document === "undefined" || !document.documentElement?.style) return;
  const active = plugins.find(
    (plugin) => plugin.enabled && plugin.kind === "appearance" && isValidThemeManifest(plugin.theme),
  );
  if (!active || !isValidThemeManifest(active.theme)) {
    clearAppearancePluginTheme();
    return;
  }
  const nextKey = `${active.pluginId}:${active.revision ?? ""}:${JSON.stringify(active.theme)}`;
  if (nextKey === activeKey) return;
  clearAppearancePluginTheme();
  activeApplication = applyAppearancePluginTheme(document.documentElement, {
    pluginId: active.pluginId,
    kind: "appearance",
    theme: active.theme,
  });
  activeKey = nextKey;
}
