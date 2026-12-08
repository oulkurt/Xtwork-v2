import { BookOpenIcon, CalendarIcon, ListTodoIcon, PuzzleIcon } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { CalendarWorkspace } from "../planning/CalendarWorkspace";
import { SidebarMenuButton, SidebarMenuItem } from "../ui/sidebar";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { vaultQuoteToChatEvent } from "../vault/vaultClient";
import { VaultView } from "../vault/VaultView";
import {
  listPlugins,
  openPluginPanelEvent,
  pluginsChangedEvent,
  type PluginSnapshot,
  type PluginViewDescriptor,
} from "./pluginClient";
import { PluginModalHost } from "./PluginModalHost";
import { PluginViewFrame } from "./PluginViewFrame";

interface PanelPluginEntry {
  readonly pluginId: string;
  readonly viewId: string;
  readonly title: string;
  readonly iconKey: string | undefined;
}

const BUILTIN_ORDER = ["todo", "calendar", "obsidian"];
const BUILTIN_TITLES: Readonly<Record<string, string>> = {
  todo: "待办",
  calendar: "日程",
  obsidian: "Obsidian 笔记",
};

function pluginOrder(pluginId: string): number {
  const index = BUILTIN_ORDER.indexOf(pluginId);
  return index === -1 ? BUILTIN_ORDER.length : index;
}

function panelViewForPlugin(plugin: PluginSnapshot): PluginViewDescriptor | null {
  if (!plugin.enabled) return null;
  const panelView = plugin.views?.find((view) => view.placement === "panel");
  if (panelView) return panelView;
  if (plugin.view && (!plugin.views || plugin.views.length === 0)) {
    return {
      id: plugin.pluginId,
      title: plugin.name,
      placement: "panel",
      entry: "",
    };
  }
  return null;
}

function PluginIcon({ pluginId, iconKey }: { readonly pluginId: string; readonly iconKey?: string | undefined }) {
  if (pluginId === "todo" || iconKey === "todo" || iconKey === "list-todo") {
    return <ListTodoIcon />;
  }
  if (pluginId === "calendar" || iconKey === "calendar") {
    return <CalendarIcon />;
  }
  if (pluginId === "obsidian" || iconKey === "book-open" || iconKey === "obsidian") {
    return <BookOpenIcon />;
  }
  return <PuzzleIcon />;
}

function toPanelEntries(plugins: ReadonlyArray<PluginSnapshot>): ReadonlyArray<PanelPluginEntry> {
  return plugins
    .toSorted((left, right) => {
      const orderDiff = pluginOrder(left.pluginId) - pluginOrder(right.pluginId);
      return orderDiff !== 0 ? orderDiff : left.name.localeCompare(right.name);
    })
    .flatMap((plugin) => {
      const view = panelViewForPlugin(plugin);
      if (!view) return [];
      return [
        {
          pluginId: plugin.pluginId,
          viewId: view.id,
          title: view.title || plugin.name,
          iconKey: plugin.icon,
        },
      ];
    });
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

export function PluginSidebarSlots() {
  const [entries, setEntries] = useState<ReadonlyArray<PanelPluginEntry>>([]);
  const entriesRef = useRef(entries);
  const [activePanel, setActivePanel] = useState<PanelPluginEntry | null>(null);

  const refresh = useCallback(async (signal?: AbortSignal) => {
    if (typeof window === "undefined" || !window.desktopBridge) return;
    try {
      const plugins = await listPlugins(signal);
      if (!signal?.aborted) {
        const nextEntries = toPanelEntries(plugins);
        entriesRef.current = nextEntries;
        setEntries(nextEntries);
        setActivePanel((current) => {
          if (!current) return null;
          return nextEntries.find((entry) => entry.pluginId === current.pluginId) ?? null;
        });
      }
    } catch {}
  }, []);

  useEffect(() => {
    if (typeof window === "undefined" || !window.desktopBridge) return;
    const controller = new AbortController();
    void refresh(controller.signal);

    const onChanged = (event: Event) => {
      const detail = (event as CustomEvent<{ plugins?: ReadonlyArray<PluginSnapshot> } | undefined>)
        .detail;
      if (Array.isArray(detail?.plugins)) {
        const nextEntries = toPanelEntries(detail.plugins);
        entriesRef.current = nextEntries;
        setEntries(nextEntries);
        setActivePanel((current) => {
          if (!current) return null;
          return nextEntries.find((entry) => entry.pluginId === current.pluginId) ?? null;
        });
        return;
      }
      void refresh();
    };

    const onOpenPanel = (event: Event) => {
      const detail = (event as CustomEvent<{ pluginId?: string; viewId?: string } | undefined>)
        .detail;
      const targetPluginId = detail?.pluginId;
      if (!targetPluginId) return;
      const found = entriesRef.current.find(
        (entry) =>
          entry.pluginId === targetPluginId &&
          (detail?.viewId === undefined || entry.viewId === detail.viewId),
      );
      if (found) {
        setActivePanel(found);
      } else {
        setActivePanel({
          pluginId: targetPluginId,
          viewId: detail?.viewId ?? targetPluginId,
          title: BUILTIN_TITLES[targetPluginId] ?? targetPluginId,
          iconKey: targetPluginId,
        });
      }
    };

    const onVaultQuote = (event: Event) => {
      const detail = (
        event as CustomEvent<{ noteRelativePath?: string; text?: string } | undefined>
      ).detail;
      if (!detail?.noteRelativePath || !detail.text) return;
      setActivePanel(null);
      window.setTimeout(() => {
        insertQuoteIntoActiveComposer(detail.noteRelativePath!, detail.text!);
      }, 60);
    };

    window.addEventListener(pluginsChangedEvent, onChanged);
    window.addEventListener(openPluginPanelEvent, onOpenPanel);
    window.addEventListener(vaultQuoteToChatEvent, onVaultQuote);
    return () => {
      controller.abort();
      window.removeEventListener(pluginsChangedEvent, onChanged);
      window.removeEventListener(openPluginPanelEvent, onOpenPanel);
      window.removeEventListener(vaultQuoteToChatEvent, onVaultQuote);
    };
  }, [refresh]);

  if (typeof window === "undefined" || !window.desktopBridge) {
    return null;
  }

  return (
    <>
      {entries.map((entry) => (
        <SidebarMenuItem key={`${entry.pluginId}:${entry.viewId}`} className="shrink-0">
          <Tooltip>
            <TooltipTrigger
              render={
                <SidebarMenuButton
                  aria-label={entry.title}
                  size="icon"
                  onClick={() => setActivePanel(entry)}
                >
                  <PluginIcon pluginId={entry.pluginId} iconKey={entry.iconKey} />
                </SidebarMenuButton>
              }
            />
            <TooltipPopup side="top">{entry.title}</TooltipPopup>
          </Tooltip>
        </SidebarMenuItem>
      ))}
      <PluginModalHost
        open={activePanel !== null}
        label={activePanel?.title ?? ""}
        title={activePanel?.title ?? ""}
        onOpenChange={(open) => {
          if (!open) setActivePanel(null);
        }}
      >
        {activePanel ? (
          activePanel.pluginId === "calendar" ? (
            <CalendarWorkspace />
          ) : activePanel.pluginId === "obsidian" ? (
            <VaultView />
          ) : (
            <PluginViewFrame
              key={`${activePanel.pluginId}:${activePanel.viewId}`}
              pluginId={activePanel.pluginId}
              viewId={activePanel.viewId}
              title={activePanel.title}
            />
          )
        ) : null}
      </PluginModalHost>
    </>
  );
}
