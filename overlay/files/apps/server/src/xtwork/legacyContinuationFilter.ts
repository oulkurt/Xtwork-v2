import type { OrchestrationV2TurnItem, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";

export const LEGACY_IMPORT_LEDGER_TABLE = "xtwork_legacy_import_threads";

export const LEGACY_CONTINUATION_NONE = -1;

const XTWORK_LEGACY_THREAD_ID_PATTERN = /^legacy-(?:chat|agent)-/;

export function isXtworkLegacyImportedThreadId(threadId: ThreadId): boolean {
  return XTWORK_LEGACY_THREAD_ID_PATTERN.test(threadId);
}

export class LegacyContinuationPolicyError extends Schema.TaggedError<
  LegacyContinuationPolicyError,
  { readonly brand: unique symbol }
>()("LegacyContinuationPolicyError", {
  threadId: Schema.String,
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

export interface LegacyContinuationPolicySnapshot {
  readonly threadId: ThreadId;
  readonly status: string;
  readonly minContinuationOrdinal: number | null;
  readonly contentHash: string;
}

export const LEGACY_IMPORT_LEDGER_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS xtwork_legacy_import_threads (
  ledger_key TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  source_session_id TEXT NOT NULL,
  origin_fingerprint TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  thread_id TEXT NOT NULL UNIQUE,
  imported_item_count INTEGER NOT NULL,
  imported_message_count INTEGER NOT NULL,
  corrupted_line_count INTEGER NOT NULL,
  min_continuation_ordinal INTEGER,
  last_source_dir TEXT NOT NULL,
  status TEXT NOT NULL,
  warnings_json TEXT NOT NULL,
  entry_keys_json TEXT NOT NULL DEFAULT '[]',
  seen_hashes_json TEXT NOT NULL DEFAULT '[]',
  source_workspace_id TEXT,
  source_workspace_name TEXT,
  source_workspace_root TEXT,
  target_project_id TEXT,
  project_sync_mode TEXT,
  imported_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_xtwork_legacy_import_kind_sid
  ON xtwork_legacy_import_threads (kind, source_session_id);
CREATE INDEX IF NOT EXISTS idx_xtwork_legacy_import_thread_id
  ON xtwork_legacy_import_threads (thread_id);
`;

export function filterLegacyContinuationTurnItems(
  items: ReadonlyArray<OrchestrationV2TurnItem>,
  minContinuationOrdinal: number | null,
): ReadonlyArray<OrchestrationV2TurnItem> {
  if (minContinuationOrdinal === null) {
    return items;
  }
  return items.filter((item) => {
    if (item.runId !== null) {
      return true;
    }
    if (minContinuationOrdinal < 0) {
      return false;
    }
    return item.ordinal >= minContinuationOrdinal;
  });
}

export const readLegacyContinuationPolicySnapshot = (
  sql: SqlClient.SqlClient,
  threadId: ThreadId,
): Effect.Effect<LegacyContinuationPolicySnapshot | null, LegacyContinuationPolicyError> => {
  if (!isXtworkLegacyImportedThreadId(threadId)) {
    return Effect.succeed(null);
  }
  return sql<{
    readonly status: string;
    readonly min_continuation_ordinal: number | null;
    readonly content_hash: string;
  }>`
    SELECT status, min_continuation_ordinal, content_hash
    FROM xtwork_legacy_import_threads
    WHERE thread_id = ${threadId}
    LIMIT 1
  `.pipe(
    Effect.mapError(
      (cause) =>
        new LegacyContinuationPolicyError({
          threadId,
          message: "无法读取旧版导入对话的上下文边界策略，已阻止向模型发送历史记录，请稍后重试。",
          cause,
        }),
    ),
    Effect.flatMap(
      (rows): Effect.Effect<LegacyContinuationPolicySnapshot, LegacyContinuationPolicyError> => {
        const row = rows[0];
        if (!row) {
          return Effect.fail(
            new LegacyContinuationPolicyError({
              threadId,
              message: "缺少该旧版导入对话的上下文边界记录，已阻止向模型发送历史记录，请重新导入后重试。",
            }),
          );
        }
        if (row.status !== "completed" && row.status !== "partial") {
          return Effect.fail(
            new LegacyContinuationPolicyError({
              threadId,
              message: "该旧版导入对话尚未完成写入，已阻止向模型发送历史记录，请重新导入后再续聊。",
            }),
          );
        }
        if (row.min_continuation_ordinal === null) {
          return Effect.succeed({
            threadId,
            status: row.status,
            minContinuationOrdinal: null,
            contentHash: row.content_hash,
          });
        }
        if (
          typeof row.min_continuation_ordinal === "number" &&
          Number.isFinite(row.min_continuation_ordinal)
        ) {
          return Effect.succeed({
            threadId,
            status: row.status,
            minContinuationOrdinal: row.min_continuation_ordinal,
            contentHash: row.content_hash,
          });
        }
        return Effect.fail(
          new LegacyContinuationPolicyError({
            threadId,
            message: "旧版导入对话的上下文边界记录无效，已阻止向模型发送历史记录。",
          }),
        );
      },
    ),
  );
};

export const readLegacyContinuationMinOrdinal = (
  sql: SqlClient.SqlClient,
  threadId: ThreadId,
): Effect.Effect<number | null, LegacyContinuationPolicyError> =>
  readLegacyContinuationPolicySnapshot(sql, threadId).pipe(
    Effect.map((snapshot) => (snapshot === null ? null : snapshot.minContinuationOrdinal)),
  );

export const applyLegacyContinuationPolicy = <E>(input: {
  readonly threadId: ThreadId;
  readonly items: ReadonlyArray<OrchestrationV2TurnItem>;
  readonly getLegacyContinuationMinOrdinal?:
    | ((threadId: ThreadId) => Effect.Effect<number | null, E>)
    | undefined;
  readonly onMissingPolicyProvider: (threadId: ThreadId) => E;
}): Effect.Effect<ReadonlyArray<OrchestrationV2TurnItem>, E> => {
  if (!isXtworkLegacyImportedThreadId(input.threadId)) {
    return Effect.succeed(input.items);
  }
  if (!input.items.some((item) => item.runId === null)) {
    return Effect.succeed(input.items);
  }
  if (!input.getLegacyContinuationMinOrdinal) {
    return Effect.fail(input.onMissingPolicyProvider(input.threadId));
  }
  return input
    .getLegacyContinuationMinOrdinal(input.threadId)
    .pipe(Effect.map((minOrdinal) => filterLegacyContinuationTurnItems(input.items, minOrdinal)));
};
