import { useRouter } from "@tanstack/react-router";
import {
  ChevronLeftIcon,
  ChevronRightIcon,
  EllipsisIcon,
  EyeOffIcon,
  Maximize2Icon,
  PanelRightIcon,
  SettingsIcon,
  PinIcon,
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
import { useLayoutEffect, useRef, useState, type DragEvent } from "react";
import { cn, isMacPlatform } from "../../lib/utils";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { useSidebar } from "../ui/sidebar";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { getNextRovingIndex } from "../xtwork/useRovingTabIndex";
import { openPluginPanel, type PluginOpenSurface } from "./pluginClient";
import { pluginPanelKey, todoDockShortcutLabel, usePluginDockStore } from "./pluginDockStore";
import { toolbarLayout, type SidebarPluginEntry } from "./pluginSidebarModel";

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

const dragType = "application/x-xtwork-toolbar-plugin";
const feedbackClass =
  "focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring motion-safe:transition-transform motion-safe:duration-[130ms] motion-safe:ease-[cubic-bezier(.23,1,.32,1)] motion-safe:active:not-focus-visible:scale-[.97]";
const tileClass = cn(
  feedbackClass,
  "relative flex h-[54px] min-w-0 flex-1 cursor-pointer flex-col items-center justify-center gap-[5px] rounded-[10px] text-xs font-medium text-sidebar-foreground/85 select-none hover:bg-sidebar-row-hover",
  "aria-pressed:bg-primary/12 aria-pressed:font-semibold aria-pressed:text-primary aria-pressed:ring-1 aria-pressed:ring-inset aria-pressed:ring-primary/25 aria-pressed:before:absolute aria-pressed:before:bottom-0 aria-pressed:before:h-0.5 aria-pressed:before:w-4 aria-pressed:before:rounded-full aria-pressed:before:bg-current",
  "aria-expanded:bg-primary/12 aria-expanded:text-primary data-insert:after:pointer-events-none data-insert:after:absolute data-insert:after:inset-y-1 data-insert:after:w-0.5 data-insert:after:rounded-full data-insert:after:bg-primary data-[insert=before]:after:-left-[3px] data-[insert=after]:after:-right-[3px]",
);
const menuItemClass = cn(
  feedbackClass,
  "flex min-h-[34px] w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left text-[13px] hover:bg-accent focus-visible:bg-accent disabled:cursor-default disabled:opacity-40 [&>svg]:size-4",
);
const moveClass = cn(menuItemClass, "flex-1 justify-center gap-1");
const popupClass = "rounded-xl transition-[scale,opacity] duration-[140ms] motion-reduce:transition-none motion-reduce:data-starting-style:scale-100 motion-reduce:data-ending-style:scale-100 [&>[data-slot=popover-viewport]]:p-1.5";

export function PluginSidebarTopSlot() {
  const router = useRouter({ warn: false });
  const { isMobile, setOpenMobile } = useSidebar();
  const catalog = usePluginDockStore((state) => state.catalog);
  const order = usePluginDockStore((state) => state.toolbarOrder);
  const hidden = usePluginDockStore((state) => state.hiddenPlugins);
  const setHidden = usePluginDockStore((state) => state.setPluginHidden);
  const movePlugin = usePluginDockStore((state) => state.movePlugin);
  const activeKey = usePluginDockStore((state) => (state.dockOpen ? state.activeDockKey : null));
  const modalPanel = usePluginDockStore((state) => state.modalPanel);
  const dockAvailable = usePluginDockStore((state) => state.dockHostAvailable);
  const toolbar = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(240);
  const [focusIndex, setFocusIndex] = useState(0);
  const [moreOpen, setMoreOpen] = useState(false);
  const [seenPlugins, setSeenPlugins] = useState<ReadonlyArray<string>>(() => order);
  const [context, setContext] = useState<{
    entry: SidebarPluginEntry;
    anchor: HTMLButtonElement;
  } | null>(null);
  const dragged = useRef<string | null>(null);
  const [drop, setDrop] = useState<{ id: string; after: boolean } | null>(null);
  const { visible, more, pinned } = toolbarLayout(catalog, order, hidden, width);
  const hasNewTools = more.some(
    (entry) => !seenPlugins.includes(entry.pluginId) && !hidden.includes(entry.pluginId),
  );
  const count = visible.length + Number(more.length > 0);
  const tabStop = Math.min(focusIndex, count - 1);
  const hasEntries = catalog.length > 0;
  const isMac = typeof navigator !== "undefined" && isMacPlatform(navigator.platform);

  useLayoutEffect(() => {
    const node = toolbar.current;
    if (!node) return;
    setWidth(node.clientWidth);
    const observer = new ResizeObserver(([size]) => {
      if (size) setWidth(size.contentRect.width);
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, [hasEntries]);

  if (typeof window === "undefined" || !window.desktopBridge || !hasEntries) return null;

  function isActive(entry: SidebarPluginEntry) {
    return (
      activeKey === pluginPanelKey(entry.pluginId, entry.viewId) ||
      modalPanel?.pluginId === entry.pluginId
    );
  }

  function open(entry: SidebarPluginEntry, surface: PluginOpenSurface = "auto") {
    setMoreOpen(false);
    setContext(null);
    if (isMobile) setOpenMobile(false);
    openPluginPanel(entry.pluginId, entry.viewId, surface, surface === "auto");
  }

  function pin(id: string) {
    const afterPin = toolbarLayout(
      catalog,
      order,
      hidden.filter((key) => key !== id),
      width,
    );
    const last = afterPin.visible.at(-1);
    if (last && order.indexOf(id) > order.indexOf(last.pluginId)) {
      movePlugin(id, last.pluginId, false);
    } else {
      setHidden(id, false);
    }
    setMoreOpen(false);
  }

  const selectedIndex = pinned.findIndex((entry) => entry.pluginId === context?.entry.pluginId);
  function moveAdjacent(direction: number) {
    const neighbor = pinned[selectedIndex + direction];
    if (!context || !neighbor) return;
    movePlugin(context.entry.pluginId, neighbor.pluginId, direction > 0);
    setContext(null);
  }

  function dragProps(id: string, vertical = false) {
    function placement(event: DragEvent<HTMLElement>) {
      const rect = event.currentTarget.getBoundingClientRect();
      const after = vertical
        ? event.clientY >= rect.top + rect.height / 2
        : event.clientX >= rect.left + rect.width / 2;
      const source = dragged.current;
      if (!source || source === id) return null;
      const neighbor = order[order.indexOf(id) + (after ? 1 : -1)];
      if (source === neighbor && !hidden.includes(source)) return null;
      return { id, after };
    }

    function finish() {
      dragged.current = null;
      setDrop(null);
    }

    return {
      draggable: true,
      "data-insert": drop?.id === id ? (drop.after ? "after" : "before") : undefined,
      onDragStart(event: DragEvent<HTMLElement>) {
        dragged.current = id;
        event.dataTransfer.effectAllowed = "move";
        event.dataTransfer.setData(dragType, id);
      },
      onDragOver(event: DragEvent<HTMLElement>) {
        if (!dragged.current) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = "move";
        const next = placement(event);
        setDrop((current) =>
          current?.id === next?.id && current?.after === next?.after ? current : next,
        );
      },
      onDragLeave(event: DragEvent<HTMLElement>) {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDrop(null);
      },
      onDragEnd: finish,
      onDrop(event: DragEvent<HTMLElement>) {
        const from = dragged.current;
        if (!from || event.dataTransfer.getData(dragType) !== from) return;
        event.preventDefault();
        const target = placement(event);
        finish();
        if (!target) return;
        movePlugin(from, id, target.after);
        setMoreOpen(false);
      },
    };
  }

  return (
    <>
      <div
        ref={toolbar}
        role="toolbar"
        aria-label="插件工具栏"
        data-testid="plugin-sidebar-top-slot"
        className="mb-1.5 flex gap-1 border-b border-sidebar-border pb-[13px]"
        onKeyDown={(event) => {
          if (
            event.altKey ||
            event.metaKey ||
            event.ctrlKey ||
            !event.currentTarget.contains(event.target as Node)
          )
            return;
          const next = getNextRovingIndex(tabStop, count, event.key);
          if (next === null) return;
          event.preventDefault();
          toolbar.current?.querySelectorAll<HTMLButtonElement>("button")[next]?.focus();
        }}
      >
        {visible.map((entry, index) => (
          <Tooltip key={entry.pluginId}>
            <TooltipTrigger
              render={
                <button
                  type="button"
                  {...dragProps(entry.pluginId)}
                  data-testid={`plugin-sidebar-top-${entry.pluginId}`}
                  aria-label={entry.title}
                  aria-pressed={isActive(entry)}
                  tabIndex={index === tabStop ? 0 : -1}
                  onFocus={() => setFocusIndex(index)}
                  className={tileClass}
                  onClick={() => open(entry)}
                  onKeyDown={(event) => {
                    if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
                      event.preventDefault();
                      setContext({ entry, anchor: event.currentTarget });
                    }
                  }}
                  onContextMenu={(event) => {
                    event.preventDefault();
                    setContext({ entry, anchor: event.currentTarget });
                  }}
                >
                  <PluginIcon
                    pluginId={entry.pluginId}
                    iconKey={entry.iconKey}
                    className="size-[19px]"
                  />
                  <span className="max-w-full truncate">{entry.shortTitle}</span>
                </button>
              }
            />
            <TooltipPopup side="bottom">
              {entry.title}
              {entry.pluginId === "todo" && ` (${todoDockShortcutLabel(isMac)})`}
            </TooltipPopup>
          </Tooltip>
        ))}
        {more.length > 0 && (
          <Popover
            open={moreOpen}
            onOpenChange={(next) => {
              setMoreOpen(next);
              if (next) setSeenPlugins(order);
            }}
          >
            <PopoverTrigger
              aria-label={`更多工具，${more.length} 个`}
              tabIndex={tabStop === visible.length ? 0 : -1}
              onFocus={() => setFocusIndex(visible.length)}
              className={tileClass}
              aria-pressed={more.some(isActive)}
            >
              <EllipsisIcon className="size-[19px]" />
              <span>
                更多 <span className="tabular-nums">{more.length}</span>
              </span>
              {hasNewTools && (
                <span className="absolute top-1 right-1 size-1.5 rounded-full bg-primary" />
              )}
            </PopoverTrigger>
            <PopoverPopup
              aria-label="更多工具"
              align="end"
              padding="compact"
              className={cn(popupClass, "w-56")}
            >
              <div className="max-h-[60vh] overflow-y-auto">
                {more.map((entry) => (
                  <div
                    key={entry.pluginId}
                    {...dragProps(entry.pluginId, true)}
                    className={cn(
                      "relative flex items-center rounded-md data-insert:after:pointer-events-none data-insert:after:absolute data-insert:after:inset-x-1 data-insert:after:h-0.5 data-insert:after:rounded-full data-insert:after:bg-primary data-[insert=before]:after:top-0 data-[insert=after]:after:bottom-0",
                      isActive(entry) && "bg-primary/12 text-primary ring-1 ring-inset ring-primary/25",
                    )}
                  >
                    <button
                      type="button"
                      className={cn(menuItemClass, "min-w-0 flex-1")}
                      onClick={() => open(entry)}
                    >
                      <PluginIcon
                        pluginId={entry.pluginId}
                        iconKey={entry.iconKey}
                        className="size-4 shrink-0"
                      />
                      <span className="truncate">{entry.title}</span>
                      {hidden.includes(entry.pluginId) && (
                        <span className="ml-auto shrink-0 text-muted-foreground">已隐藏</span>
                      )}
                    </button>
                    <button
                      type="button"
                      title="固定到工具栏"
                      aria-label={`固定${entry.title}到工具栏`}
                      className={cn(feedbackClass, "cursor-pointer rounded-md p-2 text-muted-foreground hover:bg-accent hover:text-foreground")}
                      onClick={() => pin(entry.pluginId)}
                    >
                      <PinIcon className="size-3.5" />
                    </button>
                  </div>
                ))}
              </div>
            </PopoverPopup>
          </Popover>
        )}
      </div>
      {context && (
        <Popover
          open
          onOpenChange={(isOpen) => {
            if (!isOpen) setContext(null);
          }}
        >
          <PopoverPopup
            aria-label={context.entry.title}
            anchor={context.anchor}
            align="start"
            padding="compact"
            className={cn(popupClass, "w-44")}
          >
            {dockAvailable && (
              <button
                type="button"
                className={menuItemClass}
                onClick={() => open(context.entry, "right-panel")}
              >
                <PanelRightIcon />
                在右侧并排打开
              </button>
            )}
            <button
              type="button"
              className={menuItemClass}
              onClick={() => open(context.entry, "modal")}
            >
              <Maximize2Icon />
              在大窗打开
            </button>
            <div className="my-1 flex border-y border-border py-1">
              <button type="button" className={moveClass} disabled={selectedIndex <= 0} onClick={() => moveAdjacent(-1)}>
                <ChevronLeftIcon />
                左移
              </button>
              <button
                type="button"
                className={moveClass}
                disabled={selectedIndex === pinned.length - 1}
                onClick={() => moveAdjacent(1)}
              >
                右移
                <ChevronRightIcon />
              </button>
            </div>
            <button
              type="button"
              className={menuItemClass}
              onClick={() => {
                setHidden(context.entry.pluginId, true);
                setContext(null);
              }}
            >
              <EyeOffIcon />
              从工具栏隐藏
            </button>
            {router && (
              <button
                type="button"
                className={menuItemClass}
                onClick={() => {
                  setContext(null);
                  if (isMobile) setOpenMobile(false);
                  void router.navigate({ to: "/settings/plugins" });
                }}
              >
                <SettingsIcon />
                插件设置
              </button>
            )}
          </PopoverPopup>
        </Popover>
      )}
    </>
  );
}
