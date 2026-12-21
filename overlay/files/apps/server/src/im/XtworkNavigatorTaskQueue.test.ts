import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope, RunId, ThreadId } from "@t3tools/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Etag from "effect/http/Etag";
import * as HttpPlatform from "effect/http/HttpPlatform";
import * as HttpRouter from "effect/http/HttpRouter";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { EnvironmentAuth } from "../auth/EnvironmentAuth.ts";
import type { ProjectionRecordFilter } from "../orchestration-v2/ProjectionStore.ts";
import { imToolAllowed, isNavigatorTaskTool, isNavigatorTool, runNavigatorTaskTool } from "./XtworkImMcp.ts";
import {
  DEFAULT_LEADER_ID,
  ImApprovals,
  normalizeExecutionContext,
} from "./XtworkImSecurity.ts";
import { XtworkIm, route as xtworkImRoute } from "./XtworkImService.ts";
import { makeLeaderStore, type LeaderStore } from "./XtworkLeaderStore.ts";
import {
  buildTaskExecutionPrompt,
  canTransitionTaskStatus,
  makeLeaderTaskQueue,
  mergeTaskTags,
  sanitizeTaskTags,
  summarizeTaskCounts,
  type LeaderTaskQueueService,
  type LeaderTaskStatus,
} from "./XtworkLeaderTaskQueue.ts";

function makeTempSqliteLayer(dbPath: string) {
  return NodeSqliteClient.layer({ filename: dbPath }).pipe(Layer.provide(NodeServices.layer));
}

function makeFakeOrchestrator(options?: {
  readonly historySize?: number;
  readonly omitRunCreatedEvent?: boolean;
  readonly onMessageDispatch?: (input: {
    readonly threadId: string;
    readonly text: string;
    readonly runId: RunId;
  }) => Effect.Effect<{ readonly status?: "completed" | "failed"; readonly replyText?: string } | void>;
}) {
  const shells = new Map<
    string,
    {
      readonly id: string;
      readonly projectId: string;
      title: string;
      deletedAt: string | null;
      archivedAt: string | null;
    }
  >();
  const messagesByThread = new Map<
    string,
    Array<{ readonly id: string; readonly runId?: string; readonly role: string; readonly text: string }>
  >();
  const runsByThread = new Map<
    string,
    Array<{ readonly id: RunId; readonly userMessageId?: string; readonly status: string }>
  >();
  const dispatchedCommands: Array<{
    readonly type: string;
    readonly threadId: string;
    readonly text?: string;
    readonly title?: string;
  }> = [];

  const registerThread = (input: {
    readonly id: string;
    readonly projectId: string;
    readonly title: string;
    readonly runs?: ReadonlyArray<{ readonly id: RunId; readonly status: string }>;
    readonly messages?: ReadonlyArray<{ readonly id: string; readonly runId?: string; readonly role: string; readonly text: string }>;
  }) => {
    shells.set(input.id, {
      id: input.id,
      projectId: input.projectId,
      title: input.title,
      deletedAt: null,
      archivedAt: null,
    });
    runsByThread.set(input.id, [...(input.runs ?? [])]);
    messagesByThread.set(input.id, [...(input.messages ?? [])]);
  };

  const reads: Array<{ runs: number; messages: number }> = [];
  const service = {
    getThreadShell: (threadId: ThreadId) => Effect.succeed(shells.get(threadId) ?? null),
    getThreadRecords: (
      threadId: ThreadId,
      kinds: readonly string[],
      opts?: ProjectionRecordFilter,
    ) => {
      const allRuns = runsByThread.get(threadId) ?? [];
      const runs = kinds.includes("runs") ? allRuns.filter((r) =>
        (opts?.runStatuses === undefined || opts.runStatuses.some((status) => status === r.status)) &&
        (opts?.runIds === undefined || opts.runIds.includes(r.id)),
      ) : [];
      const messages = kinds.includes("messages") ? (messagesByThread.get(threadId) ?? []).filter((m) =>
        (opts?.messageIds === undefined || opts.messageIds.some((id) => id === m.id)) &&
        (opts?.messageRunIds === undefined || opts.messageRunIds.some((id) => id === m.runId)) &&
        (opts?.messageRoles === undefined || opts.messageRoles.some((role) => role === m.role)),
      ) : [];
      reads.push({ runs: runs.length, messages: messages.length });
      return Effect.succeed({ runs, messages });
    },
    dispatch: (command: Record<string, unknown>) =>
      Effect.gen(function* () {
        const type = String(command.type);
        const threadId = String(command.threadId);
        dispatchedCommands.push({
          type,
          threadId,
          ...(typeof command.text === "string" ? { text: command.text } : {}),
          ...(typeof command.title === "string" ? { title: command.title } : {}),
        });
        if (type === "thread.create") {
          registerThread({
            id: threadId,
            projectId: String(command.projectId ?? "proj-scratch"),
            title: String(command.title ?? "Task"),
          });
          return { storedEvents: [] };
        }
        if (type === "run.interrupt") {
          const prev = runsByThread.get(threadId) ?? [];
          runsByThread.set(
            threadId,
            prev.map((run) => (run.status === "running" ? { ...run, status: "interrupted" } : run)),
          );
          return { storedEvents: [] };
        }
        if (type === "message.dispatch") {
          const runId = RunId.make(`run-${dispatchedCommands.length}`);
          const text = String(command.text ?? "");
          let finalStatus: "completed" | "failed" = "completed";
          let replyText = "任务已完成。";
          if (options?.onMessageDispatch) {
            const hookResult = yield* options.onMessageDispatch({ threadId, text, runId });
            if (hookResult?.status) finalStatus = hookResult.status;
            if (hookResult?.replyText) replyText = hookResult.replyText;
          }
          const prevRuns = runsByThread.get(threadId) ?? [];
          const history = Array.from({ length: options?.historySize ?? 0 }, (_, i) => ({
            id: RunId.make(`old-${i}`), userMessageId: `old-user-${i}`, status: "completed",
          }));
          runsByThread.set(threadId, [
            ...history.slice(0, 100),
            ...prevRuns,
            { id: runId, userMessageId: String(command.messageId ?? ""), status: finalStatus },
            ...history.slice(100),
          ]);
          const prevMessages = messagesByThread.get(threadId) ?? [];
          messagesByThread.set(threadId, [
            ...history.flatMap((run, i) => Array.from({ length: i % 5 }, (_, j) => ({
              id: `${run.id}-${j}`, runId: run.id, role: "assistant", text: "unrelated history",
            }))),
            ...prevMessages,
            { id: String(command.messageId ?? `u-${runId}`), runId, role: "user", text },
            ...(finalStatus === "completed"
              ? [{ id: `a-${runId}`, runId, role: "assistant", text: replyText }]
              : []),
            ...(options?.historySize ? [{ id: `b-${runId}`, runId, role: "assistant", text: "第二部分。" }] : []),
          ]);
          return {
            storedEvents: options?.omitRunCreatedEvent ? [] : [
              {
                event: {
                  type: "run.created",
                  payload: { id: runId },
                },
              },
            ],
          };
        }
        return { storedEvents: [] };
      }),
  };

  return { service, registerThread, dispatchedCommands, shells, reads };
}

function waitUntil(
  check: () => Effect.Effect<boolean>,
  timeoutMs = 3000,
): Effect.Effect<void> {
  return Effect.gen(function* () {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (yield* check()) return;
      yield* Effect.sleep("20 millis");
    }
    throw new Error("Timed out waiting for task queue condition");
  });
}

describe("Phase 2: Navigator background task queue, handoffs, wakeup, and security", () => {
  it("validates task state transitions, tag normalization, prompt assembly, and counts", () => {
    expect(canTransitionTaskStatus("queued", "in_progress")).toBe(true);
    expect(canTransitionTaskStatus("in_progress", "blocked")).toBe(true);
    expect(canTransitionTaskStatus("blocked", "queued")).toBe(true);
    expect(canTransitionTaskStatus("done", "in_progress")).toBe(false);
    expect(canTransitionTaskStatus("cancelled", "done")).toBe(false);
    expect(canTransitionTaskStatus("blocked", "in_progress")).toBe(false);

    expect(sanitizeTaskTags([" todo ", "TODO", "release", "", "handoff:小瞳"])).toEqual([
      "todo",
      "release",
      "handoff:小瞳",
    ]);
    expect(mergeTaskTags(["todo"], ["handoff:小瞳", "TODO", "urgent"])).toEqual([
      "todo",
      "handoff:小瞳",
      "urgent",
    ]);

    const prompt = buildTaskExecutionPrompt({
      task: {
        id: "task-1",
        title: "整理 Q4 路线图",
        description: "补充发布里程碑",
        tags: ["todo", "q4"],
        handoffNote: "初稿已完成，请复核",
      },
      isWakeup: false,
      fromLeaderName: "评审官",
    });
    expect(prompt).toContain("整理 Q4 路线图");
    expect(prompt).toContain("初稿已完成，请复核");
    expect(prompt).toContain("navigator__task_update");
    expect(prompt).toContain("navigator__task_handoff");

    const counts = summarizeTaskCounts([
      { status: "queued" },
      { status: "in_progress" },
      { status: "blocked" },
      { status: "blocked" },
      { status: "done" },
      { status: "cancelled" },
    ]);
    expect(counts).toEqual({
      queuedCount: 1,
      inProgressCount: 1,
      blockedCount: 2,
      doneCount: 1,
      totalActiveCount: 4,
    });
  });

  it("enqueues idempotently by todoItemId, executes serially on task threads, syncs todo completion, and respects pause/resume", async () => {
    const dir = await mkdtemp(join(tmpdir(), "xtwork-phase2-queue-"));
    try {
      const todoSyncs: Array<{ todoItemId: string; status: LeaderTaskStatus; summary?: string | null }> = [];
      const fakeOrch = makeFakeOrchestrator({
        historySize: 200,
        omitRunCreatedEvent: true,
        onMessageDispatch: () => Effect.succeed({ status: "completed", replyText: "已整理完文档。" }),
      });

      await Effect.runPromise(
        Effect.gen(function* () {
          const leaders = yield* makeLeaderStore();
          yield* leaders.ensureDefaultLeader();
          const queue = yield* makeLeaderTaskQueue({
            leaders,
            orchestrator: fakeOrch.service as never,
            onTodoSync: (input) =>
              Effect.sync(() => {
                todoSyncs.push(input);
              }),
            pollIntervalMs: 10,
            maxWaitMs: 2000,
          });

          const first = yield* queue.enqueueTask({
            leaderId: DEFAULT_LEADER_ID,
            todoItemId: "todo-abc",
            title: "整理每周产品进展",
            description: "输出三个重点结论",
            tags: ["todo", "weekly"],
            autoStart: false,
          });
          expect(first.deduped).toBe(false);

          const dup = yield* queue.enqueueTask({
            leaderId: DEFAULT_LEADER_ID,
            todoItemId: "todo-abc",
            title: "重复提交同一待办",
            autoStart: false,
          });
          expect(dup.deduped).toBe(true);
          expect(dup.task.id).toBe(first.task.id);

          yield* queue.kickLeader(DEFAULT_LEADER_ID);
          yield* waitUntil(() =>
            queue.getTask(first.task.id).pipe(Effect.map((t) => t?.status === "done"), Effect.orElseSucceed(() => false)),
          );

          const finished = (yield* queue.getTask(first.task.id))!;
          expect(finished.status).toBe("done");
          expect(finished.threadId).toMatch(/^xtwork-task-/);
          expect(finished.resultSummary).toBe("已整理完文档。\n\n第二部分。");
          expect(fakeOrch.reads.every((read) => read.runs <= 1 && read.messages <= 2)).toBe(true);
          expect(queue.isLeaderTaskThreadSync(finished.threadId!)).toBe(true);
          expect(todoSyncs.some((s) => s.todoItemId === "todo-abc" && s.status === "done")).toBe(true);

          yield* leaders.updateLeader(DEFAULT_LEADER_ID, { status: "paused" });
          const pausedTask = yield* queue.enqueueTask({
            leaderId: DEFAULT_LEADER_ID,
            title: "暂停期间排队的任务",
          });
          yield* Effect.sleep("80 millis");
          const stillQueued = (yield* queue.getTask(pausedTask.task.id))!;
          expect(stillQueued.status).toBe("queued");

          yield* leaders.updateLeader(DEFAULT_LEADER_ID, { status: "active" });
          yield* queue.kickLeader(DEFAULT_LEADER_ID);
          yield* waitUntil(() =>
            queue.getTask(pausedTask.task.id).pipe(Effect.map((t) => t?.status === "done"), Effect.orElseSucceed(() => false)),
          );
          expect((yield* queue.getTask(pausedTask.task.id))!.status).toBe("done");
        }).pipe(Effect.provide(makeTempSqliteLayer(join(dir, "state.db")))),
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("supports blocked task transition via MCP tool, user wakeup reusing the same thread, and cross-Navigator handoff with thread isolation", async () => {
    const dir = await mkdtemp(join(tmpdir(), "xtwork-phase2-handoff-"));
    try {
      let queueRef: LeaderTaskQueueService | null = null;
      let leadersRef: LeaderStore | null = null;
      let dispatchTurn = 0;
      const seenPrompts: Array<{ threadId: string; text: string }> = [];
      let secondLeaderId = "";

      const fakeOrch = makeFakeOrchestrator({
        onMessageDispatch: ({ threadId, text }) =>
          Effect.gen(function* () {
            dispatchTurn += 1;
            seenPrompts.push({ threadId, text });
            if (dispatchTurn === 1 && queueRef && leadersRef) {
              const binding = queueRef.getTaskBindingByThreadSync(threadId)!;
              const missingReasonRes = yield* runNavigatorTaskTool(
                { leaders: leadersRef, taskQueue: queueRef },
                { threadId },
                "navigator__task_update",
                { taskId: binding.taskId, status: "blocked" },
              ).pipe(Effect.result);
              expect(missingReasonRes._tag).toBe("Failure");

              yield* runNavigatorTaskTool(
                { leaders: leadersRef, taskQueue: queueRef },
                { threadId },
                "navigator__task_update",
                {
                  taskId: binding.taskId,
                  status: "blocked",
                  blockedReason: "请确认目标分支是 main 还是 release",
                },
              );
              return { status: "completed", replyText: "需要确认目标分支。" };
            }
            if (dispatchTurn === 2 && queueRef && leadersRef) {
              const binding = queueRef.getTaskBindingByThreadSync(threadId)!;
              yield* runNavigatorTaskTool(
                { leaders: leadersRef, taskQueue: queueRef },
                { threadId },
                "navigator__task_handoff",
                {
                  taskId: binding.taskId,
                  targetLeaderId: secondLeaderId,
                  note: "分支已确认 main，请研发领航员补跑回归",
                  addTags: ["review"],
                },
              );
              return { status: "completed", replyText: "已交接给研发领航员。" };
            }
            return { status: "completed", replyText: "研发领航员已完成回归验证。" };
          }) as never,
      });

      await Effect.runPromise(
        Effect.gen(function* () {
          const leaders = yield* makeLeaderStore();
          yield* leaders.ensureDefaultLeader();
          leadersRef = leaders as never;
          const engLeader = yield* leaders.createLeader({
            name: "研发领航员",
            role: "代码评审与发布验证",
          });
          secondLeaderId = engLeader.id;

          const queue = yield* makeLeaderTaskQueue({
            leaders,
            orchestrator: fakeOrch.service as never,
            pollIntervalMs: 10,
            maxWaitMs: 2000,
          });
          queueRef = queue;

          const { task } = yield* queue.enqueueTask({
            leaderId: DEFAULT_LEADER_ID,
            title: "发布前冒烟检查",
            tags: ["todo"],
          });

          yield* waitUntil(() =>
            queue.getTask(task.id).pipe(Effect.map((t) => t?.status === "blocked"), Effect.orElseSucceed(() => false)),
          );
          const blockedTask = (yield* queue.getTask(task.id))!;
          expect(blockedTask.status).toBe("blocked");
          expect(blockedTask.blockedReason).toBe("请确认目标分支是 main 还是 release");
          const firstThreadId = blockedTask.threadId!;
          expect(firstThreadId).toMatch(/^xtwork-task-/);

          yield* queue.wakeTask({
            taskId: task.id,
            replyText: "确认发到 main 分支，继续执行。",
          });

          yield* waitUntil(() =>
            queue
              .getTask(task.id)
              .pipe(Effect.map((t) => t?.leaderId === engLeader.id && t?.status === "done"), Effect.orElseSucceed(() => false)),
          );

          const finalTask = (yield* queue.getTask(task.id))!;
          expect(finalTask.leaderId).toBe(engLeader.id);
          expect(finalTask.status).toBe("done");
          expect(finalTask.handoffFromLeaderId).toBe(DEFAULT_LEADER_ID);
          expect(finalTask.handoffNote).toBe("分支已确认 main，请研发领航员补跑回归");
          expect(finalTask.tags).toContain("review");
          expect(finalTask.tags.some((t) => t.startsWith("handoff:"))).toBe(true);
          expect(seenPrompts).toHaveLength(3);
          expect(seenPrompts[1]!.threadId).toBe(firstThreadId);
          expect(seenPrompts[1]!.text).toContain("确认发到 main 分支");
          expect(seenPrompts[2]!.threadId).not.toBe(firstThreadId);
          expect(finalTask.threadId).toBe(seenPrompts[2]!.threadId);
        }).pipe(Effect.provide(makeTempSqliteLayer(join(dir, "state.db")))),
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("reconciles stale in_progress tasks on startup after restart", async () => {
    const dir = await mkdtemp(join(tmpdir(), "xtwork-phase2-reconcile-"));
    try {
      const dbPath = join(dir, "state.db");
      const todoSyncs: Array<{ todoItemId: string; status: LeaderTaskStatus }> = [];
      const fakeOrch = makeFakeOrchestrator();
      const history = Array.from({ length: 200 }, (_, i) => ({ id: RunId.make(`old-${i}`), status: "completed" }));
      fakeOrch.registerThread({
        id: "xtwork-task-stale-done",
        projectId: "proj-scratch",
        title: "Stale Done",
        runs: [...history.slice(0, 100), { id: RunId.make("run-stale-done"), status: "completed" }, ...history.slice(100)],
        messages: [
          ...history.flatMap((run, i) => Array.from({ length: i % 5 }, (_, j) => ({ id: `${run.id}-${j}`, runId: run.id, role: "assistant", text: "unrelated history" }))),
          { id: "m1", runId: "run-stale-done", role: "assistant", text: "重启前其实已经完成了。" },
          { id: "m2", runId: "run-stale-done", role: "assistant", text: "第二部分。" },
        ],
      });
      fakeOrch.registerThread({
        id: "xtwork-task-stale-fail",
        projectId: "proj-scratch",
        title: "Stale Fail",
        runs: [{ id: RunId.make("run-stale-fail"), status: "failed" }],
      });

      await Effect.runPromise(
        Effect.gen(function* () {
          const leaders = yield* makeLeaderStore();
          yield* leaders.ensureDefaultLeader();
          const queue = yield* makeLeaderTaskQueue({
            leaders,
            orchestrator: fakeOrch.service as never,
            onTodoSync: (input) =>
              Effect.sync(() => {
                todoSyncs.push({ todoItemId: input.todoItemId, status: input.status });
              }),
          });
          const sql = yield* SqlClient.SqlClient;
          const now = Date.now();
          yield* sql`
            INSERT INTO xtwork_leader_tasks (
              id, leader_id, todo_item_id, title, description, project_id, status, tags_json,
              blocked_reason, result_summary, handoff_note, handoff_from_leader_id,
              thread_id, run_id, attempt_count, max_attempts, created_at, updated_at, started_at, completed_at
            ) VALUES (
              'stale-done', ${DEFAULT_LEADER_ID}, 'todo-stale-1', '已完结任务', '', NULL, 'in_progress', '[]',
              NULL, NULL, NULL, NULL,
              'xtwork-task-stale-done', 'run-stale-done', 1, 3, ${now}, ${now}, ${now}, NULL
            )
          `;
          yield* sql`
            INSERT INTO xtwork_leader_tasks (
              id, leader_id, todo_item_id, title, description, project_id, status, tags_json,
              blocked_reason, result_summary, handoff_note, handoff_from_leader_id,
              thread_id, run_id, attempt_count, max_attempts, created_at, updated_at, started_at, completed_at
            ) VALUES (
              'stale-fail', ${DEFAULT_LEADER_ID}, NULL, '中断任务', '', NULL, 'in_progress', '[]',
              NULL, NULL, NULL, NULL,
              'xtwork-task-stale-fail', 'run-stale-fail', 1, 3, ${now}, ${now}, ${now}, NULL
            )
          `;

          yield* queue.reconcileStaleTasks();

          const doneRow = (yield* queue.getTask("stale-done"))!;
          expect(doneRow.status).toBe("done");
          expect(doneRow.resultSummary).toBe("重启前其实已经完成了。\n\n第二部分。");
          expect(fakeOrch.reads.every((read) => read.runs <= 1 && read.messages <= 2)).toBe(true);
          expect(todoSyncs.some((s) => s.todoItemId === "todo-stale-1" && s.status === "done")).toBe(true);

          const failRow = (yield* queue.getTask("stale-fail"))!;
          expect(failRow.status).toBe("blocked");
          expect(failRow.blockedReason).toBeTruthy();
        }).pipe(Effect.provide(makeTempSqliteLayer(dbPath))),
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("enforces fail-closed MCP tool visibility, cross-task isolation, and desktop-bootstrap HTTP guards", async () => {
    const dir = await mkdtemp(join(tmpdir(), "xtwork-phase2-sec-"));
    try {
      expect(isNavigatorTaskTool("navigator__task_list")).toBe(true);
      expect(isNavigatorTaskTool("navigator__task_update")).toBe(true);
      expect(isNavigatorTaskTool("navigator__task_handoff")).toBe(true);
      expect(isNavigatorTool("navigator__task_handoff")).toBe(true);
      expect(isNavigatorTaskTool("navigator__memory_save")).toBe(false);

      expect(imToolAllowed("xtwork-im-grp-1", "navigator__task_list", true, true, true)).toBe(false);
      expect(imToolAllowed("xtwork-im-grp-1", "navigator__task_update", false, true, true)).toBe(false);
      expect(imToolAllowed("xtwork-im-grp-1", "navigator__task_handoff", false, true, true)).toBe(false);
      expect(imToolAllowed("xtwork-im-dm-1", "navigator__task_list", true, true, true)).toBe(false);
      expect(imToolAllowed("thread-ordinary-1", "navigator__task_list", true, false, false)).toBe(false);
      expect(imToolAllowed("xtwork-leader-default", "navigator__task_list", true, false, true)).toBe(true);
      expect(imToolAllowed("xtwork-task-abc-1", "navigator__task_handoff", true, false, true)).toBe(true);

      const groupImCtx = normalizeExecutionContext({
        source: "im",
        leaderId: DEFAULT_LEADER_ID,
        connectionId: "conn-1",
        chatId: "grp-1",
        chatKind: "group",
        senderRole: "member",
        replyAudience: "group",
        isolatedWorkspaceRoot: null,
        companionScope: "group:grp-1",
      });

      const fakeOrch = makeFakeOrchestrator();
      await Effect.runPromise(
        Effect.gen(function* () {
          const leaders = yield* makeLeaderStore();
          yield* leaders.ensureDefaultLeader();
          yield* leaders.updateLeader(DEFAULT_LEADER_ID, { status: "paused" });
          const engLeader = yield* leaders.createLeader({ name: "代码评审", role: "评审" });
          yield* leaders.updateLeader(engLeader.id, { status: "paused" });

          const queue = yield* makeLeaderTaskQueue({
            leaders,
            orchestrator: fakeOrch.service as never,
          });

          const t1 = (yield* queue.enqueueTask({ leaderId: DEFAULT_LEADER_ID, title: "任务 A" })).task;
          const t2 = (yield* queue.enqueueTask({ leaderId: DEFAULT_LEADER_ID, title: "任务 B" })).task;

          const imService = {
            approvals: new ImApprovals(),
            leaders,
            taskQueue: queue,
            orchestrator: fakeOrch.service as never,
            markReplySucceeded: () => {},
            hasReplySucceeded: () => false,
            eventsSince: () => [],
          };

          const ordinaryFail = yield* runNavigatorTaskTool(
            imService,
            { threadId: "thread-ordinary-1" },
            "navigator__task_list",
            {},
          ).pipe(Effect.result);
          expect(ordinaryFail._tag).toBe("Failure");

          const imExecFail = yield* runNavigatorTaskTool(
            imService,
            {
              threadId: "xtwork-im-grp-1",
              execution: {
                turnId: RunId.make("run-group-1"),
                threadId: ThreadId.make("xtwork-im-grp-1"),
                context: groupImCtx,
              },
            },
            "navigator__task_update",
            { taskId: t1.id, status: "done" },
          ).pipe(Effect.result);
          expect(imExecFail._tag).toBe("Failure");

          const pinnedLeader = yield* leaders.updateLeader(DEFAULT_LEADER_ID, {
            pinnedThreadId: "xtwork-leader-pinned-test",
          });
          expect(pinnedLeader?.pinnedThreadId).toBe("xtwork-leader-pinned-test");

          const listedFromPinned = yield* runNavigatorTaskTool(
            imService,
            { threadId: "xtwork-leader-pinned-test" },
            "navigator__task_list",
            {},
          );
          expect(Array.isArray((listedFromPinned as { tasks: unknown[] }).tasks)).toBe(true);
          expect((listedFromPinned as { tasks: unknown[] }).tasks.length).toBe(2);

          const imServiceLayer = Layer.succeed(XtworkIm, imService);
          const authLayer = Layer.succeed(EnvironmentAuth, {
            authenticateHttpRequest: (req: { headers: { authorization?: string } }) => {
              const auth = req.headers.authorization;
              return Effect.succeed({
                subject: auth === "Bearer desktop-token" ? "desktop-bootstrap" : "remote-client",
                scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
              } as never);
            },
          } as never);

          const appLayer = Layer.mergeAll(
            xtworkImRoute.pipe(Layer.provide(imServiceLayer), Layer.provide(authLayer)),
            HttpPlatform.layer,
            Etag.layerWeak,
          ).pipe(Layer.provideMerge(authLayer), Layer.provide(NodeServices.layer));
          const { handler, dispose } = HttpRouter.toWebHandler(appLayer);
          try {
            const callApi = (path: string, method = "GET", body?: unknown, token = "desktop-token") =>
              Effect.tryPromise(() =>
                handler(
                  new Request(`http://localhost/api/xtwork/im/${path}`, {
                    method,
                    headers: {
                      Authorization: `Bearer ${token}`,
                      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
                    },
                    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
                  }),
                ).then(async (res) => ({ status: res.status, json: (await res.json()) as Record<string, unknown> })),
              );

            const nonDesktop = yield* callApi("tasks", "GET", undefined, "remote-token");
            expect(nonDesktop.status).toBe(403);

            const created = yield* callApi(`leaders/${DEFAULT_LEADER_ID}/tasks`, "POST", {
              title: "从 HTTP 创建的任务",
              todoItemId: "todo-http-1",
              tags: ["todo", "p0"],
            });
            expect(created.status).toBe(200);
            const createdTask = created.json.task as { id: string; status: string };
            expect(createdTask.status).toBe("queued");

            const allListed = yield* callApi("tasks?todoItemId=todo-http-1", "GET");
            expect(allListed.status).toBe(200);
            expect((allListed.json.tasks as Array<{ id: string }>).some((x) => x.id === createdTask.id)).toBe(true);

            const handedOff = yield* callApi(
              `leaders/${DEFAULT_LEADER_ID}/tasks/${createdTask.id}/handoff`,
              "POST",
              { targetLeaderId: engLeader.id, note: "请接手评审", addTags: ["review"] },
            );
            expect(handedOff.status).toBe(200);
            const handedTask = handedOff.json.task as { leaderId: string; tags: string[] };
            expect(handedTask.leaderId).toBe(engLeader.id);
            expect(handedTask.tags).toContain("review");

            const cancelled = yield* callApi(
              `leaders/${engLeader.id}/tasks/${createdTask.id}`,
              "DELETE",
            );
            expect(cancelled.status).toBe(200);
            expect((cancelled.json.task as { status: string }).status).toBe("cancelled");

            const spoofedWake = yield* callApi(
              `leaders/${engLeader.id}/tasks/${t2.id}/wake`,
              "POST",
              { replyText: "跨领航员伪造唤醒" },
            );
            expect(spoofedWake.status).toBe(403);

            const invalidWake = yield* callApi(
              `leaders/${DEFAULT_LEADER_ID}/tasks/${t2.id}/wake`,
              "POST",
              { replyText: "试图唤醒非阻塞任务" },
            );
            expect(invalidWake.status).toBe(409);
          } finally {
            yield* Effect.promise(() => dispose());
          }
        }).pipe(Effect.provide(makeTempSqliteLayer(join(dir, "state.db")))),
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
