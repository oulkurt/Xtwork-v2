// @effect-diagnostics globalTimers:off globalDate:off globalDateInEffect:off globalErrorInEffectFailure:off nodeBuiltinImport:off
import { writeFileSync } from "node:fs";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  CheckpointScopeId,
  EnvironmentId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import { OPEN_ARTIFACTS_BUILTIN_TYPES } from "@t3tools/shared/xtworkArtifacts";
import { McpSchema, McpServer } from "effect/ai";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as CheckpointCapture from "../orchestration-v2/CheckpointCaptureService.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as RunFinalizationService from "../orchestration-v2/RunFinalizationService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { ManagedProjectFolders } from "../project/ManagedProjectFolders.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { startFakeDaemon } from "../vendor/open-artifacts/testing.mjs";
import * as ArtifactsMcp from "../xtwork/artifactsMcp.ts";
import {
  makeService as makeArtifactsService,
  XtworkArtifacts,
  type ArtifactsService,
} from "../xtwork/artifactsService.ts";
import { PI_INSTANCE_ID } from "../xtwork/bundledPiSettings.ts";
import {
  isProtectedXtworkThread,
  layer as xtworkImLayer,
  READ_ONLY_WORK_THREAD_POLICY_DIGEST,
  resolveXtworkProviderPolicy,
  verifyXtworkWorkThreadTurnStart,
  XtworkIm,
} from "./XtworkImService.ts";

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
    const action = typeof params?.arguments?.action === "string"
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
    },
    client: undefined,
  }) as unknown as McpInvocationContext.McpInvocationScope;

const mountVia115Contract = Effect.fnUntraced(function* (input: {
  readonly openArtifacts: ArtifactsService;
  readonly threadId: string;
  readonly projectId: string;
  readonly runId: string;
  readonly attemptId: string;
  readonly workspace: string;
  readonly title: string;
  readonly providerInstanceId: string;
  readonly providerDriver?: string;
}) {
  const workThreadStartCheck = yield* verifyXtworkWorkThreadTurnStart({
    threadId: input.threadId,
    projectId: input.projectId,
    providerInstanceId: input.providerInstanceId,
    ...(input.providerDriver !== undefined ? { providerDriver: input.providerDriver } : {}),
  });
  if (!workThreadStartCheck.allowed) {
    return { started: false as const, workThreadStartCheck };
  }
  const xtworkPolicy = resolveXtworkProviderPolicy(input.threadId, input.runId);
  const isProtectedSession =
    xtworkPolicy.protected ||
    xtworkPolicy.failClosed ||
    workThreadStartCheck.protected === true ||
    isProtectedXtworkThread(input.threadId);
  const isReadOnlyWorkThread =
    workThreadStartCheck.workspaceMode === "read" ||
    xtworkPolicy.policyDigest === READ_ONLY_WORK_THREAD_POLICY_DIGEST;
  const openArtifactsReadOnly = isProtectedSession || isReadOnlyWorkThread;
  const openArtifactsPolicyVersion = [
    workThreadStartCheck.policyVersion ?? "standard",
    xtworkPolicy.policyDigest ?? "none",
    isProtectedSession ? "protected" : "open",
    openArtifactsReadOnly ? "ro" : "rw",
  ].join("|");

  input.openArtifacts.recordRunConstraint({
    threadId: input.threadId,
    runId: input.runId,
    attemptId: input.attemptId,
    workspace: input.workspace,
    projectId: input.projectId,
    readOnly: openArtifactsReadOnly,
    protected: isProtectedSession,
    policyVersion: openArtifactsPolicyVersion,
    verified: !xtworkPolicy.failClosed,
  });
  yield* input.openArtifacts.attachSession({
    threadId: input.threadId,
    workspace: input.workspace,
    title: input.title,
    readOnly: openArtifactsReadOnly,
    protected: isProtectedSession,
    projectId: input.projectId,
    runId: input.runId,
    attemptId: input.attemptId,
    policyVersion: openArtifactsPolicyVersion,
  });
  const instructions = yield* input.openArtifacts.buildTurnInstructions({
    threadId: input.threadId,
    workspace: input.workspace,
    projectId: input.projectId,
    scratchCwd: input.workspace,
    readOnly: openArtifactsReadOnly,
    runId: input.runId,
  });
  return {
    started: true as const,
    workThreadStartCheck,
    readOnly: openArtifactsReadOnly,
    protected: isProtectedSession,
    instructions,
  };
});

it.layer(NodeServices.layer)("Proactive Step 0 (P0-6 & A14)", (it) => {
  it.effect(
    "A14: enforces fail-closed work-thread start checks, 115 read-only mount without forged session, MCP guards, async RunFinalizationService, and cross-turn isolation",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const sql = yield* SqlClient.SqlClient;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "xtwork-step0-a14-" });
        const home = `${dir}/oa-home`;
        const wsReadOnly = `${dir}/ws-ro`;
        const wsProtected = `${dir}/ws-im`;
        const wsWrite = `${dir}/ws-rw`;
        const wsPrimary = `${dir}/ws-primary`;
        yield* fs.makeDirectory(wsReadOnly, { recursive: true });
        yield* fs.makeDirectory(wsProtected, { recursive: true });
        yield* fs.makeDirectory(wsWrite, { recursive: true });
        yield* fs.makeDirectory(wsPrimary, { recursive: true });
        writeFileSync(`${wsReadOnly}/stray-report.html`, "<html><body>stray</body></html>");
        writeFileSync(`${wsProtected}/stray-im.html`, "<html><body>im stray</body></html>");
        writeFileSync(`${wsWrite}/stray-write.html`, "<html><body>write stray</body></html>");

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
                  return {
                    content: [{ type: "text", text: "published" }],
                    structuredContent: {
                      id,
                      url: `open-artifacts://artifact/${id}`,
                      root: `${wsPrimary}/art-${id}`,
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

        const openArtifacts = yield* Effect.acquireRelease(
          makeArtifactsService({
            stateDir: dir,
            homeDir: home,
            serverOrigin: "http://127.0.0.1:3999",
            sql,
          }),
          (service) => service.dispose(),
        );

        const threadState = new Map<
          string,
          {
            projectId: string;
            cwd: string;
            runId: string;
            instanceId: string;
            text: string;
          }
        >();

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
              title: "test-thread",
              archivedAt: null,
              deletedAt: null,
              branch: null,
              worktreePath: state.cwd,
              activeRunId: null,
            });
          },
          getThreadRecords: (threadId: ThreadId, fields: ReadonlyArray<string>) => {
            const state = threadState.get(String(threadId));
            const now = DateTime.makeUnsafe(Date.now());
            const result: Record<string, unknown> = {};
            if (fields.includes("messages")) {
              result.messages =
                state !== undefined
                  ? [
                      {
                        id: MessageId.make(`msg-${state.runId}`),
                        role: "assistant",
                        text: state.text,
                        streaming: false,
                        createdAt: now,
                      },
                    ]
                  : [];
            }
            if (fields.includes("runs")) {
              result.runs =
                state !== undefined
                  ? [
                      {
                        id: RunId.make(state.runId),
                        startedAt: now,
                        requestedAt: now,
                        modelSelection: {
                          instanceId: ProviderInstanceId.make(state.instanceId),
                        },
                      },
                    ]
                  : [];
            }
            return Effect.succeed(result);
          },
        } as unknown as ProjectionStore.ProjectionStoreV2["Service"]);

        const fakeManagedProjectsLayer = Layer.succeed(ManagedProjectFolders, {
          isScratchProject: (projectId: ProjectId) =>
            failScratchLookup
              ? Effect.fail(new Error("scratch lookup failed"))
              : Effect.succeed(scratchProjectIds.has(String(projectId))),
        } as unknown as ManagedProjectFolders["Service"]);

        const imEnv = yield* Layer.build(
          xtworkImLayer.pipe(
            Layer.provide(
              Layer.mergeAll(
                Layer.succeed(SqlClient.SqlClient, guardedSql),
                fakeManagedProjectsLayer,
                Layer.succeed(ServerSettingsService, {
                  getSettings: Effect.succeed({}),
                } as never),
                Layer.succeed(Orchestrator.OrchestratorV2, {
                  getThreadShell: () => Effect.succeed(null),
                  getThreadRecords: () => Effect.succeed({ runs: [], attempts: [], providerTurns: [], messages: [] }),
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

        yield* insertTask({
          id: "task-ro-1",
          leaderId: specialist.id,
          originLeaderId: chief.id,
          originThreadId: chiefThreadId,
          threadId: "thr-ro-work-1",
          projectId: "proj-alpha",
          workspaceMode: "read",
        });
        yield* insertTask({
          id: "task-ro-scratch",
          leaderId: specialist.id,
          originLeaderId: chief.id,
          originThreadId: chiefThreadId,
          threadId: "thr-ro-scratch-1",
          projectId: null,
          workspaceMode: "read",
        });
        yield* insertTask({
          id: "task-rw-origin",
          leaderId: specialist.id,
          originLeaderId: secondOrigin.id,
          originThreadId: secondOriginThreadId,
          threadId: "thr-rw-origin-1",
          projectId: "proj-alpha",
          workspaceMode: "write",
        });
        yield* insertTask({
          id: "task-rw-move",
          leaderId: specialist.id,
          originLeaderId: chief.id,
          originThreadId: chiefThreadId,
          threadId: "thr-rw-move-1",
          projectId: "proj-alpha",
          workspaceMode: "write",
        });

        failTaskSql = true;
        const sqlFailCheck = yield* verifyXtworkWorkThreadTurnStart({
          threadId: "thr-ro-work-1",
          projectId: "proj-alpha",
          providerInstanceId: PI_INSTANCE_ID,
          providerDriver: "pi",
        });
        failTaskSql = false;
        expect(sqlFailCheck.allowed).toBe(false);

        const projectMismatchCheck = yield* verifyXtworkWorkThreadTurnStart({
          threadId: "thr-ro-work-1",
          projectId: "proj-beta",
          providerInstanceId: PI_INSTANCE_ID,
          providerDriver: "pi",
        });
        expect(projectMismatchCheck.allowed).toBe(false);

        const scratchMismatchCheck = yield* verifyXtworkWorkThreadTurnStart({
          threadId: "thr-ro-scratch-1",
          projectId: "proj-alpha",
          providerInstanceId: PI_INSTANCE_ID,
          providerDriver: "pi",
        });
        expect(scratchMismatchCheck.allowed).toBe(false);

        failScratchLookup = true;
        const scratchErrorCheck = yield* verifyXtworkWorkThreadTurnStart({
          threadId: "thr-ro-scratch-1",
          projectId: "proj-scratch-1",
          providerInstanceId: PI_INSTANCE_ID,
          providerDriver: "pi",
        });
        failScratchLookup = false;
        expect(scratchErrorCheck.allowed).toBe(false);

        const scratchValidCheck = yield* verifyXtworkWorkThreadTurnStart({
          threadId: "thr-ro-scratch-1",
          projectId: "proj-scratch-1",
          providerInstanceId: PI_INSTANCE_ID,
          providerDriver: "pi",
        });
        expect(scratchValidCheck.allowed).toBe(true);
        expect(scratchValidCheck.workspaceMode).toBe("read");

        const missingTaskCheck = yield* verifyXtworkWorkThreadTurnStart({
          threadId: "xtwork-task-missing-row",
          projectId: "proj-alpha",
          providerInstanceId: PI_INSTANCE_ID,
          providerDriver: "pi",
        });
        expect(missingTaskCheck.allowed).toBe(false);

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

        const waitAsyncFinalization = () =>
          Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 120)));

        const roMount = yield* mountVia115Contract({
          openArtifacts,
          threadId: "thr-ro-work-1",
          projectId: "proj-alpha",
          runId: "run-ro-1",
          attemptId: "att-ro-1",
          workspace: wsReadOnly,
          title: "只读审计任务",
          providerInstanceId: PI_INSTANCE_ID,
          providerDriver: "pi",
        });
        expect(roMount.started).toBe(true);
        if (roMount.started) {
          expect(roMount.readOnly).toBe(true);
          expect(roMount.instructions).toBe("");
        }
        const attachedRo = [...fake.sessions.values()].find(
          (entry) => entry.session === "thr-ro-work-1",
        );
        expect(attachedRo?.may).toEqual({ create: false, modify: false, remove: false });

        const roInvocation = makeInvocation({
          threadId: "thr-ro-work-1",
          runId: "run-ro-1",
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

        threadState.set("thr-ro-work-1", {
          projectId: "proj-alpha",
          cwd: wsReadOnly,
          runId: "run-ro-1",
          instanceId: PI_INSTANCE_ID,
          text: LONG_STRUCTURED_OUTPUT,
        });
        yield* finalizer.finalize({
          threadId: ThreadId.make("thr-ro-work-1"),
          runId: RunId.make("run-ro-1"),
          scopeId: CheckpointScopeId.make("scope-1"),
        });
        yield* waitAsyncFinalization();
        expect(countMutatingDaemonCalls(fake.calls)).toBe(0);
        expect(yield* openArtifacts.listArtifacts()).toHaveLength(0);

        const imThreadId = "xtwork-im-protected-1";
        const imMount = yield* mountVia115Contract({
          openArtifacts,
          threadId: imThreadId,
          projectId: "proj-alpha",
          runId: "run-im-1",
          attemptId: "att-im-1",
          workspace: wsProtected,
          title: "受保护会话",
          providerInstanceId: PI_INSTANCE_ID,
          providerDriver: "pi",
        });
        expect(imMount.started).toBe(true);
        if (imMount.started) {
          expect(imMount.readOnly).toBe(true);
          expect(imMount.protected).toBe(true);
        }
        const attachedIm = [...fake.sessions.values()].find(
          (entry) => entry.session === imThreadId,
        );
        expect(attachedIm?.may).toEqual({ create: false, modify: false, remove: false });

        threadState.set(imThreadId, {
          projectId: "proj-alpha",
          cwd: wsProtected,
          runId: "run-im-1",
          instanceId: PI_INSTANCE_ID,
          text: LONG_STRUCTURED_OUTPUT,
        });
        yield* finalizer.finalize({
          threadId: ThreadId.make(imThreadId),
          runId: RunId.make("run-im-1"),
          scopeId: CheckpointScopeId.make("scope-1"),
        });
        yield* waitAsyncFinalization();
        expect(countMutatingDaemonCalls(fake.calls)).toBe(0);

        threadState.set("thr-unverified-1", {
          projectId: "proj-alpha",
          cwd: wsWrite,
          runId: "run-unverified-1",
          instanceId: PI_INSTANCE_ID,
          text: LONG_STRUCTURED_OUTPUT,
        });
        yield* finalizer.finalize({
          threadId: ThreadId.make("thr-unverified-1"),
          runId: RunId.make("run-unverified-1"),
          scopeId: CheckpointScopeId.make("scope-1"),
        });
        yield* waitAsyncFinalization();
        expect(countMutatingDaemonCalls(fake.calls)).toBe(0);

        const rwOriginMount = yield* mountVia115Contract({
          openArtifacts,
          threadId: "thr-rw-origin-1",
          projectId: "proj-alpha",
          runId: "run-rw-origin-1",
          attemptId: "att-rw-origin-1",
          workspace: wsWrite,
          title: "来源将消失任务",
          providerInstanceId: PI_INSTANCE_ID,
          providerDriver: "pi",
        });
        expect(rwOriginMount.started).toBe(true);
        yield* leaders.archiveLeader(secondOrigin.id);

        const originArchivedCheck = yield* verifyXtworkWorkThreadTurnStart({
          threadId: "thr-rw-origin-1",
          projectId: "proj-alpha",
          providerInstanceId: PI_INSTANCE_ID,
          providerDriver: "pi",
        });
        expect(originArchivedCheck.allowed).toBe(false);

        threadState.set("thr-rw-origin-1", {
          projectId: "proj-alpha",
          cwd: wsWrite,
          runId: "run-rw-origin-1",
          instanceId: PI_INSTANCE_ID,
          text: LONG_STRUCTURED_OUTPUT,
        });
        yield* finalizer.finalize({
          threadId: ThreadId.make("thr-rw-origin-1"),
          runId: RunId.make("run-rw-origin-1"),
          scopeId: CheckpointScopeId.make("scope-1"),
        });
        yield* waitAsyncFinalization();
        expect(countMutatingDaemonCalls(fake.calls)).toBe(0);

        const rwMoveMount = yield* mountVia115Contract({
          openArtifacts,
          threadId: "thr-rw-move-1",
          projectId: "proj-alpha",
          runId: "run-rw-move-1",
          attemptId: "att-rw-move-1",
          workspace: wsWrite,
          title: "项目迁移任务",
          providerInstanceId: PI_INSTANCE_ID,
          providerDriver: "pi",
        });
        expect(rwMoveMount.started).toBe(true);
        threadState.set("thr-rw-move-1", {
          projectId: "proj-beta",
          cwd: wsWrite,
          runId: "run-rw-move-1",
          instanceId: PI_INSTANCE_ID,
          text: LONG_STRUCTURED_OUTPUT,
        });
        yield* finalizer.finalize({
          threadId: ThreadId.make("thr-rw-move-1"),
          runId: RunId.make("run-rw-move-1"),
          scopeId: CheckpointScopeId.make("scope-1"),
        });
        yield* waitAsyncFinalization();
        expect(countMutatingDaemonCalls(fake.calls)).toBe(0);

        yield* openArtifacts.attachSession({
          threadId: "thr-cross-turn",
          workspace: wsWrite,
          projectId: "proj-alpha",
          readOnly: true,
          runId: "run-cross-1",
          attemptId: "att-cross-1",
          policyVersion: "ro-v1",
        });
        yield* openArtifacts.attachSession({
          threadId: "thr-cross-turn",
          workspace: wsWrite,
          projectId: "proj-alpha",
          readOnly: false,
          runId: "run-cross-2",
          attemptId: "att-cross-2",
          policyVersion: "rw-v2",
        });
        const idleBeforeCross = fake.calls.filter((call) => call.method === "session.status").length;
        threadState.set("thr-cross-turn", {
          projectId: "proj-alpha",
          cwd: wsWrite,
          runId: "run-cross-1",
          instanceId: PI_INSTANCE_ID,
          text: LONG_STRUCTURED_OUTPUT,
        });
        yield* finalizer.finalize({
          threadId: ThreadId.make("thr-cross-turn"),
          runId: RunId.make("run-cross-1"),
          scopeId: CheckpointScopeId.make("scope-1"),
        });
        yield* waitAsyncFinalization();
        expect(countMutatingDaemonCalls(fake.calls)).toBe(0);
        const idleAfterCross = fake.calls.filter((call) => call.method === "session.status").length;
        expect(idleAfterCross).toBe(idleBeforeCross);
        expect(yield* openArtifacts.listArtifacts()).toHaveLength(0);

        const primaryMount = yield* mountVia115Contract({
          openArtifacts,
          threadId: chiefThreadId,
          projectId: "proj-alpha",
          runId: "run-primary-1",
          attemptId: "att-primary-1",
          workspace: wsPrimary,
          title: "主领航员对话",
          providerInstanceId: PI_INSTANCE_ID,
          providerDriver: "pi",
        });
        expect(primaryMount.started).toBe(true);
        if (primaryMount.started) {
          expect(primaryMount.readOnly).toBe(false);
          expect(primaryMount.instructions).toContain("<open_artifacts_policy>");
        }
        const attachedPrimary = [...fake.sessions.values()].find(
          (entry) => entry.session === chiefThreadId,
        );
        expect(attachedPrimary?.may).toBeUndefined();

        threadState.set(chiefThreadId, {
          projectId: "proj-alpha",
          cwd: wsPrimary,
          runId: "run-primary-1",
          instanceId: PI_INSTANCE_ID,
          text: LONG_STRUCTURED_OUTPUT,
        });
        yield* finalizer.finalize({
          threadId: ThreadId.make(chiefThreadId),
          runId: RunId.make("run-primary-1"),
          scopeId: CheckpointScopeId.make("scope-1"),
        });
        yield* waitAsyncFinalization();
        const primaryArtifacts = yield* openArtifacts.listArtifacts({
          threadId: chiefThreadId,
          runId: "run-primary-1",
        });
        expect(primaryArtifacts.length).toBeGreaterThanOrEqual(1);
      }).pipe(Effect.provide(SqlitePersistence.layerMemory), Effect.scoped),
    20_000,
  );
});
