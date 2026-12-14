// @effect-diagnostics nodeBuiltinImport:off globalTimers:off globalTimersInEffect:off globalDate:off effectTryWithoutCatch:off
import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  DEFAULT_MCP_LIST_TIMEOUT_SEC,
  KEEP_MCP_SECRET_SENTINEL,
  MCP_MARKETPLACE_REGISTRY_URL,
  MCP_REDACTED_PLACEHOLDER,
  MCP_URL_PASSWORD_PARAM_KEY,
  buildUniqueProjectedToolNames,
  exportMcpServersJson,
  extractArgSecrets,
  extractUrlParamSecrets,
  isSensitiveMcpKey,
  isValidMcpServerId,
  normalizeMcpServerId,
  normalizeMarketplaceRegistry,
  normalizePersistedMcpStore,
  parseArgsString,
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
import { McpAuthChallengeError, McpTransportError, connectRemoteMcpServer, connectStdioMcpServer, withMcpTimeout, type McpClientConnection, type XtworkMcpDiscoveredTool, type XtworkMcpToolCallResult } from "./mcpTransports.ts";
import { McpOAuthManager, canonicalServerBindingUrl, pendingServerKey, type McpOAuthCallbackResult, type McpOAuthRefreshOutcome, type McpOAuthStartResult } from "./mcpOAuth.ts";
import { createSecretStore, type SecretStore } from "./secretStore.ts";

export const MCP_SERVERS_SECRET_NAMESPACE = "app.xtwork.mcp-servers";
const MCP_SERVERS_FILENAME = "mcp-servers.json";
const MCP_SECRETS_DPAPI_FILENAME = "mcp-secrets.dpapi.json";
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
    readonly localSelections?: readonly { readonly source: string; readonly name: string }[] | undefined;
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
  readonly platform?: NodeJS.Platform;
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
const paramSecretKey = (serverId: string, key: string): string => `param:${serverId}:${key}`;

const RUNTIME_TEMPLATE_PATTERN = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\{\{([A-Za-z_][A-Za-z0-9_]*)\}\}/g;
const RUNTIME_TEMPLATE_ENCODED_PATTERN =
  /%24%7B([A-Za-z_][A-Za-z0-9_]*)%7D|%7B%7B([A-Za-z_][A-Za-z0-9_]*)%7D%7D/giu;

const hasOwn = (record: Readonly<Record<string, unknown>>, key: string): boolean =>
  Object.prototype.hasOwnProperty.call(record, key);

const expandHomePath = (rawPath: string, homeDir: string): string => {
  if (rawPath === "~") return homeDir;
  if (rawPath.startsWith("~/") || rawPath.startsWith("~\\")) {
    return join(homeDir, rawPath.slice(2));
  }
  return rawPath;
};

const expandRuntimeTemplate = (template: string, values: Readonly<Record<string, string>>): string =>
  template.replace(RUNTIME_TEMPLATE_PATTERN, (match, dollarKey: string | undefined, braceKey: string | undefined) => {
    const key = dollarKey ?? braceKey ?? "";
    const replacement = hasOwn(values, key) ? values[key] : undefined;
    return typeof replacement === "string" ? replacement : match;
  });

const expandRuntimeUrlTemplate = (rawUrl: string, values: Readonly<Record<string, string>>): string => {
  const substitute = (match: string, dollarKey: string | undefined, braceKey: string | undefined): string => {
    const key = dollarKey ?? braceKey ?? "";
    const replacement = hasOwn(values, key) ? values[key] : undefined;
    return typeof replacement === "string" ? encodeURIComponent(replacement) : match;
  };
  return rawUrl
    .replace(RUNTIME_TEMPLATE_ENCODED_PATTERN, substitute)
    .replace(RUNTIME_TEMPLATE_PATTERN, substitute);
};

const urlStillReferencesKey = (url: string, key: string): boolean => {
  const rawForms = [`\${${key}}`, `{{${key}}}`];
  if (rawForms.some((form) => url.includes(form))) return true;
  const lowered = url.toLowerCase();
  const encodedForms = [
    `%24%7b${key.toLowerCase()}%7d`,
    `%7b%7b${key.toLowerCase()}%7d%7d`,
  ];
  return encodedForms.some((form) => lowered.includes(form));
};

const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");

const replaceTemplateFormsCaseInsensitive = (url: string, key: string, replacement: string): string => {
  const forms = [
    `%24%7B${key}%7D`,
    `%7B%7B${key}%7D%7D`,
    `\${${key}}`,
    `{{${key}}}`,
  ];
  let out = url;
  for (const form of forms) {
    out = out.replace(new RegExp(escapeRegExp(form), "giu"), replacement);
  }
  return out;
};

const revertExtractedUrlSecrets = (
  url: string,
  extractedSecrets: Readonly<Record<string, string>>,
): string => {
  let out = url;
  for (const [key, value] of Object.entries(extractedSecrets)) {
    out = replaceTemplateFormsCaseInsensitive(out, key, encodeURIComponent(value));
  }
  return out;
};

const isUrlRedactedPlaceholder = (value: string): boolean =>
  value === MCP_REDACTED_PLACEHOLDER || value === KEEP_MCP_SECRET_SENTINEL;

const decodeUriComponentSafe = (value: string): string => {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
};

const restoreUnmigratedUrlSecrets = (
  submittedUrl: string,
  existingUrl: string,
  existingSecretParamKeys: readonly string[],
  replacedKeys: ReadonlySet<string>,
): { readonly url: string; readonly restoredKeys: readonly string[] } => {
  const existingSecrets = extractUrlParamSecrets(
    existingUrl,
    existingSecretParamKeys,
    existingSecretParamKeys,
  ).secrets;
  if (Object.keys(existingSecrets).length === 0) {
    return { url: submittedUrl, restoredKeys: [] };
  }
  let parsed: URL;
  try {
    parsed = new URL(submittedUrl);
  } catch {
    return { url: submittedUrl, restoredKeys: [] };
  }
  const restoredKeys: string[] = [];
  let mutated = false;
  const rawPassword = decodeUriComponentSafe(parsed.password);
  const existingPassword = hasOwn(existingSecrets, MCP_URL_PASSWORD_PARAM_KEY)
    ? existingSecrets[MCP_URL_PASSWORD_PARAM_KEY]
    : undefined;
  if (
    typeof existingPassword === "string" &&
    !replacedKeys.has(MCP_URL_PASSWORD_PARAM_KEY) &&
    rawPassword.length > 0 &&
    isUrlRedactedPlaceholder(rawPassword)
  ) {
    parsed.password = encodeURIComponent(existingPassword);
    restoredKeys.push(MCP_URL_PASSWORD_PARAM_KEY);
    mutated = true;
  }
  const entries: Array<[string, string]> = [];
  let queryMutated = false;
  for (const [key, value] of parsed.searchParams.entries()) {
    const existingValue = hasOwn(existingSecrets, key) ? existingSecrets[key] : undefined;
    if (
      typeof existingValue === "string" &&
      !replacedKeys.has(key) &&
      isUrlRedactedPlaceholder(value)
    ) {
      entries.push([key, existingValue]);
      if (!restoredKeys.includes(key)) restoredKeys.push(key);
      queryMutated = true;
    } else {
      entries.push([key, value]);
    }
  }
  if (queryMutated) {
    const params = new URLSearchParams();
    for (const [key, value] of entries) {
      params.append(key, value);
    }
    const serialized = params.toString();
    parsed.search = serialized.length > 0 ? `?${serialized}` : "";
    mutated = true;
  }
  return { url: mutated ? parsed.toString() : submittedUrl, restoredKeys };
};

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
  const secrets =
    options?.secrets ??
    createSecretStore({
      namespace: MCP_SERVERS_SECRET_NAMESPACE,
      windowsDpapiPath: join(stateDir, MCP_SECRETS_DPAPI_FILENAME),
      ...(options?.platform !== undefined ? { platform: options.platform } : {}),
    });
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

  let persistChain: Promise<void> = Promise.resolve();
  const persistConfigs = async (): Promise<void> => {
    const write = persistChain.then(async () => {
      const store = {
        version: 1,
        servers: [...configs.values()].map((config) => {
          const pendingOriginal = migrationPendingOriginals.get(config.id);
          if (pendingOriginal !== undefined) {
            const redactedMeta = redactMcpServerConfig(config) as unknown as Record<string, unknown>;
            const clonedOriginal = JSON.parse(JSON.stringify(pendingOriginal)) as Record<string, unknown>;
            return {
              ...redactedMeta,
              transport: clonedOriginal.transport,
            };
          }
          return redactMcpServerConfig(config) as unknown as Record<string, unknown>;
        }),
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
    });
    persistChain = write.catch(() => undefined);
    await write;
  };

  const migrationPendingOriginals = new Map<string, Record<string, unknown>>();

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
    if (typeof parsed !== "object" || parsed === null || !Array.isArray((parsed as { servers?: unknown }).servers)) {
      return;
    }
    const rawEntries = (parsed as { servers: unknown[] }).servers;
    const store = normalizePersistedMcpStore(parsed);
    const rawEntryById = new Map<string, Record<string, unknown>>();
    {
      const usedIds = new Set<string>();
      for (const entry of rawEntries) {
        if (typeof entry !== "object" || entry === null || Array.isArray(entry)) continue;
        const record = entry as Record<string, unknown>;
        if (typeof record.transport !== "object" || record.transport === null) continue;
        const probed = validateAndNormalizeServerInput(record, { nowIso: new Date(0).toISOString() });
        if (!probed.ok) continue;
        if (usedIds.has(probed.config.id)) continue;
        usedIds.add(probed.config.id);
        rawEntryById.set(probed.config.id, JSON.parse(JSON.stringify(record)) as Record<string, unknown>);
      }
    }
    let migratedAny = false;
    let migrationFailed = false;
    for (const config of store.servers) {
      const urlSecrets = store.serverSecrets[config.id];
      const envSecrets = store.serverEnvSecrets[config.id];
      const headerSecrets = store.serverHeaderSecrets[config.id];
      let installed = config;
      if (urlSecrets !== undefined || envSecrets !== undefined || headerSecrets !== undefined) {
        migratedAny = true;
        let serverFailed = false;
        if (urlSecrets !== undefined) {
          for (const [key, value] of Object.entries(urlSecrets)) {
            try {
              await secrets.set(paramSecretKey(config.id, key), value);
            } catch {
              serverFailed = true;
            }
          }
        }
        if (envSecrets !== undefined) {
          for (const [key, value] of Object.entries(envSecrets)) {
            try {
              await secrets.set(envSecretKey(config.id, key), value);
            } catch {
              serverFailed = true;
            }
          }
        }
        if (headerSecrets !== undefined) {
          for (const [key, value] of Object.entries(headerSecrets)) {
            try {
              await secrets.set(headerSecretKey(config.id, key), value);
            } catch {
              serverFailed = true;
            }
          }
        }
        if (serverFailed) {
          migrationFailed = true;
          const original = rawEntryById.get(config.id);
          if (original !== undefined) {
            migrationPendingOriginals.set(config.id, original);
          }
          const origTransport =
            original !== undefined && typeof original.transport === "object" && original.transport !== null
              ? (original.transport as Record<string, unknown>)
              : undefined;
          if (config.transport.type === "remote") {
            const origHeaders =
              headerSecrets !== undefined &&
              typeof origTransport?.headers === "object" &&
              origTransport.headers !== null &&
              !Array.isArray(origTransport.headers)
                ? (origTransport.headers as Record<string, string>)
                : config.transport.headers;
            installed = {
              ...config,
              transport: {
                ...config.transport,
                url:
                  urlSecrets !== undefined
                    ? revertExtractedUrlSecrets(config.transport.url, urlSecrets)
                    : config.transport.url,
                headers: origHeaders,
                secretHeaderKeys: config.transport.secretHeaderKeys,
                secretParamKeys: config.transport.secretParamKeys ?? [],
              },
            };
          } else if (config.transport.type === "stdio" && envSecrets !== undefined && origTransport !== undefined) {
            const origArgs = Array.isArray(origTransport.args)
              ? origTransport.args.filter((entry): entry is string => typeof entry === "string")
              : typeof origTransport.args === "string"
                ? parseArgsString(origTransport.args)
                : config.transport.args;
            const origEnv =
              typeof origTransport.env === "object" && origTransport.env !== null && !Array.isArray(origTransport.env)
                ? (origTransport.env as Record<string, string>)
                : config.transport.env;
            const origDeclaredSecretEnvKeys = Array.isArray(origTransport.secretEnvKeys)
              ? origTransport.secretEnvKeys.filter((entry): entry is string => typeof entry === "string")
              : [];
            installed = {
              ...config,
              transport: {
                ...config.transport,
                args: origArgs,
                env: origEnv,
                secretEnvKeys: config.transport.secretEnvKeys.filter(
                  (key) => hasOwn(origEnv, key) || origDeclaredSecretEnvKeys.includes(key) || !hasOwn(envSecrets, key),
                ),
              },
            };
          }
        }
      }
      configs.set(config.id, installed);
      const runtime = runtimeFor(config.id);
      if (!installed.enabled) {
        runtime.connection = { status: "disabled" };
      }
    }
    if (migratedAny && !migrationFailed) {
      await persistConfigs().catch(() => undefined);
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
    urlParamSecrets: Readonly<Record<string, string>>,
  ): Promise<void> => {
    const prevEnvKeys = previous?.transport.type === "stdio" ? previous.transport.secretEnvKeys : [];
    const nextEnvKeys = next.transport.type === "stdio" ? next.transport.secretEnvKeys : [];
    for (const [key, value] of Object.entries(envSecrets)) {
      await secrets.set(envSecretKey(serverId, key), value);
    }
    for (const key of prevEnvKeys) {
      if (!nextEnvKeys.includes(key) || (!hasOwn(envSecrets, key) && !(next.transport.type === "stdio"))) {
        await secrets.delete(envSecretKey(serverId, key)).catch(() => undefined);
      }
    }
    for (const key of nextEnvKeys) {
      if (next.transport.type === "stdio" && !hasOwn(envSecrets, key) && !prevEnvKeys.includes(key)) {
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
      if (next.transport.type === "remote" && !hasOwn(headerSecrets, key) && !prevHeaderKeys.includes(key)) {
        await secrets.delete(headerSecretKey(serverId, key)).catch(() => undefined);
      }
    }
    const prevParamKeys = previous?.transport.type === "remote" ? previous.transport.secretParamKeys ?? [] : [];
    const nextParamKeys = next.transport.type === "remote" ? next.transport.secretParamKeys ?? [] : [];
    for (const [key, value] of Object.entries(urlParamSecrets)) {
      await secrets.set(paramSecretKey(serverId, key), value);
    }
    for (const key of prevParamKeys) {
      if (!nextParamKeys.includes(key)) {
        await secrets.delete(paramSecretKey(serverId, key)).catch(() => undefined);
      }
    }
    for (const key of nextParamKeys) {
      if (next.transport.type === "remote" && !hasOwn(urlParamSecrets, key) && !prevParamKeys.includes(key)) {
        await secrets.delete(paramSecretKey(serverId, key)).catch(() => undefined);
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
      for (const key of config.transport.secretParamKeys ?? []) {
        await secrets.delete(paramSecretKey(serverId, key)).catch(() => undefined);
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

  const handleUnexpectedDisconnect = (serverId: string, generation: number, error: Error): void => {
    const config = configs.get(serverId);
    const runtime = runtimes.get(serverId);
    if (config === undefined || runtime === undefined) return;
    if (runtime.generation !== generation) return;
    if (runtime.client === undefined) return;
    runtime.client = undefined;
    runtime.tools = [];
    runtime.resources = [];
    runtime.resourceTemplates = [];
    runtime.supportsResourceSubscription = false;
    runtime.connection = {
      status: "error",
      error: error.message,
      failedAt: nowIsoString(now),
      ...(error instanceof McpTransportError && error.stderrTail !== undefined
        ? { stderrTail: error.stderrTail }
        : {}),
    };
    emitServerUpdated(serverId);
    notifyToolsChanged();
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

    await closeRuntimeClient(runtime);
    if (runtime.generation !== generation) {
      return;
    }
    runtime.connection = { status: "connecting", startedAt: nowIsoString(now) };
    emitServerUpdated(serverId);

    const disconnectHandler = (error: Error): void => {
      handleUnexpectedDisconnect(serverId, generation, error);
    };

    let client: McpClientConnection | undefined;
    try {
      if (config.transport.type === "stdio") {
        const vaultEnvKeys = config.transport.secretEnvKeys.filter((key) => !hasOwn(config.transport.env, key));
        const secretEnv = await readSecretValues(vaultEnvKeys, (key) =>
          envSecretKey(serverId, key),
        );
        if (runtime.generation !== generation) {
          return;
        }
        const templateValues: Record<string, string> = { ...secretEnv, ...config.transport.env };
        const expandedEnv: Record<string, string> = {};
        for (const [key, value] of Object.entries(secretEnv)) {
          expandedEnv[key] = expandRuntimeTemplate(value, templateValues);
        }
        for (const [key, value] of Object.entries(config.transport.env)) {
          expandedEnv[key] = expandRuntimeTemplate(value, templateValues);
        }
        const expandedArgs = config.transport.args.map((arg) => expandRuntimeTemplate(arg, expandedEnv));
        const stdioSecretValuesMap: Record<string, string> = { ...secretEnv };
        for (const key of config.transport.secretEnvKeys) {
          const expandedValue = hasOwn(expandedEnv, key) ? expandedEnv[key] : undefined;
          if (typeof expandedValue === "string" && expandedValue.length > 0) {
            stdioSecretValuesMap[`__expanded__:${key}`] = expandedValue;
          }
        }
        for (const [key, value] of Object.entries(expandedEnv)) {
          if (isSensitiveMcpKey(key) && value.length > 0) {
            stdioSecretValuesMap[`__sensitive__:${key}`] = value;
          }
        }
        for (const [key, value] of Object.entries(extractArgSecrets(expandedArgs).secrets)) {
          if (value.length > 0) {
            stdioSecretValuesMap[`__arg__:${key}`] = value;
          }
        }
        runtime.secretEnv = stdioSecretValuesMap;
        const resolvedCommand = expandHomePath(config.transport.command, resolvedHomeDir);
        const resolvedCwd =
          config.transport.cwd !== undefined
            ? expandHomePath(config.transport.cwd, resolvedHomeDir)
            : undefined;
        client = await connectStdio({
          command: resolvedCommand,
          args: expandedArgs,
          ...(resolvedCwd !== undefined ? { cwd: resolvedCwd } : {}),
          env: expandedEnv,
          startupTimeoutSec: config.startupTimeoutSec,
          listTimeoutSec: DEFAULT_MCP_LIST_TIMEOUT_SEC,
          secretValues: Object.values(stdioSecretValuesMap),
          getSecretValues: () => Object.values(runtime.secretEnv),
          onDisconnect: disconnectHandler,
        });
        if (runtime.generation !== generation) {
          await client.close().catch(() => undefined);
          return;
        }
        runtime.secretEnv = stdioSecretValuesMap;
      } else {
        const vaultHeaderKeys = config.transport.secretHeaderKeys.filter(
          (key) => !hasOwn(config.transport.headers, key),
        );
        const secretHeaders = await readSecretValues(vaultHeaderKeys, (key) =>
          headerSecretKey(serverId, key),
        );
        const paramKeys = config.transport.secretParamKeys ?? [];
        const inlineUrlSecrets = extractUrlParamSecrets(config.transport.url, paramKeys, paramKeys).secrets;
        const vaultParamKeys = paramKeys.filter((key) => !hasOwn(inlineUrlSecrets, key));
        const secretParams = await readSecretValues(vaultParamKeys, (key) => paramSecretKey(serverId, key));
        const resolvedUrl = expandRuntimeUrlTemplate(config.transport.url, secretParams);
        const missingParams = paramKeys.filter((key) => urlStillReferencesKey(resolvedUrl, key));
        if (missingParams.length > 0) {
          throw new McpTransportError(
            `The MCP server url requires secret parameter${missingParams.length === 1 ? "" : "s"} ${missingParams.map((key) => `"${key}"`).join(", ")} which ${missingParams.length === 1 ? "is" : "are"} not stored. Re-enter the secret value.`,
          );
        }

        let accessToken: string | undefined;
        if (config.transport.requiresOAuth) {
          const refreshOutcome = await withMcpTimeout(
            config.startupTimeoutSec,
            `connect-time token refresh for "${serverId}"`,
            async () => oauthManager.refreshIfNeeded(serverId, resolvedUrl),
          ).catch(() => undefined as McpOAuthRefreshOutcome | undefined);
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
          accessToken = await oauthManager.getAccessToken(serverId, resolvedUrl);
        }
        if (runtime.generation !== generation) {
          return;
        }

        const headerTemplateValues: Record<string, string> = {
          ...secretHeaders,
          ...config.transport.headers,
          ...secretParams,
          ...inlineUrlSecrets,
        };
        const expandedHeaders: Record<string, string> = {};
        for (const [key, value] of Object.entries(secretHeaders)) {
          expandedHeaders[key] = expandRuntimeTemplate(value, headerTemplateValues);
        }
        for (const [key, value] of Object.entries(config.transport.headers)) {
          expandedHeaders[key] = expandRuntimeTemplate(value, headerTemplateValues);
        }
        const remoteSecretHeadersMap: Record<string, string> = { ...secretHeaders };
        for (const key of config.transport.secretHeaderKeys) {
          const expandedValue = hasOwn(expandedHeaders, key) ? expandedHeaders[key] : undefined;
          if (typeof expandedValue === "string" && expandedValue.length > 0) {
            remoteSecretHeadersMap[`__expanded__:${key}`] = expandedValue;
          }
        }
        for (const [key, value] of Object.entries(expandedHeaders)) {
          if (isSensitiveMcpKey(key) && value.length > 0) {
            remoteSecretHeadersMap[`__sensitive__:${key}`] = value;
          }
        }
        for (const [key, value] of Object.entries(extractUrlParamSecrets(resolvedUrl, paramKeys, paramKeys).secrets)) {
          if (value.length > 0) {
            remoteSecretHeadersMap[`__url__:${key}`] = value;
          }
        }
        runtime.secretHeaders = remoteSecretHeadersMap;
        runtime.oauthAccessToken = accessToken;

        const dynamicAccessToken = async (): Promise<string | undefined> => {
          await oauthManager.refreshIfNeeded(serverId, resolvedUrl).catch(() => "no_token");
          const token = await oauthManager.getAccessToken(serverId, resolvedUrl).catch(() => undefined);
          if (token !== undefined) {
            runtime.oauthAccessToken = token;
          }
          return token;
        };
        const authRejectedHandler = async (
          rejectedToken: string | undefined,
          challenge: McpAuthChallengeError,
        ): Promise<boolean> => {
          if (runtime.generation !== generation) return false;
          if (rejectedToken !== undefined) {
            await oauthManager.invalidateAccessToken(serverId, rejectedToken).catch(() => false);
          }
          const outcome = await oauthManager.refreshIfNeeded(serverId, resolvedUrl).catch(() => "no_token");
          if (outcome !== "refreshed") {
            if (runtime.generation !== generation) return false;
            const oauth = await refreshOAuthStateCache(serverId).catch(() => undefined);
            if (runtime.generation !== generation) return false;
            runtime.connection = {
              status: "needs_auth",
              message: challenge.message,
              ...(challenge.resourceMetadataUrl !== undefined
                ? { resourceMetadataUrl: challenge.resourceMetadataUrl }
                : {}),
              ...(challenge.scope !== undefined ? { scope: challenge.scope } : {}),
            };
            if (oauth !== undefined) {
              publishEvent({
                type: "oauth_updated",
                timestamp: nowIsoString(now),
                serverId,
                oauth,
              });
            }
            emitServerUpdated(serverId);
            notifyToolsChanged();
            return false;
          }
          return true;
        };

        client = await connectRemote({
          url: resolvedUrl,
          transport: config.transport.transport,
          headers: expandedHeaders,
          ...(accessToken !== undefined ? { accessToken } : {}),
          getAccessToken: dynamicAccessToken,
          onAuthRejected: authRejectedHandler,
          startupTimeoutSec: config.startupTimeoutSec,
          listTimeoutSec: DEFAULT_MCP_LIST_TIMEOUT_SEC,
          secretValues: [
            ...Object.values(remoteSecretHeadersMap),
            ...Object.values(secretParams),
            ...(accessToken !== undefined ? [accessToken] : []),
          ],
          getSecretValues: () => {
            const values = [
              ...Object.values(runtime.secretHeaders),
              ...Object.values(secretParams),
            ];
            if (runtime.oauthAccessToken !== undefined) {
              values.push(runtime.oauthAccessToken);
            }
            return values;
          },
          onDisconnect: disconnectHandler,
        });
        if (runtime.generation !== generation) {
          await client.close().catch(() => undefined);
          return;
        }
        runtime.secretHeaders = remoteSecretHeadersMap;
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
        migrationPendingOriginals.delete(config.id);
        configs.set(config.id, config);
        runtimeFor(config.id);
        await syncServerSecrets(
          config.id,
          undefined,
          config,
          validated.envSecrets,
          validated.headerSecrets,
          validated.urlParamSecrets,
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

  const transportChangedRemoteBinding = async (
    serverId: string,
    previous: XtworkMcpServerConfig,
    next: XtworkMcpServerConfig,
    nextUrlParamSecrets: Readonly<Record<string, string>>,
  ): Promise<boolean> => {
    if (previous.transport.type !== "remote") return false;
    if (next.transport.type !== "remote") return true;
    if (canonicalServerBindingUrl(previous.transport.url) !== canonicalServerBindingUrl(next.transport.url)) {
      return true;
    }
    const previousParamKeys = previous.transport.secretParamKeys ?? [];
    const nextParamKeys = next.transport.secretParamKeys ?? [];
    if (!sameStringSet(previousParamKeys, nextParamKeys)) return true;
    for (const key of nextParamKeys) {
      if (!hasOwn(nextUrlParamSecrets, key)) continue;
      const nextValue = nextUrlParamSecrets[key];
      const previousValue = await secrets.get(paramSecretKey(serverId, key)).catch(() => undefined);
      if (previousValue !== nextValue) return true;
    }
    return false;
  };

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
        const hasTransportUpdate =
          typeof input === "object" &&
          input !== null &&
          !Array.isArray(input) &&
          (input as Record<string, unknown>).transport !== undefined;
        if (migrationPendingOriginals.has(id)) {
          if (existing.transport.type === "remote" && config.transport.type === "remote") {
            const restored = restoreUnmigratedUrlSecrets(
              config.transport.url,
              existing.transport.url,
              existing.transport.secretParamKeys ?? [],
              new Set(Object.keys(validated.urlParamSecrets)),
            );
            const mergedHeaders = { ...config.transport.headers };
            for (const key of validated.retainedHeaderSecretKeys) {
              const existingHeaderValue = hasOwn(existing.transport.headers, key)
                ? existing.transport.headers[key]
                : undefined;
              if (typeof existingHeaderValue === "string" && !hasOwn(mergedHeaders, key)) {
                mergedHeaders[key] = existingHeaderValue;
              }
            }
            const mergedParamKeys = Array.from(
              new Set([...(config.transport.secretParamKeys ?? []), ...restored.restoredKeys]),
            ).sort();
            config = {
              ...config,
              transport: {
                ...config.transport,
                url: restored.url,
                headers: mergedHeaders,
                secretParamKeys: mergedParamKeys,
              },
            };
          } else if (existing.transport.type === "stdio" && config.transport.type === "stdio") {
            const redactedExisting = redactMcpServerConfig(existing);
            const restoredArgs =
              redactedExisting.transport.type === "stdio" &&
              JSON.stringify(config.transport.args) === JSON.stringify(redactedExisting.transport.args) &&
              config.transport.args.some((arg) => arg.includes(MCP_REDACTED_PLACEHOLDER))
                ? [...existing.transport.args]
                : config.transport.args;
            const mergedEnv = { ...config.transport.env };
            for (const key of validated.retainedEnvSecretKeys) {
              const existingEnvValue = hasOwn(existing.transport.env, key)
                ? existing.transport.env[key]
                : undefined;
              if (typeof existingEnvValue === "string" && !hasOwn(mergedEnv, key)) {
                mergedEnv[key] = existingEnvValue;
              }
            }
            config = {
              ...config,
              transport: {
                ...config.transport,
                args: restoredArgs,
                env: mergedEnv,
              },
            };
          }
        }
        const bindingChanged = hasTransportUpdate
          ? await transportChangedRemoteBinding(id, existing, config, validated.urlParamSecrets)
          : false;
        try {
          await syncServerSecrets(
            id,
            existing,
            config,
            validated.envSecrets,
            validated.headerSecrets,
            validated.urlParamSecrets,
          );
        } catch (error) {
          if (!hasTransportUpdate && migrationPendingOriginals.has(id)) {
            config = { ...config, transport: existing.transport };
          } else {
            throw error;
          }
        }
        const reprobe = validateAndNormalizeServerInput({ ...config }, { nowIso: config.updatedAt });
        const hasPendingPlaintextSecrets =
          reprobe.ok &&
          (Object.keys(reprobe.envSecrets).length > 0 ||
            Object.keys(reprobe.headerSecrets).length > 0 ||
            Object.keys(reprobe.urlParamSecrets).length > 0);
        configs.set(id, config);
        if (hasPendingPlaintextSecrets) {
          migrationPendingOriginals.set(id, JSON.parse(JSON.stringify(config)) as Record<string, unknown>);
        } else {
          migrationPendingOriginals.delete(id);
        }
        if (bindingChanged) {
          await oauthManager.revoke(id).catch(() => undefined);
          await refreshOAuthStateCache(id).catch(() => undefined);
        }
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
        migrationPendingOriginals.delete(id);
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

  const readLocalSelectionInputs = async (
    selections: readonly { readonly source: string; readonly name: string }[],
  ): Promise<{ readonly entries: { readonly name: string; readonly input: unknown }[]; readonly errors: { readonly name: string; readonly error: string }[] }> => {
    const entries: { name: string; input: unknown }[] = [];
    const errors: { name: string; error: string }[] = [];
    const pathBySource = new Map<string, string>([
      ["alma", localConfigPaths.alma],
      ["claude-code", localConfigPaths.claudeCode],
      ["cursor", localConfigPaths.cursor],
    ]);
    const cache = new Map<string, ReturnType<typeof parseMcpServersJson> | undefined>();
    const loadSource = async (source: string): Promise<ReturnType<typeof parseMcpServersJson> | undefined> => {
      if (cache.has(source)) return cache.get(source);
      const path = pathBySource.get(source);
      if (path === undefined) {
        cache.set(source, undefined);
        return undefined;
      }
      let parsed: ReturnType<typeof parseMcpServersJson> | undefined;
      try {
        const raw = await readFile(path, "utf8");
        const result = parseMcpServersJson(raw);
        parsed = result.ok ? result : undefined;
      } catch {
        parsed = undefined;
      }
      cache.set(source, parsed);
      return parsed;
    };
    for (const selection of selections) {
      const parsed = await loadSource(selection.source);
      if (parsed === undefined || !parsed.ok) {
        errors.push({ name: selection.name, error: `Could not read the ${selection.source} local MCP configuration.` });
        continue;
      }
      const match = parsed.servers.find((entry) => entry.name === selection.name);
      if (match === undefined) {
        errors.push({ name: selection.name, error: `Server "${selection.name}" was not found in the ${selection.source} local MCP configuration.` });
        continue;
      }
      entries.push({ name: match.name, input: match.input });
    }
    return { entries, errors };
  };

  const importServers = Effect.fnUntraced(function* (inputs: {
    readonly servers?: readonly unknown[] | undefined;
    readonly json?: string | undefined;
    readonly overwrite?: boolean | undefined;
    readonly localSelections?: readonly { readonly source: string; readonly name: string }[] | undefined;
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
        const preErrors: { name: string; error: string }[] = [];
        if (Array.isArray(inputs.localSelections) && inputs.localSelections.length > 0) {
          const local = await readLocalSelectionInputs(inputs.localSelections);
          entries = [...entries, ...local.entries];
          preErrors.push(...local.errors);
        }
        if (entries.length === 0 && preErrors.length === 0) {
          throw new McpServiceError({
            status: 400,
            message: "No MCP servers were provided for import.",
            code: "INVALID_INPUT",
          });
        }
        const overwrite = inputs.overwrite === true;
        const importedIds: string[] = [];
        const skippedIds: string[] = [];
        const errors: { readonly name: string; readonly error: string }[] = [...preErrors];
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
              migrationPendingOriginals.delete(config.id);
              if (
                existing !== undefined &&
                (await transportChangedRemoteBinding(config.id, existing, config, revalidated.urlParamSecrets))
              ) {
                await oauthManager.revoke(config.id).catch(() => undefined);
              }
              await syncServerSecrets(
                config.id,
                existing,
                config,
                revalidated.envSecrets,
                revalidated.headerSecrets,
                revalidated.urlParamSecrets,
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
              migrationPendingOriginals.delete(config.id);
              configs.set(config.id, config);
              runtimeFor(config.id);
              await syncServerSecrets(
                config.id,
                undefined,
                config,
                validated.envSecrets,
                validated.headerSecrets,
                validated.urlParamSecrets,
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
          const paramKeys = existing.transport.secretParamKeys ?? [];
          const rawTargetUrl = serverUrl ?? existing.transport.url;
          const inlineUrlSecrets = extractUrlParamSecrets(rawTargetUrl, paramKeys, paramKeys).secrets;
          const vaultParamKeys = paramKeys.filter((key) => !hasOwn(inlineUrlSecrets, key));
          const secretParams = await readSecretValues(vaultParamKeys, (key) => paramSecretKey(id, key));
          const targetUrl = expandRuntimeUrlTemplate(rawTargetUrl, secretParams);
          const missingParams = paramKeys.filter((key) => urlStillReferencesKey(targetUrl, key));
          if (missingParams.length > 0) {
            throw new McpServiceError({
              status: 400,
              message: `The MCP server url requires secret parameter${missingParams.length === 1 ? "" : "s"} ${missingParams.map((key) => `"${key}"`).join(", ")} which ${missingParams.length === 1 ? "is" : "are"} not stored. Re-enter the secret value.`,
              code: "MISSING_URL_SECRET",
            });
          }
          const runtime = runtimeFor(id);
          const hints: {
            resourceMetadataUrl?: string;
            scope?: string;
            force?: boolean;
          } = { force: true };
          if (runtime.connection.status === "needs_auth") {
            if (runtime.connection.resourceMetadataUrl !== undefined) {
              hints.resourceMetadataUrl = runtime.connection.resourceMetadataUrl;
            }
            if (runtime.connection.scope !== undefined) {
              hints.scope = runtime.connection.scope;
            }
          }
          return await oauthManager.startAuthorization(id, targetUrl, callbackBaseUrl, hints);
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

  const redactDetectedInput = (
    config: XtworkMcpServerConfig,
    extraSecretValues?: readonly string[],
  ): XtworkMcpServerInput => {
    const redacted = redactMcpServerConfig(config, extraSecretValues);
    const base = {
      name: redacted.name,
      ...(redacted.description !== undefined ? { description: redacted.description } : {}),
      ...(redacted.enabled !== true ? { enabled: redacted.enabled } : {}),
    };
    if (redacted.transport.type === "stdio") {
      return {
        ...base,
        transport: {
          type: "stdio",
          command: redacted.transport.command,
          args: [...redacted.transport.args],
          ...(redacted.transport.cwd !== undefined ? { cwd: redacted.transport.cwd } : {}),
          env: redacted.transport.env,
          secretEnvKeys: [...redacted.transport.secretEnvKeys],
        },
      };
    }
    return {
      ...base,
      transport: {
        type: "remote",
        url: redacted.transport.url,
        transport: redacted.transport.transport,
        headers: redacted.transport.headers,
        secretHeaderKeys: [...redacted.transport.secretHeaderKeys],
        ...((redacted.transport.secretParamKeys ?? []).length > 0
          ? { secretParamKeys: [...(redacted.transport.secretParamKeys ?? [])] }
          : {}),
        ...(redacted.transport.requiresOAuth ? { requiresOAuth: true } : {}),
      },
    };
  };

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
              input: redactDetectedInput(validated.config, Object.values(validated.envSecrets)),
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
    const toolEntry = runtime.tools.find((tool) => tool.projectedName === projectedName);
    if (!config.enabled) {
      throw new McpTransportError(`External MCP server "${parsed.serverId}" is disabled.`);
    }
    if (toolEntry !== undefined && config.disabledTools.includes(toolEntry.name)) {
      throw new McpTransportError(`External MCP tool "${projectedName}" is disabled.`);
    }
    if (runtime.client === undefined || runtime.connection.status !== "connected") {
      throw new McpTransportError(`External MCP server "${parsed.serverId}" is not connected.`);
    }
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

export const layer = Layer.effect(
  XtworkMcpService,
  Effect.gen(function* () {
    const service = yield* makeMcpService();
    yield* Effect.forkScoped(service.initialize());
    return service;
  }),
);
