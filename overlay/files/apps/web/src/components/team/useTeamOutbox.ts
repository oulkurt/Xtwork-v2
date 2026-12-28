import type { TeamChannel, TeamDraft, TeamMessage } from "@t3tools/shared/xtworkTeam";
import { useRef, useState } from "react";
import {
  getTeamErrorMessage,
  submitTeamChannelMessage,
  type TeamSubmitInput,
} from "./teamApiClient";
import { describeTeamSubmitNotice } from "./teamViewHelpers";

interface PendingMessage {
  id: string;
  channelId: string;
  afterSeq: number;
  input: TeamSubmitInput;
  draft: TeamDraft | null;
  error: string | null;
}

export function useTeamOutbox(
  channel: TeamChannel | undefined,
  selfId: string | null,
  onSent: (message: TeamMessage, draft: TeamDraft | null) => void,
) {
  const channelId = channel?.id;
  const counter = useRef(0);
  const inFlight = useRef(new Map<string, PendingMessage>());
  const confirmed = useRef(new Set<string>());
  const [pending, setPending] = useState<PendingMessage[]>([]);
  const [notice, setNotice] = useState<{ channelId: string; text: string } | null>(null);
  const entries = pending.filter((entry) => entry.channelId === channelId);

  function dismiss(id: string) {
    setPending((current) => current.filter((item) => item.id !== id));
  }

  function confirm(entry: PendingMessage, message: TeamMessage) {
    if (!inFlight.current.delete(entry.id)) return;
    confirmed.current.add(message.id);
    dismiss(entry.id);
    onSent(message, entry.draft);
  }

  function reconcile(message: TeamMessage) {
    if (
      message.role !== "user" ||
      message.author.memberId !== selfId ||
      confirmed.current.has(message.id)
    )
      return false;
    for (const entry of inFlight.current.values()) {
      const { input } = entry;
      if (
        entry.channelId === message.channelId &&
        message.seq > entry.afterSeq &&
        input.text === message.text &&
        (input.replyToId ?? null) === message.replyToId &&
        (input.files?.length ?? 0) === message.attachments.length
      ) {
        confirm(entry, message);
        return true;
      }
    }
    return false;
  }

  async function submit(entry: PendingMessage) {
    if (!inFlight.current.size) confirmed.current.clear();
    inFlight.current.set(entry.id, entry);
    try {
      const result = await submitTeamChannelMessage(entry.channelId, entry.input);
      confirm(entry, result.message);
      const text = describeTeamSubmitNotice(result);
      if (text) setNotice({ channelId: entry.channelId, text });
    } catch (error) {
      if (!inFlight.current.delete(entry.id)) return;
      const message = getTeamErrorMessage(error, "发送消息失败，请重试。");
      setPending((current) =>
        current.map((item) => (item.id === entry.id ? { ...item, error: message } : item)),
      );
    }
  }

  function send(input: TeamSubmitInput, draft: TeamDraft | null) {
    if (!channel) return;
    const entry = {
      id: String(++counter.current),
      channelId: channel.id,
      afterSeq: channel.lastMessageSeq,
      input,
      draft,
      error: null,
    };
    setNotice(null);
    setPending((current) => [...current, entry]);
    void submit(entry);
  }

  function retry(id: string) {
    const entry = entries.find((item) => item.id === id);
    if (!entry?.error || !channel) return;
    const retrying = { ...entry, afterSeq: channel.lastMessageSeq, error: null };
    setPending((current) => current.map((item) => (item.id === id ? retrying : item)));
    void submit(retrying);
  }

  return {
    entries,
    reconcile,
    send,
    retry,
    dismiss,
    notice: notice?.channelId === channelId ? notice?.text : null,
    dismissNotice: () => setNotice(null),
  };
}

export type TeamOutbox = ReturnType<typeof useTeamOutbox>;
