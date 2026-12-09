import { beforeEach, describe, expect, it } from "vite-plus/test";
import type { PluginSnapshot } from "./pluginClient";
import {
  defaultDockTargetEntry,
  isTodoDockShortcutEvent,
  pluginPanelKey,
  todoDockShortcutLabel,
  usePluginDockStore,
} from "./pluginDockStore";

function makePlugin(
  overrides: Partial<PluginSnapshot> & { readonly pluginId: string; readonly name: string },
): PluginSnapshot {
  return {
    version: "1.0.0",
    kind: "functional",
    source: "builtin",
    enabled: true,
    state: "running",
    capabilities: ["storage"],
    grantedCapabilities: ["storage"],
    pendingCapabilities: [],
    tools: [],
    view: true,
    ...overrides,
  };
}

describe("pluginDockStore", () => {
  beforeEach(() => {
    usePluginDockStore.setState({
      catalog: [],
      dockHostAvailable: false,
      dockOpen: false,
      dockTabs: [],
      activeDockKey: null,
      warmDockKeys: [],
      modalPanel: null,
      dockActivationTick: 0,
    });
  });

  it("matches mod+alt+k without colliding with voice shortcuts", () => {
    const base = {
      key: "k",
      code: "KeyK",
      metaKey: false,
      ctrlKey: false,
      altKey: false,
      shiftKey: false,
      isComposing: false,
      defaultPrevented: false,
    };

    expect(isTodoDockShortcutEvent({ ...base, metaKey: true, altKey: true }, true)).toBe(true);
    expect(isTodoDockShortcutEvent({ ...base, ctrlKey: true, altKey: true }, false)).toBe(true);
    expect(todoDockShortcutLabel(true)).toBe("⌘⌥K");
    expect(todoDockShortcutLabel(false)).toBe("Ctrl+Alt+K");

    expect(
      isTodoDockShortcutEvent({ ...base, key: "Meta", code: "MetaRight", metaKey: true }, true),
    ).toBe(false);
    expect(
      isTodoDockShortcutEvent({ ...base, key: " ", code: "Space", altKey: true }, true),
    ).toBe(false);
    expect(
      isTodoDockShortcutEvent(
        { ...base, key: "m", code: "KeyM", metaKey: true, shiftKey: true },
        true,
      ),
    ).toBe(false);
    expect(
      isTodoDockShortcutEvent(
        { ...base, key: "d", code: "KeyD", metaKey: true, shiftKey: true },
        true,
      ),
    ).toBe(false);
    expect(
      isTodoDockShortcutEvent({ ...base, metaKey: true, altKey: true, shiftKey: true }, true),
    ).toBe(false);
  });

  it("manages docked tabs, warm keep-alive keys, modal pop-out, and catalog pruning", () => {
    const todo = makePlugin({
      pluginId: "todo",
      name: "待办",
      views: [
        {
          id: "todo",
          title: "待办",
          placement: "sidebar-top",
          defaultSurface: "right-panel",
          entry: "ui/todo.html",
        },
      ],
    });
    const aiBoard = makePlugin({
      pluginId: "ai-board",
      name: "AI 看板",
      source: "local",
      views: [
        {
          id: "board",
          title: "AI 看板",
          placement: "sidebar-top",
          defaultSurface: "right-panel",
          entry: "ui/board.html",
        },
      ],
    });

    const store = usePluginDockStore.getState();
    store.syncCatalog([todo, aiBoard]);
    expect(defaultDockTargetEntry(usePluginDockStore.getState().catalog)?.pluginId).toBe("todo");

    store.openInDock({ pluginId: "todo", viewId: "todo", title: "待办" });
    expect(usePluginDockStore.getState().dockOpen).toBe(true);
    expect(usePluginDockStore.getState().activeDockKey).toBe(pluginPanelKey("todo", "todo"));
    expect(usePluginDockStore.getState().warmDockKeys).toEqual(["todo:todo"]);

    store.yieldDockToThreadPanel();
    expect(usePluginDockStore.getState().dockOpen).toBe(false);
    expect(usePluginDockStore.getState().warmDockKeys).toEqual(["todo:todo"]);

    store.toggleInDock({ pluginId: "todo", viewId: "todo", title: "待办" });
    expect(usePluginDockStore.getState().dockOpen).toBe(true);

    store.popOutActiveToModal();
    expect(usePluginDockStore.getState().dockOpen).toBe(false);
    expect(usePluginDockStore.getState().modalPanel?.pluginId).toBe("todo");

    store.dockModalToRightPanel();
    expect(usePluginDockStore.getState().modalPanel).toBeNull();
    expect(usePluginDockStore.getState().dockOpen).toBe(true);

    store.openInDock({ pluginId: "ai-board", viewId: "board", title: "AI 看板" });
    expect(usePluginDockStore.getState().dockTabs.map((t) => t.pluginId)).toEqual([
      "todo",
      "ai-board",
    ]);

    store.syncCatalog([todo, { ...aiBoard, enabled: false }]);
    expect(usePluginDockStore.getState().dockTabs.map((t) => t.pluginId)).toEqual(["todo"]);
    expect(usePluginDockStore.getState().activeDockKey).toBe("todo:todo");
  });
});
