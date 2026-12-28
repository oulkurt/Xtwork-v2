import type { TeamChannel, TeamDraft, TeamMessage } from "@t3tools/shared/xtworkTeam";
import { useRef, useState } from "react";
import {
  getTeamErrorMessage,
  submitTeamChannelMessage,
  type TeamSubmitInput,
} from "./teamApiClient";
import { assignTeamEcho, settleTeamDelivery, type PendingMessage } from "./teamDelivery";
import { describeTeamSubmitNotice } from "./teamViewHelpers";

export function useTeamOutbox(
  channel: TeamChannel | undefined,
  selfId: string | null,
  onSent: (message: TeamMessage, draft: TeamDraft | null) => void,
) {
  const channelId = channel?.id;
  const counter = useRef(0);
  const [pending, setPending] = useState<readonly PendingMessage[]>([]);
  const queue = useRef(pending);
  const confirmed = useRef(new Set<string>());
  const [notice, setNotice] = useState<{ channelId: string; text: string } | null>(null);
  const entries = pending.filter((entry) => entry.channelId === channelId && !entry.echo);

  function publish(next: readonly PendingMessage[]) {
    queue.current = next;
    setPending(next);
  }

  function dismiss(id: string) {
    publish(queue.current.filter((item) => item.id !== id));
  }

  function reconcile(message: TeamMessage) {
    if (
      message.role !== "user" ||
      message.author.memberId !== selfId ||
      confirmed.current.has(message.id)
    )
      return;
    publish(assignTeamEcho(queue.current, message));
  }

  function settle(entry: PendingMessage, result: TeamMessage | string) {
    const next = settleTeamDelivery(queue.current, entry, result);
    publish(next.entries);
    for (const { message, draft } of next.delivered) {
      confirmed.current.add(message.id);
      onSent(message, draft);
    }
    if (!next.entries.some((item) => !item.error)) confirmed.current.clear();
  }

  async function submit(entry: PendingMessage) {
    try {
      const result = await submitTeamChannelMessage(entry.channelId, entry.input);
      settle(entry, result.message);
      const text = describeTeamSubmitNotice(result);
      if (text) setNotice({ channelId: entry.channelId, text });
    } catch (error) {
      settle(entry, getTeamErrorMessage(error, "发送消息失败，请重试。"));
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
      echo: null,
    };
    setNotice(null);
    publish([...queue.current, entry]);
    void submit(entry);
  }

  function retry(id: string) {
    const entry = queue.current.find((item) => item.id === id);
    if (!entry?.error || !channel) return;
    const retrying = { ...entry, afterSeq: channel.lastMessageSeq, error: null };
    publish(queue.current.map((item) => (item.id === id ? retrying : item)));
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
