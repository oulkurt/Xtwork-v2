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
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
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
import {
  CHIEF_NAVIGATOR_ROLE_PRESETS,
  DEFAULT_CHIEF_NAVIGATOR_ROLE,
  NAVIGATOR_ROLE_TEMPLATES,
} from "@t3tools/shared/xtworkTeam";
import { XtworkImMemory } from "./XtworkImMemory.ts";
import { DEFAULT_LEADER_ID, ImApprovals } from "./XtworkImSecurity.ts";
import { XtworkIm, route as xtworkImRoute } from "./XtworkImService.ts";
import {
  evaluateLeaderInstructionUpdate,
  makeLeaderInstructionService,
  resolveEffectiveLeaderRole,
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

  it("uses the 7 canonical Chinese ROLE.md templates and latest Chief role without false upgrade alerts, preserving custom roles and legacy backups", async () => {
    const dir = await mkdtemp(join(tmpdir(), "xtwork-phase3-instructions-"));
    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          expect(NAVIGATOR_ROLE_TEMPLATES.map((t) => t.id)).toEqual([
            "designer",
            "product_manager",
            "developer",
            "researcher",
            "ops",
            "planner",
            "reviewer",
          ]);
          expect(NAVIGATOR_ROLE_TEMPLATES.map((t) => t.label)).toEqual([
            "设计师",
            "产品经理",
            "开发者",
            "研究员",
            "运维",
            "规划师",
            "评审员",
          ]);
          for (const tpl of NAVIGATOR_ROLE_TEMPLATES) {
            expect(tpl.prompt).not.toMatch(/navigator__|schedule_task|Alma/i);
          }
          for (const chiefPreset of CHIEF_NAVIGATOR_ROLE_PRESETS) {
            expect(chiefPreset.roleZh).not.toMatch(/navigator__|schedule_task|Alma/i);
          }

          const leaders = yield* makeLeaderStore();
          const memory = new XtworkImMemory(join(dir, "companion"));
          yield* leaders.ensureDefaultLeader();
          const instructions = yield* makeLeaderInstructionService({ leaders, memory });

          const defaultLeader = (yield* leaders.getLeader(DEFAULT_LEADER_ID))!;
          const defaultEval = yield* instructions.inspectLeader(defaultLeader, { isPrimary: true });
          expect(defaultEval.status).toBe("up_to_date");
          expect(defaultEval.templateId).toBe("chief");
          expect(defaultEval.customized).toBe(false);
          expect(defaultEval.currentVersion).toBe(defaultEval.latestVersion);
          expect(defaultEval.appendSnippet).toBe("");
          expect(resolveEffectiveLeaderRole({ role: defaultLeader.role, isPrimary: true })).toBe(
            DEFAULT_CHIEF_NAVIGATOR_ROLE,
          );
          expect(
            resolveEffectiveLeaderRole({
              role: "帮我安排工作、跟进进度、汇总结果",
              isPrimary: true,
            }),
          ).toBe(DEFAULT_CHIEF_NAVIGATOR_ROLE);

          const developerTpl = NAVIGATOR_ROLE_TEMPLATES[2]!;
          const devLeader = yield* leaders.createLeader({
            name: "开发者",
            role: developerTpl.prompt,
          });
          const devEval = yield* instructions.inspectLeader(devLeader, { isPrimary: false });
          expect(devEval.status).toBe("up_to_date");
          expect(devEval.templateId).toBe("developer");
          expect(devEval.customized).toBe(false);
          expect(resolveEffectiveLeaderRole({ role: devLeader.role, isPrimary: false })).toBe(
            developerTpl.prompt,
          );

          const customRole = "我是用户手写的财务审批领航员规则，任何升级都绝不可静默覆盖。";
          const customLeader = yield* leaders.createLeader({
            name: "财务领航员",
            role: customRole,
          });
          const customEval = yield* instructions.inspectLeader(customLeader, { isPrimary: false });
          expect(customEval.status).toBe("up_to_date");
          expect(customEval.templateId).toBe("custom");
          expect(customEval.customized).toBe(true);
          expect(resolveEffectiveLeaderRole({ role: customRole, isPrimary: false })).toBe(customRole);

          const appended = yield* instructions.applyUpdate({
            leaderId: customLeader.id,
            mode: "append",
            lang: "zh",
          });
          expect(appended.leader.role).toBe(customRole);
          expect(appended.instructionUpdate.status).toBe("up_to_date");
          expect(appended.instructionUpdate.canRevert).toBe(false);

          const legacyOrdinaryRole =
            "你是我的日常工作领航员。帮我跟进各项任务进展、整理待办与笔记，并在需要我决策时简明直接地提醒我。";
          const legacyLeader = yield* leaders.createLeader({
            name: "旧版领航员",
            role: legacyOrdinaryRole,
          });
          const legacyEval = yield* instructions.inspectLeader(legacyLeader, { isPrimary: false });
          expect(legacyEval.status).toBe("up_to_date");
          expect(legacyEval.templateId).toBe("custom");
          expect(resolveEffectiveLeaderRole({ role: legacyOrdinaryRole, isPrimary: false })).toBe(
            legacyOrdinaryRole,
          );

          const sql = yield* SqlClient.SqlClient;
          yield* sql`
            INSERT INTO xtwork_leader_instruction_state (
              leader_id, template_id, applied_version, base_role_hash, dismissed_version, previous_role_backup, updated_at
            ) VALUES (
              ${customLeader.id}, 'assistant', 2, 'legacy-hash', NULL, ${"用户升级前备份的旧设定"}, ${1_700_000_000_000}
            )
          `;
          const withBackup = yield* instructions.inspectLeader(customLeader, { isPrimary: false });
          expect(withBackup.status).toBe("up_to_date");
          expect(withBackup.canRevert).toBe(true);

          const reverted = yield* instructions.revertUpdate(customLeader.id);
          expect(reverted.leader.role).toBe("用户升级前备份的旧设定");
          expect(yield* Effect.promise(() => memory.read("role", undefined, customLeader.id))).toBe(
            "用户升级前备份的旧设定",
          );
          expect(reverted.instructionUpdate.canRevert).toBe(false);
          expect(reverted.instructionUpdate.status).toBe("up_to_date");

          const dismissed = yield* instructions.dismissUpdate(DEFAULT_LEADER_ID);
          expect(dismissed.status).toBe("up_to_date");
          const evaluatedAfterDismiss = evaluateLeaderInstructionUpdate({
            leader: defaultLeader,
            state: yield* instructions.getState(DEFAULT_LEADER_ID),
            isPrimary: true,
          });
          expect(evaluatedAfterDismiss.status).toBe("up_to_date");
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
          const memory = new XtworkImMemory(join(dir, "companion"));
          const scheduledTaskGuard = yield* makeScheduledTaskGuard();
          const leaderInstructions = yield* makeLeaderInstructionService({ leaders, memory });
          const imServiceLayer = Layer.succeed(XtworkIm, {
            approvals: new ImApprovals(),
            leaders,
            memory,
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

            const createdChief = yield* callApi("leaders", "POST", {
              name: "小瞳",
            });
            expect(createdChief.status).toBe(200);
            const chiefLeader = createdChief.json.leader as { id: string; role: string };
            expect(chiefLeader.role).toBe(DEFAULT_CHIEF_NAVIGATOR_ROLE);
            expect(yield* Effect.promise(() => memory.read("role", undefined, chiefLeader.id))).toBe(
              DEFAULT_CHIEF_NAVIGATOR_ROLE,
            );

            const designerTpl = NAVIGATOR_ROLE_TEMPLATES[0]!;
            const createdDesigner = yield* callApi("leaders", "POST", {
              name: "设计师",
              role: designerTpl.prompt,
            });
            expect(createdDesigner.status).toBe(200);
            const designerLeader = createdDesigner.json.leader as { id: string; role: string };
            expect(designerLeader.role).toBe(designerTpl.prompt);
            expect(yield* Effect.promise(() => memory.read("role", undefined, designerLeader.id))).toBe(
              designerTpl.prompt,
            );

            const listedLeaders = yield* callApi("leaders", "GET");
            expect(listedLeaders.status).toBe(200);
            const listedItems = listedLeaders.json.leaders as Array<{
              leader: { id: string };
              hasInstructionUpdate: boolean;
            }>;
            expect(listedItems.every((item) => item.hasInstructionUpdate === false)).toBe(true);

            const chiefOverview = yield* callApi(`leaders/${chiefLeader.id}/overview`, "GET");
            expect(chiefOverview.status).toBe(200);
            expect((chiefOverview.json.instructionUpdate as { status: string; templateId: string }).status).toBe(
              "up_to_date",
            );
            expect((chiefOverview.json.instructionUpdate as { templateId: string }).templateId).toBe(
              "chief",
            );

            const designerOverview = yield* callApi(`leaders/${designerLeader.id}/overview`, "GET");
            expect(designerOverview.status).toBe(200);
            expect((designerOverview.json.instructionUpdate as { status: string; templateId: string }).status).toBe(
              "up_to_date",
            );
            expect((designerOverview.json.instructionUpdate as { templateId: string }).templateId).toBe(
              "designer",
            );

            const appliedNoop = yield* callApi(`leaders/${designerLeader.id}/instructions/apply`, "POST", {
              mode: "append",
              lang: "zh",
            });
            expect(appliedNoop.status).toBe(200);
            expect((appliedNoop.json.leader as { role: string }).role).toBe(designerTpl.prompt);
            expect((appliedNoop.json.instructionUpdate as { status: string }).status).toBe("up_to_date");
          } finally {
            yield* Effect.promise(() => dispose());
          }
        }).pipe(Effect.provide(makeTempSqliteLayer(join(dir, "state.db")))),
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("preserves migrated legacy ROLE.md on first primary creation across sidebar and desktop paths, distinguishes explicit user edits, and fails closed on read errors", async () => {
    const legacyCustomRole = "老用户迁入的自定义总主管职责，绝不可被首次创建默认文案覆盖。";

    const runCase = async (
      mode: "sidebar-empty" | "desktop-default" | "desktop-explicit-custom" | "read-failure",
    ) => {
      const dir = await mkdtemp(join(tmpdir(), `xtwork-legacy-role-${mode}-`));
      try {
        const companionDir = join(dir, "companion");
        await mkdir(companionDir, { recursive: true });
        await writeFile(join(companionDir, "ROLE.md"), legacyCustomRole, "utf8");
        const verifyMemory = new XtworkImMemory(companionDir);
        const memory =
          mode === "read-failure"
            ? ({
                read: async () => {
                  throw new Error("EACCES: simulated role read error");
                },
                write: async (...args: Parameters<XtworkImMemory["write"]>) =>
                  verifyMemory.write(...args),
              } as unknown as XtworkImMemory)
            : new XtworkImMemory(companionDir);

        await Effect.runPromise(
          Effect.gen(function* () {
            const leaders = yield* makeLeaderStore();
            const leaderInstructions = yield* makeLeaderInstructionService({ leaders, memory });
            const fakeOrchestrator = {
              getThreadShell: () => Effect.succeed(null),
              dispatch: () => Effect.void,
            };
            const fakeProjects = {
              ensureScratchProject: Effect.succeed({
                projectId: ProjectId.make("proj-scratch-legacy"),
                workspaceRoot: join(dir, "scratch"),
              }),
            };
            const imServiceLayer = Layer.succeed(XtworkIm, {
              approvals: new ImApprovals(),
              leaders,
              memory,
              leaderInstructions,
              orchestrator: fakeOrchestrator as never,
              projects: fakeProjects as never,
              markReplySucceeded: () => {},
              hasReplySucceeded: () => false,
              eventsSince: () => [],
            });
            const authLayer = Layer.succeed(EnvironmentAuth, {
              authenticateHttpRequest: () =>
                Effect.succeed({
                  subject: "desktop-bootstrap",
                  scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
                } as never),
            } as never);
            const appLayer = Layer.mergeAll(
              xtworkImRoute.pipe(Layer.provide(imServiceLayer), Layer.provide(authLayer)),
              HttpPlatform.layer,
              Etag.layerWeak,
            ).pipe(Layer.provideMerge(authLayer), Layer.provide(NodeServices.layer));
            const { handler, dispose } = HttpRouter.toWebHandler(appLayer);
            try {
              const callApi = (path: string, method = "GET", body?: unknown) =>
                Effect.tryPromise(() =>
                  handler(
                    new Request(`http://localhost/api/xtwork/im/${path}`, {
                      method,
                      headers: {
                        Authorization: "Bearer desktop-token",
                        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
                      },
                      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
                    }),
                  ).then(async (res) => ({
                    status: res.status,
                    json: (await res.json()) as Record<string, unknown>,
                  })),
                );

              if (mode === "sidebar-empty") {
                const res = yield* callApi("leaders", "POST", { name: "小瞳" });
                expect(res.status).toBe(200);
                const created = res.json.leader as { id: string; role: string };
                expect(created.role).toBe(legacyCustomRole);
                expect(yield* Effect.promise(() => verifyMemory.read("role", undefined, created.id))).toBe(
                  legacyCustomRole,
                );
                const overview = yield* callApi(`leaders/${created.id}/overview`, "GET");
                expect(overview.status).toBe(200);
                expect((overview.json.leader as { role: string }).role).toBe(legacyCustomRole);
                expect((overview.json.instructionUpdate as { status: string }).status).toBe("up_to_date");
              } else if (mode === "desktop-default") {
                const res = yield* callApi("leaders/primary", "POST", {
                  clientRequestId: "req-legacy-default",
                  name: "小瞳",
                  role: DEFAULT_CHIEF_NAVIGATOR_ROLE,
                });
                expect(res.status).toBe(200);
                const created = res.json.leader as { id: string; role: string };
                expect(created.role).toBe(legacyCustomRole);
                expect(yield* Effect.promise(() => verifyMemory.read("role", undefined, created.id))).toBe(
                  legacyCustomRole,
                );
              } else if (mode === "desktop-explicit-custom") {
                const userEdited = "用户主动手写的新总主管职责";
                const res = yield* callApi("leaders/primary", "POST", {
                  clientRequestId: "req-legacy-custom",
                  name: "小瞳",
                  role: userEdited,
                });
                expect(res.status).toBe(200);
                const created = res.json.leader as { id: string; role: string };
                expect(created.role).toBe(userEdited);
                expect(yield* Effect.promise(() => verifyMemory.read("role", undefined, created.id))).toBe(
                  userEdited,
                );
              } else {
                const res = yield* callApi("leaders/primary", "POST", {
                  clientRequestId: "req-legacy-read-fail",
                  name: "小瞳",
                });
                expect(res.status).toBe(503);
                expect(res.json.code).toBe("ROLE_FILE_READ_FAILED");
                expect(yield* leaders.listLeaders()).toHaveLength(0);
                expect(
                  yield* Effect.promise(() => verifyMemory.read("role", undefined, DEFAULT_LEADER_ID)),
                ).toBe(legacyCustomRole);
              }
            } finally {
              yield* Effect.promise(() => dispose());
            }
          }).pipe(Effect.provide(makeTempSqliteLayer(join(dir, "state.db")))),
        );
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    };

    await runCase("sidebar-empty");
    await runCase("desktop-default");
    await runCase("desktop-explicit-custom");
    await runCase("read-failure");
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
