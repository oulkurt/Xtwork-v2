import { deriveAvatarColor, type FeedbackItem } from "@t3tools/shared/xtworkFeedback";
import {
  CheckCircle2Icon,
  CornerUpLeftIcon,
  Loader2Icon,
  ShieldCheckIcon,
  XCircleIcon,
  ZapIcon,
} from "lucide-react";
import { cn } from "~/lib/utils";
import { Button } from "../ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import {
  FEEDBACK_CATEGORY_BADGE_CLASSES,
  FEEDBACK_CATEGORY_LABELS,
  formatRelativeTimeZh,
  getAvatarInitials,
} from "./feedbackClient";
import { FeedbackSignoffStamp } from "./FeedbackSignoffStamp";

interface FeedbackCardProps {
  readonly item: FeedbackItem;
  readonly justSigned?: boolean;
  readonly signingOff?: boolean;
  readonly onSelect: (item: FeedbackItem) => void;
  readonly onSignoff: (item: FeedbackItem) => void;
  readonly onSignoffAnimationEnd?: () => void;
  readonly onOpenImage: (
    images: ReadonlyArray<string>,
    index: number,
    trigger?: HTMLElement | null,
  ) => void;
}

function getMaintainerActionLabel(item: FeedbackItem): string {
  const name = item.maintainerName?.trim();
  if (item.status === "accepted") {
    return name ? `${name} 接管` : "已接管";
  }
  if (item.status === "resolved") {
    return name ? `${name} 解决` : "已解决";
  }
  if (item.status === "declined") {
    return name ? `${name} 搁置` : "已搁置";
  }
  return name ? `${name} 备注` : "维护者备注";
}

export function FeedbackCard({
  item,
  justSigned = false,
  signingOff = false,
  onSelect,
  onSignoff,
  onSignoffAnimationEnd,
  onOpenImage,
}: FeedbackCardProps) {
  const authorAvatarColor = item.author.avatarColor || deriveAvatarColor(item.author.displayName);
  const maintainerColor = item.maintainerName
    ? deriveAvatarColor(item.maintainerName)
    : undefined;
  const visibleImages = item.images.slice(0, 3);
  const overflowImageCount = Math.max(0, item.images.length - 3);
  const relativeTime = formatRelativeTimeZh(item.updatedAt || item.createdAt);
  const trimmedBody = item.body.trim();
  const showBodyPreview = trimmedBody.length > 0 && trimmedBody !== item.title.trim();

  return (
    <article
      className="xtwork-feedback-card group cursor-pointer rounded-lg border border-border/75 bg-card p-3.5 text-card-foreground shadow-[0_1px_2px_rgba(0,0,0,0.03)] hover:border-border dark:shadow-none"
      data-testid={`feedback-card-${item.number}`}
      onClick={() => onSelect(item)}
    >
      <div className="space-y-2.5">
        <div className="flex items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-1.5">
            <span className="xtwork-tabular font-mono text-[11.5px] font-medium text-muted-foreground tabular-nums">
              #{item.number}
            </span>
            <span
              className={cn(
                "inline-flex shrink-0 items-center rounded-md border px-1.5 py-0.5 text-[11px] leading-none font-medium",
                FEEDBACK_CATEGORY_BADGE_CLASSES[item.category],
              )}
            >
              {FEEDBACK_CATEGORY_LABELS[item.category]}
            </span>
          </div>
          {relativeTime ? (
            <span className="xtwork-tabular shrink-0 text-[11px] text-muted-foreground tabular-nums">
              {relativeTime}
            </span>
          ) : null}
        </div>

        <h3 className="xtwork-cjk-heading text-[13.5px] leading-snug font-semibold text-foreground break-words">
          <button
            className="w-full cursor-pointer text-left outline-none focus-visible:underline"
            onClick={(event) => {
              event.stopPropagation();
              onSelect(item);
            }}
            type="button"
          >
            {item.title}
          </button>
        </h3>

        {showBodyPreview ? (
          <p
            className={cn(
              "xtwork-cjk-prose text-xs leading-relaxed text-muted-foreground break-words",
              item.maintainerNote ? "line-clamp-2" : "line-clamp-3",
            )}
          >
            {trimmedBody}
          </p>
        ) : null}

        {item.maintainerNote ? (
          <div className="space-y-1.5 rounded-md border border-border/55 bg-muted/50 px-2.5 py-2 dark:bg-muted/30">
            <p className="xtwork-cjk-prose line-clamp-3 text-xs leading-relaxed text-foreground/85 break-words">
              {item.maintainerNote}
            </p>
            <div className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
              {item.maintainerName ? (
                <span
                  aria-hidden="true"
                  className="inline-flex size-4 shrink-0 items-center justify-center rounded-[4px] text-[9px] font-semibold text-white"
                  style={{ backgroundColor: maintainerColor }}
                >
                  {getAvatarInitials(item.maintainerName)}
                </span>
              ) : null}
              <span className="truncate font-medium text-foreground/75">
                {getMaintainerActionLabel(item)}
              </span>
              {item.resolvedVersion ? (
                <span className="xtwork-tabular ml-auto shrink-0 rounded bg-background/80 px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground tabular-nums">
                  {item.resolvedVersion}
                </span>
              ) : null}
            </div>
          </div>
        ) : null}

        {visibleImages.length > 0 ? (
          <div className="flex items-center gap-1.5">
            {visibleImages.map((src, index) => {
              const showOverflow = index === 2 && overflowImageCount > 0;
              return (
                <button
                  aria-label={`查看截图 ${index + 1}`}
                  className="xtwork-feedback-press relative size-[52px] shrink-0 cursor-pointer overflow-hidden rounded-md border border-border/70 bg-muted outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  key={`${src}-${index}`}
                  onClick={(event) => {
                    event.stopPropagation();
                    onOpenImage(item.images, index, event.currentTarget);
                  }}
                  type="button"
                >
                  <img
                    alt={`意见 #${item.number} 截图 ${index + 1}`}
                    className="size-full object-cover"
                    loading="lazy"
                    src={src}
                  />
                  {showOverflow ? (
                    <span className="xtwork-tabular absolute inset-0 flex items-center justify-center bg-black/55 font-mono text-xs font-semibold text-white tabular-nums">
                      +{overflowImageCount}
                    </span>
                  ) : null}
                </button>
              );
            })}
          </div>
        ) : null}

        {item.diagnosticId ? (
          <div>
            <span className="inline-flex items-center gap-1 rounded-md border border-emerald-500/25 bg-emerald-500/[0.06] px-2 py-0.5 text-[11px] font-medium text-emerald-700 dark:border-emerald-400/25 dark:bg-emerald-400/[0.08] dark:text-emerald-300">
              <ShieldCheckIcon className="size-3 shrink-0" />
              已附诊断包 · 仅开发者可见
            </span>
          </div>
        ) : null}

        <div className="flex items-center justify-between gap-2 border-t border-border/50 pt-2">
          <div className="flex min-w-0 items-center gap-1.5">
            <span
              aria-hidden="true"
              className="inline-flex size-5 shrink-0 items-center justify-center rounded-full text-[10px] font-semibold text-white"
              style={{ backgroundColor: authorAvatarColor }}
            >
              {getAvatarInitials(item.author.displayName)}
            </span>
            <span className="truncate text-xs text-muted-foreground">
              {item.author.displayName}
            </span>
            {item.author.isCompanyMember ? (
              <span className="shrink-0 rounded bg-muted px-1 py-0.5 text-[10px] leading-none font-medium text-muted-foreground">
                企业
              </span>
            ) : null}
          </div>

          <div className="flex shrink-0 items-center gap-2 text-xs text-muted-foreground">
            {item.replyCount > 0 ? (
              <Tooltip>
                <TooltipTrigger
                  render={
                    <span
                      aria-label={`${item.replyCount} 条回复`}
                      className="xtwork-tabular inline-flex items-center gap-0.5 tabular-nums"
                    >
                      <CornerUpLeftIcon className="size-3.5" />
                      {item.replyCount}
                    </span>
                  }
                />
                <TooltipPopup side="top">{item.replyCount} 条回复</TooltipPopup>
              </Tooltip>
            ) : (
              <Tooltip>
                <TooltipTrigger
                  render={
                    <span aria-label="暂无回复" className="inline-flex items-center opacity-45">
                      <CornerUpLeftIcon className="size-3.5" />
                    </span>
                  }
                />
                <TooltipPopup side="top">暂无回复</TooltipPopup>
              </Tooltip>
            )}

            {item.status === "accepted" ? (
              <Tooltip>
                <TooltipTrigger
                  render={
                    <span
                      aria-label="已接管"
                      className="inline-flex items-center rounded-xs outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      tabIndex={0}
                    >
                      <ZapIcon className="size-3.5 text-amber-600 dark:text-amber-400" />
                    </span>
                  }
                />
                <TooltipPopup side="top">已接管</TooltipPopup>
              </Tooltip>
            ) : null}

            {item.status === "resolved" ? (
              <Tooltip>
                <TooltipTrigger
                  render={
                    <span
                      aria-label="已解决"
                      className="inline-flex items-center rounded-xs outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      tabIndex={0}
                    >
                      <CheckCircle2Icon className="size-3.5 text-emerald-600 dark:text-emerald-400" />
                    </span>
                  }
                />
                <TooltipPopup side="top">已解决</TooltipPopup>
              </Tooltip>
            ) : null}

            {item.status === "declined" ? (
              <span className="inline-flex items-center gap-0.5 text-[11px] text-muted-foreground">
                <XCircleIcon className="size-3.5" />
                已搁置
              </span>
            ) : null}
          </div>
        </div>

        {item.status === "resolved" && item.signoff ? (
          <FeedbackSignoffStamp
            justSigned={justSigned}
            {...(onSignoffAnimationEnd ? { onAnimationEnd: onSignoffAnimationEnd } : {})}
            signoff={item.signoff}
          />
        ) : null}

        {item.status === "resolved" && !item.signoff && item.isMine ? (
          <div
            className="flex items-center justify-between gap-2 rounded-md border border-dashed border-emerald-500/35 bg-emerald-500/[0.04] px-2.5 py-1.5 dark:border-emerald-400/30 dark:bg-emerald-400/[0.06]"
            onClick={(event) => event.stopPropagation()}
          >
            <span className="inline-flex items-center gap-1 text-[11.5px] font-medium text-emerald-700 dark:text-emerald-300">
              <CheckCircle2Icon className="size-3.5 shrink-0" />
              已解决待签收
            </span>
            <Button
              className="xtwork-feedback-press min-w-[5.25rem] border-emerald-600/30 bg-background text-emerald-700 hover:border-emerald-600/50 hover:bg-emerald-500/10 dark:border-emerald-400/30 dark:text-emerald-300 dark:hover:bg-emerald-400/15"
              data-testid={`feedback-signoff-btn-${item.number}`}
              disabled={signingOff}
              onClick={(event) => {
                event.stopPropagation();
                onSignoff(item);
              }}
              size="xs"
              variant="outline"
            >
              {signingOff ? (
                <>
                  <Loader2Icon className="size-3 motion-safe:animate-spin" />
                  签收中...
                </>
              ) : (
                "点击签收"
              )}
            </Button>
          </div>
        ) : null}
      </div>
    </article>
  );
}
