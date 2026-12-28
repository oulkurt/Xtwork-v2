import type {
  TeamChannel,
  TeamMessage,
  TeamMessagesResponse,
  TeamWireEvent,
} from "@t3tools/shared/xtworkTeam";
import { useEffect, useRef, useState } from "react";
import { fetchTeamChannels, getTeamErrorMessage } from "./teamApiClient";
import {
  applyTeamMessageDelta,
  clearStreamingDeltasForChannel,
  getStreamingDeltasForChannel,
  loadTeamReadMarks,
  mergeTeamPage,
  pruneStreamingDeltasForMessage,
  recordTeamMessage,
  saveTeamReadMarks,
  upsertTeamMessage,
  type TeamHistory,
  type TeamReadMark,
  type TeamStreamingDeltaMap,
} from "./teamViewHelpers";

interface ChannelsState {
  channels: readonly TeamChannel[];
  histories: Record<string, TeamHistory>;
  deltas: TeamStreamingDeltaMap;
}

function withGeneration(current: ChannelsState, id: string, active: boolean): ChannelsState {
  return {
    ...current,
    channels: current.channels.map((item) =>
      item.id === id ? { ...item, generating: active } : item,
    ),
    deltas: active ? current.deltas : clearStreamingDeltasForChannel(current.deltas, id),
  };
}

function markFor(channel: TeamChannel): TeamReadMark {
  return { lastReadSeq: channel.lastMessageSeq, messageCount: channel.messageCount };
}

export function useTeamChannels(teamKey: string, refresh: number, revoked: boolean) {
  const [state, setState] = useState<ChannelsState>({ channels: [], histories: {}, deltas: {} });
  const [marks, setMarks] = useState(() => loadTeamReadMarks(teamKey));
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const channelsEpoch = useRef(0);

  function invalidateChannels() {
    channelsEpoch.current++;
    setLoading(false);
  }

  function replaceChannels(channels: readonly TeamChannel[]) {
    invalidateChannels();
    setError("");
    setState((current) => {
      const byId = new Map(channels.map((channel) => [channel.id, channel]));
      const histories = Object.fromEntries(
        Object.entries(current.histories).filter(([id]) => byId.has(id)),
      );
      const deltas = Object.fromEntries(
        Object.entries(current.deltas).filter(([, delta]) => byId.get(delta.channelId)?.generating),
      );
      return { channels, histories, deltas };
    });
  }

  useEffect(() => {
    if (revoked) {
      setLoading(false);
      setError("");
      return;
    }
    const controller = new AbortController();
    const epoch = ++channelsEpoch.current;
    setLoading(true);
    void fetchTeamChannels(controller.signal)
      .then(({ channels }) => {
        if (!controller.signal.aborted && epoch === channelsEpoch.current)
          replaceChannels(channels);
      })
      .catch((cause) => {
        if (controller.signal.aborted || epoch !== channelsEpoch.current) return;
        setLoading(false);
        setError(getTeamErrorMessage(cause, "频道读取失败，请刷新重试。"));
      });
    return () => controller.abort();
  }, [refresh, revoked]);

  useEffect(() => {
    setMarks((current) => {
      const missing = state.channels.filter((channel) => !current[channel.id]);
      if (!missing.length) return current;
      return {
        ...current,
        ...Object.fromEntries(missing.map((channel) => [channel.id, markFor(channel)])),
      };
    });
  }, [state.channels]);
  useEffect(() => {
    saveTeamReadMarks(teamKey, marks);
  }, [teamKey, marks]);

  function read(channel: TeamChannel) {
    setMarks((current) => {
      const mark = current[channel.id];
      if (
        mark &&
        (mark.lastReadSeq > channel.lastMessageSeq ||
          (mark.lastReadSeq === channel.lastMessageSeq &&
            mark.messageCount === channel.messageCount))
      )
        return current;
      return { ...current, [channel.id]: markFor(channel) };
    });
  }

  function upsert(channel: TeamChannel) {
    invalidateChannels();
    setState((current) => ({
      ...current,
      channels: current.channels.some((item) => item.id === channel.id)
        ? current.channels.map((item) => (item.id === channel.id ? channel : item))
        : [...current.channels, channel],
    }));
  }

  function remove(id: string) {
    invalidateChannels();
    setState((current) => {
      const histories = { ...current.histories };
      delete histories[id];
      return {
        channels: current.channels.filter((channel) => channel.id !== id),
        histories,
        deltas: clearStreamingDeltasForChannel(current.deltas, id),
      };
    });
  }

  function page(
    id: string,
    result: TeamMessagesResponse & { offlineCached?: boolean },
    beforeSeq?: number,
  ) {
    setState((current) => {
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
      return {
        ...(completed ? withGeneration(current, id, false) : current),
        histories: { ...current.histories, [id]: mergeTeamPage(history, result, beforeSeq) },
      };
    });
  }

  function addMessage(message: TeamMessage) {
    if (state.channels.length) invalidateChannels();
    setState((current) => {
      const id = message.channelId;
      const history = current.histories[id] ?? {
        messages: [],
        oldestSeq: null,
        hasMore: false,
        offlineCached: false,
      };
      return {
        channels: current.channels.map((channel) => {
          const updated = recordTeamMessage(channel, message, history.messages);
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
    });
  }

  function generating(id: string, active: boolean) {
    if (state.channels.length) invalidateChannels();
    setState((current) => withGeneration(current, id, active));
  }

  function accept(event: TeamWireEvent) {
    switch (event.type) {
      case "team_channels_changed":
        replaceChannels(event.data.channels);
        break;
      case "team_message_delta":
        setState((current) => ({
          ...current,
          deltas: applyTeamMessageDelta(current.deltas, event.data, event.timestamp),
        }));
        break;
      case "team_channel_generating":
        generating(event.data.channelId, event.data.generating);
        break;
    }
  }

  return {
    ...state,
    marks,
    loading,
    error,
    read,
    upsert,
    page,
    addMessage,
    generating,
    remove,
    accept,
  };
}
