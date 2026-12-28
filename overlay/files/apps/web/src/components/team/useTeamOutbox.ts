import type { TeamDraft, TeamMessage } from "@t3tools/shared/xtworkTeam";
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
  input: TeamSubmitInput;
  draft: TeamDraft | null;
  error: string | null;
}

export function useTeamOutbox(
  channelId: string | undefined,
  onSent: (message: TeamMessage, draft: TeamDraft | null) => void,
) {
  const counter = useRef(0);
  const [pending, setPending] = useState<PendingMessage[]>([]);
  const [notice, setNotice] = useState<{ channelId: string; text: string } | null>(null);
  const entries = pending.filter((entry) => entry.channelId === channelId);

  function dismiss(id: string) {
    setPending((current) => current.filter((item) => item.id !== id));
  }

  async function submit(entry: PendingMessage) {
    try {
      const result = await submitTeamChannelMessage(entry.channelId, entry.input);
      dismiss(entry.id);
      onSent(result.message, entry.draft);
      const text = describeTeamSubmitNotice(result);
      if (text) setNotice({ channelId: entry.channelId, text });
    } catch (error) {
      const message = getTeamErrorMessage(error, "发送消息失败，请重试。");
      setPending((current) =>
        current.map((item) => (item.id === entry.id ? { ...item, error: message } : item)),
      );
    }
  }

  function send(input: TeamSubmitInput, draft: TeamDraft | null) {
    if (!channelId) return;
    const entry = { id: String(++counter.current), channelId, input, draft, error: null };
    setNotice(null);
    setPending((current) => [...current, entry]);
    void submit(entry);
  }

  function retry(id: string) {
    const entry = entries.find((item) => item.id === id);
    if (!entry?.error) return;
    const retrying = { ...entry, error: null };
    setPending((current) => current.map((item) => (item.id === id ? retrying : item)));
    void submit(retrying);
  }

  return {
    entries,
    send,
    retry,
    dismiss,
    notice: notice?.channelId === channelId ? notice?.text : null,
    dismissNotice: () => setNotice(null),
  };
}

export type TeamOutbox = ReturnType<typeof useTeamOutbox>;
