import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  MAX_DIAGNOSTIC_BUNDLE_BYTES,
  type FeedbackRecentThread,
  type SessionDiagnosticFilePreview,
  type SessionDiagnosticPreview,
} from "@t3tools/shared/xtworkFeedback";
import * as ByteSize from "effect/ByteSize";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import { redactJsonValue, redactSensitiveText } from "./feedbackRedactor.ts";

const DEFAULT_RECENT_THREADS_LIMIT = 25;
const MAX_RECENT_THREADS_LIMIT = 100;
const MAX_MESSAGES = 200;
const MAX_TURN_ITEMS = 400;
const MAX_RUNS = 50;
const MAX_PROVIDER_SESSIONS = 20;
const MAX_PI_SESSION_BYTES = 512 * 1024;
const MAX_PI_HEADER_BYTES = 4 * 1024;
const MAX_PI_SCAN_FILES = 200;
const MAX_PI_SCAN_DEPTH = 3;
const MAX_LOG_BYTES = 160 * 1024;
const MAX_LOG_LINES = 400;
const MAX_PREVIEW_CHARS = 2000;
const SAFE_THREAD_ID_PATTERN = /^[A-Za-z0-9._:@-]{1,200}$/u;

const defaultNodePlatformLayer = Layer.merge(NodeFileSystem.layer, NodePath.layer);

export class FeedbackSessionExportError extends Schema.TaggedError<
  FeedbackSessionExportError,
  { readonly brand: unique symbol }
>()(
  "FeedbackSessionExportError",
  {
    message: Schema.String,
  },
) {}

export interface ExportRedactedSessionBundleOptions {
  readonly sql: SqlClient.SqlClient;
  readonly baseDir: string;
  readonly logsDir: string;
  readonly threadId: string;
  readonly includeConversationText: boolean;
  readonly appVersion: string;
  readonly nowIso?: string;
}

export interface ExportedRedactedSessionBundle {
  readonly preview: SessionDiagnosticPreview;
  readonly gzippedBytes: Uint8Array;
  readonly files: Readonly<Record<string, string>>;
}

interface V2ThreadRow {
  readonly thread_id: string;
  readonly project_id: string;
  readonly title: string;
  readonly default_provider: string;
  readonly runtime_mode: string;
  readonly interaction_mode: string;
  readonly active_provider_thread_id: string | null;
  readonly created_at: string;
  readonly updated_at: string;
  readonly archived_at: string | null;
  readonly deleted_at: string | null;
  readonly payload_json: string;
}

interface LegacyThreadRow {
  readonly thread_id: string;
  readonly project_id: string;
  readonly title: string;
  readonly model: string;
  readonly created_at: string;
  readonly updated_at: string;
  readonly deleted_at: string | null;
}

interface LegacyThreadSessionRow {
  readonly thread_id: string;
  readonly status: string;
  readonly provider_name: string | null;
  readonly provider_session_id: string | null;
  readonly provider_thread_id: string | null;
  readonly last_error: string | null;
  readonly updated_at: string;
}

interface LegacyMessageRow {
  readonly message_id: string;
  readonly thread_id: string;
  readonly turn_id: string | null;
  readonly role: string;
  readonly text: string;
  readonly is_streaming: number;
  readonly created_at: string;
  readonly updated_at: string;
}

interface V2RunRow {
  readonly run_id: string;
  readonly thread_id: string;
  readonly ordinal: number;
  readonly provider: string;
  readonly provider_thread_id: string | null;
  readonly status: string;
  readonly requested_at: string;
  readonly completed_at: string | null;
  readonly payload_json: string;
}

interface V2ProviderSessionRow {
  readonly provider_session_id: string;
  readonly thread_id: string | null;
  readonly provider: string;
  readonly status: string;
  readonly model: string | null;
  readonly updated_at: string;
  readonly payload_json: string;
}

interface V2ProviderThreadRow {
  readonly provider_thread_id: string;
  readonly thread_id: string | null;
  readonly provider: string;
  readonly provider_session_id: string | null;
  readonly status: string;
  readonly updated_at: string;
  readonly payload_json: string;
}

interface V2MessageRow {
  readonly message_id: string;
  readonly thread_id: string;
  readonly run_id: string | null;
  readonly node_id: string | null;
  readonly role: string;
  readonly streaming: number;
  readonly created_at: string;
  readonly updated_at: string;
  readonly payload_json: string;
}

interface V2TurnItemRow {
  readonly turn_item_id: string;
  readonly thread_id: string;
  readonly run_id: string | null;
  readonly node_id: string | null;
  readonly provider_thread_id: string | null;
  readonly provider_turn_id: string | null;
  readonly parent_item_id: string | null;
  readonly ordinal: number;
  readonly type: string;
  readonly status: string;
  readonly updated_at: string;
  readonly payload_json: string;
}

interface CandidateFile {
  readonly filePath: string;
  readonly fileName: string;
  readonly mtimeMs: number;
  readonly size: number;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseJsonSafe(raw: string | null | undefined): unknown {
  if (typeof raw !== "string" || raw.trim().length === 0) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

function stringifyPretty(value: unknown): string {
  return JSON.stringify(value, null, 2);
}

function stringifyCompact(value: unknown): string {
  return JSON.stringify(value);
}

function hasErrorPayload(payload: unknown): boolean {
  if (!isPlainRecord(payload)) return false;
  const status = typeof payload.status === "string" ? payload.status.toLowerCase() : "";
  if (status === "failed" || status === "error" || status === "errored") return true;
  for (const key of ["error", "lastError", "errorMessage", "failure", "failureMessage"]) {
    const val = payload[key];
    if (typeof val === "string" && val.trim().length > 0) return true;
    if (isPlainRecord(val) && Object.keys(val).length > 0) return true;
  }
  return false;
}

function isErrorStatus(status: string | null | undefined): boolean {
  if (!status) return false;
  const lower = status.toLowerCase();
  return lower === "failed" || lower === "error" || lower === "errored";
}

function normalizeValidThreadId(raw: string): string | null {
  const trimmed = raw.trim();
  if (!SAFE_THREAD_ID_PATTERN.test(trimmed)) return null;
  if (trimmed.includes("..") || trimmed.includes("/") || trimmed.includes("\\")) return null;
  return trimmed;
}

function addCandidateId(target: Set<string>, value: unknown): void {
  if (typeof value !== "string") return;
  const trimmed = value.trim();
  if (trimmed.length < 3 || trimmed.length > 200) return;
  if (trimmed.includes("/") || trimmed.includes("\\") || trimmed.includes("..")) return;
  target.add(trimmed);
}

function extractSessionIdsFromPayload(payload: unknown, target: Set<string>): void {
  if (!isPlainRecord(payload)) return;
  for (const key of [
    "providerSessionId",
    "provider_session_id",
    "providerThreadId",
    "provider_thread_id",
    "activeProviderThreadId",
    "active_provider_thread_id",
    "sessionId",
    "session_id",
    "nativeThreadId",
    "nativeSessionId",
  ]) {
    addCandidateId(target, payload[key]);
  }
}

function extractModelFromRecord(payload: unknown): string | undefined {
  if (!isPlainRecord(payload)) return undefined;
  if (typeof payload.model === "string" && payload.model.trim().length > 0) {
    return payload.model.trim();
  }
  if (isPlainRecord(payload.modelSelection) && typeof payload.modelSelection.model === "string") {
    const trimmed = payload.modelSelection.model.trim();
    if (trimmed.length > 0) return trimmed;
  }
  return undefined;
}

function concatChunks(chunks: ReadonlyArray<Uint8Array>): Uint8Array {
  let total = 0;
  for (const chunk of chunks) {
    total += chunk.byteLength;
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

const readFileSlice = Effect.fnUntraced(function* (
  fs: FileSystem.FileSystem,
  filePath: string,
  offset: number,
  maxBytes: number,
) {
  const chunks = yield* fs
    .stream(filePath, {
      offset: ByteSize.bytes(offset),
      bytesToRead: ByteSize.bytes(maxBytes),
    })
    .pipe(
      Stream.runCollect,
      Effect.orElseSucceed(() => [] as Array<Uint8Array>),
    );
  return concatChunks(chunks);
});

const readBoundedTailText = Effect.fnUntraced(function* (
  fs: FileSystem.FileSystem,
  filePath: string,
  fileSize: number,
  maxBytes: number,
) {
  const startOffset = Math.max(0, fileSize - maxBytes);
  const bytes = yield* readFileSlice(fs, filePath, startOffset, maxBytes);
  let text = new TextDecoder().decode(bytes);
  if (startOffset > 0) {
    const firstNewline = text.indexOf("\n");
    if (firstNewline >= 0) {
      text = text.slice(firstNewline + 1);
    }
  }
  return text;
});

const listFilesRecursiveBounded = Effect.fnUntraced(function* (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  rootDir: string,
  maxDepth: number,
  maxFiles: number,
  predicate: (name: string) => boolean,
) {
  const results: Array<CandidateFile> = [];
  const exists = yield* fs.exists(rootDir).pipe(Effect.orElseSucceed(() => false));
  if (!exists) return results;

  const queue: Array<{ readonly dir: string; readonly depth: number }> = [{ dir: rootDir, depth: 0 }];

  while (queue.length > 0 && results.length < maxFiles) {
    const next = queue.shift();
    if (!next) break;
    const entries = yield* fs
      .readDirectoryEntries(next.dir)
      .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<FileSystem.DirectoryEntry>));

    for (const entry of entries) {
      if (results.length >= maxFiles) break;
      const fullPath = path.join(next.dir, entry.name);
      if (entry.type === "Directory") {
        if (next.depth < maxDepth) {
          queue.push({ dir: fullPath, depth: next.depth + 1 });
        }
        continue;
      }
      if (entry.type === "File" && predicate(entry.name)) {
        const stat = yield* fs.stat(fullPath).pipe(Effect.option);
        if (Option.isSome(stat) && stat.value.type === "File") {
          const mtimeMs = Option.isSome(stat.value.mtime) ? stat.value.mtime.value.getTime() : 0;
          results.push({
            filePath: fullPath,
            fileName: entry.name,
            mtimeMs,
            size: Number(stat.value.size),
          });
        }
      }
    }
  }

  results.sort((left, right) => right.mtimeMs - left.mtimeMs || left.filePath.localeCompare(right.filePath));
  return results;
});

function filenameMatchesSessionIds(fileName: string, sessionIds: ReadonlySet<string>): boolean {
  for (const id of sessionIds) {
    if (fileName.includes(id)) return true;
  }
  return false;
}

function headerMatchesSessionIds(headerText: string, sessionIds: ReadonlySet<string>): boolean {
  const firstLine = headerText.split(/\r?\n/u)[0]?.trim();
  if (!firstLine) return false;
  const parsed = parseJsonSafe(firstLine);
  if (!isPlainRecord(parsed)) return false;
  for (const key of ["id", "sessionId", "session_id", "providerSessionId", "threadId"]) {
    const val = parsed[key];
    if (typeof val === "string" && sessionIds.has(val.trim())) {
      return true;
    }
  }
  return false;
}

const findAndReadMatchingPiSession = Effect.fnUntraced(function* (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  baseDir: string,
  sessionIds: ReadonlySet<string>,
  includeConversationText: boolean,
) {
  if (sessionIds.size === 0) {
    return { found: false as const, text: undefined, redactedCount: 0 };
  }
  const sessionsDir = path.join(baseDir, "runtime", "pi", "sessions");
  const candidates = yield* listFilesRecursiveBounded(
    fs,
    path,
    sessionsDir,
    MAX_PI_SCAN_DEPTH,
    MAX_PI_SCAN_FILES,
    (name) => name.endsWith(".jsonl"),
  );

  let matched: CandidateFile | undefined = candidates.find((candidate) =>
    filenameMatchesSessionIds(candidate.fileName, sessionIds),
  );

  if (!matched) {
    for (const candidate of candidates) {
      const headerBytes = yield* readFileSlice(fs, candidate.filePath, 0, MAX_PI_HEADER_BYTES);
      const headerText = new TextDecoder().decode(headerBytes);
      if (headerMatchesSessionIds(headerText, sessionIds)) {
        matched = candidate;
        break;
      }
    }
  }

  if (!matched) {
    return { found: false as const, text: undefined, redactedCount: 0 };
  }

  const rawTail = yield* readBoundedTailText(fs, matched.filePath, matched.size, MAX_PI_SESSION_BYTES);
  const lines = rawTail.split(/\r?\n/u);
  const redactedLines: Array<string> = [];
  let redactedCount = 0;

  for (const line of lines) {
    if (line.trim().length === 0) continue;
    const parsed = parseJsonSafe(line);
    if (typeof parsed === "string") {
      const redacted = redactSensitiveText(line);
      redactedCount += redacted.redactedCount;
      redactedLines.push(redacted.text);
    } else {
      const redacted = redactJsonValue(parsed, { includeConversationText });
      redactedCount += redacted.redactedCount;
      redactedLines.push(stringifyCompact(redacted.value));
    }
  }

  return {
    found: true as const,
    text: redactedLines.join("\n"),
    redactedCount,
  };
});

function isDiagnosticLogFilename(name: string): boolean {
  const lower = name.toLowerCase();
  return (
    lower.endsWith(".log") ||
    lower.endsWith(".jsonl") ||
    lower.endsWith(".ndjson") ||
    lower.includes("trace")
  );
}

const readRedactedLogsTail = Effect.fnUntraced(function* (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  logsDir: string,
) {
  const candidates = yield* listFilesRecursiveBounded(
    fs,
    path,
    logsDir,
    1,
    100,
    isDiagnosticLogFilename,
  );
  const latest = candidates[0];
  if (!latest) {
    return { text: "", lineCount: 0, redactedCount: 0 };
  }
  const rawTail = yield* readBoundedTailText(fs, latest.filePath, latest.size, MAX_LOG_BYTES);
  const allLines = rawTail.split(/\r?\n/u);
  while (allLines.length > 0 && allLines[allLines.length - 1] === "") {
    allLines.pop();
  }
  const boundedLines = allLines.slice(-MAX_LOG_LINES);
  const joined = boundedLines.join("\n");
  const redacted = redactSensitiveText(joined);
  return {
    text: redacted.text,
    lineCount: boundedLines.length,
    redactedCount: redacted.redactedCount,
  };
});

const gzipUtf8 = Effect.fnUntraced(function* (text: string) {
  const encoded = new Uint8Array(new TextEncoder().encode(text));
  return yield* Effect.tryPromise({
    try: async () => {
      const compressedStream = new Blob([encoded])
        .stream()
        .pipeThrough(new CompressionStream("gzip"));
      const arrayBuffer = await new Response(compressedStream).arrayBuffer();
      return new Uint8Array(arrayBuffer);
    },
    catch: (cause) =>
      new FeedbackSessionExportError({
        message:
          cause instanceof Error ? cause.message : "Failed to compress diagnostic bundle.",
      }),
  });
});

function truncatePreview(content: string): string {
  if (content.length <= MAX_PREVIEW_CHARS) return content;
  return `${content.slice(0, MAX_PREVIEW_CHARS - 3)}...`;
}

function buildFilePreviews(
  files: Readonly<Record<string, string>>,
): ReadonlyArray<SessionDiagnosticFilePreview> {
  const encoder = new TextEncoder();
  const previews: Array<SessionDiagnosticFilePreview> = [];
  for (const [name, content] of Object.entries(files)) {
    previews.push({
      name,
      bytes: encoder.encode(content).byteLength,
      preview: truncatePreview(content),
    });
  }
  return previews;
}

function trimTextTailHalf(text: string): string {
  if (text.length <= 256) return "";
  const half = text.slice(Math.floor(text.length / 2));
  const newline = half.indexOf("\n");
  return newline >= 0 ? half.slice(newline + 1) : half;
}

export const listRecentThreadsForFeedback = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  limit: number = DEFAULT_RECENT_THREADS_LIMIT,
): Effect.fn.Return<ReadonlyArray<FeedbackRecentThread>> {
  const boundedLimit = Math.max(1, Math.min(MAX_RECENT_THREADS_LIMIT, Math.trunc(limit)));

  const v2Rows = yield* sql<Pick<V2ThreadRow, "thread_id" | "title" | "default_provider" | "updated_at" | "payload_json">>`
    SELECT thread_id, title, default_provider, updated_at, payload_json
    FROM orchestration_v2_projection_threads
    WHERE deleted_at IS NULL
    ORDER BY updated_at DESC
    LIMIT ${boundedLimit}
  `.pipe(Effect.orElseSucceed(() => null));

  if (v2Rows !== null && v2Rows.length > 0) {
    const items = yield* Effect.forEach(
      v2Rows,
      Effect.fnUntraced(function* (row) {
        const latestRun = yield* sql<Pick<V2RunRow, "status" | "payload_json">>`
          SELECT status, payload_json
          FROM orchestration_v2_projection_runs
          WHERE thread_id = ${row.thread_id}
          ORDER BY ordinal DESC
          LIMIT 1
        `.pipe(Effect.orElseSucceed(() => []));

        const latest = latestRun[0];
        const hasError =
          isErrorStatus(latest?.status) ||
          hasErrorPayload(parseJsonSafe(latest?.payload_json)) ||
          hasErrorPayload(parseJsonSafe(row.payload_json));

        const redactedTitle = redactSensitiveText(row.title).text;
        return {
          threadId: row.thread_id,
          title: redactedTitle,
          provider: row.default_provider,
          updatedAt: row.updated_at,
          ...(hasError ? { hasError: true } : {}),
        } satisfies FeedbackRecentThread;
      }),
    );
    return items;
  }

  const legacyRows = yield* sql<Pick<LegacyThreadRow, "thread_id" | "title" | "model" | "updated_at">>`
    SELECT thread_id, title, model, updated_at
    FROM projection_threads
    WHERE deleted_at IS NULL
    ORDER BY updated_at DESC
    LIMIT ${boundedLimit}
  `.pipe(Effect.orElseSucceed(() => []));

  if (legacyRows.length === 0) return [];

  return yield* Effect.forEach(
    legacyRows,
    Effect.fnUntraced(function* (row) {
      const sessions = yield* sql<Pick<LegacyThreadSessionRow, "provider_name" | "status" | "last_error">>`
        SELECT provider_name, status, last_error
        FROM projection_thread_sessions
        WHERE thread_id = ${row.thread_id}
        LIMIT 1
      `.pipe(Effect.orElseSucceed(() => []));
      const session = sessions[0];
      const hasError =
        isErrorStatus(session?.status) ||
        (typeof session?.last_error === "string" && session.last_error.trim().length > 0);
      return {
        threadId: row.thread_id,
        title: redactSensitiveText(row.title).text,
        provider: session?.provider_name?.trim() || row.model || "unknown",
        updatedAt: row.updated_at,
        ...(hasError ? { hasError: true } : {}),
      } satisfies FeedbackRecentThread;
    }),
  );
});

const exportRedactedSessionBundleInternal = Effect.fnUntraced(function* (
  options: ExportRedactedSessionBundleOptions,
): Effect.fn.Return<
  ExportedRedactedSessionBundle,
  FeedbackSessionExportError,
  FileSystem.FileSystem | Path.Path
> {
  const threadId = normalizeValidThreadId(options.threadId);
  if (!threadId) {
    return yield* new FeedbackSessionExportError({
      message: "无效的会话 ID。",
    });
  }

  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const nowIso = options.nowIso ?? DateTime.formatIso(yield* DateTime.now);
  const { sql, includeConversationText } = options;

  const v2ThreadRows = yield* sql<V2ThreadRow>`
    SELECT
      thread_id,
      project_id,
      title,
      default_provider,
      runtime_mode,
      interaction_mode,
      active_provider_thread_id,
      created_at,
      updated_at,
      archived_at,
      deleted_at,
      payload_json
    FROM orchestration_v2_projection_threads
    WHERE thread_id = ${threadId}
    LIMIT 1
  `.pipe(Effect.orElseSucceed(() => []));

  const v2RunsDesc = yield* sql<V2RunRow>`
    SELECT
      run_id,
      thread_id,
      ordinal,
      provider,
      provider_thread_id,
      status,
      requested_at,
      completed_at,
      payload_json
    FROM orchestration_v2_projection_runs
    WHERE thread_id = ${threadId}
    ORDER BY ordinal DESC
    LIMIT ${MAX_RUNS}
  `.pipe(Effect.orElseSucceed(() => []));

  const v2ProviderSessions = yield* sql<V2ProviderSessionRow>`
    SELECT
      provider_session_id,
      thread_id,
      provider,
      status,
      model,
      updated_at,
      payload_json
    FROM orchestration_v2_projection_provider_sessions
    WHERE thread_id = ${threadId}
    ORDER BY updated_at DESC
    LIMIT ${MAX_PROVIDER_SESSIONS}
  `.pipe(Effect.orElseSucceed(() => []));

  const v2ProviderThreads = yield* sql<V2ProviderThreadRow>`
    SELECT
      provider_thread_id,
      thread_id,
      provider,
      provider_session_id,
      status,
      updated_at,
      payload_json
    FROM orchestration_v2_projection_provider_threads
    WHERE thread_id = ${threadId}
    ORDER BY updated_at DESC
    LIMIT ${MAX_PROVIDER_SESSIONS}
  `.pipe(Effect.orElseSucceed(() => []));

  const v2MessagesDesc = yield* sql<V2MessageRow>`
    SELECT
      message_id,
      thread_id,
      run_id,
      node_id,
      role,
      streaming,
      created_at,
      updated_at,
      payload_json
    FROM orchestration_v2_projection_messages
    WHERE thread_id = ${threadId}
    ORDER BY created_at DESC, message_id DESC
    LIMIT ${MAX_MESSAGES}
  `.pipe(Effect.orElseSucceed(() => []));

  const v2TurnItemsDesc = yield* sql<V2TurnItemRow>`
    SELECT
      turn_item_id,
      thread_id,
      run_id,
      node_id,
      provider_thread_id,
      provider_turn_id,
      parent_item_id,
      ordinal,
      type,
      status,
      updated_at,
      payload_json
    FROM orchestration_v2_projection_turn_items
    WHERE thread_id = ${threadId}
    ORDER BY ordinal DESC, turn_item_id DESC
    LIMIT ${MAX_TURN_ITEMS}
  `.pipe(Effect.orElseSucceed(() => []));

  let legacyThread: LegacyThreadRow | undefined;
  let legacySession: LegacyThreadSessionRow | undefined;
  let legacyMessages: Array<LegacyMessageRow> = [];

  if (v2ThreadRows.length === 0) {
    const legacyThreads = yield* sql<LegacyThreadRow>`
      SELECT thread_id, project_id, title, model, created_at, updated_at, deleted_at
      FROM projection_threads
      WHERE thread_id = ${threadId}
      LIMIT 1
    `.pipe(Effect.orElseSucceed(() => []));
    legacyThread = legacyThreads[0];

    if (legacyThread) {
      const sessions = yield* sql<LegacyThreadSessionRow>`
        SELECT
          thread_id,
          status,
          provider_name,
          provider_session_id,
          provider_thread_id,
          last_error,
          updated_at
        FROM projection_thread_sessions
        WHERE thread_id = ${threadId}
        LIMIT 1
      `.pipe(Effect.orElseSucceed(() => []));
      legacySession = sessions[0];

      const messagesDesc = yield* sql<LegacyMessageRow>`
        SELECT message_id, thread_id, turn_id, role, text, is_streaming, created_at, updated_at
        FROM projection_thread_messages
        WHERE thread_id = ${threadId}
        ORDER BY created_at DESC, message_id DESC
        LIMIT ${MAX_MESSAGES}
      `.pipe(Effect.orElseSucceed(() => []));
      legacyMessages = [...messagesDesc].reverse();
    }
  }

  const v2Thread = v2ThreadRows[0];
  if (
    !v2Thread &&
    !legacyThread &&
    v2RunsDesc.length === 0 &&
    v2ProviderSessions.length === 0 &&
    v2MessagesDesc.length === 0 &&
    v2TurnItemsDesc.length === 0
  ) {
    return yield* new FeedbackSessionExportError({
      message: `找不到指定的会话：${threadId}`,
    });
  }

  const candidateSessionIds = new Set<string>();
  const v2ThreadPayload = parseJsonSafe(v2Thread?.payload_json);
  addCandidateId(candidateSessionIds, v2Thread?.active_provider_thread_id);
  extractSessionIdsFromPayload(v2ThreadPayload, candidateSessionIds);

  const runs = [...v2RunsDesc].reverse().map((row) => {
    const payload = parseJsonSafe(row.payload_json);
    addCandidateId(candidateSessionIds, row.provider_thread_id);
    extractSessionIdsFromPayload(payload, candidateSessionIds);
    return {
      runId: row.run_id,
      threadId: row.thread_id,
      ordinal: row.ordinal,
      provider: row.provider,
      providerThreadId: row.provider_thread_id,
      status: row.status,
      requestedAt: row.requested_at,
      completedAt: row.completed_at,
      payload,
    };
  });

  const providerSessions = v2ProviderSessions.map((row) => {
    const payload = parseJsonSafe(row.payload_json);
    addCandidateId(candidateSessionIds, row.provider_session_id);
    extractSessionIdsFromPayload(payload, candidateSessionIds);
    return {
      providerSessionId: row.provider_session_id,
      threadId: row.thread_id,
      provider: row.provider,
      status: row.status,
      model: row.model,
      updatedAt: row.updated_at,
      payload,
    };
  });

  for (const row of v2ProviderThreads) {
    addCandidateId(candidateSessionIds, row.provider_thread_id);
    addCandidateId(candidateSessionIds, row.provider_session_id);
    extractSessionIdsFromPayload(parseJsonSafe(row.payload_json), candidateSessionIds);
  }

  if (legacySession) {
    addCandidateId(candidateSessionIds, legacySession.provider_session_id);
    addCandidateId(candidateSessionIds, legacySession.provider_thread_id);
  }

  const rawMessages =
    v2MessagesDesc.length > 0
      ? [...v2MessagesDesc].reverse().map((row) => ({
          messageId: row.message_id,
          threadId: row.thread_id,
          runId: row.run_id,
          nodeId: row.node_id,
          role: row.role,
          streaming: row.streaming === 1,
          createdAt: row.created_at,
          updatedAt: row.updated_at,
          payload: parseJsonSafe(row.payload_json),
        }))
      : legacyMessages.map((row) => ({
          messageId: row.message_id,
          threadId: row.thread_id,
          turnId: row.turn_id,
          role: row.role,
          streaming: row.is_streaming === 1,
          createdAt: row.created_at,
          updatedAt: row.updated_at,
          text: row.text,
        }));

  const rawTurnItems = [...v2TurnItemsDesc].reverse().map((row) => ({
    turnItemId: row.turn_item_id,
    threadId: row.thread_id,
    runId: row.run_id,
    nodeId: row.node_id,
    providerThreadId: row.provider_thread_id,
    providerTurnId: row.provider_turn_id,
    parentItemId: row.parent_item_id,
    ordinal: row.ordinal,
    type: row.type,
    status: row.status,
    updatedAt: row.updated_at,
    payload: parseJsonSafe(row.payload_json),
  }));

  const threadObject = v2Thread
    ? {
        threadId: v2Thread.thread_id,
        projectId: v2Thread.project_id,
        title: v2Thread.title,
        defaultProvider: v2Thread.default_provider,
        runtimeMode: v2Thread.runtime_mode,
        interactionMode: v2Thread.interaction_mode,
        activeProviderThreadId: v2Thread.active_provider_thread_id,
        createdAt: v2Thread.created_at,
        updatedAt: v2Thread.updated_at,
        archivedAt: v2Thread.archived_at,
        deletedAt: v2Thread.deleted_at,
        payload: v2ThreadPayload,
      }
    : legacyThread
      ? {
          threadId: legacyThread.thread_id,
          projectId: legacyThread.project_id,
          title: legacyThread.title,
          defaultProvider: legacySession?.provider_name ?? "unknown",
          model: legacyThread.model,
          createdAt: legacyThread.created_at,
          updatedAt: legacyThread.updated_at,
          deletedAt: legacyThread.deleted_at,
          session: legacySession ?? null,
        }
      : { threadId, title: threadId };

  const redactedThreadResult = redactJsonValue(
    {
      thread: threadObject,
      runs,
      providerSessions,
      messages: rawMessages,
      turnItems: rawTurnItems,
    },
    { includeConversationText },
  );

  const redactedRecord = isPlainRecord(redactedThreadResult.value)
    ? redactedThreadResult.value
    : {};
  const redactedThreadObj = isPlainRecord(redactedRecord.thread) ? redactedRecord.thread : {};
  const redactedRuns = Array.isArray(redactedRecord.runs) ? redactedRecord.runs : [];
  const redactedProviderSessions = Array.isArray(redactedRecord.providerSessions)
    ? redactedRecord.providerSessions
    : [];
  let redactedMessages = Array.isArray(redactedRecord.messages) ? [...redactedRecord.messages] : [];
  let redactedTurnItems = Array.isArray(redactedRecord.turnItems)
    ? [...redactedRecord.turnItems]
    : [];

  const piResult = yield* findAndReadMatchingPiSession(
    fs,
    path,
    options.baseDir,
    candidateSessionIds,
    includeConversationText,
  );
  const logsResult = yield* readRedactedLogsTail(fs, path, options.logsDir);

  let totalRedactedCount =
    redactedThreadResult.redactedCount + piResult.redactedCount + logsResult.redactedCount;

  const rawTitle =
    typeof redactedThreadObj.title === "string" && redactedThreadObj.title.trim().length > 0
      ? redactedThreadObj.title.trim()
      : threadId;
  const provider =
    (typeof redactedThreadObj.defaultProvider === "string" &&
    redactedThreadObj.defaultProvider.trim().length > 0
      ? redactedThreadObj.defaultProvider.trim()
      : undefined) ??
    v2ProviderSessions[0]?.provider ??
    v2RunsDesc[0]?.provider ??
    legacySession?.provider_name ??
    "unknown";

  const model =
    v2ProviderSessions.find((session) => typeof session.model === "string" && session.model.trim().length > 0)
      ?.model?.trim() ??
    extractModelFromRecord(v2ThreadPayload) ??
    legacyThread?.model;

  let logsText = logsResult.text;
  let logLineCount = logsResult.lineCount;
  let piSessionText = piResult.text;

  const buildBundleFiles = (): Record<string, string> => {
    const manifestRaw = {
      schemaVersion: 1,
      exportedAt: nowIso,
      appVersion: options.appVersion,
      platform,
      threadId,
      threadTitle: rawTitle,
      provider,
      ...(model ? { model } : {}),
      includeConversationText,
      messageCount: redactedMessages.length,
      turnItemCount: redactedTurnItems.length,
      piSessionFound: piResult.found,
      logLineCount,
      redactedCount: totalRedactedCount,
    };
    const t3ThreadJson = stringifyPretty({
      thread: redactedThreadObj,
      runs: redactedRuns,
      providerSessions: redactedProviderSessions,
      messages: redactedMessages,
      turnItems: redactedTurnItems,
    });
    return {
      "manifest.json": stringifyPretty(manifestRaw),
      "t3-thread.json": t3ThreadJson,
      ...(piSessionText !== undefined ? { "pi-session.jsonl": piSessionText } : {}),
      "logs-tail.txt": logsText,
    };
  };

  let files = buildBundleFiles();
  let gzippedBytes = yield* gzipUtf8(stringifyCompact({ schemaVersion: 1, files }));

  const MAX_TRIM_PASSES = 64;
  let trimPasses = 0;

  while (gzippedBytes.byteLength > MAX_DIAGNOSTIC_BUNDLE_BYTES) {
    trimPasses += 1;
    if (trimPasses > MAX_TRIM_PASSES) {
      return yield* new FeedbackSessionExportError({
        message: "诊断包压缩后仍超过 8 MiB 上限，无法导出。",
      });
    }
    if (logsText.length > 0) {
      logsText = trimTextTailHalf(logsText);
      logLineCount = logsText.length === 0 ? 0 : logsText.split("\n").length;
    } else if (redactedTurnItems.length > 0) {
      const keepCount =
        redactedTurnItems.length === 1 ? 0 : Math.floor(redactedTurnItems.length / 2);
      redactedTurnItems = keepCount === 0 ? [] : redactedTurnItems.slice(-keepCount);
    } else if (piSessionText !== undefined && piSessionText.length > 0) {
      piSessionText = trimTextTailHalf(piSessionText);
    } else if (redactedMessages.length > 0) {
      const keepCount =
        redactedMessages.length === 1 ? 0 : Math.floor(redactedMessages.length / 2);
      redactedMessages = keepCount === 0 ? [] : redactedMessages.slice(-keepCount);
    } else {
      return yield* new FeedbackSessionExportError({
        message: "诊断包压缩后仍超过 8 MiB 上限，无法导出。",
      });
    }
    files = buildBundleFiles();
    gzippedBytes = yield* gzipUtf8(stringifyCompact({ schemaVersion: 1, files }));
  }

  const filePreviews = buildFilePreviews(files);
  const totalBytes = filePreviews.reduce((sum, entry) => sum + entry.bytes, 0);

  const preview: SessionDiagnosticPreview = {
    threadId,
    threadTitle: rawTitle,
    provider,
    ...(model ? { model } : {}),
    messageCount: redactedMessages.length,
    turnItemCount: redactedTurnItems.length,
    piSessionFound: piResult.found,
    logLineCount,
    totalBytes,
    redactedCount: totalRedactedCount,
    includeConversationText,
    files: filePreviews,
  };

  return {
    preview,
    gzippedBytes,
    files,
  };
});

export const exportRedactedSessionBundle = Effect.fnUntraced(function* (
  options: ExportRedactedSessionBundleOptions,
): Effect.fn.Return<ExportedRedactedSessionBundle, FeedbackSessionExportError> {
  return yield* exportRedactedSessionBundleInternal(options).pipe(
    Effect.provide(defaultNodePlatformLayer),
  );
});
