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
  applyTeamChannelPage,
  nextTeamGeneration,
  removeTeamChannel,
  teamChannelSnapshot,
  withTeamGeneration,
  type TeamChannelFetch,
  type TeamChannelState,
  type TeamGeneration,
} from "./teamChannelState";
import {
  applyTeamMessageDelta,
  loadTeamReadMarks,
  saveTeamReadMarks,
  type TeamReadMark,
} from "./teamViewHelpers";

function markFor(channel: TeamChannel): TeamReadMark {
  return { lastReadSeq: channel.lastMessageSeq, messageCount: channel.messageCount };
}

export function useTeamChannels(teamKey: string, refresh: number, revoked: boolean) {
  const [state, setState] = useState<TeamChannelState>({ channels: [], histories: {}, deltas: {} });
  const [marks, setMarks] = useState(() => loadTeamReadMarks(teamKey));
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const duringFetch = useRef<TeamChannelFetch | null>(null);
  const generations = useRef(new Map<string, TeamGeneration>());

  function invalidateChannels() {
    duringFetch.current = null;
    setLoading(false);
  }

  function replaceChannels(channels: readonly TeamChannel[], changes?: TeamChannelFetch) {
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
    const changes: TeamChannelFetch = { generating: new Map(), removed: new Set() };
    duringFetch.current = changes;
    setLoading(true);
    void fetchTeamChannels(controller.signal)
      .then(({ channels }) => {
        if (!controller.signal.aborted && duringFetch.current === changes)
          replaceChannels(channels, changes);
      })
      .catch((cause) => {
        if (controller.signal.aborted || duringFetch.current !== changes) return;
        invalidateChannels();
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
    const channel = teamChannelSnapshot(snapshot);
    setState((current) => ({
      ...current,
      channels: current.channels.some((item) => item.id === channel.id)
        ? current.channels.map((item) => (item.id === channel.id ? channel : item))
        : [...current.channels, channel],
    }));
  }

  function remove(id: string) {
    duringFetch.current?.removed.add(id);
    setState((current) => removeTeamChannel(current, id));
  }

  function page(
    id: string,
    result: TeamMessagesResponse & { offlineCached?: boolean },
    beforeSeq?: number,
  ) {
    setState((current) => applyTeamChannelPage(current, id, result, beforeSeq));
  }

  function addMessage(message: TeamMessage) {
    if (message.role === "assistant") duringFetch.current?.generating.set(message.channelId, false);
    setState((current) => addTeamChannelMessage(current, message));
  }

  function getGenerationEpoch(id: string) {
    return generations.current.get(id)?.epoch ?? 0;
  }

  function trackGeneration(id: string, active: boolean, messageId?: string) {
    duringFetch.current?.generating.set(id, active);
    if (active)
      generations.current.set(id, nextTeamGeneration(generations.current.get(id), messageId));
  }

  function generating(id: string, active: boolean) {
    trackGeneration(id, active);
    setState((current) => withTeamGeneration(current, id, active));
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
