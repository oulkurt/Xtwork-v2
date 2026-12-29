// @effect-diagnostics nodeBuiltinImport:off globalTimers:off globalFetch:off
import { mkdtempSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { buildTeamInviteLink } from "../../../../packages/shared/src/xtworkTeam.ts";
import * as ServerRuntimeStartup from "../serverRuntimeStartup.ts";
import { TeamHost } from "./teamHost.ts";
import { makeTeamService } from "./teamService.ts";
import { TeamStore } from "./teamStore.ts";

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
    "property: getMessageDeliveryStatus protocol is linearizable across 100 seeded commit/read interleavings",
    () =>
      Effect.gen(function* () {
        const seed = resolveSeed(0x67002);
        const rng = mulberry32(seed);

        for (let iter = 0; iter < 100; iter += 1) {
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

          const getMessagesById = () =>
            Effect.gen(function* () {
              readCount += 1;
              const snapshotHas = persisted.has(key);
              if (readCount === 1 && injectFullIntervalDuringFirstRead && !snapshotHas) {
                yield* dispatchCommit();
              }
              return snapshotHas;
            });

          const probe = Effect.gen(function* () {
            const pendingBefore = yield* gate.isDeliveryPending(key);
            if (yield* getMessagesById()) {
              return "confirmed" as const;
            }
            if (pendingBefore || (yield* gate.isDeliveryPending(key))) {
              return "pending" as const;
            }
            if (yield* getMessagesById()) {
              return "confirmed" as const;
            }
            return "absent" as const;
          });

          const status = yield* probe;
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
        }
      }),
  );

  it("blocks post-revocation submit and profile mutations that were already streaming request bodies", async () => {
    const dir = mkdtempSync(join(tmpdir(), "xtwork-prop-revoke-"));
    const store = new TeamStore(join(dir, "team.sqlite"));
    const host = new TeamHost({
      store,
      filesDir: join(dir, "team-files"),
      bindHost: "127.0.0.1",
      port: 0,
    });
    try {
      store.ensureDefaultChannel();
      await host.start(0);
      const port = host.getPort();
      const inv1 = store.createInvite({ name: "Alice" });
      const redeemed1 = store.redeemInvite({ code: inv1.code, name: "Alice" });
      assert.isTrue(redeemed1.ok);
      if (!redeemed1.ok) return;

      const submitStatus = await new Promise<number>((resolve, reject) => {
        const req = httpRequest(
          {
            hostname: "127.0.0.1",
            port,
            path: "/api/team/channels/general/submit",
            method: "POST",
            headers: {
              Authorization: `Bearer ${redeemed1.token}`,
              "Content-Type": "application/json",
            },
          },
          (res) => {
            res.resume();
            res.on("end", () => resolve(res.statusCode ?? 0));
          },
        );
        let timer: ReturnType<typeof setTimeout> | undefined;
        req.on("error", (err) => {
          if (timer !== undefined) clearTimeout(timer);
          reject(err);
        });
        req.write('{"text":"');
        timer = setTimeout(() => {
          store.revokeMember(redeemed1.member.id);
          req.end('after revocation"}');
        }, 20);
      });
      assert.equal(submitStatus, 401);
      assert.equal(store.listMessagesPage("general").messages.length, 0);

      const inv2 = store.createInvite({ name: "Bob" });
      const redeemed2 = store.redeemInvite({ code: inv2.code, name: "Bob" });
      assert.isTrue(redeemed2.ok);
      if (!redeemed2.ok) return;

      const profileStatus = await new Promise<number>((resolve, reject) => {
        const req = httpRequest(
          {
            hostname: "127.0.0.1",
            port,
            path: "/api/team/me",
            method: "POST",
            headers: {
              Authorization: `Bearer ${redeemed2.token}`,
              "Content-Type": "application/json",
            },
          },
          (res) => {
            res.resume();
            res.on("end", () => resolve(res.statusCode ?? 0));
          },
        );
        let timer: ReturnType<typeof setTimeout> | undefined;
        req.on("error", (err) => {
          if (timer !== undefined) clearTimeout(timer);
          reject(err);
        });
        req.write('{"name":"');
        timer = setTimeout(() => {
          store.revokeMember(redeemed2.member.id);
          req.end('RevokedBob"}');
        }, 20);
      });
      assert.equal(profileStatus, 401);
      const bob = store.listMembers(new Set()).find((m) => m.id === redeemed2.member.id);
      assert.equal(bob?.name, "Bob");
    } finally {
      await host.stop();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("prevents slow joinTeam from split-braining with enableHost or overwriting a newer joinTeam", async () => {
    const dir = mkdtempSync(join(tmpdir(), "xtwork-prop-join-race-"));
    const hostAStore = new TeamStore(join(dir, "hostA.sqlite"));
    const hostBStore = new TeamStore(join(dir, "hostB.sqlite"));
    const hostA = new TeamHost({
      store: hostAStore,
      filesDir: join(dir, "filesA"),
      bindHost: "127.0.0.1",
      port: 0,
    });
    const hostB = new TeamHost({
      store: hostBStore,
      filesDir: join(dir, "filesB"),
      bindHost: "127.0.0.1",
      port: 0,
    });

    try {
      hostAStore.updateHostConfig({ teamName: "Team A" });
      hostAStore.ensureDefaultChannel();
      hostBStore.updateHostConfig({ teamName: "Team B" });
      hostBStore.ensureDefaultChannel();
      const { lanUrls: urlsA } = await hostA.start(0);
      const { lanUrls: urlsB } = await hostB.start(0);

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
        return globalThis.fetch(input, init);
      };

      const svc1 = makeTeamService({
        stateDir: join(dir, "svc1"),
        bindHost: "127.0.0.1",
        defaultPort: 0,
        clientFetchFn: delayedFetch,
      });
      try {
        const linkA1 = buildTeamInviteLink({ code: hostAStore.createInvite().code, lanUrls: urlsA, relayUrl: null });
        const slowJoin = svc1.joinTeam({ inviteLink: linkA1, name: "Member" }).then(
          () => "ok",
          (err) => (err as { code?: string }).code ?? "err",
        );
        await enteredA;
        await svc1.enableHost({ teamName: "MyHost" });
        releaseSlowJoin();
        const slowOutcome = await slowJoin;
        assert.equal(slowOutcome, "JOIN_SUPERSEDED");
        assert.equal(svc1.getStatus().mode, "host");
        assert.equal(svc1.getStatus().client, null);
      } finally {
        await svc1.close();
      }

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
        return globalThis.fetch(input, init);
      };

      const svc2 = makeTeamService({
        stateDir: join(dir, "svc2"),
        bindHost: "127.0.0.1",
        defaultPort: 0,
        clientFetchFn: delayedFetch2,
      });
      try {
        const linkA2 = buildTeamInviteLink({ code: hostAStore.createInvite().code, lanUrls: urlsA, relayUrl: null });
        const linkB = buildTeamInviteLink({ code: hostBStore.createInvite().code, lanUrls: urlsB, relayUrl: null });
        const slowJoinA = svc2.joinTeam({ inviteLink: linkA2, name: "Member" }).then(
          () => "ok",
          (err) => (err as { code?: string }).code ?? "err",
        );
        await enteredA2;
        await svc2.joinTeam({ inviteLink: linkB, name: "Member" });
        releaseSlowJoin2();
        const outcomeA = await slowJoinA;
        assert.equal(outcomeA, "JOIN_SUPERSEDED");
        assert.equal(svc2.getStatus().mode, "member");
        assert.equal(svc2.getStatus().client?.teamName, "Team B");
      } finally {
        await svc2.close();
      }
    } finally {
      await hostA.stop();
      await hostB.stop();
      hostAStore.close();
      hostBStore.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
