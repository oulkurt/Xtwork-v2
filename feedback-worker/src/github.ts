import {
  DEFAULT_GITHUB_OWNER,
  DEFAULT_GITHUB_REPO,
  DEFAULT_PUBLIC_BASE_URL,
  MAX_CONTRIBUTOR_LEADERS,
  type CachedBoardPayload,
  type ChangelogEntry,
  type ContributorBucket,
  type ContributorRange,
  type Env,
  type FeedbackCategory,
  type FeedbackIssueMetadata,
  type FeedbackItem,
  type FeedbackReply,
  type FeedbackReplyMetadata,
  type FeedbackSignoff,
  type FeedbackStatus,
  type InternalFeedbackRecord,
} from "./types.ts";

const GITHUB_API_BASE = "https://api.github.com";
const DAY_MS = 24 * 60 * 60 * 1000;
const DIAGNOSTIC_ID_PATTERN = /^[a-zA-Z0-9_-]{8,64}$/;
const XTWORK_REPLY_MARKER_PATTERN = /<!--\s*xtwork-reply:/i;
const SIGNOFF_SIG_PATTERN = /^[0-9a-f]{24}$/i;
const MAINTAINER_ASSOCIATIONS = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);

const AVATAR_PALETTE = [
  "#b45309",
  "#15803d",
  "#1d4ed8",
  "#9a3412",
  "#0f766e",
  "#a16207",
  "#86198f",
  "#334155",
  "#0369a1",
  "#4d7c0f",
] as const;

type GithubLabel = {
  readonly name?: string;
};

type GithubUser = {
  readonly login?: string;
};

type GithubMilestone = {
  readonly title?: string;
};

export type GithubIssue = {
  readonly number: number;
  readonly title: string;
  readonly body?: string | null;
  readonly state: "open" | "closed";
  readonly state_reason?: string | null;
  readonly labels?: ReadonlyArray<GithubLabel | string>;
  readonly user?: GithubUser | null;
  readonly assignee?: GithubUser | null;
  readonly assignees?: ReadonlyArray<GithubUser> | null;
  readonly milestone?: GithubMilestone | null;
  readonly comments: number;
  readonly created_at: string;
  readonly updated_at: string;
  readonly closed_at?: string | null;
  readonly html_url?: string;
  readonly pull_request?: unknown;
};

export type GithubComment = {
  readonly id: number;
  readonly body?: string | null;
  readonly user?: GithubUser | null;
  readonly author_association?: string;
  readonly created_at: string;
  readonly updated_at?: string;
  readonly issue_url?: string;
};

export type GithubRelease = {
  readonly tag_name?: string;
  readonly name?: string | null;
  readonly body?: string | null;
  readonly draft?: boolean;
  readonly published_at?: string | null;
  readonly created_at?: string | null;
  readonly html_url?: string;
};

export class GithubApiError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "GithubApiError";
    this.status = status;
  }
}

export function resolveRepositoryConfig(env: Env): {
  readonly owner: string;
  readonly repo: string;
  readonly repository: string;
  readonly endpointUrl: string;
} {
  const owner = env.GITHUB_OWNER?.trim() || DEFAULT_GITHUB_OWNER;
  const repo = env.GITHUB_REPO?.trim() || DEFAULT_GITHUB_REPO;
  const rawEndpoint = env.PUBLIC_BASE_URL?.trim() || DEFAULT_PUBLIC_BASE_URL;
  const endpointUrl = rawEndpoint.replace(/\/+$/, "");
  return {
    owner,
    repo,
    repository: `${owner}/${repo}`,
    endpointUrl,
  };
}

export function hasGithubAuth(env: Env): boolean {
  const hasApp = Boolean(
    env.GITHUB_APP_ID?.trim() &&
      env.GITHUB_APP_INSTALLATION_ID?.trim() &&
      env.GITHUB_APP_PRIVATE_KEY?.trim(),
  );
  return hasApp || Boolean(env.GITHUB_TOKEN?.trim());
}

export function normalizeContributorKey(name: string): string {
  return name.trim().toLowerCase();
}

export function deriveAvatarColor(seed: string): string {
  const normalized = normalizeContributorKey(seed);
  let hash = 2166136261;
  for (let index = 0; index < normalized.length; index += 1) {
    hash ^= normalized.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return AVATAR_PALETTE[(hash >>> 0) % AVATAR_PALETTE.length] ?? AVATAR_PALETTE[0];
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let index = 0; index < bytes.length; index += 1) {
    binary += String.fromCharCode(bytes[index] ?? 0);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function stringToBase64Url(value: string): string {
  return bytesToBase64Url(new TextEncoder().encode(value));
}

function pemToDerBytes(pem: string): Uint8Array {
  const normalized = pem
    .replace(/\\n/g, "\n")
    .replace(/-----BEGIN [A-Z0-9 ]+-----/g, "")
    .replace(/-----END [A-Z0-9 ]+-----/g, "")
    .replace(/\s+/g, "");
  const binary = atob(normalized);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

export async function mintGithubAppJwt(
  appId: string,
  privateKeyPem: string,
  nowMs: number = Date.now(),
): Promise<string> {
  const nowSec = Math.floor(nowMs / 1000);
  const header = stringToBase64Url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const payload = stringToBase64Url(
    JSON.stringify({
      iat: nowSec - 60,
      exp: nowSec + 540,
      iss: appId,
    }),
  );
  const signingInput = `${header}.${payload}`;
  const keyBytes = pemToDerBytes(privateKeyPem);
  const cryptoKey = await crypto.subtle.importKey(
    "pkcs8",
    keyBytes.slice().buffer,
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    cryptoKey,
    new TextEncoder().encode(signingInput),
  );
  return `${signingInput}.${bytesToBase64Url(new Uint8Array(signature))}`;
}

async function resolveGithubToken(
  env: Env,
  nowMs: number = Date.now(),
  signal?: AbortSignal,
): Promise<string | null> {
  const appId = env.GITHUB_APP_ID?.trim();
  const installationId = env.GITHUB_APP_INSTALLATION_ID?.trim();
  const privateKey = env.GITHUB_APP_PRIVATE_KEY?.trim();

  if (appId && installationId && privateKey) {
    const cacheKey = `github:installation-token:${appId}:${installationId}`;
    let cachedRaw: string | null = null;
    try {
      cachedRaw = await env.FEEDBACK_KV.get(cacheKey);
    } catch {
      cachedRaw = null;
    }
    if (cachedRaw) {
      try {
        const cached = JSON.parse(cachedRaw) as { token?: string; expiresAtMs?: number };
        if (
          typeof cached.token === "string" &&
          cached.token.length > 0 &&
          typeof cached.expiresAtMs === "number" &&
          cached.expiresAtMs - nowMs > 120_000
        ) {
          return cached.token;
        }
      } catch {
      }
    }

    const jwt = await mintGithubAppJwt(appId, privateKey, nowMs);
    const response = await fetch(
      `${GITHUB_API_BASE}/app/installations/${encodeURIComponent(installationId)}/access_tokens`,
      {
        method: "POST",
        headers: {
          Accept: "application/vnd.github+json",
          Authorization: `Bearer ${jwt}`,
          "User-Agent": "xtwork-feedback-worker",
          "X-GitHub-Api-Version": "2022-11-28",
        },
        ...(signal ? { signal } : {}),
      },
    );
    if (!response.ok) {
      throw new GithubApiError(
        response.status,
        `GitHub App installation token request failed with status ${response.status}`,
      );
    }
    const tokenPayload = (await response.json()) as { token?: string; expires_at?: string };
    if (!tokenPayload.token) {
      throw new GithubApiError(502, "GitHub App installation token response missing token");
    }
    const expiresAtMs = tokenPayload.expires_at
      ? Date.parse(tokenPayload.expires_at)
      : nowMs + 50 * 60 * 1000;
    const ttlSeconds = Math.max(60, Math.floor((expiresAtMs - nowMs) / 1000) - 120);
    try {
      await env.FEEDBACK_KV.put(
        cacheKey,
        JSON.stringify({ token: tokenPayload.token, expiresAtMs }),
        { expirationTtl: ttlSeconds },
      );
    } catch {
    }
    return tokenPayload.token;
  }

  const pat = env.GITHUB_TOKEN?.trim();
  return pat || null;
}

async function githubRequest<T>(
  env: Env,
  path: string,
  options: {
    readonly method?: "GET" | "POST" | "PATCH";
    readonly body?: unknown;
    readonly requireAuth?: boolean;
    readonly signal?: AbortSignal;
  } = {},
): Promise<T> {
  const token = await resolveGithubToken(env, Date.now(), options.signal);
  if (options.requireAuth && !token) {
    throw new GithubApiError(503, "GitHub authentication is not configured");
  }
  const headers: Record<string, string> = {
    Accept: "application/vnd.github+json",
    "User-Agent": "xtwork-feedback-worker",
    "X-GitHub-Api-Version": "2022-11-28",
  };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  if (options.body !== undefined) {
    headers["Content-Type"] = "application/json";
  }

  const response = await fetch(`${GITHUB_API_BASE}${path}`, {
    method: options.method ?? "GET",
    headers,
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
  });

  if (!response.ok) {
    let detail = `GitHub API error (${response.status})`;
    try {
      const errorJson = (await response.json()) as { message?: string };
      if (typeof errorJson.message === "string" && errorJson.message.trim()) {
        detail = errorJson.message.trim();
      }
    } catch {
    }
    throw new GithubApiError(response.status, detail);
  }

  return (await response.json()) as T;
}

function serializeCommentJson(value: unknown): string {
  return JSON.stringify(value).replace(/-->/g, "--\\u003e").replace(/</g, "\\u003c");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isValidHttpUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    return parsed.protocol === "https:" || parsed.protocol === "http:";
  } catch {
    return false;
  }
}

export function formatIssueBody(body: string, metadata: FeedbackIssueMetadata): string {
  const sections: string[] = [body.trim()];
  if (metadata.images.length > 0) {
    const imageLines = metadata.images.map(
      (imageUrl, index) => `![screenshot-${index + 1}](${imageUrl})`,
    );
    sections.push(
      `<!-- xtwork-attachments:start -->\n${imageLines.join("\n")}\n<!-- xtwork-attachments:end -->`,
    );
  }
  if (metadata.diagnosticId) {
    sections.push(`> 诊断包编号: ${metadata.diagnosticId} (仅开发者私有可见)`);
  }
  sections.push(`<!-- xtwork-feedback:${serializeCommentJson(metadata)} -->`);
  return sections.filter((section) => section.length > 0).join("\n\n");
}

function parseIssueMetadata(rawJson: string): FeedbackIssueMetadata | null {
  try {
    const parsed: unknown = JSON.parse(rawJson);
    if (!isRecord(parsed) || parsed.v !== 1) return null;
    const authorName =
      typeof parsed.authorName === "string" && parsed.authorName.trim()
        ? parsed.authorName.trim()
        : "";
    if (!authorName) return null;
    const images: string[] = [];
    if (Array.isArray(parsed.images)) {
      for (const entry of parsed.images) {
        if (typeof entry === "string" && entry.trim()) {
          images.push(entry.trim());
        }
      }
    }
    const installIdHash =
      typeof parsed.installIdHash === "string" && parsed.installIdHash.trim()
        ? parsed.installIdHash.trim()
        : undefined;
    const diagnosticId =
      typeof parsed.diagnosticId === "string" && DIAGNOSTIC_ID_PATTERN.test(parsed.diagnosticId)
        ? parsed.diagnosticId
        : undefined;
    const appVersion =
      typeof parsed.appVersion === "string" && parsed.appVersion.trim()
        ? parsed.appVersion.trim()
        : undefined;
    const platform =
      typeof parsed.platform === "string" && parsed.platform.trim()
        ? parsed.platform.trim()
        : undefined;

    return {
      v: 1,
      authorName,
      isCompanyMember: parsed.isCompanyMember === true,
      images,
      ...(installIdHash ? { installIdHash } : {}),
      ...(diagnosticId ? { diagnosticId } : {}),
      ...(appVersion ? { appVersion } : {}),
      ...(platform ? { platform } : {}),
    };
  } catch {
    return null;
  }
}

export function parseIssueBody(rawBody: string | null | undefined): {
  readonly cleanBody: string;
  readonly metadata: FeedbackIssueMetadata | null;
  readonly images: ReadonlyArray<string>;
} {
  const source = rawBody ?? "";
  const markerMatch = /<!--\s*xtwork-feedback:(\{[\s\S]*?\})\s*-->/.exec(source);
  const metadata = markerMatch?.[1] ? parseIssueMetadata(markerMatch[1]) : null;

  const stripped = source
    .replace(/<!--\s*xtwork-feedback:\{[\s\S]*?\}\s*-->/g, "")
    .replace(/<!--\s*xtwork-attachments:start\s*-->[\s\S]*?<!--\s*xtwork-attachments:end\s*-->/g, "")
    .replace(/^\s*>\s*诊断包编号:\s*[a-zA-Z0-9_-]+\s*\(仅开发者私有可见\)\s*$/gm, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  if (metadata && metadata.images.length > 0) {
    return {
      cleanBody: stripped,
      metadata,
      images: metadata.images,
    };
  }

  const extractedImages: string[] = [];
  const seen = new Set<string>();
  const markdownImageRegex = /!\[[^\]]*\]\((https?:\/\/[^\s)]+)\)/g;
  let imageMatch = markdownImageRegex.exec(stripped);
  while (imageMatch) {
    const candidate = imageMatch[1]?.trim();
    if (candidate && !seen.has(candidate)) {
      seen.add(candidate);
      extractedImages.push(candidate);
    }
    imageMatch = markdownImageRegex.exec(stripped);
  }

  return {
    cleanBody: stripped,
    metadata,
    images: extractedImages,
  };
}

export function formatReplyComment(body: string, metadata: FeedbackReplyMetadata): string {
  return `**${metadata.authorName}**:\n\n${body.trim()}\n\n<!-- xtwork-reply:${serializeCommentJson(metadata)} -->`;
}

export function parseReplyComment(rawBody: string | null | undefined): {
  readonly metadata: FeedbackReplyMetadata;
  readonly cleanBody: string;
} | null {
  const source = rawBody ?? "";
  const markerMatch = /<!--\s*xtwork-reply:(\{[\s\S]*?\})\s*-->/.exec(source);
  if (!markerMatch?.[1]) return null;
  try {
    const parsed: unknown = JSON.parse(markerMatch[1]);
    if (!isRecord(parsed) || parsed.v !== 1) return null;
    const authorName =
      typeof parsed.authorName === "string" && parsed.authorName.trim()
        ? parsed.authorName.trim()
        : "";
    if (!authorName) return null;
    const installIdHash =
      typeof parsed.installIdHash === "string" && parsed.installIdHash.trim()
        ? parsed.installIdHash.trim()
        : undefined;
    const metadata: FeedbackReplyMetadata = {
      v: 1,
      authorName,
      isCompanyMember: parsed.isCompanyMember === true,
      ...(installIdHash ? { installIdHash } : {}),
    };
    const withoutMarker = source
      .replace(/<!--\s*xtwork-reply:\{[\s\S]*?\}\s*-->/g, "")
      .trim();
    const prefix = `**${authorName}**:`;
    const cleanBody = withoutMarker.startsWith(prefix)
      ? withoutMarker.slice(prefix.length).trim()
      : withoutMarker;
    return { metadata, cleanBody };
  } catch {
    return null;
  }
}

function bytesToHex(bytes: Uint8Array): string {
  let output = "";
  for (let index = 0; index < bytes.length; index += 1) {
    output += (bytes[index] ?? 0).toString(16).padStart(2, "0");
  }
  return output;
}

function constantTimeEqualAscii(left: string, right: string): boolean {
  if (left.length !== right.length) return false;
  let diff = 0;
  for (let index = 0; index < left.length; index += 1) {
    diff |= left.charCodeAt(index) ^ right.charCodeAt(index);
  }
  return diff === 0;
}

export async function computeSignoffSignature(
  signoff: FeedbackSignoff,
  secret: string,
): Promise<string> {
  const payload = JSON.stringify([
    "xtwork-signoff-v1",
    signoff.ticketNumber,
    signoff.version,
    signoff.signedBy,
    signoff.signedAt,
  ]);
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const digest = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(payload));
  return bytesToHex(new Uint8Array(digest)).slice(0, 24);
}

export function formatSignoffComment(signoff: FeedbackSignoff, sig: string): string {
  const payload = { ...signoff, sig };
  return `反馈人 **${signoff.signedBy}** 已验收确认 #${signoff.ticketNumber}（版本 ${signoff.version}）\n\n<!-- xtwork-signoff:${serializeCommentJson(payload)} -->`;
}

export async function parseSignoffComment(
  rawBody: string | null | undefined,
  options: {
    readonly expectedTicketNumber?: number;
    readonly signoffSecret?: string;
  } = {},
): Promise<FeedbackSignoff | null> {
  const source = rawBody ?? "";
  if (XTWORK_REPLY_MARKER_PATTERN.test(source)) return null;
  const markerMatch = /<!--\s*xtwork-signoff:(\{[\s\S]*?\})\s*-->/.exec(source);
  if (!markerMatch?.[1]) return null;
  try {
    const parsed: unknown = JSON.parse(markerMatch[1]);
    const signoff = parseSignoffObject(parsed);
    if (!signoff) return null;
    if (
      options.expectedTicketNumber !== undefined &&
      signoff.ticketNumber !== options.expectedTicketNumber
    ) {
      return null;
    }
    const secret = options.signoffSecret?.trim();
    if (!secret) return null;
    if (!isRecord(parsed) || typeof parsed.sig !== "string") return null;
    const providedSig = parsed.sig.trim().toLowerCase();
    if (!SIGNOFF_SIG_PATTERN.test(providedSig)) return null;
    const expectedSig = await computeSignoffSignature(signoff, secret);
    if (!constantTimeEqualAscii(providedSig, expectedSig)) return null;
    return signoff;
  } catch {
    return null;
  }
}

export function parseSignoffObject(raw: unknown): FeedbackSignoff | null {
  if (!isRecord(raw)) return null;
  if (
    typeof raw.signedBy !== "string" ||
    !raw.signedBy.trim() ||
    typeof raw.signedAt !== "string" ||
    !raw.signedAt.trim() ||
    typeof raw.version !== "string" ||
    !raw.version.trim() ||
    typeof raw.ticketNumber !== "number" ||
    !Number.isInteger(raw.ticketNumber) ||
    raw.ticketNumber <= 0
  ) {
    return null;
  }
  return {
    signedBy: raw.signedBy.trim(),
    signedAt: raw.signedAt.trim(),
    version: raw.version.trim(),
    ticketNumber: raw.ticketNumber,
  };
}

function getLabelNames(issue: GithubIssue): Set<string> {
  const names = new Set<string>();
  for (const label of issue.labels ?? []) {
    const rawName = typeof label === "string" ? label : label.name;
    if (typeof rawName === "string" && rawName.trim()) {
      names.add(rawName.trim().toLowerCase());
    }
  }
  return names;
}

function getOriginalLabelNames(issue: GithubIssue): string[] {
  const names: string[] = [];
  for (const label of issue.labels ?? []) {
    const rawName = typeof label === "string" ? label : label.name;
    if (typeof rawName === "string" && rawName.trim()) {
      names.push(rawName.trim());
    }
  }
  return names;
}

export function shouldIncludeGithubIssue(issue: GithubIssue, env: Env): boolean {
  if (issue.pull_request !== undefined) return false;
  const labels = getLabelNames(issue);
  const mode = env.REQUIRE_PUBLIC_LABEL?.trim().toLowerCase();
  if (mode === "false") return true;
  if (mode === "true") return labels.has("public-feedback");
  if (labels.has("public-feedback")) return true;
  for (const label of labels) {
    if (label.startsWith("kind:")) return true;
  }
  return false;
}

export function mapIssueCategory(issue: GithubIssue): FeedbackCategory {
  const labels = getLabelNames(issue);
  if (labels.has("kind:bug")) return "bug";
  if (labels.has("kind:feature")) return "feature";
  if (labels.has("kind:improvement")) return "improvement";
  return "improvement";
}

export function mapIssueStatus(issue: GithubIssue): FeedbackStatus {
  const labels = getLabelNames(issue);
  if (labels.has("status:declined")) return "declined";
  if (labels.has("status:resolved")) return "resolved";
  if (issue.state === "closed" && issue.state_reason === "not_planned") return "declined";
  if (issue.state === "closed" && issue.state_reason === "completed") return "resolved";
  const hasAssignee = Boolean(issue.assignee) || (issue.assignees?.length ?? 0) > 0;
  if (labels.has("status:accepted") || (issue.state === "open" && hasAssignee)) {
    return "accepted";
  }
  return "proposed";
}

export function parseMaintainerLogins(env: Env): Set<string> {
  const logins = new Set<string>();
  const raw = env.MAINTAINER_LOGINS ?? "";
  for (const entry of raw.split(",")) {
    const trimmed = entry.trim().toLowerCase();
    if (trimmed) logins.add(trimmed);
  }
  return logins;
}

function isMaintainerGithubComment(comment: GithubComment, maintainerLogins: Set<string>): boolean {
  const login = comment.user?.login?.trim().toLowerCase();
  if (login && maintainerLogins.has(login)) return true;
  const association = comment.author_association?.trim().toUpperCase();
  return association ? MAINTAINER_ASSOCIATIONS.has(association) : false;
}

function extractVersionFromComment(body: string): string | undefined {
  const match =
    /^(v?\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)\s*(?:已补充|已修复|已发布|已解决|已上线|resolved|fixed)?\s*[:：]/im.exec(
      body.trim(),
    );
  return match?.[1]?.trim() || undefined;
}

function extractVersionFromIssue(
  issue: GithubIssue,
  maintainerCommentBodies: ReadonlyArray<string>,
  changelogVersion?: string,
): string | undefined {
  for (const label of getOriginalLabelNames(issue)) {
    const labelMatch = /^release:(v?\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)$/i.exec(label);
    if (labelMatch?.[1]) return labelMatch[1].trim();
  }
  const milestoneTitle = issue.milestone?.title?.trim();
  if (milestoneTitle) {
    const milestoneMatch = /\b(v?\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)\b/i.exec(milestoneTitle);
    if (milestoneMatch?.[1]) return milestoneMatch[1].trim();
  }
  for (let index = maintainerCommentBodies.length - 1; index >= 0; index -= 1) {
    const body = maintainerCommentBodies[index];
    if (!body) continue;
    const fromComment = extractVersionFromComment(body);
    if (fromComment) return fromComment;
  }
  return changelogVersion;
}

function pickLatestSignoff(
  first: FeedbackSignoff | undefined,
  second: FeedbackSignoff | undefined,
): FeedbackSignoff | undefined {
  if (!first) return second;
  if (!second) return first;
  const firstMs = Date.parse(first.signedAt);
  const secondMs = Date.parse(second.signedAt);
  if (Number.isFinite(firstMs) && Number.isFinite(secondMs)) {
    return secondMs >= firstMs ? second : first;
  }
  return second;
}

export async function mapGithubIssueToRecord(options: {
  readonly issue: GithubIssue;
  readonly comments?: ReadonlyArray<GithubComment>;
  readonly maintainerLogins: Set<string>;
  readonly kvSignoff?: FeedbackSignoff;
  readonly includeReplies: boolean;
  readonly changelogVersion?: string;
  readonly signoffSecret?: string;
}): Promise<InternalFeedbackRecord> {
  const { issue, maintainerLogins, kvSignoff, includeReplies, changelogVersion, signoffSecret } =
    options;
  const parsedBody = parseIssueBody(issue.body);
  const category = mapIssueCategory(issue);
  const status = mapIssueStatus(issue);

  const sortedComments = (options.comments ?? [])
    .slice()
    .sort((left, right) => Date.parse(left.created_at) - Date.parse(right.created_at));

  const replies: FeedbackReply[] = [];
  const maintainerBodies: string[] = [];
  let maintainerNote: string | undefined;
  let maintainerName: string | undefined;
  let commentSignoff: FeedbackSignoff | undefined;

  for (const comment of sortedComments) {
    const rawCommentBody = comment.body ?? "";
    const parsedReply = parseReplyComment(rawCommentBody);
    if (parsedReply) {
      replies.push({
        id: String(comment.id),
        body: parsedReply.cleanBody,
        authorName: parsedReply.metadata.authorName,
        isMaintainer: false,
        createdAt: comment.created_at,
      });
      continue;
    }

    const parsedSignoff = await parseSignoffComment(rawCommentBody, {
      expectedTicketNumber: issue.number,
      signoffSecret,
    });
    if (parsedSignoff) {
      commentSignoff = pickLatestSignoff(commentSignoff, parsedSignoff);
      continue;
    }

    const isMaintainer = isMaintainerGithubComment(comment, maintainerLogins);
    const authorName = comment.user?.login?.trim() || "匿名用户";
    const trimmedBody = rawCommentBody.trim();
    replies.push({
      id: String(comment.id),
      body: trimmedBody,
      authorName,
      isMaintainer,
      createdAt: comment.created_at,
    });
    if (isMaintainer && trimmedBody) {
      maintainerNote = trimmedBody;
      maintainerName = authorName;
      maintainerBodies.push(trimmedBody);
    }
  }

  const resolvedVersion = extractVersionFromIssue(issue, maintainerBodies, changelogVersion);
  const resolvedAt =
    status === "resolved" ? (issue.closed_at ?? issue.updated_at) : undefined;
  const validKvSignoff =
    kvSignoff && kvSignoff.ticketNumber === issue.number ? kvSignoff : undefined;
  const signoff = pickLatestSignoff(commentSignoff, validKvSignoff);
  const displayName =
    parsedBody.metadata?.authorName || issue.user?.login?.trim() || "匿名用户";
  const replyCount =
    options.comments !== undefined
      ? sortedComments.length === 0 && issue.comments > 0
        ? issue.comments
        : replies.length
      : issue.comments;

  const item: FeedbackItem = {
    number: issue.number,
    title: issue.title.trim(),
    body: parsedBody.cleanBody,
    category,
    status,
    createdAt: issue.created_at,
    updatedAt: issue.updated_at,
    author: {
      displayName,
      avatarColor: deriveAvatarColor(displayName),
      isCompanyMember: parsedBody.metadata?.isCompanyMember ?? false,
    },
    ...(maintainerNote ? { maintainerNote } : {}),
    ...(maintainerName ? { maintainerName } : {}),
    ...(resolvedVersion ? { resolvedVersion } : {}),
    ...(resolvedAt ? { resolvedAt } : {}),
    ...(signoff ? { signoff } : {}),
    images: parsedBody.images,
    replyCount,
    ...(includeReplies ? { replies } : {}),
    ...(parsedBody.metadata?.diagnosticId ? { diagnosticId: parsedBody.metadata.diagnosticId } : {}),
    ...(issue.html_url && isValidHttpUrl(issue.html_url) ? { htmlUrl: issue.html_url } : {}),
    isMine: false,
  };

  return {
    item,
    ...(parsedBody.metadata?.installIdHash
      ? { ownerInstallIdHash: parsedBody.metadata.installIdHash }
      : {}),
  };
}

export function computeBoardCounts(
  items: ReadonlyArray<FeedbackItem>,
): Record<FeedbackStatus, number> {
  const counts: Record<FeedbackStatus, number> = {
    proposed: 0,
    accepted: 0,
    resolved: 0,
    declined: 0,
  };
  for (const item of items) {
    counts[item.status] += 1;
  }
  return counts;
}

function isWithinDays(isoValue: string | undefined, nowMs: number, days: number): boolean {
  if (!isoValue) return false;
  const parsed = Date.parse(isoValue);
  if (!Number.isFinite(parsed)) return false;
  return parsed >= nowMs - days * DAY_MS;
}

function buildContributorBucket(
  items: ReadonlyArray<FeedbackItem>,
  range: ContributorRange,
  nowMs: number,
): ContributorBucket {
  const days = range === "week" ? 7 : range === "month" ? 30 : null;
  let resolvedTotal = 0;
  const statsByKey = new Map<
    string,
    {
      key: string;
      name: string;
      avatarColor: string;
      resolvedCount: number;
      totalCount: number;
    }
  >();

  for (const item of items) {
    if (
      days !== null &&
      !isWithinDays(item.createdAt, nowMs, days) &&
      !isWithinDays(item.resolvedAt, nowMs, days)
    ) {
      continue;
    }
    const isResolved = item.status === "resolved";
    if (isResolved) {
      resolvedTotal += 1;
    }
    const trimmedName = item.author.displayName.trim();
    const key = normalizeContributorKey(trimmedName);
    if (!key) continue;
    const existing = statsByKey.get(key);
    if (existing) {
      existing.totalCount += 1;
      if (isResolved) {
        existing.resolvedCount += 1;
      }
    } else {
      statsByKey.set(key, {
        key,
        name: trimmedName,
        avatarColor: item.author.avatarColor || deriveAvatarColor(trimmedName),
        resolvedCount: isResolved ? 1 : 0,
        totalCount: 1,
      });
    }
  }

  const sortedLeaders = Array.from(statsByKey.values()).sort(
    (left, right) =>
      right.resolvedCount - left.resolvedCount ||
      right.totalCount - left.totalCount ||
      left.name.localeCompare(right.name) ||
      (left.key < right.key ? -1 : left.key > right.key ? 1 : 0),
  );

  return {
    resolvedTotal,
    contributorTotal: statsByKey.size,
    leaders: sortedLeaders.slice(0, MAX_CONTRIBUTOR_LEADERS),
  };
}

export function computeContributorBuckets(
  items: ReadonlyArray<FeedbackItem>,
  nowMs: number = Date.now(),
): Record<ContributorRange, ContributorBucket> {
  return {
    week: buildContributorBucket(items, "week", nowMs),
    month: buildContributorBucket(items, "month", nowMs),
    all: buildContributorBucket(items, "all", nowMs),
  };
}

export function parseGithubReleasesToChangelog(
  releases: ReadonlyArray<GithubRelease>,
): ReadonlyArray<ChangelogEntry> {
  const entries: ChangelogEntry[] = [];
  for (const release of releases) {
    if (release.draft) continue;
    const version = (release.tag_name ?? release.name ?? "").trim();
    const publishedAt = (release.published_at ?? release.created_at ?? "").trim();
    const title = (release.name?.trim() || version).trim();
    if (!version || !publishedAt || !title) continue;

    const body = release.body ?? "";
    const highlights: string[] = [];
    for (const rawLine of body.split(/\r?\n/)) {
      const bulletMatch = /^\s*(?:[-*•]|\d+\.)\s+(.+)$/.exec(rawLine);
      const text = bulletMatch?.[1]?.trim();
      if (text) {
        highlights.push(text);
        if (highlights.length >= 20) break;
      }
    }

    const resolvedNumbers: number[] = [];
    const seenNumbers = new Set<number>();
    const combinedText = `${title}\n${body}`;
    const numberRegex = /#(\d+)\b/g;
    let numberMatch = numberRegex.exec(combinedText);
    while (numberMatch) {
      const parsedNumber = Number.parseInt(numberMatch[1] ?? "", 10);
      if (Number.isInteger(parsedNumber) && parsedNumber > 0 && !seenNumbers.has(parsedNumber)) {
        seenNumbers.add(parsedNumber);
        resolvedNumbers.push(parsedNumber);
      }
      numberMatch = numberRegex.exec(combinedText);
    }

    entries.push({
      version,
      publishedAt,
      title,
      highlights,
      resolvedNumbers,
      ...(release.html_url && isValidHttpUrl(release.html_url)
        ? { htmlUrl: release.html_url }
        : {}),
    });
  }
  return entries;
}

function extractIssueNumberFromUrl(issueUrl: string | undefined): number | null {
  if (!issueUrl) return null;
  const match = /\/issues\/(\d+)$/.exec(issueUrl);
  if (!match?.[1]) return null;
  const parsed = Number.parseInt(match[1], 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
}

export async function readKvSignoff(
  kv: KVNamespace,
  ticketNumber: number,
): Promise<FeedbackSignoff | undefined> {
  let raw: string | null = null;
  try {
    raw = await kv.get(`signoff:${ticketNumber}`);
  } catch {
    return undefined;
  }
  if (!raw) return undefined;
  try {
    return parseSignoffObject(JSON.parse(raw)) ?? undefined;
  } catch {
    return undefined;
  }
}

export async function writeKvSignoff(
  kv: KVNamespace,
  signoff: FeedbackSignoff,
): Promise<void> {
  await kv.put(`signoff:${signoff.ticketNumber}`, JSON.stringify(signoff));
}

export async function syncBoardFromGithub(
  env: Env,
  nowMs: number = Date.now(),
): Promise<CachedBoardPayload> {
  const { owner, repo, repository, endpointUrl } = resolveRepositoryConfig(env);
  const maintainerLogins = parseMaintainerLogins(env);

  const [issues, repoComments, releases] = await Promise.all([
    githubRequest<ReadonlyArray<GithubIssue>>(
      env,
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues?state=all&per_page=100&sort=updated&direction=desc`,
    ),
    githubRequest<ReadonlyArray<GithubComment>>(
      env,
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/comments?per_page=100&sort=created&direction=asc`,
    ).catch(() => [] as ReadonlyArray<GithubComment>),
    githubRequest<ReadonlyArray<GithubRelease>>(
      env,
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/releases?per_page=15`,
    ).catch(() => [] as ReadonlyArray<GithubRelease>),
  ]);

  const commentsByIssue = new Map<number, GithubComment[]>();
  for (const comment of repoComments) {
    const issueNumber = extractIssueNumberFromUrl(comment.issue_url);
    if (issueNumber === null) continue;
    const list = commentsByIssue.get(issueNumber);
    if (list) {
      list.push(comment);
    } else {
      commentsByIssue.set(issueNumber, [comment]);
    }
  }

  const changelog = parseGithubReleasesToChangelog(releases);
  const changelogVersionByIssue = new Map<number, string>();
  for (const entry of changelog) {
    for (const ticketNumber of entry.resolvedNumbers) {
      if (!changelogVersionByIssue.has(ticketNumber)) {
        changelogVersionByIssue.set(ticketNumber, entry.version);
      }
    }
  }

  const includedIssues = issues.filter((issue) => shouldIncludeGithubIssue(issue, env));
  const signoffSecret = env.INSTALL_ID_SALT;
  const records = await Promise.all(
    includedIssues.map(async (issue) => {
      const kvSignoff = await readKvSignoff(env.FEEDBACK_KV, issue.number);
      return mapGithubIssueToRecord({
        issue,
        comments: commentsByIssue.get(issue.number),
        maintainerLogins,
        kvSignoff,
        includeReplies: false,
        changelogVersion: changelogVersionByIssue.get(issue.number),
        signoffSecret,
      });
    }),
  );

  const items = records.map((record) => record.item);
  return {
    endpointUrl,
    repository,
    records,
    counts: computeBoardCounts(items),
    contributors: computeContributorBuckets(items, nowMs),
    changelog,
    syncedAt: new Date(nowMs).toISOString(),
  };
}

export async function fetchIssueDetailFromGithub(
  env: Env,
  issueNumber: number,
  options: {
    readonly signal?: AbortSignal;
    readonly kvSignoff?: FeedbackSignoff | null;
  } = {},
): Promise<InternalFeedbackRecord | null> {
  const { owner, repo } = resolveRepositoryConfig(env);
  const maintainerLogins = parseMaintainerLogins(env);

  let issue: GithubIssue;
  try {
    issue = await githubRequest<GithubIssue>(
      env,
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/${issueNumber}`,
      options.signal ? { signal: options.signal } : {},
    );
  } catch (error) {
    if (error instanceof GithubApiError && error.status === 404) {
      return null;
    }
    throw error;
  }

  if (!shouldIncludeGithubIssue(issue, env)) {
    return null;
  }

  const [comments, kvSignoff] = await Promise.all([
    githubRequest<ReadonlyArray<GithubComment>>(
      env,
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/${issueNumber}/comments?per_page=100`,
      options.signal ? { signal: options.signal } : {},
    ),
    options.kvSignoff !== undefined
      ? Promise.resolve(options.kvSignoff ?? undefined)
      : readKvSignoff(env.FEEDBACK_KV, issueNumber),
  ]);

  return mapGithubIssueToRecord({
    issue,
    comments,
    maintainerLogins,
    kvSignoff,
    includeReplies: true,
    signoffSecret: env.INSTALL_ID_SALT,
  });
}

export async function createFeedbackIssueOnGithub(
  env: Env,
  input: {
    readonly title: string;
    readonly body: string;
    readonly category: FeedbackCategory;
    readonly metadata: FeedbackIssueMetadata;
  },
): Promise<InternalFeedbackRecord> {
  const { owner, repo } = resolveRepositoryConfig(env);
  const formattedBody = formatIssueBody(input.body, input.metadata);
  const issue = await githubRequest<GithubIssue>(
    env,
    `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues`,
    {
      method: "POST",
      requireAuth: true,
      body: {
        title: input.title,
        body: formattedBody,
        labels: ["public-feedback", `kind:${input.category}`, "status:proposed"],
      },
    },
  );
  return mapGithubIssueToRecord({
    issue,
    comments: [],
    maintainerLogins: parseMaintainerLogins(env),
    includeReplies: true,
    signoffSecret: env.INSTALL_ID_SALT,
  });
}

export async function createIssueCommentOnGithub(
  env: Env,
  issueNumber: number,
  body: string,
  options: { readonly signal?: AbortSignal } = {},
): Promise<GithubComment> {
  const { owner, repo } = resolveRepositoryConfig(env);
  return githubRequest<GithubComment>(
    env,
    `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/${issueNumber}/comments`,
    {
      method: "POST",
      requireAuth: true,
      body: { body },
      ...(options.signal ? { signal: options.signal } : {}),
    },
  );
}
