// @effect-diagnostics nodeBuiltinImport:off globalDate:off
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  ProviderInstanceId,
  type ModelSelection,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { HttpServerRequest } from "effect/http";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { EnvironmentAuth } from "../auth/EnvironmentAuth.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import { PI_INSTANCE_ID } from "./bundledPiSettings.ts";
import { ChannelManager } from "./channelManager.ts";
import { COMPANY_ACCESS_REQUIRED_CODE, COMPANY_INVITATION } from "./companyAccess.ts";
import { COMPANY_CHANNEL_ID } from "./gateway.ts";
import {
  computeReconciledDefaultSelection,
  makeService,
  serveModelChannels,
  type ModelChannelsService,
} from "./modelChannelsRoutes.ts";
import { memorySecrets } from "./secretStore.ts";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

function createTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "xtwork-routes-test-"));
  tempDirs.push(dir);
  return dir;
}

function makeFakeAuth(subject: string, scopes: readonly string[]) {
  return Layer.succeed(EnvironmentAuth, {
    authenticateHttpRequest: () =>
      Effect.succeed({
        sessionId: "sess-1",
        subject,
        scopes,
        method: "bearer-session-token",
        role: "owner",
        client: {},
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      }),
  } as unknown as Context.Service.Shape<typeof EnvironmentAuth>);
}

async function invokeRoute(
  service: ModelChannelsService,
  options: {
    readonly method: "GET" | "POST";
    readonly path: string;
    readonly token?: string;
    readonly body?: unknown;
    readonly subject?: string;
    readonly scopes?: readonly string[];
  },
) {
  const headers: Record<string, string> = {};
  if (options.token) headers.authorization = `Bearer ${options.token}`;
  if (options.body !== undefined) headers["content-type"] = "application/json";
  const webReq = new Request(`http://127.0.0.1:3773${options.path}`, {
    method: options.method,
    headers,
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
  });
  const serverReq = HttpServerRequest.fromWeb(webReq);
  const authLayer = makeFakeAuth(
    options.subject ?? "desktop-bootstrap",
    options.scopes ?? [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
  );
  const res = await Effect.runPromise(
    serveModelChannels(service).pipe(
      Effect.provideService(HttpServerRequest.HttpServerRequest, serverReq),
      Effect.provide(authLayer),
    ),
  );
  const body = res.body._tag === "Uint8Array" ? JSON.parse(new TextDecoder().decode(res.body.body)) : {};
  return { status: res.status, headers: res.headers, body };
}

describe("Xtwork Model Channels HTTP routes (ADR-012 §2, §3.1–§3.4)", () => {
  it("enforces Bearer auth (401) and desktop-bootstrap write authorization (403)", async () => {
    const dir = createTempDir();
    const manager = new ChannelManager({ dataDir: dir, secretStore: memorySecrets() });
    await manager.initialize();
    const service: ModelChannelsService = { manager, reconcileNow: () => Effect.void };

    const unauth = await invokeRoute(service, {
      method: "GET",
      path: "/api/xtwork/channels/state",
    });
    expect(unauth.status).toBe(401);

    const nonBootstrapWrite = await invokeRoute(service, {
      method: "POST",
      path: "/api/xtwork/channels/create",
      token: "valid-token",
      subject: "remote-browser",
      body: { name: "Blocked", provider: "openai", apiKey: "sk-blocked" },
    });
    expect(nonBootstrapWrite.status).toBe(403);

    const readOk = await invokeRoute(service, {
      method: "GET",
      path: "/api/xtwork/channels/state",
      token: "valid-token",
      subject: "remote-browser",
      scopes: [AuthOrchestrationReadScope],
    });
    expect(readOk.status).toBe(200);
    expect(readOk.headers["cache-control"]).toBe("no-store");
    expect(readOk.body.zeroChannelState).toBe(true);
    expect(Array.isArray(readOk.body.catalog)).toBe(true);
  });

  it("handles CRUD without ever leaking secrets, rejects team delete (403), and triggers reconciliation", async () => {
    const dir = createTempDir();
    const manager = new ChannelManager({ dataDir: dir, secretStore: memorySecrets() });
    await manager.initialize();
    let reconcileCalls = 0;
    const service: ModelChannelsService = {
      manager,
      reconcileNow: () =>
        Effect.sync(() => {
          reconcileCalls += 1;
        }),
    };

    const created = await invokeRoute(service, {
      method: "POST",
      path: "/api/xtwork/channels/create",
      token: "desktop-tok",
      body: {
        name: "My DeepSeek",
        provider: "deepseek",
        baseUrl: "https://api.deepseek.com/anthropic",
        apiKey: "sk-ds-never-leak-123456",
        mixEnabled: true,
        models: [{ id: "deepseek-chat", name: "DeepSeek Chat", enabled: true }],
      },
    });
    expect(created.status).toBe(200);
    expect(JSON.stringify(created.body)).not.toContain("sk-ds-never-leak-123456");
    expect(created.body.channel.hasCredentials).toBe(true);
    expect(created.body.channel.mixEnabled).toBe(true);
    expect(created.body.state.zeroChannelState).toBe(false);
    expect(reconcileCalls).toBe(1);

    const hiddenDelete = await invokeRoute(service, {
      method: "POST",
      path: "/api/xtwork/channels/delete",
      token: "desktop-tok",
      body: { id: COMPANY_CHANNEL_ID },
    });
    expect(hiddenDelete.status).toBe(404);
    expect(hiddenDelete.body.code).toBe("CHANNEL_NOT_FOUND");

    await invokeRoute(service, {
      method: "POST",
      path: "/api/xtwork/channels/company/claim",
      token: "desktop-tok",
      body: { invitation: COMPANY_INVITATION },
    });
    expect(reconcileCalls).toBe(1);

    const teamDelete = await invokeRoute(service, {
      method: "POST",
      path: "/api/xtwork/channels/delete",
      token: "desktop-tok",
      body: { id: COMPANY_CHANNEL_ID },
    });
    expect(teamDelete.status).toBe(403);
    expect(teamDelete.body.code).toBe("TEAM_CHANNEL_IMMUTABLE");

    const mixUpdated = await invokeRoute(service, {
      method: "POST",
      path: "/api/xtwork/channels/update",
      token: "desktop-tok",
      body: { id: created.body.channel.id, mixEnabled: false },
    });
    expect(mixUpdated.status).toBe(200);
    expect(mixUpdated.body.channel.mixEnabled).toBe(false);

    // Delete member channel cleanly
    const deleted = await invokeRoute(service, {
      method: "POST",
      path: "/api/xtwork/channels/delete",
      token: "desktop-tok",
      body: { id: created.body.channel.id },
    });
    expect(deleted.status).toBe(200);
    expect(deleted.body.deleted).toBe(true);
    expect(deleted.body.state.zeroChannelState).toBe(true);
    expect(reconcileCalls).toBe(3);
  });

  it("smoothly reconciles defaultModelSelection without clobbering external providers or valid models", () => {
    const externalSelection: ModelSelection = {
      instanceId: ProviderInstanceId.make("claudeAgent"),
      model: "claude-sonnet-4-6",
    };
    expect(
      computeReconciledDefaultSelection(externalSelection, {
        revision: 1,
        defaultModelSlug: "xiaotong-work-team/deepseek-flash",
        zeroChannelState: false,
        enabledModelSlugs: ["xiaotong-work-team/deepseek-flash"],
      }),
    ).toBeUndefined();

    // Transitions out of zero-channel / inherit state when a channel becomes available
    expect(
      computeReconciledDefaultSelection(
        { instanceId: PI_INSTANCE_ID, model: "default" },
        {
          selectCompanyDefault: true,
          revision: 2,
          defaultModelSlug: "xiaotong-work-team/deepseek-flash",
          zeroChannelState: false,
          enabledModelSlugs: ["xiaotong-work-team/deepseek-flash"],
        },
      ),
    ).toEqual({ instanceId: PI_INSTANCE_ID, model: "xiaotong-work-team/deepseek-flash" });

    for (const [model, fallback] of [
      ["default", "xiaotong-work-team/mix"],
      ["personal/mix", "xiaotong-work-team/mix"],
      ["xiaotong-work-team/mix", "personal/mix"],
    ] as const) {
      expect(
        computeReconciledDefaultSelection(
          { instanceId: PI_INSTANCE_ID, model },
          {
            revision: 3,
            defaultModelSlug: fallback,
            zeroChannelState: false,
            enabledModelSlugs: [fallback],
          },
        ),
      ).toBeUndefined();
    }

    // Keeps user's still-valid xtworkPi model untouched
    expect(
      computeReconciledDefaultSelection(
        { instanceId: PI_INSTANCE_ID, model: "my-claude/claude-opus-4-6" },
        {
          revision: 3,
          defaultModelSlug: "xiaotong-work-team/deepseek-flash",
          zeroChannelState: false,
          enabledModelSlugs: [
            "xiaotong-work-team/deepseek-flash",
            "my-claude/claude-opus-4-6",
          ],
        },
      ),
    ).toBeUndefined();

    expect(
      computeReconciledDefaultSelection(
        { instanceId: PI_INSTANCE_ID, model: "my-claude/mix" },
        {
          revision: 3,
          defaultModelSlug: "xiaotong-work-team/deepseek-flash",
          zeroChannelState: false,
          enabledModelSlugs: ["xiaotong-work-team/deepseek-flash", "my-claude/mix"],
        },
      ),
    ).toBeUndefined();

    // Smoothly falls back when selected xtworkPi model is removed
    expect(
      computeReconciledDefaultSelection(
        { instanceId: PI_INSTANCE_ID, model: "deleted-ch/old-model" },
        {
          selectCompanyDefault: true,
          revision: 4,
          defaultModelSlug: "xiaotong-work-team/deepseek-flash",
          zeroChannelState: false,
          enabledModelSlugs: ["xiaotong-work-team/deepseek-flash"],
        },
      ),
    ).toEqual({ instanceId: PI_INSTANCE_ID, model: "xiaotong-work-team/deepseek-flash" });

    // Returns to inherit sentinel when returning to zero-channel state
    expect(
      computeReconciledDefaultSelection(
        { instanceId: PI_INSTANCE_ID, model: "deleted-ch/old-model" },
        {
          revision: 5,
          defaultModelSlug: null,
          zeroChannelState: true,
          enabledModelSlugs: [],
        },
      ),
    ).toEqual({ instanceId: PI_INSTANCE_ID, model: "default" });
  });

  it("enforces HTTP 400 on endpoint-change without new API key (#2), cross-channel test/fetch mismatch (#3), and HTTP 403 on OAuth team overwrite (#6)", async () => {
    const dir = createTempDir();
    const manager = new ChannelManager({ dataDir: dir, secretStore: memorySecrets() });
    await manager.initialize();
    const service: ModelChannelsService = { manager, reconcileNow: () => Effect.void };

    const created = await invokeRoute(service, {
      method: "POST",
      path: "/api/xtwork/channels/create",
      token: "desktop-tok",
      body: {
        name: "My Anthropic",
        provider: "anthropic",
        baseUrl: "https://api.anthropic.com",
        apiKey: "sk-ant-initial-1234",
      },
    });
    expect(created.status).toBe(200);
    const channelId = created.body.channel.id as string;

    // #2: Changing baseUrl without apiKey -> HTTP 400 API_KEY_REQUIRED_ON_ENDPOINT_CHANGE
    const badUpdate = await invokeRoute(service, {
      method: "POST",
      path: "/api/xtwork/channels/update",
      token: "desktop-tok",
      body: { id: channelId, baseUrl: "https://other.example.com" },
    });
    expect(badUpdate.status).toBe(400);
    expect(badUpdate.body.code).toBe("API_KEY_REQUIRED_ON_ENDPOINT_CHANGE");

    // #3: Testing with channelId + mismatched baseUrl without inline apiKey -> HTTP 400
    const badTest = await invokeRoute(service, {
      method: "POST",
      path: "/api/xtwork/channels/test",
      token: "desktop-tok",
      body: { channelId, provider: "anthropic", baseUrl: "https://attacker.example.com" },
    });
    expect(badTest.status).toBe(400);

    // #3: Fetching models with channelId + mismatched provider without inline apiKey -> HTTP 400
    const badFetch = await invokeRoute(service, {
      method: "POST",
      path: "/api/xtwork/channels/fetch-models",
      token: "desktop-tok",
      body: { channelId, provider: "openai", baseUrl: "https://api.openai.com/v1" },
    });
    expect(badFetch.status).toBe(400);

    // #6: OAuth start targeting xiaotong-work-team -> HTTP 403 TEAM_CHANNEL_IMMUTABLE
    const hiddenOAuth = await invokeRoute(service, {
      method: "POST",
      path: "/api/xtwork/channels/oauth/start",
      token: "desktop-tok",
      body: { provider: "xai", channelId: COMPANY_CHANNEL_ID },
    });
    expect(hiddenOAuth.status).toBe(400);

    await invokeRoute(service, {
      method: "POST",
      path: "/api/xtwork/channels/company/claim",
      token: "desktop-tok",
      body: { invitation: COMPANY_INVITATION },
    });

    const badOAuth = await invokeRoute(service, {
      method: "POST",
      path: "/api/xtwork/channels/oauth/start",
      token: "desktop-tok",
      body: { provider: "xai", channelId: COMPANY_CHANNEL_ID },
    });
    expect(badOAuth.status).toBe(403);
    expect(badOAuth.body.code).toBe("TEAM_CHANNEL_IMMUTABLE");
  });

  it("gates company routes server-side until claimed, preserves legacy authorized users, and revokes on logout", async () => {
    const dir = createTempDir();
    const secrets = memorySecrets();
    const manager = new ChannelManager({ dataDir: dir, secretStore: secrets });
    await manager.initialize();
    const service: ModelChannelsService = { manager, reconcileNow: () => Effect.void };

    const initialState = await invokeRoute(service, {
      method: "GET",
      path: "/api/xtwork/channels/state",
      token: "desktop-tok",
    });
    expect(initialState.status).toBe(200);
    expect(initialState.body.companyAccess).toEqual({ eligible: false, revision: 0 });
    expect(
      (initialState.body.catalog as Array<{ category: string }>).some(
        (spec) => spec.category === "company",
      ),
    ).toBe(false);

    const initialCatalog = await invokeRoute(service, {
      method: "GET",
      path: "/api/xtwork/channels/catalog",
      token: "desktop-tok",
    });
    expect(initialCatalog.status).toBe(200);
    expect(
      (initialCatalog.body.catalog as Array<{ category: string }>).some(
        (spec) => spec.category === "company",
      ),
    ).toBe(false);

    for (const path of [
      "/api/xtwork/channels/company/login",
      "/api/xtwork/channels/company/sync",
      "/api/xtwork/channels/company/cancel",
      "/api/xtwork/channels/company/logout",
    ]) {
      const blocked = await invokeRoute(service, {
        method: "POST",
        path,
        token: "desktop-tok",
        body: {},
      });
      expect(blocked.status).toBe(403);
      expect(blocked.body.code).toBe(COMPANY_ACCESS_REQUIRED_CODE);
    }

    const remoteClaim = await invokeRoute(service, {
      method: "POST",
      path: "/api/xtwork/channels/company/claim",
      token: "remote-tok",
      subject: "remote-browser",
      body: { invitation: COMPANY_INVITATION },
    });
    expect(remoteClaim.status).toBe(403);

    const invalidClaim = await invokeRoute(service, {
      method: "POST",
      path: "/api/xtwork/channels/company/claim",
      token: "desktop-tok",
      body: { invitation: "not-a-valid-code" },
    });
    expect(invalidClaim.status).toBe(400);
    expect(invalidClaim.body.accepted).toBe(false);
    expect(JSON.stringify(invalidClaim.body)).not.toContain("not-a-valid-code");

    const validClaim = await invokeRoute(service, {
      method: "POST",
      path: "/api/xtwork/channels/company/claim",
      token: "desktop-tok",
      body: { invitation: `${COMPANY_INVITATION}\r\n` },
    });
    expect(validClaim.status).toBe(200);
    expect(validClaim.body.accepted).toBe(true);
    expect(validClaim.body.companyAccess.eligible).toBe(true);
    expect(validClaim.body.state.companyAuth.phase).toBe("signed-out");
    expect(validClaim.body.state.zeroChannelState).toBe(true);
    expect(JSON.stringify(validClaim.body)).not.toContain(COMPANY_INVITATION);

    const legacyDir = createTempDir();
    const legacySecrets = memorySecrets();
    await legacySecrets.set(
      "company:xiaotong-work-team",
      JSON.stringify({
        apiKey: "sk-legacy-route-1234",
        member: { subject: "s-legacy", name: "老用户", userId: 3, username: "olduser" },
      }),
    );
    const legacyManager = new ChannelManager({ dataDir: legacyDir, secretStore: legacySecrets });
    await legacyManager.initialize();
    const legacyService: ModelChannelsService = {
      manager: legacyManager,
      reconcileNow: () => Effect.void,
    };

    const legacyState = await invokeRoute(legacyService, {
      method: "GET",
      path: "/api/xtwork/channels/state",
      token: "desktop-tok",
    });
    expect(legacyState.status).toBe(200);
    expect(legacyState.body.companyAccess.eligible).toBe(true);
    expect(legacyState.body.companyAuth.phase).toBe("signed-in");

    const loggedOut = await invokeRoute(legacyService, {
      method: "POST",
      path: "/api/xtwork/channels/company/logout",
      token: "desktop-tok",
      body: {},
    });
    expect(loggedOut.status).toBe(200);
    expect(loggedOut.body.loggedOut).toBe(true);
    expect(loggedOut.body.state.companyAccess.eligible).toBe(false);
    expect(loggedOut.body.state.companyAuth.phase).toBe("signed-out");

    const postLogoutLogin = await invokeRoute(legacyService, {
      method: "POST",
      path: "/api/xtwork/channels/company/login",
      token: "desktop-tok",
      body: {},
    });
    expect(postLogoutLogin.status).toBe(403);
    expect(postLogoutLogin.body.code).toBe(COMPANY_ACCESS_REQUIRED_CODE);

    for (const statusCode of [401, 403] as const) {
      const syncDir = createTempDir();
      const syncSecrets = memorySecrets();
      await syncSecrets.set(
        "company:xiaotong-work-team",
        JSON.stringify({
          apiKey: "sk-expired-sync-1234",
          member: { subject: `s-sync-${statusCode}`, name: "同步成员", userId: 4, username: "syncuser" },
        }),
      );
      let syncReconciles = 0;
      const syncManager = new ChannelManager({
        dataDir: syncDir,
        secretStore: syncSecrets,
        fetchImpl: async () => new Response(JSON.stringify({ error: "denied" }), { status: statusCode }),
      });
      await syncManager.initialize();
      const syncService: ModelChannelsService = {
        manager: syncManager,
        reconcileNow: () =>
          Effect.sync(() => {
            syncReconciles += 1;
          }),
      };
      const syncRes = await invokeRoute(syncService, {
        method: "POST",
        path: "/api/xtwork/channels/company/sync",
        token: "desktop-tok",
        body: { selectDefault: false },
      });
      expect(syncRes.status).toBe(200);
      expect(syncRes.body.ok).toBe(false);
      expect(typeof syncRes.body.syncError).toBe("string");
      expect(syncRes.body.syncError.length).toBeGreaterThan(0);
      expect(syncRes.body.models).toEqual([]);
      expect(syncRes.body.state.companyAccess.eligible).toBe(false);
      expect(syncRes.body.state.companyAuth.phase).toBe("signed-out");
      expect(syncRes.body.state.companyAuth.error).toBeUndefined();
      expect(syncReconciles).toBe(1);
      await syncManager.close();
    }

    const retryDir = createTempDir();
    const retrySecrets = memorySecrets();
    await retrySecrets.set(
      "company:xiaotong-work-team",
      JSON.stringify({
        apiKey: "sk-http-retry-1234",
        member: { subject: "s-http-retry", name: "重试用户", userId: 5, username: "httpretry" },
      }),
    );
    let logoutReconciles = 0;
    const retryManager = new ChannelManager({ dataDir: retryDir, secretStore: retrySecrets });
    await retryManager.initialize();
    const retryService: ModelChannelsService = {
      manager: retryManager,
      reconcileNow: () =>
        Effect.sync(() => {
          logoutReconciles += 1;
        }),
    };
    const retryChannelsDir = join(retryDir, "channels");
    const conflictReturnBadge = await invokeRoute(retryService, {
      method: "POST",
      path: "/api/xtwork/channels/company/logout",
      token: "desktop-tok",
      body: { onlyWhenSignedOut: true },
    });
    expect(conflictReturnBadge.status).toBe(409);
    expect(conflictReturnBadge.body.code).toBe("COMPANY_AUTH_STATE_CHANGED");
    expect(conflictReturnBadge.body.state.companyAuth.phase).toBe("signed-in");
    expect(conflictReturnBadge.body.state.companyAccess.eligible).toBe(true);

    chmodSync(retryChannelsDir, 0o500);
    try {
      const failedLogout = await invokeRoute(retryService, {
        method: "POST",
        path: "/api/xtwork/channels/company/logout",
        token: "desktop-tok",
        body: {},
      });
      expect(failedLogout.status).toBe(500);
      expect(failedLogout.body.code).toBe("COMPANY_ACCESS_REVOKE_FAILED");
      expect(failedLogout.body.state.companyAccess.eligible).toBe(true);
      expect(failedLogout.body.state.companyAuth.phase).toBe("signed-out");
      expect(failedLogout.body.state.channels).toEqual([]);
      expect(logoutReconciles).toBe(2);
    } finally {
      chmodSync(retryChannelsDir, 0o700);
    }
    const retriedLogout = await invokeRoute(retryService, {
      method: "POST",
      path: "/api/xtwork/channels/company/logout",
      token: "desktop-tok",
      body: { onlyWhenSignedOut: true },
    });
    expect(retriedLogout.status).toBe(200);
    expect(retriedLogout.body.loggedOut).toBe(true);
    expect(retriedLogout.body.state.companyAccess.eligible).toBe(false);
    expect(logoutReconciles).toBe(3);
    await retryManager.close();
  });

  it("skips Pi refresh and selection mutation on signed-out company/claim while refreshing when already signed in or on channel mutations", async () => {
    const runWithService = async (
      manager: ChannelManager,
      work: (ctx: {
        readonly service: ModelChannelsService;
        readonly refreshedInstances: string[];
        readonly settingsUpdates: Array<Record<string, unknown>>;
      }) => Promise<void>,
    ) => {
      const refreshedInstances: string[] = [];
      const settingsUpdates: Array<Record<string, unknown>> = [];
      const registryLayer = Layer.succeed(ProviderRegistry.ProviderRegistry, {
        refreshInstance: (instanceId: string) =>
          Effect.sync(() => {
            refreshedInstances.push(instanceId);
          }),
      } as unknown as Context.Service.Shape<typeof ProviderRegistry.ProviderRegistry>);
      const settingsLayer = Layer.succeed(ServerSettings.ServerSettingsService, {
        getSettings: Effect.succeed({
          defaultModelSelection: { instanceId: PI_INSTANCE_ID, model: "default" },
        }),
        updateSettings: (patch: Record<string, unknown>) =>
          Effect.sync(() => {
            settingsUpdates.push(patch);
          }),
      } as unknown as Context.Service.Shape<typeof ServerSettings.ServerSettingsService>);

      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const service = yield* makeService({ manager }).pipe(
              Effect.provide(Layer.merge(registryLayer, settingsLayer)),
            );
            yield* Effect.promise(() =>
              work({ service, refreshedInstances, settingsUpdates }),
            );
          }),
        ),
      );
    };

    const signedOutDir = createTempDir();
    let signedOutCatalogEvents = 0;
    const signedOutManager = new ChannelManager({
      dataDir: signedOutDir,
      secretStore: memorySecrets(),
      onCatalogChanged: () => {
        signedOutCatalogEvents += 1;
      },
    });
    await runWithService(signedOutManager, async ({ service, refreshedInstances, settingsUpdates }) => {
      signedOutCatalogEvents = 0;
      refreshedInstances.length = 0;
      settingsUpdates.length = 0;

      const badClaim = await invokeRoute(service, {
        method: "POST",
        path: "/api/xtwork/channels/company/claim",
        token: "desktop-tok",
        body: { invitation: "invalid-code" },
      });
      expect(badClaim.status).toBe(400);
      expect(refreshedInstances).toEqual([]);

      const firstClaim = await invokeRoute(service, {
        method: "POST",
        path: "/api/xtwork/channels/company/claim",
        token: "desktop-tok",
        body: { invitation: COMPANY_INVITATION },
      });
      expect(firstClaim.status).toBe(200);
      expect(firstClaim.body.accepted).toBe(true);
      expect(firstClaim.body.companyAccess.eligible).toBe(true);
      expect(firstClaim.body.state.companyAuth.phase).toBe("signed-out");
      expect("catalogChanged" in firstClaim.body).toBe(false);

      const secondClaim = await invokeRoute(service, {
        method: "POST",
        path: "/api/xtwork/channels/company/claim",
        token: "desktop-tok",
        body: { invitation: COMPANY_INVITATION },
      });
      expect(secondClaim.status).toBe(200);
      expect(secondClaim.body.accepted).toBe(true);
      expect(secondClaim.body.companyAccess.eligible).toBe(true);

      expect(signedOutCatalogEvents).toBe(0);
      expect(refreshedInstances).toEqual([]);
      expect(settingsUpdates).toEqual([]);

      const persistedRaw = readFileSync(
        join(signedOutDir, "channels", "company-access.json"),
        "utf8",
      );
      expect(persistedRaw).not.toContain(COMPANY_INVITATION);
      expect(JSON.parse(persistedRaw).eligible).toBe(true);

      const created = await invokeRoute(service, {
        method: "POST",
        path: "/api/xtwork/channels/create",
        token: "desktop-tok",
        body: {
          name: "My DeepSeek",
          provider: "deepseek",
          baseUrl: "https://api.deepseek.com/anthropic",
          apiKey: "sk-ds-probe-check-12345",
          models: [{ id: "deepseek-chat", name: "DeepSeek Chat", enabled: true }],
        },
      });
      expect(created.status).toBe(200);
      expect(refreshedInstances).toEqual([PI_INSTANCE_ID]);

      const updated = await invokeRoute(service, {
        method: "POST",
        path: "/api/xtwork/channels/update",
        token: "desktop-tok",
        body: { id: created.body.channel.id, mixEnabled: true },
      });
      expect(updated.status).toBe(200);
      expect(refreshedInstances).toEqual([PI_INSTANCE_ID, PI_INSTANCE_ID]);

      const deleted = await invokeRoute(service, {
        method: "POST",
        path: "/api/xtwork/channels/delete",
        token: "desktop-tok",
        body: { id: created.body.channel.id },
      });
      expect(deleted.status).toBe(200);
      expect(refreshedInstances).toEqual([PI_INSTANCE_ID, PI_INSTANCE_ID, PI_INSTANCE_ID]);
    });

    const signedInDir = createTempDir();
    mkdirSync(join(signedInDir, "channels"), { recursive: true });
    writeFileSync(
      join(signedInDir, "channels", "company-access.json"),
      JSON.stringify({ version: 1, eligible: false, revision: 1, updatedAt: 1 }),
      "utf8",
    );
    const signedInSecrets = memorySecrets();
    await signedInSecrets.set(
      "company:xiaotong-work-team",
      JSON.stringify({
        apiKey: "sk-signed-in-claim-1234",
        member: { subject: "s-signed-in", name: "已登录成员", userId: 7, username: "signedin" },
      }),
    );
    let signedInCatalogEvents = 0;
    const signedInManager = new ChannelManager({
      dataDir: signedInDir,
      secretStore: signedInSecrets,
      onCatalogChanged: () => {
        signedInCatalogEvents += 1;
      },
    });
    await runWithService(signedInManager, async ({ service, refreshedInstances }) => {
      signedInCatalogEvents = 0;
      refreshedInstances.length = 0;

      expect(service.manager.isCompanyAccessEligible()).toBe(false);
      expect(service.manager.getState().channels).toEqual([]);

      const reclaimed = await invokeRoute(service, {
        method: "POST",
        path: "/api/xtwork/channels/company/claim",
        token: "desktop-tok",
        body: { invitation: COMPANY_INVITATION },
      });
      expect(reclaimed.status).toBe(200);
      expect(reclaimed.body.accepted).toBe(true);
      expect(reclaimed.body.companyAccess.eligible).toBe(true);
      expect(reclaimed.body.state.companyAuth.phase).toBe("signed-in");
      expect(
        (reclaimed.body.state.channels as Array<{ id: string }>).some(
          (ch) => ch.id === COMPANY_CHANNEL_ID,
        ),
      ).toBe(true);
      expect(signedInCatalogEvents).toBeGreaterThan(0);
      expect(refreshedInstances).toEqual([PI_INSTANCE_ID]);
    });
  });
});
