// @effect-diagnostics nodeBuiltinImport:off globalTimers:off globalDate:off globalFetch:off
import { createHash, randomBytes } from "node:crypto";
import { MCP_OAUTH_REFRESH_BUFFER_SEC } from "@t3tools/shared/xtworkMcp";
import type { XtworkMcpOAuthState } from "@t3tools/shared/xtworkMcp";
import type { SecretStore } from "./secretStore.ts";

export const MCP_OAUTH_DCR_UNSUPPORTED_MESSAGE =
  'This server does not support automatic OAuth client registration. Configure an access token in the server headers instead (e.g. "Authorization: Bearer <token>").';

const PENDING_FLOW_TTL_MS = 10 * 60 * 1_000;
const DISCOVERY_TIMEOUT_MS = 15_000;
const TOKEN_EXCHANGE_TIMEOUT_MS = 30_000;
const OAUTH_SECRET_KEY_PREFIX = "oauth:";
const PENDING_SERVER_KEY_PREFIX = "pending:";

export type McpOAuthTokenBundle = {
  readonly accessToken?: string | undefined;
  readonly refreshToken?: string | undefined;
  readonly expiresAt?: number | undefined;
  readonly scope?: string | undefined;
  readonly clientId?: string | undefined;
  readonly clientSecret?: string | undefined;
  readonly authorizationServerUrl?: string | undefined;
  readonly tokenEndpoint?: string | undefined;
  readonly registrationEndpoint?: string | undefined;
  readonly resourceUrl?: string | undefined;
  readonly lastError?: string | undefined;
};

export type McpOAuthStartResult =
  | { readonly status: "redirect"; readonly authUrl: string; readonly oauth: XtworkMcpOAuthState }
  | { readonly status: "authorized"; readonly oauth: XtworkMcpOAuthState }
  | { readonly status: "error"; readonly error: string; readonly oauth: XtworkMcpOAuthState };

export type McpOAuthCallbackResult = {
  readonly ok: boolean;
  readonly serverId?: string;
  readonly oauth?: XtworkMcpOAuthState;
  readonly error?: string;
};

export type McpOAuthRefreshOutcome = "valid" | "refreshed" | "needs_reauth" | "no_token";

type PendingFlow = {
  readonly serverId: string;
  readonly serverUrl: string;
  readonly resourceUrl: string;
  readonly authorizationServerUrl: string;
  readonly tokenEndpoint: string;
  readonly registrationEndpoint?: string | undefined;
  readonly redirectUri: string;
  readonly codeVerifier: string;
  readonly clientId: string;
  readonly clientSecret?: string | undefined;
  readonly scope?: string | undefined;
  readonly createdAt: number;
};

type AuthorizationServerMetadata = {
  readonly issuer?: string | undefined;
  readonly authorizationEndpoint: string;
  readonly tokenEndpoint: string;
  readonly registrationEndpoint?: string | undefined;
  readonly scopesSupported?: readonly string[] | undefined;
};

type ProtectedResourceMetadata = {
  readonly resource?: string | undefined;
  readonly authorizationServers: readonly string[];
  readonly scopesSupported?: readonly string[] | undefined;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const asNonEmptyString = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;

const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

const base64url = (input: Buffer | Uint8Array): string =>
  Buffer.from(input).toString("base64").replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/u, "");

const escapeHtml = (value: string): string =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");

export function renderOAuthCallbackHtml(success: boolean, message: string): string {
  const title = success ? "Authorization successful" : "Authorization failed";
  const icon = success
    ? '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6L9 17l-5-5"/></svg>'
    : '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><line x1="15" y1="9" x2="9" y2="15"/><line x1="9" y1="9" x2="15" y2="15"/></svg>';
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>XTWork - OAuth ${success ? "Success" : "Error"}</title>
<style>
:root {
  --background: #ffffff;
  --foreground: #1a1a1a;
  --card: #ffffff;
  --card-border: #e2e8f0;
  --muted: #64748b;
  --accent: ${success ? "#3d8a72" : "#c25656"};
}
@media (prefers-color-scheme: dark) {
  :root {
    --background: #1f2329;
    --foreground: #dcdfe4;
    --card: #272b32;
    --card-border: #3a3f4a;
    --muted: #8b92a4;
    --accent: ${success ? "#5cb98f" : "#e07b7b"};
  }
}
* { margin: 0; padding: 0; box-sizing: border-box; }
body {
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", sans-serif;
  display: flex;
  justify-content: center;
  align-items: center;
  min-height: 100vh;
  background: var(--background);
  color: var(--foreground);
  -webkit-font-smoothing: antialiased;
}
.container {
  text-align: center;
  padding: 48px 56px;
  background: var(--card);
  border: 1px solid var(--card-border);
  border-radius: 16px;
  box-shadow: 0 4px 24px rgba(0, 0, 0, 0.08);
  max-width: 420px;
}
.icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 56px;
  height: 56px;
  border-radius: 50%;
  color: var(--accent);
  border: 2px solid var(--accent);
  margin-bottom: 20px;
}
.icon svg { width: 28px; height: 28px; }
h1 { font-size: 20px; font-weight: 600; margin-bottom: 12px; }
p { font-size: 14px; color: var(--muted); line-height: 1.6; word-break: break-word; }
</style>
</head>
<body>
<div class="container">
<div class="icon">${icon}</div>
<h1>${escapeHtml(title)}</h1>
<p>${escapeHtml(message)}</p>
</div>
</body>
</html>`;
}

function trimTrailingSlash(value: string): string {
  return value.endsWith("/") ? value.slice(0, -1) : value;
}

function wellKnownUrl(origin: string, kind: string, pathname: string, prependPath: boolean): string {
  const suffix = pathname === "/" || pathname === "" ? "" : trimTrailingSlash(pathname);
  return prependPath
    ? `${origin}${suffix}/.well-known/${kind}`
    : `${origin}/.well-known/${kind}${suffix}`;
}

async function fetchJson(
  fetcher: typeof fetch,
  url: string,
  init?: RequestInit,
  timeoutMs = DISCOVERY_TIMEOUT_MS,
): Promise<{ readonly status: number; readonly json: unknown }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(`Request to ${url} timed out.`)), timeoutMs);
  try {
    const response = await fetcher(url, {
      ...(init ?? {}),
      signal: controller.signal,
      headers: {
        accept: "application/json",
        ...(init?.headers as Record<string, string> | undefined),
      },
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return { status: response.status, json: undefined };
    }
    const json: unknown = await response.json();
    return { status: response.status, json };
  } finally {
    clearTimeout(timer);
  }
}

function parseProtectedResourceMetadata(json: unknown): ProtectedResourceMetadata | undefined {
  if (!isRecord(json)) return undefined;
  const servers = Array.isArray(json.authorization_servers)
    ? json.authorization_servers.filter((entry): entry is string => typeof entry === "string" && entry.length > 0)
    : [];
  const scopes = Array.isArray(json.scopes_supported)
    ? json.scopes_supported.filter((entry): entry is string => typeof entry === "string" && entry.length > 0)
    : undefined;
  return {
    ...(typeof json.resource === "string" ? { resource: json.resource } : {}),
    authorizationServers: servers,
    ...(scopes !== undefined ? { scopesSupported: scopes } : {}),
  };
}

function parseAuthorizationServerMetadata(json: unknown): AuthorizationServerMetadata | undefined {
  if (!isRecord(json)) return undefined;
  const authorizationEndpoint = asNonEmptyString(json.authorization_endpoint);
  const tokenEndpoint = asNonEmptyString(json.token_endpoint);
  if (authorizationEndpoint === undefined || tokenEndpoint === undefined) return undefined;
  const scopes = Array.isArray(json.scopes_supported)
    ? json.scopes_supported.filter((entry): entry is string => typeof entry === "string" && entry.length > 0)
    : undefined;
  return {
    ...(typeof json.issuer === "string" ? { issuer: json.issuer } : {}),
    authorizationEndpoint,
    tokenEndpoint,
    ...(asNonEmptyString(json.registration_endpoint) !== undefined
      ? { registrationEndpoint: asNonEmptyString(json.registration_endpoint) }
      : {}),
    ...(scopes !== undefined ? { scopesSupported: scopes } : {}),
  };
}

export function canonicalResourceUrl(serverUrl: string): string {
  try {
    const url = new URL(serverUrl);
    let pathname = url.pathname.replace(/\/+$/u, "");
    if (pathname.length === 0) pathname = "/";
    return `${url.origin}${pathname}`;
  } catch {
    return serverUrl;
  }
}

function isLoopbackHostname(hostname: string): boolean {
  const normalized = hostname.toLowerCase().replace(/^\[|\]$/gu, "");
  return normalized === "localhost" || normalized === "127.0.0.1" || normalized === "::1";
}

function assertSecureOAuthEndpoint(rawUrl: string, label: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`The OAuth ${label} "${rawUrl}" is not a valid url.`);
  }
  if (parsed.protocol === "https:") return rawUrl;
  if (parsed.protocol === "http:" && isLoopbackHostname(parsed.hostname)) return rawUrl;
  throw new Error(
    `The OAuth ${label} "${rawUrl}" must use https (http is only allowed for loopback hosts).`,
  );
}

export function pendingServerKey(serverUrl: string): string {
  return `${PENDING_SERVER_KEY_PREFIX}${serverUrl}`;
}

export function isPendingServerKey(serverId: string): boolean {
  return serverId.startsWith(PENDING_SERVER_KEY_PREFIX);
}

export interface McpOAuthManagerOptions {
  readonly secrets: SecretStore;
  readonly fetchFn?: typeof fetch;
}

export class McpOAuthManager {
  private readonly secrets: SecretStore;
  private readonly fetchFn: typeof fetch;
  private readonly pendingFlows = new Map<string, PendingFlow>();
  private readonly oauthListeners = new Set<(serverId: string, state: XtworkMcpOAuthState) => void>();
  private readonly epochByServer = new Map<string, number>();
  private readonly inFlightRefreshes = new Map<string, Promise<McpOAuthRefreshOutcome>>();

  constructor(options: McpOAuthManagerOptions) {
    this.secrets = options.secrets;
    this.fetchFn = options.fetchFn ?? fetch;
  }

  private currentEpoch(serverId: string): number {
    return this.epochByServer.get(serverId) ?? 0;
  }

  private bumpEpoch(serverId: string): number {
    const next = this.currentEpoch(serverId) + 1;
    this.epochByServer.set(serverId, next);
    return next;
  }

  onOAuthStateChanged(listener: (serverId: string, state: XtworkMcpOAuthState) => void): () => void {
    this.oauthListeners.add(listener);
    return () => {
      this.oauthListeners.delete(listener);
    };
  }

  private emit(serverId: string, state: XtworkMcpOAuthState): void {
    for (const listener of this.oauthListeners) {
      try {
        listener(serverId, state);
      } catch {
      }
    }
  }

  private secretKey(serverId: string): string {
    return `${OAUTH_SECRET_KEY_PREFIX}${serverId}`;
  }

  private pruneExpiredFlows(): void {
    const now = Date.now();
    for (const [state, flow] of this.pendingFlows) {
      if (now - flow.createdAt > PENDING_FLOW_TTL_MS) {
        this.pendingFlows.delete(state);
      }
    }
  }

  async readBundle(serverId: string): Promise<McpOAuthTokenBundle | undefined> {
    let raw: string | undefined;
    try {
      raw = await this.secrets.get(this.secretKey(serverId));
    } catch {
      return { lastError: "The OS secret store is unavailable." };
    }
    if (raw === undefined) return undefined;
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!isRecord(parsed)) return undefined;
      const out: {
        accessToken?: string;
        refreshToken?: string;
        expiresAt?: number;
        scope?: string;
        clientId?: string;
        clientSecret?: string;
        authorizationServerUrl?: string;
        tokenEndpoint?: string;
        registrationEndpoint?: string;
        resourceUrl?: string;
        lastError?: string;
      } = {};
      if (typeof parsed.accessToken === "string") out.accessToken = parsed.accessToken;
      if (typeof parsed.refreshToken === "string") out.refreshToken = parsed.refreshToken;
      if (typeof parsed.expiresAt === "number" && Number.isFinite(parsed.expiresAt)) {
        out.expiresAt = parsed.expiresAt;
      }
      if (typeof parsed.scope === "string") out.scope = parsed.scope;
      if (typeof parsed.clientId === "string") out.clientId = parsed.clientId;
      if (typeof parsed.clientSecret === "string") out.clientSecret = parsed.clientSecret;
      if (typeof parsed.authorizationServerUrl === "string") {
        out.authorizationServerUrl = parsed.authorizationServerUrl;
      }
      if (typeof parsed.tokenEndpoint === "string") out.tokenEndpoint = parsed.tokenEndpoint;
      if (typeof parsed.registrationEndpoint === "string") {
        out.registrationEndpoint = parsed.registrationEndpoint;
      }
      if (typeof parsed.resourceUrl === "string") out.resourceUrl = parsed.resourceUrl;
      if (typeof parsed.lastError === "string") out.lastError = parsed.lastError;
      return out;
    } catch {
      return undefined;
    }
  }

  private async writeBundle(serverId: string, bundle: McpOAuthTokenBundle): Promise<void> {
    const serializable: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(bundle)) {
      if (value !== undefined) serializable[key] = value;
    }
    await this.secrets.set(this.secretKey(serverId), JSON.stringify(serializable));
  }

  private async deleteBundle(serverId: string): Promise<void> {
    try {
      await this.secrets.delete(this.secretKey(serverId));
    } catch {
    }
  }

  async getOAuthState(serverId: string): Promise<XtworkMcpOAuthState> {
    const stateEntry = [...this.pendingFlows.entries()].find(([, entry]) => entry.serverId === serverId);
    if (stateEntry !== undefined) {
      const [state, flow] = stateEntry;
      return {
        status: "authorizing",
        authUrl: this.buildAuthorizationUrl(state, flow),
        startedAt: new Date(flow.createdAt).toISOString(),
      };
    }
    const bundle = await this.readBundle(serverId);
    if (bundle === undefined || bundle.accessToken === undefined) {
      if (bundle?.lastError !== undefined) {
        return { status: "error", error: bundle.lastError };
      }
      return { status: "not_authorized" };
    }
    const nowSec = Math.floor(Date.now() / 1_000);
    const expiresAtMs = bundle.expiresAt !== undefined ? bundle.expiresAt * 1_000 : undefined;
    const expired = bundle.expiresAt !== undefined && bundle.expiresAt <= nowSec;
    if (expired && bundle.refreshToken === undefined) {
      return {
        status: "needs_reauth",
        ...(expiresAtMs !== undefined ? { expiresAt: expiresAtMs } : {}),
        ...(bundle.scope !== undefined ? { scope: bundle.scope } : {}),
        ...(bundle.lastError !== undefined ? { error: bundle.lastError } : {}),
      };
    }
    return {
      status: "authorized",
      ...(expiresAtMs !== undefined ? { expiresAt: expiresAtMs } : {}),
      ...(bundle.scope !== undefined ? { scope: bundle.scope } : {}),
    };
  }

  private bundleMatchesResource(bundle: McpOAuthTokenBundle, expectedServerUrl: string | undefined): boolean {
    if (expectedServerUrl === undefined) return true;
    if (bundle.resourceUrl === undefined) return false;
    return canonicalResourceUrl(bundle.resourceUrl) === canonicalResourceUrl(expectedServerUrl);
  }

  async getAccessToken(serverId: string, expectedServerUrl?: string): Promise<string | undefined> {
    const bundle = await this.readBundle(serverId);
    if (bundle === undefined) return undefined;
    if (!this.bundleMatchesResource(bundle, expectedServerUrl)) return undefined;
    return bundle.accessToken;
  }

  private async discoverProtectedResourceMetadata(
    serverUrl: string,
    resourceMetadataUrl?: string,
  ): Promise<ProtectedResourceMetadata | undefined> {
    const fetcher = this.fetchFn;
    const load = async (url: string) => {
      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), DISCOVERY_TIMEOUT_MS);
        try {
          const response = await fetcher(url, {
            headers: { accept: "application/json" },
            signal: controller.signal,
          });
          if (!response.ok) {
            await response.body?.cancel().catch(() => undefined);
            return { status: response.status, json: undefined };
          }
          return { status: response.status, json: await response.json() };
        } finally {
          clearTimeout(timer);
        }
      } catch {
        return { status: 0, json: undefined };
      }
    };
    if (resourceMetadataUrl !== undefined) {
      const direct = await load(resourceMetadataUrl);
      return parseProtectedResourceMetadata(direct.json);
    }
    let parsed: URL;
    try {
      parsed = new URL(serverUrl);
    } catch {
      return undefined;
    }
    const origin = parsed.origin;
    const first = await load(wellKnownUrl(origin, "oauth-protected-resource", parsed.pathname, false));
    if (first.status === 200 && first.json !== undefined) {
      return parseProtectedResourceMetadata(first.json);
    }
    const fallback = await load(`${origin}/.well-known/oauth-protected-resource`);
    if (fallback.status === 200 && fallback.json !== undefined) {
      return parseProtectedResourceMetadata(fallback.json);
    }
    return undefined;
  }

  private async discoverAuthorizationServerMetadata(
    authorizationServerUrl: string,
  ): Promise<AuthorizationServerMetadata | undefined> {
    let parsed: URL;
    try {
      parsed = new URL(authorizationServerUrl);
    } catch {
      return undefined;
    }
    const origin = parsed.origin;
    const candidates = [
      wellKnownUrl(origin, "oauth-authorization-server", parsed.pathname, false),
      wellKnownUrl(origin, "oauth-authorization-server", parsed.pathname, true),
      wellKnownUrl(origin, "openid-configuration", parsed.pathname, false),
      wellKnownUrl(origin, "openid-configuration", parsed.pathname, true),
    ];
    for (const candidate of candidates) {
      try {
        const result = await fetchJson(this.fetchFn, candidate, undefined, DISCOVERY_TIMEOUT_MS);
        if (result.status === 200 && result.json !== undefined) {
          const metadata = parseAuthorizationServerMetadata(result.json);
          if (metadata !== undefined) return metadata;
        }
      } catch {
      }
    }
    return undefined;
  }

  private async registerClient(
    registrationEndpoint: string | undefined,
    redirectUri: string,
  ): Promise<{ clientId: string; clientSecret?: string } | { error: string }> {
    if (registrationEndpoint === undefined) {
      return { error: MCP_OAUTH_DCR_UNSUPPORTED_MESSAGE };
    }
    let response: Response;
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), DISCOVERY_TIMEOUT_MS);
      try {
        response = await this.fetchFn(registrationEndpoint, {
          method: "POST",
          headers: { "content-type": "application/json", accept: "application/json" },
          body: JSON.stringify({
            client_name: "XTWork",
            redirect_uris: [redirectUri],
            grant_types: ["authorization_code", "refresh_token"],
            response_types: ["code"],
            token_endpoint_auth_method: "none",
          }),
          signal: controller.signal,
        });
      } finally {
        clearTimeout(timer);
      }
    } catch (error) {
      return { error: `OAuth client registration failed: ${errorMessage(error)}` };
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      if (response.status === 400 || response.status === 404 || response.status === 405) {
        return { error: MCP_OAUTH_DCR_UNSUPPORTED_MESSAGE };
      }
      return { error: `OAuth client registration failed with HTTP ${response.status}.` };
    }
    let json: unknown;
    try {
      json = await response.json();
    } catch {
      return { error: "OAuth client registration returned invalid JSON." };
    }
    if (!isRecord(json) || typeof json.client_id !== "string" || json.client_id.length === 0) {
      return { error: "OAuth client registration response did not include a client_id." };
    }
    return {
      clientId: json.client_id,
      ...(typeof json.client_secret === "string" && json.client_secret.length > 0
        ? { clientSecret: json.client_secret }
        : {}),
    };
  }

  private buildAuthorizationUrl(state: string, flow: PendingFlow): string {
    const base = new URL(flow.authorizationServerUrl);
    base.searchParams.set("response_type", "code");
    base.searchParams.set("client_id", flow.clientId);
    base.searchParams.set("redirect_uri", flow.redirectUri);
    base.searchParams.set("state", state);
    base.searchParams.set("code_challenge", base64url(createHash("sha256").update(flow.codeVerifier).digest()));
    base.searchParams.set("code_challenge_method", "S256");
    base.searchParams.set("resource", flow.resourceUrl);
    if (flow.scope !== undefined) {
      base.searchParams.set("scope", flow.scope);
    }
    return base.toString();
  }

  async startAuthorization(
    serverId: string,
    serverUrl: string,
    callbackBaseUrl: string,
    hints?: { readonly resourceMetadataUrl?: string; readonly scope?: string; readonly force?: boolean },
  ): Promise<McpOAuthStartResult> {
    this.pruneExpiredFlows();
    const fail = async (error: string): Promise<McpOAuthStartResult> => {
      const existing = await this.readBundle(serverId);
      await this.writeBundle(serverId, { ...(existing ?? {}), lastError: error });
      const oauth: XtworkMcpOAuthState = { status: "error", error };
      this.emit(serverId, oauth);
      return { status: "error", error, oauth };
    };
    const refreshed =
      hints?.force === true ? "force" : await this.refreshIfNeeded(serverId, serverUrl);
    if (refreshed === "valid" || refreshed === "refreshed") {
      const oauth = await this.getOAuthState(serverId);
      return { status: "authorized", oauth };
    }

    const resourceMetadata = await this.discoverProtectedResourceMetadata(
      serverUrl,
      hints?.resourceMetadataUrl,
    );
    const resourceUrl = canonicalResourceUrl(resourceMetadata?.resource ?? serverUrl);
    let authorizationServerCandidates: readonly string[];
    try {
      authorizationServerCandidates =
        resourceMetadata !== undefined && resourceMetadata.authorizationServers.length > 0
          ? resourceMetadata.authorizationServers
          : [new URL(serverUrl).origin];
    } catch {
      return fail(`The MCP server url "${serverUrl}" is not a valid url.`);
    }

    let metadata: AuthorizationServerMetadata | undefined;
    let authorizationServerUrl: string | undefined;
    for (const candidate of authorizationServerCandidates) {
      const discovered = await this.discoverAuthorizationServerMetadata(candidate);
      if (discovered !== undefined) {
        metadata = discovered;
        authorizationServerUrl = candidate;
        break;
      }
    }
    if (metadata === undefined || authorizationServerUrl === undefined) {
      return fail("Could not discover the OAuth authorization server metadata for this MCP server.");
    }

    try {
      assertSecureOAuthEndpoint(metadata.authorizationEndpoint, "authorization endpoint");
      assertSecureOAuthEndpoint(metadata.tokenEndpoint, "token endpoint");
      if (metadata.registrationEndpoint !== undefined) {
        assertSecureOAuthEndpoint(metadata.registrationEndpoint, "registration endpoint");
      }
    } catch (error) {
      return fail(errorMessage(error));
    }

    const base = callbackBaseUrl.replace(/\/+$/u, "");
    const redirectUri = `${base}/api/xtwork/mcp/oauth/callback`;

    const existing = await this.readBundle(serverId);
    let clientId = existing?.clientId;
    let clientSecret = existing?.clientSecret;
    const endpointsMatch =
      existing?.tokenEndpoint === metadata.tokenEndpoint &&
      existing.authorizationServerUrl === authorizationServerUrl;
    if (clientId === undefined || !endpointsMatch) {
      const registration = await this.registerClient(metadata.registrationEndpoint, redirectUri);
      if ("error" in registration) {
        return fail(registration.error);
      }
      clientId = registration.clientId;
      clientSecret = registration.clientSecret;
      await this.writeBundle(serverId, {
        ...(existing ?? {}),
        clientId,
        ...(clientSecret !== undefined ? { clientSecret } : {}),
        authorizationServerUrl,
        tokenEndpoint: metadata.tokenEndpoint,
        ...(metadata.registrationEndpoint !== undefined
          ? { registrationEndpoint: metadata.registrationEndpoint }
          : {}),
        resourceUrl,
      });
    } else {
      await this.writeBundle(serverId, {
        ...(existing ?? {}),
        authorizationServerUrl,
        tokenEndpoint: metadata.tokenEndpoint,
        resourceUrl,
      });
    }

    const scope =
      hints?.scope ??
      (metadata.scopesSupported !== undefined && metadata.scopesSupported.length > 0
        ? metadata.scopesSupported.join(" ")
        : resourceMetadata?.scopesSupported !== undefined && resourceMetadata.scopesSupported.length > 0
          ? resourceMetadata.scopesSupported.join(" ")
          : undefined);

    const state = base64url(randomBytes(24));
    const flow: PendingFlow = {
      serverId,
      serverUrl,
      resourceUrl,
      authorizationServerUrl: metadata.authorizationEndpoint,
      tokenEndpoint: metadata.tokenEndpoint,
      ...(metadata.registrationEndpoint !== undefined
        ? { registrationEndpoint: metadata.registrationEndpoint }
        : {}),
      redirectUri,
      codeVerifier: base64url(randomBytes(32)),
      clientId,
      ...(clientSecret !== undefined ? { clientSecret } : {}),
      ...(scope !== undefined ? { scope } : {}),
      createdAt: Date.now(),
    };
    this.pendingFlows.set(state, flow);

    const authUrl = this.buildAuthorizationUrl(state, flow);
    try {
      assertSecureOAuthEndpoint(authUrl, "authorization url");
    } catch (error) {
      this.pendingFlows.delete(state);
      return fail(errorMessage(error));
    }
    const oauth: XtworkMcpOAuthState = {
      status: "authorizing",
      authUrl,
      startedAt: new Date(flow.createdAt).toISOString(),
    };
    this.emit(serverId, oauth);
    return { status: "redirect", authUrl, oauth };
  }

  async handleCallback(input: {
    readonly state?: string | undefined;
    readonly code?: string | undefined;
    readonly error?: string | undefined;
    readonly errorDescription?: string | undefined;
  }): Promise<McpOAuthCallbackResult> {
    this.pruneExpiredFlows();
    const state = input.state;
    if (state === undefined || state.length === 0) {
      return { ok: false, error: "Missing state parameter" };
    }
    const flow = this.pendingFlows.get(state);
    if (flow === undefined) {
      return { ok: false, error: "Unknown authorization request" };
    }
    this.pendingFlows.delete(state);

    if (input.error !== undefined) {
      const message =
        input.errorDescription !== undefined && input.errorDescription.length > 0
          ? `Authorization failed: ${input.error} (${input.errorDescription})`
          : `Authorization failed: ${input.error}`;
      const existing = await this.readBundle(flow.serverId);
      await this.writeBundle(flow.serverId, { ...(existing ?? {}), lastError: message }).catch(() => undefined);
      const oauth: XtworkMcpOAuthState = { status: "error", error: message };
      this.emit(flow.serverId, oauth);
      return { ok: false, serverId: flow.serverId, oauth, error: message };
    }
    if (input.code === undefined || input.code.length === 0) {
      return { ok: false, serverId: flow.serverId, error: "Missing authorization code" };
    }

    const startEpoch = this.currentEpoch(flow.serverId);
    const isFenced = (): boolean => this.currentEpoch(flow.serverId) !== startEpoch;

    const body = new URLSearchParams({
      grant_type: "authorization_code",
      code: input.code,
      redirect_uri: flow.redirectUri,
      client_id: flow.clientId,
      code_verifier: flow.codeVerifier,
      resource: flow.resourceUrl,
    });
    if (flow.clientSecret !== undefined) {
      body.set("client_secret", flow.clientSecret);
    }

    const failExchange = async (message: string): Promise<McpOAuthCallbackResult> => {
      if (isFenced()) {
        return { ok: false, serverId: flow.serverId, error: message };
      }
      const existing = await this.readBundle(flow.serverId);
      if (!isFenced()) {
        await this.writeBundle(flow.serverId, { ...(existing ?? {}), lastError: message }).catch(() => undefined);
      }
      const oauth: XtworkMcpOAuthState = { status: "error", error: message };
      this.emit(flow.serverId, oauth);
      return { ok: false, serverId: flow.serverId, oauth, error: message };
    };

    let response: Response;
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), TOKEN_EXCHANGE_TIMEOUT_MS);
      try {
        response = await this.fetchFn(flow.tokenEndpoint, {
          method: "POST",
          headers: {
            "content-type": "application/x-www-form-urlencoded",
            accept: "application/json",
          },
          body: body.toString(),
          signal: controller.signal,
        });
      } finally {
        clearTimeout(timer);
      }
    } catch (error) {
      return failExchange(`Token exchange failed: ${errorMessage(error)}`);
    }

    if (!response.ok) {
      let detail = "";
      try {
        const payload: unknown = await response.json();
        if (isRecord(payload) && typeof payload.error_description === "string") {
          detail = ` (${payload.error_description})`;
        } else if (isRecord(payload) && typeof payload.error === "string") {
          detail = ` (${payload.error})`;
        }
      } catch {
      }
      return failExchange(`Token exchange failed with HTTP ${response.status}${detail}`);
    }

    let payload: unknown;
    try {
      payload = await response.json();
    } catch {
      const message = "Token exchange returned invalid JSON.";
      return { ok: false, serverId: flow.serverId, error: message };
    }
    if (!isRecord(payload) || typeof payload.access_token !== "string" || payload.access_token.length === 0) {
      const message = "Token exchange response did not include an access token.";
      return { ok: false, serverId: flow.serverId, error: message };
    }

    if (isFenced()) {
      return {
        ok: false,
        serverId: flow.serverId,
        error: "Authorization completed but the server's credentials were revoked during the exchange; the grant was discarded.",
      };
    }

    const accessToken = payload.access_token;
    const nowSec = Math.floor(Date.now() / 1_000);
    const expiresIn = typeof payload.expires_in === "number" && Number.isFinite(payload.expires_in)
      ? Math.max(0, Math.floor(payload.expires_in))
      : undefined;
    const refreshToken =
      typeof payload.refresh_token === "string" && payload.refresh_token.length > 0
        ? payload.refresh_token
        : undefined;
    const scope =
      typeof payload.scope === "string" && payload.scope.length > 0
        ? payload.scope
        : flow.scope;
    await this.writeBundle(flow.serverId, {
      accessToken,
      refreshToken,
      expiresAt: expiresIn !== undefined ? nowSec + expiresIn : undefined,
      scope,
      clientId: flow.clientId,
      clientSecret: flow.clientSecret,
      authorizationServerUrl: flow.authorizationServerUrl,
      tokenEndpoint: flow.tokenEndpoint,
      registrationEndpoint: flow.registrationEndpoint,
      resourceUrl: flow.resourceUrl,
      lastError: undefined,
    });

    const oauth = await this.getOAuthState(flow.serverId);
    this.emit(flow.serverId, oauth);
    return { ok: true, serverId: flow.serverId, oauth };
  }

  async refreshIfNeeded(serverId: string, expectedServerUrl?: string): Promise<McpOAuthRefreshOutcome> {
    const inFlight = this.inFlightRefreshes.get(serverId);
    if (inFlight !== undefined) {
      return inFlight;
    }
    const refreshPromise = this.performRefresh(serverId, expectedServerUrl);
    this.inFlightRefreshes.set(serverId, refreshPromise);
    try {
      return await refreshPromise;
    } finally {
      if (this.inFlightRefreshes.get(serverId) === refreshPromise) {
        this.inFlightRefreshes.delete(serverId);
      }
    }
  }

  private async performRefresh(
    serverId: string,
    expectedServerUrl: string | undefined,
  ): Promise<McpOAuthRefreshOutcome> {
    const bundle = await this.readBundle(serverId);
    if (bundle === undefined) return "no_token";
    if (!this.bundleMatchesResource(bundle, expectedServerUrl)) return "no_token";
    const nowSec = Math.floor(Date.now() / 1_000);
    const hasUsableAccessToken =
      bundle.accessToken !== undefined &&
      (bundle.expiresAt === undefined || bundle.expiresAt - nowSec > MCP_OAUTH_REFRESH_BUFFER_SEC);
    if (hasUsableAccessToken) {
      return "valid";
    }
    if (bundle.refreshToken === undefined || bundle.tokenEndpoint === undefined || bundle.clientId === undefined) {
      if (bundle.accessToken === undefined) return "no_token";
      return bundle.expiresAt !== undefined && bundle.expiresAt <= nowSec ? "needs_reauth" : "valid";
    }

    const startEpoch = this.currentEpoch(serverId);
    const isFenced = (): boolean => this.currentEpoch(serverId) !== startEpoch;

    const body = new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: bundle.refreshToken,
      client_id: bundle.clientId,
    });
    if (bundle.clientSecret !== undefined) {
      body.set("client_secret", bundle.clientSecret);
    }
    if (bundle.resourceUrl !== undefined) {
      body.set("resource", bundle.resourceUrl);
    }

    let response: Response;
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), TOKEN_EXCHANGE_TIMEOUT_MS);
      try {
        response = await this.fetchFn(bundle.tokenEndpoint, {
          method: "POST",
          headers: {
            "content-type": "application/x-www-form-urlencoded",
            accept: "application/json",
          },
          body: body.toString(),
          signal: controller.signal,
        });
      } finally {
        clearTimeout(timer);
      }
    } catch {
      return bundle.accessToken !== undefined ? "valid" : "no_token";
    }

    if (!response.ok) {
      let oauthError: string | undefined;
      try {
        const payload: unknown = await response.json();
        if (isRecord(payload) && typeof payload.error === "string") {
          oauthError = payload.error;
        }
      } catch {
      }
      await response.body?.cancel().catch(() => undefined);
      if (response.status === 400 || response.status === 401 || oauthError === "invalid_grant") {
        if (!isFenced()) {
          await this.writeBundle(serverId, {
            ...bundle,
            accessToken: undefined,
            refreshToken: undefined,
            lastError: "The OAuth refresh token was rejected; authorization is required again.",
          });
        }
        this.emit(serverId, await this.getOAuthState(serverId));
        return "needs_reauth";
      }
      return bundle.accessToken !== undefined ? "valid" : "no_token";
    }

    let payload: unknown;
    try {
      payload = await response.json();
    } catch {
      return bundle.accessToken !== undefined ? "valid" : "no_token";
    }
    if (!isRecord(payload) || typeof payload.access_token !== "string" || payload.access_token.length === 0) {
      return bundle.accessToken !== undefined ? "valid" : "no_token";
    }
    if (isFenced()) {
      return "no_token";
    }
    const accessToken: string = payload.access_token;
    const expiresIn = typeof payload.expires_in === "number" && Number.isFinite(payload.expires_in)
      ? Math.max(0, Math.floor(payload.expires_in))
      : undefined;
    await this.writeBundle(serverId, {
      ...bundle,
      accessToken,
      ...(typeof payload.refresh_token === "string" && payload.refresh_token.length > 0
        ? { refreshToken: payload.refresh_token }
        : {}),
      ...(expiresIn !== undefined ? { expiresAt: nowSec + expiresIn } : {}),
      ...(typeof payload.scope === "string" && payload.scope.length > 0 ? { scope: payload.scope } : {}),
      lastError: undefined,
    });
    this.emit(serverId, await this.getOAuthState(serverId));
    return "refreshed";
  }

  async invalidateAccessToken(serverId: string, rejectedToken?: string): Promise<boolean> {
    const bundle = await this.readBundle(serverId);
    if (bundle === undefined || bundle.accessToken === undefined) return false;
    if (rejectedToken !== undefined && bundle.accessToken !== rejectedToken) return false;
    await this.writeBundle(serverId, {
      ...bundle,
      accessToken: undefined,
      lastError: "The MCP server rejected the OAuth access token; attempting to refresh.",
    });
    this.emit(serverId, await this.getOAuthState(serverId));
    return true;
  }

  async cancelAuthorization(serverId: string): Promise<{ readonly cancelled: boolean; readonly oauth: XtworkMcpOAuthState }> {
    let cancelled = false;
    for (const [state, flow] of this.pendingFlows) {
      if (flow.serverId === serverId) {
        this.pendingFlows.delete(state);
        cancelled = true;
      }
    }
    const oauth = await this.getOAuthState(serverId);
    if (cancelled) {
      this.emit(serverId, oauth);
    }
    return { cancelled, oauth };
  }

  async revoke(serverId: string): Promise<{ readonly revoked: boolean; readonly oauth: XtworkMcpOAuthState }> {
    this.bumpEpoch(serverId);
    this.inFlightRefreshes.delete(serverId);
    const existing = await this.readBundle(serverId);
    const had = existing !== undefined && existing.accessToken !== undefined;
    await this.deleteBundle(serverId);
    for (const [state, flow] of this.pendingFlows) {
      if (flow.serverId === serverId) {
        this.pendingFlows.delete(state);
      }
    }
    const oauth = await this.getOAuthState(serverId);
    this.emit(serverId, oauth);
    return { revoked: had || existing !== undefined, oauth };
  }

  async migratePendingTokens(serverUrl: string, targetServerId: string): Promise<boolean> {
    const candidates = [pendingServerKey(serverUrl), pendingServerKey(canonicalResourceUrl(serverUrl))];
    let migrated = false;
    for (const key of new Set(candidates)) {
      if (key === targetServerId) continue;
      const bundle = await this.readBundle(key);
      if (bundle === undefined) continue;
      const existing = await this.readBundle(targetServerId);
      if (existing?.accessToken === undefined) {
        await this.writeBundle(targetServerId, bundle);
      }
      await this.deleteBundle(key);
      migrated = true;
    }
    if (migrated) {
      this.emit(targetServerId, await this.getOAuthState(targetServerId));
    }
    return migrated;
  }
}
