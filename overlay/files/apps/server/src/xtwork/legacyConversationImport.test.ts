import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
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
  EnvironmentId,
  EventId,
  MessageId,
  PositiveInt,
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
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../config.ts";
import * as GitManager from "../git/GitManager.ts";
import * as GitWorkflow from "../git/GitWorkflowService.ts";
import * as OrchestratorMcpService from "../mcp/OrchestratorMcpService.ts";
import * as ContextHandoffService from "../orchestration-v2/ContextHandoffService.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ThreadSearch from "../orchestration-v2/ThreadSearch.ts";
import * as RuntimeLayer from "../orchestration-v2/runtimeLayer.ts";
import * as RemoteDelegation from "../peer/RemoteDelegation.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectEnrichmentService from "../project/ProjectEnrichmentService.ts";
import * as ProjectFaviconResolver from "../project/ProjectFaviconResolver.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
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
import { createDeterministicAttachmentId, resolveAttachmentPath } from "../attachmentStore.ts";
import { resolveAttachmentRelativePath } from "../attachmentPaths.ts";
import { sha256BufferHex } from "./legacySourceSecurity.ts";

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
    ThreadSearch.layer,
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
          }).pipe(Effect.provide(makeServerHarness(baseDir, dbPath)));
        } finally {
          rmSync(tempRoot, { recursive: true, force: true });
        }
      }),
  );

  it("treats explicit contextDividers/contextLength null as unknown boundary and preserves literal/fenced <attached_files> while copying Windows attachments", async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "xtwork-legacy-xml-null-"));
    try {
      const sourceDir = join(tempRoot, ".xiaotong-work");
      mkdirSync(join(sourceDir, "conversations"), { recursive: true });
      mkdirSync(join(sourceDir, "agent-sessions"), { recursive: true });
      const winAttachDir = join(
        sourceDir,
        "agent-workspaces",
        "ws-win",
        "agent-xml",
        "attachments",
      );
      mkdirSync(winAttachDir, { recursive: true });
      writeFileSync(join(winAttachDir, "win.png"), VALID_PNG_A);

      assert.deepEqual(
        computeLegacyChatContinuationMessageIndex(
          [
            { id: "m1", role: "user", content: "私密内容" },
            { id: "m2", role: "assistant", content: "回复" },
          ],
          null,
          undefined,
        ),
        { mode: "none", reason: "corrupted_dividers" },
      );
      assert.deepEqual(
        computeLegacyChatContinuationMessageIndex(
          [{ id: "m1", role: "user", content: "私密内容" }],
          undefined,
          null,
        ),
        { mode: "none", reason: "invalid_context_length" },
      );

      writeJson(join(sourceDir, "conversations.json"), {
        version: 1,
        conversations: [
          {
            id: "chat-null-divider",
            title: "显式空分隔线字段",
            contextDividers: null,
            createdAt: 1700003000000,
            updatedAt: 1700003005000,
          },
        ],
      });
      writeJsonl(join(sourceDir, "conversations", "chat-null-divider.jsonl"), [
        { id: "n1", role: "user", content: "不应自动发给模型的历史", createdAt: 1700003001000 },
        { id: "n2", role: "assistant", content: "历史答复", createdAt: 1700003002000 },
      ]);

      writeJson(join(sourceDir, "agent-workspaces.json"), {
        version: 1,
        workspaces: [{ id: "ws-1", name: "Win项目", slug: "ws-win" }],
      });
      writeJson(join(sourceDir, "agent-sessions.json"), {
        version: 1,
        sessions: [
          {
            id: "agent-xml",
            title: "XML 示例与 Windows 附件",
            workspaceId: "ws-1",
            createdAt: 1700003100000,
            updatedAt: 1700003110000,
          },
        ],
      });

      const fencedXmlMsg =
        "解释下面的 XML：\n\n```xml\n<attached_files>demo</attached_files>\n```\n\n```xml\n<attached_files>\n- secret.txt: /etc/passwd\n</attached_files>\n```";
      const soloXmlMsg = "<attached_files>demo</attached_files>";
      const winRealWithFence =
        "<attached_files>\n- win.png: C:\\Users\\alice\\.xiaotong-work\\agent-workspaces\\ws-win\\agent-xml\\attachments\\win.png\n</attached_files>\n\n请看图并解释：\n```xml\n<attached_files>demo</attached_files>\n```";

      writeJsonl(join(sourceDir, "agent-sessions", "agent-xml.jsonl"), [
        { type: "user", _createdAt: 1700003101000, message: { content: soloXmlMsg } },
        { type: "assistant", _createdAt: 1700003102000, message: { content: "这是示例标签" } },
        { type: "user", _createdAt: 1700003103000, message: { content: fencedXmlMsg } },
        { type: "assistant", _createdAt: 1700003104000, message: { content: "已解释" } },
        { type: "user", _createdAt: 1700003105000, message: { content: winRealWithFence } },
      ]);

      const inspected = await inspectLegacyConversationSource({ sourceDir });
      const nullChat = inspected.conversations.find((c) => c.sourceSessionId === "chat-null-divider")!;
      assert.equal(nullChat.continuationRule.mode, "none");
      assert.isTrue(nullChat.warnings.some((w) => w.includes("分隔线配置损坏")));

      const xmlAgent = inspected.conversations.find((c) => c.sourceSessionId === "agent-xml")!;
      const userEntries = xmlAgent.entries.filter((e) => e.type === "user_message");
      assert.equal(userEntries.length, 3);
      assert.equal(userEntries[0]?.type === "user_message" ? userEntries[0].text : "", soloXmlMsg);
      assert.equal(userEntries[1]?.type === "user_message" ? userEntries[1].text : "", fencedXmlMsg);
      assert.equal(
        userEntries[2]?.type === "user_message" ? userEntries[2].text : "",
        "请看图并解释：\n```xml\n<attached_files>demo</attached_files>\n```",
      );
      assert.equal(xmlAgent.attachmentStats.importableImages, 1);
      assert.equal(xmlAgent.attachmentStats.blockedExternal, 0);
      assert.equal(xmlAgent.warnings.length, 0);
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it.effect(
    "enforces legacy boundary in t3_thread_read pagination and t3_thread_search without restricting UI or normal threads",
    () =>
      Effect.gen(function* () {
        const tempRoot = mkdtempSync(join(tmpdir(), "xtwork-legacy-mcp-read-"));
        try {
          const sourceDir = join(tempRoot, ".xiaotong-work");
          const baseDir = join(tempRoot, "v2-base");
          mkdirSync(join(sourceDir, "conversations"), { recursive: true });
          mkdirSync(baseDir, { recursive: true });

          writeJson(join(sourceDir, "conversations.json"), {
            version: 1,
            conversations: [
              {
                id: "chat-boundary",
                title: "边界隔离测试对话",
                contextDividers: ["a1"],
                createdAt: 1700004000000,
                updatedAt: 1700004010000,
              },
            ],
          });
          writeJsonl(join(sourceDir, "conversations", "chat-boundary.jsonl"), [
            {
              id: "u1",
              role: "user",
              content: "PRIVATE_BEFORE_DIVIDER_TOKEN_ALPHA",
              createdAt: 1700004001000,
            },
            {
              id: "a1",
              role: "assistant",
              content: "REPLY_BEFORE_DIVIDER_TOKEN_BETA",
              reasoning: "THINK_BEFORE_DIVIDER_GAMMA",
              createdAt: 1700004002000,
            },
            {
              id: "u2",
              role: "user",
              content: "PUBLIC_AFTER_DIVIDER_TOKEN_DELTA",
              createdAt: 1700004005000,
            },
            {
              id: "a2",
              role: "assistant",
              content: "REPLY_AFTER_DIVIDER_TOKEN_EPSILON",
              createdAt: 1700004006000,
            },
          ]);

          yield* Effect.gen(function* () {
            const importer = yield* XtworkLegacyConversationImporter;
            const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
            const threadSearch = yield* ThreadSearch.ThreadSearch;
            const eventSink = yield* EventSink.EventSinkV2;
            const managedFolders = yield* ManagedProjectFolders.ManagedProjectFolders;

            const preview = yield* importer.previewSource({ sourceDir });
            const res = yield* importer.executeImport({
              sourceDir,
              expectedPreviewFingerprint: preview.previewFingerprint,
            });
            const legacyThreadId = ThreadId.make(res.items[0]!.threadId!);

            const scratch = yield* managedFolders.ensureScratchProject;
            const normalThreadId = ThreadId.make("regular-thread-mcp-check");
            const normalRunId = RunId.make("run-regular-1");
            const now = DateTime.makeUnsafe(1700005000000);
            const normalUserMsgId = MessageId.make("msg-regular-u1");
            const normalAssistantMsgId = MessageId.make("msg-regular-a1");
            yield* eventSink.write({
              events: [
                {
                  id: EventId.make("ev-reg-create"),
                  type: "thread.created",
                  threadId: normalThreadId,
                  providerInstanceId: ProviderInstanceId.make("xtworkPi"),
                  occurredAt: now,
                  payload: {
                    createdBy: "user",
                    creationSource: "web",
                    id: normalThreadId,
                    projectId: scratch.projectId,
                    title: "普通新对话",
                    providerInstanceId: ProviderInstanceId.make("xtworkPi"),
                    modelSelection: {
                      instanceId: ProviderInstanceId.make("xtworkPi"),
                      model: "default",
                    },
                    runtimeMode: "approval-required",
                    interactionMode: "default",
                    branch: null,
                    worktreePath: null,
                    linkedPullRequest: null,
                    pullRequests: [],
                    branchPullRequest: null,
                    activeProviderThreadId: null,
                    historyOrigin: "native",
                    lineage: {
                      parentThreadId: null,
                      relationshipToParent: null,
                      rootThreadId: normalThreadId,
                    },
                    forkedFrom: null,
                    createdAt: now,
                    updatedAt: now,
                    archivedAt: null,
                    settledOverride: null,
                    settledAt: null,
                    unsettledAt: null,
                    autoSettleDisabledAt: null,
                    snoozedUntil: null,
                    snoozedAt: null,
                    pinnedAt: null,
                    pinOrderKey: null,
                    activeOrderKey: null,
                    tags: [],
                    lastVisitedAt: null,
                    deletedAt: null,
                  },
                },
                {
                  id: EventId.make("ev-reg-msg-u1"),
                  type: "message.updated",
                  threadId: normalThreadId,
                  providerInstanceId: ProviderInstanceId.make("xtworkPi"),
                  occurredAt: now,
                  payload: {
                    id: normalUserMsgId,
                    threadId: normalThreadId,
                    runId: normalRunId,
                    nodeId: null,
                    role: "user",
                    createdBy: "user",
                    creationSource: "web",
                    text: "NORMAL_THREAD_VISIBLE_OMEGA",
                    attachments: [],
                    streaming: false,
                    createdAt: now,
                    updatedAt: now,
                  },
                },
                {
                  id: EventId.make("ev-reg-item-u1"),
                  type: "turn-item.updated",
                  threadId: normalThreadId,
                  providerInstanceId: ProviderInstanceId.make("xtworkPi"),
                  occurredAt: now,
                  payload: {
                    id: TurnItemId.make("item-regular-u1"),
                    threadId: normalThreadId,
                    runId: normalRunId,
                    nodeId: null,
                    providerThreadId: null,
                    providerTurnId: null,
                    nativeItemRef: null,
                    parentItemId: null,
                    ordinal: 1,
                    title: null,
                    status: "completed",
                    startedAt: now,
                    completedAt: now,
                    updatedAt: now,
                    type: "user_message",
                    createdBy: "user",
                    creationSource: "web",
                    inputIntent: "turn_start",
                    messageId: normalUserMsgId,
                    text: "NORMAL_THREAD_VISIBLE_OMEGA",
                    attachments: [],
                  },
                },
                {
                  id: EventId.make("ev-reg-msg-a1"),
                  type: "message.updated",
                  threadId: normalThreadId,
                  providerInstanceId: ProviderInstanceId.make("xtworkPi"),
                  occurredAt: now,
                  payload: {
                    id: normalAssistantMsgId,
                    threadId: normalThreadId,
                    runId: normalRunId,
                    nodeId: null,
                    role: "assistant",
                    createdBy: "agent",
                    creationSource: "provider",
                    text: "NORMAL_THREAD_REPLY_SIGMA",
                    attachments: [],
                    streaming: false,
                    createdAt: now,
                    updatedAt: now,
                  },
                },
                {
                  id: EventId.make("ev-reg-item-a1"),
                  type: "turn-item.updated",
                  threadId: normalThreadId,
                  providerInstanceId: ProviderInstanceId.make("xtworkPi"),
                  occurredAt: now,
                  payload: {
                    id: TurnItemId.make("item-regular-a1"),
                    threadId: normalThreadId,
                    runId: normalRunId,
                    nodeId: null,
                    providerThreadId: null,
                    providerTurnId: null,
                    nativeItemRef: null,
                    parentItemId: null,
                    ordinal: 2,
                    title: null,
                    status: "completed",
                    startedAt: now,
                    completedAt: now,
                    updatedAt: now,
                    type: "assistant_message",
                    messageId: normalAssistantMsgId,
                    text: "NORMAL_THREAD_REPLY_SIGMA",
                    attachments: [],
                    streaming: false,
                  },
                },
              ],
            });

            const uiSearchBefore = yield* threadSearch.search({
              query: "PRIVATE_BEFORE_DIVIDER_TOKEN_ALPHA",
            });
            assert.isTrue(uiSearchBefore.matches.some((m) => m.threadId === legacyThreadId));

            const mcpSearchBefore = yield* threadSearch.searchThreads({
              query: "PRIVATE_BEFORE_DIVIDER_TOKEN_ALPHA",
            });
            assert.isFalse(mcpSearchBefore.matches.some((m) => m.threadId === legacyThreadId));

            const mcpSearchAfter = yield* threadSearch.searchThreads({
              query: "PUBLIC_AFTER_DIVIDER_TOKEN_DELTA",
            });
            assert.isTrue(mcpSearchAfter.matches.some((m) => m.threadId === legacyThreadId));

            const mcpSearchNormal = yield* threadSearch.searchThreads({
              query: "NORMAL_THREAD_VISIBLE_OMEGA",
            });
            assert.isTrue(mcpSearchNormal.matches.some((m) => m.threadId === normalThreadId));

            const uiFullTimeline = yield* projectionStore.getTimelinePage(legacyThreadId, {
              limit: 50,
              view: "activity",
            });
            assert.isTrue(
              uiFullTimeline.items.some(
                (row) =>
                  row.item.type === "user_message" &&
                  row.item.text.includes("PRIVATE_BEFORE_DIVIDER_TOKEN_ALPHA"),
              ),
            );
            const beforeItemId = uiFullTimeline.items.find(
              (row) =>
                row.item.type === "user_message" &&
                row.item.text.includes("PRIVATE_BEFORE_DIVIDER_TOKEN_ALPHA"),
            )!.sourceItemId;

            const mcpLayer = OrchestratorMcpService.layer.pipe(
              Layer.provide(
                Layer.mergeAll(
                  Layer.mock(ThreadManagementService.ThreadManagementService)({
                    getTimelinePage: (tid, opts) =>
                      projectionStore.getTimelinePage(tid, opts).pipe(
                        Effect.mapError(
                          (cause) =>
                            new Orchestrator.OrchestratorProjectionError({ threadId: tid, cause }),
                        ),
                      ),
                    getThreadRecords: (tid, fields, filter) =>
                      projectionStore.getThreadRecords(tid, fields, filter).pipe(
                        Effect.mapError(
                          (cause) =>
                            new Orchestrator.OrchestratorProjectionError({ threadId: tid, cause }),
                        ),
                      ),
                    getThreadShell: (tid) =>
                      projectionStore.getThreadShell(tid).pipe(
                        Effect.mapError(
                          (cause) =>
                            new Orchestrator.OrchestratorProjectionError({ threadId: tid, cause }),
                        ),
                      ),
                    getProjectThreadRecords: (inp, fields, filter) =>
                      projectionStore.getThreadRecords(inp.threadId, fields, filter).pipe(
                        Effect.mapError(
                          (cause) =>
                            new ThreadManagementService.ThreadManagementProjectionLoadError({
                              projectId: inp.projectId,
                              threadId: inp.threadId,
                              cause,
                            }),
                        ),
                      ),
                    getRunCount: (tid) =>
                      projectionStore.getRunCount(tid).pipe(
                        Effect.mapError(
                          (cause) =>
                            new Orchestrator.OrchestratorProjectionError({ threadId: tid, cause }),
                        ),
                      ),
                  } satisfies Partial<ThreadManagementService.ThreadManagementService["Service"]>),
                  Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
                  Layer.mock(GitVcsDriver.GitVcsDriver)({}),
                  ServerSettings.layerTest(),
                  Layer.mock(ProviderRegistry.ProviderRegistry)({
                    getProviders: Effect.succeed([]),
                  } satisfies Partial<ProviderRegistry.ProviderRegistry["Service"]>),
                  Layer.mock(ProjectService.ProjectService)({}),
                  Layer.mock(SecretRequests.SecretRequests)({}),
                  Layer.mock(RemoteDelegation.RemoteDelegation)({}),
                  Layer.mock(ScheduledTaskService.ScheduledTaskService)({
                    list: () => Effect.succeed({ tasks: [] }),
                  } satisfies Partial<ScheduledTaskService.ScheduledTaskService["Service"]>),
                  Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
                    list: () => Effect.succeed([]),
                  } satisfies Partial<ProviderAdapterRegistry.ProviderAdapterRegistryV2["Service"]>),
                  NodeCrypto.layer,
                ),
              ),
            );

            const scope = {
              environmentId: EnvironmentId.make("env-legacy-mcp"),
              requestNamespace: "ns-legacy-mcp",
              thread: {
                threadId: normalThreadId,
                providerSessionId: "ps-legacy-mcp",
                providerInstanceId: ProviderInstanceId.make("xtworkPi"),
              },
              client: undefined,
              capabilities: new Set(["orchestration" as const]),
              issuedAt: 1,
            };

            yield* Effect.gen(function* () {
              const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;

              const backPage1 = yield* mcp.readThread(scope, {
                threadId: legacyThreadId,
                limit: 1,
              });
              assert.equal(backPage1.items.length, 1);
              assert.include(backPage1.items[0]!.text ?? "", "REPLY_AFTER_DIVIDER_TOKEN_EPSILON");
              assert.isNotNull(backPage1.earlierPosition);

              const backPage2 = yield* mcp.readThread(scope, {
                threadId: legacyThreadId,
                limit: 1,
                beforePosition: backPage1.earlierPosition!,
              });
              assert.equal(backPage2.items.length, 1);
              assert.include(backPage2.items[0]!.text ?? "", "PUBLIC_AFTER_DIVIDER_TOKEN_DELTA");
              assert.isNull(backPage2.earlierPosition);

              const fwdActivity = yield* mcp.readThread(scope, {
                threadId: legacyThreadId,
                afterPosition: -1,
                limit: 20,
                view: "activity",
              });
              const allTexts = fwdActivity.items.map((item) => item.text ?? "").join("\n");
              assert.notInclude(allTexts, "PRIVATE_BEFORE_DIVIDER_TOKEN_ALPHA");
              assert.notInclude(allTexts, "REPLY_BEFORE_DIVIDER_TOKEN_BETA");
              assert.notInclude(allTexts, "THINK_BEFORE_DIVIDER_GAMMA");
              assert.include(allTexts, "PUBLIC_AFTER_DIVIDER_TOKEN_DELTA");

              const directBefore = yield* mcp.readThread(scope, {
                threadId: legacyThreadId,
                itemId: beforeItemId,
              });
              assert.equal(directBefore.items.length, 0);

              const normalRead = yield* mcp.readThread(scope, {
                threadId: normalThreadId,
                afterPosition: -1,
                limit: 10,
              });
              assert.equal(normalRead.items.length, 2);
              assert.include(normalRead.items[0]!.text ?? "", "NORMAL_THREAD_VISIBLE_OMEGA");
              assert.include(normalRead.items[1]!.text ?? "", "NORMAL_THREAD_REPLY_SIGMA");
            }).pipe(Effect.provide(mcpLayer));
          }).pipe(Effect.provide(makeServerHarness(baseDir)));
        } finally {
          rmSync(tempRoot, { recursive: true, force: true });
        }
      }),
  );

  it.effect(
    "rolls back healthy attachment write failures atomically across platforms and allows targeted retry without breaking on previously succeeded items",
    () =>
      Effect.gen(function* () {
        const tempRoot = mkdtempSync(join(tmpdir(), "xtwork-legacy-att-rollback-"));
        const baseDir = join(tempRoot, "v2-base");
        try {
          const sourceDir = join(tempRoot, ".xiaotong-work");
          mkdirSync(join(sourceDir, "conversations"), { recursive: true });
          mkdirSync(join(sourceDir, "attachments", "c-art"), { recursive: true });
          mkdirSync(join(sourceDir, "attachments", "c-multi"), { recursive: true });
          mkdirSync(baseDir, { recursive: true });

          writeFileSync(join(sourceDir, "attachments", "c-art", "ai-only.png"), VALID_PNG_A);
          writeFileSync(join(sourceDir, "attachments", "c-art", "with-text.png"), VALID_PNG_B);
          writeFileSync(join(sourceDir, "attachments", "c-multi", "first.png"), VALID_PNG_A);
          writeFileSync(join(sourceDir, "attachments", "c-multi", "second.png"), VALID_PNG_B);

          writeJson(join(sourceDir, "conversations.json"), {
            version: 1,
            conversations: [
              { id: "c-ok", title: "纯文本会话", createdAt: 1700006000000, updatedAt: 1700006001000 },
              {
                id: "c-missing-src",
                title: "源附件原本缺失",
                createdAt: 1700006010000,
                updatedAt: 1700006011000,
              },
              {
                id: "c-art",
                title: "健康双图会话",
                createdAt: 1700006020000,
                updatedAt: 1700006025000,
              },
              {
                id: "c-multi",
                title: "多图第二张失败回滚",
                createdAt: 1700006030000,
                updatedAt: 1700006035000,
              },
            ],
          });

          writeJsonl(join(sourceDir, "conversations", "c-ok.jsonl"), [
            { id: "ok1", role: "user", content: "普通文本消息", createdAt: 1700006000500 },
          ]);
          writeJsonl(join(sourceDir, "conversations", "c-missing-src.jsonl"), [
            {
              id: "m1",
              role: "user",
              content: "源附件本来就不存在但正文必须保留",
              createdAt: 1700006010500,
              attachments: [
                {
                  id: "orig-miss",
                  filename: "gone.png",
                  mediaType: "image/png",
                  localPath: "c-missing-src/gone.png",
                  size: 123,
                },
              ],
            },
          ]);
          writeJsonl(join(sourceDir, "conversations", "c-art.jsonl"), [
            { id: "u1", role: "user", content: "生成两张图", createdAt: 1700006021000 },
            {
              id: "a1",
              role: "assistant",
              content: "",
              createdAt: 1700006022000,
              attachments: [
                {
                  id: "art-1",
                  filename: "ai-only.png",
                  mediaType: "image/png",
                  localPath: "c-art/ai-only.png",
                  size: VALID_PNG_A.byteLength,
                },
              ],
            },
            {
              id: "a2",
              role: "assistant",
              content: "这是带文字的第二张图",
              createdAt: 1700006023000,
              attachments: [
                {
                  id: "art-2",
                  filename: "with-text.png",
                  mediaType: "image/png",
                  localPath: "c-art/with-text.png",
                  size: VALID_PNG_B.byteLength,
                },
              ],
            },
          ]);
          writeJsonl(join(sourceDir, "conversations", "c-multi.jsonl"), [
            {
              id: "mu1",
              role: "user",
              content: "一次发两张图",
              createdAt: 1700006031000,
              attachments: [
                {
                  id: "mf-1",
                  filename: "first.png",
                  mediaType: "image/png",
                  localPath: "c-multi/first.png",
                  size: VALID_PNG_A.byteLength,
                },
                {
                  id: "mf-2",
                  filename: "second.png",
                  mediaType: "image/png",
                  localPath: "c-multi/second.png",
                  size: VALID_PNG_B.byteLength,
                },
              ],
            },
          ]);

          yield* Effect.gen(function* () {
            const importer = yield* XtworkLegacyConversationImporter;
            const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
            const config = yield* ServerConfig.ServerConfig;
            const sql = yield* SqlClient.SqlClient;
            const attachmentsDir = config.attachmentsDir;

            const preview = yield* importer.previewSource({ sourceDir });
            const origFp = preview.previewFingerprint;

            rmSync(attachmentsDir, { recursive: true, force: true });
            mkdirSync(join(attachmentsDir, ".."), { recursive: true });
            writeFileSync(attachmentsDir, "blocked-target-dir");
            const firstRun = yield* importer.executeImport({
              sourceDir,
              expectedPreviewFingerprint: origFp,
            });
            const okOutcome = firstRun.items.find((i) => i.sessionKey === "chat:c-ok")!;
            const missingOutcome = firstRun.items.find(
              (i) => i.sessionKey === "chat:c-missing-src",
            )!;
            const artOutcome = firstRun.items.find((i) => i.sessionKey === "chat:c-art")!;
            const multiOutcome = firstRun.items.find((i) => i.sessionKey === "chat:c-multi")!;

            assert.equal(okOutcome.status, "imported");
            assert.equal(missingOutcome.status, "imported");
            assert.equal(missingOutcome.attachmentsMissing, 1);

            assert.equal(artOutcome.status, "failed");
            assert.equal(artOutcome.attachmentsImported, 0);
            assert.isDefined(artOutcome.error);
            assert.notInclude(artOutcome.error!, attachmentsDir);
            assert.notInclude(artOutcome.error!, sourceDir);
            assert.equal(multiOutcome.status, "failed");

            const artLedger = yield* sql<{ readonly ledger_key: string }>`
              SELECT ledger_key FROM xtwork_legacy_import_threads
              WHERE source_session_id = 'c-art'
            `;
            assert.equal(artLedger.length, 0);

            rmSync(attachmentsDir, { force: true });
            mkdirSync(attachmentsDir, { recursive: true });

            const retryArt = yield* importer.executeImport({
              sourceDir,
              expectedPreviewFingerprint: origFp,
              retrySessionKeys: ["chat:c-art"],
            });
            assert.equal(retryArt.summary.imported, 1);
            assert.equal(retryArt.summary.attachmentsImported, 2);
            const artThreadId = ThreadId.make(retryArt.items[0]!.threadId!);
            const artProj = yield* projectionStore.getThreadProjection(artThreadId);
            const aiOnlyItem = artProj.turnItems.find(
              (item) => item.type === "assistant_message" && item.text === "",
            );
            assert.isDefined(aiOnlyItem);
            if (aiOnlyItem?.type === "assistant_message") {
              assert.equal(aiOnlyItem.attachments?.length ?? 0, 1);
            }

            const multiInspected = (
              yield* Effect.promise(() => inspectLegacyConversationSource({ sourceDir }))
            ).conversations.find((c) => c.sourceSessionId === "c-multi")!;
            const multiThreadId = ThreadId.make(
              `legacy-chat-${sha256BufferHex(
                Buffer.from(
                  JSON.stringify(["chat", "c-multi", multiInspected.originFingerprint, "", 0]),
                ),
              ).slice(0, 24)}`,
            );
            const secondSha = sha256BufferHex(VALID_PNG_B);
            const secondBaseKey = `chat:0:user:mu1:1:user:mu1:1:second.png:${secondSha.slice(0, 24)}`;
            const blockingDirs: string[] = [];
            for (let salt = 0; salt < 4; salt += 1) {
              const stableKey =
                salt === 0 ? secondBaseKey : `${secondBaseKey}:s${salt}:${secondSha}`;
              const id = createDeterministicAttachmentId(multiThreadId, stableKey)!;
              const dest = resolveAttachmentRelativePath({
                attachmentsDir,
                relativePath: `${id}.png`,
              })!;
              mkdirSync(dest, { recursive: true });
              blockingDirs.push(dest);
            }

            const beforeMultiFiles = new Set(readdirSync(attachmentsDir));
            const multiFail = yield* importer.executeImport({
              sourceDir,
              expectedPreviewFingerprint: origFp,
              retrySessionKeys: ["chat:c-multi"],
            });
            assert.equal(multiFail.summary.failed, 1);
            assert.equal(multiFail.items[0]!.status, "failed");
            assert.notInclude(multiFail.items[0]!.error ?? "", attachmentsDir);

            const afterMultiFiles = readdirSync(attachmentsDir);
            const leakedFiles = afterMultiFiles.filter((name) => !beforeMultiFiles.has(name));
            assert.deepEqual(leakedFiles, []);

            for (const dir of blockingDirs) {
              rmSync(dir, { recursive: true, force: true });
            }

            const retryMulti = yield* importer.executeImport({
              sourceDir,
              expectedPreviewFingerprint: origFp,
              retrySessionKeys: ["chat:c-multi"],
            });
            assert.equal(retryMulti.summary.imported, 1);
            assert.equal(retryMulti.summary.attachmentsImported, 2);
          }).pipe(Effect.provide(makeServerHarness(baseDir)));
        } finally {
          rmSync(tempRoot, { recursive: true, force: true });
        }
      }),
  );

  it.effect(
    "rejects target-state drift after preview, deduplicates title-only changes with dividers, and does not skip stricter short prefixes",
    () =>
      Effect.gen(function* () {
        const tempRoot = mkdtempSync(join(tmpdir(), "xtwork-legacy-drift-dedup-"));
        try {
          const sourceDir = join(tempRoot, ".xiaotong-work");
          const baseDir = join(tempRoot, "v2-base");
          mkdirSync(join(sourceDir, "conversations"), { recursive: true });
          mkdirSync(baseDir, { recursive: true });

          writeJson(join(sourceDir, "conversations.json"), {
            version: 1,
            conversations: [
              {
                id: "c-drift",
                title: "目标漂移测试",
                createdAt: 1700007000000,
                updatedAt: 1700007005000,
              },
              {
                id: "c-title",
                title: "原标题",
                contextDividers: ["tu1"],
                createdAt: 1700007100000,
                updatedAt: 1700007105000,
              },
              {
                id: "c-prefix",
                title: "三轮无限历史",
                contextLength: "infinite",
                createdAt: 1700007200000,
                updatedAt: 1700007210000,
              },
            ],
          });

          writeJsonl(join(sourceDir, "conversations", "c-drift.jsonl"), [
            { id: "du1", role: "user", content: "第一轮", createdAt: 1700007001000 },
            { id: "da1", role: "assistant", content: "回复一", createdAt: 1700007002000 },
          ]);
          writeJsonl(join(sourceDir, "conversations", "c-title.jsonl"), [
            { id: "tu1", role: "user", content: "分隔线前", createdAt: 1700007101000 },
            { id: "tu2", role: "user", content: "分隔线后", createdAt: 1700007102000 },
          ]);
          writeJsonl(join(sourceDir, "conversations", "c-prefix.jsonl"), [
            { id: "pu1", role: "user", content: "第一轮私密", createdAt: 1700007201000 },
            { id: "pa1", role: "assistant", content: "第一轮答复", createdAt: 1700007202000 },
            { id: "pu2", role: "user", content: "第二轮内容", createdAt: 1700007203000 },
            { id: "pa2", role: "assistant", content: "第二轮答复", createdAt: 1700007204000 },
            { id: "pu3", role: "user", content: "第三轮内容", createdAt: 1700007205000 },
            { id: "pa3", role: "assistant", content: "第三轮答复", createdAt: 1700007206000 },
          ]);

          yield* Effect.gen(function* () {
            const importer = yield* XtworkLegacyConversationImporter;
            const eventSink = yield* EventSink.EventSinkV2;
            const projectionStore = yield* ProjectionStore.ProjectionStoreV2;

            const p1 = yield* importer.previewSource({ sourceDir });
            const r1 = yield* importer.executeImport({
              sourceDir,
              expectedPreviewFingerprint: p1.previewFingerprint,
            });
            assert.equal(r1.summary.imported, 3);
            const driftThreadId = ThreadId.make(
              r1.items.find((i) => i.sessionKey === "chat:c-drift")!.threadId!,
            );

            writeJsonl(join(sourceDir, "conversations", "c-drift.jsonl"), [
              { id: "du1", role: "user", content: "第一轮", createdAt: 1700007001000 },
              { id: "da1", role: "assistant", content: "回复一", createdAt: 1700007002000 },
              { id: "du2", role: "user", content: "追加第二轮", createdAt: 1700007008000 },
            ]);
            const pUpdate = yield* importer.previewSource({ sourceDir });
            assert.equal(
              pUpdate.sessions.find((s) => s.sessionKey === "chat:c-drift")!.action,
              "update",
            );

            const runNow = DateTime.makeUnsafe(1700008000000);
            const runId = RunId.make("run-other-window-1");
            const msgId = MessageId.make("msg-other-window-1");
            yield* eventSink.write({
              events: [
                {
                  id: EventId.make("ev-other-win-run"),
                  type: "run.created",
                  threadId: driftThreadId,
                  providerInstanceId: ProviderInstanceId.make("xtworkPi"),
                  occurredAt: runNow,
                  payload: {
                    id: runId,
                    threadId: driftThreadId,
                    ordinal: PositiveInt.make(1),
                    providerInstanceId: ProviderInstanceId.make("xtworkPi"),
                    modelSelection: {
                      instanceId: ProviderInstanceId.make("xtworkPi"),
                      model: "default",
                    },
                    providerThreadId: null,
                    userMessageId: msgId,
                    rootNodeId: null,
                    activeAttemptId: null,
                    status: "completed",
                    requestedAt: runNow,
                    startedAt: runNow,
                    completedAt: runNow,
                    checkpointId: null,
                    contextHandoffId: null,
                  },
                },
              ],
            });

            const driftExit = yield* Effect.exit(
              importer.executeImport({
                sourceDir,
                expectedPreviewFingerprint: pUpdate.previewFingerprint,
              }),
            );
            assert.isTrue(Exit.isFailure(driftExit));
            if (Exit.isFailure(driftExit)) {
              assert.isTrue(
                driftExit.cause.reasons.some(
                  (r) =>
                    r._tag === "Fail" && Schema.is(LegacyImportPreviewDriftedError)(r.error),
                ),
              );
            }

            const pAfterDrift = yield* importer.previewSource({ sourceDir });
            assert.equal(
              pAfterDrift.sessions.find((s) => s.sessionKey === "chat:c-drift")!.action,
              "import_as_copy",
            );

            writeJson(join(sourceDir, "conversations.json"), {
              version: 1,
              conversations: [
                {
                  id: "c-title",
                  title: "修改后的标题",
                  contextDividers: ["tu1"],
                  createdAt: 1700007100000,
                  updatedAt: 1700007105000,
                },
                {
                  id: "c-prefix",
                  title: "两轮严格限制快照",
                  contextLength: 1,
                  createdAt: 1700007200000,
                  updatedAt: 1700007204000,
                },
              ],
            });
            writeJsonl(join(sourceDir, "conversations", "c-prefix.jsonl"), [
              { id: "pu1", role: "user", content: "第一轮私密", createdAt: 1700007201000 },
              { id: "pa1", role: "assistant", content: "第一轮答复", createdAt: 1700007202000 },
              { id: "pu2", role: "user", content: "第二轮内容", createdAt: 1700007203000 },
              { id: "pa2", role: "assistant", content: "第二轮答复", createdAt: 1700007204000 },
            ]);
            rmSync(join(sourceDir, "conversations", "c-drift.jsonl"));

            const pDedup = yield* importer.previewSource({ sourceDir });
            assert.equal(
              pDedup.sessions.find((s) => s.sessionKey === "chat:c-title")!.action,
              "skip_existing",
            );
            assert.equal(
              pDedup.sessions.find((s) => s.sessionKey === "chat:c-prefix")!.action,
              "import_as_copy",
            );

            const rDedup = yield* importer.executeImport({
              sourceDir,
              expectedPreviewFingerprint: pDedup.previewFingerprint,
            });
            assert.equal(rDedup.summary.skippedExisting, 1);
            assert.equal(rDedup.summary.importedAsCopy, 1);
            const prefixCopyId = ThreadId.make(
              rDedup.items.find((i) => i.sessionKey === "chat:c-prefix")!.threadId!,
            );
            const prefixCopyProj = yield* projectionStore.getThreadProjection(prefixCopyId);
            const prefixCopyHandoff = yield* ContextHandoffService.readForkHistoryItems(
              projectionStore,
              {
                thread: prefixCopyProj.thread,
                runs: prefixCopyProj.runs,
                attempts: prefixCopyProj.attempts,
              },
              { ordinal: 1 },
            );
            const handoffText = prefixCopyHandoff
              .map((item) =>
                item.type === "user_message" || item.type === "assistant_message" ? item.text : "",
              )
              .join("\n");
            assert.notInclude(handoffText, "第一轮私密");
            assert.include(handoffText, "第二轮内容");
          }).pipe(Effect.provide(makeServerHarness(baseDir)));
        } finally {
          rmSync(tempRoot, { recursive: true, force: true });
        }
      }),
  );
});
