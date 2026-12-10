// @effect-diagnostics nodeBuiltinImport:off globalTimers:off globalTimersInEffect:off globalDate:off effectTryWithoutCatch:off
import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  DEFAULT_MCP_LIST_TIMEOUT_SEC,
  MCP_MARKETPLACE_REGISTRY_URL,
  buildUniqueProjectedToolNames,
  exportMcpServersJson,
  isValidMcpServerId,
  normalizeMcpServerId,
  normalizeMarketplaceRegistry,
  normalizePersistedMcpStore,
  parseExternalMcpToolName,
  parseMcpServersJson,
  redactMcpServerConfig,
  validateAndNormalizeServerInput,
  type XtworkMcpCatalogSnapshot,
  type XtworkMcpConnectionState,
  type XtworkMcpLocalDetectedServer,
  type XtworkMcpMarketplaceSnapshot,
  type XtworkMcpOAuthState,
  type XtworkMcpPersistedStore,
  type XtworkMcpResourceInfo,
  type XtworkMcpResourceReadResult,
  type XtworkMcpResourceTemplateInfo,
  type XtworkMcpServerConfig,
  type XtworkMcpServerInput,
  type XtworkMcpServerSnapshot,
  type XtworkMcpStreamEvent,
  type XtworkMcpToolInfo,
} from "@t3tools/shared/xtworkMcp";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import type * as Scope from "effect/Scope";
import * as ServerConfig from "../config.ts";
import { McpAuthChallengeError, McpTransportError, connectRemoteMcpServer, connectStdioMcpServer, type McpClientConnection, type XtworkMcpDiscoveredTool, type XtworkMcpToolCallResult } from "./mcpTransports.ts";
import { McpOAuthManager, pendingServerKey, type McpOAuthCallbackResult, type McpOAuthStartResult } from "./mcpOAuth.ts";
import { createSecretStore, type SecretStore } from "./secretStore.ts";

export const MCP_SERVERS_SECRET_NAMESPACE = "app.xtwork.mcp-servers";
const MCP_SERVERS_FILENAME = "mcp-servers.json";
const MARKETPLACE_CACHE_TTL_MS = 10 * 60 * 1_000;
const MARKETPLACE_FETCH_TIMEOUT_MS = 15_000;
const EVENTS_PUBSUB_CAPACITY = 256;

export class McpServiceError extends Schema.TaggedError<
  McpServiceError,
  { readonly brand: unique symbol }
>()(
  "McpServiceError",
  {
    status: Schema.Number,
    message: Schema.String,
    code: Schema.optionalKey(Schema.String),
  },
) {}

export type XtworkMcpProjectedTool = {
  readonly projectedName: string;
  readonly serverId: string;
  readonly toolName: string;
  readonly title?: string;
  readonly description: string;
  readonly inputSchema: Readonly<Record<string, unknown>>;
  readonly annotations?: XtworkMcpToolInfo["annotations"];
};

export type XtworkMcpImportResult = {
  readonly importedIds: readonly string[];
  readonly skippedIds: readonly string[];
  readonly errors: readonly { readonly name: string; readonly error: string }[];
  readonly snapshot: XtworkMcpCatalogSnapshot;
};

type ServerRuntime = {
  connection: XtworkMcpConnectionState;
  client: McpClientConnection | undefined;
  tools: readonly XtworkMcpToolInfo[];
  resources: readonly XtworkMcpResourceInfo[];
  resourceTemplates: readonly XtworkMcpResourceTemplateInfo[];
  supportsResourceSubscription: boolean;
  secretEnv: Readonly<Record<string, string>>;
  secretHeaders: Readonly<Record<string, string>>;
  oauthAccessToken: string | undefined;
  lock: Promise<void>;
  generation: number;
};

export interface McpServiceShape {
  readonly configPath: string;
  readonly initialize: () => Effect.Effect<void>;
  readonly getSnapshot: () => Effect.Effect<XtworkMcpCatalogSnapshot>;
  readonly getServer: (id: string) => Effect.Effect<XtworkMcpServerSnapshot, McpServiceError>;
  readonly createServer: (
    input: unknown,
  ) => Effect.Effect<{ readonly server: XtworkMcpServerSnapshot; readonly snapshot: XtworkMcpCatalogSnapshot }, McpServiceError>;
  readonly updateServer: (
    id: string,
    input: unknown,
  ) => Effect.Effect<{ readonly server: XtworkMcpServerSnapshot; readonly snapshot: XtworkMcpCatalogSnapshot }, McpServiceError>;
  readonly deleteServer: (
    id: string,
  ) => Effect.Effect<{ readonly deletedId: string; readonly snapshot: XtworkMcpCatalogSnapshot }, McpServiceError>;
  readonly importServers: (inputs: {
    readonly servers?: readonly unknown[] | undefined;
    readonly json?: string | undefined;
    readonly overwrite?: boolean | undefined;
  }) => Effect.Effect<XtworkMcpImportResult, McpServiceError>;
  readonly toggleTool: (
    serverId: string,
    toolName: string,
    enabled: boolean,
  ) => Effect.Effect<{ readonly server: XtworkMcpServerSnapshot; readonly snapshot: XtworkMcpCatalogSnapshot }, McpServiceError>;
  readonly reconnectServer: (
    id: string,
  ) => Effect.Effect<{ readonly server: XtworkMcpServerSnapshot; readonly snapshot: XtworkMcpCatalogSnapshot }, McpServiceError>;
  readonly refreshAll: () => Effect.Effect<XtworkMcpCatalogSnapshot>;
  readonly readResource: (
    serverId: string,
    uri: string,
  ) => Effect.Effect<XtworkMcpResourceReadResult, McpServiceError>;
  readonly getOAuthStatus: (id: string) => Effect.Effect<XtworkMcpOAuthState, McpServiceError>;
  readonly startOAuth: (
    id: string,
    callbackBaseUrl: string,
    serverUrl?: string | undefined,
  ) => Effect.Effect<McpOAuthStartResult, McpServiceError>;
  readonly cancelOAuth: (
    id: string,
  ) => Effect.Effect<{ readonly cancelled: boolean; readonly oauth: XtworkMcpOAuthState }, McpServiceError>;
  readonly revokeOAuth: (
    id: string,
  ) => Effect.Effect<{ readonly revoked: boolean; readonly oauth: XtworkMcpOAuthState; readonly snapshot: XtworkMcpCatalogSnapshot }, McpServiceError>;
  readonly handleOAuthCallback: (query: {
    readonly state?: string | undefined;
    readonly code?: string | undefined;
    readonly error?: string | undefined;
    readonly errorDescription?: string | undefined;
  }) => Effect.Effect<McpOAuthCallbackResult>;
  readonly getMarketplace: (forceRefresh?: boolean) => Effect.Effect<XtworkMcpMarketplaceSnapshot>;
  readonly detectLocalConfigs: () => Effect.Effect<{ readonly detected: readonly XtworkMcpLocalDetectedServer[] }, McpServiceError>;
  readonly exportConfigJson: () => Effect.Effect<{ readonly json: string; readonly configPath: string }>;
  readonly getActiveProjectedTools: () => readonly XtworkMcpProjectedTool[];
  readonly callProjectedTool: (
    projectedName: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ) => Promise<XtworkMcpToolCallResult>;
  readonly onToolsChanged: (listener: () => void) => () => void;
  readonly openEventSubscription: () => Effect.Effect<
    PubSub.Subscription<XtworkMcpStreamEvent>,
    never,
    Scope.Scope
  >;
  readonly subscribeEvents: () => Stream.Stream<XtworkMcpStreamEvent>;
}

export class XtworkMcpService extends Context.Service<XtworkMcpService, McpServiceShape>()(
  "t3/xtwork/mcpService/XtworkMcpService",
) {}

export interface MakeMcpServiceOptions {
  readonly stateDir?: string;
  readonly secrets?: SecretStore;
  readonly fetchFn?: typeof fetch;
  readonly now?: () => Date;
  readonly homeDir?: string;
  readonly localConfigPaths?: {
    readonly alma?: string;
    readonly claudeCode?: string;
    readonly cursor?: string;
  };
  readonly connectStdio?: typeof connectStdioMcpServer;
  readonly connectRemote?: typeof connectRemoteMcpServer;
}

const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

const toServiceError = (error: unknown, status = 500, code?: string): McpServiceError =>
  Schema.is(McpServiceError)(error)
    ? error
    : new McpServiceError({
        status,
        message: errorMessage(error),
        ...(code !== undefined ? { code } : {}),
      });

const nowIsoString = (now: () => Date): string => now().toISOString();

const envSecretKey = (serverId: string, key: string): string => `env:${serverId}:${key}`;
const headerSecretKey = (serverId: string, key: string): string => `header:${serverId}:${key}`;

const sameStringSet = (left: readonly string[], right: readonly string[]): boolean => {
  if (left.length !== right.length) return false;
  const seen = new Set(left);
  return right.every((entry) => seen.has(entry));
};

export const makeMcpService = Effect.fnUntraced(function* (options?: MakeMcpServiceOptions) {
  const cwd = yield* HostProcess.WorkingDirectory;
  const homeDir = yield* HostProcess.HomeDirectory;
  const serverConfigOpt = yield* Effect.serviceOption(ServerConfig.ServerConfig);
  const serverConfig = Option.getOrUndefined(serverConfigOpt);

  const stateDir = resolve(options?.stateDir ?? serverConfig?.stateDir ?? cwd);
  const configPath = join(stateDir, MCP_SERVERS_FILENAME);
  const secrets = options?.secrets ?? createSecretStore({ namespace: MCP_SERVERS_SECRET_NAMESPACE });
  const fetchFn = options?.fetchFn ?? fetch;
  const now = options?.now ?? (() => new Date());
  const resolvedHomeDir = resolve(options?.homeDir ?? homeDir);
  const localConfigPaths = {
    alma: options?.localConfigPaths?.alma ?? join(resolvedHomeDir, ".config", "alma", "mcp.json"),
    claudeCode: options?.localConfigPaths?.claudeCode ?? join(resolvedHomeDir, ".claude.json"),
    cursor: options?.localConfigPaths?.cursor ?? join(resolvedHomeDir, ".cursor", "mcp.json"),
  };
  const connectStdio = options?.connectStdio ?? connectStdioMcpServer;
  const connectRemote = options?.connectRemote ?? connectRemoteMcpServer;

  const eventsPubSub = yield* PubSub.sliding<XtworkMcpStreamEvent>(EVENTS_PUBSUB_CAPACITY);

  const publishEvent = (event: XtworkMcpStreamEvent): void => {
    PubSub.publishUnsafe(eventsPubSub, event);
  };

  const oauthManager = new McpOAuthManager({ secrets, fetchFn });

  const configs = new Map<string, XtworkMcpServerConfig>();
  const runtimes = new Map<string, ServerRuntime>();
  const toolsChangedListeners = new Set<() => void>();
  let marketplaceCache: { readonly fetchedAt: number; readonly snapshot: XtworkMcpMarketplaceSnapshot } | undefined;

  const makeRuntime = (): ServerRuntime => ({
    connection: { status: "disconnected" },
    client: undefined,
    tools: [],
    resources: [],
    resourceTemplates: [],
    supportsResourceSubscription: false,
    secretEnv: {},
    secretHeaders: {},
    oauthAccessToken: undefined,
    lock: Promise.resolve(),
    generation: 0,
  });

  const runtimeFor = (serverId: string): ServerRuntime => {
    let runtime = runtimes.get(serverId);
    if (runtime === undefined) {
      runtime = makeRuntime();
      runtimes.set(serverId, runtime);
    }
    return runtime;
  };

  const enqueueServerTask = <A>(serverId: string, task: () => Promise<A>): Promise<A> => {
    const runtime = runtimeFor(serverId);
    const previous = runtime.lock;
    let release!: () => void;
    const gate = new Promise<void>((resolveGate) => {
      release = resolveGate;
    });
    runtime.lock = previous.catch(() => undefined).then(() => gate);
    return previous
      .catch(() => undefined)
      .then(task)
      .finally(() => {
        release();
      });
  };

  const notifyToolsChanged = (): void => {
    for (const listener of toolsChangedListeners) {
      try {
        listener();
      } catch {
      }
    }
  };

  const projectedToolsFor = (serverId: string, config: XtworkMcpServerConfig, runtime: ServerRuntime) => {
    if (!config.enabled) return [];
    if (runtime.connection.status !== "connected" || runtime.client === undefined) return [];
    const disabled = new Set(config.disabledTools);
    return runtime.tools.filter((tool) => !disabled.has(tool.name));
  };

  const buildServerSnapshot = (
    config: XtworkMcpServerConfig,
    runtime: ServerRuntime,
    oauth: XtworkMcpOAuthState,
  ): XtworkMcpServerSnapshot => ({
    config: redactMcpServerConfig(config),
    connection: runtime.connection,
    oauth,
    tools: runtime.tools,
    resources: runtime.resources,
    resourceTemplates: runtime.resourceTemplates,
    supportsResourceSubscription: runtime.supportsResourceSubscription,
  });

  const oauthStateCache = new Map<string, XtworkMcpOAuthState>();
  const oauthStateFor = (serverId: string): XtworkMcpOAuthState =>
    oauthStateCache.get(serverId) ?? { status: "no_auth" };

  const buildCatalogSnapshot = (): XtworkMcpCatalogSnapshot => {
    const servers: XtworkMcpServerSnapshot[] = [];
    let activeToolCount = 0;
    let connectedCount = 0;
    const ordered = [...configs.values()].sort((left, right) =>
      left.name === right.name ? (left.id < right.id ? -1 : 1) : left.name < right.name ? -1 : 1,
    );
    for (const config of ordered) {
      const runtime = runtimeFor(config.id);
      servers.push(buildServerSnapshot(config, runtime, oauthStateFor(config.id)));
      if (runtime.connection.status === "connected") connectedCount += 1;
      activeToolCount += projectedToolsFor(config.id, config, runtime).length;
    }
    return {
      servers,
      configPath,
      activeToolCount,
      connectedCount,
      updatedAt: nowIsoString(now),
    };
  };

  const emitSnapshotUpdated = (): void => {
    publishEvent({
      type: "snapshot_updated",
      timestamp: nowIsoString(now),
      snapshot: buildCatalogSnapshot(),
    });
  };

  const emitServerUpdated = (serverId: string): void => {
    const config = configs.get(serverId);
    if (config === undefined) return;
    const runtime = runtimeFor(serverId);
    publishEvent({
      type: "server_updated",
      timestamp: nowIsoString(now),
      serverId,
      snapshot: buildServerSnapshot(config, runtime, oauthStateFor(serverId)),
    });
    emitSnapshotUpdated();
  };

  const refreshOAuthStateCache = async (serverId: string): Promise<XtworkMcpOAuthState> => {
    const state = await oauthManager.getOAuthState(serverId);
    oauthStateCache.set(serverId, state);
    return state;
  };

  oauthManager.onOAuthStateChanged((serverId, state) => {
    oauthStateCache.set(serverId, state);
    publishEvent({
      type: "oauth_updated",
      timestamp: nowIsoString(now),
      serverId,
      oauth: state,
    });
    if (configs.has(serverId)) {
      emitServerUpdated(serverId);
    }
  });

  const persistConfigs = async (): Promise<void> => {
    const store: XtworkMcpPersistedStore = {
      version: 1,
      servers: [...configs.values()].map((config) => redactMcpServerConfig(config) as XtworkMcpServerConfig),
    };
    await mkdir(dirname(configPath), { recursive: true });
    const tempPath = `${configPath}.tmp-${process.pid}-${randomBytes(6).toString("hex")}`;
    try {
      await writeFile(tempPath, JSON.stringify(store, null, 2), { mode: 0o600 });
      await rename(tempPath, configPath);
    } catch (error) {
      await rm(tempPath, { force: true }).catch(() => undefined);
      throw error;
    }
  };

  const loadConfigs = async (): Promise<void> => {
    let raw: string;
    try {
      raw = await readFile(configPath, "utf8");
    } catch {
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return;
    }
    const store = normalizePersistedMcpStore(parsed);
    for (const config of store.servers) {
      configs.set(config.id, config);
      const runtime = runtimeFor(config.id);
      if (!config.enabled) {
        runtime.connection = { status: "disabled" };
      }
    }
  };

  const readSecretValues = async (
    keys: readonly string[],
    keyFor: (key: string) => string,
  ): Promise<Record<string, string>> => {
    const out: Record<string, string> = {};
    for (const key of keys) {
      const value = await secrets.get(keyFor(key));
      if (typeof value === "string") {
        out[key] = value;
      }
    }
    return out;
  };

  const syncServerSecrets = async (
    serverId: string,
    previous: XtworkMcpServerConfig | undefined,
    next: XtworkMcpServerConfig,
    envSecrets: Readonly<Record<string, string>>,
    headerSecrets: Readonly<Record<string, string>>,
  ): Promise<void> => {
    const prevEnvKeys = previous?.transport.type === "stdio" ? previous.transport.secretEnvKeys : [];
    const nextEnvKeys = next.transport.type === "stdio" ? next.transport.secretEnvKeys : [];
    for (const [key, value] of Object.entries(envSecrets)) {
      await secrets.set(envSecretKey(serverId, key), value);
    }
    for (const key of prevEnvKeys) {
      if (!nextEnvKeys.includes(key) || (envSecrets[key] === undefined && !(next.transport.type === "stdio"))) {
        await secrets.delete(envSecretKey(serverId, key)).catch(() => undefined);
      }
    }
    for (const key of nextEnvKeys) {
      if (next.transport.type === "stdio" && envSecrets[key] === undefined && !prevEnvKeys.includes(key)) {
        await secrets.delete(envSecretKey(serverId, key)).catch(() => undefined);
      }
    }
    const prevHeaderKeys = previous?.transport.type === "remote" ? previous.transport.secretHeaderKeys : [];
    const nextHeaderKeys = next.transport.type === "remote" ? next.transport.secretHeaderKeys : [];
    for (const [key, value] of Object.entries(headerSecrets)) {
      await secrets.set(headerSecretKey(serverId, key), value);
    }
    for (const key of prevHeaderKeys) {
      if (!nextHeaderKeys.includes(key)) {
        await secrets.delete(headerSecretKey(serverId, key)).catch(() => undefined);
      }
    }
    for (const key of nextHeaderKeys) {
      if (next.transport.type === "remote" && headerSecrets[key] === undefined && !prevHeaderKeys.includes(key)) {
        await secrets.delete(headerSecretKey(serverId, key)).catch(() => undefined);
      }
    }
  };

  const deleteServerSecrets = async (serverId: string, config: XtworkMcpServerConfig): Promise<void> => {
    if (config.transport.type === "stdio") {
      for (const key of config.transport.secretEnvKeys) {
        await secrets.delete(envSecretKey(serverId, key)).catch(() => undefined);
      }
    } else {
      for (const key of config.transport.secretHeaderKeys) {
        await secrets.delete(headerSecretKey(serverId, key)).catch(() => undefined);
      }
    }
    await secrets.delete(`oauth:${serverId}`).catch(() => undefined);
  };

  const closeRuntimeClient = async (runtime: ServerRuntime): Promise<void> => {
    const client = runtime.client;
    runtime.client = undefined;
    if (client !== undefined) {
      await client.close().catch(() => undefined);
    }
  };

  const reconcileServer = async (serverId: string): Promise<void> => {
    const config = configs.get(serverId);
    const runtime = runtimeFor(serverId);
    runtime.generation += 1;
    const generation = runtime.generation;

    if (config === undefined) {
      await closeRuntimeClient(runtime);
      runtime.connection = { status: "disconnected" };
      notifyToolsChanged();
      return;
    }

    if (!config.enabled) {
      await closeRuntimeClient(runtime);
      if (runtime.generation === generation) {
        runtime.connection = { status: "disabled" };
        runtime.oauthAccessToken = undefined;
      }
      emitServerUpdated(serverId);
      notifyToolsChanged();
      return;
    }

    runtime.connection = { status: "connecting", startedAt: nowIsoString(now) };
    emitServerUpdated(serverId);

    let client: McpClientConnection | undefined;
    try {
      if (config.transport.type === "stdio") {
        const secretEnv = await readSecretValues(config.transport.secretEnvKeys, (key) =>
          envSecretKey(serverId, key),
        );
        if (runtime.generation !== generation) {
          return;
        }
        client = await connectStdio({
          command: config.transport.command,
          args: config.transport.args,
          ...(config.transport.cwd !== undefined ? { cwd: config.transport.cwd } : {}),
          env: { ...config.transport.env, ...secretEnv },
          startupTimeoutSec: config.startupTimeoutSec,
          listTimeoutSec: DEFAULT_MCP_LIST_TIMEOUT_SEC,
        });
        if (runtime.generation !== generation) {
          await client.close().catch(() => undefined);
          return;
        }
        runtime.secretEnv = secretEnv;
      } else {
        const secretHeaders = await readSecretValues(config.transport.secretHeaderKeys, (key) =>
          headerSecretKey(serverId, key),
        );
        let accessToken: string | undefined;
        if (config.transport.requiresOAuth) {
          const refreshOutcome = await oauthManager.refreshIfNeeded(serverId);
          if (refreshOutcome === "needs_reauth") {
            const oauth = await refreshOAuthStateCache(serverId);
            runtime.connection = {
              status: "needs_auth",
              message: oauth.status === "error" ? oauth.error : "Authorization required",
            };
            emitServerUpdated(serverId);
            publishEvent({
              type: "oauth_updated",
              timestamp: nowIsoString(now),
              serverId,
              oauth,
            });
            notifyToolsChanged();
            return;
          }
          accessToken = await oauthManager.getAccessToken(serverId);
        }
        if (runtime.generation !== generation) {
          return;
        }
        client = await connectRemote({
          url: config.transport.url,
          transport: config.transport.transport,
          headers: { ...config.transport.headers, ...secretHeaders },
          ...(accessToken !== undefined ? { accessToken } : {}),
          startupTimeoutSec: config.startupTimeoutSec,
          listTimeoutSec: DEFAULT_MCP_LIST_TIMEOUT_SEC,
        });
        if (runtime.generation !== generation) {
          await client.close().catch(() => undefined);
          return;
        }
        runtime.secretHeaders = secretHeaders;
        runtime.oauthAccessToken = accessToken;
      }

      const projectedNames = buildUniqueProjectedToolNames(serverId, client.tools);
      runtime.client = client;
      runtime.tools = client.tools.map((tool: XtworkMcpDiscoveredTool, index) => ({
        name: tool.name,
        projectedName: projectedNames[index] ?? tool.name,
        ...(tool.title !== undefined ? { title: tool.title } : {}),
        description: tool.description ?? "",
        inputSchema: tool.inputSchema,
        ...(tool.annotations !== undefined ? { annotations: tool.annotations } : {}),
        enabled: !config.disabledTools.includes(tool.name),
      }));
      runtime.resources = client.resources;
      runtime.resourceTemplates = client.resourceTemplates;
      runtime.supportsResourceSubscription = client.supportsResourceSubscription;
      runtime.connection = {
        status: "connected",
        connectedAt: nowIsoString(now),
        negotiatedTransport: client.negotiatedTransport,
        ...(client.protocolVersion !== undefined ? { protocolVersion: client.protocolVersion } : {}),
        ...(client.serverInfo !== undefined ? { serverInfo: client.serverInfo } : {}),
      };
      emitServerUpdated(serverId);
      notifyToolsChanged();
    } catch (error) {
      if (runtime.generation !== generation) {
        await client?.close().catch(() => undefined);
        return;
      }
      await closeRuntimeClient(runtime);
      if (error instanceof McpAuthChallengeError) {
        runtime.connection = {
          status: "needs_auth",
          message: error.message,
          ...(error.resourceMetadataUrl !== undefined ? { resourceMetadataUrl: error.resourceMetadataUrl } : {}),
          ...(error.scope !== undefined ? { scope: error.scope } : {}),
        };
      } else {
        runtime.connection = {
          status: "error",
          error: errorMessage(error),
          failedAt: nowIsoString(now),
          ...(error instanceof McpTransportError && error.stderrTail !== undefined
            ? { stderrTail: error.stderrTail }
            : {}),
        };
      }
      emitServerUpdated(serverId);
      notifyToolsChanged();
    }
  };

  const reconcileInQueue = (serverId: string): Promise<void> =>
    enqueueServerTask(serverId, () => reconcileServer(serverId));

  yield* Effect.promise(() => loadConfigs());

  for (const config of configs.values()) {
    if (config.transport.type === "remote") {
      void refreshOAuthStateCache(config.id).catch(() => undefined);
    }
  }

  const initialize = Effect.fnUntraced(function* () {
    const enabled = [...configs.values()].filter((config) => config.enabled);
    yield* Effect.promise(() =>
      Promise.allSettled(enabled.map((config) => reconcileInQueue(config.id))).then(() => undefined),
    );
  });

  const getSnapshot = Effect.fnUntraced(function* () {
    return buildCatalogSnapshot();
  });

  const requireConfig = (id: string): XtworkMcpServerConfig => {
    const config = configs.get(id);
    if (config === undefined) {
      throw new McpServiceError({ status: 404, message: `MCP server "${id}" was not found.`, code: "SERVER_NOT_FOUND" });
    }
    return config;
  };

  const getServer = Effect.fnUntraced(function* (id: string) {
    const config = yield* Effect.try({
      try: () => requireConfig(id),
      catch: (error) => toServiceError(error),
    });
    const runtime = runtimeFor(id);
    yield* Effect.promise(() => refreshOAuthStateCache(id));
    return buildServerSnapshot(config, runtime, oauthStateFor(id));
  });

  const resolveUniqueId = (baseId: string): string | undefined => {
    if (!isValidMcpServerId(baseId)) return undefined;
    if (!configs.has(baseId)) return baseId;
    for (let suffix = 2; suffix < 1_000; suffix += 1) {
      const candidate = `${baseId}-${suffix}`;
      if (isValidMcpServerId(candidate) && !configs.has(candidate)) return candidate;
    }
    return undefined;
  };

  const validateInput = (
    raw: unknown,
    existing: XtworkMcpServerConfig | undefined,
  ) => {
    const result = validateAndNormalizeServerInput(raw, {
      ...(existing !== undefined ? { existing } : {}),
      nowIso: nowIsoString(now),
    });
    if (!result.ok) {
      throw new McpServiceError({ status: 400, message: result.error, code: "INVALID_INPUT" });
    }
    return result;
  };

  const createServer = Effect.fnUntraced(function* (input: unknown) {
    return yield* Effect.tryPromise({
      try: async () => {
        const validated = validateInput(input, undefined);
        let config = validated.config;
        if (configs.has(config.id)) {
          throw new McpServiceError({
            status: 409,
            message: `An MCP server with id "${config.id}" already exists.`,
            code: "SERVER_EXISTS",
          });
        }
        if (!isValidMcpServerId(config.id)) {
          throw new McpServiceError({
            status: 400,
            message: `Invalid server id "${config.id}".`,
            code: "INVALID_INPUT",
          });
        }
        if (config.transport.type === "remote") {
          await oauthManager.migratePendingTokens(config.transport.url, config.id).catch(() => false);
          await refreshOAuthStateCache(config.id);
        }
        configs.set(config.id, config);
        runtimeFor(config.id);
        await syncServerSecrets(
          config.id,
          undefined,
          config,
          validated.envSecrets,
          validated.headerSecrets,
        );
        await persistConfigs();
        await reconcileInQueue(config.id);
        const runtime = runtimeFor(config.id);
        return {
          server: buildServerSnapshot(config, runtime, oauthStateFor(config.id)),
          snapshot: buildCatalogSnapshot(),
        };
      },
      catch: (error) => toServiceError(error),
    });
  });

  const updateServer = Effect.fnUntraced(function* (id: string, input: unknown) {
    return yield* Effect.tryPromise({
      try: async () => {
        const existing = requireConfig(id);
        const validated = validateInput(input, existing);
        let config = validated.config;
        if (config.id !== id) {
          throw new McpServiceError({
            status: 400,
            message: "The server id cannot be changed.",
            code: "INVALID_INPUT",
          });
        }
        configs.set(id, config);
        await syncServerSecrets(id, existing, config, validated.envSecrets, validated.headerSecrets);
        await persistConfigs();
        await reconcileInQueue(id);
        const runtime = runtimeFor(id);
        return {
          server: buildServerSnapshot(config, runtime, oauthStateFor(id)),
          snapshot: buildCatalogSnapshot(),
        };
      },
      catch: (error) => toServiceError(error),
    });
  });

  const deleteServer = Effect.fnUntraced(function* (id: string) {
    return yield* Effect.tryPromise({
      try: async () => {
        const existing = requireConfig(id);
        configs.delete(id);
        await reconcileInQueue(id);
        runtimes.delete(id);
        await deleteServerSecrets(id, existing);
        await persistConfigs();
        emitSnapshotUpdated();
        return { deletedId: id, snapshot: buildCatalogSnapshot() };
      },
      catch: (error) => toServiceError(error),
    });
  });

  const importServers = Effect.fnUntraced(function* (inputs: {
    readonly servers?: readonly unknown[] | undefined;
    readonly json?: string | undefined;
    readonly overwrite?: boolean | undefined;
  }) {
    return yield* Effect.tryPromise({
      try: async () => {
        let entries: { readonly name: string; readonly input: unknown }[] = [];
        if (Array.isArray(inputs.servers)) {
          entries = inputs.servers.map((entry) => ({
            name:
              typeof entry === "object" && entry !== null && "name" in entry && typeof entry.name === "string"
                ? entry.name
                : "server",
            input: entry,
          }));
        } else if (typeof inputs.json === "string" && inputs.json.trim().length > 0) {
          const parsed = parseMcpServersJson(inputs.json);
          if (!parsed.ok) {
            throw new McpServiceError({ status: 400, message: parsed.error, code: "INVALID_INPUT" });
          }
          entries = parsed.servers.map((entry) => ({ name: entry.name, input: entry.input }));
        }
        if (entries.length === 0) {
          throw new McpServiceError({
            status: 400,
            message: "No MCP servers were provided for import.",
            code: "INVALID_INPUT",
          });
        }
        const overwrite = inputs.overwrite === true;
        const importedIds: string[] = [];
        const skippedIds: string[] = [];
        const errors: { readonly name: string; readonly error: string }[] = [];
        for (const entry of entries) {
          try {
            const validated = validateInput(entry.input, undefined);
            let config = validated.config;
            if (configs.has(config.id)) {
              if (!overwrite) {
                skippedIds.push(config.id);
                continue;
              }
              const existing = configs.get(config.id);
              const revalidated = validateInput(entry.input, existing);
              config = { ...revalidated.config, id: existing?.id ?? config.id };
              configs.set(config.id, config);
              await syncServerSecrets(
                config.id,
                existing,
                config,
                revalidated.envSecrets,
                revalidated.headerSecrets,
              );
            } else {
              if (!isValidMcpServerId(config.id)) {
                const derived = normalizeMcpServerId(entry.name);
                const unique = resolveUniqueId(derived);
                if (unique === undefined) {
                  errors.push({ name: entry.name, error: `Cannot derive a valid server id from "${entry.name}"` });
                  continue;
                }
                config = { ...config, id: unique };
              } else if (configs.has(config.id)) {
                const unique = resolveUniqueId(config.id);
                if (unique === undefined) {
                  errors.push({ name: entry.name, error: `Server id "${config.id}" is already in use` });
                  continue;
                }
                config = { ...config, id: unique };
              }
              if (config.transport.type === "remote") {
                await oauthManager.migratePendingTokens(config.transport.url, config.id).catch(() => false);
              }
              configs.set(config.id, config);
              runtimeFor(config.id);
              await syncServerSecrets(
                config.id,
                undefined,
                config,
                validated.envSecrets,
                validated.headerSecrets,
              );
            }
            importedIds.push(config.id);
          } catch (error) {
            errors.push({ name: entry.name, error: errorMessage(error) });
          }
        }
        await persistConfigs();
        for (const id of importedIds) {
          void reconcileInQueue(id);
        }
        await Promise.allSettled(importedIds.map((id) => runtimeFor(id).lock));
        emitSnapshotUpdated();
        return {
          importedIds,
          skippedIds,
          errors,
          snapshot: buildCatalogSnapshot(),
        };
      },
      catch: (error) => toServiceError(error),
    });
  });

  const toggleTool = Effect.fnUntraced(function* (serverId: string, toolName: string, enabled: boolean) {
    return yield* Effect.tryPromise({
      try: async () => {
        const config = requireConfig(serverId);
        const before = projectedToolsFor(serverId, config, runtimeFor(serverId)).map((tool) => tool.projectedName);
        const disabled = new Set(config.disabledTools);
        if (enabled) {
          disabled.delete(toolName);
        } else {
          disabled.add(toolName);
        }
        const nextConfig: XtworkMcpServerConfig = {
          ...config,
          disabledTools: [...disabled],
          updatedAt: nowIsoString(now),
        };
        configs.set(serverId, nextConfig);
        const runtime = runtimeFor(serverId);
        runtime.tools = runtime.tools.map((tool) => ({
          ...tool,
          enabled: !disabled.has(tool.name),
        }));
        await persistConfigs();
        emitServerUpdated(serverId);
        const after = projectedToolsFor(serverId, nextConfig, runtime).map((tool) => tool.projectedName);
        if (!sameStringSet(before, after)) {
          notifyToolsChanged();
        }
        return {
          server: buildServerSnapshot(nextConfig, runtime, oauthStateFor(serverId)),
          snapshot: buildCatalogSnapshot(),
        };
      },
      catch: (error) => toServiceError(error),
    });
  });

  const reconnectServer = Effect.fnUntraced(function* (id: string) {
    return yield* Effect.tryPromise({
      try: async () => {
        const config = requireConfig(id);
        await reconcileInQueue(id);
        const runtime = runtimeFor(id);
        return {
          server: buildServerSnapshot(config, runtime, oauthStateFor(id)),
          snapshot: buildCatalogSnapshot(),
        };
      },
      catch: (error) => toServiceError(error),
    });
  });

  const refreshAll = Effect.fnUntraced(function* () {
    yield* Effect.promise(() =>
      Promise.allSettled([...configs.keys()].map((id) => reconcileInQueue(id))).then(() => undefined),
    );
    return buildCatalogSnapshot();
  });

  const readResourceMethod = Effect.fnUntraced(function* (serverId: string, uri: string) {
    return yield* Effect.tryPromise({
      try: async () => {
        const config = requireConfig(serverId);
        const runtime = runtimeFor(serverId);
        if (!config.enabled) {
          throw new McpServiceError({
            status: 409,
            message: `MCP server "${serverId}" is disabled.`,
            code: "SERVER_DISABLED",
          });
        }
        if (runtime.client === undefined || runtime.connection.status !== "connected") {
          throw new McpServiceError({
            status: 409,
            message: `MCP server "${serverId}" is not connected.`,
            code: "SERVER_NOT_CONNECTED",
          });
        }
        return await runtime.client.readResource(uri, config.toolTimeoutSec);
      },
      catch: (error) => toServiceError(error),
    });
  });

  const requireOAuthServer = (id: string): XtworkMcpServerConfig => {
    const config = requireConfig(id);
    if (config.transport.type !== "remote") {
      throw new McpServiceError({
        status: 400,
        message: `MCP server "${id}" does not use a remote transport.`,
        code: "OAUTH_UNSUPPORTED",
      });
    }
    return config;
  };

  const getOAuthStatus = Effect.fnUntraced(function* (id: string) {
    return yield* Effect.tryPromise({
      try: async () => {
        requireConfig(id);
        return await refreshOAuthStateCache(id);
      },
      catch: (error) => toServiceError(error),
    });
  });

  const startOAuth = Effect.fnUntraced(function* (id: string, callbackBaseUrl: string, serverUrl?: string | undefined) {
    return yield* Effect.tryPromise({
      try: async () => {
        const existing = configs.get(id);
        if (existing !== undefined) {
          if (existing.transport.type !== "remote") {
            throw new McpServiceError({
              status: 400,
              message: `MCP server "${id}" does not use a remote transport.`,
              code: "OAUTH_UNSUPPORTED",
            });
          }
          const targetUrl = serverUrl ?? existing.transport.url;
          return await oauthManager.startAuthorization(id, targetUrl, callbackBaseUrl);
        }
        if (serverUrl === undefined) {
          throw new McpServiceError({
            status: 404,
            message: `MCP server "${id}" was not found.`,
            code: "SERVER_NOT_FOUND",
          });
        }
        return await oauthManager.startAuthorization(pendingServerKey(serverUrl), serverUrl, callbackBaseUrl);
      },
      catch: (error) => toServiceError(error),
    });
  });

  const cancelOAuth = Effect.fnUntraced(function* (id: string) {
    return yield* Effect.tryPromise({
      try: async () => {
        requireConfig(id);
        return await oauthManager.cancelAuthorization(id);
      },
      catch: (error) => toServiceError(error),
    });
  });

  const revokeOAuth = Effect.fnUntraced(function* (id: string) {
    return yield* Effect.tryPromise({
      try: async () => {
        const config = requireOAuthServer(id);
        const result = await oauthManager.revoke(id);
        await refreshOAuthStateCache(id);
        if (config.enabled) {
          void reconcileInQueue(id);
        }
        emitServerUpdated(id);
        return { ...result, snapshot: buildCatalogSnapshot() };
      },
      catch: (error) => toServiceError(error),
    });
  });

  const handleOAuthCallback = Effect.fnUntraced(function* (query: {
    readonly state?: string | undefined;
    readonly code?: string | undefined;
    readonly error?: string | undefined;
    readonly errorDescription?: string | undefined;
  }) {
    return yield* Effect.promise(async (): Promise<McpOAuthCallbackResult> => {
      try {
        const result = await oauthManager.handleCallback(query);
        if (result.ok && result.serverId !== undefined && configs.has(result.serverId)) {
          await refreshOAuthStateCache(result.serverId);
          void reconcileInQueue(result.serverId);
        }
        return result;
      } catch (error) {
        return { ok: false, error: errorMessage(error) };
      }
    });
  });

  const getMarketplace = Effect.fnUntraced(function* (forceRefresh?: boolean) {
    return yield* Effect.promise(async (): Promise<XtworkMcpMarketplaceSnapshot> => {
      const nowMs = now().getTime();
      if (
        forceRefresh !== true &&
        marketplaceCache !== undefined &&
        nowMs - marketplaceCache.fetchedAt < MARKETPLACE_CACHE_TTL_MS
      ) {
        return marketplaceCache.snapshot;
      }
      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), MARKETPLACE_FETCH_TIMEOUT_MS);
        let response: Response;
        try {
          response = await fetchFn(MCP_MARKETPLACE_REGISTRY_URL, {
            headers: { accept: "application/json" },
            signal: controller.signal,
          });
        } finally {
          clearTimeout(timer);
        }
        if (!response.ok) {
          throw new McpTransportError(`Marketplace registry answered HTTP ${response.status}.`);
        }
        const json: unknown = await response.json();
        const snapshot = normalizeMarketplaceRegistry(json);
        marketplaceCache = { fetchedAt: nowMs, snapshot };
        return snapshot;
      } catch (error) {
        if (marketplaceCache !== undefined) {
          return { ...marketplaceCache.snapshot, stale: true, error: errorMessage(error) };
        }
        return {
          servers: [],
          lastUpdated: "",
          stale: true,
          error: errorMessage(error),
        };
      }
    });
  });

  const detectLocalConfigs = Effect.fnUntraced(function* () {
    return yield* Effect.tryPromise({
      try: async () => {
        const detected: XtworkMcpLocalDetectedServer[] = [];
        const sources: readonly {
          readonly source: XtworkMcpLocalDetectedServer["source"];
          readonly path: string;
        }[] = [
          { source: "alma", path: localConfigPaths.alma },
          { source: "claude-code", path: localConfigPaths.claudeCode },
          { source: "cursor", path: localConfigPaths.cursor },
        ];
        for (const source of sources) {
          let raw: string;
          try {
            raw = await readFile(source.path, "utf8");
          } catch {
            continue;
          }
          const parsed = parseMcpServersJson(raw);
          if (!parsed.ok) continue;
          for (const entry of parsed.servers) {
            const validated = validateAndNormalizeServerInput(entry.input, { nowIso: nowIsoString(now) });
            if (!validated.ok) continue;
            detected.push({
              source: source.source,
              sourcePath: source.path,
              name: entry.name,
              input: entry.input,
              alreadyConfigured: configs.has(validated.config.id),
            });
          }
        }
        return { detected };
      },
      catch: (error) => toServiceError(error),
    });
  });

  const exportConfigJsonMethod = Effect.fnUntraced(function* () {
    return {
      json: exportMcpServersJson([...configs.values()].map((config) => redactMcpServerConfig(config) as XtworkMcpServerConfig)),
      configPath,
    };
  });

  const getActiveProjectedTools = (): readonly XtworkMcpProjectedTool[] => {
    const out: XtworkMcpProjectedTool[] = [];
    for (const config of configs.values()) {
      const runtime = runtimes.get(config.id);
      if (runtime === undefined) continue;
      for (const tool of projectedToolsFor(config.id, config, runtime)) {
        out.push({
          projectedName: tool.projectedName,
          serverId: config.id,
          toolName: tool.name,
          ...(tool.title !== undefined ? { title: tool.title } : {}),
          description: tool.description,
          inputSchema: tool.inputSchema,
          ...(tool.annotations !== undefined ? { annotations: tool.annotations } : {}),
        });
      }
    }
    return out;
  };

  const callProjectedTool = async (
    projectedName: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<XtworkMcpToolCallResult> => {
    const parsed = parseExternalMcpToolName(projectedName);
    if (parsed === null) {
      throw new McpTransportError(`"${projectedName}" is not an external MCP tool.`);
    }
    const config = configs.get(parsed.serverId);
    const runtime = runtimes.get(parsed.serverId);
    if (config === undefined || runtime === undefined) {
      throw new McpTransportError(`External MCP tool "${projectedName}" is no longer available.`);
    }
    if (!config.enabled || runtime.client === undefined || runtime.connection.status !== "connected") {
      throw new McpTransportError(
        `External MCP server "${parsed.serverId}" is ${config.enabled ? "not connected" : "disabled"}.`,
      );
    }
    if (config.disabledTools.includes(parsed.toolName)) {
      throw new McpTransportError(`External MCP tool "${projectedName}" is disabled.`);
    }
    const toolEntry = runtime.tools.find((tool) => tool.projectedName === projectedName);
    if (toolEntry === undefined) {
      throw new McpTransportError(`External MCP tool "${projectedName}" is not active.`);
    }
    return runtime.client.callTool(toolEntry.name, args, config.toolTimeoutSec, signal);
  };

  const onToolsChanged = (listener: () => void): (() => void) => {
    toolsChangedListeners.add(listener);
    return () => {
      toolsChangedListeners.delete(listener);
    };
  };

  const openEventSubscription = () => PubSub.subscribe(eventsPubSub);
  const subscribeEvents = (): Stream.Stream<XtworkMcpStreamEvent> => Stream.fromPubSub(eventsPubSub);

  yield* Effect.addFinalizer(() =>
    Effect.promise(async () => {
      const closings: Promise<void>[] = [];
      for (const runtime of runtimes.values()) {
        runtime.generation += 1;
        closings.push(closeRuntimeClient(runtime));
      }
      await Promise.allSettled(closings);
    }),
  );

  return {
    configPath,
    initialize,
    getSnapshot,
    getServer,
    createServer,
    updateServer,
    deleteServer,
    importServers,
    toggleTool,
    reconnectServer,
    refreshAll,
    readResource: readResourceMethod,
    getOAuthStatus,
    startOAuth,
    cancelOAuth,
    revokeOAuth,
    handleOAuthCallback,
    getMarketplace,
    detectLocalConfigs,
    exportConfigJson: exportConfigJsonMethod,
    getActiveProjectedTools,
    callProjectedTool,
    onToolsChanged,
    openEventSubscription,
    subscribeEvents,
  } satisfies McpServiceShape;
});

export const layer = Layer.effect(XtworkMcpService, makeMcpService());
