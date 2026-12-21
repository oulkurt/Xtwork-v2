import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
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
  ThreadId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Etag from "effect/http/Etag";
import * as Fiber from "effect/Fiber";
import * as HttpPlatform from "effect/http/HttpPlatform";
import * as HttpRouter from "effect/http/HttpRouter";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { EnvironmentAuth } from "../auth/EnvironmentAuth.ts";
import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import { OrchestratorV2 } from "../orchestration-v2/Orchestrator.ts";
import { ProjectionStoreThreadNotFoundError, ProjectionStoreV2 } from "../orchestration-v2/ProjectionStore.ts";
import { ManagedProjectFolders } from "../project/ManagedProjectFolders.ts";
import { ProjectService } from "../project/ProjectService.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import {
  DEFAULT_EXECUTION_TIMEOUT_MS,
  UNRESOLVED_CHECKOUT_KEY_PREFIX,
  isXtworkCheckoutLeaseGateEnabled,
  makeCheckoutScheduler,
  resolveCheckoutKeyForPath,
  type RunStopInspection,
} from "./XtworkCheckoutScheduler.ts";
import { ImApprovals, imError } from "./XtworkImSecurity.ts";
import {
  XtworkIm,
  layer as xtworkImLayer,
  recoverRegisteredCoordinator,
  route as xtworkImRoute,
  setRegisteredCoordinatorRecovery,
} from "./XtworkImService.ts";
import { makeLeaderStore } from "./XtworkLeaderStore.ts";
import { makeLeaderTaskProjection } from "./XtworkLeaderTaskProjection.ts";
import { makeLeaderTaskQueue } from "./XtworkLeaderTaskQueue.ts";
import { makeLeaderWorkThreads } from "./XtworkLeaderWorkThreads.ts";

const nodeFs = process.getBuiltinModule("node:fs") as {
  readonly mkdtempSync: (prefix: string) => string;
  readonly mkdirSync: (path: string, opts?: { readonly recursive?: boolean }) => void;
  readonly rmSync: (path: string, opts?: { readonly recursive?: boolean; readonly force?: boolean }) => void;
  readonly symlinkSync: (target: string, path: string) => void;
  readonly writeFileSync: (path: string, data: string) => void;
};
const nodePath = process.getBuiltinModule("node:path") as {
  readonly join: (...paths: string[]) => string;
};

const tempDirs: string[] = [];

const sqliteMemoryLayer = NodeSqliteClient.layer({ filename: ":memory:" }).pipe(
  Layer.provide(NodeServices.layer),
);

function makeTempDir(prefix: string): string {
  const dir = nodeFs.mkdtempSync(nodePath.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) nodeFs.rmSync(dir, { recursive: true, force: true });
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
    readonly now?: number;
  },
) {
  const now = input.now ?? 1_700_000_000_000;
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
    const repoRoot = nodePath.join(base, "repo-a");
    const repoSubdir = nodePath.join(repoRoot, "apps", "server");
    nodeFs.mkdirSync(nodePath.join(repoRoot, ".git"), { recursive: true });
    nodeFs.mkdirSync(repoSubdir, { recursive: true });

    const symlinkAlias = nodePath.join(base, "repo-a-link");
    nodeFs.symlinkSync(repoRoot, symlinkAlias);

    const linkedWorktree = nodePath.join(base, "repo-a-wt2");
    const linkedSubdir = nodePath.join(linkedWorktree, "packages", "web");
    nodeFs.mkdirSync(linkedSubdir, { recursive: true });
    nodeFs.writeFileSync(nodePath.join(linkedWorktree, ".git"), "gitdir: ../repo-a/.git/worktrees/wt2\n");

    const plainDir = nodePath.join(base, "plain-project");
    nodeFs.mkdirSync(plainDir, { recursive: true });

    const scratchA = nodePath.join(repoRoot, "scratch-a");
    const scratchB = nodePath.join(repoRoot, "scratch-b");
    nodeFs.mkdirSync(scratchA, { recursive: true });
    nodeFs.mkdirSync(scratchB, { recursive: true });

    const rootKey = resolveCheckoutKeyForPath(repoRoot);
    expect(resolveCheckoutKeyForPath(repoSubdir)).toBe(rootKey);
    expect(resolveCheckoutKeyForPath(nodePath.join(symlinkAlias, "apps", "server"))).toBe(rootKey);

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

          const nowIso = DateTime.formatIso(yield* DateTime.now);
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
          Effect.provide(EffectOutbox.layer.pipe(Layer.provideMerge(sqliteMemoryLayer))),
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
                    acceptedAt: DateTime.formatIso(DateTime.nowUnsafe()),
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

  it("defers recoverRegisteredCoordinator until routesReady completes, enables lease gate before effect worker starts, and aborts worker start on recovery failure", async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const routesReady = yield* Deferred.make<void>();
          const beforeEffectWorker = Deferred.await(routesReady).pipe(
            Effect.andThen(() => recoverRegisteredCoordinator()),
          );

          let recoveryCalls = 0;
          let effectWorkerStarted = false;
          const gateBefore = isXtworkCheckoutLeaseGateEnabled();
          expect(gateBefore).toBe(false);

          const leaders = yield* makeLeaderStore();
          const taskQueue = yield* makeLeaderTaskQueue({ leaders });
          const scheduler = yield* makeCheckoutScheduler({
            leaders,
            taskQueue,
            resolveCheckoutKey: () => Effect.succeed("/checkout/startup"),
          });
          yield* Effect.addFinalizer(() => scheduler.shutdown());

          setRegisteredCoordinatorRecovery(() =>
            Effect.gen(function* () {
              recoveryCalls += 1;
              yield* scheduler.recoverOnStartup({ startBackgroundLoops: false });
            }),
          );
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => setRegisteredCoordinatorRecovery(undefined)),
          );
          yield* Deferred.succeed(routesReady, undefined);

          yield* beforeEffectWorker.pipe(
            Effect.andThen(
              Effect.sync(() => {
                expect(isXtworkCheckoutLeaseGateEnabled()).toBe(true);
                effectWorkerStarted = true;
              }),
            ),
          );
          expect(recoveryCalls).toBe(1);
          expect(effectWorkerStarted).toBe(true);

          const failingRoutesReady = yield* Deferred.make<void>();
          const failingBeforeWorker = Deferred.await(failingRoutesReady).pipe(
            Effect.andThen(() => recoverRegisteredCoordinator()),
          );
          let workerStartedAfterFailure = false;
          setRegisteredCoordinatorRecovery(() =>
            Effect.fail(imError("Simulated coordinator recovery DB failure")),
          );
          yield* Deferred.succeed(failingRoutesReady, undefined);

          const failedStart = yield* failingBeforeWorker
            .pipe(
              Effect.andThen(
                Effect.sync(() => {
                  workerStartedAfterFailure = true;
                }),
              ),
              Effect.result,
            );
          expect(failedStart._tag).toBe("Failure");
          expect(workerStartedAfterFailure).toBe(false);
        }).pipe(Effect.provide(sqliteMemoryLayer)),
      ),
    );
  });

  it("serializes same-checkout writes in production XtworkIm.layer wiring and keeps tasks waiting on directory resolution failure instead of falling back to threadId", async () => {
    const repoDir = makeTempDir("xtwork-prod-wiring-");
    nodeFs.mkdirSync(nodePath.join(repoDir, ".git"), { recursive: true });
    const subA = nodePath.join(repoDir, "pkg-a");
    nodeFs.mkdirSync(subA, { recursive: true });

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          let directoryLookupEnabled = true;
          const threads = new Map<
            string,
            { readonly id: ThreadId; readonly projectId: ProjectId; readonly worktreePath: string | null }
          >([
            [
              "thr-prod-w1",
              {
                id: ThreadId.make("thr-prod-w1"),
                projectId: ProjectId.make("proj-shared"),
                worktreePath: subA,
              },
            ],
            [
              "thr-prod-w2",
              {
                id: ThreadId.make("thr-prod-w2"),
                projectId: ProjectId.make("proj-shared"),
                worktreePath: null,
              },
            ],
            [
              "thr-prod-user",
              {
                id: ThreadId.make("thr-prod-user"),
                projectId: ProjectId.make("proj-shared"),
                worktreePath: null,
              },
            ],
            [
              "thr-unresolved",
              {
                id: ThreadId.make("thr-unresolved"),
                projectId: ProjectId.make("proj-shared"),
                worktreePath: null,
              },
            ],
          ]);

          const fakeProjectionLayer = Layer.succeed(ProjectionStoreV2, {
            findThread: (threadId: ThreadId) =>
              Effect.succeed(
                directoryLookupEnabled && threadId !== "thr-prod-w2"
                  ? (threads.get(threadId) ?? null)
                  : null,
              ),
          } as never);

          const fakeOrchestratorLayer = Layer.succeed(OrchestratorV2, {
            getThreadShell: (threadId: ThreadId) =>
              Effect.succeed(directoryLookupEnabled ? (threads.get(threadId) ?? null) : null),
            getThreadRecords: () => Effect.succeed({ runs: [], attempts: [], providerTurns: [], messages: [] }),
            dispatch: () => Effect.succeed({ storedEvents: [] }),
            streamDomainEvents: undefined as never,
          } as never);

          const fakeProjectServiceLayer = Layer.succeed(ProjectService, {
            getById: (projectId: ProjectId) =>
              Effect.succeed(
                directoryLookupEnabled && projectId === "proj-shared"
                  ? Option.some({ id: projectId, workspaceRoot: repoDir, title: "Shared Repo" })
                  : Option.none(),
              ),
          } as never);

          const imService = yield* XtworkIm.pipe(
            Effect.provide(
              xtworkImLayer.pipe(
                Layer.provide(
                  Layer.mergeAll(
                    fakeProjectionLayer,
                    fakeOrchestratorLayer,
                    fakeProjectServiceLayer,
                    EffectOutbox.layer,
                    NodeServices.layer,
                    Layer.succeed(ManagedProjectFolders, {
                      isScratchProject: () => Effect.succeed(false),
                    } as never),
                    Layer.succeed(ServerSettingsService, {} as never),
                  ).pipe(Layer.provideMerge(Layer.succeed(SqlClient.SqlClient, sql))),
                ),
              ),
            ),
          );

          expect(imService.checkoutScheduler).toBeDefined();
          expect(imService.leaders).toBeDefined();
          expect(imService.taskQueue).toBeDefined();
          const scheduler = imService.checkoutScheduler!;
          const leaders = imService.leaders!;
          const taskQueue = imService.taskQueue!;

          const chief = yield* leaders.ensureDefaultLeader();
          const now = yield* Clock.currentTimeMillis;
          for (const [id, threadId] of [
            ["task-prod-w1", "thr-prod-w1"],
            ["task-prod-w2", "thr-prod-w2"],
            ["task-unresolved", "thr-unresolved"],
          ] as const) {
            yield* createWorkTaskSql(sql, {
              id,
              leaderId: chief.id,
              threadId,
              originThreadId: "thr-chief",
              projectId: "proj-shared",
              workspaceMode: "write",
              now,
            });
          }

          const l1 = yield* scheduler.enqueueRunLease({ threadId: "thr-prod-w1", runId: "run-w1" });
          const l2 = yield* scheduler.enqueueRunLease({ threadId: "thr-prod-w2", runId: "run-w2" });
          const lUser = yield* scheduler.enqueueRunLease({ threadId: "thr-prod-user", runId: "run-u1" });

          expect(l1?.state).toBe("held");
          expect(l1?.slot).toBe(1);
          expect(l2?.state).toBe("waiting");
          expect(l2?.checkoutKey).toBe(l1?.checkoutKey);
          expect((yield* taskQueue.getTask("task-prod-w2"))?.waitingReason).toBe("checkout_busy");
          expect(lUser?.state).toBe("waiting");
          expect(lUser?.checkoutKey).toBe(l1?.checkoutKey);

          directoryLookupEnabled = false;
          const unresolvedLease = yield* scheduler.enqueueRunLease({
            threadId: "thr-unresolved",
            runId: "run-unres",
          });
          expect(unresolvedLease?.state).toBe("waiting");
          expect(unresolvedLease?.checkoutKey.startsWith(UNRESOLVED_CHECKOUT_KEY_PREFIX)).toBe(true);
          expect(unresolvedLease?.checkoutKey.startsWith("thread:")).toBe(false);
          expect((yield* taskQueue.getTask("task-unresolved"))?.waitingReason).toBe("preparing");

          directoryLookupEnabled = true;
          yield* scheduler.schedule();
          const retriedLease = yield* scheduler.getLease("thr-unresolved", "run-unres");
          expect(retriedLease?.checkoutKey).toBe(l1?.checkoutKey);
          expect(retriedLease?.state).toBe("waiting");
          expect((yield* taskQueue.getTask("task-unresolved"))?.waitingReason).toBe("checkout_busy");
        }).pipe(Effect.provide(sqliteMemoryLayer)),
      ),
    );
  });

  it("never releases a stopping write lease when status query or interrupt fails or run is missing", async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const leaders = yield* makeLeaderStore();
          const chief = yield* leaders.ensureDefaultLeader();
          const taskQueue = yield* makeLeaderTaskQueue({ leaders });

          let queryMode: "fail" | "missing" | "pending_turn" | "confirmed_terminal" = "fail";
          const now = yield* Clock.currentTimeMillis;
          yield* createWorkTaskSql(sql, {
            id: "task-stop-1",
            leaderId: chief.id,
            threadId: "thr-stop-1",
            originThreadId: "thr-chief",
            projectId: "proj-stop",
            workspaceMode: "write",
            now,
          });
          yield* createWorkTaskSql(sql, {
            id: "task-stop-2",
            leaderId: chief.id,
            threadId: "thr-stop-2",
            originThreadId: "thr-chief",
            projectId: "proj-stop",
            workspaceMode: "write",
            now,
          });

          const scheduler = yield* makeCheckoutScheduler({
            leaders,
            taskQueue,
            resolveCheckoutKey: () => Effect.succeed("/checkout/fail-closed-stop"),
            orchestrator: {
              dispatch: () => Effect.fail(imError("Interrupt dispatch transport failed")) as never,
              getThreadRecords: () => {
                if (queryMode === "fail") {
                  return Effect.fail(imError("Projection query failed")) as never;
                }
                if (queryMode === "missing") {
                  return Effect.succeed({ runs: [], attempts: [], providerTurns: [] }) as never;
                }
                if (queryMode === "pending_turn") {
                  return Effect.succeed({
                    runs: [{ id: "run-stop-1", status: "interrupted", activeAttemptId: "att-1" }],
                    attempts: [{ id: "att-1", runId: "run-stop-1" }],
                    providerTurns: [{ id: "pt-1", runAttemptId: "att-1", status: "pending" }],
                  }) as never;
                }
                return Effect.succeed({
                  runs: [{ id: "run-stop-1", status: "interrupted", activeAttemptId: "att-1" }],
                  attempts: [{ id: "att-1", runId: "run-stop-1" }],
                  providerTurns: [{ id: "pt-1", runAttemptId: "att-1", status: "interrupted" }],
                }) as never;
              },
              streamDomainEvents: undefined as never,
            },
          });

          const l1 = yield* scheduler.enqueueRunLease({ threadId: "thr-stop-1", runId: "run-stop-1" });
          const l2 = yield* scheduler.enqueueRunLease({ threadId: "thr-stop-2", runId: "run-stop-2" });
          expect(l1?.state).toBe("held");
          expect(l2?.state).toBe("waiting");

          const stopOnFail = yield* scheduler.requestStop({
            threadId: "thr-stop-1",
            runId: "run-stop-1",
            reason: "user",
          });
          expect(stopOnFail.released).toBe(false);
          expect(stopOnFail.state).toBe("stopping");
          expect((yield* scheduler.getLease("thr-stop-2", "run-stop-2"))?.state).toBe("waiting");

          queryMode = "missing";
          const confirmOnMissing = yield* scheduler.confirmAndSettleStop("thr-stop-1", "run-stop-1");
          expect(confirmOnMissing.released).toBe(false);
          expect((yield* scheduler.getLease("thr-stop-1", "run-stop-1"))?.state).toBe("stopping");
          expect((yield* scheduler.getLease("thr-stop-2", "run-stop-2"))?.state).toBe("waiting");

          queryMode = "pending_turn";
          const confirmOnPending = yield* scheduler.confirmAndSettleStop("thr-stop-1", "run-stop-1");
          expect(confirmOnPending.released).toBe(false);
          expect((yield* scheduler.getLease("thr-stop-1", "run-stop-1"))?.state).toBe("stopping");

          queryMode = "confirmed_terminal";
          const confirmTerminal = yield* scheduler.confirmAndSettleStop("thr-stop-1", "run-stop-1");
          expect(confirmTerminal.released).toBe(true);
          expect(yield* scheduler.getLease("thr-stop-1", "run-stop-1")).toBeUndefined();
          expect((yield* scheduler.getLease("thr-stop-2", "run-stop-2"))?.state).toBe("held");
        }).pipe(Effect.provide(sqliteMemoryLayer)),
      ),
    );
  });

  it("refuses archiving a specialist Navigator while it has waiting/paused work tasks and permits archive after stopping them", async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const leaders = yield* makeLeaderStore();
          yield* leaders.ensureDefaultLeader();
          const specialist = yield* leaders.createLeader({ name: "专项架构师", role: "架构评审" });
          const taskQueue = yield* makeLeaderTaskQueue({ leaders });

          const runStates = new Map<string, RunStopInspection>([
            ["thr-spec-wait:run-spec-1", { runTerminal: true, hasRunningProviderTurn: false }],
          ]);
          const scheduler = yield* makeCheckoutScheduler({
            leaders,
            taskQueue,
            resolveCheckoutKey: () => Effect.succeed("/checkout/spec"),
            inspectRunState: (threadId, runId) =>
              Effect.succeed(
                runStates.get(`${threadId}:${runId}`) ?? {
                  runTerminal: false,
                  hasRunningProviderTurn: true,
                },
              ),
          });

          yield* leaders.updateLeader(specialist.id, { status: "paused" });
          yield* createWorkTaskSql(sql, {
            id: "task-spec-wait",
            leaderId: specialist.id,
            threadId: "thr-spec-wait",
            originThreadId: "thr-chief",
            projectId: "proj-spec",
            workspaceMode: "write",
            now: yield* Clock.currentTimeMillis,
          });
          const waitingLease = yield* scheduler.enqueueRunLease({
            threadId: "thr-spec-wait",
            runId: "run-spec-1",
          });
          expect(waitingLease?.state).toBe("waiting");
          expect((yield* taskQueue.getTask("task-spec-wait"))?.waitingReason).toBe("navigator_paused");

          const directArchive = yield* leaders.archiveLeader(specialist.id).pipe(Effect.result);
          expect(directArchive._tag).toBe("Failure");
          if (directArchive._tag === "Failure") {
            expect(imError(directArchive.failure).code).toBe("LEADER_HAS_ACTIVE_WORK_TASKS");
          }

          const fakeHost = {
            available: true,
            request: async (method: string) => {
              if (method === "paused.list") return { items: [], heldCount: 0 };
              if (method === "connections.list") return { connections: [] };
              return { ok: true };
            },
          };
          const imServiceLayer = Layer.succeed(XtworkIm, {
            host: fakeHost as never,
            approvals: new ImApprovals(),
            leaders,
            taskQueue,
            checkoutScheduler: scheduler,
            markReplySucceeded: () => {},
            hasReplySucceeded: () => false,
            eventsSince: () => [],
          });
          const authLayer = Layer.succeed(EnvironmentAuth, {
            authenticateHttpRequest: () =>
              Effect.succeed({
                sessionId: "s-arch",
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
            const blockedArchive = yield* Effect.promise(async () => {
              const res = await handler(
                new Request(`http://localhost/api/xtwork/im/leaders/${specialist.id}/archive`, {
                  method: "POST",
                  headers: {
                    authorization: "Bearer desktop-token",
                    "content-type": "application/json",
                  },
                  body: JSON.stringify({}),
                }),
              );
              return { status: res.status, json: (await res.json()) as Record<string, unknown> };
            });
            expect(blockedArchive.status).toBe(409);
            expect(blockedArchive.json.code).toBe("LEADER_HAS_ACTIVE_WORK_TASKS");

            const stopped = yield* scheduler.stopTask("task-spec-wait", "user");
            expect(stopped.released).toBe(true);
            expect((yield* taskQueue.getTask("task-spec-wait"))?.status).toBe("cancelled");

            const allowedArchive = yield* Effect.promise(async () => {
              const res = await handler(
                new Request(`http://localhost/api/xtwork/im/leaders/${specialist.id}/archive`, {
                  method: "POST",
                  headers: {
                    authorization: "Bearer desktop-token",
                    "content-type": "application/json",
                  },
                  body: JSON.stringify({}),
                }),
              );
              return { status: res.status, json: (await res.json()) as Record<string, unknown> };
            });
            expect(allowedArchive.status).toBe(200);
            expect((allowedArchive.json.leader as { status: string }).status).toBe("archived");
          } finally {
            yield* Effect.promise(() => dispose());
          }
        }).pipe(Effect.provide(sqliteMemoryLayer)),
      ),
    );
  });

  it("blocks required coordinator recovery when unregistered or when LeaderStore init fails, and refuses admitting unresolved realpath or pre-run cancelled tasks", async () => {
    const tmpRoot = nodeFs.mkdtempSync(nodePath.join(tmpdir(), "xtwork-r2-sched-"));
    try {
      const missingTarget = nodePath.join(tmpRoot, "missing-checkout");
      expect(resolveCheckoutKeyForPath(missingTarget)).toBeNull();

      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            setRegisteredCoordinatorRecovery(undefined);
            const missingRecovery = yield* recoverRegisteredCoordinator({ required: true }).pipe(
              Effect.result,
            );
            expect(missingRecovery._tag).toBe("Failure");
            if (missingRecovery._tag === "Failure") {
              expect(missingRecovery.failure.code).toBe("COORDINATOR_RECOVERY_UNREGISTERED");
            }

            const failingSql = Object.assign(
              () => Effect.fail(imError("simulated leader store sql init failure")),
              {
                withTransaction: () => Effect.fail(imError("simulated leader store sql init failure")),
              },
            );
            const brokenImLayer = xtworkImLayer.pipe(
              Layer.provide(
                Layer.mergeAll(
                  Layer.succeed(SqlClient.SqlClient, failingSql as never),
                  NodeServices.layer,
                  Layer.succeed(ManagedProjectFolders, {
                    isScratchProject: () => Effect.succeed(false),
                  } as never),
                  Layer.succeed(OrchestratorV2, {
                    getThreadShell: () => Effect.succeed(null),
                    getThreadRecords: () => Effect.succeed({ runs: [], attempts: [], providerTurns: [], messages: [] }),
                    dispatch: () => Effect.succeed({ storedEvents: [] }),
                  } as never),
                  Layer.succeed(ServerSettingsService, {
                    getSettings: Effect.succeed({}),
                  } as never),
                ),
              ),
            );
            yield* Effect.scoped(
              Effect.gen(function* () {
                yield* XtworkIm;
                const brokenRecovery = yield* recoverRegisteredCoordinator({ required: true }).pipe(
                  Effect.result,
                );
                expect(brokenRecovery._tag).toBe("Failure");
              }).pipe(Effect.provide(brokenImLayer)),
            );

            const sql = yield* SqlClient.SqlClient;
            const leaders = yield* makeLeaderStore();
            yield* leaders.ensureDefaultLeader();
            const taskQueue = yield* makeLeaderTaskQueue({ leaders });

            const projectRoot = nodePath.join(tmpRoot, "delayed-repo");
            const aliasLink = nodePath.join(tmpRoot, "delayed-alias");
            nodeFs.symlinkSync(projectRoot, aliasLink);
            const threadPaths = new Map<string, string>([
              ["thr-unresolved-a", projectRoot],
              ["thr-unresolved-b", aliasLink],
              ["thr-cancel-race", projectRoot],
            ]);
            const interruptedRuns: string[] = [];
            const scheduler = yield* makeCheckoutScheduler({
              leaders,
              taskQueue,
              orchestrator: {
                dispatch: (cmd: { readonly type: string; readonly runId?: string }) =>
                  Effect.sync(() => {
                    if (cmd.type === "run.interrupt" && cmd.runId) {
                      interruptedRuns.push(cmd.runId);
                    }
                    return {};
                  }),
                getThreadShell: (threadId: ThreadId) =>
                  Effect.succeed({
                    id: threadId,
                    projectId: "proj-delayed",
                    worktreePath: threadPaths.get(String(threadId)) ?? null,
                  }),
              } as never,
              inspectRunState: () =>
                Effect.succeed({ runTerminal: false, hasRunningProviderTurn: true }),
            });

            const now = yield* Clock.currentTimeMillis;
            yield* createWorkTaskSql(sql, {
              id: "task-unres-a",
              leaderId: "leader-default",
              threadId: "thr-unresolved-a",
              originThreadId: "thr-chief",
              projectId: "proj-delayed",
              workspaceMode: "write",
              now,
            });
            yield* createWorkTaskSql(sql, {
              id: "task-unres-b",
              leaderId: "leader-default",
              threadId: "thr-unresolved-b",
              originThreadId: "thr-chief",
              projectId: "proj-delayed",
              workspaceMode: "write",
              now: now + 1,
            });

            const leaseA = yield* scheduler.enqueueRunLease({
              threadId: "thr-unresolved-a",
              runId: "run-unres-a",
            });
            const leaseB = yield* scheduler.enqueueRunLease({
              threadId: "thr-unresolved-b",
              runId: "run-unres-b",
            });
            expect(leaseA?.state).toBe("waiting");
            expect(leaseB?.state).toBe("waiting");
            expect((yield* taskQueue.getTask("task-unres-a"))?.waitingReason).toBe("preparing");
            expect((yield* taskQueue.getTask("task-unres-b"))?.waitingReason).toBe("preparing");

            nodeFs.mkdirSync(projectRoot, { recursive: true });
            const admitted = yield* scheduler.schedule();
            expect(admitted).toBe(1);
            const afterA = yield* scheduler.getLease("thr-unresolved-a", "run-unres-a");
            const afterB = yield* scheduler.getLease("thr-unresolved-b", "run-unres-b");
            expect(afterA?.state).toBe("held");
            expect(afterB?.state).toBe("waiting");
            expect(afterA?.checkoutKey).toBe(afterB?.checkoutKey);
            expect((yield* taskQueue.getTask("task-unres-b"))?.waitingReason).toBe("checkout_busy");

            yield* createWorkTaskSql(sql, {
              id: "task-cancel-race",
              leaderId: "leader-default",
              threadId: "thr-cancel-race",
              originThreadId: "thr-chief",
              projectId: "proj-delayed",
              workspaceMode: "read",
              now: now + 2,
            });
            const stopBeforeRun = yield* scheduler.stopTask("task-cancel-race", "user");
            expect(stopBeforeRun.released).toBe(true);
            expect((yield* taskQueue.getTask("task-cancel-race"))?.status).toBe("cancelled");

            const lateLease = yield* scheduler.enqueueRunLease({
              threadId: "thr-cancel-race",
              runId: "run-late-start",
            });
            expect(lateLease?.state).toBe("waiting");
            expect(lateLease?.stopReason).toBe("user");
            const admittedLate = yield* scheduler.schedule();
            expect(admittedLate).toBe(0);
            expect((yield* scheduler.getLease("thr-cancel-race", "run-late-start"))?.state).toBe("waiting");
            const lateTask = yield* taskQueue.getTask("task-cancel-race");
            expect(lateTask?.status).toBe("cancelled");
            expect(lateTask?.outcomeKind).toBe("stopped");
            expect(interruptedRuns).toContain("run-late-start");
          }).pipe(Effect.provide(sqliteMemoryLayer)),
        ),
      );
    } finally {
      nodeFs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("releases stopLock before rescheduling so settling a stopping lease while another waiting task is cancelled never deadlocks", async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const leaders = yield* makeLeaderStore();
          yield* leaders.ensureDefaultLeader();
          const taskQueue = yield* makeLeaderTaskQueue({ leaders });

          const runStates = new Map<string, RunStopInspection>([
            ["thr-dl-a:run-dl-a", { runTerminal: true, hasRunningProviderTurn: false }],
            ["thr-dl-b:run-dl-b", { runTerminal: true, hasRunningProviderTurn: false }],
            ["thr-dl-c:run-dl-c", { runTerminal: false, hasRunningProviderTurn: true }],
          ]);
          const interrupted: string[] = [];
          const scheduler = yield* makeCheckoutScheduler({
            leaders,
            taskQueue,
            resolveCheckoutKey: () => Effect.succeed("/checkout/deadlock-free"),
            orchestrator: {
              dispatch: (cmd: { readonly type: string; readonly runId?: string }) =>
                Effect.sync(() => {
                  if (cmd.type === "run.interrupt" && cmd.runId) {
                    interrupted.push(cmd.runId);
                  }
                  return {};
                }),
            } as never,
            inspectRunState: (threadId, runId) =>
              Effect.succeed(
                runStates.get(`${threadId}:${runId}`) ?? {
                  runTerminal: false,
                  hasRunningProviderTurn: true,
                },
              ),
          });

          const now = yield* Clock.currentTimeMillis;
          for (const [idx, [id, threadId]] of (
            [
              ["task-dl-a", "thr-dl-a"],
              ["task-dl-b", "thr-dl-b"],
              ["task-dl-c", "thr-dl-c"],
            ] as const
          ).entries()) {
            yield* createWorkTaskSql(sql, {
              id,
              leaderId: "leader-default",
              threadId,
              originThreadId: "thr-chief",
              projectId: "proj-dl",
              workspaceMode: "write",
              now: now + idx,
            });
          }

          const leaseA = yield* scheduler.enqueueRunLease({ threadId: "thr-dl-a", runId: "run-dl-a" });
          const leaseB = yield* scheduler.enqueueRunLease({ threadId: "thr-dl-b", runId: "run-dl-b" });
          const leaseC = yield* scheduler.enqueueRunLease({ threadId: "thr-dl-c", runId: "run-dl-c" });
          expect(leaseA?.state).toBe("held");
          expect(leaseB?.state).toBe("waiting");
          expect(leaseC?.state).toBe("waiting");

          yield* sql`
            UPDATE xtwork_leader_tasks
            SET status = 'cancelled', outcome_kind = 'stopped', waiting_reason = NULL
            WHERE id = 'task-dl-b'
          `;
          yield* sql`
            UPDATE xtwork_leader_run_leases
            SET state = 'stopping', stop_reason = 'user'
            WHERE thread_id = 'thr-dl-a' AND run_id = 'run-dl-a'
          `;

          const settled = yield* scheduler.confirmAndSettleStop("thr-dl-a", "run-dl-a");
          expect(settled.released).toBe(true);
          expect(yield* scheduler.getLease("thr-dl-a", "run-dl-a")).toBeUndefined();
          expect(yield* scheduler.getLease("thr-dl-b", "run-dl-b")).toBeUndefined();
          expect((yield* scheduler.getLease("thr-dl-c", "run-dl-c"))?.state).toBe("held");
          expect(interrupted).toContain("run-dl-b");
        }).pipe(Effect.provide(sqliteMemoryLayer)),
      ),
    );
  });

  it("blocks premature scheduling during recoverRegisteredCoordinator until active user-thread held leases are restored", async () => {
    const sharedCheckout = makeTempDir("xtwork-p0-startup-fence-");
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const outbox = yield* EffectOutbox.EffectOutboxV2;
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
          yield* sql`
            CREATE TABLE orchestration_v2_projection_run_attempts (
              attempt_id TEXT PRIMARY KEY,
              thread_id TEXT NOT NULL,
              run_id TEXT NOT NULL,
              status TEXT NOT NULL
            )
          `;
          yield* sql`
            CREATE TABLE orchestration_v2_projection_provider_turns (
              provider_turn_id TEXT PRIMARY KEY,
              run_attempt_id TEXT,
              status TEXT NOT NULL
            )
          `;

          const nowUtc = yield* DateTime.now;
          const nowIso = DateTime.formatIso(nowUtc);
          const makeThreadProjection = (
            threadId: string,
            runId: string,
            runStatus: "completed" | "starting" | "running",
          ): OrchestrationV2ThreadProjection => ({
            thread: {
              id: ThreadId.make(threadId),
              projectId: ProjectId.make("proj-shared"),
              title: threadId,
              providerInstanceId: ProviderInstanceId.make("pi"),
              modelSelection: {
                instanceId: ProviderInstanceId.make("pi"),
                model: "xtwork/standard",
              },
              runtimeMode: "approval-required",
              interactionMode: "default",
              worktreePath: sharedCheckout,
              branch: null,
              activeProviderThreadId: null,
              lineage: {
                rootThreadId: ThreadId.make(threadId),
                parentThreadId: null,
                relationshipToParent: "root",
              },
              forkedFrom: null,
              createdAt: nowUtc,
              updatedAt: nowUtc,
              archivedAt: null,
              settledOverride: null,
              settledAt: null,
              lastVisitedAt: null,
              deletedAt: null,
            } as unknown as OrchestrationV2ThreadProjection["thread"],
            runs: [
              {
                id: RunId.make(runId),
                threadId: ThreadId.make(threadId),
                ordinal: 1,
                providerInstanceId: ProviderInstanceId.make("pi"),
                modelSelection: {
                  instanceId: ProviderInstanceId.make("pi"),
                  model: "xtwork/standard",
                },
                providerThreadId: ProviderThreadId.make(`pt-${runId}`),
                userMessageId: MessageId.make(`msg-${runId}`),
                rootNodeId: NodeId.make(`node-${runId}`),
                activeAttemptId: RunAttemptId.make(`att-${runId}`),
                status: runStatus,
                requestedAt: nowUtc,
                startedAt: nowUtc,
                completedAt: runStatus === "completed" ? nowUtc : null,
                checkpointId: null,
                contextHandoffId: null,
              },
            ],
            attempts: [],
            nodes: [],
            subagents: [],
            providerSessions: [],
            providerThreads: [],
            providerTurns: [],
            runtimeRequests: [],
            messages: [],
            plans: [],
            turnItems: [],
            checkpointScopes: [],
            checkpoints: [],
            contextHandoffs: [],
            contextTransfers: [],
            visibleTurnItems: [],
            updatedAt: nowUtc,
          });

          const snapshots = new Map<
            string,
            { readonly snapshotSequence: number; readonly projection: OrchestrationV2ThreadProjection }
          >([
            ["thr-old-work", { snapshotSequence: 5, projection: makeThreadProjection("thr-old-work", "run-old", "completed") }],
            ["thr-next-work", { snapshotSequence: 2, projection: makeThreadProjection("thr-next-work", "run-next", "starting") }],
            ["thr-personal", { snapshotSequence: 3, projection: makeThreadProjection("thr-personal", "run-personal", "running") }],
          ]);

          const fakeOrch = {
            dispatch: () => Effect.succeed({ sequence: 10, storedEvents: [] }),
            getThreadShell: (tid: ThreadId) =>
              Effect.succeed({
                id: tid,
                projectId: ProjectId.make("proj-shared"),
                title: tid,
                worktreePath: sharedCheckout,
                archivedAt: null,
                deletedAt: null,
              }),
            getThreadRecords: (tid: ThreadId) => {
              const snap = snapshots.get(tid);
              return Effect.succeed({
                runs: snap ? snap.projection.runs : [],
                attempts: [],
                providerTurns:
                  tid === "thr-personal"
                    ? [
                        {
                          id: ProviderTurnId.make("turn-personal"),
                          runAttemptId: RunAttemptId.make("att-run-personal"),
                          status: "running",
                        },
                      ]
                    : [],
                messages: [],
                runtimeRequests: [],
              });
            },
            streamDomainEvents: Stream.never,
          };

          const fakeProj = {
            findThread: (tid: ThreadId) =>
              Effect.succeed({
                id: tid,
                projectId: ProjectId.make("proj-shared"),
                worktreePath: sharedCheckout,
              }),
            getThreadSnapshot: (tid: ThreadId) => {
              const snap = snapshots.get(tid);
              if (!snap) {
                return Effect.fail(imError(`missing snapshot ${tid}`));
              }
              return Effect.succeed({ schemaVersion: 1, ...snap });
            },
          };

          const imLayer = xtworkImLayer.pipe(
            Layer.provide(
              Layer.mergeAll(
                Layer.succeed(SqlClient.SqlClient, sql),
                Layer.succeed(EffectOutbox.EffectOutboxV2, outbox),
                Layer.succeed(OrchestratorV2, fakeOrch as never),
                Layer.succeed(ProjectionStoreV2, fakeProj as never),
                Layer.succeed(ManagedProjectFolders, {
                  isScratchProject: () => Effect.succeed(false),
                } as never),
                Layer.succeed(ProjectService, {
                  getById: () =>
                    Effect.succeedSome({
                      id: ProjectId.make("proj-shared"),
                      title: "SharedRepo",
                      workspaceRoot: sharedCheckout,
                    }),
                } as never),
                Layer.succeed(ServerSettingsService, {} as never),
                NodeServices.layer,
              ),
            ),
          );

          yield* Effect.gen(function* () {
            const im = yield* XtworkIm;
            const chief = yield* im.leaders!.createPrimaryLeader({
              clientRequestId: "chief-p0-1",
              name: "小瞳总主管",
            });
            yield* im.leaders!.updateLeader(chief.leader.id, { pinnedThreadId: "thr-chief-p0" });
            const now = yield* Clock.currentTimeMillis;

            yield* createWorkTaskSql(sql, {
              id: "task-old",
              leaderId: chief.leader.id,
              threadId: "thr-old-work",
              originThreadId: "thr-chief-p0",
              projectId: "proj-shared",
              workspaceMode: "write",
              now,
            });
            yield* createWorkTaskSql(sql, {
              id: "task-next",
              leaderId: chief.leader.id,
              threadId: "thr-next-work",
              originThreadId: "thr-chief-p0",
              projectId: "proj-shared",
              workspaceMode: "write",
              now: now + 1,
            });
            yield* sql`
              UPDATE xtwork_leader_tasks SET status = 'in_progress', run_id = 'run-old', origin_message_id = 'msg-anchor' WHERE id = 'task-old'
            `;
            yield* sql`
              UPDATE xtwork_leader_tasks SET status = 'queued', run_id = 'run-next', origin_message_id = 'msg-anchor' WHERE id = 'task-next'
            `;
            im.taskQueue!.registerTaskBindings([
              (yield* im.taskQueue!.getTask("task-old"))!,
              (yield* im.taskQueue!.getTask("task-next"))!,
            ]);

            const resolvedKey = resolveCheckoutKeyForPath(sharedCheckout)!;
            yield* sql`
              INSERT INTO xtwork_leader_run_leases (
                thread_id, run_id, task_id, checkout_key, workspace_mode, state, slot, admitted_at, stop_reason
              )
              VALUES
                ('thr-old-work', 'run-old', 'task-old', ${resolvedKey}, 'write', 'held', 1, ${now - 5000}, NULL),
                ('thr-next-work', 'run-next', 'task-next', ${resolvedKey}, 'write', 'waiting', NULL, NULL, NULL)
            `;

            yield* sql`
              INSERT INTO orchestration_v2_projection_runs (
                run_id, thread_id, ordinal, provider, provider_thread_id, status, requested_at, completed_at, payload_json
              )
              VALUES
                ('run-old', 'thr-old-work', 1, 'pi', 'pt-old', 'completed', ${nowIso}, ${nowIso}, '{}'),
                ('run-next', 'thr-next-work', 1, 'pi', 'pt-next', 'starting', ${nowIso}, NULL, '{}'),
                ('run-personal', 'thr-personal', 1, 'pi', 'pt-personal', 'running', ${nowIso}, NULL, '{}')
            `;

            yield* outbox.enqueue([
              {
                id: "eff-next-start",
                commandId: CommandId.make("cmd-next-start"),
                threadId: ThreadId.make("thr-next-work"),
                request: {
                  type: "provider-turn.start",
                  runId: RunId.make("run-next"),
                },
              },
            ]);

            yield* recoverRegisteredCoordinator({ required: true });
            expect(isXtworkCheckoutLeaseGateEnabled()).toBe(true);

            const leases = yield* im.checkoutScheduler!.listLeases();
            expect(leases.find((l) => l.runId === "run-old")).toBeUndefined();
            const personalLease = leases.find((l) => l.runId === "run-personal");
            const nextLease = leases.find((l) => l.runId === "run-next");
            expect(personalLease?.state).toBe("held");
            expect(nextLease?.state).toBe("waiting");
            expect(leases.filter((l) => l.state === "held").map((l) => l.runId)).toEqual([
              "run-personal",
            ]);

            const nextTask = (yield* im.taskQueue!.getTask("task-next"))!;
            expect(nextTask.waitingReason).toBe("checkout_busy");

            const claimed = yield* outbox.claimNext({ workerId: "worker-p0" });
            expect(Option.isNone(claimed)).toBe(true);
          }).pipe(Effect.provide(imLayer));
        }).pipe(
          Effect.provide(
            EffectOutbox.layer.pipe(Layer.provideMerge(sqliteMemoryLayer)),
          ),
        ),
      ),
    );
  });

  it("allows restarting a previously stopped work task via direct message or continueTask without stale task stop killing the new run", async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const leaders = yield* makeLeaderStore();
          const chief = yield* leaders.createPrimaryLeader({
            clientRequestId: "chief-p0-2",
            name: "小瞳总主管",
          });
          yield* leaders.updateLeader(chief.leader.id, { pinnedThreadId: "thr-chief-p02" });
          const taskQueue = yield* makeLeaderTaskQueue({ leaders });

          const eventQueue = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
          const interruptedRuns: string[] = [];
          const runInspect = new Map<string, RunStopInspection>();
          const snapshots = new Map<
            string,
            { readonly snapshotSequence: number; readonly projection: OrchestrationV2ThreadProjection }
          >();
          let seq = 1;
          const nowUtc = yield* DateTime.now;

          const makeProjSnap = (
            runs: ReadonlyArray<{ readonly id: string; readonly ordinal: number; readonly status: "starting" | "running" | "interrupted" | "completed" }>,
          ): OrchestrationV2ThreadProjection => ({
            thread: {
              id: ThreadId.make("thr-restart-work"),
              projectId: ProjectId.make("proj-r"),
              title: "Restart Work",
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
                rootThreadId: ThreadId.make("thr-restart-work"),
                parentThreadId: null,
                relationshipToParent: "root",
              },
              forkedFrom: null,
              createdAt: nowUtc,
              updatedAt: nowUtc,
              archivedAt: null,
              settledOverride: null,
              settledAt: null,
              lastVisitedAt: null,
              deletedAt: null,
            } as unknown as OrchestrationV2ThreadProjection["thread"],
            runs: runs.map((r) => ({
              id: RunId.make(r.id),
              threadId: ThreadId.make("thr-restart-work"),
              ordinal: r.ordinal,
              providerInstanceId: ProviderInstanceId.make("pi"),
              modelSelection: {
                instanceId: ProviderInstanceId.make("pi"),
                model: "xtwork/standard",
              },
              providerThreadId: ProviderThreadId.make(`pt-${r.id}`),
              userMessageId: MessageId.make(`msg-${r.id}`),
              rootNodeId: NodeId.make(`node-${r.id}`),
              activeAttemptId: RunAttemptId.make(`att-${r.id}`),
              status: r.status,
              requestedAt: nowUtc,
              startedAt: nowUtc,
              completedAt: r.status === "interrupted" || r.status === "completed" ? nowUtc : null,
              checkpointId: null,
              contextHandoffId: null,
            })),
            attempts: [],
            nodes: [],
            subagents: [],
            providerSessions: [],
            providerThreads: [],
            providerTurns: [],
            runtimeRequests: [],
            messages: [],
            plans: [],
            turnItems: [],
            checkpointScopes: [],
            checkpoints: [],
            contextHandoffs: [],
            contextTransfers: [],
            visibleTurnItems: [],
            updatedAt: nowUtc,
          });

          const fakeOrch = {
            getThreadShell: (tid: ThreadId) =>
              Effect.succeed({
                id: tid,
                projectId: ProjectId.make("proj-r"),
                title: "Restart Work",
                worktreePath: null,
                deletedAt: null,
                archivedAt: null,
              }),
            getThreadRecords: () =>
              Effect.succeed({ runs: [], messages: [], attempts: [], providerTurns: [], runtimeRequests: [] }),
            dispatch: (cmd: { readonly type: string; readonly runId?: string; readonly threadId: ThreadId }) =>
              Effect.gen(function* () {
                if (cmd.type === "run.interrupt" && cmd.runId) {
                  interruptedRuns.push(cmd.runId);
                  runInspect.set(`${cmd.threadId}:${cmd.runId}`, {
                    runTerminal: true,
                    hasRunningProviderTurn: false,
                  });
                  return { sequence: ++seq, storedEvents: [] };
                }
                if (cmd.type === "message.dispatch") {
                  const newRunId = RunId.make("r3-continue");
                  runInspect.set(`${cmd.threadId}:${newRunId}`, {
                    runTerminal: false,
                    hasRunningProviderTurn: true,
                  });
                  snapshots.set("thr-restart-work", {
                    snapshotSequence: ++seq,
                    projection: makeProjSnap([
                      { id: "r1", ordinal: 1, status: "interrupted" },
                      { id: "r2-direct", ordinal: 2, status: "interrupted" },
                      { id: "r3-continue", ordinal: 3, status: "starting" },
                    ]),
                  });
                  const ev = {
                    type: "run.created",
                    threadId: ThreadId.make("thr-restart-work"),
                    runId: newRunId,
                    payload: { id: newRunId, status: "starting" },
                  } as unknown as OrchestrationV2DomainEvent;
                  yield* Queue.offer(eventQueue, ev);
                  return {
                    sequence: seq,
                    storedEvents: [{ sequence: seq, event: ev }],
                  };
                }
                return { sequence: ++seq, storedEvents: [] };
              }),
            streamDomainEvents: Stream.fromQueue(eventQueue),
          };

          const taskProjection = yield* makeLeaderTaskProjection({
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

          const scheduler = yield* makeCheckoutScheduler({
            leaders,
            taskQueue,
            orchestrator: fakeOrch as never,
            resolveCheckoutKey: () => Effect.succeed("/checkout/p0-2"),
            inspectRunState: (threadId, runId) =>
              Effect.succeed(
                runInspect.get(`${threadId}:${runId}`) ?? {
                  runTerminal: false,
                  hasRunningProviderTurn: true,
                },
              ),
            onStopSettledInTxn: ({ task, runId, reportKind, projectTitle, now }) =>
              taskProjection
                .insertReportInTxn({
                  task,
                  runId,
                  reportKind,
                  ...(projectTitle !== undefined ? { projectTitle } : {}),
                  now,
                })
                .pipe(Effect.asVoid),
            onTasksChanged: (ids, opts) => taskProjection.notifyTasksChanged(ids, opts),
          });
          yield* Effect.addFinalizer(() =>
            Effect.gen(function* () {
              yield* scheduler.shutdown();
              yield* taskProjection.shutdown();
            }),
          );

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
            onWorkThreadDispatched: ({ threadId, runId }) =>
              runId
                ? scheduler.enqueueRunLease({ threadId, runId }).pipe(Effect.asVoid, Effect.ignore)
                : Effect.void,
          });

          yield* createWorkTaskSql(sql, {
            id: "task-restart",
            leaderId: chief.leader.id,
            threadId: "thr-restart-work",
            originThreadId: "thr-chief-p02",
            projectId: "proj-r",
            workspaceMode: "write",
          });
          taskQueue.registerTaskBindings([(yield* taskQueue.getTask("task-restart"))!]);

          yield* scheduler.recoverOnStartup({ startBackgroundLoops: true });

          runInspect.set("thr-restart-work:r1", { runTerminal: false, hasRunningProviderTurn: true });
          const r1Lease = yield* scheduler.enqueueRunLease({
            threadId: "thr-restart-work",
            runId: "r1",
          });
          expect(r1Lease?.state).toBe("held");

          const stop1 = yield* scheduler.stopTask("task-restart", "user");
          expect(stop1.released).toBe(true);
          expect(interruptedRuns).toEqual(["r1"]);
          const afterStop1 = (yield* taskQueue.getTask("task-restart"))!;
          expect(afterStop1.status).toBe("cancelled");
          expect(afterStop1.outcomeKind).toBe("stopped");
          expect(afterStop1.lastSyncedRunId).toBe("r1");
          expect((yield* taskProjection.listReportsForTask("task-restart")).map((r) => `${r.runId}:${r.reportKind}`)).toEqual([
            "r1:stopped",
          ]);

          runInspect.set("thr-restart-work:r2-direct", {
            runTerminal: false,
            hasRunningProviderTurn: true,
          });
          snapshots.set("thr-restart-work", {
            snapshotSequence: ++seq,
            projection: makeProjSnap([
              { id: "r1", ordinal: 1, status: "interrupted" },
              { id: "r2-direct", ordinal: 2, status: "running" },
            ]),
          });
          yield* Queue.offer(eventQueue, {
            type: "run.created",
            threadId: ThreadId.make("thr-restart-work"),
            runId: RunId.make("r2-direct"),
            payload: { id: "r2-direct", status: "starting" },
          } as unknown as OrchestrationV2DomainEvent);
          yield* Effect.sleep("40 millis");

          expect(interruptedRuns).toEqual(["r1"]);
          const r2Lease = yield* scheduler.getLease("thr-restart-work", "r2-direct");
          expect(r2Lease?.state).toBe("held");
          expect(r2Lease?.stopReason).toBeNull();
          const taskDuringR2 = (yield* taskQueue.getTask("task-restart"))!;
          expect(taskDuringR2.status).toBe("in_progress");
          expect(taskDuringR2.runId).toBe("r2-direct");
          expect(taskDuringR2.outcomeKind).toBeNull();

          const stop2 = yield* scheduler.stopTask("task-restart", "user");
          expect(stop2.released).toBe(true);
          expect(interruptedRuns).toEqual(["r1", "r2-direct"]);

          const cont = yield* workThreads.continueTask({
            taskId: "task-restart",
            text: "重新执行一次",
            clientRequestId: "restart-after-stop-1",
            caller: { kind: "desktop", originThreadId: "thr-chief-p02" },
          });
          expect(cont.delivery).toBe("started");
          expect(cont.runId).toBe("r3-continue");
          yield* Effect.sleep("40 millis");

          expect(interruptedRuns).toEqual(["r1", "r2-direct"]);
          const r3Lease = yield* scheduler.getLease("thr-restart-work", "r3-continue");
          expect(r3Lease?.state).toBe("held");
          expect(r3Lease?.stopReason).toBeNull();
          const taskDuringR3 = (yield* taskQueue.getTask("task-restart"))!;
          expect(taskDuringR3.status).toBe("in_progress");
          expect(taskDuringR3.runId).toBe("r3-continue");
          expect(
            (yield* taskProjection.listReportsForTask("task-restart")).map(
              (r) => `${r.runId}:${r.reportKind}`,
            ),
          ).toEqual(["r1:stopped", "r2-direct:stopped"]);

          yield* sql`
            INSERT INTO xtwork_leader_run_leases (
              thread_id, run_id, task_id, checkout_key, workspace_mode, state, slot, admitted_at, stop_reason
            )
            VALUES (
              'thr-restart-work', 'r0-stale-old', 'task-restart', '/checkout/p0-2', 'read', 'stopping', 2, 1000, 'user'
            )
          `;
          runInspect.set("thr-restart-work:r0-stale-old", {
            runTerminal: true,
            hasRunningProviderTurn: false,
          });
          const staleSettle = yield* scheduler.confirmAndSettleStop(
            "thr-restart-work",
            "r0-stale-old",
          );
          expect(staleSettle.released).toBe(true);
          const taskAfterStaleSettle = (yield* taskQueue.getTask("task-restart"))!;
          expect(taskAfterStaleSettle.status).toBe("in_progress");
          expect(taskAfterStaleSettle.runId).toBe("r3-continue");
        }).pipe(Effect.provide(sqliteMemoryLayer)),
      ),
    );
  });

  it("fails strict recovery on unresolved active user checkout, upgrades pre-existing unresolved user waiting lease ahead of background writers, and blocks background writers while any user checkout is unresolved", async () => {
    const tmpRoot = nodeFs.mkdtempSync(nodePath.join(tmpdir(), "xtwork-sched-p0-1-r2-"));
    try {
      const sharedCheckout = nodePath.join(tmpRoot, "shared-repo-r2");
      nodeFs.mkdirSync(sharedCheckout, { recursive: true });
      nodeFs.writeFileSync(nodePath.join(sharedCheckout, ".git"), "gitdir: /tmp/fake-r2");

      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            const outbox = yield* EffectOutbox.EffectOutboxV2;
            const now = yield* Clock.currentTimeMillis;
            const nowUtc = yield* DateTime.now;
            const nowIso = DateTime.formatIso(nowUtc);

            yield* sql`
              CREATE TABLE IF NOT EXISTS orchestration_v2_effect_outbox (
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
              CREATE TABLE IF NOT EXISTS orchestration_v2_projection_runs (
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
            yield* sql`
              CREATE TABLE IF NOT EXISTS orchestration_v2_projection_run_attempts (
                attempt_id TEXT PRIMARY KEY,
                thread_id TEXT NOT NULL,
                run_id TEXT NOT NULL,
                status TEXT NOT NULL
              )
            `;
            yield* sql`
              CREATE TABLE IF NOT EXISTS orchestration_v2_projection_provider_turns (
                provider_turn_id TEXT PRIMARY KEY,
                run_attempt_id TEXT,
                status TEXT NOT NULL
              )
            `;

            const makeRunProj = (
              tid: string,
              runId: string,
              status: "starting" | "running" | "completed",
            ): OrchestrationV2ThreadProjection => ({
              thread: {
                id: ThreadId.make(tid),
                projectId: ProjectId.make("proj-shared-r2"),
                title: tid,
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
                  rootThreadId: ThreadId.make(tid),
                  parentThreadId: null,
                  relationshipToParent: "root",
                },
                forkedFrom: null,
                createdAt: nowUtc,
                updatedAt: nowUtc,
                archivedAt: null,
                settledOverride: null,
                settledAt: null,
                lastVisitedAt: null,
                deletedAt: null,
              } as unknown as OrchestrationV2ThreadProjection["thread"],
              runs: [
                {
                  id: RunId.make(runId),
                  threadId: ThreadId.make(tid),
                  ordinal: 1,
                  providerInstanceId: ProviderInstanceId.make("pi"),
                  modelSelection: {
                    instanceId: ProviderInstanceId.make("pi"),
                    model: "xtwork/standard",
                  },
                  providerThreadId: ProviderThreadId.make(`pt-${runId}`),
                  userMessageId: MessageId.make(`msg-${runId}`),
                  rootNodeId: NodeId.make(`node-${runId}`),
                  activeAttemptId: RunAttemptId.make(`att-${runId}`),
                  status,
                  requestedAt: nowUtc,
                  startedAt: nowUtc,
                  completedAt: status === "completed" ? nowUtc : null,
                  checkpointId: null,
                  contextHandoffId: null,
                },
              ],
              attempts: [],
              nodes: [],
              subagents: [],
              providerSessions: [],
              providerThreads: [],
              providerTurns: [],
              runtimeRequests: [],
              messages: [],
              plans: [],
              turnItems: [],
              checkpointScopes: [],
              checkpoints: [],
              contextHandoffs: [],
              contextTransfers: [],
              visibleTurnItems: [],
              updatedAt: nowUtc,
            });

            const snapshots = new Map<string, OrchestrationV2ThreadProjection>([
              ["thr-old-r2", makeRunProj("thr-old-r2", "run-old-r2", "completed")],
              ["thr-next-r2", makeRunProj("thr-next-r2", "run-next-r2", "starting")],
              ["thr-personal-r2", makeRunProj("thr-personal-r2", "run-personal-r2", "running")],
            ]);

            let failProjectLookup = true;

            const fakeOrchestrator = {
              getThreadShell: (tid: ThreadId) => {
                const snap = snapshots.get(tid);
                return Effect.succeed(snap ? snap.thread : null);
              },
              getThreadRecords: (tid: ThreadId) => {
                const snap = snapshots.get(tid);
                return Effect.succeed({
                  runs: snap?.runs ?? [],
                  attempts: [],
                  providerTurns: [],
                });
              },
              dispatch: () => Effect.succeed({ sequence: 1, storedEvents: [] }),
              streamDomainEvents: Stream.never,
            };

            const fakeProjection = {
              findThread: (tid: ThreadId) => {
                const snap = snapshots.get(tid);
                return Effect.succeed(snap ? snap.thread : null);
              },
              getThreadSnapshot: (tid: ThreadId) => {
                const snap = snapshots.get(tid);
                if (!snap) {
                  return Effect.fail(new ProjectionStoreThreadNotFoundError({ threadId: tid }));
                }
                return Effect.succeed({
                  schemaVersion: 1,
                  snapshotSequence: 5,
                  projection: snap,
                });
              },
            };

            const imLayer = xtworkImLayer.pipe(
              Layer.provide(
                Layer.mergeAll(
                  Layer.succeed(SqlClient.SqlClient, sql),
                  Layer.succeed(EffectOutbox.EffectOutboxV2, outbox),
                  Layer.succeed(OrchestratorV2, fakeOrchestrator as never),
                  Layer.succeed(ProjectionStoreV2, fakeProjection as never),
                  Layer.succeed(ManagedProjectFolders, {
                    isScratchProject: () => Effect.succeed(false),
                  } as never),
                  Layer.succeed(ProjectService, {
                    getById: (pid: ProjectId) =>
                      Effect.suspend(() => {
                        if (failProjectLookup) {
                          return Effect.fail(imError("transient project lookup failure"));
                        }
                        return Effect.succeed(
                          pid === "proj-shared-r2"
                            ? Option.some({
                                id: pid,
                                title: "Shared Repo R2",
                                workspaceRoot: sharedCheckout,
                              })
                            : Option.none(),
                        );
                      }),
                  } as never),
                  Layer.succeed(ServerSettingsService, {} as never),
                  NodeServices.layer,
                ),
              ),
            );

            yield* Effect.gen(function* () {
              const im = yield* XtworkIm;
              const chief = yield* im.leaders!.createPrimaryLeader({
                clientRequestId: "chief-p0-1-r2",
                name: "小瞳总主管",
              });
              yield* im.leaders!.updateLeader(chief.leader.id, {
                pinnedThreadId: "thr-chief-p0-1-r2",
              });

              yield* createWorkTaskSql(sql, {
                id: "task-old-r2",
                leaderId: chief.leader.id,
                threadId: "thr-old-r2",
                originThreadId: "thr-chief-p0-1-r2",
                projectId: "proj-shared-r2",
                workspaceMode: "write",
                now: now - 5000,
              });
              yield* sql`
                UPDATE xtwork_leader_tasks
                SET status = 'in_progress', run_id = 'run-old-r2', origin_message_id = 'msg-anchor'
                WHERE id = 'task-old-r2'
              `;
              yield* createWorkTaskSql(sql, {
                id: "task-next-r2",
                leaderId: chief.leader.id,
                threadId: "thr-next-r2",
                originThreadId: "thr-chief-p0-1-r2",
                projectId: "proj-shared-r2",
                workspaceMode: "write",
                now: now - 4000,
              });
              yield* sql`
                UPDATE xtwork_leader_tasks
                SET status = 'queued', run_id = 'run-next-r2', origin_message_id = 'msg-anchor'
                WHERE id = 'task-next-r2'
              `;
              im.taskQueue!.registerTaskBindings([
                (yield* im.taskQueue!.getTask("task-old-r2"))!,
                (yield* im.taskQueue!.getTask("task-next-r2"))!,
              ]);

              const resolvedKey = resolveCheckoutKeyForPath(sharedCheckout)!;
              yield* sql`
                INSERT INTO xtwork_leader_run_leases (
                  ticket, thread_id, run_id, task_id, checkout_key, workspace_mode, state, slot, admitted_at, stop_reason
                )
                VALUES
                  (1, 'thr-old-r2', 'run-old-r2', 'task-old-r2', ${resolvedKey}, 'write', 'held', 1, ${now - 5000}, NULL),
                  (2, 'thr-next-r2', 'run-next-r2', 'task-next-r2', ${resolvedKey}, 'write', 'waiting', NULL, NULL, NULL),
                  (3, 'thr-personal-r2', 'run-personal-r2', NULL, 'unresolved:thr-personal-r2', 'write', 'waiting', NULL, NULL, NULL)
              `;

              yield* sql`
                INSERT INTO orchestration_v2_projection_runs (
                  run_id, thread_id, ordinal, provider, provider_thread_id, status, requested_at, completed_at, payload_json
                )
                VALUES
                  ('run-old-r2', 'thr-old-r2', 1, 'pi', 'pt-old', 'completed', ${nowIso}, ${nowIso}, '{}'),
                  ('run-next-r2', 'thr-next-r2', 1, 'pi', 'pt-next', 'starting', ${nowIso}, NULL, '{}'),
                  ('run-personal-r2', 'thr-personal-r2', 1, 'pi', 'pt-personal', 'running', ${nowIso}, NULL, '{}')
              `;

              yield* outbox.enqueue([
                {
                  id: "eff-next-start-r2",
                  commandId: CommandId.make("cmd-next-start-r2"),
                  threadId: ThreadId.make("thr-next-r2"),
                  request: {
                    type: "provider-turn.start",
                    runId: RunId.make("run-next-r2"),
                  },
                },
              ]);

              const firstRecovery = yield* recoverRegisteredCoordinator({ required: true }).pipe(
                Effect.result,
              );
              expect(firstRecovery._tag).toBe("Failure");
              if (firstRecovery._tag === "Failure") {
                expect(firstRecovery.failure.code).toBe("USER_CHECKOUT_UNRESOLVED");
              }
              expect(isXtworkCheckoutLeaseGateEnabled()).toBe(false);
              expect(
                (yield* im.checkoutScheduler!.getLease("thr-next-r2", "run-next-r2"))?.state,
              ).toBe("waiting");

              const runtimeGuardAdmitted = yield* im.checkoutScheduler!.schedule();
              expect(runtimeGuardAdmitted).toBe(0);
              expect(
                (yield* im.checkoutScheduler!.getLease("thr-next-r2", "run-next-r2"))?.state,
              ).toBe("waiting");

              failProjectLookup = false;
              yield* recoverRegisteredCoordinator({ required: true });
              expect(isXtworkCheckoutLeaseGateEnabled()).toBe(true);

              const leases = yield* im.checkoutScheduler!.listLeases();
              expect(leases.find((l) => l.runId === "run-old-r2")).toBeUndefined();
              const personalLease = leases.find((l) => l.runId === "run-personal-r2");
              const nextLease = leases.find((l) => l.runId === "run-next-r2");
              expect(personalLease?.state).toBe("held");
              expect(personalLease?.checkoutKey).toBe(resolvedKey);
              expect(nextLease?.state).toBe("waiting");
              expect(leases.filter((l) => l.state === "held").map((l) => l.runId)).toEqual([
                "run-personal-r2",
              ]);

              const nextTask = (yield* im.taskQueue!.getTask("task-next-r2"))!;
              expect(nextTask.waitingReason).toBe("checkout_busy");

              const claimed = yield* outbox.claimNext({ workerId: "worker-p0-r2" });
              expect(Option.isNone(claimed)).toBe(true);

              yield* sql`DELETE FROM xtwork_leader_run_leases`;
              yield* sql`
                INSERT INTO xtwork_leader_run_leases (
                  ticket, thread_id, run_id, task_id, checkout_key, workspace_mode, state, slot, admitted_at, stop_reason
                )
                VALUES
                  (10, 'thr-next-r2', 'run-next-r2', 'task-next-r2', ${resolvedKey}, 'write', 'waiting', NULL, NULL, NULL),
                  (20, 'thr-personal-r2', 'run-personal-r2', NULL, 'unresolved:thr-personal-r2', 'write', 'waiting', NULL, NULL, NULL)
              `;
              failProjectLookup = true;
              expect(yield* im.checkoutScheduler!.schedule()).toBe(0);
              expect(
                (yield* im.checkoutScheduler!.getLease("thr-next-r2", "run-next-r2"))?.state,
              ).toBe("waiting");
              expect((yield* im.taskQueue!.getTask("task-next-r2"))?.waitingReason).toBe(
                "preparing",
              );

              failProjectLookup = false;
              expect(yield* im.checkoutScheduler!.schedule()).toBe(1);
              expect(
                (yield* im.checkoutScheduler!.getLease("thr-personal-r2", "run-personal-r2"))?.state,
              ).toBe("held");
              expect(
                (yield* im.checkoutScheduler!.getLease("thr-next-r2", "run-next-r2"))?.state,
              ).toBe("waiting");
              expect((yield* im.taskQueue!.getTask("task-next-r2"))?.waitingReason).toBe(
                "checkout_busy",
              );
            }).pipe(Effect.provide(imLayer));
          }).pipe(
            Effect.provide(EffectOutbox.layer.pipe(Layer.provideMerge(sqliteMemoryLayer))),
          ),
        ),
      );
    } finally {
      nodeFs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("blocks cancelled initial launch run in both Projection-first and Scheduler-first orders without duplicate stopped reports while allowing new rework runs", async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const leaders = yield* makeLeaderStore();
          const chief = yield* leaders.createPrimaryLeader({
            clientRequestId: "chief-p0-2-r2",
            name: "小瞳总主管",
          });
          yield* leaders.updateLeader(chief.leader.id, { pinnedThreadId: "thr-chief-p02-r2" });
          const taskQueue = yield* makeLeaderTaskQueue({ leaders });

          const nowUtc = yield* DateTime.now;
          const snapshots = new Map<
            string,
            { readonly snapshotSequence: number; readonly projection: OrchestrationV2ThreadProjection }
          >();
          const inspectStates = new Map<string, RunStopInspection>();
          const interruptedRuns: string[] = [];
          let seq = 1;
          let resolveDelayMs = 0;
          let schedulerRef: Effect.Success<ReturnType<typeof makeCheckoutScheduler>> | undefined;

          const makeProj = (
            threadId: string,
            runs: ReadonlyArray<{
              readonly id: string;
              readonly ordinal: number;
              readonly status: OrchestrationV2ThreadProjection["runs"][number]["status"];
              readonly userMessageId: string;
            }>,
          ): OrchestrationV2ThreadProjection => ({
            thread: {
              id: ThreadId.make(threadId),
              projectId: ProjectId.make("proj-p02-r2"),
              title: threadId,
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
                rootThreadId: ThreadId.make(threadId),
                parentThreadId: null,
                relationshipToParent: "root",
              },
              forkedFrom: null,
              createdAt: nowUtc,
              updatedAt: nowUtc,
              archivedAt: null,
              settledOverride: null,
              settledAt: null,
              lastVisitedAt: null,
              deletedAt: null,
            } as unknown as OrchestrationV2ThreadProjection["thread"],
            runs: runs.map((r) => ({
              id: RunId.make(r.id),
              threadId: ThreadId.make(threadId),
              ordinal: r.ordinal,
              providerInstanceId: ProviderInstanceId.make("pi"),
              modelSelection: {
                instanceId: ProviderInstanceId.make("pi"),
                model: "xtwork/standard",
              },
              providerThreadId: ProviderThreadId.make(`pt-${r.id}`),
              userMessageId: MessageId.make(r.userMessageId),
              rootNodeId: NodeId.make(`node-${r.id}`),
              activeAttemptId: RunAttemptId.make(`att-${r.id}`),
              status: r.status,
              requestedAt: nowUtc,
              startedAt: nowUtc,
              completedAt: r.status === "interrupted" || r.status === "completed" ? nowUtc : null,
              checkpointId: null,
              contextHandoffId: null,
            })),
            attempts: [],
            nodes: [],
            subagents: [],
            providerSessions: [],
            providerThreads: [],
            providerTurns: [],
            runtimeRequests: [],
            messages: [],
            plans: [],
            turnItems: [],
            checkpointScopes: [],
            checkpoints: [],
            contextHandoffs: [],
            contextTransfers: [],
            visibleTurnItems: [],
            updatedAt: nowUtc,
          });

          const fakeOrch = {
            getThreadShell: (tid: ThreadId) =>
              Effect.succeed({
                id: tid,
                projectId: ProjectId.make("proj-p02-r2"),
                title: tid,
                worktreePath: null,
                deletedAt: null,
                archivedAt: null,
              }),
            getThreadRecords: (tid: ThreadId) => {
              const snap = snapshots.get(tid);
              return Effect.succeed({
                runs: snap?.projection.runs ?? [],
                messages: [],
                attempts: [],
                providerTurns: [],
                runtimeRequests: [],
              });
            },
            dispatch: (cmd: {
              readonly type: string;
              readonly runId?: string;
              readonly threadId: ThreadId;
              readonly messageId?: MessageId;
            }) =>
              Effect.sync(() => {
                if (cmd.type === "run.interrupt" && cmd.runId) {
                  interruptedRuns.push(cmd.runId);
                  inspectStates.set(`${cmd.threadId}:${cmd.runId}`, {
                    runTerminal: true,
                    hasRunningProviderTurn: false,
                  });
                  return { sequence: ++seq, storedEvents: [] };
                }
                if (cmd.type === "message.dispatch") {
                  const nextRunId = RunId.make("r2-rework-cont");
                  inspectStates.set(`${cmd.threadId}:${nextRunId}`, {
                    runTerminal: false,
                    hasRunningProviderTurn: true,
                  });
                  const existingRuns = (snapshots.get(cmd.threadId)?.projection.runs ?? []).map(
                    (r) => ({
                      id: String(r.id),
                      ordinal: r.ordinal,
                      status: r.status,
                      userMessageId: String(r.userMessageId),
                    }),
                  );
                  snapshots.set(cmd.threadId, {
                    snapshotSequence: ++seq,
                    projection: makeProj(cmd.threadId, [
                      ...existingRuns,
                      {
                        id: nextRunId,
                        ordinal: existingRuns.length + 1,
                        status: "running",
                        userMessageId: cmd.messageId ?? "work-continue-msg:r2",
                      },
                    ]),
                  });
                  return {
                    sequence: seq,
                    storedEvents: [
                      {
                        sequence: seq,
                        event: {
                          type: "run.created",
                          threadId: cmd.threadId,
                          runId: nextRunId,
                          payload: {
                            id: nextRunId,
                            status: "starting",
                            userMessageId: cmd.messageId ?? "work-continue-msg:r2",
                          },
                        },
                      },
                    ],
                  };
                }
                return { sequence: ++seq, storedEvents: [] };
              }),
            streamDomainEvents: Stream.never,
          };

          const taskProjection = yield* makeLeaderTaskProjection({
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
            onCancelledLaunchRunObserved: ({ threadId, runId, userMessageId }) =>
              schedulerRef
                ? schedulerRef
                    .requestStop({
                      threadId,
                      runId,
                      reason: "user",
                      ...(userMessageId !== undefined ? { userMessageId } : {}),
                      createIfMissing: true,
                    })
                    .pipe(Effect.asVoid, Effect.ignore)
                : Effect.void,
            onRunTerminalObserved: ({ threadId, runId }) =>
              schedulerRef
                ? schedulerRef.onRunSettled({ threadId, runId }).pipe(Effect.asVoid, Effect.ignore)
                : Effect.void,
          });

          const scheduler = yield* makeCheckoutScheduler({
            leaders,
            taskQueue,
            orchestrator: fakeOrch as never,
            projection: {
              findThread: () => Effect.succeed(null),
              getThreadSnapshot: (tid) => {
                const snap = snapshots.get(tid);
                return snap
                  ? Effect.succeed({ schemaVersion: 1, ...snap })
                  : Effect.fail(new ProjectionStoreThreadNotFoundError({ threadId: tid }));
              },
            },
            resolveCheckoutKey: () =>
              Effect.gen(function* () {
                if (resolveDelayMs > 0) {
                  yield* Effect.sleep(`${resolveDelayMs} millis`);
                }
                return "/checkout/p02-r2";
              }),
            inspectRunState: (threadId, runId) =>
              Effect.succeed(
                inspectStates.get(`${threadId}:${runId}`) ?? {
                  runTerminal: false,
                  hasRunningProviderTurn: true,
                },
              ),
            onStopSettledInTxn: ({ task, runId, reportKind, projectTitle, now }) =>
              taskProjection
                .insertReportInTxn({
                  task,
                  runId,
                  reportKind,
                  ...(projectTitle !== undefined ? { projectTitle } : {}),
                  now,
                })
                .pipe(Effect.asVoid),
            onTasksChanged: (ids, opts) => taskProjection.notifyTasksChanged(ids, opts),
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
            onWorkThreadDispatched: ({ threadId, runId, userMessageId }) =>
              runId
                ? scheduler
                    .enqueueRunLease({
                      threadId,
                      runId,
                      ...(userMessageId !== undefined ? { userMessageId } : {}),
                    })
                    .pipe(Effect.asVoid, Effect.ignore)
                : Effect.void,
          });

          yield* Effect.addFinalizer(() =>
            Effect.gen(function* () {
              yield* scheduler.shutdown();
              yield* taskProjection.shutdown();
            }),
          );

          yield* createWorkTaskSql(sql, {
            id: "task-proj-first",
            leaderId: chief.leader.id,
            threadId: "thr-proj-first",
            originThreadId: "thr-chief-p02-r2",
            projectId: "proj-p02-r2",
            workspaceMode: "write",
          });
          yield* sql`
            UPDATE xtwork_leader_tasks
            SET launch_message_id = 'work-msg:dg-pf:0'
            WHERE id = 'task-proj-first'
          `;
          taskQueue.registerTaskBindings([(yield* taskQueue.getTask("task-proj-first"))!]);

          const stopPf = yield* scheduler.stopTask("task-proj-first", "user");
          expect(stopPf.released).toBe(true);
          const pfAfterPreStop = (yield* taskQueue.getTask("task-proj-first"))!;
          expect(pfAfterPreStop.status).toBe("cancelled");
          expect(pfAfterPreStop.outcomeKind).toBe("stopped");
          expect(pfAfterPreStop.launchCancelledAt).not.toBeNull();

          snapshots.set("thr-proj-first", {
            snapshotSequence: ++seq,
            projection: makeProj("thr-proj-first", [
              {
                id: "r1-proj-first",
                ordinal: 1,
                status: "starting",
                userMessageId: "work-msg:dg-pf:0",
              },
            ]),
          });
          inspectStates.set("thr-proj-first:r1-proj-first", {
            runTerminal: false,
            hasRunningProviderTurn: true,
          });
          resolveDelayMs = 35;
          const delayedEnqueueFiber = yield* Effect.forkChild(
            scheduler.enqueueRunLease({
              threadId: "thr-proj-first",
              runId: "r1-proj-first",
              userMessageId: "work-msg:dg-pf:0",
            }),
          );
          yield* taskProjection.syncThread("thr-proj-first");
          yield* Effect.sleep("60 millis");
          const pfLeaseAfterRace = yield* Fiber.await(delayedEnqueueFiber);
          expect(pfLeaseAfterRace._tag).toBe("Success");

          expect(interruptedRuns).toContain("r1-proj-first");
          expect(
            (yield* scheduler.getLease("thr-proj-first", "r1-proj-first"))?.state,
          ).toBeUndefined();
          const pfTaskMid = (yield* taskQueue.getTask("task-proj-first"))!;
          expect(pfTaskMid.status).toBe("cancelled");
          expect(pfTaskMid.outcomeKind).toBe("stopped");
          expect(pfTaskMid.runId).toBeNull();

          snapshots.set("thr-proj-first", {
            snapshotSequence: ++seq,
            projection: makeProj("thr-proj-first", [
              {
                id: "r1-proj-first",
                ordinal: 1,
                status: "interrupted",
                userMessageId: "work-msg:dg-pf:0",
              },
            ]),
          });
          yield* taskProjection.syncThread("thr-proj-first");
          const pfReports = yield* taskProjection.listReportsForTask("task-proj-first");
          expect(pfReports.map((r) => `${r.runId}:${r.reportKind}`)).toEqual([
            "launch/stop:task-proj-first:stopped",
          ]);
          const pfTaskSettled = (yield* taskQueue.getTask("task-proj-first"))!;
          expect(pfTaskSettled.status).toBe("cancelled");
          expect(pfTaskSettled.outcomeKind).toBe("stopped");
          expect(pfTaskSettled.lastSyncedRunId).toBe("r1-proj-first");

          resolveDelayMs = 0;
          const contAfterCancel = yield* workThreads.continueTask({
            taskId: "task-proj-first",
            text: "重新执行",
            clientRequestId: "cont-after-prelaunch-cancel",
            caller: { kind: "desktop", originThreadId: "thr-chief-p02-r2" },
          });
          expect(contAfterCancel.runId).toBe("r2-rework-cont");
          expect(
            (yield* scheduler.getLease("thr-proj-first", "r2-rework-cont"))?.state,
          ).toBe("held");
          yield* taskProjection.syncThread("thr-proj-first");
          const pfReworkTask = (yield* taskQueue.getTask("task-proj-first"))!;
          expect(pfReworkTask.status).toBe("in_progress");
          expect(pfReworkTask.runId).toBe("r2-rework-cont");
          expect(pfReworkTask.launchCancelledAt).not.toBeNull();
          expect(interruptedRuns).not.toContain("r2-rework-cont");
          yield* taskProjection.syncThread("thr-proj-first");
          const pfReportsAfterRework = yield* taskProjection.listReportsForTask("task-proj-first");
          expect(pfReportsAfterRework.map((r) => `${r.runId}:${r.reportKind}`)).toEqual([
            "launch/stop:task-proj-first:stopped",
          ]);
          inspectStates.set("thr-proj-first:r2-rework-cont", {
            runTerminal: true,
            hasRunningProviderTurn: false,
          });
          yield* scheduler.onRunSettled({ threadId: "thr-proj-first", runId: "r2-rework-cont" });

          yield* createWorkTaskSql(sql, {
            id: "task-sched-first",
            leaderId: chief.leader.id,
            threadId: "thr-sched-first",
            originThreadId: "thr-chief-p02-r2",
            projectId: "proj-p02-r2",
            workspaceMode: "write",
          });
          yield* sql`
            UPDATE xtwork_leader_tasks
            SET launch_message_id = 'work-msg:dg-sf:0'
            WHERE id = 'task-sched-first'
          `;
          taskQueue.registerTaskBindings([(yield* taskQueue.getTask("task-sched-first"))!]);

          yield* scheduler.stopTask("task-sched-first", "user");
          inspectStates.set("thr-sched-first:r1-sched-first", {
            runTerminal: false,
            hasRunningProviderTurn: true,
          });
          snapshots.set("thr-sched-first", {
            snapshotSequence: ++seq,
            projection: makeProj("thr-sched-first", [
              {
                id: "r1-sched-first",
                ordinal: 1,
                status: "starting",
                userMessageId: "work-msg:dg-sf:0",
              },
            ]),
          });
          yield* scheduler.enqueueRunLease({
            threadId: "thr-sched-first",
            runId: "r1-sched-first",
            userMessageId: "work-msg:dg-sf:0",
          });
          expect(interruptedRuns).toContain("r1-sched-first");
          expect(
            (yield* scheduler.getLease("thr-sched-first", "r1-sched-first"))?.state,
          ).toBeUndefined();

          snapshots.set("thr-sched-first", {
            snapshotSequence: ++seq,
            projection: makeProj("thr-sched-first", [
              {
                id: "r1-sched-first",
                ordinal: 1,
                status: "interrupted",
                userMessageId: "work-msg:dg-sf:0",
              },
            ]),
          });
          yield* taskProjection.syncThread("thr-sched-first");
          const sfReports = yield* taskProjection.listReportsForTask("task-sched-first");
          expect(sfReports.map((r) => `${r.runId}:${r.reportKind}`)).toEqual([
            "launch/stop:task-sched-first:stopped",
          ]);

          inspectStates.set("thr-sched-first:r2-direct-user", {
            runTerminal: false,
            hasRunningProviderTurn: true,
          });
          snapshots.set("thr-sched-first", {
            snapshotSequence: ++seq,
            projection: makeProj("thr-sched-first", [
              {
                id: "r1-sched-first",
                ordinal: 1,
                status: "interrupted",
                userMessageId: "work-msg:dg-sf:0",
              },
              {
                id: "r2-direct-user",
                ordinal: 2,
                status: "running",
                userMessageId: "msg-user-direct-2",
              },
            ]),
          });
          const sfDirectLease = yield* scheduler.enqueueRunLease({
            threadId: "thr-sched-first",
            runId: "r2-direct-user",
            userMessageId: "msg-user-direct-2",
          });
          expect(sfDirectLease?.state).toBe("held");
          expect(interruptedRuns).not.toContain("r2-direct-user");
          yield* taskProjection.syncThread("thr-sched-first");
          yield* taskProjection.syncThread("thr-sched-first");
          const sfDirectTask = (yield* taskQueue.getTask("task-sched-first"))!;
          expect(sfDirectTask.status).toBe("in_progress");
          expect(sfDirectTask.runId).toBe("r2-direct-user");
          expect(sfDirectTask.launchCancelledAt).not.toBeNull();
          const sfReportsAfterRework = yield* taskProjection.listReportsForTask("task-sched-first");
          expect(sfReportsAfterRework.map((r) => `${r.runId}:${r.reportKind}`)).toEqual([
            "launch/stop:task-sched-first:stopped",
          ]);
          inspectStates.set("thr-sched-first:r2-direct-user", {
            runTerminal: true,
            hasRunningProviderTurn: false,
          });
          yield* scheduler.onRunSettled({
            threadId: "thr-sched-first",
            runId: "r2-direct-user",
          });

          yield* sql`
            CREATE TABLE IF NOT EXISTS test_held_audit (
              seq INTEGER PRIMARY KEY AUTOINCREMENT,
              thread_id TEXT NOT NULL,
              run_id TEXT NOT NULL
            )
          `;
          yield* sql`
            CREATE TRIGGER IF NOT EXISTS trg_test_held_insert
            AFTER INSERT ON xtwork_leader_run_leases
            WHEN NEW.state = 'held'
            BEGIN
              INSERT INTO test_held_audit(thread_id, run_id) VALUES (NEW.thread_id, NEW.run_id);
            END
          `;
          yield* sql`
            CREATE TRIGGER IF NOT EXISTS trg_test_held_update
            AFTER UPDATE OF state ON xtwork_leader_run_leases
            WHEN NEW.state = 'held' AND OLD.state != 'held'
            BEGIN
              INSERT INTO test_held_audit(thread_id, run_id) VALUES (NEW.thread_id, NEW.run_id);
            END
          `;

          yield* createWorkTaskSql(sql, {
            id: "task-rapid-cont",
            leaderId: chief.leader.id,
            threadId: "thr-rapid-cont",
            originThreadId: "thr-chief-p02-r2",
            projectId: "proj-p02-r2",
            workspaceMode: "write",
          });
          yield* sql`
            UPDATE xtwork_leader_tasks
            SET launch_message_id = 'work-msg:dg-rapid:0'
            WHERE id = 'task-rapid-cont'
          `;
          taskQueue.registerTaskBindings([(yield* taskQueue.getTask("task-rapid-cont"))!]);

          yield* scheduler.stopTask("task-rapid-cont", "user");
          inspectStates.set("thr-rapid-cont:r1-rapid", {
            runTerminal: false,
            hasRunningProviderTurn: true,
          });
          snapshots.set("thr-rapid-cont", {
            snapshotSequence: ++seq,
            projection: makeProj("thr-rapid-cont", [
              {
                id: "r1-rapid",
                ordinal: 1,
                status: "starting",
                userMessageId: "work-msg:dg-rapid:0",
              },
            ]),
          });
          resolveDelayMs = 80;
          const delayedR1Fiber = yield* Effect.forkChild(
            scheduler.enqueueRunLease({
              threadId: "thr-rapid-cont",
              runId: "r1-rapid",
              userMessageId: "work-msg:dg-rapid:0",
            }),
          );
          yield* Effect.sleep("10 millis");
          yield* taskProjection.syncThread("thr-rapid-cont");
          snapshots.set("thr-rapid-cont", {
            snapshotSequence: ++seq,
            projection: makeProj("thr-rapid-cont", [
              {
                id: "r1-rapid",
                ordinal: 1,
                status: "interrupted",
                userMessageId: "work-msg:dg-rapid:0",
              },
            ]),
          });
          yield* taskProjection.syncThread("thr-rapid-cont");

          resolveDelayMs = 0;
          inspectStates.set("thr-rapid-cont:r2-rework-cont", {
            runTerminal: false,
            hasRunningProviderTurn: true,
          });
          const rapidContRes = yield* workThreads.continueTask({
            taskId: "task-rapid-cont",
            text: "立即重跑",
            clientRequestId: "rapid-cont-after-interrupt",
            caller: { kind: "desktop", originThreadId: "thr-chief-p02-r2" },
          });
          expect(rapidContRes.runId).toBe("r2-rework-cont");
          yield* Fiber.await(delayedR1Fiber);
          yield* taskProjection.syncThread("thr-rapid-cont");
          yield* taskProjection.syncThread("thr-rapid-cont");

          const heldAuditRows = yield* sql<{ readonly runId: string }>`
            SELECT run_id AS "runId"
            FROM test_held_audit
            WHERE thread_id = 'thr-rapid-cont'
            ORDER BY seq ASC
          `;
          expect(heldAuditRows.map((row) => row.runId)).toEqual(["r2-rework-cont"]);
          const rapidReports = yield* taskProjection.listReportsForTask("task-rapid-cont");
          expect(rapidReports.map((r) => `${r.runId}:${r.reportKind}`)).toEqual([
            "launch/stop:task-rapid-cont:stopped",
          ]);
          inspectStates.set("thr-rapid-cont:r2-rework-cont", {
            runTerminal: true,
            hasRunningProviderTurn: false,
          });
          yield* scheduler.onRunSettled({
            threadId: "thr-rapid-cont",
            runId: "r2-rework-cont",
          });

          yield* createWorkTaskSql(sql, {
            id: "task-rapid-direct",
            leaderId: chief.leader.id,
            threadId: "thr-rapid-direct",
            originThreadId: "thr-chief-p02-r2",
            projectId: "proj-p02-r2",
            workspaceMode: "write",
          });
          yield* sql`
            UPDATE xtwork_leader_tasks
            SET launch_message_id = 'work-msg:dg-rapid-direct:0'
            WHERE id = 'task-rapid-direct'
          `;
          taskQueue.registerTaskBindings([(yield* taskQueue.getTask("task-rapid-direct"))!]);

          yield* scheduler.stopTask("task-rapid-direct", "user");
          inspectStates.set("thr-rapid-direct:r1-rapid-direct", {
            runTerminal: false,
            hasRunningProviderTurn: true,
          });
          snapshots.set("thr-rapid-direct", {
            snapshotSequence: ++seq,
            projection: makeProj("thr-rapid-direct", [
              {
                id: "r1-rapid-direct",
                ordinal: 1,
                status: "starting",
                userMessageId: "work-msg:dg-rapid-direct:0",
              },
            ]),
          });
          resolveDelayMs = 80;
          const delayedDirectR1Fiber = yield* Effect.forkChild(
            scheduler.enqueueRunLease({
              threadId: "thr-rapid-direct",
              runId: "r1-rapid-direct",
              userMessageId: "work-msg:dg-rapid-direct:0",
            }),
          );
          yield* Effect.sleep("10 millis");
          yield* taskProjection.syncThread("thr-rapid-direct");
          snapshots.set("thr-rapid-direct", {
            snapshotSequence: ++seq,
            projection: makeProj("thr-rapid-direct", [
              {
                id: "r1-rapid-direct",
                ordinal: 1,
                status: "interrupted",
                userMessageId: "work-msg:dg-rapid-direct:0",
              },
              {
                id: "r2-rapid-direct",
                ordinal: 2,
                status: "starting",
                userMessageId: "msg-direct-rapid-2",
              },
            ]),
          });
          inspectStates.set("thr-rapid-direct:r2-rapid-direct", {
            runTerminal: false,
            hasRunningProviderTurn: true,
          });
          resolveDelayMs = 0;
          const rapidDirectLease = yield* scheduler.enqueueRunLease({
            threadId: "thr-rapid-direct",
            runId: "r2-rapid-direct",
            userMessageId: "msg-direct-rapid-2",
          });
          expect(rapidDirectLease?.state).toBe("held");
          yield* Fiber.await(delayedDirectR1Fiber);
          yield* taskProjection.syncThread("thr-rapid-direct");
          yield* taskProjection.syncThread("thr-rapid-direct");

          const directHeldRows = yield* sql<{ readonly runId: string }>`
            SELECT run_id AS "runId"
            FROM test_held_audit
            WHERE thread_id = 'thr-rapid-direct'
            ORDER BY seq ASC
          `;
          expect(directHeldRows.map((row) => row.runId)).toEqual(["r2-rapid-direct"]);
          const rapidDirectReports = yield* taskProjection.listReportsForTask("task-rapid-direct");
          expect(rapidDirectReports.map((r) => `${r.runId}:${r.reportKind}`)).toEqual([
            "launch/stop:task-rapid-direct:stopped",
          ]);
        }).pipe(Effect.provide(sqliteMemoryLayer)),
      ),
    );
  });

  it("stops already-timed-out held work leases during recoverOnStartup before enabling EffectOutbox claim gate", async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`
            CREATE TABLE IF NOT EXISTS orchestration_v2_effect_outbox (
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
          const outbox = yield* EffectOutbox.EffectOutboxV2;
          const leaders = yield* makeLeaderStore();
          const chief = yield* leaders.createPrimaryLeader({
            clientRequestId: "chief-startup-timeout",
            name: "小瞳总主管",
          });
          const taskQueue = yield* makeLeaderTaskQueue({ leaders });
          yield* createWorkTaskSql(sql, {
            id: "task-expired-boot",
            leaderId: chief.leader.id,
            threadId: "thr-expired-boot",
            originThreadId: "thr-chief-expired-boot",
            projectId: "proj-expired-boot",
            workspaceMode: "write",
          });
          taskQueue.registerTaskBindings([(yield* taskQueue.getTask("task-expired-boot"))!]);

          const now = yield* Clock.currentTimeMillis;
            const interrupted: string[] = [];
            const scheduler = yield* makeCheckoutScheduler({
              leaders,
              taskQueue,
              effectOutbox: outbox,
              executionTimeoutMs: 1_000,
              sweepIntervalMs: 60_000,
              resolveCheckoutKey: () => Effect.succeed("/checkout/expired-boot"),
              orchestrator: {
                dispatch: (cmd: { readonly type: string; readonly runId?: string }) =>
                  Effect.sync(() => {
                    if (cmd.type === "run.interrupt" && cmd.runId) {
                      interrupted.push(cmd.runId);
                    }
                    return { sequence: 1, storedEvents: [] };
                  }),
                streamDomainEvents: Stream.never,
              } as never,
              inspectRunState: () =>
                Effect.succeed({
                  runTerminal: false,
                  hasRunningProviderTurn: true,
                  confirmed: true,
                }),
            });

            yield* sql`
              INSERT INTO xtwork_leader_run_leases (
                ticket, thread_id, run_id, task_id, checkout_key, workspace_mode, state, slot, admitted_at, stop_reason
              )
              VALUES (
                1, 'thr-expired-boot', 'run-expired-boot', 'task-expired-boot', '/checkout/expired-boot', 'write', 'held', 1, ${now - 30_000}, NULL
              )
            `;
            yield* sql`
              UPDATE xtwork_leader_tasks
              SET status = 'in_progress', run_id = 'run-expired-boot'
              WHERE id = 'task-expired-boot'
            `;
            yield* outbox.enqueue([
              {
                id: "eff-expired-boot-start",
                commandId: CommandId.make("cmd-expired-boot-start"),
                threadId: ThreadId.make("thr-expired-boot"),
                request: {
                  type: "provider-turn.start",
                  runId: RunId.make("run-expired-boot"),
                },
              },
            ]);

            yield* scheduler.recoverOnStartup({ strict: true, startBackgroundLoops: false });
            expect(isXtworkCheckoutLeaseGateEnabled()).toBe(true);
            expect(interrupted).toEqual(["run-expired-boot"]);
            const lease = yield* scheduler.getLease("thr-expired-boot", "run-expired-boot");
            expect(lease?.state).toBe("stopping");
            expect(lease?.stopReason).toBe("timeout");
            const claimed = yield* outbox.claimNext({ workerId: "worker-expired-boot" });
            expect(Option.isNone(claimed)).toBe(true);
          yield* scheduler.shutdown();
        }).pipe(
          Effect.provide(EffectOutbox.layer.pipe(Layer.provideMerge(sqliteMemoryLayer))),
        ),
      ),
    );
  });
});
