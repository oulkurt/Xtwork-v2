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
import { assert, describe, it, vi } from "@effect/vitest";
import {
  ChatAttachmentId,
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  PositiveInt,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  RunId,
  RuntimeRequestId,
  ScheduledTaskId,
  TextGenerationError,
  ThreadId,
  TurnItemId,
  type OrchestrationV2DomainEvent,
} from "@t3tools/contracts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { OPEN_ARTIFACTS_BUILTIN_TYPES } from "@t3tools/shared/xtworkArtifacts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import * as GitManager from "../git/GitManager.ts";
import * as GitWorkflow from "../git/GitWorkflowService.ts";
import * as OrchestratorMcpService from "../mcp/OrchestratorMcpService.ts";
import { CodexProviderCapabilitiesV2 } from "../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as ContextHandoffService from "../orchestration-v2/ContextHandoffService.ts";
import * as EffectWorker from "../orchestration-v2/EffectWorker.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ThreadSearch from "../orchestration-v2/ThreadSearch.ts";
import * as ThreadTitleRegenerationService from "../orchestration-v2/ThreadTitleRegenerationService.ts";
import * as RuntimeLayer from "../orchestration-v2/runtimeLayer.ts";
import * as ProviderReplayHarness from "../orchestration-v2/testkit/ProviderReplayHarness.ts";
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
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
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
  LegacyImportProjectTargetError,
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
import { startFakeDaemon } from "../vendor/open-artifacts/testing.mjs";
import { XtworkArtifacts, makeService as makeArtifactsService } from "./artifactsService.ts";
import {
  isWindowsDevicePath,
  isWindowsDriveRelativePath,
  normalizeLegacyProjectPath,
  probeLegacyProjectDirectory,
  sha256BufferHex,
} from "./legacySourceSecurity.ts";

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

const makeTestCodexAdapter = (options?: {
  readonly cwd?: string;
  readonly shouldFailOpenSession?: () => boolean;
  readonly onStartTurn?: (turn: { readonly runId: RunId; readonly prompt: string }) => void;
}): ProviderAdapter.ProviderAdapterV2["Service"] => {
  const instanceId = ProviderInstanceId.make("codex");
  const driver = ProviderDriverKind.make("codex");
  let nativeSeq = 0;
  return {
    instanceId,
    driver,
    getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
    openSession:
      options?.onStartTurn === undefined && options?.shouldFailOpenSession === undefined
        ? () => Effect.die("unused")
        : (openInput) =>
            Effect.gen(function* () {
              if (options?.shouldFailOpenSession?.()) {
                return yield* new ProviderAdapter.ProviderAdapterOpenSessionError({
                  driver,
                  providerSessionId: openInput.providerSessionId,
                  requiresSignIn: true,
                  cause: "temporary provider outage",
                });
              }
              const now = yield* DateTime.now;
              const session = {
                instanceId,
                driver,
                providerSessionId: openInput.providerSessionId,
                providerSession: {
                  id: openInput.providerSessionId,
                  driver,
                  providerInstanceId: instanceId,
                  status: "ready",
                  cwd: options?.cwd ?? process.cwd(),
                  model: "gpt-5.1-codex",
                  capabilities: CodexProviderCapabilitiesV2,
                  lastError: null,
                  createdAt: now,
                  updatedAt: now,
                },
                events: Stream.never,
                ensureThread: (threadInput) => {
                  const existing = threadInput.existingProviderThread;
                  const nextRef =
                    threadInput.forceNewNativeThread || existing?.nativeThreadRef == null
                      ? {
                          driver,
                          nativeId: `native-codex-${++nativeSeq}`,
                          strength: "strong" as const,
                        }
                      : existing.nativeThreadRef;
                  return Effect.succeed({
                    id: existing?.id ?? ProviderThreadId.make(`pt-codex-${nativeSeq}`),
                    driver,
                    providerInstanceId: instanceId,
                    providerSessionId: openInput.providerSessionId,
                    appThreadId: threadInput.threadId,
                    ownerNodeId: existing?.ownerNodeId ?? null,
                    nativeThreadRef: nextRef,
                    nativeConversationHeadRef: existing?.nativeConversationHeadRef ?? null,
                    status: "idle",
                    firstRunOrdinal: existing?.firstRunOrdinal ?? 1,
                    lastRunOrdinal: existing?.lastRunOrdinal ?? 1,
                    handoffIds: existing?.handoffIds ?? [],
                    forkedFrom: existing?.forkedFrom ?? null,
                    createdAt: existing?.createdAt ?? now,
                    updatedAt: now,
                  });
                },
                resumeThread: (resumeInput) => Effect.succeed(resumeInput.providerThread),
                startTurn: (turnInput) =>
                  Effect.sync(() => {
                    options?.onStartTurn?.({
                      runId: turnInput.runId,
                      prompt: turnInput.message.text,
                    });
                  }),
                steerTurn: () => Effect.void,
                interruptTurn: () => Effect.void,
                stopSubagent: () => Effect.void,
                respondToRuntimeRequest: () => Effect.void,
                readThreadSnapshot: () => Effect.die("unused"),
                rollbackThread: () => Effect.die("unused"),
                forkThread: () => Effect.die("unused"),
              } satisfies ProviderAdapter.ProviderAdapterV2SessionRuntime;
              return session;
            }),
  } satisfies ProviderAdapter.ProviderAdapterV2["Service"];
};

const makeOrchestratorImportHarness = (options: {
  readonly baseDir: string;
  readonly name: string;
  readonly adapters: ReadonlyArray<ProviderAdapter.ProviderAdapterV2["Service"]>;
  readonly wrapProjectionStore?: (
    store: ProjectionStore.ProjectionStoreV2Shape,
  ) => ProjectionStore.ProjectionStoreV2Shape;
  readonly generateThreadTitle?: TextGeneration.TextGeneration["Service"]["generateThreadTitle"];
}) => {
  const layerDatabase = SqlitePersistence.layerMemory;
  const layerRegistry = ProviderAdapterRegistry.layerFromAdapters(options.adapters);
  const layerOrchestrator = ProviderReplayHarness.layerWithRegistry(
    { name: options.name },
    layerRegistry,
    {
      databaseLayer: layerDatabase,
      runEffectWorker: false,
      ...(options.wrapProjectionStore === undefined
        ? {}
        : { wrapProjectionStore: options.wrapProjectionStore }),
    },
  );
  const layerPlatform = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
  const layerServerSettings = ServerSettings.layerTest({});
  const layerServerConfig = ServerConfig.layerTest(options.baseDir, options.baseDir);
  const layerConfigAndSettings = Layer.mergeAll(layerServerConfig, layerServerSettings).pipe(
    Layer.provideMerge(layerPlatform),
  );
  const layerVcs = Layer.mergeAll(
    layerEnrichment,
    WorkspacePaths.layer,
    layerGitWorkflow.pipe(Layer.provideMerge(layerRealGit)),
  ).pipe(Layer.provideMerge(layerConfigAndSettings));
  const layerProjectStore = ProjectStore.layer.pipe(Layer.provide(layerDatabase));
  const layerProjectionStore = ProjectionStore.layer.pipe(Layer.provide(layerDatabase));
  const layerProjectService = RuntimeLayer.layerProjectService.pipe(
    Layer.provide(Layer.mergeAll(layerDatabase, layerVcs)),
  );
  const layerManagedFolders = ManagedProjectFolders.layer.pipe(
    Layer.provide(Layer.mergeAll(layerProjectService, layerVcs)),
  );
  const layerImporter = importerLayer.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerDatabase,
        layerOrchestrator,
        layerProjectionStore,
        layerManagedFolders,
        layerProjectService,
        layerVcs,
      ),
    ),
  );
  const layerThreadManagement = ThreadManagementService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerOrchestrator,
        layerServerSettings,
        CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase)),
      ),
    ),
  );
  const layerTitleRegeneration = ThreadTitleRegenerationService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerThreadManagement,
        layerProjectStore,
        Layer.mock(TextGeneration.TextGeneration)({
          generateThreadTitle:
            options.generateThreadTitle ?? (() => Effect.succeed({ title: "Clean Fork Topic" })),
        }),
        layerServerSettings,
        layerPlatform,
      ),
    ),
  );
  return Layer.mergeAll(
    layerDatabase,
    layerOrchestrator,
    layerProjectionStore,
    layerImporter,
    layerThreadManagement,
    layerTitleRegeneration,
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
    "enforces legacy boundary in thread_read pagination and thread_search without restricting UI or normal threads",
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

  it.effect(
    "assigns neutral titles to all unnamed normal chats, preserves explicit/manual titles, and parses colon filenames in mixed Agent attached_files",
    () =>
      Effect.gen(function* () {
        const tempRoot = mkdtempSync(join(tmpdir(), "xtwork-legacy-title-colon-"));
        try {
          const orphanDir = join(tempRoot, "orphan-only");
          mkdirSync(join(orphanDir, "conversations"), { recursive: true });
          writeJsonl(join(orphanDir, "conversations", "orphan-chat.jsonl"), [
            { id: "ou1", role: "user", content: "OLD_CLOSED_730 私密首句", createdAt: 1700009001000 },
            { id: "oa1", role: "assistant", content: "收到", createdAt: 1700009002000 },
          ]);

          const orphanInspected = yield* Effect.promise(() =>
            inspectLegacyConversationSource({ sourceDir: orphanDir }),
          );
          const orphanConv = orphanInspected.conversations[0]!;
          assert.match(orphanConv.title, /^旧版对话 \d{4}-\d{2}-\d{2} · [0-9a-f]{6}$/);
          assert.notInclude(orphanConv.title, "OLD_CLOSED_730");

          const sourceDir = join(tempRoot, ".xiaotong-work");
          const baseDir = join(tempRoot, "v2-base");
          const agentAttachDir = join(
            sourceDir,
            "agent-workspaces",
            "work",
            "agent-colon",
            "attachments",
          );
          mkdirSync(join(sourceDir, "conversations"), { recursive: true });
          mkdirSync(agentAttachDir, { recursive: true });
          mkdirSync(baseDir, { recursive: true });
          writeFileSync(join(agentAttachDir, "normal.png"), VALID_PNG_A);
          writeFileSync(join(agentAttachDir, "second.png"), VALID_PNG_B);

          writeJson(join(sourceDir, "conversations.json"), {
            version: 1,
            conversations: [
              {
                id: "chat-unnamed-open",
                title: "",
                createdAt: 1700009100000,
                updatedAt: 1700009102000,
              },
              {
                id: "chat-unnamed-divided",
                contextDividers: ["du1"],
                createdAt: 1700009110000,
                updatedAt: 1700009112000,
              },
              {
                id: "chat-explicit",
                title: "用户明确命名",
                createdAt: 1700009120000,
                updatedAt: 1700009122000,
              },
            ],
          });
          writeJsonl(join(sourceDir, "conversations", "chat-unnamed-open.jsonl"), [
            { id: "uo1", role: "user", content: "OLD_CLOSED_730 无限制首句", createdAt: 1700009101000 },
            { id: "ua1", role: "assistant", content: "答复", createdAt: 1700009102000 },
          ]);
          writeJsonl(join(sourceDir, "conversations", "chat-unnamed-divided.jsonl"), [
            { id: "du1", role: "user", content: "OLD_CLOSED_730 分隔前首句", createdAt: 1700009111000 },
            { id: "du2", role: "user", content: "分隔后新句", createdAt: 1700009112000 },
          ]);
          writeJsonl(join(sourceDir, "conversations", "chat-explicit.jsonl"), [
            { id: "eu1", role: "user", content: "显式标题内容", createdAt: 1700009121000 },
          ]);

          writeJson(join(sourceDir, "agent-workspaces.json"), {
            version: 1,
            workspaces: [{ id: "ws-work", name: "工作区", slug: "work" }],
          });
          writeJson(join(sourceDir, "agent-sessions.json"), {
            version: 1,
            sessions: [
              {
                id: "agent-colon",
                title: "混排冒号文件名",
                workspaceId: "ws-work",
                createdAt: 1700009200000,
                updatedAt: 1700009205000,
              },
            ],
          });

          const mixedAttachedMsg = [
            "<attached_files>",
            "- Q4: notes.txt: /old-machine/side/Q4: notes.txt",
            "- Q4: win.txt: C:\\old-machine\\side\\Q4: win.txt",
            "- normal.png: /old-machine/.xiaotong-work/agent-workspaces/work/agent-colon/attachments/normal.png",
            "- second.png: C:\\old-machine\\.xiaotong-work\\agent-workspaces\\work\\agent-colon\\attachments\\second.png",
            "</attached_files>",
            "",
            "请分析这两张合法图，忽略外部引用。",
          ].join("\n");
          const handwrittenXmlExample = [
            "<attached_files>",
            "- demo: hello world",
            "- docs: https://example.com/a.png",
            "</attached_files>",
          ].join("\n");

          writeJsonl(join(sourceDir, "agent-sessions", "agent-colon.jsonl"), [
            { type: "user", _createdAt: 1700009201000, message: { content: mixedAttachedMsg } },
            { type: "assistant", _createdAt: 1700009202000, message: { content: "收到图片" } },
            { type: "user", _createdAt: 1700009203000, message: { content: handwrittenXmlExample } },
          ]);

          yield* Effect.gen(function* () {
            const importer = yield* XtworkLegacyConversationImporter;
            const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
            const eventSink = yield* EventSink.EventSinkV2;
            const threadSearch = yield* ThreadSearch.ThreadSearch;

            const preview = yield* importer.previewSource({ sourceDir });
            const openItem = preview.sessions.find((s) => s.sessionKey === "chat:chat-unnamed-open")!;
            const divItem = preview.sessions.find(
              (s) => s.sessionKey === "chat:chat-unnamed-divided",
            )!;
            const explicitItem = preview.sessions.find((s) => s.sessionKey === "chat:chat-explicit")!;
            assert.match(openItem.title, /^旧版对话 \d{4}-\d{2}-\d{2} · [0-9a-f]{6}$/);
            assert.match(divItem.title, /^旧版对话 \d{4}-\d{2}-\d{2} · [0-9a-f]{6}$/);
            assert.notInclude(openItem.title, "OLD_CLOSED_730");
            assert.notInclude(divItem.title, "OLD_CLOSED_730");
            assert.equal(explicitItem.title, "用户明确命名");

            const agentPreview = preview.sessions.find((s) => s.sessionKey === "agent:agent-colon")!;
            assert.equal(agentPreview.attachmentStats.importableImages, 2);
            assert.equal(agentPreview.attachmentStats.blockedExternal, 2);

            const res = yield* importer.executeImport({
              sourceDir,
              expectedPreviewFingerprint: preview.previewFingerprint,
            });
            assert.equal(res.summary.imported, 4);

            const openThreadId = ThreadId.make(
              res.items.find((i) => i.sessionKey === "chat:chat-unnamed-open")!.threadId!,
            );
            const openProj = yield* projectionStore.getThreadProjection(openThreadId);
            assert.notInclude(openProj.thread.title, "OLD_CLOSED_730");

            const uiSearch = yield* threadSearch.search({ query: "OLD_CLOSED_730" });
            assert.isTrue(uiSearch.matches.some((m) => m.threadId === openThreadId));

            const renameNow = DateTime.makeUnsafe(1700009300000);
            yield* eventSink.write({
              events: [
                {
                  id: EventId.make("ev-manual-rename-open"),
                  type: "thread.metadata-updated",
                  threadId: openThreadId,
                  occurredAt: renameNow,
                  payload: { ...openProj.thread, title: "用户手动重命名", updatedAt: renameNow },
                },
              ],
            });

            writeJson(join(sourceDir, "conversations.json"), {
              version: 1,
              conversations: [
                {
                  id: "chat-unnamed-open",
                  title: "",
                  contextDividers: ["ua1"],
                  createdAt: 1700009100000,
                  updatedAt: 1700009400000,
                },
                {
                  id: "chat-unnamed-divided",
                  contextDividers: ["du1"],
                  createdAt: 1700009110000,
                  updatedAt: 1700009112000,
                },
                {
                  id: "chat-explicit",
                  title: "用户明确命名",
                  createdAt: 1700009120000,
                  updatedAt: 1700009122000,
                },
              ],
            });
            writeJsonl(join(sourceDir, "conversations", "chat-unnamed-open.jsonl"), [
              { id: "uo1", role: "user", content: "OLD_CLOSED_730 无限制首句", createdAt: 1700009101000 },
              { id: "ua1", role: "assistant", content: "答复", createdAt: 1700009102000 },
              { id: "uo2", role: "user", content: "追加分隔后消息", createdAt: 1700009400000 },
            ]);
            const pAppend = yield* importer.previewSource({ sourceDir });
            const rAppend = yield* importer.executeImport({
              sourceDir,
              expectedPreviewFingerprint: pAppend.previewFingerprint,
            });
            assert.equal(rAppend.summary.updated, 1);
            const openAfterAppend = yield* projectionStore.getThreadProjection(openThreadId);
            assert.equal(openAfterAppend.thread.title, "用户手动重命名");

            const agentThreadId = ThreadId.make(
              res.items.find((i) => i.sessionKey === "agent:agent-colon")!.threadId!,
            );
            const agentProj = yield* projectionStore.getThreadProjection(agentThreadId);
            const agentUsers = agentProj.turnItems.filter((item) => item.type === "user_message");
            assert.equal(agentUsers.length, 2);
            const firstUser = agentUsers[0]!;
            assert.equal(firstUser.type, "user_message");
            if (firstUser.type === "user_message") {
              assert.equal(firstUser.attachments.length, 2);
              assert.include(firstUser.text, "请分析这两张合法图，忽略外部引用。");
              assert.notInclude(firstUser.text, "/old-machine/");
              assert.notInclude(firstUser.text, "C:\\old-machine\\");
            }
            const secondUser = agentUsers[1]!;
            assert.equal(secondUser.type, "user_message");
            if (secondUser.type === "user_message") {
              assert.equal(secondUser.text, handwrittenXmlExample);
            }
          }).pipe(Effect.provide(makeServerHarness(baseDir)));
        } finally {
          rmSync(tempRoot, { recursive: true, force: true });
        }
      }),
  );

  it.effect(
    "intersects freshContext boundary with legacy policy in portable fork, side chat, and thread title generation while honoring scheduled fresh runs",
    () =>
      Effect.gen(function* () {
        const tempRoot = mkdtempSync(join(tmpdir(), "xtwork-legacy-clear-fork-"));
        try {
          const sourceDir = join(tempRoot, ".xiaotong-work");
          const baseDir = join(tempRoot, "v2-base");
          mkdirSync(join(sourceDir, "conversations"), { recursive: true });
          mkdirSync(baseDir, { recursive: true });

          writeJson(join(sourceDir, "conversations.json"), {
            version: 1,
            conversations: [
              {
                id: "chat-clear",
                title: "LEGACY_SECRET_TITLE_901",
                contextDividers: ["c1"],
                createdAt: 1700010000000,
                updatedAt: 1700010005000,
              },
            ],
          });
          writeJsonl(join(sourceDir, "conversations", "chat-clear.jsonl"), [
            { id: "c1", role: "user", content: "OLD_CLOSED_730", createdAt: 1700010001000 },
            { id: "c2", role: "user", content: "LEGACY_AFTER_DIVIDER_200", createdAt: 1700010002000 },
          ]);

          const codexSelection = {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-5.1-codex",
          } as const;
          const claudeSelection = {
            instanceId: ProviderInstanceId.make("claudeAgent"),
            model: "claude-sonnet-4-5",
          } as const;
          const codexAdapter = {
            instanceId: codexSelection.instanceId,
            driver: ProviderDriverKind.make("codex"),
            getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
            planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
            openSession: () => Effect.die("unused"),
          } as ProviderAdapter.ProviderAdapterV2["Service"];
          const claudeAdapter = {
            instanceId: claudeSelection.instanceId,
            driver: ProviderDriverKind.make("claudeAgent"),
            getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
            planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
            openSession: () => Effect.die("unused"),
          } as ProviderAdapter.ProviderAdapterV2["Service"];

          const titleCalls: Array<
            Parameters<TextGeneration.TextGeneration["Service"]["generateThreadTitle"]>[0]
          > = [];
          const generateThreadTitle = vi.fn(
            (
              input: Parameters<TextGeneration.TextGeneration["Service"]["generateThreadTitle"]>[0],
            ) => {
              titleCalls.push(input);
              return Effect.succeed({ title: "Clean Fork Topic" });
            },
          );

          const fullLayer = makeOrchestratorImportHarness({
            baseDir,
            name: "legacy-clear-fork",
            adapters: [codexAdapter, claudeAdapter],
            generateThreadTitle,
          });

          yield* Effect.gen(function* () {
            const importer = yield* XtworkLegacyConversationImporter;
            const eventSink = yield* EventSink.EventSinkV2;
            const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
            const threads = yield* ThreadManagementService.ThreadManagementService;
            const titleService = yield* ThreadTitleRegenerationService.ThreadTitleRegenerationService;

            const preview = yield* importer.previewSource({ sourceDir });
            const imported = yield* importer.executeImport({
              sourceDir,
              expectedPreviewFingerprint: preview.previewFingerprint,
            });
            const sourceThreadId = ThreadId.make(imported.items[0]!.threadId!);
            const providerThreadId = ProviderThreadId.make(`${sourceThreadId}:codex`);

            const seedRun = (opts: {
              readonly runId: RunId;
              readonly ordinal: number;
              readonly user: string;
              readonly assistant: string;
              readonly freshContext?: boolean;
              readonly scheduledTaskId?: ScheduledTaskId;
              readonly ts: number;
            }) =>
              Effect.gen(function* () {
                const t = DateTime.makeUnsafe(opts.ts);
                const userMsgId = MessageId.make(`${opts.runId}:u`);
                const asstMsgId = MessageId.make(`${opts.runId}:a`);
                yield* eventSink.write({
                  events: [
                    {
                      id: EventId.make(`${opts.runId}:run`),
                      type: "run.created",
                      threadId: sourceThreadId,
                      runId: opts.runId,
                      occurredAt: t,
                      payload: {
                        id: opts.runId,
                        threadId: sourceThreadId,
                        ordinal: PositiveInt.make(opts.ordinal),
                        providerInstanceId: codexSelection.instanceId,
                        modelSelection: codexSelection,
                        providerThreadId,
                        userMessageId: userMsgId,
                        rootNodeId: null,
                        activeAttemptId: null,
                        status: "completed",
                        ...(opts.freshContext ? { freshContext: true as const } : {}),
                        requestedAt: t,
                        startedAt: t,
                        completedAt: t,
                        checkpointId: null,
                        contextHandoffId: null,
                      },
                    },
                    {
                      id: EventId.make(`${opts.runId}:pt`),
                      type: "provider-thread.updated",
                      threadId: sourceThreadId,
                      occurredAt: t,
                      payload: {
                        id: providerThreadId,
                        driver: codexAdapter.driver,
                        providerInstanceId: codexSelection.instanceId,
                        providerSessionId: null,
                        appThreadId: sourceThreadId,
                        ownerNodeId: null,
                        nativeThreadRef: {
                          driver: codexAdapter.driver,
                          nativeId: "native-codex",
                          strength: "strong",
                        },
                        nativeConversationHeadRef: null,
                        status: "idle",
                        firstRunOrdinal: 1,
                        lastRunOrdinal: opts.ordinal,
                        handoffIds: [],
                        forkedFrom: null,
                        createdAt: t,
                        updatedAt: t,
                      },
                    },
                    {
                      id: EventId.make(`${opts.runId}:umsg`),
                      type: "message.updated",
                      threadId: sourceThreadId,
                      runId: opts.runId,
                      occurredAt: t,
                      payload: {
                        id: userMsgId,
                        threadId: sourceThreadId,
                        runId: opts.runId,
                        nodeId: null,
                        role: "user",
                        text: opts.user,
                        attachments: [],
                        streaming: false,
                        createdBy: "user",
                        creationSource: "web",
                        createdAt: t,
                        updatedAt: t,
                      },
                    },
                    {
                      id: EventId.make(`${opts.runId}:uitem`),
                      type: "turn-item.updated",
                      threadId: sourceThreadId,
                      runId: opts.runId,
                      occurredAt: t,
                      payload: {
                        id: TurnItemId.make(`${opts.runId}:uitem`),
                        threadId: sourceThreadId,
                        runId: opts.runId,
                        nodeId: null,
                        providerThreadId,
                        providerTurnId: null,
                        nativeItemRef: null,
                        parentItemId: null,
                        ordinal: opts.ordinal * 10 + 1,
                        title: null,
                        status: "completed",
                        startedAt: t,
                        completedAt: t,
                        updatedAt: t,
                        type: "user_message",
                        createdBy: "user",
                        creationSource: "web",
                        inputIntent: "turn_start",
                        ...(opts.scheduledTaskId !== undefined
                          ? { scheduledTaskId: opts.scheduledTaskId }
                          : {}),
                        messageId: userMsgId,
                        text: opts.user,
                        attachments: [],
                      },
                    },
                    {
                      id: EventId.make(`${opts.runId}:amsg`),
                      type: "message.updated",
                      threadId: sourceThreadId,
                      runId: opts.runId,
                      occurredAt: t,
                      payload: {
                        id: asstMsgId,
                        threadId: sourceThreadId,
                        runId: opts.runId,
                        nodeId: null,
                        role: "assistant",
                        text: opts.assistant,
                        attachments: [],
                        streaming: false,
                        createdBy: "agent",
                        creationSource: "provider",
                        createdAt: t,
                        updatedAt: t,
                      },
                    },
                    {
                      id: EventId.make(`${opts.runId}:aitem`),
                      type: "turn-item.updated",
                      threadId: sourceThreadId,
                      runId: opts.runId,
                      occurredAt: t,
                      payload: {
                        id: TurnItemId.make(`${opts.runId}:aitem`),
                        threadId: sourceThreadId,
                        runId: opts.runId,
                        nodeId: null,
                        providerThreadId,
                        providerTurnId: null,
                        nativeItemRef: null,
                        parentItemId: null,
                        ordinal: opts.ordinal * 10 + 2,
                        title: null,
                        status: "completed",
                        startedAt: t,
                        completedAt: t,
                        updatedAt: t,
                        type: "assistant_message",
                        messageId: asstMsgId,
                        text: opts.assistant,
                        attachments: [],
                        streaming: false,
                      },
                    },
                  ],
                });
              });

            const run1Id = RunId.make("run:clear-1");
            const run2Id = RunId.make("run:clear-2");
            const run3Id = RunId.make("run:clear-3");
            const run4Id = RunId.make("run:clear-4");
            yield* seedRun({
              runId: run1Id,
              ordinal: 1,
              user: "HARNESS_NEW",
              assistant: "HARNESS_REPLY",
              ts: 1700010100000,
            });
            const sideChatId = ThreadId.make("thread:side-chat-after-clear");
            yield* threads.dispatch({
              type: "thread.fork",
              commandId: CommandId.make("cmd:side-chat-fork"),
              sourceThreadId,
              targetThreadId: sideChatId,
              sourcePoint: { type: "run", runId: run1Id },
              sideChat: true,
              createdBy: "user",
              creationSource: "web",
            });
            yield* seedRun({
              runId: run2Id,
              ordinal: 2,
              user: "PRE_CLEAR_EXTRA_88",
              assistant: "PRE_CLEAR_REPLY_88",
              ts: 1700010150000,
            });
            yield* seedRun({
              runId: run3Id,
              ordinal: 3,
              user: "FIRST_TURN_100",
              assistant: "FIRST_REPLY_100",
              freshContext: true,
              ts: 1700010200000,
            });
            yield* seedRun({
              runId: run4Id,
              ordinal: 4,
              user: "SCHEDULED_CHECK_55",
              assistant: "SCHEDULED_REPLY_55",
              freshContext: true,
              scheduledTaskId: ScheduledTaskId.make("sched-task-1"),
              ts: 1700010300000,
            });

            const forkThreadId = ThreadId.make("thread:fork-after-clear");
            yield* threads.dispatch({
              type: "thread.fork",
              commandId: CommandId.make("cmd:fork-after-clear"),
              sourceThreadId,
              targetThreadId: forkThreadId,
              sourcePoint: { type: "run", runId: run4Id },
              createdBy: "user",
              creationSource: "web",
            });

            const forkMsgCmdId = CommandId.make("cmd:fork-msg-1");
            const forkMsgId = MessageId.make("msg:fork-msg-1");
            yield* threads.dispatch({
              type: "message.dispatch",
              commandId: forkMsgCmdId,
              threadId: forkThreadId,
              messageId: forkMsgId,
              text: "AGENT_TOPIC_48",
              titleSeed: "AGENT_TOPIC_48",
              attachments: [],
              modelSelection: claudeSelection,
              dispatchMode: { type: "defer_start" },
              createdBy: "user",
              creationSource: "web",
            });

            const forkProj = yield* projectionStore.getThreadProjection(forkThreadId);
            assert.isAbove(forkProj.contextHandoffs.length, 0);
            const portableHandoffText = forkProj.contextHandoffs
              .map((h) => h.summaryText)
              .join("\n");
            assert.include(portableHandoffText, "FIRST_TURN_100");
            assert.include(portableHandoffText, "SCHEDULED_CHECK_55");
            assert.notInclude(portableHandoffText, "HARNESS_NEW");
            assert.notInclude(portableHandoffText, "OLD_CLOSED_730");
            assert.notInclude(portableHandoffText, "LEGACY_AFTER_DIVIDER_200");

            yield* titleService.execute({
              threadId: forkThreadId,
              requestId: forkMsgCmdId,
              kind: { type: "initial", messageId: forkMsgId },
            });
            const initialCall = titleCalls[0]!;
            assert.equal(initialCall.message, "AGENT_TOPIC_48");
            assert.include(initialCall.forkSource?.history ?? "", "FIRST_TURN_100");
            assert.include(initialCall.forkSource?.history ?? "", "SCHEDULED_CHECK_55");
            assert.notInclude(initialCall.forkSource?.history ?? "", "HARNESS_NEW");
            assert.notInclude(initialCall.forkSource?.history ?? "", "OLD_CLOSED_730");
            assert.notInclude(initialCall.forkSource?.history ?? "", "LEGACY_AFTER_DIVIDER_200");
            assert.notInclude(initialCall.forkSource?.title ?? "", "LEGACY_SECRET_TITLE_901");

            const forkRegenId = CommandId.make("cmd:fork-regen");
            yield* threads.dispatch({
              type: "thread.metadata.update",
              commandId: forkRegenId,
              threadId: forkThreadId,
              regenerateTitle: true,
            });
            yield* titleService.execute({
              threadId: forkThreadId,
              requestId: forkRegenId,
              kind: { type: "regenerate" },
            });
            const forkRegenCall = titleCalls[1]!;
            assert.notInclude(forkRegenCall.forkSource?.history ?? "", "HARNESS_NEW");
            assert.notInclude(forkRegenCall.forkSource?.title ?? "", "LEGACY_SECRET_TITLE_901");
            assert.isUndefined(forkRegenCall.previousTitle);

            const sourceRegenId = CommandId.make("cmd:source-regen");
            yield* threads.dispatch({
              type: "thread.metadata.update",
              commandId: sourceRegenId,
              threadId: sourceThreadId,
              regenerateTitle: true,
            });
            yield* titleService.execute({
              threadId: sourceThreadId,
              requestId: sourceRegenId,
              kind: { type: "regenerate" },
            });
            const sourceRegenCall = titleCalls[2]!;
            assert.include(sourceRegenCall.message, "FIRST_TURN_100");
            assert.include(sourceRegenCall.message, "SCHEDULED_CHECK_55");
            assert.notInclude(sourceRegenCall.message, "HARNESS_NEW");
            assert.notInclude(sourceRegenCall.message, "OLD_CLOSED_730");
            assert.notInclude(sourceRegenCall.message, "LEGACY_AFTER_DIVIDER_200");
            assert.isUndefined(sourceRegenCall.previousTitle);

            yield* threads.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make("cmd:side-chat-msg"),
              threadId: sideChatId,
              messageId: MessageId.make("msg:side-chat-msg"),
              text: "SIDE_QUESTION_77",
              attachments: [],
              modelSelection: codexSelection,
              dispatchMode: { type: "defer_start" },
              createdBy: "user",
              creationSource: "web",
            });
            const sideProj = yield* projectionStore.getThreadProjection(sideChatId);
            const sideHandoffText = sideProj.contextHandoffs.map((h) => h.summaryText).join("\n");
            assert.include(sideHandoffText, "FIRST_TURN_100");
            assert.include(sideHandoffText, "SCHEDULED_CHECK_55");
            assert.notInclude(sideHandoffText, "PRE_CLEAR_EXTRA_88");
            assert.notInclude(sideHandoffText, "HARNESS_NEW");
            assert.notInclude(sideHandoffText, "OLD_CLOSED_730");
            assert.notInclude(sideHandoffText, "LEGACY_AFTER_DIVIDER_200");
          }).pipe(Effect.provide(fullLayer));
        } finally {
          rmSync(tempRoot, { recursive: true, force: true });
        }
      }),
  );

  it.effect(
    "retries first continuation handoff atomically when concurrent in-place append tightens the legacy boundary before commit",
    () =>
      Effect.gen(function* () {
        const tempRoot = mkdtempSync(join(tmpdir(), "xtwork-legacy-race-"));
        try {
          const sourceDir = join(tempRoot, ".xiaotong-work");
          const baseDir = join(tempRoot, "v2-base");
          mkdirSync(join(sourceDir, "conversations"), { recursive: true });
          mkdirSync(baseDir, { recursive: true });

          writeJson(join(sourceDir, "conversations.json"), {
            version: 1,
            conversations: [
              {
                id: "chat-race",
                title: "并发续聊边界测试",
                createdAt: 1700011000000,
                updatedAt: 1700011002000,
              },
            ],
          });
          writeJsonl(join(sourceDir, "conversations", "chat-race.jsonl"), [
            { id: "r1", role: "user", content: "OLD_CLOSED_730", createdAt: 1700011001000 },
            { id: "r2", role: "assistant", content: "OLD_REPLY_730", createdAt: 1700011002000 },
          ]);

          const codexSelection = {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-5.1-codex",
          } as const;
          const codexAdapter = makeTestCodexAdapter();

          let watchedThreadId: ThreadId | null = null;
          let legacyTurnItemReads = 0;
          let onFirstLegacyRead: (() => Effect.Effect<void>) | null = null;

          const fullLayer = makeOrchestratorImportHarness({
            baseDir,
            name: "legacy-boundary-race",
            adapters: [codexAdapter],
            wrapProjectionStore: (store) => ({
              ...store,
              getThreadRecords: ((threadId, fields, filter) =>
                Effect.gen(function* () {
                  const result = yield* store.getThreadRecords(threadId, fields, filter);
                  if (
                    watchedThreadId !== null &&
                    threadId === watchedThreadId &&
                    (fields as ReadonlyArray<string>).includes("turnItems")
                  ) {
                    legacyTurnItemReads += 1;
                    if (legacyTurnItemReads === 1 && onFirstLegacyRead !== null) {
                      const runHook = onFirstLegacyRead;
                      onFirstLegacyRead = null;
                      yield* runHook();
                    }
                  }
                  return result;
                })) as ProjectionStore.ProjectionStoreV2Shape["getThreadRecords"],
            }),
          });

          yield* Effect.gen(function* () {
            const importer = yield* XtworkLegacyConversationImporter;
            const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
            const threads = yield* ThreadManagementService.ThreadManagementService;

            const p1 = yield* importer.previewSource({ sourceDir });
            const r1 = yield* importer.executeImport({
              sourceDir,
              expectedPreviewFingerprint: p1.previewFingerprint,
            });
            const threadId = ThreadId.make(r1.items[0]!.threadId!);

            writeJson(join(sourceDir, "conversations.json"), {
              version: 1,
              conversations: [
                {
                  id: "chat-race",
                  title: "并发续聊边界测试",
                  contextDividers: ["r2"],
                  createdAt: 1700011000000,
                  updatedAt: 1700011005000,
                },
              ],
            });
            writeJsonl(join(sourceDir, "conversations", "chat-race.jsonl"), [
              { id: "r1", role: "user", content: "OLD_CLOSED_730", createdAt: 1700011001000 },
              { id: "r2", role: "assistant", content: "OLD_REPLY_730", createdAt: 1700011002000 },
              { id: "r3", role: "user", content: "AFTER_DIVIDER_999", createdAt: 1700011005000 },
            ]);
            const pUpdate = yield* importer.previewSource({ sourceDir });
            assert.equal(pUpdate.sessions[0]!.action, "update");

            watchedThreadId = threadId;
            onFirstLegacyRead = () =>
              importer
                .executeImport({
                  sourceDir,
                  expectedPreviewFingerprint: pUpdate.previewFingerprint,
                })
                .pipe(Effect.asVoid, Effect.orDie);

            yield* threads.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make("cmd:race-first-continue"),
              threadId,
              messageId: MessageId.make("msg:race-first-continue"),
              text: "CONTINUE_AFTER_RACE",
              attachments: [],
              modelSelection: codexSelection,
              dispatchMode: { type: "defer_start" },
              createdBy: "user",
              creationSource: "web",
            });

            assert.equal(legacyTurnItemReads, 2);
            const finalProj = yield* projectionStore.getThreadProjection(threadId);
            assert.equal(finalProj.contextHandoffs.length, 1);
            const handoffText = finalProj.contextHandoffs[0]!.summaryText;
            assert.include(handoffText, "AFTER_DIVIDER_999");
            assert.notInclude(handoffText, "OLD_CLOSED_730");
            assert.notInclude(handoffText, "OLD_REPLY_730");

            const staleAppendExit = yield* Effect.exit(
              importer.executeImport({
                sourceDir,
                expectedPreviewFingerprint: pUpdate.previewFingerprint,
              }),
            );
            assert.isTrue(Exit.isFailure(staleAppendExit));
          }).pipe(Effect.provide(fullLayer));
        } finally {
          rmSync(tempRoot, { recursive: true, force: true });
        }
      }),
  );

  it.effect(
    "blocks pending regular and side-chat handoffs across /clear in ProviderTurnStartService while preserving same-topic retry and scheduled fresh run isolation",
    () =>
      Effect.gen(function* () {
        const tempRoot = mkdtempSync(join(tmpdir(), "xtwork-legacy-turn-start-clear-"));
        try {
          const sourceDir = join(tempRoot, ".xiaotong-work");
          const baseDir = join(tempRoot, "v2-base");
          mkdirSync(join(sourceDir, "conversations"), { recursive: true });
          mkdirSync(baseDir, { recursive: true });

          writeJson(join(sourceDir, "conversations.json"), {
            version: 1,
            conversations: [
              {
                id: "chat-side-clear",
                title: "侧聊失败跨话题测试",
                createdAt: 1700012000000,
                updatedAt: 1700012002000,
              },
              {
                id: "chat-retry-sched",
                title: "同话题重试与定时隔离测试",
                createdAt: 1700012100000,
                updatedAt: 1700012102000,
              },
            ],
          });
          writeJsonl(join(sourceDir, "conversations", "chat-side-clear.jsonl"), [
            { id: "sc1", role: "user", content: "SIDE_OLD_SECRET_111", createdAt: 1700012001000 },
            { id: "sc2", role: "assistant", content: "SIDE_OLD_REPLY_111", createdAt: 1700012002000 },
          ]);
          writeJsonl(join(sourceDir, "conversations", "chat-retry-sched.jsonl"), [
            { id: "rs1", role: "user", content: "RETRY_ALLOWED_333", createdAt: 1700012101000 },
            { id: "rs2", role: "assistant", content: "RETRY_REPLY_333", createdAt: 1700012102000 },
          ]);

          const codexSelection = {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-5.1-codex",
          } as const;
          let failStart = true;
          const capturedTurns: Array<{
            readonly runId: RunId;
            readonly prompt: string;
          }> = [];

          const codexAdapter = makeTestCodexAdapter({
            cwd: baseDir,
            shouldFailOpenSession: () => failStart,
            onStartTurn: (turn) => {
              capturedTurns.push(turn);
            },
          });

          const fullLayer = makeOrchestratorImportHarness({
            baseDir,
            name: "legacy-turn-start-clear",
            adapters: [codexAdapter],
          });

          yield* Effect.gen(function* () {
            const importer = yield* XtworkLegacyConversationImporter;
            const eventSink = yield* EventSink.EventSinkV2;
            const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
            const threads = yield* ThreadManagementService.ThreadManagementService;
            const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;

            const settleRunningRun = (threadId: ThreadId) =>
              Effect.gen(function* () {
                const proj = yield* projectionStore.getThreadProjection(threadId);
                const active = proj.runs.find((r) => r.status === "running");
                if (!active) return;
                const now = yield* DateTime.now;
                yield* eventSink.write({
                  events: [
                    {
                      id: EventId.make(`ev-complete:${active.id}`),
                      type: "run.updated",
                      threadId,
                      runId: active.id,
                      occurredAt: now,
                      payload: { ...active, status: "completed", completedAt: now },
                    },
                  ],
                });
              });

            const preview = yield* importer.previewSource({ sourceDir });
            const imported = yield* importer.executeImport({
              sourceDir,
              expectedPreviewFingerprint: preview.previewFingerprint,
            });
            const sideSourceId = ThreadId.make(
              imported.items.find((i) => i.sessionKey === "chat:chat-side-clear")!.threadId!,
            );
            const retryThreadId = ThreadId.make(
              imported.items.find((i) => i.sessionKey === "chat:chat-retry-sched")!.threadId!,
            );

            const sideChatId = ThreadId.make("thread:side-chat-fail-clear");
            yield* threads.dispatch({
              type: "thread.fork",
              commandId: CommandId.make("cmd:side-fail-fork"),
              sourceThreadId: sideSourceId,
              targetThreadId: sideChatId,
              sourcePoint: { type: "latest_stable" },
              sideChat: true,
              createdBy: "user",
              creationSource: "web",
            });

            failStart = true;
            yield* threads.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make("cmd:side-run1-fail"),
              threadId: sideChatId,
              messageId: MessageId.make("msg:side-run1-fail"),
              text: "SIDE_FIRST_TRY",
              attachments: [],
              modelSelection: codexSelection,
              dispatchMode: { type: "start_immediately" },
              createdBy: "user",
              creationSource: "web",
            });
            yield* worker.drain(20);

            const afterSideFail = yield* projectionStore.getThreadProjection(sideChatId);
            assert.equal(afterSideFail.runs[0]?.status, "failed");
            assert.equal(afterSideFail.contextHandoffs.length, 1);
            assert.isUndefined(afterSideFail.contextHandoffs[0]?.delivery);

            yield* threads.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make("cmd:retry-run1-fail"),
              threadId: retryThreadId,
              messageId: MessageId.make("msg:retry-run1-fail"),
              text: "FIRST_TRY_FAIL",
              attachments: [],
              modelSelection: codexSelection,
              dispatchMode: { type: "start_immediately" },
              createdBy: "user",
              creationSource: "web",
            });
            yield* worker.drain(20);
            const afterRetryFail = yield* projectionStore.getThreadProjection(retryThreadId);
            assert.equal(afterRetryFail.runs[0]?.status, "failed");
            assert.equal(afterRetryFail.contextHandoffs.length, 1);
            assert.isUndefined(afterRetryFail.contextHandoffs[0]?.delivery);

            failStart = false;
            yield* threads.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make("cmd:side-run2-clear"),
              threadId: sideChatId,
              messageId: MessageId.make("msg:side-run2-clear"),
              text: "SIDE_NEW_TOPIC_222",
              attachments: [],
              modelSelection: codexSelection,
              freshContext: true,
              dispatchMode: { type: "start_immediately" },
              createdBy: "user",
              creationSource: "web",
            });
            yield* worker.drain(20);

            const sideClearTurn = capturedTurns.at(-1)!;
            assert.include(sideClearTurn.prompt, "SIDE_NEW_TOPIC_222");
            assert.notInclude(sideClearTurn.prompt, "SIDE_OLD_SECRET_111");
            assert.notInclude(sideClearTurn.prompt, "SIDE_OLD_REPLY_111");
            const afterSideClear = yield* projectionStore.getThreadProjection(sideChatId);
            assert.isUndefined(afterSideClear.contextHandoffs[0]?.delivery);

            yield* settleRunningRun(sideChatId);
            yield* threads.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make("cmd:side-run3-followup"),
              threadId: sideChatId,
              messageId: MessageId.make("msg:side-run3-followup"),
              text: "SIDE_FOLLOWUP_223",
              attachments: [],
              modelSelection: codexSelection,
              dispatchMode: { type: "start_immediately" },
              createdBy: "user",
              creationSource: "web",
            });
            yield* worker.drain(20);
            const sideFollowupTurn = capturedTurns.at(-1)!;
            assert.include(sideFollowupTurn.prompt, "SIDE_FOLLOWUP_223");
            assert.notInclude(sideFollowupTurn.prompt, "SIDE_OLD_SECRET_111");

            yield* threads.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make("cmd:retry-run2-sched"),
              threadId: retryThreadId,
              messageId: MessageId.make("msg:retry-run2-sched"),
              text: "SCHED_INDEPENDENT_444",
              attachments: [],
              modelSelection: codexSelection,
              freshContext: true,
              scheduledTaskId: ScheduledTaskId.make("sched-isolated-1"),
              dispatchMode: { type: "start_immediately" },
              createdBy: "user",
              creationSource: "web",
            });
            yield* worker.drain(20);
            const schedTurn = capturedTurns.at(-1)!;
            assert.include(schedTurn.prompt, "SCHED_INDEPENDENT_444");
            assert.notInclude(schedTurn.prompt, "RETRY_ALLOWED_333");

            yield* settleRunningRun(retryThreadId);
            yield* threads.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make("cmd:retry-run3-same-topic"),
              threadId: retryThreadId,
              messageId: MessageId.make("msg:retry-run3-same-topic"),
              text: "NORMAL_RETRY_555",
              attachments: [],
              modelSelection: codexSelection,
              dispatchMode: { type: "start_immediately" },
              createdBy: "user",
              creationSource: "web",
            });
            yield* worker.drain(20);
            const sameTopicTurn = capturedTurns.at(-1)!;
            assert.include(sameTopicTurn.prompt, "NORMAL_RETRY_555");
            assert.include(sameTopicTurn.prompt, "RETRY_ALLOWED_333");
          }).pipe(Effect.provide(fullLayer));
        } finally {
          rmSync(tempRoot, { recursive: true, force: true });
        }
      }),
  );

  it.effect(
    "retires delayed, retrying, and in-flight initial/regenerate title jobs across /clear without calling the model again or overwriting the new title",
    () =>
      Effect.gen(function* () {
        const tempRoot = mkdtempSync(join(tmpdir(), "xtwork-legacy-title-clear-race-"));
        try {
          const baseDir = join(tempRoot, "v2-base");
          mkdirSync(baseDir, { recursive: true });

          const codexSelection = {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-5.1-codex",
          } as const;
          const codexAdapter = makeTestCodexAdapter();

          let titleBehavior: (
            input: Parameters<TextGeneration.TextGeneration["Service"]["generateThreadTitle"]>[0],
          ) => Effect.Effect<{ readonly title: string }, TextGenerationError> = () =>
            Effect.succeed({ title: "STALE_PRE_CLEAR_TITLE" });
          const seenCalls: Array<
            Parameters<TextGeneration.TextGeneration["Service"]["generateThreadTitle"]>[0]
          > = [];
          const generateThreadTitle = vi.fn(
            (
              input: Parameters<TextGeneration.TextGeneration["Service"]["generateThreadTitle"]>[0],
            ) => {
              seenCalls.push(input);
              return titleBehavior(input);
            },
          );

          const fullLayer = makeOrchestratorImportHarness({
            baseDir,
            name: "legacy-title-clear-race",
            adapters: [codexAdapter],
            generateThreadTitle,
          });

          yield* Effect.gen(function* () {
            const eventSink = yield* EventSink.EventSinkV2;
            const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
            const threads = yield* ThreadManagementService.ThreadManagementService;
            const orchestrator = yield* Orchestrator.OrchestratorV2;
            const titleService = yield* ThreadTitleRegenerationService.ThreadTitleRegenerationService;
            const scratchRoot = join(tempRoot, "scratch-project");
            mkdirSync(scratchRoot, { recursive: true });
            const projectId = (yield* threads.getThreadRecords(
              ThreadId.make("nonexistent-probe"),
              [],
            ).pipe(
              Effect.catch(() => Effect.void),
              Effect.andThen(
                Effect.gen(function* () {
                  const importer = yield* XtworkLegacyConversationImporter;
                  const emptySrc = join(tempRoot, "seed-src");
                  mkdirSync(join(emptySrc, "conversations"), { recursive: true });
                  writeJson(join(emptySrc, "conversations.json"), {
                    version: 1,
                    conversations: [{ id: "seed", title: "Seed", createdAt: 1700013000000 }],
                  });
                  writeJsonl(join(emptySrc, "conversations", "seed.jsonl"), [
                    { id: "m1", role: "user", content: "seed", createdAt: 1700013001000 },
                  ]);
                  const p = yield* importer.previewSource({ sourceDir: emptySrc });
                  const r = yield* importer.executeImport({
                    sourceDir: emptySrc,
                    expectedPreviewFingerprint: p.previewFingerprint,
                  });
                  return (yield* projectionStore.getThreadProjection(
                    ThreadId.make(r.items[0]!.threadId!),
                  )).thread.projectId;
                }),
              ),
            ));

            const createArmedThread = (suffix: string, text: string) =>
              Effect.gen(function* () {
                const threadId = ThreadId.make(`thread:title-race:${suffix}`);
                yield* threads.dispatch({
                  type: "thread.create",
                  commandId: CommandId.make(`cmd:create:${suffix}`),
                  threadId,
                  projectId,
                  title: "New thread",
                  modelSelection: codexSelection,
                  runtimeMode: "approval-required",
                  interactionMode: "default",
                  branch: null,
                  worktreePath: null,
                  createdBy: "user",
                  creationSource: "web",
                });
                const reqId = CommandId.make(`cmd:msg1:${suffix}`);
                const msgId = MessageId.make(`msg:msg1:${suffix}`);
                yield* threads.dispatch({
                  type: "message.dispatch",
                  commandId: reqId,
                  threadId,
                  messageId: msgId,
                  text,
                  titleSeed: "New topic seed",
                  attachments: [
                    {
                      type: "image",
                      id: ChatAttachmentId.make(`att-${suffix}`),
                      name: "secret.png",
                      mimeType: "image/png",
                      sizeBytes: 12,
                    },
                  ],
                  modelSelection: codexSelection,
                  dispatchMode: { type: "defer_start" },
                  createdBy: "user",
                  creationSource: "web",
                });
                return { threadId, reqId, msgId };
              });

            const injectDirectClearRun = (threadId: ThreadId, runIdStr: string, ordinal: number) =>
              Effect.gen(function* () {
                const now = yield* DateTime.now;
                const runId = RunId.make(runIdStr);
                const msgId = MessageId.make(`${runIdStr}:u`);
                yield* eventSink.write({
                  events: [
                    {
                      id: EventId.make(`${runIdStr}:run`),
                      type: "run.created",
                      threadId,
                      runId,
                      occurredAt: now,
                      payload: {
                        id: runId,
                        threadId,
                        ordinal: PositiveInt.make(ordinal),
                        providerInstanceId: codexSelection.instanceId,
                        modelSelection: codexSelection,
                        providerThreadId: null,
                        userMessageId: msgId,
                        rootNodeId: null,
                        activeAttemptId: null,
                        status: "completed",
                        freshContext: true,
                        requestedAt: now,
                        startedAt: now,
                        completedAt: now,
                        checkpointId: null,
                        contextHandoffId: null,
                      },
                    },
                    {
                      id: EventId.make(`${runIdStr}:uitem`),
                      type: "turn-item.updated",
                      threadId,
                      runId,
                      occurredAt: now,
                      payload: {
                        id: TurnItemId.make(`${runIdStr}:uitem`),
                        threadId,
                        runId,
                        nodeId: null,
                        providerThreadId: null,
                        providerTurnId: null,
                        nativeItemRef: null,
                        parentItemId: null,
                        ordinal: ordinal * 10,
                        title: null,
                        status: "completed",
                        startedAt: now,
                        completedAt: now,
                        updatedAt: now,
                        type: "user_message",
                        createdBy: "user",
                        creationSource: "web",
                        inputIntent: "turn_start",
                        messageId: msgId,
                        text: "FRESH_TOPIC_ONLY",
                        attachments: [],
                      },
                    },
                  ],
                });
              });

            const delayed = yield* createArmedThread("delayed", "OLD_SECRET_DELAYED_701");
            yield* injectDirectClearRun(delayed.threadId, "run:delayed-clear", 2);
            yield* titleService.execute({
              threadId: delayed.threadId,
              requestId: delayed.reqId,
              kind: { type: "initial", messageId: delayed.msgId },
            });
            assert.equal(seenCalls.length, 0);
            const delayedProj = yield* projectionStore.getThreadProjection(delayed.threadId);
            assert.isNull(delayedProj.thread.titleRegeneration);
            assert.equal(delayedProj.thread.title, "New topic seed");

            const retrying = yield* createArmedThread("retry", "OLD_SECRET_RETRY_702");
            let retryAttempt = 0;
            titleBehavior = () =>
              Effect.gen(function* () {
                retryAttempt += 1;
                if (retryAttempt === 1) {
                  yield* injectDirectClearRun(retrying.threadId, "run:retry-clear", 2).pipe(
                    Effect.orDie,
                  );
                  return yield* new TextGenerationError({
                    operation: "generateThreadTitle",
                    detail: "transient outage",
                  });
                }
                return { title: "STALE_PRE_CLEAR_TITLE" };
              });
            const retryFiber = yield* Effect.forkChild(
              titleService.execute({
                threadId: retrying.threadId,
                requestId: retrying.reqId,
                kind: { type: "initial", messageId: retrying.msgId },
              }),
            );
            yield* TestClock.adjust("5 seconds");
            yield* Fiber.join(retryFiber);
            assert.equal(retryAttempt, 1);
            const retryingProj = yield* projectionStore.getThreadProjection(retrying.threadId);
            assert.isNull(retryingProj.thread.titleRegeneration);
            assert.equal(retryingProj.thread.title, "New topic seed");

            const inFlight = yield* createArmedThread("inflight", "OLD_SECRET_INFLIGHT_703");
            titleBehavior = () =>
              Effect.gen(function* () {
                yield* injectDirectClearRun(inFlight.threadId, "run:inflight-clear", 2).pipe(
                  Effect.orDie,
                );
                return { title: "STALE_PRE_CLEAR_TITLE" };
              });
            yield* titleService.execute({
              threadId: inFlight.threadId,
              requestId: inFlight.reqId,
              kind: { type: "initial", messageId: inFlight.msgId },
            });
            const inFlightProj = yield* projectionStore.getThreadProjection(inFlight.threadId);
            assert.isNull(inFlightProj.thread.titleRegeneration);
            assert.notEqual(inFlightProj.thread.title, "STALE_PRE_CLEAR_TITLE");

            const inFlightViaOrchestrator = yield* createArmedThread(
              "inflight-orch",
              "OLD_SECRET_INFLIGHT_704",
            );
            const prevRun = (yield* projectionStore.getThreadProjection(
              inFlightViaOrchestrator.threadId,
            )).runs[0]!;
            const doneNow = yield* DateTime.now;
            yield* eventSink.write({
              events: [
                {
                  id: EventId.make("ev-done-orch-prev"),
                  type: "run.updated",
                  threadId: inFlightViaOrchestrator.threadId,
                  runId: prevRun.id,
                  occurredAt: doneNow,
                  payload: { ...prevRun, status: "completed", completedAt: doneNow },
                },
              ],
            });
            titleBehavior = () =>
              Effect.gen(function* () {
                yield* threads
                  .dispatch({
                    type: "message.dispatch",
                    commandId: CommandId.make("cmd:orch-clear"),
                    threadId: inFlightViaOrchestrator.threadId,
                    messageId: MessageId.make("msg:orch-clear"),
                    text: "NEW_TOPIC_VIA_ORCH",
                    attachments: [],
                    modelSelection: codexSelection,
                    freshContext: true,
                    dispatchMode: { type: "defer_start" },
                    createdBy: "user",
                    creationSource: "web",
                  })
                  .pipe(Effect.orDie);
                return { title: "STALE_PRE_CLEAR_TITLE" };
              });
            yield* titleService.execute({
              threadId: inFlightViaOrchestrator.threadId,
              requestId: inFlightViaOrchestrator.reqId,
              kind: { type: "initial", messageId: inFlightViaOrchestrator.msgId },
            });
            const orchProj = yield* projectionStore.getThreadProjection(
              inFlightViaOrchestrator.threadId,
            );
            assert.isNull(orchProj.thread.titleRegeneration);
            assert.notEqual(orchProj.thread.title, "STALE_PRE_CLEAR_TITLE");

            const callsBeforeRegen = seenCalls.length;
            const regenReqId = CommandId.make("cmd:regen-empty-after-clear");
            yield* threads.dispatch({
              type: "thread.metadata.update",
              commandId: regenReqId,
              threadId: delayed.threadId,
              regenerateTitle: true,
            });
            yield* titleService.execute({
              threadId: delayed.threadId,
              requestId: regenReqId,
              kind: { type: "regenerate" },
            });
            assert.equal(seenCalls.length, callsBeforeRegen);
            const afterRegenProj = yield* projectionStore.getThreadProjection(delayed.threadId);
            assert.isNull(afterRegenProj.thread.titleRegeneration);
            assert.equal(afterRegenProj.thread.title, "New topic seed");

            const runQueuedFreshCase = (input: {
              readonly suffix: string;
              readonly initialText: string;
              readonly queuedText: string;
              readonly modelSelection: typeof codexSelection | {
                readonly instanceId: ProviderInstanceId;
                readonly model: string;
              };
              readonly scheduledTaskId?: ScheduledTaskId;
            }) =>
              Effect.gen(function* () {
                const armed = yield* createArmedThread(input.suffix, input.initialText);
                const initialProj = yield* projectionStore.getThreadProjection(armed.threadId);
                const firstRun = initialProj.runs[0]!;
                const startTs = yield* DateTime.now;
                yield* eventSink.write({
                  events: [
                    {
                      id: EventId.make(`ev-running:${input.suffix}:r1`),
                      type: "run.updated",
                      threadId: armed.threadId,
                      runId: firstRun.id,
                      occurredAt: startTs,
                      payload: { ...firstRun, status: "running", startedAt: startTs },
                    },
                  ],
                });
                const queuedMsgId = MessageId.make(`msg:${input.suffix}:enqueue`);
                yield* threads.dispatch({
                  type: "message.dispatch",
                  commandId: CommandId.make(`cmd:${input.suffix}:enqueue`),
                  threadId: armed.threadId,
                  messageId: queuedMsgId,
                  text: input.queuedText,
                  attachments: [],
                  modelSelection: input.modelSelection,
                  freshContext: true,
                  ...(input.scheduledTaskId === undefined
                    ? {}
                    : { scheduledTaskId: input.scheduledTaskId }),
                  dispatchMode: { type: "queue_after_active" },
                  createdBy: "user",
                  creationSource: "web",
                });
                const whileQueuedProj = yield* projectionStore.getThreadProjection(armed.threadId);
                assert.equal(whileQueuedProj.thread.titleRegeneration?.requestId, armed.reqId);
                const queuedRun = whileQueuedProj.runs.find(
                  (r) => r.userMessageId === queuedMsgId && r.status === "queued",
                )!;
                assert.isDefined(queuedRun);
                const ts = yield* DateTime.now;
                yield* eventSink.write({
                  events: [
                    {
                      id: EventId.make(`ev-complete:${input.suffix}:r1`),
                      type: "run.updated",
                      threadId: armed.threadId,
                      runId: firstRun.id,
                      occurredAt: ts,
                      payload: { ...firstRun, status: "completed", startedAt: startTs, completedAt: ts },
                    },
                  ],
                });
                yield* orchestrator.resumeQueuedRuns;
                const afterStartProj = yield* projectionStore.getThreadProjection(armed.threadId);
                assert.equal(
                  afterStartProj.runs.find((r) => r.id === queuedRun.id)?.status,
                  "starting",
                );
                return { armed, afterStartProj };
              });

            const switchedCase = yield* runQueuedFreshCase({
              suffix: "queued-clear",
              initialText: "OLD_SECRET_QUEUED_705",
              queuedText: "QUEUED_CLEAR_NEW_TOPIC",
              modelSelection: {
                instanceId: codexSelection.instanceId,
                model: "gpt-5.2-codex",
              },
            });
            assert.isNull(switchedCase.afterStartProj.thread.titleRegeneration);
            assert.equal(
              switchedCase.afterStartProj.thread.modelSelection.model,
              "gpt-5.2-codex",
            );
            yield* threads.dispatch({
              type: "thread.title.regeneration.complete",
              commandId: CommandId.make("cmd:queued-clear-late-complete"),
              threadId: switchedCase.armed.threadId,
              requestId: switchedCase.armed.reqId,
              title: "STALE_PRE_CLEAR_TITLE",
            });
            const afterSwitchedLateProj = yield* projectionStore.getThreadProjection(
              switchedCase.armed.threadId,
            );
            assert.isNull(afterSwitchedLateProj.thread.titleRegeneration);
            assert.equal(afterSwitchedLateProj.thread.title, "New topic seed");

            const sameModelCase = yield* runQueuedFreshCase({
              suffix: "queued-clear-same",
              initialText: "OLD_SECRET_QUEUED_706",
              queuedText: "QUEUED_CLEAR_SAME_MODEL",
              modelSelection: codexSelection,
            });
            assert.isNull(sameModelCase.afterStartProj.thread.titleRegeneration);
            yield* threads.dispatch({
              type: "thread.title.regeneration.complete",
              commandId: CommandId.make("cmd:queued-clear-same-late-complete"),
              threadId: sameModelCase.armed.threadId,
              requestId: sameModelCase.armed.reqId,
              title: "STALE_PRE_CLEAR_TITLE",
            });
            const afterSameLateProj = yield* projectionStore.getThreadProjection(
              sameModelCase.armed.threadId,
            );
            assert.isNull(afterSameLateProj.thread.titleRegeneration);
            assert.equal(afterSameLateProj.thread.title, "New topic seed");

            const schedCase = yield* runQueuedFreshCase({
              suffix: "queued-sched",
              initialText: "OLD_TOPIC_SCHED_707",
              queuedText: "QUEUED_SCHED_FRESH",
              modelSelection: codexSelection,
              scheduledTaskId: ScheduledTaskId.make("sched-queued-1"),
            });
            assert.equal(
              schedCase.afterStartProj.thread.titleRegeneration?.requestId,
              schedCase.armed.reqId,
            );
          }).pipe(Effect.provide(fullLayer));
        } finally {
          rmSync(tempRoot, { recursive: true, force: true });
        }
      }),
  );

  it("normalizes Windows/UNC/POSIX project paths, probes directories read-only, and keeps contentHash unchanged when workspace metadata changes", async () => {
    assert.equal(normalizeLegacyProjectPath("C:\\Dev\\App\\"), "c:/dev/app");
    assert.equal(normalizeLegacyProjectPath("c:/dev/app/"), "c:/dev/app");
    assert.equal(normalizeLegacyProjectPath("\\\\?\\C:\\Dev\\App\\"), "c:/dev/app");
    assert.equal(
      normalizeLegacyProjectPath("\\\\?\\UNC\\FileSrv\\Share\\Proj\\"),
      "//filesrv/share/proj",
    );
    assert.equal(
      normalizeLegacyProjectPath("\\\\FileSrv\\Share\\Proj\\"),
      "//filesrv/share/proj",
    );
    assert.equal(normalizeLegacyProjectPath("//filesrv/share/proj/"), "//filesrv/share/proj");
    assert.equal(normalizeLegacyProjectPath("/Users/alice/Proj/"), "/Users/alice/Proj");
    assert.equal(normalizeLegacyProjectPath("\\\\.\\PhysicalDrive0"), "");
    assert.equal(isWindowsDevicePath("C:\\work\\CON"), true);
    assert.equal(isWindowsDevicePath("C:\\work\\nul.txt"), true);
    assert.equal(isWindowsDevicePath("C:\\work\\normal"), false);
    assert.equal(
      isWindowsDevicePath("\\\\?\\Volume{01234567-89ab-cdef-0123-456789abcdef}\\work"),
      true,
    );
    assert.equal(isWindowsDevicePath("\\\\?\\GLOBALROOT\\Device\\HarddiskVolume1"), true);
    assert.equal(isWindowsDevicePath("\\\\?\\PIPE\\named"), true);
    assert.equal(isWindowsDevicePath("\\??\\C:\\work"), true);
    assert.equal(isWindowsDevicePath("\\\\.\\pipe\\test"), true);
    assert.equal(isWindowsDevicePath("//./C:/work"), true);
    assert.equal(isWindowsDevicePath("\\\\?\\"), true);
    assert.equal(isWindowsDriveRelativePath("C:foo"), true);
    assert.equal(isWindowsDriveRelativePath("C:foo\\bar"), true);
    assert.equal(isWindowsDriveRelativePath("C:"), true);
    assert.equal(isWindowsDriveRelativePath("\\\\?\\C:foo"), true);
    assert.equal(isWindowsDriveRelativePath("C:\\foo"), false);
    assert.equal(isWindowsDriveRelativePath("C:/foo"), false);
    assert.equal(normalizeLegacyProjectPath("C:foo"), "");
    assert.equal(normalizeLegacyProjectPath("C:"), "");
    assert.equal(normalizeLegacyProjectPath("\\\\?\\C:foo"), "");
    assert.equal(
      normalizeLegacyProjectPath("\\\\?\\Volume{01234567-89ab-cdef-0123-456789abcdef}\\work"),
      "",
    );
    assert.equal(normalizeLegacyProjectPath("\\\\?\\GLOBALROOT\\Device\\HarddiskVolume1"), "");
    assert.equal(normalizeLegacyProjectPath("\\??\\C:\\work"), "");
    assert.equal(probeLegacyProjectDirectory("C:foo").status, "unavailable");
    assert.equal(probeLegacyProjectDirectory("C:").status, "unavailable");
    assert.equal(
      probeLegacyProjectDirectory("\\\\?\\Volume{01234567-89ab-cdef-0123-456789abcdef}\\work")
        .status,
      "unavailable",
    );
    assert.equal(probeLegacyProjectDirectory("\\\\.\\PhysicalDrive0").status, "unavailable");
    assert.equal(probeLegacyProjectDirectory("\\??\\C:\\work").status, "unavailable");

    const tempRoot = mkdtempSync(join(tmpdir(), "xtwork-legacy-ws-probe-"));
    try {
      const realDir = join(tempRoot, "real-proj");
      const missingDir = join(tempRoot, "missing-proj");
      const regularFile = join(tempRoot, "not-a-dir.txt");
      const symlinkDir = join(tempRoot, "link-proj");
      mkdirSync(realDir, { recursive: true });
      writeFileSync(regularFile, "hello", "utf8");
      symlinkSync(realDir, symlinkDir);

      const avail = probeLegacyProjectDirectory(realDir);
      assert.equal(avail.status, "available");
      assert.isDefined(avail.realPath);
      assert.isDefined(avail.canonicalPathKey);

      assert.equal(probeLegacyProjectDirectory(missingDir).status, "missing");
      assert.equal(existsSync(missingDir), false);
      assert.equal(probeLegacyProjectDirectory(regularFile).status, "not_directory");
      const nestedUnderReal = join(realDir, "nested-proj");
      mkdirSync(nestedUnderReal, { recursive: true });
      const nestedViaSymlinkParent = join(symlinkDir, "nested-proj");
      assert.equal(probeLegacyProjectDirectory(symlinkDir).status, "symlink_blocked");
      assert.equal(probeLegacyProjectDirectory(nestedViaSymlinkParent).status, "symlink_blocked");
      assert.equal(probeLegacyProjectDirectory(undefined).status, "unset");
      assert.equal(probeLegacyProjectDirectory("C:\\bad\\CON").status, "unavailable");

      const sourceDir = join(tempRoot, ".xiaotong-work");
      const managedFilesDir = join(tempRoot, "old-managed-files");
      mkdirSync(join(sourceDir, "agent-sessions"), { recursive: true });
      mkdirSync(managedFilesDir, { recursive: true });

      writeJson(join(sourceDir, "agent-workspaces.json"), {
        version: 2,
        workspaces: [
          { id: "w-local", name: "本地项目", slug: "local-proj", projectRootPath: realDir },
          {
            id: "w-managed",
            name: "托管项目",
            slug: "managed-proj",
            projectFilesRootPath: managedFilesDir,
          },
          { id: "w-unset", name: "存量项目", slug: "legacy-unset" },
        ],
      });
      writeJson(join(sourceDir, "agent-sessions.json"), {
        version: 1,
        sessions: [
          { id: "s-local", title: "本地会话", workspaceId: "w-local", createdAt: 1700020000000 },
          { id: "s-managed", title: "托管会话", workspaceId: "w-managed", createdAt: 1700020001000 },
          { id: "s-unset", title: "存量会话", workspaceId: "w-unset", createdAt: 1700020002000 },
        ],
      });
      for (const sid of ["s-local", "s-managed", "s-unset"]) {
        writeJsonl(join(sourceDir, "agent-sessions", `${sid}.jsonl`), [
          { type: "user", _createdAt: 1700020005000, message: { content: `hello ${sid}` } },
          { type: "assistant", _createdAt: 1700020006000, message: { content: `reply ${sid}` } },
        ]);
      }

      const first = await inspectLegacyConversationSource({ sourceDir });
      assert.equal(first.workspaces.length, 3);
      assert.equal(first.workspaces.find((w) => w.workspaceId === "w-local")?.rootKind, "local");
      assert.equal(
        first.workspaces.find((w) => w.workspaceId === "w-local")?.rootStatus,
        "available",
      );
      assert.equal(
        first.workspaces.find((w) => w.workspaceId === "w-managed")?.rootKind,
        "managed",
      );
      assert.equal(first.workspaces.find((w) => w.workspaceId === "w-unset")?.rootKind, "unset");
      const firstHash = first.conversations.find((c) => c.sourceSessionId === "s-local")!.contentHash;

      writeJson(join(sourceDir, "agent-workspaces.json"), {
        version: 2,
        workspaces: [
          { id: "w-local", name: "改名后的本地项目", slug: "local-proj", projectRootPath: missingDir },
          {
            id: "w-managed",
            name: "托管项目",
            slug: "managed-proj",
            projectFilesRootPath: managedFilesDir,
          },
          { id: "w-unset", name: "存量项目", slug: "legacy-unset" },
        ],
      });

      const second = await inspectLegacyConversationSource({ sourceDir });
      const secondHash = second.conversations.find(
        (c) => c.sourceSessionId === "s-local",
      )!.contentHash;
      assert.equal(secondHash, firstHash);
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it.effect(
    "syncs agent workspaces with dedup, reuses existing non-scratch project without renaming, handles missing-dir three-way overrides, rejects scratch conflicts, and detects project plan drift",
    () =>
      Effect.gen(function* () {
        const tempRoot = mkdtempSync(join(tmpdir(), "xtwork-legacy-proj-sync-"));
        try {
          const baseDir = join(tempRoot, "state");
          const sourceDir = join(tempRoot, ".xiaotong-work");
          const existingDir = join(tempRoot, "existing-repo");
          const sharedDir = join(tempRoot, "shared-repo");
          const sameNameDirA = join(tempRoot, "dup-name-a");
          const sameNameDirB = join(tempRoot, "dup-name-b");
          const reboundDir = join(tempRoot, "rebound-repo");
          const missingDirA = join(tempRoot, "missing-a");
          const missingDirB = join(tempRoot, "missing-b");
          const missingDirC = join(tempRoot, "missing-c");
          for (const dir of [
            baseDir,
            join(sourceDir, "agent-sessions"),
            join(sourceDir, "conversations"),
            existingDir,
            sharedDir,
            sameNameDirA,
            sameNameDirB,
            reboundDir,
          ]) {
            mkdirSync(dir, { recursive: true });
          }

          writeJson(join(sourceDir, "conversations.json"), {
            version: 1,
            conversations: [{ id: "c-plain", title: "普通对话", createdAt: 1700030000000 }],
          });
          writeJsonl(join(sourceDir, "conversations", "c-plain.jsonl"), [
            { id: "m1", role: "user", content: "普通提问", createdAt: 1700030001000 },
          ]);

          writeJson(join(sourceDir, "agent-workspaces.json"), {
            version: 2,
            workspaces: [
              { id: "w-exist", name: "旧名字不应覆盖", slug: "exist", projectRootPath: existingDir },
              { id: "w-shared-1", name: "同目录项目1", slug: "shared-1", projectRootPath: sharedDir },
              {
                id: "w-shared-2",
                name: "同目录项目2",
                slug: "shared-2",
                projectRootPath: `${sharedDir}/`,
              },
              { id: "w-dup-a", name: "同名项目", slug: "dup", projectRootPath: sameNameDirA },
              { id: "w-dup-b", name: "同名项目", slug: "dup", projectRootPath: sameNameDirB },
              { id: "w-miss-rebind", name: "缺失重绑", slug: "miss-r", projectRootPath: missingDirA },
              { id: "w-miss-managed", name: "缺失建分组", slug: "miss-m", projectRootPath: missingDirB },
              { id: "w-miss-scratch", name: "缺失留无项目", slug: "miss-s", projectRootPath: missingDirC },
            ],
          });

          const agentSpecs = [
            { id: "a-exist", title: "复用项目会话", workspaceId: "w-exist" },
            { id: "a-sh-1", title: "同目录会话1", workspaceId: "w-shared-1" },
            { id: "a-sh-2", title: "同目录会话2", workspaceId: "w-shared-2" },
            { id: "a-dup-a", title: "同名不同路径A", workspaceId: "w-dup-a" },
            { id: "a-dup-b", title: "同名不同路径B", workspaceId: "w-dup-b" },
            { id: "a-miss-r", title: "重绑会话", workspaceId: "w-miss-rebind" },
            { id: "a-miss-m", title: "托管分组会话", workspaceId: "w-miss-managed" },
            { id: "a-miss-s", title: "保留无项目会话", workspaceId: "w-miss-scratch" },
          ];
          writeJson(join(sourceDir, "agent-sessions.json"), {
            version: 1,
            sessions: agentSpecs.map((spec, idx) => ({
              ...spec,
              createdAt: 1700030010000 + idx * 1000,
              updatedAt: 1700030010500 + idx * 1000,
            })),
          });
          for (const spec of agentSpecs) {
            writeJsonl(join(sourceDir, "agent-sessions", `${spec.id}.jsonl`), [
              { type: "user", _createdAt: 1700030020000, message: { content: `msg ${spec.id}` } },
            ]);
          }

          const harness = makeServerHarness(baseDir);
          yield* Effect.gen(function* () {
            const importer = yield* XtworkLegacyConversationImporter;
            const projects = yield* ProjectService.ProjectService;
            const managedFolders = yield* ManagedProjectFolders.ManagedProjectFolders;
            const projectionStore = yield* ProjectionStore.ProjectionStoreV2;

            const existingProject = yield* projects.create({
              commandId: CommandId.make("cmd-preexisting-proj"),
              projectId: ProjectId.make("proj-preexisting"),
              title: "已有V2标题",
              workspaceRoot: existingDir,
            });

            const scratch = yield* managedFolders.ensureScratchProject;
            const scratchRootOpt = yield* managedFolders.scratchRoot;
            if (scratchRootOpt._tag !== "Some") {
              throw new Error("expected scratchRoot");
            }
            const scratchSubDir = join(scratchRootOpt.value, "nested-forbidden");
            mkdirSync(scratchSubDir, { recursive: true });

            const conflictExit = yield* Effect.exit(
              importer.previewSource({
                sourceDir,
                projectOverrides: [
                  {
                    workspaceId: "w-miss-rebind",
                    mode: "bind_path",
                    customPath: scratchSubDir,
                  },
                ],
              }),
            );
            if (!Exit.isFailure(conflictExit)) {
              throw new Error("expected scratch conflict failure");
            }
            const conflictErr = conflictExit.cause.reasons[0];
            assert.isTrue(
              conflictErr?._tag === "Fail" &&
                Schema.is(LegacyImportProjectTargetError)(conflictErr.error),
            );

            const overrides = [
              { workspaceId: "w-miss-rebind", mode: "bind_path" as const, customPath: reboundDir },
              { workspaceId: "w-miss-managed", mode: "managed_group" as const },
              { workspaceId: "w-miss-scratch", mode: "keep_scratch" as const },
            ];
            const preview = yield* importer.previewSource({
              sourceDir,
              projectOverrides: overrides,
            });
            assert.equal(preview.workspaces.length, 8);
            assert.equal(
              preview.workspaces.find((w) => w.workspaceId === "w-exist")?.effectiveMode,
              "reuse_existing",
            );
            assert.equal(
              preview.workspaces.find((w) => w.workspaceId === "w-exist")?.effectiveTitle,
              "已有V2标题",
            );
            assert.equal(
              preview.workspaces.find((w) => w.workspaceId === "w-miss-rebind")?.effectiveMode,
              "create_bound",
            );
            assert.equal(
              preview.workspaces.find((w) => w.workspaceId === "w-miss-managed")?.effectiveMode,
              "managed_group",
            );
            assert.equal(
              preview.workspaces.find((w) => w.workspaceId === "w-miss-scratch")?.effectiveMode,
              "keep_scratch",
            );

            const driftedExit = yield* Effect.exit(
              importer.executeImport({
                sourceDir,
                projectOverrides: [
                  { workspaceId: "w-miss-rebind", mode: "keep_scratch" },
                  { workspaceId: "w-miss-managed", mode: "managed_group" },
                  { workspaceId: "w-miss-scratch", mode: "keep_scratch" },
                ],
                expectedPreviewFingerprint: preview.previewFingerprint,
              }),
            );
            if (!Exit.isFailure(driftedExit)) {
              throw new Error("expected preview_drifted failure");
            }
            const driftedReason = driftedExit.cause.reasons[0];
            assert.isTrue(
              driftedReason?._tag === "Fail" &&
                Schema.is(LegacyImportPreviewDriftedError)(driftedReason.error),
            );

            const result = yield* importer.executeImport({
              sourceDir,
              projectOverrides: overrides,
              expectedPreviewFingerprint: preview.previewFingerprint,
            });
            assert.equal(result.summary.failed, 0);
            assert.equal(result.summary.imported, 9);
            assert.equal(result.summary.projectsSynced, 6);

            const getThread = (sessionKey: string) => {
              const item = result.items.find((i) => i.sessionKey === sessionKey)!;
              return projectionStore.getThreadProjection(ThreadId.make(item.threadId!));
            };

            const tExist = yield* getThread("agent:a-exist");
            assert.equal(tExist.thread.projectId, existingProject.id);
            assert.equal(tExist.thread.runtimeMode, "approval-required");
            const reloadedExisting = yield* projects.getById(existingProject.id);
            if (reloadedExisting._tag !== "Some") {
              throw new Error("expected preexisting project");
            }
            assert.equal(reloadedExisting.value.title, "已有V2标题");

            const tSh1 = yield* getThread("agent:a-sh-1");
            const tSh2 = yield* getThread("agent:a-sh-2");
            assert.equal(tSh1.thread.projectId, tSh2.thread.projectId);
            assert.notEqual(tSh1.thread.projectId, scratch.projectId);

            const tDupA = yield* getThread("agent:a-dup-a");
            const tDupB = yield* getThread("agent:a-dup-b");
            assert.notEqual(tDupA.thread.projectId, tDupB.thread.projectId);

            const tManaged = yield* getThread("agent:a-miss-m");
            assert.equal(yield* managedFolders.isScratchProject(tManaged.thread.projectId), false);
            assert.equal(existsSync(missingDirB), false);

            const tKeepScratch = yield* getThread("agent:a-miss-s");
            assert.equal(tKeepScratch.thread.projectId, scratch.projectId);
            assert.isTrue((tKeepScratch.thread.tags ?? []).includes("原项目:缺失留无项目"));

            const tPlainChat = yield* getThread("chat:c-plain");
            assert.equal(tPlainChat.thread.projectId, scratch.projectId);

            const rePreview = yield* importer.previewSource({ sourceDir });
            const keepScratchItem = rePreview.sessions.find(
              (s) => s.sessionKey === "agent:a-miss-s",
            )!;
            assert.equal(keepScratchItem.action, "skip_existing");
          }).pipe(Effect.provide(harness));
        } finally {
          rmSync(tempRoot, { recursive: true, force: true });
        }
      }),
  );

  it.effect(
    "backfills projectId for previously imported scratch agent threads via assign_project idempotently without overwriting manually moved threads or weakening continuation policy",
    () =>
      Effect.gen(function* () {
        const tempRoot = mkdtempSync(join(tmpdir(), "xtwork-legacy-backfill-"));
        try {
          const baseDir = join(tempRoot, "state");
          const sourceDir = join(tempRoot, ".xiaotong-work");
          const projDirA = join(tempRoot, "proj-alpha");
          const manualProjDir = join(tempRoot, "manual-proj");
          for (const dir of [
            baseDir,
            join(sourceDir, "agent-sessions"),
            join(sourceDir, "conversations"),
            projDirA,
            manualProjDir,
          ]) {
            mkdirSync(dir, { recursive: true });
          }

          writeJson(join(sourceDir, "agent-workspaces.json"), {
            version: 2,
            workspaces: [{ id: "w-alpha", name: "Alpha 研发", slug: "alpha", projectRootPath: projDirA }],
          });
          writeJson(join(sourceDir, "agent-sessions.json"), {
            version: 1,
            sessions: [
              { id: "a-backfill", title: "待补全对话", workspaceId: "w-alpha", createdAt: 1700040000000 },
              { id: "a-manual", title: "用户手动移走对话", workspaceId: "w-alpha", createdAt: 1700040001000 },
            ],
          });
          writeJsonl(join(sourceDir, "agent-sessions", "a-backfill.jsonl"), [
            { type: "user", _createdAt: 1700040002000, message: { content: "ALPHA_SEARCH_TOKEN_991" } },
            { type: "assistant", _createdAt: 1700040003000, message: { content: "历史答复" } },
          ]);
          writeJsonl(join(sourceDir, "agent-sessions", "a-manual.jsonl"), [
            { type: "user", _createdAt: 1700040004000, message: { content: "手动移走内容" } },
          ]);

          const harness = makeServerHarness(baseDir);
          yield* Effect.gen(function* () {
            const importer = yield* XtworkLegacyConversationImporter;
            const projects = yield* ProjectService.ProjectService;
            const managedFolders = yield* ManagedProjectFolders.ManagedProjectFolders;
            const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
            const eventSink = yield* EventSink.EventSinkV2;
            const sql = yield* SqlClient.SqlClient;
            const threadSearch = yield* ThreadSearch.ThreadSearch;

            const scratch = yield* managedFolders.ensureScratchProject;
            const initialPreview = yield* importer.previewSource({
              sourceDir,
              projectOverrides: [{ workspaceId: "w-alpha", mode: "keep_scratch" }],
            });
            const initialResult = yield* importer.executeImport({
              sourceDir,
              projectOverrides: [{ workspaceId: "w-alpha", mode: "keep_scratch" }],
              expectedPreviewFingerprint: initialPreview.previewFingerprint,
            });
            assert.equal(initialResult.summary.imported, 2);

            yield* sql`
              UPDATE xtwork_legacy_import_threads
              SET project_sync_mode = ${"scratch_default"}, target_project_id = ${scratch.projectId}
            `;

            const backfillTid = ThreadId.make(
              initialResult.items.find((i) => i.sessionKey === "agent:a-backfill")!.threadId!,
            );
            const manualTid = ThreadId.make(
              initialResult.items.find((i) => i.sessionKey === "agent:a-manual")!.threadId!,
            );

            yield* sql`
              UPDATE xtwork_legacy_import_threads
              SET min_continuation_ordinal = 2
              WHERE thread_id = ${backfillTid}
            `;

            const manualProject = yield* projects.create({
              commandId: CommandId.make("cmd-manual-proj"),
              projectId: ProjectId.make("proj-manual-user"),
              title: "用户自选项目",
              workspaceRoot: manualProjDir,
            });
            const manualProjBefore = yield* projectionStore.getThreadProjection(manualTid);
            yield* eventSink.write({
              events: [
                {
                  id: EventId.make("ev-user-moved-manual"),
                  type: "thread.metadata-updated",
                  threadId: manualTid,
                  providerInstanceId: manualProjBefore.thread.providerInstanceId,
                  occurredAt: DateTime.makeUnsafe(1700040050000),
                  payload: {
                    ...manualProjBefore.thread,
                    projectId: manualProject.id,
                  },
                },
              ],
            });

            const beforeBackfillThread = yield* projectionStore.getThreadProjection(backfillTid);
            const backfillPreview = yield* importer.previewSource({ sourceDir });
            assert.equal(backfillPreview.counts.agent.assignableProject, 1);
            assert.equal(
              backfillPreview.sessions.find((s) => s.sessionKey === "agent:a-backfill")?.action,
              "assign_project",
            );
            assert.equal(
              backfillPreview.sessions.find((s) => s.sessionKey === "agent:a-manual")?.action,
              "skip_existing",
            );

            const backfillResult = yield* importer.executeImport({
              sourceDir,
              expectedPreviewFingerprint: backfillPreview.previewFingerprint,
            });
            assert.equal(backfillResult.summary.failed, 0);
            assert.equal(backfillResult.summary.projectAssigned, 1);
            assert.equal(backfillResult.summary.projectsSynced, 1);
            assert.equal(backfillResult.summary.skippedExisting, 1);
            assert.equal(
              backfillResult.items.find((i) => i.sessionKey === "agent:a-backfill")?.status,
              "project_assigned",
            );

            const afterBackfillThread = yield* projectionStore.getThreadProjection(backfillTid);
            assert.notEqual(afterBackfillThread.thread.projectId, scratch.projectId);
            assert.equal(afterBackfillThread.thread.runtimeMode, "approval-required");
            assert.equal(afterBackfillThread.messages.length, beforeBackfillThread.messages.length);
            assert.equal(yield* readLegacyContinuationMinOrdinal(sql, backfillTid), 2);

            const afterManualThread = yield* projectionStore.getThreadProjection(manualTid);
            assert.equal(afterManualThread.thread.projectId, manualProject.id);

            const searchInNewProject = yield* threadSearch.search({
              query: "ALPHA_SEARCH_TOKEN_991",
              limit: 10,
            });
            assert.isTrue(
              searchInNewProject.matches.some(
                (entry) =>
                  entry.threadId === backfillTid &&
                  entry.projectId === afterBackfillThread.thread.projectId,
              ),
            );

            const thirdPreview = yield* importer.previewSource({ sourceDir });
            assert.equal(thirdPreview.counts.agent.assignableProject, 0);
            assert.equal(
              thirdPreview.sessions.find((s) => s.sessionKey === "agent:a-backfill")?.action,
              "skip_existing",
            );
          }).pipe(Effect.provide(harness));
        } finally {
          rmSync(tempRoot, { recursive: true, force: true });
        }
      }),
  );

  it.effect(
    "blocks managed_group creation before mkdir when imported-projects is symlinked to legacy source or scratch without leaving residue",
    () =>
      Effect.gen(function* () {
        const tempRoot = mkdtempSync(join(tmpdir(), "xtwork-legacy-p1-1-managed-"));
        try {
          const baseDir = join(tempRoot, "state");
          const sourceDir = join(tempRoot, ".xiaotong-work");
          mkdirSync(baseDir, { recursive: true });
          mkdirSync(join(sourceDir, "agent-sessions"), { recursive: true });
          writeJson(join(sourceDir, "agent-workspaces.json"), {
            version: 2,
            workspaces: [{ id: "ws-m", name: "托管分组", slug: "managed-one" }],
          });
          writeJson(join(sourceDir, "agent-sessions.json"), {
            version: 1,
            sessions: [{ id: "s1", title: "托管会话", workspaceId: "ws-m", createdAt: 1700050000000 }],
          });
          writeJsonl(join(sourceDir, "agent-sessions", "s1.jsonl"), [
            { type: "user", _createdAt: 1700050001000, message: { content: "测试托管安全" } },
          ]);

          const harness = makeServerHarness(baseDir);
          yield* Effect.gen(function* () {
            const importer = yield* XtworkLegacyConversationImporter;
            const managedFolders = yield* ManagedProjectFolders.ManagedProjectFolders;
            const scratchRootOpt = yield* managedFolders.scratchRoot;
            if (!Option.isSome(scratchRootOpt)) {
              assert.fail("expected scratch root");
            }
            const scratchRoot = scratchRootOpt.value;
            mkdirSync(scratchRoot, { recursive: true });

            const importedRootPath = join(baseDir, "imported-projects");
            const sourceEntriesBefore = new Set(readdirSync(sourceDir));

            symlinkSync(sourceDir, importedRootPath);
            const previewWithSymlink = yield* importer.previewSource({ sourceDir });
            assert.equal(previewWithSymlink.workspaces?.[0]?.suggestedMode, "needs_rebind");
            assert.equal(previewWithSymlink.workspaces?.[0]?.effectiveMode, "needs_rebind");
            const overrideErr = yield* importer
              .previewSource({
                sourceDir,
                projectOverrides: [{ workspaceId: "ws-m", mode: "managed_group" }],
              })
              .pipe(Effect.flip);
            assert.isTrue(Schema.is(LegacyImportProjectTargetError)(overrideErr));
            assert.deepEqual(new Set(readdirSync(sourceDir)), sourceEntriesBefore);

            rmSync(importedRootPath, { force: true });
            const cleanPreview = yield* importer.previewSource({ sourceDir });
            assert.equal(cleanPreview.workspaces?.[0]?.effectiveMode, "managed_group");

            symlinkSync(sourceDir, importedRootPath);
            const execSymlinkSource = yield* importer
              .executeImport({
                sourceDir,
                expectedPreviewFingerprint: cleanPreview.previewFingerprint,
              })
              .pipe(Effect.flip);
            assert.isTrue(Schema.is(LegacyImportPreviewDriftedError)(execSymlinkSource));
            assert.deepEqual(new Set(readdirSync(sourceDir)), sourceEntriesBefore);

            rmSync(importedRootPath, { force: true });
            const scratchEntriesBefore = new Set(readdirSync(scratchRoot));
            symlinkSync(scratchRoot, importedRootPath);
            const execSymlinkScratch = yield* importer
              .executeImport({
                sourceDir,
                expectedPreviewFingerprint: cleanPreview.previewFingerprint,
              })
              .pipe(Effect.flip);
            assert.isTrue(Schema.is(LegacyImportPreviewDriftedError)(execSymlinkScratch));
            assert.deepEqual(new Set(readdirSync(scratchRoot)), scratchEntriesBefore);
          }).pipe(Effect.provide(harness));
        } finally {
          rmSync(tempRoot, { recursive: true, force: true });
        }
      }),
  );

  it.effect(
    "blocks reusing existing projects or custom paths targeting scratch subdirs, deleted dirs, symlink ancestors, or legacySourceDir",
    () =>
      Effect.gen(function* () {
        const tempRoot = mkdtempSync(join(tmpdir(), "xtwork-legacy-p1-2-security-"));
        try {
          const baseDir = join(tempRoot, "state");
          const sourceDir = join(tempRoot, ".xiaotong-work");
          const realExternal = join(tempRoot, "real-external");
          const realNested = join(realExternal, "nested");
          const symlinkParent = join(tempRoot, "symlink-parent");
          const vanishedDir = join(tempRoot, "vanished-proj");
          const insideLegacyDir = join(sourceDir, "inside-proj");
          mkdirSync(baseDir, { recursive: true });
          mkdirSync(realNested, { recursive: true });
          mkdirSync(vanishedDir, { recursive: true });
          mkdirSync(insideLegacyDir, { recursive: true });
          symlinkSync(realExternal, symlinkParent);
          const symlinkAncestorPath = join(symlinkParent, "nested");

          const harness = makeServerHarness(baseDir);
          yield* Effect.gen(function* () {
            const importer = yield* XtworkLegacyConversationImporter;
            const projects = yield* ProjectService.ProjectService;
            const managedFolders = yield* ManagedProjectFolders.ManagedProjectFolders;
            const scratchRootOpt = yield* managedFolders.scratchRoot;
            if (!Option.isSome(scratchRootOpt)) {
              assert.fail("expected scratch root");
            }
            const scratchSubDir = join(scratchRootOpt.value, "sub-project");
            mkdirSync(scratchSubDir, { recursive: true });

            const pScratchSub = yield* projects.create({
              commandId: CommandId.make("cmd-p-scratch-sub"),
              projectId: ProjectId.make("proj-bad-scratch-sub"),
              title: "Scratch 子项目",
              workspaceRoot: scratchSubDir,
            });
            const pVanished = yield* projects.create({
              commandId: CommandId.make("cmd-p-vanished"),
              projectId: ProjectId.make("proj-bad-vanished"),
              title: "已消失项目",
              workspaceRoot: vanishedDir,
            });
            const pSymlinkAncestor = yield* projects.create({
              commandId: CommandId.make("cmd-p-sym-anc"),
              projectId: ProjectId.make("proj-bad-sym-anc"),
              title: "符号链接祖先项目",
              workspaceRoot: symlinkAncestorPath,
            });
            const pInsideLegacy = yield* projects.create({
              commandId: CommandId.make("cmd-p-inside-legacy"),
              projectId: ProjectId.make("proj-bad-inside-legacy"),
              title: "旧目录内部项目",
              workspaceRoot: insideLegacyDir,
            });
            rmSync(vanishedDir, { recursive: true, force: true });

            mkdirSync(join(sourceDir, "agent-sessions"), { recursive: true });
            writeJson(join(sourceDir, "agent-workspaces.json"), {
              version: 2,
              workspaces: [
                { id: "ws-scratch-sub", name: "Scratch子目录", projectRootPath: scratchSubDir },
                { id: "ws-vanished", name: "消失目录", projectRootPath: vanishedDir },
                { id: "ws-sym-anc", name: "符号链接祖先", projectRootPath: symlinkAncestorPath },
                { id: "ws-inside-legacy", name: "旧目录内", projectRootPath: insideLegacyDir },
              ],
            });
            writeJson(join(sourceDir, "agent-sessions.json"), {
              version: 1,
              sessions: [
                { id: "s1", title: "会话 s1", workspaceId: "ws-scratch-sub", createdAt: 1700051000000 },
                { id: "s2", title: "会话 s2", workspaceId: "ws-vanished", createdAt: 1700051001000 },
                { id: "s3", title: "会话 s3", workspaceId: "ws-sym-anc", createdAt: 1700051002000 },
                { id: "s4", title: "会话 s4", workspaceId: "ws-inside-legacy", createdAt: 1700051003000 },
              ],
            });
            for (const sId of ["s1", "s2", "s3", "s4"] as const) {
              writeJsonl(join(sourceDir, "agent-sessions", `${sId}.jsonl`), [
                { type: "user", _createdAt: 1700051010000, message: { content: `内容 ${sId}` } },
              ]);
            }

            const preview = yield* importer.previewSource({ sourceDir });
            assert.equal(preview.workspaces?.length, 4);
            for (const ws of preview.workspaces ?? []) {
              assert.equal(ws.suggestedMode, "needs_rebind");
              assert.equal(ws.effectiveMode, "needs_rebind");
            }

            for (const badId of [pScratchSub.id, pVanished.id, pSymlinkAncestor.id, pInsideLegacy.id]) {
              const err = yield* importer
                .previewSource({
                  sourceDir,
                  projectOverrides: [
                    { workspaceId: "ws-vanished", mode: "bind_path", targetProjectId: badId },
                  ],
                })
                .pipe(Effect.flip);
              assert.isTrue(Schema.is(LegacyImportProjectTargetError)(err));
            }

            for (const badPath of [scratchSubDir, vanishedDir, symlinkAncestorPath, insideLegacyDir]) {
              const err = yield* importer
                .previewSource({
                  sourceDir,
                  projectOverrides: [
                    { workspaceId: "ws-vanished", mode: "bind_path", customPath: badPath },
                  ],
                })
                .pipe(Effect.flip);
              assert.isTrue(Schema.is(LegacyImportProjectTargetError)(err));
            }
          }).pipe(Effect.provide(harness));
        } finally {
          rmSync(tempRoot, { recursive: true, force: true });
        }
      }),
  );

  it.effect(
    "blocks assign_project for preparing, starting, waiting runs and pending runtime requests in both preview and commit",
    () =>
      Effect.gen(function* () {
        const tempRoot = mkdtempSync(join(tmpdir(), "xtwork-legacy-p1-3-active-"));
        try {
          const sourceDir = join(tempRoot, ".xiaotong-work");
          const targetProjDir = join(tempRoot, "proj-active");
          mkdirSync(join(sourceDir, "agent-sessions"), { recursive: true });
          writeJson(join(sourceDir, "agent-workspaces.json"), {
            version: 2,
            workspaces: [{ id: "ws-act", name: "活跃校验项目", projectRootPath: targetProjDir }],
          });
          writeJson(join(sourceDir, "agent-sessions.json"), {
            version: 1,
            sessions: [{ id: "s1", title: "活跃会话", workspaceId: "ws-act", createdAt: 1700052000000 }],
          });
          writeJsonl(join(sourceDir, "agent-sessions", "s1.jsonl"), [
            { type: "user", _createdAt: 1700052001000, message: { content: "测试活跃运行守卫" } },
          ]);

          const cases = [
            { label: "preparing", kind: "run" as const, status: "preparing" as const },
            { label: "starting", kind: "run" as const, status: "starting" as const },
            { label: "waiting", kind: "run" as const, status: "waiting" as const },
            { label: "pending-request", kind: "request" as const, status: "pending" as const },
          ];

          for (const testCase of cases) {
            const caseBaseDir = join(tempRoot, `state-${testCase.label}`);
            mkdirSync(caseBaseDir, { recursive: true });
            rmSync(targetProjDir, { recursive: true, force: true });

            yield* Effect.gen(function* () {
              const importer = yield* XtworkLegacyConversationImporter;
              const eventSink = yield* EventSink.EventSinkV2;
              const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
              const managedFolders = yield* ManagedProjectFolders.ManagedProjectFolders;
              const scratch = yield* managedFolders.ensureScratchProject;

              const p1 = yield* importer.previewSource({ sourceDir });
              const r1 = yield* importer.executeImport({
                sourceDir,
                expectedPreviewFingerprint: p1.previewFingerprint,
              });
              const tid = ThreadId.make(r1.items[0]!.threadId!);

              mkdirSync(targetProjDir, { recursive: true });
              const pReady = yield* importer.previewSource({ sourceDir });
              assert.equal(pReady.sessions[0]?.action, "assign_project");

              const now = DateTime.makeUnsafe(1700052100000);
              const nodeId = NodeId.make(`node:${testCase.label}`);
              const runId = RunId.make(`run:${testCase.label}`);
              if (testCase.kind === "run") {
                yield* eventSink.write({
                  events: [
                    {
                      id: EventId.make(`ev:run:${testCase.label}`),
                      type: "run.created",
                      threadId: tid,
                      runId,
                      nodeId,
                      driver: ProviderDriverKind.make("pi"),
                      providerInstanceId: ProviderInstanceId.make("pi"),
                      occurredAt: now,
                      payload: {
                        id: runId,
                        threadId: tid,
                        ordinal: 1,
                        providerInstanceId: ProviderInstanceId.make("pi"),
                        modelSelection: { instanceId: ProviderInstanceId.make("pi"), model: "inherit" },
                        providerThreadId: null,
                        userMessageId: MessageId.make(`msg:${testCase.label}`),
                        rootNodeId: nodeId,
                        activeAttemptId: null,
                        status: testCase.status,
                        requestedAt: now,
                        startedAt: now,
                        completedAt: null,
                        checkpointId: null,
                        contextHandoffId: null,
                      },
                    },
                  ],
                });
              } else {
                yield* eventSink.write({
                  events: [
                    {
                      id: EventId.make(`ev:req:${testCase.label}`),
                      type: "runtime-request.updated",
                      threadId: tid,
                      nodeId,
                      occurredAt: now,
                      payload: {
                        id: RuntimeRequestId.make(`req:${testCase.label}`),
                        nodeId,
                        providerTurnId: null,
                        nativeRequestRef: null,
                        kind: "user_input",
                        status: "pending",
                        responseCapability: { type: "message" },
                        createdAt: now,
                        resolvedAt: null,
                      },
                    },
                  ],
                });
              }

              const driftErr = yield* importer
                .executeImport({
                  sourceDir,
                  expectedPreviewFingerprint: pReady.previewFingerprint,
                })
                .pipe(Effect.flip);
              assert.isTrue(Schema.is(LegacyImportPreviewDriftedError)(driftErr));

              const afterThread = yield* projectionStore.getThreadProjection(tid);
              assert.equal(afterThread.thread.projectId, scratch.projectId);

              const pBlocked = yield* importer.previewSource({ sourceDir });
              assert.equal(pBlocked.sessions[0]?.action, "skip_existing");
            }).pipe(Effect.provide(makeServerHarness(caseBaseDir)));
          }
        } finally {
          rmSync(tempRoot, { recursive: true, force: true });
        }
      }),
  );

  it.effect(
    "rejects assign_project when runtimeMode or worktreePath changed after preview and preserves user settings",
    () =>
      Effect.gen(function* () {
        const tempRoot = mkdtempSync(join(tmpdir(), "xtwork-legacy-p1-4-mode-"));
        try {
          const sourceDir = join(tempRoot, ".xiaotong-work");
          const projDir = join(tempRoot, "proj-mode");
          mkdirSync(join(sourceDir, "agent-sessions"), { recursive: true });
          writeJson(join(sourceDir, "agent-workspaces.json"), {
            version: 2,
            workspaces: [{ id: "ws-mode", name: "权限项目", projectRootPath: projDir }],
          });
          writeJson(join(sourceDir, "agent-sessions.json"), {
            version: 1,
            sessions: [{ id: "s1", title: "权限会话", workspaceId: "ws-mode", createdAt: 1700053000000 }],
          });
          writeJsonl(join(sourceDir, "agent-sessions", "s1.jsonl"), [
            { type: "user", _createdAt: 1700053001000, message: { content: "测试权限与工作树漂移" } },
          ]);

          for (const mutation of ["full-access", "worktree"] as const) {
            const caseBaseDir = join(tempRoot, `state-${mutation}`);
            mkdirSync(caseBaseDir, { recursive: true });
            rmSync(projDir, { recursive: true, force: true });

            yield* Effect.gen(function* () {
              const importer = yield* XtworkLegacyConversationImporter;
              const eventSink = yield* EventSink.EventSinkV2;
              const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
              const managedFolders = yield* ManagedProjectFolders.ManagedProjectFolders;
              const scratch = yield* managedFolders.ensureScratchProject;

              const p1 = yield* importer.previewSource({ sourceDir });
              const r1 = yield* importer.executeImport({
                sourceDir,
                expectedPreviewFingerprint: p1.previewFingerprint,
              });
              const tid = ThreadId.make(r1.items[0]!.threadId!);

              mkdirSync(projDir, { recursive: true });
              const p2 = yield* importer.previewSource({ sourceDir });
              assert.equal(p2.sessions[0]?.action, "assign_project");

              const live = yield* projectionStore.getThreadProjection(tid);
              const customWorktree = join(tempRoot, "custom-wt");
              yield* eventSink.write({
                events: [
                  {
                    id: EventId.make(`ev:mutate:${mutation}`),
                    type: "thread.metadata-updated",
                    threadId: tid,
                    providerInstanceId: live.thread.providerInstanceId,
                    occurredAt: DateTime.makeUnsafe(1700053050000),
                    payload:
                      mutation === "full-access"
                        ? { ...live.thread, runtimeMode: "full-access" }
                        : { ...live.thread, worktreePath: customWorktree },
                  },
                ],
              });

              const err = yield* importer
                .executeImport({
                  sourceDir,
                  expectedPreviewFingerprint: p2.previewFingerprint,
                })
                .pipe(Effect.flip);
              assert.isTrue(Schema.is(LegacyImportPreviewDriftedError)(err));

              const after = yield* projectionStore.getThreadProjection(tid);
              assert.equal(after.thread.projectId, scratch.projectId);
              if (mutation === "full-access") {
                assert.equal(after.thread.runtimeMode, "full-access");
              } else {
                assert.equal(after.thread.worktreePath, customWorktree);
              }

              const p3 = yield* importer.previewSource({ sourceDir });
              assert.equal(p3.sessions[0]?.action, "skip_existing");
            }).pipe(Effect.provide(makeServerHarness(caseBaseDir)));
          }
        } finally {
          rmSync(tempRoot, { recursive: true, force: true });
        }
      }),
  );

  it.effect(
    "serializes assign_project with concurrent thread rename via ThreadCommandExecutor without losing updates or splitting ledger",
    () =>
      Effect.gen(function* () {
        const tempRoot = mkdtempSync(join(tmpdir(), "xtwork-legacy-p1-5-lock-"));
        try {
          const baseDir = join(tempRoot, "state");
          const sourceDir = join(tempRoot, ".xiaotong-work");
          const projDir = join(tempRoot, "proj-lock");
          mkdirSync(baseDir, { recursive: true });
          mkdirSync(join(sourceDir, "agent-sessions"), { recursive: true });
          writeJson(join(sourceDir, "agent-workspaces.json"), {
            version: 2,
            workspaces: [{ id: "ws-lock", name: "并发锁项目", projectRootPath: projDir }],
          });
          writeJson(join(sourceDir, "agent-sessions.json"), {
            version: 1,
            sessions: [{ id: "s1", title: "原始标题", workspaceId: "ws-lock", createdAt: 1700054000000 }],
          });
          writeJsonl(join(sourceDir, "agent-sessions", "s1.jsonl"), [
            { type: "user", _createdAt: 1700054001000, message: { content: "测试并发重命名锁" } },
          ]);

          let interceptThreadId: ThreadId | undefined;
          let interceptedRenameRead = false;
          const renameReadStarted = yield* Deferred.make<void>();
          const allowRenameToFinish = yield* Deferred.make<void>();

          const fullLayer = makeOrchestratorImportHarness({
            baseDir,
            name: "legacy-assign-rename-lock",
            adapters: [makeTestCodexAdapter()],
            wrapProjectionStore: (store) => ({
              ...store,
              getThread: (threadId) =>
                Effect.gen(function* () {
                  const res = yield* store.getThread(threadId);
                  if (
                    interceptThreadId !== undefined &&
                    threadId === interceptThreadId &&
                    !interceptedRenameRead
                  ) {
                    interceptedRenameRead = true;
                    yield* Deferred.succeed(renameReadStarted, undefined);
                    yield* Deferred.await(allowRenameToFinish);
                  }
                  return res;
                }),
            }),
          });

          yield* Effect.gen(function* () {
            const importer = yield* XtworkLegacyConversationImporter;
            const threads = yield* ThreadManagementService.ThreadManagementService;
            const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
            const sql = yield* SqlClient.SqlClient;

            const p1 = yield* importer.previewSource({ sourceDir });
            const r1 = yield* importer.executeImport({
              sourceDir,
              expectedPreviewFingerprint: p1.previewFingerprint,
            });
            const tid = ThreadId.make(r1.items[0]!.threadId!);
            const scratchProjectId = (yield* projectionStore.getThreadProjection(tid)).thread.projectId;

            mkdirSync(projDir, { recursive: true });
            const p2 = yield* importer.previewSource({ sourceDir });
            assert.equal(p2.sessions[0]?.action, "assign_project");

            interceptThreadId = tid;
            const renameFiber = yield* Effect.forkChild(
              threads.dispatch({
                type: "thread.metadata.update",
                commandId: CommandId.make("cmd-concurrent-rename-1"),
                threadId: tid,
                title: "并发重命名后标题",
              }),
            );
            yield* Deferred.await(renameReadStarted);

            const assignFiber = yield* Effect.forkChild(
              importer.executeImport({
                sourceDir,
                expectedPreviewFingerprint: p2.previewFingerprint,
              }),
            );
            for (let i = 0; i < 15; i += 1) {
              yield* Effect.yieldNow;
            }
            const midProjection = yield* projectionStore.getThreadProjection(tid);
            assert.equal(midProjection.thread.projectId, scratchProjectId);

            yield* Deferred.succeed(allowRenameToFinish, undefined);
            yield* Fiber.join(renameFiber);
            const assignResult = yield* Fiber.join(assignFiber);
            assert.equal(assignResult.summary.failed, 0);
            assert.equal(assignResult.summary.projectAssigned, 1);

            const finalProjection = yield* projectionStore.getThreadProjection(tid);
            assert.equal(finalProjection.thread.title, "并发重命名后标题");
            assert.notEqual(finalProjection.thread.projectId, scratchProjectId);

            const ledgerRows = yield* sql<{ readonly target_project_id: string | null }>`
              SELECT target_project_id
              FROM xtwork_legacy_import_threads
              WHERE thread_id = ${tid}
            `;
            assert.equal(ledgerRows[0]?.target_project_id, finalProjection.thread.projectId);
          }).pipe(Effect.provide(fullLayer));
        } finally {
          rmSync(tempRoot, { recursive: true, force: true });
        }
      }),
  );

  it.effect(
    "reassigns artifacts through XtworkArtifactsService during assign_project so list, detail, session, and future events stay consistent",
    () =>
      Effect.gen(function* () {
        const tempRoot = mkdtempSync(join(tmpdir(), "xtwork-legacy-p1-6-artifacts-"));
        try {
          const baseDir = join(tempRoot, "state");
          const sourceDir = join(tempRoot, ".xiaotong-work");
          const projDir = join(tempRoot, "proj-artifacts");
          const oaHome = join(tempRoot, "oa-home");
          mkdirSync(baseDir, { recursive: true });
          mkdirSync(oaHome, { recursive: true });
          mkdirSync(join(sourceDir, "agent-sessions"), { recursive: true });
          writeJson(join(sourceDir, "agent-workspaces.json"), {
            version: 2,
            workspaces: [{ id: "ws-art", name: "产物项目", projectRootPath: projDir }],
          });
          writeJson(join(sourceDir, "agent-sessions.json"), {
            version: 1,
            sessions: [{ id: "s1", title: "产物会话", workspaceId: "ws-art", createdAt: 1700055000000 }],
          });
          writeJsonl(join(sourceDir, "agent-sessions", "s1.jsonl"), [
            { type: "user", _createdAt: 1700055001000, message: { content: "测试产物迁移一致性" } },
          ]);

          const fake = yield* Effect.acquireRelease(
            Effect.promise(() =>
              startFakeDaemon({
                home: oaHome,
                host: {
                  harness: "xtwork",
                  title: "小瞳 Work",
                  types: {
                    builtins: [...OPEN_ARTIFACTS_BUILTIN_TYPES],
                    thirdParty: "scriptless",
                    local: false,
                  },
                  marketplaces: { default: [], userAdded: false },
                },
              } as Parameters<typeof startFakeDaemon>[0]),
            ),
            (daemon) => Effect.promise(() => daemon.close()),
          );

          const sqliteLayer = SqlitePersistence.layerMemory;
          const layerArtifacts = Layer.effect(
            XtworkArtifacts,
            Effect.acquireRelease(
              Effect.gen(function* () {
                const sql = yield* SqlClient.SqlClient;
                return yield* makeArtifactsService({
                  stateDir: baseDir,
                  homeDir: oaHome,
                  serverOrigin: "http://127.0.0.1:3999",
                  sql,
                });
              }),
              (svc) => svc.dispose(),
            ),
          );
          const infraLayer = Layer.mergeAll(
            RuntimeLayer.layerEventSink,
            ProjectionStore.layer,
            ThreadSearch.layer,
            RuntimeLayer.layerProjectService,
            ManagedProjectFolders.layer.pipe(Layer.provide(RuntimeLayer.layerProjectService)),
          );
          const harnessWithArtifacts = importerLayer.pipe(
            Layer.provideMerge(layerArtifacts),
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

          yield* Effect.gen(function* () {
            const importer = yield* XtworkLegacyConversationImporter;
            const artifacts = yield* XtworkArtifacts;
            const managedFolders = yield* ManagedProjectFolders.ManagedProjectFolders;
            const sql = yield* SqlClient.SqlClient;
            const scratch = yield* managedFolders.ensureScratchProject;
            const scratchRootOpt = yield* managedFolders.scratchRoot;
            const scratchWorkspace = scratchRootOpt._tag === "Some" ? scratchRootOpt.value : baseDir;

            const p1 = yield* importer.previewSource({ sourceDir });
            const r1 = yield* importer.executeImport({
              sourceDir,
              expectedPreviewFingerprint: p1.previewFingerprint,
            });
            const tid = ThreadId.make(r1.items[0]!.threadId!);

            yield* artifacts.attachSession({
              threadId: tid,
              workspace: scratchWorkspace,
              projectId: scratch.projectId,
              title: "产物会话",
            });
            yield* artifacts.recordArtifact({
              artifactId: "art_legacy_sync_1",
              artifactUrl: "open-artifacts://artifact/art_legacy_sync_1",
              artifactType: "docs",
              title: "迁移前产物",
              rootPath: join(tempRoot, "art-root"),
              workspaceRoot: scratchWorkspace,
              projectId: scratch.projectId,
              threadId: tid,
              runId: null,
              messageId: null,
              teamChannelId: null,
              teamMessageId: null,
              leaderTaskId: null,
              discussionGroupId: null,
              sourceMode: "native_tool",
              validationStatus: "pending",
              validationSummary: null,
              viewUrl: null,
              thumbnailUrl: null,
              createdAt: 1000,
              updatedAt: 1000,
            });
            fake.setArtifact({
              id: "art_legacy_sync_1",
              title: "迁移后产物事件标题",
              type: "docs",
              viewUrl: "http://127.0.0.1/a/art_legacy_sync_1",
            });

            mkdirSync(projDir, { recursive: true });
            const p2 = yield* importer.previewSource({ sourceDir });
            assert.equal(p2.sessions[0]?.action, "assign_project");
            const r2 = yield* importer.executeImport({
              sourceDir,
              expectedPreviewFingerprint: p2.previewFingerprint,
            });
            assert.equal(r2.summary.projectAssigned, 1);
            const newProjectId = r2.items[0]!.projectId!;
            assert.notEqual(newProjectId, scratch.projectId);

            assert.equal(artifacts.getAttachedProjectId(tid), newProjectId);
            assert.equal(
              (yield* artifacts.getArtifact("art_legacy_sync_1"))?.projectId,
              newProjectId,
            );
            assert.deepEqual(
              (yield* artifacts.listArtifacts({ projectId: newProjectId })).map((a) => a.artifactId),
              ["art_legacy_sync_1"],
            );

            let resolveEvent!: () => void;
            const eventDone = new Promise<void>((resolve) => {
              resolveEvent = resolve;
            });
            const unsub = artifacts.subscribeEvents((ev) => {
              if (
                ev.type === "artifact_upserted" &&
                ev.artifact.artifactId === "art_legacy_sync_1" &&
                ev.artifact.title === "迁移后产物事件标题"
              ) {
                resolveEvent();
              }
            });
            fake.emit({
              type: "artifacts/changed",
              id: "art_legacy_sync_1",
              session: tid,
              workspace: artifacts.getAttachedWorkspace(tid),
            });
            yield* Effect.promise(() => eventDone);
            unsub();

            assert.equal(
              (yield* artifacts.getArtifact("art_legacy_sync_1"))?.projectId,
              newProjectId,
            );
            const dbRows = yield* sql<{ readonly project_id: string | null }>`
              SELECT project_id FROM xtwork_artifacts WHERE artifact_id = ${"art_legacy_sync_1"}
            `;
            assert.equal(dbRows[0]?.project_id, newProjectId);
          }).pipe(Effect.provide(harnessWithArtifacts));
        } finally {
          rmSync(tempRoot, { recursive: true, force: true });
        }
      }).pipe(Effect.scoped),
  );

  it.effect(
    "returns preview_drifted on pure update after thread move and on concurrent project creation at same path",
    () =>
      Effect.gen(function* () {
        const tempRoot = mkdtempSync(join(tmpdir(), "xtwork-legacy-p1-7-drift-"));
        try {
          const baseDir = join(tempRoot, "state");
          const sourceDir = join(tempRoot, ".xiaotong-work");
          const projDirA = join(tempRoot, "proj-a");
          const projDirB = join(tempRoot, "proj-b");
          const concurrentProjDir = join(tempRoot, "proj-concurrent");
          mkdirSync(baseDir, { recursive: true });
          mkdirSync(projDirA, { recursive: true });
          mkdirSync(projDirB, { recursive: true });
          mkdirSync(concurrentProjDir, { recursive: true });
          mkdirSync(join(sourceDir, "agent-sessions"), { recursive: true });
          writeJson(join(sourceDir, "agent-workspaces.json"), {
            version: 2,
            workspaces: [{ id: "ws-upd", name: "追加项目", projectRootPath: projDirA }],
          });
          writeJson(join(sourceDir, "agent-sessions.json"), {
            version: 1,
            sessions: [{ id: "s-upd", title: "纯追加会话", workspaceId: "ws-upd", createdAt: 1700056000000 }],
          });
          const sessionPath = join(sourceDir, "agent-sessions", "s-upd.jsonl");
          writeJsonl(sessionPath, [
            { type: "user", _createdAt: 1700056001000, message: { content: "第一条" } },
          ]);

          const harness = makeServerHarness(baseDir);
          yield* Effect.gen(function* () {
            const importer = yield* XtworkLegacyConversationImporter;
            const projects = yield* ProjectService.ProjectService;
            const eventSink = yield* EventSink.EventSinkV2;
            const projectionStore = yield* ProjectionStore.ProjectionStoreV2;

            const p1 = yield* importer.previewSource({ sourceDir });
            const r1 = yield* importer.executeImport({
              sourceDir,
              expectedPreviewFingerprint: p1.previewFingerprint,
            });
            const tid = ThreadId.make(r1.items[0]!.threadId!);

            writeJsonl(sessionPath, [
              { type: "user", _createdAt: 1700056001000, message: { content: "第一条" } },
              { type: "assistant", _createdAt: 1700056002000, message: { content: "第二条追加" } },
            ]);
            const pUpdate = yield* importer.previewSource({ sourceDir });
            assert.equal(pUpdate.sessions[0]?.action, "update");

            const otherProj = yield* projects.create({
              commandId: CommandId.make("cmd-other-proj-b"),
              projectId: ProjectId.make("proj-moved-b"),
              title: "目标项目 B",
              workspaceRoot: projDirB,
            });
            const liveThread = yield* projectionStore.getThreadProjection(tid);
            yield* eventSink.write({
              events: [
                {
                  id: EventId.make("ev:move-update-thread"),
                  type: "thread.metadata-updated",
                  threadId: tid,
                  providerInstanceId: liveThread.thread.providerInstanceId,
                  occurredAt: DateTime.makeUnsafe(1700056050000),
                  payload: {
                    ...liveThread.thread,
                    projectId: otherProj.id,
                  },
                },
              ],
            });

            const updateDriftErr = yield* importer
              .executeImport({
                sourceDir,
                expectedPreviewFingerprint: pUpdate.previewFingerprint,
              })
              .pipe(Effect.flip);
            assert.isTrue(Schema.is(LegacyImportPreviewDriftedError)(updateDriftErr));
            const afterMoved = yield* projectionStore.getThreadProjection(tid);
            assert.equal(afterMoved.messages.length, 1);
          }).pipe(Effect.provide(harness));

          const baseDirRace = join(tempRoot, "state-race");
          const sourceDirRace = join(tempRoot, "legacy-src-race");
          mkdirSync(baseDirRace, { recursive: true });
          mkdirSync(join(sourceDirRace, "agent-sessions"), { recursive: true });
          writeJson(join(sourceDirRace, "agent-workspaces.json"), {
            version: 2,
            workspaces: [{ id: "ws-race", name: "并发建项", projectRootPath: concurrentProjDir }],
          });
          writeJson(join(sourceDirRace, "agent-sessions.json"), {
            version: 1,
            sessions: [{ id: "s-race", title: "并发建项会话", workspaceId: "ws-race", createdAt: 1700057000000 }],
          });
          writeJsonl(join(sourceDirRace, "agent-sessions", "s-race.jsonl"), [
            { type: "user", _createdAt: 1700057001000, message: { content: "测试并发建项漂移" } },
          ]);

          let injectConcurrentCreate = false;
          const sqliteLayer = SqlitePersistence.layerMemory;
          const baseProjectLayer = RuntimeLayer.layerProjectService;
          const wrappedProjectLayer = Layer.effect(
            ProjectService.ProjectService,
            Effect.gen(function* () {
              const inner = yield* ProjectService.ProjectService;
              return ProjectService.ProjectService.of({
                ...inner,
                create: (createInput) =>
                  Effect.gen(function* () {
                    if (injectConcurrentCreate) {
                      injectConcurrentCreate = false;
                      yield* inner.create({
                        commandId: CommandId.make("cmd-concurrent-racer"),
                        projectId: ProjectId.make("proj-racer-1"),
                        title: "并发抢先项目",
                        workspaceRoot: createInput.workspaceRoot,
                      });
                    }
                    return yield* inner.create(createInput);
                  }),
              });
            }),
          ).pipe(Layer.provide(baseProjectLayer));
          const raceHarness = importerLayer.pipe(
            Layer.provideMerge(
              Layer.mergeAll(
                RuntimeLayer.layerEventSink,
                ProjectionStore.layer,
                wrappedProjectLayer,
                ManagedProjectFolders.layer.pipe(Layer.provide(wrappedProjectLayer)),
              ),
            ),
            Layer.provideMerge(layerEnrichment),
            Layer.provideMerge(WorkspacePaths.layer),
            Layer.provideMerge(layerGitWorkflow),
            Layer.provideMerge(layerRealGit),
            Layer.provideMerge(sqliteLayer),
            Layer.provideMerge(ServerSettings.layerTest()),
            Layer.provideMerge(ServerConfig.layerTest(baseDirRace, baseDirRace)),
            Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
          );

          yield* Effect.gen(function* () {
            const importer = yield* XtworkLegacyConversationImporter;
            const pRace = yield* importer.previewSource({ sourceDir: sourceDirRace });
            assert.equal(pRace.workspaces?.[0]?.effectiveMode, "create_bound");

            injectConcurrentCreate = true;
            const raceDriftErr = yield* importer
              .executeImport({
                sourceDir: sourceDirRace,
                expectedPreviewFingerprint: pRace.previewFingerprint,
              })
              .pipe(Effect.flip);
            assert.isTrue(Schema.is(LegacyImportPreviewDriftedError)(raceDriftErr));
          }).pipe(Effect.provide(raceHarness));
        } finally {
          rmSync(tempRoot, { recursive: true, force: true });
        }
      }),
  );

  it.effect(
    "persists project_sync_mode = user_kept_scratch when user explicitly chooses keep_scratch so future default previews stay skip_existing",
    () =>
      Effect.gen(function* () {
        const tempRoot = mkdtempSync(join(tmpdir(), "xtwork-legacy-p2-1-keep-scratch-"));
        try {
          const baseDir = join(tempRoot, "state");
          const sourceDir = join(tempRoot, ".xiaotong-work");
          const projDir = join(tempRoot, "proj-keep");
          mkdirSync(baseDir, { recursive: true });
          mkdirSync(join(sourceDir, "agent-sessions"), { recursive: true });
          writeJson(join(sourceDir, "agent-workspaces.json"), {
            version: 2,
            workspaces: [{ id: "ws-keep", name: "保留无项目", projectRootPath: projDir }],
          });
          writeJson(join(sourceDir, "agent-sessions.json"), {
            version: 1,
            sessions: [{ id: "s1", title: "保留无项目会话", workspaceId: "ws-keep", createdAt: 1700058000000 }],
          });
          writeJsonl(join(sourceDir, "agent-sessions", "s1.jsonl"), [
            { type: "user", _createdAt: 1700058001000, message: { content: "测试 keep_scratch 持久化" } },
          ]);

          const harness = makeServerHarness(baseDir);
          yield* Effect.gen(function* () {
            const importer = yield* XtworkLegacyConversationImporter;
            const sql = yield* SqlClient.SqlClient;

            const p1 = yield* importer.previewSource({ sourceDir });
            const r1 = yield* importer.executeImport({
              sourceDir,
              expectedPreviewFingerprint: p1.previewFingerprint,
            });
            const tid = ThreadId.make(r1.items[0]!.threadId!);

            mkdirSync(projDir, { recursive: true });
            const pSuggestAssign = yield* importer.previewSource({ sourceDir });
            assert.equal(pSuggestAssign.sessions[0]?.action, "assign_project");

            const pKeepScratch = yield* importer.previewSource({
              sourceDir,
              projectOverrides: [{ workspaceId: "ws-keep", mode: "keep_scratch" }],
            });
            assert.equal(pKeepScratch.sessions[0]?.action, "skip_existing");

            const rKeep = yield* importer.executeImport({
              sourceDir,
              expectedPreviewFingerprint: pKeepScratch.previewFingerprint,
              projectOverrides: [{ workspaceId: "ws-keep", mode: "keep_scratch" }],
            });
            assert.equal(rKeep.summary.failed, 0);

            const ledgerRows = yield* sql<{ readonly project_sync_mode: string | null }>`
              SELECT project_sync_mode
              FROM xtwork_legacy_import_threads
              WHERE thread_id = ${tid}
            `;
            assert.equal(ledgerRows[0]?.project_sync_mode, "user_kept_scratch");

            const pNextDefault = yield* importer.previewSource({ sourceDir });
            assert.equal(pNextDefault.counts.agent.assignableProject, 0);
            assert.equal(pNextDefault.sessions[0]?.action, "skip_existing");
          }).pipe(Effect.provide(harness));
        } finally {
          rmSync(tempRoot, { recursive: true, force: true });
        }
      }),
  );

  it.effect(
    "rolls back thread, ledger, and artifacts atomically when xtwork_artifacts UPDATE fails and completes cleanly including NULL project_id on retry",
    () =>
      Effect.gen(function* () {
        const tempRoot = mkdtempSync(join(tmpdir(), "xtwork-legacy-p1-6-atomic-artifacts-"));
        try {
          const baseDir = join(tempRoot, "state");
          const oaHome = join(tempRoot, "oa-home");
          const sourceDir = join(tempRoot, ".xiaotong-work");
          const projDir = join(tempRoot, "proj-atomic");
          mkdirSync(baseDir, { recursive: true });
          mkdirSync(oaHome, { recursive: true });
          mkdirSync(join(sourceDir, "agent-sessions"), { recursive: true });
          writeJson(join(sourceDir, "agent-workspaces.json"), {
            version: 2,
            workspaces: [{ id: "ws-atomic", name: "原子产物项目", projectRootPath: projDir }],
          });
          writeJson(join(sourceDir, "agent-sessions.json"), {
            version: 1,
            sessions: [
              { id: "s1", title: "原子产物会话", workspaceId: "ws-atomic", createdAt: 1700059000000 },
            ],
          });
          writeJsonl(join(sourceDir, "agent-sessions", "s1.jsonl"), [
            { type: "user", _createdAt: 1700059001000, message: { content: "测试产物原子迁移" } },
          ]);

          const fakeDaemon = yield* Effect.acquireRelease(
            Effect.promise(() =>
              startFakeDaemon({
                home: oaHome,
                host: {
                  harness: "xtwork",
                  title: "小瞳 Work",
                  types: {
                    builtins: [...OPEN_ARTIFACTS_BUILTIN_TYPES],
                    thirdParty: "scriptless",
                    local: false,
                  },
                  marketplaces: { default: [], userAdded: false },
                },
              } as Parameters<typeof startFakeDaemon>[0]),
            ),
            (daemon) => Effect.promise(() => daemon.close()),
          );
          void fakeDaemon;

          const sqliteLayer = SqlitePersistence.layerMemory;
          const layerArtifacts = Layer.effect(
            XtworkArtifacts,
            Effect.acquireRelease(
              Effect.gen(function* () {
                const sql = yield* SqlClient.SqlClient;
                return yield* makeArtifactsService({
                  stateDir: baseDir,
                  homeDir: oaHome,
                  serverOrigin: "http://127.0.0.1:3999",
                  sql,
                });
              }),
              (svc) => svc.dispose(),
            ),
          );
          const infraLayer = Layer.mergeAll(
            RuntimeLayer.layerEventSink,
            ProjectionStore.layer,
            ThreadSearch.layer,
            RuntimeLayer.layerProjectService,
            ManagedProjectFolders.layer.pipe(Layer.provide(RuntimeLayer.layerProjectService)),
          );
          const harnessWithArtifacts = importerLayer.pipe(
            Layer.provideMerge(layerArtifacts),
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

          yield* Effect.gen(function* () {
            const importer = yield* XtworkLegacyConversationImporter;
            const artifacts = yield* XtworkArtifacts;
            const managedFolders = yield* ManagedProjectFolders.ManagedProjectFolders;
            const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
            const sql = yield* SqlClient.SqlClient;
            const scratch = yield* managedFolders.ensureScratchProject;
            const scratchRootOpt = yield* managedFolders.scratchRoot;
            const scratchWorkspace = scratchRootOpt._tag === "Some" ? scratchRootOpt.value : baseDir;

            const p1 = yield* importer.previewSource({ sourceDir });
            const r1 = yield* importer.executeImport({
              sourceDir,
              expectedPreviewFingerprint: p1.previewFingerprint,
            });
            const tid = ThreadId.make(r1.items[0]!.threadId!);

            yield* artifacts.recordArtifact({
              artifactId: "art_atomic_scratch",
              artifactUrl: "open-artifacts://artifact/art_atomic_scratch",
              artifactType: "docs",
              title: "Scratch 原子产物",
              rootPath: join(tempRoot, "art-root-1"),
              workspaceRoot: scratchWorkspace,
              projectId: scratch.projectId,
              threadId: tid,
              runId: null,
              messageId: null,
              teamChannelId: null,
              teamMessageId: null,
              leaderTaskId: null,
              discussionGroupId: null,
              sourceMode: "native_tool",
              validationStatus: "pending",
              validationSummary: null,
              viewUrl: null,
              thumbnailUrl: null,
              createdAt: 1700059002000,
              updatedAt: 1700059002000,
            });
            yield* artifacts.recordArtifact({
              artifactId: "art_atomic_null",
              artifactUrl: "open-artifacts://artifact/art_atomic_null",
              artifactType: "docs",
              title: "NULL 归属产物",
              rootPath: join(tempRoot, "art-root-2"),
              workspaceRoot: scratchWorkspace,
              projectId: null,
              threadId: tid,
              runId: null,
              messageId: null,
              teamChannelId: null,
              teamMessageId: null,
              leaderTaskId: null,
              discussionGroupId: null,
              sourceMode: "native_tool",
              validationStatus: "pending",
              validationSummary: null,
              viewUrl: null,
              thumbnailUrl: null,
              createdAt: 1700059003000,
              updatedAt: 1700059003000,
            });

            mkdirSync(projDir, { recursive: true });
            const pAssign = yield* importer.previewSource({ sourceDir });
            assert.equal(pAssign.sessions[0]?.action, "assign_project");

            yield* sql.unsafe(
              "CREATE TEMP TRIGGER block_artifacts_update BEFORE UPDATE ON xtwork_artifacts BEGIN SELECT RAISE(ABORT, 'injected artifact failure'); END",
            );

            const failedRun = yield* importer.executeImport({
              sourceDir,
              expectedPreviewFingerprint: pAssign.previewFingerprint,
            });
            assert.equal(failedRun.summary.failed, 1);
            assert.equal(failedRun.summary.projectAssigned, 0);

            const threadAfterFail = yield* projectionStore.getThreadProjection(tid);
            assert.equal(threadAfterFail.thread.projectId, scratch.projectId);

            const ledgerAfterFail = yield* sql<{ readonly target_project_id: string | null }>`
              SELECT target_project_id FROM xtwork_legacy_import_threads WHERE thread_id = ${tid}
            `;
            assert.equal(ledgerAfterFail[0]?.target_project_id, scratch.projectId);

            const artifactsAfterFail = yield* sql<{
              readonly artifact_id: string;
              readonly project_id: string | null;
            }>`
              SELECT artifact_id, project_id
              FROM xtwork_artifacts
              WHERE thread_id = ${tid}
              ORDER BY artifact_id ASC
            `;
            assert.deepEqual(artifactsAfterFail, [
              { artifact_id: "art_atomic_null", project_id: null },
              { artifact_id: "art_atomic_scratch", project_id: scratch.projectId },
            ]);

            yield* sql.unsafe("DROP TRIGGER temp.block_artifacts_update");

            const pRetry = yield* importer.previewSource({ sourceDir });
            assert.equal(pRetry.sessions[0]?.action, "assign_project");
            const retryRun = yield* importer.executeImport({
              sourceDir,
              expectedPreviewFingerprint: pRetry.previewFingerprint,
            });
            assert.equal(retryRun.summary.failed, 0);
            assert.equal(retryRun.summary.projectAssigned, 1);
            const newProjectId = retryRun.items[0]!.projectId!;
            assert.notEqual(newProjectId, scratch.projectId);

            const threadAfterRetry = yield* projectionStore.getThreadProjection(tid);
            assert.equal(threadAfterRetry.thread.projectId, newProjectId);

            const ledgerAfterRetry = yield* sql<{ readonly target_project_id: string | null }>`
              SELECT target_project_id FROM xtwork_legacy_import_threads WHERE thread_id = ${tid}
            `;
            assert.equal(ledgerAfterRetry[0]?.target_project_id, newProjectId);

            const artifactsAfterRetry = yield* sql<{
              readonly artifact_id: string;
              readonly project_id: string | null;
            }>`
              SELECT artifact_id, project_id
              FROM xtwork_artifacts
              WHERE thread_id = ${tid}
              ORDER BY artifact_id ASC
            `;
            assert.deepEqual(artifactsAfterRetry, [
              { artifact_id: "art_atomic_null", project_id: newProjectId },
              { artifact_id: "art_atomic_scratch", project_id: newProjectId },
            ]);

            const listedNew = yield* artifacts.listArtifacts({ projectId: newProjectId });
            assert.deepEqual(
              listedNew.map((entry) => entry.artifactId).sort(),
              ["art_atomic_null", "art_atomic_scratch"],
            );
          }).pipe(Effect.provide(harnessWithArtifacts));
        } finally {
          rmSync(tempRoot, { recursive: true, force: true });
        }
      }),
  );

  it.effect(
    "preserves winning project workspaceRoot on disk when managed_group creation hits concurrent ProjectConflictError",
    () =>
      Effect.gen(function* () {
        const tempRoot = mkdtempSync(join(tmpdir(), "xtwork-legacy-p1-7-managed-race-"));
        try {
          const baseDir = join(tempRoot, "state");
          const sourceDir = join(tempRoot, ".xiaotong-work");
          const missingDir = join(tempRoot, "missing-managed-origin");
          mkdirSync(baseDir, { recursive: true });
          mkdirSync(join(sourceDir, "agent-sessions"), { recursive: true });
          writeJson(join(sourceDir, "agent-workspaces.json"), {
            version: 2,
            workspaces: [{ id: "ws-managed-race", name: "抢建托管分组", projectRootPath: missingDir }],
          });
          writeJson(join(sourceDir, "agent-sessions.json"), {
            version: 1,
            sessions: [
              {
                id: "s-managed-race",
                title: "并发抢建托管分组会话",
                workspaceId: "ws-managed-race",
                createdAt: 1700060000000,
              },
            ],
          });
          writeJsonl(join(sourceDir, "agent-sessions", "s-managed-race.jsonl"), [
            { type: "user", _createdAt: 1700060001000, message: { content: "测试 managed_group 并发冲突不误删目录" } },
          ]);

          let injectConcurrentManagedWinner = false;
          let winnerWorkspaceRoot: string | null = null;
          const sqliteLayer = SqlitePersistence.layerMemory;
          const baseProjectLayer = RuntimeLayer.layerProjectService;
          const wrappedProjectLayer = Layer.effect(
            ProjectService.ProjectService,
            Effect.gen(function* () {
              const inner = yield* ProjectService.ProjectService;
              return ProjectService.ProjectService.of({
                ...inner,
                create: (createInput) =>
                  Effect.gen(function* () {
                    if (injectConcurrentManagedWinner) {
                      injectConcurrentManagedWinner = false;
                      winnerWorkspaceRoot = createInput.workspaceRoot;
                      yield* inner.create({
                        commandId: CommandId.make("cmd-managed-racer"),
                        projectId: ProjectId.make("proj-racer-1"),
                        title: "并发获胜项目",
                        workspaceRoot: createInput.workspaceRoot,
                      });
                    }
                    return yield* inner.create(createInput);
                  }),
              });
            }),
          ).pipe(Layer.provide(baseProjectLayer));

          const raceHarness = importerLayer.pipe(
            Layer.provideMerge(
              Layer.mergeAll(
                RuntimeLayer.layerEventSink,
                ProjectionStore.layer,
                ThreadSearch.layer,
                wrappedProjectLayer,
                ManagedProjectFolders.layer.pipe(Layer.provide(wrappedProjectLayer)),
              ),
            ),
            Layer.provideMerge(layerEnrichment),
            Layer.provideMerge(WorkspacePaths.layer),
            Layer.provideMerge(layerGitWorkflow),
            Layer.provideMerge(layerRealGit),
            Layer.provideMerge(sqliteLayer),
            Layer.provideMerge(ServerSettings.layerTest()),
            Layer.provideMerge(ServerConfig.layerTest(baseDir, baseDir)),
            Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
          );

          yield* Effect.gen(function* () {
            const importer = yield* XtworkLegacyConversationImporter;
            const projects = yield* ProjectService.ProjectService;
            const overrides = [{ workspaceId: "ws-managed-race", mode: "managed_group" as const }];
            const preview = yield* importer.previewSource({
              sourceDir,
              projectOverrides: overrides,
            });
            assert.equal(preview.workspaces?.[0]?.effectiveMode, "managed_group");

            injectConcurrentManagedWinner = true;
            const raceErr = yield* importer
              .executeImport({
                sourceDir,
                expectedPreviewFingerprint: preview.previewFingerprint,
                projectOverrides: overrides,
              })
              .pipe(Effect.flip);
            assert.isTrue(Schema.is(LegacyImportPreviewDriftedError)(raceErr));
            assert.isNotNull(winnerWorkspaceRoot);
            assert.isTrue(existsSync(winnerWorkspaceRoot!));

            const winnerProject = yield* projects.getByWorkspaceRoot(winnerWorkspaceRoot!);
            assert.isTrue(Option.isSome(winnerProject));
            if (Option.isSome(winnerProject)) {
              assert.equal(winnerProject.value.id, ProjectId.make("proj-racer-1"));
            }
          }).pipe(Effect.provide(raceHarness));
        } finally {
          rmSync(tempRoot, { recursive: true, force: true });
        }
      }),
  );
});
