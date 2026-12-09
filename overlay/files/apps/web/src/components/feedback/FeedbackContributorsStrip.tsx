import {
  deriveAvatarColor,
  type ContributorBucket,
  type ContributorRange,
} from "@t3tools/shared/xtworkFeedback";
import { CheckCircle2Icon, ChevronLeftIcon, ChevronRightIcon, UsersIcon, XIcon } from "lucide-react";
import { cn } from "~/lib/utils";
import { handleRovingKeyDown } from "../xtwork/useRovingTabIndex";
import { useScrollEdgeFade } from "../xtwork/useScrollEdgeFade";
import { getAvatarInitials } from "./feedbackClient";

interface FeedbackContributorsStripProps {
  readonly range: ContributorRange;
  readonly onRangeChange: (range: ContributorRange) => void;
  readonly bucket: ContributorBucket;
  readonly activeContributorKey: string | null;
  readonly activeContributorLabel: string | null;
  readonly onToggleContributor: (key: string) => void;
  readonly onClearContributor: () => void;
}

const RANGE_OPTIONS: ReadonlyArray<{ readonly value: ContributorRange; readonly label: string }> = [
  { value: "week", label: "周" },
  { value: "month", label: "月" },
  { value: "all", label: "总" },
];

export function FeedbackContributorsStrip({
  range,
  onRangeChange,
  bucket,
  activeContributorKey,
  activeContributorLabel,
  onToggleContributor,
  onClearContributor,
}: FeedbackContributorsStripProps) {
  const {
    ref: scrollFadeRef,
    canScrollStart,
    canScrollEnd,
    scrollByStep,
  } = useScrollEdgeFade<HTMLDivElement>();

  return (
    <section
      aria-label="贡献者榜单"
      className="space-y-2"
      data-testid="feedback-contributors-strip"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <span className="inline-flex items-center gap-1.5 font-semibold text-foreground">
            <UsersIcon className="size-3.5 text-muted-foreground" />
            贡献者
          </span>
          <span
            className="xtwork-tabular text-muted-foreground tabular-nums"
            data-testid="feedback-contributors-summary"
          >
            {bucket.resolvedTotal} 条已解决 · {bucket.contributorTotal} 位贡献者
          </span>
          {activeContributorKey ? (
            <button
              className="xtwork-feedback-press inline-flex cursor-pointer items-center gap-1 rounded-full border border-foreground/20 bg-foreground/8 px-2 py-0.5 text-[11px] font-medium text-foreground hover:bg-foreground/12"
              data-testid="feedback-clear-contributor"
              onClick={onClearContributor}
              type="button"
            >
              <span>贡献者：{activeContributorLabel ?? activeContributorKey}</span>
              <XIcon className="size-3" />
            </button>
          ) : null}
        </div>

        <div
          aria-label="贡献榜时间范围"
          className="inline-flex items-center rounded-lg border border-border/70 bg-muted/45 p-0.5 dark:bg-muted/25"
          role="tablist"
        >
          {RANGE_OPTIONS.map((option, index) => {
            const selected = range === option.value;
            return (
              <button
                aria-selected={selected}
                className={cn(
                  "xtwork-tabular cursor-pointer rounded-md px-2.5 py-0.5 text-xs tabular-nums outline-none transition-colors duration-150 motion-reduce:transition-none focus-visible:ring-2 focus-visible:ring-ring",
                  selected
                    ? "bg-card font-semibold text-foreground shadow-xs"
                    : "text-muted-foreground hover:text-foreground",
                )}
                data-testid={`feedback-range-${option.value}`}
                key={option.value}
                onClick={() => onRangeChange(option.value)}
                onKeyDown={(event) =>
                  handleRovingKeyDown(
                    event,
                    index,
                    RANGE_OPTIONS.length,
                    (nextIndex) => {
                      const next = RANGE_OPTIONS[nextIndex];
                      if (next) onRangeChange(next.value);
                    },
                    "horizontal",
                  )
                }
                role="tab"
                tabIndex={selected ? 0 : -1}
                type="button"
              >
                {option.label}
              </button>
            );
          })}
        </div>
      </div>

      <div className="relative rounded-xl border border-border/60 bg-muted/35 p-1.5 dark:bg-muted/20">
        {bucket.leaders.length === 0 ? (
          <div className="px-2.5 py-1.5 text-xs text-muted-foreground">
            该时段暂无贡献记录，提交第一条意见即可上榜。
          </div>
        ) : (
          <>
            {canScrollStart ? (
              <button
                aria-label="向左滚动贡献者列表"
                className="xtwork-press absolute top-1/2 left-2 z-10 inline-flex size-6 -translate-y-1/2 cursor-pointer items-center justify-center rounded-full border border-border/80 bg-card/95 text-muted-foreground shadow-xs backdrop-blur-xs transition-colors duration-150 motion-reduce:transition-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
                onClick={() => scrollByStep(-220)}
                type="button"
              >
                <ChevronLeftIcon className="size-3.5" />
              </button>
            ) : null}
            <div
              className="xtwork-feedback-scroll xtwork-scroll-fade flex items-center gap-1.5 overflow-x-auto pb-0.5"
              data-fade-end={canScrollEnd ? "true" : "false"}
              data-fade-start={canScrollStart ? "true" : "false"}
              ref={scrollFadeRef}
            >
              {bucket.leaders.map((leader) => {
                const isActive = activeContributorKey === leader.key;
                const avatarBg = leader.avatarColor || deriveAvatarColor(leader.name);
                return (
                  <button
                    aria-pressed={isActive}
                    className={cn(
                      "xtwork-feedback-press inline-flex shrink-0 cursor-pointer items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs outline-none transition-colors duration-150 motion-reduce:transition-none focus-visible:ring-2 focus-visible:ring-ring",
                      isActive
                        ? "border-foreground/45 bg-card text-foreground shadow-xs ring-1 ring-foreground/15"
                        : "border-border/65 bg-card/90 text-foreground hover:border-border hover:bg-card",
                    )}
                    data-testid={`feedback-contributor-${leader.key}`}
                    key={leader.key}
                    onClick={() => onToggleContributor(leader.key)}
                    type="button"
                  >
                    <span
                      aria-hidden="true"
                      className="inline-flex size-5 shrink-0 items-center justify-center rounded-full text-[10px] font-semibold text-white"
                      style={{ backgroundColor: avatarBg }}
                    >
                      {getAvatarInitials(leader.name)}
                    </span>
                    <span className="max-w-[96px] truncate font-medium text-foreground">
                      {leader.name}
                    </span>
                    <span className="xtwork-tabular inline-flex items-center gap-0.5 tabular-nums">
                      <CheckCircle2Icon className="size-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" />
                      <span className="font-semibold text-foreground">{leader.resolvedCount}</span>
                      <span className="text-muted-foreground/60">·</span>
                      <span className="text-muted-foreground">{leader.totalCount}</span>
                    </span>
                  </button>
                );
              })}
            </div>
            {canScrollEnd ? (
              <button
                aria-label="向右滚动贡献者列表"
                className="xtwork-press absolute top-1/2 right-2 z-10 inline-flex size-6 -translate-y-1/2 cursor-pointer items-center justify-center rounded-full border border-border/80 bg-card/95 text-muted-foreground shadow-xs backdrop-blur-xs transition-colors duration-150 motion-reduce:transition-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
                onClick={() => scrollByStep(220)}
                type="button"
              >
                <ChevronRightIcon className="size-3.5" />
              </button>
            ) : null}
          </>
        )}
      </div>
    </section>
  );
}
