// @effect-diagnostics nodeBuiltinImport:off globalTimers:off globalDate:off globalDateInEffect:off globalJsonInEffect:off effectTryWithoutCatch:off globalErrorInEffectCatch:off globalErrorInEffectFailure:off effectFnOpportunity:off deterministicKeys:off matchBooleanToIsSuccess:off
import { NAVIGATOR_MEMORY_TOOLS } from "@t3tools/shared/xtworkMcp";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { createHash, randomUUID } from "node:crypto";
import { ImError, imError, untrustedEnvelope, type MemoryScope, type TurnExecutionContext } from "./XtworkImSecurity.ts";
import { memoryScope, validateLeaderId, type XtworkImMemory } from "./XtworkImMemory.ts";

export const LEADER_MEMORY_CONTEXT_BUDGET_CHARS = 11_998;
export const LEADER_MEMORY_MAX_ENTRIES = 200;
export const LEADER_MEMORY_MAX_ENTRY_CHARS = 2_000;

export type LeaderMemoryOwner = "user" | "bot";
export type LeaderMemorySource = "manual" | "remember_command" | "auto" | "legacy_markdown";
export type LeaderMemoryActor = "user" | "bot";

export interface LeaderMemoryEntry {
  readonly id: string;
  readonly leaderId: string;
  readonly scope: string;
  readonly owner: LeaderMemoryOwner;
  readonly text: string;
  readonly source: LeaderMemorySource;
  readonly sourceThreadId: string | null;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface LeaderMemoryProjectedEntry extends LeaderMemoryEntry {
  readonly inContext: boolean;
}

export interface LeaderMemoryWireEntry {
  readonly id: string;
  readonly owner: LeaderMemoryOwner;
  readonly text: string;
  readonly updatedAt: string;
}

export interface LeaderMemoryBudgetView {
  readonly entries: ReadonlyArray<LeaderMemoryProjectedEntry>;
  readonly included: ReadonlyArray<LeaderMemoryProjectedEntry>;
  readonly omitted: ReadonlyArray<LeaderMemoryProjectedEntry>;
  readonly wireIncluded: ReadonlyArray<LeaderMemoryWireEntry>;
  readonly usedChars: number;
  readonly budgetChars: number;
  readonly maxEntries: number;
  readonly maxEntryChars: number;
}

interface MemoryRow {
  readonly id: string;
  readonly leaderId: string;
  readonly scope: string;
  readonly owner: string;
  readonly text: string;
  readonly source: string;
  readonly sourceThreadId: string | null;
  readonly createdAt: number;
  readonly updatedAt: number;
}

function normalizeOwner(value: string): LeaderMemoryOwner {
  return value === "user" ? "user" : "bot";
}

function normalizeSource(value: string): LeaderMemorySource {
  if (
    value === "manual" ||
    value === "remember_command" ||
    value === "auto" ||
    value === "legacy_markdown"
  ) {
    return value;
  }
  return "manual";
}

function rowToMemory(row: MemoryRow): LeaderMemoryEntry {
  return {
    id: row.id,
    leaderId: row.leaderId,
    scope: row.scope,
    owner: normalizeOwner(row.owner),
    text: row.text,
    source: normalizeSource(row.source),
    sourceThreadId: row.sourceThreadId ?? null,
    createdAt: Number(row.createdAt),
    updatedAt: Number(row.updatedAt),
  };
}

function normalizeMemoryText(text: string): string {
  return text.replace(/\r\n/g, "\n").trim();
}

function normalizeComparableText(text: string): string {
  return normalizeMemoryText(text).replace(/\s+/g, " ").toLowerCase();
}

export function parseRememberCommand(rawText: string): string | null {
  const trimmed = rawText.trim();
  const match = trimmed.match(/^(?:记住|remember)\s*[:：]\s*(.+)$/is);
  if (!match) return null;
  const fact = normalizeMemoryText(match[1] ?? "");
  return fact.length > 0 ? fact : null;
}

export function splitLegacyMarkdownToMemories(markdown: string): ReadonlyArray<string> {
  const trimmed = markdown.trim();
  if (!trimmed) return [];
  const blocks: string[] = [];
  let current: string[] = [];
  for (const rawLine of trimmed.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) {
      if (current.length > 0) {
        blocks.push(current.join("\n"));
        current = [];
      }
      continue;
    }
    if (/^[-*+]\s+/.test(line)) {
      if (current.length > 0) {
        blocks.push(current.join("\n"));
        current = [];
      }
      const item = line.replace(/^[-*+]\s+/, "").trim();
      if (item) blocks.push(item);
      continue;
    }
    if (/^#{1,6}\s+/.test(line)) {
      if (current.length > 0) {
        blocks.push(current.join("\n"));
        current = [];
      }
      continue;
    }
    current.push(line);
  }
  if (current.length > 0) blocks.push(current.join("\n"));
  const result: string[] = [];
  for (const block of blocks) {
    const clean = normalizeMemoryText(block);
    if (!clean) continue;
    if (clean.length <= LEADER_MEMORY_MAX_ENTRY_CHARS) {
      result.push(clean);
    } else {
      for (let i = 0; i < clean.length; i += LEADER_MEMORY_MAX_ENTRY_CHARS) {
        const slice = clean.slice(i, i + LEADER_MEMORY_MAX_ENTRY_CHARS).trim();
        if (slice) result.push(slice);
      }
    }
  }
  return result.slice(0, LEADER_MEMORY_MAX_ENTRIES);
}

export function projectLeaderMemoryBudget(
  entries: ReadonlyArray<LeaderMemoryEntry>,
  budgetChars = LEADER_MEMORY_CONTEXT_BUDGET_CHARS,
): LeaderMemoryBudgetView {
  const userEntries = entries
    .filter((entry) => entry.owner === "user")
    .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
  const botEntries = entries
    .filter((entry) => entry.owner !== "user")
    .sort(
      (a, b) =>
        b.updatedAt - a.updatedAt || b.createdAt - a.createdAt || b.id.localeCompare(a.id),
    );
  const ordered = [...userEntries, ...botEntries];
  const included: LeaderMemoryProjectedEntry[] = [];
  const omitted: LeaderMemoryProjectedEntry[] = [];
  const wireIncluded: LeaderMemoryWireEntry[] = [];
  let runningChars = 2;

  for (const entry of ordered) {
    const wire: LeaderMemoryWireEntry = {
      id: entry.id,
      owner: entry.owner,
      text: entry.text,
      updatedAt: new Date(entry.updatedAt).toISOString(),
    };
    const serialized = JSON.stringify(wire);
    const delta = serialized.length + (wireIncluded.length > 0 ? 1 : 0);
    if (runningChars + delta <= budgetChars) {
      wireIncluded.push(wire);
      included.push({ ...entry, inContext: true });
      runningChars += delta;
    } else {
      omitted.push({ ...entry, inContext: false });
    }
  }

  return {
    entries: [...included, ...omitted],
    included,
    omitted,
    wireIncluded,
    usedChars: JSON.stringify(wireIncluded).length,
    budgetChars,
    maxEntries: LEADER_MEMORY_MAX_ENTRIES,
    maxEntryChars: LEADER_MEMORY_MAX_ENTRY_CHARS,
  };
}

export function formatLeaderMemoryContextPrompt(input: {
  readonly leaderName: string;
  readonly role: string;
  readonly scope: string;
  readonly budget: LeaderMemoryBudgetView;
  readonly allowSilentAutoMemory: boolean;
  readonly imEnvelopeContext?: TurnExecutionContext;
}): string {
  const sections: string[] = [];
  const trimmedRole = input.role.trim();
  sections.push(
    trimmedRole
      ? `Navigator identity (${input.leaderName}):\n${trimmedRole}`
      : `Navigator identity: ${input.leaderName}`,
  );

  if (input.budget.wireIncluded.length > 0) {
    const payload = JSON.stringify(input.budget.wireIncluded);
    const body = input.imEnvelopeContext
      ? untrustedEnvelope(payload, input.imEnvelopeContext)
      : payload;
    sections.push(
      [
        `Navigator structured memory (scope=${input.scope}, ${input.budget.wireIncluded.length} included, ${input.budget.omitted.length} omitted by ${input.budget.budgetChars}-char budget):`,
        body,
      ].join("\n"),
    );
  }

  const rules = [
    'Entries with "owner": "user" are user-locked facts. Never edit, overwrite, or forget them.',
  ];
  if (input.allowSilentAutoMemory) {
    const { list, save, update, forget } = NAVIGATOR_MEMORY_TOOLS;
    rules.push(
      `When asked to remember something, call ${save}({text}) and confirm only after success. Use the tool name exposed by this session (for example, mcp__t3-code__${save}). If needed, search for the tool by name before reporting it unavailable.`,
      `Quietly save durable preferences, recurring goals, stable project conventions, and key facts. Use ${list}({}) to check existing entries, ${update}({id, text}) to correct a bot entry, and ${forget}({id}) to remove an obsolete bot entry.`,
      "Keep each saved memory concise (1-2 sentences), avoid duplicates, never store secrets, tokens, passwords, or transient one-off chatter, and do not interrupt your main answer just to announce saving unless the user asks.",
    );
  }
  sections.push(`Navigator memory rules:\n- ${rules.join("\n- ")}`);
  return sections.join("\n\n");
}

function normalizeScopeString(raw?: string): MemoryScope {
  const scope = memoryScope(raw ?? "private");
  if (scope === "role") {
    throw new Error("Structured memories require private or group scope.");
  }
  return scope;
}

export const makeLeaderMemoryStore = Effect.fnUntraced(function* (
  memoryFiles?: XtworkImMemory,
) {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`CREATE TABLE IF NOT EXISTS xtwork_leader_memories (
    id TEXT PRIMARY KEY,
    leader_id TEXT NOT NULL,
    scope TEXT NOT NULL DEFAULT 'private',
    owner TEXT NOT NULL CHECK(owner IN ('user','bot')),
    text TEXT NOT NULL,
    source TEXT NOT NULL DEFAULT 'manual',
    source_thread_id TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`;
  yield* sql`CREATE TABLE IF NOT EXISTS xtwork_leader_memory_migrations (
    leader_id TEXT NOT NULL,
    scope TEXT NOT NULL,
    migrated_at INTEGER NOT NULL,
    source_hash TEXT NOT NULL,
    PRIMARY KEY (leader_id, scope)
  )`;
  yield* sql`CREATE INDEX IF NOT EXISTS idx_xtwork_leader_memories_lookup
    ON xtwork_leader_memories(leader_id, scope, updated_at DESC)`;
  yield* sql`CREATE INDEX IF NOT EXISTS idx_xtwork_leader_memories_thread
    ON xtwork_leader_memories(source_thread_id, created_at DESC)`;

  const ensureMigrated = Effect.fnUntraced(function* (
    rawLeaderId: string,
    rawScope?: string,
  ) {
    const leaderId = validateLeaderId(rawLeaderId);
    const scope = normalizeScopeString(rawScope);
    const [marker] = yield* sql<{ readonly sourceHash: string }>`
      SELECT source_hash AS "sourceHash"
      FROM xtwork_leader_memory_migrations
      WHERE leader_id = ${leaderId} AND scope = ${scope}
      LIMIT 1
    `;
    if (marker || !memoryFiles) return 0;

    const legacyText = yield* Effect.tryPromise({
      try: () => memoryFiles.read(scope, undefined, leaderId),
      catch: imError,
    }).pipe(Effect.orElseSucceed(() => ""));

    const items = splitLegacyMarkdownToMemories(legacyText);
    const sourceHash = createHash("sha256").update(legacyText, "utf8").digest("hex").slice(0, 16);
    const now = Date.now();
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const [recheck] = yield* sql<{ readonly sourceHash: string }>`
          SELECT source_hash AS "sourceHash"
          FROM xtwork_leader_memory_migrations
          WHERE leader_id = ${leaderId} AND scope = ${scope}
          LIMIT 1
        `;
        if (recheck) return 0;
        let inserted = 0;
        for (let idx = 0; idx < items.length; idx += 1) {
          const text = items[idx]!;
          const id = `mem-${randomUUID().slice(0, 12)}`;
          const ts = now + idx;
          yield* sql`INSERT INTO xtwork_leader_memories (
            id, leader_id, scope, owner, text, source, source_thread_id, created_at, updated_at
          ) VALUES (
            ${id}, ${leaderId}, ${scope}, ${"user"}, ${text}, ${"legacy_markdown"}, ${null}, ${ts}, ${ts}
          )`;
          inserted += 1;
        }
        yield* sql`INSERT OR IGNORE INTO xtwork_leader_memory_migrations (
          leader_id, scope, migrated_at, source_hash
        ) VALUES (${leaderId}, ${scope}, ${now}, ${sourceHash})`;
        return inserted;
      }),
    );
  });

  const listRawMemories = (leaderId: string, scope: MemoryScope) =>
    sql<MemoryRow>`
      SELECT id, leader_id AS "leaderId", scope, owner, text, source,
        source_thread_id AS "sourceThreadId",
        created_at AS "createdAt", updated_at AS "updatedAt"
      FROM xtwork_leader_memories
      WHERE leader_id = ${leaderId} AND scope = ${scope}
      ORDER BY updated_at DESC, created_at DESC, id ASC
    `.pipe(Effect.map((rows) => rows.map(rowToMemory)));

  const listMemories = Effect.fnUntraced(function* (
    rawLeaderId: string,
    rawScope?: string,
  ) {
    const leaderId = validateLeaderId(rawLeaderId);
    const scope = normalizeScopeString(rawScope);
    yield* ensureMigrated(leaderId, scope);
    const rows = yield* listRawMemories(leaderId, scope);
    return projectLeaderMemoryBudget(rows);
  });

  const createMemory = Effect.fnUntraced(function* (input: {
    readonly leaderId: string;
    readonly scope?: string;
    readonly text: string;
    readonly actor: LeaderMemoryActor;
    readonly source?: LeaderMemorySource;
    readonly sourceThreadId?: string | null;
  }) {
    const leaderId = validateLeaderId(input.leaderId);
    const scope = normalizeScopeString(input.scope);
    const text = normalizeMemoryText(input.text);
    if (!text) {
      return yield* new ImError({ message: "记忆内容不能为空。", code: "INVALID_MEMORY" });
    }
    if (text.length > LEADER_MEMORY_MAX_ENTRY_CHARS) {
      return yield* new ImError({
        message: `单条记忆不能超过 ${LEADER_MEMORY_MAX_ENTRY_CHARS} 个字符。`,
        code: "MEMORY_TOO_LONG",
      });
    }
    yield* ensureMigrated(leaderId, scope);
    const owner: LeaderMemoryOwner = input.actor === "user" ? "user" : "bot";
    const source: LeaderMemorySource =
      input.source ?? (input.actor === "user" ? "manual" : "auto");
    const sourceThreadId = input.sourceThreadId ?? null;
    const comparable = normalizeComparableText(text);
    const now = Date.now();

    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const existing = yield* listRawMemories(leaderId, scope);
        const duplicate = existing.find(
          (entry) => normalizeComparableText(entry.text) === comparable,
        );
        if (duplicate) {
          if (duplicate.owner === "user" && input.actor === "bot") {
            return { entry: duplicate, deduped: true as const };
          }
          const nextOwner: LeaderMemoryOwner =
            input.actor === "user" ? "user" : duplicate.owner;
          const [updatedRow] = yield* sql<MemoryRow>`
            UPDATE xtwork_leader_memories
            SET owner = ${nextOwner},
                text = ${text},
                source = ${input.actor === "user" ? source : duplicate.source},
                source_thread_id = COALESCE(${sourceThreadId}, source_thread_id),
                updated_at = ${now}
            WHERE id = ${duplicate.id}
            RETURNING id, leader_id AS "leaderId", scope, owner, text, source,
              source_thread_id AS "sourceThreadId",
              created_at AS "createdAt", updated_at AS "updatedAt"
          `;
          return {
            entry: updatedRow ? rowToMemory(updatedRow) : duplicate,
            deduped: true as const,
          };
        }

        if (existing.length >= LEADER_MEMORY_MAX_ENTRIES) {
          if (input.actor === "bot") {
            const oldestBot = existing
              .filter((entry) => entry.owner === "bot")
              .sort((a, b) => a.updatedAt - b.updatedAt || a.createdAt - b.createdAt)[0];
            if (!oldestBot) {
              return yield* new ImError({
                message: `记忆条数已达上限（${LEADER_MEMORY_MAX_ENTRIES} 条）且全部为用户锁定记忆。`,
                code: "MEMORY_LIMIT_REACHED",
              });
            }
            yield* sql`DELETE FROM xtwork_leader_memories WHERE id = ${oldestBot.id}`;
          } else {
            return yield* new ImError({
              message: `记忆条数已达上限（${LEADER_MEMORY_MAX_ENTRIES} 条），请先删除旧记忆后再添加。`,
              code: "MEMORY_LIMIT_REACHED",
            });
          }
        }

        const id = `mem-${randomUUID().slice(0, 12)}`;
        const [insertedRow] = yield* sql<MemoryRow>`
          INSERT INTO xtwork_leader_memories (
            id, leader_id, scope, owner, text, source, source_thread_id, created_at, updated_at
          ) VALUES (
            ${id}, ${leaderId}, ${scope}, ${owner}, ${text}, ${source}, ${sourceThreadId}, ${now}, ${now}
          )
          RETURNING id, leader_id AS "leaderId", scope, owner, text, source,
            source_thread_id AS "sourceThreadId",
            created_at AS "createdAt", updated_at AS "updatedAt"
        `;
        return {
          entry: rowToMemory(insertedRow!),
          deduped: false as const,
        };
      }),
    );
  });

  const updateMemory = Effect.fnUntraced(function* (input: {
    readonly leaderId: string;
    readonly memoryId: string;
    readonly text: string;
    readonly actor: LeaderMemoryActor;
    readonly scope?: string;
  }) {
    const leaderId = validateLeaderId(input.leaderId);
    const scope = input.scope ? normalizeScopeString(input.scope) : undefined;
    const text = normalizeMemoryText(input.text);
    if (!text) {
      return yield* new ImError({ message: "记忆内容不能为空。", code: "INVALID_MEMORY" });
    }
    if (text.length > LEADER_MEMORY_MAX_ENTRY_CHARS) {
      return yield* new ImError({
        message: `单条记忆不能超过 ${LEADER_MEMORY_MAX_ENTRY_CHARS} 个字符。`,
        code: "MEMORY_TOO_LONG",
      });
    }
    const now = Date.now();
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const [existingRow] = yield* sql<MemoryRow>`
          SELECT id, leader_id AS "leaderId", scope, owner, text, source,
            source_thread_id AS "sourceThreadId",
            created_at AS "createdAt", updated_at AS "updatedAt"
          FROM xtwork_leader_memories
          WHERE id = ${input.memoryId} AND leader_id = ${leaderId}
          LIMIT 1
        `;
        if (!existingRow || (scope !== undefined && existingRow.scope !== scope)) {
          return yield* new ImError({ message: "找不到对应的记忆条目。", code: "MEMORY_NOT_FOUND" });
        }
        const existing = rowToMemory(existingRow);
        if (input.actor === "bot" && existing.owner === "user") {
          return yield* new ImError({
            message: "用户锁定的记忆不可由领航员修改或覆盖。",
            code: "USER_MEMORY_LOCKED",
          });
        }
        const nextOwner: LeaderMemoryOwner = input.actor === "user" ? "user" : existing.owner;
        const [updatedRow] = yield* sql<MemoryRow>`
          UPDATE xtwork_leader_memories
          SET text = ${text}, owner = ${nextOwner}, updated_at = ${now}
          WHERE id = ${existing.id} AND leader_id = ${leaderId}
          RETURNING id, leader_id AS "leaderId", scope, owner, text, source,
            source_thread_id AS "sourceThreadId",
            created_at AS "createdAt", updated_at AS "updatedAt"
        `;
        return rowToMemory(updatedRow!);
      }),
    );
  });

  const deleteMemory = Effect.fnUntraced(function* (input: {
    readonly leaderId: string;
    readonly memoryId: string;
    readonly actor: LeaderMemoryActor;
    readonly scope?: string;
  }) {
    const leaderId = validateLeaderId(input.leaderId);
    const scope = input.scope ? normalizeScopeString(input.scope) : undefined;
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const [existingRow] = yield* sql<MemoryRow>`
          SELECT id, leader_id AS "leaderId", scope, owner, text, source,
            source_thread_id AS "sourceThreadId",
            created_at AS "createdAt", updated_at AS "updatedAt"
          FROM xtwork_leader_memories
          WHERE id = ${input.memoryId} AND leader_id = ${leaderId}
          LIMIT 1
        `;
        if (!existingRow || (scope !== undefined && existingRow.scope !== scope)) {
          return yield* new ImError({ message: "找不到对应的记忆条目。", code: "MEMORY_NOT_FOUND" });
        }
        const existing = rowToMemory(existingRow);
        if (input.actor === "bot" && existing.owner === "user") {
          return yield* new ImError({
            message: "用户锁定的记忆不可由领航员删除。",
            code: "USER_MEMORY_LOCKED",
          });
        }
        yield* sql`DELETE FROM xtwork_leader_memories WHERE id = ${existing.id} AND leader_id = ${leaderId}`;
        return { deleted: true as const, id: existing.id };
      }),
    );
  });

  const listThreadReceipts = (threadId: string, limit = 12) =>
    sql<MemoryRow>`
      SELECT id, leader_id AS "leaderId", scope, owner, text, source,
        source_thread_id AS "sourceThreadId",
        created_at AS "createdAt", updated_at AS "updatedAt"
      FROM xtwork_leader_memories
      WHERE source_thread_id = ${threadId}
        AND source IN ('auto', 'remember_command')
      ORDER BY updated_at DESC, created_at DESC
      LIMIT ${Math.max(1, Math.min(limit, 50))}
    `.pipe(Effect.map((rows) => rows.map(rowToMemory)));

  return {
    ensureMigrated,
    listMemories,
    createMemory,
    updateMemory,
    deleteMemory,
    listThreadReceipts,
  };
});

export type LeaderMemoryStore = Effect.Success<ReturnType<typeof makeLeaderMemoryStore>>;
