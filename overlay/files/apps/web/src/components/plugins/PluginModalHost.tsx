import { PanelRightIcon } from "lucide-react";
import type { ReactNode } from "react";
import { AppRouteModal, AppRouteModalClose } from "../AppRouteModal";
import { Button } from "../ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import "../xtwork/xtworkMotion.css";

type PluginModalHostProps = {
  open: boolean;
  label: string;
  title: string;
  onOpenChange: (open: boolean) => void;
  onDockToRightPanel?: (() => void) | undefined;
  children: ReactNode;
};

export function PluginModalHost({
  open,
  label,
  title,
  onOpenChange,
  onDockToRightPanel,
  children,
}: PluginModalHostProps) {
  if (!open) return null;

  return (
    <AppRouteModal label={label} onClose={() => onOpenChange(false)}>
      <div className="flex min-h-0 min-w-0 flex-1 flex-col pt-[calc(var(--workspace-controls-top)+var(--workspace-topbar-height))]">
        <header className="flex h-12 shrink-0 items-center gap-3 border-b ps-5 pe-2">
          <h1 className="min-w-0 truncate text-sm font-medium">{title}</h1>
          <div className="ms-auto flex shrink-0 items-center gap-1">
            {onDockToRightPanel ? (
              <Tooltip>
                <TooltipTrigger
                  render={
                    <Button
                      size="icon-xs"
                      variant="ghost"
                      aria-label="停靠到右侧栏"
                      className="xtwork-press"
                      data-testid="plugin-modal-dock-btn"
                      onClick={onDockToRightPanel}
                    >
                      <PanelRightIcon className="size-3.5" />
                    </Button>
                  }
                />
                <TooltipPopup side="bottom">停靠到右侧栏</TooltipPopup>
              </Tooltip>
            ) : null}
            <AppRouteModalClose />
          </div>
        </header>
        <div className="flex min-h-0 flex-1 flex-col">{children}</div>
      </div>
    </AppRouteModal>
  );
}
