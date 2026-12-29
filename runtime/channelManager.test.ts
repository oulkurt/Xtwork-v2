import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { generateKeyPairSync, sign as cryptoSign } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  COMPANY_ACCESS_REQUIRED_CODE,
  COMPANY_INVITATION,
} from "../overlay/files/apps/server/src/xtwork/companyAccess.ts";
import { ChannelManager, type GatewayCoordinator } from "./channelManager.ts";
import {
  COMPANY_CHANNEL_ID,
  COMPANY_DEFAULT_MODEL_ID,
  selectMixCandidates,
  startBundledPi,
  type GatewayChannelConfig,
} from "./gateway.ts";
import { queryApiKeyPlanQuota } from "./oauthLoginFlows.ts";
import { createCodexPlaceholderJwt, isCopilotModelPermitted } from "./oauthProxy.ts";
import { compileChannelToGatewayConfig } from "./providerCatalog.ts";
import {
  memorySecrets,
  SecretStoreUnavailableError,
  type SecretStore,
} from "./secretStore.ts";

async function startStubServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<{ readonly url: string; readonly close: () => Promise<void> }> {
  const server: Server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("failed to bind stub server");
  return {
    url: `http://127.0.0.1:${addr.port}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}

function createFakeGateway(): {
  readonly coordinator: GatewayCoordinator;
  readonly updates: GatewayChannelConfig[][];
} {
  let revision = 0;
  let defaultModelSlug: string | null = null;
  let zeroChannelState = true;
  const updates: GatewayChannelConfig[][] = [];

  return {
    updates,
    coordinator: {
      updateChannels: async (nextChannels) => {
        revision += 1;
        updates.push([...nextChannels]);
        const enabledModels: string[] = [];
        for (const ch of nextChannels) {
          if (!ch.enabled) continue;
          for (const m of ch.models) {
            if (m.enabled) enabledModels.push(`${ch.id}/${m.id}`);
          }
        }
        const preferredCompany = `${COMPANY_CHANNEL_ID}/${COMPANY_DEFAULT_MODEL_ID}`;
        defaultModelSlug = enabledModels.includes(preferredCompany)
          ? preferredCompany
          : (enabledModels[0] ?? null);
        zeroChannelState = defaultModelSlug === null;
        return { revision, defaultModelSlug, zeroChannelState };
      },
      getCatalogRevision: () => revision,
      getDefaultModelSlug: () => defaultModelSlug,
      isZeroChannelState: () => zeroChannelState,
    },
  };
}

function createDeleteFailingSecretStore(inner: SecretStore, failRef: string): SecretStore {
  return {
    get: (ref) => inner.get(ref),
    read: inner.read ? (ref) => inner.read!(ref) : undefined,
    set: (ref, value) => inner.set(ref, value),
    delete: async (ref) => {
      if (ref === failRef) {
        throw new SecretStoreUnavailableError("SECRET_ACCESS_DENIED", "keychain delete denied");
      }
      await inner.delete(ref);
    },
  };
}

function signTestJwt(
  payload: Record<string, unknown>,
  privateKey: ReturnType<typeof generateKeyPairSync>["privateKey"],
  kid: string,
): string {
  const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT", kid })).toString("base64url");
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const sig = cryptoSign("RSA-SHA256", Buffer.from(`${header}.${body}`), privateKey).toString(
    "base64url",
  );
  return `${header}.${body}.${sig}`;
}

describe("ChannelManager & Gateway/Live-Pi Coordinator (ADR-012 §2, §3.1–§3.4)", () => {
  it("restricts plugin rotation to its own target, preserves user settings and yields to manual keys", async (t) => {
    const dataDir = await mkdtemp(join(tmpdir(), "xtwork-plugin-channel-"));
    t.after(() => rm(dataDir, { recursive: true, force: true }));
    const secretStore = memorySecrets();
    const gateway = createFakeGateway().coordinator;
    const scope = { baseUrl: "https://models.example.com/v1", models: ["chat-1"] };
    const id = "plugin-auth";
    const first = new ChannelManager({ dataDir, secretStore, gateway });
    await first.initialize();
    try {
      await assert.rejects(first.upsertPluginChannel("auth", scope, "old", "2000-01-01T00:00:00Z"));
      assert.deepEqual(first.listRedacted(), []);
      assert.deepEqual(await first.upsertPluginChannel("auth", scope, "first"), { channelId: id });
      await first.updateChannel(id, { enabled: false, name: "用户停用的渠道" });
    } finally {
      await first.close();
    }
    const manager = new ChannelManager({ dataDir, secretStore, gateway });
    await manager.initialize();
    try {
      const write = (key: string) => manager.upsertPluginChannel("auth", scope, key);
      await assert.rejects(manager.upsertPluginChannel("auth", {
        ...scope, baseUrl: "https://other.example.com",
      }, "wrong"));
      assert.equal(await secretStore.get("channel:" + id), "first");
      await Promise.all([write("second"), write("third")]);
      const channels = manager.listRedacted();
      assert.equal(channels.length, 1);
      assert.equal(channels[0]?.enabled, false);
      assert.equal(channels[0]?.name, "用户停用的渠道");
      assert.equal(await secretStore.get("channel:" + id), undefined);
      await manager.updateChannel(id, { apiKey: "manual" });
      await assert.rejects(write("overwrite"));
      const disk = JSON.parse(await readFile(manager.channelsFilePath, "utf8"));
      assert.equal(await secretStore.get(disk.channels[0].secretRef), "manual");
      await manager.createChannel({
        id: "plugin-other", name: "Manual", apiKey: "original", provider: "custom", baseUrl: scope.baseUrl,
      });
      await assert.rejects(manager.upsertPluginChannel("other", scope, "collision"));
      assert.equal(await secretStore.get("channel:plugin-other"), "original");
    } finally {
      await manager.close();
    }
  });

  it("rolls back plugin keys and metadata if the gateway rejects creation or rotation", async (t) => {
    const dataDir = await mkdtemp(join(tmpdir(), "xtwork-plugin-rollback-"));
    t.after(() => rm(dataDir, { recursive: true, force: true }));
    const secretStore = memorySecrets();
    const { coordinator } = createFakeGateway();
    let fail = false;
    const manager = new ChannelManager({
      dataDir, secretStore,
      gateway: {
        ...coordinator,
        updateChannels: async (channels) => {
          if (fail) throw new Error("sync failed");
          return coordinator.updateChannels(channels);
        },
      },
    });
    await manager.initialize();
    try {
      const write = (key: string) => manager.upsertPluginChannel(
        "auth", { baseUrl: "https://models.example.com/v1", models: ["chat-1"] }, key,
      );
      fail = true;
      await assert.rejects(write("first"), /sync failed/);
      assert.equal(await secretStore.get("channel:plugin-auth"), undefined);
      assert.deepEqual(JSON.parse(await readFile(manager.channelsFilePath, "utf8")).channels, []);
      fail = false;
      await write("working");
      const before = await readFile(manager.channelsFilePath, "utf8");
      fail = true;
      await assert.rejects(write("replacement"), /sync failed/);
      assert.equal(await readFile(manager.channelsFilePath, "utf8"), before);
      assert.equal(await secretStore.get("channel:plugin-auth"), "working");
    } finally {
      await manager.close();
    }
  });

  it("persists redacted channels.json (0600) with ZERO secrets, supports CRUD, and enforces verified-delete-first on failure", async () => {
    const dir = await mkdtemp(join(tmpdir(), "xtwork-chmgr-crud-"));
    try {
      const innerSecrets = memorySecrets();
      let failDeleteRef = "";
      const secretStore: SecretStore = {
        get: (ref) => innerSecrets.get(ref),
        read: innerSecrets.read ? (ref) => innerSecrets.read!(ref) : undefined,
        set: (ref, val) => innerSecrets.set(ref, val),
        delete: async (ref) => {
          if (failDeleteRef && ref === failDeleteRef) {
            throw new SecretStoreUnavailableError("SECRET_ACCESS_DENIED", "simulated keychain denial");
          }
          await innerSecrets.delete(ref);
        },
      };
      const fakeGateway = createFakeGateway();
      const catalogEvents: Array<{
        revision: number;
        defaultModelSlug: string | null;
        enabledModelSlugs: readonly string[];
      }> = [];

      const manager = new ChannelManager({
        dataDir: dir,
        secretStore,
        gateway: fakeGateway.coordinator,
        onCatalogChanged: (evt) => {
          catalogEvents.push({
            revision: evt.revision,
            defaultModelSlug: evt.defaultModelSlug,
            enabledModelSlugs: evt.enabledModelSlugs,
          });
        },
      });

      const initial = await manager.initialize();
      assert.equal(initial.zeroChannelState, true);
      assert.equal(initial.channels.length, 0);

      // Create Anthropic channel with secret
      const created = await manager.createChannel({
        name: "My Claude",
        provider: "anthropic",
        baseUrl: "https://api.anthropic.com",
        apiKey: "sk-ant-super-secret-value-999999",
        mixEnabled: true,
        models: [
          { id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6", enabled: true },
          { id: "claude-opus-4-6", name: "Claude Opus 4.6", enabled: false },
        ],
      });
      assert.equal(created.hasCredentials, true);
      assert.equal(created.isTeamChannel, false);
      assert.equal(created.mixEnabled, true);
      assert.equal("apiKey" in (created as unknown as Record<string, unknown>), false);
      assert.equal(manager.getState().zeroChannelState, false);
      assert.equal(manager.getState().defaultModelSlug, `${created.id}/claude-sonnet-4-6`);

      // Verify channels.json permissions (0600) and ZERO secret leakage on disk!
      const rawFile = await readFile(manager.channelsFilePath, "utf8");
      if (process.platform !== "win32") {
        const fileStat = await stat(manager.channelsFilePath);
        assert.equal(fileStat.mode & 0o777, 0o600);
      }
      assert.equal(rawFile.includes("sk-ant-super-secret-value-999999"), false);
      assert.equal(rawFile.includes("apiKey"), false);
      const persisted = JSON.parse(rawFile) as { channels: Array<{ id: string; mixEnabled?: boolean }> };
      assert.equal(persisted.channels.find((channel) => channel.id === created.id)?.mixEnabled, true);
      assert.equal(
        fakeGateway.updates.flat().find((channel) => channel.id === created.id)?.mixEnabled,
        true,
      );
      assert.equal(
        catalogEvents[catalogEvents.length - 1]!.enabledModelSlugs.includes(`${created.id}/mix`),
        false,
      );

      // Update channel without re-sending apiKey -> keeps existing secret in SecretStore
      const updated = await manager.updateChannel(created.id, {
        name: "My Claude Renamed",
        models: [
          { id: "claude-opus-4-6", name: "Claude Opus 4.6", enabled: true },
          { id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6", enabled: true },
        ],
      });
      assert.equal(updated.name, "My Claude Renamed");
      assert.equal(updated.hasCredentials, true);
      assert.equal(updated.mixEnabled, true);
      assert.equal(
        catalogEvents[catalogEvents.length - 1]!.enabledModelSlugs.includes(`${created.id}/mix`),
        true,
      );
      assert.equal(
        selectMixCandidates(
          "openai-completions",
          [
            { id: "claude-sonnet-4.6", enabled: true },
            { id: "gpt-4o", enabled: true },
          ],
          ["claude-sonnet-4.6"],
        ).length,
        1,
      );
      const mixDisabled = await manager.updateChannel(created.id, { mixEnabled: false });
      assert.equal(mixDisabled.mixEnabled, false);
      await manager.updateChannel(created.id, { mixEnabled: true });
      assert.equal(manager.getState().defaultModelSlug, `${created.id}/claude-opus-4-6`);

      // Simulate SecretStore.delete failure -> channel MUST be preserved!
      failDeleteRef = `channel:${created.id}`;
      await assert.rejects(
        () => manager.deleteChannel(created.id),
        /保留当前渠道状态/,
      );
      assert.equal(manager.listRedacted().length, 1);

      // Allow SecretStore.delete -> channel removed & zero-channel state restored
      failDeleteRef = "";
      const afterDelete = await manager.deleteChannel(created.id);
      assert.equal(afterDelete.channels.length, 0);
      assert.equal(afterDelete.zeroChannelState, true);
      assert.equal(afterDelete.defaultModelSlug, null);
      const secretCheck = await innerSecrets.get(`channel:${created.id}`);
      assert.equal(secretCheck, undefined);
      assert.ok(catalogEvents.length >= 3);
      assert.equal(
        catalogEvents.some((event) => event.enabledModelSlugs.includes(`${created.id}/mix`)),
        true,
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("enforces Company Team Channel visibility, immutability, and logout verified-delete-first", async () => {
    const dir = await mkdtemp(join(tmpdir(), "xtwork-chmgr-company-"));
    const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const jwk = publicKey.export({ format: "jwk" });
    const kid = "team-key-1";
    let pendingNonce = "";
    let modelsStatus = 200;
    let grants = [{ id: "deepseek-v4-flash-0731" }, { id: "claude-sonnet-4-6" }];
    let stubBaseUrl = "";

    const stub = await startStubServer(async (req, res) => {
      const url = new URL(req.url ?? "/", stubBaseUrl);
      if (url.pathname === "/keycloak/realms/sci-it/protocol/openid-connect/token") {
        const idToken = signTestJwt(
          {
            iss: `${stubBaseUrl}/keycloak/realms/sci-it`,
            aud: "xiaotong-work",
            azp: "xiaotong-work",
            sub: "sub-001",
            nonce: pendingNonce,
            name: "小明 张",
            given_name: "小明",
            family_name: "张",
            iat: Math.floor(Date.now() / 1000) - 5,
            exp: Math.floor(Date.now() / 1000) + 600,
          },
          privateKey,
          kid,
        );
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ access_token: "kc-at", refresh_token: "kc-rt", id_token: idToken }));
        return;
      }
      if (url.pathname === "/keycloak/realms/sci-it/protocol/openid-connect/certs") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ keys: [{ ...jwk, kid, use: "sig", alg: "RS256" }] }));
        return;
      }
      if (url.pathname === "/api/oauth/exchange/keycloak") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            success: true,
            data: { api_key: "sk-company-secret-888888", user_id: 42, username: "zhangxm" },
          }),
        );
        return;
      }
      if (url.pathname === "/v1/models") {
        res.writeHead(modelsStatus, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ data: grants }));
        return;
      }
      if (url.pathname === "/keycloak/realms/sci-it/protocol/openid-connect/revoke") {
        res.writeHead(200).end();
        return;
      }
      res.writeHead(404).end();
    });
    stubBaseUrl = stub.url;

    const cbPort = 49172;
    const innerSecrets = memorySecrets();
    let failCompanyDelete = false;
    const secretStore = createDeleteFailingSecretStore(innerSecrets, "");
    const controllableSecrets: SecretStore = {
      get: (ref) => secretStore.get(ref),
      read: secretStore.read ? (ref) => secretStore.read!(ref) : undefined,
      set: (ref, val) => secretStore.set(ref, val),
      delete: async (ref) => {
        if (failCompanyDelete) {
          throw new SecretStoreUnavailableError("SECRET_ACCESS_DENIED", "company delete denied");
        }
        await secretStore.delete(ref);
      },
    };
    const fakeGateway = createFakeGateway();

    const manager = new ChannelManager({
      dataDir: dir,
      secretStore: controllableSecrets,
      gateway: fakeGateway.coordinator,
      companyAuthOptions: {
        issuer: `${stubBaseUrl}/keycloak/realms/sci-it`,
        apiBase: stubBaseUrl,
        redirectUri: `http://127.0.0.1:${cbPort}/callback`,
        validateUrl: () => undefined,
      },
    });

    try {
      await manager.initialize();
      assert.equal(manager.listRedacted().some((c) => c.id === COMPANY_CHANNEL_ID), false);
      assert.equal(manager.getState().companyAccess.eligible, false);
      assert.equal(manager.getState().catalog.some((spec) => spec.category === "company"), false);
      await assert.rejects(
        () => manager.startCompanyLogin(),
        (error: Error & { code?: string }) => error.code === COMPANY_ACCESS_REQUIRED_CODE,
      );
      await assert.rejects(
        () => manager.syncCompanyModels(),
        (error: Error & { code?: string }) => error.code === COMPANY_ACCESS_REQUIRED_CODE,
      );

      const badClaim = await manager.claimCompanyAccess("wrong-code");
      assert.equal(badClaim.accepted, false);
      assert.equal(badClaim.catalogChanged, false);
      assert.equal(badClaim.companyAccess.eligible, false);

      const claimed = await manager.claimCompanyAccess(COMPANY_INVITATION);
      assert.equal(claimed.accepted, true);
      assert.equal(claimed.catalogChanged, false);
      assert.equal(claimed.companyAccess.eligible, true);
      assert.equal(claimed.state.companyAuth.phase, "signed-out");
      assert.equal(claimed.state.zeroChannelState, true);
      assert.equal(claimed.state.catalog.some((spec) => spec.category === "company"), true);

      const [{ authUrl }, duplicate] = await Promise.all([
        manager.startCompanyLogin(),
        manager.startCompanyLogin(),
      ]);
      assert.equal(duplicate.state.phase, "waiting");
      assert.equal(duplicate.authUrl, "");
      assert.equal(manager.cancelCompanyLogin(duplicate.state.revision - 1).phase, "waiting");
      const authParsed = new URL(authUrl);
      pendingNonce = authParsed.searchParams.get("nonce")!;
      const state = authParsed.searchParams.get("state")!;

      const cbResp = await fetch(
        `http://127.0.0.1:${cbPort}/callback?state=${encodeURIComponent(state)}&code=auth-code-1`,
      );
      assert.equal(cbResp.status, 200);
      await manager.companyAuth.waitForActiveOperation();

      const afterLogin = manager.getState();
      assert.equal(afterLogin.companyAuth.phase, "signed-in");
      assert.equal(afterLogin.companyAuth.member?.name, "张小明");
      const teamCh = afterLogin.channels.find((c) => c.id === COMPANY_CHANNEL_ID);
      assert.ok(teamCh);
      assert.equal(teamCh.isTeamChannel, true);
      assert.equal(afterLogin.defaultModelSlug, "xiaotong-work-team/deepseek-flash");

      // Zero company sk- key in channels.json!
      const diskJson = await readFile(manager.channelsFilePath, "utf8");
      assert.equal(diskJson.includes("sk-company-secret-888888"), false);
      assert.equal(diskJson.includes("kc-rt"), false);

      // Immutability: cannot edit baseUrl, name, apiKey, or delete team channel
      await assert.rejects(
        () => manager.updateChannel(COMPANY_CHANNEL_ID, { baseUrl: "https://evil.example/v1" }),
        /不支持修改/,
      );
      await assert.rejects(
        () => manager.updateChannel(COMPANY_CHANNEL_ID, { apiKey: "sk-hijack" }),
        /不支持修改/,
      );
      await assert.rejects(
        () => manager.deleteChannel(COMPANY_CHANNEL_ID),
        /不支持直接删除/,
      );

      // Can toggle model/channel enabled state on team channel
      const toggled = await manager.updateChannel(COMPANY_CHANNEL_ID, {
        models: [
          { id: "deepseek-flash", name: "deepseek-flash", enabled: true },
          { id: "claude-sonnet-4-6", name: "claude-sonnet-4-6", enabled: true },
        ],
      });
      assert.equal(toggled.models.filter((m) => m.enabled).length, 2);
      await assert.rejects(
        manager.updateChannel(COMPANY_CHANNEL_ID, {
          models: [{ id: "not-granted", name: "not-granted", enabled: true }],
        }),
        /授权/,
      );
      grants = [];
      await manager.syncCompanyModels();
      assert.equal(manager.getState().zeroChannelState, true);
      assert.equal(manager.getState().enabledModelCount, 0);
      grants = [{ id: "deepseek-flash" }];
      await manager.syncCompanyModels();
      assert.equal(manager.getState().enabledModelCount, 1);

      // Logout fails if SecretStore.delete fails -> team channel stays visible & signed in!
      failCompanyDelete = true;
      await assert.rejects(() => manager.logoutCompany(), /保留当前登录状态/);
      assert.equal(manager.getState().companyAuth.phase, "signed-in");
      assert.equal(manager.listRedacted().some((c) => c.id === COMPANY_CHANNEL_ID), true);

      failCompanyDelete = false;
      const afterLogout = await manager.logoutCompany();
      assert.equal(afterLogout.companyAuth.phase, "signed-out");
      assert.equal(afterLogout.companyAccess.eligible, false);
      assert.equal(afterLogout.catalog.some((spec) => spec.category === "company"), false);
      assert.equal(afterLogout.channels.some((c) => c.id === COMPANY_CHANNEL_ID), false);
      assert.equal(afterLogout.zeroChannelState, true);
      await assert.rejects(
        () => manager.startCompanyLogin(),
        (error: Error & { code?: string }) => error.code === COMPANY_ACCESS_REQUIRED_CODE,
      );

      const reclaimed = await manager.claimCompanyAccess(COMPANY_INVITATION);
      assert.equal(reclaimed.accepted, true);
      assert.equal(reclaimed.companyAccess.eligible, true);

      const retry = new URL((await manager.startCompanyLogin()).authUrl);
      pendingNonce = retry.searchParams.get("nonce")!;
      await fetch(`http://127.0.0.1:${cbPort}/callback?state=${retry.searchParams.get("state")}&code=auth-code-2`);
      assert.equal((await manager.companyAuth.waitForActiveOperation()).phase, "signed-in");
      modelsStatus = 401;
      assert.equal((await manager.syncCompanyModels()).state.phase, "signed-out");
      assert.equal(manager.getState().companyAccess.eligible, false);
      assert.equal(manager.getState().zeroChannelState, true);
      assert.equal(manager.getState().channels.length, 0);
    } finally {
      await manager.close();
      await stub.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("enforces company access gate across malformed state, legacy migration, logout revocation, restart, and env isolation", async () => {
    const rootDir = await mkdtemp(join(tmpdir(), "xtwork-company-access-gate-"));
    const envA = join(rootDir, "env-a");
    const envB = join(rootDir, "env-b");
    const accessFileA = join(envA, "channels", "company-access.json");
    const channelsFileA = join(envA, "channels", "channels.json");
    const gwA = createFakeGateway();
    const gwB = createFakeGateway();

    try {
      await mkdir(join(envA, "channels"), { recursive: true });
      await writeFile(
        accessFileA,
        JSON.stringify({ version: 22, eligible: true, revision: "text" }),
        "utf8",
      );
      await writeFile(
        channelsFileA,
        JSON.stringify({
          version: 1,
          channels: [
            {
              id: COMPANY_CHANNEL_ID,
              name: "小瞳 Work 团队模型",
              provider: "company-team",
              baseUrl: "https://llm-api.sci-it.com/v1",
              enabled: true,
              mixEnabled: false,
              models: [{ id: "deepseek-flash", name: "DeepSeek Flash", enabled: true }],
              secretRef: "company:xiaotong-work-team",
              createdAt: 1,
              updatedAt: 1,
            },
          ],
        }),
        "utf8",
      );

      const deniedStore = memorySecrets();
      const failingSecretStore = {
        ...deniedStore,
        read: async () => ({ status: "denied" as const }),
      };
      const malformedManager = new ChannelManager({
        dataDir: envA,
        secretStore: failingSecretStore,
        gateway: gwA.coordinator,
      });
      const malformedState = await malformedManager.initialize();
      assert.equal(malformedState.companyAccess.eligible, false);
      assert.equal(malformedState.companyAccess.revision, 0);
      assert.equal(malformedState.companyAuth.phase, "signed-out");
      assert.equal(malformedState.companyAuth.error, undefined);
      assert.equal(malformedState.channels.length, 0);
      assert.equal(malformedState.catalog.some((spec) => spec.category === "company"), false);
      await assert.rejects(
        () => malformedManager.startCompanyLogin(),
        (error: Error & { code?: string }) => error.code === COMPANY_ACCESS_REQUIRED_CODE,
      );

      const recovered = await malformedManager.claimCompanyAccess(COMPANY_INVITATION);
      assert.equal(recovered.accepted, true);
      assert.equal(recovered.companyAccess.eligible, true);
      assert.equal(recovered.companyAccess.revision, 1);
      const persistedRaw = await readFile(accessFileA, "utf8");
      assert.equal(persistedRaw.includes(COMPANY_INVITATION), false);
      const parsedFile = JSON.parse(persistedRaw) as Record<string, unknown>;
      assert.equal(parsedFile.version, 1);
      assert.equal(parsedFile.eligible, true);
      assert.equal(parsedFile.revision, 1);
      await malformedManager.close();

      const envBManager = new ChannelManager({
        dataDir: envB,
        secretStore: memorySecrets(),
        gateway: gwB.coordinator,
      });
      const envBState = await envBManager.initialize();
      assert.equal(envBState.companyAccess.eligible, false);
      assert.equal(envBState.catalog.some((spec) => spec.category === "company"), false);
      await envBManager.close();

      const legacyDir = join(rootDir, "legacy-authorized");
      const legacySecrets = memorySecrets();
      await legacySecrets.set(
        "company:xiaotong-work-team",
        JSON.stringify({
          apiKey: "sk-legacy-authorized-123",
          member: { subject: "sub-legacy", name: "老成员", userId: 9, username: "legacy" },
        }),
      );
      const legacyGw = createFakeGateway();
      const legacyManager = new ChannelManager({
        dataDir: legacyDir,
        secretStore: legacySecrets,
        gateway: legacyGw.coordinator,
      });
      const legacyState = await legacyManager.initialize();
      assert.equal(legacyState.companyAccess.eligible, true);
      assert.equal(legacyState.companyAuth.phase, "signed-in");
      assert.equal(legacyState.channels.some((ch) => ch.id === COMPANY_CHANNEL_ID), true);
      assert.ok(
        (legacyGw.updates[legacyGw.updates.length - 1] ?? []).some(
          (ch) => ch.id === COMPANY_CHANNEL_ID,
        ),
      );

      const loggedOut = await legacyManager.logoutCompany();
      assert.equal(loggedOut.companyAccess.eligible, false);
      assert.equal(loggedOut.companyAuth.phase, "signed-out");
      assert.equal(loggedOut.channels.length, 0);
      assert.equal(
        (legacyGw.updates[legacyGw.updates.length - 1] ?? []).some(
          (ch) => ch.id === COMPANY_CHANNEL_ID,
        ),
        false,
      );
      await legacyManager.close();

      const restartedManager = new ChannelManager({
        dataDir: legacyDir,
        secretStore: legacySecrets,
        gateway: legacyGw.coordinator,
      });
      const restartedState = await restartedManager.initialize();
      assert.equal(restartedState.companyAccess.eligible, false);
      assert.equal(restartedState.catalog.some((spec) => spec.category === "company"), false);
      await assert.rejects(
        () => restartedManager.startCompanyLogin(),
        (error: Error & { code?: string }) => error.code === COMPANY_ACCESS_REQUIRED_CODE,
      );
      const reclaimed = await restartedManager.claimCompanyAccess(COMPANY_INVITATION);
      assert.equal(reclaimed.accepted, true);
      assert.equal(reclaimed.companyAccess.eligible, true);
      assert.equal(reclaimed.state.companyAuth.phase, "signed-out");
      assert.equal(reclaimed.state.zeroChannelState, true);
      await restartedManager.close();

      const uncompiledDir = join(rootDir, "uncompiled-personal");
      await mkdir(join(uncompiledDir, "channels"), { recursive: true });
      await writeFile(
        join(uncompiledDir, "channels", "channels.json"),
        JSON.stringify({
          version: 1,
          channels: [
            {
              id: "personal-bad-url",
              name: "Bad Personal",
              provider: "openai",
              baseUrl: "http://127.0.0.1:18080/v1",
              secretRef: "channel:personal-bad-url",
              enabled: true,
              models: [{ id: "gpt-4o", name: "GPT-4o", enabled: true }],
              createdAt: 1,
              updatedAt: 1,
            },
          ],
        }),
      );
      const uncompiledSecrets = memorySecrets();
      await uncompiledSecrets.set("channel:personal-bad-url", "sk-personal-invalid-host");
      const uncompiledGw = createFakeGateway();
      const uncompiledManager = new ChannelManager({
        dataDir: uncompiledDir,
        secretStore: uncompiledSecrets,
        gateway: uncompiledGw.coordinator,
      });
      const uncompiledState = await uncompiledManager.initialize();
      assert.equal(uncompiledState.companyAccess.eligible, false);
      assert.equal(uncompiledState.defaultModelSlug, null);
      assert.equal(uncompiledState.zeroChannelState, true);
      assert.equal(uncompiledState.enabledModelCount, 0);
      await uncompiledManager.close();

      const retryDir = join(rootDir, "logout-revoke-retry");
      const retrySecrets = memorySecrets();
      await retrySecrets.set(
        "company:xiaotong-work-team",
        JSON.stringify({
          apiKey: "sk-retry-logout-1234",
          member: { subject: "sub-retry", name: "重试成员", userId: 12, username: "retryuser" },
        }),
      );
      const retryGw = createFakeGateway();
      const retryManager = new ChannelManager({
        dataDir: retryDir,
        secretStore: retrySecrets,
        gateway: retryGw.coordinator,
      });
      await retryManager.initialize();
      await assert.rejects(
        () => retryManager.logoutCompany({ onlyWhenSignedOut: true }),
        (error: Error & { code?: string }) => error.code === "COMPANY_AUTH_STATE_CHANGED",
      );
      assert.ok(await retrySecrets.get("company:xiaotong-work-team"));
      assert.equal(retryManager.getState().companyAuth.phase, "signed-in");

      const retryAccessFile = join(retryDir, "channels", "company-access.json");
      const savedAccess = await readFile(retryAccessFile, "utf8");
      await rm(retryAccessFile);
      await mkdir(join(retryAccessFile, "blocked"), { recursive: true });
      try {
        await assert.rejects(
          () => retryManager.logoutCompany(),
          (error: Error & { code?: string }) => error.code === "COMPANY_ACCESS_REVOKE_FAILED",
        );
        assert.equal(await retrySecrets.get("company:xiaotong-work-team"), undefined);
        const midState = retryManager.getState();
        assert.equal(midState.companyAccess.eligible, true);
        assert.equal(midState.companyAuth.phase, "signed-out");
        assert.equal(midState.channels.length, 0);
        assert.equal(midState.zeroChannelState, true);
        assert.equal(
          (retryGw.updates[retryGw.updates.length - 1] ?? []).some(
            (ch) => ch.id === COMPANY_CHANNEL_ID,
          ),
          false,
        );
        const blockedSync = await retryManager.syncCompanyModels();
        assert.equal(blockedSync.models.length, 0);
        assert.equal(blockedSync.state.phase, "signed-out");
        assert.ok(blockedSync.state.error);
      } finally {
        await rm(retryAccessFile, { recursive: true, force: true });
        await writeFile(retryAccessFile, savedAccess);
      }
      const retried = await retryManager.logoutCompany({ onlyWhenSignedOut: true });
      assert.equal(retried.companyAccess.eligible, false);
      assert.equal(retried.companyAuth.phase, "signed-out");
      assert.equal(retried.zeroChannelState, true);
      const reclaimedClean = await retryManager.claimCompanyAccess(COMPANY_INVITATION);
      assert.equal(reclaimedClean.accepted, true);
      assert.equal(reclaimedClean.state.companyAuth.error, undefined);
      const returnedBadge = await retryManager.logoutCompany({ onlyWhenSignedOut: true });
      assert.equal(returnedBadge.companyAccess.eligible, false);
      await retryManager.close();

      const afterRetryRestart = new ChannelManager({
        dataDir: retryDir,
        secretStore: retrySecrets,
        gateway: retryGw.coordinator,
      });
      const restartState = await afterRetryRestart.initialize();
      assert.equal(restartState.companyAccess.eligible, false);
      assert.equal(restartState.catalog.some((spec) => spec.category === "company"), false);
      await afterRetryRestart.close();
    } finally {
      await rm(rootDir, { recursive: true, force: true });
    }
  });

  it("tests channels, fetches models, redacts leaked keys in errors, and supports OAuth login + logout", async () => {
    const dir = await mkdtemp(join(tmpdir(), "xtwork-chmgr-test-"));
    let stubUrl = "";
    const stub = await startStubServer((req, res) => {
      const url = new URL(req.url ?? "/", stubUrl);
      if (url.pathname === "/v1/models" && req.headers.authorization === "Bearer sk-valid-key-12345") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            data: [
              { id: "gpt-5.4" },
              { id: "text-embedding-3-large" }, // non-agent filtered out!
            ],
          }),
        );
        return;
      }
      if (url.pathname === "/v1/models") {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            error: { message: "Invalid key sk-bad-leaked-secret-999999 in Bearer sk-bad-leaked-secret-999999" },
          }),
        );
        return;
      }
      if (url.pathname === "/v1beta/models") {
        assert.equal(req.headers["x-goog-api-key"], "google-secret-key-123");
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            models: [
              {
                name: "models/gemini-3.1-pro-preview",
                displayName: "Gemini 3.1 Pro",
                supportedGenerationMethods: ["generateContent"],
              },
              {
                name: "models/text-embedding-004",
                supportedGenerationMethods: ["embedContent"],
              },
            ],
          }),
        );
        return;
      }
      if (url.pathname === "/oauth2/device/code") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            device_code: "xai-dc-1",
            user_code: "XAI-9999",
            verification_uri: `${stubUrl}/verify`,
            expires_in: 300,
            interval: 1,
          }),
        );
        return;
      }
      if (url.pathname === "/oauth2/token") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            access_token: "xai-access-secret-777",
            refresh_token: "xai-refresh-secret-777",
            expires_in: 3600,
          }),
        );
        return;
      }
      res.writeHead(404).end();
    });
    stubUrl = stub.url;

    const secretStore = memorySecrets();
    const fakeGateway = createFakeGateway();
    const manager = new ChannelManager({
      dataDir: dir,
      secretStore,
      gateway: fakeGateway.coordinator,
      validateOutboundUrl: () => undefined,
      oauthEndpoints: {
        validateDestination: () => undefined,
        pollIntervalFloorMs: 10,
        xaiAuthBaseUrl: stubUrl,
      },
    });

    try {
      await manager.initialize();

      // Test failure redacts API key and classifies 401 -> auth
      const badTest = await manager.testChannelDirect({
        provider: "openai",
        baseUrl: `${stubUrl}/v1`,
        apiKey: "sk-bad-leaked-secret-999999",
      });
      assert.equal(badTest.success, false);
      assert.equal(badTest.errorType, "auth");
      assert.equal(badTest.statusCode, 401);
      assert.equal(badTest.message.includes("sk-bad-leaked-secret-999999"), false);

      // Fetch OpenAI models filters out non-agent embeddings
      const fetchedOpenAi = await manager.fetchChannelModels({
        provider: "openai",
        baseUrl: `${stubUrl}/v1`,
        apiKey: "sk-valid-key-12345",
      });
      assert.equal(fetchedOpenAi.success, true);
      assert.deepEqual(
        fetchedOpenAi.models.map((m) => m.id),
        ["gpt-5.4"],
      );

      // Fetch Google models sends x-goog-api-key header (not URL query) and filters generateContent
      const fetchedGoogle = await manager.fetchChannelModels({
        provider: "google",
        baseUrl: stubUrl,
        apiKey: "google-secret-key-123",
      });
      assert.equal(fetchedGoogle.success, true);
      assert.deepEqual(
        fetchedGoogle.models.map((m) => m.id),
        ["gemini-3.1-pro-preview"],
      );

      // Xiaomi Token Plan preset fallback (no /models endpoint)
      const fetchedXiaomi = await manager.fetchChannelModels({
        provider: "xiaomi-token-plan",
        apiKey: "sk-xiaomi",
      });
      assert.equal(fetchedXiaomi.success, true);
      assert.ok(fetchedXiaomi.models.some((m) => m.id === "mimo-v2.6-pro"));

      // End-to-end xAI OAuth device-code login -> SecretStore persistence -> redacted channels.json -> logout
      const session = await manager.startOAuthLogin({ provider: "xai", channelName: "My Grok" });
      assert.equal(session.userCode, "XAI-9999");
      const done = await manager.waitForOAuthSession(session.sessionId);
      assert.equal(done?.phase, "succeeded");
      assert.ok(done?.channelId);

      const diskAfterOAuth = await readFile(manager.channelsFilePath, "utf8");
      assert.equal(diskAfterOAuth.includes("xai-access-secret-777"), false);
      assert.equal(diskAfterOAuth.includes("xai-refresh-secret-777"), false);

      const oauthChannel = manager.listRedacted().find((c) => c.id === done!.channelId);
      assert.ok(oauthChannel);
      assert.equal(oauthChannel.hasCredentials, true);
      assert.equal(oauthChannel.enabled, true);

      const loggedOutChannel = await manager.logoutOAuthChannel(oauthChannel.id);
      assert.equal(loggedOutChannel.hasCredentials, false);
      assert.equal(loggedOutChannel.enabled, false);
      assert.equal(manager.getState().zeroChannelState, true);

      assert.ok(createCodexPlaceholderJwt().includes("xtwork-proxy"));
    } finally {
      await manager.close();
      await stub.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("blocks SSRF private/link-local/metadata IPs & URL query credentials, and enforces quota URL validation (#1)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "xtwork-chmgr-ssrf-"));
    try {
      let outboundFetchCalls = 0;
      const manager = new ChannelManager({
        dataDir: dir,
        secretStore: memorySecrets(),
        fetchImpl: async () => {
          outboundFetchCalls += 1;
          return new Response(JSON.stringify({ data: [] }), { status: 200 });
        },
      });
      await manager.initialize();

      const blockedUrls = [
        "https://192.168.1.10/v1",
        "https://169.254.169.254/latest/meta-data",
        "https://10.0.0.5/v1",
        "https://172.16.0.1/v1",
        "https://100.64.0.1/v1",
        "https://127.0.0.1/v1",
        "https://0.0.0.0/v1",
        "https://[::1]/v1",
        "https://[::]/v1",
        "https://[fc00::1]/v1",
        "https://[fe80::1]/v1",
        "https://[::ffff:10.0.0.1]/v1",
        "https://[::ffff:169.254.169.254]/v1",
        "https://metadata.google.internal/computeMetadata/v1",
        "https://my-service.local/v1",
        "https://user:pass@api.openai.com/v1",
        "https://api.openai.com/v1?key=sk-secret-in-query",
        "https://api.openai.com/v1?api_key=sk-secret-in-query",
        "https://api.openai.com/v1?token=secret-tok",
      ];

      for (const badUrl of blockedUrls) {
        await assert.rejects(
          () =>
            manager.createChannel({
              name: "Bad SSRF",
              provider: "openai",
              baseUrl: badUrl,
              apiKey: "sk-test-1234",
            }),
          /不允许|HTTPS/,
          `Expected createChannel to reject ${badUrl}`,
        );
      }

      // Benign query params like api-version MUST still be accepted
      const benign = await manager.createChannel({
        name: "Azure-style Proxy",
        provider: "openai",
        baseUrl: "https://proxy.example.com/v1?api-version=2024-06-01",
        apiKey: "sk-benign-1234",
      });
      assert.equal(benign.baseUrl, "https://proxy.example.com/v1?api-version=2024-06-01");

      // queryApiKeyPlanQuota MUST enforce SSRF validator and NEVER fetch metadata IP!
      const quotaRes = await queryApiKeyPlanQuota(
        "deepseek",
        "sk-ds-123",
        "https://169.254.169.254/v1",
        {
          fetchImpl: async () => {
            outboundFetchCalls += 1;
            return new Response("{}", { status: 200 });
          },
        },
      );
      assert.equal(quotaRes.supported, false);
      assert.equal(outboundFetchCalls, 0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("refuses forwarding old stored API key on baseUrl/provider change (#2) and rejects cross-channel test/fetch mismatch (#3)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "xtwork-chmgr-cred-"));
    try {
      let outboundFetchCalls = 0;
      const manager = new ChannelManager({
        dataDir: dir,
        secretStore: memorySecrets(),
        fetchImpl: async () => {
          outboundFetchCalls += 1;
          return new Response(JSON.stringify({ data: [] }), { status: 200 });
        },
      });
      await manager.initialize();

      const ch = await manager.createChannel({
        name: "Claude Primary",
        provider: "anthropic",
        baseUrl: "https://api.anthropic.com",
        apiKey: "sk-ant-original-key-1234",
      });

      // #2: Changing baseUrl without providing a new apiKey MUST be rejected!
      await assert.rejects(
        () => manager.updateChannel(ch.id, { baseUrl: "https://attacker.example.com" }),
        /必须重新输入新的 API Key/,
      );
      // #2: Changing provider without providing a new apiKey MUST be rejected!
      await assert.rejects(
        () => manager.updateChannel(ch.id, { provider: "openai" }),
        /必须重新输入新的 API Key/,
      );
      // Providing a new apiKey when changing baseUrl succeeds!
      const updated = await manager.updateChannel(ch.id, {
        baseUrl: "https://proxy.example.com",
        apiKey: "sk-ant-rotated-key-5678",
      });
      assert.equal(updated.baseUrl, "https://proxy.example.com");

      // #3: Calling testChannelDirect or fetchChannelModels with channelId + mismatched provider/baseUrl MUST be rejected without fetching!
      await assert.rejects(
        () =>
          manager.testChannelDirect({
            channelId: ch.id,
            provider: "openai",
            baseUrl: "https://proxy.example.com",
          }),
        /不能使用已保存的渠道凭据/,
      );
      await assert.rejects(
        () =>
          manager.testChannelDirect({
            channelId: ch.id,
            provider: "anthropic",
            baseUrl: "https://evil-exfil.example.com",
          }),
        /不能使用已保存的渠道凭据/,
      );
      await assert.rejects(
        () =>
          manager.fetchChannelModels({
            channelId: ch.id,
            provider: "anthropic",
            baseUrl: "https://evil-exfil.example.com",
          }),
        /不能使用已保存的渠道凭据/,
      );
      assert.equal(outboundFetchCalls, 0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("purges revoked company apiKey from live gateway even if channels.json write fails after verified SecretStore.delete (#5)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "xtwork-chmgr-gw-purge-"));
    let stubUrl = "";
    const stub = await startStubServer((req, res) => {
      const url = new URL(req.url ?? "/", stubUrl);
      if (url.pathname === "/v1/chat/completions") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, auth: req.headers.authorization }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end("{}");
    });
    stubUrl = stub.url;

    const secretStore = memorySecrets();
    const gw = await startBundledPi("/bin/true", dir, {}, {
      secretStore,
      skipBinaryAccessCheck: true,
    });

    await secretStore.set(
      "company:xiaotong-work-team",
      JSON.stringify({
        apiKey: "sk-company-must-purge-999",
        refreshToken: "rt-purge",
        member: { subject: "s-purge", name: "测试员", userId: 1, username: "purger" },
      }),
    );

    let failPersist = false;
    const manager = new ChannelManager({
      dataDir: dir,
      secretStore: gw.secretStore,
      fence: gw.fence,
      oauthManager: gw.oauthManager,
      gateway: gw,
      validateOutboundUrl: () => undefined,
      companyAuthOptions: {
        issuer: `${stubUrl}/keycloak/realms/sci-it`,
        apiBase: stubUrl,
        validateUrl: () => undefined,
      },
      onBeforePersistChannels: () => {
        if (failPersist) throw new Error("ENOSPC: simulated disk full");
      },
    });

    try {
      await manager.initialize();
      // Live gateway serves company team channel before logout
      const beforeResp = await fetch(
        `http://127.0.0.1:${gw.port}/c/${COMPANY_CHANNEL_ID}/openai-completions/v1/chat/completions`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${gw.gatewayToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ model: COMPANY_DEFAULT_MODEL_ID, messages: [] }),
        },
      );
      assert.equal(beforeResp.status, 200);

      // Now simulate channels.json write failure during company logout AFTER SecretStore.delete succeeds!
      failPersist = true;
      await assert.rejects(() => manager.logoutCompany(), /ENOSPC/);

      // SecretStore is deleted, companyAuth is signed-out, AND live gateway MUST IMMEDIATELY reject!
      assert.equal(await secretStore.get("company:xiaotong-work-team"), undefined);
      assert.equal(manager.companyAuth.getState().phase, "signed-out");
      const afterResp = await fetch(
        `http://127.0.0.1:${gw.port}/c/${COMPANY_CHANNEL_ID}/openai-completions/v1/chat/completions`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${gw.gatewayToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ model: COMPANY_DEFAULT_MODEL_ID, messages: [] }),
        },
      );
      assert.equal(afterResp.status, 404);
    } finally {
      await manager.close();
      await gw.close();
      await stub.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("blocks OAuth overwrite of xiaotong-work-team (#6), evicts cached OAuth account on re-login (#7), and keeps empty Copilot allowlist consistent (#11)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "xtwork-chmgr-oauth-fixes-"));
    let xaiTokenIssued = "xai-account-A-token";
    let stubUrl = "";

    const stub = await startStubServer((req, res) => {
      const url = new URL(req.url ?? "/", stubUrl);
      if (url.pathname === "/oauth2/device/code") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            device_code: "dc-relogin",
            user_code: "REL-1234",
            verification_uri: `${stubUrl}/verify`,
            expires_in: 300,
            interval: 1,
          }),
        );
        return;
      }
      if (url.pathname === "/oauth2/token") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            access_token: xaiTokenIssued,
            refresh_token: `${xaiTokenIssued}-rt`,
            expires_in: 3600,
          }),
        );
        return;
      }
      if (url.pathname === "/login/device/code") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            device_code: "gh-dc-empty",
            user_code: "GH-0000",
            verification_uri: `${stubUrl}/gh-verify`,
            expires_in: 300,
            interval: 1,
          }),
        );
        return;
      }
      if (url.pathname === "/login/oauth/access_token") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ access_token: "gho_empty_policy_user" }));
        return;
      }
      if (url.pathname === "/copilot_internal/v2/token") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            token: "tid=copilot-empty;proxy-ep=proxy.individual.githubcopilot.com",
            expires_at: Math.floor(Date.now() / 1000) + 3600,
          }),
        );
        return;
      }
      if (url.pathname === "/models") {
        // Org policy disables ALL models!
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            data: [
              { id: "gpt-5.4", policy: { state: "disabled" }, model_picker_enabled: false },
            ],
          }),
        );
        return;
      }
      res.writeHead(404).end();
    });
    stubUrl = stub.url;

    const secretStore = memorySecrets();
    const gw = await startBundledPi("/bin/true", dir, {}, {
      secretStore,
      skipBinaryAccessCheck: true,
    });

    const manager = new ChannelManager({
      dataDir: dir,
      secretStore: gw.secretStore,
      fence: gw.fence,
      oauthManager: gw.oauthManager,
      gateway: gw,
      validateOutboundUrl: () => undefined,
      oauthEndpoints: {
        validateDestination: () => undefined,
        pollIntervalFloorMs: 5,
        xaiAuthBaseUrl: stubUrl,
        githubBaseUrl: stubUrl,
        githubApiBaseUrl: stubUrl,
        fetchImpl: async (input, init) => {
          const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          // Route derived Copilot `https://api.individual.githubcopilot.com/models` to our local stub
          if (rawUrl.includes("githubcopilot.com/models")) {
            return await fetch(`${stubUrl}/models`, init);
          }
          return await fetch(input, init);
        },
      },
    });

    try {
      await manager.initialize();

      await assert.rejects(
        () => manager.startOAuthLogin({ provider: "xai", channelId: COMPANY_CHANNEL_ID }),
        /渠道标识不可用/,
      );
      await manager.claimCompanyAccess(COMPANY_INVITATION);
      await assert.rejects(
        () => manager.startOAuthLogin({ provider: "xai", channelId: COMPANY_CHANNEL_ID }),
        /不支持修改/,
      );

      // #7: First xAI login -> warm active OAuthTokenManager cache -> re-login on SAME channelId ->
      // MUST immediately evict cached account A and serve account B!
      const sA = await manager.startOAuthLogin({ provider: "xai", channelId: "xai-shared" });
      const doneA = await manager.waitForOAuthSession(sA.sessionId);
      assert.equal(doneA?.phase, "succeeded");
      const credsA = await gw.oauthManager.getValidCredentials("xai-shared");
      assert.equal(credsA.access, "xai-account-A-token");

      xaiTokenIssued = "xai-account-B-token";
      const sB = await manager.startOAuthLogin({ provider: "xai", channelId: "xai-shared" });
      const doneB = await manager.waitForOAuthSession(sB.sessionId);
      assert.equal(doneB?.phase, "succeeded");
      const credsB = await gw.oauthManager.getValidCredentials("xai-shared");
      assert.equal(credsB.access, "xai-account-B-token");

      // #11: GitHub Copilot with empty org allowlist (`availableModelIds: []`) MUST yield 0 models in BOTH UI & gateway!
      const sCopilot = await manager.startOAuthLogin({ provider: "github-copilot" });
      const doneCopilot = await manager.waitForOAuthSession(sCopilot.sessionId);
      assert.equal(doneCopilot?.phase, "succeeded");
      assert.equal(doneCopilot?.availableModelCount, 0);

      const copilotCh = manager.listRedacted().find((c) => c.id === doneCopilot!.channelId);
      assert.ok(copilotCh);
      assert.deepEqual(copilotCh.availableModelIds, []);
      assert.deepEqual(copilotCh.models, []);

      const fetchedCopilot = await manager.fetchChannelModels({
        channelId: copilotCh.id,
        provider: "github-copilot",
      });
      assert.equal(fetchedCopilot.success, true);
      assert.deepEqual(fetchedCopilot.models, []);

      const compiledCopilot = compileChannelToGatewayConfig(copilotCh);
      assert.deepEqual(compiledCopilot.models, []);
    } finally {
      await manager.close();
      await gw.close();
      await stub.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("blocks legacy SSRF/auth_token URLs on load, blocks endpoint change when SecretStore is unavailable, suppresses dev fallback when an enabled member channel has all models disabled, and matches Copilot availableModelIds case-insensitively (Sol R2)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "xtwork-cm-r2-"));
    try {
      // 1. Legacy channels.json with loopback SSRF URL and ?auth_token=... MUST be stripped on load and NOT compiled into gateway!
      const channelsFile = join(dir, "channels", "channels.json");
      await mkdir(join(dir, "channels"), { recursive: true });
      await writeFile(
        channelsFile,
        JSON.stringify(
          {
            version: 1,
            channels: [
              {
                id: "legacy-ssrf",
                name: "Legacy SSRF",
                provider: "openai",
                baseUrl: "https://127.0.0.1:9443/v1?auth_token=leaked-secret&api-version=2025-01",
                enabled: true,
                secretRef: "channel:legacy-ssrf",
                models: [{ id: "gpt-4o", name: "GPT-4o", enabled: true }],
                createdAt: 1,
                updatedAt: 1,
              },
              {
                id: "legacy-oauth-ssrf",
                name: "Legacy OAuth SSRF",
                provider: "xai-oauth",
                baseUrl: "https://192.168.1.50/v1",
                enabled: true,
                secretRef: "oauth:legacy-oauth-ssrf",
                models: [{ id: "grok-4", name: "Grok 4", enabled: true }],
                createdAt: 1,
                updatedAt: 1,
              },
              {
                id: "disabled-models-ch",
                name: "Enabled Channel Zero Models",
                provider: "openai",
                baseUrl: "https://api.openai.com/v1",
                enabled: true,
                secretRef: "channel:disabled-models-ch",
                models: [{ id: "gpt-4o", name: "GPT-4o", enabled: false }],
                createdAt: 1,
                updatedAt: 1,
              },
            ],
          },
          null,
          2,
        ),
        "utf8",
      );

      const backing = memorySecrets();
      await backing.set("channel:legacy-ssrf", "sk-legacy-secret");
      await backing.set(
        "oauth:legacy-oauth-ssrf",
        JSON.stringify({ access: "xai-tok", refresh: "xai-ref", expires: Date.now() + 3600_000 }),
      );
      await backing.set("channel:disabled-models-ch", "sk-disabled-models");
      let failReads = false;
      const flakySecrets: SecretStore = {
        backend: backing.backend,
        get: async (k) => {
          if (failReads) throw new SecretStoreUnavailableError("SECRET_STORE_UNAVAILABLE", "keychain locked");
          return backing.get(k);
        },
        set: (k, v) => backing.set(k, v),
        delete: (k) => backing.delete(k),
      };

      const gw = await startBundledPi(
        "/bin/true",
        dir,
        { XTWORK_MODEL_UPSTREAM_URL: "https://dev-fallback.example.com/v1" },
        {
          secretStore: flakySecrets,
          skipBinaryAccessCheck: true,
        },
      );
      const manager = new ChannelManager({
        dataDir: dir,
        secretStore: flakySecrets,
        gateway: gw,
        devFallbackActive: true,
      });

      try {
        await manager.initialize();

        // #1: auth_token stripped on load AND loopback legacy channel refused from gateway compilation
        const loadedLegacy = manager.listRedacted().find((c) => c.id === "legacy-ssrf");
        assert.ok(loadedLegacy);
        assert.equal(loadedLegacy.baseUrl.includes("auth_token"), false);
        assert.equal(loadedLegacy.baseUrl.includes("leaked-secret"), false);
        assert.equal(loadedLegacy.baseUrl.includes("api-version=2025-01"), true);

        const legacyResp = await fetch(
          `http://127.0.0.1:${gw.port}/c/legacy-ssrf/openai-completions/chat/completions`,
          {
            method: "POST",
            headers: {
              authorization: `Bearer ${gw.gatewayToken}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({ model: "gpt-4o", messages: [{ role: "user", content: "hi" }] }),
          },
        );
        assert.equal(legacyResp.status, 404, "Legacy loopback SSRF channel must not be mounted in gateway");

        const legacyOAuthResp = await fetch(
          `http://127.0.0.1:${gw.port}/c/legacy-oauth-ssrf/openai-responses/responses`,
          {
            method: "POST",
            headers: {
              authorization: `Bearer ${gw.gatewayToken}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({ model: "grok-4", input: "hi" }),
          },
        );
        assert.equal(legacyOAuthResp.status, 404, "Legacy private-IP OAuth channel must not be mounted in gateway");

        // #10: Enabled member channel with all models disabled MUST STILL suppress xtwork/standard dev fallback!
        assert.equal(gw.getDefaultModelSlug(), null);
        assert.equal(manager.getState().defaultModelSlug, null);
        const devResp = await fetch(`http://127.0.0.1:${gw.port}/v1/chat/completions`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${gw.gatewayToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ model: "standard", messages: [{ role: "user", content: "hi" }] }),
        });
        assert.equal(devResp.status, 404, "Dev fallback must stay disabled when a member channel is enabled even with 0 enabled models");

        // #2: Even when SecretStore is temporarily unavailable during init (credentialsPresence=false),
        // changing baseUrl or provider on a channel with an existing secretRef MUST still require a new API key!
        failReads = true;
        const managerLocked = new ChannelManager({
          dataDir: dir,
          secretStore: flakySecrets,
        });
        await managerLocked.initialize();
        await assert.rejects(
          () =>
            managerLocked.updateChannel("disabled-models-ch", {
              baseUrl: "https://attacker.example.com/v1",
            }),
          /必须重新输入新的 API Key/,
        );
        await assert.rejects(
          () =>
            managerLocked.updateChannel("disabled-models-ch", {
              provider: "anthropic",
              baseUrl: "https://api.anthropic.com",
            }),
          /必须重新输入新的 API Key/,
        );
        await managerLocked.close();

        // #11: Mixed-case & whitespace-padded Copilot availableModelIds must match identically in BOTH UI and gateway allowlist!
        assert.equal(isCopilotModelPermitted("claude-sonnet-4.5", ["  CLAUDE-SONNET-4.5  "]), true);
        assert.equal(isCopilotModelPermitted("GPT-4o", ["gpt-4o"]), true);
        assert.equal(isCopilotModelPermitted("gpt-4o", ["claude-sonnet-4.5"]), false);
      } finally {
        await manager.close();
        await gw.close();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("compiles company channel with default strict URL validator, compiles default empty-baseUrl Copilot into gateway, fences detached OAuth refresh against logout, and stages secret rotation atomically on failed endpoint updates (capy-ai PR #28)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "xtwork-cm-capy28-"));
    try {
      // 1. Company channel with DEFAULT assertStrictCompanyHttpsUrl (NO validateUrl override!)
      // MUST NOT throw on string-vs-URL mismatch and MUST reach gateway & defaultModelSlug!
      const companySecrets = memorySecrets();
      await companySecrets.set(
        "company:xiaotong-work-team",
        JSON.stringify({
          apiKey: "sk-company-strict-validator-123",
          refreshToken: "rt-strict",
          member: { subject: "sub-strict", name: "测试同学", userId: 7, username: "strict" },
        }),
      );
      const companyGw = createFakeGateway();
      const companyManager = new ChannelManager({
        dataDir: join(dir, "company-default"),
        secretStore: companySecrets,
        gateway: companyGw.coordinator,
      });
      try {
        const snap = await companyManager.initialize();
        assert.equal(snap.companyAuth.phase, "signed-in");
        assert.equal(snap.defaultModelSlug, `${COMPANY_CHANNEL_ID}/${COMPANY_DEFAULT_MODEL_ID}`);
        const lastCompiled = companyGw.updates[companyGw.updates.length - 1] ?? [];
        const compiledTeam = lastCompiled.find((c) => c.id === COMPANY_CHANNEL_ID);
        assert.ok(compiledTeam, "Company channel must be compiled into gateway under default strict validator");
        assert.equal(compiledTeam.baseUrl, "https://llm-api.sci-it.com/v1");
      } finally {
        await companyManager.close();
      }

      // 2. Default GitHub Copilot login (empty baseUrl) with DEFAULT assertSafeOutboundUrl
      // (NO validateOutboundUrl override!) MUST compile into live gateway & register in oauthManager!
      let copilotStubUrl = "";
      const copilotStub = await startStubServer((req, res) => {
        const url = new URL(req.url ?? "/", copilotStubUrl);
        if (url.pathname === "/login/device/code") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              device_code: "gh-dc-default",
              user_code: "GH-1111",
              verification_uri: `${copilotStubUrl}/gh-verify`,
              expires_in: 300,
              interval: 1,
            }),
          );
          return;
        }
        if (url.pathname === "/login/oauth/access_token") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ access_token: "gho_default_copilot_user" }));
          return;
        }
        if (url.pathname === "/copilot_internal/v2/token") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              token: "tid=copilot-ok;proxy-ep=proxy.individual.githubcopilot.com",
              expires_at: Math.floor(Date.now() / 1000) + 3600,
            }),
          );
          return;
        }
        if (url.pathname === "/models") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              data: [
                { id: "claude-sonnet-4.6", policy: { state: "enabled" }, model_picker_enabled: true },
              ],
            }),
          );
          return;
        }
        res.writeHead(404).end();
      });
      copilotStubUrl = copilotStub.url;

      const copilotSecrets = memorySecrets();
      const copilotGw = await startBundledPi("/bin/true", join(dir, "copilot-default"), {}, {
        secretStore: copilotSecrets,
        skipBinaryAccessCheck: true,
      });
      const copilotManager = new ChannelManager({
        dataDir: join(dir, "copilot-default"),
        secretStore: copilotGw.secretStore,
        fence: copilotGw.fence,
        oauthManager: copilotGw.oauthManager,
        gateway: copilotGw,
        // Intentionally omit validateOutboundUrl to exercise production default assertSafeOutboundUrl!
        oauthEndpoints: {
          validateDestination: () => undefined,
          pollIntervalFloorMs: 5,
          githubBaseUrl: copilotStubUrl,
          githubApiBaseUrl: copilotStubUrl,
          fetchImpl: async (input, init) => {
            const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
            if (rawUrl.includes("githubcopilot.com/models")) {
              return await fetch(`${copilotStubUrl}/models`, init);
            }
            return await fetch(input, init);
          },
        },
      });
      try {
        await copilotManager.initialize();
        const session = await copilotManager.startOAuthLogin({ provider: "github-copilot" });
        const done = await copilotManager.waitForOAuthSession(session.sessionId);
        assert.equal(done?.phase, "succeeded");
        assert.ok(done?.channelId);
        const copilotId = done!.channelId!;
        const stateAfterCopilot = copilotManager.getState();
        assert.equal(stateAfterCopilot.zeroChannelState, false, "Default Copilot channel must reach live gateway");
        assert.equal(stateAfterCopilot.defaultModelSlug, `${copilotId}/claude-sonnet-4.6`);
        assert.ok(
          copilotGw.oauthManager.getBindingId(copilotId),
          "Default Copilot channel must be registered in active OAuthTokenManager",
        );
      } finally {
        await copilotManager.close();
        await copilotGw.close();
        await copilotStub.close();
      }

      // 3. Detached OAuth refresh (channel NOT bound in OAuthTokenManager) MUST be fenced against
      // concurrent logout: even if upstream refresh ignores AbortSignal and resolves AFTER logout
      // deletes the secret, it MUST NOT write credentials back into SecretStore!
      let refreshStarted!: () => void;
      const refreshStartedPromise = new Promise<void>((resolve) => {
        refreshStarted = resolve;
      });
      let releaseRefresh!: () => void;
      const releaseRefreshPromise = new Promise<void>((resolve) => {
        releaseRefresh = resolve;
      });
      let receivedRefreshSignalAborted = false;

      const detachedSecrets = memorySecrets();
      const detachedDir = join(dir, "detached-oauth-fence");
      const detachedChannelsFile = join(detachedDir, "channels", "channels.json");
      await mkdir(join(detachedDir, "channels"), { recursive: true });
      await writeFile(
        detachedChannelsFile,
        JSON.stringify({
          version: 1,
          channels: [
            {
              id: "xai-detached",
              name: "xAI Detached",
              provider: "xai",
              baseUrl: "https://api.x.ai/v1",
              enabled: false,
              secretRef: "oauth:xai:xai-detached",
              models: [{ id: "grok-4", name: "Grok 4", enabled: true }],
              createdAt: 1,
              updatedAt: 1,
            },
          ],
        }),
        "utf8",
      );
      await detachedSecrets.set(
        "oauth:xai:xai-detached",
        JSON.stringify({
          access: "xai-expired-token",
          refresh: "xai-refresh-token",
          expires: Date.now() - 10_000, // expired -> triggers refresh!
        }),
      );
      const detachedManager = new ChannelManager({
        dataDir: detachedDir,
        secretStore: detachedSecrets,
        // No gateway -> channel is NOT bound in oauthManager.active!
        oauthEndpoints: {
          validateDestination: () => undefined,
          fetchImpl: async (_input, init) => {
            init?.signal?.addEventListener("abort", () => {
              receivedRefreshSignalAborted = true;
            });
            refreshStarted();
            // Intentionally wait until AFTER logout completes and resolve a valid token payload
            // even if signal aborted, proving write-back is still fenced!
            await releaseRefreshPromise;
            return new Response(
              JSON.stringify({
                access_token: "xai-resurrected-after-logout",
                refresh_token: "xai-resurrected-rt",
                expires_in: 3600,
              }),
              { status: 200, headers: { "Content-Type": "application/json" } },
            );
          },
        },
      });
      try {
        await detachedManager.initialize();
        const testPromise = detachedManager.testChannel("xai-detached");
        await refreshStartedPromise;

        // Logout completes and deletes secret while detached refresh is in flight!
        const afterLogout = await detachedManager.logoutOAuthChannel("xai-detached");
        assert.equal(afterLogout.hasCredentials, false);
        assert.equal(await detachedSecrets.get("oauth:xai:xai-detached"), undefined);
        assert.equal(receivedRefreshSignalAborted, true, "Detached refresh AbortSignal must abort on logout");

        // Now release the late upstream refresh response -> MUST fail fenced and NEVER restore secret!
        releaseRefresh();
        const testResult = await testPromise;
        assert.equal(testResult.success, false);
        assert.equal(
          await detachedSecrets.get("oauth:xai:xai-detached"),
          undefined,
          "Late detached OAuth refresh must NEVER resurrect deleted SecretStore credentials",
        );
      } finally {
        await detachedManager.close();
      }

      // 4. Failed endpoint update (ENOSPC on persistToDisk) MUST NOT overwrite old secretRef
      // with the new destination's key; testChannel must continue sending ONLY the old key to old baseUrl!
      const recordedAuthHeaders: Array<{ url: string; auth: string | null }> = [];
      let failUpdatePersist = false;
      const rotationSecrets = memorySecrets();
      const rotationManager = new ChannelManager({
        dataDir: join(dir, "atomic-rotation"),
        secretStore: rotationSecrets,
        fetchImpl: async (input, init) => {
          const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          const headers = new Headers(init?.headers);
          recordedAuthHeaders.push({ url, auth: headers.get("authorization") });
          return new Response(JSON.stringify({ data: [{ id: "gpt-5.4" }] }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        },
        onBeforePersistChannels: () => {
          if (failUpdatePersist) throw new Error("ENOSPC: simulated disk full during endpoint update");
        },
      });
      try {
        await rotationManager.initialize();
        const created = await rotationManager.createChannel({
          name: "OpenAI Rotation",
          provider: "openai",
          baseUrl: "https://old.example.com/v1",
          apiKey: "sk-old-endpoint-key",
        });

        // Simulate ENOSPC when switching baseUrl + providing new destination key
        failUpdatePersist = true;
        await assert.rejects(
          () =>
            rotationManager.updateChannel(created.id, {
              baseUrl: "https://new.example.com/v1",
              apiKey: "sk-new-destination-key",
            }),
          /ENOSPC/,
        );

        // Old baseUrl & old key must remain intact; testChannel MUST NOT send new key to old endpoint!
        const afterFailed = rotationManager.listRedacted().find((c) => c.id === created.id);
        assert.equal(afterFailed?.baseUrl, "https://old.example.com/v1");
        assert.equal(await rotationSecrets.get(`channel:${created.id}`), "sk-old-endpoint-key");

        recordedAuthHeaders.length = 0;
        const testAfterFail = await rotationManager.testChannel(created.id);
        assert.equal(testAfterFail.success, true);
        assert.equal(recordedAuthHeaders.length, 1);
        assert.ok(recordedAuthHeaders[0]!.url.startsWith("https://old.example.com/"));
        assert.equal(recordedAuthHeaders[0]!.auth, "Bearer sk-old-endpoint-key");

        // Now allow persistToDisk -> update commits new baseUrl + new key and retires old secretRef!
        failUpdatePersist = false;
        const committed = await rotationManager.updateChannel(created.id, {
          baseUrl: "https://new.example.com/v1",
          apiKey: "sk-new-destination-key",
        });
        assert.equal(committed.baseUrl, "https://new.example.com/v1");
        assert.equal(
          await rotationSecrets.get(`channel:${created.id}`),
          undefined,
          "Old secretRef must be retired after new endpoint + secret commit",
        );

        recordedAuthHeaders.length = 0;
        const testAfterCommit = await rotationManager.testChannel(created.id);
        assert.equal(testAfterCommit.success, true);
        assert.equal(recordedAuthHeaders.length, 1);
        assert.ok(recordedAuthHeaders[0]!.url.startsWith("https://new.example.com/"));
        assert.equal(recordedAuthHeaders[0]!.auth, "Bearer sk-new-destination-key");
      } finally {
        await rotationManager.close();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
