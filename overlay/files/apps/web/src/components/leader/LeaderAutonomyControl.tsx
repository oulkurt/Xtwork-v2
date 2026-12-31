import { useCallback, type KeyboardEvent } from "react";
import { EyeIcon, Loader2Icon, SparklesIcon } from "lucide-react";
import { handleRovingKeyDown } from "../xtwork/useRovingTabIndex";
import type { NavigatorAutonomyMode } from "./leaderTypes";

export interface LeaderAutonomyControlProps {
  readonly value: NavigatorAutonomyMode;
  readonly busy?: boolean;
  readonly disabled?: boolean;
  readonly compact?: boolean;
  readonly lang?: "zh" | "en";
  readonly onSelect: (mode: NavigatorAutonomyMode) => void;
}

const MODES: readonly NavigatorAutonomyMode[] = ["observe", "assist"];

export function LeaderAutonomyControl({
  value,
  busy = false,
  disabled = false,
  compact = false,
  lang = "zh",
  onSelect,
}: LeaderAutonomyControlProps) {
  const isEn = lang === "en";
  const inactive = busy || disabled;
  const checkedIndex = Math.max(0, MODES.indexOf(value));

  const handleKeyDown = useCallback(
    (event: KeyboardEvent<HTMLElement>) => {
      if (inactive) return;
      handleRovingKeyDown(
        event,
        checkedIndex,
        MODES.length,
        (nextIndex) => {
          const nextMode = MODES[nextIndex];
          if (nextMode && nextMode !== value) {
            onSelect(nextMode);
          }
        },
        "horizontal",
      );
    },
    [inactive, checkedIndex, value, onSelect],
  );

  const meta = (mode: NavigatorAutonomyMode) =>
    mode === "observe"
      ? {
          icon: EyeIcon,
          short: isEn ? "Observe" : "观察",
          full: isEn ? "Observe quietly" : "静默观察",
        }
      : {
          icon: SparklesIcon,
          short: isEn ? "Assist" : "协助",
          full: isEn ? "Assist proactively" : "主动协助",
        };

  return (
    <div className="flex min-w-0 shrink-0 items-center gap-1.5">
      <div
        role="radiogroup"
        aria-label={isEn ? "Navigator autonomy" : "领航员自主程度"}
        aria-busy={busy || undefined}
        data-testid="leader-autonomy-control"
        data-value={value}
        className="inline-flex min-w-0 shrink-0 items-center gap-0.5 rounded-full border border-border/70 bg-muted/40 p-0.5"
      >
        {MODES.map((mode, index) => {
          const item = meta(mode);
          const Icon = item.icon;
          const checked = mode === value;
          return (
            <button
              key={mode}
              type="button"
              role="radio"
              aria-checked={checked}
              aria-disabled={inactive || undefined}
              aria-label={item.full}
              title={item.full}
              tabIndex={checked ? 0 : -1}
              data-testid={`leader-autonomy-${mode}`}
              data-checked={checked ? "true" : "false"}
              data-roving-index={index}
              onClick={() => {
                if (inactive || mode === value) return;
                onSelect(mode);
              }}
              onKeyDown={handleKeyDown}
              className={`xtwork-press inline-flex h-6 min-w-0 items-center gap-1 rounded-full px-2 text-[11px] font-medium leading-none outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-background ${
                checked
                  ? "bg-background text-foreground shadow-xs ring-1 ring-border"
                  : "text-muted-foreground hover:text-foreground"
              } ${inactive ? "cursor-not-allowed opacity-60" : ""} ${compact ? "px-1.5" : "px-2.5"}`}
            >
              <Icon className="size-3.5 shrink-0" aria-hidden="true" />
              <span className="min-w-0 truncate">{compact ? item.short : item.full}</span>
              <span
                className={`size-1 shrink-0 rounded-full ${checked ? "bg-emerald-500" : "bg-transparent"}`}
                aria-hidden="true"
              />
            </button>
          );
        })}
      </div>
      {busy ? (
        <Loader2Icon
          className="size-3.5 shrink-0 motion-safe:animate-spin text-muted-foreground"
          aria-label={isEn ? "Saving" : "保存中"}
        />
      ) : null}
    </div>
  );
}
