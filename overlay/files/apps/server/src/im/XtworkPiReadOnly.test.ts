import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import { describe, expect, it } from "vite-plus/test";
import { PI_INSTANCE_ID } from "../xtwork/bundledPiSettings.ts";
import { imError } from "./XtworkImSecurity.ts";
import { imToolAllowed, runNavigatorMemoryTool, runNavigatorTaskTool } from "./XtworkImMcp.ts";
import {
  READ_ONLY_WORK_THREAD_POLICY_DIGEST,
  resolveXtworkNavigatorCallerRole,
  resolveXtworkProviderPolicy,
  setActiveXtworkPolicyHook,
  verifyXtworkWorkThreadTurnStart,
  type XtworkPolicyHook,
  type XtworkWorkThreadStartCheck,
} from "./XtworkImService.ts";
import { makeLeaderMemoryStore } from "./XtworkLeaderMemoryStore.ts";
import { makeLeaderStore } from "./XtworkLeaderStore.ts";
import { makeLeaderTaskQueue } from "./XtworkLeaderTaskQueue.ts";
import { scopeAllowsNoProject, scopeAllowsProject } from "./XtworkLeaderWorkThreads.ts";

const sqliteMemoryLayer = NodeSqliteClient.layer({ filename: ":memory:" }).pipe(
  Layer.provide(NodeServices.layer),
);

describe("Xtwork read-only work thread server enforcement (Slice 3)", () => {
  it("enforces read_only_work_thread caller role, strict MCP allowlist, policy digest, and provider capability re-verification", async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const leaders = yield* makeLeaderStore();
          const chief = yield* leaders.ensureDefaultLeader();
          const leaderMemories = yield* makeLeaderMemoryStore();
          const taskQueue = yield* makeLeaderTaskQueue({ leaders });

          const now = yield* Clock.currentTimeMillis;
          yield* sql`
            INSERT INTO xtwork_leader_tasks (
              id, leader_id, title, description, project_id, status, tags_json,
              thread_id, run_id, origin_leader_id, origin_thread_id, origin_run_id,
              origin_request_message_id, dispatch_group_id, dispatch_hash,
              workspace_mode, created_at, updated_at
            )
            VALUES (
              'task-ro', ${chief.id}, 'Inspect repo', 'Read-only audit', 'proj-1',
              'in_progress', '[]', 'thr-ro', 'run-ro-1', ${chief.id}, 'thr-chief',
              'run-chief-1', 'msg-chief-1', 'grp-ro', 'hash-ro', 'read', ${now}, ${now}
            )
          `;
          yield* sql`
            INSERT INTO xtwork_leader_tasks (
              id, leader_id, title, description, project_id, status, tags_json,
              thread_id, run_id, origin_leader_id, origin_thread_id, origin_run_id,
              origin_request_message_id, dispatch_group_id, dispatch_hash,
              workspace_mode, created_at, updated_at
            )
            VALUES (
              'task-rw', ${chief.id}, 'Edit repo', 'Write task', 'proj-1',
              'in_progress', '[]', 'thr-rw', 'run-rw-1', ${chief.id}, 'thr-chief',
              'run-chief-1', 'msg-chief-1', 'grp-rw', 'hash-rw', 'write', ${now}, ${now}
            )
          `;
          taskQueue.registerTaskBindings([
            {
              id: "task-ro",
              leaderId: chief.id,
              threadId: "thr-ro",
              originLeaderId: chief.id,
              originThreadId: "thr-chief",
              workspaceMode: "read",
            },
            {
              id: "task-rw",
              leaderId: chief.id,
              threadId: "thr-rw",
              originLeaderId: chief.id,
              originThreadId: "thr-chief",
              workspaceMode: "write",
            },
          ]);

          const hook: XtworkPolicyHook = {
            isProtectedThread: leaders.isProtectedThreadSync,
            resolveNavigatorCallerRole: (invocation) => {
              if (!invocation || invocation.client !== undefined) return "external";
              const threadId = invocation.thread?.threadId;
              const providerSessionId = invocation.thread?.providerSessionId;
              if (!threadId || !providerSessionId) return "external";
              const bound = taskQueue.getTaskBindingByThreadSync(threadId);
              if (bound?.isWorkThread) {
                return bound.workspaceMode === "read" ? "read_only_work_thread" : "work_thread";
              }
              return "ordinary";
            },
            verifyWorkThreadTurnStart: (input) =>
              Effect.gen(function* () {
                const task = yield* taskQueue.getTaskByThreadId(input.threadId);
                if (!task || task.originThreadId === null) {
                  const ok: XtworkWorkThreadStartCheck = { allowed: true };
                  return ok;
                }
                const assignee = yield* leaders.getLeader(task.leaderId);
                if (!assignee || assignee.status !== "active") {
                  const denied: XtworkWorkThreadStartCheck = {
                    allowed: false,
                    workspaceMode: task.workspaceMode,
                    reason: "inactive",
                  };
                  return denied;
                }
                const allowedScope =
                  task.projectId === null
                    ? scopeAllowsNoProject(assignee.awarenessScope)
                    : scopeAllowsProject(assignee.awarenessScope, task.projectId);
                if (!allowedScope) {
                  const denied: XtworkWorkThreadStartCheck = {
                    allowed: false,
                    workspaceMode: task.workspaceMode,
                    reason: "scope denied",
                  };
                  return denied;
                }
                if (task.workspaceMode === "read") {
                  const isBundledPi =
                    input.providerInstanceId === PI_INSTANCE_ID &&
                    (input.providerDriver === undefined || input.providerDriver === "pi");
                  if (!isBundledPi) {
                    const denied: XtworkWorkThreadStartCheck = {
                      allowed: false,
                      workspaceMode: "read",
                      reason: "non-pi read-only denied",
                    };
                    return denied;
                  }
                }
                const allowed: XtworkWorkThreadStartCheck = {
                  allowed: true,
                  workspaceMode: task.workspaceMode,
                };
                return allowed;
              }).pipe(Effect.orDie),
            resolveProviderPolicy: (threadId, runId, nativeId) => {
              const bound = taskQueue.getTaskBindingByThreadSync(threadId);
              if (bound?.isWorkThread && bound.workspaceMode === "read") {
                return {
                  protected: false,
                  policyDigest: READ_ONLY_WORK_THREAD_POLICY_DIGEST,
                  failClosed: false,
                  policyChanged: false,
                };
              }
              return leaders.resolveProviderPolicySync(threadId, runId, nativeId);
            },
            hasPersistedRunPolicy: leaders.hasRunPolicySync,
            bindRunPolicyInTxn: (commandId, threadId, runId) =>
              leaders
                .bindRunPolicySql(commandId, threadId, runId)
                .pipe(Effect.mapError((error) => (error._tag === "ImError" ? error : imError(String(error))))),
            publishBoundRunPolicySync: leaders.publishBoundRunPolicySync,
            recordNativeThreadPolicy: (threadId, nativeThreadId, policyDigest) =>
              leaders
                .recordNativeThreadPolicy(threadId, nativeThreadId, policyDigest)
                .pipe(Effect.mapError((error) => imError(String(error)))),
            getProtectedContext: leaders.getProtectedContextSync,
          };

          yield* Effect.acquireRelease(
            Effect.sync(() => setActiveXtworkPolicyHook(hook)),
            () => Effect.sync(() => setActiveXtworkPolicyHook(undefined)),
          );

          const roRole = resolveXtworkNavigatorCallerRole({
            thread: { threadId: "thr-ro", providerSessionId: "sess-1", runId: "run-ro-1" },
          });
          const rwRole = resolveXtworkNavigatorCallerRole({
            thread: { threadId: "thr-rw", providerSessionId: "sess-2", runId: "run-rw-1" },
          });
          expect(roRole).toBe("read_only_work_thread");
          expect(rwRole).toBe("work_thread");

          expect(imToolAllowed("thr-ro", "navigator__task_update", false, false, true, roRole)).toBe(true);
          expect(imToolAllowed("thr-ro", "navigator__task_status", false, false, true, roRole)).toBe(true);
          expect(imToolAllowed("thr-ro", "navigator__memory_list", false, false, true, roRole)).toBe(false);
          expect(imToolAllowed("thr-ro", "navigator__memory_save", false, false, true, roRole)).toBe(false);
          expect(imToolAllowed("thr-ro", "navigator__task_dispatch", false, false, true, roRole)).toBe(false);
          expect(imToolAllowed("thr-ro", "delegate_task", false, false, true, roRole)).toBe(false);
          expect(imToolAllowed("thr-ro", "preview_act", false, false, true, roRole)).toBe(false);
          expect(imToolAllowed("thr-ro", "todo__add", false, false, true, roRole)).toBe(false);

          const memAttempt = yield* runNavigatorMemoryTool(
            { leaders, leaderMemories, taskQueue },
            { threadId: "thr-ro" },
            "navigator__memory_save",
            { text: "should not save" },
          ).pipe(Effect.result);
          expect(memAttempt._tag).toBe("Failure");

          const statusAttempt = yield* runNavigatorTaskTool(
            { leaders, taskQueue },
            { threadId: "thr-ro", providerSessionId: "sess-1", runId: "run-ro-1" },
            "navigator__task_status",
            {},
          );
          expect((statusAttempt as { tasks: readonly { taskId: string }[] }).tasks).toHaveLength(1);

          const roPolicy = resolveXtworkProviderPolicy("thr-ro", "run-ro-1");
          expect(roPolicy.protected).toBe(false);
          expect(roPolicy.failClosed).toBe(false);
          expect(roPolicy.policyDigest).toBe(READ_ONLY_WORK_THREAD_POLICY_DIGEST);

          const rwPolicy = resolveXtworkProviderPolicy("thr-rw", "run-rw-1");
          expect(rwPolicy.policyDigest).toBeNull();

          expect(
            (
              yield* verifyXtworkWorkThreadTurnStart({
                threadId: "thr-ro",
                projectId: "proj-1",
                providerInstanceId: PI_INSTANCE_ID,
                providerDriver: "pi",
              })
            ).allowed,
          ).toBe(true);

          expect(
            (
              yield* verifyXtworkWorkThreadTurnStart({
                threadId: "thr-ro",
                projectId: "proj-1",
                providerInstanceId: "codex",
                providerDriver: "codex",
              })
            ).allowed,
          ).toBe(false);

          expect(
            (
              yield* verifyXtworkWorkThreadTurnStart({
                threadId: "thr-ro",
                projectId: "proj-1",
                providerInstanceId: "claudeAgent",
                providerDriver: "claudeAgent",
              })
            ).allowed,
          ).toBe(false);

          expect(
            (
              yield* verifyXtworkWorkThreadTurnStart({
                threadId: "thr-ro",
                projectId: "proj-1",
                providerInstanceId: "custom-pi",
                providerDriver: "pi",
              })
            ).allowed,
          ).toBe(false);

          expect(
            (
              yield* verifyXtworkWorkThreadTurnStart({
                threadId: "thr-rw",
                projectId: "proj-1",
                providerInstanceId: "codex",
                providerDriver: "codex",
              })
            ).allowed,
          ).toBe(true);

          yield* leaders.updateLeader(chief.id, {
            awarenessScope: { kind: "projects", projectIds: ["proj-other"] },
          });
          expect(
            (
              yield* verifyXtworkWorkThreadTurnStart({
                threadId: "thr-ro",
                projectId: "proj-1",
                providerInstanceId: PI_INSTANCE_ID,
                providerDriver: "pi",
              })
            ).allowed,
          ).toBe(false);
        }).pipe(Effect.provide(sqliteMemoryLayer)),
      ),
    );
  });
});
