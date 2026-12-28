import {
  DEFAULT_TEAM_RELAY_URL,
  TEAM_MAX_IMAGE_BYTES,
  TEAM_MAX_QUOTE_LENGTH,
  gravatarUrlFromHash,
  type TeamChannel,
  type TeamClientStatus,
  type TeamMembersView,
  type TeamMessage,
  type TeamMessagesResponse,
  type TeamPolicy,
  type TeamStatusResponse,
  type TeamSubmitResult,
} from "@t3tools/shared/xtworkTeam";

export interface TeamStreamingDelta {
  readonly channelId: string;
  readonly messageId: string;
  readonly text: string;
  readonly updatedAt: string;
}

export type TeamStreamingDeltaMap = Readonly<Record<string, TeamStreamingDelta>>;

export type TeamStatusBadgeTone = "success" | "warning" | "danger" | "muted";

export interface TeamStatusPill {
  readonly label: string;
  readonly tone: TeamStatusBadgeTone;
  readonly detail?: string;
}

export interface TeamConnectionSummary {
  readonly primary: TeamStatusPill;
  readonly secondary?: TeamStatusPill;
  readonly readOnly: boolean;
  readonly revoked: boolean;
}

export interface ImageCompressionInput {
  readonly width: number;
  readonly height: number;
  readonly byteSize: number;
  readonly mimeType: string;
  readonly maxDimension?: number;
  readonly targetMaxBytes?: number;
}

export interface ImageCompressionParams {
  readonly targetWidth: number;
  readonly targetHeight: number;
  readonly quality: number;
  readonly outputMimeType: "image/jpeg" | "image/png" | "image/webp" | "image/gif";
  readonly shouldReencode: boolean;
}

export interface SseParsedEvent {
  readonly event: string;
  readonly data: string;
  readonly id?: string;
}

const DEFAULT_MAX_IMAGE_DIMENSION = 1600;
const DEFAULT_PASSTHROUGH_BYTES = 350_000;
const AVATAR_PALETTE: ReadonlyArray<string> = [
  "#2563eb",
  "#0f766e",
  "#7c3aed",
  "#c2410c",
  "#be123c",
  "#0369a1",
  "#4f46e5",
  "#15803d",
];

function compareTeamMessages(a: TeamMessage, b: TeamMessage): number {
  if (a.seq !== b.seq) {
    return a.seq - b.seq;
  }
  const timeA = Date.parse(a.createdAt);
  const timeB = Date.parse(b.createdAt);
  if (Number.isFinite(timeA) && Number.isFinite(timeB) && timeA !== timeB) {
    return timeA - timeB;
  }
  return a.id.localeCompare(b.id);
}

function isSortedMessages(messages: ReadonlyArray<TeamMessage>): boolean {
  for (let i = 1; i < messages.length; i += 1) {
    if (compareTeamMessages(messages[i - 1]!, messages[i]!) > 0) return false;
  }
  return true;
}

export function mergeTeamMessages(
  existing: ReadonlyArray<TeamMessage>,
  incoming: ReadonlyArray<TeamMessage>,
): ReadonlyArray<TeamMessage> {
  if (incoming.length === 0) {
    return isSortedMessages(existing) ? existing : [...existing].sort(compareTeamMessages);
  }
  if (incoming.length === 1 && existing.length > 0) {
    const next = incoming[0]!;
    const last = existing[existing.length - 1]!;
    if (next.seq > 0 && last.seq > 0 && next.seq > last.seq) {
      let fastAppendSafe = true;
      for (let i = 0; i < existing.length; i += 1) {
        const entry = existing[i]!;
        if (entry.id === next.id || (entry.seq === next.seq && entry.channelId === next.channelId)) {
          fastAppendSafe = false;
          break;
        }
        if (i > 0) {
          const prev = existing[i - 1]!;
          if (
            prev.seq <= 0 ||
            entry.seq <= 0 ||
            prev.seq >= entry.seq ||
            prev.channelId !== entry.channelId
          ) {
            fastAppendSafe = false;
            break;
          }
        }
      }
      if (fastAppendSafe) {
        return [...existing, next];
      }
    }
  }
  const byId = new Map<string, TeamMessage>();
  const seqToId = new Map<string, string>();

  const insert = (message: TeamMessage, preferNew: boolean) => {
    const seqKey = message.seq > 0 ? `${message.channelId}:${message.seq}` : null;
    if (seqKey !== null) {
      const collidingId = seqToId.get(seqKey);
      if (collidingId !== undefined && collidingId !== message.id) {
        if (!preferNew) return;
        byId.delete(collidingId);
      }
    }
    const prev = byId.get(message.id);
    if (!prev || preferNew || message.seq >= prev.seq) {
      if (prev && prev.seq > 0 && prev.seq !== message.seq) {
        seqToId.delete(`${prev.channelId}:${prev.seq}`);
      }
      byId.set(message.id, message);
      if (seqKey !== null) {
        seqToId.set(seqKey, message.id);
      }
    }
  };

  for (const message of existing) {
    insert(message, false);
  }
  for (const message of incoming) {
    insert(message, true);
  }

  return Array.from(byId.values()).sort(compareTeamMessages);
}

export function upsertTeamMessage(
  existing: ReadonlyArray<TeamMessage>,
  message: TeamMessage,
): ReadonlyArray<TeamMessage> {
  return mergeTeamMessages(existing, [message]);
}

export function applyTeamMessageDelta(
  deltas: TeamStreamingDeltaMap,
  payload: {
    readonly channelId: string;
    readonly messageId: string;
    readonly text: string;
    readonly done: boolean;
  },
  timestamp: string,
): TeamStreamingDeltaMap {
  if (payload.done) {
    if (!(payload.messageId in deltas)) {
      return deltas;
    }
    const next: Record<string, TeamStreamingDelta> = { ...deltas };
    delete next[payload.messageId];
    return next;
  }

  const prev = deltas[payload.messageId];
  let nextText: string;
  if (!prev) {
    nextText = payload.text;
  } else if (prev.text.length > 0 && payload.text.startsWith(prev.text)) {
    nextText = payload.text;
  } else {
    nextText = `${prev.text}${payload.text}`;
  }

  return {
    ...deltas,
    [payload.messageId]: {
      channelId: payload.channelId,
      messageId: payload.messageId,
      text: nextText,
      updatedAt: timestamp,
    },
  };
}

export function pruneStreamingDeltasForMessage(
  deltas: TeamStreamingDeltaMap,
  message: TeamMessage,
): TeamStreamingDeltaMap {
  let changed = false;
  const next: Record<string, TeamStreamingDelta> = {};
  for (const [key, entry] of Object.entries(deltas)) {
    const sameId = key === message.id || entry.messageId === message.id;
    const completedAssistant =
      message.role === "assistant" && entry.channelId === message.channelId;
    if (sameId || completedAssistant) {
      changed = true;
      continue;
    }
    next[key] = entry;
  }
  return changed ? next : deltas;
}

export function clearStreamingDeltasForChannel(
  deltas: TeamStreamingDeltaMap,
  channelId: string,
): TeamStreamingDeltaMap {
  let changed = false;
  const next: Record<string, TeamStreamingDelta> = {};
  for (const [key, entry] of Object.entries(deltas)) {
    if (entry.channelId === channelId) {
      changed = true;
      continue;
    }
    next[key] = entry;
  }
  return changed ? next : deltas;
}

export function getStreamingDeltasForChannel(
  deltas: TeamStreamingDeltaMap,
  channelId: string,
): ReadonlyArray<TeamStreamingDelta> {
  return Object.values(deltas)
    .filter((entry) => entry.channelId === channelId)
    .sort((a, b) => a.updatedAt.localeCompare(b.updatedAt) || a.messageId.localeCompare(b.messageId));
}

export function formatRelayHost(serverUrl: string | null | undefined): string {
  const raw = (serverUrl ?? "").trim();
  if (!raw) {
    return formatRelayHost(DEFAULT_TEAM_RELAY_URL);
  }
  try {
    const parsed = new URL(raw);
    return parsed.host || raw;
  } catch {
    return raw.replace(/^https?:\/\//iu, "").replace(/\/.*$/u, "") || "relay.skykale.cn";
  }
}

export function isTeamClientRevoked(client: TeamClientStatus | null | undefined): boolean {
  if (!client) return false;
  if (client.state !== "error") return false;
  const message = client.lastError ?? "";
  return /(?:revoked|撤销|移除|吊销)/iu.test(message);
}

export function deriveTeamConnectionSummary(
  status: TeamStatusResponse | null,
): TeamConnectionSummary {
  if (!status || status.mode === "none") {
    return {
      primary: { label: "未加入团队", tone: "muted" },
      readOnly: false,
      revoked: false,
    };
  }

  if (status.mode === "host" && status.host) {
    const host = status.host;
    const primary: TeamStatusPill = host.hostError
      ? { label: "宿主启动失败", tone: "danger", detail: host.hostError }
      : host.running
      ? {
          label: `托管中 · 端口 ${host.port}`,
          tone: "success",
          detail: "局域网直连",
        }
      : {
          label: "宿主已停止",
          tone: "warning",
        };

    const relayHost = formatRelayHost(host.relay.serverUrl);
    let secondary: TeamStatusPill;
    if (host.relay.legacyRelayCode) {
      secondary = { label: "中继地址待升级", tone: "warning" };
    } else if (!host.relay.enabled) {
      secondary = { label: "仅局域网", tone: "muted" };
    } else if (host.relay.state === "connected") {
      secondary = {
        label: `经 ${relayHost} 在线`,
        tone: "success",
        ...(host.relay.publicUrl ? { detail: host.relay.publicUrl } : {}),
      };
    } else {
      secondary = {
        label: "中继重连中",
        tone: "warning",
        ...(host.relay.lastError ? { detail: host.relay.lastError } : {}),
      };
    }

    return {
      primary,
      secondary,
      readOnly: !host.running || Boolean(host.hostError),
      revoked: false,
    };
  }

  const client = status.client;
  if (!client) {
    return {
      primary: { label: "宿主离线 · 本地缓存只读", tone: "warning" },
      readOnly: true,
      revoked: false,
    };
  }

  if (isTeamClientRevoked(client)) {
    return {
      primary: {
        label: "成员资格已撤销",
        tone: "danger",
        ...(client.lastError ? { detail: client.lastError } : {}),
      },
      readOnly: true,
      revoked: true,
    };
  }

  if (client.state === "connected") {
    if (client.route === "lan") {
      return {
        primary: {
          label: "局域网直连",
          tone: "success",
          ...(client.activeUrl ? { detail: client.activeUrl } : {}),
        },
        readOnly: false,
        revoked: false,
      };
    }
    if (client.route === "relay") {
      return {
        primary: {
          label: "经中继在线",
          tone: "success",
          ...(client.activeUrl ? { detail: formatRelayHost(client.activeUrl) } : {}),
        },
        readOnly: false,
        revoked: false,
      };
    }
    return {
      primary: { label: "已连接", tone: "success" },
      readOnly: false,
      revoked: false,
    };
  }

  if (client.state === "connecting") {
    return {
      primary: {
        label: client.route === "relay" ? "重连中…" : "连接宿主中",
        tone: "warning",
      },
      readOnly: true,
      revoked: false,
    };
  }

  return {
    primary: {
      label: "宿主离线 · 本地缓存只读",
      tone: "warning",
      ...(client.lastError ? { detail: client.lastError } : {}),
    },
    readOnly: true,
    revoked: false,
  };
}

function padTwo(value: number): string {
  return value < 10 ? `0${value}` : String(value);
}

export function formatTeamRelativeTime(isoDate: string | null | undefined, nowMs = Date.now()): string {
  if (!isoDate) return "";
  const parsed = Date.parse(isoDate);
  if (!Number.isFinite(parsed)) return "";
  const diffSeconds = Math.max(0, Math.floor((nowMs - parsed) / 1000));
  if (diffSeconds < 60) return "刚刚";
  const diffMinutes = Math.floor(diffSeconds / 60);
  if (diffMinutes < 60) return `${diffMinutes} 分钟前`;
  const diffHours = Math.floor(diffMinutes / 60);
  if (diffHours < 24) return `${diffHours} 小时前`;
  const diffDays = Math.floor(diffHours / 24);
  if (diffDays < 7) return `${diffDays} 天前`;
  const date = new Date(parsed);
  const nowDate = new Date(nowMs);
  const monthDay = `${padTwo(date.getMonth() + 1)}-${padTwo(date.getDate())}`;
  if (date.getFullYear() === nowDate.getFullYear()) {
    return monthDay;
  }
  return `${date.getFullYear()}-${monthDay}`;
}

export function formatTeamMessageTime(isoDate: string | null | undefined, nowMs = Date.now()): string {
  if (!isoDate) return "";
  const parsed = Date.parse(isoDate);
  if (!Number.isFinite(parsed)) return "";
  const date = new Date(parsed);
  const now = new Date(nowMs);
  const hhmm = `${padTwo(date.getHours())}:${padTwo(date.getMinutes())}`;

  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const startOfDate = new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  const dayDiff = Math.round((startOfToday - startOfDate) / (24 * 60 * 60 * 1000));

  if (dayDiff === 0) {
    return hhmm;
  }
  if (dayDiff === 1) {
    return `昨天 ${hhmm}`;
  }
  const monthDay = `${padTwo(date.getMonth() + 1)}-${padTwo(date.getDate())}`;
  if (date.getFullYear() === now.getFullYear()) {
    return `${monthDay} ${hhmm}`;
  }
  return `${date.getFullYear()}-${monthDay} ${hhmm}`;
}

export function calculateImageCompressionParams(
  input: ImageCompressionInput,
): ImageCompressionParams {
  const safeWidth = Number.isFinite(input.width) && input.width > 0 ? Math.round(input.width) : 1;
  const safeHeight = Number.isFinite(input.height) && input.height > 0 ? Math.round(input.height) : 1;
  const safeBytes = Number.isFinite(input.byteSize) && input.byteSize > 0 ? input.byteSize : 0;
  const mime = input.mimeType.trim().toLowerCase();
  const maxDimension =
    typeof input.maxDimension === "number" && input.maxDimension >= 64
      ? Math.round(input.maxDimension)
      : DEFAULT_MAX_IMAGE_DIMENSION;
  const passthroughLimit =
    typeof input.targetMaxBytes === "number" && input.targetMaxBytes > 0
      ? Math.min(input.targetMaxBytes, TEAM_MAX_IMAGE_BYTES)
      : DEFAULT_PASSTHROUGH_BYTES;

  const longest = Math.max(safeWidth, safeHeight);
  const needsDownscale = longest > maxDimension;
  const scale = needsDownscale ? maxDimension / longest : 1;
  const targetWidth = Math.max(1, Math.round(safeWidth * scale));
  const targetHeight = Math.max(1, Math.round(safeHeight * scale));

  if (mime === "image/gif" && safeBytes <= TEAM_MAX_IMAGE_BYTES && !needsDownscale) {
    return {
      targetWidth: safeWidth,
      targetHeight: safeHeight,
      quality: 1,
      outputMimeType: "image/gif",
      shouldReencode: false,
    };
  }

  const preserveOriginalFormat =
    !needsDownscale &&
    safeBytes <= passthroughLimit &&
    (mime === "image/jpeg" || mime === "image/png" || mime === "image/webp");

  if (preserveOriginalFormat) {
    return {
      targetWidth: safeWidth,
      targetHeight: safeHeight,
      quality: 1,
      outputMimeType: mime as "image/jpeg" | "image/png" | "image/webp",
      shouldReencode: false,
    };
  }

  let quality = 0.86;
  if (safeBytes > 3_000_000) {
    quality = 0.78;
  } else if (safeBytes > 1_200_000) {
    quality = 0.82;
  }

  return {
    targetWidth,
    targetHeight,
    quality,
    outputMimeType: "image/jpeg",
    shouldReencode: true,
  };
}

export function parseSseChunk(buffer: string): {
  readonly events: ReadonlyArray<SseParsedEvent>;
  readonly remainder: string;
} {
  const normalized = buffer.replaceAll("\r\n", "\n");
  const blocks = normalized.split("\n\n");
  const remainder = blocks.pop() ?? "";
  const events: Array<SseParsedEvent> = [];

  for (const block of blocks) {
    if (block.trim().length === 0) continue;
    let eventName = "message";
    let eventId: string | undefined;
    const dataLines: Array<string> = [];

    for (const rawLine of block.split("\n")) {
      if (rawLine.startsWith(":")) continue;
      const colonIdx = rawLine.indexOf(":");
      const field = colonIdx === -1 ? rawLine : rawLine.slice(0, colonIdx);
      const rawValue = colonIdx === -1 ? "" : rawLine.slice(colonIdx + 1);
      const value = rawValue.startsWith(" ") ? rawValue.slice(1) : rawValue;

      if (field === "event") {
        eventName = value || "message";
      } else if (field === "data") {
        dataLines.push(value);
      } else if (field === "id") {
        eventId = value;
      }
    }

    if (dataLines.length > 0) {
      events.push({
        event: eventName,
        data: dataLines.join("\n"),
        ...(eventId !== undefined ? { id: eventId } : {}),
      });
    }
  }

  return { events, remainder };
}

export function buildQuoteSnippet(text: string, maxLength = 240): string {
  const limit = Math.max(16, Math.min(TEAM_MAX_QUOTE_LENGTH, Math.round(maxLength)));
  const compact = text.replace(/\s+/gu, " ").trim();
  if (compact.length <= limit) {
    return compact;
  }
  return `${compact.slice(0, limit - 1)}…`;
}

export function getTeamInitials(name: string | null | undefined): string {
  const trimmed = (name ?? "").trim();
  if (!trimmed) return "?";
  const chars = Array.from(trimmed);
  const firstChar = chars[0] ?? "?";
  if (/[\u4e00-\u9fff]/u.test(firstChar)) {
    return firstChar;
  }
  const words = trimmed.split(/\s+/u).filter(Boolean);
  if (words.length >= 2) {
    const first = Array.from(words[0] ?? "")[0] ?? "";
    const second = Array.from(words[1] ?? "")[0] ?? "";
    return `${first}${second}`.toUpperCase();
  }
  return chars.slice(0, 2).join("").toUpperCase();
}

export function deriveTeamAvatarColor(seed: string | null | undefined): string {
  const value = (seed ?? "").trim() || "team";
  let hash = 0;
  for (let i = 0; i < value.length; i += 1) {
    hash = (hash * 31 + value.charCodeAt(i)) >>> 0;
  }
  return AVATAR_PALETTE[hash % AVATAR_PALETTE.length] ?? "#2563eb";
}

export function resolveTeamAvatarUrl(
  avatarHash: string | null | undefined,
  size = 64,
): string | null {
  return gravatarUrlFromHash(avatarHash, size);
}

export function parseTopicsText(raw: string): ReadonlyArray<string> {
  return Array.from(
    new Set(
      raw
        .split(/[\n,，;；]+/u)
        .map((item) => item.trim().slice(0, 64))
        .filter((item) => item.length > 0),
    ),
  ).slice(0, 32);
}

export function formatTopicsText(topics: ReadonlyArray<string>): string {
  return topics.join("，");
}

export interface TeamReadMark {
  readonly lastReadSeq: number;
  readonly messageCount: number;
}

export function computeChannelUnreadCount(
  channel: Pick<TeamChannel, "lastMessageSeq" | "messageCount">,
  mark: TeamReadMark | undefined,
): number {
  if (!mark || channel.lastMessageSeq <= mark.lastReadSeq) return 0;
  return Math.max(0, channel.messageCount - mark.messageCount);
}

export function describeTeamSubmitNotice(result: TeamSubmitResult): string | null {
  if (result.queued) return null;
  switch (result.reason) {
    case "silent":
      return "团队 AI 当前处于静默模式，消息已发送但不会触发回复。";
    case "rate_member":
      return "已达到你的每小时团队 AI 提问上限，消息已发送到频道。";
    case "rate_channel":
      return "当前频道已达到每小时团队 AI 回复上限，消息已发送到频道。";
    default:
      return null;
  }
}

export interface TeamHistory {
  readonly messages: readonly TeamMessage[];
  readonly oldestSeq: number | null;
  readonly hasMore: boolean;
  readonly offlineCached: boolean;
}

export function mergeTeamPage(
  history: TeamHistory | undefined,
  page: TeamMessagesResponse & { readonly offlineCached?: boolean },
  beforeSeq?: number,
): TeamHistory {
  const cached = history?.messages ?? [];
  const retained =
    beforeSeq === undefined
      ? cached.filter((message) => message.seq > (page.newestSeq ?? 0))
      : cached;
  return {
    messages: mergeTeamMessages(retained, page.messages),
    oldestSeq: page.oldestSeq,
    hasMore: page.hasMore,
    offlineCached: Boolean(page.offlineCached),
  };
}

export function recordTeamMessage(
  channel: TeamChannel,
  message: TeamMessage,
  seen: readonly TeamMessage[],
  baselineSeq = channel.lastMessageSeq,
): TeamChannel {
  if (
    channel.id !== message.channelId ||
    message.seq <= baselineSeq ||
    seen.some((item) => item.id === message.id || item.seq === message.seq)
  )
    return channel;
  return {
    ...channel,
    messageCount: channel.messageCount + 1,
    lastMessageAt:
      message.seq >= channel.lastMessageSeq ? message.createdAt : channel.lastMessageAt,
    lastMessageSeq: Math.max(channel.lastMessageSeq, message.seq),
  };
}

export interface ActiveMention {
  readonly start: number;
  readonly end: number;
  readonly query: string;
}

export function detectActiveMention(text: string, cursor: number): ActiveMention | null {
  const match =
    /(?:^|[\s，。！？、；：（）【】《》「」“”])@([^\s@，。！？、；：（）【】《》「」“”]*)$/u.exec(
      text.slice(0, cursor),
    );
  if (!match) return null;
  const query = match[1]!;
  return { start: cursor - query.length - 1, end: cursor, query };
}

export function applyMentionSelection(text: string, mention: ActiveMention, name: string) {
  const prefix = `${text.slice(0, mention.start)}@${name} `;
  return { text: prefix + text.slice(mention.end), cursor: prefix.length };
}

export interface TeamMention {
  readonly id: string;
  readonly name: string;
  readonly label: string;
  readonly type: "成员" | "主题" | "团队 AI";
}

export type TeamNicknames = Readonly<Record<string, string>>;

export function resolveTeammateDisplayName(memberId: string, name: string, aliases: TeamNicknames) {
  return Object.hasOwn(aliases, memberId) ? aliases[memberId]! : name;
}

export function teamMentionCandidates(
  query: string,
  policy: TeamPolicy,
  roster: TeamMembersView | null,
  selfId: string | null,
  aliases: TeamNicknames,
): TeamMention[] {
  const result: TeamMention[] = [];
  const search = query.toLocaleLowerCase();
  const add = (id: string, name: string, type: TeamMention["type"], label = name) => {
    if ([name, label].some((word) => word.toLocaleLowerCase().includes(search))) {
      result.push({ id, name, type, label });
    }
  };
  if (policy.mode !== "silent") add("ai", "小瞳", "团队 AI");
  if (policy.mode === "topics") {
    for (const topic of policy.topics) add(`topic:${topic}`, topic, "主题");
  }
  if (roster) {
    const member = (id: string, name: string) => {
      if (id !== selfId)
        add(`member:${id}`, name, "成员", resolveTeammateDisplayName(id, name, aliases));
    };
    member(roster.organizer.memberId, roster.organizer.name);
    for (const person of roster.members) {
      if (person.status === "active" && person.id !== roster.organizer.memberId)
        member(person.id, person.name);
    }
  }
  return result;
}

const fullTimestamp = new Intl.DateTimeFormat(undefined, { dateStyle: "full", timeStyle: "long" });

const viewerTimeZone = fullTimestamp.resolvedOptions().timeZone;

export function formatTeamMessageTimeTooltip(createdAt: string, sentAtTimeZone: string | null) {
  const time = Date.parse(createdAt);
  if (!Number.isFinite(time)) return "";
  const label = fullTimestamp.format(time);
  return sentAtTimeZone && sentAtTimeZone !== viewerTimeZone
    ? `${label} · 发送者时区 ${sentAtTimeZone}`
    : label;
}

export interface TeamStatusEpochs {
  readonly policy: number;
  readonly draft: number;
}

export function teamStatusUpdates(
  next: TeamStatusResponse,
  captured: TeamStatusEpochs,
  current: TeamStatusEpochs,
) {
  const { policy, draft, ...status } = next;
  return {
    ...status,
    ...(captured.policy === current.policy ? { policy } : {}),
    ...(captured.draft === current.draft ? { draft } : {}),
  };
}

export function teamStorageKey(status: TeamStatusResponse) {
  return status.mode === "host"
    ? `host:${status.host?.teamName}`
    : `member:${status.client?.memberId}`;
}

function localKey(team: string, name: string) {
  return `xtwork:team:v1:${encodeURIComponent(team)}:${name}`;
}

function readLocal(team: string, name: string): unknown {
  try {
    const raw = localStorage.getItem(localKey(team, name));
    return raw === null ? null : JSON.parse(raw);
  } catch {
    return null;
  }
}

function saveLocal(team: string, name: string, value: unknown) {
  try {
    localStorage.setItem(localKey(team, name), JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isLocalId(key: string) {
  return key !== "__proto__" && key !== "constructor" && key !== "prototype";
}

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export type TeamReadMarks = Readonly<Record<string, TeamReadMark>>;

export function loadTeamReadMarks(team: string): TeamReadMarks {
  const raw = readLocal(team, "read");
  const marks: Record<string, TeamReadMark> = {};
  if (isRecord(raw)) {
    for (const [key, value] of Object.entries(raw)) {
      if (
        isLocalId(key) &&
        isRecord(value) &&
        isCount(value.lastReadSeq) &&
        isCount(value.messageCount)
      ) {
        marks[key] = { lastReadSeq: value.lastReadSeq, messageCount: value.messageCount };
      }
    }
  }
  return marks;
}

export function saveTeamReadMarks(team: string, marks: TeamReadMarks) {
  return saveLocal(team, "read", marks);
}

export function loadTeamNicknames(team: string): TeamNicknames {
  const raw = readLocal(team, "aliases");
  const names: Record<string, string> = {};
  if (isRecord(raw)) {
    for (const [id, value] of Object.entries(raw)) {
      if (isLocalId(id) && typeof value === "string" && value.trim()) names[id] = value.trim();
    }
  }
  return names;
}

export function saveTeamNicknames(team: string, aliases: TeamNicknames) {
  return saveLocal(team, "aliases", aliases);
}

export interface TeamScrollPosition {
  readonly top: number;
  readonly pinned: boolean;
}

export function loadTeamScroll(team: string, channel: string): TeamScrollPosition {
  const raw = readLocal(team, `scroll:${channel}`);
  if (
    isRecord(raw) &&
    typeof raw.top === "number" &&
    Number.isFinite(raw.top) &&
    typeof raw.pinned === "boolean"
  ) {
    return { top: raw.top, pinned: raw.pinned };
  }
  return { top: 0, pinned: true };
}

export function saveTeamScroll(team: string, channel: string, position: TeamScrollPosition) {
  return saveLocal(team, `scroll:${channel}`, position);
}

export function loadTeamNotes(team: string) {
  const raw = readLocal(team, "notes");
  return typeof raw === "string" ? raw : "";
}

export function saveTeamNotes(team: string, text: string) {
  return saveLocal(team, "notes", text);
}
