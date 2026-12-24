// @effect-diagnostics globalDate:off
export const TEAM_PROTOCOL_VERSION = 1;
export const DEFAULT_TEAM_HOST_PORT = 23111;
export const DEFAULT_TEAM_RELAY_URL = "https://relay.skykale.cn";
export const TEAM_THREAD_PREFIX = "xtwork-team-";
export const TEAM_TOKEN_PREFIX = "xtm_";
export const TEAM_ORGANIZER_ID = "organizer";
export const TEAM_INVITE_DEFAULT_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const TEAM_MAX_MESSAGE_LENGTH = 20_000;
export const TEAM_MAX_QUOTE_LENGTH = 2_000;
export const TEAM_MAX_IMAGES_PER_POST = 6;
export const TEAM_MAX_IMAGE_BYTES = 8 * 1024 * 1024;
export const TEAM_HEARTBEAT_INTERVAL_MS = 20_000;
export const TEAM_RECONNECT_INITIAL_MS = 500;
export const TEAM_RECONNECT_MAX_MS = 30_000;

export const TEAM_POLICY_MODES = ["silent", "on_mention", "topics"] as const;
export type TeamPolicyMode = (typeof TEAM_POLICY_MODES)[number];

export const TEAM_MEMBER_ROLES = ["organizer", "member"] as const;
export type TeamMemberRole = (typeof TEAM_MEMBER_ROLES)[number];

export const TEAM_MEMBER_STATUSES = ["active", "revoked"] as const;
export type TeamMemberStatus = (typeof TEAM_MEMBER_STATUSES)[number];

export const TEAM_CHANNEL_KINDS = ["channel", "thread"] as const;
export type TeamChannelKind = (typeof TEAM_CHANNEL_KINDS)[number];

export const TEAM_CONNECTION_STATES = ["idle", "connecting", "connected", "offline", "error"] as const;
export type TeamConnectionState = (typeof TEAM_CONNECTION_STATES)[number];

export const TEAM_ROUTE_KINDS = ["none", "lan", "relay"] as const;
export type TeamRouteKind = (typeof TEAM_ROUTE_KINDS)[number];

export const TEAM_MODE_KINDS = ["none", "host", "member"] as const;
export type TeamMode = (typeof TEAM_MODE_KINDS)[number];

export interface TeamPolicy {
  readonly mode: TeamPolicyMode;
  readonly topics: ReadonlyArray<string>;
  readonly ratePerMemberPerHour: number | null;
  readonly ratePerChannelPerHour: number | null;
  readonly updatedAt: string | null;
}

export const DEFAULT_TEAM_POLICY: TeamPolicy = {
  mode: "on_mention",
  topics: [],
  ratePerMemberPerHour: 20,
  ratePerChannelPerHour: 60,
  updatedAt: null,
};

export interface TeamAuthor {
  readonly memberId: string;
  readonly name: string;
  readonly avatar: string | null;
}

export interface TeamAttachment {
  readonly id: string;
  readonly name: string;
  readonly mimeType: string;
  readonly size: number;
  readonly url: string;
}

export interface TeamImageUploadInput {
  readonly filename?: string;
  readonly mimeType: string;
  readonly dataUrl: string;
}

export interface TeamMessage {
  readonly seq: number;
  readonly id: string;
  readonly channelId: string;
  readonly role: "user" | "assistant";
  readonly author: TeamAuthor;
  readonly text: string;
  readonly attachments: ReadonlyArray<TeamAttachment>;
  readonly replyToId: string | null;
  readonly quote: string | null;
  readonly createdAt: string;
}

export interface TeamMember {
  readonly id: string;
  readonly name: string;
  readonly avatar: string | null;
  readonly role: TeamMemberRole;
  readonly status: TeamMemberStatus;
  readonly online: boolean;
  readonly invitedAt: string;
  readonly joinedAt: string | null;
  readonly revokedAt: string | null;
  readonly lastSeenAt: string | null;
}

export interface TeamMembersView {
  readonly teamName: string;
  readonly organizer: TeamAuthor;
  readonly members: ReadonlyArray<TeamMember>;
}

export interface TeamChannel {
  readonly id: string;
  readonly name: string;
  readonly kind: TeamChannelKind;
  readonly linkedThreadId: string | null;
  readonly messageCount: number;
  readonly lastMessageSeq: number;
  readonly lastMessageAt: string | null;
  readonly generating: boolean;
  readonly createdAt: string;
  readonly archivedAt: string | null;
}

export interface TeamInviteRecord {
  readonly id: string;
  readonly name: string | null;
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly usedBy: string | null;
  readonly usedAt: string | null;
}

export interface TeamInviteCreated {
  readonly id: string;
  readonly code: string;
  readonly expiresAt: string;
  readonly lanUrls: ReadonlyArray<string>;
  readonly relayUrl: string | null;
  readonly link: string;
}

export interface TeamDraft {
  readonly channelId: string;
  readonly text: string;
  readonly replyToId: string | null;
  readonly createdAt: string;
}

export interface TeamRelayStatus {
  readonly enabled: boolean;
  readonly serverUrl: string;
  readonly publicUrl: string | null;
  readonly state: TeamConnectionState;
  readonly lastError: string | null;
  readonly connectedAt: string | null;
  readonly hasToken: boolean;
}

export interface TeamHostStatus {
  readonly running: boolean;
  readonly port: number;
  readonly teamName: string;
  readonly hostName: string;
  readonly hostAvatar: string | null;
  readonly lanUrls: ReadonlyArray<string>;
  readonly connectedMemberIds: ReadonlyArray<string>;
  readonly memberCount: number;
  readonly channelCount: number;
  readonly relay: TeamRelayStatus;
}

export interface TeamClientStatus {
  readonly joined: boolean;
  readonly teamName: string | null;
  readonly memberId: string | null;
  readonly name: string | null;
  readonly avatar: string | null;
  readonly activeUrl: string | null;
  readonly route: TeamRouteKind;
  readonly candidateUrls: ReadonlyArray<string>;
  readonly state: TeamConnectionState;
  readonly lastError: string | null;
  readonly offlineCacheReady: boolean;
  readonly hostProtocolVersion: number | null;
}

export interface TeamStatusResponse {
  readonly protocolVersion: number;
  readonly mode: TeamMode;
  readonly host: TeamHostStatus | null;
  readonly client: TeamClientStatus | null;
  readonly policy: TeamPolicy | null;
  readonly draft: TeamDraft | null;
}

export interface TeamSubmitResult {
  readonly message: TeamMessage;
  readonly asked: boolean;
  readonly queued: boolean;
  readonly reason: "asked" | "mention" | "topic" | "silent" | "rate_member" | "rate_channel" | "not_addressed";
}

export interface TeamPingResponse {
  readonly ok: true;
  readonly protocolVersion: number;
  readonly minProtocolVersion: number;
  readonly teamName: string;
}

export type TeamWireEvent =
  | { readonly type: "team_hello"; readonly data: { readonly protocolVersion: number; readonly member: TeamMember; readonly teamName: string }; readonly timestamp: string }
  | { readonly type: "team_members_changed"; readonly data: TeamMembersView; readonly timestamp: string }
  | { readonly type: "team_channels_changed"; readonly data: { readonly channels: ReadonlyArray<TeamChannel> }; readonly timestamp: string }
  | { readonly type: "team_policy_changed"; readonly data: TeamPolicy; readonly timestamp: string }
  | { readonly type: "team_message_added"; readonly data: TeamMessage; readonly timestamp: string }
  | { readonly type: "team_message_delta"; readonly data: { readonly channelId: string; readonly messageId: string; readonly text: string; readonly done: boolean }; readonly timestamp: string }
  | { readonly type: "team_channel_generating"; readonly data: { readonly channelId: string; readonly generating: boolean }; readonly timestamp: string }
  | { readonly type: "team_draft"; readonly data: TeamDraft | null; readonly timestamp: string }
  | { readonly type: "team_status"; readonly data: TeamStatusResponse; readonly timestamp: string };

export type RelayControlFrame =
  | { readonly t: "register"; readonly tokenHash: string; readonly name: string; readonly key?: string; readonly proto: number }
  | { readonly t: "registered"; readonly proto: number }
  | { readonly t: "error"; readonly code: string; readonly message: string }
  | { readonly t: "hreq"; readonly id: string; readonly method: string; readonly path: string; readonly headers: Record<string, string>; readonly b?: string }
  | { readonly t: "hres"; readonly id: string; readonly status: number; readonly headers: Record<string, string> }
  | { readonly t: "hchunk"; readonly id: string; readonly b: string }
  | { readonly t: "hend"; readonly id: string }
  | { readonly t: "herr"; readonly id: string; readonly status?: number; readonly message: string }
  | { readonly t: "hcancel"; readonly id: string }
  | { readonly t: "wopen"; readonly id: string; readonly path: string; readonly headers?: Record<string, string> }
  | { readonly t: "wopened"; readonly id: string }
  | { readonly t: "wmsg"; readonly id: string; readonly s?: string; readonly b?: string }
  | { readonly t: "wclose"; readonly id: string; readonly code?: number; readonly reason?: string }
  | { readonly t: "werr"; readonly id: string; readonly status?: number; readonly message: string };

export interface ParsedTeamInvite {
  readonly code: string;
  readonly urls: ReadonlyArray<string>;
}

const TEAM_MENTION_PATTERN = /(?:^|[\s(\uFF08,\uFF0C:\uFF1A])@(?:xiaotong|\u5c0f\u77b3|assistant|alma)(?=$|[\s.,!?;:\u3002\uff0c\uff01\uff1f\uff1b\uff1a)\uff09])/iu;
const GRAVATAR_HASH_PATTERN = /^[a-f0-9]{64}$/u;

export function isTeamPolicyMode(value: unknown): value is TeamPolicyMode {
  return typeof value === "string" && (TEAM_POLICY_MODES as ReadonlyArray<string>).includes(value);
}

export function isValidAvatarHash(value: unknown): value is string {
  return typeof value === "string" && GRAVATAR_HASH_PATTERN.test(value);
}

export function isTeamThreadId(threadId: string | null | undefined): boolean {
  return typeof threadId === "string" && threadId.startsWith(TEAM_THREAD_PREFIX);
}

export function teamThreadIdForChannel(channelId: string): string {
  return `${TEAM_THREAD_PREFIX}${channelId}`;
}

export function matchesTeamMention(text: string): boolean {
  return TEAM_MENTION_PATTERN.test(text);
}

export function matchPolicyTopic(text: string, topics: ReadonlyArray<string>): string | null {
  const lower = text.toLowerCase();
  for (const topic of topics) {
    const trimmed = topic.trim();
    if (trimmed.length > 0 && lower.includes(trimmed.toLowerCase())) {
      return trimmed;
    }
  }
  return null;
}

export function normalizeRelayServerUrl(raw: string): string | null {
  const trimmed = raw.trim().replace(/\/+$/u, "");
  if (trimmed.length === 0) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
    if (!parsed.host) return null;
    return `${parsed.protocol}//${parsed.host}${parsed.pathname.replace(/\/+$/u, "")}`;
  } catch {
    return null;
  }
}

export function isLanAddressUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (/^\/c\/[^/]+/u.test(parsed.pathname)) {
      return false;
    }
    const host = parsed.hostname.toLowerCase();
    return (
      host === "localhost" ||
      host === "127.0.0.1" ||
      host === "::1" ||
      host === "[::1]" ||
      /^10\./u.test(host) ||
      /^192\.168\./u.test(host) ||
      /^172\.(?:1[6-9]|2\d|3[01])\./u.test(host) ||
      /^100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./u.test(host) ||
      host.endsWith(".local")
    );
  } catch {
    return false;
  }
}

export function orderTeamCandidateUrls(urls: ReadonlyArray<string>): ReadonlyArray<string> {
  const seen = new Set<string>();
  const lan: Array<string> = [];
  const remote: Array<string> = [];
  for (const raw of urls) {
    const normalized = normalizeRelayServerUrl(raw);
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    if (isLanAddressUrl(normalized)) {
      lan.push(normalized);
    } else {
      remote.push(normalized);
    }
  }
  return [...lan, ...remote];
}

export function buildTeamInviteLink(input: {
  readonly code: string;
  readonly lanUrls: ReadonlyArray<string>;
  readonly relayUrl: string | null;
}): string {
  const candidates = orderTeamCandidateUrls([
    ...input.lanUrls,
    ...(input.relayUrl ? [input.relayUrl] : []),
  ]);
  const primary = input.relayUrl ? normalizeRelayServerUrl(input.relayUrl) : candidates[0];
  if (primary && !isLanAddressUrl(primary)) {
    const url = new URL(`${primary}/invite`);
    url.searchParams.set("code", input.code);
    const lanOnly = candidates.filter((entry) => isLanAddressUrl(entry));
    if (lanOnly.length > 0) {
      url.searchParams.set("lan", lanOnly.join(","));
    }
    return url.toString();
  }
  const params = new URLSearchParams();
  params.set("code", input.code);
  if (candidates.length > 0) {
    params.set("urls", candidates.join(","));
  }
  return `xtwork-team://join?${params.toString()}`;
}

export function parseTeamInviteLink(raw: string): ParsedTeamInvite | null {
  const normalized = raw
    .trim()
    .replaceAll("\uFF1A", ":")
    .replaceAll("\uFF0F", "/")
    .replaceAll("\uFF0C", ",")
    .replaceAll("\uFF1F", "?")
    .replaceAll("\uFF1D", "=");
  if (!normalized) return null;

  const whitespaceParts = normalized.split(/\s+/u).filter(Boolean);
  if (whitespaceParts.length === 2 && /^https?:\/\//iu.test(whitespaceParts[0] ?? "")) {
    const base = normalizeRelayServerUrl(whitespaceParts[0] ?? "");
    const code = whitespaceParts[1] ?? "";
    if (base && code.length >= 6) {
      return { code, urls: [base] };
    }
  }

  try {
    const parsed = new URL(normalized);
    const code = (parsed.searchParams.get("code") ?? "").trim();
    if (!code) return null;
    const rawUrls: Array<string> = [];
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      const strippedPath = parsed.pathname.replace(/\/(?:invite)?\/?$/u, "");
      const originBase = `${parsed.protocol}//${parsed.host}${strippedPath}`;
      rawUrls.push(originBase);
      const lanParam = parsed.searchParams.get("lan") ?? "";
      for (const item of lanParam.split(",")) {
        if (item.trim()) rawUrls.push(item.trim());
      }
    } else if (parsed.protocol === "xtwork-team:") {
      const urlsParam = parsed.searchParams.get("urls") ?? "";
      for (const item of urlsParam.split(",")) {
        if (item.trim()) rawUrls.push(item.trim());
      }
      const hostParam = parsed.searchParams.get("host") ?? "";
      if (hostParam.trim()) rawUrls.push(hostParam.trim());
    } else {
      return null;
    }
    const ordered = orderTeamCandidateUrls(rawUrls);
    if (ordered.length === 0) return null;
    return { code, urls: ordered };
  } catch {
    return null;
  }
}

export function gravatarUrlFromHash(hash: string | null | undefined, size = 64): string | null {
  if (!isValidAvatarHash(hash)) return null;
  return `https://www.gravatar.com/avatar/${hash}?s=${Math.max(16, Math.min(256, Math.round(size)))}&d=identicon`;
}

export function decodeBase64DataUrlBytes(dataUrl: string): { readonly mimeType: string; readonly byteLength: number; readonly base64: string } | null {
  if (!dataUrl.startsWith("data:")) return null;
  const marker = ";base64,";
  const markerIndex = dataUrl.indexOf(marker);
  if (markerIndex <= 5) return null;
  const mimeType = dataUrl.slice(5, markerIndex).trim().toLowerCase();
  if (!mimeType.startsWith("image/")) return null;
  const base64 = dataUrl.slice(markerIndex + marker.length).trim();
  if (base64.length === 0 || !/^[A-Za-z0-9+/=]+$/u.test(base64)) return null;
  const padding = base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0;
  const byteLength = Math.floor((base64.length * 3) / 4) - padding;
  if (byteLength <= 0) return null;
  return { mimeType, byteLength, base64 };
}

export function sanitizeTeamPolicyInput(
  input: Partial<TeamPolicy>,
  fallback: TeamPolicy = DEFAULT_TEAM_POLICY,
): TeamPolicy {
  const mode = isTeamPolicyMode(input.mode) ? input.mode : fallback.mode;
  const topics = Array.isArray(input.topics)
    ? Array.from(
        new Set(
          input.topics
            .filter((item): item is string => typeof item === "string")
            .map((item) => item.trim().slice(0, 64))
            .filter((item) => item.length > 0),
        ),
      ).slice(0, 32)
    : fallback.topics;
  const normalizeRate = (value: unknown, prev: number | null): number | null => {
    if (value === undefined) return prev;
    if (value === null || value === 0) return null;
    if (typeof value === "number" && Number.isInteger(value) && value > 0 && value <= 1000) {
      return value;
    }
    return prev;
  };
  return {
    mode,
    topics,
    ratePerMemberPerHour: normalizeRate(input.ratePerMemberPerHour, fallback.ratePerMemberPerHour),
    ratePerChannelPerHour: normalizeRate(input.ratePerChannelPerHour, fallback.ratePerChannelPerHour),
    updatedAt: new Date().toISOString(),
  };
}

export * from "./xtworkNavigatorTemplates.ts";
