import { useEffect } from "react";
import { AlertCircleIcon, ArrowUpRightIcon, CornerDownRightIcon, XIcon } from "lucide-react";
import type { EnvironmentId } from "@t3tools/contracts";
import { usePrimaryEnvironmentId } from "../../state/environments";
import "../xtwork/xtworkMotion.css";
import "./leaderSpatialTile.css";
import { isPrimaryDesktopEnvironment } from "./leaderDirectoryStore";
import { useNavigatorLang } from "./leaderTypes";
import { useLeaderWorkCardsContext } from "./LeaderWorkCardsContext";
import {
  clearReplyQuote,
  useActiveReplyQuote,
  useReplyQuoteError,
} from "./leaderWorkCardsStore";

export interface LeaderReplyQuoteBarProps {
  readonly environmentId?: EnvironmentId | string | null;
  readonly activeThreadId: string | null;
  readonly onOpenThread?: (threadId: string) => void;
}

export function LeaderReplyQuoteBar({
  environmentId: environmentIdProp,
  activeThreadId,
  onOpenThread,
}: LeaderReplyQuoteBarProps) {
  const workCardsCtx = useLeaderWorkCardsContext();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const resolvedEnvironmentId = environmentIdProp ?? workCardsCtx?.environmentId ?? null;
  const isPrimaryDesktop = isPrimaryDesktopEnvironment(
    resolvedEnvironmentId,
    primaryEnvironmentId,
  );
  const quote = useActiveReplyQuote(
    isPrimaryDesktop ? resolvedEnvironmentId : null,
    isPrimaryDesktop ? activeThreadId : null,
  );
  const error = useReplyQuoteError(
    isPrimaryDesktop ? resolvedEnvironmentId : null,
    isPrimaryDesktop ? activeThreadId : null,
  );
  const lang = useNavigatorLang();
  const isEn = lang === "en";

  useEffect(() => {
    if (!quote) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      clearReplyQuote(quote.environmentId, quote.originThreadId);
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [quote]);

  if (!isPrimaryDesktop || !quote) return null;

  const handleOpen = () => {
    if (onOpenThread) {
      onOpenThread(quote.threadId);
    } else {
      workCardsCtx?.openThread(quote.threadId);
    }
  };

  const quoteLabel = isEn
    ? `Replying to "${quote.title}" · ${quote.assigneeName}`
    : `回复「${quote.title}」 · ${quote.assigneeName}`;

  return (
    <div
      data-testid="leader-reply-quote-bar"
      data-task-id={quote.taskId}
      data-work-thread-id={quote.threadId}
      className="xtwork-quote-bar mx-3 mb-1.5 flex flex-col gap-1 rounded-[11px] border border-primary/30 bg-primary/[0.06] px-3 py-1.5 text-xs text-foreground"
    >
      <div className="flex min-w-0 items-center justify-between gap-2">
        <div className="flex min-w-0 flex-1 items-center gap-1.5">
          <CornerDownRightIcon
            aria-hidden="true"
            className="size-3.5 shrink-0 text-primary"
          />
          <span
            data-testid="leader-reply-quote-label"
            title={quoteLabel}
            className="min-w-0 truncate font-medium"
          >
            {quoteLabel}
          </span>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {onOpenThread || workCardsCtx ? (
            <button
              type="button"
              data-testid="leader-reply-quote-open"
              onClick={handleOpen}
              className="xtwork-press inline-flex shrink-0 items-center gap-0.5 whitespace-nowrap rounded px-1.5 py-0.5 text-[11px] font-medium text-primary transition-colors hover:bg-primary/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none"
            >
              <span>{isEn ? "Open" : "打开"}</span>
              <ArrowUpRightIcon aria-hidden="true" className="size-3 shrink-0" />
            </button>
          ) : null}
          <button
            type="button"
            data-testid="leader-reply-quote-close"
            aria-label={isEn ? "Cancel reply quote" : "取消引用回复"}
            title={isEn ? "Cancel reply quote (Esc)" : "取消引用回复 (Esc)"}
            onClick={() => clearReplyQuote(quote.environmentId, quote.originThreadId)}
            className="xtwork-press inline-flex size-5 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none"
          >
            <XIcon aria-hidden="true" className="size-3.5" />
          </button>
        </div>
      </div>
      {error ? (
        <div
          data-testid="leader-reply-quote-error"
          role="alert"
          className="flex items-start gap-1.5 text-[11px] leading-snug text-destructive"
        >
          <AlertCircleIcon aria-hidden="true" className="mt-0.5 size-3 shrink-0" />
          <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{error}</span>
        </div>
      ) : null}
    </div>
  );
}
