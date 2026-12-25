import { useLayoutEffect, useRef, useState, type ComponentProps, type ReactNode } from "react";
import { cn } from "~/lib/utils";
import "../xtwork/xtworkMotion.css";
import "./composerFloatLayer.css";

export type ComposerFloatTone = "neutral" | "amber" | "error" | "info" | "success" | "primary";

export function ComposerFloatLane({
  className,
  children,
}: {
  readonly className?: string | undefined;
  readonly children?: ReactNode;
}) {
  const laneRef = useRef<HTMLDivElement>(null);
  const [placement, setPlacement] = useState<"above" | "below">("above");

  useLayoutEffect(() => {
    const lane = laneRef.current;
    const form = lane?.closest("form");
    if (!lane || !form) return;

    const updatePlacement = () => {
      const laneHeight = lane.offsetHeight;
      if (laneHeight <= 0) {
        setPlacement((prev) => (prev === "above" ? prev : "above"));
        return;
      }
      const formRect = form.getBoundingClientRect();
      const spaceAbove = formRect.top;
      const spaceBelow = window.innerHeight - formRect.bottom;
      const next: "above" | "below" =
        spaceAbove < laneHeight + 4 && spaceBelow >= laneHeight + 4 ? "below" : "above";
      setPlacement((prev) => (prev === next ? prev : next));
    };

    updatePlacement();
    window.addEventListener("resize", updatePlacement);
    const observer =
      typeof ResizeObserver === "function" ? new ResizeObserver(updatePlacement) : null;
    observer?.observe(lane);
    observer?.observe(form);
    return () => {
      window.removeEventListener("resize", updatePlacement);
      observer?.disconnect();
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
