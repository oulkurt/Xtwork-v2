import feishuIconUrl from "./assets/im/feishu.png";
import wechatIconUrl from "./assets/im/wechat.png";
import wecomIconUrl from "./assets/im/wecom.png";
import { cn } from "../../lib/utils";
import type { RemoteImChannel } from "./remoteImThemes";

export const REMOTE_IM_ICON_SOURCES: Readonly<Record<RemoteImChannel, string>> = {
  feishu: feishuIconUrl,
  wecom: wecomIconUrl,
  wechat: wechatIconUrl,
};

export type RemoteImPlatformIconSize = "sm" | "md" | "lg";

const SIZE_CLASSES: Readonly<Record<RemoteImPlatformIconSize, string>> = {
  sm: "size-5 rounded-md",
  md: "size-[26px] rounded-lg",
  lg: "size-11 rounded-xl",
};

export function RemoteImPlatformIcon({
  channel,
  size = "lg",
  className,
}: {
  readonly channel: RemoteImChannel;
  readonly size?: RemoteImPlatformIconSize;
  readonly className?: string;
}) {
  return (
    <span
      className={cn(
        "xtwork-squircle inline-flex shrink-0 items-center justify-center overflow-hidden bg-white shadow-2xs ring-1 ring-black/10 dark:bg-white/95 dark:ring-white/15",
        SIZE_CLASSES[size],
        className,
      )}
    >
      <img
        src={REMOTE_IM_ICON_SOURCES[channel]}
        alt=""
        aria-hidden="true"
        draggable={false}
        data-remote-im-icon={channel}
        className={cn(
          "size-full select-none object-cover",
          channel === "wecom" && "scale-[1.06]",
        )}
      />
    </span>
  );
}
