import { AlertCircleIcon, XIcon } from "lucide-react";
import type { CSSProperties } from "react";
import { createPortal } from "react-dom";
import type { CompanyInvitationClaimState } from "./useCompanyInvitationClaim";
import "./xtworkInvitationClaim.css";

const MASK_GLYPHS = [0, 1, 2, 3, 4, 5] as const;

export interface XtworkInvitationClaimOverlayProps {
  readonly state: CompanyInvitationClaimState;
  readonly lang: "zh" | "en";
  readonly variant: "onboarding" | "composer";
  readonly announcement: string;
  readonly onCancel: () => void;
}

export function XtworkInvitationClaimOverlay({
  state,
  lang,
  variant,
  announcement,
  onCancel,
}: XtworkInvitationClaimOverlayProps) {
  const isEn = lang === "en";
  const active = state.phase === "verifying" || state.phase === "handoff";
  const usePortalHandoff =
    state.phase === "handoff" &&
    typeof document !== "undefined" &&
    state.anchor?.viewportX !== undefined &&
    state.anchor?.viewportY !== undefined;

  const anchorStyle = (() => {
    if (!active) return undefined;
    const style: Record<string, string> = {};
    if (usePortalHandoff && state.phase === "handoff" && state.anchor) {
      style["--xt-inv-x"] = `${Math.round(state.anchor.viewportX!)}px`;
      style["--xt-inv-y"] = `${Math.round(state.anchor.viewportY!)}px`;
    } else if (state.anchor) {
      style["--xt-inv-x"] = `${Math.round(state.anchor.x)}px`;
      style["--xt-inv-y"] = `${Math.round(state.anchor.y)}px`;
    }
    if (state.phase === "handoff") {
      const fromY = Math.round(state.startY);
      const midY = Math.round((fromY - 86) / 2);
      style["--xt-inv-handoff-from-y"] = `${fromY}px`;
      style["--xt-inv-handoff-mid-y"] = `${midY}px`;
      style["--xt-inv-handoff-dur"] = `${state.durationMs}ms`;
    }
    return Object.keys(style).length > 0 ? (style as CSSProperties) : undefined;
  })();

  const stageNode = active ? (
    <div
      key={state.triggerId}
      data-testid="invitation-claim-feedback"
      data-phase={state.phase}
      data-slow={state.phase === "verifying" && state.slow ? "true" : "false"}
      data-variant={variant}
      data-portal={usePortalHandoff ? "true" : "false"}
      className="xt-inv-stage"
      style={anchorStyle}
    >
      <div
        className="xt-inv-token"
        aria-busy={state.phase === "verifying" ? "true" : undefined}
      >
        <span className="xt-inv-card-top" aria-hidden="true" />
        <span className="xt-inv-token-body">
          <span
            className="xt-inv-mask"
            data-testid="invitation-claim-mask"
            aria-hidden="true"
          >
            {MASK_GLYPHS.map((index) => (
              <span key={index} className="xt-inv-dot" />
            ))}
          </span>

          {state.phase === "verifying" && state.slow ? (
            <>
              <span className="xt-inv-label" aria-hidden="true">
                {isEn ? "Verifying…" : "验证中…"}
              </span>
              <button
                type="button"
                className="xt-inv-cancel"
                data-testid="invitation-claim-cancel-btn"
                onClick={onCancel}
              >
                {isEn ? "Cancel" : "取消"}
              </button>
            </>
          ) : null}
        </span>
      </div>
    </div>
  ) : null;

  return (
    <>
      <span
        role="status"
        aria-live="polite"
        aria-atomic="true"
        data-testid="invitation-claim-live-region"
        className="sr-only pointer-events-none"
      >
        {announcement}
      </span>

      {stageNode ? (usePortalHandoff ? createPortal(stageNode, document.body) : stageNode) : null}
    </>
  );
}

export interface XtworkInvitationClaimErrorBannerProps {
  readonly message: string;
  readonly lang: "zh" | "en";
  readonly testId: string;
  readonly variant: "onboarding" | "composer";
  readonly onRetry: () => void;
  readonly onDismiss: () => void;
}

export function XtworkInvitationClaimErrorBanner({
  message,
  lang,
  testId,
  variant,
  onRetry,
  onDismiss,
}: XtworkInvitationClaimErrorBannerProps) {
  const isEn = lang === "en";

  return (
    <div
      role="alert"
      data-testid={testId}
      data-variant={variant}
      className={variant === "onboarding" ? "xt-onb-error-banner" : "xt-inv-composer-error"}
    >
      <span className="inline-flex min-w-0 flex-1 items-center gap-2">
        <AlertCircleIcon className="size-4 shrink-0" aria-hidden="true" />
        <span className="xtwork-cjk-prose min-w-0 flex-1 break-words">{message}</span>
      </span>
      <span className="inline-flex shrink-0 items-center gap-1.5">
        <button
          type="button"
          className={variant === "onboarding" ? "xt-onb-btn xt-inv-retry-btn" : "xt-inv-composer-retry"}
          data-testid="invitation-claim-retry-btn"
          onClick={onRetry}
        >
          {isEn ? "Retry" : "重试"}
        </button>
        <button
          type="button"
          className={variant === "onboarding" ? "xt-onb-chip-remove" : "xt-inv-composer-dismiss"}
          data-testid="invitation-claim-dismiss-btn"
          aria-label={isEn ? "Dismiss" : "关闭提示"}
          onClick={onDismiss}
        >
          <XIcon className="size-3.5" aria-hidden="true" />
        </button>
      </span>
    </div>
  );
}
