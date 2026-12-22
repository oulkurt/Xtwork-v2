import { ArrowRightIcon, KeyRoundIcon } from "lucide-react";
import { useEffect, useRef, type RefObject } from "react";
import { XtworkCompanyBadge } from "../chat/XtworkCompanyBadge";
import { useNavigatorLang } from "../leader/leaderTypes";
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
import {
  applyModelChannelsState,
  refreshModelChannelsState,
} from "../xtwork/modelChannelsStore";
import type { ChiefProfileDraft } from "./XtworkChiefPersonalizeDialog";

export interface XtworkOnboardingConnectDialogProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly chiefDraft: ChiefProfileDraft;
  readonly submitting?: boolean | undefined;
  readonly onOpenChannels: () => void;
  readonly postSyncFocusRef?: RefObject<HTMLElement | null> | undefined;
  readonly cancelFocusRef?: RefObject<HTMLElement | null> | undefined;
}

export function XtworkOnboardingConnectDialog({
  open,
  onOpenChange,
  chiefDraft,
  submitting = false,
  onOpenChannels,
  postSyncFocusRef,
  cancelFocusRef,
}: XtworkOnboardingConnectDialogProps) {
  const isEn = useNavigatorLang() === "en";
  const closeReasonRef = useRef<"dismiss" | "synced" | "channels">("dismiss");

  useEffect(() => {
    if (open) {
      closeReasonRef.current = "dismiss";
    }
  }, [open]);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPopup
        data-testid="onboarding-connect-dialog"
        className="flex max-h-[calc(100dvh-1.5rem)] max-w-xl flex-col overflow-hidden"
        showCloseButton
        finalFocus={() => {
          const reason = closeReasonRef.current;
          if (reason === "channels") return false;
          if (reason === "synced") {
            const target = postSyncFocusRef?.current;
            if (target?.isConnected) return target;
          }
          const trigger = cancelFocusRef?.current;
          if (trigger?.isConnected) return trigger;
          const fallback = postSyncFocusRef?.current;
          if (fallback?.isConnected) return fallback;
          return true;
        }}
      >
        <DialogHeader className="shrink-0 pr-8">
          <DialogTitle>{isEn ? "Connect a model" : "连接模型"}</DialogTitle>
          <DialogDescription>
            {isEn
              ? "Verify with WeCom or add a personal channel. Nothing scans or sends automatically."
              : "可刷企业微信工牌，或添加个人渠道。不会自动扫码或发送。"}
          </DialogDescription>
        </DialogHeader>

        <DialogPanel className="min-h-0 flex-1 space-y-4 overflow-y-auto">
          {open ? (
            <XtworkCompanyBadge
              standalone
              avatar={chiefDraft.avatar}
              chiefName={chiefDraft.name}
              onSynced={(nextState) => {
                applyModelChannelsState(nextState);
              }}
              onCompleted={() => {
                closeReasonRef.current = "synced";
              }}
              onClose={() => {
                if (closeReasonRef.current !== "synced") {
                  void refreshModelChannelsState();
                }
                onOpenChange(false);
              }}
            />
          ) : null}

          <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border bg-muted/30 px-4 py-3">
            <div className="flex min-w-0 flex-1 items-start gap-2.5">
              <span className="mt-0.5 inline-flex size-8 shrink-0 items-center justify-center rounded-lg border border-border bg-background text-foreground">
                <KeyRoundIcon className="size-4" aria-hidden="true" />
              </span>
              <div className="min-w-0 flex-1">
                <div className="text-xs font-semibold text-foreground">
                  {isEn ? "Personal channels" : "个人模型渠道"}
                </div>
                <p className="xtwork-cjk-prose mt-0.5 text-xs text-muted-foreground">
                  {isEn ? "API keys or subscription accounts." : "API Key 或个人订阅账号。"}
                </p>
              </div>
            </div>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={submitting}
              data-testid="onboarding-open-channels-btn"
              onClick={() => {
                if (submitting) return;
                closeReasonRef.current = "channels";
                onOpenChange(false);
                onOpenChannels();
              }}
            >
              <span>{isEn ? "Open channels" : "前往个人渠道"}</span>
              <ArrowRightIcon className="size-3.5" aria-hidden="true" />
            </Button>
          </div>
        </DialogPanel>

        <DialogFooter className="shrink-0 justify-end">
          <DialogClose
            render={
              <Button type="button" size="sm" variant="ghost">
                {isEn ? "Close" : "关闭"}
              </Button>
            }
          />
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
