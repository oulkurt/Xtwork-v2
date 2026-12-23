import { useNavigate } from "@tanstack/react-router";
import {
  ArrowRightIcon,
  BookOpenIcon,
  BotIcon,
  CalendarDaysIcon,
  DownloadIcon,
  ListTodoIcon,
  SlidersHorizontalIcon,
} from "lucide-react";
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
import { WHATS_NEW_ITEMS, type WhatsNewItemId } from "./xtworkOnboardingContent";
import { openLegacyImportModal } from "./xtworkOnboardingStore";

export interface XtworkWhatsNewDrawerProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
}

function renderItemIcon(id: WhatsNewItemId) {
  switch (id) {
    case "chief":
      return <BotIcon className="size-4" aria-hidden="true" />;
    case "todo":
      return <ListTodoIcon className="size-4" aria-hidden="true" />;
    case "calendar":
      return <CalendarDaysIcon className="size-4" aria-hidden="true" />;
    case "notes":
      return <BookOpenIcon className="size-4" aria-hidden="true" />;
    case "legacy":
      return <DownloadIcon className="size-4" aria-hidden="true" />;
  }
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

  const resolveAction = (id: WhatsNewItemId): (() => void) | undefined => {
    switch (id) {
      case "chief":
        return openChief;
      case "todo":
        return () => {
          onOpenChange(false);
          openPluginPanel("todo");
        };
      case "calendar":
        return () => {
          onOpenChange(false);
          openPluginPanel("calendar");
        };
      case "notes":
        return () => {
          onOpenChange(false);
          openPluginPanel("obsidian");
        };
      case "legacy":
        return () => {
          onOpenChange(false);
          openLegacyImportModal();
        };
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPopup
        data-testid="xtwork-whatsnew-drawer"
        className="flex max-h-[calc(100dvh-1.5rem)] w-[calc(100%-1.5rem)] max-w-xl flex-col overflow-hidden"
      >
        <DialogHeader className="shrink-0 pr-8">
          <DialogTitle>{isEn ? "What's new in v0.2.0" : "新版有什么变化"}</DialogTitle>
          <DialogDescription>
            {isEn
              ? "Open any feature directly. Your existing chats and drafts stay untouched."
              : "可直接打开对应功能，现有对话与草稿不受影响。"}
          </DialogDescription>
        </DialogHeader>

        <DialogPanel className="min-h-0 flex-1 overflow-y-auto">
          <ul className="flex flex-col gap-2.5" data-testid="xtwork-whatsnew-list">
            {WHATS_NEW_ITEMS.map((item) => {
              const action = resolveAction(item.id);
              return (
                <li
                  key={item.id}
                  data-testid={`whatsnew-item-${item.id}`}
                  className="flex flex-wrap items-start justify-between gap-2.5 rounded-xl border border-border/80 bg-card/70 px-3.5 py-3"
                >
                  <div className="flex min-w-[min(100%,13rem)] flex-1 items-start gap-3">
                    <span className="mt-0.5 inline-flex size-8 shrink-0 items-center justify-center rounded-lg border border-border/80 bg-background text-foreground">
                      {renderItemIcon(item.id)}
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className="text-sm font-medium text-foreground">
                        {isEn ? item.titleEn : item.titleZh}
                      </div>
                      <p className="xtwork-cjk-prose mt-0.5 text-xs leading-relaxed text-muted-foreground">
                        {isEn ? item.summaryEn : item.summaryZh}
                      </p>
                    </div>
                  </div>
                  {action ? (
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      data-testid={`whatsnew-action-${item.id}`}
                      className="ml-auto h-8 shrink-0 px-2.5 text-xs text-muted-foreground hover:text-foreground"
                      onClick={action}
                    >
                      <span>{isEn ? item.actionLabelEn : item.actionLabelZh}</span>
                      <ArrowRightIcon className="size-3.5" aria-hidden="true" />
                    </Button>
                  ) : null}
                </li>
              );
            })}
          </ul>
        </DialogPanel>

        <DialogFooter className="shrink-0 flex-wrap justify-between gap-2">
          <Button
            type="button"
            size="sm"
            variant="ghost"
            data-testid="whatsnew-action-channels"
            className="h-8 px-2.5 text-xs text-muted-foreground hover:text-foreground"
            onClick={() => {
              onOpenChange(false);
              void navigate({ to: "/settings/channels" });
            }}
          >
            <SlidersHorizontalIcon className="size-3.5" aria-hidden="true" />
            <span>{isEn ? "Model Channels" : "模型渠道"}</span>
          </Button>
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
