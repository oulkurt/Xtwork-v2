/**
 * Dynamic registry for launch IM adapters (`feishu`, `wecom`, `wechat`).
 *
 * Adapted from earayu/Mingle (MIT, commit 006220e880d2134665ce2745ab6233f52c8eabe9),
 * src/channels/registry.ts. Loads each adapter dynamically if present on disk so core
 * tests and builds succeed standalone even before individual channel modules are present.
 */

import type { Channel, Platform } from "./channel.ts";
import { feishuChannel } from "./feishu/feishu.ts";
import { wechatChannel } from "./wechat/wechat.ts";
import { wecomChannel } from "./wecom/wecom.ts";

export type ChannelMap = Partial<Record<Platform, Channel>>;

export async function loadChannels(overrides?: ChannelMap): Promise<ChannelMap> {
  const channels: ChannelMap = {
    feishu: overrides?.feishu ?? feishuChannel(),
    wecom: overrides?.wecom ?? wecomChannel(),
    wechat: overrides?.wechat ?? wechatChannel(),
  };

  if (overrides) {
    for (const [platform, channel] of Object.entries(overrides)) {
      if (channel) channels[platform as Platform] = channel;
    }
  }

  return channels;
}
