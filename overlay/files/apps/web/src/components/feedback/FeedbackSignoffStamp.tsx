import type { FeedbackSignoff } from "@t3tools/shared/xtworkFeedback";
import { useMemo } from "react";
import { cn } from "~/lib/utils";

interface FeedbackSignoffStampProps {
  readonly signoff: FeedbackSignoff;
  readonly justSigned?: boolean;
  readonly onAnimationEnd?: () => void;
  readonly className?: string;
}

interface BarcodeBar {
  readonly x: number;
  readonly width: number;
  readonly opacity: number;
}

function generateDeterministicBarcode(seedText: string): ReadonlyArray<BarcodeBar> {
  let hash = 2166136261;
  for (let index = 0; index < seedText.length; index += 1) {
    hash ^= seedText.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  let state = (hash >>> 0) || 0x9e3779b9;
  const nextInt = (max: number): number => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) % max;
  };

  const bars: BarcodeBar[] = [
    { x: 0, width: 2.2, opacity: 0.95 },
    { x: 3.6, width: 1.2, opacity: 0.9 },
  ];

  const widthOptions = [1.2, 1.8, 2.4, 3.4, 4.2] as const;
  const gapOptions = [1.2, 1.8, 2.6, 3.2] as const;

  let cursor = 6.8;
  const endLimit = 171;
  while (cursor < endLimit) {
    const width = widthOptions[nextInt(widthOptions.length)] ?? 1.8;
    const gap = gapOptions[nextInt(gapOptions.length)] ?? 1.8;
    if (cursor + width > endLimit) break;
    const opacity = nextInt(5) === 0 ? 0.72 : 0.95;
    bars.push({ x: Number(cursor.toFixed(1)), width, opacity });
    cursor += width + gap;
  }

  bars.push({ x: 174.2, width: 1.2, opacity: 0.9 });
  bars.push({ x: 176.8, width: 2.2, opacity: 0.95 });
  return bars;
}

export function FeedbackSignoffStamp({
  signoff,
  justSigned = false,
  onAnimationEnd,
  className,
}: FeedbackSignoffStampProps) {
  const bars = useMemo(
    () => generateDeterministicBarcode(`${signoff.ticketNumber}:${signoff.version}`),
    [signoff.ticketNumber, signoff.version],
  );

  return (
    <div
      className={cn(
        "xtwork-signoff-stamp rounded-lg border border-emerald-500/25 bg-emerald-500/[0.06] px-2.5 py-2 dark:border-emerald-400/25 dark:bg-emerald-400/[0.08]",
        className,
      )}
      data-just-signed={justSigned ? "true" : undefined}
      data-testid={`feedback-signoff-stamp-${signoff.ticketNumber}`}
      onAnimationEnd={() => {
        if (justSigned) {
          onAnimationEnd?.();
        }
      }}
    >
      <div className="flex items-stretch justify-between gap-2.5">
        <div className="flex min-w-0 flex-1 flex-col justify-between gap-1.5">
          <svg
            aria-hidden="true"
            className="h-[22px] w-full text-emerald-700/85 dark:text-emerald-400/85"
            preserveAspectRatio="none"
            viewBox="0 0 180 22"
          >
            {bars.map((bar) => (
              <rect
                key={bar.x}
                fill="currentColor"
                fillOpacity={bar.opacity}
                height="22"
                rx="0.4"
                width={bar.width}
                x={bar.x}
                y="0"
              />
            ))}
          </svg>
          <p className="truncate font-mono text-[10.5px] leading-none tracking-tight text-emerald-800/85 tabular-nums dark:text-emerald-300/85">
            #{signoff.ticketNumber} · {signoff.version} · 已解决
          </p>
        </div>

        <div
          aria-hidden="true"
          className="w-px shrink-0 self-stretch border-l border-dashed border-emerald-600/25 dark:border-emerald-400/25"
        />

        <div className="flex min-w-[74px] max-w-[118px] shrink-0 flex-col justify-between gap-1">
          <span className="text-[10px] leading-none font-medium text-emerald-700/75 dark:text-emerald-300/75">
            签收
          </span>
          <div className="relative flex items-end gap-1 pb-0.5">
            <span className="truncate font-serif text-[13.5px] leading-tight italic text-emerald-950 dark:text-emerald-100">
              {signoff.signedBy}
            </span>
            <svg
              aria-hidden="true"
              className="mb-0.5 h-3.5 w-4 shrink-0 text-emerald-600 dark:text-emerald-400"
              fill="none"
              viewBox="0 0 18 14"
            >
              <path
                d="M1.5 8.5L6.2 12.2L16.5 1.8"
                stroke="currentColor"
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth="1.8"
              />
            </svg>
            <svg
              aria-hidden="true"
              className="pointer-events-none absolute inset-x-0 -bottom-0.5 h-[5px] w-full text-emerald-600/45 dark:text-emerald-400/45"
              fill="none"
              preserveAspectRatio="none"
              viewBox="0 0 88 6"
            >
              <path
                d="M1 4.2C24 2.1 58 1.9 87 3.8"
                stroke="currentColor"
                strokeLinecap="round"
                strokeWidth="1.2"
              />
            </svg>
          </div>
        </div>
      </div>
    </div>
  );
}
