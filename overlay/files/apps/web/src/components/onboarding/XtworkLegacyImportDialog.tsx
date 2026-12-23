import { useEffect, useRef, type RefObject } from "react";
import { useNavigatorLang } from "../leader/leaderTypes";
import { XtworkLegacyImportSection } from "../settings/XtworkLegacyImportSection";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogClose,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";

export interface XtworkLegacyImportDialogProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly onOpenThread?: (threadId: string) => void;
  readonly onOpenArchived?: () => void;
  readonly returnFocusRef?: RefObject<HTMLElement | null> | undefined;
}

export function XtworkLegacyImportDialog({
  open,
  onOpenChange,
  onOpenThread,
  onOpenArchived,
  returnFocusRef,
}: XtworkLegacyImportDialogProps) {
  const lang = useNavigatorLang();
  const isEn = lang === "en";
  const navigatingOutRef = useRef(false);

  useEffect(() => {
    if (open) navigatingOutRef.current = false;
  }, [open]);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPopup
        data-testid="xtwork-legacy-import-dialog"
        className="flex max-h-[calc(100dvh-1rem)] max-w-2xl flex-col overflow-hidden"
        finalFocus={() => {
          if (navigatingOutRef.current) return false;
          const target = returnFocusRef?.current;
          if (target?.isConnected) return target;
          return true;
        }}
      >
        <DialogHeader className="shrink-0 pr-8">
          <DialogTitle>
            {isEn
              ? "Long time no see. Bring your previous conversations along?"
              : "好久不见。要把以前的对话一起带过来吗？"}
          </DialogTitle>
        </DialogHeader>

        <DialogPanel className="min-h-0 flex-1 overflow-y-auto">
          <XtworkLegacyImportSection
            sectionId="onboarding-legacy-import"
            title={isEn ? "Source folder" : "选择来源"}
            showCalendarAndVaultActions={false}
            onOpenThread={(threadId) => {
              navigatingOutRef.current = true;
              onOpenChange(false);
              onOpenThread?.(threadId);
            }}
            onOpenArchived={() => {
              navigatingOutRef.current = true;
              onOpenChange(false);
              onOpenArchived?.();
            }}
          />
        </DialogPanel>

        <DialogFooter className="shrink-0">
          <DialogClose
            render={
              <Button type="button" size="sm" variant="outline">
                {isEn ? "Cancel" : "取消"}
              </Button>
            }
          />
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
