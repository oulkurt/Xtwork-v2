// @effect-diagnostics nodeBuiltinImport:off globalDate:off cryptoRandomUUID:off
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import {
  DEFAULT_ARTIFACT_COLLAB_MODE,
  DEFAULT_TEAM_HOST_PORT,
  DEFAULT_TEAM_POLICY,
  DEFAULT_TEAM_RELAY_URL,
  isArtifactCollabMode,
  isLegacyRelayCode,
  isValidAvatarHash,
  matchesTeamMention,
  matchPolicyTopic,
  normalizeRelayServerUrl,
  sanitizeTeamPolicyInput,
  TEAM_INVITE_DEFAULT_TTL_MS,
  TEAM_ORGANIZER_ID,
  TEAM_TOKEN_PREFIX,
  type TeamAttachment,
  type TeamAuditEntry,
  type TeamDraft,
  type TeamMessageQuery,
  type TeamMessagesResponse,
  type TeamMembersView,
  type TeamAuthor,
  type TeamChannel,
  type TeamChannelKind,
  type TeamInviteRecord,
  type TeamMember,
  type TeamMemberRole,
  type TeamMemberStatus,
  type TeamArtifactSummary,
  type TeamMessage,
  type TeamPolicy,
  type TeamSubmitResult,
  type ArtifactCollabMode,
} from "../../../../packages/shared/src/xtworkTeam.ts";
import {
  isOpenArtifactType,
  type ArtifactSourceMode,
  type ArtifactValidationStatus,
} from "../../../../packages/shared/src/xtworkArtifacts.ts";

const TEAM_FILE_PREFIX = "/api/team/files/";

function isTeamFileName(name: string): boolean {
  return /^[a-zA-Z0-9._-]+$/u.test(name) && !name.includes("..") && name !== ".";
}

export interface TeamHostConfig {
  readonly enabled: boolean;
  readonly port: number;
  readonly hostName: string;
  readonly teamName: string;
  readonly emailLocalOnly: string | null;
  readonly avatarHash: string | null;
  readonly relayEnabled: boolean;
  readonly relayUrl: string;
  readonly relayCode: string | null;
  readonly relayToken: string | null;
  readonly hostSecret: string;
}

export interface UpdateTeamHostConfigInput {
  readonly enabled?: boolean | undefined;
  readonly port?: number | undefined;
  readonly hostName?: string | undefined;
  readonly teamName?: string | undefined;
  readonly emailLocalOnly?: string | null | undefined;
  readonly avatarHash?: string | null | undefined;
  readonly relayEnabled?: boolean | undefined;
  readonly relayUrl?: string | undefined;
  readonly relayCode?: string | null | undefined;
  readonly relayToken?: string | null | undefined;
}

export interface TeamMembershipRecord {
  readonly activeUrl: string | null;
  readonly candidateUrls: ReadonlyArray<string>;
  readonly token: string;
  readonly memberId: string;
  readonly name: string;
  readonly emailLocalOnly: string | null;
  readonly avatar: string | null;
  readonly teamName: string;
  readonly joinedAt: string;
  readonly revokedAt: string | null;
}

export interface AppendTeamMessageInput {
  readonly id?: string | undefined;
  readonly channelId: string;
  readonly role: "user" | "assistant";
  readonly author: TeamAuthor;
  readonly text: string;
  readonly attachments?: ReadonlyArray<TeamAttachment> | undefined;
  readonly artifacts?: ReadonlyArray<TeamArtifactSummary> | undefined;
  readonly replyToId?: string | null | undefined;
  readonly quote?: string | null | undefined;
  readonly sentAtTimeZone?: string | null | undefined;
  readonly createdAt?: string | undefined;
}

export interface EvaluateTeamAiPolicyInput {
  readonly policy: TeamPolicy;
  readonly authorMemberId: string;
  readonly channelId: string;
  readonly text: string;
  readonly askTeamAi?: boolean | undefined;
  readonly memberHourlyCount: number;
  readonly channelHourlyCount: number;
}

export interface EvaluateTeamAiPolicyResult {
  readonly answer: boolean;
  readonly reason: TeamSubmitResult["reason"];
}

export type RedeemInviteResult =
  | { readonly ok: true; readonly member: TeamMember; readonly token: string }
  | { readonly ok: false; readonly error: "invalid" | "expired" | "used" };

type HostConfigRow = {
  enabled: number;
  port: number;
  host_name: string;
  team_name: string;
  email_local_only: string | null;
  avatar_hash: string | null;
  relay_enabled: number;
  relay_url: string;
  relay_code: string | null;
  relay_token: string | null;
  host_secret: string;
};

type MemberRow = {
  id: string;
  name: string;
  avatar: string | null;
  role: string;
  status: string;
  token_hash: string;
  invited_at: string;
  joined_at: string | null;
  revoked_at: string | null;
  last_seen_at: string | null;
};

type InviteRow = {
  code_hash: string;
  id: string;
  name: string | null;
  created_at: string;
  expires_at: string;
  used_by: string | null;
  used_at: string | null;
};

type ChannelRow = {
  id: string;
  name: string;
  kind: string;
  linked_thread_id: string | null;
  created_at: string;
  archived_at: string | null;
  artifact_collab_mode?: string | null;
  message_count: number;
  last_message_seq: number;
  last_message_at: string | null;
};

type MessageRow = {
  seq: number;
  id: string;
  channel_id: string;
  role: string;
  author_id: string;
  author_name: string;
  author_avatar: string | null;
  text: string;
  attachments_json: string;
  artifacts_json: string | null;
  reply_to_id: string | null;
  quote: string | null;
  sent_at_time_zone: string | null;
  created_at: string;
};

type MembershipRow = {
  active_url: string | null;
  candidate_urls_json: string;
  token: string;
  member_id: string;
  name: string;
  email_local_only: string | null;
  avatar: string | null;
  team_name: string;
  joined_at: string;
  revoked_at: string | null;
};

export function isValidTeamPort(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0 && value <= 65535;
}

function relayCodeForSecret(secret: string): string {
  return "r2_" + sha256Hex("xtwork-relay-v2:" + secret).slice(0, 32);
}

export function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

export function hashEmailForGravatar(email: string | null | undefined): string | null {
  if (typeof email !== "string") return null;
  const normalized = email.trim().toLowerCase();
  if (normalized.length === 0) return null;
  return sha256Hex(normalized);
}

export function timingSafeHexEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

export function generateInviteCode(): string {
  return randomBytes(9).toString("base64url");
}

export function generateMemberToken(): string {
  return `${TEAM_TOKEN_PREFIX}${randomBytes(24).toString("hex")}`;
}

export function evaluateTeamAiPolicy(input: EvaluateTeamAiPolicyInput): EvaluateTeamAiPolicyResult {
  const isOrganizer = input.authorMemberId === TEAM_ORGANIZER_ID;
  const explicitAsk = input.askTeamAi === true;
  const hasMention = matchesTeamMention(input.text);
  const matchedTopic = matchPolicyTopic(input.text, input.policy.topics);

  if (isOrganizer && (explicitAsk || hasMention)) {
    return { answer: true, reason: explicitAsk ? "asked" : "mention" };
  }

  if (input.policy.mode === "silent") {
    return { answer: false, reason: "silent" };
  }

  let baseReason: "asked" | "mention" | "topic" | null = null;
  if (explicitAsk) {
    baseReason = "asked";
  } else if (hasMention) {
    baseReason = "mention";
  } else if (input.policy.mode === "topics" && matchedTopic !== null) {
    baseReason = "topic";
  }

  if (baseReason === null) {
    return { answer: false, reason: "not_addressed" };
  }

  if (
    !isOrganizer &&
    input.policy.ratePerMemberPerHour !== null &&
    input.memberHourlyCount >= input.policy.ratePerMemberPerHour
  ) {
    return { answer: false, reason: "rate_member" };
  }

  if (
    !isOrganizer &&
    input.policy.ratePerChannelPerHour !== null &&
    input.channelHourlyCount >= input.policy.ratePerChannelPerHour
  ) {
    return { answer: false, reason: "rate_channel" };
  }

  return { answer: true, reason: baseReason };
}

function escapeLikePattern(raw: string): string {
  return raw.replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_");
}

function parseAttachmentsJson(raw: string): ReadonlyArray<TeamAttachment> {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    const items: Array<TeamAttachment> = [];
    for (const entry of parsed) {
      if (typeof entry !== "object" || entry === null) continue;
      const rec = entry as Record<string, unknown>;
      if (
        typeof rec.id === "string" &&
        typeof rec.name === "string" &&
        typeof rec.mimeType === "string" &&
        typeof rec.size === "number" &&
        typeof rec.url === "string"
      ) {
        items.push({
          id: rec.id,
          name: rec.name,
          mimeType: rec.mimeType,
          size: rec.size,
          url: rec.url,
        });
      }
    }
    return items;
  } catch {
    return [];
  }
}

function parseStringArrayJson(raw: string): ReadonlyArray<string> {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
  } catch {
    return [];
  }
}

function isArtifactValidationStatusValue(value: unknown): value is ArtifactValidationStatus {
  return (
    value === "pending" ||
    value === "passed" ||
    value === "warning" ||
    value === "failed" ||
    value === "not_applicable"
  );
}

function isArtifactSourceModeValue(value: unknown): value is ArtifactSourceMode {
  return value === "native_tool" || value === "auto_wrapped" || value === "auto_adopted";
}

export function parseArtifactsJson(raw: string | null | undefined): ReadonlyArray<TeamArtifactSummary> {
  if (typeof raw !== "string" || raw.length === 0) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    const items: Array<TeamArtifactSummary> = [];
    for (const entry of parsed) {
      if (typeof entry !== "object" || entry === null || Array.isArray(entry)) continue;
      const rec = entry as Record<string, unknown>;
      if (
        typeof rec.artifactId !== "string" ||
        rec.artifactId.length === 0 ||
        typeof rec.artifactUrl !== "string" ||
        typeof rec.title !== "string" ||
        typeof rec.previewUrl !== "string" ||
        !Array.isArray(rec.exportFormats) ||
        !isOpenArtifactType(rec.artifactType) ||
        !isArtifactValidationStatusValue(rec.validationStatus)
      ) {
        continue;
      }
      const exportFormats = rec.exportFormats.filter(
        (item): item is string => typeof item === "string" && /^[a-z0-9]{1,12}$/u.test(item),
      );
      items.push({
        artifactId: rec.artifactId,
        artifactUrl: rec.artifactUrl,
        artifactType: rec.artifactType,
        title: rec.title,
        previewUrl: rec.previewUrl,
        exportFormats,
        validationStatus: rec.validationStatus,
        ...(isArtifactSourceModeValue(rec.sourceMode) ? { sourceMode: rec.sourceMode } : {}),
      });
    }
    return items;
  } catch {
    return [];
  }
}

function mapMemberRow(row: MemberRow, onlineIds?: ReadonlySet<string>): TeamMember {
  const role: TeamMemberRole = row.role === "organizer" ? "organizer" : "member";
  const status: TeamMemberStatus = row.status === "revoked" ? "revoked" : "active";
  return {
    id: row.id,
    name: row.name,
    avatar: row.avatar,
    role,
    status,
    online: status === "active" && Boolean(onlineIds?.has(row.id)),
    invitedAt: row.invited_at,
    joinedAt: row.joined_at,
    revokedAt: row.revoked_at,
    lastSeenAt: row.last_seen_at,
  };
}

function mapInviteRow(row: InviteRow): TeamInviteRecord {
  return {
    id: row.id,
    name: row.name,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    usedBy: row.used_by,
    usedAt: row.used_at,
  };
}

function mapChannelRow(row: ChannelRow, generatingIds?: ReadonlySet<string>): TeamChannel {
  const kind: TeamChannelKind = row.kind === "thread" ? "thread" : "channel";
  const artifactCollabMode: ArtifactCollabMode = isArtifactCollabMode(row.artifact_collab_mode)
    ? row.artifact_collab_mode
    : DEFAULT_ARTIFACT_COLLAB_MODE;
  return {
    id: row.id,
    name: row.name,
    kind,
    linkedThreadId: row.linked_thread_id,
    messageCount: Number(row.message_count ?? 0),
    lastMessageSeq: Number(row.last_message_seq ?? 0),
    lastMessageAt: row.last_message_at ?? null,
    generating: Boolean(generatingIds?.has(row.id)),
    createdAt: row.created_at,
    archivedAt: row.archived_at,
    artifactCollabMode,
  };
}

function mapMessageRow(row: MessageRow): TeamMessage {
  const artifacts = parseArtifactsJson(row.artifacts_json);
  return {
    seq: Number(row.seq),
    id: row.id,
    channelId: row.channel_id,
    role: row.role === "assistant" ? "assistant" : "user",
    author: {
      memberId: row.author_id,
      name: row.author_name,
      avatar: row.author_avatar,
    },
    text: row.text,
    attachments: parseAttachmentsJson(row.attachments_json),
    ...(artifacts.length > 0 ? { artifacts } : {}),
    replyToId: row.reply_to_id,
    quote: row.quote,
    sentAtTimeZone: row.sent_at_time_zone,
    createdAt: row.created_at,
  };
}

function mapHostConfigRow(row: HostConfigRow): TeamHostConfig {
  return {
    enabled: row.enabled === 1,
    port: Number(row.port) || DEFAULT_TEAM_HOST_PORT,
    hostName: row.host_name,
    teamName: row.team_name,
    emailLocalOnly: row.email_local_only,
    avatarHash: row.avatar_hash,
    relayEnabled: row.relay_enabled === 1,
    relayUrl: row.relay_url || DEFAULT_TEAM_RELAY_URL,
    relayCode: row.relay_code,
    relayToken: row.relay_token,
    hostSecret: row.host_secret,
  };
}

export class TeamStore {
  private readonly db: DatabaseSync;
  readonly dbPath: string;

  constructor(stateDir: string) {
    this.dbPath = join(stateDir, "team.sqlite");
    fs.mkdirSync(dirname(this.dbPath), { recursive: true });
    this.db = new DatabaseSync(this.dbPath);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA busy_timeout = 5000;");
    this.db.exec("PRAGMA foreign_keys = ON;");
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS team_host_config (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        enabled INTEGER NOT NULL DEFAULT 0,
        port INTEGER NOT NULL DEFAULT 23111,
        host_name TEXT NOT NULL DEFAULT 'Organizer',
        team_name TEXT NOT NULL DEFAULT 'My Team',
        email_local_only TEXT,
        avatar_hash TEXT,
        relay_enabled INTEGER NOT NULL DEFAULT 0,
        relay_url TEXT NOT NULL DEFAULT 'https://relay.skykale.cn',
        relay_code TEXT,
        relay_token TEXT
      );

      CREATE TABLE IF NOT EXISTS team_members (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        avatar TEXT,
        role TEXT NOT NULL DEFAULT 'member',
        status TEXT NOT NULL DEFAULT 'active',
        token_hash TEXT NOT NULL,
        invited_at TEXT NOT NULL,
        joined_at TEXT,
        revoked_at TEXT,
        last_seen_at TEXT
      );

      CREATE INDEX IF NOT EXISTS ix_team_members_token_hash ON team_members(token_hash);

      CREATE TABLE IF NOT EXISTS team_invites (
        code_hash TEXT PRIMARY KEY,
        id TEXT NOT NULL UNIQUE,
        name TEXT,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        used_by TEXT,
        used_at TEXT
      );

      CREATE TABLE IF NOT EXISTS team_channels (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        kind TEXT NOT NULL DEFAULT 'channel',
        linked_thread_id TEXT,
        created_at TEXT NOT NULL,
        archived_at TEXT,
        artifact_collab_mode TEXT NOT NULL DEFAULT 'commenter'
      );

      CREATE TABLE IF NOT EXISTS team_messages (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT NOT NULL UNIQUE,
        channel_id TEXT NOT NULL,
        role TEXT NOT NULL,
        author_id TEXT NOT NULL,
        author_name TEXT NOT NULL,
        author_avatar TEXT,
        text TEXT NOT NULL,
        attachments_json TEXT NOT NULL DEFAULT '[]',
        artifacts_json TEXT NOT NULL DEFAULT '[]',
        reply_to_id TEXT,
        quote TEXT,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_team_messages_channel_seq
        ON team_messages(channel_id, seq);

      CREATE TABLE IF NOT EXISTS team_policy (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        data_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS team_audit (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts TEXT NOT NULL,
        actor TEXT NOT NULL,
        action TEXT NOT NULL,
        detail_json TEXT NOT NULL DEFAULT '{}'
      );

      CREATE INDEX IF NOT EXISTS idx_team_audit_action_ts
        ON team_audit(action, ts);

      CREATE TABLE IF NOT EXISTS team_membership (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        active_url TEXT,
        candidate_urls_json TEXT NOT NULL DEFAULT '[]',
        token TEXT NOT NULL,
        member_id TEXT NOT NULL,
        name TEXT NOT NULL,
        email_local_only TEXT,
        avatar TEXT,
        team_name TEXT NOT NULL,
        joined_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS team_cached_members (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        data_json TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS team_cached_policy (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        data_json TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS team_drafts (
        channel_id TEXT PRIMARY KEY,
        text TEXT NOT NULL,
        reply_to_id TEXT,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS team_cached_channels (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        kind TEXT NOT NULL DEFAULT 'channel',
        linked_thread_id TEXT,
        message_count INTEGER NOT NULL DEFAULT 0,
        last_message_seq INTEGER NOT NULL DEFAULT 0,
        last_message_at TEXT,
        created_at TEXT NOT NULL,
        archived_at TEXT,
        artifact_collab_mode TEXT NOT NULL DEFAULT 'commenter'
      );

      CREATE TABLE IF NOT EXISTS team_cached_messages (
        seq INTEGER NOT NULL,
        id TEXT PRIMARY KEY,
        channel_id TEXT NOT NULL,
        role TEXT NOT NULL,
        author_id TEXT NOT NULL,
        author_name TEXT NOT NULL,
        author_avatar TEXT,
        text TEXT NOT NULL,
        attachments_json TEXT NOT NULL DEFAULT '[]',
        artifacts_json TEXT NOT NULL DEFAULT '[]',
        reply_to_id TEXT,
        quote TEXT,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_team_cached_messages_channel_seq
        ON team_cached_messages(channel_id, seq);
    `);

    for (const [table, column, type] of [
      ["team_host_config", "host_secret", "TEXT"],
      ["team_messages", "sent_at_time_zone", "TEXT"],
      ["team_cached_messages", "sent_at_time_zone", "TEXT"],
      ["team_messages", "artifacts_json", "TEXT NOT NULL DEFAULT '[]'"],
      ["team_cached_messages", "artifacts_json", "TEXT NOT NULL DEFAULT '[]'"],
      ["team_membership", "revoked_at", "TEXT"],
      ["team_cached_channels", "synced_seq", "INTEGER NOT NULL DEFAULT 0"],
      ["team_channels", "artifact_collab_mode", "TEXT NOT NULL DEFAULT 'commenter'"],
      ["team_cached_channels", "artifact_collab_mode", "TEXT NOT NULL DEFAULT 'commenter'"],
    ] as const) {
      const columns = this.db.prepare(`PRAGMA table_info(${table})`).all();
      if (!columns.some((row) => row.name === column)) {
        this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
      }
    }

    this.purgeOrphanMessages();
    this.db
      .prepare(
        `INSERT OR IGNORE INTO team_host_config (
          id, enabled, port, host_name, team_name, relay_enabled, relay_url
        ) VALUES (1, 0, ?, 'Organizer', 'My Team', 0, ?)`,
      )
      .run(DEFAULT_TEAM_HOST_PORT, DEFAULT_TEAM_RELAY_URL);
    this.db.prepare("UPDATE team_host_config SET host_secret = ? WHERE host_secret IS NULL OR host_secret = ''")
      .run(randomBytes(32).toString("hex"));
    this.ensureRelayCode();

    this.db
      .prepare(
        `INSERT OR IGNORE INTO team_policy (id, data_json, updated_at) VALUES (1, ?, ?)`,
      )
      .run(JSON.stringify(DEFAULT_TEAM_POLICY), new Date().toISOString());
  }

  close(): void {
    this.db.close();
  }

  getHostConfig(): TeamHostConfig {
    const row = this.db
      .prepare("SELECT * FROM team_host_config WHERE id = 1")
      .get() as HostConfigRow | undefined;
    if (!row) throw new Error("Missing team host configuration");
    return mapHostConfigRow(row);
  }

  updateHostConfig(patch: UpdateTeamHostConfigInput): TeamHostConfig {
    const current = this.getHostConfig();
    const nextEnabled = patch.enabled !== undefined ? patch.enabled : current.enabled;
    if (patch.port !== undefined && !isValidTeamPort(patch.port)) throw new RangeError("Invalid team port");
    const nextPort = patch.port ?? current.port;
    const nextHostName =
      typeof patch.hostName === "string" && patch.hostName.trim().length > 0
        ? patch.hostName.trim().slice(0, 64)
        : current.hostName;
    const nextTeamName =
      typeof patch.teamName === "string" && patch.teamName.trim().length > 0
        ? patch.teamName.trim().slice(0, 64)
        : current.teamName;
    const nextEmail =
      patch.emailLocalOnly !== undefined
        ? patch.emailLocalOnly && patch.emailLocalOnly.trim().length > 0
          ? patch.emailLocalOnly.trim()
          : null
        : current.emailLocalOnly;
    let nextAvatarHash = current.avatarHash;
    if (patch.emailLocalOnly !== undefined) {
      nextAvatarHash = hashEmailForGravatar(nextEmail);
    } else if (patch.avatarHash !== undefined) {
      nextAvatarHash = patch.avatarHash && isValidAvatarHash(patch.avatarHash) ? patch.avatarHash : null;
    }
    const nextRelayEnabled = patch.relayEnabled !== undefined ? patch.relayEnabled : current.relayEnabled;
    const normalizedRelay =
      patch.relayUrl !== undefined ? normalizeRelayServerUrl(patch.relayUrl) : null;
    const nextRelayUrl = normalizedRelay ?? current.relayUrl;
    const nextRelayCode = (patch.relayCode === undefined ? current.relayCode : patch.relayCode)?.trim()
      || relayCodeForSecret(current.hostSecret);
    const nextRelayToken = patch.relayToken !== undefined ? patch.relayToken : current.relayToken;

    this.db
      .prepare(
        `UPDATE team_host_config
         SET enabled = ?, port = ?, host_name = ?, team_name = ?,
             email_local_only = ?, avatar_hash = ?,
             relay_enabled = ?, relay_url = ?, relay_code = ?, relay_token = ?
         WHERE id = 1`,
      )
      .run(
        nextEnabled ? 1 : 0,
        nextPort,
        nextHostName,
        nextTeamName,
        nextEmail,
        nextAvatarHash,
        nextRelayEnabled ? 1 : 0,
        nextRelayUrl,
        nextRelayCode,
        nextRelayToken,
      );

    return this.getHostConfig();
  }

  ensureRelayCode(): string {
    const current = this.getHostConfig();
    const existing = current.relayCode?.trim();
    const relayCode = existing && isLegacyRelayCode(existing) ? existing : relayCodeForSecret(current.hostSecret);
    if (current.relayCode !== relayCode) this.updateHostConfig({ relayCode });
    return relayCode;
  }

  regenerateRelayCode(): string {
    const secret = randomBytes(32).toString("hex");
    const relayCode = relayCodeForSecret(secret);
    this.db.prepare("UPDATE team_host_config SET host_secret = ?, relay_code = ? WHERE id = 1")
      .run(secret, relayCode);
    return relayCode;
  }

  createInvite(options?: {
    readonly name?: string | null | undefined;
    readonly ttlMs?: number | undefined;
    readonly now?: Date | undefined;
  }): { readonly record: TeamInviteRecord; readonly code: string } {
    const now = options?.now ?? new Date();
    const ttlMs =
      options?.ttlMs !== undefined && Number.isFinite(options.ttlMs) && options.ttlMs > 0
        ? Math.min(options.ttlMs, 90 * 24 * 60 * 60 * 1000)
        : TEAM_INVITE_DEFAULT_TTL_MS;
    const code = generateInviteCode();
    const codeHash = sha256Hex(code);
    const id = `inv_${randomBytes(6).toString("hex")}`;
    const name =
      typeof options?.name === "string" && options.name.trim().length > 0
        ? options.name.trim().slice(0, 64)
        : null;
    const createdAt = now.toISOString();
    const expiresAt = new Date(now.getTime() + ttlMs).toISOString();

    this.db
      .prepare(
        `INSERT INTO team_invites (code_hash, id, name, created_at, expires_at, used_by, used_at)
         VALUES (?, ?, ?, ?, ?, NULL, NULL)`,
      )
      .run(codeHash, id, name, createdAt, expiresAt);

    this.recordAudit(TEAM_ORGANIZER_ID, "invite_created", { inviteId: id, name, expiresAt });

    return {
      code,
      record: {
        id,
        name,
        createdAt,
        expiresAt,
        usedBy: null,
        usedAt: null,
      },
    };
  }

  listInvites(): ReadonlyArray<TeamInviteRecord> {
    const rows = this.db
      .prepare("SELECT * FROM team_invites ORDER BY created_at DESC")
      .all() as InviteRow[];
    return rows.map(mapInviteRow);
  }

  deleteInvite(id: string): boolean {
    const result = this.db.prepare("DELETE FROM team_invites WHERE id = ?").run(id);
    if (Number(result.changes) > 0) {
      this.recordAudit(TEAM_ORGANIZER_ID, "invite_deleted", { inviteId: id });
      return true;
    }
    return false;
  }

  redeemInvite(input: {
    readonly code: string;
    readonly name: string;
    readonly avatar?: string | null | undefined;
    readonly now?: Date | undefined;
  }): RedeemInviteResult {
    const trimmedCode = input.code.trim();
    const trimmedName = input.name.trim().slice(0, 64);
    if (trimmedCode.length === 0 || trimmedName.length === 0) {
      return { ok: false, error: "invalid" };
    }
    const avatar = input.avatar && isValidAvatarHash(input.avatar) ? input.avatar : null;
    const codeHash = sha256Hex(trimmedCode);
    const now = input.now ?? new Date();
    const nowIso = now.toISOString();

    this.db.exec("BEGIN IMMEDIATE");
    try {
      const invite = this.db
        .prepare("SELECT * FROM team_invites WHERE code_hash = ?")
        .get(codeHash) as InviteRow | undefined;

      if (!invite) {
        this.db.exec("ROLLBACK");
        return { ok: false, error: "invalid" };
      }
      if (invite.used_at !== null) {
        this.db.exec("ROLLBACK");
        return { ok: false, error: "used" };
      }
      const expiresMs = Date.parse(invite.expires_at);
      if (!Number.isFinite(expiresMs) || expiresMs <= now.getTime()) {
        this.db.exec("ROLLBACK");
        return { ok: false, error: "expired" };
      }

      const memberId = `m_${randomBytes(8).toString("hex")}`;
      const token = generateMemberToken();
      const tokenHash = sha256Hex(token);

      this.db
        .prepare(
          `INSERT INTO team_members (
            id, name, avatar, role, status, token_hash, invited_at, joined_at, revoked_at, last_seen_at
          ) VALUES (?, ?, ?, 'member', 'active', ?, ?, ?, NULL, ?)`,
        )
        .run(memberId, trimmedName, avatar, tokenHash, invite.created_at, nowIso, nowIso);

      this.db
        .prepare("UPDATE team_invites SET used_by = ?, used_at = ? WHERE code_hash = ? AND used_at IS NULL")
        .run(memberId, nowIso, codeHash);

      this.db
        .prepare("INSERT INTO team_audit (ts, actor, action, detail_json) VALUES (?, ?, ?, ?)")
        .run(nowIso, memberId, "invite_redeemed", JSON.stringify({ inviteId: invite.id, name: trimmedName }));

      this.db.exec("COMMIT");

      return {
        ok: true,
        token,
        member: {
          id: memberId,
          name: trimmedName,
          avatar,
          role: "member",
          status: "active",
          online: false,
          invitedAt: invite.created_at,
          joinedAt: nowIso,
          revokedAt: null,
          lastSeenAt: nowIso,
        },
      };
    } catch (error) {
      try {
        this.db.exec("ROLLBACK");
      } catch {}
      throw error;
    }
  }

  authenticateMemberToken(token: string, onlineIds?: ReadonlySet<string>): TeamMember | null {
    if (typeof token !== "string" || !token.startsWith(TEAM_TOKEN_PREFIX) || token.length < TEAM_TOKEN_PREFIX.length + 16) {
      return null;
    }
    const candidateHash = sha256Hex(token);
    const row = this.db
      .prepare("SELECT * FROM team_members WHERE token_hash = ? AND status = 'active'")
      .get(candidateHash) as MemberRow | undefined;
    return row && timingSafeHexEqual(row.token_hash, candidateHash) ? mapMemberRow(row, onlineIds) : null;
  }

  inspectMemberTokenStatus(
    token: string,
    onlineIds?: ReadonlySet<string>,
  ):
    | { readonly status: "active"; readonly member: TeamMember }
    | { readonly status: "revoked"; readonly memberId: string }
    | { readonly status: "unknown" } {
    if (typeof token !== "string" || !token.startsWith(TEAM_TOKEN_PREFIX) || token.length < TEAM_TOKEN_PREFIX.length + 16) {
      return { status: "unknown" };
    }
    const candidateHash = sha256Hex(token);
    const row = this.db
      .prepare("SELECT * FROM team_members WHERE token_hash = ?")
      .get(candidateHash) as MemberRow | undefined;
    if (!row || !timingSafeHexEqual(row.token_hash, candidateHash)) {
      return { status: "unknown" };
    }
    if (row.status === "revoked") {
      return { status: "revoked", memberId: row.id };
    }
    return { status: "active", member: mapMemberRow(row, onlineIds) };
  }

  listMembers(onlineIds?: ReadonlySet<string>): ReadonlyArray<TeamMember> {
    const rows = this.db
      .prepare("SELECT * FROM team_members ORDER BY invited_at ASC, id ASC")
      .all() as MemberRow[];
    return rows.map((row) => mapMemberRow(row, onlineIds));
  }

  getMember(id: string, onlineIds?: ReadonlySet<string>): TeamMember | null {
    const row = this.db
      .prepare("SELECT * FROM team_members WHERE id = ?")
      .get(id) as MemberRow | undefined;
    return row ? mapMemberRow(row, onlineIds) : null;
  }

  updateMemberProfile(
    id: string,
    patch: { readonly name?: string | undefined; readonly avatar?: string | null | undefined },
    onlineIds?: ReadonlySet<string>,
  ): TeamMember | null {
    const existing = this.getMember(id, onlineIds);
    if (!existing) return null;
    const nextName =
      typeof patch.name === "string" && patch.name.trim().length > 0
        ? patch.name.trim().slice(0, 64)
        : existing.name;
    const nextAvatar =
      patch.avatar !== undefined
        ? patch.avatar && isValidAvatarHash(patch.avatar)
          ? patch.avatar
          : null
        : existing.avatar;
    this.db
      .prepare("UPDATE team_members SET name = ?, avatar = ? WHERE id = ?")
      .run(nextName, nextAvatar, id);
    return this.getMember(id, onlineIds);
  }

  touchMemberSeen(id: string, at?: string): void {
    const ts = at ?? new Date().toISOString();
    this.db.prepare("UPDATE team_members SET last_seen_at = ? WHERE id = ?").run(ts, id);
  }

  revokeMember(id: string): TeamMember | null {
    const existing = this.getMember(id);
    if (!existing) return null;
    const nowIso = new Date().toISOString();
    this.db
      .prepare("UPDATE team_members SET status = 'revoked', revoked_at = ? WHERE id = ?")
      .run(nowIso, id);
    this.recordAudit(TEAM_ORGANIZER_ID, "member_revoked", { memberId: id, name: existing.name });
    return this.getMember(id);
  }

  ensureDefaultChannel(): TeamChannel {
    return this.getChannel("general") ?? this.insertChannel("general", "general", "channel", null);
  }

  createChannel(input: {
    readonly name: string;
    readonly kind?: TeamChannelKind | undefined;
    readonly linkedThreadId?: string | null | undefined;
  }): TeamChannel {
    const kind = input.kind === "thread" ? "thread" : "channel";
    const id = (kind === "thread" ? "thr_" : "ch_") + randomBytes(12).toString("hex");
    return this.insertChannel(id, input.name, kind, input.linkedThreadId ?? null);
  }

  private insertChannel(id: string, name: string, kind: TeamChannelKind, linkedThreadId: string | null): TeamChannel {
    const trimmedName = name.trim().slice(0, 64);
    if (trimmedName.length === 0) {
      throw new Error("Channel name is required");
    }
    const createdAt = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO team_channels (id, name, kind, linked_thread_id, created_at, archived_at)
         VALUES (?, ?, ?, ?, ?, NULL)`,
      )
      .run(id, trimmedName, kind, linkedThreadId, createdAt);
    this.recordAudit(TEAM_ORGANIZER_ID, "channel_created", { channelId: id, name: trimmedName, kind });
    return {
      id,
      name: trimmedName,
      kind,
      linkedThreadId,
      messageCount: 0,
      lastMessageSeq: 0,
      lastMessageAt: null,
      generating: false,
      createdAt,
      archivedAt: null,
      artifactCollabMode: DEFAULT_ARTIFACT_COLLAB_MODE,
    };
  }

  getChannel(id: string, generatingIds?: ReadonlySet<string>): TeamChannel | null {
    const row = this.db
      .prepare(
        `SELECT c.*,
                COUNT(m.seq) AS message_count,
                COALESCE(MAX(m.seq), 0) AS last_message_seq,
                MAX(m.created_at) AS last_message_at
         FROM team_channels c
         LEFT JOIN team_messages m ON m.channel_id = c.id
         WHERE c.id = ?
         GROUP BY c.id`,
      )
      .get(id) as ChannelRow | undefined;
    return row ? mapChannelRow(row, generatingIds) : null;
  }

  listChannels(generatingIds?: ReadonlySet<string>, includeArchived = false): ReadonlyArray<TeamChannel> {
    const rows = this.db
      .prepare(
        `SELECT c.*,
                COUNT(m.seq) AS message_count,
                COALESCE(MAX(m.seq), 0) AS last_message_seq,
                MAX(m.created_at) AS last_message_at
         FROM team_channels c
         LEFT JOIN team_messages m ON m.channel_id = c.id
         ${includeArchived ? "" : "WHERE c.archived_at IS NULL"}
         GROUP BY c.id
         ORDER BY CASE WHEN c.id = 'general' THEN 0 ELSE 1 END, c.created_at ASC`,
      )
      .all() as ChannelRow[];
    return rows.map((row) => mapChannelRow(row, generatingIds));
  }

  renameChannel(channelId: string, name: string): TeamChannel | null {
    const trimmed = name.trim();
    if (!trimmed || trimmed.length > 64) throw new RangeError("Invalid channel name");
    const result = this.db.prepare("UPDATE team_channels SET name = ? WHERE id = ?").run(trimmed, channelId);
    if (!result.changes) return null;
    this.recordAudit(TEAM_ORGANIZER_ID, "channel_renamed", { channelId, name: trimmed });
    return this.getChannel(channelId);
  }

  setChannelArtifactCollabMode(channelId: string, mode: ArtifactCollabMode): TeamChannel | null {
    if (!isArtifactCollabMode(mode)) throw new RangeError("Invalid artifact collaboration mode");
    const result = this.db.prepare("UPDATE team_channels SET artifact_collab_mode = ? WHERE id = ?").run(mode, channelId);
    if (!result.changes) return null;
    this.recordAudit(TEAM_ORGANIZER_ID, "channel_collab_mode_updated", { channelId, mode });
    return this.getChannel(channelId);
  }

  setChannelArchived(channelId: string, archived: boolean): TeamChannel | null {
    const result = this.db.prepare("UPDATE team_channels SET archived_at = ? WHERE id = ?")
      .run(archived ? new Date().toISOString() : null, channelId);
    if (!result.changes) return null;
    this.recordAudit(TEAM_ORGANIZER_ID, archived ? "channel_archived" : "channel_unarchived", { channelId });
    return this.getChannel(channelId);
  }

  shareThreadAsChannel(input: {
    readonly threadId: string;
    readonly name: string;
    readonly initialMessages: ReadonlyArray<Omit<AppendTeamMessageInput, "channelId">>;
  }): TeamChannel {
    return this.transaction(() => {
      const shared = this.db.prepare("SELECT id FROM team_channels WHERE kind = 'thread' AND linked_thread_id = ?")
        .get(input.threadId) as { id: string } | undefined;
      if (shared) return this.getChannel(shared.id)!;
      const channel = this.createChannel({
        name: input.name,
        kind: "thread",
        linkedThreadId: input.threadId,
      });
      for (const message of input.initialMessages) {
        this.appendMessage({ ...message, channelId: channel.id });
      }
      this.recordAudit(TEAM_ORGANIZER_ID, "thread_shared", { channelId: channel.id, threadId: input.threadId });
      return this.getChannel(channel.id)!;
    });
  }

  isActiveTeamAttachmentFile(fileName: string): boolean {
    if (!isTeamFileName(fileName)) return false;
    return Boolean(this.db.prepare(
      `SELECT 1 FROM team_messages m
       JOIN team_channels c ON c.id = m.channel_id
       JOIN json_each(m.attachments_json) a
       WHERE m.attachments_json <> '[]' AND a.type = 'object' AND json_extract(a.value, '$.url') = ?
       LIMIT 1`,
    ).get(TEAM_FILE_PREFIX + fileName));
  }

  unshareThreadChannel(channelId: string): boolean {
    const files = this.transaction(() => {
      const result = this.db.prepare("DELETE FROM team_channels WHERE id = ? AND kind = 'thread'").run(channelId);
      if (!result.changes) return null;
      const rows = this.db.prepare("DELETE FROM team_messages WHERE channel_id = ? RETURNING attachments_json")
        .all(channelId);
      const names = new Set<string>();
      for (const row of rows) {
        for (const { url } of parseAttachmentsJson(String(row.attachments_json))) {
          if (!url.startsWith(TEAM_FILE_PREFIX)) continue;
          const name = url.slice(TEAM_FILE_PREFIX.length);
          if (isTeamFileName(name)) names.add(name);
        }
      }
      this.db.prepare("DELETE FROM team_cached_channels WHERE id = ?").run(channelId);
      this.db.prepare("DELETE FROM team_cached_messages WHERE channel_id = ?").run(channelId);
      this.clearDraft(channelId);
      this.recordAudit(TEAM_ORGANIZER_ID, "thread_unshared", { channelId });
      return names;
    });
    if (!files) return false;
    for (const name of files) {
      if (!this.isActiveTeamAttachmentFile(name)) {
        try {
          fs.unlinkSync(join(dirname(this.dbPath), "team-files", name));
        } catch {}
      }
    }
    return true;
  }

  setChannelLinkedThread(channelId: string, linkedThreadId: string | null): void {
    this.db
      .prepare("UPDATE team_channels SET linked_thread_id = ? WHERE id = ?")
      .run(linkedThreadId, channelId);
  }

  appendMessage(input: AppendTeamMessageInput): TeamMessage {
    const id = input.id?.trim() || `tm_${randomBytes(10).toString("hex")}`;
    const createdAt = input.createdAt ?? new Date().toISOString();
    const attachments = input.attachments ?? [];
    const artifacts = input.artifacts ?? [];
    const result = this.db
      .prepare(
        `INSERT INTO team_messages (
          id, channel_id, role, author_id, author_name, author_avatar,
          text, attachments_json, artifacts_json, reply_to_id, quote, created_at, sent_at_time_zone
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.channelId,
        input.role,
        input.author.memberId,
        input.author.name,
        input.author.avatar ?? null,
        input.text,
        JSON.stringify(attachments),
        JSON.stringify(artifacts),
        input.replyToId ?? null,
        input.quote ?? null,
        createdAt,
        input.sentAtTimeZone ?? null,
      );
    return {
      seq: Number(result.lastInsertRowid),
      id,
      channelId: input.channelId,
      role: input.role,
      author: {
        memberId: input.author.memberId,
        name: input.author.name,
        avatar: input.author.avatar ?? null,
      },
      text: input.text,
      attachments,
      ...(artifacts.length > 0 ? { artifacts } : {}),
      replyToId: input.replyToId ?? null,
      quote: input.quote ?? null,
      sentAtTimeZone: input.sentAtTimeZone ?? null,
      createdAt,
    };
  }

  getMessageById(id: string): TeamMessage | null {
    const row = this.db
      .prepare("SELECT * FROM team_messages WHERE id = ?")
      .get(id) as MessageRow | undefined;
    return row ? mapMessageRow(row) : null;
  }

  getMessageInChannel(channelId: string, messageId: string, cached = false): TeamMessage | null {
    const table = cached ? "team_cached_messages" : "team_messages";
    const row = this.db.prepare(`SELECT * FROM ${table} WHERE channel_id = ? AND id = ?`)
      .get(channelId, messageId) as MessageRow | undefined;
    return row ? mapMessageRow(row) : null;
  }

  listMessages(channelId: string, options?: Pick<TeamMessageQuery, "afterSeq" | "limit">): ReadonlyArray<TeamMessage> {
    return this.listMessagesPage(channelId, { afterSeq: options?.afterSeq ?? 0, limit: options?.limit ?? 200 }).messages;
  }

  listMessagesPage(channelId: string, options?: TeamMessageQuery): TeamMessagesResponse {
    return this.queryMessages("team_messages", channelId, options);
  }

  private queryMessages(
    table: "team_messages" | "team_cached_messages",
    channelId: string,
    { afterSeq, beforeSeq, limit = 100 }: TeamMessageQuery = {},
  ): TeamMessagesResponse {
    const forward = afterSeq !== undefined;
    const count = Number.isSafeInteger(limit) && limit > 0 ? Math.min(500, limit) : 100;
    const bound = forward ? afterSeq : beforeSeq ?? Number.MAX_SAFE_INTEGER;
    const rows = this.db.prepare(
      `SELECT * FROM ${table} WHERE channel_id = ? AND seq ${forward ? ">" : "<"} ?
       ORDER BY seq ${forward ? "ASC" : "DESC"} LIMIT ?`,
    ).all(channelId, bound, count + 1) as MessageRow[];
    const hasMore = rows.length > count;
    if (hasMore) rows.pop();
    if (!forward) rows.reverse();
    const messages = rows.map(mapMessageRow);
    return { messages, hasMore, oldestSeq: messages[0]?.seq ?? null, newestSeq: messages.at(-1)?.seq ?? null };
  }

  searchMessages(
    query: string,
    options?: { readonly channelId?: string | undefined; readonly limit?: number | undefined },
  ): ReadonlyArray<TeamMessage> {
    const trimmed = query.trim();
    if (trimmed.length === 0) return [];
    const pattern = `%${escapeLikePattern(trimmed)}%`;
    const limit =
      options?.limit !== undefined && Number.isInteger(options.limit) && options.limit > 0
        ? Math.min(options.limit, 200)
        : 50;
    const params: Array<SQLInputValue> = [pattern, pattern];
    let sqlText = `SELECT * FROM team_messages WHERE (text LIKE ? ESCAPE '\\' OR author_name LIKE ? ESCAPE '\\')`;
    if (options?.channelId) {
      sqlText += " AND channel_id = ?";
      params.push(options.channelId);
    }
    sqlText += " ORDER BY seq DESC LIMIT ?";
    params.push(limit);
    const rows = this.db.prepare(sqlText).all(...params) as MessageRow[];
    return rows.map(mapMessageRow);
  }

  findMessageArtifact(
    artifactId: string,
  ): { readonly channelId: string; readonly messageId: string; readonly artifact: TeamArtifactSummary } | null {
    if (typeof artifactId !== "string" || artifactId.trim().length === 0) return null;
    const rows = this.db
      .prepare(
        `SELECT m.* FROM team_messages m
         INNER JOIN team_channels c ON c.id = m.channel_id AND c.archived_at IS NULL
         WHERE m.artifacts_json LIKE ? ESCAPE '\\'
         ORDER BY m.seq DESC LIMIT 50`,
      )
      .all(`%${escapeLikePattern(artifactId)}%`) as MessageRow[];
    for (const row of rows) {
      const artifacts = parseArtifactsJson(row.artifacts_json);
      const match = artifacts.find((artifact) => artifact.artifactId === artifactId);
      if (match) {
        return { channelId: row.channel_id, messageId: row.id, artifact: match };
      }
    }
    return null;
  }

  getPolicy(): TeamPolicy {
    const row = this.db
      .prepare("SELECT data_json, updated_at FROM team_policy WHERE id = 1")
      .get() as { data_json: string; updated_at: string } | undefined;
    if (!row) return DEFAULT_TEAM_POLICY;
    try {
      const parsed = JSON.parse(row.data_json) as Partial<TeamPolicy>;
      const sanitized = sanitizeTeamPolicyInput(parsed, DEFAULT_TEAM_POLICY);
      return {
        ...sanitized,
        updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : row.updated_at,
      };
    } catch {
      return DEFAULT_TEAM_POLICY;
    }
  }

  updatePolicy(patch: Partial<TeamPolicy>): TeamPolicy {
    const current = this.getPolicy();
    const next = sanitizeTeamPolicyInput(patch, current);
    const updatedAt = next.updatedAt ?? new Date().toISOString();
    this.db
      .prepare("UPDATE team_policy SET data_json = ?, updated_at = ? WHERE id = 1")
      .run(JSON.stringify(next), updatedAt);
    this.recordAudit(TEAM_ORGANIZER_ID, "policy_updated", {
      mode: next.mode,
      topics: next.topics,
      ratePerMemberPerHour: next.ratePerMemberPerHour,
      ratePerChannelPerHour: next.ratePerChannelPerHour,
    });
    return next;
  }

  recordAudit(actor: string, action: string, detail?: Record<string, unknown>, ts?: string): void {
    this.db
      .prepare("INSERT INTO team_audit (ts, actor, action, detail_json) VALUES (?, ?, ?, ?)")
      .run(ts ?? new Date().toISOString(), actor, action, JSON.stringify(detail ?? {}));
  }

  recordAiTrigger(actorMemberId: string, channelId: string, ts?: string): void {
    this.recordAudit(actorMemberId, "ai_trigger", { channelId }, ts);
  }

  getHourlyAiCounts(
    actorMemberId: string,
    channelId: string,
    nowMs = Date.now(),
  ): { readonly memberHourlyCount: number; readonly channelHourlyCount: number } {
    const sinceIso = new Date(nowMs - 60 * 60 * 1000).toISOString();
    return {
      memberHourlyCount: this.countAiTriggersInWindow(sinceIso, actorMemberId),
      channelHourlyCount: this.countAiTriggersInWindow(sinceIso, undefined, channelId),
    };
  }

  countAiTriggersInWindow(sinceIso: string, memberId?: string, channelId?: string): number {
    const row = this.db.prepare(
      `SELECT COUNT(*) AS count FROM team_audit WHERE action = 'ai_trigger' AND ts >= ?
       AND (? IS NULL OR actor = ?) AND (? IS NULL OR json_extract(detail_json, '$.channelId') = ?)`,
    ).get(sinceIso, memberId ?? null, memberId ?? null, channelId ?? null, channelId ?? null);
    return Number(row!.count);
  }

  listAuditEntries(limit = 50): ReadonlyArray<TeamAuditEntry> {
    const rows = this.db.prepare("SELECT id, ts, actor, action, detail_json FROM team_audit ORDER BY id DESC LIMIT ?")
      .all(Math.max(1, Math.min(limit, 500))) as Array<Omit<TeamAuditEntry, "detail"> & { detail_json: string }>;
    return rows.map(({ detail_json, ...entry }) => ({ ...entry, detail: JSON.parse(detail_json) }));
  }

  saveDraft(draft: TeamDraft): void {
    this.db.prepare("INSERT OR REPLACE INTO team_drafts (channel_id, text, reply_to_id, created_at) VALUES (?, ?, ?, ?)")
      .run(draft.channelId, draft.text, draft.replyToId, draft.createdAt);
  }

  getDraft(channelId?: string): TeamDraft | null {
    const row = this.db.prepare(
      `SELECT channel_id AS channelId, text, reply_to_id AS replyToId, created_at AS createdAt
       FROM team_drafts WHERE ? IS NULL OR channel_id = ? ORDER BY rowid DESC LIMIT 1`,
    ).get(channelId ?? null, channelId ?? null);
    return row ? { ...row } as unknown as TeamDraft : null;
  }

  clearDraft(channelId?: string): void {
    const target = channelId ?? this.getDraft()?.channelId;
    if (target) this.db.prepare("DELETE FROM team_drafts WHERE channel_id = ?").run(target);
  }

  saveCachedMembers(view: TeamMembersView): void {
    this.db.prepare("INSERT OR REPLACE INTO team_cached_members VALUES (1, ?)").run(JSON.stringify(view));
  }

  getCachedMembers(): TeamMembersView | null {
    const row = this.db.prepare("SELECT data_json FROM team_cached_members WHERE id = 1").get();
    if (!row) return null;
    const view = JSON.parse(String(row.data_json)) as TeamMembersView;
    return { ...view, members: view.members.map((member) => ({ ...member, online: false })) };
  }

  saveCachedPolicy(policy: TeamPolicy): void {
    this.db.prepare("INSERT OR REPLACE INTO team_cached_policy VALUES (1, ?)").run(JSON.stringify(policy));
  }

  getCachedPolicy(): TeamPolicy | null {
    const row = this.db.prepare("SELECT data_json FROM team_cached_policy WHERE id = 1").get();
    return row ? JSON.parse(String(row.data_json)) as TeamPolicy : null;
  }

  getMembership(): TeamMembershipRecord | null {
    const row = this.db
      .prepare("SELECT * FROM team_membership WHERE id = 1")
      .get() as MembershipRow | undefined;
    if (!row) return null;
    return {
      activeUrl: row.active_url,
      candidateUrls: parseStringArrayJson(row.candidate_urls_json),
      token: row.token,
      memberId: row.member_id,
      name: row.name,
      emailLocalOnly: row.email_local_only,
      avatar: row.avatar,
      teamName: row.team_name,
      joinedAt: row.joined_at,
      revokedAt: row.revoked_at,
    };
  }

  saveMembership(record: TeamMembershipRecord): TeamMembershipRecord {
    this.db
      .prepare(
        `INSERT INTO team_membership (
          id, active_url, candidate_urls_json, token, member_id,
          name, email_local_only, avatar, team_name, joined_at, revoked_at
        ) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          active_url = excluded.active_url,
          candidate_urls_json = excluded.candidate_urls_json,
          token = excluded.token,
          member_id = excluded.member_id,
          name = excluded.name,
          email_local_only = excluded.email_local_only,
          avatar = excluded.avatar,
          team_name = excluded.team_name,
          joined_at = excluded.joined_at,
          revoked_at = excluded.revoked_at`,
      )
      .run(
        record.activeUrl,
        JSON.stringify(record.candidateUrls),
        record.token,
        record.memberId,
        record.name,
        record.emailLocalOnly,
        record.avatar,
        record.teamName,
        record.joinedAt,
        record.revokedAt,
      );
    return record;
  }

  updateMembership(patch: Partial<TeamMembershipRecord>): TeamMembershipRecord | null {
    const current = this.getMembership();
    if (!current) return null;
    const nextEmail =
      patch.emailLocalOnly !== undefined ? patch.emailLocalOnly : current.emailLocalOnly;
    let nextAvatar = current.avatar;
    if (patch.avatar !== undefined) {
      nextAvatar = patch.avatar;
    } else if (patch.emailLocalOnly !== undefined) {
      nextAvatar = hashEmailForGravatar(nextEmail);
    }
    const next: TeamMembershipRecord = {
      activeUrl: patch.activeUrl !== undefined ? patch.activeUrl : current.activeUrl,
      candidateUrls: patch.candidateUrls !== undefined ? patch.candidateUrls : current.candidateUrls,
      token: patch.token !== undefined ? patch.token : current.token,
      memberId: patch.memberId !== undefined ? patch.memberId : current.memberId,
      name: patch.name !== undefined ? patch.name : current.name,
      emailLocalOnly: nextEmail,
      avatar: nextAvatar,
      teamName: patch.teamName !== undefined ? patch.teamName : current.teamName,
      joinedAt: patch.joinedAt !== undefined ? patch.joinedAt : current.joinedAt,
      revokedAt: current.revokedAt,
    };
    return this.saveMembership(next);
  }

  private transaction<A>(operation: () => A): A {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = operation();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  private clearMemberCache(): void {
    this.db.exec(`DELETE FROM team_cached_channels;
      DELETE FROM team_cached_messages;
      DELETE FROM team_cached_members;
      DELETE FROM team_cached_policy;
      DELETE FROM team_drafts;`);
  }

  clearMembership(): void {
    this.transaction(() => {
      this.db.exec("DELETE FROM team_membership");
      this.clearMemberCache();
    });
  }

  revokeMembership(): void {
    this.transaction(() => {
      this.db.prepare("UPDATE team_membership SET revoked_at = ? WHERE id = 1").run(new Date().toISOString());
      this.clearMemberCache();
    });
  }

  private purgeOrphanMessages(): void {
    this.db.exec("DELETE FROM team_cached_messages WHERE channel_id NOT IN (SELECT id FROM team_cached_channels)");
  }

  getCachedChannelCreatedAt(channelId: string): string | null {
    const row = this.db.prepare("SELECT created_at FROM team_cached_channels WHERE id = ?").get(channelId);
    return row ? String(row.created_at) : null;
  }

  hasCachedChannel(channelId: string): boolean {
    return this.getCachedChannelCreatedAt(channelId) !== null;
  }

  upsertCachedChannels(channels: ReadonlyArray<TeamChannel>): void {
    const stmt = this.db.prepare(
      `INSERT INTO team_cached_channels (
        id, name, kind, linked_thread_id, message_count,
        last_message_seq, last_message_at, created_at, archived_at, artifact_collab_mode
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        name = excluded.name,
        kind = excluded.kind,
        linked_thread_id = excluded.linked_thread_id,
        message_count = excluded.message_count,
        last_message_seq = MAX(team_cached_channels.last_message_seq, excluded.last_message_seq),
        last_message_at = COALESCE(excluded.last_message_at, team_cached_channels.last_message_at),
        archived_at = excluded.archived_at,
        artifact_collab_mode = excluded.artifact_collab_mode`,
    );
    this.transaction(() => {
      const removed = this.db.prepare(
        `DELETE FROM team_cached_channels WHERE (id, created_at) NOT IN (
           SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]') FROM json_each(?)
         ) RETURNING id`,
      ).all(JSON.stringify(channels.map(({ id, createdAt }) => [id, createdAt]))) as Array<{ id: string }>;
      for (const channel of removed) this.clearDraft(channel.id);
      this.purgeOrphanMessages();
      for (const ch of channels) {
        stmt.run(
          ch.id,
          ch.name,
          ch.kind,
          ch.linkedThreadId,
          ch.messageCount,
          ch.lastMessageSeq,
          ch.lastMessageAt,
          ch.createdAt,
          ch.archivedAt,
          ch.artifactCollabMode ?? DEFAULT_ARTIFACT_COLLAB_MODE,
        );
      }
    });
  }

  listCachedChannels(): ReadonlyArray<TeamChannel> {
    const rows = this.db
      .prepare(
        `SELECT c.id, c.name, c.kind, c.linked_thread_id, c.created_at, c.archived_at,
                c.artifact_collab_mode,
                MAX(c.message_count, COUNT(m.id)) AS message_count,
                MAX(c.last_message_seq, COALESCE(MAX(m.seq), 0)) AS last_message_seq,
                COALESCE(MAX(m.created_at), c.last_message_at) AS last_message_at
         FROM team_cached_channels c
         LEFT JOIN team_cached_messages m ON m.channel_id = c.id
         WHERE c.archived_at IS NULL
         GROUP BY c.id
         ORDER BY CASE WHEN c.id = 'general' THEN 0 ELSE 1 END, c.created_at ASC`,
      )
      .all() as ChannelRow[];
    return rows.map((row) => mapChannelRow(row));
  }

  upsertCachedMessages(messages: ReadonlyArray<TeamMessage>): ReadonlyArray<TeamMessage> {
    if (messages.length === 0) return [];
    const added: TeamMessage[] = [];
    const stmt = this.db.prepare(
      `INSERT INTO team_cached_messages (
        seq, id, channel_id, role, author_id, author_name, author_avatar,
        text, attachments_json, artifacts_json, reply_to_id, quote, created_at, sent_at_time_zone
      ) SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
        WHERE EXISTS (SELECT 1 FROM team_cached_channels WHERE id = ?)
      ON CONFLICT(id) DO NOTHING`,
    );
    const updateChannelStmt = this.db.prepare(
      `UPDATE team_cached_channels
       SET last_message_seq = MAX(last_message_seq, ?),
           last_message_at = CASE WHEN ? >= last_message_seq THEN ? ELSE last_message_at END
       WHERE id = ?`,
    );
    this.transaction(() => {
      for (const msg of messages) {
        const inserted = stmt.run(
          msg.seq,
          msg.id,
          msg.channelId,
          msg.role,
          msg.author.memberId,
          msg.author.name,
          msg.author.avatar,
          msg.text,
          JSON.stringify(msg.attachments),
          JSON.stringify(msg.artifacts ?? []),
          msg.replyToId,
          msg.quote,
          msg.createdAt,
          msg.sentAtTimeZone ?? null,
          msg.channelId,
        );
        if (!inserted.changes) continue;
        added.push(msg);
        updateChannelStmt.run(msg.seq, msg.seq, msg.createdAt, msg.channelId);
      }
    });
    return added;
  }

  getSyncedSeq(channelId: string): number {
    return Number(this.db.prepare("SELECT synced_seq FROM team_cached_channels WHERE id = ?").get(channelId)?.synced_seq ?? 0);
  }

  markSynced(channelId: string, seq: number): void {
    this.db.prepare("UPDATE team_cached_channels SET synced_seq = MAX(synced_seq, ?) WHERE id = ?").run(seq, channelId);
  }

  listCachedMessages(channelId: string, options?: Pick<TeamMessageQuery, "afterSeq" | "limit">): ReadonlyArray<TeamMessage> {
    return this.listCachedMessagesPage(channelId, { afterSeq: options?.afterSeq ?? 0, limit: options?.limit ?? 200 }).messages;
  }

  listCachedMessagesPage(channelId: string, options?: TeamMessageQuery): TeamMessagesResponse {
    return this.queryMessages("team_cached_messages", channelId, options);
  }

  searchCachedMessages(
    query: string,
    options?: { readonly channelId?: string | undefined; readonly limit?: number | undefined },
  ): ReadonlyArray<TeamMessage> {
    const trimmed = query.trim();
    if (trimmed.length === 0) return [];
    const pattern = `%${escapeLikePattern(trimmed)}%`;
    const limit =
      options?.limit !== undefined && Number.isInteger(options.limit) && options.limit > 0
        ? Math.min(options.limit, 200)
        : 50;
    const params: Array<SQLInputValue> = [pattern, pattern];
    let sqlText = `SELECT * FROM team_cached_messages WHERE (text LIKE ? ESCAPE '\\' OR author_name LIKE ? ESCAPE '\\')`;
    if (options?.channelId) {
      sqlText += " AND channel_id = ?";
      params.push(options.channelId);
    }
    sqlText += " ORDER BY seq DESC LIMIT ?";
    params.push(limit);
    const rows = this.db.prepare(sqlText).all(...params) as MessageRow[];
    return rows.map(mapMessageRow);
  }
}
