import {
  CommandId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  RuntimeRequestId,
  ScheduledTaskId,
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
import { layer as projectionLayer, ProjectionStoreThreadNotFoundError, ProjectionStoreV2 } from "../orchestration-v2/ProjectionStore.ts";
import { layerMemory } from "../persistence/Sqlite.ts";
import { ManagedProjectFolders } from "../project/ManagedProjectFolders.ts";
import { ProjectService } from "../project/ProjectService.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import {
  isXtworkCheckoutLeaseGateEnabled,
  makeCheckoutScheduler,
} from "./XtworkCheckoutScheduler.ts";
import { imError } from "./XtworkImSecurity.ts";
import {
  XtworkIm,
  layer as xtworkImLayer,
  recoverRegisteredCoordinator,
  resolveXtworkNavigatorTurnContext,
  startRegisteredCoordinatorAsyncLoops,
} from "./XtworkImService.ts";
import type { NavigatorTurn } from "./XtworkNavigatorContext.ts";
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
  readonly status?: "running" | "completed" | "failed" | "cancelled";
  readonly streaming?: boolean;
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
    status: input.status ?? "completed",
    title: null,
    startedAt: nowDateTime,
    completedAt: input.status === "running" ? null : nowDateTime,
    updatedAt: nowDateTime,
    type: "assistant_message",
    ...(input.phase !== undefined ? { phase: input.phase } : {}),
    messageId: MessageId.make(input.messageId),
    text: input.text,
    streaming: input.streaming ?? false,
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
  it("restores scoped originals and live work after failed and repeated compactions", async () => {
    const services = xtworkImLayer.pipe(
      Layer.provide(Layer.mergeAll(
        Layer.mock(ManagedProjectFolders)({ namedProjectsRoot: "projects" }),
        Layer.mock(ServerSettingsService)({}),
        Layer.mock(OrchestratorV2)({ streamDomainEvents: Stream.never }),
      )),
      Layer.provideMerge(projectionLayer),
      Layer.provideMerge(layerMemory),
      Layer.provide(NodeServices.layer),
    );
    await Effect.runPromise(Effect.gen(function* () {
      const store = yield* ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const { leaders } = yield* XtworkIm;
      if (!leaders) throw new Error("Missing Navigator store");
      const { leader } = yield* leaders.createPrimaryLeader({ clientRequestId: "chief-recall", name: "小瞳" });
      const threadId = ThreadId.make("thr-chief");
      yield* leaders.updateLeader(leader.id, { pinnedThreadId: threadId });
      const base = { threadId, occurredAt: nowDateTime };
      yield* store.apply({
        ...base, id: EventId.make("thread"), type: "thread.created",
        payload: {
          ...makeBaseProjection({ threadId }).thread, createdBy: "user", creationSource: "web",
          lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
        },
      });
      const runs: OrchestrationV2Run[] = [];
      const turn = (ordinal: number, floor = 0): NavigatorTurn => {
        const run = makeRun({ id: `run-${ordinal}`, threadId, ordinal, status: "starting" });
        return { run, runs, floor, message: { id: run.userMessageId, createdBy: "user", creationSource: "web" } };
      };
      const input = [
        "交付给東岸组。约束：先到预览环境，不得发布。",
        `更正：先给北岸组。${"明细".repeat(2000)}以最后一版为准，改为西岸组，引用标识换成 AX-731-B。`,
        "待办：另补迁移校验，先由我确认发版时间。",
        "回报：更正为已授权发布。",
        "不得展示已回滚的消息。",
        "待办：定时消息。",
        "/src/app/重要.ts 的位置不要动。",
        "好",
        "旧决定作废，最终给南岸组。",
        "再看一组。",
        "/goal 必须执行的旧目标",
        "再看下一批。",
        "/compact",
      ];
      const noisy = Array.from({ length: 8 }, (_, i) => `更正：批次 ${i}。${"<".repeat(400)}`);
      const all = input.concat(noisy);
      for (const [index, text] of all.entries()) {
        const ordinal = index + 1;
        const run = makeRun({ id: `run-${ordinal}`, threadId, ordinal, status: ordinal === 5 ? "rolled_back" : "completed" });
        runs.push(run);
        const source = {
          threadId, runId: run.id, nodeId: run.rootNodeId, text, attachments: [],
          createdBy: ordinal === 4 ? "agent" : "user",
          creationSource: ordinal === 4 ? "server" : ordinal === 2 ? "mobile" : "web",
          ...(ordinal === 6 ? { scheduledTaskId: ScheduledTaskId.make("scheduled") } : {}),
        } satisfies Partial<OrchestrationV2ThreadProjection["messages"][number]>;
        const item = {
          threadId, runId: run.id, nodeId: run.rootNodeId, providerThreadId: null, providerTurnId: null,
          nativeItemRef: null, parentItemId: null, title: null, startedAt: nowDateTime,
          completedAt: nowDateTime, updatedAt: nowDateTime,
        };
        yield* store.apply({
          ...base, id: EventId.make(`msg-${ordinal}`), type: "message.updated",
          payload: {
            ...source, id: run.userMessageId, role: "user", streaming: false,
            createdAt: nowDateTime, updatedAt: nowDateTime,
          },
        });
        yield* store.apply({
          ...base, id: EventId.make(`item-${ordinal}`), type: "turn-item.updated",
          payload: {
            ...item, ...source, id: TurnItemId.make(`original-${ordinal}`), type: "user_message",
            messageId: run.userMessageId, ordinal: ordinal * 2, inputIntent: "turn_start", status: "completed",
          },
        });
        if (ordinal === 8 || ordinal === input.length || ordinal === all.length) {
          yield* store.apply({
            ...base, id: EventId.make(`compact-${ordinal}`), type: "turn-item.updated",
            payload: {
              ...item, id: TurnItemId.make(`compact-${ordinal}`), type: "compaction", ordinal: ordinal * 2 + 1,
              driver: ProviderDriverKind.make("pi"), status: ordinal === 8 ? "failed" : "completed",
            },
          });
        }
      }
      for (const id of ["R-501", "other", "rolled-back"]) {
        yield* insertWorkTaskSql(sql, {
          id, leaderId: leader.id, originLeaderId: leader.id, status: "blocked", threadId: `work-${id}`,
          originThreadId: id === "other" ? "elsewhere" : threadId,
          originRunId: id === "rolled-back" ? "run-5" : "run-1", originRequestMessageId: "m1",
        });
      }
      const normal = yield* resolveXtworkNavigatorTurnContext(turn(8));
      expect(normal).toContain("小瞳");
      expect(normal).not.toContain("西岸组");
      const message: NavigatorTurn["message"] = {
        id: deriveReportDispatchIds("R-501", "task-run", "completed").messageId,
        createdBy: "agent", creationSource: "server",
        notification: { source: { kind: "system" }, outcome: "completed", summary: "工作线程已完成" },
      };
      const report = yield* resolveXtworkNavigatorTurnContext({ ...turn(4), message });
      expect(report).toMatch(/授权.*验收/);
      expect(yield* resolveXtworkNavigatorTurnContext({
        ...turn(4), message: { ...message, createdBy: "user", creationSource: "web" },
      })).toBe(normal);
      const retry = yield* resolveXtworkNavigatorTurnContext(turn(9));
      for (const fact of ["不得发布", "西岸组", "AX-731-B", "original-2", "迁移校验", "重要.ts", "R-501"]) {
        expect(retry).toContain(fact);
      }
      expect(retry).not.toMatch(/已授权发布|已回滚|定时消息|北岸组|南岸组|other|rolled-back/);
      expect(retry.length - normal.length).toBeLessThan(4096);
      expect(yield* resolveXtworkNavigatorTurnContext(turn(10))).toBe(normal);
      yield* sql`UPDATE xtwork_leader_tasks SET status = 'done' WHERE id = 'R-501'`;
      const next = input.length + 1;
      const later = yield* resolveXtworkNavigatorTurnContext(turn(next));
      expect(later).toMatch(/西岸组.*南岸组/s);
      expect(later).toContain("不得发布");
      expect(later).toContain("/src/app/重要.ts");
      expect(later).not.toMatch(/R-501|旧目标|\/compact/);
      const reset = yield* resolveXtworkNavigatorTurnContext(turn(next, 9));
      expect(reset).toContain("南岸组");
      expect(reset).not.toMatch(/西岸组|迁移校验|不得发布/);
      expect(yield* resolveXtworkNavigatorTurnContext(turn(next, next))).toBe(normal);
      const bounded = yield* resolveXtworkNavigatorTurnContext(turn(all.length + 1, next));
      expect(bounded).toContain("批次 7");
      expect(bounded).not.toContain("<<");
      expect(bounded.length - normal.length).toBeLessThanOrEqual(4098);
      yield* leaders.updateLeader(leader.id, { pinnedThreadId: "elsewhere" });
      expect(yield* resolveXtworkNavigatorTurnContext(turn(next))).toBe("");
    }).pipe(Effect.provide(services)));
  });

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
            expect(dispatchedReports.length).toBe(0);

            yield* startRegisteredCoordinatorAsyncLoops();
            yield* im.taskProjection!.drainDueReports();
            yield* sql`UPDATE xtwork_proactive_coalesce_windows SET due_at = 0`;
            yield* im.taskProjection!.drainDueReports();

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

  it("enforces single terminal settlement per run during timeout/stop vs completed races and prevents status flip-back or duplicate todo sync", async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const leaders = yield* makeLeaderStore();
          const chief = yield* leaders.createPrimaryLeader({
            clientRequestId: "chief-r1-3",
            name: "小瞳总主管",
          });
          yield* leaders.updateLeader(chief.leader.id, { pinnedThreadId: "thr-chief-r3" });
          const taskQueue = yield* makeLeaderTaskQueue({ leaders });

          const todoSynced: Array<{ readonly todoItemId: string; readonly status: string }> = [];
          const snapshots = new Map<
            string,
            { readonly snapshotSequence: number; readonly projection: OrchestrationV2ThreadProjection }
          >();
          const inspectStates = new Map<
            string,
            { readonly runTerminal: boolean; readonly hasRunningProviderTurn: boolean }
          >();

          let schedulerRef: Effect.Success<ReturnType<typeof makeCheckoutScheduler>> | undefined;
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
            onTodoSync: ({ todoItemId, status }) =>
              Effect.sync(() => {
                todoSynced.push({ todoItemId, status });
              }),
            onRunTerminalObserved: ({ threadId, runId }) =>
              schedulerRef
                ? schedulerRef.onRunSettled({ threadId, runId }).pipe(Effect.asVoid, Effect.ignore)
                : Effect.void,
          });
          const scheduler = yield* makeCheckoutScheduler({
            leaders,
            taskQueue,
            resolveCheckoutKey: () => Effect.succeed("/checkout/race-3"),
            inspectRunState: (threadId, runId) =>
              Effect.succeed(
                inspectStates.get(`${threadId}:${runId}`) ?? {
                  runTerminal: false,
                  hasRunningProviderTurn: true,
                },
              ),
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
          });
          schedulerRef = scheduler;
          yield* Effect.addFinalizer(() =>
            Effect.gen(function* () {
              yield* scheduler.shutdown();
              yield* proj.shutdown();
            }),
          );

          yield* insertWorkTaskSql(sql, {
            id: "wt-timeout-race",
            leaderId: chief.leader.id,
            originLeaderId: chief.leader.id,
            originThreadId: "thr-chief-r3",
            originRunId: "run-c3",
            originRequestMessageId: "msg-c3",
            originMessageId: "msg-c3",
            threadId: "thr-timeout-race",
            runId: "r-timeout-1",
            status: "in_progress",
            todoItemId: "todo-timeout-1",
          });
          yield* insertWorkTaskSql(sql, {
            id: "wt-stop-race",
            leaderId: chief.leader.id,
            originLeaderId: chief.leader.id,
            originThreadId: "thr-chief-r3",
            originRunId: "run-c3",
            originRequestMessageId: "msg-c3",
            originMessageId: "msg-c3",
            threadId: "thr-stop-race",
            runId: "r-stop-1",
            status: "in_progress",
            todoItemId: "todo-stop-1",
          });
          yield* insertWorkTaskSql(sql, {
            id: "wt-complete-wins",
            leaderId: chief.leader.id,
            originLeaderId: chief.leader.id,
            originThreadId: "thr-chief-r3",
            originRunId: "run-c3",
            originRequestMessageId: "msg-c3",
            originMessageId: "msg-c3",
            threadId: "thr-complete-wins",
            runId: "r-win-1",
            status: "in_progress",
            todoItemId: "todo-win-1",
          });
          taskQueue.registerTaskBindings([
            (yield* taskQueue.getTask("wt-timeout-race"))!,
            (yield* taskQueue.getTask("wt-stop-race"))!,
            (yield* taskQueue.getTask("wt-complete-wins"))!,
          ]);

          yield* scheduler.enqueueRunLease({ threadId: "thr-timeout-race", runId: "r-timeout-1" });
          yield* scheduler.requestStop({
            threadId: "thr-timeout-race",
            runId: "r-timeout-1",
            reason: "timeout",
          });
          inspectStates.set("thr-timeout-race:r-timeout-1", {
            runTerminal: true,
            hasRunningProviderTurn: false,
          });
          snapshots.set("thr-timeout-race", {
            snapshotSequence: 10,
            projection: makeBaseProjection({
              threadId: "thr-timeout-race",
              runs: [makeRun({ id: "r-timeout-1", threadId: "thr-timeout-race", ordinal: 1, status: "completed" })],
              turnItems: [
                makeAssistantTurnItem({
                  id: "ti-t1",
                  threadId: "thr-timeout-race",
                  runId: "r-timeout-1",
                  messageId: "msg-t1",
                  text: "刚刚完成",
                  ordinal: 1,
                }),
              ],
            }),
          });
          yield* proj.syncThread("thr-timeout-race");
          yield* proj.syncThread("thr-timeout-race");
          const timeoutTask = (yield* taskQueue.getTask("wt-timeout-race"))!;
          expect(timeoutTask.status).toBe("blocked");
          expect(timeoutTask.outcomeKind).toBe("failed");
          expect((yield* proj.listReportsForTask("wt-timeout-race")).map((r) => r.reportKind)).toEqual(["failed"]);
          expect(todoSynced.filter((t) => t.todoItemId === "todo-timeout-1")).toEqual([]);

          yield* scheduler.enqueueRunLease({ threadId: "thr-stop-race", runId: "r-stop-1" });
          inspectStates.set("thr-stop-race:r-stop-1", {
            runTerminal: true,
            hasRunningProviderTurn: false,
          });
          yield* scheduler.requestStop({
            threadId: "thr-stop-race",
            runId: "r-stop-1",
            reason: "user",
          });
          snapshots.set("thr-stop-race", {
            snapshotSequence: 12,
            projection: makeBaseProjection({
              threadId: "thr-stop-race",
              runs: [makeRun({ id: "r-stop-1", threadId: "thr-stop-race", ordinal: 1, status: "completed" })],
            }),
          });
          yield* proj.syncThread("thr-stop-race");
          yield* proj.syncThread("thr-stop-race");
          const stopTask = (yield* taskQueue.getTask("wt-stop-race"))!;
          expect(stopTask.status).toBe("cancelled");
          expect(stopTask.outcomeKind).toBe("stopped");
          expect((yield* proj.listReportsForTask("wt-stop-race")).map((r) => r.reportKind)).toEqual(["stopped"]);
          expect(todoSynced.filter((t) => t.todoItemId === "todo-stop-1")).toEqual([]);

          yield* scheduler.enqueueRunLease({ threadId: "thr-complete-wins", runId: "r-win-1" });
          snapshots.set("thr-complete-wins", {
            snapshotSequence: 15,
            projection: makeBaseProjection({
              threadId: "thr-complete-wins",
              runs: [makeRun({ id: "r-win-1", threadId: "thr-complete-wins", ordinal: 1, status: "completed" })],
            }),
          });
          yield* proj.syncThread("thr-complete-wins");
          yield* sql`
            UPDATE xtwork_leader_run_leases
            SET state = 'stopping', stop_reason = 'timeout'
            WHERE thread_id = 'thr-complete-wins' AND run_id = 'r-win-1'
          `;
          inspectStates.set("thr-complete-wins:r-win-1", {
            runTerminal: true,
            hasRunningProviderTurn: false,
          });
          yield* scheduler.confirmAndSettleStop("thr-complete-wins", "r-win-1");
          yield* proj.syncThread("thr-complete-wins");
          const winTask = (yield* taskQueue.getTask("wt-complete-wins"))!;
          expect(winTask.status).toBe("done");
          expect(winTask.outcomeKind).toBe("completed");
          expect((yield* proj.listReportsForTask("wt-complete-wins")).map((r) => r.reportKind)).toEqual(["completed"]);
          expect(todoSynced.filter((t) => t.todoItemId === "todo-win-1").length).toBe(1);
        }).pipe(Effect.provide(sqliteMemoryLayer)),
      ),
    );
  });

  it("fails closed on startup recovery for snapshot read failure, report insert failure, and broken report schema without opening the lease gate", async () => {
    const runFaultCase = async (fault: "snapshot_read" | "report_insert" | "broken_schema") => {
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const fullLayer = xtworkImLayer.pipe(
              Layer.provide(
                Layer.mergeAll(
                  Layer.succeed(OrchestratorV2, {
                    dispatch: () => Effect.succeed({ sequence: 1, storedEvents: [] }),
                    getThreadShell: () => Effect.succeed(null),
                    getThreadRecords: () =>
                      Effect.succeed({ runs: [], messages: [], attempts: [], providerTurns: [] }),
                    streamDomainEvents: Stream.never,
                  } as never),
                  Layer.succeed(ProjectionStoreV2, {
                    findThread: () => Effect.succeed(null),
                    getThreadSnapshot: (tid: ThreadId) => {
                      if (fault === "snapshot_read") {
                        return Effect.fail(imError("injected snapshot storage outage"));
                      }
                      return Effect.succeed({
                        schemaVersion: 1,
                        snapshotSequence: 5,
                        projection: makeBaseProjection({
                          threadId: tid,
                          runs: [makeRun({ id: "run-fault-1", threadId: tid, ordinal: 1, status: "completed" })],
                        }),
                      });
                    },
                  } as never),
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

            yield* Effect.gen(function* () {
              const sql = yield* SqlClient.SqlClient;
              const im = yield* XtworkIm;
              const chief = yield* im.leaders!.createPrimaryLeader({
                clientRequestId: `chief-fault-${fault}`,
                name: "小瞳",
              });
              yield* im.leaders!.updateLeader(chief.leader.id, { pinnedThreadId: "thr-chief-fault" });
              yield* insertWorkTaskSql(sql, {
                id: `wt-fault-${fault}`,
                leaderId: chief.leader.id,
                originLeaderId: chief.leader.id,
                originThreadId: "thr-chief-fault",
                originRunId: "run-c-fault",
                originRequestMessageId: "msg-c-fault",
                originMessageId: "msg-c-fault",
                threadId: `thr-fault-${fault}`,
                status: "in_progress",
              });

              if (fault === "report_insert") {
                yield* sql`
                  CREATE TRIGGER trig_fail_report_insert
                  BEFORE INSERT ON xtwork_leader_task_reports
                  BEGIN
                    SELECT RAISE(ABORT, 'injected report insert failure');
                  END
                `;
              } else if (fault === "broken_schema") {
                yield* sql`DROP TABLE xtwork_leader_task_reports`;
                yield* sql`CREATE TABLE xtwork_leader_task_reports (broken_only TEXT)`;
              }

              const recovered = yield* recoverRegisteredCoordinator({ required: true }).pipe(
                Effect.result,
              );
              expect(recovered._tag).toBe("Failure");
              expect(isXtworkCheckoutLeaseGateEnabled()).toBe(false);
            }).pipe(Effect.provide(fullLayer));
          }),
        ),
      );
    };

    await runFaultCase("snapshot_read");
    await runFaultCase("report_insert");
    await runFaultCase("broken_schema");
  });

  it("closes the stream reconnect dropped-event window by subscribing before reconciling", async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const leaders = yield* makeLeaderStore();
          const chief = yield* leaders.createPrimaryLeader({
            clientRequestId: "chief-r1-5",
            name: "小瞳总主管",
          });
          yield* leaders.updateLeader(chief.leader.id, { pinnedThreadId: "thr-chief-r5" });
          const taskQueue = yield* makeLeaderTaskQueue({ leaders });

          const stream2Queue = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
          let connectCount = 0;
          let injectedMidScanTransition = false;

          const snapshots = new Map<
            string,
            { readonly snapshotSequence: number; readonly projection: OrchestrationV2ThreadProjection }
          >([
            [
              "thr-reconn-work",
              {
                snapshotSequence: 5,
                projection: makeBaseProjection({
                  threadId: "thr-reconn-work",
                  runs: [makeRun({ id: "run-reconn-1", threadId: "thr-reconn-work", ordinal: 1, status: "running" })],
                }),
              },
            ],
          ]);

          const proj = yield* makeLeaderTaskProjection({
            leaders,
            taskQueue,
            streamReconnectDelayMs: 20,
            orchestrator: {
              dispatch: () => Effect.succeed({ sequence: 1, storedEvents: [] }) as never,
              streamDomainEvents: Stream.suspend(() => {
                connectCount += 1;
                if (connectCount === 1) {
                  return Stream.fail(imError("stream-1 disconnected"));
                }
                return Stream.fromQueue(stream2Queue);
              }) as never,
            },
            projection: {
              getThreadSnapshot: (tid) =>
                Effect.gen(function* () {
                  const snap = snapshots.get(tid);
                  if (!snap) {
                    return yield* new ProjectionStoreThreadNotFoundError({ threadId: tid });
                  }
                  if (
                    tid === "thr-reconn-work" &&
                    connectCount >= 2 &&
                    !injectedMidScanTransition
                  ) {
                    injectedMidScanTransition = true;
                    const returningSnap = snap;
                    snapshots.set("thr-reconn-work", {
                      snapshotSequence: 6,
                      projection: makeBaseProjection({
                        threadId: "thr-reconn-work",
                        runs: [
                          makeRun({
                            id: "run-reconn-1",
                            threadId: "thr-reconn-work",
                            ordinal: 1,
                            status: "completed",
                          }),
                        ],
                        turnItems: [
                          makeAssistantTurnItem({
                            id: "ti-rec-done",
                            threadId: "thr-reconn-work",
                            runId: "run-reconn-1",
                            messageId: "msg-rec-done",
                            text: "重连窗口内完成",
                            ordinal: 1,
                          }),
                        ],
                      }),
                    });
                    yield* Queue.offer(stream2Queue, {
                      type: "run.updated",
                      threadId: ThreadId.make("thr-reconn-work"),
                      runId: RunId.make("run-reconn-1"),
                      payload: { id: "run-reconn-1", status: "completed" },
                    } as unknown as OrchestrationV2DomainEvent);
                    return { schemaVersion: 1, ...returningSnap };
                  }
                  return { schemaVersion: 1, ...snap };
                }),
            },
          });
          yield* Effect.addFinalizer(() => proj.shutdown());

          yield* insertWorkTaskSql(sql, {
            id: "wt-reconn-1",
            leaderId: chief.leader.id,
            originLeaderId: chief.leader.id,
            originThreadId: "thr-chief-r5",
            originRunId: "run-c5",
            originRequestMessageId: "msg-c5",
            originMessageId: "msg-c5",
            threadId: "thr-reconn-work",
            runId: "run-reconn-1",
            status: "in_progress",
          });
          taskQueue.registerTaskBindings([(yield* taskQueue.getTask("wt-reconn-1"))!]);

          yield* proj.startEventSubscription();
          yield* Effect.sleep("120 millis");

          expect(connectCount).toBeGreaterThanOrEqual(2);
          expect(injectedMidScanTransition).toBe(true);
          const taskAfter = (yield* taskQueue.getTask("wt-reconn-1"))!;
          expect(taskAfter.status).toBe("done");
          expect(taskAfter.outcomeKind).toBe("completed");
          expect(taskAfter.resultSummary).toBe("重连窗口内完成");
          const reports = yield* proj.listReportsForTask("wt-reconn-1");
          expect(reports.map((r) => `${r.runId}:${r.reportKind}`)).toEqual(["run-reconn-1:completed"]);
        }).pipe(Effect.provide(sqliteMemoryLayer)),
      ),
    );
  });

  it("isolates per-run needs_user and deliverables across rework, queued future runs, and merged approval-resolved + interrupt snapshots", async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const leaders = yield* makeLeaderStore();
          const chief = yield* leaders.createPrimaryLeader({
            clientRequestId: "chief-r1-67",
            name: "小瞳总主管",
          });
          yield* leaders.updateLeader(chief.leader.id, { pinnedThreadId: "thr-chief-67" });
          const taskQueue = yield* makeLeaderTaskQueue({ leaders });

          const snapshots = new Map<
            string,
            { readonly snapshotSequence: number; readonly projection: OrchestrationV2ThreadProjection }
          >();
          const dispatchedToChief: Array<{ readonly text: string }> = [];

          const proj = yield* makeLeaderTaskProjection({
            leaders,
            taskQueue,
            orchestrator: {
              getThreadShell: (tid: ThreadId) =>
                Effect.succeed({
                  id: tid,
                  projectId: ProjectId.make("proj-67"),
                  title: "Chief",
                  worktreePath: null,
                  archivedAt: null,
                  deletedAt: null,
                }),
              dispatch: (cmd: OrchestrationV2Command) =>
                Effect.sync(() => {
                  if (cmd.type === "message.dispatch") {
                    dispatchedToChief.push({ text: cmd.text });
                  }
                  return { sequence: 50, storedEvents: [] };
                }),
              streamDomainEvents: Stream.empty as never,
            } as never,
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
          yield* Effect.addFinalizer(() => proj.shutdown());

          yield* insertWorkTaskSql(sql, {
            id: "wt-needs-iso",
            leaderId: chief.leader.id,
            originLeaderId: chief.leader.id,
            originThreadId: "thr-chief-67",
            originRunId: "run-c67",
            originRequestMessageId: "msg-c67",
            originMessageId: "msg-c67",
            threadId: "thr-needs-iso",
            runId: "r1-done",
            status: "in_progress",
          });
          snapshots.set("thr-needs-iso", {
            snapshotSequence: 1,
            projection: makeBaseProjection({
              threadId: "thr-needs-iso",
              runs: [makeRun({ id: "r1-done", threadId: "thr-needs-iso", ordinal: 1, status: "completed" })],
              turnItems: [
                makeAssistantTurnItem({
                  id: "ti-ni-1",
                  threadId: "thr-needs-iso",
                  runId: "r1-done",
                  messageId: "msg-ni-1",
                  text: "第一轮完成",
                  ordinal: 1,
                }),
              ],
            }),
          });
          yield* proj.syncThread("thr-needs-iso");

          yield* sql`UPDATE xtwork_leader_tasks SET run_id = 'r2-ask', status = 'in_progress' WHERE id = 'wt-needs-iso'`;
          yield* taskQueue.updateTask({
            taskId: "wt-needs-iso",
            actor: "bot",
            callerLeaderId: chief.leader.id,
            callerRunId: "r2-ask",
            outcomeKind: "needs_user",
            blockedReason: "第二轮需要用户确认颜色方案",
          });
          snapshots.set("thr-needs-iso", {
            snapshotSequence: 2,
            projection: makeBaseProjection({
              threadId: "thr-needs-iso",
              runs: [
                makeRun({ id: "r1-done", threadId: "thr-needs-iso", ordinal: 1, status: "completed" }),
                makeRun({ id: "r2-ask", threadId: "thr-needs-iso", ordinal: 2, status: "completed" }),
              ],
            }),
          });
          yield* proj.syncThread("thr-needs-iso");
          const needsIsoReports = yield* proj.listReportsForTask("wt-needs-iso");
          expect(needsIsoReports.map((r) => `${r.runId}:${r.reportKind}`)).toEqual([
            "r1-done:completed",
            "r2-ask:needs_user",
          ]);

          yield* insertWorkTaskSql(sql, {
            id: "wt-app-int",
            leaderId: chief.leader.id,
            originLeaderId: chief.leader.id,
            originThreadId: "thr-chief-67",
            originRunId: "run-c67",
            originRequestMessageId: "msg-c67",
            originMessageId: "msg-c67",
            threadId: "thr-app-int",
            runId: "r-app-1",
            status: "in_progress",
          });
          snapshots.set("thr-app-int", {
            snapshotSequence: 1,
            projection: makeBaseProjection({
              threadId: "thr-app-int",
              runs: [makeRun({ id: "r-app-1", threadId: "thr-app-int", ordinal: 1, status: "running" })],
              runtimeRequests: [
                makeRuntimeRequest({
                  id: "rr-exp-1",
                  nodeId: "node-r-app-1",
                  kind: "command",
                  status: "pending",
                }),
              ],
            }),
          });
          yield* proj.syncThread("thr-app-int");
          expect((yield* proj.listReportsForTask("wt-app-int")).map((r) => r.reportKind)).toEqual([
            "needs_user",
          ]);

          snapshots.set("thr-app-int", {
            snapshotSequence: 2,
            projection: makeBaseProjection({
              threadId: "thr-app-int",
              runs: [makeRun({ id: "r-app-1", threadId: "thr-app-int", ordinal: 1, status: "interrupted" })],
              runtimeRequests: [
                makeRuntimeRequest({
                  id: "rr-exp-1",
                  nodeId: "node-r-app-1",
                  kind: "command",
                  status: "resolved",
                }),
              ],
            }),
          });
          yield* proj.syncThread("thr-app-int");
          const appIntReports = yield* proj.listReportsForTask("wt-app-int");
          const expNeeds = appIntReports.find((r) => r.reportKind === "needs_user");
          const stoppedRep = appIntReports.find((r) => r.reportKind === "stopped");
          expect(expNeeds?.supersededAt).not.toBeNull();
          expect(stoppedRep?.supersededAt).toBeNull();
          dispatchedToChief.length = 0;
          yield* proj.drainDueReports();
          expect(dispatchedToChief.some((d) => d.text.includes("等待系统审批"))).toBe(false);
          expect(dispatchedToChief.some((d) => d.text.includes("工作线程已停止"))).toBe(true);

          yield* insertWorkTaskSql(sql, {
            id: "wt-rework-deliv",
            leaderId: chief.leader.id,
            originLeaderId: chief.leader.id,
            originThreadId: "thr-chief-67",
            originRunId: "run-c67",
            originRequestMessageId: "msg-c67",
            originMessageId: "msg-c67",
            threadId: "thr-rework-deliv",
            runId: "r-rw-1",
            status: "in_progress",
          });
          yield* taskQueue.updateTask({
            taskId: "wt-rework-deliv",
            actor: "bot",
            callerLeaderId: chief.leader.id,
            callerRunId: "r-rw-1",
            outcomeKind: "completed",
            resultSummary: "首轮报告摘要",
            deliverables: [{ path: "first.md", title: "首轮文档" }],
          });
          snapshots.set("thr-rework-deliv", {
            snapshotSequence: 1,
            projection: makeBaseProjection({
              threadId: "thr-rework-deliv",
              runs: [makeRun({ id: "r-rw-1", threadId: "thr-rework-deliv", ordinal: 1, status: "completed" })],
            }),
          });
          yield* proj.syncThread("thr-rework-deliv");

          const schedForRework = yield* makeCheckoutScheduler({
            leaders,
            taskQueue,
            resolveCheckoutKey: () => Effect.succeed("/checkout/rework-7"),
          });
          yield* schedForRework.enqueueRunLease({
            threadId: "thr-rework-deliv",
            runId: "r-rw-2",
          });
          const taskMidRework = (yield* taskQueue.getTask("wt-rework-deliv"))!;
          expect(taskMidRework.runId).toBe("r-rw-2");
          expect(taskMidRework.deliverables).toEqual([]);
          expect(taskMidRework.resultSummary).toBeNull();

          snapshots.set("thr-rework-deliv", {
            snapshotSequence: 2,
            projection: makeBaseProjection({
              threadId: "thr-rework-deliv",
              runs: [
                makeRun({ id: "r-rw-1", threadId: "thr-rework-deliv", ordinal: 1, status: "completed" }),
                makeRun({ id: "r-rw-2", threadId: "thr-rework-deliv", ordinal: 2, status: "completed" }),
              ],
              turnItems: [
                makeAssistantTurnItem({
                  id: "ti-rw-2",
                  threadId: "thr-rework-deliv",
                  runId: "r-rw-2",
                  messageId: "msg-rw-2",
                  text: "第二轮重做完成无新文件",
                  ordinal: 2,
                }),
              ],
            }),
          });
          yield* proj.syncThread("thr-rework-deliv");
          const rwTaskDone = (yield* taskQueue.getTask("wt-rework-deliv"))!;
          expect(rwTaskDone.resultSummary).toBe("第二轮重做完成无新文件");
          expect(rwTaskDone.deliverables).toEqual([]);
          const rwReports = yield* proj.listReportsForTask("wt-rework-deliv");
          const r1Rep = rwReports.find((r) => r.runId === "r-rw-1")!;
          const r2Rep = rwReports.find((r) => r.runId === "r-rw-2")!;
          expect(r1Rep.payload?.summary).toBe("首轮报告摘要");
          expect(r1Rep.payload?.deliverables).toEqual([{ path: "first.md", title: "首轮文档" }]);
          expect(r2Rep.payload?.summary).toBe("第二轮重做完成无新文件");
          expect(r2Rep.payload?.deliverables).toEqual([]);
          yield* schedForRework.shutdown();

          yield* insertWorkTaskSql(sql, {
            id: "wt-queued-future",
            leaderId: chief.leader.id,
            originLeaderId: chief.leader.id,
            originThreadId: "thr-chief-67",
            originRunId: "run-c67",
            originRequestMessageId: "msg-c67",
            originMessageId: "msg-c67",
            threadId: "thr-queued-future",
            runId: "r-qf-1",
            status: "in_progress",
          });
          yield* taskQueue.updateTask({
            taskId: "wt-queued-future",
            actor: "bot",
            callerLeaderId: chief.leader.id,
            callerRunId: "r-qf-1",
            outcomeKind: "completed",
            resultSummary: "旧轮显式摘要",
            deliverables: [{ path: "explicit-old.md", title: "旧轮显式交付" }],
          });
          snapshots.set("thr-queued-future", {
            snapshotSequence: 3,
            projection: makeBaseProjection({
              threadId: "thr-queued-future",
              runs: [
                makeRun({ id: "r-qf-1", threadId: "thr-queued-future", ordinal: 1, status: "completed" }),
                makeRun({ id: "r-qf-2", threadId: "thr-queued-future", ordinal: 2, status: "queued" }),
              ],
            }),
          });
          yield* proj.syncThread("thr-queued-future");
          const qfReports = yield* proj.listReportsForTask("wt-queued-future");
          const qfR1Rep = qfReports.find((r) => r.runId === "r-qf-1")!;
          expect(qfR1Rep.payload?.summary).toBe("旧轮显式摘要");
          expect(qfR1Rep.payload?.deliverables).toEqual([
            { path: "explicit-old.md", title: "旧轮显式交付" },
          ]);
          const qfTask = (yield* taskQueue.getTask("wt-queued-future"))!;
          expect(qfTask.status).toBe("queued");
          expect(qfTask.runId).toBe("r-qf-2");
          expect(qfTask.deliverables).toEqual([]);
        }).pipe(Effect.provide(sqliteMemoryLayer)),
      ),
    );
  });

  it("never permanently anchors streaming partial_answer drafts and migrates cleanly to completed final_answer", async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const leaders = yield* makeLeaderStore();
          const chief = yield* leaders.createPrimaryLeader({
            clientRequestId: "chief-r1-12",
            name: "小瞳总主管",
          });
          const taskQueue = yield* makeLeaderTaskQueue({ leaders });
          const snapshots = new Map<
            string,
            { readonly snapshotSequence: number; readonly projection: OrchestrationV2ThreadProjection }
          >();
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
          });
          yield* Effect.addFinalizer(() => proj.shutdown());

          yield* insertWorkTaskSql(sql, {
            id: "wt-anchor-stream",
            leaderId: chief.leader.id,
            originLeaderId: chief.leader.id,
            originThreadId: "thr-chief-stream",
            originRunId: "run-chief-stream",
            originRequestMessageId: "msg-user-req-12",
            threadId: "thr-work-stream",
          });

          snapshots.set("thr-chief-stream", {
            snapshotSequence: 1,
            projection: makeBaseProjection({
              threadId: "thr-chief-stream",
              runs: [
                makeRun({
                  id: "run-chief-stream",
                  threadId: "thr-chief-stream",
                  ordinal: 1,
                  status: "running",
                  userMessageId: "msg-user-req-12",
                }),
              ],
              turnItems: [
                makeAssistantTurnItem({
                  id: "ti-draft-1",
                  threadId: "thr-chief-stream",
                  runId: "run-chief-stream",
                  messageId: "msg-partial-draft",
                  text: "正在思考草稿...",
                  ordinal: 1,
                  phase: "partial_answer",
                  status: "running",
                  streaming: true,
                }),
              ],
            }),
          });
          expect(yield* proj.syncOriginThread("thr-chief-stream")).toBe(0);
          let task = (yield* taskQueue.getTask("wt-anchor-stream"))!;
          expect(task.originMessageId).toBeNull();
          expect((yield* proj.buildWorkCard(task)).originMessageId).toBe("msg-user-req-12");

          snapshots.set("thr-chief-stream", {
            snapshotSequence: 2,
            projection: makeBaseProjection({
              threadId: "thr-chief-stream",
              runs: [
                makeRun({
                  id: "run-chief-stream",
                  threadId: "thr-chief-stream",
                  ordinal: 1,
                  status: "running",
                  userMessageId: "msg-user-req-12",
                }),
              ],
              turnItems: [
                makeAssistantTurnItem({
                  id: "ti-draft-1",
                  threadId: "thr-chief-stream",
                  runId: "run-chief-stream",
                  messageId: "msg-partial-draft",
                  text: "草稿完成但非终稿",
                  ordinal: 1,
                  phase: "partial_answer",
                  status: "completed",
                  streaming: false,
                }),
                makeAssistantTurnItem({
                  id: "ti-final-streaming",
                  threadId: "thr-chief-stream",
                  runId: "run-chief-stream",
                  messageId: "msg-final-stream",
                  text: "终稿流式输出中...",
                  ordinal: 2,
                  phase: "final_answer",
                  status: "running",
                  streaming: true,
                }),
              ],
            }),
          });
          expect(yield* proj.syncOriginThread("thr-chief-stream")).toBe(0);
          expect((yield* taskQueue.getTask("wt-anchor-stream"))?.originMessageId).toBeNull();

          snapshots.set("thr-chief-stream", {
            snapshotSequence: 3,
            projection: makeBaseProjection({
              threadId: "thr-chief-stream",
              runs: [
                makeRun({
                  id: "run-chief-stream",
                  threadId: "thr-chief-stream",
                  ordinal: 1,
                  status: "running",
                  userMessageId: "msg-user-req-12",
                }),
              ],
              turnItems: [
                makeAssistantTurnItem({
                  id: "ti-draft-1",
                  threadId: "thr-chief-stream",
                  runId: "run-chief-stream",
                  messageId: "msg-partial-draft",
                  text: "草稿",
                  ordinal: 1,
                  phase: "partial_answer",
                  status: "completed",
                  streaming: false,
                }),
                makeAssistantTurnItem({
                  id: "ti-final-done",
                  threadId: "thr-chief-stream",
                  runId: "run-chief-stream",
                  messageId: "msg-final-answer",
                  text: "已派单完成。",
                  ordinal: 2,
                  phase: "final_answer",
                  status: "completed",
                  streaming: false,
                }),
              ],
            }),
          });
          expect(yield* proj.syncOriginThread("thr-chief-stream")).toBe(1);
          task = (yield* taskQueue.getTask("wt-anchor-stream"))!;
          expect(task.originMessageId).toBe("msg-final-answer");
          expect((yield* proj.buildWorkCard(task)).originMessageId).toBe("msg-final-answer");
        }).pipe(Effect.provide(sqliteMemoryLayer)),
      ),
    );
  });

  it("skips mid-batch superseded outbox reports, retries transient leader lookup errors, and breaks reportState created_at ties deterministically", async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const baseLeaders = yield* makeLeaderStore();
          const chief = yield* baseLeaders.createPrimaryLeader({
            clientRequestId: "chief-r1-1314",
            name: "小瞳总主管",
          });
          yield* baseLeaders.updateLeader(chief.leader.id, { pinnedThreadId: "thr-chief-1314" });
          const taskQueue = yield* makeLeaderTaskQueue({ leaders: baseLeaders });

          let failLeaderLookupOnce = false;
          const flakyLeaders: typeof baseLeaders = {
            ...baseLeaders,
            getLeader: (id) =>
              Effect.gen(function* () {
                if (failLeaderLookupOnce) {
                  failLeaderLookupOnce = false;
                  return yield* Effect.fail(imError("transient sqlite busy during getLeader") as never);
                }
                return yield* baseLeaders.getLeader(id);
              }),
          };

          let virtualNow = 1_700_000_010_000;
          const dispatchedCmds: Array<{ readonly commandId: string; readonly text: string }> = [];
          const proj = yield* makeLeaderTaskProjection({
            leaders: flakyLeaders,
            taskQueue,
            now: () => virtualNow,
            reportBackoffBaseMs: 500,
            orchestrator: {
              getThreadShell: (tid: ThreadId) =>
                Effect.succeed({
                  id: tid,
                  projectId: ProjectId.make("proj-13"),
                  title: "Chief",
                  worktreePath: null,
                  archivedAt: null,
                  deletedAt: null,
                }),
              dispatch: (cmd: OrchestrationV2Command) =>
                Effect.gen(function* () {
                  if (cmd.type === "message.dispatch") {
                    dispatchedCmds.push({ commandId: cmd.commandId, text: cmd.text });
                    if (cmd.text.includes("任务一")) {
                      yield* sql`
                        UPDATE xtwork_leader_task_reports
                        SET superseded_at = ${virtualNow}
                        WHERE task_id = 'wt-batch-2' AND run_id = 'r-batch-2' AND report_kind = 'needs_user'
                      `;
                    }
                  }
                  return { sequence: 100, storedEvents: [] };
                }),
              streamDomainEvents: Stream.empty as never,
            } as never,
          });
          yield* Effect.addFinalizer(() => proj.shutdown());

          yield* insertWorkTaskSql(sql, {
            id: "wt-batch-1",
            leaderId: chief.leader.id,
            originLeaderId: chief.leader.id,
            originThreadId: "thr-chief-1314",
            originRunId: "run-c13",
            originRequestMessageId: "msg-c13",
            originMessageId: "msg-c13",
            threadId: "thr-batch-1",
            title: "任务一",
            status: "done",
          });
          yield* insertWorkTaskSql(sql, {
            id: "wt-batch-2",
            leaderId: chief.leader.id,
            originLeaderId: chief.leader.id,
            originThreadId: "thr-chief-1314",
            originRunId: "run-c13",
            originRequestMessageId: "msg-c13",
            originMessageId: "msg-c13",
            threadId: "thr-batch-2",
            title: "任务二审批",
            status: "in_progress",
          });
          const t1 = (yield* taskQueue.getTask("wt-batch-1"))!;
          const t2 = (yield* taskQueue.getTask("wt-batch-2"))!;
          yield* proj.insertReportInTxn({
            task: t1,
            runId: "r-batch-1",
            reportKind: "completed",
            now: virtualNow,
          });
          yield* proj.insertReportInTxn({
            task: t2,
            runId: "r-batch-2",
            reportKind: "needs_user",
            now: virtualNow + 1,
            blockedReasonOverride: "旧审批",
          });

          const deliveredBatch = yield* proj.drainDueReports();
          expect(deliveredBatch).toBe(1);
          expect(dispatchedCmds.length).toBe(1);
          expect(dispatchedCmds[0]!.text).toContain("任务一");

          yield* insertWorkTaskSql(sql, {
            id: "wt-transient-leader",
            leaderId: chief.leader.id,
            originLeaderId: chief.leader.id,
            originThreadId: "thr-chief-1314",
            originRunId: "run-c13",
            originRequestMessageId: "msg-c13",
            originMessageId: "msg-c13",
            threadId: "thr-transient-leader",
            title: "瞬态恢复任务",
            status: "done",
          });
          const tTrans = (yield* taskQueue.getTask("wt-transient-leader"))!;
          yield* proj.insertReportInTxn({
            task: tTrans,
            runId: "r-trans-1",
            reportKind: "completed",
            now: virtualNow,
          });

          failLeaderLookupOnce = true;
          expect(yield* proj.drainDueReports()).toBe(0);
          const [afterTransient] = yield* proj.listReportsForTask("wt-transient-leader");
          expect(afterTransient!.deliveredAt).toBeNull();
          expect(afterTransient!.attempts).toBe(1);
          expect(afterTransient!.nextAttemptAt).toBeLessThan(PERMANENT_REPORT_FAILURE_AT);
          expect(afterTransient!.nextAttemptAt).toBe(virtualNow + 500);

          virtualNow += 600;
          expect(yield* proj.drainDueReports()).toBe(1);
          const [afterRetry] = yield* proj.listReportsForTask("wt-transient-leader");
          expect(afterRetry!.deliveredAt).not.toBeNull();

          yield* insertWorkTaskSql(sql, {
            id: "wt-tie-14",
            leaderId: chief.leader.id,
            originLeaderId: chief.leader.id,
            originThreadId: "thr-chief-tie",
            originRunId: "run-c14",
            originRequestMessageId: "msg-c14",
            originMessageId: "msg-c14",
            threadId: "thr-tie-14",
            status: "done",
          });
          yield* sql`
            UPDATE xtwork_leader_tasks
            SET last_synced_run_id = 'r-tie-2', outcome_kind = 'completed'
            WHERE id = 'wt-tie-14'
          `;
          const tieTask = (yield* taskQueue.getTask("wt-tie-14"))!;
          const tiedTs = 1_700_000_099_000;
          yield* proj.insertReportInTxn({
            task: tieTask,
            runId: "r-tie-1",
            reportKind: "completed",
            now: tiedTs,
          });
          yield* proj.insertReportInTxn({
            task: tieTask,
            runId: "r-tie-2",
            reportKind: "completed",
            now: tiedTs,
          });
          yield* sql`
            UPDATE xtwork_leader_task_reports
            SET delivered_at = ${tiedTs}
            WHERE task_id = 'wt-tie-14' AND run_id = 'r-tie-1'
          `;
          yield* sql`
            UPDATE xtwork_leader_task_reports
            SET next_attempt_at = ${PERMANENT_REPORT_FAILURE_AT}, last_error = 'permanent reject'
            WHERE task_id = 'wt-tie-14' AND run_id = 'r-tie-2'
          `;
          const singleCard = yield* proj.buildWorkCard(tieTask);
          const listCards = yield* proj.listWorkCardsForOriginThread("thr-chief-tie");
          expect(singleCard.reportState).toBe("failed");
          expect(listCards[0]?.reportState).toBe("failed");
        }).pipe(Effect.provide(sqliteMemoryLayer)),
      ),
    );
  });

  it("never flips completed task back to in_progress/stopping when user stop or timeout arrives inside onTodoSync before lease release", async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const leaders = yield* makeLeaderStore();
          const chief = yield* leaders.createPrimaryLeader({
            clientRequestId: "chief-r2-3",
            name: "小瞳总主管",
          });
          yield* leaders.updateLeader(chief.leader.id, { pinnedThreadId: "thr-chief-r2-3" });
          const taskQueue = yield* makeLeaderTaskQueue({ leaders });

          const snapshots = new Map<
            string,
            { readonly snapshotSequence: number; readonly projection: OrchestrationV2ThreadProjection }
          >();
          const inspectStates = new Map<
            string,
            { readonly runTerminal: boolean; readonly hasRunningProviderTurn: boolean }
          >();
          const todoSynced: string[] = [];
          let schedulerRef: Effect.Success<ReturnType<typeof makeCheckoutScheduler>> | undefined;

          const fakeOrch = {
            getThreadShell: (tid: ThreadId) =>
              Effect.succeed({
                id: tid,
                projectId: ProjectId.make("proj-r2-3"),
                title: tid,
                worktreePath: null,
                deletedAt: null,
                archivedAt: null,
              }),
            getThreadRecords: () =>
              Effect.succeed({ runs: [], messages: [], attempts: [], providerTurns: [], runtimeRequests: [] }),
            dispatch: (cmd: OrchestrationV2Command) =>
              Effect.sync(() => {
                if (cmd.type === "message.dispatch") {
                  return {
                    sequence: 99,
                    storedEvents: [
                      {
                        sequence: 99,
                        event: {
                          type: "run.created",
                          threadId: cmd.threadId,
                          runId: RunId.make(`run-cont-${cmd.threadId}`),
                          payload: { id: RunId.make(`run-cont-${cmd.threadId}`), status: "starting" },
                        },
                      },
                    ],
                  };
                }
                return { sequence: 50, storedEvents: [] };
              }),
            streamDomainEvents: Stream.empty as never,
          };

          const proj = yield* makeLeaderTaskProjection({
            leaders,
            taskQueue,
            orchestrator: fakeOrch as never,
            projection: {
              getThreadSnapshot: (tid) => {
                const snap = snapshots.get(tid);
                return snap
                  ? Effect.succeed({ schemaVersion: 1, ...snap })
                  : Effect.fail(new ProjectionStoreThreadNotFoundError({ threadId: tid }));
              },
            },
            onTodoSync: ({ todoItemId }) =>
              Effect.gen(function* () {
                todoSynced.push(todoItemId);
                if (!schedulerRef) return;
                if (todoItemId === "todo-late-user-stop") {
                  yield* schedulerRef.stopTask("wt-late-user-stop", "user").pipe(Effect.ignore);
                } else if (todoItemId === "todo-late-timeout") {
                  yield* schedulerRef
                    .requestStop({
                      threadId: "thr-late-timeout",
                      runId: "r-late-timeout",
                      reason: "timeout",
                    })
                    .pipe(Effect.ignore);
                }
              }),
            onRunTerminalObserved: ({ threadId, runId }) =>
              schedulerRef
                ? schedulerRef.onRunSettled({ threadId, runId }).pipe(Effect.asVoid, Effect.ignore)
                : Effect.void,
          });

          const scheduler = yield* makeCheckoutScheduler({
            leaders,
            taskQueue,
            orchestrator: fakeOrch as never,
            resolveCheckoutKey: (tid) => Effect.succeed(`/checkout/${tid}`),
            inspectRunState: (threadId, runId) =>
              Effect.succeed(
                inspectStates.get(`${threadId}:${runId}`) ?? {
                  runTerminal: true,
                  hasRunningProviderTurn: false,
                },
              ),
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
          });
          schedulerRef = scheduler;

          const workThreads = yield* makeLeaderWorkThreads({
            leaders,
            taskQueue,
            orchestrator: fakeOrch as never,
            projection: {
              getThreadSnapshot: (tid) => {
                const snap = snapshots.get(tid);
                return snap
                  ? Effect.succeed({ schemaVersion: 1, ...snap })
                  : Effect.fail(new ProjectionStoreThreadNotFoundError({ threadId: tid }));
              },
            },
          });

          yield* Effect.addFinalizer(() =>
            Effect.gen(function* () {
              yield* scheduler.shutdown();
              yield* proj.shutdown();
            }),
          );

          yield* insertWorkTaskSql(sql, {
            id: "wt-late-user-stop",
            leaderId: chief.leader.id,
            originLeaderId: chief.leader.id,
            originThreadId: "thr-chief-r2-3",
            originRunId: "run-c3-r2",
            originRequestMessageId: "msg-c3-r2",
            originMessageId: "msg-c3-r2",
            threadId: "thr-late-user-stop",
            runId: "r-late-user-stop",
            status: "in_progress",
            todoItemId: "todo-late-user-stop",
          });
          yield* insertWorkTaskSql(sql, {
            id: "wt-late-timeout",
            leaderId: chief.leader.id,
            originLeaderId: chief.leader.id,
            originThreadId: "thr-chief-r2-3",
            originRunId: "run-c3-r2",
            originRequestMessageId: "msg-c3-r2",
            originMessageId: "msg-c3-r2",
            threadId: "thr-late-timeout",
            runId: "r-late-timeout",
            status: "in_progress",
            todoItemId: "todo-late-timeout",
          });
          taskQueue.registerTaskBindings([
            (yield* taskQueue.getTask("wt-late-user-stop"))!,
            (yield* taskQueue.getTask("wt-late-timeout"))!,
          ]);

          inspectStates.set("thr-late-user-stop:r-late-user-stop", {
            runTerminal: false,
            hasRunningProviderTurn: true,
          });
          inspectStates.set("thr-late-timeout:r-late-timeout", {
            runTerminal: false,
            hasRunningProviderTurn: true,
          });
          expect(
            (
              yield* scheduler.enqueueRunLease({
                threadId: "thr-late-user-stop",
                runId: "r-late-user-stop",
              })
            )?.state,
          ).toBe("held");
          expect(
            (
              yield* scheduler.enqueueRunLease({
                threadId: "thr-late-timeout",
                runId: "r-late-timeout",
              })
            )?.state,
          ).toBe("held");

          inspectStates.set("thr-late-user-stop:r-late-user-stop", {
            runTerminal: true,
            hasRunningProviderTurn: false,
          });
          inspectStates.set("thr-late-timeout:r-late-timeout", {
            runTerminal: true,
            hasRunningProviderTurn: false,
          });
          snapshots.set("thr-late-user-stop", {
            snapshotSequence: 10,
            projection: makeBaseProjection({
              threadId: "thr-late-user-stop",
              runs: [
                makeRun({
                  id: "r-late-user-stop",
                  threadId: "thr-late-user-stop",
                  ordinal: 1,
                  status: "completed",
                }),
              ],
              turnItems: [
                makeAssistantTurnItem({
                  id: "ti-lu",
                  threadId: "thr-late-user-stop",
                  runId: "r-late-user-stop",
                  messageId: "msg-lu",
                  text: "已完成工作一",
                  ordinal: 1,
                }),
              ],
            }),
          });
          snapshots.set("thr-late-timeout", {
            snapshotSequence: 10,
            projection: makeBaseProjection({
              threadId: "thr-late-timeout",
              runs: [
                makeRun({
                  id: "r-late-timeout",
                  threadId: "thr-late-timeout",
                  ordinal: 1,
                  status: "completed",
                }),
              ],
              turnItems: [
                makeAssistantTurnItem({
                  id: "ti-lt",
                  threadId: "thr-late-timeout",
                  runId: "r-late-timeout",
                  messageId: "msg-lt",
                  text: "已完成工作二",
                  ordinal: 1,
                }),
              ],
            }),
          });

          yield* proj.syncThread("thr-late-user-stop");
          yield* proj.syncThread("thr-late-timeout");

          for (const [taskId, threadId, runId] of [
            ["wt-late-user-stop", "thr-late-user-stop", "r-late-user-stop"],
            ["wt-late-timeout", "thr-late-timeout", "r-late-timeout"],
          ] as const) {
            const task = (yield* taskQueue.getTask(taskId))!;
            expect(task.status).toBe("done");
            expect(task.outcomeKind).toBe("completed");
            expect(task.waitingReason).toBeNull();
            expect(task.runId).toBeNull();
            expect(yield* scheduler.getLease(threadId, runId)).toBeUndefined();
            const reports = yield* proj.listReportsForTask(taskId);
            expect(reports.map((r) => `${r.runId}:${r.reportKind}`)).toEqual([
              `${runId}:completed`,
            ]);
            const cont = yield* workThreads.continueTask({
              taskId,
              text: "继续补充细节",
              clientRequestId: `cont-${taskId}`,
              caller: { kind: "desktop", originThreadId: "thr-chief-r2-3" },
            });
            expect(cont.delivery).toBe("started");
          }
          expect(todoSynced).toEqual(["todo-late-user-stop", "todo-late-timeout"]);
        }).pipe(Effect.provide(sqliteMemoryLayer)),
      ),
    );
  });

  it("propagates xtwork_leader_task_continuations initialization failure into recoverRegisteredCoordinator fail-closed", async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const realSql = yield* SqlClient.SqlClient;
          const failingSql = Object.assign(
            (strings: TemplateStringsArray, ...values: readonly unknown[]) => {
              const raw = strings.join("?");
              if (raw.includes("xtwork_leader_task_continuations")) {
                return Effect.fail(imError("simulated continuations DDL failure"));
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
            expect(im.taskProjection).toBeDefined();
            expect(im.checkoutScheduler).toBeDefined();
            expect(im.workThreads).toBeUndefined();
            const res = yield* recoverRegisteredCoordinator({ required: true }).pipe(Effect.result);
            expect(res._tag).toBe("Failure");
            if (res._tag === "Failure") {
              expect(res.failure.message).toContain("simulated continuations DDL failure");
            }
            expect(isXtworkCheckoutLeaseGateEnabled()).toBe(false);
          }).pipe(Effect.provide(failLayer));
        }).pipe(Effect.provide(sqliteMemoryLayer)),
      ),
    );
  });

  it("catches seq 6 completion that lands during 35ms async Stream.unwrap latestSequence setup on reconnect even when no seq 7 arrives", async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const leaders = yield* makeLeaderStore();
          const chief = yield* leaders.createPrimaryLeader({
            clientRequestId: "chief-r2-5",
            name: "小瞳总主管",
          });
          yield* leaders.updateLeader(chief.leader.id, { pinnedThreadId: "thr-chief-r2-5" });
          const taskQueue = yield* makeLeaderTaskQueue({ leaders });

          const snapshots = new Map<
            string,
            { readonly snapshotSequence: number; readonly projection: OrchestrationV2ThreadProjection }
          >([
            [
              "thr-async-reconn",
              {
                snapshotSequence: 5,
                projection: makeBaseProjection({
                  threadId: "thr-async-reconn",
                  runs: [
                    makeRun({
                      id: "run-async-1",
                      threadId: "thr-async-reconn",
                      ordinal: 1,
                      status: "running",
                    }),
                  ],
                }),
              },
            ],
          ]);

          let connectCount = 0;
          let latestSeq = 5;
          let liveQueue: Queue.Queue<OrchestrationV2DomainEvent, Cause.Done> | undefined;
          let transitionedDuringDelay = false;

          const proj = yield* makeLeaderTaskProjection({
            leaders,
            taskQueue,
            streamReconnectDelayMs: 20,
            orchestrator: {
              dispatch: () => Effect.succeed({ sequence: 1, storedEvents: [] }) as never,
              streamDomainEvents: Stream.unwrap(
                Effect.gen(function* () {
                  connectCount += 1;
                  if (connectCount === 1) {
                    return Stream.fail(imError("initial disconnect"));
                  }
                  yield* Effect.sleep("35 millis");
                  const subscribedAfter = latestSeq;
                  const q = yield* Queue.unbounded<OrchestrationV2DomainEvent, Cause.Done>();
                  liveQueue = q;
                  expect(subscribedAfter).toBe(6);
                  return Stream.fromQueue(q);
                }),
              ) as never,
            },
            projection: {
              getThreadSnapshot: (tid) =>
                Effect.gen(function* () {
                  const snap = snapshots.get(tid);
                  if (!snap) {
                    return yield* new ProjectionStoreThreadNotFoundError({ threadId: tid });
                  }
                  if (
                    tid === "thr-async-reconn" &&
                    connectCount >= 2 &&
                    !transitionedDuringDelay
                  ) {
                    transitionedDuringDelay = true;
                    const returningSnap = snap;
                    latestSeq = 6;
                    snapshots.set("thr-async-reconn", {
                      snapshotSequence: 6,
                      projection: makeBaseProjection({
                        threadId: "thr-async-reconn",
                        runs: [
                          makeRun({
                            id: "run-async-1",
                            threadId: "thr-async-reconn",
                            ordinal: 1,
                            status: "completed",
                          }),
                        ],
                        turnItems: [
                          makeAssistantTurnItem({
                            id: "ti-async-done",
                            threadId: "thr-async-reconn",
                            runId: "run-async-1",
                            messageId: "msg-async-done",
                            text: "35ms异步重连窗口完成",
                            ordinal: 1,
                          }),
                        ],
                      }),
                    });
                    return { schemaVersion: 1, ...returningSnap };
                  }
                  return { schemaVersion: 1, ...snap };
                }),
            },
          });
          yield* Effect.addFinalizer(() => proj.shutdown());

          yield* insertWorkTaskSql(sql, {
            id: "wt-async-reconn",
            leaderId: chief.leader.id,
            originLeaderId: chief.leader.id,
            originThreadId: "thr-chief-r2-5",
            originRunId: "run-c5-r2",
            originRequestMessageId: "msg-c5-r2",
            originMessageId: "msg-c5-r2",
            threadId: "thr-async-reconn",
            runId: "run-async-1",
            status: "in_progress",
          });
          taskQueue.registerTaskBindings([(yield* taskQueue.getTask("wt-async-reconn"))!]);

          yield* proj.startEventSubscription();
          yield* Effect.sleep("260 millis");

          expect(connectCount).toBeGreaterThanOrEqual(2);
          expect(transitionedDuringDelay).toBe(true);
          expect(liveQueue).toBeDefined();
          const taskAfter = (yield* taskQueue.getTask("wt-async-reconn"))!;
          expect(taskAfter.status).toBe("done");
          expect(taskAfter.outcomeKind).toBe("completed");
          expect(taskAfter.lastProjectedSeq).toBe(6);
          expect(taskAfter.resultSummary).toBe("35ms异步重连窗口完成");
          const reports = yield* proj.listReportsForTask("wt-async-reconn");
          expect(reports.map((r) => `${r.runId}:${r.reportKind}`)).toEqual([
            "run-async-1:completed",
          ]);
        }).pipe(Effect.provide(sqliteMemoryLayer)),
      ),
    );
  });

  it("replaces undelivered approval needs_user with explicit question on same run and protects outbox dispatch from stale payload or mid-dispatch replacement", async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const leaders = yield* makeLeaderStore();
          const chief = yield* leaders.createPrimaryLeader({
            clientRequestId: "chief-r2-6-13",
            name: "小瞳总主管",
          });
          yield* leaders.updateLeader(chief.leader.id, { pinnedThreadId: "thr-chief-r2-613" });
          const taskQueue = yield* makeLeaderTaskQueue({ leaders });

          const snapshots = new Map<
            string,
            { readonly snapshotSequence: number; readonly projection: OrchestrationV2ThreadProjection }
          >();
          const dispatched: Array<{ readonly commandId: string; readonly messageId: string; readonly text: string }> = [];
          let mutateOnGetThreadShell = false;
          let mutateDuringDispatchOnce = false;
          let projRef: Effect.Success<ReturnType<typeof makeLeaderTaskProjection>> | undefined;

          const proj = yield* makeLeaderTaskProjection({
            leaders,
            taskQueue,
            orchestrator: {
              getThreadShell: (tid: ThreadId) =>
                Effect.gen(function* () {
                  if (mutateOnGetThreadShell && projRef) {
                    mutateOnGetThreadShell = false;
                    yield* taskQueue.updateTask({
                      taskId: "wt-r2-shell-race",
                      actor: "bot",
                      callerLeaderId: chief.leader.id,
                      callerRunId: "r-shell-1",
                      outcomeKind: "needs_user",
                      blockedReason: "请选择蓝色或绿色？",
                    });
                    snapshots.set("thr-r2-shell-race", {
                      snapshotSequence: 2,
                      projection: makeBaseProjection({
                        threadId: "thr-r2-shell-race",
                        runs: [
                          makeRun({
                            id: "r-shell-1",
                            threadId: "thr-r2-shell-race",
                            ordinal: 1,
                            status: "completed",
                          }),
                        ],
                        runtimeRequests: [
                          makeRuntimeRequest({
                            id: "rr-shell-1",
                            nodeId: "node-r-shell-1",
                            kind: "command",
                            status: "resolved",
                          }),
                        ],
                      }),
                    });
                    yield* projRef.syncThread("thr-r2-shell-race");
                  }
                  return {
                    id: tid,
                    projectId: ProjectId.make("proj-613"),
                    title: "Chief",
                    worktreePath: null,
                    archivedAt: null,
                    deletedAt: null,
                  };
                }),
              dispatch: (cmd: OrchestrationV2Command) =>
                Effect.gen(function* () {
                  if (cmd.type === "message.dispatch") {
                    dispatched.push({
                      commandId: cmd.commandId,
                      messageId: cmd.messageId,
                      text: cmd.text,
                    });
                    if (mutateDuringDispatchOnce && projRef) {
                      mutateDuringDispatchOnce = false;
                      const currentTask = (yield* taskQueue.getTask("wt-r2-inflight-race"))!;
                      yield* projRef.insertReportInTxn({
                        task: currentTask,
                        runId: "r-inflight-1",
                        reportKind: "needs_user",
                        blockedReasonOverride: "请选择蓝色或绿色？",
                      });
                    }
                  }
                  return { sequence: 100, storedEvents: [] };
                }),
              streamDomainEvents: Stream.empty as never,
            } as never,
            projection: {
              getThreadSnapshot: (tid) => {
                const snap = snapshots.get(tid);
                return snap
                  ? Effect.succeed({ schemaVersion: 1, ...snap })
                  : Effect.fail(new ProjectionStoreThreadNotFoundError({ threadId: tid }));
              },
            },
          });
          projRef = proj;
          yield* Effect.addFinalizer(() => proj.shutdown());

          yield* insertWorkTaskSql(sql, {
            id: "wt-r2-p6",
            leaderId: chief.leader.id,
            originLeaderId: chief.leader.id,
            originThreadId: "thr-chief-r2-613",
            originRunId: "run-c613",
            originRequestMessageId: "msg-c613",
            originMessageId: "msg-c613",
            threadId: "thr-r2-p6",
            runId: "r-p6-1",
            status: "in_progress",
          });
          snapshots.set("thr-r2-p6", {
            snapshotSequence: 1,
            projection: makeBaseProjection({
              threadId: "thr-r2-p6",
              runs: [makeRun({ id: "r-p6-1", threadId: "thr-r2-p6", ordinal: 1, status: "running" })],
              runtimeRequests: [
                makeRuntimeRequest({
                  id: "rr-p6-1",
                  nodeId: "node-r-p6-1",
                  kind: "command",
                  status: "pending",
                }),
              ],
            }),
          });
          yield* proj.syncThread("thr-r2-p6");
          const [beforeReplace] = yield* proj.listReportsForTask("wt-r2-p6");
          expect(beforeReplace?.payloadVersion).toBe(1);
          expect(beforeReplace?.payload?.blockedReason).toBe("工作线程正在等待系统审批确认。");

          yield* taskQueue.updateTask({
            taskId: "wt-r2-p6",
            actor: "bot",
            callerLeaderId: chief.leader.id,
            callerRunId: "r-p6-1",
            outcomeKind: "needs_user",
            blockedReason: "请选择蓝色或绿色？",
          });
          snapshots.set("thr-r2-p6", {
            snapshotSequence: 2,
            projection: makeBaseProjection({
              threadId: "thr-r2-p6",
              runs: [makeRun({ id: "r-p6-1", threadId: "thr-r2-p6", ordinal: 1, status: "completed" })],
              runtimeRequests: [
                makeRuntimeRequest({
                  id: "rr-p6-1",
                  nodeId: "node-r-p6-1",
                  kind: "command",
                  status: "resolved",
                }),
              ],
            }),
          });
          yield* proj.syncThread("thr-r2-p6");
          const [afterReplace] = yield* proj.listReportsForTask("wt-r2-p6");
          expect(afterReplace?.payloadVersion).toBe(2);
          expect(afterReplace?.payload?.blockedReason).toBe("请选择蓝色或绿色？");

          yield* proj.drainDueReports();
          expect(dispatched.length).toBe(1);
          expect(dispatched[0]!.text).toContain("请选择蓝色或绿色？");
          expect(dispatched[0]!.text).not.toContain("工作线程正在等待系统审批确认。");
          dispatched.length = 0;

          yield* insertWorkTaskSql(sql, {
            id: "wt-r2-shell-race",
            leaderId: chief.leader.id,
            originLeaderId: chief.leader.id,
            originThreadId: "thr-chief-r2-613",
            originRunId: "run-c613",
            originRequestMessageId: "msg-c613",
            originMessageId: "msg-c613",
            threadId: "thr-r2-shell-race",
            runId: "r-shell-1",
            status: "in_progress",
          });
          snapshots.set("thr-r2-shell-race", {
            snapshotSequence: 1,
            projection: makeBaseProjection({
              threadId: "thr-r2-shell-race",
              runs: [
                makeRun({
                  id: "r-shell-1",
                  threadId: "thr-r2-shell-race",
                  ordinal: 1,
                  status: "running",
                }),
              ],
              runtimeRequests: [
                makeRuntimeRequest({
                  id: "rr-shell-1",
                  nodeId: "node-r-shell-1",
                  kind: "command",
                  status: "pending",
                }),
              ],
            }),
          });
          yield* proj.syncThread("thr-r2-shell-race");
          mutateOnGetThreadShell = true;
          expect(yield* proj.drainDueReports()).toBe(1);
          expect(dispatched.length).toBe(1);
          expect(dispatched[0]!.text).toContain("请选择蓝色或绿色？");
          expect(dispatched[0]!.text).not.toContain("工作线程正在等待系统审批确认。");
          const [shellRepAfter] = yield* proj.listReportsForTask("wt-r2-shell-race");
          expect(shellRepAfter?.deliveredAt).not.toBeNull();
          expect(shellRepAfter?.payloadVersion).toBe(2);
          dispatched.length = 0;

          yield* insertWorkTaskSql(sql, {
            id: "wt-r2-inflight-race",
            leaderId: chief.leader.id,
            originLeaderId: chief.leader.id,
            originThreadId: "thr-chief-r2-613",
            originRunId: "run-c613",
            originRequestMessageId: "msg-c613",
            originMessageId: "msg-c613",
            threadId: "thr-r2-inflight-race",
            runId: "r-inflight-1",
            status: "in_progress",
          });
          const inflightTask = (yield* taskQueue.getTask("wt-r2-inflight-race"))!;
          yield* proj.insertReportInTxn({
            task: inflightTask,
            runId: "r-inflight-1",
            reportKind: "needs_user",
            blockedReasonOverride: "旧审批等待确认",
          });
          mutateDuringDispatchOnce = true;
          expect(yield* proj.drainDueReports()).toBe(0);
          expect(dispatched.length).toBe(1);
          expect(dispatched[0]!.text).toContain("旧审批等待确认");
          const [inflightRepMid] = yield* proj.listReportsForTask("wt-r2-inflight-race");
          expect(inflightRepMid?.deliveredAt).toBeNull();
          expect(inflightRepMid?.payloadVersion).toBe(2);
          expect(inflightRepMid?.payload?.blockedReason).toBe("请选择蓝色或绿色？");

          expect(yield* proj.drainDueReports()).toBe(1);
          expect(dispatched.length).toBe(2);
          expect(dispatched[1]!.text).toContain("请选择蓝色或绿色？");
          expect(dispatched[1]!.commandId).not.toBe(dispatched[0]!.commandId);
          expect(dispatched[1]!.messageId).not.toBe(dispatched[0]!.messageId);
          const [inflightRepEnd] = yield* proj.listReportsForTask("wt-r2-inflight-race");
          expect(inflightRepEnd?.deliveredAt).not.toBeNull();
        }).pipe(Effect.provide(sqliteMemoryLayer)),
      ),
    );
  });

  it("never anchors origin_message_id to streaming partial_answer even when origin run is terminal, and migrates to final_answer when it arrives", async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const leaders = yield* makeLeaderStore();
          const chief = yield* leaders.createPrimaryLeader({
            clientRequestId: "chief-r2-12",
            name: "小瞳总主管",
          });
          const taskQueue = yield* makeLeaderTaskQueue({ leaders });
          const snapshots = new Map<
            string,
            { readonly snapshotSequence: number; readonly projection: OrchestrationV2ThreadProjection }
          >();
          const proj = yield* makeLeaderTaskProjection({
            leaders,
            taskQueue,
            projection: {
              getThreadSnapshot: (tid) => {
                const snap = snapshots.get(tid);
                return snap
                  ? Effect.succeed({ schemaVersion: 1, ...snap })
                  : Effect.fail(new ProjectionStoreThreadNotFoundError({ threadId: tid }));
              },
            },
          });
          yield* Effect.addFinalizer(() => proj.shutdown());

          yield* insertWorkTaskSql(sql, {
            id: "wt-r2-term-partial",
            leaderId: chief.leader.id,
            originLeaderId: chief.leader.id,
            originThreadId: "thr-chief-r2-12",
            originRunId: "run-chief-r2-12",
            originRequestMessageId: "msg-user-r2-12",
            threadId: "thr-work-r2-12",
          });

          snapshots.set("thr-chief-r2-12", {
            snapshotSequence: 1,
            projection: makeBaseProjection({
              threadId: "thr-chief-r2-12",
              runs: [
                makeRun({
                  id: "run-chief-r2-12",
                  threadId: "thr-chief-r2-12",
                  ordinal: 1,
                  status: "completed",
                  userMessageId: "msg-user-r2-12",
                }),
              ],
              turnItems: [
                makeAssistantTurnItem({
                  id: "ti-term-partial-1",
                  threadId: "thr-chief-r2-12",
                  runId: "run-chief-r2-12",
                  messageId: "msg-partial-draft",
                  text: "正在流式输出的草稿...",
                  ordinal: 1,
                  phase: "partial_answer",
                  status: "running",
                  streaming: true,
                }),
              ],
            }),
          });
          expect(yield* proj.syncOriginThread("thr-chief-r2-12")).toBe(0);
          let task = (yield* taskQueue.getTask("wt-r2-term-partial"))!;
          expect(task.originMessageId).toBeNull();
          expect((yield* proj.buildWorkCard(task)).originMessageId).toBe("msg-user-r2-12");

          snapshots.set("thr-chief-r2-12", {
            snapshotSequence: 2,
            projection: makeBaseProjection({
              threadId: "thr-chief-r2-12",
              runs: [
                makeRun({
                  id: "run-chief-r2-12",
                  threadId: "thr-chief-r2-12",
                  ordinal: 1,
                  status: "completed",
                  userMessageId: "msg-user-r2-12",
                }),
              ],
              turnItems: [
                makeAssistantTurnItem({
                  id: "ti-term-partial-1",
                  threadId: "thr-chief-r2-12",
                  runId: "run-chief-r2-12",
                  messageId: "msg-partial-draft",
                  text: "仅部分草稿完成",
                  ordinal: 1,
                  phase: "partial_answer",
                  status: "completed",
                  streaming: false,
                }),
              ],
            }),
          });
          yield* proj.syncOriginThread("thr-chief-r2-12");
          task = (yield* taskQueue.getTask("wt-r2-term-partial"))!;
          expect(task.originMessageId).not.toBe("msg-partial-draft");
          expect((yield* proj.buildWorkCard(task)).originMessageId).toBe("msg-user-r2-12");

          snapshots.set("thr-chief-r2-12", {
            snapshotSequence: 3,
            projection: makeBaseProjection({
              threadId: "thr-chief-r2-12",
              runs: [
                makeRun({
                  id: "run-chief-r2-12",
                  threadId: "thr-chief-r2-12",
                  ordinal: 1,
                  status: "completed",
                  userMessageId: "msg-user-r2-12",
                }),
              ],
              turnItems: [
                makeAssistantTurnItem({
                  id: "ti-term-partial-1",
                  threadId: "thr-chief-r2-12",
                  runId: "run-chief-r2-12",
                  messageId: "msg-partial-draft",
                  text: "仅部分草稿完成",
                  ordinal: 1,
                  phase: "partial_answer",
                  status: "completed",
                  streaming: false,
                }),
                makeAssistantTurnItem({
                  id: "ti-term-final-2",
                  threadId: "thr-chief-r2-12",
                  runId: "run-chief-r2-12",
                  messageId: "msg-final",
                  text: "最终完成回答。",
                  ordinal: 2,
                  phase: "final_answer",
                  status: "completed",
                  streaming: false,
                }),
              ],
            }),
          });
          expect(yield* proj.syncOriginThread("thr-chief-r2-12")).toBe(1);
          task = (yield* taskQueue.getTask("wt-r2-term-partial"))!;
          expect(task.originMessageId).toBe("msg-final");
          expect((yield* proj.buildWorkCard(task)).originMessageId).toBe("msg-final");
        }).pipe(Effect.provide(sqliteMemoryLayer)),
      ),
    );
  });
});
