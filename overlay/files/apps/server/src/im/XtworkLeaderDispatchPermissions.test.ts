import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderInteractionMode,
  type RuntimeMode,
  ScheduledTaskError,
  type ScheduledTaskUpsertInput,
  ThreadId,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { CodexProviderCapabilitiesV2 } from "../orchestration-v2/Adapters/CodexAdapterV2.ts";
import {
  DispatchModeLimit,
  exceededDispatchModeLimit,
} from "../orchestration-v2/DispatchModeLimit.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProviderReplayHarness from "../orchestration-v2/testkit/ProviderReplayHarness.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import { PI_INSTANCE_ID } from "../xtwork/bundledPiSettings.ts";
import { makeLeaderMentionService } from "./XtworkLeaderMentions.ts";
import { makeLeaderStore } from "./XtworkLeaderStore.ts";

const piAdapter = {
  instanceId: PI_INSTANCE_ID,
  driver: ProviderDriverKind.make("pi"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed for orchestrator command tests"),
} as ProviderAdapter.ProviderAdapterV2["Service"];

const isScheduledTaskError = Schema.is(ScheduledTaskError);

const makeOrchestratorTestLayer = () => {
  const layerDatabase = SqlitePersistence.layerMemory;
  return Layer.mergeAll(
    layerDatabase,
    ProjectionStore.layer.pipe(Layer.provide(layerDatabase)),
    ProviderReplayHarness.layerWithRegistry(
      { name: "leader-dispatch-permissions" },
      ProviderAdapterRegistry.layerFromAdapters([piAdapter]),
      { databaseLayer: layerDatabase, runEffectWorker: false },
    ),
  );
};

const createThreadWithModes = (input: {
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly title: string;
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode;
}) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make(`create:${input.threadId}`),
      threadId: input.threadId,
      projectId: input.projectId,
      title: input.title,
      modelSelection: { instanceId: PI_INSTANCE_ID, model: "xtwork/standard" },
      runtimeMode: input.runtimeMode,
      interactionMode: input.interactionMode,
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
  });

it.layer(makeOrchestratorTestLayer())("Cross-thread leader mentions and DispatchModeLimit", (it) => {
  it.effect(
    "blocks stricter approval-required and plan origins from invoking a full-access leader and leaves target untouched",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const leaders = yield* makeLeaderStore();
        const projectId = ProjectId.make("project:leader-mention-perm");
        const targetThreadId = ThreadId.make("thread:leader-main-full");
        const supervisedOriginId = ThreadId.make("thread:origin-supervised");
        const planOriginId = ThreadId.make("thread:origin-plan");

        yield* createThreadWithModes({
          threadId: targetThreadId,
          projectId,
          title: "小瞳",
          runtimeMode: "full-access",
          interactionMode: "default",
        });
        yield* createThreadWithModes({
          threadId: supervisedOriginId,
          projectId,
          title: "需审批对话",
          runtimeMode: "approval-required",
          interactionMode: "default",
        });
        yield* createThreadWithModes({
          threadId: planOriginId,
          projectId,
          title: "规划对话",
          runtimeMode: "full-access",
          interactionMode: "plan",
        });

        const leader = yield* leaders.ensureDefaultLeader();
        yield* leaders.updateLeader(leader.id, { pinnedThreadId: targetThreadId });

        const mentions = yield* makeLeaderMentionService({
          leaders,
          orchestrator,
          ensureLeaderThread: (leaderId) =>
            Effect.gen(function* () {
              const current = (yield* leaders.getLeader(leaderId))!;
              return { leader: current, threadId: current.pinnedThreadId! };
            }).pipe(Effect.orDie),
        });

        const supervisedFailure = yield* mentions
          .submitMention({
            leaderId: leader.id,
            originThreadId: supervisedOriginId,
            prompt: "执行 pwd",
            executeInline: true,
          })
          .pipe(Effect.flip);
        assert.isTrue("code" in supervisedFailure);
        if ("code" in supervisedFailure) {
          assert.equal(supervisedFailure.code, "ORIGIN_MODE_STRICTER_THAN_TARGET");
        }
        assert.equal(supervisedFailure.message, "这条对话需要审批。请到「小瞳」对话里发送。");

        const planFailure = yield* mentions
          .submitMention({
            leaderId: leader.id,
            originThreadId: planOriginId,
            prompt: "规划后执行",
            executeInline: true,
          })
          .pipe(Effect.flip);
        assert.isTrue("code" in planFailure);
        if ("code" in planFailure) {
          assert.equal(planFailure.code, "ORIGIN_MODE_STRICTER_THAN_TARGET");
        }
        assert.equal(planFailure.message, "这条对话处于规划模式。请到「小瞳」对话里发送。");

        const targetShell = yield* orchestrator.getThreadShell(targetThreadId);
        assert.equal(targetShell?.runtimeMode, "full-access");
        assert.equal(targetShell?.interactionMode, "default");
        const targetRecords = yield* orchestrator.getThreadRecords(targetThreadId, [
          "runs",
          "messages",
        ]);
        assert.equal(targetRecords.runs.length, 0);
        assert.equal(targetRecords.messages.length, 0);
      }),
  );

  it.effect(
    "refuses queueing behind an active run under lock when refuseQueuedBehindActive is set, while full-access still queues",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const projectId = ProjectId.make("project:leader-busy-lock");
        const targetThreadId = ThreadId.make("thread:leader-busy-target");

        yield* createThreadWithModes({
          threadId: targetThreadId,
          projectId,
          title: "小瞳",
          runtimeMode: "approval-required",
          interactionMode: "default",
        });

        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("seed-active-run"),
          threadId: targetThreadId,
          messageId: MessageId.make("seed-active-msg"),
          text: "first active turn",
          attachments: [],
          modelSelection: { instanceId: PI_INSTANCE_ID, model: "xtwork/standard" },
          createdBy: "user",
          creationSource: "web",
          dispatchMode: { type: "start_immediately" },
        });

        const busyRefusal = yield* orchestrator
          .dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("strict-mention-busy"),
            threadId: targetThreadId,
            messageId: MessageId.make("strict-mention-msg"),
            text: "second turn under strict limit",
            attachments: [],
            modelSelection: { instanceId: PI_INSTANCE_ID, model: "xtwork/standard" },
            createdBy: "user",
            creationSource: "server",
            dispatchMode: { type: "start_immediately" },
          })
          .pipe(
            Effect.provideService(DispatchModeLimit, {
              runtimeMode: "approval-required",
              interactionMode: "default",
              refuseQueuedBehindActive: true,
            }),
            Effect.flip,
          );
        assert.equal(busyRefusal._tag, "OrchestratorDispatchError");
        if (busyRefusal._tag === "OrchestratorDispatchError") {
          assert.equal(busyRefusal.cause, "DISPATCH_MODE_LIMIT_TARGET_BUSY");
        }

        const afterRefusal = yield* orchestrator.getThreadRecords(targetThreadId, [
          "runs",
          "messages",
        ]);
        assert.equal(afterRefusal.runs.length, 1);
        assert.equal(afterRefusal.messages.length, 1);

        yield* orchestrator
          .dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("full-access-queue-busy"),
            threadId: targetThreadId,
            messageId: MessageId.make("full-access-queue-msg"),
            text: "third turn with full-access ceiling",
            attachments: [],
            modelSelection: { instanceId: PI_INSTANCE_ID, model: "xtwork/standard" },
            createdBy: "user",
            creationSource: "server",
            dispatchMode: { type: "queue_after_active" },
          })
          .pipe(
            Effect.provideService(DispatchModeLimit, {
              runtimeMode: "full-access",
              interactionMode: "default",
              refuseQueuedBehindActive: false,
            }),
          );

        const afterQueue = yield* orchestrator.getThreadRecords(targetThreadId, ["runs"]);
        assert.equal(afterQueue.runs.length, 2);
      }),
  );

  it.effect(
    "fails an already-created mention if the leader thread is elevated to full-access before dispatch",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const leaders = yield* makeLeaderStore();
        const projectId = ProjectId.make("project:leader-async-elevate");
        const targetThreadId = ThreadId.make("thread:leader-elevated-later");
        const originThreadId = ThreadId.make("thread:origin-strict-async");

        yield* createThreadWithModes({
          threadId: targetThreadId,
          projectId,
          title: "小瞳",
          runtimeMode: "approval-required",
          interactionMode: "default",
        });
        yield* createThreadWithModes({
          threadId: originThreadId,
          projectId,
          title: "需审批来源",
          runtimeMode: "approval-required",
          interactionMode: "default",
        });

        const leader = yield* leaders.ensureDefaultLeader();
        yield* leaders.updateLeader(leader.id, { pinnedThreadId: targetThreadId });

        let elevated = false;
        const mentions = yield* makeLeaderMentionService({
          leaders,
          orchestrator,
          ensureLeaderThread: (leaderId) =>
            Effect.gen(function* () {
              if (!elevated) {
                elevated = true;
                yield* orchestrator.dispatch({
                  type: "thread.runtime-mode.set",
                  commandId: CommandId.make("elevate-before-dispatch"),
                  threadId: targetThreadId,
                  runtimeMode: "full-access",
                });
              }
              const current = (yield* leaders.getLeader(leaderId))!;
              return { leader: current, threadId: current.pinnedThreadId! };
            }).pipe(Effect.orDie),
        });

        const res = yield* mentions.submitMention({
          leaderId: leader.id,
          originThreadId,
          prompt: "检查权限",
          executeInline: true,
        });
        assert.equal(res.mention.status, "failed");
        assert.equal(res.mention.error, "这条对话需要审批。请到「小瞳」对话里发送。");
        const targetRecords = yield* orchestrator.getThreadRecords(targetThreadId, ["runs"]);
        assert.equal(targetRecords.runs.length, 0);
      }),
  );

  it.effect(
    "narrows full-access origin by unsent composer runtimeMode/interactionMode and org ceiling, blocks spoofed elevation and invalid modes, and allows equal modes",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const leaders = yield* makeLeaderStore();
        const projectId = ProjectId.make("project:leader-unsent-composer-mode");
        const fullTargetId = ThreadId.make("thread:leader-full-target");
        const supervisedTargetId = ThreadId.make("thread:leader-supervised-target");
        const fullOriginId = ThreadId.make("thread:origin-full-unsent");
        const supervisedOriginId = ThreadId.make("thread:origin-supervised-spoof");
        const planOriginId = ThreadId.make("thread:origin-plan-spoof");

        yield* createThreadWithModes({
          threadId: fullTargetId,
          projectId,
          title: "小瞳",
          runtimeMode: "full-access",
          interactionMode: "default",
        });
        yield* createThreadWithModes({
          threadId: supervisedTargetId,
          projectId,
          title: "小瞳需审批",
          runtimeMode: "approval-required",
          interactionMode: "default",
        });
        yield* createThreadWithModes({
          threadId: fullOriginId,
          projectId,
          title: "已发完全访问对话",
          runtimeMode: "full-access",
          interactionMode: "default",
        });
        yield* createThreadWithModes({
          threadId: supervisedOriginId,
          projectId,
          title: "需审批原对话",
          runtimeMode: "approval-required",
          interactionMode: "default",
        });
        yield* createThreadWithModes({
          threadId: planOriginId,
          projectId,
          title: "规划原对话",
          runtimeMode: "full-access",
          interactionMode: "plan",
        });

        const leader = yield* leaders.ensureDefaultLeader();
        yield* leaders.updateLeader(leader.id, { pinnedThreadId: fullTargetId });

        const mentions = yield* makeLeaderMentionService({
          leaders,
          orchestrator,
          ensureLeaderThread: (leaderId) =>
            Effect.gen(function* () {
              const current = (yield* leaders.getLeader(leaderId))!;
              return { leader: current, threadId: current.pinnedThreadId! };
            }).pipe(Effect.orDie),
        });

        const narrowedByComposer = yield* mentions
          .submitMention({
            leaderId: leader.id,
            originThreadId: fullOriginId,
            prompt: "执行 pwd",
            originRuntimeMode: "approval-required",
            originInteractionMode: "default",
            executeInline: true,
          })
          .pipe(Effect.flip);
        assert.isTrue("code" in narrowedByComposer);
        if ("code" in narrowedByComposer) {
          assert.equal(narrowedByComposer.code, "ORIGIN_MODE_STRICTER_THAN_TARGET");
        }
        assert.equal(narrowedByComposer.message, "这条对话需要审批。请到「小瞳」对话里发送。");

        const narrowedByPlan = yield* mentions
          .submitMention({
            leaderId: leader.id,
            originThreadId: fullOriginId,
            prompt: "先规划",
            originRuntimeMode: "full-access",
            originInteractionMode: "plan",
            executeInline: true,
          })
          .pipe(Effect.flip);
        assert.isTrue("code" in narrowedByPlan);
        if ("code" in narrowedByPlan) {
          assert.equal(narrowedByPlan.code, "ORIGIN_MODE_STRICTER_THAN_TARGET");
        }

        const narrowedByOrg = yield* mentions
          .submitMention({
            leaderId: leader.id,
            originThreadId: fullOriginId,
            prompt: "受组织上限限制",
            maxRuntimeMode: "auto",
            executeInline: true,
          })
          .pipe(Effect.flip);
        assert.isTrue("code" in narrowedByOrg);
        if ("code" in narrowedByOrg) {
          assert.equal(narrowedByOrg.code, "ORIGIN_MODE_STRICTER_THAN_TARGET");
        }

        const spoofedRuntime = yield* mentions
          .submitMention({
            leaderId: leader.id,
            originThreadId: supervisedOriginId,
            prompt: "伪造完全访问",
            originRuntimeMode: "full-access",
            originInteractionMode: "default",
            executeInline: true,
          })
          .pipe(Effect.flip);
        assert.isTrue("code" in spoofedRuntime);
        if ("code" in spoofedRuntime) {
          assert.equal(spoofedRuntime.code, "ORIGIN_MODE_STRICTER_THAN_TARGET");
        }

        const spoofedPlan = yield* mentions
          .submitMention({
            leaderId: leader.id,
            originThreadId: planOriginId,
            prompt: "伪造默认交互",
            originRuntimeMode: "full-access",
            originInteractionMode: "default",
            executeInline: true,
          })
          .pipe(Effect.flip);
        assert.isTrue("code" in spoofedPlan);
        if ("code" in spoofedPlan) {
          assert.equal(spoofedPlan.code, "ORIGIN_MODE_STRICTER_THAN_TARGET");
        }

        const invalidMode = yield* mentions
          .submitMention({
            leaderId: leader.id,
            originThreadId: fullOriginId,
            prompt: "非法模式",
            originRuntimeMode: "god-mode" as unknown as RuntimeMode,
            executeInline: true,
          })
          .pipe(Effect.flip);
        assert.isTrue("code" in invalidMode);
        if ("code" in invalidMode) {
          assert.equal(invalidMode.code, "INVALID_ORIGIN_MODE");
        }

        const targetBeforeEqual = yield* orchestrator.getThreadRecords(fullTargetId, ["runs"]);
        assert.equal(targetBeforeEqual.runs.length, 0);

        yield* leaders.updateLeader(leader.id, { pinnedThreadId: supervisedTargetId });
        const equalAllowed = yield* mentions.submitMention({
          leaderId: leader.id,
          originThreadId: fullOriginId,
          prompt: "同等需审批允许",
          originRuntimeMode: "approval-required",
          originInteractionMode: "default",
          executeInline: false,
        });
        assert.equal(equalAllowed.mention.leaderId, leader.id);
        const supervisedTargetShell = yield* orchestrator.getThreadShell(supervisedTargetId);
        assert.equal(supervisedTargetShell?.runtimeMode, "approval-required");
      }),
  );
});

it.effect(
  "guards navigator-bound scheduled tasks and webhooks against implicit full-access while keeping explicit full-access, ordinary threads, and fail-closed checks intact",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const projectId = ProjectId.make("project:scheduled-leader-guard");
      const oldInherentLeaderThreadId = ThreadId.make("xtwork-leader-default-old1");
      const leaderThreadId = ThreadId.make("thread:scheduled-leader-pinned");
      const ordinaryThreadId = ThreadId.make("thread:scheduled-ordinary");
      const shells = new Map<
        string,
        {
          readonly projectId: ProjectId;
          readonly deletedAt: null;
          readonly archivedAt: null;
          runtimeMode: RuntimeMode;
          interactionMode: ProviderInteractionMode;
        }
      >([
        [
          oldInherentLeaderThreadId,
          {
            projectId,
            deletedAt: null,
            archivedAt: null,
            runtimeMode: "full-access",
            interactionMode: "default",
          },
        ],
        [
          leaderThreadId,
          {
            projectId,
            deletedAt: null,
            archivedAt: null,
            runtimeMode: "full-access",
            interactionMode: "default",
          },
        ],
        [
          ordinaryThreadId,
          {
            projectId,
            deletedAt: null,
            archivedAt: null,
            runtimeMode: "full-access",
            interactionMode: "default",
          },
        ],
      ]);
      const sentCalls: Array<{
        readonly threadId: ThreadId;
        readonly limit:
          | {
              readonly runtimeMode: RuntimeMode;
              readonly interactionMode: ProviderInteractionMode;
              readonly refuseQueuedBehindActive?: boolean;
            }
          | undefined;
      }> = [];

      const leaders = yield* makeLeaderStore();
      const leader = yield* leaders.ensureDefaultLeader();
      yield* leaders.updateLeader(leader.id, { pinnedThreadId: leaderThreadId });

      const serviceLayer = ScheduledTaskService.layer.pipe(
        Layer.provide(Layer.succeed(SqlClient.SqlClient, sql)),
        Layer.provide(NodeCrypto.layer),
        Layer.provide(ManagedPolicy.layerTest()),
        Layer.provide(Scheduler.layer),
        Layer.provide(
          Layer.succeed(ManagedProjectFolders.ManagedProjectFolders, {
            list: () => Effect.succeed([]),
            ensureProjectFolder: () => Effect.die("unused"),
            removeProjectFolder: () => Effect.die("unused"),
          } as never),
        ),
        Layer.provide(
          Layer.succeed(SecretRequests.SecretRequests, {
            consume: () => Effect.die("unused"),
          } as never),
        ),
        Layer.provide(
          Layer.succeed(ThreadLaunchService.ThreadLaunchService, {
            launch: () => Effect.die("unused"),
          } as never),
        ),
        Layer.provide(
          Layer.succeed(ThreadManagementService.ThreadManagementService, {
            getThreadShell: (threadId: ThreadId) => Effect.succeed(shells.get(threadId) ?? null),
            sendToThread: (input: { readonly threadId: ThreadId }) =>
              Effect.gen(function* () {
                const limit = yield* DispatchModeLimit;
                sentCalls.push({
                  threadId: input.threadId,
                  limit:
                    limit === undefined
                      ? undefined
                      : {
                          runtimeMode: limit.runtimeMode,
                          interactionMode: limit.interactionMode,
                          ...(limit.refuseQueuedBehindActive !== undefined
                            ? { refuseQueuedBehindActive: limit.refuseQueuedBehindActive }
                            : {}),
                        },
                });
                const shell = shells.get(input.threadId)!;
                if (
                  limit !== undefined &&
                  exceededDispatchModeLimit(limit, {
                    runtimeMode: shell.runtimeMode,
                    interactionMode: shell.interactionMode,
                  }) !== undefined
                ) {
                  return yield* new ScheduledTaskError({
                    message: "target exceeds dispatch mode limit",
                  });
                }
                return { threadId: input.threadId };
              }),
          } as never),
        ),
      );

      yield* Effect.gen(function* () {
        const tasks = yield* ScheduledTaskService.ScheduledTaskService;
        const baseInput = (
          overrides: Partial<ScheduledTaskUpsertInput>,
        ): ScheduledTaskUpsertInput => ({
          title: "Scheduled Check",
          prompt: "run check",
          enabled: true,
          schedule: { type: "interval", everyMs: 60_000 },
          projectId,
          threadId: leaderThreadId,
          threadMode: "continue",
          workspaceStrategy: { type: "root" },
          modelSelection: {
            instanceId: ProviderInstanceId.make("xtworkPi"),
            model: "xtwork/standard",
          },
          runtimeMode: "full-access",
          interactionMode: "default",
          createdBy: "user",
          creationSource: "web",
          ...overrides,
        });

        const deniedImplicitWebInterval = yield* tasks
          .upsert(baseInput({ enabled: true, runtimeMode: "full-access", creationSource: "web" }))
          .pipe(Effect.flip);
        assert.isTrue(isScheduledTaskError(deniedImplicitWebInterval));

        const deniedImplicitWebWebhook = yield* tasks
          .upsert(
            baseInput({
              enabled: true,
              schedule: { type: "webhook", signature: null },
              runtimeMode: "full-access",
              creationSource: "web",
            }),
          )
          .pipe(Effect.flip);
        assert.isTrue(isScheduledTaskError(deniedImplicitWebWebhook));

        const deniedImplicitMobileInterval = yield* tasks
          .upsert(
            baseInput({
              enabled: true,
              runtimeMode: "full-access",
              creationSource: "mobile",
            }),
          )
          .pipe(Effect.flip);
        assert.isTrue(isScheduledTaskError(deniedImplicitMobileInterval));

        const deniedImplicitMobileWebhook = yield* tasks
          .upsert(
            baseInput({
              enabled: true,
              schedule: { type: "webhook", signature: null },
              runtimeMode: "full-access",
              creationSource: "mobile",
            }),
          )
          .pipe(Effect.flip);
        assert.isTrue(isScheduledTaskError(deniedImplicitMobileWebhook));

        const savedDisabledMobile = yield* tasks.upsert(
          baseInput({ enabled: false, runtimeMode: "full-access", creationSource: "mobile" }),
        );
        assert.equal(savedDisabledMobile.task.runtimeMode, "approval-required");
        const deniedMobileSetEnabled = yield* tasks
          .setEnabled({ id: savedDisabledMobile.task.id, enabled: true })
          .pipe(Effect.flip);
        assert.isTrue(isScheduledTaskError(deniedMobileSetEnabled));

        const deniedOldInherentLeader = yield* tasks
          .upsert(
            baseInput({
              threadId: oldInherentLeaderThreadId,
              enabled: true,
              runtimeMode: "full-access",
              creationSource: "web",
            }),
          )
          .pipe(Effect.flip);
        assert.isTrue(isScheduledTaskError(deniedOldInherentLeader));

        const savedDisabled = yield* tasks.upsert(
          baseInput({ enabled: false, runtimeMode: "full-access", creationSource: "web" }),
        );
        assert.equal(savedDisabled.task.runtimeMode, "approval-required");
        const deniedSetEnabled = yield* tasks
          .setEnabled({ id: savedDisabled.task.id, enabled: true })
          .pipe(Effect.flip);
        assert.isTrue(isScheduledTaskError(deniedSetEnabled));

        shells.get(leaderThreadId)!.runtimeMode = "approval-required";
        const savedWhileSupervised = yield* tasks.upsert(
          baseInput({ enabled: true, runtimeMode: "full-access", creationSource: "web" }),
        );
        assert.equal(savedWhileSupervised.task.runtimeMode, "approval-required");
        shells.get(leaderThreadId)!.runtimeMode = "full-access";
        const failedAfterRaise = yield* tasks.runNow({ id: savedWhileSupervised.task.id });
        assert.equal(failedAfterRaise.task.lastRunStatus, "failed");
        assert.deepEqual(sentCalls.at(-1), {
          threadId: leaderThreadId,
          limit: {
            runtimeMode: "approval-required",
            interactionMode: "default",
            refuseQueuedBehindActive: true,
          },
        });

        const explicitFullAccess = yield* tasks.upsert(
          baseInput({
            enabled: true,
            runtimeMode: "full-access",
            creationSource: "server",
          }),
        );
        const editedExplicitInWeb = yield* tasks.upsert(
          baseInput({
            id: explicitFullAccess.task.id,
            title: "Explicit Renamed",
            enabled: true,
            runtimeMode: "full-access",
            creationSource: "web",
          }),
        );
        assert.equal(editedExplicitInWeb.task.creationSource, "server");
        assert.equal(editedExplicitInWeb.task.runtimeMode, "full-access");
        const explicitRun = yield* tasks.runNow({ id: explicitFullAccess.task.id });
        assert.equal(explicitRun.task.lastRunStatus, "succeeded");
        assert.deepEqual(sentCalls.at(-1), {
          threadId: leaderThreadId,
          limit: {
            runtimeMode: "full-access",
            interactionMode: "default",
            refuseQueuedBehindActive: false,
          },
        });

        const ordinaryTask = yield* tasks.upsert(
          baseInput({
            threadId: ordinaryThreadId,
            enabled: true,
            runtimeMode: "full-access",
            creationSource: "web",
          }),
        );
        const ordinaryRun = yield* tasks.runNow({ id: ordinaryTask.task.id });
        assert.equal(ordinaryRun.task.lastRunStatus, "succeeded");
        assert.deepEqual(sentCalls.at(-1), {
          threadId: ordinaryThreadId,
          limit: undefined,
        });

        yield* sql`PRAGMA foreign_keys = OFF`;
        yield* sql`DROP TABLE xtwork_leaders`;
        yield* sql`CREATE TABLE xtwork_leaders (id TEXT PRIMARY KEY)`;
        const failClosedUpsert = yield* tasks
          .upsert(
            baseInput({
              threadId: ordinaryThreadId,
              enabled: true,
              runtimeMode: "full-access",
              creationSource: "web",
            }),
          )
          .pipe(Effect.flip);
        assert.isTrue(isScheduledTaskError(failClosedUpsert));
      }).pipe(
        Effect.provide(serviceLayer),
        Effect.provideService(
          DateTime.CurrentTimeZone,
          DateTime.zoneMakeOffset(0),
        ),
      );
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);
