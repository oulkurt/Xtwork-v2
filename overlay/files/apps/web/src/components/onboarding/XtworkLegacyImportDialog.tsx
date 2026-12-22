import { useEffect, useRef } from "react";
import { useNavigatorLang } from "../leader/leaderTypes";
import { XtworkLegacyImportSection } from "../settings/XtworkLegacyImportSection";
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

export interface XtworkLegacyImportDialogProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly onOpenThread?: (threadId: string) => void;
  readonly onOpenArchived?: () => void;
}

export function XtworkLegacyImportDialog({
  open,
  onOpenChange,
  onOpenThread,
  onOpenArchived,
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
        finalFocus={() => !navigatingOutRef.current}
      >
        <DialogHeader className="shrink-0 pr-8">
          <DialogTitle>
            {isEn ? "Import from legacy Xiaotong Work" : "从旧版小瞳 Work 导入"}
          </DialogTitle>
          <DialogDescription>
            {isEn
              ? "Detect → Preview → Confirm. Original files stay untouched; readable without a model."
              : "检测 → 预览 → 确认；不会改旧文件，没配模型也能回看。"}
          </DialogDescription>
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
                {isEn ? "Close" : "关闭"}
              </Button>
            }
          />
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
