import { useEffect, useRef } from "react";
import { AlertCircleIcon, ArrowUpRightIcon, CornerDownRightIcon, XIcon } from "lucide-react";
import type { EnvironmentId } from "@t3tools/contracts";
import { usePrimaryEnvironmentId } from "../../state/environments";
import { ComposerFloatNotice } from "../chat/ComposerFloatNotice";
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

const REPLY_QUOTE_BLOCKING_SELECTORS = [
  '[role="dialog"]',
  '[role="alertdialog"]',
  '[role="menu"]',
  '[role="listbox"]',
  "[data-app-modal]",
  ".xt-badge-dock",
  ".xt-badge-tray",
  '[data-slot="dialog-popup"]:is([data-open],[data-ending-style])',
  '[data-slot="alert-dialog-popup"]:is([data-open],[data-ending-style])',
  '[data-slot="command-dialog-popup"]:is([data-open],[data-ending-style])',
  '[data-slot="menu-popup"]:is([data-open],[data-ending-style])',
  '[data-slot="select-popup"]:is([data-open],[data-ending-style])',
  '[data-slot="popover-popup"]:is([data-open],[data-ending-style])',
  '[data-slot="combobox-popup"]:is([data-open],[data-ending-style])',
].join(",");

export function LeaderReplyQuoteBar({
  environmentId: environmentIdProp,
  activeThreadId,
  onOpenThread,
}: LeaderReplyQuoteBarProps) {
  const barRef = useRef<HTMLDivElement>(null);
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
    const form = barRef.current?.closest<HTMLElement>('form[data-chat-composer-form="true"]') ?? null;
    const target: EventTarget = form ?? window;
    const onKeyDown = (rawEvent: Event) => {
      const event = rawEvent as KeyboardEvent;
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) {
        return;
      }
      if (form) {
        const active = document.activeElement;
        if (!(active instanceof Node) || !form.contains(active)) {
          return;
        }
      }
      if (document.querySelector(REPLY_QUOTE_BLOCKING_SELECTORS)) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      clearReplyQuote(quote.environmentId, quote.originThreadId);
    };
    target.addEventListener("keydown", onKeyDown, false);
    return () => {
      target.removeEventListener("keydown", onKeyDown, false);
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
    <ComposerFloatNotice
      ref={barRef}
      role="status"
      tone="primary"
      data-testid="leader-reply-quote-bar"
      data-task-id={quote.taskId}
      data-work-thread-id={quote.threadId}
      icon={<CornerDownRightIcon aria-hidden="true" />}
      textClassName="truncate font-medium"
      detail={
        error ? (
          <div
            data-testid="leader-reply-quote-error"
            role="alert"
            className="flex items-start gap-1.5 leading-snug text-destructive"
          >
            <AlertCircleIcon aria-hidden="true" className="mt-0.5 size-3 shrink-0" />
            <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{error}</span>
          </div>
        ) : null
      }
      actions={
        <>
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
        </>
      }
    >
      <span data-testid="leader-reply-quote-label" title={quoteLabel}>
        {quoteLabel}
      </span>
    </ComposerFloatNotice>
  );
}
