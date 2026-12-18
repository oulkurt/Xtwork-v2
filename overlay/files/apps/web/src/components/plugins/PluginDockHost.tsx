import { useGT } from "gt-react";
import { CheckIcon, Maximize2Icon, PlusIcon, XIcon } from "lucide-react";
import { type CSSProperties, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { isElectron } from "../../env";
import { useMediaQuery } from "../../hooks/useMediaQuery";
import { usePreviewPanelInlineSize } from "../../hooks/usePreviewPanelInlineSize";
import { RESIZABLE_WIDTH_PROPERTY } from "../../hooks/useResizableWidth";
import { isEditableFocused } from "../../lib/editableFocus";
import { cn, isMacPlatform } from "../../lib/utils";
import { usePanelAnimationSettings } from "../../panelAnimations";
import { RIGHT_PANEL_INLINE_LAYOUT_MEDIA_QUERY } from "../../rightPanelLayout";
import { RightPanelResizeHandle } from "../preview/RightPanelResizeHandle";
import { RightPanelSheet } from "../RightPanelSheet";
import { Button } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { PanelTabCloseButton } from "../ui/panel-tab-close-button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import "../xtwork/xtworkMotion.css";
import { handleRovingKeyDown } from "../xtwork/useRovingTabIndex";
import { useScrollEdgeFade } from "../xtwork/useScrollEdgeFade";
import { dispatchToggleTodoDock } from "./pluginClient";
import {
  isTodoDockShortcutEvent,
  pluginPanelKey,
  usePluginDockStore,
} from "./pluginDockStore";
import { PluginIcon } from "./PluginSidebarSlots";
import { PluginSurfaceContent } from "./PluginSurfaceContent";

const PLUGIN_DOCK_WIDTH_STORAGE_KEY = "xtwork:plugin-dock-width";
const PLUGIN_DOCK_DEFAULT_WIDTH = 480;
const OVERLAY_BLOCKING_SELECTORS = [
  '[role="dialog"]',
  "[data-app-modal]",
  '[data-slot="dialog-popup"]:is([data-open],[data-ending-style])',
  '[data-slot="alert-dialog-popup"]:is([data-open],[data-ending-style])',
  '[data-slot="command-dialog-popup"]:is([data-open],[data-ending-style])',
  '[data-slot="menu-popup"]:is([data-open],[data-ending-style])',
  '[data-slot="select-popup"]:is([data-open],[data-ending-style])',
  '[data-slot="popover-popup"]:is([data-open],[data-ending-style])',
  '[data-slot="combobox-popup"]:is([data-open],[data-ending-style])',
].join(",");

export function PluginDockHost({
  container,
  available = true,
}: {
  readonly container?: HTMLElement | null | undefined;
  readonly available?: boolean | undefined;
}) {
  const gt = useGT();
  const useSheet = useMediaQuery(RIGHT_PANEL_INLINE_LAYOUT_MEDIA_QUERY);
  const { active: panelAnimationsActive, durationMs: panelAnimationDurationMs } =
    usePanelAnimationSettings();
  const catalog = usePluginDockStore((state) => state.catalog);
  const dockOpen = usePluginDockStore((state) => state.dockOpen);
  const dockTabs = usePluginDockStore((state) => state.dockTabs);
  const activeDockKey = usePluginDockStore((state) => state.activeDockKey);
  const warmDockKeys = usePluginDockStore((state) => state.warmDockKeys);
  const modalPanel = usePluginDockStore((state) => state.modalPanel);
  const setDockHostAvailable = usePluginDockStore((state) => state.setDockHostAvailable);
  const openInDock = usePluginDockStore((state) => state.openInDock);
  const activateDockTab = usePluginDockStore((state) => state.activateDockTab);
  const closeDockTab = usePluginDockStore((state) => state.closeDockTab);
  const closeDock = usePluginDockStore((state) => state.closeDock);
  const popOutActiveToModal = usePluginDockStore((state) => state.popOutActiveToModal);

  const [isResizing, setIsResizing] = useState(false);
  const hostRef = useRef<HTMLElement | null>(null);
  const prefersReducedMotion = useMediaQuery("(prefers-reduced-motion: reduce)");
  const tabStripFade = useScrollEdgeFade<HTMLDivElement>();

  const activeTab =
    dockTabs.find((tab) => pluginPanelKey(tab.pluginId, tab.viewId) === activeDockKey) ??
    dockTabs[0] ??
    null;
  const dockVisible = available && dockOpen && activeTab !== null;
  const modalKey = modalPanel ? pluginPanelKey(modalPanel.pluginId, modalPanel.viewId) : null;
  const animatePanel = panelAnimationsActive && !prefersReducedMotion && !isResizing;
  const [visualOpen, setVisualOpen] = useState(false);

  useEffect(() => {
    if (!animatePanel) {
      setVisualOpen(dockVisible);
      return;
    }
    if (dockVisible) {
      const frame = requestAnimationFrame(() => setVisualOpen(true));
      return () => cancelAnimationFrame(frame);
    }
    setVisualOpen(false);
    return undefined;
  }, [dockVisible, animatePanel]);

  const mountedTabs = dockTabs.filter((tab) => {
    const key = pluginPanelKey(tab.pluginId, tab.viewId);
    if (key === modalKey) return false;
    return warmDockKeys.includes(key) || (dockVisible && key === activeDockKey);
  });

  const inlineSize = usePreviewPanelInlineSize({
    enabled: !useSheet && dockVisible,
    container,
    widthStorageKey: PLUGIN_DOCK_WIDTH_STORAGE_KEY,
    defaultWidth: PLUGIN_DOCK_DEFAULT_WIDTH,
  });

  useEffect(() => {
    setDockHostAvailable(available);
    return () => {
      setDockHostAvailable(false);
    };
  }, [available, setDockHostAvailable]);

  useEffect(() => {
    if (!isResizing) return;
    const stop = () => setIsResizing(false);
    window.addEventListener("blur", stop);
    return () => window.removeEventListener("blur", stop);
  }, [isResizing]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const isMac = isMacPlatform(navigator.platform);
    const onKeyDown = (event: KeyboardEvent) => {
      if (isTodoDockShortcutEvent(event, isMac)) {
        event.preventDefault();
        event.stopPropagation();
        dispatchToggleTodoDock();
        return;
      }
      if (event.key !== "Escape" || !dockVisible || event.defaultPrevented || event.isComposing) {
        return;
      }
      if (isEditableFocused(event.target)) return;
      if (document.querySelector(OVERLAY_BLOCKING_SELECTORS)) return;
      event.preventDefault();
      closeDock();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [dockVisible, closeDock]);

  useLayoutEffect(() => {
    const node = hostRef.current;
    if (!node) return;
    node.toggleAttribute("inert", !dockVisible);
  }, [dockVisible]);

  const attachHost = useCallback(
    (node: HTMLElement | null) => {
      hostRef.current = node;
      if (!node) return;
      return inlineSize.observeRow(node);
    },
    [inlineSize.observeRow],
  );

  const resizeHandlers = {
    ref: inlineSize.handlers.ref,
    onPointerDown: (event: Parameters<typeof inlineSize.handlers.onPointerDown>[0]) => {
      setIsResizing(true);
      inlineSize.handlers.onPointerDown(event);
    },
    onPointerMove: inlineSize.handlers.onPointerMove,
    onPointerUp: (event: Parameters<typeof inlineSize.handlers.onPointerUp>[0]) => {
      setIsResizing(false);
      inlineSize.handlers.onPointerUp(event);
    },
    onPointerCancel: (event: Parameters<typeof inlineSize.handlers.onPointerCancel>[0]) => {
      setIsResizing(false);
      inlineSize.handlers.onPointerCancel(event);
    },
    onLostPointerCapture: (event: Parameters<typeof inlineSize.handlers.onLostPointerCapture>[0]) => {
      setIsResizing(false);
      inlineSize.handlers.onLostPointerCapture(event);
    },
  };

  if (typeof window === "undefined" || !window.desktopBridge) {
    return null;
  }

  if (!dockVisible && mountedTabs.length === 0) {
    return null;
  }

  const ownsDesktopTitleBar = isElectron && !useSheet;

  const panelBody = (
    <div className="flex h-full min-h-0 min-w-0 flex-1 flex-col bg-background">
      <div
        data-plugin-dock-header=""
        className={cn(
          "flex h-[var(--workspace-topbar-height)] min-h-[var(--workspace-topbar-height)] shrink-0 items-center gap-1 border-b border-border/70 pl-2",
          ownsDesktopTitleBar
            ? "drag-region pr-[calc(0.5rem+var(--mygo-titlebar-inset-right,0px))] wco:pr-(--workspace-native-controls-inset)"
            : "pr-2",
        )}
      >
        <div className="flex min-w-0 flex-1 items-center gap-1 [-webkit-app-region:no-drag]">
          <div
            ref={tabStripFade.ref}
            role="tablist"
            aria-label="插件面板标签"
            data-fade-start={tabStripFade.canScrollStart ? "true" : "false"}
            data-fade-end={tabStripFade.canScrollEnd ? "true" : "false"}
            className="xtwork-scroll-fade flex min-w-0 flex-1 items-center gap-1 overflow-x-auto"
          >
            {dockTabs.map((tab) => {
              const key = pluginPanelKey(tab.pluginId, tab.viewId);
              const active = activeTab !== null && pluginPanelKey(activeTab.pluginId, activeTab.viewId) === key;
              return (
                <div
                  key={key}
                  role="tab"
                  aria-selected={active}
                  tabIndex={active ? 0 : -1}
                  data-plugin-dock-tab={tab.pluginId}
                  data-active-tab={active ? "true" : "false"}
                  className={cn(
                    "group/tab inline-flex h-7 max-w-44 shrink-0 cursor-pointer items-center gap-1.5 rounded-(--control-radius) px-2 text-xs font-medium transition-colors",
                    active
                      ? "bg-accent text-foreground"
                      : "text-muted-foreground hover:bg-accent/50 hover:text-foreground",
                  )}
                  onClick={() => activateDockTab(key)}
                  onKeyDown={(event) => {
                    const index = dockTabs.findIndex(
                      (candidate) => pluginPanelKey(candidate.pluginId, candidate.viewId) === key,
                    );
                    if (
                      handleRovingKeyDown(event, index, dockTabs.length, (nextIndex) => {
                        const nextTab = dockTabs[nextIndex];
                        if (nextTab) {
                          activateDockTab(pluginPanelKey(nextTab.pluginId, nextTab.viewId));
                        }
                      })
                    ) {
                      return;
                    }
                    if (event.key === "Enter" || event.key === " ") {
                      event.preventDefault();
                      activateDockTab(key);
                      return;
                    }
                    if (event.key === "Delete" || event.key === "Backspace") {
                      event.preventDefault();
                      closeDockTab(key);
                    }
                  }}
                  onAuxClick={(event) => {
                    if (event.button !== 1) return;
                    event.preventDefault();
                    closeDockTab(key);
                  }}
                >
                  <PanelTabCloseButton
                    label={`关闭 ${tab.title}`}
                    onClick={() => closeDockTab(key)}
                  >
                    <PluginIcon pluginId={tab.pluginId} iconKey={tab.iconKey} className="size-3 shrink-0" />
                  </PanelTabCloseButton>
                  <span className="min-w-0 truncate">{tab.title}</span>
                </div>
              );
            })}
          </div>
          {catalog.length > 0 ? (
            <Menu>
              <MenuTrigger
                render={
                  <Button
                    aria-label="添加插件面板"
                    data-testid="plugin-dock-add-btn"
                    className="shrink-0"
                    size="icon-xs"
                    variant="ghost-muted"
                  />
                }
              >
                <PlusIcon className="size-3.5" />
              </MenuTrigger>
              <MenuPopup align="start" side="bottom" sideOffset={6}>
                {catalog.map((entry) => {
                  const key = pluginPanelKey(entry.pluginId, entry.viewId);
                  const opened = dockTabs.some(
                    (tab) => pluginPanelKey(tab.pluginId, tab.viewId) === key,
                  );
                  return (
                    <MenuItem
                      key={key}
                      onClick={() =>
                        openInDock({
                          pluginId: entry.pluginId,
                          viewId: entry.viewId,
                          title: entry.title,
                          iconKey: entry.iconKey,
                        })
                      }
                    >
                      <PluginIcon pluginId={entry.pluginId} iconKey={entry.iconKey} className="size-3.5 shrink-0" />
                      <span className="min-w-0 flex-1 truncate">{entry.title}</span>
                      {opened ? <CheckIcon className="size-3.5 shrink-0 text-muted-foreground" /> : null}
                    </MenuItem>
                  );
                })}
              </MenuPopup>
            </Menu>
          ) : null}
        </div>
        <div className="flex shrink-0 items-center gap-0.5 [-webkit-app-region:no-drag]">
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  size="icon-xs"
                  variant="ghost"
                  aria-label="在大窗中打开"
                  data-testid="plugin-dock-popout-btn"
                  onClick={popOutActiveToModal}
                >
                  <Maximize2Icon className="size-3.5" />
                </Button>
              }
            />
            <TooltipPopup side="bottom">在大窗中打开</TooltipPopup>
          </Tooltip>
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  size="icon-xs"
                  variant="ghost"
                  aria-label={gt("Close")}
                  data-testid="plugin-dock-close-btn"
                  onClick={closeDock}
                >
                  <XIcon className="size-3.5" />
                </Button>
              }
            />
            <TooltipPopup side="bottom">{gt("Close")}</TooltipPopup>
          </Tooltip>
        </div>
      </div>
      <div className="relative flex min-h-0 flex-1 flex-col">
        {mountedTabs.map((tab) => {
          const key = pluginPanelKey(tab.pluginId, tab.viewId);
          const isActive =
            dockVisible && activeTab !== null && pluginPanelKey(activeTab.pluginId, activeTab.viewId) === key;
          return (
            <div
              key={key}
              data-plugin-dock-pane={tab.pluginId}
              className={isActive ? "flex min-h-0 flex-1 flex-col" : "hidden"}
            >
              <PluginSurfaceContent
                panel={tab}
                docked
                active={isActive}
                pointerEventsDisabled={isResizing}
                onEscape={closeDock}
              />
            </div>
          );
        })}
      </div>
    </div>
  );

  if (useSheet) {
    return (
      <RightPanelSheet
        animationDurationMs={panelAnimationsActive ? panelAnimationDurationMs : 0}
        open={dockVisible}
        onClose={closeDock}
      >
        {panelBody}
      </RightPanelSheet>
    );
  }

  return (
    <aside
      ref={attachHost}
      aria-label={activeTab ? activeTab.title : "插件面板"}
      data-testid="plugin-dock-host"
      data-plugin-dock-open={dockVisible ? "true" : "false"}
      data-plugin-dock-resizing={isResizing ? "true" : "false"}
      className={cn(
        "relative flex h-full min-h-0 min-w-0 max-w-full shrink-0 flex-col self-stretch border-l border-border bg-background",
      )}
      style={
        {
          [RESIZABLE_WIDTH_PROPERTY]: `${inlineSize.width}px`,
          width: visualOpen ? `var(${RESIZABLE_WIDTH_PROPERTY})` : "0px",
          opacity: visualOpen ? 1 : 0,
          pointerEvents: visualOpen ? undefined : "none",
          overflow: visualOpen ? undefined : "hidden",
          transition: animatePanel
            ? `width ${panelAnimationDurationMs}ms cubic-bezier(0.23, 1, 0.32, 1), opacity ${Math.max(120, panelAnimationDurationMs - 40)}ms cubic-bezier(0.4, 0, 0.2, 1)`
            : "none",
        } as CSSProperties
      }
    >
      {dockVisible ? (
        <RightPanelResizeHandle
          handlers={resizeHandlers}
          label="调整插件面板宽度"
        />
      ) : null}
      {panelBody}
    </aside>
  );
}
