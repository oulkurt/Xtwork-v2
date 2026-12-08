import { useEffect, useState } from "react";
import {
  dispatchPlanningChanged,
  dispatchPlanningRemindersDue,
  type ActivePlanningReminder,
} from "../planning/calendarClient";
import { PlanningReminderRail } from "../planning/PlanningReminderRail";
import { dispatchVaultChanged } from "../vault/vaultClient";
import { clearAppearancePluginTheme, syncAppearancePluginTheme } from "./appearanceSync";
import {
  acquirePluginEventStream,
  dispatchPluginsChanged,
  dispatchPluginViewsNotify,
  listPlugins,
  pluginsChangedEvent,
  type PluginSnapshot,
} from "./pluginClient";
import { registerPluginContextKinds } from "./pluginContext";

function extractPluginsPayload(data: unknown): ReadonlyArray<PluginSnapshot> | null {
  if (
    typeof data === "object" &&
    data !== null &&
    "plugins" in data &&
    Array.isArray((data as { plugins: unknown }).plugins)
  ) {
    return (data as { plugins: ReadonlyArray<PluginSnapshot> }).plugins;
  }
  if (typeof window === "undefined" || !window.desktopBridge) {
    return null;
  }

  return <PlanningReminderRail enabled={calendarEnabled} />;
}

function registerKindsFromPlugins(plugins: ReadonlyArray<PluginSnapshot>): void {
  const kinds = plugins.flatMap((plugin) =>
    plugin.enabled && Array.isArray(plugin.contextKinds)
      ? plugin.contextKinds.map((entry) => entry.kind)
      : [],
  );
  registerPluginContextKinds(kinds);
}

export function PluginRuntimeSync() {
  const [calendarEnabled, setCalendarEnabled] = useState(false);

  useEffect(() => {
    if (typeof window === "undefined" || !window.desktopBridge) return;
    const controller = new AbortController();

    const applyAndRegister = (plugins: ReadonlyArray<PluginSnapshot>) => {
      syncAppearancePluginTheme(plugins);
      registerKindsFromPlugins(plugins);
      setCalendarEnabled(plugins.some((plugin) => plugin.pluginId === "calendar" && plugin.enabled));
    };

    const loadPlugins = async () => {
      try {
        const plugins = await listPlugins(controller.signal);
        if (!controller.signal.aborted) {
          applyAndRegister(plugins);
        }
      } catch {}
    };

    void loadPlugins();

    const unsubscribeStream = acquirePluginEventStream((event) => {
      if (event.event === "plugin.snapshotChanged") {
        const plugins = extractPluginsPayload(event.data);
        if (plugins !== null) {
          applyAndRegister(plugins);
          dispatchPluginsChanged(plugins);
        } else {
          void loadPlugins().then(() => {
            if (!controller.signal.aborted) dispatchPluginsChanged();
          });
        }
        return;
      }
      if (event.event === "plugin.viewsNotify") {
        const pluginId =
          typeof event.data === "object" &&
          event.data !== null &&
          typeof (event.data as { pluginId?: unknown }).pluginId === "string"
            ? (event.data as { pluginId: string }).pluginId
            : undefined;
        dispatchPluginViewsNotify(pluginId);
        return;
      }
      if (event.event === "planning.changed") {
        const resources =
          typeof event.data === "object" &&
          event.data !== null &&
          Array.isArray((event.data as { resources?: unknown }).resources)
            ? (event.data as { resources: ReadonlyArray<string> }).resources
            : ["calendar_events", "reminders"];
        dispatchPlanningChanged(resources);
        return;
      }
      if (event.event === "planning.reminderDue") {
        const reminders =
          typeof event.data === "object" &&
          event.data !== null &&
          Array.isArray((event.data as { reminders?: unknown }).reminders)
            ? (event.data as { reminders: ReadonlyArray<ActivePlanningReminder> }).reminders
            : [];
        if (reminders.length > 0) {
          dispatchPlanningRemindersDue(reminders);
        }
        return;
      }
      if (event.event === "vault.changed") {
        dispatchVaultChanged();
      }
    });

    const onPluginsChanged = (event: Event) => {
      const detail = (event as CustomEvent<{ plugins?: ReadonlyArray<PluginSnapshot> } | undefined>)
        .detail;
      if (Array.isArray(detail?.plugins)) {
        applyAndRegister(detail.plugins);
        return;
      }
      void loadPlugins();
    };

    window.addEventListener(pluginsChangedEvent, onPluginsChanged);
    return () => {
      controller.abort();
      unsubscribeStream();
      window.removeEventListener(pluginsChangedEvent, onPluginsChanged);
      clearAppearancePluginTheme();
    };
  }, []);

  if (typeof window === "undefined" || !window.desktopBridge) {
    return null;
  }

  return <PlanningReminderRail enabled={calendarEnabled} />;
}
