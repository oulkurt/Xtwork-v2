import { assert, describe, it } from "@effect/vitest";
import {
  AuthOrchestrationReadScope,
  MessageId,
  ORCHESTRATION_V2_WS_METHODS,
  ThreadId,
  WsRpcGroup,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as RpcTest from "effect/rpc/RpcTest";

import * as RpcAuthorization from "../auth/RpcAuthorization.ts";
import * as ServerRuntimeStartup from "../serverRuntimeStartup.ts";

describe("pending send delivery status tracking", () => {
  it.effect(
    "reports pending globally before startup readiness, then isolates per deliveryKey even while unrelated queued commands are still running",
    () =>
      Effect.gen(function* () {
        const gate = yield* ServerRuntimeStartup.makeCommandGate;
        const releaseMatching = yield* Deferred.make<void>();
        const startedMatching = yield* Deferred.make<void>();
        const releaseUnrelated = yield* Deferred.make<void>();
        const startedUnrelated = yield* Deferred.make<void>();
        const matchingKey = "thread-1:msg-1";
        const otherKey = "thread-other:msg-other";

        assert.isTrue(yield* gate.isDeliveryPending(matchingKey));
        assert.isTrue(yield* gate.isDeliveryPending(otherKey));

        const unrelatedFiber = yield* gate
          .enqueueCommand(
            Deferred.succeed(startedUnrelated, undefined).pipe(
              Effect.andThen(Deferred.await(releaseUnrelated)),
              Effect.as("unrelated-done"),
            ),
          )
          .pipe(Effect.forkScoped);

        yield* Effect.yieldNow;

        const matchingFiber = yield* gate
          .enqueueCommand(
            Deferred.succeed(startedMatching, undefined).pipe(
              Effect.andThen(Deferred.await(releaseMatching)),
              Effect.as("matching-done"),
            ),
            { deliveryKey: matchingKey },
          )
          .pipe(Effect.forkScoped);

        yield* Effect.yieldNow;
        yield* gate.signalCommandReady;
        yield* Deferred.await(startedUnrelated);

        assert.isTrue(yield* gate.isDeliveryPending(matchingKey));
        assert.isFalse(yield* gate.isDeliveryPending(otherKey));

        yield* Deferred.succeed(releaseUnrelated, undefined);
        assert.equal(yield* Fiber.join(unrelatedFiber), "unrelated-done");

        yield* Deferred.await(startedMatching);
        assert.isTrue(yield* gate.isDeliveryPending(matchingKey));
        assert.isFalse(yield* gate.isDeliveryPending(otherKey));

        yield* Deferred.succeed(releaseMatching, undefined);
        assert.equal(yield* Fiber.join(matchingFiber), "matching-done");

        assert.isFalse(yield* gate.isDeliveryPending(matchingKey));
        assert.isFalse(yield* gate.isDeliveryPending(otherKey));
      }),
  );

  it.effect(
    "tracks in-flight delivery keys with refcounting and cleans up on failure, defect, interruption, and startup failure",
    () =>
      Effect.gen(function* () {
        const gate = yield* ServerRuntimeStartup.makeCommandGate;
        yield* gate.signalCommandReady;

        const keyA = "thread-a:msg-a";
        const keyB = "thread-b:msg-b";
        const started1 = yield* Deferred.make<void>();
        const started2 = yield* Deferred.make<void>();
        const release1 = yield* Deferred.make<void>();
        const release2 = yield* Deferred.make<void>();

        const fiber1 = yield* gate
          .enqueueCommand(
            Deferred.succeed(started1, undefined).pipe(
              Effect.andThen(Deferred.await(release1)),
            ),
            { deliveryKey: keyA },
          )
          .pipe(Effect.forkScoped);
        const fiber2 = yield* gate
          .enqueueCommand(
            Deferred.succeed(started2, undefined).pipe(
              Effect.andThen(Deferred.await(release2)),
            ),
            { deliveryKey: keyA },
          )
          .pipe(Effect.forkScoped);

        yield* Deferred.await(started1);
        yield* Deferred.await(started2);
        assert.isTrue(yield* gate.isDeliveryPending(keyA));
        assert.isFalse(yield* gate.isDeliveryPending(keyB));

        yield* Deferred.succeed(release1, undefined);
        yield* Fiber.join(fiber1);
        assert.isTrue(yield* gate.isDeliveryPending(keyA));

        yield* Deferred.succeed(release2, undefined);
        yield* Fiber.join(fiber2);
        assert.isFalse(yield* gate.isDeliveryPending(keyA));

        const failedExit = yield* gate
          .enqueueCommand(Effect.fail("dispatch-rejected"), { deliveryKey: keyA })
          .pipe(Effect.exit);
        assert.isTrue(Exit.isFailure(failedExit));
        assert.isFalse(yield* gate.isDeliveryPending(keyA));

        const defectExit = yield* gate
          .enqueueCommand(Effect.die("unexpected-defect"), { deliveryKey: keyA })
          .pipe(Effect.exit);
        assert.isTrue(Exit.isFailure(defectExit));
        assert.isFalse(yield* gate.isDeliveryPending(keyA));

        const interruptStarted = yield* Deferred.make<void>();
        const interruptedFiber = yield* gate
          .enqueueCommand(
            Deferred.succeed(interruptStarted, undefined).pipe(Effect.andThen(Effect.never)),
            { deliveryKey: keyB },
          )
          .pipe(Effect.forkScoped);
        yield* Deferred.await(interruptStarted);
        assert.isTrue(yield* gate.isDeliveryPending(keyB));
        yield* Fiber.interrupt(interruptedFiber);
        assert.isFalse(yield* gate.isDeliveryPending(keyB));

        const failingGate = yield* ServerRuntimeStartup.makeCommandGate;
        const queuedOnFail = yield* failingGate
          .enqueueCommand(Effect.succeed("never"), { deliveryKey: keyA })
          .pipe(Effect.forkScoped);
        yield* Effect.yieldNow;
        yield* failingGate.failCommandReady(
          new ServerRuntimeStartup.ServerRuntimeStartupError({
            mode: "web",
            host: "127.0.0.1",
            port: 3773,
            cause: new Error("startup aborted"),
          }),
        );
        const startupFailExit = yield* Fiber.join(queuedOnFail).pipe(Effect.exit);
        assert.isTrue(Exit.isFailure(startupFailExit));
        assert.isFalse(yield* failingGate.isDeliveryPending(keyA));
      }),
  );

  it.effect("requires orchestration read scope for getMessageDeliveryStatus RPC", () =>
    Effect.gen(function* () {
      const group = WsRpcGroup.omit(
        ...[...WsRpcGroup.requests.keys()].filter(
          (
            tag,
          ): tag is Exclude<
            keyof typeof RpcAuthorization.RPC_REQUIRED_SCOPES,
            typeof ORCHESTRATION_V2_WS_METHODS.getMessageDeliveryStatus
          > => tag !== ORCHESTRATION_V2_WS_METHODS.getMessageDeliveryStatus,
        ),
      );
      let handled = 0;
      const handler = group.toLayerHandler(
        ORCHESTRATION_V2_WS_METHODS.getMessageDeliveryStatus,
        () =>
          Effect.sync(() => {
            handled += 1;
            return { status: "absent" as const };
          }),
      );
      const denied = yield* RpcTest.makeClient(group).pipe(
        Effect.provide(Layer.merge(handler, RpcAuthorization.layer([]))),
      );
      const payload = {
        threadId: ThreadId.make("thread-auth"),
        messageId: MessageId.make("msg-auth"),
      };
      const error = yield* denied[ORCHESTRATION_V2_WS_METHODS.getMessageDeliveryStatus](
        payload,
      ).pipe(Effect.flip);
      assert.equal(error._tag, "EnvironmentAuthorizationError");
      assert.equal(handled, 0);

      const allowed = yield* RpcTest.makeClient(group).pipe(
        Effect.provide(
          Layer.merge(handler, RpcAuthorization.layer([AuthOrchestrationReadScope])),
        ),
      );
      assert.deepStrictEqual(
        yield* allowed[ORCHESTRATION_V2_WS_METHODS.getMessageDeliveryStatus](payload),
        { status: "absent" },
      );
      assert.equal(handled, 1);
    }),
  );
});
