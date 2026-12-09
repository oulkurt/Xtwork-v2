import {
  BarChart3Icon,
  BookOpenIcon,
  CalendarIcon,
  ClockIcon,
  FolderIcon,
  GlobeIcon,
  InboxIcon,
  ListTodoIcon,
  PuzzleIcon,
  SparklesIcon,
  TerminalIcon,
} from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { isMacPlatform } from "../../lib/utils";
import { SidebarMenu, SidebarMenuButton, SidebarMenuItem, useSidebar } from "../ui/sidebar";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import {
  listPlugins,
  openPluginPanel,
  pluginsChangedEvent,
  type PluginSnapshot,
} from "./pluginClient";
import {
  pluginPanelKey,
  todoDockShortcutLabel,
  usePluginDockStore,
} from "./pluginDockStore";
import {
  partitionSidebarPlugins,
  type PluginSidebarPosition,
  type SidebarPluginEntry,
} from "./pluginSidebarModel";

export function PluginIcon({
  pluginId,
  iconKey,
  className,
}: {
  readonly pluginId: string;
  readonly iconKey?: string | undefined;
  readonly className?: string | undefined;
}) {
  if (
    pluginId === "todo" ||
    iconKey === "todo" ||
    iconKey === "list-todo" ||
    iconKey === "check-square"
  ) {
    return <ListTodoIcon className={className} />;
  }
  if (pluginId === "calendar" || iconKey === "calendar") {
    return <CalendarIcon className={className} />;
  }
  if (pluginId === "obsidian" || iconKey === "book-open" || iconKey === "obsidian") {
    return <BookOpenIcon className={className} />;
  }
  if (iconKey === "inbox") return <InboxIcon className={className} />;
  if (iconKey === "sparkles") return <SparklesIcon className={className} />;
  if (iconKey === "bar-chart" || iconKey === "chart") return <BarChart3Icon className={className} />;
  if (iconKey === "clock") return <ClockIcon className={className} />;
  if (iconKey === "folder") return <FolderIcon className={className} />;
  if (iconKey === "globe") return <GlobeIcon className={className} />;
  if (iconKey === "terminal") return <TerminalIcon className={className} />;
  return <PuzzleIcon className={className} />;
}

function useSidebarPluginEntries(
  position: PluginSidebarPosition,
): ReadonlyArray<SidebarPluginEntry> {
  const [entries, setEntries] = useState<ReadonlyArray<SidebarPluginEntry>>([]);

  const applyPlugins = useCallback(
    (plugins: ReadonlyArray<PluginSnapshot>) => {
      const partitioned = partitionSidebarPlugins(plugins);
      setEntries(position === "top" ? partitioned.top : partitioned.bottom);
    },
    [position],
  );

  const refresh = useCallback(
    async (signal?: AbortSignal) => {
      if (typeof window === "undefined" || !window.desktopBridge) return;
      try {
        const plugins = await listPlugins(signal);
        if (!signal?.aborted) {
          applyPlugins(plugins);
        }
      } catch {}
    },
    [applyPlugins],
  );

  useEffect(() => {
    if (typeof window === "undefined" || !window.desktopBridge) return;
    const controller = new AbortController();
    void refresh(controller.signal);

    const onChanged = (event: Event) => {
      const detail = (event as CustomEvent<{ plugins?: ReadonlyArray<PluginSnapshot> } | undefined>)
        .detail;
      if (Array.isArray(detail?.plugins)) {
        applyPlugins(detail.plugins);
        return;
      }
      void refresh();
    };

    window.addEventListener(pluginsChangedEvent, onChanged);
    return () => {
      controller.abort();
      window.removeEventListener(pluginsChangedEvent, onChanged);
    };
  }, [applyPlugins, refresh]);

  return entries;
}

function tooltipForPluginEntry(entry: SidebarPluginEntry, isMac: boolean): string {
  if (entry.pluginId === "todo") {
    return `${entry.title} (${todoDockShortcutLabel(isMac)})`;
  }
  return entry.title;
}

export function PluginSidebarTopSlot() {
  const entries = useSidebarPluginEntries("top");
  const { isMobile, setOpenMobile } = useSidebar();
  const dockOpen = usePluginDockStore((state) => state.dockOpen);
  const activeDockKey = usePluginDockStore((state) => state.activeDockKey);
  const modalPanel = usePluginDockStore((state) => state.modalPanel);
  const isMac = typeof navigator !== "undefined" && isMacPlatform(navigator.platform);

  if (typeof window === "undefined" || !window.desktopBridge || entries.length === 0) {
    return null;
  }

  return (
    <div
      data-testid="plugin-sidebar-top-slot"
      className="mb-2 border-b border-sidebar-border/45 pb-2"
    >
      <SidebarMenu>
        {entries.map((entry) => {
          const entryKey = pluginPanelKey(entry.pluginId, entry.viewId);
          const isActive =
            (dockOpen && activeDockKey === entryKey) ||
            (modalPanel !== null &&
              pluginPanelKey(modalPanel.pluginId, modalPanel.viewId) === entryKey);
          return (
            <SidebarMenuItem key={entryKey}>
              <SidebarMenuButton
                data-testid={`plugin-sidebar-top-${entry.pluginId}`}
                isActive={isActive}
                tooltip={tooltipForPluginEntry(entry, isMac)}
                onClick={() => {
                  if (isMobile) setOpenMobile(false);
                  openPluginPanel(entry.pluginId, entry.viewId, "auto", true);
                }}
              >
                <PluginIcon pluginId={entry.pluginId} iconKey={entry.iconKey} />
                <span className="min-w-0 flex-1 truncate">{entry.title}</span>
              </SidebarMenuButton>
            </SidebarMenuItem>
          );
        })}
      </SidebarMenu>
    </div>
  );
}

export function PluginSidebarBottomSlot() {
  const entries = useSidebarPluginEntries("bottom");
  const { isMobile, setOpenMobile } = useSidebar();
  const dockOpen = usePluginDockStore((state) => state.dockOpen);
  const activeDockKey = usePluginDockStore((state) => state.activeDockKey);
  const modalPanel = usePluginDockStore((state) => state.modalPanel);
  const isMac = typeof navigator !== "undefined" && isMacPlatform(navigator.platform);

  if (typeof window === "undefined" || !window.desktopBridge || entries.length === 0) {
    return null;
  }

  return (
    <>
      {entries.map((entry) => {
        const entryKey = pluginPanelKey(entry.pluginId, entry.viewId);
        const isActive =
          (dockOpen && activeDockKey === entryKey) ||
          (modalPanel !== null &&
            pluginPanelKey(modalPanel.pluginId, modalPanel.viewId) === entryKey);
        return (
          <SidebarMenuItem key={entryKey} className="shrink-0">
            <Tooltip>
              <TooltipTrigger
                render={
                  <SidebarMenuButton
                    data-testid={`plugin-sidebar-bottom-${entry.pluginId}`}
                    aria-label={entry.title}
                    isActive={isActive}
                    size="icon"
                    onClick={() => {
                      if (isMobile) setOpenMobile(false);
                      openPluginPanel(entry.pluginId, entry.viewId);
                    }}
                  >
                    <PluginIcon pluginId={entry.pluginId} iconKey={entry.iconKey} />
                  </SidebarMenuButton>
                }
              />
              <TooltipPopup side="top">{tooltipForPluginEntry(entry, isMac)}</TooltipPopup>
            </Tooltip>
          </SidebarMenuItem>
        );
      })}
    </>
  );
}

export function PluginSidebarSlots() {
  return <PluginSidebarBottomSlot />;
}
