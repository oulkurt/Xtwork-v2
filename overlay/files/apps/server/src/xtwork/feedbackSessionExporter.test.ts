import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { MAX_DIAGNOSTIC_BUNDLE_BYTES } from "@t3tools/shared/xtworkFeedback";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import {
  exportRedactedSessionBundle,
  listRecentThreadsForFeedback,
} from "./feedbackSessionExporter.ts";

const withFreshSqlite = <A, E, R>(
  effect: Effect.Effect<A, E, R | SqlClient.SqlClient>,
) => effect.pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" })));

const createV2Tables = Effect.fnUntraced(function* (sql: SqlClient.SqlClient) {
  yield* sql`
    CREATE TABLE orchestration_v2_projection_threads (
      thread_id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      title TEXT NOT NULL,
      default_provider TEXT NOT NULL,
      runtime_mode TEXT NOT NULL,
      interaction_mode TEXT NOT NULL,
      active_provider_thread_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      archived_at TEXT,
      deleted_at TEXT,
      payload_json TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE TABLE orchestration_v2_projection_runs (
      run_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      ordinal INTEGER NOT NULL,
      provider TEXT NOT NULL,
      provider_thread_id TEXT,
      status TEXT NOT NULL,
      requested_at TEXT NOT NULL,
      completed_at TEXT,
      payload_json TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE TABLE orchestration_v2_projection_provider_sessions (
      provider_session_id TEXT PRIMARY KEY,
      thread_id TEXT,
      provider TEXT NOT NULL,
      status TEXT NOT NULL,
      model TEXT,
      updated_at TEXT NOT NULL,
      payload_json TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE TABLE orchestration_v2_projection_messages (
      message_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      run_id TEXT,
      node_id TEXT,
      role TEXT NOT NULL,
      streaming INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      payload_json TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE TABLE orchestration_v2_projection_turn_items (
      turn_item_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      run_id TEXT,
      node_id TEXT,
      provider_thread_id TEXT,
      provider_turn_id TEXT,
      parent_item_id TEXT,
      ordinal INTEGER NOT NULL,
      type TEXT NOT NULL,
      status TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      payload_json TEXT NOT NULL
    )
  `;
});

const gunzipUtf8 = (bytes: Uint8Array) =>
  Effect.promise(async () => {
    const stream = new Blob([new Uint8Array(bytes)])
      .stream()
      .pipeThrough(new DecompressionStream("gzip"));
    return await new Response(stream).text();
  });

it.layer(NodeServices.layer)("feedbackSessionExporter", (it) => {
  it.effect("lists recent non-deleted threads ordered by updated_at DESC and flags failed runs", () =>
    withFreshSqlite(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* createV2Tables(sql);

        yield* sql`
          INSERT INTO orchestration_v2_projection_threads VALUES
          ('thread-ok', 'proj-1', 'Healthy thread', 'pi', 'auto', 'default', 'pt-ok', '2026-10-01T00:00:00Z', '2026-10-01T01:00:00Z', NULL, NULL, '{}'),
          ('thread-fail', 'proj-1', 'Failed in /Users/alice/app', 'pi', 'auto', 'default', 'pt-fail', '2026-10-01T00:00:00Z', '2026-10-01T02:00:00Z', NULL, NULL, '{}'),
          ('thread-deleted', 'proj-1', 'Deleted thread', 'pi', 'auto', 'default', NULL, '2026-10-01T00:00:00Z', '2026-10-01T03:00:00Z', NULL, '2026-10-01T03:00:00Z', '{}')
        `;
        yield* sql`
          INSERT INTO orchestration_v2_projection_runs VALUES
          ('run-1', 'thread-ok', 1, 'pi', 'pt-ok', 'completed', '2026-10-01T01:00:00Z', '2026-10-01T01:01:00Z', '{}'),
          ('run-2', 'thread-fail', 1, 'pi', 'pt-fail', 'failed', '2026-10-01T02:00:00Z', '2026-10-01T02:01:00Z', '{"error":"timeout"}')
        `;

        const threads = yield* listRecentThreadsForFeedback(sql, 10);
        expect(threads).toEqual([
          {
            threadId: "thread-fail",
            title: "Failed in ~/app",
            provider: "pi",
            updatedAt: "2026-10-01T02:00:00Z",
            hasError: true,
          },
          {
            threadId: "thread-ok",
            title: "Healthy thread",
            provider: "pi",
            updatedAt: "2026-10-01T01:00:00Z",
          },
        ]);
      }),
    ),
  );

  it.effect("falls back safely to legacy projection_threads when v2 tables are absent", () =>
    withFreshSqlite(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`
          CREATE TABLE projection_threads (
            thread_id TEXT PRIMARY KEY,
            project_id TEXT NOT NULL,
            title TEXT NOT NULL,
            model TEXT NOT NULL,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            deleted_at TEXT
          )
        `;
        yield* sql`
          CREATE TABLE projection_thread_sessions (
            thread_id TEXT PRIMARY KEY,
            status TEXT NOT NULL,
            provider_name TEXT,
            provider_session_id TEXT,
            provider_thread_id TEXT,
            last_error TEXT,
            updated_at TEXT NOT NULL
          )
        `;
        yield* sql`
          INSERT INTO projection_threads VALUES
          ('legacy-1', 'proj-1', 'Legacy bug', 'claude-sonnet', '2026-10-01T00:00:00Z', '2026-10-01T04:00:00Z', NULL)
        `;
        yield* sql`
          INSERT INTO projection_thread_sessions VALUES
          ('legacy-1', 'error', 'pi', 'ps-1', 'pt-1', 'boom', '2026-10-01T04:00:00Z')
        `;

        const threads = yield* listRecentThreadsForFeedback(sql, 5);
        expect(threads).toEqual([
          {
            threadId: "legacy-1",
            title: "Legacy bug",
            provider: "pi",
            updatedAt: "2026-10-01T04:00:00Z",
            hasError: true,
          },
        ]);
      }),
    ),
  );

  it.effect("exports only the target thread, matching Pi session, and redacted logs tail into valid gzip", () =>
    withFreshSqlite(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* createV2Tables(sql);

        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "xtwork-fb-export-" });
        const logsDir = path.join(baseDir, "logs");
        const piDir = path.join(baseDir, "runtime", "pi", "sessions", "--workspace--");
        yield* fs.makeDirectory(logsDir, { recursive: true });
        yield* fs.makeDirectory(piDir, { recursive: true });

        yield* sql`
          INSERT INTO orchestration_v2_projection_threads VALUES
          ('thread-target', 'proj-1', 'Crash in /Users/alice/repo', 'pi', 'auto', 'default', 'pi-sess-target-99', '2026-10-01T00:00:00Z', '2026-10-01T02:00:00Z', NULL, NULL, '{"model":"deepseek-chat"}'),
          ('thread-other', 'proj-1', 'Private unrelated thread', 'pi', 'auto', 'default', 'pi-sess-other-77', '2026-10-01T00:00:00Z', '2026-10-01T02:05:00Z', NULL, NULL, '{}')
        `;
        yield* sql`
          INSERT INTO orchestration_v2_projection_provider_sessions VALUES
          ('pi-sess-target-99', 'thread-target', 'pi', 'idle', 'deepseek-chat', '2026-10-01T02:00:00Z', '{"apiKey":"sk-ant-secret1234567890"}'),
          ('pi-sess-other-77', 'thread-other', 'pi', 'idle', 'claude-sonnet', '2026-10-01T02:05:00Z', '{"secret":"OTHER_THREAD_SECRET_DO_NOT_LEAK"}')
        `;
        yield* sql`
          INSERT INTO orchestration_v2_projection_messages VALUES
          ('m1', 'thread-target', 'r1', NULL, 'user', 0, '2026-10-01T02:00:01Z', '2026-10-01T02:00:01Z', '{"text":"Help debug token sk-proj-abcdef1234567890 in /Users/alice/src"}'),
          ('m2', 'thread-other', 'r2', NULL, 'user', 0, '2026-10-01T02:05:01Z', '2026-10-01T02:05:01Z', '{"text":"UNRELATED_CONVERSATION_DATA"}')
        `;
        yield* sql`
          INSERT INTO orchestration_v2_projection_turn_items VALUES
          ('ti1', 'thread-target', 'r1', NULL, 'pi-sess-target-99', NULL, NULL, 1, 'assistant_message', 'completed', '2026-10-01T02:00:02Z', '{"markdown":"Check Bearer abcdefghijklmnop1234"}'),
          ('ti2', 'thread-other', 'r2', NULL, 'pi-sess-other-77', NULL, NULL, 1, 'assistant_message', 'completed', '2026-10-01T02:05:02Z', '{"markdown":"UNRELATED_TURN_ITEM"}')
        `;

        yield* fs.writeFileString(
          path.join(piDir, "0001_pi-sess-target-99.jsonl"),
          [
            '{"type":"session","id":"pi-sess-target-99","cwd":"/Users/alice/repo"}',
            '{"type":"message","message":{"role":"user","content":"Pi prompt with ghp_1234567890abcdefghij123456"}}',
          ].join("\n"),
        );
        yield* fs.writeFileString(
          path.join(piDir, "0002_pi-sess-other-77.jsonl"),
          '{"type":"session","id":"pi-sess-other-77","secret":"OTHER_PI_SESSION_CONTENT"}\n',
        );

        const logLines = Array.from({ length: 450 }, (_, idx) =>
          idx === 449
            ? "line-449 Authorization: Bearer secret-log-token-1234567890 path=/home/bob/app"
            : `line-${idx} ok`,
        );
        yield* fs.writeFileString(path.join(logsDir, "server.log"), logLines.join("\n"));

        const exported = yield* exportRedactedSessionBundle({
          sql,
          baseDir,
          logsDir,
          threadId: "thread-target",
          includeConversationText: true,
          appVersion: "0.1.0-alpha.1",
          nowIso: "2026-10-01T03:00:00.000Z",
        });

        expect(exported.preview.threadId).toBe("thread-target");
        expect(exported.preview.threadTitle).toBe("Crash in ~/repo");
        expect(exported.preview.provider).toBe("pi");
        expect(exported.preview.model).toBe("deepseek-chat");
        expect(exported.preview.piSessionFound).toBe(true);
        expect(exported.preview.messageCount).toBe(1);
        expect(exported.preview.turnItemCount).toBe(1);
        expect(exported.preview.logLineCount).toBe(400);
        expect(exported.preview.redactedCount).toBeGreaterThanOrEqual(6);
        expect(exported.gzippedBytes.byteLength).toBeLessThanOrEqual(MAX_DIAGNOSTIC_BUNDLE_BYTES);
        for (const filePreview of exported.preview.files) {
          expect(filePreview.preview.length).toBeLessThanOrEqual(2000);
        }

        const rawDecompressed = yield* gunzipUtf8(exported.gzippedBytes);
        const parsedEnvelope = JSON.parse(rawDecompressed) as {
          schemaVersion: number;
          files: Record<string, string>;
        };
        expect(parsedEnvelope.schemaVersion).toBe(1);
        expect(parsedEnvelope.files).toEqual(exported.files);
        expect(rawDecompressed).not.toContain("UNRELATED_CONVERSATION_DATA");
        expect(rawDecompressed).not.toContain("UNRELATED_TURN_ITEM");
        expect(rawDecompressed).not.toContain("OTHER_THREAD_SECRET_DO_NOT_LEAK");
        expect(rawDecompressed).not.toContain("OTHER_PI_SESSION_CONTENT");
        expect(rawDecompressed).not.toContain("sk-ant-secret1234567890");
        expect(rawDecompressed).not.toContain("sk-proj-abcdef1234567890");
        expect(rawDecompressed).not.toContain("ghp_1234567890abcdefghij123456");
        expect(rawDecompressed).not.toContain("secret-log-token-1234567890");
        expect(rawDecompressed).not.toContain("/Users/alice");
        expect(rawDecompressed).not.toContain("/home/bob");
        expect(exported.files["logs-tail.txt"]).not.toContain("line-0 ok");
        expect(exported.files["logs-tail.txt"]).toContain("line-449");
      }).pipe(Effect.scoped),
    ),
  );

  it.effect("matches Pi session by header metadata, omits conversation text when requested, and rejects unsafe threadIds", () =>
    withFreshSqlite(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* createV2Tables(sql);

        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "xtwork-fb-omit-" });
        const logsDir = path.join(baseDir, "logs");
        const piDir = path.join(baseDir, "runtime", "pi", "sessions");
        yield* fs.makeDirectory(piDir, { recursive: true });

        yield* sql`
          INSERT INTO orchestration_v2_projection_threads VALUES
          ('thread-omit', 'proj-1', 'Metadata title', 'pi', 'auto', 'default', 'header-match-id-42', '2026-10-01T00:00:00Z', '2026-10-01T02:00:00Z', NULL, NULL, '{}')
        `;
        yield* sql`
          INSERT INTO orchestration_v2_projection_messages VALUES
          ('m1', 'thread-omit', NULL, NULL, 'user', 0, '2026-10-01T02:00:01Z', '2026-10-01T02:00:01Z', '{"text":"sensitive human message"}')
        `;
        yield* fs.writeFileString(
          path.join(piDir, "opaque-session-file.jsonl"),
          [
            '{"type":"session","id":"header-match-id-42","cwd":"/Users/alice/app"}',
            '{"type":"message","message":{"role":"user","content":"secret pi conversation text"}}',
          ].join("\n"),
        );

        const exported = yield* exportRedactedSessionBundle({
          sql,
          baseDir,
          logsDir,
          threadId: "thread-omit",
          includeConversationText: false,
          appVersion: "0.1.0-alpha.1",
        });

        expect(exported.preview.piSessionFound).toBe(true);
        expect(exported.files["t3-thread.json"]).not.toContain("sensitive human message");
        expect(exported.files["t3-thread.json"]).toContain("[conversation-text-omitted: 23 chars]");
        expect(exported.files["pi-session.jsonl"]).not.toContain("secret pi conversation text");
        expect(exported.files["pi-session.jsonl"]).toContain(
          "[conversation-text-omitted: 27 chars]",
        );
        expect(exported.preview.includeConversationText).toBe(false);

        const badTraversal = yield* exportRedactedSessionBundle({
          sql,
          baseDir,
          logsDir,
          threadId: "../etc/passwd",
          includeConversationText: true,
          appVersion: "0.1.0-alpha.1",
        }).pipe(Effect.result);
        expect(badTraversal._tag).toBe("Failure");
      }).pipe(Effect.scoped),
    ),
  );

  it.effect("terminates promptly when a single oversized incompressible turn item or message exceeds 8 MiB", () =>
    withFreshSqlite(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* createV2Tables(sql);

        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "xtwork-fb-huge-" });
        const logsDir = path.join(baseDir, "logs");
        yield* fs.makeDirectory(logsDir, { recursive: true });

        const randomBytes = new Uint8Array(8_500_000);
        let state = 0x9e3779b9;
        for (let index = 0; index < randomBytes.length; index += 1) {
          state ^= state << 13;
          state ^= state >>> 17;
          state ^= state << 5;
          randomBytes[index] = state & 0xff;
        }
        const incompressibleBase64 = Buffer.from(randomBytes).toString("base64");

        yield* sql`
          INSERT INTO orchestration_v2_projection_threads VALUES
          ('thread-huge', 'proj-1', 'Huge single item', 'pi', 'auto', 'default', NULL, '2026-10-01T00:00:00Z', '2026-10-01T02:00:00Z', NULL, NULL, '{}')
        `;
        yield* sql`
          INSERT INTO orchestration_v2_projection_turn_items VALUES
          ('ti-huge', 'thread-huge', 'r1', NULL, NULL, NULL, NULL, 1, 'tool_output', 'completed', '2026-10-01T02:00:01Z', ${JSON.stringify({ blob: incompressibleBase64 })})
        `;
        yield* sql`
          INSERT INTO orchestration_v2_projection_messages VALUES
          ('m-huge', 'thread-huge', 'r1', NULL, 'user', 0, '2026-10-01T02:00:02Z', '2026-10-01T02:00:02Z', ${JSON.stringify({ text: incompressibleBase64 })})
        `;

        const exported = yield* exportRedactedSessionBundle({
          sql,
          baseDir,
          logsDir,
          threadId: "thread-huge",
          includeConversationText: true,
          appVersion: "0.1.0-alpha.1",
        });

        expect(exported.gzippedBytes.byteLength).toBeLessThanOrEqual(MAX_DIAGNOSTIC_BUNDLE_BYTES);
        expect(exported.preview.turnItemCount).toBe(0);
        expect(exported.preview.messageCount).toBe(0);
      }).pipe(Effect.scoped),
    ),
  );
});
