import { useLayoutEffect, useRef, useState, type ComponentProps, type ReactNode } from "react";
import { cn } from "~/lib/utils";
import "../xtwork/xtworkMotion.css";
import "./composerFloatLayer.css";

export type ComposerFloatTone = "neutral" | "amber" | "error" | "info" | "success" | "primary";
export const COMPOSER_FLOAT_NOTICE_RESIZE_EVENT = "xtwork:composer-float-notices-resize";

const FLOAT_NOTICE_GAP_PX = 8;
const FLOAT_LANE_BOTTOM_PADDING_PX = 10;

export function measureComposerFloatNoticeClearance(root: HTMLElement | null): number {
  if (!root) return 0;
  const lanes = root.matches('[data-chat-composer-floating-layer="true"]')
    ? [root]
    : Array.from(root.querySelectorAll<HTMLElement>('[data-chat-composer-floating-layer="true"]'));
  let maxHeight = 0;
  for (const lane of lanes) {
    if (lane.dataset.placement === "below") continue;
    const notices = Array.from(
      lane.querySelectorAll<HTMLElement>('[data-composer-float-notice="true"]'),
    );
    let total = 0;
    let visibleCount = 0;
    for (const notice of notices) {
      const height = Math.ceil(notice.getBoundingClientRect().height);
      if (height <= 0) continue;
      total += height;
      visibleCount += 1;
    }
    if (visibleCount > 0) {
      total += (visibleCount - 1) * FLOAT_NOTICE_GAP_PX + FLOAT_LANE_BOTTOM_PADDING_PX;
      if (total > maxHeight) maxHeight = total;
    }
  }
  return maxHeight;
}

export function ComposerFloatLane({
  className,
  children,
}: {
  readonly className?: string | undefined;
  readonly children?: ReactNode;
}) {
  const laneRef = useRef<HTMLDivElement>(null);
  const lastReportedClearanceRef = useRef(-1);
  const [placement, setPlacement] = useState<"above" | "below">("above");

  useLayoutEffect(() => {
    const lane = laneRef.current;
    const form = lane?.closest("form");
    if (!lane || !form) return;
    const stack = lane.closest<HTMLElement>('[data-chat-composer-stack="true"]');

    const syncClearance = (nextPlacement: "above" | "below") => {
      const clearance =
        nextPlacement === "below" ? 0 : measureComposerFloatNoticeClearance(lane);
      if (stack) {
        if (clearance > 0) {
          stack.style.setProperty("--xt-float-notice-height", `${clearance}px`);
        } else {
          stack.style.removeProperty("--xt-float-notice-height");
        }
      }
      if (lastReportedClearanceRef.current !== clearance) {
        lastReportedClearanceRef.current = clearance;
        lane.dispatchEvent(new CustomEvent(COMPOSER_FLOAT_NOTICE_RESIZE_EVENT, { bubbles: true }));
      }
    };

    const updatePlacement = () => {
      const laneHeight = lane.offsetHeight;
      if (laneHeight <= 0) {
        setPlacement((prev) => (prev === "above" ? prev : "above"));
        syncClearance("above");
        return;
      }
      const formRect = form.getBoundingClientRect();
      const spaceAbove = formRect.top;
      const spaceBelow = window.innerHeight - formRect.bottom;
      const next: "above" | "below" =
        spaceAbove < laneHeight + 4 && spaceBelow >= laneHeight + 4 ? "below" : "above";
      setPlacement((prev) => (prev === next ? prev : next));
      syncClearance(next);
    };

    const resizeObserver =
      typeof ResizeObserver === "function" ? new ResizeObserver(updatePlacement) : null;
    const observedNotices = new Set<HTMLElement>();
    const syncObservedNotices = () => {
      if (!resizeObserver) return;
      const current = new Set(
        lane.querySelectorAll<HTMLElement>('[data-composer-float-notice="true"]'),
      );
      for (const el of observedNotices) {
        if (!current.has(el)) {
          resizeObserver.unobserve(el);
          observedNotices.delete(el);
        }
      }
      for (const el of current) {
        if (!observedNotices.has(el)) {
          resizeObserver.observe(el);
          observedNotices.add(el);
        }
      }
    };

    syncObservedNotices();
    updatePlacement();
    window.addEventListener("resize", updatePlacement);
    resizeObserver?.observe(lane);
    resizeObserver?.observe(form);
    const mutationObserver =
      typeof MutationObserver === "function"
        ? new MutationObserver(() => {
            syncObservedNotices();
            updatePlacement();
          })
        : null;
    mutationObserver?.observe(lane, { childList: true, subtree: true });
    return () => {
      window.removeEventListener("resize", updatePlacement);
      resizeObserver?.disconnect();
      mutationObserver?.disconnect();
      stack?.style.removeProperty("--xt-float-notice-height");
      if (lastReportedClearanceRef.current !== 0) {
        lastReportedClearanceRef.current = 0;
        lane.dispatchEvent(new CustomEvent(COMPOSER_FLOAT_NOTICE_RESIZE_EVENT, { bubbles: true }));
      }
    };
  }, []);

  return (
    <div
      ref={laneRef}
      data-chat-composer-floating-layer="true"
      data-placement={placement}
      className={cn("xt-composer-float-lane", className)}
    >
      {children}
    </div>
  );
}

export interface ComposerFloatNoticeProps extends Omit<ComponentProps<"div">, "role"> {
  readonly tone?: ComposerFloatTone;
  readonly role?: "status" | "alert";
  readonly icon?: ReactNode;
  readonly actions?: ReactNode;
  readonly detail?: ReactNode;
  readonly detailClassName?: string | undefined;
  readonly textClassName?: string | undefined;
}

export function ComposerFloatNotice({
  tone = "neutral",
  role,
  icon,
  actions,
  detail,
  detailClassName,
  textClassName,
  className,
  children,
  ...rest
}: ComposerFloatNoticeProps) {
  return (
    <div
      role={role}
      data-composer-float-notice="true"
      data-tone={tone}
      className={cn("xt-composer-float xtwork-panel-enter-bottom", className)}
      {...rest}
    >
      <div className="xt-composer-float-row">
        <div className="xt-composer-float-main">
          {icon ? (
            <span className="xt-composer-float-icon" aria-hidden="true">
              {icon}
            </span>
          ) : null}
          <span className={cn("xtwork-cjk-prose xt-composer-float-text", textClassName)}>
            {children}
          </span>
        </div>
        {actions ? <div className="xt-composer-float-actions">{actions}</div> : null}
      </div>
      {detail ? (
        <div className={cn("xt-composer-float-detail", detailClassName)}>{detail}</div>
      ) : null}
    </div>
  );
}
