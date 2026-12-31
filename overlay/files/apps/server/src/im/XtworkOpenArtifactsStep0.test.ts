// @effect-diagnostics globalDate:off globalDateInEffect:off globalErrorInEffectFailure:off nodeBuiltinImport:off
import { writeFileSync } from "node:fs";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";

const readdirSyncObservers = vi.hoisted(() => new Set<(dirPath: string) => void>());

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const wrappedReaddirSync = ((...args: Parameters<typeof actual.readdirSync>) => {
    const firstArg = args[0];
    const dirText =
      typeof firstArg === "string"
        ? firstArg
        : firstArg instanceof URL
          ? firstArg.pathname
          : Buffer.isBuffer(firstArg)
            ? firstArg.toString("utf8")
            : String(firstArg);
    for (const observer of readdirSyncObservers) {
      observer(dirText);
    }
    return actual.readdirSync(...args);
  }) as typeof actual.readdirSync;
  return {
    ...actual,
    default: {
      ...actual,
      readdirSync: wrappedReaddirSync,
    },
    readdirSync: wrappedReaddirSync,
  };
});
import {
  CheckpointScopeId,
  EnvironmentId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  RunAttemptId,
  RunId,
  ThreadId,
  type OrchestrationV2ThreadProjection,
  type Project,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { OPEN_ARTIFACTS_BUILTIN_TYPES } from "@t3tools/shared/xtworkArtifacts";
import { McpSchema, McpServer } from "effect/ai";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../config.ts";
import * as GitWorkflow from "../git/GitWorkflowService.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as CheckpointCapture from "../orchestration-v2/CheckpointCaptureService.ts";
import * as ContextHandoffService from "../orchestration-v2/ContextHandoffService.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderSessionManager from "../orchestration-v2/ProviderSessionManager.ts";
import * as ProviderTurnStartService from "../orchestration-v2/ProviderTurnStartService.ts";
import * as RunExecutionService from "../orchestration-v2/RunExecutionService.ts";
import * as RunFinalizationService from "../orchestration-v2/RunFinalizationService.ts";
import * as RuntimePolicy from "../orchestration-v2/RuntimePolicy.ts";
import * as TurnItemPositionStore from "../orchestration-v2/TurnItemPositionStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderAuthService from "../provider/ProviderAuthService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ProviderUsageAnalytics from "../telemetry/ProviderUsageAnalytics.ts";
import { startFakeDaemon } from "../vendor/open-artifacts/testing.mjs";
import {
  enforceTeamTurnOutput,
  ensureTaskDeliverablesRegistered,
} from "../xtwork/artifactsEnforcer.ts";
import * as ArtifactsMcp from "../xtwork/artifactsMcp.ts";
import {
  makeService as makeArtifactsService,
  XtworkArtifacts,
  type ArtifactsService,
} from "../xtwork/artifactsService.ts";
import { PI_INSTANCE_ID } from "../xtwork/bundledPiSettings.ts";
import {
  layer as xtworkImLayer,
  resolveXtworkProviderPolicy,
  setActiveXtworkPolicyHook,
  verifyXtworkWorkThreadTurnStart,
  XtworkIm,
} from "./XtworkImService.ts";
import { resolveTaskDoneDeliverables } from "./XtworkLeaderTaskProjection.ts";
import {
  inspectXtworkThreadWritePolicy,
  verifyXtworkLiveWritePolicy,
} from "./XtworkThreadPolicySnapshot.ts";

const PI_DRIVER = ProviderDriverKind.make("pi");

const FAKE_HOST_DECLARATION = {
  harness: "xtwork",
  title: "小瞳 Work",
  types: {
    builtins: [...OPEN_ARTIFACTS_BUILTIN_TYPES],
    thirdParty: "scriptless" as const,
    local: false,
  },
  marketplaces: { default: [], userAdded: false },
};

const mcpClient = McpSchema.McpServerClient.of({
  clientId: 1,
  clientCapabilities: {},
  clientInfo: { name: "a14-test", version: "1.0.0" },
  protocolVersion: "2025-06-18",
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "a14-test", version: "1.0.0" },
  },
  getClient: Effect.die("unused"),
});

const LONG_STRUCTURED_OUTPUT = [
  "# 季度架构与安全复盘报告",
  "",
  "## 1. 背景与目标",
  "",
  "本次复盘完整梳理了系统运行状态、关键指标与后续改造路线。",
  "以下表格汇总了核心模块的延迟、错误率与稳定性评估结果，供评审决策参考。",
  "",
  "| 模块 | 状态 | 延迟 P95 | 备注 |",
  "| --- | --- | --- | --- |",
  "| 调度引擎 | 正常 | 12ms | 稳定 |",
  "| 权限守卫 | 强化 | 4ms | 全链路 fail-closed |",
  "| 产物服务 | 强化 | 18ms | 绑定运行约束 |",
  "",
  "## 2. 详细分析",
  "",
  ...Array.from(
    { length: 24 },
    (_, idx) =>
      `- 检查项 ${idx + 1}：已完成全链路只读权限、异步收尾、跨回合隔离与项目归属核验，确认无越权写入风险。`,
  ),
].join("\n");

const MUTATING_ARTIFACT_ACTIONS = new Set([
  "publish",
  "adopt",
  "delete",
  "move",
  "call",
  "share",
  "sync",
  "set",
  "update",
  "str_replace",
  "batch",
  "reply",
  "resolve",
  "reopen",
]);

function countMutatingDaemonCalls(
  calls: ReadonlyArray<{ readonly method: string; readonly params?: unknown }>,
): number {
  let count = 0;
  for (const call of calls) {
    if (call.method === "agent.wrote") {
      count += 1;
      continue;
    }
    if (call.method !== "tools.call") continue;
    const params = call.params as { name?: string; arguments?: { action?: string } } | undefined;
    const action =
      typeof params?.arguments?.action === "string"
        ? params.arguments.action.trim().toLowerCase()
        : "";
    if (action === "" || MUTATING_ARTIFACT_ACTIONS.has(action)) {
      count += 1;
    }
  }
  return count;
}

const makeInvocation = (input: {
  readonly threadId: string;
  readonly runId?: string;
  readonly attemptId?: string;
  readonly providerSessionId?: string;
}) =>
  ({
    environmentId: EnvironmentId.make("env-a14"),
    capabilities: new Set(),
    issuedAt: 0,
    requestNamespace: "ns-a14",
    thread: {
      threadId: ThreadId.make(input.threadId),
      providerInstanceId: ProviderInstanceId.make(PI_INSTANCE_ID),
      ...(input.providerSessionId !== undefined
        ? { providerSessionId: input.providerSessionId }
        : {}),
      ...(input.runId !== undefined ? { runId: RunId.make(input.runId) } : {}),
      ...(input.attemptId !== undefined ? { attemptId: input.attemptId } : {}),
    },
    client: undefined,
  }) as unknown as McpInvocationContext.McpInvocationScope;

interface ThreadRuntimeState {
  projectId: string;
  cwd: string;
  title: string;
  activeRunId: string | null;
  runs: Array<{
    readonly runId: string;
    readonly attemptId: string;
    readonly instanceId: string;
    readonly text: string;
    status: "starting" | "running" | "completed";
  }>;
}

it.layer(NodeServices.layer)("Proactive Step 0 (P0-6 & A14)", (it) => {
  it.effect(
    "fails closed for xtwork-work- and xtwork-task- prefixes even when no policy hook is registered",
    () =>
      Effect.gen(function* () {
        setActiveXtworkPolicyHook(undefined);
        const workSnap = inspectXtworkThreadWritePolicy("xtwork-work-no-hook-01");
        expect(workSnap.readOnly).toBe(true);
        expect(workSnap.failClosed).toBe(true);

        const taskSnap = inspectXtworkThreadWritePolicy("xtwork-task-no-hook-01");
        expect(taskSnap.readOnly).toBe(true);
        expect(taskSnap.failClosed).toBe(true);

        const workPolicy = resolveXtworkProviderPolicy("xtwork-work-no-hook-01");
        expect(workPolicy.failClosed).toBe(true);

        const workStartCheck = yield* verifyXtworkWorkThreadTurnStart({
          threadId: "xtwork-work-no-hook-01",
          projectId: "proj-alpha",
          providerInstanceId: PI_INSTANCE_ID,
          providerDriver: "pi",
        });
        expect(workStartCheck.allowed).toBe(false);
        expect(workStartCheck.workspaceMode).toBe("read");
      }),
  );

  it.effect(
    "A14: enforces real ProviderTurnStartService -> MCP -> RunFinalizationService fail-closed invariants and all 6 counterexamples",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const sql = yield* SqlClient.SqlClient;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "xtwork-step0-a14-" });
        const home = `${dir}/oa-home`;
        const wsReadOnly = `${dir}/ws-ro`;
        const wsProtected = `${dir}/ws-im`;
        const wsWrite = `${dir}/ws-rw`;
        const wsBeta = `${dir}/ws-beta`;
        const wsPrimary = `${dir}/ws-primary`;
        const wsTeamUnmounted = `${dir}/ws-team-unmounted`;
        const wsRaceA = `${dir}/ws-race-a`;
        const wsRaceB = `${dir}/ws-race-b`;
        const wsScratch = `${dir}/ws-scratch`;
        yield* fs.makeDirectory(wsReadOnly, { recursive: true });
        yield* fs.makeDirectory(wsProtected, { recursive: true });
        yield* fs.makeDirectory(wsWrite, { recursive: true });
        yield* fs.makeDirectory(wsBeta, { recursive: true });
        yield* fs.makeDirectory(wsPrimary, { recursive: true });
        yield* fs.makeDirectory(wsTeamUnmounted, { recursive: true });
        yield* fs.makeDirectory(wsRaceA, { recursive: true });
        yield* fs.makeDirectory(wsRaceB, { recursive: true });
        yield* fs.makeDirectory(wsScratch, { recursive: true });
        writeFileSync(`${wsReadOnly}/stray-report.html`, "<html><body>stray</body></html>");
        writeFileSync(`${wsProtected}/stray-im.html`, "<html><body>im stray</body></html>");
        writeFileSync(`${wsWrite}/stray-write.html`, "<html><body>write stray</body></html>");
        writeFileSync(`${wsTeamUnmounted}/stray-team.html`, "<html><body>team stray</body></html>");
        writeFileSync(`${wsRaceB}/stray-race-b.html`, "<html><body>race b stray</body></html>");

        let failTaskSql = false;
        let failScratchLookup = false;
        const scratchProjectIds = new Set<string>(["proj-scratch-1"]);

        const guardedSql = new Proxy(sql, {
          apply(target, thisArg, argArray) {
            const strings = argArray[0];
            const text = Array.isArray(strings) ? strings.join(" ") : "";
            if (failTaskSql && text.includes("FROM xtwork_leader_tasks")) {
              return Effect.fail(new Error("simulated leader tasks read error"));
            }
            return Reflect.apply(
              target as unknown as (...args: unknown[]) => unknown,
              thisArg,
              argArray,
            );
          },
        }) as SqlClient.SqlClient;

        let publishedCounter = 0;
        const fake = yield* Effect.acquireRelease(
          Effect.promise(() =>
            startFakeDaemon({
              home,
              host: FAKE_HOST_DECLARATION,
              onToolCall: (name, args) => {
                if (name === "Artifact" && args.action === "publish") {
                  publishedCounter += 1;
                  const id = `art_a14_${publishedCounter}`;
                  const root =
                    typeof args.folder === "string" && args.folder.trim() !== ""
                      ? args.folder.trim()
                      : `${wsPrimary}/art-${id}`;
                  return {
                    content: [{ type: "text", text: "published" }],
                    root,
                    structuredContent: {
                      id,
                      url: `open-artifacts://artifact/${id}`,
                      root,
                    },
                  };
                }
                if (name === "Artifact" && args.action === "adopt") {
                  publishedCounter += 1;
                  const id = `art_adopt_${publishedCounter}`;
                  return {
                    content: [{ type: "text", text: "adopted" }],
                    structuredContent: {
                      id,
                      url: `open-artifacts://artifact/${id}`,
                    },
                  };
                }
                return { content: [{ type: "text", text: "ok" }] };
              },
            }),
          ),
          (daemon) => Effect.promise(() => daemon.close()),
        );

        const threadState = new Map<string, ThreadRuntimeState>();

        const rawOpenArtifacts = yield* Effect.acquireRelease(
          makeArtifactsService({
            stateDir: dir,
            homeDir: home,
            serverOrigin: "http://127.0.0.1:3999",
            sql,
            verifyLiveWriteAuthorization: ({ threadId, runId, projectId, workspace }) => {
              const state = threadState.get(threadId);
              if (state === undefined) {
                return { allowed: true };
              }
              if (projectId !== undefined && projectId !== null && state.projectId !== projectId) {
                return { allowed: false, reason: "project_mismatch" };
              }
              if (
                runId !== undefined &&
                runId !== null &&
                state.activeRunId !== null &&
                state.activeRunId !== runId
              ) {
                return { allowed: false, reason: "run_superseded" };
              }
              if (
                workspace !== undefined &&
                workspace !== null &&
                workspace !== "" &&
                state.cwd !== workspace
              ) {
                return { allowed: false, reason: "workspace_mismatch" };
              }
              return { allowed: true };
            },
          }),
          (service) => service.dispose(),
        );

        const finalizationBarriers = new Map<string, Deferred.Deferred<void>>();
        let listArtifactsHook:
          | ((
              filter?: Parameters<ArtifactsService["listArtifacts"]>[0],
            ) => Effect.Effect<void> | undefined)
          | undefined;
        const openArtifacts: ArtifactsService = {
          ...rawOpenArtifacts,
          listArtifacts: (filter) =>
            Effect.gen(function* () {
              const rows = yield* rawOpenArtifacts.listArtifacts(filter);
              const pause = listArtifactsHook?.(filter);
              if (pause !== undefined) {
                yield* pause;
              }
              return rows;
            }),
          markSessionIdle: (input) =>
            rawOpenArtifacts.markSessionIdle(input).pipe(
              Effect.ensuring(
                Effect.gen(function* () {
                  const key = `${input.threadId}\0${input.runId ?? ""}`;
                  const barrier = finalizationBarriers.get(key);
                  if (barrier !== undefined) {
                    finalizationBarriers.delete(key);
                    yield* Deferred.succeed(barrier, undefined);
                  }
                }),
              ),
            ),
        };

        const buildProjection = (threadId: string, runId?: string): OrchestrationV2ThreadProjection | null => {
          const state = threadState.get(threadId);
          if (state === undefined) return null;
          const now = DateTime.makeUnsafe(Date.now());
          const targetRun =
            (runId !== undefined
              ? state.runs.find((entry) => entry.runId === runId)
              : undefined) ?? state.runs.at(-1);
          const providerThreadId = ProviderThreadId.make(`pt-${threadId}`);
          const providerSessionId = ProviderSessionId.make(`ps-${threadId}`);
          const checkpointScopeId = CheckpointScopeId.make("scope-1");
          const providerThread = {
            id: providerThreadId,
            driver: PI_DRIVER,
            providerInstanceId: ProviderInstanceId.make(targetRun?.instanceId ?? PI_INSTANCE_ID),
            providerSessionId,
            appThreadId: ThreadId.make(threadId),
            ownerNodeId: null,
            nativeThreadRef: null,
            status: "not_loaded" as const,
            firstRunOrdinal: null,
            lastRunOrdinal: null,
            handoffIds: [],
            forkedFrom: null,
            contextUsage: null,
            createdAt: now,
            updatedAt: now,
          };
          const runs = state.runs.map((entry, idx) => ({
            id: RunId.make(entry.runId),
            threadId: ThreadId.make(threadId),
            rootNodeId: NodeId.make(`node-${entry.runId}`),
            activeAttemptId: RunAttemptId.make(entry.attemptId),
            providerThreadId,
            ordinal: idx + 1,
            providerInstanceId: ProviderInstanceId.make(entry.instanceId),
            modelSelection: {
              instanceId: ProviderInstanceId.make(entry.instanceId),
              model: "xtwork/standard",
            },
            runtimeMode: "full-access" as const,
            interactionMode: "default" as const,
            status: entry.status,
            userMessageId: MessageId.make(`user-msg-${entry.runId}`),
            requestedAt: now,
            startedAt: now,
            completedAt: entry.status === "completed" ? now : null,
          }));
          const nodes = state.runs.map((entry) => ({
            id: NodeId.make(`node-${entry.runId}`),
            runId: RunId.make(entry.runId),
            checkpointScopeId,
            status: entry.status,
          }));
          const attempts = state.runs.map((entry) => ({
            id: RunAttemptId.make(entry.attemptId),
            runId: RunId.make(entry.runId),
            providerThreadId,
            status: entry.status,
            attemptOrdinal: 1,
          }));
          const messages = state.runs.flatMap((entry) => [
            {
              id: MessageId.make(`user-msg-${entry.runId}`),
              runId: RunId.make(entry.runId),
              role: "user",
              text: "请完成任务并输出结果",
              attachments: [],
              createdBy: "user",
              creationSource: "web",
              streaming: false,
              createdAt: now,
            },
            {
              id: MessageId.make(`msg-${entry.runId}`),
              runId: RunId.make(entry.runId),
              role: "assistant",
              text: entry.text,
              streaming: false,
              createdAt: now,
            },
          ]);
          return {
            thread: {
              id: ThreadId.make(threadId),
              projectId: ProjectId.make(state.projectId),
              title: state.title,
              modelSelection: {
                instanceId: ProviderInstanceId.make(targetRun?.instanceId ?? PI_INSTANCE_ID),
                model: "xtwork/standard",
              },
              runtimeMode: "full-access" as const,
              interactionMode: "default" as const,
              worktreePath: state.cwd,
              branch: null,
              archivedAt: null,
              deletedAt: null,
              activeRunId: state.activeRunId !== null ? RunId.make(state.activeRunId) : null,
              activeProviderThreadId: providerThreadId,
              lineage: { parentThreadId: null, relationshipToParent: null, sideChat: false },
            },
            runs,
            nodes,
            attempts,
            providerThreads: [providerThread],
            providerSessions: [],
            providerTurns: [],
            messages,
            checkpointScopes: [{ id: checkpointScopeId, cwd: state.cwd }],
            contextHandoffs: [],
            contextTransfers: [],
            turnItems: [],
            subagents: [],
            hasConversation: false,
          } as unknown as OrchestrationV2ThreadProjection;
        };

        const fakeProjectionLayer = Layer.succeed(ProjectionStore.ProjectionStoreV2, {
          getCheckpointContext: (threadId: ThreadId) => {
            const state = threadState.get(String(threadId));
            return Effect.succeed({
              checkpointScopes:
                state !== undefined
                  ? [{ id: CheckpointScopeId.make("scope-1"), cwd: state.cwd }]
                  : [],
            });
          },
          getThreadShell: (threadId: ThreadId) => {
            const state = threadState.get(String(threadId));
            if (state === undefined) return Effect.succeed(null);
            return Effect.succeed({
              id: threadId,
              projectId: ProjectId.make(state.projectId),
              title: state.title,
              archivedAt: null,
              deletedAt: null,
              branch: null,
              worktreePath: state.cwd,
              activeRunId: state.activeRunId !== null ? RunId.make(state.activeRunId) : null,
            });
          },
          getTurnStartContext: (threadId: ThreadId, runId?: RunId) => {
            const proj = buildProjection(String(threadId), runId !== undefined ? String(runId) : undefined);
            return Effect.succeed(proj as never);
          },
          getRuntimeRecoveryProjection: (threadId: ThreadId) =>
            Effect.succeed(buildProjection(String(threadId)) as never),
          getTurnStartHistory: () => Effect.succeed([]),
          getRun: (threadId: ThreadId, runId: RunId) => {
            const proj = buildProjection(String(threadId), String(runId));
            const found = proj?.runs.find((entry) => entry.id === runId) ?? null;
            return Effect.succeed(found as never);
          },
          getThreadRecords: (
            threadId: ThreadId,
            fields: ReadonlyArray<string>,
            opts?: { readonly messageRunIds?: ReadonlyArray<RunId>; readonly messageRoles?: ReadonlyArray<string> },
          ) => {
            const proj = buildProjection(String(threadId));
            const result: Record<string, unknown> = {
              ...(proj !== null ? { thread: proj.thread } : {}),
            };
            if (fields.includes("messages")) {
              const allMessages = (proj?.messages ?? []) as ReadonlyArray<{
                readonly runId?: RunId;
                readonly role?: string;
              }>;
              result.messages = allMessages.filter((msg) => {
                if (opts?.messageRunIds && msg.runId && !opts.messageRunIds.includes(msg.runId)) {
                  return false;
                }
                if (opts?.messageRoles && msg.role && !opts.messageRoles.includes(msg.role)) {
                  return false;
                }
                return true;
              });
            }
            if (fields.includes("runs")) {
              result.runs = proj?.runs ?? [];
            }
            if (fields.includes("attempts")) {
              result.attempts = proj?.attempts ?? [];
            }
            if (fields.includes("nodes")) {
              result.nodes = proj?.nodes ?? [];
            }
            if (fields.includes("providerThreads")) {
              result.providerThreads = proj?.providerThreads ?? [];
            }
            if (fields.includes("turnItems")) {
              result.turnItems = proj?.turnItems ?? [];
            }
            return Effect.succeed(result);
          },
        } as unknown as ProjectionStore.ProjectionStoreV2["Service"]);

        const fakeManagedProjectsLayer = Layer.succeed(ManagedProjectFolders.ManagedProjectFolders, {
          namedProjectsRoot: `${dir}/projects`,
          scratchRoot: Effect.succeedSome(wsScratch),
          allScratchRoots: Effect.succeed([wsScratch, wsWrite]),
          isScratchProject: (projectId: ProjectId) =>
            failScratchLookup
              ? Effect.fail(new Error("scratch lookup failed"))
              : Effect.succeed(scratchProjectIds.has(String(projectId))),
        } as unknown as ManagedProjectFolders.ManagedProjectFolders["Service"]);

        const imEnv = yield* Layer.build(
          xtworkImLayer.pipe(
            Layer.provide(
              Layer.mergeAll(
                Layer.succeed(SqlClient.SqlClient, guardedSql),
                fakeManagedProjectsLayer,
                Layer.succeed(ServerSettings.ServerSettingsService, {
                  getSettings: Effect.succeed({}),
                } as never),
                Layer.succeed(Orchestrator.OrchestratorV2, {
                  getThreadShell: () => Effect.succeed(null),
                  getThreadRecords: () =>
                    Effect.succeed({ runs: [], attempts: [], providerTurns: [], messages: [] }),
                  dispatch: () => Effect.succeed({ storedEvents: [] }),
                } as never),
                NodeServices.layer,
              ),
            ),
          ),
        );
        const imService = Context.get(imEnv, XtworkIm);
        const leaders = imService.leaders!;
        const taskQueue = imService.taskQueue!;

        const chief = yield* leaders.ensureDefaultLeader();
        const chiefThreadId = chief.pinnedThreadId ?? "xtwork-leader-default";
        if (chief.pinnedThreadId === null) {
          yield* leaders.updateLeader(chief.id, { pinnedThreadId: chiefThreadId });
        }
        const specialist = yield* leaders.createLeader({
          name: "专项工程师",
          role: "负责专项调研与代码修改",
          awarenessScope: { kind: "all_local", projectIds: [] },
        });
        const secondOrigin = yield* leaders.createLeader({
          name: "来源主管",
          role: "发起任务",
          awarenessScope: { kind: "all_local", projectIds: [] },
        });
        const secondOriginThreadId = secondOrigin.pinnedThreadId ?? `xtwork-leader-${secondOrigin.id}`;
        if (secondOrigin.pinnedThreadId === null) {
          yield* leaders.updateLeader(secondOrigin.id, { pinnedThreadId: secondOriginThreadId });
        }

        const nowMs = yield* Clock.currentTimeMillis;
        const insertTask = (params: {
          readonly id: string;
          readonly leaderId: string;
          readonly originLeaderId: string | null;
          readonly originThreadId: string;
          readonly threadId: string;
          readonly projectId: string | null;
          readonly workspaceMode: "read" | "write";
        }) =>
          Effect.gen(function* () {
            yield* sql`
              INSERT INTO xtwork_leader_tasks (
                id, leader_id, title, description, project_id, status, tags_json,
                thread_id, run_id, origin_leader_id, origin_thread_id, origin_run_id,
                origin_request_message_id, dispatch_group_id, dispatch_hash,
                workspace_mode, created_at, updated_at
              ) VALUES (
                ${params.id}, ${params.leaderId}, ${params.id}, ${"desc"}, ${params.projectId},
                ${"in_progress"}, ${"[]"}, ${params.threadId}, ${`run-${params.id}`},
                ${params.originLeaderId}, ${params.originThreadId}, ${"origin-run-1"},
                ${"origin-msg-1"}, ${`grp-${params.id}`}, ${`hash-${params.id}`},
                ${params.workspaceMode}, ${nowMs}, ${nowMs}
              )
            `;
            taskQueue.registerTaskBindings([
              {
                id: params.id,
                leaderId: params.leaderId,
                threadId: params.threadId,
                originLeaderId: params.originLeaderId,
                originThreadId: params.originThreadId,
                workspaceMode: params.workspaceMode,
              },
            ]);
          });

        const roWorkThreadId = "xtwork-work-ro-01";
        const roScratchThreadId = "xtwork-work-ro-scratch-01";
        const rwOriginThreadId = "xtwork-work-rw-origin-01";
        const rwMoveThreadId = "xtwork-work-rw-move-01";
        const rwSqlFailThreadId = "xtwork-work-rw-sqlfail-01";
        const rwCrossThreadId = "xtwork-work-rw-cross-01";
        const rwRaceAThreadId = "xtwork-work-rw-race-a-01";
        const rwRaceBThreadId = "xtwork-work-rw-race-b-01";
        const rwScratchThreadId = "xtwork-work-rw-scratch-01";
        const rwNoProjectDeniedThreadId = "xtwork-work-rw-noproj-denied-01";
        const rwAlphaBoundThreadId = "xtwork-work-rw-alpha-bound-01";

        yield* insertTask({
          id: "task-ro-1",
          leaderId: specialist.id,
          originLeaderId: chief.id,
          originThreadId: chiefThreadId,
          threadId: roWorkThreadId,
          projectId: "proj-alpha",
          workspaceMode: "read",
        });
        yield* insertTask({
          id: "task-ro-scratch",
          leaderId: specialist.id,
          originLeaderId: chief.id,
          originThreadId: chiefThreadId,
          threadId: roScratchThreadId,
          projectId: null,
          workspaceMode: "read",
        });
        yield* insertTask({
          id: "task-rw-origin",
          leaderId: specialist.id,
          originLeaderId: secondOrigin.id,
          originThreadId: secondOriginThreadId,
          threadId: rwOriginThreadId,
          projectId: "proj-alpha",
          workspaceMode: "write",
        });
        yield* insertTask({
          id: "task-rw-move",
          leaderId: specialist.id,
          originLeaderId: chief.id,
          originThreadId: chiefThreadId,
          threadId: rwMoveThreadId,
          projectId: "proj-alpha",
          workspaceMode: "write",
        });
        yield* insertTask({
          id: "task-rw-sqlfail",
          leaderId: specialist.id,
          originLeaderId: chief.id,
          originThreadId: chiefThreadId,
          threadId: rwSqlFailThreadId,
          projectId: "proj-alpha",
          workspaceMode: "write",
        });
        yield* insertTask({
          id: "task-rw-cross",
          leaderId: specialist.id,
          originLeaderId: chief.id,
          originThreadId: chiefThreadId,
          threadId: rwCrossThreadId,
          projectId: "proj-alpha",
          workspaceMode: "write",
        });
        yield* insertTask({
          id: "task-rw-race-a",
          leaderId: specialist.id,
          originLeaderId: chief.id,
          originThreadId: chiefThreadId,
          threadId: rwRaceAThreadId,
          projectId: "proj-alpha",
          workspaceMode: "write",
        });
        yield* insertTask({
          id: "task-rw-race-b",
          leaderId: specialist.id,
          originLeaderId: chief.id,
          originThreadId: chiefThreadId,
          threadId: rwRaceBThreadId,
          projectId: "proj-alpha",
          workspaceMode: "write",
        });
        yield* insertTask({
          id: "task-rw-scratch",
          leaderId: specialist.id,
          originLeaderId: chief.id,
          originThreadId: chiefThreadId,
          threadId: rwScratchThreadId,
          projectId: null,
          workspaceMode: "write",
        });
        yield* insertTask({
          id: "task-rw-noproj-denied",
          leaderId: specialist.id,
          originLeaderId: chief.id,
          originThreadId: chiefThreadId,
          threadId: rwNoProjectDeniedThreadId,
          projectId: null,
          workspaceMode: "write",
        });
        yield* insertTask({
          id: "task-rw-alpha-bound",
          leaderId: specialist.id,
          originLeaderId: chief.id,
          originThreadId: chiefThreadId,
          threadId: rwAlphaBoundThreadId,
          projectId: "proj-alpha",
          workspaceMode: "write",
        });

        const sentPrompts = yield* Ref.make<Array<{ readonly threadId: string; readonly runId: string; readonly text: string }>>([]);

        const turnStartEnv = yield* Layer.build(
          ProviderTurnStartService.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                NodeServices.layer,
                NodeCrypto.layer,
                IdAllocator.layer,
                Layer.mock(ServerConfig.ServerConfig)({
                  baseDir: dir,
                  worktreesDir: `${dir}/wt`,
                } as never),
                ServerSettings.layerTest({}),
                Layer.mock(EventSink.EventSinkV2)({
                  writeIfRunCurrent: (input) =>
                    Effect.sync(() => {
                      const state = threadState.get(String(input.threadId));
                      const target = state?.runs.find((entry) => entry.runId === String(input.runId));
                      if (target !== undefined) target.status = "running";
                      return { committed: true, sequence: 1, storedEvents: [] } as never;
                    }),
                  write: () => Effect.succeed({ sequence: 2, storedEvents: [] } as never),
                }),
                Layer.mock(ProviderUsageAnalytics.ProviderTurnAnalytics)({
                  runSettled: () => Effect.void,
                }),
                Layer.mock(ContextHandoffService.ContextHandoffServiceV2)({}),
                Layer.mock(GitWorkflow.GitWorkflowService)({}),
                Layer.mock(ProjectService.ProjectService)({
                  getById: (projectId: ProjectId) =>
                    Effect.succeedSome({
                      id: projectId,
                      title: String(projectId),
                      workspaceRoot:
                        String(projectId) === "proj-beta"
                          ? wsBeta
                          : String(projectId) === "proj-scratch-1"
                            ? wsScratch
                            : wsWrite,
                    } as unknown as Project),
                }),
                fakeManagedProjectsLayer,
                Layer.mock(ProviderAuthService.ProviderAuthService)({}),
                fakeProjectionLayer,
                Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
                  open: (openInput) =>
                    Effect.succeed({
                      driver: PI_DRIVER,
                      providerSession: {
                        id: ProviderSessionId.make(`ps-${String(openInput.threadId)}`),
                        capabilities: {
                          turns: { supportsNativeGoals: false },
                          threads: { canForkWhileSourceRunning: false },
                          checkpointing: { providerCanRollbackConversation: false },
                        },
                      },
                      ensureThread: () => {
                        const proj = buildProjection(String(openInput.threadId));
                        return Effect.succeed(proj!.providerThreads[0]!);
                      },
                      startTurn: (turnInput: {
                        readonly appThread: { readonly id: ThreadId };
                        readonly message: { readonly text: string };
                      }) => {
                        const state = threadState.get(String(turnInput.appThread.id));
                        return Ref.update(sentPrompts, (list) => [
                          ...list,
                          {
                            threadId: String(turnInput.appThread.id),
                            runId: state?.activeRunId ?? "",
                            text: turnInput.message.text,
                          },
                        ]);
                      },
                    } as never),
                  isLive: () => Effect.succeed(false),
                  get: () => Effect.succeedNone,
                }),
                Layer.mock(RunExecutionService.RunExecutionServiceV2)({
                  forkBaseline: () => Effect.succeed(undefined as never),
                  startRootRun: (input) =>
                    input.session
                      .startTurn({
                        appThread: input.appThread,
                        providerThread: input.providerThread,
                        message: input.message,
                        modelSelection: input.modelSelection,
                        runtimePolicy: input.runtimePolicy,
                        attemptId: input.attemptId,
                      } as never)
                      .pipe(Effect.orDie),
                }),
                Layer.mock(RuntimePolicy.RuntimePolicyV2)({
                  resolve: (resolveInput) => {
                    const state = threadState.get(String(resolveInput.thread.id));
                    return Effect.succeed({
                      cwd: state?.cwd ?? wsWrite,
                      runtimeMode: "full-access",
                      interactionMode: "default",
                    } as never);
                  },
                }),
                Layer.mock(TurnItemPositionStore.TurnItemPositionStoreV2)({
                  allocate: () => Effect.succeed(1),
                }),
                Layer.succeed(XtworkArtifacts, openArtifacts),
              ),
            ),
          ),
        );
        const turnStart = Context.get(turnStartEnv, ProviderTurnStartService.ProviderTurnStartServiceV2);

        const startTurnThroughProduction = Effect.fnUntraced(function* (input: {
          readonly threadId: string;
          readonly projectId: string;
          readonly runId: string;
          readonly attemptId: string;
          readonly cwd: string;
          readonly title: string;
          readonly instanceId?: string;
          readonly assistantText?: string;
        }) {
          const existing = threadState.get(input.threadId);
          const nextRun = {
            runId: input.runId,
            attemptId: input.attemptId,
            instanceId: input.instanceId ?? PI_INSTANCE_ID,
            text: input.assistantText ?? LONG_STRUCTURED_OUTPUT,
            status: "starting" as const,
          };
          if (existing === undefined) {
            threadState.set(input.threadId, {
              projectId: input.projectId,
              cwd: input.cwd,
              title: input.title,
              activeRunId: input.runId,
              runs: [nextRun],
            });
          } else {
            existing.projectId = input.projectId;
            existing.cwd = input.cwd;
            existing.title = input.title;
            existing.activeRunId = input.runId;
            existing.runs.push(nextRun);
          }
          const beforeCount = (yield* Ref.get(sentPrompts)).length;
          yield* turnStart.start({
            threadId: ThreadId.make(input.threadId),
            runId: RunId.make(input.runId),
          });
          const prompts = yield* Ref.get(sentPrompts);
          const started = prompts.length > beforeCount;
          const prompt = started ? prompts.at(-1)?.text ?? "" : "";
          return { started, prompt };
        });

        const mcpEnv = yield* Layer.build(
          Layer.mergeAll(ArtifactsMcp.layer, ArtifactsMcp.visibilityLayer).pipe(
            Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
            Layer.provide(Layer.succeed(XtworkArtifacts, openArtifacts)),
          ),
        );
        const mcpServer = Context.get(mcpEnv, McpServer.McpServer);

        const finalizationEnv = yield* Layer.build(
          RunFinalizationService.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                Layer.succeed(CheckpointCapture.CheckpointCaptureServiceV2, {
                  execute: () => Effect.void,
                } as unknown as CheckpointCapture.CheckpointCaptureServiceV2["Service"]),
                fakeProjectionLayer,
                Layer.succeed(XtworkArtifacts, openArtifacts),
              ),
            ),
          ),
        );
        const finalizer = Context.get(finalizationEnv, RunFinalizationService.RunFinalizationService);

        const finalizeAndAwait = Effect.fnUntraced(function* (threadId: string, runId: string) {
          const barrier = yield* Deferred.make<void>();
          finalizationBarriers.set(`${threadId}\0${runId}`, barrier);
          yield* finalizer.finalize({
            threadId: ThreadId.make(threadId),
            runId: RunId.make(runId),
            scopeId: CheckpointScopeId.make("scope-1"),
          });
          yield* Deferred.await(barrier);
        });

        failTaskSql = true;
        const sqlFailCheck = yield* verifyXtworkWorkThreadTurnStart({
          threadId: roWorkThreadId,
          projectId: "proj-alpha",
          providerInstanceId: PI_INSTANCE_ID,
          providerDriver: "pi",
        });
        failTaskSql = false;
        expect(sqlFailCheck.allowed).toBe(false);

        const projectMismatchCheck = yield* verifyXtworkWorkThreadTurnStart({
          threadId: roWorkThreadId,
          projectId: "proj-beta",
          providerInstanceId: PI_INSTANCE_ID,
          providerDriver: "pi",
        });
        expect(projectMismatchCheck.allowed).toBe(false);

        const scratchMismatchCheck = yield* verifyXtworkWorkThreadTurnStart({
          threadId: roScratchThreadId,
          projectId: "proj-alpha",
          providerInstanceId: PI_INSTANCE_ID,
          providerDriver: "pi",
        });
        expect(scratchMismatchCheck.allowed).toBe(false);

        failScratchLookup = true;
        const scratchErrorCheck = yield* verifyXtworkWorkThreadTurnStart({
          threadId: roScratchThreadId,
          projectId: "proj-scratch-1",
          providerInstanceId: PI_INSTANCE_ID,
          providerDriver: "pi",
        });
        failScratchLookup = false;
        expect(scratchErrorCheck.allowed).toBe(false);

        const scratchValidCheck = yield* verifyXtworkWorkThreadTurnStart({
          threadId: roScratchThreadId,
          projectId: "proj-scratch-1",
          providerInstanceId: PI_INSTANCE_ID,
          providerDriver: "pi",
        });
        expect(scratchValidCheck.allowed).toBe(true);
        expect(scratchValidCheck.workspaceMode).toBe("read");

        const missingWorkThreadId = "xtwork-work-missing-row-01";
        expect(inspectXtworkThreadWritePolicy(missingWorkThreadId).readOnly).toBe(true);
        expect(inspectXtworkThreadWritePolicy(missingWorkThreadId).failClosed).toBe(true);
        const missingWorkCheck = yield* verifyXtworkWorkThreadTurnStart({
          threadId: missingWorkThreadId,
          projectId: "proj-alpha",
          providerInstanceId: PI_INSTANCE_ID,
          providerDriver: "pi",
        });
        expect(missingWorkCheck.allowed).toBe(false);
        const missingWorkStart = yield* startTurnThroughProduction({
          threadId: missingWorkThreadId,
          projectId: "proj-alpha",
          runId: "run-missing-work-1",
          attemptId: "att-missing-work-1",
          cwd: wsWrite,
          title: "缺行工作线程",
        });
        expect(missingWorkStart.started).toBe(false);
        yield* openArtifacts.attachSession({
          threadId: missingWorkThreadId,
          workspace: wsWrite,
          projectId: "proj-alpha",
          runId: "run-missing-work-1",
        });
        const attachedMissingWork = [...fake.sessions.values()].find(
          (entry) => entry.session === missingWorkThreadId,
        );
        expect(attachedMissingWork?.may).toEqual({ create: false, modify: false, remove: false });
        const missingWorkPublish = yield* mcpServer
          .callTool({
            name: "Artifact",
            arguments: { action: "publish", type_url: "open-artifacts://type/docs", title: "缺行越权" },
          })
          .pipe(
            Effect.provideService(McpSchema.McpServerClient, mcpClient),
            Effect.provideService(
              McpInvocationContext.McpInvocationContext,
              makeInvocation({
                threadId: missingWorkThreadId,
                runId: "run-missing-work-1",
                providerSessionId: "ps-missing-work",
              }),
            ),
          );
        expect(missingWorkPublish.isError).toBe(true);
        yield* finalizeAndAwait(missingWorkThreadId, "run-missing-work-1");
        expect(countMutatingDaemonCalls(fake.calls)).toBe(0);

        const missingTaskCheck = yield* verifyXtworkWorkThreadTurnStart({
          threadId: "xtwork-task-missing-row",
          projectId: "proj-alpha",
          providerInstanceId: PI_INSTANCE_ID,
          providerDriver: "pi",
        });
        expect(missingTaskCheck.allowed).toBe(false);

        const roStart = yield* startTurnThroughProduction({
          threadId: roWorkThreadId,
          projectId: "proj-alpha",
          runId: "run-ro-1",
          attemptId: "att-ro-1",
          cwd: wsReadOnly,
          title: "只读审计任务",
        });
        expect(roStart.started).toBe(true);
        expect(roStart.prompt).not.toContain("<open_artifacts_policy>");
        const attachedRo = [...fake.sessions.values()].find(
          (entry) => entry.session === roWorkThreadId,
        );
        expect(attachedRo?.may).toEqual({ create: false, modify: false, remove: false });

        const roInvocation = makeInvocation({
          threadId: roWorkThreadId,
          runId: "run-ro-1",
          attemptId: "att-ro-1",
          providerSessionId: "ps-ro-1",
        });
        const mcpPublishRo = yield* mcpServer
          .callTool({
            name: "Artifact",
            arguments: { action: "publish", type_url: "open-artifacts://type/docs", title: "越权作品" },
          })
          .pipe(
            Effect.provideService(McpSchema.McpServerClient, mcpClient),
            Effect.provideService(McpInvocationContext.McpInvocationContext, roInvocation),
          );
        expect(mcpPublishRo.isError).toBe(true);

        const mcpPolicyRo = yield* mcpServer
          .callTool({
            name: "artifact__native_policy",
            arguments: { tool_name: "write", file_path: `${wsReadOnly}/src/app.ts` },
          })
          .pipe(
            Effect.provideService(McpSchema.McpServerClient, mcpClient),
            Effect.provideService(McpInvocationContext.McpInvocationContext, roInvocation),
          );
        expect((mcpPolicyRo.structuredContent as { allowed: boolean }).allowed).toBe(false);

        const mcpReportRo = yield* mcpServer
          .callTool({
            name: "artifact__report_writes",
            arguments: { paths: [`${wsReadOnly}/stray-report.html`] },
          })
          .pipe(
            Effect.provideService(McpSchema.McpServerClient, mcpClient),
            Effect.provideService(McpInvocationContext.McpInvocationContext, roInvocation),
          );
        expect(mcpReportRo.isError).toBe(true);

        const mcpReadRo = yield* mcpServer
          .callTool({ name: "Artifact", arguments: { action: "list" } })
          .pipe(
            Effect.provideService(McpSchema.McpServerClient, mcpClient),
            Effect.provideService(McpInvocationContext.McpInvocationContext, roInvocation),
          );
        expect(mcpReadRo.isError).toBe(false);

        yield* finalizeAndAwait(roWorkThreadId, "run-ro-1");
        expect(countMutatingDaemonCalls(fake.calls)).toBe(0);
        expect(yield* openArtifacts.listArtifacts()).toHaveLength(0);

        const imThreadId = "xtwork-im-protected-1";
        const imStart = yield* startTurnThroughProduction({
          threadId: imThreadId,
          projectId: "proj-alpha",
          runId: "run-im-1",
          attemptId: "att-im-1",
          cwd: wsProtected,
          title: "受保护会话",
        });
        expect(imStart.started).toBe(true);
        expect(imStart.prompt).not.toContain("<open_artifacts_policy>");
        const attachedIm = [...fake.sessions.values()].find(
          (entry) => entry.session === imThreadId,
        );
        expect(attachedIm?.may).toEqual({ create: false, modify: false, remove: false });
        yield* finalizeAndAwait(imThreadId, "run-im-1");
        expect(countMutatingDaemonCalls(fake.calls)).toBe(0);

        const rwSqlFailStart = yield* startTurnThroughProduction({
          threadId: rwSqlFailThreadId,
          projectId: "proj-alpha",
          runId: "run-rw-sqlfail-1",
          attemptId: "att-rw-sqlfail-1",
          cwd: wsWrite,
          title: "权限 SQL 故障复测任务",
        });
        expect(rwSqlFailStart.started).toBe(true);
        expect(rwSqlFailStart.prompt).toContain("<open_artifacts_policy>");

        failTaskSql = true;
        const sqlFailInvocation = makeInvocation({
          threadId: rwSqlFailThreadId,
          runId: "run-rw-sqlfail-1",
          attemptId: "att-rw-sqlfail-1",
          providerSessionId: "ps-sqlfail",
        });
        const mcpPublishSqlFail = yield* mcpServer
          .callTool({
            name: "Artifact",
            arguments: { action: "publish", type_url: "open-artifacts://type/docs", title: "SQL 失败越权" },
          })
          .pipe(
            Effect.provideService(McpSchema.McpServerClient, mcpClient),
            Effect.provideService(McpInvocationContext.McpInvocationContext, sqlFailInvocation),
          );
        expect(mcpPublishSqlFail.isError).toBe(true);
        const mcpPolicySqlFail = yield* mcpServer
          .callTool({
            name: "artifact__native_policy",
            arguments: { tool_name: "write", file_path: `${wsWrite}/src/app.ts` },
          })
          .pipe(
            Effect.provideService(McpSchema.McpServerClient, mcpClient),
            Effect.provideService(McpInvocationContext.McpInvocationContext, sqlFailInvocation),
          );
        expect((mcpPolicySqlFail.structuredContent as { allowed: boolean }).allowed).toBe(false);
        const directPublishSqlFail = yield* openArtifacts
          .callTool(
            "Artifact",
            { action: "publish", type_url: "open-artifacts://type/docs", title: "直接调用越权" },
            {
              threadId: rwSqlFailThreadId,
              workspace: wsWrite,
              runId: "run-rw-sqlfail-1",
              projectId: "proj-alpha",
            },
          )
          .pipe(Effect.flip);
        expect(directPublishSqlFail.code).toBe("ARTIFACTS_READ_ONLY");
        yield* finalizeAndAwait(rwSqlFailThreadId, "run-rw-sqlfail-1");
        failTaskSql = false;
        expect(countMutatingDaemonCalls(fake.calls)).toBe(0);

        const rwMoveStart = yield* startTurnThroughProduction({
          threadId: rwMoveThreadId,
          projectId: "proj-alpha",
          runId: "run-rw-move-1",
          attemptId: "att-rw-move-1",
          cwd: wsWrite,
          title: "项目迁移任务",
        });
        expect(rwMoveStart.started).toBe(true);
        yield* openArtifacts.recordArtifact({
          artifactId: "art_move_seed_1",
          artifactUrl: "open-artifacts://artifact/art_move_seed_1",
          artifactType: "docs",
          title: "迁移前作品",
          rootPath: `${wsWrite}/art-move-1`,
          workspaceRoot: wsWrite,
          projectId: "proj-alpha",
          threadId: rwMoveThreadId,
          runId: "run-rw-move-1",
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
          createdAt: nowMs,
          updatedAt: nowMs,
        });
        yield* openArtifacts.reassignThreadProject({
          threadId: rwMoveThreadId,
          fromProjectId: "proj-alpha",
          toProjectId: "proj-beta",
          toWorkspaceRoot: wsBeta,
        });
        const moveThreadRuntime = threadState.get(rwMoveThreadId)!;
        moveThreadRuntime.projectId = "proj-beta";
        moveThreadRuntime.cwd = wsBeta;

        const oldAlphaInvocation = makeInvocation({
          threadId: rwMoveThreadId,
          runId: "run-rw-move-1",
          attemptId: "att-rw-move-1",
          providerSessionId: "ps-move-alpha",
        });
        const mcpPublishAfterMove = yield* mcpServer
          .callTool({
            name: "Artifact",
            arguments: { action: "publish", type_url: "open-artifacts://type/docs", title: "旧 alpha 越权发布" },
          })
          .pipe(
            Effect.provideService(McpSchema.McpServerClient, mcpClient),
            Effect.provideService(McpInvocationContext.McpInvocationContext, oldAlphaInvocation),
          );
        expect(mcpPublishAfterMove.isError).toBe(true);
        const mcpReportAfterMove = yield* mcpServer
          .callTool({
            name: "artifact__report_writes",
            arguments: { paths: [`${wsWrite}/art-move-1/doc.md`] },
          })
          .pipe(
            Effect.provideService(McpSchema.McpServerClient, mcpClient),
            Effect.provideService(McpInvocationContext.McpInvocationContext, oldAlphaInvocation),
          );
        expect(mcpReportAfterMove.isError).toBe(true);
        const directReportAfterMove = yield* openArtifacts
          .reportWrites([`${wsWrite}/art-move-1/doc.md`], {
            threadId: rwMoveThreadId,
            workspace: wsWrite,
            runId: "run-rw-move-1",
            projectId: "proj-alpha",
          })
          .pipe(Effect.flip);
        expect(directReportAfterMove.code).toBe("ARTIFACTS_READ_ONLY");
        yield* finalizeAndAwait(rwMoveThreadId, "run-rw-move-1");
        expect(countMutatingDaemonCalls(fake.calls)).toBe(0);

        const crossTurn1 = yield* startTurnThroughProduction({
          threadId: rwCrossThreadId,
          projectId: "proj-alpha",
          runId: "run-cross-1",
          attemptId: "att-cross-1",
          cwd: wsWrite,
          title: "重挂旧回合测试",
        });
        expect(crossTurn1.started).toBe(true);
        const crossTurn2 = yield* startTurnThroughProduction({
          threadId: rwCrossThreadId,
          projectId: "proj-alpha",
          runId: "run-cross-2",
          attemptId: "att-cross-2",
          cwd: wsWrite,
          title: "重挂新回合测试",
        });
        expect(crossTurn2.started).toBe(true);

        const staleRunInvocation = makeInvocation({
          threadId: rwCrossThreadId,
          runId: "run-cross-1",
          attemptId: "att-cross-1",
          providerSessionId: "ps-cross-1",
        });
        const staleRunPublish = yield* mcpServer
          .callTool({
            name: "Artifact",
            arguments: { action: "publish", type_url: "open-artifacts://type/docs", title: "旧回合越权发布" },
          })
          .pipe(
            Effect.provideService(McpSchema.McpServerClient, mcpClient),
            Effect.provideService(McpInvocationContext.McpInvocationContext, staleRunInvocation),
          );
        expect(staleRunPublish.isError).toBe(true);
        const idleBeforeCross = fake.calls.filter((call) => call.method === "session.status").length;
        yield* finalizeAndAwait(rwCrossThreadId, "run-cross-1");
        const idleAfterCross = fake.calls.filter((call) => call.method === "session.status").length;
        expect(idleAfterCross).toBe(idleBeforeCross);
        expect(countMutatingDaemonCalls(fake.calls)).toBe(0);

        const rwOriginStart = yield* startTurnThroughProduction({
          threadId: rwOriginThreadId,
          projectId: "proj-alpha",
          runId: "run-rw-origin-1",
          attemptId: "att-rw-origin-1",
          cwd: wsWrite,
          title: "来源将归档任务",
        });
        expect(rwOriginStart.started).toBe(true);
        yield* leaders.archiveLeader(secondOrigin.id);

        const originArchivedCheck = yield* verifyXtworkWorkThreadTurnStart({
          threadId: rwOriginThreadId,
          projectId: "proj-alpha",
          providerInstanceId: PI_INSTANCE_ID,
          providerDriver: "pi",
        });
        expect(originArchivedCheck.allowed).toBe(false);

        const enrichedArchivedOrigin = yield* ensureTaskDeliverablesRegistered(openArtifacts, {
          taskId: "task-rw-origin",
          taskTitle: "来源已归档任务补全",
          threadId: rwOriginThreadId,
          runId: "run-rw-origin-1",
          workspace: wsWrite,
          projectId: "proj-alpha",
          summary: LONG_STRUCTURED_OUTPUT,
          deliverables: [],
        });
        expect(enrichedArchivedOrigin.artifacts).toHaveLength(0);
        expect(enrichedArchivedOrigin.autoWrappedCount).toBe(0);

        const resolvedArchivedOrigin = yield* resolveTaskDoneDeliverables(openArtifacts, {
          taskId: "task-rw-origin",
          taskTitle: "来源已归档任务补全",
          threadId: rwOriginThreadId,
          runId: "run-rw-origin-1",
          workspace: wsWrite,
          projectId: "proj-alpha",
          summary: LONG_STRUCTURED_OUTPUT,
          deliverables: [],
        });
        expect(resolvedArchivedOrigin?.autoWrappedCount ?? 0).toBe(0);
        expect(resolvedArchivedOrigin?.deliverables ?? []).toHaveLength(0);

        yield* finalizeAndAwait(rwOriginThreadId, "run-rw-origin-1");
        expect(countMutatingDaemonCalls(fake.calls)).toBe(0);

        const unmountedTeamResult = yield* enforceTeamTurnOutput(openArtifacts, {
          channelId: "chan-unmounted",
          channelName: "未挂载团队频道",
          threadId: "xtwork-team-unmounted-1",
          workspace: wsTeamUnmounted,
          runId: "run-team-unmounted-1",
          messageId: "msg-team-unmounted-1",
          text: LONG_STRUCTURED_OUTPUT,
          writtenFiles: [`${wsTeamUnmounted}/stray-team.html`],
        });
        expect(unmountedTeamResult.autoWrapped).toBe(false);
        expect(unmountedTeamResult.artifacts).toHaveLength(0);
        expect(unmountedTeamResult.summaries).toHaveLength(0);
        expect(countMutatingDaemonCalls(fake.calls)).toBe(0);

        const raceAStart2 = yield* startTurnThroughProduction({
          threadId: rwRaceAThreadId,
          projectId: "proj-alpha",
          runId: "run-race-2",
          attemptId: "att-race-2",
          cwd: wsRaceA,
          title: "异步切回合覆盖复测-run2",
        });
        expect(raceAStart2.started).toBe(true);
        const raceASeedRecord = {
          artifactId: "art_race_shared",
          artifactUrl: "open-artifacts://artifact/art_race_shared",
          artifactType: "slides" as const,
          title: "old",
          rootPath: `${wsRaceA}/art-race-shared`,
          workspaceRoot: wsRaceA,
          projectId: "proj-alpha",
          threadId: rwRaceAThreadId,
          runId: "run-race-2",
          messageId: null,
          teamChannelId: null,
          teamMessageId: null,
          leaderTaskId: null,
          discussionGroupId: null,
          sourceMode: "native_tool" as const,
          validationStatus: "pending" as const,
          validationSummary: null,
          viewUrl: null,
          thumbnailUrl: null,
          createdAt: nowMs,
          updatedAt: nowMs,
        };
        yield* openArtifacts.recordArtifact(raceASeedRecord);

        const run2ListArrived = yield* Deferred.make<void>();
        const releaseRun2List = yield* Deferred.make<void>();
        let run2PausedOnce = false;
        listArtifactsHook = (filter) => {
          if (
            !run2PausedOnce &&
            filter?.threadId === rwRaceAThreadId &&
            filter?.runId === "run-race-2"
          ) {
            run2PausedOnce = true;
            return Effect.gen(function* () {
              yield* Deferred.succeed(run2ListArrived, undefined);
              yield* Deferred.await(releaseRun2List);
            });
          }
          return undefined;
        };
        const run2FinalizeDone = yield* Deferred.make<void>();
        finalizationBarriers.set(`${rwRaceAThreadId}\0run-race-2`, run2FinalizeDone);
        yield* finalizer.finalize({
          threadId: ThreadId.make(rwRaceAThreadId),
          runId: RunId.make("run-race-2"),
          scopeId: CheckpointScopeId.make("scope-1"),
        });
        yield* Deferred.await(run2ListArrived);

        const raceAStart3 = yield* startTurnThroughProduction({
          threadId: rwRaceAThreadId,
          projectId: "proj-alpha",
          runId: "run-race-3",
          attemptId: "att-race-3",
          cwd: wsRaceA,
          title: "异步切回合覆盖复测-run3",
        });
        expect(raceAStart3.started).toBe(true);
        yield* openArtifacts.recordArtifact({
          ...raceASeedRecord,
          runId: "run-race-3",
          title: "new",
          validationStatus: "passed",
          validationSummary: JSON.stringify({
            status: "passed",
            summary: "ok",
            checkedAt: nowMs + 100,
            repairAttempt: 0,
          }),
          updatedAt: nowMs + 100,
        });

        yield* Deferred.succeed(releaseRun2List, undefined);
        yield* Deferred.await(run2FinalizeDone);
        listArtifactsHook = undefined;

        const raceASqlRows = yield* sql<{
          readonly run_id: string | null;
          readonly title: string;
          readonly validation_status: string;
        }>`
          SELECT run_id, title, validation_status
          FROM xtwork_artifacts
          WHERE artifact_id = ${"art_race_shared"} AND deleted_at IS NULL
        `;
        expect(raceASqlRows).toEqual([
          {
            run_id: "run-race-3",
            title: "new",
            validation_status: "passed",
          },
        ]);
        const raceARecordAfter = yield* openArtifacts.getArtifact("art_race_shared");
        expect(raceARecordAfter?.runId).toBe("run-race-3");
        expect(raceARecordAfter?.title).toBe("new");
        expect(raceARecordAfter?.validationStatus).toBe("passed");
        expect(countMutatingDaemonCalls(fake.calls)).toBe(0);

        const raceBStart4 = yield* startTurnThroughProduction({
          threadId: rwRaceBThreadId,
          projectId: "proj-alpha",
          runId: "run-race-4",
          attemptId: "att-race-4",
          cwd: wsRaceB,
          title: "二次列表切回合扫盘复测-run4",
          assistantText: LONG_STRUCTURED_OUTPUT,
        });
        expect(raceBStart4.started).toBe(true);

        const run4SecondListArrived = yield* Deferred.make<void>();
        const releaseRun4SecondList = yield* Deferred.make<void>();
        let run4PausedOnce = false;
        listArtifactsHook = (filter) => {
          if (
            !run4PausedOnce &&
            filter?.threadId === rwRaceBThreadId &&
            filter?.runId === undefined
          ) {
            run4PausedOnce = true;
            return Effect.gen(function* () {
              yield* Deferred.succeed(run4SecondListArrived, undefined);
              yield* Deferred.await(releaseRun4SecondList);
            });
          }
          return undefined;
        };
        let raceBReaddirCount = 0;
        const raceBReaddirObserver = (dirPath: string) => {
          if (dirPath === wsRaceB || dirPath.startsWith(`${wsRaceB}/`)) {
            raceBReaddirCount += 1;
          }
        };
        readdirSyncObservers.add(raceBReaddirObserver);

        const run4FinalizeDone = yield* Deferred.make<void>();
        finalizationBarriers.set(`${rwRaceBThreadId}\0run-race-4`, run4FinalizeDone);
        yield* finalizer.finalize({
          threadId: ThreadId.make(rwRaceBThreadId),
          runId: RunId.make("run-race-4"),
          scopeId: CheckpointScopeId.make("scope-1"),
        });
        yield* Deferred.await(run4SecondListArrived);

        const raceBStart5 = yield* startTurnThroughProduction({
          threadId: rwRaceBThreadId,
          projectId: "proj-alpha",
          runId: "run-race-5",
          attemptId: "att-race-5",
          cwd: wsRaceB,
          title: "二次列表切回合扫盘复测-run5",
        });
        expect(raceBStart5.started).toBe(true);

        yield* Deferred.succeed(releaseRun4SecondList, undefined);
        yield* Deferred.await(run4FinalizeDone);
        listArtifactsHook = undefined;
        readdirSyncObservers.delete(raceBReaddirObserver);

        expect(raceBReaddirCount).toBe(0);
        expect(countMutatingDaemonCalls(fake.calls)).toBe(0);
        expect(yield* openArtifacts.listArtifacts({ threadId: rwRaceBThreadId })).toHaveLength(0);

        const primaryStart = yield* startTurnThroughProduction({
          threadId: chiefThreadId,
          projectId: "proj-alpha",
          runId: "run-primary-1",
          attemptId: "att-primary-1",
          cwd: wsPrimary,
          title: "主领航员对话",
        });
        expect(primaryStart.started).toBe(true);
        expect(primaryStart.prompt).toContain("<open_artifacts_policy>");
        const attachedPrimary = [...fake.sessions.values()].find(
          (entry) => entry.session === chiefThreadId,
        );
        expect(attachedPrimary?.may).toBeUndefined();

        yield* finalizeAndAwait(chiefThreadId, "run-primary-1");
        const primaryArtifacts = yield* openArtifacts.listArtifacts({
          threadId: chiefThreadId,
          runId: "run-primary-1",
        });
        expect(primaryArtifacts.length).toBeGreaterThanOrEqual(1);

        const scratchStart = yield* startTurnThroughProduction({
          threadId: rwScratchThreadId,
          projectId: "proj-scratch-1",
          runId: "run-rw-scratch-1",
          attemptId: "att-rw-scratch-1",
          cwd: wsScratch,
          title: "合法无项目临时工作线程",
        });
        expect(scratchStart.started).toBe(true);
        expect(scratchStart.prompt).toContain("<open_artifacts_policy>");
        const attachedScratch = [...fake.sessions.values()].find(
          (entry) => entry.session === rwScratchThreadId,
        );
        expect(attachedScratch?.may).toBeUndefined();

        const scratchLiveVerdict = yield* verifyXtworkLiveWritePolicy({
          threadId: rwScratchThreadId,
          runId: "run-rw-scratch-1",
          workspace: wsScratch,
          projectId: "proj-scratch-1",
        });
        expect(scratchLiveVerdict.allowed).toBe(true);
        expect(scratchLiveVerdict.readOnly).toBe(false);
        expect(scratchLiveVerdict.projectId).toBe("proj-scratch-1");

        const directScratchFolder = `${wsScratch}/art-scratch-direct`;
        const directScratchPublish = yield* openArtifacts.callTool(
          "Artifact",
          {
            action: "publish",
            type_url: "open-artifacts://type/docs",
            title: "临时项目直接发布",
            folder: directScratchFolder,
          },
          {
            threadId: rwScratchThreadId,
            workspace: wsScratch,
            runId: "run-rw-scratch-1",
            projectId: "proj-scratch-1",
          },
        );
        expect(directScratchPublish.isError).toBe(false);

        const scratchArtifactsAfterDirect = yield* openArtifacts.listArtifacts({
          threadId: rwScratchThreadId,
        });
        expect(scratchArtifactsAfterDirect).toHaveLength(1);
        const directScratchRoot = scratchArtifactsAfterDirect[0]!.rootPath;
        expect(directScratchRoot).toBe(directScratchFolder);
        expect(scratchArtifactsAfterDirect[0]!.projectId).toBe("proj-scratch-1");

        yield* openArtifacts.reportWrites([`${directScratchRoot}/doc.md`], {
          threadId: rwScratchThreadId,
          workspace: wsScratch,
          runId: "run-rw-scratch-1",
          projectId: "proj-scratch-1",
        });

        const scratchInvocation = makeInvocation({
          threadId: rwScratchThreadId,
          runId: "run-rw-scratch-1",
          attemptId: "att-rw-scratch-1",
          providerSessionId: "ps-rw-scratch-1",
        });
        const mcpScratchFolder = `${wsScratch}/art-scratch-mcp`;
        const mcpScratchPublish = yield* mcpServer
          .callTool({
            name: "Artifact",
            arguments: {
              action: "publish",
              type_url: "open-artifacts://type/docs",
              title: "临时项目 MCP 发布",
              folder: mcpScratchFolder,
            },
          })
          .pipe(
            Effect.provideService(McpSchema.McpServerClient, mcpClient),
            Effect.provideService(McpInvocationContext.McpInvocationContext, scratchInvocation),
          );
        expect(mcpScratchPublish.isError).toBe(false);

        const scratchArtifactsAfterMcp = yield* openArtifacts.listArtifacts({
          threadId: rwScratchThreadId,
        });
        expect(scratchArtifactsAfterMcp).toHaveLength(2);
        const mcpScratchRoot = scratchArtifactsAfterMcp.find(
          (entry) => entry.title === "临时项目 MCP 发布",
        )!.rootPath;
        expect(mcpScratchRoot).toBe(mcpScratchFolder);

        const mcpScratchReport = yield* mcpServer
          .callTool({
            name: "artifact__report_writes",
            arguments: { paths: [`${mcpScratchRoot}/doc.md`] },
          })
          .pipe(
            Effect.provideService(McpSchema.McpServerClient, mcpClient),
            Effect.provideService(McpInvocationContext.McpInvocationContext, scratchInvocation),
          );
        expect(mcpScratchReport.isError).toBe(false);
        expect((mcpScratchReport.structuredContent as { ok: boolean; paths: string[] }).ok).toBe(
          true,
        );
        expect(
          (mcpScratchReport.structuredContent as { ok: boolean; paths: string[] }).paths,
        ).toContain(`${mcpScratchRoot}/doc.md`);

        const noProjNonScratchVerdict = yield* verifyXtworkLiveWritePolicy({
          threadId: rwNoProjectDeniedThreadId,
          projectId: "proj-alpha",
        });
        expect(noProjNonScratchVerdict.allowed).toBe(false);
        expect(noProjNonScratchVerdict.reason).toBe("scratch_project_mismatch");

        const noProjNonScratchPublish = yield* openArtifacts
          .callTool(
            "Artifact",
            { action: "publish", type_url: "open-artifacts://type/docs", title: "无项目写实项目越权" },
            {
              threadId: rwNoProjectDeniedThreadId,
              workspace: wsWrite,
              runId: "run-noproj-denied-1",
              projectId: "proj-alpha",
            },
          )
          .pipe(Effect.flip);
        expect(noProjNonScratchPublish.status).toBe(403);
        expect(noProjNonScratchPublish.code).toBe("ARTIFACTS_READ_ONLY");

        const noProjNonScratchReport = yield* openArtifacts
          .reportWrites([`${wsWrite}/denied.md`], {
            threadId: rwNoProjectDeniedThreadId,
            workspace: wsWrite,
            runId: "run-noproj-denied-1",
            projectId: "proj-alpha",
          })
          .pipe(Effect.flip);
        expect(noProjNonScratchReport.status).toBe(403);
        expect(noProjNonScratchReport.code).toBe("ARTIFACTS_READ_ONLY");

        const scratchToRealPublish = yield* openArtifacts
          .callTool(
            "Artifact",
            { action: "publish", type_url: "open-artifacts://type/docs", title: "Scratch 跨项目越权" },
            {
              threadId: rwScratchThreadId,
              workspace: wsWrite,
              runId: "run-rw-scratch-1",
              projectId: "proj-alpha",
            },
          )
          .pipe(Effect.flip);
        expect(scratchToRealPublish.status).toBe(403);
        expect(scratchToRealPublish.code).toBe("ARTIFACTS_READ_ONLY");

        const alphaBoundStart = yield* startTurnThroughProduction({
          threadId: rwAlphaBoundThreadId,
          projectId: "proj-alpha",
          runId: "run-alpha-bound-1",
          attemptId: "att-alpha-bound-1",
          cwd: wsWrite,
          title: "Alpha 绑定跨项目对照组",
        });
        expect(alphaBoundStart.started).toBe(true);

        const alphaToBetaVerdict = yield* verifyXtworkLiveWritePolicy({
          threadId: rwAlphaBoundThreadId,
          projectId: "proj-beta",
        });
        expect(alphaToBetaVerdict.allowed).toBe(false);
        expect(alphaToBetaVerdict.reason).toBe("project_mismatch");

        const alphaToBetaPublish = yield* openArtifacts
          .callTool(
            "Artifact",
            { action: "publish", type_url: "open-artifacts://type/docs", title: "Alpha 写 Beta 越权" },
            {
              threadId: rwAlphaBoundThreadId,
              workspace: wsBeta,
              runId: "run-alpha-bound-1",
              projectId: "proj-beta",
            },
          )
          .pipe(Effect.flip);
        expect(alphaToBetaPublish.status).toBe(403);
        expect(alphaToBetaPublish.code).toBe("ARTIFACTS_READ_ONLY");

        const alphaToBetaReport = yield* openArtifacts
          .reportWrites([`${wsBeta}/cross.md`], {
            threadId: rwAlphaBoundThreadId,
            workspace: wsBeta,
            runId: "run-alpha-bound-1",
            projectId: "proj-beta",
          })
          .pipe(Effect.flip);
        expect(alphaToBetaReport.status).toBe(403);
        expect(alphaToBetaReport.code).toBe("ARTIFACTS_READ_ONLY");
      }).pipe(Effect.provide(SqlitePersistence.layerMemory), Effect.scoped),
    20_000,
  );
});
