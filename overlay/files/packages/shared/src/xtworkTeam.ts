// @effect-diagnostics globalDate:off
import {
  ARTIFACT_COLLAB_MAX_UPLOAD_BYTES,
  type ArtifactCollabMode,
  type TeamArtifactSummary,
} from "./xtworkArtifacts.ts";

export type { OpenArtifactType, TeamArtifactSummary } from "./xtworkArtifacts.ts";
export {
  ARTIFACT_COLLAB_MAX_UPLOAD_BYTES,
  ARTIFACT_COLLAB_MODES,
  ARTIFACT_COLLAB_UNSUPPORTED_TYPES,
  DEFAULT_ARTIFACT_COLLAB_MODE,
  isArtifactCollabMode,
  isArtifactCollabSupportedType,
  type ArtifactCollabMode,
  type ArtifactCollabSessionInfo,
} from "./xtworkArtifacts.ts";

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
export const TEAM_MAX_RELAY_BODY_BYTES = 24 * 1024 * 1024;
export const TEAM_MAX_IMAGE_BYTES = 8 * 1024 * 1024;
export const TEAM_HEARTBEAT_INTERVAL_MS = 20_000;
export const TEAM_RECONNECT_INITIAL_MS = 500;
export const TEAM_RECONNECT_MAX_MS = 30_000;
export const TEAM_MAX_COLLAB_UPLOAD_BYTES: number = ARTIFACT_COLLAB_MAX_UPLOAD_BYTES;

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
  readonly sentAtTimeZone: string | null;
  readonly createdAt: string;
  readonly artifacts?: ReadonlyArray<TeamArtifactSummary> | undefined;
}

export interface TeamMessageQuery {
  readonly afterSeq?: number | undefined;
  readonly beforeSeq?: number | undefined;
  readonly limit?: number | undefined;
}

export interface TeamMessagesResponse {
  readonly messages: ReadonlyArray<TeamMessage>;
  readonly hasMore: boolean;
  readonly oldestSeq: number | null;
  readonly newestSeq: number | null;
}

export interface TeamAuditEntry {
  readonly id: number;
  readonly ts: string;
  readonly actor: string;
  readonly action: string;
  readonly detail: Record<string, unknown>;
}

export interface TeamShareableThread {
  readonly id: string;
  readonly title: string;
  readonly projectTitle: string | null;
  readonly updatedAt: string;
  readonly alreadyShared: boolean;
  readonly sharedChannelId: string | null;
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
  readonly artifactCollabMode?: ArtifactCollabMode | undefined;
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
  readonly legacyRelayCode?: boolean;
}

export interface TeamHostStatus {
  readonly running: boolean;
  readonly hostError: string | null;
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
  | { readonly t: "register"; readonly tokenHash: string; readonly name: string; readonly key?: string; readonly hostKey?: string; readonly capabilities?: ReadonlyArray<string>; readonly proto: number }
  | { readonly t: "registered"; readonly proto: number }
  | { readonly t: "error"; readonly code: string; readonly message: string }
  | { readonly t: "hreq"; readonly id: string; readonly method: string; readonly path: string; readonly headers: Record<string, string>; readonly b?: string; readonly streamed?: boolean }
  | { readonly t: "hreq_chunk"; readonly id: string; readonly b: string }
  | { readonly t: "hreq_end"; readonly id: string }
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

const TEAM_MENTION_PATTERN = /(?:^|[^\p{L}\p{N}_]|\p{Script=Han})@(?:小瞳|(?:xiaotong|assistant)(?=$|[^\p{L}\p{N}_]|\p{Script=Han}))/iu;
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

export function matchesTeammateMention(text: string, name: string): boolean {
  const target = name.trim();
  if (!target || !text) return false;
  const escaped = target.replace(/[.*+?^$()|[\]{}\\]/gu, "\\$&");
  const tail = /\p{Script=Han}$/u.test(target) ? "" : "(?![\\p{L}\\p{N}_])";
  return new RegExp(`(^|[^\\p{L}\\p{N}_])@${escaped}${tail}`, "iu").test(text);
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

export function isLegacyRelayCode(code: string | null): boolean {
  return Boolean(code && !/^r2_[0-9a-f]{32}$/u.test(code));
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

function parseStrictIpv4Octets(host: string): readonly [number, number, number, number] | null {
  const parts = host.split(".");
  if (parts.length !== 4) return null;
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^(?:0|[1-9]\d{0,2})$/u.test(part)) return null;
    const value = Number(part);
    if (value > 255) return null;
    octets.push(value);
  }
  return [octets[0]!, octets[1]!, octets[2]!, octets[3]!];
}

function parseStrictIpv6Groups(host: string): readonly number[] | null {
  if (!host.startsWith("[") || !host.endsWith("]")) return null;
  const inner = host.slice(1, -1).toLowerCase();
  if (inner.length === 0 || !/^[0-9a-f:]+$/u.test(inner)) return null;
  const halves = inner.split("::");
  if (halves.length > 2) return null;
  const parsePart = (segment: string): number[] | null => {
    if (segment.length === 0) return [];
    const tokens = segment.split(":");
    const groups: number[] = [];
    for (const token of tokens) {
      if (!/^[0-9a-f]{1,4}$/u.test(token)) return null;
      groups.push(Number.parseInt(token, 16));
    }
    return groups;
  };
  const left = parsePart(halves[0]!);
  if (left === null) return null;
  if (halves.length === 1) {
    return left.length === 8 ? left : null;
  }
  const right = parsePart(halves[1]!);
  if (right === null) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

function isStrictPrivateLanIpv4(octets: readonly [number, number, number, number]): boolean {
  const [a, b] = octets;
  return (
    a === 10 ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 100 && b >= 64 && b <= 127)
  );
}

function isStrictIpv6Ula(groups: readonly number[]): boolean {
  return (groups[0]! & 0xfe00) === 0xfc00;
}

function isStrictIpv6Loopback(groups: readonly number[]): boolean {
  return (
    groups[0] === 0 &&
    groups[1] === 0 &&
    groups[2] === 0 &&
    groups[3] === 0 &&
    groups[4] === 0 &&
    groups[5] === 0 &&
    groups[6] === 0 &&
    groups[7] === 1
  );
}

function isStrictMdnsLocalHost(host: string): boolean {
  if (!host.endsWith(".local") || host.length > 253) return false;
  const prefix = host.slice(0, -".local".length);
  if (prefix.length === 0) return false;
  const labels = prefix.split(".");
  return labels.every(
    (label) =>
      label.length >= 1 &&
      label.length <= 63 &&
      /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/u.test(label),
  );
}

export function isLanAddressUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return false;
    }
    if (/^\/c\/[^/]+/u.test(parsed.pathname)) {
      return false;
    }
    const host = parsed.hostname.toLowerCase();
    if (host === "localhost") {
      return true;
    }
    const ipv4 = parseStrictIpv4Octets(host);
    if (ipv4 !== null) {
      return ipv4[0] === 127 || isStrictPrivateLanIpv4(ipv4);
    }
    const ipv6 = parseStrictIpv6Groups(host);
    if (ipv6 !== null) {
      return isStrictIpv6Loopback(ipv6) || isStrictIpv6Ula(ipv6);
    }
    return isStrictMdnsLocalHost(host);
  } catch {
    return false;
  }
}

export function isSafeLanHintUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    if (parsed.username !== "" || parsed.password !== "") return false;
    if (parsed.search !== "" || parsed.hash !== "") return false;
    if (parsed.pathname !== "/" || /^\/c\/[^/]+/u.test(parsed.pathname)) return false;
    const host = parsed.hostname.toLowerCase();
    const ipv4 = parseStrictIpv4Octets(host);
    if (ipv4 !== null) {
      return isStrictPrivateLanIpv4(ipv4);
    }
    const ipv6 = parseStrictIpv6Groups(host);
    if (ipv6 !== null) {
      return isStrictIpv6Ula(ipv6);
    }
    return isStrictMdnsLocalHost(host);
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
  const primary = (input.relayUrl && normalizeRelayServerUrl(input.relayUrl)) || candidates[0];
  if (!primary) throw new Error("No team address available");
  const hints = candidates.filter((entry) => entry !== primary && isSafeLanHintUrl(entry))
    .map((entry) => new URL(entry).host);
  return primary + "#" + [input.code, ...hints].join(",");
}

const TEAM_INVITE_CODE_PATTERN = /^[A-Za-z0-9_-]{4,64}$/u;
const TEAM_INVITE_HOST = String.raw`(?:[\p{L}\p{N}._-]+|\[[\da-f:.]+\])`;
const TEAM_INVITE_FULLWIDTH_PORT = new RegExp(
  String.raw`((?:https?://|[,，]\s*)${TEAM_INVITE_HOST})：(\d{1,5})(?=$|[\s\p{P}<>])`,
  "giu",
);
const TEAM_INVITE_LAN_HINTS = new RegExp(String.raw`^(?:\s*[,，]\s*${TEAM_INVITE_HOST}:\d{1,5})*`, "iu");

export function parseTeamInviteInput(raw: string): ParsedTeamInvite | null {
  const normalized = raw
    .replace(/[＃．／＝＆]|？(?=(?:code|host|urls|lan)[＝=])/giu, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
    .replace(/(https?|xtwork-team)：(?=\/\/)/giu, "$1:")
    .replace(/[［\[]([\da-f:：.]+)[］\]]/giu, (_, ip: string) => "[" + ip.replaceAll("：", ":") + "]")
    .replace(TEAM_INVITE_FULLWIDTH_PORT, "$1:$2")
    .replace(/[《》〈〉『』「」【】（）〔〕“”‘’、。！？；："'<>]/gu, " ");
  let lanFallback: ParsedTeamInvite | null = null;
  let publicFallback: ParsedTeamInvite | null = null;
  for (const match of normalized.matchAll(/(?:https?|xtwork-team):\/\/[^\s，]+/giu)) {
    const link = match[0].replace(/[.,!;)\]}]+$/u, "");
    let url: URL;
    try {
      url = new URL(link);
    } catch {
      continue;
    }
    const code = url.searchParams.get("code");
    if (code !== null && !TEAM_INVITE_CODE_PATTERN.test(code)) continue;
    if (url.protocol === "xtwork-team:") {
      const urls = orderTeamCandidateUrls([
        ...(url.searchParams.get("urls") ?? "").split(","),
        url.searchParams.get("host") ?? "",
      ]);
      if (code && urls.length) return { code, urls };
      continue;
    }
    const base = url.origin + url.pathname.replace(/\/(?:invite)?\/?$/u, "");
    const explicit = /\/(?:invite|c\/[^/]+(?:\/invite)?)\/?$/u.test(url.pathname);
    let result: ParsedTeamInvite;
    if (code) {
      const rawLan = url.searchParams.get("lan");
      const lanHints = (rawLan ?? "")
        .split(",")
        .map((item) => normalizeRelayServerUrl(item))
        .filter((item): item is string => item !== null && isSafeLanHintUrl(item));
      if (!explicit && url.pathname !== "/" && lanHints.length === 0) continue;
      result = { code, urls: orderTeamCandidateUrls([base, ...lanHints]) };
      if (lanHints.length > 0) return result;
    } else if (url.hash) {
      if (!explicit && url.pathname !== "/") continue;
      const fragment = url.hash.slice(1).split(",")[0]!;
      if (!TEAM_INVITE_CODE_PATTERN.test(fragment)) continue;
      const tail = normalized.slice(match.index + link.indexOf("#") + fragment.length + 1);
      const lan = TEAM_INVITE_LAN_HINTS.exec(tail)![0];
      const hints = lan
        .split(/[,，]/u)
        .slice(1)
        .map((item) => "http://" + item.trim())
        .filter((item) => isSafeLanHintUrl(item));
      result = { code: fragment, urls: orderTeamCandidateUrls([base, ...hints]) };
    } else {
      if (!explicit && url.pathname !== "/") continue;
      const manual = /^\s+([A-Za-z0-9_-]{6,64})(?=$|[\s，.,!;)\]}])/u.exec(
        normalized.slice(match.index + match[0].length),
      );
      if (!manual) continue;
      result = { code: manual[1]!, urls: orderTeamCandidateUrls([base]) };
    }
    if (explicit) return result;
    if (isLanAddressUrl(base)) lanFallback ??= result;
    else publicFallback ??= result;
  }
  return lanFallback ?? publicFallback;
}

export const parseTeamInviteLink = parseTeamInviteInput;

export function gravatarUrlFromHash(hash: string | null | undefined, size = 64): string | null {
  if (!isValidAvatarHash(hash)) return null;
  return `https://www.gravatar.com/avatar/${hash}?s=${Math.max(16, Math.min(256, Math.round(size)))}&d=identicon`;
}

interface InlineImage {
  readonly mimeType: string;
  readonly byteLength: number;
  readonly base64: string;
}

export function parseInlineImageDataUrl(dataUrl: string, maxBytes: number):
  | ({ readonly ok: true } & InlineImage)
  | { readonly ok: false; readonly status: 400 | 413; readonly error: string } {
  const invalid = { ok: false, status: 400, error: "Invalid base64 image data URL" } as const;
  const header = /^data:(image\/(?:png|jpe?g|webp|gif|avif));base64,/iu.exec(dataUrl);
  if (!header) return invalid;
  const base64 = dataUrl.slice(header[0].length);
  if (!base64.length || base64.length % 4 !== 0) return invalid;
  const padding = base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0;
  const byteLength = (base64.length / 4) * 3 - padding;
  if (byteLength > maxBytes) {
    return { ok: false, status: 413, error: "Image exceeds maximum size of " + maxBytes + " bytes" };
  }
  if (/[^A-Za-z0-9+/]/u.test(base64.slice(0, base64.length - padding))) return invalid;
  return { ok: true, mimeType: header[1]!.toLowerCase(), byteLength, base64 };
}

export function decodeBase64DataUrlBytes(dataUrl: string): InlineImage | null {
  const parsed = parseInlineImageDataUrl(dataUrl, Infinity);
  if (!parsed.ok) return null;
  return { mimeType: parsed.mimeType, byteLength: parsed.byteLength, base64: parsed.base64 };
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
            .map((item) => item.trim().slice(0, 200))
            .filter((item) => item.length > 0),
        ),
      ).slice(0, 50)
    : fallback.topics;
  const normalizeRate = (value: unknown, prev: number | null): number | null => {
    if (value === undefined) return prev;
    if (value === null || value === 0) return null;
    if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) {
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
