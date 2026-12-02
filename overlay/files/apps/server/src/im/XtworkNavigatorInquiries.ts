// @effect-diagnostics nodeBuiltinImport:off globalTimers:off globalDate:off globalDateInEffect:off globalJsonInEffect:off effectTryWithoutCatch:off globalErrorInEffectCatch:off globalErrorInEffectFailure:off effectFnOpportunity:off deterministicKeys:off matchBooleanToIsSuccess:off
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { randomUUID } from "node:crypto";
import { isRecord } from "./XtworkImBridgeHost.ts";
import {
  hashArgs,
  imError,
  parseAwarenessScopeStrict,
  parseCapabilityTierStrict,
  parseDispatchProjectIdsStrict,
  parsePluginToolPolicyStrict,
  type CapabilityTier,
  type CompanionScope,
  type NavigatorPluginToolPolicy,
} from "./XtworkImSecurity.ts";
import {
  normalizeMemoryGuardInquiryKey,
  normalizeMemoryGuardPathKey,
  type XtworkNavigatorHome,
} from "./XtworkNavigatorHome.ts";
import { getNavigatorTemplate } from "./XtworkNavigatorTemplates.ts";

export type InquiryKind = "ask" | "offer" | "peer_create" | "crew_dispatch" | "memory_guard" | "squad_handoff";
export type InquiryStatus = "pending" | "accepted" | "rejected" | "cancelled";

export interface AskOption {
  readonly id: string;
  readonly label: string;
  readonly description?: string;
  readonly recommended?: boolean;
}

export interface AskInquiryPayload {
  readonly question: string;
  readonly options: readonly AskOption[];
  readonly multiSelect: boolean;
  readonly allowCustomText: boolean;
}

export interface OfferInquiryPayload {
  readonly actionType: "create_item" | "update_item" | "dispatch_crew" | "apply_template" | "custom";
  readonly rationale: string;
  readonly doneMeans?: string;
  readonly fields: Record<string, unknown>;
}

export interface PeerCreateInquiryPayload {
  readonly name: string;
  readonly avatar?: string;
  readonly role: string;
  readonly templateId?: string;
  readonly awarenessScope: {
    readonly kind: "none" | "projects";
    readonly projectIds: readonly string[];
  };
  readonly dispatchProjectIds: readonly string[];
  readonly capabilityTier: CapabilityTier;
  readonly pluginToolPolicy?: NavigatorPluginToolPolicy;
}

export interface CrewDispatchInquiryPayload {
  readonly crewId: string;
  readonly projectId: string;
  readonly projectTitle?: string;
  readonly title: string;
  readonly prompt: string;
  readonly itemId?: string;
}

export interface MemoryGuardInquiryPayload {
  readonly scope: CompanionScope;
  readonly note?: string;
  readonly relativePath: string;
  readonly previousSha256: string;
  readonly nextSha256: string;
  readonly proposedText: string;
  readonly shrinkRatio: number;
  readonly previousChars: number;
  readonly nextChars: number;
  readonly previousHeadings: number;
  readonly nextHeadings: number;
  readonly diffPreview: string;
}

export interface SquadHandoffInquiryPayload {
  readonly handoffId: string;
  readonly squadId: string;
  readonly squadName: string;
  readonly fromLeaderId: string;
  readonly fromLeaderName: string;
  readonly toLeaderId: string;
  readonly toLeaderName: string;
  readonly title: string;
  readonly message: string;
  readonly requestedAction: "consult" | "review" | "dispatch";
  readonly projectId?: string;
  readonly projectTitle?: string;
  readonly itemId?: string;
  readonly hopCount: number;
  readonly escalationReasons: readonly string[];
}

export type InquiryPayload =
  | AskInquiryPayload
  | OfferInquiryPayload
  | PeerCreateInquiryPayload
  | CrewDispatchInquiryPayload
  | MemoryGuardInquiryPayload
  | SquadHandoffInquiryPayload;

export interface NavigatorInquiryRecord {
  readonly id: string;
  readonly leaderId: string;
  readonly threadId: string;
  readonly runId: string | null;
  readonly kind: InquiryKind;
  readonly status: InquiryStatus;
  readonly title: string;
  readonly summary: string;
  readonly payload: InquiryPayload;
  readonly payloadHash: string;
  readonly result: Record<string, unknown> | null;
  readonly idempotencyKey: string | null;
  readonly itemId: string | null;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly decidedAt: number | null;
}

export type InquiryDecisionOutcome =
  | { readonly ok: true; readonly inquiry: NavigatorInquiryRecord }
  | { readonly ok: false; readonly code: string; readonly message: string };

type InquiryRow = {
  readonly id: string;
  readonly leaderId: string;
  readonly threadId: string;
  readonly runId: string | null;
  readonly kind: string;
  readonly status: string;
  readonly title: string;
  readonly summary: string;
  readonly payloadJson: string;
  readonly payloadHash: string;
  readonly resultJson: string | null;
  readonly idempotencyKey: string | null;
  readonly itemId: string | null;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly decidedAt: number | null;
};

function sanitizeInquiryKind(raw: string): InquiryKind {
  if (
    raw === "ask" ||
    raw === "offer" ||
    raw === "peer_create" ||
    raw === "crew_dispatch" ||
    raw === "memory_guard" ||
    raw === "squad_handoff"
  ) {
    return raw;
  }
  return "offer";
}

function sanitizeInquiryStatus(raw: string): InquiryStatus {
  if (raw === "pending" || raw === "accepted" || raw === "rejected" || raw === "cancelled") {
    return raw;
  }
  return "pending";
}

function rowToInquiry(row: InquiryRow): NavigatorInquiryRecord {
  let payload: InquiryPayload;
  try {
    payload = JSON.parse(row.payloadJson) as InquiryPayload;
  } catch {
    payload = { actionType: "custom", rationale: "", fields: {} };
  }
  let result: Record<string, unknown> | null = null;
  if (row.resultJson) {
    try {
      const parsed = JSON.parse(row.resultJson);
      if (isRecord(parsed)) result = parsed;
    } catch {
      result = null;
    }
  }
  return {
    id: row.id,
    leaderId: row.leaderId,
    threadId: row.threadId,
    runId: row.runId,
    kind: sanitizeInquiryKind(row.kind),
    status: sanitizeInquiryStatus(row.status),
    title: row.title,
    summary: row.summary,
    payload,
    payloadHash: row.payloadHash,
    result,
    idempotencyKey: row.idempotencyKey,
    itemId: row.itemId,
    createdAt: Number(row.createdAt),
    updatedAt: Number(row.updatedAt),
    decidedAt: row.decidedAt === null || row.decidedAt === undefined ? null : Number(row.decidedAt),
  };
}

export function validateAskPayload(raw: unknown): AskInquiryPayload {
  if (!isRecord(raw)) throw new Error("Ask inquiry payload must be an object.");
  const question = typeof raw.question === "string" ? raw.question.trim() : "";
  if (!question) throw new Error("Ask inquiry requires a non-empty question.");
  if (!Array.isArray(raw.options) || raw.options.length < 2 || raw.options.length > 8) {
    throw new Error("Ask inquiry requires between 2 and 8 options.");
  }
  const seenIds = new Set<string>();
  const options: AskOption[] = [];
  for (const item of raw.options) {
    if (!isRecord(item)) throw new Error("Each ask option must be an object.");
    const id = typeof item.id === "string" ? item.id.trim() : "";
    const label = typeof item.label === "string" ? item.label.trim() : "";
    if (!id || !label || seenIds.has(id)) {
      throw new Error("Each ask option requires a unique non-empty id and label.");
    }
    seenIds.add(id);
    options.push({
      id,
      label,
      ...(typeof item.description === "string" && item.description.trim()
        ? { description: item.description.trim() }
        : {}),
      ...(item.recommended === true ? { recommended: true } : {}),
    });
  }
  return {
    question,
    options,
    multiSelect: raw.multiSelect === true,
    allowCustomText: raw.allowCustomText !== false,
  };
}

export function validateOfferPayload(raw: unknown): OfferInquiryPayload {
  if (!isRecord(raw)) throw new Error("Offer inquiry payload must be an object.");
  const actionType =
    raw.actionType === "create_item" ||
    raw.actionType === "update_item" ||
    raw.actionType === "dispatch_crew" ||
    raw.actionType === "apply_template" ||
    raw.actionType === "custom"
      ? raw.actionType
      : "custom";
  const rationale = typeof raw.rationale === "string" ? raw.rationale.trim() : "";
  if (!rationale) throw new Error("Offer inquiry requires a rationale.");
  const doneMeans =
    typeof raw.doneMeans === "string" && raw.doneMeans.trim() ? raw.doneMeans.trim() : undefined;
  const fields: Record<string, unknown> = isRecord(raw.fields) ? { ...raw.fields } : {};
  if (actionType === "apply_template") {
    const tplId = typeof fields.templateId === "string" ? fields.templateId.trim() : "";
    const tpl = getNavigatorTemplate(tplId);
    if (!tpl) {
      throw new Error(`Unknown navigator template: ${tplId || "(empty)"}`);
    }
    fields.templateId = tpl.id;
    if (fields.awarenessScope !== undefined) {
      const parsedScope = parseAwarenessScopeStrict(fields.awarenessScope);
      if (!parsedScope.ok) {
        throw new Error(parsedScope.error);
      }
      fields.awarenessScope = parsedScope.value;
    }
    if (fields.capabilityTier !== undefined) {
      const parsedTier = parseCapabilityTierStrict(fields.capabilityTier);
      if (!parsedTier.ok) {
        throw new Error(parsedTier.error);
      }
      fields.capabilityTier = parsedTier.value;
    } else {
      fields.capabilityTier = tpl.defaultCapabilityTier;
    }
    if (fields.dispatchProjectIds !== undefined) {
      if (
        !Array.isArray(fields.dispatchProjectIds) ||
        fields.dispatchProjectIds.some((item) => typeof item !== "string" || item.trim().length === 0)
      ) {
        throw new Error("项目派单白名单必须为非空字符串数组。");
      }
      const parsedDispatch = parseDispatchProjectIdsStrict(fields.dispatchProjectIds);
      if (!parsedDispatch.ok) {
        throw new Error(parsedDispatch.error);
      }
      fields.dispatchProjectIds = parsedDispatch.value;
    }
    if (fields.pluginToolPolicy !== undefined) {
      const parsedPlugin = parsePluginToolPolicyStrict(fields.pluginToolPolicy);
      if (!parsedPlugin.ok) {
        throw new Error(parsedPlugin.error);
      }
      fields.pluginToolPolicy = parsedPlugin.value;
    }
  }
  return {
    actionType,
    rationale,
    ...(doneMeans ? { doneMeans } : {}),
    fields,
  };
}

export function validatePeerCreatePayload(raw: unknown): PeerCreateInquiryPayload {
  if (!isRecord(raw)) throw new Error("Peer creation payload must be an object.");
  const name = typeof raw.name === "string" ? raw.name.trim() : "";
  if (!name) throw new Error("Peer Navigator proposal requires a name.");
  const role = typeof raw.role === "string" ? raw.role.trim() : "";
  const rawScope = isRecord(raw.awarenessScope) ? raw.awarenessScope : { kind: "none", projectIds: [] };
  const scopeKind = rawScope.kind === "projects" ? "projects" : "none";
  const scopeProjects =
    scopeKind === "projects" && Array.isArray(rawScope.projectIds)
      ? [...new Set(rawScope.projectIds.filter((id): id is string => typeof id === "string" && id.trim().length > 0))]
      : [];
  const dispatchParsed =
    raw.dispatchProjectIds !== undefined
      ? parseDispatchProjectIdsStrict(raw.dispatchProjectIds)
      : { ok: true as const, value: [] as readonly string[] };
  if (!dispatchParsed.ok) throw new Error(dispatchParsed.error);
  const tierParsed =
    raw.capabilityTier !== undefined
      ? parseCapabilityTierStrict(raw.capabilityTier)
      : { ok: true as const, value: "propose" as const };
  if (!tierParsed.ok) throw new Error(tierParsed.error);
  const pluginParsed =
    raw.pluginToolPolicy !== undefined ? parsePluginToolPolicyStrict(raw.pluginToolPolicy) : undefined;
  if (pluginParsed && !pluginParsed.ok) throw new Error(pluginParsed.error);
  return {
    name,
    ...(typeof raw.avatar === "string" && raw.avatar.trim() ? { avatar: raw.avatar.trim() } : {}),
    role,
    ...(typeof raw.templateId === "string" && raw.templateId.trim()
      ? { templateId: raw.templateId.trim() }
      : {}),
    awarenessScope: { kind: scopeKind, projectIds: scopeProjects },
    dispatchProjectIds: dispatchParsed.value,
    capabilityTier: tierParsed.value,
    ...(pluginParsed?.ok ? { pluginToolPolicy: pluginParsed.value } : {}),
  };
}

export function validateInquiryPayload(kind: InquiryKind, raw: unknown): InquiryPayload {
  if (kind === "ask") return validateAskPayload(raw);
  if (kind === "offer") return validateOfferPayload(raw);
  if (kind === "peer_create") return validatePeerCreatePayload(raw);
  if (kind === "crew_dispatch") {
    if (!isRecord(raw) || typeof raw.crewId !== "string" || typeof raw.projectId !== "string") {
      throw new Error("Crew dispatch inquiry requires crewId and projectId.");
    }
    return {
      crewId: raw.crewId,
      projectId: raw.projectId,
      ...(typeof raw.projectTitle === "string" ? { projectTitle: raw.projectTitle } : {}),
      title: typeof raw.title === "string" ? raw.title : "Crew task",
      prompt: typeof raw.prompt === "string" ? raw.prompt : "",
      ...(typeof raw.itemId === "string" ? { itemId: raw.itemId } : {}),
    };
  }
  if (kind === "squad_handoff") {
    if (
      !isRecord(raw) ||
      typeof raw.handoffId !== "string" ||
      typeof raw.squadId !== "string" ||
      typeof raw.fromLeaderId !== "string" ||
      typeof raw.toLeaderId !== "string"
    ) {
      throw new Error("Squad handoff inquiry payload is incomplete.");
    }
    const action =
      raw.requestedAction === "consult" ||
      raw.requestedAction === "review" ||
      raw.requestedAction === "dispatch"
        ? raw.requestedAction
        : "consult";
    return {
      handoffId: raw.handoffId,
      squadId: raw.squadId,
      squadName: typeof raw.squadName === "string" ? raw.squadName : raw.squadId,
      fromLeaderId: raw.fromLeaderId,
      fromLeaderName: typeof raw.fromLeaderName === "string" ? raw.fromLeaderName : raw.fromLeaderId,
      toLeaderId: raw.toLeaderId,
      toLeaderName: typeof raw.toLeaderName === "string" ? raw.toLeaderName : raw.toLeaderId,
      title: typeof raw.title === "string" ? raw.title : "Squad handoff",
      message: typeof raw.message === "string" ? raw.message : "",
      requestedAction: action,
      ...(typeof raw.projectId === "string" && raw.projectId ? { projectId: raw.projectId } : {}),
      ...(typeof raw.projectTitle === "string" && raw.projectTitle ? { projectTitle: raw.projectTitle } : {}),
      ...(typeof raw.itemId === "string" && raw.itemId ? { itemId: raw.itemId } : {}),
      hopCount: typeof raw.hopCount === "number" && Number.isFinite(raw.hopCount) ? raw.hopCount : 1,
      escalationReasons: Array.isArray(raw.escalationReasons)
        ? raw.escalationReasons.filter((item): item is string => typeof item === "string")
        : [],
    };
  }
  if (
    !isRecord(raw) ||
    typeof raw.relativePath !== "string" ||
    typeof raw.previousSha256 !== "string" ||
    typeof raw.nextSha256 !== "string" ||
    typeof raw.proposedText !== "string"
  ) {
    throw new Error("Memory guard inquiry payload is incomplete.");
  }
  return raw as unknown as MemoryGuardInquiryPayload;
}

function parseJsonSafe(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function canonicalMemoryGuardMatchKey(
  leaderId: string,
  payload: unknown,
  fallbackIdempotencyKey: string,
  platform: NodeJS.Platform,
): string {
  if (
    fallbackIdempotencyKey.startsWith("memory_guard:") &&
    isRecord(payload) &&
    typeof payload.relativePath === "string" &&
    typeof payload.previousSha256 === "string" &&
    typeof payload.nextSha256 === "string"
  ) {
    return `memory_guard:${leaderId}:${normalizeMemoryGuardPathKey(payload.relativePath, platform)}:${payload.previousSha256}:${payload.nextSha256}`;
  }
  return normalizeMemoryGuardInquiryKey(fallbackIdempotencyKey, platform);
}

export const makeNavigatorInquiriesStore = Effect.fnUntraced(function* (
  options?: { readonly platform?: NodeJS.Platform },
) {
  const sql = yield* SqlClient.SqlClient;
  const platform: NodeJS.Platform = options?.platform ?? process.platform;

  yield* sql`CREATE TABLE IF NOT EXISTS xtwork_navigator_inquiries (
    id TEXT PRIMARY KEY,
    leader_id TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    run_id TEXT,
    kind TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    title TEXT NOT NULL,
    summary TEXT NOT NULL DEFAULT '',
    payload_json TEXT NOT NULL,
    payload_hash TEXT NOT NULL,
    result_json TEXT,
    idempotency_key TEXT,
    item_id TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    decided_at INTEGER
  )`;
  yield* sql`CREATE INDEX IF NOT EXISTS idx_xtwork_inquiries_leader_status
    ON xtwork_navigator_inquiries(leader_id, status, created_at DESC)`;
  const [existingIdemIdx] = yield* sql<{ readonly sql: string | null }>`
    SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_xtwork_inquiries_idem' LIMIT 1
  `;
  if (existingIdemIdx?.sql && !existingIdemIdx.sql.includes("status = 'pending'")) {
    yield* sql`DROP INDEX IF EXISTS idx_xtwork_inquiries_idem`;
  }
  yield* sql`CREATE UNIQUE INDEX IF NOT EXISTS idx_xtwork_inquiries_idem
    ON xtwork_navigator_inquiries(idempotency_key)
    WHERE idempotency_key IS NOT NULL AND (kind != 'memory_guard' OR status = 'pending')`;
  yield* sql`CREATE UNIQUE INDEX IF NOT EXISTS idx_xtwork_inquiries_peer_create_run
    ON xtwork_navigator_inquiries(leader_id, run_id)
    WHERE kind = 'peer_create' AND run_id IS NOT NULL`;
  const pendingMemoryGuardsOnBoot = yield* sql<{
    readonly id: string;
    readonly leaderId: string;
    readonly payloadJson: string;
    readonly idempotencyKey: string | null;
  }>`
    SELECT id, leader_id AS "leaderId", payload_json AS "payloadJson", idempotency_key AS "idempotencyKey"
    FROM xtwork_navigator_inquiries
    WHERE kind = 'memory_guard' AND status = 'pending' AND idempotency_key IS NOT NULL
    ORDER BY created_at ASC, id ASC
  `;
  const bootPlan: Array<{
    readonly id: string;
    readonly currentKey: string;
    readonly nextKey: string | null;
  }> = [];
  const seenBootKeys = new Set<string>();
  for (const row of pendingMemoryGuardsOnBoot) {
    if (!row.idempotencyKey) continue;
    if (!row.idempotencyKey.startsWith("memory_guard:")) {
      seenBootKeys.add(row.idempotencyKey);
      continue;
    }
    const parsedPayload = parseJsonSafe(row.payloadJson);
    const rebuiltKey = canonicalMemoryGuardMatchKey(
      row.leaderId,
      parsedPayload,
      row.idempotencyKey,
      platform,
    );
    const targetKey = seenBootKeys.has(rebuiltKey) ? null : rebuiltKey;
    if (targetKey !== null) {
      seenBootKeys.add(targetKey);
    }
    if (targetKey !== row.idempotencyKey) {
      bootPlan.push({ id: row.id, currentKey: row.idempotencyKey, nextKey: targetKey });
    }
  }
  if (bootPlan.length > 0) {
    yield* sql.withTransaction(
      Effect.gen(function* () {
        for (const item of bootPlan) {
          yield* sql`
            UPDATE xtwork_navigator_inquiries
            SET idempotency_key = NULL
            WHERE id = ${item.id} AND status = 'pending'
          `;
        }
        for (const item of bootPlan) {
          if (item.nextKey === null) continue;
          yield* sql`
            UPDATE xtwork_navigator_inquiries
            SET idempotency_key = ${item.nextKey}
            WHERE id = ${item.id} AND status = 'pending'
          `;
        }
      }),
    );
  }
  yield* sql`CREATE TABLE IF NOT EXISTS xtwork_home_write_journal (
    inquiry_id TEXT PRIMARY KEY,
    leader_id TEXT NOT NULL,
    scope TEXT NOT NULL,
    note TEXT,
    prev_content TEXT NOT NULL,
    prev_sha256 TEXT NOT NULL,
    next_sha256 TEXT NOT NULL,
    prev_primary_exists INTEGER,
    prev_primary_content TEXT,
    prev_fallback_exists INTEGER,
    prev_fallback_content TEXT,
    created_at INTEGER NOT NULL
  )`;
  const journalCols = yield* sql<{ readonly name: string }>`PRAGMA table_info(xtwork_home_write_journal)`;
  if (!journalCols.some((c) => c.name === "prev_primary_exists")) {
    yield* sql`ALTER TABLE xtwork_home_write_journal ADD COLUMN prev_primary_exists INTEGER`;
  }
  if (!journalCols.some((c) => c.name === "prev_primary_content")) {
    yield* sql`ALTER TABLE xtwork_home_write_journal ADD COLUMN prev_primary_content TEXT`;
  }
  if (!journalCols.some((c) => c.name === "prev_fallback_exists")) {
    yield* sql`ALTER TABLE xtwork_home_write_journal ADD COLUMN prev_fallback_exists INTEGER`;
  }
  if (!journalCols.some((c) => c.name === "prev_fallback_content")) {
    yield* sql`ALTER TABLE xtwork_home_write_journal ADD COLUMN prev_fallback_content TEXT`;
  }

  const getInquiry = (id: string) =>
    sql<InquiryRow>`
      SELECT id, leader_id AS "leaderId", thread_id AS "threadId", run_id AS "runId",
        kind, status, title, summary, payload_json AS "payloadJson", payload_hash AS "payloadHash",
        result_json AS "resultJson", idempotency_key AS "idempotencyKey", item_id AS "itemId",
        created_at AS "createdAt", updated_at AS "updatedAt", decided_at AS "decidedAt"
      FROM xtwork_navigator_inquiries WHERE id = ${id} LIMIT 1
    `.pipe(Effect.map(([row]) => (row ? rowToInquiry(row) : undefined)));

  const listInquiries = (input: {
    readonly leaderId?: string;
    readonly statuses?: readonly InquiryStatus[];
    readonly kinds?: readonly InquiryKind[];
    readonly limit?: number;
  }) => {
    const limit = Math.max(1, Math.min(input.limit ?? 100, 200));
    return sql<InquiryRow>`
      SELECT id, leader_id AS "leaderId", thread_id AS "threadId", run_id AS "runId",
        kind, status, title, summary, payload_json AS "payloadJson", payload_hash AS "payloadHash",
        result_json AS "resultJson", idempotency_key AS "idempotencyKey", item_id AS "itemId",
        created_at AS "createdAt", updated_at AS "updatedAt", decided_at AS "decidedAt"
      FROM xtwork_navigator_inquiries
      WHERE ${sql.and([
        ...(input.leaderId ? [sql`leader_id = ${input.leaderId}`] : []),
        ...(input.statuses && input.statuses.length > 0 ? [sql.in("status", input.statuses)] : []),
        ...(input.kinds && input.kinds.length > 0 ? [sql.in("kind", input.kinds)] : []),
      ])}
      ORDER BY created_at DESC
      LIMIT ${limit}
    `.pipe(Effect.map((rows) => rows.map(rowToInquiry)));
  };

  const createInquiry = Effect.fnUntraced(function* (input: {
    readonly leaderId: string;
    readonly threadId: string;
    readonly runId?: string | null;
    readonly kind: InquiryKind;
    readonly title: string;
    readonly summary?: string;
    readonly payload: unknown;
    readonly idempotencyKey?: string | null;
    readonly itemId?: string | null;
  }) {
    const normalizedPayload = yield* Effect.try({
      try: () => validateInquiryPayload(input.kind, input.payload),
      catch: imError,
    });
    const payloadJson = JSON.stringify(normalizedPayload);
    const payloadHash = hashArgs(normalizedPayload);
    const title = input.title.trim() || input.kind;
    const summary = (input.summary ?? "").trim();
    const normalizedRunId = typeof input.runId === "string" && input.runId.trim() ? input.runId.trim() : null;
    if (input.kind === "peer_create" && !normalizedRunId) {
      return yield* imError("提议新建同级领航员必须关联明确的 runId。");
    }
    const idempotencyKey =
      input.idempotencyKey?.trim() ||
      (input.kind === "peer_create" && normalizedRunId
        ? `peer_create:${input.leaderId}:${normalizedRunId}`
        : null);
    const now = Date.now();
    const id = `inq-${randomUUID().slice(0, 10)}`;

    return yield* sql.withTransaction(
      Effect.gen(function* () {
        if (input.kind === "peer_create" && normalizedRunId) {
          const [existingByRun] = yield* sql<InquiryRow>`
            SELECT id, leader_id AS "leaderId", thread_id AS "threadId", run_id AS "runId",
              kind, status, title, summary, payload_json AS "payloadJson", payload_hash AS "payloadHash",
              result_json AS "resultJson", idempotency_key AS "idempotencyKey", item_id AS "itemId",
              created_at AS "createdAt", updated_at AS "updatedAt", decided_at AS "decidedAt"
            FROM xtwork_navigator_inquiries
            WHERE leader_id = ${input.leaderId} AND run_id = ${normalizedRunId} AND kind = 'peer_create'
            LIMIT 1
          `;
          if (existingByRun) {
            if (existingByRun.payloadHash !== payloadHash) {
              return yield* imError("同一回合最多提议新建 1 个同级领航员，请先确认或忽略现有提案。");
            }
            return rowToInquiry(existingByRun);
          }
        }
        let storedIdempotencyKey = idempotencyKey;
        if (idempotencyKey) {
          const isMemoryGuard = input.kind === "memory_guard";
          let existing: InquiryRow | undefined;
          if (isMemoryGuard) {
            const pendingGuards = yield* sql<InquiryRow>`
              SELECT id, leader_id AS "leaderId", thread_id AS "threadId", run_id AS "runId",
                kind, status, title, summary, payload_json AS "payloadJson", payload_hash AS "payloadHash",
                result_json AS "resultJson", idempotency_key AS "idempotencyKey", item_id AS "itemId",
                created_at AS "createdAt", updated_at AS "updatedAt", decided_at AS "decidedAt"
              FROM xtwork_navigator_inquiries
              WHERE leader_id = ${input.leaderId}
                AND kind = 'memory_guard'
                AND status = 'pending'
            `;
            const targetKey = canonicalMemoryGuardMatchKey(
              input.leaderId,
              normalizedPayload,
              idempotencyKey,
              platform,
            );
            if (idempotencyKey.startsWith("memory_guard:")) {
              storedIdempotencyKey = targetKey;
            }
            const matchesGuard = (row: InquiryRow): boolean => {
              if (row.idempotencyKey === null && !idempotencyKey.startsWith("memory_guard:")) {
                return false;
              }
              const rowPayload = parseJsonSafe(row.payloadJson);
              return (
                canonicalMemoryGuardMatchKey(
                  row.leaderId,
                  rowPayload,
                  row.idempotencyKey ?? "memory_guard:",
                  platform,
                ) === targetKey
              );
            };
            existing =
              pendingGuards.find((row) => row.idempotencyKey !== null && matchesGuard(row)) ??
              pendingGuards.find((row) => row.idempotencyKey === null && matchesGuard(row));
          } else {
            const [exact] = yield* sql<InquiryRow>`
              SELECT id, leader_id AS "leaderId", thread_id AS "threadId", run_id AS "runId",
                kind, status, title, summary, payload_json AS "payloadJson", payload_hash AS "payloadHash",
                result_json AS "resultJson", idempotency_key AS "idempotencyKey", item_id AS "itemId",
                created_at AS "createdAt", updated_at AS "updatedAt", decided_at AS "decidedAt"
              FROM xtwork_navigator_inquiries
              WHERE idempotency_key = ${idempotencyKey}
                AND (kind != 'memory_guard' OR status = 'pending')
              LIMIT 1
            `;
            existing = exact;
          }
          if (existing) {
            if (input.kind === "peer_create" && existing.payloadHash !== payloadHash) {
              return yield* imError("同一回合最多提议新建 1 个同级领航员，请先确认或忽略现有提案。");
            }
            return rowToInquiry(existing);
          }
        }
        yield* sql`
          INSERT INTO xtwork_navigator_inquiries (
            id, leader_id, thread_id, run_id, kind, status, title, summary,
            payload_json, payload_hash, result_json, idempotency_key, item_id, created_at, updated_at, decided_at
          ) VALUES (
            ${id}, ${input.leaderId}, ${input.threadId}, ${normalizedRunId},
            ${input.kind}, ${"pending"}, ${title}, ${summary},
            ${payloadJson}, ${payloadHash}, ${null}, ${storedIdempotencyKey}, ${input.itemId ?? null}, ${now}, ${now}, ${null}
          )
        `;
        return (yield* getInquiry(id))!;
      }),
    );
  });

  const decideInquiry = Effect.fnUntraced(function* (input: {
    readonly id: string;
    readonly leaderId: string;
    readonly expectedPayloadHash: string;
    readonly decision: "accepted" | "rejected";
    readonly result?: Record<string, unknown>;
  }) {
    const now = Date.now();
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const current = yield* getInquiry(input.id);
        if (!current || current.leaderId !== input.leaderId) {
          return { ok: false as const, code: "not_found", message: "找不到对应的征询卡片。" };
        }
        if (current.status !== "pending") {
          return { ok: false as const, code: "already_decided", message: "该征询卡片已锁定决策，不可重复提交。" };
        }
        if (current.payloadHash !== input.expectedPayloadHash) {
          return { ok: false as const, code: "hash_mismatch", message: "征询卡片内容快照已过期或不一致。" };
        }

        const resultObj: Record<string, unknown> = isRecord(input.result) ? { ...input.result } : {};
        if (input.decision === "accepted" && current.kind === "ask") {
          const askPayload = current.payload as AskInquiryPayload;
          const validIds = new Set(askPayload.options.map((opt) => opt.id));
          const rawSelected = Array.isArray(resultObj.selectedOptionIds)
            ? resultObj.selectedOptionIds.filter((item): item is string => typeof item === "string")
            : [];
          for (const optId of rawSelected) {
            if (!validIds.has(optId)) {
              return { ok: false as const, code: "invalid_option", message: `无效的选项标识：${optId}` };
            }
          }
          if (!askPayload.multiSelect && rawSelected.length > 1) {
            return { ok: false as const, code: "invalid_option", message: "单选题最多只能选择 1 项。" };
          }
          const customText = typeof resultObj.customText === "string" ? resultObj.customText.trim() : "";
          if (customText && !askPayload.allowCustomText) {
            return { ok: false as const, code: "custom_text_denied", message: "此决策卡不允许自由文本输入。" };
          }
          if (rawSelected.length === 0 && !customText) {
            return { ok: false as const, code: "empty_answer", message: "请至少选择一个选项或填写说明。" };
          }
        }

        const resultJson = JSON.stringify({
          decision: input.decision,
          ...resultObj,
          decidedAt: now,
        });
        const [updated] = yield* sql<{ readonly id: string }>`
          UPDATE xtwork_navigator_inquiries
          SET status = ${input.decision}, result_json = ${resultJson}, updated_at = ${now}, decided_at = ${now}
          WHERE id = ${input.id} AND leader_id = ${input.leaderId} AND status = 'pending' AND payload_hash = ${input.expectedPayloadHash}
          RETURNING id
        `;
        if (!updated) {
          return { ok: false as const, code: "already_decided", message: "该征询卡片状态已变更，请刷新。" };
        }
        return { ok: true as const, inquiry: (yield* getInquiry(input.id))! };
      }),
    );
  });

  const cancelPendingForLeader = Effect.fnUntraced(function* (leaderId: string) {
    const now = Date.now();
    const rows = yield* sql<{ readonly id: string }>`
      UPDATE xtwork_navigator_inquiries
      SET status = 'cancelled', updated_at = ${now}, decided_at = ${now}
      WHERE leader_id = ${leaderId} AND status = 'pending'
      RETURNING id
    `;
    return rows.map((r) => r.id);
  });

  const cancelInquiryById = (id: string) =>
    sql`
      UPDATE xtwork_navigator_inquiries
      SET status = 'cancelled', updated_at = ${Date.now()}, decided_at = ${Date.now()}
      WHERE id = ${id} AND status = 'pending'
    `.pipe(Effect.asVoid);

  const countPendingAllLeaders = () =>
    sql<{ readonly leaderId: string; readonly pendingCount: number }>`
      SELECT leader_id AS "leaderId", COUNT(*) AS "pendingCount"
      FROM xtwork_navigator_inquiries
      WHERE status = 'pending'
      GROUP BY leader_id
    `.pipe(Effect.map((rows) => new Map(rows.map((r) => [r.leaderId, Number(r.pendingCount ?? 0)]))));

  const recordHomeWriteJournal = (input: {
    readonly inquiryId: string;
    readonly leaderId: string;
    readonly scope: CompanionScope;
    readonly note?: string;
    readonly prevContent: string;
    readonly prevSha256: string;
    readonly nextSha256: string;
    readonly prevPrimaryExists?: boolean;
    readonly prevPrimaryContent?: string | null;
    readonly prevFallbackExists?: boolean;
    readonly prevFallbackContent?: string | null;
  }) => {
    const prevPrimaryExistsInt = input.prevPrimaryExists === false ? 0 : 1;
    const prevPrimaryContent =
      input.prevPrimaryContent !== undefined
        ? input.prevPrimaryContent
        : prevPrimaryExistsInt === 1
          ? input.prevContent
          : null;
    const prevFallbackExistsInt = input.prevFallbackExists === true ? 1 : 0;
    const prevFallbackContent =
      input.prevFallbackContent !== undefined
        ? input.prevFallbackContent
        : null;
    return sql`
      INSERT INTO xtwork_home_write_journal (
        inquiry_id, leader_id, scope, note, prev_content, prev_sha256, next_sha256,
        prev_primary_exists, prev_primary_content, prev_fallback_exists, prev_fallback_content, created_at
      ) VALUES (
        ${input.inquiryId}, ${input.leaderId}, ${input.scope}, ${input.note ?? null},
        ${input.prevContent}, ${input.prevSha256}, ${input.nextSha256},
        ${prevPrimaryExistsInt}, ${prevPrimaryContent}, ${prevFallbackExistsInt}, ${prevFallbackContent},
        ${Date.now()}
      )
      ON CONFLICT(inquiry_id) DO UPDATE SET
        leader_id = excluded.leader_id,
        scope = excluded.scope,
        note = excluded.note,
        prev_content = excluded.prev_content,
        prev_sha256 = excluded.prev_sha256,
        next_sha256 = excluded.next_sha256,
        prev_primary_exists = excluded.prev_primary_exists,
        prev_primary_content = excluded.prev_primary_content,
        prev_fallback_exists = excluded.prev_fallback_exists,
        prev_fallback_content = excluded.prev_fallback_content,
        created_at = excluded.created_at
    `.pipe(Effect.asVoid);
  };

  const deleteHomeWriteJournal = (inquiryId: string) =>
    sql`DELETE FROM xtwork_home_write_journal WHERE inquiry_id = ${inquiryId}`.pipe(Effect.asVoid);

  const reconcilePendingHomeWriteJournals = Effect.fnUntraced(function* (home: XtworkNavigatorHome) {
    const entries = yield* sql<{
      readonly inquiryId: string;
      readonly leaderId: string;
      readonly scope: CompanionScope;
      readonly note: string | null;
      readonly prevContent: string;
      readonly prevSha256: string;
      readonly nextSha256: string;
      readonly prevPrimaryExists: number | null;
      readonly prevPrimaryContent: string | null;
      readonly prevFallbackExists: number | null;
      readonly prevFallbackContent: string | null;
    }>`
      SELECT inquiry_id AS "inquiryId", leader_id AS "leaderId", scope, note,
        prev_content AS "prevContent", prev_sha256 AS "prevSha256", next_sha256 AS "nextSha256",
        prev_primary_exists AS "prevPrimaryExists",
        prev_primary_content AS "prevPrimaryContent",
        prev_fallback_exists AS "prevFallbackExists",
        prev_fallback_content AS "prevFallbackContent"
      FROM xtwork_home_write_journal
    `;
    let recovered = 0;
    const leadersForSync = new Set<string>();
    for (const entry of entries) {
      leadersForSync.add(entry.leaderId);
      const inquiry = yield* getInquiry(entry.inquiryId);
      if (inquiry && inquiry.status === "accepted") {
        yield* deleteHomeWriteJournal(entry.inquiryId);
        continue;
      }
      const primaryExists =
        entry.prevPrimaryExists === null || entry.prevPrimaryExists === undefined
          ? true
          : Number(entry.prevPrimaryExists) === 1;
      const primaryContent =
        entry.prevPrimaryContent !== null && entry.prevPrimaryContent !== undefined
          ? entry.prevPrimaryContent
          : primaryExists
            ? entry.prevContent
            : null;
      const legacyDefaultMigrated =
        entry.prevPrimaryContent === null &&
        entry.prevFallbackContent === null &&
        Number(entry.prevPrimaryExists) === 1 &&
        Number(entry.prevFallbackExists) === 0;
      const fallbackExists =
        entry.prevFallbackExists === null ||
        entry.prevFallbackExists === undefined ||
        legacyDefaultMigrated
          ? null
          : Number(entry.prevFallbackExists) === 1;
      const fallbackContent =
        entry.prevFallbackContent !== null && entry.prevFallbackContent !== undefined
          ? entry.prevFallbackContent
          : fallbackExists === null
            ? entry.prevContent
            : null;
      const restoredRes = yield* Effect.tryPromise({
        try: () =>
          home.restoreMemoryFiles({
            leaderId: entry.leaderId,
            scope: entry.scope,
            ...(entry.note ? { note: entry.note } : {}),
            expectedNextSha256: entry.nextSha256,
            primaryExists,
            primaryContent,
            fallbackExists,
            fallbackContent,
          }),
        catch: (error) => imError(error instanceof Error ? error.message : String(error)),
      }).pipe(Effect.result);
      if (restoredRes._tag === "Success" && restoredRes.success.restored === true) {
        recovered += 1;
        yield* deleteHomeWriteJournal(entry.inquiryId);
      }
    }
    for (const syncLeaderId of leadersForSync) {
      yield* Effect.tryPromise({
        try: () => home.reconcilePendingMirrorSyncs(syncLeaderId),
        catch: () => imError("Failed to reconcile pending mirror syncs."),
      }).pipe(Effect.ignore);
    }
    return recovered;
  });

  return {
    getInquiry,
    listInquiries,
    createInquiry,
    decideInquiry,
    cancelPendingForLeader,
    cancelInquiryById,
    countPendingAllLeaders,
    recordHomeWriteJournal,
    deleteHomeWriteJournal,
    reconcilePendingHomeWriteJournals,
  };
});

export type NavigatorInquiriesStore = Effect.Success<ReturnType<typeof makeNavigatorInquiriesStore>>;
