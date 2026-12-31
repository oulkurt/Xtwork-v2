// @effect-diagnostics globalDate:off globalDateInEffect:off nodeBuiltinImport:off runEffectInsideEffect:off
import { createHash } from "node:crypto";
import type { ArtifactRecord } from "@t3tools/shared/xtworkArtifacts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

export class OwnerWakeStorageError extends Schema.TaggedError<
  OwnerWakeStorageError,
  { readonly brand: unique symbol }
>()(
  "OwnerWakeStorageError",
  {
    message: Schema.String,
  },
) {}

export interface OwnerWakeRequestItem {
  readonly requestId: string;
  readonly version: string;
  readonly userText: string;
  readonly selectionSnapshot?: unknown;
  readonly attachments?: ReadonlyArray<unknown>;
  readonly raw?: unknown;
}

export interface OwnerWakeInput {
  readonly threadId: string | null;
  readonly workspace: string | null;
  readonly artifactId: string;
  readonly artifactUrl: string;
  readonly projectId?: string | null;
  readonly text: string;
  readonly userText?: string;
  readonly selectionSnapshot?: unknown;
  readonly attachments?: ReadonlyArray<unknown>;
  readonly requests?: ReadonlyArray<unknown>;
  readonly normalizedRequests?: ReadonlyArray<OwnerWakeRequestItem>;
}

export type OwnerWakeDispatchResult =
  | void
  | boolean
  | {
      readonly accepted: boolean;
      readonly status?: "delivered" | "resumed" | "queued" | "failed";
      readonly deliveryMode?: "persisted_only" | "running_turn" | "resumed_turn";
      readonly persistedCount?: number;
      readonly deduplicatedCount?: number;
      readonly reason?: string;
    };

export interface OwnerWakeOwnershipCheckInput {
  readonly artifact: ArtifactRecord;
  readonly threadId: string;
  readonly workspace: string | null;
  readonly projectId: string | null;
}

export interface OwnerWakeOwnershipVerdict {
  readonly valid: boolean;
  readonly reason?: string;
}

export interface OwnerWakeRequestRecord {
  readonly requestKey: string;
  readonly requestId: string;
  readonly version: string;
  readonly artifactId: string;
  readonly artifactUrl: string;
  readonly threadId: string;
  readonly projectId: string | null;
  readonly workspaceRoot: string;
  readonly userText: string;
  readonly status: "accepted" | "revoked" | "invalidated";
  readonly invalidatedReason: string | null;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface DurableOwnerWakeReceiver {
  readonly receive: (input: OwnerWakeInput) => Promise<OwnerWakeDispatchResult>;
  readonly verifyOwnership: (
    input: OwnerWakeOwnershipCheckInput,
  ) => Promise<OwnerWakeOwnershipVerdict>;
  readonly invalidateArtifact: (artifactId: string, reason: string) => Promise<void>;
  readonly revokeRequest: (input: {
    readonly artifactId: string;
    readonly requestId: string;
    readonly version?: string;
    readonly reason?: string;
  }) => Effect.Effect<void, OwnerWakeStorageError>;
  readonly listRequests: (filter?: {
    readonly artifactId?: string;
    readonly threadId?: string;
    readonly status?: "accepted" | "revoked" | "invalidated";
  }) => Effect.Effect<ReadonlyArray<OwnerWakeRequestRecord>, OwnerWakeStorageError>;
}

export interface MakeDurableOwnerWakeReceiverOptions {
  readonly sql: SqlClient.SqlClient;
  readonly verifyThreadOwnership?: (input: {
    readonly threadId: string;
    readonly projectId: string | null;
    readonly workspace: string | null;
    readonly artifactId: string;
  }) => Effect.Effect<OwnerWakeOwnershipVerdict>;
}

interface OwnerWakeRow {
  readonly request_key: string;
  readonly request_id: string;
  readonly request_version: string;
  readonly artifact_id: string;
  readonly artifact_url: string;
  readonly thread_id: string;
  readonly project_id: string | null;
  readonly workspace_root: string;
  readonly user_text: string;
  readonly payload_json: string;
  readonly status: string;
  readonly invalidated_reason: string | null;
  readonly created_at: number;
  readonly updated_at: number;
}

const CREATE_OWNER_WAKE_TABLE_SQL = `CREATE TABLE IF NOT EXISTS xtwork_artifact_owner_wake_requests (
  request_key TEXT PRIMARY KEY,
  request_id TEXT NOT NULL,
  request_version TEXT NOT NULL,
  artifact_id TEXT NOT NULL,
  artifact_url TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  project_id TEXT,
  workspace_root TEXT NOT NULL,
  user_text TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  status TEXT NOT NULL,
  invalidated_reason TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
)`;

const NON_OWNER_TEXT_HEADER_PATTERN = /^From:\s.*\(\s*[a-z]+\s*,\s*not the owner\s*\)$/im;
const EXPLICIT_WAKE_REASONS = new Set(["request", "comment"]);
const EDIT_EVENT_MARKERS = new Set(["edit", "edited", "save", "saved", "update", "updated", "change", "sync"]);
const REVOKED_ALL_VERSION = "*";

class OwnerWakeTxAbort extends Schema.TaggedError<
  OwnerWakeTxAbort,
  { readonly brand: unique symbol }
>()(
  "OwnerWakeTxAbort",
  {
    reason: Schema.String,
  },
) {}

function normalizeWorkspaceCompareKey(value: string | null | undefined): string {
  if (typeof value !== "string") return "";
  const trimmed = value.trim().replace(/\\/gu, "/").replace(/\/+$/u, "");
  return process.platform === "win32" ? trimmed.toLowerCase() : trimmed;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeNonEmpty(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function normalizeVersionValue(value: unknown): string | undefined {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    return String(Math.floor(value));
  }
  return undefined;
}

function stableJson(value: unknown): string {
  try {
    return JSON.stringify(value) ?? "";
  } catch {
    return "";
  }
}

function deriveDeterministicRequestId(input: {
  readonly artifactId: string;
  readonly threadId: string;
  readonly userText: string;
  readonly n?: unknown;
  readonly selectionSnapshot?: unknown;
}): string {
  const hash = createHash("sha256")
    .update(
      [
        input.artifactId,
        input.threadId,
        input.userText,
        typeof input.n === "number" && Number.isFinite(input.n) ? String(input.n) : "",
        stableJson(input.selectionSnapshot ?? null),
      ].join("\0"),
    )
    .digest("hex");
  return `req_${hash.slice(0, 24)}`;
}

export function hasNonOwnerWakeHeader(text: string): boolean {
  return NON_OWNER_TEXT_HEADER_PATTERN.test(text);
}

export function normalizeExplicitOwnerWakeRequests(input: {
  readonly artifactId: string;
  readonly threadId: string;
  readonly text: string;
  readonly source: unknown;
}): ReadonlyArray<OwnerWakeRequestItem> {
  if (!isRecord(input.source)) return [];
  const source = input.source;
  const reason = typeof source.reason === "string" ? source.reason.trim().toLowerCase() : "";
  if (!EXPLICIT_WAKE_REASONS.has(reason)) return [];
  const eventType =
    typeof source.eventType === "string"
      ? source.eventType.trim().toLowerCase()
      : typeof source.change === "string"
        ? source.change.trim().toLowerCase()
        : "";
  if (eventType !== "" && EDIT_EVENT_MARKERS.has(eventType)) return [];
  if (!Array.isArray(source.requests) || source.requests.length === 0) return [];

  const sourceVersion = normalizeVersionValue(source.version) ?? normalizeVersionValue(source.revision);
  const dedup = new Set<string>();
  const normalized: OwnerWakeRequestItem[] = [];

  for (const rawItem of source.requests) {
    if (!isRecord(rawItem)) continue;
    const itemKind = typeof rawItem.kind === "string" ? rawItem.kind.trim().toLowerCase() : "";
    if (itemKind !== "" && EDIT_EVENT_MARKERS.has(itemKind)) continue;
    const itemStatus = typeof rawItem.status === "string" ? rawItem.status.trim().toLowerCase() : "";
    if (rawItem.revoked === true || itemStatus === "revoked" || itemStatus === "cancelled") {
      return [];
    }
    if (isRecord(rawItem.from)) {
      const itemFromKind = typeof rawItem.from.kind === "string" ? rawItem.from.kind.trim().toLowerCase() : "";
      if (itemFromKind !== "" && itemFromKind !== "owner") {
        return [];
      }
    }
    const userText = normalizeNonEmpty(rawItem.userText);
    if (userText === undefined) continue;
    if (hasNonOwnerWakeHeader(userText)) return [];
    const requestId =
      normalizeNonEmpty(rawItem.id) ??
      normalizeNonEmpty(rawItem.requestId) ??
      deriveDeterministicRequestId({
        artifactId: input.artifactId,
        threadId: input.threadId,
        userText,
        n: rawItem.n,
        selectionSnapshot: rawItem.selectionSnapshot,
      });
    const version =
      normalizeVersionValue(rawItem.version) ??
      normalizeVersionValue(rawItem.revision) ??
      normalizeVersionValue(rawItem.n) ??
      sourceVersion ??
      "1";
    const key = `${requestId}\0${version}`;
    if (dedup.has(key)) continue;
    dedup.add(key);
    normalized.push({
      requestId,
      version,
      userText,
      ...(rawItem.selectionSnapshot !== undefined ? { selectionSnapshot: rawItem.selectionSnapshot } : {}),
      ...(Array.isArray(rawItem.attachments) ? { attachments: rawItem.attachments } : {}),
      raw: rawItem,
    });
  }

  return normalized;
}

function rowToWakeRecord(row: OwnerWakeRow): OwnerWakeRequestRecord {
  const status: OwnerWakeRequestRecord["status"] =
    row.status === "revoked" || row.status === "invalidated" ? row.status : "accepted";
  return {
    requestKey: row.request_key,
    requestId: row.request_id,
    version: row.request_version,
    artifactId: row.artifact_id,
    artifactUrl: row.artifact_url,
    threadId: row.thread_id,
    projectId: row.project_id,
    workspaceRoot: row.workspace_root,
    userText: row.user_text,
    status,
    invalidatedReason: row.invalidated_reason,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export const makeDurableOwnerWakeReceiver = Effect.fnUntraced(function* (
  options: MakeDurableOwnerWakeReceiverOptions,
): Effect.fn.Return<DurableOwnerWakeReceiver> {
  const { sql } = options;

  const initResult = yield* Effect.gen(function* () {
    yield* sql.unsafe(CREATE_OWNER_WAKE_TABLE_SQL);
    yield* sql`CREATE UNIQUE INDEX IF NOT EXISTS idx_xtwork_artifact_owner_wake_dedup ON xtwork_artifact_owner_wake_requests(artifact_id, request_id, request_version)`;
    yield* sql`CREATE INDEX IF NOT EXISTS idx_xtwork_artifact_owner_wake_thread ON xtwork_artifact_owner_wake_requests(thread_id, status, updated_at DESC)`;
  }).pipe(Effect.result);

  const tableReady = initResult._tag === "Success";

  const receive = async (input: OwnerWakeInput): Promise<OwnerWakeDispatchResult> => {
    if (!tableReady) {
      throw new Error("Owner wake durable storage is unavailable.");
    }
    const threadId = normalizeNonEmpty(input.threadId);
    const artifactId = normalizeNonEmpty(input.artifactId);
    const artifactUrl = normalizeNonEmpty(input.artifactUrl);
    const requests = input.normalizedRequests ?? [];
    if (threadId === undefined || artifactId === undefined || artifactUrl === undefined || requests.length === 0) {
      return { accepted: false, status: "failed", reason: "invalid_owner_wake_payload" };
    }

    const nowMs = Date.now();
    const workspaceRoot = normalizeNonEmpty(input.workspace) ?? "";
    const projectId = input.projectId ?? null;

    return await Effect.runPromise(
      sql
        .withTransaction(
          Effect.gen(function* () {
            const artifactRows = yield* sql<{
              readonly artifact_id: string;
              readonly thread_id: string;
              readonly project_id: string | null;
              readonly workspace_root: string;
              readonly deleted_at: number | null;
            }>`
              SELECT artifact_id, thread_id, project_id, workspace_root, deleted_at
              FROM xtwork_artifacts
              WHERE artifact_id = ${artifactId}
              LIMIT 1
            `;
            const artifactRow = artifactRows[0];
            const rowThreadId = artifactRow !== undefined ? normalizeNonEmpty(artifactRow.thread_id) : undefined;
            const rowProjectId = artifactRow?.project_id ?? null;
            const rowWorkspaceKey = normalizeWorkspaceCompareKey(artifactRow?.workspace_root);
            const reqWorkspaceKey = normalizeWorkspaceCompareKey(workspaceRoot);
            if (
              artifactRow === undefined ||
              artifactRow.deleted_at !== null ||
              rowThreadId !== threadId ||
              rowProjectId !== projectId ||
              (reqWorkspaceKey !== "" && rowWorkspaceKey !== "" && reqWorkspaceKey !== rowWorkspaceKey)
            ) {
              return yield* new OwnerWakeTxAbort({ reason: "artifact_ownership_changed" });
            }

            let persistedCount = 0;
            let deduplicatedCount = 0;

            for (const req of requests) {
              const revokedRows = yield* sql<{ readonly status: string }>`
                SELECT status FROM xtwork_artifact_owner_wake_requests
                WHERE artifact_id = ${artifactId}
                  AND request_id = ${req.requestId}
                  AND status = 'revoked'
                LIMIT 1
              `;
              if (revokedRows.length > 0) {
                return yield* new OwnerWakeTxAbort({ reason: "request_revoked" });
              }

              const existingRows = yield* sql<{ readonly status: string }>`
                SELECT status FROM xtwork_artifact_owner_wake_requests
                WHERE artifact_id = ${artifactId}
                  AND request_id = ${req.requestId}
                  AND request_version = ${req.version}
                LIMIT 1
              `;
              const existing = existingRows[0];
              if (existing !== undefined) {
                if (existing.status !== "accepted") {
                  return yield* new OwnerWakeTxAbort({ reason: "request_invalidated" });
                }
                deduplicatedCount += 1;
                continue;
              }

              const requestKey = `${artifactId}:${req.requestId}:${req.version}`;
              const payloadJson = stableJson({
                requestId: req.requestId,
                version: req.version,
                userText: req.userText,
                selectionSnapshot: req.selectionSnapshot ?? null,
                attachments: req.attachments ?? [],
                text: input.text,
              });
              yield* sql`
                INSERT INTO xtwork_artifact_owner_wake_requests (
                  request_key, request_id, request_version, artifact_id, artifact_url,
                  thread_id, project_id, workspace_root, user_text, payload_json,
                  status, invalidated_reason, created_at, updated_at
                ) VALUES (
                  ${requestKey}, ${req.requestId}, ${req.version}, ${artifactId}, ${artifactUrl},
                  ${threadId}, ${projectId}, ${workspaceRoot}, ${req.userText}, ${payloadJson},
                  ${"accepted"}, ${null}, ${nowMs}, ${nowMs}
                )
              `;
              persistedCount += 1;
            }

            return {
              accepted: true,
              status: "queued" as const,
              deliveryMode: "persisted_only" as const,
              persistedCount,
              deduplicatedCount,
              reason: "persisted_without_running_turn_consumer",
            };
          }),
        )
        .pipe(
          Effect.catchTag("OwnerWakeTxAbort", (abort) =>
            Effect.succeed({
              accepted: false,
              status: "failed" as const,
              reason: abort.reason,
            }),
          ),
        ),
    );
  };

  const verifyOwnership = async (
    input: OwnerWakeOwnershipCheckInput,
  ): Promise<OwnerWakeOwnershipVerdict> => {
    if (options.verifyThreadOwnership === undefined) {
      return { valid: true };
    }
    try {
      return await Effect.runPromise(
        options.verifyThreadOwnership({
          threadId: input.threadId,
          projectId: input.projectId,
          workspace: input.workspace,
          artifactId: input.artifact.artifactId,
        }),
      );
    } catch {
      return { valid: false, reason: "ownership_verification_failed" } as const;
    }
  };

  const invalidateArtifact = async (artifactId: string, reason: string): Promise<void> => {
    if (!tableReady) return;
    const normalizedId = normalizeNonEmpty(artifactId);
    if (normalizedId === undefined) return;
    const nowMs = Date.now();
    await Effect.runPromise(
      sql`
        UPDATE xtwork_artifact_owner_wake_requests
        SET status = 'invalidated',
            invalidated_reason = ${reason},
            updated_at = ${nowMs}
        WHERE artifact_id = ${normalizedId}
          AND status = 'accepted'
      `.pipe(Effect.asVoid),
    );
  };

  const revokeRequest = Effect.fnUntraced(function* (input: {
    readonly artifactId: string;
    readonly requestId: string;
    readonly version?: string;
    readonly reason?: string;
  }) {
    if (!tableReady) {
      return yield* new OwnerWakeStorageError({
        message: "Owner wake durable storage is unavailable.",
      });
    }
    const mapSqlError = (cause: unknown) =>
      new OwnerWakeStorageError({
        message: cause instanceof Error ? cause.message : String(cause),
      });
    const nowMs = Date.now();
    const reason = normalizeNonEmpty(input.reason) ?? "revoked";
    yield* sql
      .withTransaction(
        Effect.gen(function* () {
          if (input.version !== undefined) {
            const version = normalizeVersionValue(input.version) ?? "1";
            const requestKey = `${input.artifactId}:${input.requestId}:${version}`;
            yield* sql`
              INSERT INTO xtwork_artifact_owner_wake_requests (
                request_key, request_id, request_version, artifact_id, artifact_url,
                thread_id, project_id, workspace_root, user_text, payload_json,
                status, invalidated_reason, created_at, updated_at
              ) VALUES (
                ${requestKey}, ${input.requestId}, ${version}, ${input.artifactId}, ${`open-artifacts://artifact/${input.artifactId}`},
                ${""}, ${null}, ${""}, ${""}, ${"{}"},
                ${"revoked"}, ${reason}, ${nowMs}, ${nowMs}
              )
              ON CONFLICT(artifact_id, request_id, request_version) DO UPDATE SET
                status = 'revoked',
                invalidated_reason = excluded.invalidated_reason,
                updated_at = excluded.updated_at
            `;
            return;
          }
          yield* sql`
            UPDATE xtwork_artifact_owner_wake_requests
            SET status = 'revoked',
                invalidated_reason = ${reason},
                updated_at = ${nowMs}
            WHERE artifact_id = ${input.artifactId}
              AND request_id = ${input.requestId}
          `;
          const tombstoneKey = `${input.artifactId}:${input.requestId}:${REVOKED_ALL_VERSION}`;
          yield* sql`
            INSERT INTO xtwork_artifact_owner_wake_requests (
              request_key, request_id, request_version, artifact_id, artifact_url,
              thread_id, project_id, workspace_root, user_text, payload_json,
              status, invalidated_reason, created_at, updated_at
            ) VALUES (
              ${tombstoneKey}, ${input.requestId}, ${REVOKED_ALL_VERSION}, ${input.artifactId}, ${`open-artifacts://artifact/${input.artifactId}`},
              ${""}, ${null}, ${""}, ${""}, ${"{}"},
              ${"revoked"}, ${reason}, ${nowMs}, ${nowMs}
            )
            ON CONFLICT(artifact_id, request_id, request_version) DO UPDATE SET
              status = 'revoked',
              invalidated_reason = excluded.invalidated_reason,
              updated_at = excluded.updated_at
          `;
        }),
      )
      .pipe(Effect.mapError(mapSqlError));
  });

  const listRequests = Effect.fnUntraced(function* (filter?: {
    readonly artifactId?: string;
    readonly threadId?: string;
    readonly status?: "accepted" | "revoked" | "invalidated";
  }) {
    if (!tableReady) return [] as ReadonlyArray<OwnerWakeRequestRecord>;
    const rows = yield* sql<OwnerWakeRow>`
      SELECT * FROM xtwork_artifact_owner_wake_requests
      ORDER BY created_at ASC, request_key ASC
    `.pipe(
      Effect.mapError(
        (cause) =>
          new OwnerWakeStorageError({
            message: cause instanceof Error ? cause.message : String(cause),
          }),
      ),
    );
    const records: OwnerWakeRequestRecord[] = [];
    for (const row of rows) {
      const record = rowToWakeRecord(row);
      if (filter?.artifactId !== undefined && record.artifactId !== filter.artifactId) continue;
      if (filter?.threadId !== undefined && record.threadId !== filter.threadId) continue;
      if (filter?.status !== undefined && record.status !== filter.status) continue;
      records.push(record);
    }
    return records;
  });

  return {
    receive,
    verifyOwnership,
    invalidateArtifact,
    revokeRequest,
    listRequests,
  };
});
