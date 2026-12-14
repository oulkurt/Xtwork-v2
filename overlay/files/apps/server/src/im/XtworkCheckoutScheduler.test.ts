// @effect-diagnostics nodeBuiltinImport:off globalTimers:off globalDate:off globalDateInEffect:off globalJsonInEffect:off effectTryWithoutCatch:off globalErrorInEffectCatch:off globalErrorInEffectFailure:off effectFnOpportunity:off deterministicKeys:off matchBooleanToIsSuccess:off
import {
  CommandId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";
import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import {
  DEFAULT_EXECUTION_TIMEOUT_MS,
  isXtworkCheckoutLeaseGateEnabled,
  makeCheckoutScheduler,
  resolveCheckoutKeyForPath,
  type RunStopInspection,
} from "./XtworkCheckoutScheduler.ts";
import { makeLeaderStore } from "./XtworkLeaderStore.ts";
import { makeLeaderTaskQueue } from "./XtworkLeaderTaskQueue.ts";

const tempDirs: string[] = [];

const sqliteMemoryLayer = NodeSqliteClient.layer({ filename: ":memory:" }).pipe(
  Layer.provide(NodeServices.layer),
);

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function createWorkTaskSql(
  sql: SqlClient.SqlClient,
  input: {
    readonly id: string;
    readonly leaderId: string;
    readonly threadId: string;
    readonly originThreadId: string;
    readonly projectId: string | null;
    readonly workspaceMode?: "read" | "write";
    readonly title?: string;
  },
) {
  const now = Date.now();
  return sql`
    INSERT INTO xtwork_leader_tasks (
      id, leader_id, title, description, project_id, status, tags_json,
      thread_id, origin_leader_id, origin_thread_id, origin_run_id,
      origin_request_message_id, dispatch_group_id, dispatch_hash,
      workspace_mode, created_at, updated_at
    )
    VALUES (
      ${input.id},
      ${input.leaderId},
      ${input.title ?? input.id},
      'work task',
      ${input.projectId},
      'queued',
      '[]',
      ${input.threadId},
      ${input.leaderId},
      ${input.originThreadId},
      'origin-run-1',
      'origin-msg-1',
      'group-1',
      'hash-1',
      ${input.workspaceMode ?? "write"},
      ${now},
      ${now}
    )
  `;
}

describe("XtworkCheckoutScheduler (Slice 3)", () => {
  it("resolves canonical checkout keys across symlinks, subdirectories, linked git worktrees, and scratch dirs", () => {
    const base = makeTempDir("xtwork-checkout-key-");
    const repoRoot = join(base, "repo-a");
    const repoSubdir = join(repoRoot, "apps", "server");
    mkdirSync(join(repoRoot, ".git"), { recursive: true });
    mkdirSync(repoSubdir, { recursive: true });

    const symlinkAlias = join(base, "repo-a-link");
    symlinkSync(repoRoot, symlinkAlias);

    const linkedWorktree = join(base, "repo-a-wt2");
    const linkedSubdir = join(linkedWorktree, "packages", "web");
    mkdirSync(linkedSubdir, { recursive: true });
    writeFileSync(join(linkedWorktree, ".git"), "gitdir: ../repo-a/.git/worktrees/wt2\n");

    const plainDir = join(base, "plain-project");
    mkdirSync(plainDir, { recursive: true });

    const scratchA = join(repoRoot, "scratch-a");
    const scratchB = join(repoRoot, "scratch-b");
    mkdirSync(scratchA, { recursive: true });
    mkdirSync(scratchB, { recursive: true });

    const rootKey = resolveCheckoutKeyForPath(repoRoot);
    expect(resolveCheckoutKeyForPath(repoSubdir)).toBe(rootKey);
    expect(resolveCheckoutKeyForPath(join(symlinkAlias, "apps", "server"))).toBe(rootKey);

    const wtKey = resolveCheckoutKeyForPath(linkedWorktree);
    expect(wtKey).not.toBe(rootKey);
    expect(resolveCheckoutKeyForPath(linkedSubdir)).toBe(wtKey);

    const plainKey = resolveCheckoutKeyForPath(plainDir);
    expect(plainKey).not.toBe(rootKey);
    expect(plainKey).not.toBe(wtKey);

    const scratchKeyA = resolveCheckoutKeyForPath(scratchA, { isScratch: true });
    const scratchKeyB = resolveCheckoutKeyForPath(scratchB, { isScratch: true });
    expect(scratchKeyA).not.toBe(rootKey);
    expect(scratchKeyB).not.toBe(rootKey);
    expect(scratchKeyA).not.toBe(scratchKeyB);
  });

  it("enforces global 3-slot cap, same-checkout write serialization, read+write parallelism, same-leader parallelism, and skips blocked checkouts", async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const leaders = yield* makeLeaderStore();
          const chief = yield* leaders.ensureDefaultLeader();
          const taskQueue = yield* makeLeaderTaskQueue({ leaders });

          const notifyCalls: number[] = [];
          const runStates = new Map<string, RunStopInspection>();
          const checkoutByThread = new Map<string, string>([
            ["thr-a1", "/checkout/a"],
            ["thr-a2", "/checkout/a"],
            ["thr-a-read", "/checkout/a"],
            ["thr-b1", "/checkout/b"],
            ["thr-s1", "/scratch/s1"],
            ["thr-s2", "/scratch/s2"],
          ]);

          for (const [id, threadId, projectId, workspaceMode] of [
            ["task-a1", "thr-a1", "proj-a", "write"],
            ["task-a2", "thr-a2", "proj-a", "write"],
            ["task-a-read", "thr-a-read", "proj-a", "read"],
            ["task-b1", "thr-b1", "proj-b", "write"],
            ["task-s1", "thr-s1", null, "write"],
            ["task-s2", "thr-s2", null, "write"],
          ] as const) {
            yield* createWorkTaskSql(sql, {
              id,
              leaderId: chief.id,
              threadId,
              originThreadId: "thr-chief",
              projectId,
              workspaceMode,
            });
          }

          const scheduler = yield* makeCheckoutScheduler({
            leaders,
            taskQueue,
            effectOutbox: {
              notifyAvailable: (count = 1) =>
                Effect.sync(() => {
                  notifyCalls.push(count);
                }),
            },
            resolveCheckoutKey: (threadId) => Effect.succeed(checkoutByThread.get(threadId)),
            inspectRunState: (threadId, runId) =>
              Effect.succeed(
                runStates.get(`${threadId}:${runId}`) ?? {
                  runTerminal: false,
                  hasRunningProviderTurn: true,
                },
              ),
          });

          const lA1 = yield* scheduler.enqueueRunLease({ threadId: "thr-a1", runId: "run-a1" });
          const lA2 = yield* scheduler.enqueueRunLease({ threadId: "thr-a2", runId: "run-a2" });
          const lARead = yield* scheduler.enqueueRunLease({ threadId: "thr-a-read", runId: "run-a-read" });
          const lB1 = yield* scheduler.enqueueRunLease({ threadId: "thr-b1", runId: "run-b1" });
          const lS1 = yield* scheduler.enqueueRunLease({ threadId: "thr-s1", runId: "run-s1" });

          expect(lA1?.state).toBe("held");
          expect(lA1?.slot).toBe(1);

          expect(lA2?.state).toBe("waiting");
          expect(lA2?.slot).toBeNull();
          expect((yield* taskQueue.getTask("task-a2"))?.waitingReason).toBe("checkout_busy");

          expect(lARead?.state).toBe("held");
          expect(lARead?.slot).toBe(2);

          expect(lB1?.state).toBe("held");
          expect(lB1?.slot).toBe(3);

          expect(lS1?.state).toBe("waiting");
          expect(lS1?.slot).toBeNull();
          expect((yield* taskQueue.getTask("task-s1"))?.waitingReason).toBe("capacity");
          expect(notifyCalls.reduce((a, b) => a + b, 0)).toBe(3);

          runStates.set("thr-a1:run-a1", { runTerminal: true, hasRunningProviderTurn: false });
          const releasedA1 = yield* scheduler.onRunSettled({ threadId: "thr-a1", runId: "run-a1" });
          expect(releasedA1).toBe(true);

          const afterA1 = yield* scheduler.getLease("thr-a2", "run-a2");
          expect(afterA1?.state).toBe("held");
          expect(afterA1?.slot).toBe(1);
          expect((yield* taskQueue.getTask("task-a2"))?.waitingReason).toBeNull();

          runStates.set("thr-a-read:run-a-read", { runTerminal: true, hasRunningProviderTurn: false });
          yield* scheduler.onRunSettled({ threadId: "thr-a-read", runId: "run-a-read" });
          const afterRead = yield* scheduler.getLease("thr-s1", "run-s1");
          expect(afterRead?.state).toBe("held");
          expect(afterRead?.slot).toBe(2);

          runStates.set("thr-b1:run-b1", { runTerminal: true, hasRunningProviderTurn: false });
          yield* scheduler.onRunSettled({ threadId: "thr-b1", runId: "run-b1" });
          const lS2 = yield* scheduler.enqueueRunLease({ threadId: "thr-s2", runId: "run-s2" });
          expect(lS2?.state).toBe("held");
          expect(lS2?.slot).toBe(3);

          yield* leaders.updateLeader(chief.id, { status: "paused" });
          yield* createWorkTaskSql(sql, {
            id: "task-paused",
            leaderId: chief.id,
            threadId: "thr-paused",
            originThreadId: "thr-chief",
            projectId: null,
            workspaceMode: "write",
          });
          checkoutByThread.set("thr-paused", "/scratch/paused");
          runStates.set("thr-a2:run-a2", { runTerminal: true, hasRunningProviderTurn: false });
          yield* scheduler.onRunSettled({ threadId: "thr-a2", runId: "run-a2" });

          const pausedLease = yield* scheduler.enqueueRunLease({
            threadId: "thr-paused",
            runId: "run-paused",
          });
          expect(pausedLease?.state).toBe("waiting");
          expect((yield* taskQueue.getTask("task-paused"))?.waitingReason).toBe("navigator_paused");

          yield* leaders.updateLeader(chief.id, { status: "active" });
          const resumedCount = yield* scheduler.schedule();
          expect(resumedCount).toBe(1);
          expect((yield* scheduler.getLease("thr-paused", "run-paused"))?.state).toBe("held");
          expect((yield* taskQueue.getTask("task-paused"))?.waitingReason).toBeNull();
        }).pipe(Effect.provide(sqliteMemoryLayer)),
      ),
    );
  });

  it("enforces bidirectional user-thread checkout protection without letting user threads consume the 3 background slots", async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const leaders = yield* makeLeaderStore();
          const chief = yield* leaders.ensureDefaultLeader();
          const taskQueue = yield* makeLeaderTaskQueue({ leaders });

          const runStates = new Map<string, RunStopInspection>();
          const checkoutByThread = new Map<string, string>([
            ["user-1", "/checkout/shared"],
            ["user-2", "/checkout/shared"],
            ["user-3", "/checkout/shared"],
            ["user-other", "/checkout/other"],
            ["work-shared", "/checkout/shared"],
            ["work-p1", "/checkout/p1"],
            ["work-p2", "/checkout/p2"],
            ["work-p3", "/checkout/p3"],
          ]);

          for (const [id, threadId, projectId] of [
            ["task-shared", "work-shared", "proj-shared"],
            ["task-p1", "work-p1", "proj-1"],
            ["task-p2", "work-p2", "proj-2"],
            ["task-p3", "work-p3", "proj-3"],
          ] as const) {
            yield* createWorkTaskSql(sql, {
              id,
              leaderId: chief.id,
              threadId,
              originThreadId: "thr-chief",
              projectId,
              workspaceMode: "write",
            });
          }

          const scheduler = yield* makeCheckoutScheduler({
            leaders,
            taskQueue,
            resolveCheckoutKey: (threadId) => Effect.succeed(checkoutByThread.get(threadId)),
            inspectRunState: (threadId, runId) =>
              Effect.succeed(
                runStates.get(`${threadId}:${runId}`) ?? {
                  runTerminal: false,
                  hasRunningProviderTurn: true,
                },
              ),
          });

          const u1 = yield* scheduler.enqueueRunLease({ threadId: "user-1", runId: "u-run-1" });
          const u2 = yield* scheduler.enqueueRunLease({ threadId: "user-2", runId: "u-run-2" });
          expect(u1?.state).toBe("held");
          expect(u1?.slot).toBeNull();
          expect(u2?.state).toBe("held");
          expect(u2?.slot).toBeNull();

          const wShared = yield* scheduler.enqueueRunLease({
            threadId: "work-shared",
            runId: "w-run-shared",
          });
          expect(wShared?.state).toBe("waiting");
          expect((yield* taskQueue.getTask("task-shared"))?.waitingReason).toBe("checkout_busy");

          const w1 = yield* scheduler.enqueueRunLease({ threadId: "work-p1", runId: "w-run-1" });
          const w2 = yield* scheduler.enqueueRunLease({ threadId: "work-p2", runId: "w-run-2" });
          const w3 = yield* scheduler.enqueueRunLease({ threadId: "work-p3", runId: "w-run-3" });
          expect([w1?.slot, w2?.slot, w3?.slot]).toEqual([1, 2, 3]);

          const uOther = yield* scheduler.enqueueRunLease({
            threadId: "user-other",
            runId: "u-run-other",
          });
          expect(uOther?.state).toBe("held");
          expect(uOther?.slot).toBeNull();

          runStates.set("work-p1:w-run-1", { runTerminal: true, hasRunningProviderTurn: false });
          yield* scheduler.onRunSettled({ threadId: "work-p1", runId: "w-run-1" });

          runStates.set("user-1:u-run-1", { runTerminal: true, hasRunningProviderTurn: false });
          yield* scheduler.onRunSettled({ threadId: "user-1", runId: "u-run-1" });
          expect((yield* scheduler.getLease("work-shared", "w-run-shared"))?.state).toBe("waiting");

          runStates.set("user-2:u-run-2", { runTerminal: true, hasRunningProviderTurn: false });
          yield* scheduler.onRunSettled({ threadId: "user-2", runId: "u-run-2" });
          const wSharedHeld = yield* scheduler.getLease("work-shared", "w-run-shared");
          expect(wSharedHeld?.state).toBe("held");
          expect(wSharedHeld?.slot).toBe(1);

          const u3 = yield* scheduler.enqueueRunLease({ threadId: "user-3", runId: "u-run-3" });
          expect(u3?.state).toBe("waiting");

          runStates.set("work-shared:w-run-shared", {
            runTerminal: true,
            hasRunningProviderTurn: false,
          });
          yield* scheduler.onRunSettled({ threadId: "work-shared", runId: "w-run-shared" });

          const u3After = yield* scheduler.getLease("user-3", "u-run-3");
          expect(u3After?.state).toBe("held");
          expect(u3After?.slot).toBeNull();
        }).pipe(Effect.provide(sqliteMemoryLayer)),
      ),
    );
  });

  it("gates EffectOutbox provider-turn.start and provider-turn.restart on held leases while allowing interrupt effects immediately", async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`
            CREATE TABLE orchestration_v2_effect_outbox (
              effect_id TEXT PRIMARY KEY,
              command_id TEXT NOT NULL,
              thread_id TEXT NOT NULL,
              effect_type TEXT NOT NULL,
              payload_json TEXT NOT NULL,
              status TEXT NOT NULL,
              attempt_count INTEGER NOT NULL DEFAULT 0,
              available_at TEXT NOT NULL,
              lease_owner TEXT,
              lease_expires_at TEXT,
              created_at TEXT NOT NULL,
              updated_at TEXT NOT NULL,
              completed_at TEXT,
              last_error TEXT
            )
          `;
          yield* sql`
            CREATE TABLE orchestration_v2_projection_runs (
              run_id TEXT PRIMARY KEY,
              thread_id TEXT NOT NULL,
              ordinal INTEGER NOT NULL,
              provider TEXT NOT NULL,
              provider_thread_id TEXT,
              status TEXT NOT NULL,
              requested_at TEXT NOT NULL,
              completed_at TEXT,
              payload_json TEXT NOT NULL
            )
          `;

          const outbox = yield* EffectOutbox.EffectOutboxV2;
          const leaders = yield* makeLeaderStore();
          const chief = yield* leaders.ensureDefaultLeader();
          const taskQueue = yield* makeLeaderTaskQueue({ leaders });

          yield* createWorkTaskSql(sql, {
            id: "task-outbox",
            leaderId: chief.id,
            threadId: "thr-work-outbox",
            originThreadId: "thr-chief",
            projectId: "proj-outbox",
            workspaceMode: "write",
          });

          const nowIso = new Date().toISOString();
          yield* sql`
            INSERT INTO orchestration_v2_projection_runs (
              run_id, thread_id, ordinal, provider, provider_thread_id, status, requested_at, completed_at, payload_json
            )
            VALUES (
              'run-user-active', 'thr-user-active', 1, 'pi', 'pt-1', 'running', ${nowIso}, NULL, '{}'
            )
          `;

          const runStates = new Map<string, RunStopInspection>([
            ["thr-user-active:run-user-active", { runTerminal: false, hasRunningProviderTurn: true }],
            ["thr-work-outbox:run-work-1", { runTerminal: false, hasRunningProviderTurn: true }],
          ]);

          const scheduler = yield* makeCheckoutScheduler({
            leaders,
            taskQueue,
            effectOutbox: outbox,
            resolveCheckoutKey: () => Effect.succeed("/checkout/outbox-shared"),
            inspectRunState: (threadId, runId) =>
              Effect.succeed(
                runStates.get(`${threadId}:${runId}`) ?? {
                  runTerminal: false,
                  hasRunningProviderTurn: true,
                },
              ),
          });
          yield* Effect.addFinalizer(() => scheduler.shutdown());

          yield* outbox.enqueue([
            {
              id: "eff-start-work",
              commandId: CommandId.make("cmd-start-work"),
              threadId: ThreadId.make("thr-work-outbox"),
              request: {
                type: "provider-turn.start",
                runId: RunId.make("run-work-1"),
              },
            },
          ]);

          expect(isXtworkCheckoutLeaseGateEnabled()).toBe(false);
          yield* scheduler.recoverOnStartup({ startBackgroundLoops: false });
          expect(isXtworkCheckoutLeaseGateEnabled()).toBe(true);

          const userRecovered = yield* scheduler.getLease("thr-user-active", "run-user-active");
          const workWaiting = yield* scheduler.getLease("thr-work-outbox", "run-work-1");
          expect(userRecovered?.state).toBe("held");
          expect(workWaiting?.state).toBe("waiting");

          const blockedClaim = yield* outbox.claimNext({ workerId: "worker-1" });
          expect(Option.isNone(blockedClaim)).toBe(true);
          const blockedNextAt = yield* outbox.nextClaimableAt();
          expect(Option.isNone(blockedNextAt)).toBe(true);

          yield* outbox.enqueue([
            {
              id: "eff-interrupt-other",
              commandId: CommandId.make("cmd-interrupt"),
              threadId: ThreadId.make("thr-interrupt-other"),
              request: {
                type: "provider-turn.interrupt",
                providerSessionId: ProviderSessionId.make("ps-1"),
                providerThreadId: ProviderThreadId.make("pt-1"),
                providerTurnId: ProviderTurnId.make("turn-1"),
              },
            },
          ]);
          const interruptClaim = yield* outbox.claimNext({ workerId: "worker-1" });
          expect(Option.isSome(interruptClaim)).toBe(true);
          if (Option.isSome(interruptClaim)) {
            expect(interruptClaim.value.id).toBe("eff-interrupt-other");
            yield* outbox.succeed({ effectId: interruptClaim.value.id, workerId: "worker-1" });
          }

          runStates.set("thr-user-active:run-user-active", {
            runTerminal: true,
            hasRunningProviderTurn: false,
          });
          yield* scheduler.onRunSettled({
            threadId: "thr-user-active",
            runId: "run-user-active",
          });
          expect((yield* scheduler.getLease("thr-work-outbox", "run-work-1"))?.state).toBe("held");

          const admittedClaim = yield* outbox.claimNext({ workerId: "worker-1" });
          expect(Option.isSome(admittedClaim)).toBe(true);
          if (Option.isSome(admittedClaim)) {
            expect(admittedClaim.value.id).toBe("eff-start-work");
            yield* outbox.succeed({ effectId: admittedClaim.value.id, workerId: "worker-1" });
          }

          yield* outbox.enqueue([
            {
              id: "eff-restart-work",
              commandId: CommandId.make("cmd-restart-work"),
              threadId: ThreadId.make("thr-work-outbox"),
              request: {
                type: "provider-turn.restart",
                providerSessionId: ProviderSessionId.make("ps-work"),
                providerThreadId: ProviderThreadId.make("pt-work"),
                providerTurnId: ProviderTurnId.make("turn-work"),
                interruptedAttemptId: RunAttemptId.make("att-1"),
                runId: RunId.make("run-work-1"),
              },
            },
          ]);
          const restartClaim = yield* outbox.claimNext({ workerId: "worker-1" });
          expect(Option.isSome(restartClaim)).toBe(true);
          if (Option.isSome(restartClaim)) {
            expect(restartClaim.value.id).toBe("eff-restart-work");
          }
        }).pipe(
          Effect.provide(EffectOutbox.layer),
          Effect.provide(sqliteMemoryLayer),
        ),
      ),
    );
  });

  it("keeps stopping leases held until provider turn stops, counts timeout from admitted_at only, escalates to targeted forceStopThread, and distinguishes timeout vs user stop", async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const leaders = yield* makeLeaderStore();
          const chief = yield* leaders.ensureDefaultLeader();
          const taskQueue = yield* makeLeaderTaskQueue({ leaders });

          let currentTime = 1_000_000;
          const interrupts: Array<{ readonly threadId: string; readonly runId: string }> = [];
          const forceStops: Array<{ readonly threadId: string; readonly runId: string | undefined }> = [];
          const runStates = new Map<string, RunStopInspection>([
            ["user-blocker:u-run", { runTerminal: false, hasRunningProviderTurn: true }],
            ["work-timeout:r-timeout", { runTerminal: false, hasRunningProviderTurn: true }],
            ["work-next:r-next", { runTerminal: false, hasRunningProviderTurn: true }],
            ["work-userstop:r-userstop", { runTerminal: false, hasRunningProviderTurn: true }],
          ]);

          for (const [id, threadId, projectId] of [
            ["task-timeout", "work-timeout", "proj-shared"],
            ["task-next", "work-next", "proj-shared"],
            ["task-userstop", "work-userstop", "proj-other"],
          ] as const) {
            yield* createWorkTaskSql(sql, {
              id,
              leaderId: chief.id,
              threadId,
              originThreadId: "thr-chief",
              projectId,
              workspaceMode: "write",
            });
          }

          const scheduler = yield* makeCheckoutScheduler({
            leaders,
            taskQueue,
            executionTimeoutMs: DEFAULT_EXECUTION_TIMEOUT_MS,
            forceStopGraceMs: 5_000,
            now: () => currentTime,
            resolveCheckoutKey: (threadId) =>
              Effect.succeed(threadId === "work-userstop" ? "/checkout/other" : "/checkout/shared"),
            inspectRunState: (threadId, runId) =>
              Effect.succeed(
                runStates.get(`${threadId}:${runId}`) ?? {
                  runTerminal: true,
                  hasRunningProviderTurn: false,
                },
              ),
            orchestrator: {
              dispatch: (command) => {
                if (command.type === "run.interrupt") {
                  interrupts.push({ threadId: command.threadId, runId: command.runId });
                }
                return Effect.succeed({
                  receipt: {
                    commandId: command.commandId,
                    status: "accepted",
                    resultSequence: 1,
                    acceptedAt: new Date().toISOString(),
                    error: null,
                  },
                } as never);
              },
              getThreadRecords: () => Effect.die("unused"),
              streamDomainEvents: undefined as never,
            },
            threadManagement: {
              forceStopThread: (input) => {
                forceStops.push({ threadId: input.threadId, runId: input.runId });
                return Effect.succeed({ stopped: true } as never);
              },
            },
          });

          yield* scheduler.enqueueRunLease({ threadId: "user-blocker", runId: "u-run" });
          const wTimeoutWaiting = yield* scheduler.enqueueRunLease({
            threadId: "work-timeout",
            runId: "r-timeout",
          });
          expect(wTimeoutWaiting?.state).toBe("waiting");

          currentTime += 20 * 60 * 1000;
          yield* scheduler.sweep();
          expect((yield* scheduler.getLease("work-timeout", "r-timeout"))?.state).toBe("waiting");
          expect(interrupts).toHaveLength(0);

          runStates.set("user-blocker:u-run", { runTerminal: true, hasRunningProviderTurn: false });
          yield* scheduler.onRunSettled({ threadId: "user-blocker", runId: "u-run" });
          const admittedAt = currentTime;
          const wTimeoutHeld = yield* scheduler.getLease("work-timeout", "r-timeout");
          expect(wTimeoutHeld?.state).toBe("held");
          expect(wTimeoutHeld?.admittedAt).toBe(admittedAt);

          yield* scheduler.enqueueRunLease({ threadId: "work-next", runId: "r-next" });
          expect((yield* scheduler.getLease("work-next", "r-next"))?.state).toBe("waiting");

          currentTime = admittedAt + DEFAULT_EXECUTION_TIMEOUT_MS - 60_000;
          yield* scheduler.sweep();
          expect((yield* scheduler.getLease("work-timeout", "r-timeout"))?.state).toBe("held");
          expect(interrupts).toHaveLength(0);

          currentTime = admittedAt + DEFAULT_EXECUTION_TIMEOUT_MS;
          yield* scheduler.sweep();
          const stoppingLease = yield* scheduler.getLease("work-timeout", "r-timeout");
          expect(stoppingLease?.state).toBe("stopping");
          expect(stoppingLease?.stopReason).toBe("timeout");
          expect(stoppingLease?.slot).toBe(1);
          expect((yield* taskQueue.getTask("task-timeout"))?.waitingReason).toBe("stopping");
          expect(interrupts).toEqual([{ threadId: "work-timeout", runId: "r-timeout" }]);
          expect((yield* scheduler.getLease("work-next", "r-next"))?.state).toBe("waiting");

          runStates.set("work-timeout:r-timeout", {
            runTerminal: true,
            hasRunningProviderTurn: true,
          });
          yield* scheduler.confirmAndSettleStop("work-timeout", "r-timeout");
          expect((yield* scheduler.getLease("work-timeout", "r-timeout"))?.state).toBe("stopping");
          expect((yield* scheduler.getLease("work-next", "r-next"))?.state).toBe("waiting");

          currentTime += 6_000;
          yield* scheduler.sweep();
          expect(forceStops).toEqual([{ threadId: "work-timeout", runId: "r-timeout" }]);
          expect((yield* scheduler.getLease("work-timeout", "r-timeout"))?.state).toBe("stopping");

          runStates.set("work-timeout:r-timeout", {
            runTerminal: true,
            hasRunningProviderTurn: false,
          });
          const settledTimeout = yield* scheduler.confirmAndSettleStop("work-timeout", "r-timeout");
          expect(settledTimeout.released).toBe(true);
          expect(yield* scheduler.getLease("work-timeout", "r-timeout")).toBeUndefined();
          const timedOutTask = yield* taskQueue.getTask("task-timeout");
          expect(timedOutTask?.status).toBe("blocked");
          expect(timedOutTask?.outcomeKind).toBe("failed");
          expect(timedOutTask?.waitingReason).toBeNull();

          const nextAdmitted = yield* scheduler.getLease("work-next", "r-next");
          expect(nextAdmitted?.state).toBe("held");
          expect(nextAdmitted?.slot).toBe(1);

          const userStopHeld = yield* scheduler.enqueueRunLease({
            threadId: "work-userstop",
            runId: "r-userstop",
          });
          expect(userStopHeld?.state).toBe("held");
          const stopRes = yield* scheduler.stopTask("task-userstop", "user");
          expect(stopRes.found).toBe(true);
          expect(stopRes.state).toBe("stopping");
          expect(stopRes.released).toBe(false);
          expect((yield* taskQueue.getTask("task-userstop"))?.waitingReason).toBe("stopping");

          runStates.set("work-userstop:r-userstop", {
            runTerminal: true,
            hasRunningProviderTurn: false,
          });
          const confirmedUserStop = yield* scheduler.onRunSettled({
            threadId: "work-userstop",
            runId: "r-userstop",
          });
          expect(confirmedUserStop).toBe(true);
          const stoppedTask = yield* taskQueue.getTask("task-userstop");
          expect(stoppedTask?.status).toBe("cancelled");
          expect(stoppedTask?.outcomeKind).toBe("stopped");
          expect(stoppedTask?.waitingReason).toBeNull();
        }).pipe(Effect.provide(sqliteMemoryLayer)),
      ),
    );
  });
});
