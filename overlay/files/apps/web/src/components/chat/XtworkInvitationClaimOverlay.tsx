import { AlertCircleIcon, XIcon } from "lucide-react";
import { useLayoutEffect, useRef, type CSSProperties } from "react";
import { createPortal } from "react-dom";
import { ComposerFloatNotice } from "./ComposerFloatNotice";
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
  const stageRef = useRef<HTMLDivElement | null>(null);
  const active = state.phase === "verifying" || state.phase === "handoff";
  const usePortalHandoff =
    state.phase === "handoff" &&
    typeof document !== "undefined" &&
    state.anchor?.viewportX !== undefined &&
    state.anchor?.viewportY !== undefined;
  const handoffTriggerId = state.phase === "handoff" ? state.triggerId : 0;
  const handoffStartY = state.phase === "handoff" ? state.startY : 0;
  const handoffOriginX = usePortalHandoff ? Math.round(state.anchor!.viewportX!) : null;
  const handoffOriginY = usePortalHandoff ? Math.round(state.anchor!.viewportY!) : null;

  useLayoutEffect(() => {
    if (
      variant !== "onboarding" ||
      !usePortalHandoff ||
      handoffTriggerId === 0 ||
      handoffOriginX === null ||
      handoffOriginY === null
    ) {
      return;
    }

    const applyTarget = (): boolean => {
      const stage = stageRef.current;
      if (!stage) return false;
      const pocket = document.querySelector(
        '[data-testid="onboarding-connect-dialog"] .xt-badge-pocket',
      );
      if (!(pocket instanceof HTMLElement)) return false;
      const pocketRect = pocket.getBoundingClientRect();
      if (pocketRect.width <= 0 || pocketRect.height <= 0) return false;
      const token = stage.firstElementChild;
      const tokenW = token instanceof HTMLElement && token.offsetWidth > 0 ? token.offsetWidth : 66;
      const tokenH = token instanceof HTMLElement && token.offsetHeight > 0 ? token.offsetHeight : 32;
      const targetX = pocketRect.left + pocketRect.width * 0.46;
      const targetY = pocketRect.top + pocketRect.height * 0.36;
      const toX = Math.round(targetX - handoffOriginX - tokenW / 2);
      const toY = Math.round(targetY - handoffOriginY - tokenH / 2);
      const liftDelta = handoffStartY > -20 ? 32 : 12;
      stage.style.setProperty("--xt-inv-handoff-lift-x", `${Math.round(toX * 0.16)}px`);
      stage.style.setProperty("--xt-inv-handoff-lift-y", `${Math.round(handoffStartY - liftDelta)}px`);
      stage.style.setProperty("--xt-inv-handoff-to-x", `${toX}px`);
      stage.style.setProperty("--xt-inv-handoff-to-y", `${toY}px`);
      stage.setAttribute("data-handoff-target", "true");
      return true;
    };

    if (applyTarget()) return;
    const frameId = window.requestAnimationFrame(() => {
      applyTarget();
    });
    return () => window.cancelAnimationFrame(frameId);
  }, [handoffOriginX, handoffOriginY, handoffStartY, handoffTriggerId, usePortalHandoff, variant]);

  const anchorStyle = (() => {
    if (!active) return undefined;
    const style: Record<string, string> = {};
    if (usePortalHandoff && handoffOriginX !== null && handoffOriginY !== null) {
      style["--xt-inv-x"] = `${handoffOriginX}px`;
      style["--xt-inv-y"] = `${handoffOriginY}px`;
    } else if (state.anchor) {
      style["--xt-inv-x"] = `${Math.round(state.anchor.x)}px`;
      style["--xt-inv-y"] = `${Math.round(state.anchor.y)}px`;
    }
    if (state.phase === "handoff") {
      const fromY = Math.round(state.startY);
      style["--xt-inv-handoff-from-y"] = `${fromY}px`;
      style["--xt-inv-handoff-mid-y"] = `${Math.round((fromY - 86) / 2)}px`;
    }
    return Object.keys(style).length > 0 ? (style as CSSProperties) : undefined;
  })();

  const stageNode = active ? (
    <div
      ref={stageRef}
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

  if (variant === "composer") {
    return (
      <ComposerFloatNotice
        role="alert"
        tone="error"
        data-testid={testId}
        data-variant={variant}
        icon={<AlertCircleIcon aria-hidden="true" />}
        actions={
          <>
            <button
              type="button"
              className="xt-inv-composer-retry"
              data-testid="invitation-claim-retry-btn"
              onClick={onRetry}
            >
              {isEn ? "Retry" : "重试"}
            </button>
            <button
              type="button"
              className="xt-inv-composer-dismiss"
              data-testid="invitation-claim-dismiss-btn"
              aria-label={isEn ? "Dismiss" : "关闭提示"}
              onClick={onDismiss}
            >
              <XIcon className="size-3.5" aria-hidden="true" />
            </button>
          </>
        }
      >
        {message}
      </ComposerFloatNotice>
    );
  }

  return (
    <div
      role="alert"
      data-testid={testId}
      data-variant={variant}
      className="xt-onb-error-banner"
    >
      <span className="inline-flex min-w-0 flex-1 items-center gap-2">
        <AlertCircleIcon className="size-4 shrink-0" aria-hidden="true" />
        <span className="xtwork-cjk-prose min-w-0 flex-1 break-words">{message}</span>
      </span>
      <span className="inline-flex shrink-0 items-center gap-1.5">
        <button
          type="button"
          className="xt-onb-btn xt-inv-retry-btn"
          data-testid="invitation-claim-retry-btn"
          onClick={onRetry}
        >
          {isEn ? "Retry" : "重试"}
        </button>
        <button
          type="button"
          className="xt-onb-chip-remove"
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
