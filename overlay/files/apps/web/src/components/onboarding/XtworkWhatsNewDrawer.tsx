import { useNavigate } from "@tanstack/react-router";
import { usePrimaryEnvironmentId } from "../../state/environments";
import { useLeaderDirectory } from "../leader/leaderDirectoryStore";
import { useNavigatorLang } from "../leader/leaderTypes";
import { openPluginPanel } from "../plugins/pluginClient";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import "../xtwork/xtworkMotion.css";
import { XtworkWalkthroughStage } from "./XtworkWalkthroughStage";
import { openLegacyImportModal } from "./xtworkOnboardingStore";

export interface XtworkWhatsNewDrawerProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
}

export function XtworkWhatsNewDrawer({ open, onOpenChange }: XtworkWhatsNewDrawerProps) {
  const isEn = useNavigatorLang() === "en";
  const navigate = useNavigate();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const { leaders, primaryLeaderId } = useLeaderDirectory();
  const primaryLeader = leaders.find((item) => item.id === primaryLeaderId) ?? null;
  const primaryPinnedThreadId = primaryLeader?.pinnedThreadId ?? null;

  const openChief =
    primaryEnvironmentId && primaryPinnedThreadId
      ? () => {
          onOpenChange(false);
          void navigate({
            to: "/$environmentId/$threadId",
            params: {
              environmentId: primaryEnvironmentId,
              threadId: primaryPinnedThreadId,
            },
          });
        }
      : undefined;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPopup
        data-testid="xtwork-whatsnew-drawer"
        className="flex max-h-[calc(100dvh-1.5rem)] w-[calc(100%-1.5rem)] max-w-3xl flex-col overflow-hidden"
      >
        <DialogHeader className="shrink-0 pr-8">
          <DialogTitle>{isEn ? "What's new in v0.2.0" : "新版有什么变化"}</DialogTitle>
          <DialogDescription>
            {isEn
              ? "Switch steps to see what's new and open the matching workspace."
              : "切步骤看新版新增能力，可从底部直接进入对应工作区。"}
          </DialogDescription>
        </DialogHeader>

        <DialogPanel className="min-h-0 flex-1 overflow-y-auto">
          <XtworkWalkthroughStage
            chiefName={primaryLeader?.name || (isEn ? "Xiaotong" : "小瞳")}
            chiefAvatar={primaryLeader?.avatar || ""}
            showV1Diff
            chapterActions={{
              onOpenChief: openChief,
              onOpenChannels: () => {
                onOpenChange(false);
                void navigate({ to: "/settings/channels" });
              },
              onOpenTodo: () => {
                onOpenChange(false);
                openPluginPanel("todo");
              },
              onOpenCalendar: () => {
                onOpenChange(false);
                openPluginPanel("calendar");
              },
              onOpenNotes: () => {
                onOpenChange(false);
                openPluginPanel("obsidian");
              },
              onOpenLegacyImport: () => {
                onOpenChange(false);
                openLegacyImportModal();
              },
            }}
          />
        </DialogPanel>

        <DialogFooter className="shrink-0 justify-between">
          <span className="text-xs text-muted-foreground">
            {isEn ? "Reopen anytime from Help & Guide." : "随时可从左下角「帮助与引导」重新打开"}
          </span>
          <DialogClose
            render={
              <Button type="button" size="sm" variant="default">
                {isEn ? "Got it" : "知道了"}
              </Button>
            }
          />
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
