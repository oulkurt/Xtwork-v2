import { CalendarWorkspace } from "../planning/CalendarWorkspace";
import { VaultView } from "../vault/VaultView";
import type { PluginPanelRef } from "./pluginDockStore";
import { PluginViewFrame } from "./PluginViewFrame";

export function PluginSurfaceContent({
  panel,
  pointerEventsDisabled = false,
  onEscape,
}: {
  readonly panel: PluginPanelRef;
  readonly pointerEventsDisabled?: boolean | undefined;
  readonly onEscape?: (() => void) | undefined;
}) {
  if (panel.pluginId === "calendar") {
    return <CalendarWorkspace />;
  }
  if (panel.pluginId === "obsidian") {
    return <VaultView />;
  }
  return (
    <PluginViewFrame
      pluginId={panel.pluginId}
      viewId={panel.viewId}
      title={panel.title}
      pointerEventsDisabled={pointerEventsDisabled}
      onEscape={onEscape}
    />
  );
}
