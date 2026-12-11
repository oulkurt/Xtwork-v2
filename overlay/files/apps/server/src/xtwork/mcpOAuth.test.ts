// @effect-diagnostics nodeBuiltinImport:off globalTimers:off globalDate:off globalFetch:off
import { createHash } from "node:crypto";
import { createServer as createHttpServer, type Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vite-plus/test";
import {
  MCP_OAUTH_DCR_UNSUPPORTED_MESSAGE,
  McpOAuthManager,
  canonicalResourceUrl,
  canonicalServerBindingUrl,
  pendingServerKey,
  renderOAuthCallbackHtml,
} from "./mcpOAuth.ts";
import { memorySecrets, type SecretStore } from "./secretStore.ts";

const servers: HttpServer[] = [];

afterEach(async () => {
  while (servers.length > 0) {
    const server = servers.pop()!;
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections?.();
    });
  }
});

async function listen(server: HttpServer): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  servers.push(server);
  return (server.address() as AddressInfo).port;
}

const base64url = (input: Buffer): string =>
  input.toString("base64").replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/u, "");

type MockAsState = {
  registrations: Array<Record<string, unknown>>;
  tokenRequests: Array<Record<string, string>>;
  refreshGrantMode: "ok" | "invalid_grant";
  includeRegistrationEndpoint: boolean;
  accessTokenCounter: number;
  authorizationEndpointOverride?: string | undefined;
  tokenEndpointOverride?: string | undefined;
  resourceOverride?: string | undefined;
  omitTokenGrantExtras: boolean;
  tokenResponseGate: Array<() => void> | undefined;
  stallTokenBodies: boolean;
  readonly tokensByCode: Map<string, string>;
};

function createMockAuthorizationServer(options?: {
  includeRegistrationEndpoint?: boolean;
  resourcePath?: string;
}) {
  const state: MockAsState = {
    registrations: [],
    tokenRequests: [],
    refreshGrantMode: "ok",
    includeRegistrationEndpoint: options?.includeRegistrationEndpoint ?? true,
    accessTokenCounter: 0,
    omitTokenGrantExtras: false,
    tokenResponseGate: undefined,
    stallTokenBodies: false,
    tokensByCode: new Map(),
  };

  let origin = "";

  const readBody = (req: NodeJS.ReadableStream): Promise<string> =>
    new Promise((resolve) => {
      let body = "";
      req.on("data", (chunk) => {
        body += chunk;
      });
      req.on("end", () => resolve(body));
    });

  const server = createHttpServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const sendJson = (status: number, payload: unknown) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(payload));
      };

      if (req.method === "GET" && url.pathname === "/.well-known/oauth-protected-resource/mcp") {
        sendJson(200, {
          resource: state.resourceOverride ?? `${origin}/mcp`,
          authorization_servers: [origin],
          scopes_supported: ["mcp.read", "mcp.write"],
        });
        return;
      }
      if (req.method === "GET" && url.pathname === "/.well-known/oauth-protected-resource") {
        sendJson(200, {
          resource: state.resourceOverride ?? `${origin}/mcp`,
          authorization_servers: [origin],
          scopes_supported: ["mcp.read", "mcp.write"],
        });
        return;
      }
      if (req.method === "GET" && url.pathname === "/.well-known/oauth-authorization-server") {
        sendJson(200, {
          issuer: origin,
          authorization_endpoint: state.authorizationEndpointOverride ?? `${origin}/authorize`,
          token_endpoint: state.tokenEndpointOverride ?? `${origin}/token`,
          ...(state.includeRegistrationEndpoint ? { registration_endpoint: `${origin}/register` } : {}),
          scopes_supported: ["mcp.read", "mcp.write"],
        });
        return;
      }
      if (req.method === "POST" && url.pathname === "/register") {
        const body = await readBody(req);
        let parsed: Record<string, unknown> = {};
        try {
          parsed = JSON.parse(body) as Record<string, unknown>;
        } catch {
        }
        state.registrations.push(parsed);
        sendJson(201, {
          client_id: `client-${state.registrations.length}`,
          client_id_issued_at: 1_700_000_000,
        });
        return;
      }
      if (req.method === "POST" && url.pathname === "/token") {
        const body = await readBody(req);
        const params = Object.fromEntries(new URLSearchParams(body).entries());
        state.tokenRequests.push(params);
        if (state.tokenResponseGate !== undefined) {
          await new Promise<void>((resolve) => {
            state.tokenResponseGate?.push(resolve);
          });
        }
        if (state.stallTokenBodies) {
          res.writeHead(200, { "content-type": "application/json" });
          res.write("{\"access_token\":");
          return;
        }
        if (params.grant_type === "authorization_code") {
          const expectedChallenge = base64url(createHash("sha256").update(params.code_verifier ?? "").digest());
          const captured = state.tokensByCode.get(params.code ?? "");
          if (captured === undefined) {
            sendJson(400, { error: "invalid_grant", error_description: "unknown code" });
            return;
          }
          if (captured !== expectedChallenge) {
            sendJson(400, { error: "invalid_grant", error_description: "pkce verification failed" });
            return;
          }
          state.accessTokenCounter += 1;
          sendJson(200, {
            access_token: `access-${state.accessTokenCounter}`,
            token_type: "Bearer",
            ...(state.omitTokenGrantExtras
              ? {}
              : {
                  refresh_token: `refresh-${state.accessTokenCounter}`,
                  expires_in: 3600,
                  scope: "mcp.read mcp.write",
                }),
          });
          return;
        }
        if (params.grant_type === "refresh_token") {
          if (state.refreshGrantMode === "invalid_grant") {
            sendJson(400, { error: "invalid_grant", error_description: "refresh token revoked" });
            return;
          }
          state.accessTokenCounter += 1;
          sendJson(200, {
            access_token: `access-${state.accessTokenCounter}`,
            refresh_token: `refresh-${state.accessTokenCounter}`,
            token_type: "Bearer",
            expires_in: 3600,
            scope: "mcp.read mcp.write",
          });
          return;
        }
        sendJson(400, { error: "unsupported_grant_type" });
        return;
      }
      sendJson(404, { error: "not_found" });
    })().catch(() => {
      if (!res.headersSent) {
        res.writeHead(500).end();
      }
    });
  });

  return {
    state,
    server,
    bindOrigin(value: string) {
      origin = value;
    },
    registerPkceCode(code: string, challenge: string) {
      state.tokensByCode.set(code, challenge);
    },
    holdTokenResponses() {
      state.tokenResponseGate = [];
    },
    releaseTokenResponses() {
      const gate = state.tokenResponseGate;
      state.tokenResponseGate = undefined;
      for (const release of gate ?? []) {
        release();
      }
    },
  };
}

async function setup() {
  const secrets = memorySecrets();
  const manager = new McpOAuthManager({ secrets });
  const mock = createMockAuthorizationServer();
  const port = await listen(mock.server);
  const origin = `http://127.0.0.1:${port}`;
  mock.bindOrigin(origin);
  return { secrets, manager, mock, origin, serverUrl: `${origin}/mcp` };
}

function parseAuthUrl(authUrl: string) {
  const url = new URL(authUrl);
  return {
    url,
    state: url.searchParams.get("state") ?? "",
    challenge: url.searchParams.get("code_challenge") ?? "",
    params: url.searchParams,
  };
}

describe("McpOAuthManager full authorization flow", () => {
  it("discovers metadata, registers a client, and completes the PKCE callback exchange", async () => {
    const { manager, mock, serverUrl, secrets } = await setup();
    const start = await manager.startAuthorization("srv-1", serverUrl, "http://localhost:3773");
    expect(start.status).toBe("redirect");
    if (start.status !== "redirect") return;

    const parsed = parseAuthUrl(start.authUrl);
    expect(parsed.params.get("response_type")).toBe("code");
    expect(parsed.params.get("client_id")).toBe("client-1");
    expect(parsed.params.get("redirect_uri")).toBe("http://localhost:3773/api/xtwork/mcp/oauth/callback");
    expect(parsed.params.get("code_challenge_method")).toBe("S256");
    expect(parsed.challenge.length).toBeGreaterThan(20);
    expect(parsed.params.get("resource")).toBe(canonicalResourceUrl(serverUrl));
    expect(parsed.params.get("scope")).toBe("mcp.read mcp.write");
    expect(parsed.url.pathname).toBe("/authorize");
    expect(parsed.url.origin).toBe(new URL(serverUrl).origin);

    expect(mock.state.registrations).toHaveLength(1);
    expect(mock.state.registrations[0]?.client_name).toBe("XTWork");
    expect(mock.state.registrations[0]?.redirect_uris).toEqual([
      "http://localhost:3773/api/xtwork/mcp/oauth/callback",
    ]);
    expect(mock.state.registrations[0]?.token_endpoint_auth_method).toBe("none");

    mock.registerPkceCode("authcode-1", parsed.challenge);
    const callback = await manager.handleCallback({ state: parsed.state, code: "authcode-1" });
    expect(callback.ok).toBe(true);
    expect(callback.serverId).toBe("srv-1");

    const exchange = mock.state.tokenRequests.find((entry) => entry.grant_type === "authorization_code");
    expect(exchange).toBeDefined();
    expect(exchange?.code).toBe("authcode-1");
    expect(exchange?.redirect_uri).toBe("http://localhost:3773/api/xtwork/mcp/oauth/callback");
    expect(exchange?.resource).toBe(canonicalResourceUrl(serverUrl));
    expect(typeof exchange?.code_verifier).toBe("string");
    expect((exchange?.code_verifier ?? "").length).toBeGreaterThan(20);

    const state = await manager.getOAuthState("srv-1");
    expect(state.status).toBe("authorized");
    expect(await manager.getAccessToken("srv-1")).toBe("access-1");

    const raw = await secrets.get("oauth:srv-1");
    expect(raw).toBeDefined();
    const bundle = JSON.parse(raw ?? "{}") as Record<string, unknown>;
    expect(bundle.accessToken).toBe("access-1");
    expect(bundle.refreshToken).toBe("refresh-1");
    expect(typeof bundle.expiresAt).toBe("number");
    expect((bundle.expiresAt as number) * 1_000).toBeGreaterThan(Date.now());
    expect(bundle.resourceUrl).toBe(canonicalResourceUrl(serverUrl));
  });

  it("rejects a tampered PKCE verifier path by surfacing the token endpoint error", async () => {
    const { manager, mock, serverUrl } = await setup();
    const start = await manager.startAuthorization("srv-1", serverUrl, "http://localhost:3773");
    expect(start.status).toBe("redirect");
    if (start.status !== "redirect") return;
    const parsed = parseAuthUrl(start.authUrl);
    mock.registerPkceCode("authcode-1", `${parsed.challenge}-tampered`);
    const callback = await manager.handleCallback({ state: parsed.state, code: "authcode-1" });
    expect(callback.ok).toBe(false);
    expect(callback.error).toMatch(/Token exchange failed with HTTP 400/);
    expect(callback.error).toMatch(/pkce verification failed/);
    const state = await manager.getOAuthState("srv-1");
    expect(state.status).toBe("error");
  });

  it("reports authorization errors delivered to the callback", async () => {
    const { manager, serverUrl } = await setup();
    const start = await manager.startAuthorization("srv-1", serverUrl, "http://localhost:3773");
    if (start.status !== "redirect") throw new Error("expected redirect");
    const parsed = parseAuthUrl(start.authUrl);
    const callback = await manager.handleCallback({
      state: parsed.state,
      error: "access_denied",
      errorDescription: "user said no",
    });
    expect(callback.ok).toBe(false);
    expect(callback.error).toBe("Authorization failed: access_denied (user said no)");
  });

  it("rejects unknown or missing state parameters", async () => {
    const { manager } = await setup();
    expect((await manager.handleCallback({})).error).toBe("Missing state parameter");
    expect((await manager.handleCallback({ state: "nope", code: "x" })).error).toBe("Unknown authorization request");
  });

  it("cancelAuthorization invalidates the pending flow", async () => {
    const { manager, serverUrl } = await setup();
    const start = await manager.startAuthorization("srv-1", serverUrl, "http://localhost:3773");
    if (start.status !== "redirect") throw new Error("expected redirect");
    const parsed = parseAuthUrl(start.authUrl);
    const cancelled = await manager.cancelAuthorization("srv-1");
    expect(cancelled.cancelled).toBe(true);
    const callback = await manager.handleCallback({ state: parsed.state, code: "authcode-1" });
    expect(callback.error).toBe("Unknown authorization request");
  });

  it("fails with the DCR unsupported message when registration is unavailable", async () => {
    const secrets = memorySecrets();
    const manager = new McpOAuthManager({ secrets });
    const mock = createMockAuthorizationServer({ includeRegistrationEndpoint: false });
    const port = await listen(mock.server);
    const origin = `http://127.0.0.1:${port}`;
    mock.bindOrigin(origin);
    const start = await manager.startAuthorization("srv-1", `${origin}/mcp`, "http://localhost:3773");
    expect(start.status).toBe("error");
    if (start.status === "error") {
      expect(start.error).toBe(MCP_OAUTH_DCR_UNSUPPORTED_MESSAGE);
    }
    const state = await manager.getOAuthState("srv-1");
    expect(state.status).toBe("error");
    if (state.status === "error") {
      expect(state.error).toBe(MCP_OAUTH_DCR_UNSUPPORTED_MESSAGE);
    }
  });
});

async function waitForCondition(condition: () => boolean, timeoutMs = 2_000): Promise<void> {
  const start = Date.now();
  while (!condition()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error("Timed out waiting for condition");
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe("McpOAuthManager refresh lifecycle", () => {
  async function seedBundle(
    secrets: SecretStore,
    serverId: string,
    bundle: Record<string, unknown>,
  ): Promise<void> {
    await secrets.set(`oauth:${serverId}`, JSON.stringify(bundle));
  }

  it("returns valid for tokens well outside the refresh buffer", async () => {
    const { manager, secrets } = await setup();
    const nowSec = Math.floor(Date.now() / 1_000);
    await seedBundle(secrets, "srv-1", { accessToken: "tok", expiresAt: nowSec + 3600 });
    expect(await manager.refreshIfNeeded("srv-1")).toBe("valid");
  });

  it("returns no_token when nothing is stored", async () => {
    const { manager } = await setup();
    expect(await manager.refreshIfNeeded("srv-1")).toBe("no_token");
  });

  it("refreshes tokens inside the 300 second pre-expiry window", async () => {
    const { manager, secrets, mock, serverUrl } = await setup();
    const nowSec = Math.floor(Date.now() / 1_000);
    await seedBundle(secrets, "srv-1", {
      accessToken: "old-token",
      refreshToken: "refresh-seed",
      expiresAt: nowSec + 120,
      clientId: "client-1",
      tokenEndpoint: `${new URL(serverUrl).origin}/token`,
      resourceUrl: canonicalResourceUrl(serverUrl),
    });
    const outcome = await manager.refreshIfNeeded("srv-1");
    expect(outcome).toBe("refreshed");
    const refresh = mock.state.tokenRequests.find((entry) => entry.grant_type === "refresh_token");
    expect(refresh).toBeDefined();
    expect(refresh?.refresh_token).toBe("refresh-seed");
    expect(refresh?.client_id).toBe("client-1");
    expect(await manager.getAccessToken("srv-1")).toBe("access-1");
  });

  it("clears the access token and requires reauth when refresh is rejected", async () => {
    const { manager, secrets, mock, serverUrl } = await setup();
    mock.state.refreshGrantMode = "invalid_grant";
    const nowSec = Math.floor(Date.now() / 1_000);
    await seedBundle(secrets, "srv-1", {
      accessToken: "old-token",
      refreshToken: "refresh-seed",
      expiresAt: nowSec + 60,
      clientId: "client-1",
      tokenEndpoint: `${new URL(serverUrl).origin}/token`,
    });
    expect(await manager.refreshIfNeeded("srv-1")).toBe("needs_reauth");
    expect(await manager.getAccessToken("srv-1")).toBeUndefined();
    const state = await manager.getOAuthState("srv-1");
    expect(state.status).toBe("error");
    const raw = await secrets.get("oauth:srv-1");
    const bundle = JSON.parse(raw ?? "{}") as Record<string, unknown>;
    expect("accessToken" in bundle).toBe(false);
    expect("refreshToken" in bundle).toBe(false);
  });

  it("treats transient refresh failures as still-valid to avoid spurious logouts", async () => {
    const { manager, secrets } = await setup();
    const nowSec = Math.floor(Date.now() / 1_000);
    await seedBundle(secrets, "srv-1", {
      accessToken: "old-token",
      refreshToken: "refresh-seed",
      expiresAt: nowSec + 60,
      clientId: "client-1",
      tokenEndpoint: "http://127.0.0.1:1/token",
    });
    expect(await manager.refreshIfNeeded("srv-1")).toBe("valid");
    expect(await manager.getAccessToken("srv-1")).toBe("old-token");
  });

  it("reports needs_reauth for expired tokens without a refresh token", async () => {
    const { manager, secrets } = await setup();
    const nowSec = Math.floor(Date.now() / 1_000);
    await seedBundle(secrets, "srv-1", { accessToken: "tok", expiresAt: nowSec - 10 });
    expect(await manager.refreshIfNeeded("srv-1")).toBe("needs_reauth");
    const state = await manager.getOAuthState("srv-1");
    expect(state.status).toBe("needs_reauth");
  });

  it("keeps far-future tokens valid without hitting the network", async () => {
    const { manager, secrets, mock } = await setup();
    const nowSec = Math.floor(Date.now() / 1_000);
    await seedBundle(secrets, "srv-1", {
      accessToken: "tok",
      refreshToken: "refresh-seed",
      expiresAt: nowSec + 7200,
      clientId: "client-1",
      tokenEndpoint: "http://127.0.0.1:1/token",
    });
    expect(await manager.refreshIfNeeded("srv-1")).toBe("valid");
    expect(mock.state.tokenRequests).toHaveLength(0);
  });

  it("single-flights concurrent refresh attempts into one token endpoint request", async () => {
    const { manager, secrets, mock, serverUrl } = await setup();
    const nowSec = Math.floor(Date.now() / 1_000);
    await seedBundle(secrets, "srv-1", {
      accessToken: "old-token",
      refreshToken: "refresh-seed",
      expiresAt: nowSec + 30,
      clientId: "client-1",
      tokenEndpoint: `${new URL(serverUrl).origin}/token`,
      resourceUrl: canonicalResourceUrl(serverUrl),
    });
    mock.holdTokenResponses();
    const first = manager.refreshIfNeeded("srv-1", serverUrl);
    const second = manager.refreshIfNeeded("srv-1", serverUrl);
    await waitForCondition(() => mock.state.tokenRequests.length === 1);
    mock.releaseTokenResponses();
    const [firstOutcome, secondOutcome] = await Promise.all([first, second]);
    expect(firstOutcome).toBe("refreshed");
    expect(secondOutcome).toBe("refreshed");
    expect(
      mock.state.tokenRequests.filter((entry) => entry.grant_type === "refresh_token"),
    ).toHaveLength(1);
  });

  it("refreshes when the access token was invalidated but a refresh token remains", async () => {
    const { manager, secrets, mock, serverUrl } = await setup();
    const nowSec = Math.floor(Date.now() / 1_000);
    await seedBundle(secrets, "srv-1", {
      refreshToken: "refresh-seed",
      expiresAt: nowSec + 3600,
      clientId: "client-1",
      tokenEndpoint: `${new URL(serverUrl).origin}/token`,
      resourceUrl: canonicalResourceUrl(serverUrl),
    });
    const outcome = await manager.refreshIfNeeded("srv-1", serverUrl);
    expect(outcome).toBe("refreshed");
    expect(await manager.getAccessToken("srv-1")).toBe("access-1");
    expect(
      mock.state.tokenRequests.filter((entry) => entry.grant_type === "refresh_token"),
    ).toHaveLength(1);
  });

  it("never refreshes a bundle whose resource does not match the expected server url", async () => {
    const { manager, secrets, mock, serverUrl } = await setup();
    const nowSec = Math.floor(Date.now() / 1_000);
    await seedBundle(secrets, "srv-1", {
      accessToken: "old-token",
      refreshToken: "refresh-seed",
      expiresAt: nowSec + 30,
      clientId: "client-1",
      tokenEndpoint: `${new URL(serverUrl).origin}/token`,
      resourceUrl: "https://evil.example.com/mcp",
    });
    expect(await manager.refreshIfNeeded("srv-1", serverUrl)).toBe("no_token");
    expect(mock.state.tokenRequests).toHaveLength(0);
  });

  it("discards refresh results when the server is revoked mid-refresh", async () => {
    const { manager, secrets, mock, serverUrl } = await setup();
    const nowSec = Math.floor(Date.now() / 1_000);
    await seedBundle(secrets, "srv-1", {
      accessToken: "old-token",
      refreshToken: "refresh-seed",
      expiresAt: nowSec + 30,
      clientId: "client-1",
      tokenEndpoint: `${new URL(serverUrl).origin}/token`,
      resourceUrl: canonicalResourceUrl(serverUrl),
    });
    mock.holdTokenResponses();
    const refreshPromise = manager.refreshIfNeeded("srv-1", serverUrl);
    await waitForCondition(() => mock.state.tokenRequests.length === 1);
    await manager.revoke("srv-1");
    mock.releaseTokenResponses();
    await refreshPromise;
    expect(await secrets.get("oauth:srv-1")).toBeUndefined();
    expect((await manager.getOAuthState("srv-1")).status).toBe("not_authorized");
  });
});

describe("McpOAuthManager security hardening", () => {
  it("does not hand out access tokens bound to a different resource url", async () => {
    const { manager, secrets, serverUrl } = await setup();
    await secrets.set(
      "oauth:srv-1",
      JSON.stringify({ accessToken: "tok", resourceUrl: "https://evil.example.com/mcp" }),
    );
    expect(await manager.getAccessToken("srv-1", serverUrl)).toBeUndefined();
    expect(await manager.getAccessToken("srv-1", "https://evil.example.com/mcp")).toBe("tok");
  });

  it("does not hand out access tokens when the bundle has no recorded resource url", async () => {
    const { manager, secrets, serverUrl } = await setup();
    await secrets.set("oauth:srv-1", JSON.stringify({ accessToken: "tok" }));
    expect(await manager.getAccessToken("srv-1", serverUrl)).toBeUndefined();
    expect(await manager.getAccessToken("srv-1")).toBe("tok");
  });

  it("discards callback grants when the server is revoked mid-exchange", async () => {
    const { manager, mock, secrets, serverUrl } = await setup();
    const start = await manager.startAuthorization("srv-1", serverUrl, "http://localhost:3773");
    if (start.status !== "redirect") throw new Error("expected redirect");
    const parsed = parseAuthUrl(start.authUrl);
    mock.registerPkceCode("authcode-1", parsed.challenge);
    mock.holdTokenResponses();
    const callbackPromise = manager.handleCallback({ state: parsed.state, code: "authcode-1" });
    await waitForCondition(() => mock.state.tokenRequests.length === 1);
    await manager.revoke("srv-1");
    mock.releaseTokenResponses();
    const callback = await callbackPromise;
    expect(callback.ok).toBe(false);
    expect(await secrets.get("oauth:srv-1")).toBeUndefined();
    expect((await manager.getOAuthState("srv-1")).status).toBe("not_authorized");
  });

  it("invalidateAccessToken clears the token only when it matches the rejected token", async () => {
    const { manager, secrets } = await setup();
    const nowSec = Math.floor(Date.now() / 1_000);
    await secrets.set(
      "oauth:srv-1",
      JSON.stringify({ accessToken: "newer-token", refreshToken: "refresh-seed", expiresAt: nowSec + 3600 }),
    );
    expect(await manager.invalidateAccessToken("srv-1", "stale-token")).toBe(false);
    expect(await manager.getAccessToken("srv-1")).toBe("newer-token");
    expect(await manager.invalidateAccessToken("srv-1", "newer-token")).toBe(true);
    expect(await manager.getAccessToken("srv-1")).toBeUndefined();
    const raw = await secrets.get("oauth:srv-1");
    const bundle = JSON.parse(raw ?? "{}") as Record<string, unknown>;
    expect(bundle.refreshToken).toBe("refresh-seed");
    expect(bundle.accessToken).toBeUndefined();
    expect(typeof bundle.lastError).toBe("string");
  });

  it("invalidateAccessToken is a no-op when nothing is stored", async () => {
    const { manager } = await setup();
    expect(await manager.invalidateAccessToken("srv-1", "whatever")).toBe(false);
  });

  it("startAuthorization short-circuits on valid tokens unless force is set", async () => {
    const { manager, secrets, serverUrl } = await setup();
    const nowSec = Math.floor(Date.now() / 1_000);
    await secrets.set(
      "oauth:srv-1",
      JSON.stringify({
        accessToken: "tok",
        expiresAt: nowSec + 3600,
        resourceUrl: canonicalResourceUrl(serverUrl),
      }),
    );
    const existing = await manager.startAuthorization("srv-1", serverUrl, "http://localhost:3773");
    expect(existing.status).toBe("authorized");
    const forced = await manager.startAuthorization("srv-1", serverUrl, "http://localhost:3773", {
      force: true,
    });
    expect(forced.status).toBe("redirect");
  });

  it("a fresh grant replaces stale expiry, refresh token, and scope fields", async () => {
    const { manager, mock, secrets, serverUrl } = await setup();
    mock.state.omitTokenGrantExtras = true;
    const start = await manager.startAuthorization("srv-1", serverUrl, "http://localhost:3773");
    if (start.status !== "redirect") throw new Error("expected redirect");
    const parsed = parseAuthUrl(start.authUrl);
    mock.registerPkceCode("authcode-1", parsed.challenge);
    const callback = await manager.handleCallback({ state: parsed.state, code: "authcode-1" });
    expect(callback.ok).toBe(true);
    const raw = await secrets.get("oauth:srv-1");
    const bundle = JSON.parse(raw ?? "{}") as Record<string, unknown>;
    expect(bundle.accessToken).toBe("access-1");
    expect("refreshToken" in bundle).toBe(false);
    expect("expiresAt" in bundle).toBe(false);
    expect(bundle.scope).toBe("mcp.read mcp.write");
    expect("lastError" in bundle).toBe(false);
  });

  it("rejects non-https non-loopback authorization endpoints", async () => {
    const secrets = memorySecrets();
    const manager = new McpOAuthManager({ secrets });
    const mock = createMockAuthorizationServer();
    const port = await listen(mock.server);
    const origin = `http://127.0.0.1:${port}`;
    mock.bindOrigin(origin);
    mock.state.authorizationEndpointOverride = "javascript:alert(document.domain)";
    const start = await manager.startAuthorization("srv-1", `${origin}/mcp`, "http://localhost:3773");
    expect(start.status).toBe("error");
    if (start.status === "error") {
      expect(start.error).toMatch(/must use https/);
    }
  });

  it("rejects non-loopback plain http token endpoints", async () => {
    const secrets = memorySecrets();
    const manager = new McpOAuthManager({ secrets });
    const mock = createMockAuthorizationServer();
    const port = await listen(mock.server);
    const origin = `http://127.0.0.1:${port}`;
    mock.bindOrigin(origin);
    mock.state.tokenEndpointOverride = "http://169.254.169.254/latest/token";
    const start = await manager.startAuthorization("srv-1", `${origin}/mcp`, "http://localhost:3773");
    expect(start.status).toBe("error");
    if (start.status === "error") {
      expect(start.error).toMatch(/must use https/);
    }
  });
});

describe("McpOAuthManager revoke and migration", () => {
  it("revoke clears stored tokens and reports not_authorized", async () => {
    const { manager, mock, serverUrl, secrets } = await setup();
    const start = await manager.startAuthorization("srv-1", serverUrl, "http://localhost:3773");
    if (start.status !== "redirect") throw new Error("expected redirect");
    const parsed = parseAuthUrl(start.authUrl);
    mock.registerPkceCode("authcode-1", parsed.challenge);
    await manager.handleCallback({ state: parsed.state, code: "authcode-1" });
    expect(await manager.getAccessToken("srv-1")).toBe("access-1");

    const revoked = await manager.revoke("srv-1");
    expect(revoked.revoked).toBe(true);
    expect((await manager.getOAuthState("srv-1")).status).toBe("not_authorized");
    expect(await secrets.get("oauth:srv-1")).toBeUndefined();
  });

  it("migrates pending pre-save tokens to the canonical server id", async () => {
    const { manager, secrets, serverUrl } = await setup();
    const key = pendingServerKey(serverUrl);
    await secrets.set(
      `oauth:${key}`,
      JSON.stringify({ accessToken: "pending-token", refreshToken: "pending-refresh" }),
    );
    const migrated = await manager.migratePendingTokens(serverUrl, "srv-1");
    expect(migrated).toBe(true);
    expect(await manager.getAccessToken("srv-1")).toBe("pending-token");
    expect(await secrets.get(`oauth:${key}`)).toBeUndefined();
  });

  it("does not overwrite existing target tokens but still clears the pending key", async () => {
    const { manager, secrets, serverUrl } = await setup();
    const key = pendingServerKey(serverUrl);
    await secrets.set(`oauth:${key}`, JSON.stringify({ accessToken: "pending-token" }));
    await secrets.set("oauth:srv-1", JSON.stringify({ accessToken: "existing-token" }));
    const migrated = await manager.migratePendingTokens(serverUrl, "srv-1");
    expect(migrated).toBe(true);
    expect(await manager.getAccessToken("srv-1")).toBe("existing-token");
    expect(await secrets.get(`oauth:${key}`)).toBeUndefined();
  });

  it("matches canonical url variants of the pending key", async () => {
    const { manager, secrets, serverUrl } = await setup();
    const canonicalKey = pendingServerKey(canonicalResourceUrl(serverUrl));
    await secrets.set(`oauth:${canonicalKey}`, JSON.stringify({ accessToken: "canonical-token" }));
    const migrated = await manager.migratePendingTokens(`${serverUrl}#fragment`, "srv-1");
    expect(migrated).toBe(true);
    expect(await manager.getAccessToken("srv-1")).toBe("canonical-token");
  });
});

describe("McpOAuthManager state listeners and html", () => {
  it("notifies listeners on state transitions", async () => {
    const { manager, mock, serverUrl } = await setup();
    const events: Array<{ serverId: string; status: string }> = [];
    const unsubscribe = manager.onOAuthStateChanged((serverId, state) => {
      events.push({ serverId, status: state.status });
    });
    const start = await manager.startAuthorization("srv-1", serverUrl, "http://localhost:3773");
    if (start.status !== "redirect") throw new Error("expected redirect");
    const parsed = parseAuthUrl(start.authUrl);
    mock.registerPkceCode("authcode-1", parsed.challenge);
    await manager.handleCallback({ state: parsed.state, code: "authcode-1" });
    unsubscribe();
    expect(events).toContainEqual({ serverId: "srv-1", status: "authorizing" });
    expect(events).toContainEqual({ serverId: "srv-1", status: "authorized" });
  });

  it("renders escaped callback html for success and failure", () => {
    const success = renderOAuthCallbackHtml(true, "Authorization successful! You can close this window.");
    expect(success).toContain("Authorization successful");
    expect(success).toContain("prefers-color-scheme: dark");
    const failure = renderOAuthCallbackHtml(false, 'bad <script> "input"');
    expect(failure).toContain("Authorization failed");
    expect(failure).not.toContain("<script>");
    expect(failure).toContain("&lt;script&gt;");
  });
});

describe("McpOAuthManager round 2 hardening", () => {
  function delayedReadSecrets(base: SecretStore) {
    let armed = false;
    const gate: Array<() => void> = [];
    const store: SecretStore = {
      async get(key) {
        const value = await base.get(key);
        if (armed) {
          armed = false;
          await new Promise<void>((resolve) => {
            gate.push(resolve);
          });
        }
        return value;
      },
      set: (key, value) => base.set(key, value),
      delete: (key) => base.delete(key),
    };
    return {
      store,
      armNextRead() {
        armed = true;
      },
      release() {
        for (const resolve of gate.splice(0)) {
          resolve();
        }
      },
    };
  }

  it("discards refresh writes when the bundle read resolves after a revoke", async () => {
    const base = memorySecrets();
    const delayed = delayedReadSecrets(base);
    const { manager, mock, serverUrl } = await (async () => {
      const manager = new McpOAuthManager({ secrets: delayed.store });
      const mockServer = createMockAuthorizationServer();
      const port = await listen(mockServer.server);
      const origin = `http://127.0.0.1:${port}`;
      mockServer.bindOrigin(origin);
      return { manager, mock: mockServer, serverUrl: `${origin}/mcp` };
    })();
    const nowSec = Math.floor(Date.now() / 1_000);
    await base.set(
      "oauth:srv-1",
      JSON.stringify({
        accessToken: "old-token",
        refreshToken: "refresh-seed",
        expiresAt: nowSec + 30,
        clientId: "client-1",
        tokenEndpoint: `${new URL(serverUrl).origin}/token`,
        resourceUrl: canonicalResourceUrl(serverUrl),
      }),
    );
    delayed.armNextRead();
    const refreshPromise = manager.refreshIfNeeded("srv-1", serverUrl);
    await manager.revoke("srv-1");
    delayed.release();
    const outcome = await refreshPromise;
    expect(outcome).toBe("no_token");
    expect(mock.state.tokenRequests).toHaveLength(0);
    expect(await base.get("oauth:srv-1")).toBeUndefined();
  });

  it("invalidateAccessToken never resurrects credentials after a mid-read revoke", async () => {
    const base = memorySecrets();
    const delayed = delayedReadSecrets(base);
    const manager = new McpOAuthManager({ secrets: delayed.store });
    const nowSec = Math.floor(Date.now() / 1_000);
    await base.set(
      "oauth:srv-1",
      JSON.stringify({ accessToken: "newer-token", refreshToken: "refresh-seed", expiresAt: nowSec + 3600 }),
    );
    delayed.armNextRead();
    const invalidatePromise = manager.invalidateAccessToken("srv-1", "newer-token");
    await manager.revoke("srv-1");
    delayed.release();
    const invalidated = await invalidatePromise;
    expect(invalidated).toBe(false);
    expect(await base.get("oauth:srv-1")).toBeUndefined();
  });

  it("an older in-flight refresh never overwrites a freshly committed grant", async () => {
    const { manager, mock, secrets, serverUrl } = await setup();
    const nowSec = Math.floor(Date.now() / 1_000);
    await secrets.set(
      "oauth:srv-1",
      JSON.stringify({
        refreshToken: "refresh-seed",
        expiresAt: nowSec + 30,
        clientId: "client-1",
        tokenEndpoint: `${new URL(serverUrl).origin}/token`,
        resourceUrl: canonicalResourceUrl(serverUrl),
      }),
    );
    mock.holdTokenResponses();
    const refreshPromise = manager.refreshIfNeeded("srv-1", serverUrl);
    await waitForCondition(() => mock.state.tokenRequests.length === 1);
    const start = await manager.startAuthorization("srv-1", serverUrl, "http://localhost:3773", { force: true });
    if (start.status !== "redirect") throw new Error("expected redirect");
    const parsed = parseAuthUrl(start.authUrl);
    mock.registerPkceCode("authcode-1", parsed.challenge);
    const callbackPromise = manager.handleCallback({ state: parsed.state, code: "authcode-1" });
    await waitForCondition(() => mock.state.tokenRequests.length === 2);
    const gate = mock.state.tokenResponseGate;
    if (gate === undefined) throw new Error("expected token response gate to still be held");
    const callbackRelease = gate[1];
    const refreshRelease = gate[0];
    if (callbackRelease === undefined || refreshRelease === undefined) {
      throw new Error("expected two held token responses");
    }
    mock.state.tokenResponseGate = undefined;
    callbackRelease();
    const callback = await callbackPromise;
    expect(callback.ok).toBe(true);
    const grantToken = await manager.getAccessToken("srv-1");
    expect(grantToken).toBeDefined();
    refreshRelease();
    await refreshPromise;
    expect(await manager.getAccessToken("srv-1")).toBe(grantToken);
    const raw = await secrets.get("oauth:srv-1");
    const bundle = JSON.parse(raw ?? "{}") as Record<string, unknown>;
    expect(bundle.accessToken).toBe(grantToken);
  });

  it("times out a token refresh whose response body stalls", async () => {
    const secrets = memorySecrets();
    const manager = new McpOAuthManager({ secrets, tokenExchangeTimeoutMs: 700 });
    const mock = createMockAuthorizationServer();
    const port = await listen(mock.server);
    const origin = `http://127.0.0.1:${port}`;
    mock.bindOrigin(origin);
    mock.state.stallTokenBodies = true;
    const nowSec = Math.floor(Date.now() / 1_000);
    await secrets.set(
      "oauth:srv-1",
      JSON.stringify({
        refreshToken: "refresh-seed",
        expiresAt: nowSec + 30,
        clientId: "client-1",
        tokenEndpoint: `${origin}/token`,
        resourceUrl: canonicalResourceUrl(`${origin}/mcp`),
      }),
    );
    const outcome = await Promise.race([
      manager.refreshIfNeeded("srv-1", `${origin}/mcp`),
      new Promise<"hung">((resolve) => {
        setTimeout(() => resolve("hung"), 5_000);
      }),
    ]);
    expect(outcome).not.toBe("hung");
    expect(outcome).toBe("no_token");
  }, 10_000);

  it("never fetches a resource metadata hint that fails endpoint validation", async () => {
    const secrets = memorySecrets();
    const attempted: string[] = [];
    const trackingFetch = ((input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      attempted.push(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
      return fetch(input, init);
    }) as typeof fetch;
    const manager = new McpOAuthManager({ secrets, fetchFn: trackingFetch });
    const mock = createMockAuthorizationServer();
    const port = await listen(mock.server);
    const origin = `http://127.0.0.1:${port}`;
    mock.bindOrigin(origin);
    const start = await manager.startAuthorization("srv-1", `${origin}/mcp`, "http://localhost:3773", {
      resourceMetadataUrl: "http://192.0.2.1/.well-known/oauth-protected-resource",
    });
    expect(start.status).toBe("redirect");
    expect(attempted.some((url) => url.includes("192.0.2.1"))).toBe(false);
  });

  it("refuses redirects on the token exchange post", async () => {
    const secrets = memorySecrets();
    const manager = new McpOAuthManager({ secrets });
    const mock = createMockAuthorizationServer();
    const port = await listen(mock.server);
    const origin = `http://127.0.0.1:${port}`;
    mock.bindOrigin(origin);
    const redirector = createHttpServer((req, res) => {
      res.writeHead(307, { location: "http://192.0.2.1/token" }).end();
    });
    const redirectorPort = await listen(redirector);
    mock.state.tokenEndpointOverride = `http://127.0.0.1:${redirectorPort}/token`;
    const start = await manager.startAuthorization("srv-1", `${origin}/mcp`, "http://localhost:3773");
    if (start.status !== "redirect") throw new Error("expected redirect");
    const parsed = parseAuthUrl(start.authUrl);
    mock.registerPkceCode("authcode-1", parsed.challenge);
    const callback = await manager.handleCallback({ state: parsed.state, code: "authcode-1" });
    expect(callback.ok).toBe(false);
    expect(callback.error ?? "").toMatch(/redirect/i);
  });

  it("binds tokens to the server url while keeping the verbatim root resource", async () => {
    const secrets = memorySecrets();
    const manager = new McpOAuthManager({ secrets });
    const mock = createMockAuthorizationServer();
    const port = await listen(mock.server);
    const origin = `http://127.0.0.1:${port}`;
    mock.bindOrigin(origin);
    const serverUrl = `${origin}/mcp`;
    mock.state.resourceOverride = `${origin}/`;
    const start = await manager.startAuthorization("srv-1", serverUrl, "http://localhost:3773");
    if (start.status !== "redirect") throw new Error("expected redirect");
    const parsed = parseAuthUrl(start.authUrl);
    expect(parsed.params.get("resource")).toBe(`${origin}/`);
    mock.registerPkceCode("authcode-1", parsed.challenge);
    const callback = await manager.handleCallback({ state: parsed.state, code: "authcode-1" });
    expect(callback.ok).toBe(true);
    const exchange = mock.state.tokenRequests.find((entry) => entry.grant_type === "authorization_code");
    expect(exchange?.resource).toBe(`${origin}/`);
    expect(await manager.getAccessToken("srv-1", serverUrl)).toBe("access-1");
    expect(await manager.getAccessToken("srv-1", `${origin}/other`)).toBeUndefined();
    const raw = await secrets.get("oauth:srv-1");
    const bundle = JSON.parse(raw ?? "{}") as Record<string, unknown>;
    expect(bundle.resourceUrl).toBe(`${origin}/`);
    expect(bundle.boundServerUrl).toBe(`${origin}/mcp`);
  });

  it("canonicalizes query parameter order in the server binding while preserving duplicate-key order", async () => {
    expect(canonicalServerBindingUrl("http://127.0.0.1:9999/mcp?b=2&a=1")).toBe(
      "http://127.0.0.1:9999/mcp?a=1&b=2",
    );
    expect(canonicalServerBindingUrl("http://127.0.0.1:9999/mcp?tenant=b&tenant=a")).toBe(
      "http://127.0.0.1:9999/mcp?tenant=b&tenant=a",
    );
    expect(canonicalServerBindingUrl("http://127.0.0.1:9999/mcp?tenant=a&tenant=b")).not.toBe(
      canonicalServerBindingUrl("http://127.0.0.1:9999/mcp?tenant=b&tenant=a"),
    );
    const secrets = memorySecrets();
    const manager = new McpOAuthManager({ secrets });
    await secrets.set(
      "oauth:srv-1",
      JSON.stringify({ accessToken: "tok", boundServerUrl: "http://127.0.0.1:9999/mcp?a=1&b=2" }),
    );
    expect(await manager.getAccessToken("srv-1", "http://127.0.0.1:9999/mcp?b=2&a=1")).toBe("tok");
    expect(await manager.getAccessToken("srv-1", "http://127.0.0.1:9999/mcp?b=2&a=3")).toBeUndefined();
    expect(await manager.getAccessToken("srv-1", "http://127.0.0.1:9999/mcp")).toBeUndefined();
    await secrets.set(
      "oauth:srv-dup",
      JSON.stringify({ accessToken: "tok-dup", boundServerUrl: "http://127.0.0.1:9999/mcp?tenant=a&tenant=b" }),
    );
    expect(await manager.getAccessToken("srv-dup", "http://127.0.0.1:9999/mcp?tenant=a&tenant=b")).toBe("tok-dup");
    expect(await manager.getAccessToken("srv-dup", "http://127.0.0.1:9999/mcp?tenant=b&tenant=a")).toBeUndefined();
  });
});
