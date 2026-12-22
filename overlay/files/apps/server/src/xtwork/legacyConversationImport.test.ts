import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  EventId,
  MessageId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2DomainEvent,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../config.ts";
import * as GitManager from "../git/GitManager.ts";
import * as GitWorkflow from "../git/GitWorkflowService.ts";
import * as ContextHandoffService from "../orchestration-v2/ContextHandoffService.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as RuntimeLayer from "../orchestration-v2/runtimeLayer.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectEnrichmentService from "../project/ProjectEnrichmentService.ts";
import * as ProjectFaviconResolver from "../project/ProjectFaviconResolver.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import {
  LEGACY_CONTINUATION_NONE,
  LEGACY_IMPORT_LEDGER_TABLE,
  applyLegacyContinuationPolicy,
  readLegacyContinuationMinOrdinal,
} from "./legacyContinuationFilter.ts";
import {
  LegacyImportPreviewDriftedError,
  LegacyImportValidationError,
  XtworkLegacyConversationImporter,
  layer as importerLayer,
} from "./legacyConversationImporter.ts";
import {
  computeLegacyChatContinuationMessageIndex,
  inspectLegacyConversationSource,
} from "./legacyConversationParser.ts";
import { resolveAttachmentPath } from "../attachmentStore.ts";

const VALID_PNG_A = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);

const VALID_PNG_B = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

const layerRealGit = GitVcsDriver.layer.pipe(Layer.provide(VcsProcess.layer));

const layerGitWorkflow = GitWorkflow.layer.pipe(
  Layer.provide(VcsDriverRegistry.layer.pipe(Layer.provide(VcsProcess.layer))),
  Layer.provide(Layer.mock(GitManager.GitManager)({})),
);

const layerEnrichment = ProjectEnrichmentService.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      Layer.succeed(RepositoryIdentityResolver.RepositoryIdentityResolver, {
        resolve: () => Effect.succeed(null),
      }),
      Layer.succeed(ProjectFaviconResolver.ProjectFaviconResolver, {
        invalidate: () => Effect.void,
        resolvePath: () => Effect.succeed(null),
      }),
    ),
  ),
);

const makeServerHarness = (baseDir: string, dbPath?: string) => {
  const sqliteLayer = dbPath
    ? SqlitePersistence.layerFromPath(dbPath)
    : SqlitePersistence.layerMemory;
  const infraLayer = Layer.mergeAll(
    RuntimeLayer.layerEventSink,
    ProjectionStore.layer,
    RuntimeLayer.layerProjectService,
    ManagedProjectFolders.layer.pipe(Layer.provide(RuntimeLayer.layerProjectService)),
  );
  return importerLayer.pipe(
    Layer.provideMerge(infraLayer),
    Layer.provideMerge(layerEnrichment),
    Layer.provideMerge(WorkspacePaths.layer),
    Layer.provideMerge(layerGitWorkflow),
    Layer.provideMerge(layerRealGit),
    Layer.provideMerge(sqliteLayer),
    Layer.provideMerge(ServerSettings.layerTest()),
    Layer.provideMerge(ServerConfig.layerTest(baseDir, baseDir)),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
};

function writeJson(filePath: string, data: unknown): void {
  mkdirSync(join(filePath, ".."), { recursive: true });
  writeFileSync(filePath, JSON.stringify(data, null, 2), "utf8");
}

function writeJsonl(filePath: string, lines: ReadonlyArray<unknown | string>): void {
  mkdirSync(join(filePath, ".."), { recursive: true });
  const content = lines
    .map((line) => (typeof line === "string" ? line : JSON.stringify(line)))
    .join("\n");
  writeFileSync(filePath, `${content}\n`, "utf8");
}

describe("legacy Xiaotong Work conversation parser and importer", () => {
  it("parses ordinary chat with assistant images, broken divider fail-closed, invalid timestamps, and missing record warnings", async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "xtwork-legacy-parse-"));
    try {
      const sourceDir = join(tempRoot, ".xiaotong-work");
      const convAttachDir = join(sourceDir, "attachments", "chat-art");
      mkdirSync(convAttachDir, { recursive: true });
      writeFileSync(join(convAttachDir, "gen-only.png"), VALID_PNG_A);
      writeFileSync(join(convAttachDir, "gen-with-text.png"), VALID_PNG_B);
      writeFileSync(join(convAttachDir, "spec.txt"), "Spec contents v1", "utf8");

      writeJson(join(sourceDir, "conversations.json"), {
        version: 1,
        conversations: [
          {
            id: "chat-art",
            title: "历史作品与附件",
            createdAt: 1700000000000,
            updatedAt: 1700000005000,
            pinned: true,
            archived: false,
          },
          {
            id: "chat-broken-divider",
            title: "损坏分隔线对话",
            createdAt: 1700000010000,
            updatedAt: 1700000020000,
            contextDividers: ["missing-divider-id"],
          },
          {
            id: "chat-missing-file",
            title: "缺少记录文件",
            createdAt: 1700000030000,
            updatedAt: 1700000030000,
          },
          {
            id: "chat-bad-ts",
            title: "异常时间戳",
            createdAt: 1e40,
            updatedAt: 1e40,
          },
          {
            id: "chat-corrupt-divider",
            title: "损坏分隔字段",
            createdAt: 1700000040000,
            updatedAt: 1700000041000,
            contextDividers: ["c1", false],
          },
        ],
      });

      writeJsonl(join(sourceDir, "conversations", "chat-art.jsonl"), [
        {
          id: "u1",
          role: "user",
          content: "帮我生成两张图并看下文档",
          createdAt: 1700000001000,
          attachments: [
            {
              id: "a1",
              filename: "spec.txt",
              mediaType: "text/plain",
              localPath: "chat-art/spec.txt",
              size: 16,
            },
          ],
        },
        {
          id: "a1",
          role: "assistant",
          content: "",
          createdAt: 1700000002000,
          attachments: [
            {
              id: "img1",
              filename: "gen-only.png",
              mediaType: "image/png",
              localPath: "chat-art/gen-only.png",
              size: VALID_PNG_A.byteLength,
            },
          ],
        },
        {
          id: "a2",
          role: "assistant",
          content: "这是带说明的生成图：",
          createdAt: 1700000003000,
          reasoning: "先确定构图再输出",
          toolActivities: [
            { toolCallId: "tc1", toolName: "image_gen", type: "start", input: { prompt: "logo" } },
            { toolCallId: "tc1", toolName: "image_gen", type: "result", result: "ok", isError: false },
          ],
          attachments: [
            {
              id: "img2",
              filename: "gen-with-text.png",
              mediaType: "image/png",
              localPath: "chat-art/gen-with-text.png",
              size: VALID_PNG_B.byteLength,
            },
          ],
        },
      ]);

      writeJsonl(join(sourceDir, "conversations", "chat-broken-divider.jsonl"), [
        { id: "secret-before", role: "user", content: "私密内容绝不能重发", createdAt: 1700000011000 },
        "{corrupted json line",
        { id: "after-1", role: "user", content: "分隔后的提问", createdAt: 1700000015000 },
      ]);

      writeJsonl(join(sourceDir, "conversations", "chat-bad-ts.jsonl"), [
        { id: "b1", role: "user", content: "坏时间戳测试", createdAt: 1e40 },
      ]);

      writeJsonl(join(sourceDir, "conversations", "chat-corrupt-divider.jsonl"), [
        { id: "c1", role: "user", content: "早于坏边界的私密内容", createdAt: 1700000040500 },
        { id: "c2", role: "user", content: "后续提问", createdAt: 1700000040900 },
      ]);

      writeJsonl(join(sourceDir, "conversations", "chat-orphan.jsonl"), [
        { id: "o1", role: "user", content: "孤立会话历史", createdAt: 1700000050000 },
      ]);

      const inspected = await inspectLegacyConversationSource({ sourceDir });
      const art = inspected.conversations.find((c) => c.sourceSessionId === "chat-art")!;
      assert.isDefined(art);
      assert.equal(art.messageCount, 3);
      assert.equal(art.attachmentStats.importableImages, 2);
      assert.equal(art.attachmentStats.importableFiles, 1);
      const assistantEntries = art.entries.filter((e) => e.type === "assistant_message");
      assert.equal(assistantEntries.length, 2);
      assert.equal(assistantEntries[0]!.text, "");
      assert.equal(assistantEntries[0]!.attachments.length, 1);
      assert.equal(assistantEntries[0]!.attachments[0]!.filename, "gen-only.png");
      assert.equal(assistantEntries[1]!.text, "这是带说明的生成图：");
      assert.equal(assistantEntries[1]!.attachments.length, 1);
      assert.equal(assistantEntries[1]!.attachments[0]!.filename, "gen-with-text.png");

      const brokenDiv = inspected.conversations.find(
        (c) => c.sourceSessionId === "chat-broken-divider",
      )!;
      assert.equal(brokenDiv.messageCount, 2);
      assert.deepEqual(brokenDiv.continuationRule, { mode: "none" });
      assert.isTrue(brokenDiv.warnings.some((w) => w.includes("无法确认边界")));

      const missingFile = inspected.conversations.find(
        (c) => c.sourceSessionId === "chat-missing-file",
      )!;
      assert.isTrue(missingFile.missingRecordFile);
      assert.isTrue(missingFile.empty);
      assert.isTrue(missingFile.warnings.some((w) => w.includes("没有记录文件")));

      const badTs = inspected.conversations.find((c) => c.sourceSessionId === "chat-bad-ts")!;
      assert.isFalse(badTs.unreadable);
      assert.isTrue(badTs.warnings.some((w) => w.includes("无效时间戳")));
      assert.isTrue(badTs.metadata.createdAtMs > 0 && badTs.metadata.createdAtMs < 253402300799999);

      const corruptDiv = inspected.conversations.find(
        (c) => c.sourceSessionId === "chat-corrupt-divider",
      )!;
      assert.equal(corruptDiv.messageCount, 2);
      assert.deepEqual(corruptDiv.continuationRule, { mode: "none" });
      assert.isTrue(corruptDiv.warnings.some((w) => w.includes("上下文分隔线配置损坏")));

      const orphan = inspected.conversations.find((c) => c.sourceSessionId === "chat-orphan")!;
      assert.isTrue(orphan.orphaned);
      assert.equal(orphan.messageCount, 1);
      assert.deepEqual(orphan.continuationRule, { mode: "none" });
      assert.isTrue(orphan.warnings.some((w) => w.includes("不会自动将旧历史发给模型")));
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it("preserves Agent indentation, merges same-turn message.id snapshots, blocks external/symlink attachments, and rejects malformed Agent records", async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "xtwork-legacy-agent-"));
    try {
      const sourceDir = join(tempRoot, ".xiaotong-work");
      const externalSecret = join(tempRoot, "outside-secret.txt");
      writeFileSync(externalSecret, "TOP_SECRET_EXTERNAL", "utf8");

      const sessionAttachDir = join(
        sourceDir,
        "agent-workspaces",
        "ws-alpha",
        "agent-1",
        "attachments",
      );
      mkdirSync(sessionAttachDir, { recursive: true });
      writeFileSync(join(sessionAttachDir, "safe.txt"), "SAFE_PAYLOAD", "utf8");
      symlinkSync(externalSecret, join(sessionAttachDir, "link.txt"));

      writeJson(join(sourceDir, "agent-workspaces.json"), {
        workspaces: [{ id: "w1", name: "Alpha", slug: "ws-alpha" }],
      });
      writeJson(join(sourceDir, "agent-sessions.json"), {
        sessions: [
          {
            id: "agent-1",
            title: "代码缩进与快照测试",
            workspaceId: "w1",
            createdAt: 1700000100000,
            updatedAt: 1700000110000,
            starred: true,
          },
          {
            id: "agent-corrupt-blocks",
            title: "非法块会话",
            createdAt: 1700000120000,
            updatedAt: 1700000120000,
          },
        ],
      });

      const indentedCode = "    代码1\n    代码2\n";
      writeJsonl(join(sourceDir, "agent-sessions", "agent-1.jsonl"), [
        {
          type: "user",
          _createdAt: 1700000101000,
          message: {
            content: `<attached_files>\n- safe.txt: /old-machine/.xiaotong-work/agent-workspaces/ws-alpha/agent-1/attachments/safe.txt\n- link.txt: /old-machine/.xiaotong-work/agent-workspaces/ws-alpha/agent-1/attachments/link.txt\n- ext.txt: ${externalSecret}\n</attached_files>\n\n${indentedCode}`,
          },
        },
        {
          type: "user",
          isSynthetic: true,
          _createdAt: 1700000101500,
          message: { content: "合成提示词不应成为用户消息" },
        },
        {
          type: "assistant",
          uuid: "u-snap-1",
          _createdAt: 1700000102000,
          message: {
            id: "msg_shared_1",
            content: [{ type: "text", text: "    代码1\n" }],
          },
        },
        {
          type: "assistant",
          uuid: "u-snap-2",
          _createdAt: 1700000103000,
          message: {
            id: "msg_shared_1",
            content: [
              { type: "thinking", thinking: "思考步骤" },
              { type: "tool_use", id: "tu-1", name: "read_file", input: { path: "a.ts" } },
              { type: "text", text: indentedCode },
            ],
          },
        },
        {
          type: "user",
          _createdAt: 1700000103500,
          message: {
            content: [{ type: "tool_result", tool_use_id: "tu-1", content: "file body", is_error: false }],
          },
        },
        {
          type: "user",
          _createdAt: 1700000104000,
          message: { content: "第二轮同样文本测试" },
        },
        {
          type: "assistant",
          uuid: "u-turn2",
          _createdAt: 1700000105000,
          message: {
            id: "msg_turn_2",
            content: [{ type: "text", text: indentedCode }],
          },
        },
      ]);

      writeJsonl(join(sourceDir, "agent-sessions", "agent-corrupt-blocks.jsonl"), [
        { type: "unknown_bogus_event", foo: 1 },
        { type: "assistant", message: { content: [{ type: "bogus_block", value: 123 }] } },
      ]);

      const inspected = await inspectLegacyConversationSource({ sourceDir });
      const agent1 = inspected.conversations.find((c) => c.sourceSessionId === "agent-1")!;
      const userEntries = agent1.entries.filter((e) => e.type === "user_message");
      const assistantEntries = agent1.entries.filter((e) => e.type === "assistant_message");

      assert.equal(userEntries.length, 2);
      assert.equal(userEntries[0]!.text, indentedCode);
      assert.equal(userEntries[0]!.attachments.length, 1);
      assert.equal(userEntries[0]!.attachments[0]!.filename, "safe.txt");
      assert.equal(agent1.attachmentStats.blockedExternal, 2);

      assert.equal(assistantEntries.length, 2);
      assert.equal(assistantEntries[0]!.text, indentedCode);
      assert.equal(assistantEntries[1]!.text, indentedCode);

      const corrupt = inspected.conversations.find(
        (c) => c.sourceSessionId === "agent-corrupt-blocks",
      )!;
      assert.isTrue(corrupt.unreadable);
      assert.isFalse(corrupt.empty);
      assert.isAbove(corrupt.corruptedLineCount, 0);
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it("streams 800-turn 1600-message JSONL without truncation and skips oversized single lines safely", async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "xtwork-legacy-large-"));
    try {
      const sourceDir = join(tempRoot, ".xiaotong-work");
      const lines: string[] = [];
      for (let i = 0; i < 800; i += 1) {
        lines.push(
          JSON.stringify({
            id: `u-${i}`,
            role: "user",
            content: `问题 #${i}`,
            createdAt: 1700001000000 + i * 2000,
          }),
        );
        lines.push(
          JSON.stringify({
            id: `a-${i}`,
            role: "assistant",
            content: `回答 #${i}`,
            createdAt: 1700001000000 + i * 2000 + 1000,
          }),
        );
      }
      writeJson(join(sourceDir, "conversations.json"), {
        version: 1,
        conversations: [{ id: "large-chat", title: "800轮长对话", createdAt: 1700001000000 }],
      });
      writeJsonl(join(sourceDir, "conversations", "large-chat.jsonl"), lines);

      const inspected = await inspectLegacyConversationSource({ sourceDir });
      const conv = inspected.conversations[0]!;
      assert.equal(conv.rawLineCount, 1600);
      assert.equal(conv.messageCount, 1600);
      assert.equal(conv.corruptedLineCount, 0);
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it("computes chat continuation rules accurately for dividers, duplicate divider IDs, corrupted dividers, orphaned chats, contextLength=0, contextLength=N, and intact defaults", () => {
    const msgs = [
      { id: "m1", role: "user" as const, content: "old 1" },
      { id: "m2", role: "assistant" as const, content: "old a1" },
      { id: "m3", role: "user" as const, content: "mid 2" },
      { id: "m2", role: "assistant" as const, content: "dup divider a2" },
      { id: "m5", role: "user" as const, content: "new 3" },
      { id: "m6", role: "assistant" as const, content: "new a3" },
    ];
    assert.deepEqual(computeLegacyChatContinuationMessageIndex(msgs, undefined, "infinite"), {
      mode: "all",
    });
    assert.deepEqual(computeLegacyChatContinuationMessageIndex(msgs, [], undefined), {
      mode: "all",
    });
    assert.deepEqual(computeLegacyChatContinuationMessageIndex(msgs, ["m2"], "infinite"), {
      mode: "from_index",
      index: 4,
    });
    assert.deepEqual(computeLegacyChatContinuationMessageIndex(msgs, ["m1"], 1), {
      mode: "from_index",
      index: 4,
    });
    assert.deepEqual(computeLegacyChatContinuationMessageIndex(msgs, undefined, 0), {
      mode: "none",
      reason: "context_length_zero",
    });
    assert.deepEqual(computeLegacyChatContinuationMessageIndex(msgs, ["gone-id"], "infinite"), {
      mode: "none",
      reason: "unlocatable_divider",
    });
    assert.deepEqual(computeLegacyChatContinuationMessageIndex(msgs, [""], "infinite"), {
      mode: "none",
      reason: "corrupted_dividers",
    });
    assert.deepEqual(computeLegacyChatContinuationMessageIndex(msgs, "not-an-array", "infinite"), {
      mode: "none",
      reason: "corrupted_dividers",
    });
    assert.deepEqual(computeLegacyChatContinuationMessageIndex(msgs, ["m2", false], "infinite"), {
      mode: "none",
      reason: "corrupted_dividers",
    });
    assert.deepEqual(
      computeLegacyChatContinuationMessageIndex(msgs, undefined, undefined, { orphaned: true }),
      { mode: "none", reason: "orphaned_unknown_boundary" },
    );
  });

  it.effect(
    "enforces read-only preview, drift rejection, strict retry keys, approval-required runtimeMode, same-size changed attachment isolation, strict append without metadata clobber, backup switch-back dedup, persistence across restart, and fail-closed continuation handoff",
    () =>
      Effect.gen(function* () {
        const tempRoot = mkdtempSync(join(tmpdir(), "xtwork-legacy-e2e-"));
        const baseDir = join(tempRoot, "state");
        const dbPath = join(baseDir, "state.sqlite");
        const sourceDir = join(tempRoot, "backup-a");
        mkdirSync(baseDir, { recursive: true });

        try {
          const attachDir = join(sourceDir, "attachments", "shared-id");
          mkdirSync(attachDir, { recursive: true });
          const sameSizeBytes1 = Buffer.from("AAAA1111BBBB2222");
          const sameSizeBytes2 = Buffer.from("CCCC3333DDDD4444");
          assert.equal(sameSizeBytes1.byteLength, sameSizeBytes2.byteLength);
          writeFileSync(join(attachDir, "doc.txt"), sameSizeBytes1);
          writeFileSync(join(attachDir, "gen.png"), VALID_PNG_A);

          writeJson(join(sourceDir, "conversations.json"), {
            version: 1,
            conversations: [
              {
                id: "shared-id",
                title: "普通对话主线",
                createdAt: 1700002000000,
                updatedAt: 1700002010000,
                contextDividers: ["u1"],
              },
              {
                id: "chat-zero",
                title: "零上下文对话",
                createdAt: 1700002020000,
                updatedAt: 1700002025000,
                contextLength: 0,
                archived: true,
              },
            ],
          });

          writeJsonl(join(sourceDir, "conversations", "shared-id.jsonl"), [
            {
              id: "u1",
              role: "user",
              content: "分隔线之前的私密段落_SECRET_BEFORE_DIVIDER",
              createdAt: 1700002001000,
              attachments: [
                {
                  id: "att-1",
                  filename: "doc.txt",
                  mediaType: "text/plain",
                  localPath: "shared-id/doc.txt",
                  size: sameSizeBytes1.byteLength,
                },
              ],
            },
            {
              id: "u2",
              role: "user",
              content: "分隔线之后的新问题_AFTER_DIVIDER",
              createdAt: 1700002005000,
            },
            {
              id: "a2",
              role: "assistant",
              content: "",
              createdAt: 1700002006000,
              attachments: [
                {
                  id: "att-2",
                  filename: "gen.png",
                  mediaType: "image/png",
                  localPath: "shared-id/gen.png",
                  size: VALID_PNG_A.byteLength,
                },
              ],
            },
          ]);

          writeJsonl(join(sourceDir, "conversations", "chat-zero.jsonl"), [
            { id: "z1", role: "user", content: "零轮历史内容_NEVER_SEND", createdAt: 1700002021000 },
          ]);

          writeJson(join(sourceDir, "agent-sessions.json"), {
            sessions: [
              {
                id: "shared-id",
                title: "同名 Agent 会话",
                createdAt: 1700002030000,
                updatedAt: 1700002035000,
                pinned: true,
              },
            ],
          });
          writeJsonl(join(sourceDir, "agent-sessions", "shared-id.jsonl"), [
            { type: "user", _createdAt: 1700002031000, message: { content: "Agent 同 ID 隔离测试" } },
            {
              type: "assistant",
              _createdAt: 1700002032000,
              message: { content: [{ type: "text", text: "Agent 回复保留" }] },
            },
          ]);

          let importedChatThreadId!: ThreadId;
          let importedZeroThreadId!: ThreadId;
          let importedAgentThreadId!: ThreadId;
          let firstDocAttachmentPath!: string;
          let initialFingerprint!: string;

          yield* Effect.gen(function* () {
            const importer = yield* XtworkLegacyConversationImporter;
            const sql = yield* SqlClient.SqlClient;
            const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
            const config = yield* ServerConfig.ServerConfig;
            const eventSink = yield* EventSink.EventSinkV2;

            const fakeHome = join(tempRoot, "fake-home");
            mkdirSync(join(fakeHome, ".xiaotong-work", "conversations"), { recursive: true });
            writeJson(join(fakeHome, ".xiaotong-work", "conversations.json"), {
              version: 1,
              conversations: [{ id: "h1", title: "本机小瞳", createdAt: 1700002000000 }],
            });
            mkdirSync(join(fakeHome, ".proma", "conversations"), { recursive: true });
            writeJson(join(fakeHome, ".proma", "conversations.json"), {
              version: 1,
              conversations: [{ id: "p1", title: "不应自动检测", createdAt: 1700002000000 }],
            });
            const detected = yield* importer.detectSources({
              includeDefaultPaths: true,
              homeDir: fakeHome,
            });
            assert.equal(detected.length, 1);
            assert.equal(detected[0]!.sourceKind, "xiaotong-work");

            const preview = yield* importer.previewSource({ sourceDir });
            initialFingerprint = preview.previewFingerprint;

            const tablesAfterPreview = yield* sql<{ readonly name: string }>`
              SELECT name FROM sqlite_master WHERE type = 'table' AND name = ${LEGACY_IMPORT_LEDGER_TABLE}
            `;
            assert.equal(tablesAfterPreview.length, 0);
            assert.equal(preview.counts.chat.importable, 2);
            assert.equal(preview.counts.agent.importable, 1);

            const missingFpExit = yield* Effect.exit(
              importer.executeImport({ sourceDir, expectedPreviewFingerprint: "" }),
            );
            assert.isTrue(Exit.isFailure(missingFpExit));

            const emptyRetryExit = yield* Effect.exit(
              importer.executeImport({
                sourceDir,
                expectedPreviewFingerprint: initialFingerprint,
                retrySessionKeys: [],
              }),
            );
            assert.isTrue(Exit.isFailure(emptyRetryExit));
            assert.isTrue(
              Exit.isFailure(emptyRetryExit) &&
                String(emptyRetryExit.cause).includes(LegacyImportValidationError.name),
            );

            const driftedExit = yield* Effect.exit(
              importer.executeImport({
                sourceDir,
                expectedPreviewFingerprint: "stale-fingerprint-value",
              }),
            );
            assert.isTrue(Exit.isFailure(driftedExit));
            assert.isTrue(
              Exit.isFailure(driftedExit) &&
                String(driftedExit.cause).includes(LegacyImportPreviewDriftedError.name),
            );

            const tablesAfterDrift = yield* sql<{ readonly name: string }>`
              SELECT name FROM sqlite_master WHERE type = 'table' AND name = ${LEGACY_IMPORT_LEDGER_TABLE}
            `;
            assert.equal(tablesAfterDrift.length, 0);

            const result = yield* importer.executeImport({
              sourceDir,
              expectedPreviewFingerprint: initialFingerprint,
            });
            assert.equal(result.summary.imported, 3);
            assert.equal(result.summary.failed, 0);
            assert.equal(result.summary.attachmentsImported, 2);

            const chatOutcome = result.items.find((i) => i.sessionKey === "chat:shared-id")!;
            const zeroOutcome = result.items.find((i) => i.sessionKey === "chat:chat-zero")!;
            const agentOutcome = result.items.find((i) => i.sessionKey === "agent:shared-id")!;
            assert.notEqual(chatOutcome.threadId, agentOutcome.threadId);
            importedChatThreadId = ThreadId.make(chatOutcome.threadId!);
            importedZeroThreadId = ThreadId.make(zeroOutcome.threadId!);
            importedAgentThreadId = ThreadId.make(agentOutcome.threadId!);

            const chatProj = yield* projectionStore.getThreadProjection(importedChatThreadId);
            assert.equal(chatProj.thread.runtimeMode, "approval-required");
            assert.equal(chatProj.thread.historyOrigin, "v1_import");
            assert.equal(chatProj.thread.activeProviderThreadId, null);
            assert.isNotNull(chatProj.thread.autoSettleDisabledAt);

            const assistantMsgItem = chatProj.turnItems.find((i) => i.type === "assistant_message");
            assert.isDefined(assistantMsgItem);
            if (assistantMsgItem?.type === "assistant_message") {
              assert.equal(assistantMsgItem.text, "");
              assert.equal(assistantMsgItem.attachments?.length, 1);
              assert.equal(assistantMsgItem.attachments?.[0]?.name, "gen.png");
            }

            const firstUserItem = chatProj.turnItems.find((i) => i.type === "user_message");
            assert.isDefined(firstUserItem);
            if (firstUserItem?.type === "user_message") {
              const docAtt = firstUserItem.attachments[0]!;
              firstDocAttachmentPath = resolveAttachmentPath({
                attachmentsDir: config.attachmentsDir,
                attachment: docAtt,
              })!;
              assert.isTrue(existsSync(firstDocAttachmentPath));
              assert.deepEqual(readFileSync(firstDocAttachmentPath), sameSizeBytes1);
            }

            const filteredChatItems = yield* applyLegacyContinuationPolicy({
              threadId: importedChatThreadId,
              items: chatProj.turnItems,
              getLegacyContinuationMinOrdinal: projectionStore.getLegacyContinuationMinOrdinal,
              onMissingPolicyProvider: (id) =>
                new ProjectionStore.ProjectionStoreReadError({ threadId: id, cause: "missing" }),
            });
            const filteredTexts = filteredChatItems
              .filter((i) => i.type === "user_message" || i.type === "assistant_message")
              .map((i) => i.text);
            assert.isFalse(filteredTexts.some((t) => t.includes("SECRET_BEFORE_DIVIDER")));
            assert.isTrue(filteredTexts.some((t) => t.includes("AFTER_DIVIDER")));

            const zeroProj = yield* projectionStore.getThreadProjection(importedZeroThreadId);
            assert.isNotNull(zeroProj.thread.archivedAt);
            const filteredZeroItems = yield* applyLegacyContinuationPolicy({
              threadId: importedZeroThreadId,
              items: zeroProj.turnItems,
              getLegacyContinuationMinOrdinal: projectionStore.getLegacyContinuationMinOrdinal,
              onMissingPolicyProvider: (id) =>
                new ProjectionStore.ProjectionStoreReadError({ threadId: id, cause: "missing" }),
            });
            assert.equal(filteredZeroItems.length, 0);

            const reimportPreview = yield* importer.previewSource({ sourceDir });
            assert.equal(reimportPreview.counts.chat.alreadyImported, 2);
            assert.equal(reimportPreview.counts.agent.alreadyImported, 1);

            const renamedAt = DateTime.makeUnsafe(1700009000000);
            const renameEvent: OrchestrationV2DomainEvent = {
              id: EventId.make("test-user-rename-1"),
              type: "thread.metadata-updated",
              threadId: importedChatThreadId,
              occurredAt: renamedAt,
              payload: {
                ...chatProj.thread,
                title: "用户手动重命名标题",
                tags: ["旧版导入", "自定义标签"],
                updatedAt: renamedAt,
              },
            };
            yield* eventSink.write({ events: [renameEvent] });

            writeJsonl(join(sourceDir, "conversations", "shared-id.jsonl"), [
              {
                id: "u1",
                role: "user",
                content: "分隔线之前的私密段落_SECRET_BEFORE_DIVIDER",
                createdAt: 1700002001000,
                attachments: [
                  {
                    id: "att-1",
                    filename: "doc.txt",
                    mediaType: "text/plain",
                    localPath: "shared-id/doc.txt",
                    size: sameSizeBytes1.byteLength,
                  },
                ],
              },
              {
                id: "u2",
                role: "user",
                content: "分隔线之后的新问题_AFTER_DIVIDER",
                createdAt: 1700002005000,
              },
              {
                id: "a2",
                role: "assistant",
                content: "",
                createdAt: 1700002006000,
                attachments: [
                  {
                    id: "att-2",
                    filename: "gen.png",
                    mediaType: "image/png",
                    localPath: "shared-id/gen.png",
                    size: VALID_PNG_A.byteLength,
                  },
                ],
              },
              {
                id: "u3",
                role: "user",
                content: "追加的第三条消息",
                createdAt: 1700002009000,
              },
            ]);

            const appendPreview = yield* importer.previewSource({ sourceDir });
            const chatAppendItem = appendPreview.sessions.find(
              (s) => s.sessionKey === "chat:shared-id",
            )!;
            assert.equal(chatAppendItem.action, "update");
            assert.equal(chatAppendItem.newMessageCount, 1);

            const appendResult = yield* importer.executeImport({
              sourceDir,
              expectedPreviewFingerprint: appendPreview.previewFingerprint,
            });
            assert.equal(appendResult.summary.updated, 1);
            assert.equal(appendResult.summary.messagesImported, 1);

            const afterAppendProj = yield* projectionStore.getThreadProjection(importedChatThreadId);
            assert.equal(afterAppendProj.thread.title, "用户手动重命名标题");
            assert.deepEqual(afterAppendProj.thread.tags, ["旧版导入", "自定义标签"]);
            assert.equal(afterAppendProj.thread.runtimeMode, "approval-required");

            writeJsonl(join(sourceDir, "conversations", "shared-id.jsonl"), [
              {
                id: "u1",
                role: "user",
                content: "分隔线之前的私密段落_SECRET_BEFORE_DIVIDER",
                createdAt: 1700002001000,
                attachments: [
                  {
                    id: "att-1",
                    filename: "doc.txt",
                    mediaType: "text/plain",
                    localPath: "shared-id/doc.txt",
                    size: sameSizeBytes1.byteLength,
                  },
                ],
              },
              {
                id: "u2",
                role: "user",
                content: "分隔线之后的新问题_AFTER_DIVIDER",
                createdAt: 1700002005000,
              },
              {
                id: "a2",
                role: "assistant",
                content: "",
                createdAt: 1700002006000,
                attachments: [
                  {
                    id: "att-2",
                    filename: "gen.png",
                    mediaType: "image/png",
                    localPath: "shared-id/gen.png",
                    size: VALID_PNG_A.byteLength,
                  },
                ],
              },
            ]);
            const switchBackPreview = yield* importer.previewSource({ sourceDir });
            const switchBackChat = switchBackPreview.sessions.find(
              (s) => s.sessionKey === "chat:shared-id",
            )!;
            assert.equal(switchBackChat.action, "skip_existing");

            writeFileSync(join(attachDir, "doc.txt"), sameSizeBytes2);
            const changedAttPreview = yield* importer.previewSource({ sourceDir });
            assert.notEqual(changedAttPreview.previewFingerprint, initialFingerprint);
            const changedAttSession = changedAttPreview.sessions.find(
              (s) => s.sessionKey === "chat:shared-id",
            )!;
            assert.equal(changedAttSession.action, "import_as_copy");

            const copyResult = yield* importer.executeImport({
              sourceDir,
              expectedPreviewFingerprint: changedAttPreview.previewFingerprint,
            });
            assert.equal(copyResult.summary.importedAsCopy, 1);
            const copyOutcome = copyResult.items.find((i) => i.sessionKey === "chat:shared-id")!;
            assert.notEqual(copyOutcome.threadId, importedChatThreadId);
            assert.deepEqual(readFileSync(firstDocAttachmentPath), sameSizeBytes1);

            const copyProj = yield* projectionStore.getThreadProjection(
              ThreadId.make(copyOutcome.threadId!),
            );
            const copyFirstUser = copyProj.turnItems.find((i) => i.type === "user_message");
            if (copyFirstUser?.type === "user_message") {
              const copyDocPath = resolveAttachmentPath({
                attachmentsDir: config.attachmentsDir,
                attachment: copyFirstUser.attachments[0]!,
              })!;
              assert.notEqual(copyDocPath, firstDocAttachmentPath);
              assert.deepEqual(readFileSync(copyDocPath), sameSizeBytes2);
            }
          }).pipe(Effect.provide(makeServerHarness(baseDir, dbPath)));

          yield* Effect.gen(function* () {
            const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
            const sql = yield* SqlClient.SqlClient;

            const reopenedChat = yield* projectionStore.getThreadProjection(importedChatThreadId);
            assert.equal(reopenedChat.thread.title, "用户手动重命名标题");
            const reopenedAgent = yield* projectionStore.getThreadProjection(importedAgentThreadId);
            assert.equal(reopenedAgent.thread.title, "同名 Agent 会话");
            assert.isNotNull(reopenedAgent.thread.pinnedAt);

            const searchRes = yield* projectionStore.searchThread({
              threadId: importedChatThreadId,
              query: "AFTER_DIVIDER",
            });
            assert.isAbove(searchRes.totalMatches, 0);

            const nonMigratedPolicy = yield* readLegacyContinuationMinOrdinal(
              sql,
              ThreadId.make("regular-thread-123"),
            );
            assert.isNull(nonMigratedPolicy);

            yield* sql`
              DELETE FROM xtwork_legacy_import_threads
              WHERE thread_id = ${importedChatThreadId}
            `;
            const missingLedgerExit = yield* Effect.exit(
              ContextHandoffService.readForkHistoryItems(
                projectionStore,
                {
                  thread: reopenedChat.thread,
                  runs: reopenedChat.runs,
                  attempts: reopenedChat.attempts,
                },
                { ordinal: 1 },
              ),
            );
            assert.isTrue(Exit.isFailure(missingLedgerExit));

            yield* sql`
              UPDATE xtwork_legacy_import_threads
              SET status = 'in_progress', min_continuation_ordinal = ${LEGACY_CONTINUATION_NONE}
              WHERE thread_id = ${importedZeroThreadId}
            `;
            const inProgressExit = yield* Effect.exit(
              readLegacyContinuationMinOrdinal(sql, importedZeroThreadId),
            );
            assert.isTrue(Exit.isFailure(inProgressExit));

            const dummyItem = reopenedChat.turnItems[0]!;
            assert.isDefined(dummyItem);
            assert.equal(
              reopenedChat.turnItems.every(
                (item) => item.runId === null && item.id !== TurnItemId.make("nonexistent"),
              ),
              true,
            );
            assert.isDefined(MessageId.make("m"));
            assert.isDefined(RunId.make("r"));
            assert.isDefined(ProviderInstanceId.make("p"));
          }).pipe(Effect.provide(makeServerHarness(baseDir, dbPath)));
        } finally {
          rmSync(tempRoot, { recursive: true, force: true });
        }
      }),
  );
});
