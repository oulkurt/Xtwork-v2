import type { LeaderProfile } from "./leaderTypes";

export type LeadingNavigatorMentionResult =
  | { readonly kind: "none" }
  | {
      readonly kind: "matched";
      readonly leader: LeaderProfile;
      readonly body: string;
      readonly mentionToken: string;
    }
  | {
      readonly kind: "self";
      readonly leader: LeaderProfile;
      readonly body: string;
    }
  | {
      readonly kind: "paused";
      readonly leader: LeaderProfile;
      readonly body: string;
    }
  | {
      readonly kind: "multiple";
      readonly primary: LeaderProfile;
      readonly others: readonly LeaderProfile[];
    };

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function isStartOfComposerMentionTrigger(value: string, rangeStart: number): boolean {
  if (rangeStart <= 0) return true;
  return value.slice(0, rangeStart).trim().length === 0;
}

export function parseRememberCommand(rawText: string): string | null {
  const trimmed = rawText.trim();
  const match = trimmed.match(/^(?:记住|remember)\s*[:：]\s*(.+)$/is);
  if (!match) return null;
  const fact = (match[1] ?? "").replace(/\r\n/g, "\n").trim();
  return fact.length > 0 ? fact : null;
}

export function parseLeadingNavigatorMention(
  rawText: string,
  leaders: ReadonlyArray<LeaderProfile>,
  activeThreadId?: string | null,
): LeadingNavigatorMentionResult {
  const trimmed = rawText.trimStart();
  if (!trimmed.startsWith("@")) return { kind: "none" };
  const candidates = [...leaders]
    .filter((leader) => leader.status !== "archived" && leader.name.trim().length > 0)
    .sort((a, b) => b.name.trim().length - a.name.trim().length);

  let matchedLeader: LeaderProfile | null = null;
  let mentionToken = "";
  let rest = "";

  for (const leader of candidates) {
    const name = leader.name.trim();
    const re = new RegExp(`^@${escapeRegExp(name)}(?=$|[\\s,:：，。!?！？])`, "i");
    const match = trimmed.match(re);
    if (match) {
      matchedLeader = leader;
      mentionToken = match[0];
      rest = trimmed.slice(match[0].length).replace(/^[\s,:：，]+/, "");
      break;
    }
  }

  if (!matchedLeader) return { kind: "none" };

  const secondaryLeaders: LeaderProfile[] = [];
  for (const leader of candidates) {
    if (leader.id === matchedLeader.id) continue;
    const name = leader.name.trim();
    const secondaryRe = new RegExp(
      `(^|[\\s,:：，])@${escapeRegExp(name)}(?=$|[\\s,:：，。!?！？])`,
      "i",
    );
    if (secondaryRe.test(rest)) {
      secondaryLeaders.push(leader);
    }
  }

  if (secondaryLeaders.length > 0) {
    return {
      kind: "multiple",
      primary: matchedLeader,
      others: secondaryLeaders,
    };
  }

  if (activeThreadId && matchedLeader.pinnedThreadId === activeThreadId) {
    return {
      kind: "self",
      leader: matchedLeader,
      body: rest,
    };
  }

  if (matchedLeader.status === "paused") {
    return {
      kind: "paused",
      leader: matchedLeader,
      body: rest,
    };
  }

  return {
    kind: "matched",
    leader: matchedLeader,
    body: rest,
    mentionToken,
  };
}
