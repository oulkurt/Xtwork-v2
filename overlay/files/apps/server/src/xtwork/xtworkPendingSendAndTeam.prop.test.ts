import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import { FetchHttpClient, HttpBody, HttpClient, HttpClientRequest } from "effect/http";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as Undici from "undici";
import { buildTeamInviteLink } from "../../../../packages/shared/src/xtworkTeam.ts";
import * as ServerRuntimeStartup from "../serverRuntimeStartup.ts";
import { TeamHost } from "./teamHost.ts";
import { makeTeamService } from "./teamService.ts";
import { TeamStore } from "./teamStore.ts";

const testLayer = Layer.mergeAll(NodeServices.layer, FetchHttpClient.layer);
const rawFetch = Undici.fetch as unknown as typeof fetch;

function resolveSeed(fallback: number): number {
  const raw = process.env.XTWORK_PROP_SEED;
  if (raw !== undefined && raw.trim() !== "") {
    const parsed = Number.parseInt(raw, 10);
    if (Number.isFinite(parsed)) return parsed >>> 0;
  }
  return fallback >>> 0;
}

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("pending-send command gate and team concurrency property tests", () => {
  it.effect(
    "property: makeCommandGate preserves refcount conservation and has zero pending->ready TOCTOU across 200 seeded schedules",
    () =>
      Effect.gen(function* () {
        const seed = resolveSeed(0x67001);
        const rng = mulberry32(seed);

        for (let iter = 0; iter < 200; iter += 1) {
          const outcome = Math.floor(rng() * 4);
          const readyBeforeEnqueue = rng() < 0.3;
          const yieldBeforeReady = rng() < 0.5;
          yield* Effect.scoped(
            Effect.gen(function* () {
              const gate = yield* ServerRuntimeStartup.makeCommandGate;
              const key = `t-${iter}:m-${iter}`;
              const otherKey = `t-${iter}:other`;
              const started = yield* Deferred.make<void>();
              const release = yield* Deferred.make<void>();

              if (readyBeforeEnqueue) {
                yield* gate.signalCommandReady;
              }

              const cmdEffect = Deferred.succeed(started, undefined).pipe(
                Effect.andThen(Deferred.await(release)),
                Effect.andThen(
                  outcome === 0
                    ? Effect.succeed("ok")
                    : outcome === 1
                      ? Effect.fail("rejected")
                      : outcome === 2
                        ? Effect.die("defect")
                        : readyBeforeEnqueue
                          ? Effect.never
                          : Effect.interrupt,
                ),
              );

              const fiber = yield* gate
                .enqueueCommand(cmdEffect, { deliveryKey: key })
                .pipe(Effect.forkScoped);

              if (!readyBeforeEnqueue) {
                if (yieldBeforeReady) {
                  yield* Effect.yieldNow;
                }
                yield* gate.signalCommandReady;
              }

              yield* Deferred.await(started);
              assert.isTrue(
                yield* gate.isDeliveryPending(key),
                `seed=${seed} iter=${iter} key dropped to false while in-flight`,
              );
              assert.isFalse(
                yield* gate.isDeliveryPending(otherKey),
                `seed=${seed} iter=${iter} unrelated key reported pending after ready`,
              );

              if (outcome === 3 && readyBeforeEnqueue) {
                yield* Fiber.interrupt(fiber);
              } else {
                yield* Deferred.succeed(release, undefined);
                yield* Fiber.await(fiber);
              }

              assert.isFalse(
                yield* gate.isDeliveryPending(key),
                `seed=${seed} iter=${iter} refcount leaked > 0 after outcome=${outcome}`,
              );
            }),
          );
        }
      }),
  );

  it.effect(
    "property: production resolveMessageDeliveryStatus is linearizable across 100 seeded commit/read interleavings",
    () =>
      Effect.gen(function* () {
        const seed = resolveSeed(0x67002);
        const rng = mulberry32(seed);

        for (let iter = 0; iter < 100; iter += 1) {
          yield* Effect.scoped(
            Effect.gen(function* () {
              const gate = yield* ServerRuntimeStartup.makeCommandGate;
              yield* gate.signalCommandReady;

              const key = `thread-lin:msg-${iter}`;
              const persisted = new Set<string>();
              const injectFullIntervalDuringFirstRead = rng() < 0.6;
              let readCount = 0;

              const dispatchCommit = () =>
                gate.enqueueCommand(
                  Effect.sync(() => {
                    persisted.add(key);
                  }),
                  { deliveryKey: key },
                );

              const hasPersistedMessage = () =>
                Effect.gen(function* () {
                  readCount += 1;
                  const snapshotHas = persisted.has(key);
                  if (readCount === 1 && injectFullIntervalDuringFirstRead && !snapshotHas) {
                    yield* dispatchCommit();
                  }
                  return snapshotHas;
                });

              const status = yield* ServerRuntimeStartup.resolveMessageDeliveryStatus({
                deliveryKey: key,
                isDeliveryPending: gate.isDeliveryPending,
                hasPersistedMessage,
              });
              if (injectFullIntervalDuringFirstRead) {
                assert.notEqual(
                  status,
                  "absent",
                  `seed=${seed} iter=${iter} returned absent for committed message`,
                );
                assert.equal(status, "confirmed");
              } else {
                assert.equal(status, "absent");
              }
              assert.isFalse(yield* gate.isDeliveryPending(key));
            }),
          );
        }
      }),
  );

  it.live("blocks post-revocation submit and profile mutations that were already streaming request bodies", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const http = yield* HttpClient.HttpClient;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "xtwork-prop-revoke-" });
        const store = new TeamStore(path.join(dir, "team.sqlite"));
        const host = new TeamHost({
          store,
          filesDir: path.join(dir, "team-files"),
          bindHost: "127.0.0.1",
          port: 0,
        });
        yield* Effect.addFinalizer(() =>
          Effect.promise(() => host.stop()).pipe(Effect.andThen(Effect.sync(() => store.close()))),
        );

        store.ensureDefaultChannel();
        yield* Effect.promise(() => host.start(0));
        const port = host.getPort();
        const encoder = new TextEncoder();

        const inv1 = store.createInvite({ name: "Alice" });
        const redeemed1 = store.redeemInvite({ code: inv1.code, name: "Alice" });
        assert.isTrue(redeemed1.ok);
        if (!redeemed1.ok) return;

        const submitBody = Stream.make(encoder.encode('{"text":"')).pipe(
          Stream.concat(
            Stream.fromEffect(
              Effect.sleep("20 millis").pipe(
                Effect.andThen(
                  Effect.sync(() => {
                    store.revokeMember(redeemed1.member.id);
                    return encoder.encode('after revocation"}');
                  }),
                ),
              ),
            ),
          ),
        );
        const submitResp = yield* http.execute(
          HttpClientRequest.post(`http://127.0.0.1:${port}/api/team/channels/general/submit`).pipe(
            HttpClientRequest.setHeader("Authorization", `Bearer ${redeemed1.token}`),
            HttpClientRequest.setBody(HttpBody.stream(submitBody, "application/json")),
          ),
        );
        assert.equal(submitResp.status, 401);
        assert.equal(store.listMessagesPage("general").messages.length, 0);

        const inv2 = store.createInvite({ name: "Bob" });
        const redeemed2 = store.redeemInvite({ code: inv2.code, name: "Bob" });
        assert.isTrue(redeemed2.ok);
        if (!redeemed2.ok) return;

        const profileBody = Stream.make(encoder.encode('{"name":"')).pipe(
          Stream.concat(
            Stream.fromEffect(
              Effect.sleep("20 millis").pipe(
                Effect.andThen(
                  Effect.sync(() => {
                    store.revokeMember(redeemed2.member.id);
                    return encoder.encode('RevokedBob"}');
                  }),
                ),
              ),
            ),
          ),
        );
        const profileResp = yield* http.execute(
          HttpClientRequest.post(`http://127.0.0.1:${port}/api/team/me`).pipe(
            HttpClientRequest.setHeader("Authorization", `Bearer ${redeemed2.token}`),
            HttpClientRequest.setBody(HttpBody.stream(profileBody, "application/json")),
          ),
        );
        assert.equal(profileResp.status, 401);
        const bob = store.listMembers(new Set()).find((m) => m.id === redeemed2.member.id);
        assert.equal(bob?.name, "Bob");
      }),
    ).pipe(Effect.provide(testLayer)),
  );

  it.live("prevents slow joinTeam from split-braining with enableHost or overwriting a newer joinTeam", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "xtwork-prop-join-race-" });
        const hostAStore = new TeamStore(path.join(dir, "hostA.sqlite"));
        const hostBStore = new TeamStore(path.join(dir, "hostB.sqlite"));
        const hostA = new TeamHost({
          store: hostAStore,
          filesDir: path.join(dir, "filesA"),
          bindHost: "127.0.0.1",
          port: 0,
        });
        const hostB = new TeamHost({
          store: hostBStore,
          filesDir: path.join(dir, "filesB"),
          bindHost: "127.0.0.1",
          port: 0,
        });
        yield* Effect.addFinalizer(() =>
          Effect.promise(async () => {
            await hostA.stop();
            await hostB.stop();
            hostAStore.close();
            hostBStore.close();
          }),
        );

        hostAStore.updateHostConfig({ teamName: "Team A" });
        hostAStore.ensureDefaultChannel();
        hostBStore.updateHostConfig({ teamName: "Team B" });
        hostBStore.ensureDefaultChannel();
        const { lanUrls: urlsA } = yield* Effect.promise(() => hostA.start(0));
        const { lanUrls: urlsB } = yield* Effect.promise(() => hostB.start(0));

        let releaseSlowJoin!: () => void;
        let markEntered!: () => void;
        const enteredA = new Promise<void>((resolve) => {
          markEntered = resolve;
        });
        const gateA = new Promise<void>((resolve) => {
          releaseSlowJoin = resolve;
        });

        const delayedFetch: typeof fetch = async (input, init) => {
          const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
          if (url.startsWith(urlsA[0]!) && url.endsWith("/api/team/join")) {
            markEntered();
            await gateA;
          }
          return rawFetch(input, init);
        };

        const svc1 = makeTeamService({
          stateDir: path.join(dir, "svc1"),
          bindHost: "127.0.0.1",
          defaultPort: 0,
          clientFetchFn: delayedFetch,
        });
        yield* Effect.addFinalizer(() => Effect.promise(() => svc1.close()));

        const linkA1 = buildTeamInviteLink({ code: hostAStore.createInvite().code, lanUrls: urlsA, relayUrl: null });
        const slowJoin = svc1.joinTeam({ inviteLink: linkA1, name: "Member" }).then(
          () => "ok",
          (err) => (err as { code?: string }).code ?? "err",
        );
        yield* Effect.promise(() => enteredA);
        yield* Effect.promise(() => svc1.enableHost({ teamName: "MyHost" }));
        releaseSlowJoin();
        const slowOutcome = yield* Effect.promise(() => slowJoin);
        assert.equal(slowOutcome, "JOIN_SUPERSEDED");
        assert.equal(svc1.getStatus().mode, "host");
        assert.equal(svc1.getStatus().client, null);

        let markEntered2!: () => void;
        const enteredA2 = new Promise<void>((resolve) => {
          markEntered2 = resolve;
        });
        let releaseSlowJoin2!: () => void;
        const gateA2 = new Promise<void>((resolve) => {
          releaseSlowJoin2 = resolve;
        });
        const delayedFetch2: typeof fetch = async (input, init) => {
          const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
          if (url.startsWith(urlsA[0]!) && url.endsWith("/api/team/join")) {
            markEntered2();
            await gateA2;
          }
          return rawFetch(input, init);
        };

        const svc2 = makeTeamService({
          stateDir: path.join(dir, "svc2"),
          bindHost: "127.0.0.1",
          defaultPort: 0,
          clientFetchFn: delayedFetch2,
        });
        yield* Effect.addFinalizer(() => Effect.promise(() => svc2.close()));

        const linkA2 = buildTeamInviteLink({ code: hostAStore.createInvite().code, lanUrls: urlsA, relayUrl: null });
        const linkB = buildTeamInviteLink({ code: hostBStore.createInvite().code, lanUrls: urlsB, relayUrl: null });
        const slowJoinA = svc2.joinTeam({ inviteLink: linkA2, name: "Member" }).then(
          () => "ok",
          (err) => (err as { code?: string }).code ?? "err",
        );
        yield* Effect.promise(() => enteredA2);
        yield* Effect.promise(() => svc2.joinTeam({ inviteLink: linkB, name: "Member" }));
        releaseSlowJoin2();
        const outcomeA = yield* Effect.promise(() => slowJoinA);
        assert.equal(outcomeA, "JOIN_SUPERSEDED");
        assert.equal(svc2.getStatus().mode, "member");
        assert.equal(svc2.getStatus().client?.teamName, "Team B");
      }),
    ).pipe(Effect.provide(testLayer)),
  );

  it.live("closes newly bound listeners when stop or disableHost races with startup", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "xtwork-prop-host-stop-" });

        const store = new TeamStore(path.join(dir, "host.sqlite"));
        const host = new TeamHost({
          store,
          filesDir: path.join(dir, "files"),
          bindHost: "127.0.0.1",
          port: 0,
        });
        yield* Effect.addFinalizer(() =>
          Effect.promise(() => host.stop()).pipe(Effect.andThen(Effect.sync(() => store.close()))),
        );

        for (let iter = 0; iter < 15; iter += 1) {
          const startPromise = host.start(0).then(
            (res) => ({ ok: true as const, res }),
            (err) => ({ ok: false as const, err }),
          );
          const stopPromise = host.stop();
          const [startOutcome] = yield* Effect.promise(() => Promise.all([startPromise, stopPromise]));
          assert.isFalse(host.isRunning(), `iter=${iter} host still running after concurrent stop`);
          assert.equal(host.getLanUrls().length, 0);
          if (startOutcome.ok) {
            const probe = yield* Effect.promise(() =>
              rawFetch(`http://127.0.0.1:${startOutcome.res.port}/api/team/ping`).then(
                () => "reachable",
                () => "closed",
              ),
            );
            assert.equal(probe, "closed", `iter=${iter} leaked active listener on port ${startOutcome.res.port}`);
          }
        }

        const svc = makeTeamService({
          stateDir: path.join(dir, "svc"),
          bindHost: "127.0.0.1",
          defaultPort: 0,
        });
        yield* Effect.addFinalizer(() => Effect.promise(() => svc.close()));

        for (let iter = 0; iter < 10; iter += 1) {
          const enablePromise = svc.enableHost({ teamName: `Race ${iter}` }).then(
            (status) => ({ ok: true as const, status }),
            (err) => ({ ok: false as const, err }),
          );
          const disablePromise = svc.disableHost();
          const [, disabledStatus] = yield* Effect.promise(() =>
            Promise.all([enablePromise, disablePromise]),
          );
          assert.equal(disabledStatus.mode, "none");
          assert.equal(svc.getStatus().mode, "none");
          assert.equal(svc.getStatus().host, null);
        }
      }),
    ).pipe(Effect.provide(testLayer)),
  );
});
