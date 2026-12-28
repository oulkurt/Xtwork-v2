import type { TeamChannel, TeamMessage } from "@t3tools/shared/xtworkTeam";
import {
  clearStreamingDeltasForChannel,
  pruneStreamingDeltasForMessage,
  recordTeamMessage,
  upsertTeamMessage,
  type TeamHistory,
  type TeamStreamingDeltaMap,
} from "./teamViewHelpers.ts";

type ListedChannel = TeamChannel & { readonly baselineSeq: number };

export interface TeamChannelState {
  channels: readonly ListedChannel[];
  histories: Record<string, TeamHistory>;
  deltas: TeamStreamingDeltaMap;
}

export function applyTeamChannelList(
  current: TeamChannelState,
  snapshots: readonly TeamChannel[],
  duringFetch?: ReadonlyMap<string, boolean>,
): TeamChannelState {
  const channels = snapshots.map((snapshot) => {
    const baselineSeq = snapshot.lastMessageSeq;
    const live = duringFetch
      ? current.histories[snapshot.id]?.messages.filter((message) => message.seq > baselineSeq)
      : undefined;
    const latest = live?.at(-1);
    return {
      ...snapshot,
      baselineSeq,
      messageCount: snapshot.messageCount + (live?.length ?? 0),
      lastMessageSeq: latest?.seq ?? baselineSeq,
      lastMessageAt: latest?.createdAt ?? snapshot.lastMessageAt,
      generating: duringFetch?.get(snapshot.id) ?? snapshot.generating,
    };
  });
  const byId = new Map(channels.map((channel) => [channel.id, channel]));
  return {
    channels,
    histories: Object.fromEntries(Object.entries(current.histories).filter(([id]) => byId.has(id))),
    deltas: Object.fromEntries(
      Object.entries(current.deltas).filter(([, delta]) => byId.get(delta.channelId)?.generating),
    ),
  };
}

export function removeTeamChannel(current: TeamChannelState, id: string): TeamChannelState {
  const histories = { ...current.histories };
  delete histories[id];
  return {
    channels: current.channels.filter((channel) => channel.id !== id),
    histories,
    deltas: clearStreamingDeltasForChannel(current.deltas, id),
  };
}

export function addTeamChannelMessage(
  current: TeamChannelState,
  message: TeamMessage,
): TeamChannelState {
  const id = message.channelId;
  const history = current.histories[id] ?? {
    messages: [],
    oldestSeq: null,
    hasMore: false,
    offlineCached: false,
  };
  return {
    channels: current.channels.map((channel) => {
      const updated = recordTeamMessage(channel, message, history.messages, channel.baselineSeq);
      if (updated === channel) return channel;
      return {
        ...updated,
        baselineSeq: channel.baselineSeq,
        generating: message.role === "assistant" ? false : channel.generating,
      };
    }),
    histories: {
      ...current.histories,
      [id]: { ...history, messages: upsertTeamMessage(history.messages, message) },
    },
    deltas: pruneStreamingDeltasForMessage(current.deltas, message),
  };
}

export interface TeamGeneration {
  epoch: number;
  messageId: string | null;
}

export function nextTeamGeneration(
  previous: TeamGeneration | undefined,
  messageId: string | null = null,
): TeamGeneration {
  if (messageId !== null && previous?.messageId === messageId) return previous;
  return { epoch: (previous?.epoch ?? 0) + 1, messageId };
}
