import { useEffect, useState } from "react";
import {
  dispatchPlanningChanged,
  dispatchPlanningRemindersDue,
  type ActivePlanningReminder,
} from "../planning/calendarClient";
import { PlanningReminderRail } from "../planning/PlanningReminderRail";
import { dispatchVaultChanged, vaultQuoteToChatEvent } from "../vault/vaultClient";
import { clearAppearancePluginTheme, syncAppearancePluginTheme } from "./appearanceSync";
import {
  acquirePluginEventStream,
  dispatchPluginsChanged,
  dispatchPluginViewsNotify,
  listPlugins,
  openPluginPanelEvent,
  pluginsChangedEvent,
  toggleTodoDockEvent,
  type PluginOpenSurface,
  type PluginSnapshot,
} from "./pluginClient";
import { registerPluginContextKinds } from "./pluginContext";
import {
  defaultDockTargetEntry,
  pluginPanelKey,
  usePluginDockStore,
} from "./pluginDockStore";
import { PluginModalHost } from "./PluginModalHost";
import { BUILTIN_PLUGIN_TITLES } from "./pluginSidebarModel";
import { PluginSurfaceContent } from "./PluginSurfaceContent";

function extractPluginsPayload(data: unknown): ReadonlyArray<PluginSnapshot> | null {
  if (
    typeof data === "object" &&
    data !== null &&
    "plugins" in data &&
    Array.isArray((data as { plugins: unknown }).plugins)
  ) {
    return (data as { plugins: ReadonlyArray<PluginSnapshot> }).plugins;
  }
  return null;
}

function registerKindsFromPlugins(plugins: ReadonlyArray<PluginSnapshot>): void {
  const kinds = plugins.flatMap((plugin) =>
    plugin.enabled && Array.isArray(plugin.contextKinds)
      ? plugin.contextKinds.map((entry) => entry.kind)
      : [],
  );
  registerPluginContextKinds(kinds);
}

function insertQuoteIntoActiveComposer(noteRelativePath: string, text: string): void {
  const snippet = `> 引用自 ${noteRelativePath}:\n> ${text.replace(/\r?\n/g, "\n> ")}\n\n`;
  const composer = document.querySelector<HTMLElement>(".composer-tiptap[contenteditable='true']");
  if (!composer) {
    void navigator.clipboard?.writeText(snippet).catch(() => {});
    return;
  }
  composer.focus();
  const selection = window.getSelection();
  if (selection) {
    const range = document.createRange();
    range.selectNodeContents(composer);
    range.collapse(false);
    selection.removeAllRanges();
    selection.addRange(range);
  }
  document.execCommand("insertText", false, snippet);
}

export function PluginRuntimeSync() {
  const [calendarEnabled, setCalendarEnabled] = useState(false);
  const modalPanel = usePluginDockStore((state) => state.modalPanel);
  const dockHostAvailable = usePluginDockStore((state) => state.dockHostAvailable);
  const closeModal = usePluginDockStore((state) => state.closeModal);
  const dockModalToRightPanel = usePluginDockStore((state) => state.dockModalToRightPanel);

  useEffect(() => {
    if (typeof window === "undefined" || !window.desktopBridge) return;
    const controller = new AbortController();

    const applyAndRegister = (plugins: ReadonlyArray<PluginSnapshot>) => {
      syncAppearancePluginTheme(plugins);
      registerKindsFromPlugins(plugins);
      setCalendarEnabled(plugins.some((plugin) => plugin.pluginId === "calendar" && plugin.enabled));
      usePluginDockStore.getState().syncCatalog(plugins);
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
            ? ((event.data as { resources: ReadonlyArray<string> }).resources)
            : ["calendar_events", "reminders"];
        dispatchPlanningChanged(resources);
        return;
      }
      if (event.event === "planning.reminderDue") {
        const reminders =
          typeof event.data === "object" &&
          event.data !== null &&
          Array.isArray((event.data as { reminders?: unknown }).reminders)
            ? ((event.data as { reminders: ReadonlyArray<ActivePlanningReminder> }).reminders)
            : [];
        if (reminders.length > 0) dispatchPlanningRemindersDue(reminders);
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

    const onOpenPanel = (event: Event) => {
      const detail = (
        event as CustomEvent<
          { pluginId?: string; viewId?: string; surface?: PluginOpenSurface; toggle?: boolean } | undefined
        >
      ).detail;
      const targetPluginId = detail?.pluginId;
      if (!targetPluginId) return;
      const store = usePluginDockStore.getState();
      const found = store.catalog.find(
        (entry) =>
          entry.pluginId === targetPluginId &&
          (detail?.viewId === undefined || entry.viewId === detail.viewId),
      );
      const panel = found
        ? {
            pluginId: found.pluginId,
            viewId: found.viewId,
            title: found.title,
            iconKey: found.iconKey,
          }
        : {
            pluginId: targetPluginId,
            viewId: detail?.viewId ?? targetPluginId,
            title: BUILTIN_PLUGIN_TITLES[targetPluginId] ?? targetPluginId,
          };
      const requestedSurface = detail?.surface ?? "auto";
      const targetSurface =
        requestedSurface === "auto" ? (found?.defaultSurface ?? "modal") : requestedSurface;
      if (targetSurface === "right-panel" && store.dockHostAvailable) {
        if (detail?.toggle) {
          store.toggleInDock(panel);
        } else {
          store.openInDock(panel);
        }
      } else {
        store.openInModal(panel);
      }
    };

    const onToggleTodoDock = () => {
      const store = usePluginDockStore.getState();
      const target = defaultDockTargetEntry(store.catalog);
      if (!target) return;
      const panel = {
        pluginId: target.pluginId,
        viewId: target.viewId,
        title: target.title,
        iconKey: target.iconKey,
      };
      if (store.dockHostAvailable) {
        store.toggleInDock(panel);
        return;
      }
      const modalKey = store.modalPanel
        ? pluginPanelKey(store.modalPanel.pluginId, store.modalPanel.viewId)
        : null;
      if (modalKey === pluginPanelKey(panel.pluginId, panel.viewId)) {
        store.closeModal();
      } else {
        store.openInModal(panel);
      }
    };

    const onVaultQuote = (event: Event) => {
      const detail = (
        event as CustomEvent<{ noteRelativePath?: string; text?: string } | undefined>
      ).detail;
      if (!detail?.noteRelativePath || !detail.text) return;
      usePluginDockStore.getState().closeModal();
      window.setTimeout(() => {
        insertQuoteIntoActiveComposer(detail.noteRelativePath!, detail.text!);
      }, 60);
    };

    window.addEventListener(pluginsChangedEvent, onPluginsChanged);
    window.addEventListener(openPluginPanelEvent, onOpenPanel);
    window.addEventListener(toggleTodoDockEvent, onToggleTodoDock);
    window.addEventListener(vaultQuoteToChatEvent, onVaultQuote);
    return () => {
      controller.abort();
      unsubscribeStream();
      window.removeEventListener(pluginsChangedEvent, onPluginsChanged);
      window.removeEventListener(openPluginPanelEvent, onOpenPanel);
      window.removeEventListener(toggleTodoDockEvent, onToggleTodoDock);
      window.removeEventListener(vaultQuoteToChatEvent, onVaultQuote);
      clearAppearancePluginTheme();
    };
  }, []);

  if (typeof window === "undefined" || !window.desktopBridge) {
    return null;
  }

  return (
    <>
      <PluginModalHost
        open={modalPanel !== null}
        label={modalPanel?.title ?? ""}
        title={modalPanel?.title ?? ""}
        onOpenChange={(open) => {
          if (!open) closeModal();
        }}
        onDockToRightPanel={dockHostAvailable ? dockModalToRightPanel : undefined}
      >
        {modalPanel ? (
          <PluginSurfaceContent
            key={pluginPanelKey(modalPanel.pluginId, modalPanel.viewId)}
            panel={modalPanel}
          />
        ) : null}
      </PluginModalHost>
      <PlanningReminderRail enabled={calendarEnabled} />
    </>
  );
}
