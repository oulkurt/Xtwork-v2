import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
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
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import { DEFAULT_LEADER_ID, ImApprovals } from "./XtworkImSecurity.ts";
import { XtworkIm, route as xtworkImRoute } from "./XtworkImService.ts";
import {
  evaluateLeaderInstructionUpdate,
  makeLeaderInstructionService,
} from "./XtworkLeaderInstructions.ts";
import { makeLeaderStore } from "./XtworkLeaderStore.ts";
import {
  HUMAN_ENABLE_REQUIRED_ERROR,
  evaluateAgentScheduledTaskEnable,
  evaluateCircuitOutcome,
  evaluateForbidSkip,
  makeScheduledTaskGuard,
} from "./XtworkScheduledTaskGuard.ts";

function makeTempSqliteLayer(dbPath: string) {
  return NodeSqliteClient.layer({ filename: dbPath }).pipe(Layer.provide(NodeServices.layer));
}

describe("Phase 3: Scheduled task guardrails, circuit breaker, human-only enable gate, and controlled instruction updates", () => {
  it("enforces Forbid overlap policies, 5-failure circuit breaker, and human-only enable gate in pure evaluators", () => {
    expect(
      evaluateForbidSkip({
        policy: "allow",
        threadShell: { status: "running", activeRunId: "run-1", deletedAt: null, archivedAt: null },
        hasActiveOrQueuedRun: true,
      }).skip,
    ).toBe(false);

    const activeSkip = evaluateForbidSkip({
      policy: "forbid",
      threadShell: { status: "running", activeRunId: "run-1", deletedAt: null, archivedAt: null },
      hasActiveOrQueuedRun: true,
    });
    expect(activeSkip.skip).toBe(true);

    const approvalSkip = evaluateForbidSkip({
      policy: "forbid",
      threadShell: {
        status: "idle",
        activeRunId: null,
        pendingRuntimeRequest: { id: "req-1" },
        deletedAt: null,
        archivedAt: null,
      },
      hasActiveOrQueuedRun: false,
    });
    expect(approvalSkip.skip).toBe(true);

    const idleAllowed = evaluateForbidSkip({
      policy: "forbid",
      threadShell: {
        status: "idle",
        activeRunId: null,
        pendingRuntimeRequest: null,
        deletedAt: null,
        archivedAt: null,
      },
      hasActiveOrQueuedRun: false,
    });
    expect(idleAllowed.skip).toBe(false);

    const openUnarchivedSkip = evaluateForbidSkip({
      policy: "forbid_unarchived",
      threadShell: {
        status: "idle",
        activeRunId: null,
        pendingRuntimeRequest: null,
        deletedAt: null,
        archivedAt: null,
        settledAt: null,
      },
      hasActiveOrQueuedRun: false,
    });
    expect(openUnarchivedSkip.skip).toBe(true);

    const archivedAllowed = evaluateForbidSkip({
      policy: "forbid_unarchived",
      threadShell: {
        status: "idle",
        activeRunId: null,
        pendingRuntimeRequest: null,
        deletedAt: null,
        archivedAt: "2026-12-08T00:00:00.000Z",
        settledAt: null,
      },
      hasActiveOrQueuedRun: false,
    });
    expect(archivedAllowed.skip).toBe(false);

    const fourthFail = evaluateCircuitOutcome({
      consecutiveFailures: 3,
      maxConsecutiveFailures: 5,
      status: "failed",
      error: "network error",
    });
    expect(fourthFail.nextConsecutiveFailures).toBe(4);
    expect(fourthFail.tripped).toBe(false);

    const fifthFail = evaluateCircuitOutcome({
      consecutiveFailures: 4,
      maxConsecutiveFailures: 5,
      status: "failed",
      error: "provider timeout",
    });
    expect(fifthFail.nextConsecutiveFailures).toBe(5);
    expect(fifthFail.tripped).toBe(true);
    expect(fifthFail.circuitReason).toContain("5 consecutive failures");

    const recovered = evaluateCircuitOutcome({
      consecutiveFailures: 4,
      maxConsecutiveFailures: 5,
      status: "succeeded",
      error: null,
    });
    expect(recovered.nextConsecutiveFailures).toBe(0);
    expect(recovered.tripped).toBe(false);

    const agentCreate = evaluateAgentScheduledTaskEnable({
      isCreate: true,
      existingEnabled: false,
      requestedEnabled: true,
      guard: null,
    });
    expect(agentCreate.allowed).toBe(true);
    expect(agentCreate.effectiveEnabled).toBe(false);
    expect(agentCreate.markHumanEnableRequired).toBe(true);

    const agentEnableBlocked = evaluateAgentScheduledTaskEnable({
      isCreate: false,
      existingEnabled: false,
      requestedEnabled: true,
      guard: { circuitOpen: true, humanEnableRequired: true },
    });
    expect(agentEnableBlocked.allowed).toBe(false);
    expect(agentEnableBlocked.error).toBe(HUMAN_ENABLE_REQUIRED_ERROR);

    const agentPauseAllowed = evaluateAgentScheduledTaskEnable({
      isCreate: false,
      existingEnabled: true,
      requestedEnabled: false,
      guard: { circuitOpen: false, humanEnableRequired: false },
    });
    expect(agentPauseAllowed.allowed).toBe(true);
    expect(agentPauseAllowed.effectiveEnabled).toBe(false);
  });

  it("auto-disables scheduled_tasks row on 5th consecutive failure and clears circuit on human reset", async () => {
    const dir = await mkdtemp(join(tmpdir(), "xtwork-phase3-circuit-"));
    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`CREATE TABLE scheduled_tasks (
            task_id TEXT PRIMARY KEY,
            enabled INTEGER NOT NULL,
            next_run_at TEXT,
            last_run_error TEXT,
            updated_at TEXT NOT NULL
          )`;
          yield* sql`INSERT INTO scheduled_tasks (task_id, enabled, next_run_at, last_run_error, updated_at)
            VALUES ('sched-1', 1, '2026-12-09T09:00:00.000Z', NULL, '2026-12-08T00:00:00.000Z')`;

          const guardStore = yield* makeScheduledTaskGuard();
          for (let attempt = 1; attempt <= 4; attempt += 1) {
            const res = yield* guardStore.recordRunResult({
              taskId: "sched-1",
              status: "failed",
              error: `boom-${attempt}`,
            });
            expect(res.tripped).toBe(false);
            expect(res.guard.consecutiveFailures).toBe(attempt);
          }

          const [beforeTrip] = yield* sql<{ enabled: number }>`SELECT enabled FROM scheduled_tasks WHERE task_id = 'sched-1'`;
          expect(beforeTrip?.enabled).toBe(1);

          const fifth = yield* guardStore.recordRunResult({
            taskId: "sched-1",
            status: "failed",
            error: "boom-5",
          });
          expect(fifth.tripped).toBe(true);
          expect(fifth.guard.circuitOpen).toBe(true);
          expect(fifth.guard.humanEnableRequired).toBe(true);
          expect(fifth.guard.circuitReason).toContain("5 consecutive failures");

          const [afterTrip] = yield* sql<{ enabled: number; next_run_at: string | null }>`
            SELECT enabled, next_run_at FROM scheduled_tasks WHERE task_id = 'sched-1'
          `;
          expect(afterTrip?.enabled).toBe(0);
          expect(afterTrip?.next_run_at).toBeNull();

          const reset = yield* guardStore.resetCircuitAndClearHumanGate("sched-1");
          expect(reset.circuitOpen).toBe(false);
          expect(reset.consecutiveFailures).toBe(0);
          expect(reset.humanEnableRequired).toBe(false);
        }).pipe(Effect.provide(makeTempSqliteLayer(join(dir, "state.db")))),
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("never silently overwrites customized Navigator instructions and supports append, replace, revert, and dismiss", async () => {
    const dir = await mkdtemp(join(tmpdir(), "xtwork-phase3-instructions-"));
    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          const leaders = yield* makeLeaderStore();
          yield* leaders.ensureDefaultLeader();
          const instructions = yield* makeLeaderInstructionService({ leaders });

          const defaultLeader = (yield* leaders.getLeader(DEFAULT_LEADER_ID))!;
          const defaultEval = yield* instructions.inspectLeader(defaultLeader);
          expect(defaultEval.status).toBe("update_available");
          expect(defaultEval.customized).toBe(false);
          expect(defaultEval.latestVersion).toBe(2);

          const customRole = "我是用户手写的财务审批领航员规则，任何升级都绝不可静默覆盖。";
          const customLeader = yield* leaders.createLeader({
            name: "财务领航员",
            role: customRole,
          });
          const customEval = yield* instructions.inspectLeader(customLeader);
          expect(customEval.status).toBe("update_available");
          expect(customEval.customized).toBe(true);
          expect((yield* leaders.getLeader(customLeader.id))!.role).toBe(customRole);

          const appended = yield* instructions.applyUpdate({
            leaderId: customLeader.id,
            mode: "append",
            lang: "zh",
          });
          expect(appended.leader.role).toContain(customRole);
          expect(appended.leader.role).toContain("navigator__task_update");
          expect(appended.instructionUpdate.status).toBe("up_to_date");
          expect(appended.instructionUpdate.canRevert).toBe(true);

          const reverted = yield* instructions.revertUpdate(customLeader.id);
          expect(reverted.leader.role).toBe(customRole);
          expect(reverted.instructionUpdate.canRevert).toBe(false);
          expect(reverted.instructionUpdate.status).toBe("dismissed");

          const dismissed = yield* instructions.dismissUpdate(DEFAULT_LEADER_ID);
          expect(dismissed.status).toBe("dismissed");
          const evaluatedDismissed = evaluateLeaderInstructionUpdate({
            leader: defaultLeader,
            state: yield* instructions.getState(DEFAULT_LEADER_ID),
          });
          expect(evaluatedDismissed.status).toBe("dismissed");
        }).pipe(Effect.provide(makeTempSqliteLayer(join(dir, "state.db")))),
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("enforces desktop-bootstrap auth and serves scheduled-task guard and leader instruction HTTP endpoints", async () => {
    const dir = await mkdtemp(join(tmpdir(), "xtwork-phase3-http-"));
    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          const leaders = yield* makeLeaderStore();
          yield* leaders.ensureDefaultLeader();
          const scheduledTaskGuard = yield* makeScheduledTaskGuard();
          const leaderInstructions = yield* makeLeaderInstructionService({ leaders });
          const imServiceLayer = Layer.succeed(XtworkIm, {
            approvals: new ImApprovals(),
            leaders,
            scheduledTaskGuard,
            leaderInstructions,
            markReplySucceeded: () => {},
            hasReplySucceeded: () => false,
            eventsSince: () => [],
          });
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

            const remoteBlocked = yield* callApi("scheduled-tasks/guards", "GET", undefined, "remote-token");
            expect(remoteBlocked.status).toBe(403);

            const updatedGuard = yield* callApi("scheduled-tasks/sched-http-1/guard", "PATCH", {
              concurrencyPolicy: "forbid_unarchived",
              maxConsecutiveFailures: 3,
            });
            expect(updatedGuard.status).toBe(200);
            expect((updatedGuard.json.guard as { concurrencyPolicy: string; maxConsecutiveFailures: number }).concurrencyPolicy).toBe(
              "forbid_unarchived",
            );
            expect((updatedGuard.json.guard as { maxConsecutiveFailures: number }).maxConsecutiveFailures).toBe(3);

            const listedGuards = yield* callApi("scheduled-tasks/guards", "GET");
            expect(listedGuards.status).toBe(200);
            expect((listedGuards.json.guards as Array<{ taskId: string }>).some((g) => g.taskId === "sched-http-1")).toBe(
              true,
            );

            const resetGuard = yield* callApi("scheduled-tasks/sched-http-1/reset-circuit", "POST", {});
            expect(resetGuard.status).toBe(200);
            expect((resetGuard.json.guard as { circuitOpen: boolean }).circuitOpen).toBe(false);

            const overview = yield* callApi(`leaders/${DEFAULT_LEADER_ID}/overview`, "GET");
            expect(overview.status).toBe(200);
            expect((overview.json.instructionUpdate as { status: string }).status).toBe("update_available");

            const applied = yield* callApi(`leaders/${DEFAULT_LEADER_ID}/instructions/apply`, "POST", {
              mode: "replace",
              lang: "zh",
            });
            expect(applied.status).toBe(200);
            expect((applied.json.instructionUpdate as { status: string }).status).toBe("up_to_date");

            const reverted = yield* callApi(`leaders/${DEFAULT_LEADER_ID}/instructions/revert`, "POST", {});
            expect(reverted.status).toBe(200);
            expect((reverted.json.instructionUpdate as { status: string }).status).toBe("dismissed");
          } finally {
            yield* Effect.promise(() => dispose());
          }
        }).pipe(Effect.provide(makeTempSqliteLayer(join(dir, "state.db")))),
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("enforces human-only enable gate and 5-failure auto-circuit-breaker directly inside live ScheduledTaskService.layer", async () => {
    let shouldFailLaunch = true;
    let launchCalls = 0;

    const serviceLayer = Layer.provideMerge(
      ScheduledTaskService.layer,
      Layer.mergeAll(
        NodeCrypto.layer,
        Layer.succeed(Scheduler.Scheduler, { register: () => Effect.void }),
        ManagedPolicy.layerTest(),
        Layer.mock(ThreadLaunchService.ThreadLaunchService)({
          launch: () =>
            Effect.suspend(() => {
              launchCalls += 1;
              if (shouldFailLaunch) {
                return Effect.die(new Error("simulated provider outage"));
              }
              return Effect.succeed({ threadId: ThreadId.make(`thread-live-${launchCalls}`) } as never);
            }),
          isNonGitProject: () => Effect.succeed(false),
        }),
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadShell: () => Effect.succeed(null),
          getThreadRecords: () => Effect.succeed({ runs: [], messages: [] } as never),
        }),
        Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
          isScratchProject: () => Effect.succeed(false),
          namedProjectsRoot: "/tmp/xtwork-projects",
        }),
        Layer.mock(SecretRequests.SecretRequests)({}),
      ),
    ).pipe(Layer.provideMerge(SqlitePersistence.layerMemory));

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const svc = yield* ScheduledTaskService.ScheduledTaskService;
          const guardStore = yield* makeScheduledTaskGuard();

          const agentCreated = yield* svc.upsert({
            title: "Agent created nightly check",
            prompt: "Run checks",
            enabled: true,
            schedule: { type: "interval", everyMs: 300_000 },
            projectId: ProjectId.make("project:phase3"),
            threadId: null,
            threadMode: "new_thread",
            workspaceStrategy: { type: "root" },
            modelSelection: {
              instanceId: ProviderInstanceId.make("codex"),
              model: "gpt-5.4",
            },
            runtimeMode: "approval-required",
            interactionMode: "default",
            createdBy: "agent",
            creationSource: "mcp",
          });
          expect(agentCreated.task.enabled).toBe(false);
          const createdGuard = yield* guardStore.getOrDefaultGuard(agentCreated.task.id);
          expect(createdGuard.humanEnableRequired).toBe(true);

          const agentReenable = yield* svc
            .upsert({
              id: agentCreated.task.id,
              title: agentCreated.task.title,
              prompt: agentCreated.task.prompt,
              enabled: true,
              schedule: agentCreated.task.schedule,
              projectId: agentCreated.task.projectId,
              threadId: null,
              threadMode: "new_thread",
              workspaceStrategy: agentCreated.task.workspaceStrategy,
              modelSelection: agentCreated.task.modelSelection,
              runtimeMode: agentCreated.task.runtimeMode,
              interactionMode: agentCreated.task.interactionMode,
              createdBy: "agent",
              creationSource: "mcp",
            })
            .pipe(Effect.result);
          expect(agentReenable._tag).toBe("Failure");

          const humanEnabled = yield* svc.setEnabled({ id: agentCreated.task.id, enabled: true });
          expect(humanEnabled.task.enabled).toBe(true);
          expect((yield* guardStore.getOrDefaultGuard(agentCreated.task.id)).humanEnableRequired).toBe(false);

          for (let i = 1; i <= 5; i += 1) {
            yield* svc.runNow({ id: agentCreated.task.id });
          }

          const listedAfter5 = yield* svc.list();
          const trippedTask = listedAfter5.tasks.find((t) => t.id === agentCreated.task.id)!;
          expect(trippedTask.enabled).toBe(false);
          const trippedGuard = yield* guardStore.getOrDefaultGuard(agentCreated.task.id);
          expect(trippedGuard.circuitOpen).toBe(true);
          expect(trippedGuard.consecutiveFailures).toBe(5);
          expect(trippedGuard.humanEnableRequired).toBe(true);

          const humanReset = yield* svc.setEnabled({ id: agentCreated.task.id, enabled: true });
          expect(humanReset.task.enabled).toBe(true);
          const recoveredGuard = yield* guardStore.getOrDefaultGuard(agentCreated.task.id);
          expect(recoveredGuard.circuitOpen).toBe(false);
          expect(recoveredGuard.consecutiveFailures).toBe(0);
          expect(recoveredGuard.humanEnableRequired).toBe(false);

          shouldFailLaunch = false;
          const manualOk = yield* svc.runNow({ id: agentCreated.task.id });
          expect(manualOk.threadId).toBe("thread-live-6");
          const afterSpawn = yield* guardStore.getOrDefaultGuard(agentCreated.task.id);
          expect(afterSpawn.lastSpawnedThreadId).toBe("thread-live-6");
        }).pipe(Effect.provide(serviceLayer)),
      ),
    );
  });
});
