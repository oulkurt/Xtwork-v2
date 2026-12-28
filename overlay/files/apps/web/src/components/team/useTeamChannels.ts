import type {
  TeamChannel,
  TeamMessage,
  TeamMessagesResponse,
  TeamWireEvent,
} from "@t3tools/shared/xtworkTeam";
import { useEffect, useRef, useState } from "react";
import { fetchTeamChannels, getTeamErrorMessage } from "./teamApiClient";
import {
  addTeamChannelMessage,
  applyTeamChannelList,
  nextTeamGeneration,
  removeTeamChannel,
  type TeamChannelState,
  type TeamGeneration,
} from "./teamChannelState";
import {
  applyTeamMessageDelta,
  clearStreamingDeltasForChannel,
  getStreamingDeltasForChannel,
  loadTeamReadMarks,
  mergeTeamPage,
  saveTeamReadMarks,
  type TeamReadMark,
} from "./teamViewHelpers";

function withGeneration(current: TeamChannelState, id: string, active: boolean): TeamChannelState {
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
  const [state, setState] = useState<TeamChannelState>({ channels: [], histories: {}, deltas: {} });
  const [marks, setMarks] = useState(() => loadTeamReadMarks(teamKey));
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const channelsEpoch = useRef(0);

  const duringFetch = useRef<Map<string, boolean> | null>(null);
  const generations = useRef(new Map<string, TeamGeneration>());

  function invalidateChannels() {
    channelsEpoch.current++;
    duringFetch.current = null;
    setLoading(false);
  }

  function replaceChannels(
    channels: readonly TeamChannel[],
    changes?: ReadonlyMap<string, boolean>,
  ) {
    invalidateChannels();
    setError("");
    setState((current) => applyTeamChannelList(current, channels, changes));
  }

  useEffect(() => {
    if (revoked) {
      setLoading(false);
      setError("");
      return;
    }
    const controller = new AbortController();
    const epoch = ++channelsEpoch.current;
    const changes = new Map<string, boolean>();
    duringFetch.current = changes;
    setLoading(true);
    void fetchTeamChannels(controller.signal)
      .then(({ channels }) => {
        if (!controller.signal.aborted && epoch === channelsEpoch.current)
          replaceChannels(channels, changes);
      })
      .catch((cause) => {
        if (controller.signal.aborted || epoch !== channelsEpoch.current) return;
        duringFetch.current = null;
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

  function upsert(snapshot: TeamChannel) {
    invalidateChannels();
    const channel = { ...snapshot, baselineSeq: snapshot.lastMessageSeq };
    setState((current) => ({
      ...current,
      channels: current.channels.some((item) => item.id === channel.id)
        ? current.channels.map((item) => (item.id === channel.id ? channel : item))
        : [...current.channels, channel],
    }));
  }

  function remove(id: string) {
    invalidateChannels();
    setState((current) => removeTeamChannel(current, id));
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
    if (message.role === "assistant") duringFetch.current?.set(message.channelId, false);
    setState((current) => addTeamChannelMessage(current, message));
  }

  function getGenerationEpoch(id: string) {
    return generations.current.get(id)?.epoch ?? 0;
  }

  function trackGeneration(id: string, active: boolean, messageId?: string) {
    duringFetch.current?.set(id, active);
    if (active)
      generations.current.set(id, nextTeamGeneration(generations.current.get(id), messageId));
  }

  function generating(id: string, active: boolean) {
    trackGeneration(id, active);
    setState((current) => withGeneration(current, id, active));
  }

  function accept(event: TeamWireEvent) {
    switch (event.type) {
      case "team_channels_changed":
        replaceChannels(event.data.channels);
        break;
      case "team_message_delta":
        trackGeneration(event.data.channelId, !event.data.done, event.data.messageId);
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
    getGenerationEpoch,
    remove,
    accept,
  };
}
