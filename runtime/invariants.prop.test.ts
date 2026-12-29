import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { COMPANY_INVITATION } from "../overlay/files/apps/server/src/xtwork/companyAccess.ts";
import { ChannelManager, type GatewayCoordinator } from "./channelManager.ts";
import { COMPANY_SECRET_REF } from "./companyAuth.ts";
import { COMPANY_CHANNEL_ID } from "./gateway.ts";
import { redactSecretsFromText } from "./oauthLoginFlows.ts";
import { memorySecrets, type SecretStore } from "./secretStore.ts";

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

function pick<T>(rng: () => number, items: readonly T[]): T {
  return items[Math.floor(rng() * items.length)]!;
}

function randomAlnumToken(rng: () => number, len: number): string {
  const chars = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_";
  let out = "";
  for (let i = 0; i < len; i += 1) {
    out += chars[Math.floor(rng() * chars.length)]!;
  }
  return out;
}

function randomToken(rng: () => number, len: number): string {
  const chars = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-";
  let out = "";
  for (let i = 0; i < len; i += 1) {
    out += chars[Math.floor(rng() * chars.length)]!;
  }
  return out;
}

function createFakeGateway(): GatewayCoordinator {
  let revision = 0;
  return {
    updateChannels: async () => {
      revision += 1;
      return { revision, defaultModelSlug: null, zeroChannelState: true };
    },
    getCatalogRevision: () => revision,
    getDefaultModelSlug: () => null,
    isZeroChannelState: () => true,
  };
}

describe("runtime invariants property tests", () => {
  it("property: redactSecretsFromText is idempotent and leaves zero canary secret leaks", () => {
    const seed = resolveSeed(0x62001);
    const rng = mulberry32(seed);

    for (let iter = 0; iter < 300; iter += 1) {
      const sk = `sk-${randomAlnumToken(rng, 6)}-${randomAlnumToken(rng, 6 + Math.floor(rng() * 12))}`;
      const gh = `${pick(rng, ["ghp_", "gho_", "ghu_", "ghs_"])}${randomAlnumToken(rng, 16)}`;
      const bearer = randomToken(rng, 18);
      const kvVal = randomToken(rng, 14);
      const extra = `extra_${randomToken(rng, 10)}`;
      const keyName = pick(rng, ["access_token", "refresh_token", "api_key", "x-api-key", "secret", "token"]);

      const text = [
        `Authorization: Bearer ${bearer}`,
        `provider key ${sk}`,
        `github ${gh}`,
        `${keyName}=${kvVal}&other=ok`,
        `{"${keyName}":"${kvVal}","msg":"failed ${extra}"}`,
        `tid=${extra}; exp=999`,
      ].join("\n");

      const once = redactSecretsFromText(text, [extra]);
      const twice = redactSecretsFromText(once, [extra]);

      assert.equal(twice, once, `seed=${seed} iter=${iter} redaction not idempotent`);
      for (const secret of [sk, gh, bearer, kvVal, extra]) {
        assert.equal(
          once.includes(secret),
          false,
          `seed=${seed} iter=${iter} leaked secret ${secret} in ${once}`,
        );
      }
    }
  });

  it("property: logoutCompany and startCompanyLogin maintain mutual exclusion without deadlocking", async (t) => {
    const seed = resolveSeed(0x62002);
    const rng = mulberry32(seed);
    const baseDir = await mkdtemp(join(tmpdir(), "xtwork-prop-auth-"));
    t.after(() => rm(baseDir, { recursive: true, force: true }));

    for (let iter = 0; iter < 25; iter += 1) {
      const dataDir = join(baseDir, `case-${iter}`);
      const inner = memorySecrets();
      const deleteDelayMs = Math.floor(rng() * 4);
      const delayedStore: SecretStore = {
        get: (ref) => inner.get(ref),
        read: inner.read ? (ref) => inner.read!(ref) : undefined,
        set: (ref, value) => inner.set(ref, value),
        delete: async (ref) => {
          await new Promise((resolve) => setTimeout(resolve, deleteDelayMs));
          await inner.delete(ref);
        },
      };

      const port = 49300 + iter;
      const manager = new ChannelManager({
        dataDir,
        secretStore: delayedStore,
        gateway: createFakeGateway(),
        companyAuthOptions: {
          issuer: "https://auth.example.com",
          apiBase: "https://api.example.com",
          redirectUri: `http://127.0.0.1:${port}/callback`,
          openBrowser: () => undefined,
          validateUrl: () => undefined,
          fetchImpl: async () =>
            new Response(
              JSON.stringify({
                authorization_endpoint: "https://auth.example.com/auth",
                token_endpoint: "https://auth.example.com/token",
              }),
              { status: 200, headers: { "Content-Type": "application/json" } },
            ),
        },
      });

      await manager.initialize();
      try {
        await manager.claimCompanyAccess(COMPANY_INVITATION);
        assert.equal(manager.companyAccess.isEligible(), true);

        const logoutFirst = rng() < 0.5;
        const pLogout = logoutFirst
          ? manager.logoutCompany().then(
              () => ({ ok: true as const }),
              (err) => ({ ok: false as const, err }),
            )
          : undefined;
        const pLogin = manager.startCompanyLogin().then(
          (res) => ({ ok: true as const, res }),
          (err) => ({ ok: false as const, err }),
        );
        const pLogout2 = logoutFirst
          ? pLogout!
          : manager.logoutCompany().then(
              () => ({ ok: true as const }),
              (err) => ({ ok: false as const, err }),
            );

        const [logoutRes, loginRes] = await Promise.all([pLogout2, pLogin]);
        assert.equal(logoutRes.ok, true, `seed=${seed} iter=${iter} logout failed: ${String((logoutRes as { err?: unknown }).err)}`);
        assert.equal(manager.companyAccess.isEligible(), false, `seed=${seed} iter=${iter} companyAccess stayed eligible`);
        const authPhase = manager.companyAuth.getState().phase;
        assert.equal(
          authPhase,
          "signed-out",
          `seed=${seed} iter=${iter} logoutFirst=${logoutFirst} left active login phase=${authPhase} (loginOk=${loginRes.ok})`,
        );
        if (logoutFirst) {
          assert.equal(
            loginRes.ok,
            false,
            `seed=${seed} iter=${iter} startCompanyLogin succeeded after logoutCompany queued first`,
          );
        }
      } finally {
        await manager.close();
      }
    }
  });

  it("regression: already-signed-in startCompanyLogin completes without deadlocking on HTTP 200, 401, and 403", async (t) => {
    const baseDir = await mkdtemp(join(tmpdir(), "xtwork-relogin-deadlock-"));
    t.after(() => rm(baseDir, { recursive: true, force: true }));

    const withTimeout = async <T>(promise: Promise<T>, label: string): Promise<T> => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([
          promise,
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error(`timed out waiting for ${label}`)), 3000);
          }),
        ]);
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    };

    for (const status of [200, 401, 403] as const) {
      const dataDir = join(baseDir, `status-${status}`);
      const secretStore = memorySecrets();
      await secretStore.set(
        COMPANY_SECRET_REF,
        JSON.stringify({
          apiKey: `sk-company-relogin-${status}-abcdef`,
          member: {
            subject: `sub-${status}`,
            name: "测试成员",
            userId: status,
            username: `tester_${status}`,
          },
        }),
      );

      const manager = new ChannelManager({
        dataDir,
        secretStore,
        gateway: createFakeGateway(),
        companyAuthOptions: {
          issuer: "https://auth.example.com",
          apiBase: "https://api.example.com",
          redirectUri: `http://127.0.0.1:${49400 + status}/callback`,
          openBrowser: () => undefined,
          validateUrl: () => undefined,
          fetchImpl: async (input) => {
            const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
            if (url.endsWith("/v1/models")) {
              if (status === 200) {
                return new Response(
                  JSON.stringify({
                    data: [{ id: "deepseek-flash" }, { id: "claude-sonnet-4-6" }],
                  }),
                  { status: 200, headers: { "Content-Type": "application/json" } },
                );
              }
              return new Response(JSON.stringify({ error: "revoked" }), {
                status,
                headers: { "Content-Type": "application/json" },
              });
            }
            return new Response(null, { status: 200 });
          },
        },
      });

      await manager.initialize();
      try {
        assert.equal(manager.companyAuth.isSignedIn(), true);
        assert.equal(manager.companyAccess.isEligible(), true);

        const loginResult = await withTimeout(
          manager.startCompanyLogin(),
          `startCompanyLogin HTTP ${status}`,
        );
        assert.equal(loginResult.authUrl, "");

        if (status === 200) {
          assert.equal(loginResult.state.phase, "signed-in");
          assert.equal(manager.companyAccess.isEligible(), true);
          const teamChannel = manager.listRedacted().find((ch) => ch.id === COMPANY_CHANNEL_ID);
          assert.ok(teamChannel);
          assert.equal(teamChannel.models.length, 2);
        } else {
          assert.equal(loginResult.state.phase, "signed-out");
          assert.equal(manager.companyAccess.isEligible(), false);
          assert.equal(manager.listRedacted().some((ch) => ch.id === COMPANY_CHANNEL_ID), false);
          assert.equal(await secretStore.get(COMPANY_SECRET_REF), undefined);
        }

        const created = await withTimeout(
          manager.createChannel({
            name: `After ${status}`,
            provider: "openai",
            baseUrl: "https://api.openai.com/v1",
            apiKey: `sk-after-${status}-12345678`,
          }),
          `createChannel after HTTP ${status}`,
        );
        const updated = await withTimeout(
          manager.updateChannel(created.id, { name: `Updated ${status}` }),
          `updateChannel after HTTP ${status}`,
        );
        assert.equal(updated.name, `Updated ${status}`);
        await withTimeout(
          manager.deleteChannel(created.id),
          `deleteChannel after HTTP ${status}`,
        );

        if (status === 200) {
          const afterLogout = await withTimeout(
            manager.logoutCompany(),
            "logoutCompany after HTTP 200",
          );
          assert.equal(afterLogout.companyAuth.phase, "signed-out");
          assert.equal(afterLogout.companyAccess.eligible, false);
        } else {
          const reclaimed = await withTimeout(
            manager.claimCompanyAccess(COMPANY_INVITATION),
            `claimCompanyAccess after HTTP ${status}`,
          );
          assert.equal(reclaimed.accepted, true);
        }
      } finally {
        await manager.close();
      }
    }
  });
});
