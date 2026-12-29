import { lazy, Suspense } from "react";
import type { PluginPanelRef } from "./pluginDockStore";
import { PluginViewFrame } from "./PluginViewFrame";

const CalendarWorkspace = lazy(() =>
  import("../planning/CalendarWorkspace").then((module) => ({
    default: module.CalendarWorkspace,
  })),
);
const VaultView = lazy(() =>
  import("../vault/VaultView").then((module) => ({
    default: module.VaultView,
  })),
);

export function PluginSurfaceContent({
  panel,
  docked = false,
  active = true,
  pointerEventsDisabled = false,
  onEscape,
}: {
  readonly panel: PluginPanelRef;
  readonly docked?: boolean;
  readonly active?: boolean;
  readonly pointerEventsDisabled?: boolean | undefined;
  readonly onEscape?: (() => void) | undefined;
}) {
  if (panel.pluginId === "calendar") {
    return (
      <Suspense fallback={null}>
        <CalendarWorkspace docked={docked} active={active} />
      </Suspense>
    );
  }
  if (panel.pluginId === "obsidian") {
    return (
      <Suspense fallback={null}>
        <VaultView />
      </Suspense>
    );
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
