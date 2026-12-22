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
    "holds queued run when explicit personal model is disabled, rejects resume until reselected without auto-sending, and blocks side chat while a fresh run is queued",
    () =>
      Effect.gen(function* () {
        const piInstanceId = ProviderInstanceId.make("xtworkPi");
        const piDriver = ProviderDriverKind.make("pi");
        const availableModels = new Set<string>(["chan-a/model-a", "chan-b/model-b"]);
        const startedTurns: Array<{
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
        const fullLayer = Layer.mergeAll(
          layerOrchestrator,
          NodeServices.layer,
          NodeCrypto.layer,
        );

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

          const waitFirstRunning = yield* orchestrator.streamDomainEvents.pipe(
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
            text: "first turn on chan-a",
            titleSeed: "first turn",
            attachments: [],
            modelSelection: { instanceId: piInstanceId, model: "chan-a/model-a" },
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          yield* worker.drain(20);
          yield* Fiber.join(waitFirstRunning);
          assert.equal(startedTurns.length, 1);
          assert.equal(startedTurns[0]?.model, "chan-a/model-a");

          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("cmd:turn2-queued"),
            threadId,
            messageId: MessageId.make("msg:turn2-queued"),
            text: "queued follow-up on chan-a",
            titleSeed: "queued follow-up",
            attachments: [],
            modelSelection: { instanceId: piInstanceId, model: "chan-a/model-a" },
            dispatchMode: { type: "queue_after_active" },
            createdBy: "user",
            creationSource: "web",
          });

          const preOpenedSideChatId = ThreadId.make("thread:preopened-side");
          yield* orchestrator.dispatch({
            type: "thread.fork",
            commandId: CommandId.make("cmd:preopen-side"),
            sourceThreadId: threadId,
            targetThreadId: preOpenedSideChatId,
            sourcePoint: { type: "latest_stable" },
            sideChat: true,
            createdBy: "user",
            creationSource: "web",
          });

          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("cmd:turn3-fresh-queued"),
            threadId,
            messageId: MessageId.make("msg:turn3-fresh-queued"),
            text: "queued fresh topic",
            titleSeed: "queued fresh",
            attachments: [],
            modelSelection: { instanceId: piInstanceId, model: "chan-b/model-b" },
            freshContext: true,
            dispatchMode: { type: "queue_after_active" },
            createdBy: "user",
            creationSource: "web",
          });

          const blockedNewSideFork = yield* orchestrator
            .dispatch({
              type: "thread.fork",
              commandId: CommandId.make("cmd:blocked-side-fork"),
              sourceThreadId: threadId,
              targetThreadId: ThreadId.make("thread:blocked-side"),
              sourcePoint: { type: "latest_stable" },
              sideChat: true,
              createdBy: "user",
              creationSource: "web",
            })
            .pipe(Effect.result);
          assert.equal(blockedNewSideFork._tag, "Failure");

          const blockedPreOpenedSideTurn = yield* orchestrator
            .dispatch({
              type: "message.dispatch",
              commandId: CommandId.make("cmd:blocked-preopen-side-msg"),
              threadId: preOpenedSideChatId,
              messageId: MessageId.make("msg:blocked-preopen-side-msg"),
              text: "should not inherit pre-clear context",
              titleSeed: "side",
              attachments: [],
              modelSelection: { instanceId: piInstanceId, model: "chan-b/model-b" },
              dispatchMode: { type: "start_immediately" },
              createdBy: "user",
              creationSource: "web",
            })
            .pipe(Effect.result);
          assert.equal(blockedPreOpenedSideTurn._tag, "Failure");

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
          const queuedTurn2 = afterDrain.runs.find(
            (r) => r.userMessageId === MessageId.make("msg:turn2-queued"),
          );
          assert.equal(queuedTurn2?.status, "queued");
          assert.equal(queuedTurn2?.queueHeld, true);
          assert.equal(startedTurns.length, 1);

          const rejectedResume = yield* orchestrator
            .dispatch({
              type: "queue.resume",
              commandId: CommandId.make("cmd:resume-while-invalid"),
              threadId,
            })
            .pipe(Effect.result);
          assert.equal(rejectedResume._tag, "Failure");
          assert.equal(startedTurns.length, 1);

          yield* orchestrator.dispatch({
            type: "thread.model-selection.set",
            commandId: CommandId.make("cmd:reselect-chan-b"),
            threadId,
            modelSelection: { instanceId: piInstanceId, model: "chan-b/model-b" },
          });
          yield* worker.drain(20);

          const afterReselect = yield* orchestrator.getThreadProjection(threadId);
          const reboundTurn2 = afterReselect.runs.find(
            (r) => r.userMessageId === MessageId.make("msg:turn2-queued"),
          );
          assert.equal(reboundTurn2?.status, "queued");
          assert.equal(reboundTurn2?.queueHeld, true);
          assert.equal(reboundTurn2?.modelSelection.model, "chan-b/model-b");
          assert.equal(startedTurns.length, 1);

          yield* orchestrator.dispatch({
            type: "queue.resume",
            commandId: CommandId.make("cmd:resume-after-reselect"),
            threadId,
          });
          yield* worker.drain(20);

          assert.equal(startedTurns.length, 2);
          assert.equal(startedTurns[1]?.model, "chan-b/model-b");
          assert.equal(startedTurns[1]?.text, "queued follow-up on chan-a");
        }).pipe(Effect.provide(fullLayer));
      }),
  );
});
