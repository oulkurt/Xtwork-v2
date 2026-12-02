import type { ChangelogEntry } from "@t3tools/shared/xtworkFeedback";
import { BookOpenIcon, ExternalLinkIcon } from "lucide-react";
import { useMemo } from "react";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { formatCalendarDateZh, openExternalFeedbackUrl } from "./feedbackClient";

interface FeedbackChangelogDialogProps {
  readonly open: boolean;
  readonly changelog: ReadonlyArray<ChangelogEntry>;
  readonly onOpenChange: (open: boolean) => void;
  readonly onSelectTicket: (ticketNumber: number) => void;
}

export function FeedbackChangelogDialog({
  open,
  changelog,
  onOpenChange,
  onSelectTicket,
}: FeedbackChangelogDialogProps) {
  const sortedEntries = useMemo(
    () =>
      changelog.slice().sort((left, right) => {
        const leftTs = Date.parse(left.publishedAt);
        const rightTs = Date.parse(right.publishedAt);
        return (
          (Number.isFinite(rightTs) ? rightTs : 0) -
          (Number.isFinite(leftTs) ? leftTs : 0)
        );
      }),
    [changelog],
  );

  return (
    <Dialog onOpenChange={onOpenChange} open={open}>
      <DialogPopup
        className="max-w-xl"
        data-testid="feedback-changelog-dialog"
      >
        <DialogHeader className="border-b border-border/60 pb-4">
          <DialogTitle className="inline-flex items-center gap-2 text-base font-semibold">
            <BookOpenIcon className="size-4 text-muted-foreground" />
            更新日志
          </DialogTitle>
          <DialogDescription className="text-xs text-muted-foreground">
            查看每个版本已解决的意见条目，点击编号可直接跳转对应详情。
          </DialogDescription>
        </DialogHeader>

        <DialogPanel className="space-y-3 py-4">
          {sortedEntries.length === 0 ? (
            <div className="flex flex-col items-center justify-center gap-2 rounded-xl border border-dashed border-border/75 py-10 text-center">
              <BookOpenIcon className="size-5 text-muted-foreground" />
              <p className="text-sm font-medium text-foreground">暂无已发布的更新日志</p>
              <p className="text-xs text-muted-foreground">
                新版本发布后，对应的解决记录会自动出现在这里。
              </p>
            </div>
          ) : (
            sortedEntries.map((entry) => (
              <section
                className="space-y-2.5 rounded-xl border border-border/70 bg-card p-4"
                data-testid={`feedback-changelog-${entry.version}`}
                key={`${entry.version}-${entry.publishedAt}`}
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <span className="rounded-md border border-emerald-500/25 bg-emerald-500/[0.08] px-2 py-0.5 font-mono text-xs font-semibold text-emerald-700 tabular-nums dark:text-emerald-300">
                      {entry.version}
                    </span>
                    <span className="text-xs text-muted-foreground tabular-nums">
                      {formatCalendarDateZh(entry.publishedAt)}
                    </span>
                  </div>
                  {entry.htmlUrl ? (
                    <button
                      className="xtwork-feedback-press inline-flex cursor-pointer items-center gap-1 text-xs font-medium text-muted-foreground hover:text-foreground"
                      onClick={() => openExternalFeedbackUrl(entry.htmlUrl ?? "")}
                      type="button"
                    >
                      <span>发布详情</span>
                      <ExternalLinkIcon className="size-3" />
                    </button>
                  ) : null}
                </div>

                <h3 className="text-sm font-semibold text-foreground">{entry.title}</h3>

                {entry.highlights.length > 0 ? (
                  <ul className="list-disc space-y-1 pl-4 text-xs leading-relaxed text-muted-foreground">
                    {entry.highlights.map((bullet, index) => (
                      <li key={`${entry.version}-highlight-${index}`}>{bullet}</li>
                    ))}
                  </ul>
                ) : null}

                {entry.resolvedNumbers.length > 0 ? (
                  <div className="flex flex-wrap items-center gap-1.5 pt-1">
                    {entry.resolvedNumbers.map((ticketNumber) => (
                      <button
                        className="xtwork-feedback-press inline-flex cursor-pointer items-center rounded-md border border-border/75 bg-muted/50 px-2 py-0.5 font-mono text-[11px] font-medium text-foreground tabular-nums hover:border-foreground/35 hover:bg-muted"
                        data-testid={`feedback-changelog-ticket-${ticketNumber}`}
                        key={ticketNumber}
                        onClick={() => {
                          onOpenChange(false);
                          onSelectTicket(ticketNumber);
                        }}
                        type="button"
                      >
                        #{ticketNumber}
                      </button>
                    ))}
                  </div>
                ) : null}
              </section>
            ))
          )}
        </DialogPanel>

        <DialogFooter variant="bare">
          <Button
            className="xtwork-feedback-press"
            onClick={() => onOpenChange(false)}
            size="sm"
            variant="outline"
          >
            关闭
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
