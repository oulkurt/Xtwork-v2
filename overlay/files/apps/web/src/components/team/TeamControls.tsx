import { CheckIcon, CopyIcon, SparklesIcon } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { cn } from "~/lib/utils";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";
import { getTeamErrorMessage } from "./teamApiClient";
import {
  deriveTeamAvatarColor,
  getTeamInitials,
  resolveTeamAvatarUrl,
  type TeamStatusBadgeTone,
  type TeamStatusPill,
} from "./teamViewHelpers";

const STATUS_TONE_CLASSES: Readonly<Record<TeamStatusBadgeTone, string>> = {
  success:
    "border-emerald-500/25 bg-emerald-500/[0.08] text-emerald-700 dark:border-emerald-400/25 dark:bg-emerald-400/[0.1] dark:text-emerald-300",
  warning:
    "border-amber-500/25 bg-amber-500/[0.08] text-amber-700 dark:border-amber-400/25 dark:bg-amber-400/[0.1] dark:text-amber-300",
  danger:
    "border-rose-500/25 bg-rose-500/[0.08] text-rose-700 dark:border-rose-400/25 dark:bg-rose-400/[0.1] dark:text-rose-300",
  muted: "border-border/70 bg-muted/60 text-muted-foreground",
};

const STATUS_DOT_CLASSES: Readonly<Record<TeamStatusBadgeTone, string>> = {
  success: "bg-emerald-500 dark:bg-emerald-400",
  warning: "bg-amber-500 dark:bg-amber-400",
  danger: "bg-rose-500 dark:bg-rose-400",
  muted: "bg-muted-foreground/60",
};

export function TeamStatusBadge({ pill }: { readonly pill: TeamStatusPill }) {
  return (
    <span
      className={cn(
        "inline-flex max-w-full items-center gap-1 rounded-full border px-2 py-1 text-[11px] leading-none font-medium",
        STATUS_TONE_CLASSES[pill.tone],
      )}
      title={pill.detail ?? pill.label}
    >
      <span className={cn("size-1.5 shrink-0 rounded-full", STATUS_DOT_CLASSES[pill.tone])} />
      <span className="truncate">{pill.label}</span>
    </span>
  );
}

export function TeamAvatar({
  name,
  avatarHash,
  isAssistant = false,
  size = "md",
}: {
  readonly name: string;
  readonly avatarHash?: string | null;
  readonly isAssistant?: boolean;
  readonly size?: "sm" | "md";
}) {
  const [imgFailed, setImgFailed] = useState(false);
  const pixelSize = size === "sm" ? 48 : 64;
  const gravatarUrl = useMemo(
    () => (isAssistant ? null : resolveTeamAvatarUrl(avatarHash, pixelSize)),
    [avatarHash, isAssistant, pixelSize],
  );

  useEffect(() => {
    setImgFailed(false);
  }, [gravatarUrl]);

  const sizeClass = size === "sm" ? "size-6 text-[10px]" : "size-8 text-xs";

  if (isAssistant) {
    return (
      <span
        aria-hidden="true"
        className={cn(
          "inline-flex shrink-0 items-center justify-center rounded-lg border border-primary/25 bg-primary/10 text-primary",
          sizeClass,
        )}
      >
        <SparklesIcon className={size === "sm" ? "size-3" : "size-4"} />
      </span>
    );
  }

  if (gravatarUrl && !imgFailed) {
    return (
      <img
        alt={name}
        className={cn("shrink-0 rounded-lg border border-border/50 object-cover", sizeClass)}
        loading="lazy"
        onError={() => setImgFailed(true)}
        src={gravatarUrl}
      />
    );
  }

  return (
    <span
      aria-hidden="true"
      className={cn(
        "inline-flex shrink-0 items-center justify-center rounded-lg font-semibold text-white select-none",
        sizeClass,
      )}
      style={{ backgroundColor: deriveTeamAvatarColor(name) }}
    >
      {getTeamInitials(name)}
    </span>
  );
}

export function TeamCopyButton({ value, label }: { value: string; label: string }) {
  const { isCopied: copied, copyToClipboard } = useCopyToClipboard({
    onError: () => toastManager.add({ type: "error", title: "复制失败，请手动选择内容复制。" }),
  });
  return (
    <Button
      type="button"
      size="icon-xs"
      variant="ghost"
      className="shrink-0"
      aria-label={copied ? "已复制" : label}
      title={copied ? "已复制" : label}
      onClick={() => copyToClipboard(value)}
    >
      <span className="xtwork-icon-swap" data-active={copied}>
        <CopyIcon className="xtwork-icon-a size-3.5" />
        <CheckIcon className="xtwork-icon-b size-3.5 text-emerald-600 dark:text-emerald-400" />
      </span>
    </Button>
  );
}

export function useTeamAction() {
  const [pending, setPending] = useState(false);
  const busy = useRef(false);
  async function run(action: () => Promise<void>) {
    if (busy.current) return;
    busy.current = true;
    setPending(true);
    try {
      await action();
    } catch (error) {
      toastManager.add({ type: "error", title: getTeamErrorMessage(error, "操作失败，请重试。") });
    } finally {
      busy.current = false;
      setPending(false);
    }
  }
  return { pending, run };
}

export function ArmedButton({
  label,
  icon,
  onConfirm,
  disabled,
}: {
  label: string;
  icon?: ReactNode;
  onConfirm: () => Promise<void>;
  disabled?: boolean;
}) {
  const [armed, setArmed] = useState(false);
  const { run, pending } = useTeamAction();
  const title = armed ? `确认${label}` : label;
  return (
    <Button
      aria-label={title}
      title={title}
      aria-busy={pending}
      type="button"
      variant={armed ? "destructive" : "ghost"}
      size={icon && !armed ? "icon-xs" : "xs"}
      className={cn("shrink-0", !armed && "text-destructive")}
      disabled={disabled || pending}
      onBlur={() => setArmed(false)}
      onKeyDown={(event) => {
        if (armed && event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          setArmed(false);
        }
      }}
      onClick={() => {
        if (!armed) setArmed(true);
        else
          void run(async () => {
            await onConfirm();
            setArmed(false);
          });
      }}
    >
      {armed ? title : (icon ?? title)}
    </Button>
  );
}
