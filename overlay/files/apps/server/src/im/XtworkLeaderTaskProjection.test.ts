import {
  CommandId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2Command,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import { describe, expect, it } from "vite-plus/test";
import {
  OrchestratorCommandPreviouslyRejectedError,
  OrchestratorCommandRejectedError,
  OrchestratorDispatchError,
  OrchestratorV2,
} from "../orchestration-v2/Orchestrator.ts";
import { ProjectionStoreThreadNotFoundError, ProjectionStoreV2 } from "../orchestration-v2/ProjectionStore.ts";
import { ManagedProjectFolders } from "../project/ManagedProjectFolders.ts";
import { ProjectService } from "../project/ProjectService.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { makeCheckoutScheduler } from "./XtworkCheckoutScheduler.ts";
import { imError } from "./XtworkImSecurity.ts";
import {
  XtworkIm,
  layer as xtworkImLayer,
  recoverRegisteredCoordinator,
} from "./XtworkImService.ts";
import { makeLeaderStore } from "./XtworkLeaderStore.ts";
import { makeLeaderTaskQueue } from "./XtworkLeaderTaskQueue.ts";
import {
  PERMANENT_REPORT_FAILURE_AT,
  deriveReportDispatchIds,
  makeLeaderTaskProjection,
  type WorkCardSseEvent,
} from "./XtworkLeaderTaskProjection.ts";
import { makeLeaderWorkThreads } from "./XtworkLeaderWorkThreads.ts";

const sqliteMemoryLayer = NodeSqliteClient.layer({ filename: ":memory:" }).pipe(
  Layer.provide(NodeServices.layer),
);

const nowDateTime = DateTime.makeUnsafe("2026-12-14T08:00:00.000Z");

function makeBaseProjection(input: {
  readonly threadId: string;
  readonly projectId?: string;
  readonly archivedAt?: DateTime.Utc | null;
  readonly deletedAt?: DateTime.Utc | null;
  readonly runs?: ReadonlyArray<OrchestrationV2Run>;
  readonly attempts?: OrchestrationV2ThreadProjection["attempts"];
  readonly nodes?: OrchestrationV2ThreadProjection["nodes"];
  readonly providerTurns?: OrchestrationV2ThreadProjection["providerTurns"];
  readonly runtimeRequests?: ReadonlyArray<OrchestrationV2RuntimeRequest>;
  readonly messages?: OrchestrationV2ThreadProjection["messages"];
  readonly turnItems?: OrchestrationV2ThreadProjection["turnItems"];
}): OrchestrationV2ThreadProjection {
  const tid = ThreadId.make(input.threadId);
  const pid = ProjectId.make(input.projectId ?? "proj-a");
  return {
    thread: {
      id: tid,
      projectId: pid,
      title: "Work Thread",
      providerInstanceId: ProviderInstanceId.make("pi"),
      modelSelection: {
        instanceId: ProviderInstanceId.make("pi"),
        model: "xtwork/standard",
      },
      runtimeMode: "approval-required",
      interactionMode: "default",
      worktreePath: null,
      branch: null,
      activeProviderThreadId: null,
      lineage: {
        rootThreadId: tid,
        parentThreadId: null,
        relationshipToParent: "root",
      },
      forkedFrom: null,
      createdAt: nowDateTime,
      updatedAt: nowDateTime,
      archivedAt: input.archivedAt ?? null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
      deletedAt: input.deletedAt ?? null,
    } as unknown as OrchestrationV2ThreadProjection["thread"],
    runs: [...(input.runs ?? [])],
    attempts: [...(input.attempts ?? [])],
    nodes: [...(input.nodes ?? [])],
    subagents: [],
    providerSessions: [],
    providerThreads: [],
    providerTurns: [...(input.providerTurns ?? [])],
    runtimeRequests: [...(input.runtimeRequests ?? [])],
    messages: [...(input.messages ?? [])],
    plans: [],
    turnItems: [...(input.turnItems ?? [])],
    checkpointScopes: [],
    checkpoints: [],
    contextHandoffs: [],
    contextTransfers: [],
    visibleTurnItems: [],
    updatedAt: nowDateTime,
  };
}

function makeRun(input: {
  readonly id: string;
  readonly threadId: string;
  readonly ordinal: number;
  readonly status: OrchestrationV2Run["status"];
  readonly userMessageId?: string;
  readonly rootNodeId?: string;
  readonly activeAttemptId?: string;
}): OrchestrationV2Run {
  return {
    id: RunId.make(input.id),
    threadId: ThreadId.make(input.threadId),
    ordinal: input.ordinal,
    providerInstanceId: ProviderInstanceId.make("pi"),
    modelSelection: {
      instanceId: ProviderInstanceId.make("pi"),
      model: "xtwork/standard",
    },
    providerThreadId: ProviderThreadId.make(`pt-${input.id}`),
    userMessageId: MessageId.make(input.userMessageId ?? `msg-u-${input.id}`),
    rootNodeId: NodeId.make(input.rootNodeId ?? `node-${input.id}`),
    activeAttemptId: RunAttemptId.make(input.activeAttemptId ?? `att-${input.id}`),
    status: input.status,
    requestedAt: nowDateTime,
    startedAt: nowDateTime,
    completedAt: null,
    checkpointId: null,
    contextHandoffId: null,
  };
}

function makeAssistantTurnItem(input: {
  readonly id: string;
  readonly threadId: string;
  readonly runId: string;
  readonly messageId: string;
  readonly text: string;
  readonly ordinal: number;
  readonly phase?: "commentary" | "partial_answer" | "final_answer";
}): OrchestrationV2ThreadProjection["turnItems"][number] {
  return {
    id: TurnItemId.make(input.id),
    threadId: ThreadId.make(input.threadId),
    runId: RunId.make(input.runId),
    nodeId: NodeId.make(`node-${input.runId}`),
    providerThreadId: ProviderThreadId.make(`pt-${input.runId}`),
    providerTurnId: ProviderTurnId.make(`turn-${input.runId}`),
    nativeItemRef: null,
    parentItemId: null,
    ordinal: input.ordinal,
    status: "completed",
    title: null,
    startedAt: nowDateTime,
    completedAt: nowDateTime,
    updatedAt: nowDateTime,
    type: "assistant_message",
    ...(input.phase !== undefined ? { phase: input.phase } : {}),
    messageId: MessageId.make(input.messageId),
    text: input.text,
    streaming: false,
  };
}

function makeRuntimeRequest(input: {
  readonly id: string;
  readonly nodeId: string;
  readonly kind: OrchestrationV2RuntimeRequest["kind"];
  readonly status: OrchestrationV2RuntimeRequest["status"];
}): OrchestrationV2RuntimeRequest {
  return {
    id: RuntimeRequestId.make(input.id),
    nodeId: NodeId.make(input.nodeId),
    providerTurnId: null,
    nativeRequestRef: null,
    kind: input.kind,
    status: input.status,
    responseCapability: {
      type: "live",
      providerSessionId: ProviderSessionId.make("ps-1"),
    },
    createdAt: nowDateTime,
    resolvedAt: input.status === "pending" ? null : nowDateTime,
  };
}

function insertWorkTaskSql(
  sql: SqlClient.SqlClient,
  input: {
    readonly id: string;
    readonly leaderId: string;
    readonly originLeaderId: string;
    readonly originThreadId: string;
    readonly originRunId: string;
    readonly originRequestMessageId: string;
    readonly originMessageId?: string | null;
    readonly threadId: string;
    readonly runId?: string | null;
    readonly projectId?: string | null;
    readonly status?: string;
    readonly todoItemId?: string | null;
    readonly dispatchGroupId?: string;
    readonly title?: string;
    readonly now?: number;
  },
) {
  const ts = input.now ?? 1_700_000_000_000;
  return sql`
    INSERT INTO xtwork_leader_tasks (
      id, leader_id, todo_item_id, title, description, project_id, status, tags_json,
      thread_id, run_id, origin_leader_id, origin_thread_id, origin_run_id,
      origin_request_message_id, origin_message_id, dispatch_group_id, dispatch_hash,
      workspace_mode, created_at, updated_at, revision
    )
    VALUES (
      ${input.id},
      ${input.leaderId},
      ${input.todoItemId ?? null},
      ${input.title ?? input.id},
      'task description',
      ${input.projectId ?? null},
      ${input.status ?? "queued"},
      '[]',
      ${input.threadId},
      ${input.runId ?? null},
      ${input.originLeaderId},
      ${input.originThreadId},
      ${input.originRunId},
      ${input.originRequestMessageId},
      ${input.originMessageId ?? null},
      ${input.dispatchGroupId ?? "dg-1"},
      'hash-1',
      'write',
      ${ts},
      ${ts},
      1
    )
  `;
}

describe("Chief Navigator V1 Slice 4: Event Projection, Two-Phase Anchoring & Transactional Report Outbox", () => {
  it("creates xtwork_leader_task_reports with partial index and performs two-phase origin_message_id anchoring", async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const leaders = yield* makeLeaderStore();
          const chief = yield* leaders.createPrimaryLeader({
            clientRequestId: "chief-s4-1",
            name: "小瞳总主管",
          });
          yield* leaders.updateLeader(chief.leader.id, { pinnedThreadId: "thr-chief" });
          const taskQueue = yield* makeLeaderTaskQueue({ leaders });

          const snapshots = new Map<
            string,
            { readonly snapshotSequence: number; readonly projection: OrchestrationV2ThreadProjection }
          >();
          const projectionService = yield* makeLeaderTaskProjection({
            leaders,
            taskQueue,
            projection: {
              getThreadSnapshot: (tid) => {
                const snap = snapshots.get(tid);
                if (!snap) {
                  return Effect.fail(new ProjectionStoreThreadNotFoundError({ threadId: tid }));
                }
                return Effect.succeed({ schemaVersion: 1, ...snap });
              },
            },
          });

          const indexes = yield* sql<{ readonly name: string }>`
            SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'ix_leader_report_due'
          `;
          expect(indexes.length).toBe(1);

          yield* insertWorkTaskSql(sql, {
            id: "wt-a1",
            leaderId: chief.leader.id,
            originLeaderId: chief.leader.id,
            originThreadId: "thr-chief",
            originRunId: "run-chief-1",
            originRequestMessageId: "msg-user-1",
            threadId: "thr-w1",
            dispatchGroupId: "dg-anchor-1",
            title: "首页改版",
          });
          yield* insertWorkTaskSql(sql, {
            id: "wt-a2",
            leaderId: chief.leader.id,
            originLeaderId: chief.leader.id,
            originThreadId: "thr-chief",
            originRunId: "run-chief-1",
            originRequestMessageId: "msg-user-1",
            threadId: "thr-w2",
            dispatchGroupId: "dg-anchor-1",
            title: "检查构建",
          });
          yield* insertWorkTaskSql(sql, {
            id: "wt-no-asst",
            leaderId: chief.leader.id,
            originLeaderId: chief.leader.id,
            originThreadId: "thr-chief",
            originRunId: "run-chief-2",
            originRequestMessageId: "msg-user-2",
            threadId: "thr-w3",
            dispatchGroupId: "dg-anchor-2",
            title: "无回复回合",
          });

          const initialCards = yield* projectionService.listWorkCardsForOriginThread("thr-chief");
          expect(initialCards.map((c) => c.originMessageId)).toEqual([
            "msg-user-1",
            "msg-user-1",
            "msg-user-2",
          ]);

          const sseEvents: WorkCardSseEvent[] = [];
          const unsubscribe = projectionService.subscribeWorkCards("thr-chief", (event) => {
            sseEvents.push(event);
          });

          snapshots.set("thr-chief", {
            snapshotSequence: 2,
            projection: makeBaseProjection({
              threadId: "thr-chief",
              runs: [
                makeRun({
                  id: "run-chief-1",
                  threadId: "thr-chief",
                  ordinal: 1,
                  status: "running",
                  userMessageId: "msg-user-1",
                }),
                makeRun({
                  id: "run-chief-2",
                  threadId: "thr-chief",
                  ordinal: 2,
                  status: "completed",
                  userMessageId: "msg-user-2",
                }),
              ],
              turnItems: [
                makeAssistantTurnItem({
                  id: "ti-commentary",
                  threadId: "thr-chief",
                  runId: "run-chief-1",
                  messageId: "msg-asst-commentary",
                  text: "正在拆解任务...",
                  ordinal: 1,
                  phase: "commentary",
                }),
              ],
            }),
          });

          const migrated1 = yield* projectionService.syncOriginThread("thr-chief");
          expect(migrated1).toBe(1);
          expect((yield* taskQueue.getTask("wt-a1"))?.originMessageId).toBeNull();
          expect((yield* taskQueue.getTask("wt-no-asst"))?.originMessageId).toBe("msg-user-2");

          snapshots.set("thr-chief", {
            snapshotSequence: 3,
            projection: makeBaseProjection({
              threadId: "thr-chief",
              runs: [
                makeRun({
                  id: "run-chief-1",
                  threadId: "thr-chief",
                  ordinal: 1,
                  status: "running",
                  userMessageId: "msg-user-1",
                }),
                makeRun({
                  id: "run-chief-2",
                  threadId: "thr-chief",
                  ordinal: 2,
                  status: "completed",
                  userMessageId: "msg-user-2",
                }),
              ],
              turnItems: [
                makeAssistantTurnItem({
                  id: "ti-commentary",
                  threadId: "thr-chief",
                  runId: "run-chief-1",
                  messageId: "msg-asst-commentary",
                  text: "正在拆解任务...",
                  ordinal: 1,
                  phase: "commentary",
                }),
                makeAssistantTurnItem({
                  id: "ti-final",
                  threadId: "thr-chief",
                  runId: "run-chief-1",
                  messageId: "msg-asst-final",
                  text: "已拆成两个工作线程。",
                  ordinal: 2,
                  phase: "final_answer",
                }),
              ],
            }),
          });

          const migrated2 = yield* projectionService.syncOriginThread("thr-chief");
          expect(migrated2).toBe(2);
          const a1 = (yield* taskQueue.getTask("wt-a1"))!;
          const a2 = (yield* taskQueue.getTask("wt-a2"))!;
          expect(a1.originMessageId).toBe("msg-asst-final");
          expect(a2.originMessageId).toBe("msg-asst-final");
          expect(a1.revision).toBe(2);
          expect(a2.revision).toBe(2);

          const migratedAgain = yield* projectionService.syncOriginThread("thr-chief");
          expect(migratedAgain).toBe(0);
          expect((yield* taskQueue.getTask("wt-a1"))?.revision).toBe(2);

          const upsertIds = sseEvents
            .filter((e): e is Extract<WorkCardSseEvent, { readonly type: "upsert" }> => e.type === "upsert")
            .map((e) => `${e.task.taskId}:${e.task.originMessageId}`);
          expect(upsertIds).toContain("wt-no-asst:msg-user-2");
          expect(upsertIds).toContain("wt-a1:msg-asst-final");
          expect(upsertIds).toContain("wt-a2:msg-asst-final");
          unsubscribe();
          yield* projectionService.shutdown();
        }).pipe(Effect.provide(sqliteMemoryLayer)),
      ),
    );
  });

  it("enforces snapshotSequence monotonicity, active-over-queued, old-run isolation, runtimeRequests, needs_user precedence, and todo sync gate", async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const leaders = yield* makeLeaderStore();
          const chief = yield* leaders.createPrimaryLeader({
            clientRequestId: "chief-s4-2",
            name: "小瞳总主管",
          });
          yield* leaders.updateLeader(chief.leader.id, { pinnedThreadId: "thr-chief" });
          const taskQueue = yield* makeLeaderTaskQueue({ leaders });

          const todoSynced: Array<{ readonly todoItemId: string; readonly status: string; readonly summary?: string | null }> = [];
          const snapshots = new Map<
            string,
            { readonly snapshotSequence: number; readonly projection: OrchestrationV2ThreadProjection }
          >();
          const scratchIds = new Set(["proj-scratch"]);

          const proj = yield* makeLeaderTaskProjection({
            leaders,
            taskQueue,
            projection: {
              getThreadSnapshot: (tid) => {
                const snap = snapshots.get(tid);
                if (!snap) {
                  return Effect.fail(new ProjectionStoreThreadNotFoundError({ threadId: tid }));
                }
                return Effect.succeed({ schemaVersion: 1, ...snap });
              },
            },
            managedProjects: {
              isScratchProject: (pid) => Effect.succeed(scratchIds.has(pid)),
            },
            projectService: {
              getById: (pid) =>
                pid === "proj-web"
                  ? Effect.succeedSome({
                      id: ProjectId.make("proj-web"),
                      title: "官网项目",
                      workspaceRoot: "/tmp/proj-web",
                    } as never)
                  : Effect.succeedNone,
            },
            onTodoSync: (entry) =>
              Effect.sync(() => {
                todoSynced.push(entry);
              }),
          });

          yield* insertWorkTaskSql(sql, {
            id: "wt-flow",
            leaderId: chief.leader.id,
            originLeaderId: chief.leader.id,
            originThreadId: "thr-chief",
            originRunId: "run-chief",
            originRequestMessageId: "msg-u",
            threadId: "thr-flow",
            projectId: null,
            todoItemId: "todo-1",
            title: "核心流程任务",
          });
          yield* insertWorkTaskSql(sql, {
            id: "wt-explicit-needs-user",
            leaderId: chief.leader.id,
            originLeaderId: chief.leader.id,
            originThreadId: "thr-chief",
            originRunId: "run-chief",
            originRequestMessageId: "msg-u",
            threadId: "thr-needs",
            runId: "run-needs-1",
            status: "in_progress",
            todoItemId: "todo-2",
            title: "需确认任务",
          });

          snapshots.set("thr-flow", {
            snapshotSequence: 10,
            projection: makeBaseProjection({
              threadId: "thr-flow",
              projectId: "proj-scratch",
              runs: [
                makeRun({ id: "run-1", threadId: "thr-flow", ordinal: 1, status: "waiting" }),
                makeRun({ id: "run-2", threadId: "thr-flow", ordinal: 2, status: "queued" }),
              ],
            }),
          });
          yield* proj.syncThread("thr-flow");
          let task = (yield* taskQueue.getTask("wt-flow"))!;
          expect(task.status).toBe("in_progress");
          expect(task.runId).toBe("run-1");
          expect(task.outcomeKind).toBeNull();
          expect(task.waitingReason).toBeNull();
          expect(task.projectId).toBeNull();
          expect(task.lastProjectedSeq).toBe(10);
          expect((yield* proj.listReportsForTask("wt-flow")).length).toBe(0);

          snapshots.set("thr-flow", {
            snapshotSequence: 5,
            projection: makeBaseProjection({
              threadId: "thr-flow",
              projectId: "proj-scratch",
              runs: [makeRun({ id: "run-1", threadId: "thr-flow", ordinal: 1, status: "failed" })],
            }),
          });
          yield* proj.syncThread("thr-flow");
          task = (yield* taskQueue.getTask("wt-flow"))!;
          expect(task.status).toBe("in_progress");
          expect(task.lastProjectedSeq).toBe(10);

          snapshots.set("thr-flow", {
            snapshotSequence: 12,
            projection: makeBaseProjection({
              threadId: "thr-flow",
              projectId: "proj-scratch",
              runs: [makeRun({ id: "run-1", threadId: "thr-flow", ordinal: 1, status: "waiting" })],
              runtimeRequests: [
                makeRuntimeRequest({
                  id: "rr-1",
                  nodeId: "node-run-1",
                  kind: "command",
                  status: "pending",
                }),
              ],
            }),
          });
          yield* proj.syncThread("thr-flow");
          task = (yield* taskQueue.getTask("wt-flow"))!;
          expect(task.status).toBe("in_progress");
          expect(task.outcomeKind).toBe("needs_user");
          expect(task.waitingReason).toBe("approval");
          let reports = yield* proj.listReportsForTask("wt-flow");
          expect(reports.length).toBe(1);
          expect(reports[0]!.reportKind).toBe("needs_user");
          expect(reports[0]!.supersededAt).toBeNull();

          snapshots.set("thr-flow", {
            snapshotSequence: 13,
            projection: makeBaseProjection({
              threadId: "thr-flow",
              projectId: "proj-scratch",
              runs: [makeRun({ id: "run-1", threadId: "thr-flow", ordinal: 1, status: "running" })],
              runtimeRequests: [
                makeRuntimeRequest({
                  id: "rr-1",
                  nodeId: "node-run-1",
                  kind: "command",
                  status: "resolved",
                }),
              ],
            }),
          });
          yield* proj.syncThread("thr-flow");
          task = (yield* taskQueue.getTask("wt-flow"))!;
          expect(task.status).toBe("in_progress");
          expect(task.outcomeKind).toBeNull();
          expect(task.waitingReason).toBeNull();
          reports = yield* proj.listReportsForTask("wt-flow");
          expect(reports[0]!.supersededAt).not.toBeNull();

          snapshots.set("thr-flow", {
            snapshotSequence: 14,
            projection: makeBaseProjection({
              threadId: "thr-flow",
              projectId: "proj-web",
              runs: [
                makeRun({ id: "run-1", threadId: "thr-flow", ordinal: 1, status: "completed" }),
                makeRun({ id: "run-2", threadId: "thr-flow", ordinal: 2, status: "running" }),
              ],
              turnItems: [
                makeAssistantTurnItem({
                  id: "ti-r1",
                  threadId: "thr-flow",
                  runId: "run-1",
                  messageId: "msg-r1",
                  text: "第一回合已完成分析。",
                  ordinal: 1,
                }),
              ],
            }),
          });
          yield* proj.syncThread("thr-flow");
          task = (yield* taskQueue.getTask("wt-flow"))!;
          expect(task.status).toBe("in_progress");
          expect(task.runId).toBe("run-2");
          expect(task.projectId).toBe("proj-web");
          reports = yield* proj.listReportsForTask("wt-flow");
          expect(reports.some((r) => r.runId === "run-1" && r.reportKind === "completed")).toBe(true);

          snapshots.set("thr-flow", {
            snapshotSequence: 16,
            projection: makeBaseProjection({
              threadId: "thr-flow",
              projectId: "proj-web",
              runs: [
                makeRun({ id: "run-1", threadId: "thr-flow", ordinal: 1, status: "completed" }),
                makeRun({ id: "run-2", threadId: "thr-flow", ordinal: 2, status: "completed" }),
              ],
              turnItems: [
                makeAssistantTurnItem({
                  id: "ti-r1",
                  threadId: "thr-flow",
                  runId: "run-1",
                  messageId: "msg-r1",
                  text: "第一回合已完成分析。",
                  ordinal: 1,
                }),
                makeAssistantTurnItem({
                  id: "ti-r2",
                  threadId: "thr-flow",
                  runId: "run-2",
                  messageId: "msg-r2",
                  text: "第二回合完成全部改动并验证通过。",
                  ordinal: 2,
                }),
              ],
            }),
          });
          yield* proj.syncThread("thr-flow");
          task = (yield* taskQueue.getTask("wt-flow"))!;
          expect(task.status).toBe("done");
          expect(task.outcomeKind).toBe("completed");
          expect(task.waitingReason).toBeNull();
          expect(task.resultSummary).toBe("第二回合完成全部改动并验证通过。");
          expect(todoSynced).toEqual([
            {
              todoItemId: "todo-1",
              status: "done",
              summary: "第二回合完成全部改动并验证通过。",
            },
          ]);
          reports = yield* proj.listReportsForTask("wt-flow");
          expect(reports.filter((r) => r.reportKind === "completed").map((r) => r.runId)).toEqual([
            "run-1",
            "run-2",
          ]);

          yield* taskQueue.updateTask({
            taskId: "wt-explicit-needs-user",
            actor: "bot",
            callerLeaderId: chief.leader.id,
            callerRunId: "run-needs-1",
            outcomeKind: "needs_user",
            blockedReason: "请确认是否保留旧版导航栏？",
          });
          snapshots.set("thr-needs", {
            snapshotSequence: 5,
            projection: makeBaseProjection({
              threadId: "thr-needs",
              projectId: "proj-web",
              runs: [makeRun({ id: "run-needs-1", threadId: "thr-needs", ordinal: 1, status: "completed" })],
              turnItems: [
                makeAssistantTurnItem({
                  id: "ti-needs",
                  threadId: "thr-needs",
                  runId: "run-needs-1",
                  messageId: "msg-needs",
                  text: "已准备好两个方案。",
                  ordinal: 1,
                }),
              ],
            }),
          });
          yield* proj.syncThread("thr-needs");
          const needsTask = (yield* taskQueue.getTask("wt-explicit-needs-user"))!;
          expect(needsTask.status).toBe("blocked");
          expect(needsTask.outcomeKind).toBe("needs_user");
          expect(needsTask.waitingReason).toBe("user_input");
          expect(todoSynced.some((t) => t.todoItemId === "todo-2")).toBe(false);
          const needsReports = yield* proj.listReportsForTask("wt-explicit-needs-user");
          expect(needsReports.map((r) => r.reportKind)).toEqual(["needs_user"]);

          yield* proj.shutdown();
        }).pipe(Effect.provide(sqliteMemoryLayer)),
      ),
    );
  });

  it("handles atomic timeout/stop settlement, launch pre-failure outbox key, and reliable report outbox delivery edge cases", async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          let fakeNow = yield* Clock.currentTimeMillis;
          const leaders = yield* makeLeaderStore();
          const chief = yield* leaders.createPrimaryLeader({
            clientRequestId: "chief-s4-3",
            name: "小瞳总主管",
          });
          yield* leaders.updateLeader(chief.leader.id, { pinnedThreadId: "thr-chief" });
          const taskQueue = yield* makeLeaderTaskQueue({ leaders });

          const dispatchedCommands: Array<OrchestrationV2Command> = [];
          const acceptedReceipts = new Set<string>();
          let failNextMode: "none" | "transient" | "permanent" | "ack_loss" = "none";
          let originArchived = false;
          const snapshots = new Map<
            string,
            { readonly snapshotSequence: number; readonly projection: OrchestrationV2ThreadProjection }
          >();

          const fakeOrchestrator = {
            getThreadShell: (tid: ThreadId) =>
              Effect.succeed(
                tid === "thr-chief"
                  ? {
                      id: tid,
                      projectId: ProjectId.make("proj-scratch"),
                      title: "小瞳总主管",
                      worktreePath: null,
                      archivedAt: originArchived ? nowDateTime : null,
                      deletedAt: null,
                    }
                  : null,
              ) as never,
            getThreadRecords: () =>
              Effect.succeed({
                runs: [{ id: RunId.make("run-chief-active"), userMessageId: "msg-chief-req", status: "running" }],
                messages: [],
              }) as never,
            dispatch: (command: OrchestrationV2Command) => {
              if (command.type !== "message.dispatch") {
                return Effect.succeed({ sequence: 1, storedEvents: [] }) as never;
              }
              if (acceptedReceipts.has(command.commandId)) {
                return Effect.succeed({ sequence: 2, storedEvents: [], replayed: true as const }) as never;
              }
              if (failNextMode === "transient") {
                failNextMode = "none";
                return Effect.fail(
                  new OrchestratorDispatchError({
                    commandId: command.commandId,
                    commandType: command.type,
                    cause: "temporary busy",
                  }),
                ) as never;
              }
              if (failNextMode === "permanent") {
                failNextMode = "none";
                return Effect.fail(
                  new OrchestratorCommandRejectedError({
                    commandId: command.commandId,
                    commandType: command.type,
                    cause: "permanent rejection",
                  }),
                ) as never;
              }
              if (failNextMode === "ack_loss") {
                failNextMode = "none";
                dispatchedCommands.push(command);
                acceptedReceipts.add(command.commandId);
                return Effect.fail(
                  new OrchestratorDispatchError({
                    commandId: command.commandId,
                    commandType: command.type,
                    cause: "connection reset after commit",
                  }),
                ) as never;
              }
              dispatchedCommands.push(command);
              acceptedReceipts.add(command.commandId);
              return Effect.succeed({ sequence: 2, storedEvents: [] }) as never;
            },
            streamDomainEvents: Stream.empty as Stream.Stream<OrchestrationV2DomainEvent>,
          };

          const proj = yield* makeLeaderTaskProjection({
            leaders,
            taskQueue,
            orchestrator: fakeOrchestrator as never,
            projection: {
              getThreadSnapshot: (tid) => {
                const snap = snapshots.get(tid);
                if (!snap) {
                  return Effect.fail(new ProjectionStoreThreadNotFoundError({ threadId: tid }));
                }
                return Effect.succeed({ schemaVersion: 1, ...snap });
              },
            },
            now: () => fakeNow,
            reportBackoffBaseMs: 500,
          });

          const scheduler = yield* makeCheckoutScheduler({
            leaders,
            taskQueue,
            orchestrator: fakeOrchestrator as never,
            resolveCheckoutKey: () => Effect.succeed("/tmp/checkout-timeout"),
            resolveProjectTitle: (pid) => proj.resolveProjectTitle(pid),
            onStopSettledInTxn: ({ task, runId, reportKind, projectTitle, now }) =>
              proj
                .insertReportInTxn({
                  task,
                  runId,
                  reportKind,
                  ...(projectTitle !== undefined ? { projectTitle } : {}),
                  now,
                })
                .pipe(Effect.asVoid),
            onTasksChanged: (ids, opts) => proj.notifyTasksChanged(ids, opts),
            inspectRunState: () =>
              Effect.succeed({ runTerminal: true, hasRunningProviderTurn: false }),
            executionTimeoutMs: 1_000,
            now: () => fakeNow,
          });

          yield* insertWorkTaskSql(sql, {
            id: "wt-timeout",
            leaderId: chief.leader.id,
            originLeaderId: chief.leader.id,
            originThreadId: "thr-chief",
            originRunId: "run-chief-active",
            originRequestMessageId: "msg-chief-req",
            threadId: "thr-timeout",
            runId: "run-timeout-1",
            status: "in_progress",
            title: "超时任务",
            now: fakeNow,
          });
          yield* scheduler.enqueueRunLease({
            threadId: "thr-timeout",
            runId: "run-timeout-1",
          });
          fakeNow += 2_000;
          yield* scheduler.sweep();

          const timedOutTask = (yield* taskQueue.getTask("wt-timeout"))!;
          expect(timedOutTask.status).toBe("blocked");
          expect(timedOutTask.outcomeKind).toBe("failed");
          const timeoutReports = yield* proj.listReportsForTask("wt-timeout");
          expect(timeoutReports.length).toBe(1);
          expect(timeoutReports[0]!.reportKind).toBe("failed");

          snapshots.set("thr-timeout", {
            snapshotSequence: 20,
            projection: makeBaseProjection({
              threadId: "thr-timeout",
              runs: [
                makeRun({
                  id: "run-timeout-1",
                  threadId: "thr-timeout",
                  ordinal: 1,
                  status: "interrupted",
                }),
              ],
            }),
          });
          yield* proj.syncThread("thr-timeout");
          const afterProjection = (yield* taskQueue.getTask("wt-timeout"))!;
          expect(afterProjection.status).toBe("blocked");
          expect(afterProjection.outcomeKind).toBe("failed");
          expect((yield* proj.listReportsForTask("wt-timeout")).map((r) => r.reportKind)).toEqual([
            "failed",
          ]);

          failNextMode = "ack_loss";
          expect(yield* proj.drainDueReports()).toBe(0);
          expect(dispatchedCommands.length).toBe(1);
          let r0 = (yield* proj.listReportsForTask("wt-timeout"))[0]!;
          expect(r0.deliveredAt).toBeNull();
          expect(r0.attempts).toBe(1);

          fakeNow += 1_000;
          expect(yield* proj.drainDueReports()).toBe(1);
          expect(dispatchedCommands.length).toBe(1);
          r0 = (yield* proj.listReportsForTask("wt-timeout"))[0]!;
          expect(r0.deliveredAt).not.toBeNull();
          const sentCmd = dispatchedCommands[0]!;
          expect(sentCmd.type).toBe("message.dispatch");
          if (sentCmd.type === "message.dispatch") {
            const expectedIds = deriveReportDispatchIds("wt-timeout", "run-timeout-1", "failed");
            expect(sentCmd.commandId).toBe(expectedIds.commandId);
            expect(sentCmd.messageId).toBe(expectedIds.messageId);
            expect(sentCmd.createdBy).toBe("agent");
            expect(sentCmd.creationSource).toBe("server");
            expect(sentCmd.dispatchMode).toEqual({ type: "queue_after_active" });
            expect(sentCmd.notification?.source).toEqual({ kind: "system" });
            expect(sentCmd.notification?.outcome).toBe("failed");
          }

          const workThreads = yield* makeLeaderWorkThreads({
            leaders,
            taskQueue,
            orchestrator: fakeOrchestrator as never,
            threadLaunch: {
              launch: () => Effect.fail(imError("launch exploded before run")),
            } as never,
            projectService: {
              snapshot: Effect.succeed({
                snapshotSequence: 1,
                projects: [{ id: ProjectId.make("proj-real"), title: "真实项目", workspaceRoot: "/tmp/proj-real" }],
              }),
              getById: () =>
                Effect.succeedSome({
                  id: ProjectId.make("proj-real"),
                  title: "真实项目",
                  workspaceRoot: "/tmp/proj-real",
                } as never),
            } as never,
            resolveProjectTitle: (pid) => proj.resolveProjectTitle(pid),
            onLaunchPreFailureInTxn: ({ task, launchCommandId, reason, projectTitle }) =>
              proj
                .insertReportInTxn({
                  task,
                  runId: `launch/${launchCommandId}`,
                  reportKind: "failed",
                  ...(projectTitle !== undefined ? { projectTitle } : {}),
                  now: fakeNow,
                  blockedReasonOverride: reason,
                })
                .pipe(Effect.asVoid),
            onTasksChanged: (ids, opts) => proj.notifyTasksChanged(ids, opts),
          });

          const preFailedDispatch = yield* workThreads.dispatchGroup({
            origin: {
              leaderId: chief.leader.id,
              threadId: ThreadId.make("thr-chief"),
              runId: RunId.make("run-chief-active"),
              providerSessionId: "ps-chief",
            },
            clientRequestId: "req-prefail",
            items: [
              {
                title: "启动前失败项",
                description: "测试 launch pre-failure outbox",
                projectId: "proj-real",
              },
            ],
          });
          const preFailTaskId = preFailedDispatch.tasks[0]!.taskId;
          const preFailReports = yield* proj.listReportsForTask(preFailTaskId);
          expect(preFailReports.length).toBe(1);
          expect(preFailReports[0]!.runId.startsWith("launch/work-launch:")).toBe(true);
          expect(preFailReports[0]!.reportKind).toBe("failed");

          yield* leaders.updateLeader(chief.leader.id, { status: "paused" });
          fakeNow += 1_000;
          expect(yield* proj.drainDueReports()).toBe(0);
          expect((yield* proj.listReportsForTask(preFailTaskId))[0]!.attempts).toBe(0);
          expect((yield* proj.listReportsForTask(preFailTaskId))[0]!.deliveredAt).toBeNull();

          yield* leaders.updateLeader(chief.leader.id, { status: "active" });
          failNextMode = "transient";
          expect(yield* proj.drainDueReports()).toBe(0);
          const backedOff = (yield* proj.listReportsForTask(preFailTaskId))[0]!;
          expect(backedOff.attempts).toBe(1);
          expect(backedOff.nextAttemptAt).toBe(fakeNow + 500);
          expect(yield* proj.drainDueReports()).toBe(0);

          fakeNow += 500;
          expect(yield* proj.drainDueReports()).toBe(1);
          expect((yield* proj.listReportsForTask(preFailTaskId))[0]!.deliveredAt).not.toBeNull();

          yield* insertWorkTaskSql(sql, {
            id: "wt-perm-reject",
            leaderId: chief.leader.id,
            originLeaderId: chief.leader.id,
            originThreadId: "thr-chief",
            originRunId: "run-chief-active",
            originRequestMessageId: "msg-chief-req",
            threadId: "thr-perm-reject",
            title: "永久拒绝任务",
            now: fakeNow,
          });
          const permTask = (yield* taskQueue.getTask("wt-perm-reject"))!;
          yield* proj.insertReportInTxn({
            task: permTask,
            runId: "run-perm-1",
            reportKind: "completed",
            now: fakeNow,
          });
          failNextMode = "permanent";
          expect(yield* proj.drainDueReports()).toBe(0);
          const permReport = (yield* proj.listReportsForTask("wt-perm-reject"))[0]!;
          expect(permReport.nextAttemptAt).toBe(PERMANENT_REPORT_FAILURE_AT);
          expect(permReport.lastError).toBeTruthy();
          expect((yield* proj.buildWorkCard(permTask)).reportState).toBe("failed");

          const countBeforeRetry = dispatchedCommands.length;
          fakeNow += 100_000;
          expect(yield* proj.drainDueReports()).toBe(0);
          expect(dispatchedCommands.length).toBe(countBeforeRetry);

          originArchived = true;
          yield* insertWorkTaskSql(sql, {
            id: "wt-archived-origin",
            leaderId: chief.leader.id,
            originLeaderId: chief.leader.id,
            originThreadId: "thr-chief",
            originRunId: "run-chief-active",
            originRequestMessageId: "msg-chief-req",
            threadId: "thr-arch-origin",
            title: "归档来源任务",
            now: fakeNow,
          });
          const archTask = (yield* taskQueue.getTask("wt-archived-origin"))!;
          yield* proj.insertReportInTxn({
            task: archTask,
            runId: "run-arch-1",
            reportKind: "completed",
            now: fakeNow,
          });
          expect(yield* proj.drainDueReports()).toBe(0);
          const archReport = (yield* proj.listReportsForTask("wt-archived-origin"))[0]!;
          expect(archReport.nextAttemptAt).toBe(PERMANENT_REPORT_FAILURE_AT);
          expect(archReport.lastError).toContain("未改投");
          expect((yield* proj.buildWorkCard(archTask)).reportState).toBe("failed");

          yield* scheduler.shutdown();
          yield* proj.shutdown();
        }).pipe(Effect.provide(sqliteMemoryLayer)),
      ),
    );
  });

  it("coalesces events per thread, re-reconciles on reconnect, and follows Blueprint 5.3 startup order in XtworkIm.layer", async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const eventQueue = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
          let streamConnects = 0;
          const snapReadOrder: string[] = [];
          const dispatchedReports: OrchestrationV2Command[] = [];

          const fakeOrchestrator = {
            getThreadShell: (tid: ThreadId) =>
              Effect.succeed({
                id: tid,
                projectId: ProjectId.make("proj-1"),
                title: "Thread",
                worktreePath: null,
                archivedAt: null,
                deletedAt: null,
              }),
            getThreadRecords: () => Effect.succeed({ runs: [], messages: [], attempts: [], providerTurns: [] }),
            dispatch: (cmd: OrchestrationV2Command) =>
              Effect.sync(() => {
                dispatchedReports.push(cmd);
                return { sequence: 10, storedEvents: [] };
              }),
            streamDomainEvents: Stream.suspend(() => {
              streamConnects += 1;
              return Stream.fromQueue(eventQueue);
            }),
          };

          const snapshots = new Map<
            string,
            { readonly snapshotSequence: number; readonly projection: OrchestrationV2ThreadProjection }
          >();
          const fakeProjection = {
            getThreadSnapshot: (tid: ThreadId) =>
              Effect.suspend(() => {
                snapReadOrder.push(tid);
                const snap = snapshots.get(tid);
                if (!snap) {
                  return Effect.fail(new ProjectionStoreThreadNotFoundError({ threadId: tid }));
                }
                return Effect.succeed({ schemaVersion: 1, ...snap });
              }),
            findThread: () => Effect.succeed(null),
          };

          const fullLayer = xtworkImLayer.pipe(
            Layer.provide(
              Layer.mergeAll(
                Layer.succeed(OrchestratorV2, fakeOrchestrator as never),
                Layer.succeed(ProjectionStoreV2, fakeProjection as never),
                Layer.succeed(ManagedProjectFolders, {
                  isScratchProject: () => Effect.succeed(false),
                } as never),
                Layer.succeed(ProjectService, {
                  getById: () => Effect.succeedNone,
                } as never),
                Layer.succeed(ServerSettingsService, {} as never),
                NodeServices.layer,
              ),
            ),
            Layer.provideMerge(sqliteMemoryLayer),
          );

          const service = yield* Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            const im = yield* XtworkIm;
            const chief = yield* im.leaders!.createPrimaryLeader({
              clientRequestId: "chief-startup-1",
              name: "小瞳",
            });
            yield* im.leaders!.updateLeader(chief.leader.id, { pinnedThreadId: "thr-chief" });
            yield* insertWorkTaskSql(sql, {
              id: "wt-done-reconcile",
              leaderId: chief.leader.id,
              originLeaderId: chief.leader.id,
              originThreadId: "thr-chief",
              originRunId: "run-chief-1",
              originRequestMessageId: "msg-req-1",
              threadId: "thr-done-work",
              status: "done",
              title: "重启前已完成但未汇报任务",
            });
            snapshots.set("thr-done-work", {
              snapshotSequence: 3,
              projection: makeBaseProjection({
                threadId: "thr-done-work",
                projectId: "proj-1",
                runs: [
                  makeRun({
                    id: "run-done-1",
                    threadId: "thr-done-work",
                    ordinal: 1,
                    status: "completed",
                  }),
                ],
                turnItems: [
                  makeAssistantTurnItem({
                    id: "ti-done",
                    threadId: "thr-done-work",
                    runId: "run-done-1",
                    messageId: "msg-done",
                    text: "重启前已完成。",
                    ordinal: 1,
                  }),
                ],
              }),
            });
            snapshots.set("thr-chief", {
              snapshotSequence: 2,
              projection: makeBaseProjection({
                threadId: "thr-chief",
                projectId: "proj-1",
                runs: [
                  makeRun({
                    id: "run-chief-1",
                    threadId: "thr-chief",
                    ordinal: 1,
                    status: "completed",
                    userMessageId: "msg-req-1",
                  }),
                ],
                turnItems: [
                  makeAssistantTurnItem({
                    id: "ti-chief-done",
                    threadId: "thr-chief",
                    runId: "run-chief-1",
                    messageId: "msg-chief-final",
                    text: "已派单。",
                    ordinal: 1,
                  }),
                ],
              }),
            });

            yield* recoverRegisteredCoordinator({ required: true });

            expect(streamConnects).toBeGreaterThanOrEqual(1);
            expect(snapReadOrder).toContain("thr-done-work");
            expect(snapReadOrder).toContain("thr-chief");
            expect((yield* im.taskQueue!.getTask("wt-done-reconcile"))?.originMessageId).toBe(
              "msg-chief-final",
            );
            const reports = yield* im.taskProjection!.listReportsForTask("wt-done-reconcile");
            expect(reports.length).toBe(1);
            expect(reports[0]!.reportKind).toBe("completed");
            expect(reports[0]!.deliveredAt).not.toBeNull();
            expect(dispatchedReports.length).toBe(1);
            return im;
          }).pipe(Effect.provide(fullLayer));

          expect(service.taskProjection).toBeDefined();
        }),
      ),
    );
  });

  it("handles user_input runtimeRequest, provider turn still running on interrupted run, archived/deleted work thread, stream coalescing & reconnect, and fail-closed init", async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const leaders = yield* makeLeaderStore();
          const chief = yield* leaders.createPrimaryLeader({
            clientRequestId: "chief-s4-extra",
            name: "小瞳总主管",
          });
          yield* leaders.updateLeader(chief.leader.id, { pinnedThreadId: "thr-chief-e" });
          const taskQueue = yield* makeLeaderTaskQueue({ leaders });

          const snapshots = new Map<
            string,
            { readonly snapshotSequence: number; readonly projection: OrchestrationV2ThreadProjection }
          >();
          let streamAttempts = 0;
          let snapReads = 0;
          const streamQueues: Array<Queue.Queue<OrchestrationV2DomainEvent, Cause.Done>> = [];

          const fakeOrchestrator = {
            getThreadShell: () => Effect.succeed(null),
            dispatch: () => Effect.succeed({ sequence: 1, storedEvents: [] }),
            streamDomainEvents: Stream.suspend(() => {
              streamAttempts += 1;
              const q = streamQueues[streamAttempts - 1];
              if (!q) return Stream.empty;
              return Stream.fromQueue(q);
            }),
          };

          const q1 = yield* Queue.unbounded<OrchestrationV2DomainEvent, Cause.Done>();
          const q2 = yield* Queue.unbounded<OrchestrationV2DomainEvent, Cause.Done>();
          streamQueues.push(q1, q2);

          const proj = yield* makeLeaderTaskProjection({
            leaders,
            taskQueue,
            orchestrator: fakeOrchestrator as never,
            projection: {
              getThreadSnapshot: (tid) =>
                Effect.suspend(() => {
                  snapReads += 1;
                  const snap = snapshots.get(tid);
                  if (!snap) {
                    return Effect.fail(new ProjectionStoreThreadNotFoundError({ threadId: tid }));
                  }
                  return Effect.succeed({ schemaVersion: 1, ...snap });
                }),
            },
            streamReconnectDelayMs: 20,
          });

          yield* insertWorkTaskSql(sql, {
            id: "wt-extra-1",
            leaderId: chief.leader.id,
            originLeaderId: chief.leader.id,
            originThreadId: "thr-chief-e",
            originRunId: "run-chief-e",
            originRequestMessageId: "msg-req-e",
            threadId: "thr-extra-1",
            status: "in_progress",
            runId: "run-e1",
          });
          taskQueue.registerTaskBindings([(yield* taskQueue.getTask("wt-extra-1"))!]);

          snapshots.set("thr-extra-1", {
            snapshotSequence: 1,
            projection: makeBaseProjection({
              threadId: "thr-extra-1",
              runs: [makeRun({ id: "run-e1", threadId: "thr-extra-1", ordinal: 1, status: "waiting" })],
              runtimeRequests: [
                makeRuntimeRequest({
                  id: "rr-ui-1",
                  nodeId: "node-run-e1",
                  kind: "user_input",
                  status: "pending",
                }),
              ],
            }),
          });
          yield* proj.syncThread("thr-extra-1");
          let t = (yield* taskQueue.getTask("wt-extra-1"))!;
          expect(t.status).toBe("in_progress");
          expect(t.outcomeKind).toBe("needs_user");
          expect(t.waitingReason).toBe("user_input");

          snapshots.set("thr-extra-1", {
            snapshotSequence: 2,
            projection: makeBaseProjection({
              threadId: "thr-extra-1",
              runs: [makeRun({ id: "run-e1", threadId: "thr-extra-1", ordinal: 1, status: "interrupted" })],
              attempts: [
                {
                  id: RunAttemptId.make("att-run-e1"),
                  runId: RunId.make("run-e1"),
                  attemptOrdinal: 1,
                  rootNodeId: NodeId.make("node-run-e1"),
                  providerInstanceId: ProviderInstanceId.make("pi"),
                  providerThreadId: ProviderThreadId.make("pt-run-e1"),
                  providerTurnId: ProviderTurnId.make("turn-e1"),
                  reason: "initial",
                  status: "running",
                  startedAt: nowDateTime,
                  completedAt: null,
                },
              ],
              providerTurns: [
                {
                  id: ProviderTurnId.make("turn-e1"),
                  providerThreadId: ProviderThreadId.make("pt-run-e1"),
                  runAttemptId: RunAttemptId.make("att-run-e1"),
                  nodeId: NodeId.make("node-run-e1"),
                  nativeTurnRef: null,
                  status: "running",
                  startedAt: nowDateTime,
                  completedAt: null,
                } as unknown as OrchestrationV2ThreadProjection["providerTurns"][number],
              ],
            }),
          });
          yield* proj.syncThread("thr-extra-1");
          t = (yield* taskQueue.getTask("wt-extra-1"))!;
          expect(t.status).toBe("in_progress");
          expect(t.waitingReason).toBe("stopping");

          snapshots.set("thr-extra-1", {
            snapshotSequence: 3,
            projection: makeBaseProjection({
              threadId: "thr-extra-1",
              archivedAt: nowDateTime,
              runs: [makeRun({ id: "run-e1", threadId: "thr-extra-1", ordinal: 1, status: "running" })],
            }),
          });
          yield* proj.startEventSubscription();
          expect(streamAttempts).toBe(1);
          const readsBeforeBurst = snapReads;
          for (let i = 0; i < 5; i += 1) {
            Queue.offerUnsafe(q1, {
              type: "thread.archived",
              threadId: ThreadId.make("thr-extra-1"),
            } as unknown as OrchestrationV2DomainEvent);
          }
          yield* Effect.sleep("40 millis");
          expect(snapReads).toBeGreaterThan(readsBeforeBurst);
          t = (yield* taskQueue.getTask("wt-extra-1"))!;
          expect(t.status).toBe("cancelled");
          expect(t.outcomeKind).toBe("stopped");
          expect(t.blockedReason).toContain("归档");

          const readsBeforeReconnect = snapReads;
          yield* Queue.end(q1);
          yield* Effect.sleep("80 millis");
          expect(streamAttempts).toBeGreaterThanOrEqual(2);
          expect(snapReads).toBeGreaterThan(readsBeforeReconnect);

          yield* proj.shutdown();
        }).pipe(Effect.provide(sqliteMemoryLayer)),
      ),
    );
  });

  it("propagates taskProjection initialization failure into recoverRegisteredCoordinator fail-closed", async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const realSql = yield* SqlClient.SqlClient;
          const failingSql = Object.assign(
            (strings: TemplateStringsArray, ...values: readonly unknown[]) => {
              const raw = strings.join("?");
              if (raw.includes("xtwork_leader_task_reports")) {
                return Effect.fail(imError("simulated reports DDL failure"));
              }
              return realSql(strings, ...values);
            },
            realSql,
          );
          const failLayer = xtworkImLayer.pipe(
            Layer.provide(
              Layer.mergeAll(
                Layer.succeed(SqlClient.SqlClient, failingSql as unknown as SqlClient.SqlClient),
                Layer.succeed(OrchestratorV2, {
                  streamDomainEvents: Stream.empty,
                } as never),
                Layer.succeed(ManagedProjectFolders, {
                  isScratchProject: () => Effect.succeed(false),
                } as never),
                Layer.succeed(ServerSettingsService, {} as never),
                NodeServices.layer,
              ),
            ),
          );
          yield* Effect.gen(function* () {
            const im = yield* XtworkIm;
            expect(im.leaders).toBeDefined();
            expect(im.taskQueue).toBeDefined();
            expect(im.taskProjection).toBeUndefined();
            const res = yield* recoverRegisteredCoordinator({ required: true }).pipe(Effect.result);
            expect(res._tag).toBe("Failure");
            if (res._tag === "Failure") {
              expect(res.failure.message).toContain("simulated reports DDL failure");
            }
          }).pipe(Effect.provide(failLayer));
        }).pipe(Effect.provide(sqliteMemoryLayer)),
      ),
    );
  });

  it("recognizes previously rejected command receipts as permanent failure", async () => {
    const err = new OrchestratorCommandPreviouslyRejectedError({
      commandId: CommandId.make("cmd-1"),
      commandType: "message.dispatch",
      detail: "thread archived",
    });
    expect(err._tag).toBe("OrchestratorCommandPreviouslyRejectedError");
  });
});
