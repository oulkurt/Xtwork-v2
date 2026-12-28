import type { TeamAttachment } from "@t3tools/shared/xtworkTeam";
import { AlertCircleIcon } from "lucide-react";
import { memo, useEffect, useRef, useState } from "react";
import { cn } from "~/lib/utils";
import { Dialog, DialogPopup, DialogTitle } from "../ui/dialog";
import { fetchTeamAttachmentObjectUrl } from "./teamApiClient";

function formatCompactBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb < 10 ? kb.toFixed(1) : Math.round(kb)} KB`;
  return `${(kb / 1024).toFixed(2)} MB`;
}

export const TeamAttachmentImage = memo(function TeamAttachmentImage({
  attachment,
}: {
  attachment: TeamAttachment;
}) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [inView, setInView] = useState(() => typeof IntersectionObserver === "undefined");
  const [resolvedSrc, setResolvedSrc] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (typeof IntersectionObserver === "undefined") {
      setInView(true);
      return;
    }
    const element = containerRef.current;
    if (!element) return;
    const observer = new IntersectionObserver(
      (entries) => {
        const visible = entries.some((entry) => entry.isIntersecting);
        setInView(visible);
      },
      { rootMargin: "400px 0px" },
    );
    observer.observe(element);
    return () => {
      observer.disconnect();
    };
  }, []);

  const shouldLoad = inView || open;

  useEffect(() => {
    if (!shouldLoad) {
      setResolvedSrc(null);
      return;
    }
    const controller = new AbortController();
    let revokeFn: (() => void) | null = null;
    setFailed(false);
    setResolvedSrc(null);

    void fetchTeamAttachmentObjectUrl(attachment.url, controller.signal)
      .then((result) => {
        if (controller.signal.aborted) {
          result.revoke();
          return;
        }
        revokeFn = result.revoke;
        setResolvedSrc(result.src);
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setFailed(true);
        }
      });

    return () => {
      controller.abort();
      revokeFn?.();
    };
  }, [attachment.url, shouldLoad]);

  if (failed) {
    return (
      <div
        ref={containerRef}
        className="inline-flex items-center gap-2 rounded-lg border border-border/70 bg-muted/40 px-3 py-2 text-xs text-muted-foreground"
      >
        <AlertCircleIcon className="size-3.5 shrink-0" />
        <span className="max-w-44 truncate">{attachment.name}</span>
      </div>
    );
  }

  if (!resolvedSrc) {
    return (
      <div
        ref={containerRef}
        className={cn(
          "h-28 w-40 rounded-lg border border-border/60 bg-muted/50",
          shouldLoad && "motion-safe:animate-pulse",
        )}
      />
    );
  }

  return (
    <div ref={containerRef} className="inline-flex max-w-full">
      <button
        ref={trigger}
        className="xtwork-team-press group relative overflow-hidden rounded-lg border border-border/70 bg-muted/30 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring"
        onClick={() => setOpen(true)}
        type="button"
      >
        <img
          alt={attachment.name}
          className="max-h-56 max-w-full object-cover transition-opacity motion-reduce:transition-none group-hover:opacity-95"
          loading="lazy"
          src={resolvedSrc}
        />
        <span className="xtwork-tabular pointer-events-none absolute inset-x-0 bottom-0 truncate bg-gradient-to-t from-black/65 via-black/30 to-transparent px-2 py-1 text-[10.5px] text-white tabular-nums opacity-0 transition-opacity motion-reduce:transition-none group-hover:opacity-100 group-focus-visible:opacity-100">
          {attachment.name} · {formatCompactBytes(attachment.size)}
        </span>
      </button>

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogPopup className="max-w-3xl overflow-hidden p-0" finalFocus={trigger}>
          <DialogTitle className="truncate border-b border-border/60 px-4 py-3 pr-12 text-sm">
            {attachment.name} · {formatCompactBytes(attachment.size)}
          </DialogTitle>
          <div className="flex max-h-[75vh] justify-center bg-muted/30 p-4">
            <img
              alt={attachment.name}
              className="max-h-[68vh] max-w-full rounded-lg object-contain"
              src={resolvedSrc}
            />
          </div>
        </DialogPopup>
      </Dialog>
    </div>
  );
});
