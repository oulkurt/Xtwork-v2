import { CompassIcon, DownloadIcon, LayersIcon } from "lucide-react";
import { memo, useRef } from "react";
import { isXtworkDesktop } from "../../desktopFeatureVisibility";
import { useNavigatorLang } from "../leader/leaderTypes";
import {
  openLegacyImportModal,
  openReopenedOnboarding,
  openWhatsNewDrawer,
} from "../onboarding/xtworkOnboardingStore";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { SidebarMenuButton, SidebarMenuItem, useSidebar } from "../ui/sidebar";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";

export const XtworkHelpMenu = memo(function XtworkHelpMenu() {
  const isEn = useNavigatorLang() === "en";
  const { isMobile, setOpenMobile } = useSidebar();
  const triggerRef = useRef<HTMLButtonElement>(null);

  if (!isXtworkDesktop()) return null;

  const label = isEn ? "Help & Guide" : "帮助与引导";
  const closeMobileIfNeeded = () => {
    if (isMobile) setOpenMobile(false);
  };

  return (
    <SidebarMenuItem className="shrink-0">
      <Menu>
        <Tooltip>
          <TooltipTrigger
            render={
              <MenuTrigger
                render={
                  <SidebarMenuButton
                    ref={triggerRef}
                    aria-label={label}
                    data-testid="sidebar-help-menu-trigger"
                    size="icon"
                  />
                }
              />
            }
          >
            <CompassIcon />
          </TooltipTrigger>
          <TooltipPopup side="top">{label}</TooltipPopup>
        </Tooltip>
        <MenuPopup align="start" side="top" data-testid="sidebar-help-menu-popup">
          <MenuItem
            data-testid="help-reopen-onboarding-item"
            onClick={() => {
              closeMobileIfNeeded();
              openReopenedOnboarding(triggerRef.current);
            }}
          >
            <CompassIcon />
            <span>{isEn ? "Reopen onboarding guide" : "重新打开首次上手引导"}</span>
          </MenuItem>
          <MenuItem
            data-testid="help-whatsnew-item"
            onClick={() => {
              closeMobileIfNeeded();
              openWhatsNewDrawer(triggerRef.current);
            }}
          >
            <LayersIcon />
            <span>{isEn ? "What's new in this version" : "查看新版有什么变化"}</span>
          </MenuItem>
          <MenuItem
            data-testid="help-legacy-import-item"
            onClick={() => {
              closeMobileIfNeeded();
              openLegacyImportModal(triggerRef.current);
            }}
          >
            <DownloadIcon />
            <span>{isEn ? "Import from legacy Xiaotong Work" : "从旧版小瞳 Work 导入"}</span>
          </MenuItem>
        </MenuPopup>
      </Menu>
    </SidebarMenuItem>
  );
});
