import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";
import { resolveStorage } from "../../lib/storage";
import type { PluginSnapshot } from "./pluginClient";
import { BUILTIN_PLUGIN_TITLES, sidebarPlugins, type SidebarPluginEntry } from "./pluginSidebarModel";

export interface PluginPanelRef {
  readonly pluginId: string;
  readonly viewId: string;
  readonly title: string;
  readonly iconKey?: string | undefined;
}

export function pluginPanelKey(pluginId: string, viewId: string): string {
  return `${pluginId}:${viewId}`;
}

export function todoDockShortcutLabel(isMac: boolean): string {
  return isMac ? "⌘⌥K" : "Ctrl+Alt+K";
}

export function isTodoDockShortcutEvent(
  event: Pick<
    KeyboardEvent,
    "key" | "code" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey" | "isComposing" | "defaultPrevented"
  >,
  isMac: boolean,
): boolean {
  if (event.defaultPrevented || event.isComposing) return false;
  if (!event.altKey || event.shiftKey) return false;
  const modMatch = isMac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
  if (!modMatch) return false;
  return event.code === "KeyK" || event.key.toLowerCase() === "k";
}

export function defaultDockTargetEntry(
  catalog: ReadonlyArray<SidebarPluginEntry>,
): SidebarPluginEntry | null {
  return (
    catalog.find((entry) => entry.pluginId === "todo") ??
    catalog.find((entry) => entry.defaultSurface === "right-panel") ??
    catalog[0] ??
    null
  );
}

interface PluginDockStoreState {
  toolbarOrder: ReadonlyArray<string>;
  hiddenPlugins: ReadonlyArray<string>;
  setPluginHidden: (id: string, hidden: boolean) => void;
  movePlugin: (id: string, targetId: string, after: boolean) => void;
  catalog: ReadonlyArray<SidebarPluginEntry>;
  dockHostAvailable: boolean;
  dockOpen: boolean;
  dockTabs: ReadonlyArray<PluginPanelRef>;
  activeDockKey: string | null;
  warmDockKeys: ReadonlyArray<string>;
  modalPanel: PluginPanelRef | null;
  dockActivationTick: number;
  calendarFocusDay: number | null;
  setDockHostAvailable: (available: boolean) => void;
  syncCatalog: (plugins: ReadonlyArray<PluginSnapshot>) => void;
  openInDock: (panel: PluginPanelRef) => void;
  toggleInDock: (panel: PluginPanelRef) => void;
  activateDockTab: (key: string) => void;
  closeDockTab: (key: string) => void;
  closeDock: () => void;
  openInModal: (panel: PluginPanelRef) => void;
  closeModal: () => void;
  popOutActiveToModal: () => void;
  dockModalToRightPanel: () => void;
  yieldDockToThreadPanel: () => void;
}

const PLUGIN_DOCK_STORAGE_KEY = "xtwork:plugin-dock:v1";

function appendUniqueKey(keys: ReadonlyArray<string>, key: string): ReadonlyArray<string> {
  return keys.includes(key) ? keys : [...keys, key];
}

function upsertTab(
  tabs: ReadonlyArray<PluginPanelRef>,
  panel: PluginPanelRef,
): ReadonlyArray<PluginPanelRef> {
  const targetKey = pluginPanelKey(panel.pluginId, panel.viewId);
  const existing = tabs.findIndex((tab) => pluginPanelKey(tab.pluginId, tab.viewId) === targetKey);
  if (existing === -1) {
    return [...tabs, panel];
  }
  const current = tabs[existing]!;
  if (current.title === panel.title && current.iconKey === panel.iconKey) {
    return tabs;
  }
  const next = [...tabs];
  next[existing] = panel;
  return next;
}

function sanitizePersistedTab(raw: unknown): PluginPanelRef | null {
  if (typeof raw !== "object" || raw === null) return null;
  const record = raw as Record<string, unknown>;
  if (
    typeof record.pluginId !== "string" ||
    record.pluginId.length === 0 ||
    typeof record.viewId !== "string" ||
    record.viewId.length === 0 ||
    typeof record.title !== "string" ||
    record.title.length === 0
  ) {
    return null;
  }
  return {
    pluginId: record.pluginId,
    viewId: record.viewId,
    title: record.title,
    ...(typeof record.iconKey === "string" ? { iconKey: record.iconKey } : {}),
  };
}

export const usePluginDockStore = create<PluginDockStoreState>()(
  persist(
    (set, get) => ({
      catalog: [],
      toolbarOrder: Object.keys(BUILTIN_PLUGIN_TITLES),
      hiddenPlugins: [],
      setPluginHidden: (id, hidden) =>
        set((state) => ({
          hiddenPlugins: hidden
            ? appendUniqueKey(state.hiddenPlugins, id)
            : state.hiddenPlugins.filter((key) => key !== id),
        })),
      movePlugin: (id, targetId, after) =>
        set((state) => {
          if (!state.toolbarOrder.includes(id)) return state;
          const toolbarOrder = state.toolbarOrder.filter((key) => key !== id);
          const targetIndex = toolbarOrder.indexOf(targetId);
          if (targetIndex < 0) return state;
          toolbarOrder.splice(targetIndex + Number(after), 0, id);
          return {
            toolbarOrder,
            hiddenPlugins: state.hiddenPlugins.filter((key) => key !== id),
          };
        }),
      dockHostAvailable: false,
      dockOpen: false,
      dockTabs: [],
      activeDockKey: null,
      warmDockKeys: [],
      modalPanel: null,
      dockActivationTick: 0,
      calendarFocusDay: null,
      setDockHostAvailable: (available) =>
        set((state) => (state.dockHostAvailable === available ? state : { dockHostAvailable: available })),
      syncCatalog: (plugins) =>
        set((state) => {
          const catalog = sidebarPlugins(plugins);
          const toolbarOrder = Array.from(new Set([
            ...state.toolbarOrder,
            ...catalog.map((entry) => entry.pluginId),
          ]));
          catalog.sort((a, b) => toolbarOrder.indexOf(a.pluginId) - toolbarOrder.indexOf(b.pluginId));
          const byKey = new Map<string, SidebarPluginEntry>();
          const byPlugin = new Map<string, SidebarPluginEntry>();
          for (const entry of catalog) {
            byKey.set(pluginPanelKey(entry.pluginId, entry.viewId), entry);
            if (!byPlugin.has(entry.pluginId)) {
              byPlugin.set(entry.pluginId, entry);
            }
          }
          const resolvePanel = (panel: PluginPanelRef): PluginPanelRef | null => {
            const matched =
              byKey.get(pluginPanelKey(panel.pluginId, panel.viewId)) ??
              byPlugin.get(panel.pluginId);
            if (!matched) return null;
            return {
              pluginId: matched.pluginId,
              viewId: matched.viewId,
              title: matched.title,
              iconKey: matched.iconKey,
            };
          };
          const seen = new Set<string>();
          const dockTabs: PluginPanelRef[] = [];
          for (const tab of state.dockTabs) {
            const resolved = resolvePanel(tab);
            if (!resolved) continue;
            const key = pluginPanelKey(resolved.pluginId, resolved.viewId);
            if (seen.has(key)) continue;
            seen.add(key);
            dockTabs.push(resolved);
          }
          const validKeys = new Set(dockTabs.map((tab) => pluginPanelKey(tab.pluginId, tab.viewId)));
          const activeDockKey =
            state.activeDockKey && validKeys.has(state.activeDockKey)
              ? state.activeDockKey
              : dockTabs.length > 0
                ? pluginPanelKey(dockTabs[0]!.pluginId, dockTabs[0]!.viewId)
                : null;
          const dockOpen = state.dockOpen && activeDockKey !== null;
          const warmBase = state.warmDockKeys.filter((key) => validKeys.has(key));
          const warmDockKeys =
            dockOpen && activeDockKey ? appendUniqueKey(warmBase, activeDockKey) : warmBase;
          const modalPanel = state.modalPanel ? resolvePanel(state.modalPanel) : null;
          return {
            catalog,
            toolbarOrder,
            dockTabs,
            activeDockKey,
            dockOpen,
            warmDockKeys,
            modalPanel,
          };
        }),
      openInDock: (panel) =>
        set((state) => {
          const key = pluginPanelKey(panel.pluginId, panel.viewId);
          const dockTabs = upsertTab(state.dockTabs, panel);
          const modalKey = state.modalPanel
            ? pluginPanelKey(state.modalPanel.pluginId, state.modalPanel.viewId)
            : null;
          return {
            dockTabs,
            activeDockKey: key,
            dockOpen: true,
            warmDockKeys: appendUniqueKey(state.warmDockKeys, key),
            modalPanel: modalKey === key ? null : state.modalPanel,
            dockActivationTick: state.dockActivationTick + 1,
          };
        }),
      toggleInDock: (panel) => {
        const state = get();
        const key = pluginPanelKey(panel.pluginId, panel.viewId);
        if (state.dockOpen && state.activeDockKey === key) {
          set({ dockOpen: false });
          return;
        }
        state.openInDock(panel);
      },
      activateDockTab: (key) =>
        set((state) => {
          const exists = state.dockTabs.some(
            (tab) => pluginPanelKey(tab.pluginId, tab.viewId) === key,
          );
          if (!exists) return state;
          const modalKey = state.modalPanel
            ? pluginPanelKey(state.modalPanel.pluginId, state.modalPanel.viewId)
            : null;
          return {
            activeDockKey: key,
            dockOpen: true,
            warmDockKeys: appendUniqueKey(state.warmDockKeys, key),
            modalPanel: modalKey === key ? null : state.modalPanel,
            dockActivationTick: state.dockActivationTick + 1,
          };
        }),
      closeDockTab: (key) =>
        set((state) => {
          const index = state.dockTabs.findIndex(
            (tab) => pluginPanelKey(tab.pluginId, tab.viewId) === key,
          );
          if (index === -1) return state;
          const dockTabs = state.dockTabs.filter((_, i) => i !== index);
          const warmDockKeys = state.warmDockKeys.filter((k) => k !== key);
          if (dockTabs.length === 0) {
            return {
              dockTabs: [],
              activeDockKey: null,
              dockOpen: false,
              warmDockKeys: [],
            };
          }
          const nextIndex = Math.min(index, dockTabs.length - 1);
          const activeDockKey =
            state.activeDockKey === key
              ? pluginPanelKey(dockTabs[nextIndex]!.pluginId, dockTabs[nextIndex]!.viewId)
              : state.activeDockKey;
          return {
            dockTabs,
            activeDockKey,
            warmDockKeys:
              state.dockOpen && activeDockKey
                ? appendUniqueKey(warmDockKeys, activeDockKey)
                : warmDockKeys,
          };
        }),
      closeDock: () =>
        set((state) => (state.dockOpen ? { dockOpen: false } : state)),
      openInModal: (panel) =>
        set((state) => {
          const key = pluginPanelKey(panel.pluginId, panel.viewId);
          return {
            modalPanel: panel,
            dockOpen: state.dockOpen && state.activeDockKey === key ? false : state.dockOpen,
          };
        }),
      closeModal: () =>
        set((state) => (state.modalPanel === null ? state : { modalPanel: null })),
      popOutActiveToModal: () =>
        set((state) => {
          const active = state.dockTabs.find(
            (tab) => pluginPanelKey(tab.pluginId, tab.viewId) === state.activeDockKey,
          );
          if (!active) return state;
          return {
            modalPanel: active,
            dockOpen: false,
          };
        }),
      dockModalToRightPanel: () => {
        const current = get().modalPanel;
        if (!current) return;
        get().openInDock(current);
      },
      yieldDockToThreadPanel: () =>
        set((state) => (state.dockOpen ? { dockOpen: false } : state)),
    }),
    {
      name: PLUGIN_DOCK_STORAGE_KEY,
      version: 1,
      storage: createJSONStorage(() =>
        resolveStorage(typeof window !== "undefined" ? window.localStorage : undefined),
      ),
      partialize: (state) => ({
        toolbarOrder: state.toolbarOrder,
        hiddenPlugins: state.hiddenPlugins,
        dockOpen: state.dockOpen,
        dockTabs: state.dockTabs,
        activeDockKey: state.activeDockKey,
      }),
      merge: (persisted, current) => {
        const record =
          typeof persisted === "object" && persisted !== null
            ? (persisted as Record<string, unknown>)
            : {};
        const ids = (value: unknown): string[] =>
          Array.isArray(value) ? value.filter((id): id is string => typeof id === "string") : [];
        const dockTabs = Array.isArray(record.dockTabs)
          ? record.dockTabs
              .map(sanitizePersistedTab)
              .filter((tab): tab is PluginPanelRef => tab !== null)
          : [];
        const validKeys = new Set(dockTabs.map((tab) => pluginPanelKey(tab.pluginId, tab.viewId)));
        const activeDockKey =
          typeof record.activeDockKey === "string" && validKeys.has(record.activeDockKey)
            ? record.activeDockKey
            : dockTabs.length > 0
              ? pluginPanelKey(dockTabs[0]!.pluginId, dockTabs[0]!.viewId)
              : null;
        const dockOpen = record.dockOpen === true && activeDockKey !== null;
        return {
          ...current,
          toolbarOrder: Array.from(new Set([...ids(record.toolbarOrder), ...current.toolbarOrder])),
          hiddenPlugins: ids(record.hiddenPlugins),
          dockTabs,
          activeDockKey,
          dockOpen,
          warmDockKeys: dockOpen && activeDockKey ? [activeDockKey] : [],
        };
      },
    },
  ),
);
