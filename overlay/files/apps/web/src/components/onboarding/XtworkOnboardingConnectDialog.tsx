import { ArrowLeftIcon, ArrowRightIcon, Building2Icon, KeyRoundIcon } from "lucide-react";
import { useEffect, useRef, useState, type KeyboardEvent, type RefObject } from "react";
import { XtworkCompanyBadge } from "../chat/XtworkCompanyBadge";
import { useNavigatorLang } from "../leader/leaderTypes";
import type { ModelChannelsStateView } from "../settings/XtworkModelChannelsSettings";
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
import type { OnboardingModelStatusKind } from "./xtworkOnboardingContent";

export function preventRepeatedEnterActivation(event: KeyboardEvent<HTMLElement>): void {
  if (
    !event.repeat ||
    event.key !== "Enter" ||
    event.nativeEvent.isComposing ||
    event.keyCode === 229
  ) {
    return;
  }
  const target = event.target;
  if (!(target instanceof Element)) return;
  if (target.closest('button, [role="button"], [role="menuitem"], a[href]')) {
    event.preventDefault();
    event.stopPropagation();
  }
}

export interface XtworkOnboardingConnectDialogProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly chiefDraft: ChiefProfileDraft;
  readonly companyEligible: boolean;
  readonly initialStep?: "choose" | "company" | undefined;
  readonly modelStatusKind?: OnboardingModelStatusKind | undefined;
  readonly submitting?: boolean | undefined;
  readonly onOpenChannels: () => void;
  readonly onCompanySynced?: ((nextState: ModelChannelsStateView) => void) | undefined;
  readonly onCompanyCompleted?: (() => void) | undefined;
  readonly postSyncFocusRef?: RefObject<HTMLElement | null> | undefined;
  readonly cancelFocusRef?: RefObject<HTMLElement | null> | undefined;
}

export function XtworkOnboardingConnectDialog({
  open,
  onOpenChange,
  chiefDraft,
  companyEligible,
  initialStep = "choose",
  modelStatusKind = "disconnected",
  submitting = false,
  onOpenChannels,
  onCompanySynced,
  onCompanyCompleted,
  postSyncFocusRef,
  cancelFocusRef,
}: XtworkOnboardingConnectDialogProps) {
  const isEn = useNavigatorLang() === "en";
  const [step, setStep] = useState<"choose" | "company">(() =>
    companyEligible && initialStep === "company" ? "company" : "choose",
  );
  const closeReasonRef = useRef<"dismiss" | "synced" | "channels">("dismiss");

  useEffect(() => {
    if (open) {
      closeReasonRef.current = "dismiss";
      setStep(companyEligible && initialStep === "company" ? "company" : "choose");
    }
  }, [open, companyEligible, initialStep]);

  useEffect(() => {
    if (open && !companyEligible && step === "company") {
      setStep("choose");
      onOpenChange(false);
    }
  }, [open, companyEligible, step, onOpenChange]);

  const companyDescription =
    modelStatusKind === "waiting"
      ? isEn
        ? "WeCom verification in progress."
        : "企业微信验证进行中。"
      : modelStatusKind === "sync-failed"
        ? isEn
          ? "WeCom verified. Retry model sync."
          : "已验证企业微信，可重试同步。"
        : modelStatusKind === "signed-in-no-model"
          ? isEn
            ? "WeCom verified. No company models enabled."
            : "已验证企业微信，暂无可用公司模型。"
          : isEn
            ? "Sign in with WeCom."
            : "用企业微信登录。";

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPopup
        data-testid="onboarding-connect-dialog"
        className="flex max-h-[calc(100dvh-1.5rem)] max-w-lg flex-col overflow-hidden"
        showCloseButton
        onKeyDownCapture={preventRepeatedEnterActivation}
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
          {companyEligible && step === "company" ? (
            <div className="flex items-center gap-2">
              <Button
                type="button"
                size="sm"
                variant="ghost"
                data-testid="onboarding-connect-back-btn"
                className="-ml-2 h-7 px-2 text-xs text-muted-foreground hover:text-foreground"
                onClick={() => setStep("choose")}
              >
                <ArrowLeftIcon className="size-3.5" aria-hidden="true" />
                <span>{isEn ? "Back" : "返回"}</span>
              </Button>
              <DialogTitle>{isEn ? "Company models" : "公司模型"}</DialogTitle>
            </div>
          ) : (
            <>
              <DialogTitle>{isEn ? "Connect a model" : "连接模型"}</DialogTitle>
              <DialogDescription>
                {isEn
                  ? "Once connected, you decide when to send."
                  : "连好后，你再决定何时发送。"}
              </DialogDescription>
            </>
          )}
        </DialogHeader>

        <DialogPanel className="min-h-0 flex-1 space-y-3 overflow-y-auto">
          {open && companyEligible && step === "company" ? (
            <XtworkCompanyBadge
              standalone
              avatar={chiefDraft.avatar}
              chiefName={chiefDraft.name}
              onSynced={(nextState) => {
                applyModelChannelsState(nextState);
                onCompanySynced?.(nextState);
              }}
              onCompleted={() => {
                closeReasonRef.current = "synced";
                onCompanyCompleted?.();
              }}
              onClose={() => {
                if (closeReasonRef.current !== "synced") {
                  void refreshModelChannelsState();
                }
                onOpenChange(false);
              }}
            />
          ) : (
            <div className="flex flex-col gap-2.5">
              {companyEligible ? (
                <button
                  type="button"
                  disabled={submitting}
                  data-testid="onboarding-choose-company-btn"
                  onClick={() => {
                    if (submitting) return;
                    setStep("company");
                  }}
                  className="flex w-full items-center justify-between gap-3 rounded-xl border border-border bg-card px-4 py-3.5 text-left transition-colors hover:bg-accent/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60"
                >
                  <div className="flex min-w-0 flex-1 items-start gap-3">
                    <span className="mt-0.5 inline-flex size-9 shrink-0 items-center justify-center rounded-lg border border-border bg-background text-foreground">
                      <Building2Icon className="size-4" aria-hidden="true" />
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className="text-sm font-medium text-foreground">
                        {isEn ? "Company models" : "公司模型"}
                      </div>
                      <p className="xtwork-cjk-prose mt-0.5 text-xs leading-relaxed text-muted-foreground">
                        {companyDescription}
                      </p>
                    </div>
                  </div>
                  <ArrowRightIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                </button>
              ) : null}

              <button
                type="button"
                disabled={submitting}
                data-testid="onboarding-open-channels-btn"
                onClick={() => {
                  if (submitting) return;
                  closeReasonRef.current = "channels";
                  onOpenChange(false);
                  onOpenChannels();
                }}
                className="flex w-full items-center justify-between gap-3 rounded-xl border border-border bg-card px-4 py-3.5 text-left transition-colors hover:bg-accent/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60"
              >
                <div className="flex min-w-0 flex-1 items-start gap-3">
                  <span className="mt-0.5 inline-flex size-9 shrink-0 items-center justify-center rounded-lg border border-border bg-background text-foreground">
                    <KeyRoundIcon className="size-4" aria-hidden="true" />
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="text-sm font-medium text-foreground">
                      {isEn ? "Personal channels" : "个人渠道"}
                    </div>
                    <p className="xtwork-cjk-prose mt-0.5 text-xs leading-relaxed text-muted-foreground">
                      {isEn
                        ? "Use your own API key or subscription."
                        : "使用自己的 API Key 或订阅。"}
                    </p>
                  </div>
                </div>
                <ArrowRightIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
              </button>
            </div>
          )}
        </DialogPanel>

        <DialogFooter className="shrink-0 justify-end">
          <DialogClose
            render={
              <Button type="button" size="sm" variant="ghost">
                {isEn ? "Cancel" : "取消"}
              </Button>
            }
          />
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
