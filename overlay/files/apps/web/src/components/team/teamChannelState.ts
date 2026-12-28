import type { TeamChannel, TeamMessage, TeamMessagesResponse } from "@t3tools/shared/xtworkTeam";
import {
  clearStreamingDeltasForChannel,
  getStreamingDeltasForChannel,
  mergeTeamPage,
  pruneStreamingDeltasForMessage,
  upsertTeamMessage,
  type TeamHistory,
  type TeamStreamingDeltaMap,
} from "./teamViewHelpers.ts";

export interface ListedChannel extends TeamChannel {
  readonly baselineSeq: number;
  readonly baselineCount: number;
  readonly countedSeqsAboveBaseline: ReadonlySet<number>;
}

export interface TeamChannelFetch {
  readonly generating: Map<string, boolean>;
  readonly removed: Set<string>;
}

export interface TeamChannelState {
  channels: readonly ListedChannel[];
  histories: Record<string, TeamHistory>;
  deltas: TeamStreamingDeltaMap;
}

export function teamChannelSnapshot(snapshot: TeamChannel): ListedChannel {
  return {
    ...snapshot,
    baselineSeq: snapshot.lastMessageSeq,
    baselineCount: snapshot.messageCount,
    countedSeqsAboveBaseline: new Set(),
  };
}

function recordTeamMessages(
  channel: ListedChannel,
  messages: readonly TeamMessage[],
  previous?: ListedChannel,
): ListedChannel {
  let counted: Set<number> | undefined;
  let { lastMessageSeq, lastMessageAt } = channel;
  if (
    previous &&
    previous.lastMessageSeq > channel.baselineSeq &&
    previous.countedSeqsAboveBaseline.size
  ) {
    counted = new Set<number>();
    for (const seq of previous.countedSeqsAboveBaseline) {
      if (seq > channel.baselineSeq) counted.add(seq);
    }
    lastMessageSeq = previous.lastMessageSeq;
    lastMessageAt = previous.lastMessageAt;
  }
  for (const message of messages) {
    if (
      message.channelId !== channel.id ||
      message.seq <= channel.baselineSeq ||
      channel.countedSeqsAboveBaseline.has(message.seq)
    )
      continue;
    counted ??= new Set(channel.countedSeqsAboveBaseline);
    counted.add(message.seq);
    if (message.seq > lastMessageSeq) {
      lastMessageSeq = message.seq;
      lastMessageAt = message.createdAt;
    }
  }
  if (!counted) return channel;
  return {
    ...channel,
    countedSeqsAboveBaseline: counted,
    messageCount: channel.baselineCount + counted.size,
    lastMessageSeq,
    lastMessageAt,
  };
}

export function applyTeamChannelList(
  current: TeamChannelState,
  snapshots: readonly TeamChannel[],
  duringFetch?: TeamChannelFetch,
): TeamChannelState {
  const previous = duringFetch && new Map(current.channels.map((channel) => [channel.id, channel]));
  const channels = snapshots
    .filter((snapshot) => !duringFetch?.removed.has(snapshot.id))
    .map((snapshot) => {
      const channel = teamChannelSnapshot(snapshot);
      if (!duringFetch) return channel;
      const generating = duringFetch.generating.get(channel.id) ?? channel.generating;
      return recordTeamMessages(
        { ...channel, generating },
        current.histories[channel.id]?.messages ?? [],
        previous?.get(channel.id),
      );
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
      if (channel.id !== id) return channel;
      const updated = recordTeamMessages(channel, [message]);
      return updated !== channel && message.role === "assistant"
        ? { ...updated, generating: false }
        : updated;
    }),
    histories: {
      ...current.histories,
      [id]: { ...history, messages: upsertTeamMessage(history.messages, message) },
    },
    deltas: pruneStreamingDeltasForMessage(current.deltas, message),
  };
}

export function withTeamGeneration(
  current: TeamChannelState,
  id: string,
  active: boolean,
): TeamChannelState {
  return {
    ...current,
    channels: current.channels.map((item) =>
      item.id === id ? { ...item, generating: active } : item,
    ),
    deltas: active ? current.deltas : clearStreamingDeltasForChannel(current.deltas, id),
  };
}

export function applyTeamChannelPage(
  current: TeamChannelState,
  id: string,
  result: TeamMessagesResponse & { offlineCached?: boolean },
  beforeSeq?: number,
): TeamChannelState {
  const channel = current.channels.find((item) => item.id === id);
  const history = current.histories[id];
  if (!channel || (beforeSeq !== undefined && beforeSeq !== history?.oldestSeq)) return current;
  const assistant = result.messages.findLast((message) => message.role === "assistant");
  const completed =
    assistant &&
    (assistant.seq > (history?.messages.at(-1)?.seq ?? channel.lastMessageSeq) ||
      getStreamingDeltasForChannel(current.deltas, id).some(
        (delta) =>
          assistant.id === delta.messageId ||
          Date.parse(assistant.createdAt) > Date.parse(delta.updatedAt),
      ));
  const updated = recordTeamMessages(channel, result.messages);
  const next = {
    ...current,
    channels:
      updated === channel
        ? current.channels
        : current.channels.map((item) => (item === channel ? updated : item)),
    histories: { ...current.histories, [id]: mergeTeamPage(history, result, beforeSeq) },
  };
  return completed ? withTeamGeneration(next, id, false) : next;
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
