import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  MessageId,
  PositiveInt,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
  type ModelSelection,
} from "@t3tools/contracts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import { CodexProviderCapabilitiesV2 } from "../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as EffectWorker from "../orchestration-v2/EffectWorker.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../orchestration-v2/testkit/ProviderReplayHarness.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";

describe("Xtwork queued model validation and fresh-topic side chat guard", () => {
  it.effect(
    "pauses unavailable queued runs without batch-rebinding or releasing on normal sends, and strips pre-boundary history from pre-opened side chats",
    () =>
      Effect.gen(function* () {
        const piInstanceId = ProviderInstanceId.make("xtworkPi");
        const piDriver = ProviderDriverKind.make("pi");
        const availableModels = new Set<string>(["chan-a/model-a", "chan-b/model-b"]);
        const startedTurns: Array<{
          readonly threadId: ThreadId;
          readonly runId: RunId;
          readonly attemptId: RunAttemptId;
          readonly providerThreadId: ProviderThreadId;
          readonly runOrdinal: number;
          readonly model: string;
          readonly text: string;
        }> = [];
        const eventQueue = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
        let nativeSeq = 0;

        const adapter: ProviderAdapter.ProviderAdapterV2["Service"] = {
          instanceId: piInstanceId,
          driver: piDriver,
          getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
          planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
          validateModelSelection: (selection: ModelSelection) =>
            Effect.sync(() =>
              availableModels.has(selection.model)
                ? null
                : `Selected model '${selection.model}' is no longer available. Choose an available model before sending.`,
            ),
          openSession: (openInput) =>
            Effect.gen(function* () {
              const now = yield* DateTime.now;
              return {
                instanceId: piInstanceId,
                driver: piDriver,
                providerSessionId: openInput.providerSessionId,
                providerSession: {
                  id: openInput.providerSessionId,
                  driver: piDriver,
                  providerInstanceId: piInstanceId,
                  status: "ready",
                  cwd: process.cwd(),
                  model: openInput.modelSelection.model,
                  capabilities: CodexProviderCapabilitiesV2,
                  lastError: null,
                  createdAt: now,
                  updatedAt: now,
                },
                events: Stream.fromQueue(eventQueue),
                ensureThread: (threadInput) => {
                  const existing = threadInput.existingProviderThread;
                  const nativeId =
                    existing?.nativeThreadRef?.nativeId ?? `native-pi-${++nativeSeq}`;
                  return Effect.succeed({
                    id: existing?.id ?? ProviderThreadId.make(`pt-pi-${nativeSeq}`),
                    driver: piDriver,
                    providerInstanceId: piInstanceId,
                    providerSessionId: openInput.providerSessionId,
                    appThreadId: threadInput.threadId,
                    ownerNodeId: existing?.ownerNodeId ?? null,
                    nativeThreadRef: {
                      driver: piDriver,
                      nativeId,
                      strength: "strong" as const,
                    },
                    nativeConversationHeadRef: existing?.nativeConversationHeadRef ?? null,
                    status: "idle",
                    firstRunOrdinal: existing?.firstRunOrdinal ?? 1,
                    lastRunOrdinal: existing?.lastRunOrdinal ?? 1,
                    handoffIds: existing?.handoffIds ?? [],
                    forkedFrom: existing?.forkedFrom ?? null,
                    createdAt: existing?.createdAt ?? now,
                    updatedAt: now,
                  });
                },
                resumeThread: (resumeInput) => Effect.succeed(resumeInput.providerThread),
                startTurn: (turnInput) =>
                  Effect.gen(function* () {
                    const startedAt = yield* DateTime.now;
                    startedTurns.push({
                      threadId: turnInput.threadId,
                      runId: turnInput.runId,
                      attemptId: turnInput.attemptId,
                      providerThreadId: turnInput.providerThread.id,
                      runOrdinal: turnInput.runOrdinal,
                      model: turnInput.modelSelection.model,
                      text: turnInput.message.text,
                    });
                    yield* Queue.offer(eventQueue, {
                      type: "provider_turn.updated",
                      driver: piDriver,
                      providerTurn: {
                        id: ProviderTurnId.make(`provider-turn:${turnInput.attemptId}`),
                        providerThreadId: turnInput.providerThread.id,
                        nodeId: turnInput.rootNodeId,
                        runAttemptId: turnInput.attemptId,
                        nativeTurnRef: {
                          driver: piDriver,
                          nativeId: `native:${turnInput.attemptId}`,
                          strength: "strong",
                        },
                        ordinal: PositiveInt.make(turnInput.providerTurnOrdinal),
                        status: "running",
                        startedAt,
                        completedAt: null,
                      },
                    });
                  }),
                steerTurn: () => Effect.void,
                interruptTurn: () => Effect.void,
                stopSubagent: () => Effect.void,
                respondToRuntimeRequest: () => Effect.void,
                readThreadSnapshot: () => Effect.die("unused"),
                rollbackThread: () => Effect.die("unused"),
                forkThread: () => Effect.die("unused"),
              } satisfies ProviderAdapter.ProviderAdapterV2SessionRuntime;
            }),
        };

        const layerDatabase = SqlitePersistence.layerMemory;
        const layerRegistry = ProviderAdapterRegistry.layerFromAdapters([adapter]);
        const layerOrchestrator = ProviderReplayHarness.layerWithRegistry(
          { name: "queued-model-guard" },
          layerRegistry,
          { databaseLayer: layerDatabase, runEffectWorker: false },
        );
        const fullLayer = Layer.mergeAll(layerOrchestrator, NodeServices.layer, NodeCrypto.layer);

        return yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;

          const projectId = ProjectId.make("proj:queued-guard");
          const threadId = ThreadId.make("thread:queued-guard");
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("cmd:create"),
            threadId,
            projectId,
            title: "Queued Guard Thread",
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            modelSelection: { instanceId: piInstanceId, model: "chan-a/model-a" },
            createdBy: "user",
            creationSource: "web",
          });

          const waitTurn1Running = yield* orchestrator.streamDomainEvents.pipe(
            Stream.filter(
              (event) =>
                event.type === "provider-turn.updated" && event.payload.status === "running",
            ),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped,
          );
          yield* Effect.yieldNow;
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("cmd:turn1"),
            threadId,
            messageId: MessageId.make("msg:turn1"),
            text: "PRE_CLEAR_SECRET_ALPHA",
            titleSeed: "first turn",
            attachments: [],
            modelSelection: { instanceId: piInstanceId, model: "chan-a/model-a" },
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          yield* worker.drain(20);
          yield* Fiber.join(waitTurn1Running);
          assert.equal(startedTurns.length, 1);

          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("cmd:turn2-queued"),
            threadId,
            messageId: MessageId.make("msg:turn2-queued"),
            text: "queued-a-1",
            titleSeed: "queued-a-1",
            attachments: [],
            modelSelection: { instanceId: piInstanceId, model: "chan-a/model-a" },
            dispatchMode: { type: "queue_after_active" },
            createdBy: "user",
            creationSource: "web",
          });
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("cmd:turn3-queued"),
            threadId,
            messageId: MessageId.make("msg:turn3-queued"),
            text: "queued-a-2",
            titleSeed: "queued-a-2",
            attachments: [],
            modelSelection: { instanceId: piInstanceId, model: "chan-a/model-a" },
            dispatchMode: { type: "queue_after_active" },
            createdBy: "user",
            creationSource: "web",
          });

          availableModels.delete("chan-a/model-a");

          const firstStarted = startedTurns[0]!;
          yield* Queue.offer(eventQueue, {
            type: "turn.terminal",
            driver: piDriver,
            providerThreadId: firstStarted.providerThreadId,
            providerTurnId: ProviderTurnId.make(`provider-turn:${firstStarted.attemptId}`),
            runOrdinal: PositiveInt.make(firstStarted.runOrdinal),
            status: "completed",
            failure: null,
            threadDisposition: "reusable",
          });
          let afterDrain = yield* orchestrator.getThreadProjection(threadId);
          for (let attempt = 0; attempt < 40; attempt++) {
            const candidate = afterDrain.runs.find(
              (r) => r.userMessageId === MessageId.make("msg:turn2-queued"),
            );
            if (candidate?.queueHeld === true) break;
            yield* Effect.yieldNow;
            afterDrain = yield* orchestrator.getThreadProjection(threadId);
          }
          yield* worker.drain(20);
          afterDrain = yield* orchestrator.getThreadProjection(threadId);

          const pausedRun2 = afterDrain.runs.find(
            (r) => r.userMessageId === MessageId.make("msg:turn2-queued"),
          );
          const pausedRun3 = afterDrain.runs.find(
            (r) => r.userMessageId === MessageId.make("msg:turn3-queued"),
          );
          assert.equal(pausedRun2?.status, "queued");
          assert.equal(pausedRun2?.queueHeld, true);
          assert.equal(pausedRun3?.status, "queued");
          assert.equal(pausedRun3?.queueHeld, true);
          assert.equal(startedTurns.length, 1);

          yield* orchestrator.dispatch({
            type: "thread.model-selection.set",
            commandId: CommandId.make("cmd:switch-to-b"),
            threadId,
            modelSelection: { instanceId: piInstanceId, model: "chan-b/model-b" },
          });
          yield* worker.drain(20);

          const afterModelSwitch = yield* orchestrator.getThreadProjection(threadId);
          assert.equal(
            afterModelSwitch.runs.find((r) => r.id === pausedRun2!.id)?.modelSelection.model,
            "chan-a/model-a",
          );
          assert.equal(
            afterModelSwitch.runs.find((r) => r.id === pausedRun3!.id)?.modelSelection.model,
            "chan-a/model-a",
          );
          assert.equal(
            afterModelSwitch.runs.find((r) => r.id === pausedRun2!.id)?.queueHeld,
            true,
          );
          assert.equal(
            afterModelSwitch.runs.find((r) => r.id === pausedRun3!.id)?.queueHeld,
            true,
          );

          const rejectedResume = yield* orchestrator
            .dispatch({
              type: "queue.resume",
              commandId: CommandId.make("cmd:resume-while-invalid"),
              threadId,
            })
            .pipe(Effect.result);
          assert.equal(rejectedResume._tag, "Failure");
          assert.equal(startedTurns.length, 1);

          const preOpenedSideChatId = ThreadId.make("thread:preopened-side");
          yield* orchestrator.dispatch({
            type: "thread.fork",
            commandId: CommandId.make("cmd:preopen-side"),
            sourceThreadId: threadId,
            targetThreadId: preOpenedSideChatId,
            sourcePoint: { type: "run", runId: firstStarted.runId },
            sideChat: true,
            createdBy: "user",
            creationSource: "web",
          });

          const waitFreshRunning = yield* orchestrator.streamDomainEvents.pipe(
            Stream.filter(
              (event) =>
                event.type === "provider-turn.updated" && event.payload.status === "running",
            ),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped,
          );
          yield* Effect.yieldNow;
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("cmd:fresh-on-b"),
            threadId,
            messageId: MessageId.make("msg:fresh-on-b"),
            text: "POST_CLEAR_TOPIC_BETA",
            titleSeed: "fresh topic",
            attachments: [],
            modelSelection: { instanceId: piInstanceId, model: "chan-b/model-b" },
            freshContext: true,
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          yield* worker.drain(20);
          yield* Fiber.join(waitFreshRunning);

          const afterNormalSend = yield* orchestrator.getThreadProjection(threadId);
          assert.equal(
            afterNormalSend.runs.find((r) => r.id === pausedRun2!.id)?.queueHeld,
            true,
          );
          assert.equal(
            afterNormalSend.runs.find((r) => r.id === pausedRun3!.id)?.queueHeld,
            true,
          );
          assert.equal(startedTurns.length, 2);
          assert.equal(startedTurns[1]?.model, "chan-b/model-b");

          const freshStarted = startedTurns[1]!;
          yield* Queue.offer(eventQueue, {
            type: "turn.terminal",
            driver: piDriver,
            providerThreadId: freshStarted.providerThreadId,
            providerTurnId: ProviderTurnId.make(`provider-turn:${freshStarted.attemptId}`),
            runOrdinal: PositiveInt.make(freshStarted.runOrdinal),
            status: "completed",
            failure: null,
            threadDisposition: "reusable",
          });
          for (let attempt = 0; attempt < 40; attempt++) {
            const p = yield* orchestrator.getThreadProjection(threadId);
            if (p.runs.find((r) => r.id === freshStarted.runId)?.status === "completed") break;
            yield* Effect.yieldNow;
          }
          yield* worker.drain(20);

          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("cmd:side-after-clear"),
            threadId: preOpenedSideChatId,
            messageId: MessageId.make("msg:side-after-clear"),
            text: "SIDE_AFTER_CLEAR_GAMMA",
            titleSeed: "side after clear",
            attachments: [],
            modelSelection: { instanceId: piInstanceId, model: "chan-b/model-b" },
            dispatchMode: { type: "defer_start" },
            createdBy: "user",
            creationSource: "web",
          });

          const sideProjection = yield* orchestrator.getThreadProjection(preOpenedSideChatId);
          assert.equal(sideProjection.providerThreads[0]?.forkedFrom, null);
          const sideHandoffSummary = sideProjection.contextHandoffs
            .map((h) => h.summaryText)
            .join("\n");
          assert.include(sideHandoffSummary, "POST_CLEAR_TOPIC_BETA");
          assert.notInclude(sideHandoffSummary, "PRE_CLEAR_SECRET_ALPHA");
        }).pipe(Effect.provide(fullLayer));
      }),
  );
});
