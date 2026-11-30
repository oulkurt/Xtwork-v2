import {
  useEffect,
  useRef,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
} from "react";
import { KeyRoundIcon, QrCodeIcon } from "lucide-react";
import { REMOTE_IM_CHANNELS, type RemoteImChannel } from "./remoteImThemes";
import "./remoteImHoloCard.css";

export interface RemoteImHoloCardProps {
  readonly channel: RemoteImChannel;
  readonly flipped: boolean;
  readonly statusBadge: ReactNode;
  readonly connectedSummary?: string | undefined;
  readonly onFlipQr: () => void;
  readonly onFlipManual?: () => void;
  readonly onFlipFront: () => void;
  readonly backContent: ReactNode;
}

function FeishuEmblem() {
  return (
    <svg viewBox="0 0 88 88" className="size-7" aria-hidden="true">
      <defs>
        <linearGradient id="xtwork-feishu-cyan" x1="12%" y1="10%" x2="88%" y2="85%">
          <stop offset="0%" stopColor="#00D6B9" />
          <stop offset="100%" stopColor="#00B59E" />
        </linearGradient>
        <linearGradient id="xtwork-feishu-blue" x1="15%" y1="18%" x2="88%" y2="92%">
          <stop offset="0%" stopColor="#4A89FF" />
          <stop offset="100%" stopColor="#1B57F0" />
        </linearGradient>
      </defs>
      <path
        d="M21 15.5c15.5 6.8 29.8 16.5 41.2 28.4 2.1 2.2 1.2 5.9-1.7 6.8L38.2 57.5c-2.5.8-5.1-1.1-5.1-3.8V36.4L18.4 21.8c-2.2-2.2-.3-7.6 2.6-6.3Z"
        fill="url(#xtwork-feishu-cyan)"
      />
      <path
        d="M17.5 29.2c0-2.5 2.7-4 4.8-2.6 15.3 10.3 31.9 15.8 49.4 16.5 2.8.1 4.2 3.4 2.3 5.5-10.2 11.4-24 19.8-39.8 23.7-9.6 2.4-16.7-5-16.7-14.9V29.2Z"
        fill="url(#xtwork-feishu-blue)"
      />
    </svg>
  );
}

function WecomEmblem() {
  return (
    <svg viewBox="0 0 88 88" className="size-7" aria-hidden="true">
      <defs>
        <linearGradient id="xtwork-wecom-bg" x1="12%" y1="8%" x2="88%" y2="92%">
          <stop offset="0%" stopColor="#4294FF" />
          <stop offset="100%" stopColor="#1B64EC" />
        </linearGradient>
      </defs>
      <path
        d="M44 13c18.8 0 34 13.3 34 29.8 0 16.4-15.2 29.7-34 29.7-4.4 0-8.6-.7-12.5-2.1L18.4 76c-1.8.8-3.6-.9-3-2.8l3.5-10.7C13.3 57.3 10 50.4 10 42.8 10 26.3 25.2 13 44 13Z"
        fill="url(#xtwork-wecom-bg)"
      />
      <circle cx="33" cy="36" r="5.5" fill="#FFFFFF" />
      <circle cx="48.5" cy="32.5" r="4.6" fill="#FFCE3A" />
      <circle cx="57" cy="45.5" r="5" fill="#32DE8A" />
      <circle cx="42" cy="49.5" r="6" fill="#8CD0FF" />
      <circle cx="29" cy="50" r="3.8" fill="#FF7B54" />
    </svg>
  );
}

function WechatEmblem() {
  return (
    <svg viewBox="0 0 88 88" className="size-7" aria-hidden="true">
      <defs>
        <linearGradient id="xtwork-wechat-main" x1="12%" y1="8%" x2="88%" y2="92%">
          <stop offset="0%" stopColor="#2EE484" />
          <stop offset="100%" stopColor="#07B95B" />
        </linearGradient>
        <linearGradient id="xtwork-wechat-sub" x1="12%" y1="10%" x2="88%" y2="90%">
          <stop offset="0%" stopColor="#FFFFFF" />
          <stop offset="100%" stopColor="#DCFCEB" />
        </linearGradient>
      </defs>
      <path
        d="M36.5 16C21.3 16 9 26.3 9 39c0 7 3.7 13.3 9.6 17.5l-2.4 7.7c-.4 1.3.9 2.5 2.2 1.9l8.5-4.1c3 .8 6.2 1.2 9.6 1.2 15.2 0 27.5-10.3 27.5-23.1S51.7 16 36.5 16Z"
        fill="url(#xtwork-wechat-main)"
      />
      <circle cx="27.5" cy="34.5" r="3.3" fill="#FFFFFF" />
      <circle cx="45.5" cy="34.5" r="3.3" fill="#FFFFFF" />
      <path
        d="M55.8 36.5c-12.5 0-22.7 8.4-22.7 18.8s10.2 18.8 22.7 18.8c2.7 0 5.3-.4 7.8-1.1l6.8 3.4c1.1.5 2.2-.5 1.9-1.6l-1.9-6.2c4.9-3.4 8.1-8.1 8.1-13.3 0-10.4-10.2-18.8-22.7-18.8Z"
        fill="url(#xtwork-wechat-sub)"
      />
      <circle cx="48.5" cy="52" r="2.8" fill="#07B95B" />
      <circle cx="63" cy="52" r="2.8" fill="#07B95B" />
    </svg>
  );
}

function ChannelEmblem({ channel }: { readonly channel: RemoteImChannel }) {
  switch (channel) {
    case "feishu":
      return <FeishuEmblem />;
    case "wecom":
      return <WecomEmblem />;
    case "wechat":
      return <WechatEmblem />;
  }
}

export function RemoteImHoloCard({
  channel,
  flipped,
  statusBadge,
  connectedSummary,
  onFlipQr,
  onFlipManual,
  onFlipFront,
  backContent,
}: RemoteImHoloCardProps) {
  const meta = REMOTE_IM_CHANNELS[channel];
  const sceneRef = useRef<HTMLDivElement>(null);
  const frontFaceRef = useRef<HTMLDivElement>(null);
  const backFaceRef = useRef<HTMLDivElement>(null);
  const prevFlippedRef = useRef(flipped);

  useEffect(() => {
    const wasFlipped = prevFlippedRef.current;
    prevFlippedRef.current = flipped;
    if (!wasFlipped && flipped) {
      const target =
        backFaceRef.current?.querySelector<HTMLElement>("input:not([disabled])") ??
        backFaceRef.current;
      target?.focus({ preventScroll: true });
    } else if (wasFlipped && !flipped) {
      if (
        sceneRef.current?.contains(document.activeElement) ||
        document.activeElement === document.body
      ) {
        frontFaceRef.current?.focus({ preventScroll: true });
      }
    }
  }, [flipped]);

  const handleFrontClick = (event: MouseEvent<HTMLDivElement>) => {
    if (flipped) return;
    if ((event.target as HTMLElement | null)?.closest("[data-holo-action]")) return;
    onFlipQr();
  };

  const handleFrontKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (flipped) return;
    if ((event.target as HTMLElement | null)?.closest("[data-holo-action]")) return;
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      onFlipQr();
    }
  };

  const handleBackClick = (event: MouseEvent<HTMLDivElement>) => {
    if (!flipped) return;
    if (
      (event.target as HTMLElement | null)?.closest(
        "button, a, input, textarea, select, label, form, output, [data-holo-interactive]",
      )
    ) {
      return;
    }
    onFlipFront();
  };

  const handleSceneKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (flipped && event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      onFlipFront();
    }
  };

  return (
    <div
      ref={sceneRef}
      data-testid={`holo-card-${channel}`}
      data-channel={channel}
      data-holo-card={channel}
      data-flipped={flipped ? "true" : "false"}
      className="xtwork-remote-card"
      onKeyDown={handleSceneKeyDown}
    >
      <div
        ref={frontFaceRef}
        role="button"
        tabIndex={flipped ? -1 : 0}
        aria-hidden={flipped}
        aria-expanded={flipped}
        aria-label={`连接${meta.name}，${meta.description}`}
        inert={flipped}
        className={`xtwork-remote-face cursor-pointer justify-between gap-4 outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background ${
          flipped ? "xtwork-remote-face-hidden" : "xtwork-remote-face-visible"
        }`}
        onClick={handleFrontClick}
        onKeyDown={handleFrontKeyDown}
      >
        <div className="flex items-start justify-between gap-3">
          <div className="flex min-w-0 items-center gap-3">
            <span className="flex size-11 shrink-0 items-center justify-center rounded-xl border border-border/70 bg-background/90 shadow-2xs">
              <ChannelEmblem channel={channel} />
            </span>
            <div className="min-w-0">
              <h3 className="truncate text-base font-semibold tracking-tight text-foreground">
                {meta.name}
              </h3>
              <span className="text-[11px] text-muted-foreground">{meta.capabilityTag}</span>
            </div>
          </div>
          <div className="shrink-0 pt-0.5">{statusBadge}</div>
        </div>

        <div className="space-y-2">
          <p className="text-xs leading-relaxed text-muted-foreground">{meta.description}</p>
          {connectedSummary ? (
            <p className="truncate rounded-lg border border-border/60 bg-background/60 px-2.5 py-1.5 text-xs text-foreground">
              {connectedSummary}
            </p>
          ) : null}
        </div>

        <div className="flex items-center gap-2 pt-1">
          <button
            type="button"
            data-holo-action="qr"
            onClick={(event) => {
              event.stopPropagation();
              onFlipQr();
            }}
            className="inline-flex h-8 flex-1 items-center justify-center gap-1.5 rounded-lg border border-border/80 bg-background/90 px-3 text-xs font-medium text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <QrCodeIcon className="size-3.5 text-muted-foreground" aria-hidden="true" />
            扫码连接
          </button>
          {meta.supportsManual && onFlipManual ? (
            <button
              type="button"
              data-holo-action="manual"
              aria-label={`手动填入${meta.name}凭据`}
              title="手动填入凭据"
              onClick={(event) => {
                event.stopPropagation();
                onFlipManual();
              }}
              className="inline-flex h-8 shrink-0 items-center justify-center gap-1.5 rounded-lg border border-border/70 bg-transparent px-2.5 text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <KeyRoundIcon className="size-3.5" aria-hidden="true" />
              凭据
            </button>
          ) : null}
        </div>
      </div>

      <div
        ref={backFaceRef}
        tabIndex={flipped ? -1 : undefined}
        aria-hidden={!flipped}
        inert={!flipped}
        className={`xtwork-remote-face outline-none ${
          flipped ? "xtwork-remote-face-visible" : "xtwork-remote-face-hidden"
        }`}
        onClick={handleBackClick}
      >
        {backContent}
      </div>
    </div>
  );
}
