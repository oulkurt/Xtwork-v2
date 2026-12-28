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

function markFor(channel: TeamChannel): TeamReadMark {
  return { lastReadSeq: channel.lastMessageSeq, messageCount: channel.messageCount };
}

export function useTeamChannels(teamKey: string, refresh: number, revoked: boolean) {
  const [state, setState] = useState<ChannelsState>({ channels: [], histories: {}, deltas: {} });
  const [marks, setMarks] = useState(() => loadTeamReadMarks(teamKey));
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const pending = useRef<AbortController | null>(null);

  function replaceChannels(channels: readonly TeamChannel[]) {
    pending.current?.abort();
    setLoading(false);
    setError("");
    setState((current) => {
      const ids = new Set(channels.map((channel) => channel.id));
      const histories = Object.fromEntries(
        Object.entries(current.histories).filter(([id]) => ids.has(id)),
      );
      const deltas = Object.fromEntries(
        Object.entries(current.deltas).filter(([, delta]) => ids.has(delta.channelId)),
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
    pending.current = controller;
    setLoading(true);
    void fetchTeamChannels(controller.signal)
      .then(({ channels }) => {
        if (!controller.signal.aborted) replaceChannels(channels);
      })
      .catch((cause) => {
        if (controller.signal.aborted) return;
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
    setState((current) => ({
      ...current,
      channels: current.channels.some((item) => item.id === channel.id)
        ? current.channels.map((item) => (item.id === channel.id ? channel : item))
        : [...current.channels, channel],
    }));
  }

  function remove(id: string) {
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

  function page(id: string, result: TeamMessagesResponse & { offlineCached?: boolean }) {
    setState((current) => ({
      ...current,
      histories: { ...current.histories, [id]: mergeTeamPage(current.histories[id], result) },
    }));
  }

  function addMessage(message: TeamMessage, live: boolean) {
    setState((current) => {
      const id = message.channelId;
      const history = current.histories[id] ?? {
        messages: [],
        oldestSeq: null,
        hasMore: false,
        offlineCached: false,
      };
      return {
        channels: live
          ? current.channels.map((channel) => recordTeamMessage(channel, message, history.messages))
          : current.channels,
        histories: {
          ...current.histories,
          [id]: { ...history, messages: upsertTeamMessage(history.messages, message) },
        },
        deltas: pruneStreamingDeltasForMessage(current.deltas, message),
      };
    });
  }

  function generating(id: string, active: boolean) {
    setState((current) => ({
      ...current,
      channels: current.channels.map((item) =>
        item.id === id ? { ...item, generating: active } : item,
      ),
      deltas: active ? current.deltas : clearStreamingDeltasForChannel(current.deltas, id),
    }));
  }

  function accept(event: TeamWireEvent) {
    switch (event.type) {
      case "team_channels_changed":
        replaceChannels(event.data.channels);
        break;
      case "team_message_added":
        addMessage(event.data, true);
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
