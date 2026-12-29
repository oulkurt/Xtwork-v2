import type { TeamDraft, TeamMessage } from "@t3tools/shared/xtworkTeam";
import type { TeamSubmitInput } from "./teamApiClient";

export interface PendingMessage {
  id: string;
  channelId: string;
  afterSeq: number;
  input: TeamSubmitInput;
  draft: TeamDraft | null;
  error: string | null;
  echo: TeamMessage | null;
}

function matches(entry: PendingMessage, message: TeamMessage) {
  return (
    entry.channelId === message.channelId &&
    message.seq > entry.afterSeq &&
    entry.input.text === message.text &&
    (entry.input.replyToId ?? null) === message.replyToId &&
    (entry.input.files?.length ?? 0) === message.attachments.length
  );
}

export function assignTeamEcho(entries: readonly PendingMessage[], message: TeamMessage) {
  if (entries.some((entry) => entry.echo?.id === message.id)) return entries;
  const match = entries.find((entry) => !entry.echo && !entry.error && matches(entry, message));
  return match
    ? entries.map((entry) => (entry === match ? { ...entry, echo: message } : entry))
    : entries;
}

export function settleTeamDelivery(
  entries: readonly PendingMessage[],
  entry: PendingMessage,
  result: TeamMessage | string,
) {
  const delivered: { message: TeamMessage; draft: TeamDraft | null }[] = [];
  const post = entries.find((item) => item.id === entry.id);
  if (!post) return { entries, delivered };
  let remaining: readonly PendingMessage[];
  if (typeof result === "string") {
    remaining = entries.map((item) => (item === post ? { ...item, error: result } : item));
  } else {
    delivered.push({ message: result, draft: post.draft });
    const displaced = post.echo?.id === result.id ? null : post.echo;
    remaining = entries
      .filter((item) => item !== post)
      .map((item) => {
        if (item.echo?.id !== result.id) return item;
        return { ...item, echo: displaced && matches(item, displaced) ? displaced : null };
      });
    if (displaced) remaining = assignTeamEcho(remaining, displaced);
  }
  const pending = remaining.filter((item) => {
    const echo = item.echo;
    if (!item.error || !echo || remaining.some((other) => !other.error && matches(other, echo)))
      return true;
    delivered.push({ message: echo, draft: item.draft });
    return false;
  });
  return { entries: pending, delivered };
}
