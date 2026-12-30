import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  EnvironmentId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  RunAttemptId,
  RunId,
  ThreadId,
  type OrchestrationV2ProviderCapabilities,
  type OrchestrationV2ProviderSession,
  type OrchestrationV2ProviderThread,
} from "@t3tools/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Etag from "effect/http/Etag";
import * as HttpPlatform from "effect/http/HttpPlatform";
import * as HttpRouter from "effect/http/HttpRouter";
import { HttpServer } from "effect/http";
import * as Layer from "effect/Layer";
import * as NetAddress from "effect/net/NetAddress";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import { tmpdir } from "node:os";
import { describe, expect, it } from "vite-plus/test";
import { EnvironmentAuth } from "../auth/EnvironmentAuth.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as McpSessionRegistry from "../mcp/McpSessionRegistry.ts";
import { CodexProviderCapabilitiesV2 } from "../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as CommandOutputHub from "../orchestration-v2/CommandOutputHub.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as EventStore from "../orchestration-v2/EventStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderEventIngestor from "../orchestration-v2/ProviderEventIngestor.ts";
import * as ProviderSessionManager from "../orchestration-v2/ProviderSessionManager.ts";
import * as ThreadCommandExecutor from "../orchestration-v2/ThreadCommandExecutor.ts";
import type { ThreadLaunchInput } from "../orchestration-v2/ThreadLaunchService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProviderInstallationGate from "../provider/ProviderInstallationGate.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { makeCheckoutScheduler, type RunStopInspection } from "./XtworkCheckoutScheduler.ts";
import { runNavigatorTaskTool } from "./XtworkImMcp.ts";
import {
  DEFAULT_LEADER_ID,
  ImApprovals,
  imError,
  normalizeExecutionContext,
} from "./XtworkImSecurity.ts";
import {
  XtworkIm,
  resolveXtworkNavigatorCallerRole,
  route as xtworkImRoute,
  setActiveXtworkPolicyHook,
} from "./XtworkImService.ts";
import { makeLeaderStore } from "./XtworkLeaderStore.ts";
import { makeLeaderTaskQueue } from "./XtworkLeaderTaskQueue.ts";
import {
  deriveContinueDispatchIds,
  makeLeaderWorkThreads,
  parseRelativeDeliverablePath,
} from "./XtworkLeaderWorkThreads.ts";
import {
  makeLeaderTaskProjection,
  type WorkCardSseEvent,
} from "./XtworkLeaderTaskProjection.ts";

const nodeFsp = process.getBuiltinModule("node:fs/promises") as {
  readonly mkdir: (path: string, opts?: { readonly recursive?: boolean }) => Promise<string | undefined>;
  readonly mkdtemp: (prefix: string) => Promise<string>;
  readonly rm: (path: string, opts?: { readonly recursive?: boolean; readonly force?: boolean }) => Promise<void>;
  readonly symlink: (target: string, path: string) => Promise<void>;
  readonly writeFile: (path: string, data: string, enc: "utf8") => Promise<void>;
};
const nodePath = process.getBuiltinModule("node:path") as {
  readonly join: (...paths: string[]) => string;
};
const mkdir = nodeFsp.mkdir;
const mkdtemp = nodeFsp.mkdtemp;
const rm = nodeFsp.rm;
const symlink = nodeFsp.symlink;
const writeFile = nodeFsp.writeFile;
const join = nodePath.join;

function makeTempSqliteLayer(dbPath: string) {
  return NodeSqliteClient.layer({ filename: dbPath }).pipe(Layer.provide(NodeServices.layer));
}

function makeFakeRuntime(options: {
  readonly realProjects: ReadonlyArray<{ readonly id: string; readonly title: string; readonly workspaceRoot: string }>;
  readonly scratchProjectId: string;
  readonly scratchRoot: string;
  readonly failScratchFolder?: boolean;
}) {
  const shells = new Map<
    string,
    {
      readonly id: string;
      readonly projectId: string;
      readonly title: string;
      readonly worktreePath: string | null;
      readonly deletedAt: string | null;
      readonly archivedAt: string | null;
    }
  >();
  const runsByThread = new Map<
    string,
    Array<{ readonly id: RunId; readonly userMessageId: string; readonly status: string }>
  >();
  const launchCalls: ThreadLaunchInput[] = [];
  const folderCalls: Array<{ readonly projectId: string; readonly threadId: string; readonly text: string }> = [];
  let runSeq = 0;

  const projectMap = new Map<string, { readonly id: ProjectId; readonly title: string; readonly workspaceRoot: string }>();
  for (const p of options.realProjects) {
    projectMap.set(p.id, { id: ProjectId.make(p.id), title: p.title, workspaceRoot: p.workspaceRoot });
  }
  projectMap.set(options.scratchProjectId, {
    id: ProjectId.make(options.scratchProjectId),
    title: "No project",
    workspaceRoot: options.scratchRoot,
  });

  const registerThread = (input: {
    readonly id: string;
    readonly projectId: string;
    readonly title: string;
    readonly worktreePath?: string | null;
    readonly runs?: ReadonlyArray<{ readonly id: RunId; readonly userMessageId: string; readonly status: string }>;
  }) => {
    shells.set(input.id, {
      id: input.id,
      projectId: input.projectId,
      title: input.title,
      worktreePath: input.worktreePath ?? null,
      deletedAt: null,
      archivedAt: null,
    });
    runsByThread.set(input.id, [...(input.runs ?? [])]);
  };

  const orchestrator = {
    getThreadShell: (threadId: ThreadId) => Effect.succeed(shells.get(threadId) ?? null),
    getThreadRecords: (threadId: ThreadId, kinds: readonly string[], opts?: { readonly runIds?: readonly RunId[] }) => {
      const allRuns = runsByThread.get(threadId) ?? [];
      const runs = kinds.includes("runs")
        ? allRuns.filter((r) => opts?.runIds === undefined || opts.runIds.includes(r.id))
        : [];
      return Effect.succeed({ runs, messages: [] });
    },
    dispatch: () => Effect.succeed({ storedEvents: [] }),
  };

  const projects = {
    ensureScratchProject: Effect.succeed({ projectId: ProjectId.make(options.scratchProjectId) }),
    isScratchProject: (projectId: ProjectId) => Effect.succeed(projectId === options.scratchProjectId),
    folderForThread: (input: { readonly projectId: ProjectId; readonly threadId: ThreadId; readonly text: string }) =>
      Effect.gen(function* () {
        folderCalls.push({ projectId: input.projectId, threadId: input.threadId, text: input.text });
        if (options.failScratchFolder) {
          return Option.none<string>();
        }
        const dir = join(options.scratchRoot, input.threadId);
        yield* Effect.promise(() => mkdir(dir, { recursive: true }));
        return Option.some(dir);
      }),
  };

  const projectService = {
    snapshot: Effect.succeed({
      snapshotSequence: 1,
      projects: [...projectMap.values()],
    }),
    getById: (projectId: ProjectId) => {
      const hit = projectMap.get(projectId);
      return Effect.succeed(hit ? Option.some(hit) : Option.none());
    },
  };

  const threadLaunch = {
    launch: (input: ThreadLaunchInput) =>
      Effect.sync(() => {
        launchCalls.push(input);
        const tid = input.threadId ?? ThreadId.make(`generated-${launchCalls.length}`);
        const worktreePath =
          input.workspaceStrategy.type === "existing_worktree"
            ? input.workspaceStrategy.worktreePath
            : null;
        runSeq += 1;
        const runId = RunId.make(`run-work-${runSeq}`);
        registerThread({
          id: tid,
          projectId: input.projectId,
          title: input.title,
          worktreePath,
          runs: [
            {
              id: runId,
              userMessageId: input.initialMessage?.messageId ?? `msg-${runSeq}`,
              status: "running",
            },
          ],
        });
        return {
          threadId: tid,
          resumed: false,
          projection: {
            thread: {
              id: tid,
              projectId: input.projectId,
              activeRunId: runId,
              latestRunId: runId,
              worktreePath,
            },
            runs: [{ id: runId, status: "running", userMessageId: input.initialMessage?.messageId ?? `msg-${runSeq}` }],
          },
        };
      }),
  };

  return {
    orchestrator,
    projects,
    projectService,
    threadLaunch,
    registerThread,
    launchCalls,
    folderCalls,
    shells,
    runsByThread,
  };
}

describe("Chief Navigator V1 Slice 2: real work-thread dispatch, incremental migration, and scoped MCP tools", () => {
  it("migrates legacy xtwork_leader_tasks idempotently and keeps hydrateRow pure on rollback", async () => {
    const dir = await mkdtemp(join(tmpdir(), "xtwork-slice2-migrate-"));
    try {
      const dbLayer = makeTempSqliteLayer(join(dir, "state.db"));
      await Effect.runPromise(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`CREATE TABLE xtwork_leader_tasks (
            id TEXT PRIMARY KEY,
            leader_id TEXT NOT NULL,
            todo_item_id TEXT,
            title TEXT NOT NULL,
            description TEXT NOT NULL DEFAULT '',
            project_id TEXT,
            status TEXT NOT NULL DEFAULT 'queued',
            tags_json TEXT NOT NULL DEFAULT '[]',
            blocked_reason TEXT,
            result_summary TEXT,
            handoff_note TEXT,
            handoff_from_leader_id TEXT,
            thread_id TEXT,
            run_id TEXT,
            attempt_count INTEGER NOT NULL DEFAULT 0,
            max_attempts INTEGER NOT NULL DEFAULT 5,
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL,
            started_at INTEGER,
            completed_at INTEGER
          )`;
          yield* sql`INSERT INTO xtwork_leader_tasks (
            id, leader_id, title, description, status, tags_json, thread_id, created_at, updated_at
          ) VALUES (
            ${"legacy-task-1"}, ${DEFAULT_LEADER_ID}, ${"旧版后台任务"}, ${"描述"}, ${"done"}, ${'["legacy"]'}, ${"xtwork-task-legacy-1"}, ${1000}, ${2000}
          )`;

          const leaders = yield* makeLeaderStore();
          yield* leaders.ensureDefaultLeader();
          const queue1 = yield* makeLeaderTaskQueue({ leaders });
          const migrated = (yield* queue1.getTask("legacy-task-1"))!;
          expect(migrated.originLeaderId).toBeNull();
          expect(migrated.originThreadId).toBeNull();
          expect(migrated.dispatchGroupId).toBeNull();
          expect(migrated.workspaceMode).toBe("write");
          expect(migrated.deliverables).toEqual([]);
          expect(migrated.lastProjectedSeq).toBe(0);
          expect(migrated.revision).toBe(0);

          const rolledBack = yield* sql
            .withTransaction(
              Effect.gen(function* () {
                const [row] = yield* sql<{ readonly id: string }>`
                  INSERT INTO xtwork_leader_tasks (
                    id, leader_id, title, thread_id, origin_leader_id, origin_thread_id, created_at, updated_at
                  ) VALUES (
                    ${"rolled-back-wt"}, ${DEFAULT_LEADER_ID}, ${"回滚任务"}, ${"xtwork-work-rolled-back"},
                    ${DEFAULT_LEADER_ID}, ${"xtwork-leader-origin"}, ${3000}, ${3000}
                  )
                  RETURNING id
                `;
                expect(row?.id).toBe("rolled-back-wt");
                const readInside = yield* queue1.getTask("rolled-back-wt");
                expect(readInside?.threadId).toBe("xtwork-work-rolled-back");
                return yield* imError("force-rollback");
              }),
            )
            .pipe(Effect.result);
          expect(rolledBack._tag).toBe("Failure");
          expect(queue1.getTaskBindingByThreadSync("xtwork-work-rolled-back")).toBeUndefined();

          const queue2 = yield* makeLeaderTaskQueue({ leaders });
          expect((yield* queue2.getTask("legacy-task-1"))?.title).toBe("旧版后台任务");
        }).pipe(Effect.provide(dbLayer)),
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("dispatches real work threads idempotently, rejects hash conflicts, binds specialists directly, and isolates scratch folders", async () => {
    const dir = await mkdtemp(join(tmpdir(), "xtwork-slice2-dispatch-"));
    const projWebDir = join(dir, "proj-web");
    const projApiDir = join(dir, "proj-api");
    const scratchRoot = join(dir, "scratch");
    await mkdir(projWebDir, { recursive: true });
    await mkdir(projApiDir, { recursive: true });
    await mkdir(scratchRoot, { recursive: true });

    try {
      const dbLayer = makeTempSqliteLayer(join(dir, "state.db"));
      const rt = makeFakeRuntime({
        realProjects: [
          { id: "proj-web", title: "官网项目", workspaceRoot: projWebDir },
          { id: "proj-api", title: "接口项目", workspaceRoot: projApiDir },
        ],
        scratchProjectId: "proj-internal-scratch",
        scratchRoot,
      });

      await Effect.runPromise(
        Effect.gen(function* () {
          const leaders = yield* makeLeaderStore();
          const chiefRes = yield* leaders.createPrimaryLeader({
            clientRequestId: "chief-init-1",
            name: "小瞳总主管",
            role: "统筹任务",
          });
          const chiefThreadId = ThreadId.make("xtwork-leader-chief-1");
          yield* leaders.updateLeader(chiefRes.leader.id, { pinnedThreadId: chiefThreadId });

          const designer = yield* leaders.createLeader({
            name: "设计领航员",
            role: "负责视觉和首屏布局",
            defaultProjectId: "proj-web",
          });
          const designerThreadId = ThreadId.make("xtwork-leader-design-1");
          yield* leaders.updateLeader(designer.id, { pinnedThreadId: designerThreadId });

          const restrictedNav = yield* leaders.createLeader({
            name: "受限领航员",
            role: "仅限接口项目",
            awarenessScope: { kind: "projects", projectIds: ["proj-api"] },
          });
          const noneNav = yield* leaders.createLeader({
            name: "禁用本地领航员",
            role: "仅限聊天",
            awarenessScope: { kind: "none", projectIds: [] },
          });

          const chiefRunId = RunId.make("run-chief-1");
          rt.registerThread({
            id: chiefThreadId,
            projectId: "proj-internal-scratch",
            title: "小瞳总主管",
            runs: [{ id: chiefRunId, userMessageId: "msg-user-origin-1", status: "running" }],
          });

          const taskQueue = yield* makeLeaderTaskQueue({
            leaders,
            orchestrator: rt.orchestrator as never,
            projects: rt.projects as never,
          });
          const workThreads = yield* makeLeaderWorkThreads({
            leaders,
            taskQueue,
            orchestrator: rt.orchestrator as never,
            threadLaunch: rt.threadLaunch as never,
            projects: rt.projects as never,
            projectService: rt.projectService as never,
          });
          const mcpService = {
            leaders,
            taskQueue,
            workThreads,
            orchestrator: rt.orchestrator as never,
          };
          const chiefCaller = {
            threadId: chiefThreadId,
            runId: chiefRunId,
            providerSessionId: "ps-chief-1",
            requireProviderSession: true,
          };

          const wsAll = (yield* runNavigatorTaskTool(
            mcpService,
            chiefCaller,
            "navigator__workspace_list",
            {},
          )) as {
            projects: Array<{ id: string; title: string }>;
            navigators: Array<{ id: string; name: string }>;
            defaultProjectId: string | null;
            noProjectAllowed: boolean;
          };
          expect(wsAll.projects.map((p) => p.id)).toEqual(["proj-web", "proj-api"]);
          expect(JSON.stringify(wsAll)).not.toContain("proj-internal-scratch");
          expect(JSON.stringify(wsAll)).not.toContain(projWebDir);
          expect(wsAll.noProjectAllowed).toBe(true);
          expect(wsAll.defaultProjectId).toBeNull();
          expect(wsAll.navigators.some((n) => n.id === designer.id)).toBe(true);

          const wsRestricted = (yield* runNavigatorTaskTool(
            mcpService,
            chiefCaller,
            "navigator__workspace_list",
            { assigneeLeaderId: restrictedNav.id },
          )) as unknown as {
            projects: Array<{ id: string; title: string }>;
            noProjectAllowed: boolean;
          };
          expect(wsRestricted.projects.map((p) => p.id)).toEqual(["proj-api"]);
          expect(wsRestricted.noProjectAllowed).toBe(false);

          const wsNone = (yield* runNavigatorTaskTool(
            mcpService,
            chiefCaller,
            "navigator__workspace_list",
            { assigneeLeaderId: noneNav.id },
          )) as unknown as {
            projects: Array<{ id: string; title: string }>;
            noProjectAllowed: boolean;
          };
          expect(wsNone.projects).toEqual([]);
          expect(wsNone.noProjectAllowed).toBe(false);

          const dispatched = (yield* runNavigatorTaskTool(
            mcpService,
            chiefCaller,
            "navigator__task_dispatch",
            {
              clientRequestId: "req-group-1",
              items: [
                {
                  title: "首页改版",
                  description: "优化首屏视觉层次",
                  assigneeLeaderId: designer.id,
                },
                {
                  title: "整理竞品资料 A",
                  description: "输出竞品对比文档 A",
                  projectId: null,
                  workspaceMode: "write",
                },
                {
                  title: "检查构建配置",
                  description: "只读检查构建脚本",
                  projectId: "proj-api",
                  workspaceMode: "read",
                },
              ],
            },
          )) as {
            dispatchGroupId: string;
            tasks: Array<{ taskId: string; threadId: string; status: string }>;
          };
          expect(dispatched.tasks).toHaveLength(3);
          expect(rt.launchCalls).toHaveLength(3);

          const taskDesign = (yield* taskQueue.getTask(dispatched.tasks[0]!.taskId))!;
          const taskScratch = (yield* taskQueue.getTask(dispatched.tasks[1]!.taskId))!;
          const taskRead = (yield* taskQueue.getTask(dispatched.tasks[2]!.taskId))!;

          expect(taskDesign.leaderId).toBe(designer.id);
          expect(taskDesign.projectId).toBe("proj-web");
          expect(taskDesign.originLeaderId).toBe(chiefRes.leader.id);
          expect(taskDesign.originThreadId).toBe(chiefThreadId);
          expect(taskDesign.originRunId).toBe(chiefRunId);
          expect(taskDesign.originRequestMessageId).toBe("msg-user-origin-1");
          expect(rt.launchCalls[0]!.projectId).toBe("proj-web");
          expect(rt.launchCalls[0]!.workspaceStrategy).toEqual({ type: "root" });

          expect(taskScratch.leaderId).toBe(chiefRes.leader.id);
          expect(taskScratch.projectId).toBeNull();
          expect(rt.launchCalls[1]!.projectId).toBe("proj-internal-scratch");
          expect(rt.launchCalls[1]!.workspaceStrategy).toEqual({
            type: "existing_worktree",
            worktreePath: join(scratchRoot, taskScratch.threadId!),
          });
          expect(rt.folderCalls).toHaveLength(1);

          expect(taskRead.projectId).toBe("proj-api");
          expect(taskRead.workspaceMode).toBe("read");

          const legacyHandoffDenied = yield* taskQueue
            .handoffTask({
              taskId: taskDesign.id,
              toLeaderId: chiefRes.leader.id,
              actor: "user",
            })
            .pipe(Effect.result);
          expect(legacyHandoffDenied._tag).toBe("Failure");
          if (legacyHandoffDenied._tag === "Failure") {
            expect(imError(legacyHandoffDenied.failure).code).toBe("WORK_THREAD_HANDOFF_FORBIDDEN");
          }

          const replayed = (yield* runNavigatorTaskTool(
            mcpService,
            chiefCaller,
            "navigator__task_dispatch",
            {
              clientRequestId: "req-group-1",
              items: [
                {
                  title: "首页改版",
                  description: "优化首屏视觉层次",
                  assigneeLeaderId: designer.id,
                },
                {
                  title: "整理竞品资料 A",
                  description: "输出竞品对比文档 A",
                  projectId: null,
                  workspaceMode: "write",
                },
                {
                  title: "检查构建配置",
                  description: "只读检查构建脚本",
                  projectId: "proj-api",
                  workspaceMode: "read",
                },
              ],
            },
          )) as {
            dispatchGroupId: string;
            tasks: Array<{ taskId: string; threadId: string; status: string }>;
          };
          expect(replayed.dispatchGroupId).toBe(dispatched.dispatchGroupId);
          expect(replayed.tasks.map((t) => t.taskId)).toEqual(dispatched.tasks.map((t) => t.taskId));
          expect(replayed.tasks.map((t) => t.threadId)).toEqual(dispatched.tasks.map((t) => t.threadId));
          expect(rt.launchCalls).toHaveLength(3);

          const hashConflict = yield* runNavigatorTaskTool(
            mcpService,
            chiefCaller,
            "navigator__task_dispatch",
            {
              clientRequestId: "req-group-1",
              items: [
                {
                  title: "完全不同的任务",
                  description: "篡改了内容",
                  projectId: "proj-api",
                },
              ],
            },
          ).pipe(Effect.result);
          expect(hashConflict._tag).toBe("Failure");
          if (hashConflict._tag === "Failure") {
            expect(imError(hashConflict.failure).code).toBe("DISPATCH_HASH_CONFLICT");
          }

          const missingProjectErr = yield* runNavigatorTaskTool(
            mcpService,
            chiefCaller,
            "navigator__task_dispatch",
            {
              clientRequestId: "req-missing-proj",
              items: [{ title: "不存在项目", description: "测试", projectId: "proj-does-not-exist" }],
            },
          ).pipe(Effect.result);
          expect(missingProjectErr._tag).toBe("Failure");
          if (missingProjectErr._tag === "Failure") {
            expect(imError(missingProjectErr.failure).code).toBe("PROJECT_NOT_FOUND");
          }

          const scratchAsExplicitErr = yield* runNavigatorTaskTool(
            mcpService,
            chiefCaller,
            "navigator__task_dispatch",
            {
              clientRequestId: "req-scratch-explicit",
              items: [{ title: "指定内部scratch", description: "测试", projectId: "proj-internal-scratch" }],
            },
          ).pipe(Effect.result);
          expect(scratchAsExplicitErr._tag).toBe("Failure");

          const unauthProjectErr = yield* runNavigatorTaskTool(
            mcpService,
            chiefCaller,
            "navigator__task_dispatch",
            {
              clientRequestId: "req-unauth-proj",
              items: [
                {
                  title: "越权访问项目",
                  description: "测试",
                  projectId: "proj-web",
                  assigneeLeaderId: restrictedNav.id,
                },
              ],
            },
          ).pipe(Effect.result);
          expect(unauthProjectErr._tag).toBe("Failure");
          if (unauthProjectErr._tag === "Failure") {
            expect(imError(unauthProjectErr.failure).code).toBe("PROJECT_UNAUTHORIZED");
          }

          const unauthNoProjectErr = yield* runNavigatorTaskTool(
            mcpService,
            chiefCaller,
            "navigator__task_dispatch",
            {
              clientRequestId: "req-unauth-noproj",
              items: [
                {
                  title: "越权无项目",
                  description: "测试",
                  projectId: null,
                  assigneeLeaderId: restrictedNav.id,
                },
              ],
            },
          ).pipe(Effect.result);
          expect(unauthNoProjectErr._tag).toBe("Failure");
          if (unauthNoProjectErr._tag === "Failure") {
            expect(imError(unauthNoProjectErr.failure).code).toBe("PROJECT_UNAUTHORIZED");
          }

          const statusForChief = (yield* runNavigatorTaskTool(
            mcpService,
            chiefCaller,
            "navigator__task_status",
            { dispatchGroupId: dispatched.dispatchGroupId },
          )) as { tasks: Array<{ taskId: string }> };
          expect(statusForChief.tasks).toHaveLength(3);

          const injectedOriginRejected = yield* runNavigatorTaskTool(
            mcpService,
            chiefCaller,
            "navigator__task_status",
            { originLeaderId: designer.id },
          ).pipe(Effect.result);
          expect(injectedOriginRejected._tag).toBe("Failure");

          const chiefUpdateDenied = yield* runNavigatorTaskTool(
            mcpService,
            chiefCaller,
            "navigator__task_update",
            { taskId: taskDesign.id, outcomeKind: "completed", resultSummary: "chief cannot update" },
          ).pipe(Effect.result);
          expect(chiefUpdateDenied._tag).toBe("Failure");

          const workCaller = {
            threadId: taskScratch.threadId!,
            runId: taskScratch.runId!,
            providerSessionId: "ps-work-1",
            requireProviderSession: true,
          };

          const workDispatchDenied = yield* runNavigatorTaskTool(
            mcpService,
            workCaller,
            "navigator__task_dispatch",
            {
              clientRequestId: "recursive-req",
              items: [{ title: "递归", description: "禁止" }],
            },
          ).pipe(Effect.result);
          expect(workDispatchDenied._tag).toBe("Failure");

          const workOtherStatusDenied = yield* runNavigatorTaskTool(
            mcpService,
            workCaller,
            "navigator__task_status",
            { taskId: taskDesign.id },
          ).pipe(Effect.result);
          expect(workOtherStatusDenied._tag).toBe("Failure");

          const workOwnStatus = (yield* runNavigatorTaskTool(
            mcpService,
            workCaller,
            "navigator__task_status",
            {},
          )) as { tasks: Array<{ taskId: string }> };
          expect(workOwnStatus.tasks.map((t) => t.taskId)).toEqual([taskScratch.id]);

          const staleRunDenied = yield* runNavigatorTaskTool(
            mcpService,
            { ...workCaller, runId: "run-stale-999" },
            "navigator__task_update",
            { taskId: taskScratch.id, outcomeKind: "completed", resultSummary: "stale" },
          ).pipe(Effect.result);
          expect(staleRunDenied._tag).toBe("Failure");

          const scratchWorkDir = join(scratchRoot, taskScratch.threadId!);
          const outsideFile = join(dir, "secret.txt");
          yield* Effect.promise(() => writeFile(outsideFile, "secret", "utf8"));
          yield* Effect.promise(() => writeFile(join(scratchWorkDir, "report.md"), "# ok", "utf8"));
          yield* Effect.promise(() => symlink(outsideFile, join(scratchWorkDir, "escape.md")));

          const absDeliverableDenied = yield* runNavigatorTaskTool(
            mcpService,
            workCaller,
            "navigator__task_update",
            {
              taskId: taskScratch.id,
              deliverables: [{ path: "/etc/passwd", title: "非法绝对路径" }],
            },
          ).pipe(Effect.result);
          expect(absDeliverableDenied._tag).toBe("Failure");

          const traversalDenied = yield* runNavigatorTaskTool(
            mcpService,
            workCaller,
            "navigator__task_update",
            {
              taskId: taskScratch.id,
              deliverables: [{ path: "../secret.txt", title: "越界路径" }],
            },
          ).pipe(Effect.result);
          expect(traversalDenied._tag).toBe("Failure");

          const symlinkEscapeDenied = yield* runNavigatorTaskTool(
            mcpService,
            workCaller,
            "navigator__task_update",
            {
              taskId: taskScratch.id,
              deliverables: [{ path: "escape.md", title: "符号链接越界" }],
            },
          ).pipe(Effect.result);
          expect(symlinkEscapeDenied._tag).toBe("Failure");

          const validWorkUpdate = (yield* runNavigatorTaskTool(
            mcpService,
            workCaller,
            "navigator__task_update",
            {
              taskId: taskScratch.id,
              status: "done",
              outcomeKind: "completed",
              resultSummary: "已生成竞品分析.md",
              deliverables: [{ path: "report.md", title: "竞品分析" }],
            },
          )) as { updated: boolean; task: { status: string; outcomeKind: string; deliverables: Array<{ path: string; title: string }> } };
          expect(validWorkUpdate.updated).toBe(true);
          expect(validWorkUpdate.task.status).toBe("in_progress");
          expect(validWorkUpdate.task.outcomeKind).toBe("completed");
          expect(validWorkUpdate.task.deliverables).toEqual([{ path: "report.md", title: "竞品分析" }]);

          const specialistDispatchDenied = yield* runNavigatorTaskTool(
            mcpService,
            { threadId: designerThreadId, runId: "run-des-1", providerSessionId: "ps-des-1", requireProviderSession: true },
            "navigator__task_dispatch",
            { clientRequestId: "spec-req", items: [{ title: "专项派单", description: "禁止" }] },
          ).pipe(Effect.result);
          expect(specialistDispatchDenied._tag).toBe("Failure");

          const specialistUpdateWorkDenied = yield* runNavigatorTaskTool(
            mcpService,
            { threadId: designerThreadId, runId: "run-des-1", providerSessionId: "ps-des-1", requireProviderSession: true },
            "navigator__task_update",
            { taskId: taskDesign.id, resultSummary: "cannot mutate work thread from pinned chat" },
          ).pipe(Effect.result);
          expect(specialistUpdateWorkDenied._tag).toBe("Failure");

          const externalDenied = yield* runNavigatorTaskTool(
            mcpService,
            { ...chiefCaller, client: { sessionId: "ext-1", label: "External", access: "full-access" } },
            "navigator__workspace_list",
            {},
          ).pipe(Effect.result);
          expect(externalDenied._tag).toBe("Failure");

          const missingSessionDenied = yield* runNavigatorTaskTool(
            mcpService,
            { threadId: chiefThreadId, runId: chiefRunId },
            "navigator__workspace_list",
            {},
          ).pipe(Effect.result);
          expect(missingSessionDenied._tag).toBe("Failure");

          const imCtx = normalizeExecutionContext({
            source: "im",
            leaderId: DEFAULT_LEADER_ID,
            connectionId: "conn-1",
            chatId: "chat-1",
            chatKind: "dm",
            senderRole: "owner",
            replyAudience: "owner_dm",
            isolatedWorkspaceRoot: dir,
            companionScope: "private",
          });
          yield* leaders.persistPolicyBeforeLaunch({
            commandId: "cmd-im-derived",
            threadId: "derived-protected-thread-1",
            context: imCtx,
          });

          const protectedDenied = yield* runNavigatorTaskTool(
            mcpService,
            { threadId: "derived-protected-thread-1", runId: "run-im-1", providerSessionId: "ps-im-1" },
            "navigator__workspace_list",
            {},
          ).pipe(Effect.result);
          expect(protectedDenied._tag).toBe("Failure");

          setActiveXtworkPolicyHook({
            isProtectedThread: leaders.isProtectedThreadSync,
            resolveNavigatorCallerRole: (inv) => {
              if (!inv || inv.client !== undefined) return "external";
              const tid = inv.thread?.threadId;
              const psid = inv.thread?.providerSessionId;
              if (!tid || !psid) return "external";
              if (inv.imExecution !== undefined || leaders.isProtectedThreadSync(tid)) return "protected";
              const b = taskQueue.getTaskBindingByThreadSync(tid);
              if (b) return b.isWorkThread ? "work_thread" : "legacy_task_thread";
              const p = leaders.getLeaderByPinnedThreadSync(tid);
              if (p) return leaders.getPrimaryLeaderIdSync() === p.id ? "primary_navigator" : "specialist_navigator";
              return "ordinary";
            },
            resolveProviderPolicy: leaders.resolveProviderPolicySync,
            hasPersistedRunPolicy: leaders.hasRunPolicySync,
            bindRunPolicyInTxn: (c, t, r) => leaders.bindRunPolicySql(c, t, r).pipe(Effect.mapError(imError)),
            publishBoundRunPolicySync: leaders.publishBoundRunPolicySync,
            recordNativeThreadPolicy: (t, n, d) => leaders.recordNativeThreadPolicy(t, n, d).pipe(Effect.mapError(imError)),
            getProtectedContext: leaders.getProtectedContextSync,
          });
          try {
            expect(resolveXtworkNavigatorCallerRole({ thread: { threadId: chiefThreadId, providerSessionId: "ps-1" } })).toBe("primary_navigator");
            expect(resolveXtworkNavigatorCallerRole({ thread: { threadId: taskDesign.threadId!, providerSessionId: "ps-2" } })).toBe("work_thread");
            expect(resolveXtworkNavigatorCallerRole({ thread: { threadId: designerThreadId, providerSessionId: "ps-3" } })).toBe("specialist_navigator");
            expect(resolveXtworkNavigatorCallerRole({ thread: { threadId: "xtwork-leader-spoofed-prefix", providerSessionId: "ps-4" } })).toBe("ordinary");
            expect(resolveXtworkNavigatorCallerRole({ thread: { threadId: "xtwork-task-spoofed-prefix", providerSessionId: "ps-5" } })).toBe("ordinary");
            expect(resolveXtworkNavigatorCallerRole({ thread: { threadId: "derived-protected-thread-1", providerSessionId: "ps-6" } })).toBe("protected");
            expect(resolveXtworkNavigatorCallerRole({ thread: { threadId: chiefThreadId, providerSessionId: "ps-1" }, client: { sessionId: "ext" } })).toBe("external");
            expect(resolveXtworkNavigatorCallerRole({ thread: { threadId: chiefThreadId } })).toBe("external");
          } finally {
            setActiveXtworkPolicyHook(undefined);
          }
        }).pipe(Effect.provide(dbLayer)),
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("refuses to launch No-project work thread into shared scratch root when folderForThread fails", async () => {
    const dir = await mkdtemp(join(tmpdir(), "xtwork-slice2-scratch-fail-"));
    try {
      const dbLayer = makeTempSqliteLayer(join(dir, "state.db"));
      const rt = makeFakeRuntime({
        realProjects: [],
        scratchProjectId: "proj-internal-scratch",
        scratchRoot: join(dir, "scratch"),
        failScratchFolder: true,
      });

      await Effect.runPromise(
        Effect.gen(function* () {
          const leaders = yield* makeLeaderStore();
          const chief = yield* leaders.createPrimaryLeader({
            clientRequestId: "chief-sf-1",
            name: "小瞳",
          });
          const chiefThreadId = ThreadId.make("xtwork-leader-sf-1");
          const chiefRunId = RunId.make("run-sf-1");
          yield* leaders.updateLeader(chief.leader.id, { pinnedThreadId: chiefThreadId });
          rt.registerThread({
            id: chiefThreadId,
            projectId: "proj-internal-scratch",
            title: "小瞳",
            runs: [{ id: chiefRunId, userMessageId: "msg-sf-1", status: "running" }],
          });

          const taskQueue = yield* makeLeaderTaskQueue({
            leaders,
            orchestrator: rt.orchestrator as never,
            projects: rt.projects as never,
          });
          const workThreads = yield* makeLeaderWorkThreads({
            leaders,
            taskQueue,
            orchestrator: rt.orchestrator as never,
            threadLaunch: rt.threadLaunch as never,
            projects: rt.projects as never,
            projectService: rt.projectService as never,
          });

          const failed = yield* workThreads
            .dispatchGroup({
              origin: {
                leaderId: chief.leader.id,
                threadId: chiefThreadId,
                runId: chiefRunId,
                providerSessionId: "ps-sf-1",
              },
              clientRequestId: "req-sf-1",
              items: [{ title: "无项目失败测试", description: "不应退回共享目录", projectId: null }],
            })
            .pipe(Effect.result);

          expect(failed._tag).toBe("Failure");
          if (failed._tag === "Failure") {
            expect(imError(failed.failure).code).toBe("SCRATCH_FOLDER_UNAVAILABLE");
          }
          expect(rt.launchCalls).toHaveLength(0);
          const tasks = yield* taskQueue.listTasks({ originThreadId: chiefThreadId });
          expect(tasks).toHaveLength(1);
          expect(tasks[0]!.status).toBe("blocked");
          expect(tasks[0]!.outcomeKind).toBe("failed");
        }).pipe(Effect.provide(dbLayer)),
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("validates relative deliverable paths strictly", () => {
    expect(parseRelativeDeliverablePath("docs/analysis.md")).toBe("docs/analysis.md");
    expect(() => parseRelativeDeliverablePath("/abs/path.md")).toThrow();
    expect(() => parseRelativeDeliverablePath("../outside.md")).toThrow();
    expect(() => parseRelativeDeliverablePath("~/home.md")).toThrow();
    expect(() => parseRelativeDeliverablePath("a/\0b.md")).toThrow();
    expect(() => parseRelativeDeliverablePath("   ")).toThrow();
  });

  it("refreshes trusted MCP run binding on Turn 2 of reused local Chief and work-thread sessions", async () => {
    const dir = await mkdtemp(join(tmpdir(), "xtwork-reused-session-turn2-"));
    try {
      const projA = join(dir, "proj-a");
      const scratchRoot = join(dir, "scratch");
      await mkdir(projA, { recursive: true });
      await mkdir(scratchRoot, { recursive: true });

      const piDriver = ProviderDriverKind.make("pi");
      const piInstanceId = ProviderInstanceId.make("xtworkPi");
      const modelSelection = { instanceId: piInstanceId, model: "xtwork/standard" };
      const capabilities: OrchestrationV2ProviderCapabilities = {
        ...CodexProviderCapabilitiesV2,
        sessions: {
          ...CodexProviderCapabilitiesV2.sessions,
          supportsMultipleProviderThreadsPerSession: false,
        },
      };

      const openedSessionIds: string[] = [];
      const startedTurns: Array<{ readonly threadId: string; readonly runId: string }> = [];
      const fakeAdapter = ProviderAdapter.ProviderAdapterV2.of({
        driver: piDriver,
        instanceId: piInstanceId,
        getCapabilities: () => Effect.succeed(capabilities),
        planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
        openSession: (input) =>
          Effect.gen(function* () {
            openedSessionIds.push(`${input.threadId}:${input.providerSessionId}`);
            const openedAt = yield* DateTime.now;
            const session: OrchestrationV2ProviderSession = {
              id: input.providerSessionId,
              driver: piDriver,
              providerInstanceId: piInstanceId,
              status: "ready",
              cwd: input.runtimePolicy.cwd ?? scratchRoot,
              model: modelSelection.model,
              capabilities,
              createdAt: openedAt,
              updatedAt: openedAt,
              lastError: null,
            };
            return {
              driver: piDriver,
              instanceId: piInstanceId,
              providerSessionId: input.providerSessionId,
              get providerSession() {
                return session;
              },
              events: Stream.never,
              ensureThread: () => Effect.die("ensureThread unused"),
              resumeThread: (threadInput) => Effect.succeed(threadInput.providerThread),
              startTurn: (turnInput) =>
                Effect.sync(() => {
                  startedTurns.push({ threadId: turnInput.threadId, runId: turnInput.runId });
                }),
              interruptTurn: () => Effect.void,
              steerTurn: () => Effect.void,
              unloadThread: () => Effect.void,
              respondToRuntimeRequest: () => Effect.void,
              readThreadSnapshot: () => Effect.die("readThreadSnapshot unused"),
              rollbackThread: () => Effect.die("rollbackThread unused"),
              forkThread: () => Effect.die("forkThread unused"),
            } satisfies ProviderAdapter.ProviderAdapterV2SessionRuntime;
          }),
      });

      const fakeHttpServer = HttpServer.HttpServer.of({
        address: NetAddress.inetAddressFromIpStringUnsafe("127.0.0.1", 43124),
        serve: (() => Effect.void) as HttpServer.HttpServer["Service"]["serve"],
      });
      const fakeEnvironment = ServerEnvironment.ServerEnvironment.of({
        getEnvironmentId: Effect.succeed(EnvironmentId.make("env-turn2-test")),
        getDescriptor: Effect.die("unused"),
      });

      const dbLayer = SqlitePersistence.layerMemory;
      const storesLayer = Layer.merge(EventStore.layer, ProjectionStore.layer).pipe(
        Layer.provide(dbLayer),
      );
      const sinkLayer = EventSink.layer.pipe(
        Layer.provide(Layer.mergeAll(storesLayer, dbLayer)),
      );
      const mcpRegistryLayer = Layer.effect(
        McpSessionRegistry.McpSessionRegistry,
        McpSessionRegistry.__testing.make(),
      ).pipe(
        Layer.provide(Layer.succeed(HttpServer.HttpServer, fakeHttpServer)),
        Layer.provide(Layer.succeed(ServerEnvironment.ServerEnvironment, fakeEnvironment)),
        Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      );
      const adapterRegistryLayer = ProviderAdapterRegistry.layerSingle(fakeAdapter);
      const eventIngestorLayer = ProviderEventIngestor.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
              getInstance: () => Effect.undefined,
            }),
            sinkLayer,
            IdAllocator.layer,
            storesLayer,
            ThreadCommandExecutor.layer,
            Layer.mock(GitVcsDriver.GitVcsDriver)({
              resolveBranchName: () => Effect.succeed(null),
            }),
          ),
        ),
      );
      const psmLayer = ProviderSessionManager.layerWithOptions({
        idleTimeoutMs: 60_000,
      }).pipe(
        Layer.provide(
          Layer.mergeAll(
            adapterRegistryLayer,
            McpProviderSessions.layer,
            CommandOutputHub.layer.pipe(Layer.provide(Layer.merge(sinkLayer, storesLayer))),
            sinkLayer,
            IdAllocator.layer,
            eventIngestorLayer,
            mcpRegistryLayer,
            storesLayer,
            ProviderInstallationGate.layer,
          ),
        ),
      );
      const testLayer = Layer.mergeAll(
        dbLayer,
        storesLayer,
        sinkLayer,
        IdAllocator.layer,
        mcpRegistryLayer,
        McpProviderSessions.layer,
        psmLayer,
      ).pipe(Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

      const rt = makeFakeRuntime({
        realProjects: [{ id: "proj-a", title: "Project A", workspaceRoot: projA }],
        scratchProjectId: "proj-scratch",
        scratchRoot,
      });

      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const psm = yield* ProviderSessionManager.ProviderSessionManagerV2;
            const mcpRegistry = yield* McpSessionRegistry.McpSessionRegistry;
            const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
            const idAllocator = yield* IdAllocator.IdAllocatorV2;
            const now = yield* DateTime.now;

            const leaders = yield* makeLeaderStore();
            const chief = yield* leaders.createPrimaryLeader({
              clientRequestId: "turn2-chief-1",
              name: "小瞳",
            });
            const chiefThreadId = ThreadId.make("xtwork-leader-turn2");
            const chiefRun1 = RunId.make("run-chief-1");
            const chiefRun2 = RunId.make("run-chief-2");
            yield* leaders.updateLeader(chief.leader.id, { pinnedThreadId: chiefThreadId });
            rt.registerThread({
              id: chiefThreadId,
              projectId: "proj-scratch",
              title: "小瞳",
              runs: [
                { id: chiefRun1, userMessageId: "msg-chief-1", status: "completed" },
                { id: chiefRun2, userMessageId: "msg-chief-2", status: "running" },
              ],
            });

            const taskQueue = yield* makeLeaderTaskQueue({
              leaders,
              orchestrator: rt.orchestrator as never,
              projects: rt.projects as never,
            });
            const workThreads = yield* makeLeaderWorkThreads({
              leaders,
              taskQueue,
              orchestrator: rt.orchestrator as never,
              threadLaunch: rt.threadLaunch as never,
              projects: rt.projects as never,
              projectService: rt.projectService as never,
            });

            yield* Effect.acquireRelease(
              Effect.sync(() => {
                setActiveXtworkPolicyHook({
                  isProtectedThread: leaders.isProtectedThreadSync,
                  resolveProviderPolicy: leaders.resolveProviderPolicySync,
                  hasPersistedRunPolicy: leaders.hasRunPolicySync,
                  bindRunPolicyInTxn: (c, t, r) =>
                    leaders.bindRunPolicySql(c, t, r).pipe(Effect.mapError(imError)),
                  publishBoundRunPolicySync: leaders.publishBoundRunPolicySync,
                  recordNativeThreadPolicy: (t, n, d) =>
                    leaders.recordNativeThreadPolicy(t, n, d).pipe(Effect.mapError(imError)),
                  getProtectedContext: leaders.getProtectedContextSync,
                });
              }),
              () => Effect.sync(() => setActiveXtworkPolicyHook(undefined)),
            );

            const chiefPsId = ProviderSessionId.make("ps-chief-turn2");
            const chiefProviderThread: OrchestrationV2ProviderThread = {
              id: idAllocator.derive.providerThread({ driver: piDriver, nativeThreadId: "native-chief" }),
              driver: piDriver,
              providerInstanceId: piInstanceId,
              providerSessionId: chiefPsId,
              appThreadId: chiefThreadId,
              ownerNodeId: null,
              nativeThreadRef: { driver: piDriver, nativeId: "native-chief", strength: "strong" },
              nativeConversationHeadRef: null,
              status: "idle",
              firstRunOrdinal: null,
              lastRunOrdinal: null,
              handoffIds: [],
              forkedFrom: null,
              createdAt: now,
              updatedAt: now,
            };

            const chiefSession1 = yield* psm.open({
              providerSessionId: chiefPsId,
              threadId: chiefThreadId,
              runId: chiefRun1,
              modelSelection,
              runtimePolicy: { cwd: scratchRoot, runtimeMode: "approval-required", interactionMode: "default" },
            });
            yield* chiefSession1.startTurn({
              threadId: chiefThreadId,
              providerThread: chiefProviderThread,
              runId: chiefRun1,
              runOrdinal: 1,
              attemptId: RunAttemptId.make("att-chief-1"),
              nodeId: NodeId.make("node-chief-1"),
              prompt: "Turn 1",
              modelSelection,
              runtimePolicy: { cwd: scratchRoot, runtimeMode: "approval-required", interactionMode: "default" },
              attachments: [],
            } as never);

            const chiefCred = yield* mcpSessions.read(chiefThreadId);
            expect(chiefCred).toBeDefined();
            const chiefRawToken = chiefCred!.authorizationHeader.replace(/^Bearer\s+/, "");
            const scopeAfterTurn1 = yield* mcpRegistry.resolve(chiefRawToken);
            expect(scopeAfterTurn1?.thread.runId).toBe(chiefRun1);

            const chiefSession2 = yield* psm.open({
              providerSessionId: chiefPsId,
              threadId: chiefThreadId,
              runId: chiefRun2,
              modelSelection,
              runtimePolicy: { cwd: scratchRoot, runtimeMode: "approval-required", interactionMode: "default" },
            });
            expect(openedSessionIds.filter((s) => s.startsWith(`${chiefThreadId}:`))).toHaveLength(1);
            yield* chiefSession2.startTurn({
              threadId: chiefThreadId,
              providerThread: chiefProviderThread,
              runId: chiefRun2,
              runOrdinal: 2,
              attemptId: RunAttemptId.make("att-chief-2"),
              nodeId: NodeId.make("node-chief-2"),
              prompt: "Turn 2 dispatch",
              modelSelection,
              runtimePolicy: { cwd: scratchRoot, runtimeMode: "approval-required", interactionMode: "default" },
              attachments: [],
            } as never);

            const scopeAfterTurn2 = yield* mcpRegistry.resolve(chiefRawToken);
            expect(scopeAfterTurn2?.thread.runId).toBe(chiefRun2);

            const mcpService = {
              leaders,
              taskQueue,
              workThreads,
              orchestrator: rt.orchestrator as never,
            };
            const dispatched = (yield* runNavigatorTaskTool(
              mcpService,
              {
                threadId: scopeAfterTurn2?.thread.threadId,
                runId: scopeAfterTurn2?.thread.runId,
                providerSessionId: scopeAfterTurn2?.thread.providerSessionId,
                requireProviderSession: true,
              },
              "navigator__task_dispatch",
              {
                clientRequestId: "turn2-dispatch-req",
                items: [{ title: "Turn 2 工作", description: "验证复用会话", projectId: "proj-a" }],
              },
            )) as { dispatchGroupId: string; tasks: Array<{ taskId: string; threadId: string }> };
            expect(dispatched.tasks).toHaveLength(1);

            const workTaskId = dispatched.tasks[0]!.taskId;
            const workThreadId = ThreadId.make(dispatched.tasks[0]!.threadId);
            const workRun1 = RunId.make("run-work-1");
            const workRun2 = RunId.make("run-work-turn2");
            rt.registerThread({
              id: workThreadId,
              projectId: "proj-a",
              title: "Turn 2 工作",
              runs: [
                { id: workRun1, userMessageId: "work-msg-1", status: "completed" },
                { id: workRun2, userMessageId: "work-msg-2", status: "running" },
              ],
            });
            const sql = yield* SqlClient.SqlClient;
            yield* sql`UPDATE xtwork_leader_tasks SET run_id = ${workRun2} WHERE id = ${workTaskId}`;

            const workPsId = ProviderSessionId.make("ps-work-turn2");
            const workProviderThread: OrchestrationV2ProviderThread = {
              id: idAllocator.derive.providerThread({ driver: piDriver, nativeThreadId: "native-work" }),
              driver: piDriver,
              providerInstanceId: piInstanceId,
              providerSessionId: workPsId,
              appThreadId: workThreadId,
              ownerNodeId: null,
              nativeThreadRef: { driver: piDriver, nativeId: "native-work", strength: "strong" },
              nativeConversationHeadRef: null,
              status: "idle",
              firstRunOrdinal: null,
              lastRunOrdinal: null,
              handoffIds: [],
              forkedFrom: null,
              createdAt: now,
              updatedAt: now,
            };

            const workSession1 = yield* psm.open({
              providerSessionId: workPsId,
              threadId: workThreadId,
              runId: workRun1,
              modelSelection,
              runtimePolicy: { cwd: projA, runtimeMode: "approval-required", interactionMode: "default" },
            });
            yield* workSession1.startTurn({
              threadId: workThreadId,
              providerThread: workProviderThread,
              runId: workRun1,
              runOrdinal: 1,
              attemptId: RunAttemptId.make("att-work-1"),
              nodeId: NodeId.make("node-work-1"),
              prompt: "Work Turn 1",
              modelSelection,
              runtimePolicy: { cwd: projA, runtimeMode: "approval-required", interactionMode: "default" },
              attachments: [],
            } as never);

            const workCred = yield* mcpSessions.read(workThreadId);
            const workRawToken = workCred!.authorizationHeader.replace(/^Bearer\s+/, "");
            expect((yield* mcpRegistry.resolve(workRawToken))?.thread.runId).toBe(workRun1);

            expect(openedSessionIds.filter((s) => s.startsWith(`${workThreadId}:`))).toHaveLength(1);
            yield* workSession1.startTurn({
              threadId: workThreadId,
              providerThread: workProviderThread,
              runId: workRun2,
              runOrdinal: 2,
              attemptId: RunAttemptId.make("att-work-2"),
              nodeId: NodeId.make("node-work-2"),
              prompt: "Work Turn 2",
              modelSelection,
              runtimePolicy: { cwd: projA, runtimeMode: "approval-required", interactionMode: "default" },
              attachments: [],
            } as never);

            const workScope2 = yield* mcpRegistry.resolve(workRawToken);
            expect(workScope2?.thread.runId).toBe(workRun2);
            const workUpdated = (yield* runNavigatorTaskTool(
              mcpService,
              {
                threadId: workScope2?.thread.threadId,
                runId: workScope2?.thread.runId,
                providerSessionId: workScope2?.thread.providerSessionId,
                requireProviderSession: true,
              },
              "navigator__task_update",
              {
                taskId: workTaskId,
                outcomeKind: "completed",
                resultSummary: "Turn 2 汇报成功",
              },
            )) as { updated: boolean; task: { resultSummary: string | null } };
            expect(workUpdated.updated).toBe(true);
            expect(workUpdated.task.resultSummary).toBe("Turn 2 汇报成功");
            expect(startedTurns).toHaveLength(4);
          }).pipe(Effect.provide(testLayer)),
        ),
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("handles concurrent cancel during batch launch atomically without launching cancelled item 2 or clobbering scheduler waiting state", async () => {
    const dir = await mkdtemp(join(tmpdir(), "xtwork-cancel-during-launch-"));
    try {
      const projA = join(dir, "proj-a");
      const projB = join(dir, "proj-b");
      await mkdir(projA, { recursive: true });
      await mkdir(projB, { recursive: true });
      const dbLayer = makeTempSqliteLayer(join(dir, "state.db"));
      const rt = makeFakeRuntime({
        realProjects: [
          { id: "proj-a", title: "Project A", workspaceRoot: projA },
          { id: "proj-b", title: "Project B", workspaceRoot: projB },
        ],
        scratchProjectId: "proj-scratch",
        scratchRoot: join(dir, "scratch"),
      });

      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            const leaders = yield* makeLeaderStore();
            const chief = yield* leaders.createPrimaryLeader({
              clientRequestId: "chief-cdl-1",
              name: "小瞳",
            });
            const chiefThreadId = ThreadId.make("xtwork-leader-cdl");
            const chiefRunId = RunId.make("run-cdl-1");
            yield* leaders.updateLeader(chief.leader.id, { pinnedThreadId: chiefThreadId });
            rt.registerThread({
              id: chiefThreadId,
              projectId: "proj-scratch",
              title: "小瞳",
              runs: [{ id: chiefRunId, userMessageId: "msg-cdl-1", status: "running" }],
            });

            const taskQueue = yield* makeLeaderTaskQueue({
              leaders,
              orchestrator: rt.orchestrator as never,
              projects: rt.projects as never,
            });
            const scheduler = yield* makeCheckoutScheduler({
              leaders,
              taskQueue,
              resolveCheckoutKey: () => Effect.succeed("/checkout/cdl"),
              inspectRunState: () => Effect.succeed({ runTerminal: false, hasRunningProviderTurn: true }),
            });

            let launchIndex = 0;
            const cancelledDuringLaunchCalls: Array<{ readonly taskId: string; readonly runId: string }> = [];
            const interceptingThreadLaunch = {
              launch: (input: ThreadLaunchInput) =>
                Effect.gen(function* () {
                  launchIndex += 1;
                  const result = yield* rt.threadLaunch.launch(input);
                  const allTasks = yield* taskQueue.listTasks({ originThreadId: chiefThreadId });
                  const sorted = [...allTasks].sort((a, b) => a.id.localeCompare(b.id));
                  if (launchIndex === 1) {
                    const item0 = sorted[0]!;
                    const item1 = sorted[1]!;
                    const item2 = sorted[2]!;
                    yield* scheduler.stopTask(item1.id, "user");
                    yield* sql`
                      UPDATE xtwork_leader_tasks
                      SET waiting_reason = 'checkout_busy',
                          revision = revision + 1
                      WHERE id = ${item0.id}
                    `;
                    expect(item2.status).toBe("queued");
                  } else if (launchIndex === 2) {
                    const item2 = sorted[2]!;
                    yield* scheduler.stopTask(item2.id, "user");
                  }
                  return result;
                }),
            };

            const workThreads = yield* makeLeaderWorkThreads({
              leaders,
              taskQueue,
              orchestrator: rt.orchestrator as never,
              threadLaunch: interceptingThreadLaunch as never,
              projects: rt.projects as never,
              projectService: rt.projectService as never,
              onWorkThreadCancelledDuringLaunch: ({ taskId, runId }) =>
                Effect.sync(() => {
                  cancelledDuringLaunchCalls.push({ taskId, runId });
                }),
            });

            const res = yield* workThreads.dispatchGroup({
              origin: {
                leaderId: chief.leader.id,
                threadId: chiefThreadId,
                runId: chiefRunId,
                providerSessionId: "ps-cdl",
              },
              clientRequestId: "req-cdl-batch",
              items: [
                { title: "任务 0", description: "scheduler sets checkout_busy", projectId: "proj-a" },
                { title: "任务 1", description: "cancelled while item 0 launches", projectId: "proj-b" },
                { title: "任务 2", description: "cancelled while itself launches", projectId: "proj-a" },
              ],
            });

            expect(rt.launchCalls.map((c) => c.title)).toEqual(["任务 0", "任务 2"]);
            expect(res.tasks[0]!.status).toBe("in_progress");
            expect(res.tasks[1]!.status).toBe("cancelled");
            expect(res.tasks[2]!.status).toBe("cancelled");

            const dbItem0 = (yield* taskQueue.getTask(res.tasks[0]!.taskId))!;
            expect(dbItem0.waitingReason).toBe("checkout_busy");
            expect(dbItem0.runId).toBeTruthy();

            const dbItem1 = (yield* taskQueue.getTask(res.tasks[1]!.taskId))!;
            expect(dbItem1.status).toBe("cancelled");
            expect(dbItem1.runId).toBeNull();

            const dbItem2 = (yield* taskQueue.getTask(res.tasks[2]!.taskId))!;
            expect(dbItem2.status).toBe("cancelled");
            expect(cancelledDuringLaunchCalls).toHaveLength(1);
            expect(cancelledDuringLaunchCalls[0]!.taskId).toBe(dbItem2.id);
          }).pipe(Effect.provide(dbLayer)),
        ),
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("handles mid-batch [project A, scratch fail, project B] without orphaning project B and supports replay after defaultProjectId changes plus SQL taskId lookup past 100 tasks", async () => {
    const dir = await mkdtemp(join(tmpdir(), "xtwork-midbatch-hash-sql-"));
    try {
      const projA = join(dir, "proj-a");
      const projB = join(dir, "proj-b");
      await mkdir(projA, { recursive: true });
      await mkdir(projB, { recursive: true });
      const dbLayer = makeTempSqliteLayer(join(dir, "state.db"));
      const rt = makeFakeRuntime({
        realProjects: [
          { id: "proj-a", title: "Project A", workspaceRoot: projA },
          { id: "proj-b", title: "Project B", workspaceRoot: projB },
        ],
        scratchProjectId: "proj-scratch",
        scratchRoot: join(dir, "scratch"),
        failScratchFolder: true,
      });

      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            const leaders = yield* makeLeaderStore();
            const chief = yield* leaders.createPrimaryLeader({
              clientRequestId: "chief-mb-1",
              name: "小瞳",
              defaultProjectId: "proj-a",
            });
            const chiefThreadId = ThreadId.make("xtwork-leader-mb");
            const chiefRunId = RunId.make("run-mb-1");
            yield* leaders.updateLeader(chief.leader.id, { pinnedThreadId: chiefThreadId });
            rt.registerThread({
              id: chiefThreadId,
              projectId: "proj-scratch",
              title: "小瞳",
              runs: [{ id: chiefRunId, userMessageId: "msg-mb-1", status: "running" }],
            });

            const taskQueue = yield* makeLeaderTaskQueue({
              leaders,
              orchestrator: rt.orchestrator as never,
              projects: rt.projects as never,
            });
            const workThreads = yield* makeLeaderWorkThreads({
              leaders,
              taskQueue,
              orchestrator: rt.orchestrator as never,
              threadLaunch: rt.threadLaunch as never,
              projects: rt.projects as never,
              projectService: rt.projectService as never,
            });

            const midBatch = yield* workThreads.dispatchGroup({
              origin: {
                leaderId: chief.leader.id,
                threadId: chiefThreadId,
                runId: chiefRunId,
                providerSessionId: "ps-mb",
              },
              clientRequestId: "req-midbatch",
              items: [
                { title: "项目 A 任务", description: "正常启动 A", projectId: "proj-a" },
                { title: "无项目失败任务", description: "scratch 分配失败", projectId: null },
                { title: "项目 B 任务", description: "不能被遗留为 queued", projectId: "proj-b" },
              ],
            });
            expect(midBatch.tasks.map((t) => t.status)).toEqual(["in_progress", "blocked", "in_progress"]);
            expect(rt.launchCalls.map((c) => c.title)).toEqual(["项目 A 任务", "项目 B 任务"]);
            const dbMidB = (yield* taskQueue.getTask(midBatch.tasks[2]!.taskId))!;
            expect(dbMidB.status).toBe("in_progress");
            expect(dbMidB.runId).toBeTruthy();

            const firstDefaultDispatch = yield* workThreads.dispatchGroup({
              origin: {
                leaderId: chief.leader.id,
                threadId: chiefThreadId,
                runId: chiefRunId,
                providerSessionId: "ps-mb",
              },
              clientRequestId: "req-default-proj-replay",
              items: [{ title: "默认项目派单", description: "省略 projectId" }],
            });
            expect(firstDefaultDispatch.replayed).toBe(false);
            expect(firstDefaultDispatch.tasks[0]!.projectId).toBe("proj-a");

            yield* leaders.updateLeader(chief.leader.id, { defaultProjectId: "proj-b" });
            const replayedAfterDefaultChange = yield* workThreads.dispatchGroup({
              origin: {
                leaderId: chief.leader.id,
                threadId: chiefThreadId,
                runId: chiefRunId,
                providerSessionId: "ps-mb",
              },
              clientRequestId: "req-default-proj-replay",
              items: [{ title: "默认项目派单", description: "省略 projectId" }],
            });
            expect(replayedAfterDefaultChange.replayed).toBe(true);
            expect(replayedAfterDefaultChange.tasks[0]!.taskId).toBe(firstDefaultDispatch.tasks[0]!.taskId);
            expect(replayedAfterDefaultChange.tasks[0]!.projectId).toBe("proj-a");

            const baseTime = yield* Clock.currentTimeMillis;
            for (let i = 0; i < 110; i += 1) {
              const id = `wt-bulk-${String(i).padStart(3, "0")}`;
              const ts = baseTime + i * 10;
              yield* sql`
                INSERT INTO xtwork_leader_tasks (
                  id, leader_id, title, description, project_id, status, tags_json,
                  thread_id, origin_leader_id, origin_thread_id, origin_run_id,
                  origin_request_message_id, dispatch_group_id, dispatch_hash,
                  workspace_mode, created_at, updated_at
                )
                VALUES (
                  ${id}, ${chief.leader.id}, ${`Bulk ${i}`}, 'bulk', 'proj-a',
                  'done', '[]', ${`thr-bulk-${i}`}, ${chief.leader.id}, ${chiefThreadId},
                  ${chiefRunId}, 'msg-mb-1', 'dg-bulk', 'hash-bulk', 'write', ${ts}, ${ts}
                )
              `;
            }

            const oldestFound = (yield* runNavigatorTaskTool(
              { leaders, taskQueue, workThreads, orchestrator: rt.orchestrator as never },
              {
                threadId: chiefThreadId,
                runId: chiefRunId,
                providerSessionId: "ps-mb",
                requireProviderSession: true,
              },
              "navigator__task_status",
              { taskId: "wt-bulk-000" },
            )) as { tasks: Array<{ taskId: string }> };
            expect(oldestFound.tasks.map((t) => t.taskId)).toEqual(["wt-bulk-000"]);
          }).pipe(Effect.provide(dbLayer)),
        ),
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("routes legacy work-thread cancel and wake through unified handlers, blocks cross-leader spoofing, and rejects legacy handoff/patch", async () => {
    const dir = await mkdtemp(join(tmpdir(), "xtwork-legacy-panel-work-"));
    try {
      const dbLayer = makeTempSqliteLayer(join(dir, "state.db"));
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            const leaders = yield* makeLeaderStore();
            const chief = yield* leaders.createPrimaryLeader({
              clientRequestId: "chief-leg-1",
              name: "小瞳",
            });
            const specialist = yield* leaders.createLeader({ name: "专项领航员", role: "开发" });

            const dispatchedContinueCmds: Array<{ readonly commandId: string; readonly text: string }> = [];
            const fakeOrch = {
              getThreadShell: (tid: ThreadId) =>
                Effect.succeed({
                  id: tid,
                  projectId: ProjectId.make("proj-1"),
                  title: "Work",
                  worktreePath: null,
                  deletedAt: null,
                  archivedAt: null,
                }),
              getThreadRecords: () => Effect.succeed({ runs: [], messages: [], runtimeRequests: [] }),
              dispatch: (cmd: { readonly type: string; readonly commandId?: string; readonly text?: string; readonly threadId?: ThreadId }) => {
                if (cmd.type === "message.dispatch") {
                  dispatchedContinueCmds.push({
                    commandId: String(cmd.commandId ?? ""),
                    text: String(cmd.text ?? ""),
                  });
                  return Effect.succeed({
                    sequence: 12,
                    storedEvents: [
                      {
                        sequence: 12,
                        event: {
                          type: "run.created",
                          payload: { id: RunId.make("run-woken-1"), status: "starting" },
                        },
                      },
                    ],
                  });
                }
                return Effect.succeed({ sequence: 1, storedEvents: [] });
              },
            };

            let schedulerRef: Effect.Success<ReturnType<typeof makeCheckoutScheduler>> | undefined;
            const taskQueue = yield* makeLeaderTaskQueue({
              leaders,
              onStopWorkThread: (taskId) =>
                schedulerRef
                  ? schedulerRef.stopTask(taskId, "user")
                  : Effect.fail(imError("missing scheduler")),
            });
            const workThreads = yield* makeLeaderWorkThreads({
              leaders,
              taskQueue,
              orchestrator: fakeOrch as never,
            });
            const runStates = new Map<string, RunStopInspection>([
              ["thr-work-active:run-work-active", { runTerminal: false, hasRunningProviderTurn: true }],
            ]);
            const scheduler = yield* makeCheckoutScheduler({
              leaders,
              taskQueue,
              resolveCheckoutKey: () => Effect.succeed("/checkout/legacy-route"),
              inspectRunState: (threadId, runId) =>
                Effect.succeed(
                  runStates.get(`${threadId}:${runId}`) ?? {
                    runTerminal: false,
                    hasRunningProviderTurn: true,
                  },
                ),
            });
            schedulerRef = scheduler;

            const now = yield* Clock.currentTimeMillis;
            yield* sql`
              INSERT INTO xtwork_leader_tasks (
                id, leader_id, title, description, project_id, status, tags_json,
                blocked_reason, thread_id, run_id, origin_leader_id, origin_thread_id,
                origin_run_id, origin_request_message_id, dispatch_group_id, dispatch_hash,
                workspace_mode, outcome_kind, created_at, updated_at
              )
              VALUES (
                'wt-blocked-1', ${chief.leader.id}, '阻塞工作线程', 'desc', 'proj-1',
                'blocked', '[]', '需要用户确认', 'thr-work-blocked', NULL, ${chief.leader.id},
                'thr-chief', 'run-chief', 'msg-chief', 'dg-leg', 'hash-leg', 'write', 'needs_user',
                ${now}, ${now}
              )
            `;
            yield* sql`
              INSERT INTO xtwork_leader_tasks (
                id, leader_id, title, description, project_id, status, tags_json,
                thread_id, run_id, origin_leader_id, origin_thread_id,
                origin_run_id, origin_request_message_id, dispatch_group_id, dispatch_hash,
                workspace_mode, created_at, updated_at
              )
              VALUES (
                'wt-active-1', ${chief.leader.id}, '运行中工作线程', 'desc', 'proj-1',
                'in_progress', '[]', 'thr-work-active', 'run-work-active', ${chief.leader.id},
                'thr-chief', 'run-chief', 'msg-chief', 'dg-leg', 'hash-leg', 'write',
                ${now}, ${now}
              )
            `;
            yield* scheduler.enqueueRunLease({
              threadId: "thr-work-active",
              runId: "run-work-active",
            });

            const imServiceLayer = Layer.succeed(XtworkIm, {
              approvals: new ImApprovals(),
              leaders,
              taskQueue,
              workThreads,
              checkoutScheduler: scheduler,
              markReplySucceeded: () => {},
              hasReplySucceeded: () => false,
              eventsSince: () => [],
            });
            const authLayer = Layer.succeed(EnvironmentAuth, {
              authenticateHttpRequest: () =>
                Effect.succeed({
                  sessionId: "s-leg",
                  subject: "desktop-bootstrap",
                  method: "bearer-access-token",
                  scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
                }),
            } as never);
            const appLayer = Layer.mergeAll(
              xtworkImRoute.pipe(Layer.provide(imServiceLayer)),
              authLayer,
            ).pipe(
              Layer.provide(HttpPlatform.layer),
              Layer.provide(Etag.layerWeak),
              Layer.provide(NodeServices.layer),
            );
            const { handler, dispose } = HttpRouter.toWebHandler(appLayer, { disableLogger: true });
            try {
              const callApi = (method: string, path: string, body?: unknown) =>
                Effect.promise(async () => {
                  const res = await handler(
                    new Request(`http://localhost/api/xtwork/im/${path}`, {
                      method,
                      headers: {
                        authorization: "Bearer desktop-token",
                        ...(body !== undefined ? { "content-type": "application/json" } : {}),
                      },
                      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
                    }),
                  );
                  return { status: res.status, json: (await res.json()) as Record<string, unknown> };
                });

              const spoofWake = yield* callApi(
                "POST",
                `leaders/${specialist.id}/tasks/wt-blocked-1/wake`,
                { replyText: "越权唤醒" },
              );
              expect(spoofWake.status).toBe(403);
              expect(spoofWake.json.code).toBe("TASK_FORBIDDEN");

              const spoofHandoff = yield* callApi(
                "POST",
                `leaders/${specialist.id}/tasks/wt-blocked-1/handoff`,
                { targetLeaderId: chief.leader.id },
              );
              expect(spoofHandoff.status).toBe(403);
              expect(spoofHandoff.json.code).toBe("TASK_FORBIDDEN");

              const spoofPatch = yield* callApi(
                "PATCH",
                `leaders/${specialist.id}/tasks/wt-blocked-1`,
                { status: "done" },
              );
              expect(spoofPatch.status).toBe(403);
              expect(spoofPatch.json.code).toBe("TASK_FORBIDDEN");

              const spoofCancel = yield* callApi(
                "POST",
                `leaders/${specialist.id}/tasks/wt-active-1/cancel`,
                {},
              );
              expect(spoofCancel.status).toBe(403);
              expect(spoofCancel.json.code).toBe("TASK_FORBIDDEN");

              const handoffRes = yield* callApi(
                "POST",
                `leaders/${chief.leader.id}/tasks/wt-blocked-1/handoff`,
                { targetLeaderId: specialist.id },
              );
              expect(handoffRes.status).toBe(409);
              expect(handoffRes.json.code).toBe("WORK_THREAD_HANDOFF_FORBIDDEN");

              const patchRes = yield* callApi(
                "PATCH",
                `leaders/${chief.leader.id}/tasks/wt-blocked-1`,
                { status: "queued" },
              );
              expect(patchRes.status).toBe(409);
              expect(patchRes.json.code).toBe("WORK_THREAD_UPDATE_FORBIDDEN");
              expect((yield* taskQueue.getTask("wt-blocked-1"))?.status).toBe("blocked");

              const wakeRes = yield* callApi(
                "POST",
                `leaders/${chief.leader.id}/tasks/wt-blocked-1/wake`,
                { replyText: "采用方案 A 继续" },
              );
              expect(wakeRes.status).toBe(200);
              expect(dispatchedContinueCmds.length).toBe(1);
              expect(dispatchedContinueCmds[0]!.text).toBe("采用方案 A 继续");
              expect((yield* taskQueue.getTask("wt-blocked-1"))?.status).toBe("queued");

              const cancelRes = yield* callApi(
                "POST",
                `leaders/${chief.leader.id}/tasks/wt-active-1/cancel`,
                {},
              );
              expect(cancelRes.status).toBe(200);
              const taskAfterCancel = (yield* taskQueue.getTask("wt-active-1"))!;
              expect(taskAfterCancel.status).toBe("in_progress");
              expect(taskAfterCancel.waitingReason).toBe("stopping");
              const leaseAfterCancel = yield* scheduler.getLease("thr-work-active", "run-work-active");
              expect(leaseAfterCancel?.state).toBe("stopping");
              expect(leaseAfterCancel?.stopReason).toBe("user");

              runStates.set("thr-work-active:run-work-active", {
                runTerminal: true,
                hasRunningProviderTurn: false,
              });
              const settled = yield* scheduler.confirmAndSettleStop("thr-work-active", "run-work-active");
              expect(settled.released).toBe(true);
              expect((yield* taskQueue.getTask("wt-active-1"))?.status).toBe("cancelled");
            } finally {
              yield* Effect.promise(() => dispose());
            }
          }).pipe(Effect.provide(dbLayer)),
        ),
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("rejects dispatchGroup inside the insert transaction when a specialist Navigator is archived right after pre-check", async () => {
    const dir = await mkdtemp(join(tmpdir(), "xtwork-archive-dispatch-race-"));
    try {
      const dbLayer = makeTempSqliteLayer(join(dir, "state.db"));
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const leaders = yield* makeLeaderStore();
            const chief = yield* leaders.createPrimaryLeader({
              clientRequestId: "chief-race-1",
              name: "小瞳",
            });
            const specialist = yield* leaders.createLeader({
              name: "将被归档的专家",
              role: "后端",
            });
            yield* leaders.updateLeader(chief.leader.id, { pinnedThreadId: "thr-chief-race" });
            const taskQueue = yield* makeLeaderTaskQueue({ leaders });

            let archivedAfterPrecheck = false;
            const racingLeaders: typeof leaders = {
              ...leaders,
              getLeader: (id) =>
                Effect.gen(function* () {
                  const found = yield* leaders.getLeader(id);
                  if (id === specialist.id && !archivedAfterPrecheck) {
                    archivedAfterPrecheck = true;
                    yield* leaders.archiveLeader(specialist.id).pipe(Effect.orDie);
                  }
                  return found;
                }),
            };

            const workThreads = yield* makeLeaderWorkThreads({
              leaders: racingLeaders,
              taskQueue,
              orchestrator: {
                getThreadRecords: () =>
                  Effect.succeed({
                    runs: [
                      {
                        id: "run-chief-race",
                        status: "running",
                        userMessageId: "msg-user-race",
                      },
                    ],
                    messages: [],
                  }),
              } as never,
              projectService: {
                snapshot: Effect.succeed({
                  projects: [
                    {
                      id: "proj-race",
                      title: "RaceRepo",
                      workspaceRoot: dir,
                      deletedAt: null,
                    },
                  ],
                }),
              } as never,
              threadLaunch: {
                launch: () => Effect.die("should not launch archived assignee"),
              } as never,
            });

            const outcome = yield* workThreads
              .dispatchGroup({
                origin: {
                  leaderId: chief.leader.id,
                  threadId: ThreadId.make("thr-chief-race"),
                  runId: RunId.make("run-chief-race"),
                  providerSessionId: "ps-chief-race",
                },
                clientRequestId: "req-archive-race-1",
                items: [
                  {
                    title: "竞态派单任务",
                    description: "验证插入事务内二次校验执行者状态",
                    projectId: "proj-race",
                    assigneeLeaderId: specialist.id,
                  },
                ],
              })
              .pipe(Effect.result);

            expect(outcome._tag).toBe("Failure");
            if (outcome._tag === "Failure") {
              expect(imError(outcome.failure).code).toBe("ASSIGNEE_NOT_FOUND");
            }
            expect(yield* taskQueue.listTasks({ limit: 50 })).toEqual([]);
          }).pipe(Effect.provide(dbLayer)),
        ),
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("supports unified continueTask across terminal/active states, idempotent replay, approval guard, and strict navigator__task_continue permission matrix", async () => {
    const dir = await mkdtemp(join(tmpdir(), "xtwork-slice5-continue-"));
    try {
      const dbLayer = makeTempSqliteLayer(join(dir, "state.db"));
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            const leaders = yield* makeLeaderStore();
            const chief = yield* leaders.createPrimaryLeader({
              clientRequestId: "chief-s5-1",
              name: "小瞳总主管",
            });
            const specialist = yield* leaders.createLeader({
              name: "专项领航员",
              role: "研发",
            });
            const chiefThreadId = ThreadId.make("thr-chief-s5");
            const specialistThreadId = ThreadId.make("thr-spec-s5");
            yield* leaders.updateLeader(chief.leader.id, { pinnedThreadId: chiefThreadId });
            yield* leaders.updateLeader(specialist.id, { pinnedThreadId: specialistThreadId });
            const taskQueue = yield* makeLeaderTaskQueue({ leaders });
            const taskProjection = yield* makeLeaderTaskProjection({ leaders, taskQueue });

            const now = yield* Clock.currentTimeMillis;
            yield* sql`
              INSERT INTO xtwork_leader_tasks (
                id, leader_id, title, description, project_id, status, tags_json,
                result_summary, deliverables_json, thread_id, run_id, attempt_count, max_attempts,
                origin_leader_id, origin_thread_id, origin_run_id, origin_request_message_id,
                dispatch_group_id, dispatch_hash, workspace_mode, outcome_kind, last_synced_run_id,
                created_at, updated_at, completed_at, revision
              )
              VALUES (
                'wt-done-s5', ${chief.leader.id}, '已完成任务', 'desc', 'proj-1',
                'done', '[]', '旧摘要', '[{"path":"a.md","title":"旧报告"}]',
                'thr-work-done-s5', NULL, 5, 1,
                ${chief.leader.id}, ${chiefThreadId}, 'run-chief-s5', 'msg-req-s5',
                'dg-s5', 'hash-s5', 'write', 'completed', 'run-old-1',
                ${now}, ${now}, ${now}, 3
              )
            `;
            yield* sql`
              INSERT INTO xtwork_leader_tasks (
                id, leader_id, title, description, project_id, status, tags_json,
                thread_id, run_id, origin_leader_id, origin_thread_id, origin_run_id,
                origin_request_message_id, dispatch_group_id, dispatch_hash,
                workspace_mode, created_at, updated_at, revision
              )
              VALUES (
                'wt-active-s5', ${specialist.id}, '运行中任务', 'desc', 'proj-1',
                'in_progress', '[]', 'thr-work-active-s5', 'run-active-s5',
                ${chief.leader.id}, ${chiefThreadId}, 'run-chief-s5', 'msg-req-s5',
                'dg-s5', 'hash-s5', 'write', ${now}, ${now}, 2
              )
            `;
            yield* sql`
              INSERT INTO xtwork_leader_tasks (
                id, leader_id, title, description, project_id, status, tags_json,
                thread_id, run_id, origin_leader_id, origin_thread_id, origin_run_id,
                origin_request_message_id, dispatch_group_id, dispatch_hash,
                workspace_mode, created_at, updated_at, revision
              )
              VALUES (
                'wt-other-origin', ${chief.leader.id}, '其他来源任务', 'desc', 'proj-1',
                'done', '[]', 'thr-work-other-origin', NULL,
                ${chief.leader.id}, 'thr-other-chief', 'run-other', 'msg-other',
                'dg-other', 'hash-other', 'write', ${now}, ${now}, 1
              )
            `;
            const doneTask = (yield* taskQueue.getTask("wt-done-s5"))!;
            const activeTask = (yield* taskQueue.getTask("wt-active-s5"))!;
            taskQueue.registerTaskBindings([doneTask, activeTask]);

            yield* taskProjection.insertReportInTxn({
              task: doneTask,
              runId: "run-old-1",
              reportKind: "completed",
              now,
            });

            let activeApprovalPending = false;
            let activeDispatchBehavior: "steer" | "queue" = "steer";
            const seenReceipts = new Map<string, { readonly sequence: number; readonly storedEvents: readonly unknown[] }>();
            const dispatchedLog: Array<Record<string, unknown>> = [];
            let seq = 20;

            const fakeOrch = {
              getThreadShell: (tid: ThreadId) =>
                Effect.succeed({
                  id: tid,
                  projectId: ProjectId.make("proj-1"),
                  title: "Work",
                  worktreePath: null,
                  deletedAt: null,
                  archivedAt: null,
                }),
              getThreadRecords: (tid: ThreadId) =>
                Effect.succeed({
                  runs:
                    tid === "thr-work-active-s5"
                      ? [{ id: RunId.make("run-active-s5"), status: "running", userMessageId: "msg-init" }]
                      : [],
                  messages: [],
                  runtimeRequests:
                    tid === "thr-work-active-s5" && activeApprovalPending
                      ? [{ id: "rr-app-1", nodeId: "node-1", kind: "command", status: "pending" }]
                      : [],
                }),
              dispatch: (cmd: {
                readonly type: string;
                readonly commandId: string;
                readonly threadId: string;
                readonly messageId: string;
                readonly text: string;
                readonly deliveryIntent?: string;
                readonly dispatchMode?: unknown;
              }) => {
                const cached = seenReceipts.get(cmd.commandId);
                if (cached) {
                  return Effect.succeed({ ...cached, replayed: true as const });
                }
                seq += 1;
                dispatchedLog.push(cmd);
                let storedEvents: readonly unknown[];
                if (cmd.threadId === "thr-work-done-s5") {
                  storedEvents = [
                    {
                      sequence: seq,
                      event: {
                        type: "run.created",
                        payload: { id: RunId.make(`run-restarted-${seq}`), status: "starting" },
                      },
                    },
                  ];
                } else if (activeDispatchBehavior === "steer") {
                  storedEvents = [
                    {
                      sequence: seq,
                      event: {
                        type: "turn-item.updated",
                        runId: RunId.make("run-active-s5"),
                        payload: {
                          type: "user_message",
                          messageId: cmd.messageId,
                          runId: RunId.make("run-active-s5"),
                        },
                      },
                    },
                  ];
                } else {
                  storedEvents = [
                    {
                      sequence: seq,
                      event: {
                        type: "run.created",
                        payload: { id: RunId.make(`run-queued-${seq}`), status: "queued" },
                      },
                    },
                  ];
                }
                const receipt = { sequence: seq, storedEvents };
                seenReceipts.set(cmd.commandId, receipt);
                return Effect.succeed(receipt);
              },
            };

            const enqueuedLeases: string[] = [];
            const workThreads = yield* makeLeaderWorkThreads({
              leaders,
              taskQueue,
              orchestrator: fakeOrch as never,
              onWorkThreadDispatched: ({ threadId, runId }) =>
                Effect.sync(() => {
                  enqueuedLeases.push(`${threadId}:${runId}`);
                }),
              onTasksChanged: (ids, opts) => taskProjection.notifyTasksChanged(ids, opts),
            });

            const res1 = yield* workThreads.continueTask({
              taskId: "wt-done-s5",
              text: "请再补充性能基准测试",
              clientRequestId: "cont-req-1",
              caller: { kind: "desktop", originThreadId: chiefThreadId },
            });
            expect(res1.delivery).toBe("started");
            expect(res1.runId).toMatch(/^run-restarted-/);
            const expectedIds = deriveContinueDispatchIds("wt-done-s5", "cont-req-1");
            expect(dispatchedLog[0]?.commandId).toBe(expectedIds.commandId);
            expect(dispatchedLog[0]?.messageId).toBe(expectedIds.messageId);
            expect(dispatchedLog[0]?.deliveryIntent).toBe("auto");
            expect(dispatchedLog[0]?.dispatchMode).toEqual({ type: "queue_after_active" });
            expect(enqueuedLeases.length).toBe(1);

            const afterRestart = (yield* taskQueue.getTask("wt-done-s5"))!;
            expect(afterRestart.status).toBe("queued");
            expect(afterRestart.attemptCount).toBe(6);
            expect(afterRestart.outcomeKind).toBeNull();
            expect(afterRestart.resultSummary).toBeNull();
            expect(afterRestart.deliverables).toEqual([]);
            const historicalReports = yield* taskProjection.listReportsForTask("wt-done-s5");
            expect(historicalReports.length).toBe(1);
            expect(historicalReports[0]!.runId).toBe("run-old-1");

            expect(res1.replayed).toBe(false);
            const replayRes = yield* workThreads.continueTask({
              taskId: "wt-done-s5",
              text: "请再补充性能基准测试",
              clientRequestId: "cont-req-1",
              caller: { kind: "desktop", originThreadId: chiefThreadId },
            });
            expect(replayRes).toEqual({ ...res1, replayed: true });
            expect((yield* taskQueue.getTask("wt-done-s5"))?.attemptCount).toBe(6);

            activeApprovalPending = true;
            const approvalBlocked = yield* workThreads
              .continueTask({
                taskId: "wt-active-s5",
                text: "同意继续",
                clientRequestId: "cont-approval-1",
                caller: { kind: "desktop", originThreadId: chiefThreadId },
              })
              .pipe(Effect.result);
            expect(approvalBlocked._tag).toBe("Failure");
            if (approvalBlocked._tag === "Failure") {
              expect(approvalBlocked.failure.code).toBe("WORK_THREAD_APPROVAL_REQUIRED");
            }

            activeApprovalPending = false;
            activeDispatchBehavior = "steer";
            const steered = yield* workThreads.continueTask({
              taskId: "wt-active-s5",
              text: "顺便改一下首屏标题",
              clientRequestId: "cont-steer-1",
              caller: { kind: "desktop", originThreadId: chiefThreadId },
            });
            expect(steered.delivery).toBe("steered");
            expect(steered.runId).toBe("run-active-s5");

            activeDispatchBehavior = "queue";
            const queued = yield* workThreads.continueTask({
              taskId: "wt-active-s5",
              text: "下一轮再做暗色模式",
              clientRequestId: "cont-queue-1",
              caller: { kind: "desktop", originThreadId: chiefThreadId },
            });
            expect(queued.delivery).toBe("queued");
            expect(queued.runId).toMatch(/^run-queued-/);

            const mcpService = {
              leaders,
              taskQueue,
              workThreads,
              orchestrator: fakeOrch as never,
            };
            const mcpSuccess = (yield* runNavigatorTaskTool(
              mcpService,
              {
                threadId: chiefThreadId,
                runId: "run-chief-live",
                providerSessionId: "ps-chief-s5",
                requireProviderSession: true,
              },
              "navigator__task_continue",
              {
                taskId: "wt-active-s5",
                text: "来自总主管的追问",
                clientRequestId: "mcp-cont-1",
              },
            )) as { delivery: string; taskId: string };
            expect(mcpSuccess.taskId).toBe("wt-active-s5");
            expect(mcpSuccess.delivery).toBe("queued");

            const unknownKeyErr = yield* runNavigatorTaskTool(
              mcpService,
              {
                threadId: chiefThreadId,
                runId: "run-chief-live",
                providerSessionId: "ps-chief-s5",
                requireProviderSession: true,
              },
              "navigator__task_continue",
              {
                taskId: "wt-active-s5",
                text: "追问",
                clientRequestId: "mcp-cont-bad",
                extraField: true,
              },
            ).pipe(Effect.result);
            expect(unknownKeyErr._tag).toBe("Failure");

            const spoofedOriginErr = yield* runNavigatorTaskTool(
              mcpService,
              {
                threadId: chiefThreadId,
                runId: "run-chief-live",
                providerSessionId: "ps-chief-s5",
                requireProviderSession: true,
              },
              "navigator__task_continue",
              {
                taskId: "wt-other-origin",
                text: "越权继续",
                clientRequestId: "mcp-cont-spoof",
              },
            ).pipe(Effect.result);
            expect(spoofedOriginErr._tag).toBe("Failure");

            const deniedCallers = [
              { threadId: specialistThreadId, providerSessionId: "ps-spec" },
              { threadId: "thr-work-active-s5", providerSessionId: "ps-wt" },
              { threadId: "ordinary-thread-1", providerSessionId: "ps-ord" },
              { threadId: "xtwork-im-dm-1", providerSessionId: "ps-im" },
              {
                threadId: chiefThreadId,
                providerSessionId: "ps-im-exec",
                execution: {
                  turnId: "t-1",
                  threadId: chiefThreadId,
                  context: normalizeExecutionContext({
                    source: "im",
                    leaderId: chief.leader.id,
                    connectionId: "conn-1",
                    chatId: "chat-1",
                    chatKind: "group",
                    senderRole: "member",
                    replyAudience: "group",
                    isolatedWorkspaceRoot: null,
                    companionScope: "group:chat-1",
                  }),
                } as never,
              },
              { threadId: chiefThreadId, providerSessionId: "ps-ext", client: { id: "external-1" } },
              { threadId: chiefThreadId },
            ];
            for (const caller of deniedCallers) {
              const denied = yield* runNavigatorTaskTool(
                mcpService,
                { ...caller, requireProviderSession: true },
                "navigator__task_continue",
                {
                  taskId: "wt-active-s5",
                  text: "不应允许",
                  clientRequestId: "mcp-cont-denied",
                },
              ).pipe(Effect.result);
              expect(denied._tag).toBe("Failure");
            }
          }).pipe(Effect.provide(dbLayer)),
        ),
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("promotes a finished no-project work thread in place idempotently, rejects active/leased tasks with 409, emits SSE upsert, and syncs thread.metadata-updated", async () => {
    const dir = await mkdtemp(join(tmpdir(), "xtwork-slice6-promote-"));
    const scratchFolder = join(dir, "scratch-work-1");
    await mkdir(scratchFolder, { recursive: true });
    await writeFile(join(scratchFolder, "deliverable.md"), "# Deliverable\n", "utf8");
    try {
      const dbLayer = makeTempSqliteLayer(join(dir, "state.db"));
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            const leaders = yield* makeLeaderStore();
            const chief = yield* leaders.createPrimaryLeader({
              clientRequestId: "chief-s6-1",
              name: "小瞳总主管",
            });
            const chiefThreadId = ThreadId.make("thr-chief-s6");
            yield* leaders.updateLeader(chief.leader.id, { pinnedThreadId: chiefThreadId });
            const taskQueue = yield* makeLeaderTaskQueue({ leaders });

            const projectTitles = new Map<string, string>();
            const taskProjection = yield* makeLeaderTaskProjection({
              leaders,
              taskQueue,
              projectService: {
                getById: (pid) => {
                  const title = projectTitles.get(pid);
                  return title
                    ? Effect.succeedSome({
                        id: pid,
                        title,
                        workspaceRoot: scratchFolder,
                      } as never)
                    : Effect.succeedNone;
                },
              },
            });
            const scheduler = yield* makeCheckoutScheduler({
              leaders,
              taskQueue,
              resolveCheckoutKey: () => Effect.succeed(scratchFolder),
            });

            const now = yield* Clock.currentTimeMillis;
            yield* sql`
              INSERT INTO xtwork_leader_tasks (
                id, leader_id, title, description, project_id, status, tags_json,
                thread_id, run_id, origin_leader_id, origin_thread_id, origin_run_id,
                origin_request_message_id, origin_message_id, dispatch_group_id, dispatch_hash,
                workspace_mode, outcome_kind, result_summary, created_at, updated_at, revision
              )
              VALUES (
                'wt-promote-done', ${chief.leader.id}, '整理竞品资料', 'desc', NULL,
                'done', '[]', 'thr-work-promote-1', NULL, ${chief.leader.id}, ${chiefThreadId},
                'run-chief-s6', 'msg-req-s6', 'msg-asst-s6', 'dg-s6', 'hash-s6',
                'write', 'completed', '已生成竞品分析.md', ${now}, ${now}, 2
              )
            `;
            yield* sql`
              INSERT INTO xtwork_leader_tasks (
                id, leader_id, title, description, project_id, status, tags_json,
                thread_id, run_id, origin_leader_id, origin_thread_id, origin_run_id,
                origin_request_message_id, origin_message_id, dispatch_group_id, dispatch_hash,
                workspace_mode, created_at, updated_at, revision
              )
              VALUES (
                'wt-promote-running', ${chief.leader.id}, '运行中无项目任务', 'desc', NULL,
                'in_progress', '[]', 'thr-work-promote-run', 'run-active-p', ${chief.leader.id}, ${chiefThreadId},
                'run-chief-s6', 'msg-req-s6', 'msg-asst-s6', 'dg-s6', 'hash-s6',
                'write', ${now}, ${now}, 1
              )
            `;
            yield* sql`
              INSERT INTO xtwork_leader_tasks (
                id, leader_id, title, description, project_id, status, tags_json,
                thread_id, run_id, origin_leader_id, origin_thread_id, origin_run_id,
                origin_request_message_id, origin_message_id, dispatch_group_id, dispatch_hash,
                workspace_mode, outcome_kind, created_at, updated_at, revision
              )
              VALUES (
                'wt-promote-leased', ${chief.leader.id}, '带活跃租约任务', 'desc', NULL,
                'done', '[]', 'thr-work-promote-lease', NULL, ${chief.leader.id}, ${chiefThreadId},
                'run-chief-s6', 'msg-req-s6', 'msg-asst-s6', 'dg-s6', 'hash-s6',
                'write', 'completed', ${now}, ${now}, 1
              )
            `;
            yield* scheduler.enqueueRunLease({
              threadId: "thr-work-promote-lease",
              runId: "run-still-leased",
            });

            let promoteCalls = 0;
            let simulateUpstreamUnfinished = false;
            const promotedProjectId = ProjectId.make("proj-promoted-competitor");
            const workThreads = yield* makeLeaderWorkThreads({
              leaders,
              taskQueue,
              scratchPromotion: {
                promote: ({ threadId }) =>
                  Effect.gen(function* () {
                    promoteCalls += 1;
                    if (simulateUpstreamUnfinished) {
                      return yield* imError('"整理竞品资料" is still working. Finish or stop it first.');
                    }
                    expect(threadId).toBe("thr-work-promote-1");
                    projectTitles.set(promotedProjectId, "整理竞品资料");
                    return { projectId: promotedProjectId };
                  }) as never,
              },
              onTasksChanged: (ids, opts) => taskProjection.notifyTasksChanged(ids, opts),
            });

            const runningRejected = yield* workThreads
              .promoteWorkThread({ taskId: "wt-promote-running", originThreadId: chiefThreadId })
              .pipe(Effect.result);
            expect(runningRejected._tag).toBe("Failure");
            if (runningRejected._tag === "Failure") {
              expect(runningRejected.failure.code).toBe("WORK_THREAD_ACTIVE");
            }

            const leasedRejected = yield* workThreads
              .promoteWorkThread({ taskId: "wt-promote-leased", originThreadId: chiefThreadId })
              .pipe(Effect.result);
            expect(leasedRejected._tag).toBe("Failure");
            if (leasedRejected._tag === "Failure") {
              expect(leasedRejected.failure.code).toBe("WORK_THREAD_ACTIVE");
            }

            simulateUpstreamUnfinished = true;
            const upstreamUnfinished = yield* workThreads
              .promoteWorkThread({ taskId: "wt-promote-done", originThreadId: chiefThreadId })
              .pipe(Effect.result);
            expect(upstreamUnfinished._tag).toBe("Failure");
            if (upstreamUnfinished._tag === "Failure") {
              expect(upstreamUnfinished.failure.code).toBe("WORK_THREAD_ACTIVE");
            }
            simulateUpstreamUnfinished = false;

            const sseEvents: WorkCardSseEvent[] = [];
            const unsub = taskProjection.subscribeWorkCards(chiefThreadId, (event) => {
              sseEvents.push(event);
            });

            const promoted1 = yield* workThreads.promoteWorkThread({
              taskId: "wt-promote-done",
              originThreadId: chiefThreadId,
            });
            expect(promoted1.projectId).toBe(promotedProjectId);
            expect(promoted1.threadId).toBe("thr-work-promote-1");
            expect(promoted1.task.projectId).toBe(promotedProjectId);
            expect(promoted1.task.revision).toBe(3);

            expect(sseEvents.length).toBe(1);
            const firstEvent = sseEvents[0]!;
            expect(firstEvent.type).toBe("upsert");
            if (firstEvent.type === "upsert") {
              expect(firstEvent.task.taskId).toBe("wt-promote-done");
              expect(firstEvent.task.isNoProject).toBe(false);
              expect(firstEvent.task.projectId).toBe(promotedProjectId);
              expect(firstEvent.task.projectTitle).toBe("整理竞品资料");
              expect(firstEvent.task.revision).toBe(3);
            }

            const promoted2 = yield* workThreads.promoteWorkThread({
              taskId: "wt-promote-done",
              originThreadId: chiefThreadId,
            });
            expect(promoted2.projectId).toBe(promotedProjectId);
            expect(promoted2.threadId).toBe("thr-work-promote-1");
            expect(promoted2.task.revision).toBe(3);
            expect(promoteCalls).toBe(3);

            unsub();
            yield* scheduler.shutdown();
            yield* taskProjection.shutdown();
          }).pipe(Effect.provide(dbLayer)),
        ),
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("enforces continueTask fail-closed approval lookup, projection monotonicity guard, continuation hash conflict, and anchor-safe launch pre-failure settlement", async () => {
    const dir = await mkdtemp(join(tmpdir(), "xtwork-r1-wt-fixes-"));
    try {
      const dbLayer = makeTempSqliteLayer(join(dir, "state.db"));
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            const leaders = yield* makeLeaderStore();
            const chief = yield* leaders.createPrimaryLeader({
              clientRequestId: "chief-r1-wt",
              name: "小瞳总主管",
            });
            const chiefThreadId = ThreadId.make("thr-chief-r1-wt");
            yield* leaders.updateLeader(chief.leader.id, { pinnedThreadId: chiefThreadId });
            const taskQueue = yield* makeLeaderTaskQueue({ leaders });
            const taskProjection = yield* makeLeaderTaskProjection({ leaders, taskQueue });
            yield* Effect.addFinalizer(() => taskProjection.shutdown());

            const now = yield* Clock.currentTimeMillis;
            yield* sql`
              INSERT INTO xtwork_leader_tasks (
                id, leader_id, title, description, project_id, status, tags_json,
                thread_id, run_id, origin_leader_id, origin_thread_id, origin_run_id,
                origin_request_message_id, origin_message_id, dispatch_group_id, dispatch_hash,
                workspace_mode, outcome_kind, last_synced_run_id, last_projected_seq,
                created_at, updated_at, revision
              )
              VALUES
                (
                  'wt-failclosed', ${chief.leader.id}, '审批读失败', 'desc', 'proj-1',
                  'done', '[]', 'thr-wt-failclosed', NULL, ${chief.leader.id}, ${chiefThreadId},
                  'run-c-wt', 'msg-c-wt', 'msg-c-wt', 'dg-wt-1', 'hash-wt-1', 'write',
                  'completed', 'run-prev-fc', 5, ${now}, ${now}, 1
                ),
                (
                  'wt-delayed-proj', ${chief.leader.id}, '延迟投影保护', 'desc', 'proj-1',
                  'done', '[]', 'thr-wt-delayed', NULL, ${chief.leader.id}, ${chiefThreadId},
                  'run-c-wt', 'msg-c-wt', 'msg-c-wt', 'dg-wt-2', 'hash-wt-2', 'write',
                  'completed', 'run-prev-del', 10, ${now}, ${now}, 1
                ),
                (
                  'wt-hash-conflict', ${chief.leader.id}, '同ID不同文本', 'desc', 'proj-1',
                  'done', '[]', 'thr-wt-hash', NULL, ${chief.leader.id}, ${chiefThreadId},
                  'run-c-wt', 'msg-c-wt', 'msg-c-wt', 'dg-wt-3', 'hash-wt-3', 'write',
                  'completed', 'run-prev-hc', 5, ${now}, ${now}, 1
                )
            `;

            const failClosedDispatches: unknown[] = [];
            const failClosedWt = yield* makeLeaderWorkThreads({
              leaders,
              taskQueue,
              projection: {
                getThreadSnapshot: () => Effect.fail(imError("snapshot unavailable")) as never,
              },
              orchestrator: {
                getThreadShell: (tid: ThreadId) =>
                  Effect.succeed({
                    id: tid,
                    projectId: ProjectId.make("proj-1"),
                    title: "Work",
                    worktreePath: null,
                    deletedAt: null,
                    archivedAt: null,
                  }),
                getThreadRecords: () => Effect.fail(imError("records unavailable")),
                dispatch: (cmd: unknown) =>
                  Effect.sync(() => {
                    failClosedDispatches.push(cmd);
                    return { sequence: 1, storedEvents: [] };
                  }),
              } as never,
            });
            const failClosedRes = yield* failClosedWt
              .continueTask({
                taskId: "wt-failclosed",
                text: "继续执行",
                clientRequestId: "fc-req-1",
                caller: { kind: "desktop", originThreadId: chiefThreadId },
              })
              .pipe(Effect.result);
            expect(failClosedRes._tag).toBe("Failure");
            if (failClosedRes._tag === "Failure") {
              expect(failClosedRes.failure.code).toBe("WORK_THREAD_STATE_UNAVAILABLE");
            }
            expect(failClosedDispatches.length).toBe(0);

            const delayedDispatchEntered = yield* Deferred.make<void>();
            const releaseDelayedDispatch = yield* Deferred.make<void>();
            const delayedWt = yield* makeLeaderWorkThreads({
              leaders,
              taskQueue,
              orchestrator: {
                getThreadShell: (tid: ThreadId) =>
                  Effect.succeed({
                    id: tid,
                    projectId: ProjectId.make("proj-1"),
                    title: "Work",
                    worktreePath: null,
                    deletedAt: null,
                    archivedAt: null,
                  }),
                getThreadRecords: () => Effect.succeed({ runs: [], messages: [], runtimeRequests: [] }),
                dispatch: () =>
                  Effect.gen(function* () {
                    yield* Deferred.succeed(delayedDispatchEntered, undefined);
                    yield* Deferred.await(releaseDelayedDispatch);
                    return {
                      sequence: 20,
                      storedEvents: [
                        {
                          sequence: 20,
                          event: {
                            type: "run.created",
                            payload: { id: RunId.make("run-delayed-20"), status: "starting" },
                          },
                        },
                      ],
                    };
                  }),
              } as never,
            });

            const delayedFiber = yield* Effect.forkChild(
              delayedWt.continueTask({
                taskId: "wt-delayed-proj",
                text: "再跑一次",
                clientRequestId: "delayed-req-1",
                caller: { kind: "desktop", originThreadId: chiefThreadId },
              }),
            );
            yield* Deferred.await(delayedDispatchEntered);

            yield* sql`
              UPDATE xtwork_leader_tasks
              SET status = 'blocked',
                  outcome_kind = 'failed',
                  blocked_reason = 'seq 22 失败已投影',
                  run_id = NULL,
                  last_synced_run_id = 'run-delayed-20',
                  last_projected_seq = 22,
                  revision = revision + 1
              WHERE id = 'wt-delayed-proj'
            `;
            yield* taskProjection.insertReportInTxn({
              task: (yield* taskQueue.getTask("wt-delayed-proj"))!,
              runId: "run-delayed-20",
              reportKind: "failed",
              now: now + 50,
            });
            yield* Deferred.succeed(releaseDelayedDispatch, undefined);
            const delayedResult = yield* Fiber.join(delayedFiber);
            expect(delayedResult.runId).toBe("run-delayed-20");
            const afterDelayed = (yield* taskQueue.getTask("wt-delayed-proj"))!;
            expect(afterDelayed.status).toBe("blocked");
            expect(afterDelayed.outcomeKind).toBe("failed");
            expect(afterDelayed.lastProjectedSeq).toBe(22);

            let hashDispatches = 0;
            const hashWt = yield* makeLeaderWorkThreads({
              leaders,
              taskQueue,
              orchestrator: {
                getThreadShell: (tid: ThreadId) =>
                  Effect.succeed({
                    id: tid,
                    projectId: ProjectId.make("proj-1"),
                    title: "Work",
                    worktreePath: null,
                    deletedAt: null,
                    archivedAt: null,
                  }),
                getThreadRecords: () => Effect.succeed({ runs: [], messages: [], runtimeRequests: [] }),
                dispatch: () =>
                  Effect.sync(() => {
                    hashDispatches += 1;
                    return {
                      sequence: 30,
                      storedEvents: [
                        {
                          sequence: 30,
                          event: {
                            type: "run.created",
                            payload: { id: RunId.make("run-blue-1"), status: "starting" },
                          },
                        },
                      ],
                    };
                  }),
              } as never,
            });

            const blue1 = yield* hashWt.continueTask({
              taskId: "wt-hash-conflict",
              text: "blue",
              clientRequestId: "req-1",
              caller: { kind: "desktop", originThreadId: chiefThreadId },
            });
            expect(blue1.replayed).toBe(false);
            expect(blue1.runId).toBe("run-blue-1");
            expect(hashDispatches).toBe(1);

            const blue2 = yield* hashWt.continueTask({
              taskId: "wt-hash-conflict",
              text: "blue",
              clientRequestId: "req-1",
              caller: { kind: "desktop", originThreadId: chiefThreadId },
            });
            expect(blue2.replayed).toBe(true);
            expect(blue2.runId).toBe("run-blue-1");
            expect(hashDispatches).toBe(1);

            const redConflict = yield* hashWt
              .continueTask({
                taskId: "wt-hash-conflict",
                text: "red",
                clientRequestId: "req-1",
                caller: { kind: "desktop", originThreadId: chiefThreadId },
              })
              .pipe(Effect.result);
            expect(redConflict._tag).toBe("Failure");
            if (redConflict._tag === "Failure") {
              expect(redConflict.failure.code).toBe("CONTINUE_HASH_CONFLICT");
            }
            expect(hashDispatches).toBe(1);

            const imServiceLayer = Layer.succeed(XtworkIm, {
              approvals: new ImApprovals(),
              leaders,
              taskQueue,
              workThreads: hashWt,
              taskProjection,
              markReplySucceeded: () => {},
              hasReplySucceeded: () => false,
              eventsSince: () => [],
            });
            const failClosedImLayer = Layer.succeed(XtworkIm, {
              approvals: new ImApprovals(),
              leaders,
              taskQueue,
              workThreads: failClosedWt,
              taskProjection,
              markReplySucceeded: () => {},
              hasReplySucceeded: () => false,
              eventsSince: () => [],
            });
            const authLayer = Layer.succeed(EnvironmentAuth, {
              authenticateHttpRequest: () =>
                Effect.succeed({
                  sessionId: "s-r1-http",
                  subject: "desktop-bootstrap",
                  method: "bearer-access-token",
                  scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
                }),
            } as never);
            const conflictApp = Layer.mergeAll(
              xtworkImRoute.pipe(Layer.provide(imServiceLayer)),
              authLayer,
            ).pipe(
              Layer.provide(HttpPlatform.layer),
              Layer.provide(Etag.layerWeak),
              Layer.provide(NodeServices.layer),
            );
            const conflictWeb = HttpRouter.toWebHandler(conflictApp, { disableLogger: true });
            try {
              const conflictHttp = yield* Effect.promise(async () => {
                const res = await conflictWeb.handler(
                  new Request(
                    `http://localhost/api/xtwork/im/threads/${chiefThreadId}/tasks/wt-hash-conflict/continue`,
                    {
                      method: "POST",
                      headers: {
                        authorization: "Bearer desktop-token",
                        "content-type": "application/json",
                      },
                      body: JSON.stringify({ text: "red", clientRequestId: "req-1" }),
                    },
                  ),
                );
                return { status: res.status, json: (await res.json()) as Record<string, unknown> };
              });
              expect(conflictHttp.status).toBe(409);
              expect(conflictHttp.json.code).toBe("CONTINUE_HASH_CONFLICT");
            } finally {
              yield* Effect.promise(() => conflictWeb.dispose());
            }

            const fcApp = Layer.mergeAll(
              xtworkImRoute.pipe(Layer.provide(failClosedImLayer)),
              authLayer,
            ).pipe(
              Layer.provide(HttpPlatform.layer),
              Layer.provide(Etag.layerWeak),
              Layer.provide(NodeServices.layer),
            );
            const fcWeb = HttpRouter.toWebHandler(fcApp, { disableLogger: true });
            try {
              const fcHttp = yield* Effect.promise(async () => {
                const res = await fcWeb.handler(
                  new Request(
                    `http://localhost/api/xtwork/im/threads/${chiefThreadId}/tasks/wt-failclosed/continue`,
                    {
                      method: "POST",
                      headers: {
                        authorization: "Bearer desktop-token",
                        "content-type": "application/json",
                      },
                      body: JSON.stringify({ text: "继续", clientRequestId: "fc-http-1" }),
                    },
                  ),
                );
                return { status: res.status, json: (await res.json()) as Record<string, unknown> };
              });
              expect(fcHttp.status).toBe(503);
              expect(fcHttp.json.code).toBe("WORK_THREAD_STATE_UNAVAILABLE");
            } finally {
              yield* Effect.promise(() => fcWeb.dispose());
            }

            const projDir = join(dir, "proj-anchor-fail");
            yield* Effect.promise(() => mkdir(projDir, { recursive: true }));
            const rt = makeFakeRuntime({
              realProjects: [{ id: "proj-af", title: "AnchorFail", workspaceRoot: projDir }],
              scratchProjectId: "proj-scratch",
              scratchRoot: join(dir, "scratch-af"),
            });
            const chiefRunAf = RunId.make("run-chief-af");
            rt.registerThread({
              id: chiefThreadId,
              projectId: "proj-scratch",
              title: "Chief",
              runs: [{ id: chiefRunAf, userMessageId: "msg-user-af", status: "running" }],
            });

            const anchorFailWt = yield* makeLeaderWorkThreads({
              leaders,
              taskQueue,
              orchestrator: rt.orchestrator as never,
              projects: rt.projects as never,
              projectService: rt.projectService as never,
              threadLaunch: {
                launch: () =>
                  Effect.gen(function* () {
                    yield* sql`
                      UPDATE xtwork_leader_tasks
                      SET origin_message_id = 'msg-asst-migrated-during-launch',
                          revision = revision + 1
                      WHERE origin_thread_id = ${chiefThreadId}
                        AND origin_run_id = ${chiefRunAf}
                        AND origin_message_id IS NULL
                    `;
                    return yield* imError("simulated launch failure after anchor migration");
                  }),
              } as never,
              onLaunchPreFailureInTxn: ({ task, launchCommandId, reason, projectTitle, now: ts }) =>
                taskProjection
                  .insertReportInTxn({
                    task,
                    runId: `launch/${launchCommandId}`,
                    reportKind: "failed",
                    ...(projectTitle !== undefined ? { projectTitle } : {}),
                    now: ts,
                    blockedReasonOverride: reason,
                  })
                  .pipe(Effect.asVoid),
            });

            const afDispatch = yield* anchorFailWt.dispatchGroup({
              origin: {
                leaderId: chief.leader.id,
                threadId: chiefThreadId,
                runId: chiefRunAf,
                providerSessionId: "ps-chief-af",
              },
              clientRequestId: "req-anchor-fail-1",
              items: [
                {
                  title: "锚点迁移时启动失败任务",
                  description: "验证 revision 变化不影响启动失败结算",
                  projectId: "proj-af",
                },
              ],
            });
            const afTaskId = afDispatch.tasks[0]!.taskId;
            const afTask = (yield* taskQueue.getTask(afTaskId))!;
            expect(afTask.originMessageId).toBe("msg-asst-migrated-during-launch");
            expect(afTask.status).toBe("blocked");
            expect(afTask.outcomeKind).toBe("failed");
            expect(afTask.waitingReason).toBeNull();
            expect(afTask.runId).toBeNull();
            const afReports = yield* taskProjection.listReportsForTask(afTaskId);
            expect(afReports.length).toBe(1);
            expect(afReports[0]!.runId.startsWith("launch/")).toBe(true);
            expect(afReports[0]!.reportKind).toBe("failed");
          }).pipe(Effect.provide(dbLayer)),
        ),
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("reserves pending continuation before dispatch so post-dispatch write failure plus message lookup failure still blocks hash conflict without poisoning clean dispatch failures", async () => {
    const sqliteMemoryLayer = NodeSqliteClient.layer({ filename: ":memory:" }).pipe(
      Layer.provide(NodeServices.layer),
    );
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const realSql = yield* SqlClient.SqlClient;
          let failPostDispatchContinuationOnce = false;

          const flakySql = Object.assign(
            (strings: TemplateStringsArray, ...values: readonly unknown[]) => {
              const raw = strings.join("?");
              if (
                failPostDispatchContinuationOnce &&
                raw.includes("xtwork_leader_task_continuations") &&
                raw.includes("ON CONFLICT(task_id, client_request_id) DO UPDATE")
              ) {
                failPostDispatchContinuationOnce = false;
                return Effect.fail(imError("simulated post-dispatch continuation update failure"));
              }
              return realSql(strings, ...values);
            },
            realSql,
          );

          const leaders = yield* makeLeaderStore();
          const chief = yield* leaders.createPrimaryLeader({
            clientRequestId: "chief-r2-10",
            name: "小瞳总主管",
          });
          const chiefThreadId = ThreadId.make("thr-chief-r2-10");
          yield* leaders.updateLeader(chief.leader.id, { pinnedThreadId: chiefThreadId });
          const taskQueue = yield* makeLeaderTaskQueue({ leaders });
          const now = yield* Clock.currentTimeMillis;

          yield* realSql`
            INSERT INTO xtwork_leader_tasks (
              id, leader_id, title, description, project_id, status, tags_json,
              thread_id, origin_leader_id, origin_thread_id, origin_run_id,
              origin_request_message_id, origin_message_id, dispatch_group_id, dispatch_hash,
              workspace_mode, created_at, updated_at, revision
            )
            VALUES (
              'wt-r2-10', ${chief.leader.id}, '两阶段幂等任务', 'desc', 'proj-10', 'done', '[]',
              'thr-wt-r2-10', ${chief.leader.id}, ${chiefThreadId}, 'run-c10',
              'msg-c10', 'msg-c10', 'dg-r2-10', 'h-r2-10',
              'write', ${now}, ${now}, 1
            )
          `;

          const dispatchedCmds: Array<{
            readonly commandId: string;
            readonly messageId: string;
            readonly text: string;
          }> = [];
          let failDispatchOnce = false;
          let seenCommandId: string | undefined;

          const wt = yield* makeLeaderWorkThreads({
            leaders,
            taskQueue,
            orchestrator: {
              getThreadShell: (tid: ThreadId) =>
                Effect.succeed({
                  id: tid,
                  projectId: ProjectId.make("proj-10"),
                  title: "Work",
                  worktreePath: null,
                  deletedAt: null,
                  archivedAt: null,
                }),
              getThreadRecords: (_tid: ThreadId, slices: readonly string[]) => {
                if (slices.includes("messages")) {
                  return Effect.fail(imError("simulated message lookup failure"));
                }
                return Effect.succeed({ runs: [], messages: [], runtimeRequests: [] });
              },
              dispatch: (cmd: {
                readonly commandId: string;
                readonly messageId: string;
                readonly text: string;
              }) =>
                Effect.gen(function* () {
                  if (failDispatchOnce) {
                    failDispatchOnce = false;
                    return yield* imError("simulated clean pre-acceptance dispatch failure");
                  }
                  dispatchedCmds.push({
                    commandId: cmd.commandId,
                    messageId: cmd.messageId,
                    text: cmd.text,
                  });
                  const replayed = seenCommandId === cmd.commandId;
                  seenCommandId = cmd.commandId;
                  return {
                    sequence: 42,
                    replayed,
                    storedEvents: [
                      {
                        sequence: 42,
                        event: {
                          type: "run.created",
                          payload: { id: RunId.make("run-blue-r2-10"), status: "starting" },
                        },
                      },
                    ],
                  };
                }),
            } as never,
          }).pipe(
            Effect.provideService(SqlClient.SqlClient, flakySql as unknown as SqlClient.SqlClient),
          );

          failPostDispatchContinuationOnce = true;
          const blueFail = yield* wt
            .continueTask({
              taskId: "wt-r2-10",
              text: "blue",
              clientRequestId: "req-two-phase-1",
              caller: { kind: "desktop", originThreadId: chiefThreadId },
            })
            .pipe(Effect.result);
          expect(blueFail._tag).toBe("Failure");
          expect(dispatchedCmds.length).toBe(1);

          const [pendingRow] = yield* realSql<{ readonly status: string }>`
            SELECT status
            FROM xtwork_leader_task_continuations
            WHERE task_id = 'wt-r2-10' AND client_request_id = 'req-two-phase-1'
          `;
          expect(pendingRow?.status).toBe("pending");

          const redConflict = yield* wt
            .continueTask({
              taskId: "wt-r2-10",
              text: "red",
              clientRequestId: "req-two-phase-1",
              caller: { kind: "desktop", originThreadId: chiefThreadId },
            })
            .pipe(Effect.result);
          expect(redConflict._tag).toBe("Failure");
          if (redConflict._tag === "Failure") {
            expect(redConflict.failure.code).toBe("CONTINUE_HASH_CONFLICT");
          }
          expect(dispatchedCmds.length).toBe(1);

          const blueReplay = yield* wt.continueTask({
            taskId: "wt-r2-10",
            text: "blue",
            clientRequestId: "req-two-phase-1",
            caller: { kind: "desktop", originThreadId: chiefThreadId },
          });
          expect(blueReplay.runId).toBe("run-blue-r2-10");
          expect(blueReplay.replayed).toBe(true);
          expect(dispatchedCmds.length).toBe(2);
          expect(dispatchedCmds[1]!.commandId).toBe(dispatchedCmds[0]!.commandId);
          expect(dispatchedCmds[1]!.messageId).toBe(dispatchedCmds[0]!.messageId);

          const [acceptedRow] = yield* realSql<{ readonly status: string }>`
            SELECT status
            FROM xtwork_leader_task_continuations
            WHERE task_id = 'wt-r2-10' AND client_request_id = 'req-two-phase-1'
          `;
          expect(acceptedRow?.status).toBe("accepted");

          const blueSecondReplay = yield* wt.continueTask({
            taskId: "wt-r2-10",
            text: "blue",
            clientRequestId: "req-two-phase-1",
            caller: { kind: "desktop", originThreadId: chiefThreadId },
          });
          expect(blueSecondReplay.replayed).toBe(true);
          expect(dispatchedCmds.length).toBe(2);

          failDispatchOnce = true;
          const cleanFail = yield* wt
            .continueTask({
              taskId: "wt-r2-10",
              text: "first-attempt-fail",
              clientRequestId: "req-clean-fail-1",
              caller: { kind: "desktop", originThreadId: chiefThreadId },
            })
            .pipe(Effect.result);
          expect(cleanFail._tag).toBe("Failure");

          const residualRows = yield* realSql<{ readonly status: string }>`
            SELECT status
            FROM xtwork_leader_task_continuations
            WHERE task_id = 'wt-r2-10' AND client_request_id = 'req-clean-fail-1'
          `;
          expect(residualRows.length).toBe(0);

          const retryClean = yield* wt.continueTask({
            taskId: "wt-r2-10",
            text: "retry-with-different-text",
            clientRequestId: "req-clean-fail-1",
            caller: { kind: "desktop", originThreadId: chiefThreadId },
          });
          expect(retryClean.replayed).toBe(false);
          expect(retryClean.runId).toBe("run-blue-r2-10");
        }).pipe(Effect.provide(sqliteMemoryLayer)),
      ),
    );
  });
});
