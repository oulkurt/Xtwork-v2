// @effect-diagnostics globalDate:off
export const EXTERNAL_MCP_TOOL_PREFIX = "extmcp__";
export const NAVIGATOR_MEMORY_TOOLS = {
  list: "navigator__memory_list",
  save: "navigator__memory_save",
  update: "navigator__memory_update",
  forget: "navigator__memory_forget",
} as const;
export const KEEP_MCP_SECRET_SENTINEL = "__XTWORK_MCP_KEEP_SECRET__";
export const MCP_REDACTED_PLACEHOLDER = "<REDACTED>";
export const MCP_PERSISTED_STORE_VERSION = 1;
export const DEFAULT_MCP_STDIO_STARTUP_TIMEOUT_SEC = 60;
export const DEFAULT_MCP_REMOTE_STARTUP_TIMEOUT_SEC = 30;
export const DEFAULT_MCP_LIST_TIMEOUT_SEC = 120;
export const DEFAULT_MCP_TOOL_TIMEOUT_SEC = 120;
export const MIN_MCP_TIMEOUT_SEC = 5;
export const MAX_MCP_STARTUP_TIMEOUT_SEC = 86_400;
export const MAX_MCP_TOOL_TIMEOUT_SEC = 600;
export const MCP_OAUTH_REFRESH_BUFFER_SEC = 300;
export const MCP_MARKETPLACE_REGISTRY_URL = "https://ravitemer.github.io/mcp-registry/registry.json";
export const LOCAL_MCP_IMPORT_SOURCES = ["alma", "claude-code", "cursor"] as const;

export type XtworkMcpRemoteTransport = "streamable-http" | "sse";
export type XtworkMcpTransportKind = "stdio" | "remote";
export type XtworkMcpLocalImportSource = (typeof LOCAL_MCP_IMPORT_SOURCES)[number];

export type XtworkMcpStdioConfig = {
  readonly type: "stdio";
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd?: string;
  readonly env: Readonly<Record<string, string>>;
  readonly secretEnvKeys: readonly string[];
};

export type XtworkMcpRemoteConfig = {
  readonly type: "remote";
  readonly url: string;
  readonly transport: XtworkMcpRemoteTransport;
  readonly headers: Readonly<Record<string, string>>;
  readonly secretHeaderKeys: readonly string[];
  readonly secretParamKeys?: readonly string[];
  readonly requiresOAuth: boolean;
};

export type XtworkMcpTransportConfig = XtworkMcpStdioConfig | XtworkMcpRemoteConfig;

export type XtworkMcpServerConfig = {
  readonly id: string;
  readonly name: string;
  readonly description?: string;
  readonly registryId?: string;
  readonly enabled: boolean;
  readonly transport: XtworkMcpTransportConfig;
  readonly startupTimeoutSec: number;
  readonly toolTimeoutSec: number;
  readonly disabledTools: readonly string[];
  readonly installedAt: string;
  readonly updatedAt: string;
};

export type XtworkMcpServerPublicConfig = XtworkMcpServerConfig;

export type XtworkMcpStdioTransportInput = {
  readonly type: "stdio";
  readonly command: string;
  readonly args?: readonly string[] | string;
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly secretEnvKeys?: readonly string[];
};

export type XtworkMcpRemoteTransportInput = {
  readonly type: "remote";
  readonly url: string;
  readonly transport?: XtworkMcpRemoteTransport;
  readonly headers?: Readonly<Record<string, string>>;
  readonly secretHeaderKeys?: readonly string[];
  readonly secretParams?: Readonly<Record<string, string>>;
  readonly secretParamKeys?: readonly string[];
  readonly requiresOAuth?: boolean;
};

export type XtworkMcpServerInput = {
  readonly name: string;
  readonly id?: string;
  readonly description?: string;
  readonly registryId?: string;
  readonly enabled?: boolean;
  readonly transport?: XtworkMcpStdioTransportInput | XtworkMcpRemoteTransportInput;
  readonly startupTimeoutSec?: number;
  readonly startup_timeout_sec?: number;
  readonly toolTimeoutSec?: number;
  readonly disabledTools?: readonly string[];
};

export type XtworkMcpConnectionState =
  | { readonly status: "disabled" }
  | { readonly status: "disconnected"; readonly lastError?: string }
  | { readonly status: "connecting"; readonly startedAt: string }
  | {
      readonly status: "needs_auth";
      readonly message?: string;
      readonly resourceMetadataUrl?: string;
      readonly scope?: string;
    }
  | {
      readonly status: "connected";
      readonly connectedAt: string;
      readonly negotiatedTransport: "stdio" | "streamable-http" | "sse";
      readonly protocolVersion?: string;
      readonly serverInfo?: { readonly name?: string; readonly version?: string };
    }
  | { readonly status: "error"; readonly error: string; readonly failedAt: string; readonly stderrTail?: string };

export type XtworkMcpOAuthState =
  | { readonly status: "no_auth" }
  | { readonly status: "not_authorized"; readonly message?: string }
  | { readonly status: "authorizing"; readonly authUrl: string; readonly startedAt: string }
  | { readonly status: "authorized"; readonly expiresAt?: number; readonly scope?: string }
  | { readonly status: "needs_reauth"; readonly expiresAt?: number; readonly scope?: string; readonly error?: string }
  | { readonly status: "error"; readonly error: string };

export type XtworkMcpToolAnnotations = {
  readonly title?: string;
  readonly readOnlyHint?: boolean;
  readonly destructiveHint?: boolean;
  readonly idempotentHint?: boolean;
  readonly openWorldHint?: boolean;
};

export type XtworkMcpToolInfo = {
  readonly name: string;
  readonly projectedName: string;
  readonly title?: string;
  readonly description: string;
  readonly inputSchema: Readonly<Record<string, unknown>>;
  readonly annotations?: XtworkMcpToolAnnotations;
  readonly enabled: boolean;
};

export type XtworkMcpResourceInfo = {
  readonly uri: string;
  readonly name: string;
  readonly title?: string;
  readonly description?: string;
  readonly mimeType?: string;
  readonly size?: number;
};

export type XtworkMcpResourceTemplateInfo = {
  readonly uriTemplate: string;
  readonly name: string;
  readonly title?: string;
  readonly description?: string;
  readonly mimeType?: string;
};

export type XtworkMcpResourceReadResult =
  | { readonly uri: string; readonly mimeType?: string; readonly kind: "text"; readonly text: string }
  | { readonly uri: string; readonly mimeType?: string; readonly kind: "blob"; readonly byteLength: number };

export type XtworkMcpServerSnapshot = {
  readonly config: XtworkMcpServerPublicConfig;
  readonly connection: XtworkMcpConnectionState;
  readonly oauth: XtworkMcpOAuthState;
  readonly tools: readonly XtworkMcpToolInfo[];
  readonly resources: readonly XtworkMcpResourceInfo[];
  readonly resourceTemplates: readonly XtworkMcpResourceTemplateInfo[];
  readonly supportsResourceSubscription: boolean;
};

export type XtworkMcpCatalogSnapshot = {
  readonly servers: readonly XtworkMcpServerSnapshot[];
  readonly configPath: string;
  readonly activeToolCount: number;
  readonly connectedCount: number;
  readonly updatedAt: string;
};

export type XtworkMcpLocalDetectedServer = {
  readonly source: XtworkMcpLocalImportSource;
  readonly sourcePath: string;
  readonly name: string;
  readonly input: XtworkMcpServerInput;
  readonly alreadyConfigured: boolean;
};

export type XtworkMcpMarketplaceParam = {
  readonly key: string;
  readonly label: string;
  readonly description?: string;
  readonly required: boolean;
  readonly secret?: boolean;
  readonly defaultValue?: string;
  readonly target: "env" | "header" | "arg" | "url";
};

export type XtworkMcpMarketplaceInstallMethod = {
  readonly id: string;
  readonly label: string;
  readonly transport: XtworkMcpTransportKind;
  readonly command?: string;
  readonly args?: readonly string[];
  readonly url?: string;
  readonly remoteTransport?: XtworkMcpRemoteTransport;
  readonly envTemplate?: Readonly<Record<string, string>>;
  readonly headersTemplate?: Readonly<Record<string, string>>;
  readonly prerequisites: readonly string[];
  readonly params: readonly XtworkMcpMarketplaceParam[];
};

export type XtworkMcpMarketplaceItem = {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly author?: string;
  readonly category: string;
  readonly verified: boolean;
  readonly featured: boolean;
  readonly docsUrl?: string;
  readonly repositoryUrl?: string;
  readonly installMethods: readonly XtworkMcpMarketplaceInstallMethod[];
};

export type XtworkMcpMarketplaceSnapshot = {
  readonly servers: readonly XtworkMcpMarketplaceItem[];
  readonly lastUpdated: string;
  readonly stale?: boolean;
  readonly error?: string;
};

export type XtworkMcpPersistedStore = {
  readonly version: 1;
  readonly servers: readonly XtworkMcpServerConfig[];
};

export type XtworkMcpStreamEvent =
  | { readonly type: "snapshot_updated"; readonly timestamp: string; readonly snapshot: XtworkMcpCatalogSnapshot }
  | { readonly type: "server_updated"; readonly timestamp: string; readonly serverId: string; readonly snapshot: XtworkMcpServerSnapshot }
  | { readonly type: "oauth_updated"; readonly timestamp: string; readonly serverId: string; readonly oauth: XtworkMcpOAuthState };

export type XtworkMcpValidateSuccess = {
  readonly ok: true;
  readonly config: XtworkMcpServerConfig;
  readonly envSecrets: Readonly<Record<string, string>>;
  readonly headerSecrets: Readonly<Record<string, string>>;
  readonly urlParamSecrets: Readonly<Record<string, string>>;
  readonly retainedEnvSecretKeys: readonly string[];
  readonly retainedHeaderSecretKeys: readonly string[];
  readonly retainedUrlParamSecretKeys: readonly string[];
};

export type XtworkMcpValidateResult = XtworkMcpValidateSuccess | { readonly ok: false; readonly error: string };

const SERVER_ID_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const MCP_TOOL_NAME_FALLBACK = "unnamed_tool";
const MCP_SERVER_ID_FALLBACK = "server";
const SAFE_ARG_TOKEN_PATTERN = /^[A-Za-z0-9_\-.,:=@%+][A-Za-z0-9_\-.,:=@%+]*$/;
const INTERPOLATION_PATTERN = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\{\{([A-Za-z_][A-Za-z0-9_]*)\}\}/g;

const SENSITIVE_MCP_KEY_TERMS = [
  "authorization",
  "cookie",
  "api_key",
  "apikey",
  "token",
  "secret",
  "password",
  "passwd",
  "credential",
  "private_key",
  "access_key",
] as const;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function coerceStringMap(value: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!isPlainObject(value)) return out;
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry === "string") {
      out[key] = entry;
    } else if (typeof entry === "number" || typeof entry === "boolean") {
      out[key] = String(entry);
    }
  }
  return out;
}

function coerceStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const entry of value) {
    if (typeof entry === "string" && entry.trim().length > 0) {
      out.push(entry.trim());
    }
  }
  return out;
}

function dedupeSorted(values: readonly string[]): string[] {
  return Array.from(new Set(values)).sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
}

function dedupePreservingOrder(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    if (!seen.has(value)) {
      seen.add(value);
      out.push(value);
    }
  }
  return out;
}

export function normalizeMcpServerId(raw: string): string {
  const normalized = raw
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "");
  return normalized;
}

export function isValidMcpServerId(id: string): boolean {
  return SERVER_ID_PATTERN.test(id);
}

export function sanitizeMcpToolName(raw: string): string {
  const sanitized = raw
    .replace(/[^a-zA-Z0-9_-]/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_+|_+$/g, "");
  return sanitized.length > 0 ? sanitized : MCP_TOOL_NAME_FALLBACK;
}

export function buildExternalMcpToolName(serverId: string, toolName: string): string {
  return `${EXTERNAL_MCP_TOOL_PREFIX}${serverId}__${sanitizeMcpToolName(toolName)}`;
}

export function isExternalMcpToolName(name: string): boolean {
  return parseExternalMcpToolName(name) !== null;
}

export function parseExternalMcpToolName(name: string): { readonly serverId: string; readonly toolName: string } | null {
  if (!name.startsWith(EXTERNAL_MCP_TOOL_PREFIX)) return null;
  const remainder = name.slice(EXTERNAL_MCP_TOOL_PREFIX.length);
  const separatorIndex = remainder.indexOf("__");
  if (separatorIndex <= 0) return null;
  const serverId = remainder.slice(0, separatorIndex);
  const toolName = remainder.slice(separatorIndex + 2);
  if (!isValidMcpServerId(serverId) || toolName.length === 0) return null;
  return { serverId, toolName };
}

export function buildUniqueProjectedToolNames(
  serverId: string,
  tools: readonly { readonly name: string }[],
): string[] {
  const bases = tools.map((tool) => buildExternalMcpToolName(serverId, tool.name));
  const baseSet = new Set(bases);
  const groups = new Map<string, number[]>();
  bases.forEach((base, index) => {
    const group = groups.get(base);
    if (group === undefined) {
      groups.set(base, [index]);
    } else {
      group.push(index);
    }
  });
  const assigned = new Set<string>();
  const byIndex: string[] = new Array<string>(tools.length);
  for (const [base, indices] of groups) {
    const ordered = [...indices].sort((left, right) =>
      tools[left]!.name === tools[right]!.name
        ? left - right
        : tools[left]!.name < tools[right]!.name
          ? -1
          : 1,
    );
    for (const [rank, index] of ordered.entries()) {
      if (rank === 0) {
        assigned.add(base);
        byIndex[index] = base;
        continue;
      }
      let suffix = rank + 1;
      let candidate = `${base}_${suffix}`;
      while (assigned.has(candidate) || baseSet.has(candidate)) {
        suffix += 1;
        candidate = `${base}_${suffix}`;
      }
      assigned.add(candidate);
      byIndex[index] = candidate;
    }
  }
  return byIndex;
}

export function isSensitiveMcpKey(key: string): boolean {
  const camelExpanded = key.replace(/([a-z0-9])([A-Z])/g, "$1_$2");
  const normalized = `_${camelExpanded.toLowerCase().replace(/[^a-z0-9]+/g, "_")}_`;
  for (const term of SENSITIVE_MCP_KEY_TERMS) {
    if (normalized.includes(`_${term}_`)) return true;
  }
  return false;
}

export function redactMcpServerConfig(
  config: XtworkMcpServerConfig,
  extraSecretValues?: readonly string[],
): XtworkMcpServerPublicConfig {
  const { transport } = config;
  let redactedTransport: XtworkMcpTransportConfig;
  if (transport.type === "stdio") {
    const secretKeys = dedupeSorted([...transport.secretEnvKeys, ...Object.keys(transport.env).filter(isSensitiveMcpKey)]);
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(transport.env)) {
      if (!secretKeys.includes(key)) {
        env[key] = value;
      }
    }
    const secretValues = [
      ...Object.entries(transport.env)
        .filter(([key]) => secretKeys.includes(key))
        .map(([, value]) => value),
      ...(extraSecretValues ?? []),
    ];
    const base = {
      type: "stdio" as const,
      command: transport.command,
      args: redactArgTokens(transport.args, secretValues),
      env,
      secretEnvKeys: secretKeys,
    };
    redactedTransport = typeof transport.cwd === "string" ? { ...base, cwd: transport.cwd } : base;
  } else {
    const secretKeys = dedupeSorted([
      ...transport.secretHeaderKeys,
      ...Object.keys(transport.headers).filter(isSensitiveMcpKey),
    ]);
    const headers: Record<string, string> = {};
    for (const [key, value] of Object.entries(transport.headers)) {
      if (!secretKeys.includes(key)) {
        headers[key] = value;
      }
    }
    const secretParamKeys = dedupeSorted(transport.secretParamKeys ?? []);
    redactedTransport = {
      type: "remote",
      url: scrubUrlForDisplay(transport.url, secretParamKeys),
      transport: transport.transport,
      headers,
      secretHeaderKeys: secretKeys,
      secretParamKeys,
      requiresOAuth: transport.requiresOAuth,
    };
  }
  return { ...config, transport: redactedTransport };
}

export function parseArgsString(raw: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let inSingle = false;
  let inDouble = false;
  let tokenStarted = false;
  let index = 0;
  while (index < raw.length) {
    const ch = raw.charAt(index);
    if (inSingle) {
      if (ch === "'") {
        inSingle = false;
      } else {
        current += ch;
      }
      index += 1;
      continue;
    }
    if (inDouble) {
      if (ch === '"') {
        inDouble = false;
        index += 1;
        continue;
      }
      if (ch === "\\") {
        let slashCount = 1;
        while (index + slashCount < raw.length && raw.charAt(index + slashCount) === "\\") {
          slashCount += 1;
        }
        const after = raw.charAt(index + slashCount);
        if (after === '"') {
          current += "\\".repeat(Math.floor(slashCount / 2));
          if (slashCount % 2 === 1) {
            current += '"';
            index += slashCount + 1;
          } else {
            index += slashCount;
          }
          continue;
        }
        current += "\\".repeat(slashCount);
        index += slashCount;
        continue;
      }
      current += ch;
      index += 1;
      continue;
    }
    if (ch === "\\" && index + 1 < raw.length) {
      const next = raw.charAt(index + 1);
      if (/\s/.test(next) || next === "'" || next === '"') {
        current += next;
        tokenStarted = true;
        index += 2;
        continue;
      }
    }
    if (ch === "'") {
      inSingle = true;
      tokenStarted = true;
      index += 1;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      tokenStarted = true;
      index += 1;
      continue;
    }
    if (/\s/.test(ch)) {
      if (tokenStarted) {
        tokens.push(current);
        current = "";
        tokenStarted = false;
      }
      index += 1;
      continue;
    }
    current += ch;
    tokenStarted = true;
    index += 1;
  }
  if (tokenStarted) {
    tokens.push(current);
  }
  return tokens;
}

export function formatArgsString(args: readonly string[]): string {
  return args
    .map((arg) => {
      if (arg.length > 0 && SAFE_ARG_TOKEN_PATTERN.test(arg) && !/\s/.test(arg)) {
        return arg;
      }
      return `'${arg.replace(/'/g, `'\\''`)}'`;
    })
    .join(" ");
}

export type XtworkMcpKeyValueEntry = { readonly key: string; readonly value: string };

export type XtworkMcpParseKeyValueResult =
  | { readonly ok: true; readonly entries: readonly XtworkMcpKeyValueEntry[] }
  | { readonly ok: false; readonly error: string; readonly line: number };

export function parseKeyValueLines(raw: string, separator: "=" | ":" = "="): XtworkMcpParseKeyValueResult {
  const entries: XtworkMcpKeyValueEntry[] = [];
  const lines = raw.split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const lineNumber = index + 1;
    const line = lines[index] ?? "";
    const trimmed = line.trim();
    if (trimmed.length === 0 || trimmed.startsWith("#")) continue;
    const sepIndex = line.indexOf(separator);
    if (sepIndex === -1) {
      return {
        ok: false,
        error: `Line ${lineNumber} is missing the "${separator}" separator`,
        line: lineNumber,
      };
    }
    const key = line.slice(0, sepIndex).trim();
    if (key.length === 0) {
      return { ok: false, error: `Line ${lineNumber} has an empty key`, line: lineNumber };
    }
    const value = line.slice(sepIndex + 1).trim();
    entries.push({ key, value });
  }
  return { ok: true, entries };
}

export function formatKeyValueLines(entries: Readonly<Record<string, string>>, separator: "=" | ":" = "="): string {
  return Object.entries(entries)
    .map(([key, value]) => `${key}${separator}${value}`)
    .join("\n");
}

export function clampStartupTimeoutSec(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_MCP_STDIO_STARTUP_TIMEOUT_SEC;
  return Math.min(Math.max(Math.round(value), MIN_MCP_TIMEOUT_SEC), MAX_MCP_STARTUP_TIMEOUT_SEC);
}

export function clampToolTimeoutSec(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_MCP_TOOL_TIMEOUT_SEC;
  return Math.min(Math.max(Math.round(value), MIN_MCP_TIMEOUT_SEC), MAX_MCP_TOOL_TIMEOUT_SEC);
}

function isValidHttpUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

function splitSecretEntries(
  input: Readonly<Record<string, string>>,
  existingPlain: Readonly<Record<string, string>>,
  existingSecretKeys: readonly string[],
  declaredSecretKeys: readonly string[] = [],
): {
  readonly plain: Record<string, string>;
  readonly secrets: Record<string, string>;
  readonly retainedSecretKeys: string[];
} {
  const plain: Record<string, string> = {};
  const secrets: Record<string, string> = {};
  const retainedSecretKeys: string[] = [];
  for (const [key, rawValue] of Object.entries(input)) {
    if (rawValue === KEEP_MCP_SECRET_SENTINEL || rawValue === MCP_REDACTED_PLACEHOLDER) {
      if (existingSecretKeys.includes(key)) {
        retainedSecretKeys.push(key);
      } else if (Object.prototype.hasOwnProperty.call(existingPlain, key)) {
        const existingValue = existingPlain[key];
        if (typeof existingValue === "string") {
          plain[key] = existingValue;
        }
      }
      continue;
    }
    if (isSensitiveMcpKey(key) || declaredSecretKeys.includes(key) || existingSecretKeys.includes(key)) {
      secrets[key] = rawValue;
    } else {
      plain[key] = rawValue;
    }
  }
  return { plain, secrets, retainedSecretKeys };
}

export const MCP_URL_PASSWORD_PARAM_KEY = "url_password";

function hasInterpolation(template: string): boolean {
  return template.includes("${") || template.includes("{{");
}

function scrubUrlForDisplay(rawUrl: string, secretParamKeys: readonly string[]): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return rawUrl;
  }
  let mutated = false;
  if (parsed.password.length > 0 && !hasInterpolation(decodeURIComponentSafe(parsed.password))) {
    parsed.password = MCP_REDACTED_PLACEHOLDER;
    mutated = true;
  }
  const entries: [string, string][] = [];
  let queryMutated = false;
  for (const [key, value] of parsed.searchParams.entries()) {
    if ((isSensitiveMcpKey(key) || secretParamKeys.includes(key)) && value !== MCP_REDACTED_PLACEHOLDER && !hasInterpolation(value)) {
      entries.push([key, MCP_REDACTED_PLACEHOLDER]);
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
  return mutated ? parsed.toString() : rawUrl;
}

function decodeURIComponentSafe(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

const TEMPLATE_PLACEHOLDER_PATTERN = /^(?:\$\{[A-Za-z_][A-Za-z0-9_]*\}|\{\{[A-Za-z_][A-Za-z0-9_]*\}\})$/;

function isTemplatePlaceholderValue(value: string): boolean {
  return (
    TEMPLATE_PLACEHOLDER_PATTERN.test(value) ||
    value === MCP_REDACTED_PLACEHOLDER ||
    value === KEEP_MCP_SECRET_SENTINEL
  );
}

export function extractUrlParamSecrets(
  rawUrl: string,
  existingSecretParamKeys: readonly string[],
  declaredSecretParamKeys: readonly string[] = [],
): {
  readonly url: string;
  readonly secrets: Record<string, string>;
  readonly placeholderKeys: readonly string[];
  readonly retainedKeys: readonly string[];
} {
  const secrets: Record<string, string> = {};
  const placeholderKeys: string[] = [];
  const retainedKeys: string[] = [];
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { url: rawUrl, secrets, placeholderKeys, retainedKeys };
  }
  let mutated = false;
  const noteKey = (key: string) => {
    if (!placeholderKeys.includes(key)) placeholderKeys.push(key);
  };
  const classified = (value: string): "extract" | "retain" => {
    if (isTemplatePlaceholderValue(value)) {
      return "retain";
    }
    return "extract";
  };

  const rawPassword = decodeURIComponentSafe(parsed.password);
  if (rawPassword.length > 0) {
    const key = MCP_URL_PASSWORD_PARAM_KEY;
    noteKey(key);
    if (isTemplatePlaceholderValue(rawPassword)) {
      if (existingSecretParamKeys.includes(key) || declaredSecretParamKeys.includes(key)) {
        retainedKeys.push(key);
      }
    } else {
      const verdict = classified(rawPassword);
      if (verdict === "extract") {
        secrets[key] = rawPassword;
      } else if (existingSecretParamKeys.includes(key) || declaredSecretParamKeys.includes(key)) {
        retainedKeys.push(key);
      }
      parsed.password = `\${${key}}`;
      mutated = true;
    }
  }

  const entries: [string, string][] = [];
  let queryMutated = false;
  for (const [key, value] of parsed.searchParams.entries()) {
    if (isSensitiveMcpKey(key) || declaredSecretParamKeys.includes(key)) {
      noteKey(key);
      if (isTemplatePlaceholderValue(value)) {
        if (
          (existingSecretParamKeys.includes(key) || declaredSecretParamKeys.includes(key)) &&
          !retainedKeys.includes(key)
        ) {
          retainedKeys.push(key);
        }
        entries.push([key, value]);
        continue;
      }
      const verdict = classified(value);
      if (verdict === "extract") {
        secrets[key] = value;
      } else if (existingSecretParamKeys.includes(key) || declaredSecretParamKeys.includes(key)) {
        if (!retainedKeys.includes(key)) retainedKeys.push(key);
      }
      entries.push([key, `\${${key}}`]);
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

  return { url: mutated ? parsed.toString() : rawUrl, secrets, placeholderKeys, retainedKeys };
}

function splitInlineFlag(token: string): { readonly flag: string; readonly value: string } | undefined {
  const eqIndex = token.indexOf("=");
  if (eqIndex <= 0) return undefined;
  const rawFlag = token.slice(0, eqIndex);
  if (!rawFlag.startsWith("-")) return undefined;
  const flag = rawFlag.replace(/^-+/u, "");
  if (flag.length === 0) return undefined;
  const value = token.slice(eqIndex + 1);
  return { flag, value };
}

function normalizeArgSecretKeyBase(flag: string): string {
  const normalized = flag.replace(/[^A-Za-z0-9]+/gu, "_").replace(/^_+|_+$/gu, "").toUpperCase();
  return normalized.length > 0 ? normalized : "VALUE";
}

export type XtworkMcpExtractedArgSecrets = {
  readonly args: string[];
  readonly secrets: Record<string, string>;
  readonly secretKeys: string[];
};

function isSafeTemplatedSecretValue(value: string): boolean {
  if (isTemplatePlaceholderValue(value)) return true;
  const trimmed = value.trim();
  const hasPlaceholder = new RegExp(INTERPOLATION_PATTERN.source, "g").test(trimmed);
  if (!hasPlaceholder) return false;
  const withoutScheme = trimmed.replace(/^(?:Bearer|Basic|Token)\s+/iu, "");
  const stripped = withoutScheme
    .replace(new RegExp(INTERPOLATION_PATTERN.source, "g"), "")
    .replace(/[\s:/._-]+/gu, "");
  return stripped.length === 0;
}

export function extractArgSecrets(
  args: readonly string[],
  existingEnvSecrets?: Readonly<Record<string, string>>,
): XtworkMcpExtractedArgSecrets {
  const out: string[] = [];
  const secrets: Record<string, string> = {};
  const secretKeys: string[] = [];
  const usedKeys = new Set<string>(Object.keys(existingEnvSecrets ?? {}));
  const envSecretEntries = Object.entries(existingEnvSecrets ?? {})
    .filter(([, value]) => value.length >= 3 && !isTemplatePlaceholderValue(value))
    .sort((left, right) => right[1].length - left[1].length);
  const replaceExistingEnvSecrets = (value: string): string | undefined => {
    for (const [key, secretValue] of envSecretEntries) {
      if (secretValue === value) return `\${${key}}`;
    }
    let replaced = value;
    let changed = false;
    for (const [key, secretValue] of envSecretEntries) {
      const placeholder = `\${${key}}`;
      if (secretValue.length >= 6 && replaced.includes(secretValue)) {
        replaced = replaced.split(secretValue).join(placeholder);
        changed = true;
        continue;
      }
      const schemePrefixPattern = new RegExp(`(^|[\\s:=])((?:Bearer|Basic|Token)\\s+)(${secretValue.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")})(?=$|[\\s,;])`, "giu");
      const nextValue = replaced.replace(schemePrefixPattern, `$1$2${placeholder}`);
      if (nextValue !== replaced) {
        replaced = nextValue;
        changed = true;
      }
    }
    return changed ? replaced : undefined;
  };
  const claimKey = (flag: string): string => {
    const base = `XTWORK_ARG_SECRET_${normalizeArgSecretKeyBase(flag)}`;
    let candidate = base;
    let suffix = 2;
    while (usedKeys.has(candidate)) {
      candidate = `${base}_${suffix}`;
      suffix += 1;
    }
    usedKeys.add(candidate);
    secretKeys.push(candidate);
    return candidate;
  };
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index] ?? "";
    const inline = splitInlineFlag(token);
    if (inline !== undefined && inline.value.length > 0) {
      if (isSafeTemplatedSecretValue(inline.value)) {
        out.push(token);
        continue;
      }
      const replacedEnv = replaceExistingEnvSecrets(inline.value);
      if (replacedEnv !== undefined && (!isSensitiveMcpKey(inline.flag) || isSafeTemplatedSecretValue(replacedEnv))) {
        out.push(`${token.slice(0, token.indexOf("=") + 1)}${replacedEnv}`);
        continue;
      }
      if (isSensitiveMcpKey(inline.flag)) {
        const key = claimKey(inline.flag);
        secrets[key] = inline.value;
        out.push(`${token.slice(0, token.indexOf("=") + 1)}\${${key}}`);
        continue;
      }
      out.push(token);
      continue;
    }
    if (token.startsWith("-")) {
      const flag = token.replace(/^-+/u, "");
      if (flag.length > 0 && !flag.includes("=") && isSensitiveMcpKey(flag)) {
        const next = args[index + 1];
        if (
          typeof next === "string" &&
          next.length > 0 &&
          next !== "--" &&
          !isSafeTemplatedSecretValue(next)
        ) {
          const replacedEnv = replaceExistingEnvSecrets(next);
          if (replacedEnv !== undefined && isSafeTemplatedSecretValue(replacedEnv)) {
            out.push(token, replacedEnv);
          } else {
            const key = claimKey(flag);
            secrets[key] = next;
            out.push(token, `\${${key}}`);
          }
          index += 1;
          continue;
        }
      }
    }
    if (!isTemplatePlaceholderValue(token)) {
      const replacedEnv = replaceExistingEnvSecrets(token);
      if (replacedEnv !== undefined) {
        out.push(replacedEnv);
        continue;
      }
    }
    out.push(token);
  }
  return { args: out, secrets, secretKeys };
}

function redactArgTokens(args: readonly string[], secretValues: readonly string[]): string[] {
  const knownSecrets = Array.from(new Set(secretValues.filter((value) => value.length >= 3))).sort(
    (left, right) => right.length - left.length,
  );
  const redactKnownSecrets = (value: string): string | undefined => {
    for (const secretValue of knownSecrets) {
      if (secretValue === value) return MCP_REDACTED_PLACEHOLDER;
    }
    let replaced = value;
    let changed = false;
    for (const secretValue of knownSecrets) {
      if (secretValue.length >= 6 && replaced.includes(secretValue)) {
        replaced = replaced.split(secretValue).join(MCP_REDACTED_PLACEHOLDER);
        changed = true;
        continue;
      }
      const schemePrefixPattern = new RegExp(`(^|[\\s:=])((?:Bearer|Basic|Token)\\s+)(${secretValue.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")})(?=$|[\\s,;])`, "giu");
      const nextValue = replaced.replace(schemePrefixPattern, `$1$2${MCP_REDACTED_PLACEHOLDER}`);
      if (nextValue !== replaced) {
        replaced = nextValue;
        changed = true;
      }
    }
    return changed ? replaced : undefined;
  };
  const out: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index] ?? "";
    const inline = splitInlineFlag(token);
    if (inline !== undefined && inline.value.length > 0) {
      if (!isTemplatePlaceholderValue(inline.value)) {
        if (isSensitiveMcpKey(inline.flag) && !isSafeTemplatedSecretValue(inline.value)) {
          out.push(`${token.slice(0, token.indexOf("=") + 1)}${MCP_REDACTED_PLACEHOLDER}`);
          continue;
        }
        const redactedInline = redactKnownSecrets(inline.value);
        if (redactedInline !== undefined) {
          out.push(`${token.slice(0, token.indexOf("=") + 1)}${redactedInline}`);
          continue;
        }
      }
      out.push(token);
      continue;
    }
    if (token.startsWith("-")) {
      const flag = token.replace(/^-+/u, "");
      const next = args[index + 1];
      if (
        flag.length > 0 &&
        !flag.includes("=") &&
        isSensitiveMcpKey(flag) &&
        typeof next === "string" &&
        next.length > 0 &&
        next !== "--" &&
        !isTemplatePlaceholderValue(next)
      ) {
        if (!isSafeTemplatedSecretValue(next)) {
          out.push(token, MCP_REDACTED_PLACEHOLDER);
          index += 1;
          continue;
        }
        const redactedNext = redactKnownSecrets(next);
        if (redactedNext !== undefined) {
          out.push(token, redactedNext);
          index += 1;
          continue;
        }
        out.push(token, next);
        index += 1;
        continue;
      }
    }
    if (!isTemplatePlaceholderValue(token)) {
      const redactedToken = redactKnownSecrets(token);
      if (redactedToken !== undefined) {
        out.push(redactedToken);
        continue;
      }
    }
    out.push(token);
  }
  return out;
}

export function validateAndNormalizeServerInput(
  raw: unknown,
  options?: { readonly existing?: XtworkMcpServerConfig; readonly nowIso?: string },
): XtworkMcpValidateResult {
  if (!isPlainObject(raw)) {
    return { ok: false, error: "Server input must be an object" };
  }
  const existing = options?.existing;
  const nowIso = options?.nowIso ?? new Date().toISOString();

  const nameRaw = typeof raw.name === "string" ? raw.name.trim() : "";
  const name = nameRaw.length > 0 ? nameRaw : existing?.name ?? "";
  if (name.length === 0) {
    return { ok: false, error: "Server name is required" };
  }

  let id: string;
  if (typeof raw.id === "string" && raw.id.trim().length > 0) {
    const candidate = raw.id.trim();
    if (!isValidMcpServerId(candidate)) {
      return { ok: false, error: `Invalid server id "${candidate}"` };
    }
    id = candidate;
  } else if (existing) {
    id = existing.id;
  } else {
    const derived = normalizeMcpServerId(name);
    if (derived.length === 0 || !isValidMcpServerId(derived)) {
      return { ok: false, error: `Cannot derive a valid server id from name "${name}"` };
    }
    id = derived;
  }

  const description =
    raw.description === ""
      ? undefined
      : typeof raw.description === "string" && raw.description.trim().length > 0
        ? raw.description.trim()
        : existing?.description;
  const registryId =
    typeof raw.registryId === "string" && raw.registryId.trim().length > 0
      ? raw.registryId.trim()
      : existing?.registryId;
  const enabled = typeof raw.enabled === "boolean" ? raw.enabled : existing?.enabled ?? true;

  const rawTransport = raw.transport;
  let transport: XtworkMcpTransportConfig;
  const envSecrets: Record<string, string> = {};
  const headerSecrets: Record<string, string> = {};
  const urlParamSecrets: Record<string, string> = {};
  let retainedEnvSecretKeys: string[] = [];
  let retainedHeaderSecretKeys: string[] = [];
  let retainedUrlParamSecretKeys: string[] = [];

  if (rawTransport === undefined || rawTransport === null) {
    if (!existing) {
      return { ok: false, error: "Transport configuration is required" };
    }
    transport = existing.transport;
    retainedEnvSecretKeys = existing.transport.type === "stdio" ? [...existing.transport.secretEnvKeys] : [];
    retainedHeaderSecretKeys = existing.transport.type === "remote" ? [...existing.transport.secretHeaderKeys] : [];
    retainedUrlParamSecretKeys =
      existing.transport.type === "remote" ? [...(existing.transport.secretParamKeys ?? [])] : [];
  } else if (!isPlainObject(rawTransport)) {
    return { ok: false, error: "Transport configuration must be an object" };
  } else if (rawTransport.type === "stdio") {
    const command = asNonEmptyString(rawTransport.command);
    if (!command) {
      return { ok: false, error: "Stdio transport requires a non-empty command" };
    }
    let args: string[] = [];
    if (typeof rawTransport.args === "string") {
      args = parseArgsString(rawTransport.args);
    } else if (Array.isArray(rawTransport.args)) {
      const invalid = rawTransport.args.some((entry) => typeof entry !== "string");
      if (invalid) {
        return { ok: false, error: "Stdio args must be strings" };
      }
      args = rawTransport.args as string[];
    }
    const cwd = asNonEmptyString(rawTransport.cwd);
    const existingStdio = existing && existing.transport.type === "stdio" ? existing.transport : undefined;
    const envInput = isPlainObject(rawTransport.env) ? coerceStringMap(rawTransport.env) : {};
    const declaredSecretKeys = Array.isArray(rawTransport.secretEnvKeys)
      ? coerceStringArray(rawTransport.secretEnvKeys)
      : [];
    const split = splitSecretEntries(
      envInput,
      existingStdio?.env ?? {},
      existingStdio?.secretEnvKeys ?? [],
      declaredSecretKeys,
    );
    Object.assign(envSecrets, split.secrets);
    retainedEnvSecretKeys = split.retainedSecretKeys;
    const argExtraction = extractArgSecrets(args, split.secrets);
    args = argExtraction.args;
    Object.assign(envSecrets, argExtraction.secrets);
    const secretEnvKeys = dedupeSorted([
      ...Object.keys(split.secrets),
      ...split.retainedSecretKeys,
      ...declaredSecretKeys,
      ...argExtraction.secretKeys,
    ]);
    const stdioBase: XtworkMcpStdioConfig = {
      type: "stdio",
      command,
      args,
      env: split.plain,
      secretEnvKeys,
    };
    transport = cwd ? { ...stdioBase, cwd } : stdioBase;
  } else if (rawTransport.type === "remote") {
    const url = asNonEmptyString(rawTransport.url);
    if (!url) {
      return { ok: false, error: "Remote transport requires a non-empty url" };
    }
    if (!isValidHttpUrl(url)) {
      return { ok: false, error: `Remote transport url "${url}" must be a valid http or https URL` };
    }
    const transportKind = rawTransport.transport;
    if (transportKind !== undefined && transportKind !== "streamable-http" && transportKind !== "sse") {
      return { ok: false, error: `Invalid remote transport "${String(transportKind)}"` };
    }
    const existingRemote = existing && existing.transport.type === "remote" ? existing.transport : undefined;
    const headersInput = isPlainObject(rawTransport.headers) ? coerceStringMap(rawTransport.headers) : {};
    const declaredSecretKeys = Array.isArray(rawTransport.secretHeaderKeys)
      ? coerceStringArray(rawTransport.secretHeaderKeys)
      : [];
    const split = splitSecretEntries(
      headersInput,
      existingRemote?.headers ?? {},
      existingRemote?.secretHeaderKeys ?? [],
      declaredSecretKeys,
    );
    Object.assign(headerSecrets, split.secrets);
    retainedHeaderSecretKeys = split.retainedSecretKeys;
    const secretHeaderKeys = dedupeSorted([
      ...Object.keys(split.secrets),
      ...split.retainedSecretKeys,
      ...declaredSecretKeys,
    ]);

    const declaredParamKeys = Array.isArray(rawTransport.secretParamKeys)
      ? coerceStringArray(rawTransport.secretParamKeys)
      : [];
    const previousUrlParamKeys = existingRemote?.secretParamKeys ?? [];
    const extraction = extractUrlParamSecrets(url, previousUrlParamKeys, declaredParamKeys);
    Object.assign(urlParamSecrets, extraction.secrets);
    retainedUrlParamSecretKeys = dedupeSorted(extraction.retainedKeys);

    const explicitParams = isPlainObject(rawTransport.secretParams)
      ? coerceStringMap(rawTransport.secretParams)
      : {};
    const paramSplit = splitSecretEntries(
      explicitParams,
      {},
      previousUrlParamKeys,
      declaredParamKeys,
    );
    Object.assign(urlParamSecrets, paramSplit.secrets);
    retainedUrlParamSecretKeys = dedupeSorted([...retainedUrlParamSecretKeys, ...paramSplit.retainedSecretKeys]);

    const interpolatedUrlKeys = dedupeSorted([
      ...collectInterpolatedKeys(extraction.url),
      ...collectInterpolatedKeys(decodeURIComponentSafe(extraction.url)),
    ]);
    const secretParamKeys = dedupeSorted([...interpolatedUrlKeys, ...declaredParamKeys]);
    transport = {
      type: "remote",
      url: extraction.url,
      transport: transportKind ?? existingRemote?.transport ?? "streamable-http",
      headers: split.plain,
      secretHeaderKeys,
      secretParamKeys,
      requiresOAuth:
        typeof rawTransport.requiresOAuth === "boolean"
          ? rawTransport.requiresOAuth
          : existingRemote?.requiresOAuth ?? false,
    };
  } else {
    return { ok: false, error: `Unknown transport type "${String(rawTransport.type)}"` };
  }

  const defaultStartupTimeout =
    transport.type === "stdio" ? DEFAULT_MCP_STDIO_STARTUP_TIMEOUT_SEC : DEFAULT_MCP_REMOTE_STARTUP_TIMEOUT_SEC;
  const startupTimeoutRaw =
    typeof raw.startupTimeoutSec === "number"
      ? raw.startupTimeoutSec
      : typeof raw.startup_timeout_sec === "number"
        ? raw.startup_timeout_sec
        : undefined;
  const startupTimeoutSec =
    startupTimeoutRaw !== undefined && Number.isFinite(startupTimeoutRaw) && startupTimeoutRaw > 0
      ? clampStartupTimeoutSec(startupTimeoutRaw)
      : existing?.startupTimeoutSec ?? defaultStartupTimeout;

  const toolTimeoutRaw = typeof raw.toolTimeoutSec === "number" ? raw.toolTimeoutSec : undefined;
  const toolTimeoutSec =
    toolTimeoutRaw !== undefined && Number.isFinite(toolTimeoutRaw) && toolTimeoutRaw > 0
      ? clampToolTimeoutSec(toolTimeoutRaw)
      : existing?.toolTimeoutSec ?? DEFAULT_MCP_TOOL_TIMEOUT_SEC;

  let disabledTools: string[];
  if (Array.isArray(raw.disabledTools)) {
    disabledTools = dedupePreservingOrder(coerceStringArray(raw.disabledTools));
  } else {
    disabledTools = existing ? [...existing.disabledTools] : [];
  }

  const config: XtworkMcpServerConfig = {
    id,
    name,
    enabled,
    transport,
    startupTimeoutSec,
    toolTimeoutSec,
    disabledTools,
    installedAt: existing?.installedAt ?? nowIso,
    updatedAt: nowIso,
    ...(description !== undefined ? { description } : {}),
    ...(registryId !== undefined ? { registryId } : {}),
  };

  return {
    ok: true,
    config,
    envSecrets,
    headerSecrets,
    urlParamSecrets,
    retainedEnvSecretKeys,
    retainedHeaderSecretKeys,
    retainedUrlParamSecretKeys,
  };
}

function firstString(...values: unknown[]): string | undefined {
  for (const value of values) {
    const result = asNonEmptyString(value);
    if (result !== undefined) return result;
  }
  return undefined;
}

function normalizeImportedTransportType(value: unknown): XtworkMcpRemoteTransport | undefined {
  if (value === "sse") return "sse";
  if (value === "http" || value === "streamable-http" || value === "streamableHttp") return "streamable-http";
  return undefined;
}

export type XtworkMcpParsedServerEntry = {
  readonly name: string;
  readonly input: XtworkMcpServerInput;
};

export type XtworkMcpParseServersResult =
  | { readonly ok: true; readonly servers: readonly XtworkMcpParsedServerEntry[] }
  | { readonly ok: false; readonly error: string };

function buildImportInput(
  name: string,
  entry: Record<string, unknown>,
): XtworkMcpParseServersResult | XtworkMcpParsedServerEntry {
  const command = asNonEmptyString(entry.command);
  const url = firstString(entry.url, entry.serverUrl, entry.httpUrl);
  if (!command && !url) {
    return { ok: false, error: `Server "${name}" has neither a command nor a url` };
  }
  const explicitType = typeof entry.type === "string" ? entry.type : undefined;
  let transportInput: XtworkMcpStdioTransportInput | XtworkMcpRemoteTransportInput;
  if (command && explicitType !== "sse" && explicitType !== "http" && explicitType !== "streamable-http" && explicitType !== "streamableHttp") {
    const argsValue = Array.isArray(entry.args)
      ? entry.args.filter((arg): arg is string => typeof arg === "string")
      : typeof entry.args === "string"
        ? entry.args
        : [];
    const env = coerceStringMap(entry.env);
    const cwd = asNonEmptyString(entry.cwd);
    transportInput = {
      type: "stdio",
      command,
      args: argsValue,
      env,
      ...(cwd !== undefined ? { cwd } : {}),
    };
  } else if (url) {
    if (!isValidHttpUrl(url)) {
      return { ok: false, error: `Server "${name}" url "${url}" is not a valid http or https URL` };
    }
    const headers = coerceStringMap(entry.headers);
    const remoteTransport =
      normalizeImportedTransportType(entry.transport) ??
      normalizeImportedTransportType(explicitType) ??
      "streamable-http";
    transportInput = {
      type: "remote",
      url,
      transport: remoteTransport,
      headers,
      requiresOAuth: entry.requiresOAuth === true,
    };
  } else {
    return { ok: false, error: `Server "${name}" declares transport "${explicitType ?? ""}" but has no url` };
  }

  const input: XtworkMcpServerInput = {
    name,
    transport: transportInput,
  };
  const withOptional = input as {
    -readonly [K in keyof XtworkMcpServerInput]?: XtworkMcpServerInput[K];
  };
  if (typeof entry.enabled === "boolean") {
    withOptional.enabled = entry.enabled;
  } else if (entry.disabled === true) {
    withOptional.enabled = false;
  }
  const description = asNonEmptyString(entry.description);
  if (description !== undefined) {
    withOptional.description = description;
  }
  const startupTimeout =
    typeof entry.startupTimeoutSec === "number"
      ? entry.startupTimeoutSec
      : typeof entry.startup_timeout_sec === "number"
        ? entry.startup_timeout_sec
        : undefined;
  if (startupTimeout !== undefined) {
    withOptional.startupTimeoutSec = startupTimeout;
  }
  const toolTimeout =
    typeof entry.toolTimeoutSec === "number"
      ? entry.toolTimeoutSec
      : typeof entry.timeout === "number"
        ? entry.timeout
        : undefined;
  if (toolTimeout !== undefined) {
    withOptional.toolTimeoutSec = toolTimeout;
  }
  if (Array.isArray(entry.disabledTools)) {
    withOptional.disabledTools = coerceStringArray(entry.disabledTools);
  }
  return { name, input };
}

export function parseMcpServersJson(rawText: string): XtworkMcpParseServersResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, error: `Invalid JSON: ${message}` };
  }
  if (!isPlainObject(parsed)) {
    return { ok: false, error: "MCP servers JSON must be an object" };
  }

  const entries: Array<{ readonly name: string; readonly entry: Record<string, unknown> }> = [];
  const namedMap = isPlainObject(parsed.mcpServers)
    ? parsed.mcpServers
    : isPlainObject(parsed.servers)
      ? parsed.servers
      : undefined;
  if (namedMap) {
    for (const [name, entry] of Object.entries(namedMap)) {
      if (!isPlainObject(entry)) {
        return { ok: false, error: `Server "${name}" must be an object` };
      }
      const innerName = asNonEmptyString(entry.name) ?? name;
      entries.push({ name: innerName, entry });
    }
  } else if (typeof parsed.command === "string" || typeof parsed.url === "string" || typeof parsed.serverUrl === "string" || typeof parsed.httpUrl === "string") {
    const name = asNonEmptyString(parsed.name) ?? MCP_SERVER_ID_FALLBACK;
    entries.push({ name, entry: parsed });
  } else {
    const keys = Object.keys(parsed);
    if (keys.length === 0) {
      return { ok: false, error: "No MCP servers found in JSON" };
    }
    for (const [name, entry] of Object.entries(parsed)) {
      if (!isPlainObject(entry)) {
        return { ok: false, error: `Server "${name}" must be an object` };
      }
      const innerName = asNonEmptyString(entry.name) ?? name;
      entries.push({ name: innerName, entry });
    }
  }

  if (entries.length === 0) {
    return { ok: false, error: "No MCP servers found in JSON" };
  }

  const out: XtworkMcpParsedServerEntry[] = [];
  for (const { name, entry } of entries) {
    const result = buildImportInput(name, entry);
    if ("ok" in result) {
      return result;
    }
    out.push(result);
  }
  return { ok: true, servers: out };
}

export function exportMcpServersJson(servers: readonly XtworkMcpServerConfig[]): string {
  const usedKeys = new Set<string>();
  const mcpServers: Record<string, unknown> = {};
  for (const server of servers) {
    let key = server.name;
    if (usedKeys.has(key)) {
      key = server.id;
    }
    let counter = 2;
    while (usedKeys.has(key)) {
      key = `${server.id}-${counter}`;
      counter += 1;
    }
    usedKeys.add(key);
    const redacted = redactMcpServerConfig(server);
    const { transport } = redacted;
    const defaultStartupTimeout =
      transport.type === "stdio" ? DEFAULT_MCP_STDIO_STARTUP_TIMEOUT_SEC : DEFAULT_MCP_REMOTE_STARTUP_TIMEOUT_SEC;
    const extras: Record<string, unknown> = {};
    if (!server.enabled) {
      extras.disabled = true;
    }
    if (server.startupTimeoutSec !== defaultStartupTimeout) {
      extras.startupTimeoutSec = server.startupTimeoutSec;
    }
    if (server.toolTimeoutSec !== DEFAULT_MCP_TOOL_TIMEOUT_SEC) {
      extras.toolTimeoutSec = server.toolTimeoutSec;
    }
    if (typeof server.description === "string") {
      extras.description = server.description;
    }
    if (server.disabledTools.length > 0) {
      extras.disabledTools = [...server.disabledTools];
    }
    if (transport.type === "stdio") {
      const env: Record<string, string> = { ...transport.env };
      for (const secretKey of transport.secretEnvKeys) {
        env[secretKey] = MCP_REDACTED_PLACEHOLDER;
      }
      const entry: Record<string, unknown> = {
        command: transport.command,
        args: [...transport.args],
      };
      if (typeof transport.cwd === "string") {
        entry.cwd = transport.cwd;
      }
      if (Object.keys(env).length > 0) {
        entry.env = env;
      }
      Object.assign(entry, extras);
      mcpServers[key] = entry;
    } else {
      const headers: Record<string, string> = { ...transport.headers };
      for (const secretKey of transport.secretHeaderKeys) {
        headers[secretKey] = MCP_REDACTED_PLACEHOLDER;
      }
      const entry: Record<string, unknown> = {
        type: transport.transport,
        url: transport.url,
      };
      if (Object.keys(headers).length > 0) {
        entry.headers = headers;
      }
      if (transport.requiresOAuth) {
        entry.requiresOAuth = true;
      }
      Object.assign(entry, extras);
      mcpServers[key] = entry;
    }
  }
  return JSON.stringify({ mcpServers }, null, 2);
}

export function normalizePersistedMcpStore(raw: unknown): XtworkMcpPersistedStore & {
  readonly serverSecrets: Readonly<Record<string, Readonly<Record<string, string>>>>;
  readonly serverEnvSecrets: Readonly<Record<string, Readonly<Record<string, string>>>>;
  readonly serverHeaderSecrets: Readonly<Record<string, Readonly<Record<string, string>>>>;
} {
  const empty = {
    version: 1 as const,
    servers: [],
    serverSecrets: {},
    serverEnvSecrets: {},
    serverHeaderSecrets: {},
  };
  if (!isPlainObject(raw) || !Array.isArray(raw.servers)) {
    return empty;
  }
  const servers: XtworkMcpServerConfig[] = [];
  const serverSecrets: Record<string, Record<string, string>> = {};
  const serverEnvSecrets: Record<string, Record<string, string>> = {};
  const serverHeaderSecrets: Record<string, Record<string, string>> = {};
  const usedIds = new Set<string>();
  for (const entry of raw.servers) {
    if (!isPlainObject(entry)) continue;
    const candidate = { ...entry };
    if (!isPlainObject(candidate.transport)) continue;
    const result = validateAndNormalizeServerInput(candidate, { nowIso: new Date(0).toISOString() });
    if (!result.ok) continue;
    if (usedIds.has(result.config.id)) continue;
    usedIds.add(result.config.id);
    const installedAt = asNonEmptyString(candidate.installedAt) ?? result.config.installedAt;
    const updatedAt = asNonEmptyString(candidate.updatedAt) ?? result.config.updatedAt;
    servers.push({ ...result.config, installedAt, updatedAt });
    if (Object.keys(result.urlParamSecrets).length > 0) {
      serverSecrets[result.config.id] = { ...result.urlParamSecrets };
    }
    if (Object.keys(result.envSecrets).length > 0) {
      serverEnvSecrets[result.config.id] = { ...result.envSecrets };
    }
    if (Object.keys(result.headerSecrets).length > 0) {
      serverHeaderSecrets[result.config.id] = { ...result.headerSecrets };
    }
  }
  return {
    version: MCP_PERSISTED_STORE_VERSION,
    servers,
    serverSecrets,
    serverEnvSecrets,
    serverHeaderSecrets,
  };
}

function interpolateTemplate(template: string, values: Readonly<Record<string, string>>): string {
  return template.replace(INTERPOLATION_PATTERN, (match, dollarKey: string | undefined, braceKey: string | undefined) => {
    const key = dollarKey ?? braceKey ?? "";
    const replacement = values[key];
    return typeof replacement === "string" ? replacement : match;
  });
}

function collectInterpolatedKeys(template: string): string[] {
  const keys: string[] = [];
  const pattern = new RegExp(INTERPOLATION_PATTERN.source, "g");
  let match = pattern.exec(template);
  while (match !== null) {
    const key = match[1] ?? match[2];
    if (typeof key === "string") keys.push(key);
    match = pattern.exec(template);
  }
  return keys;
}

function parseInstallationConfig(configText: unknown): Record<string, unknown> | undefined {
  if (isPlainObject(configText)) return configText;
  if (typeof configText !== "string") return undefined;
  try {
    const parsed: unknown = JSON.parse(configText);
    return isPlainObject(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function inferParamTarget(
  key: string,
  probes: {
    readonly envTemplates: readonly string[];
    readonly headerTemplates: readonly string[];
    readonly argTemplates: readonly string[];
    readonly urlTemplate?: string;
  },
  fallback: "env" | "header",
): "env" | "header" | "arg" | "url" {
  for (const template of probes.envTemplates) {
    if (collectInterpolatedKeys(template).includes(key)) return "env";
  }
  for (const template of probes.headerTemplates) {
    if (collectInterpolatedKeys(template).includes(key)) return "header";
  }
  for (const template of probes.argTemplates) {
    if (collectInterpolatedKeys(template).includes(key)) return "arg";
  }
  if (probes.urlTemplate !== undefined && collectInterpolatedKeys(probes.urlTemplate).includes(key)) return "url";
  return fallback;
}

function normalizeMarketplaceMethod(
  installation: Record<string, unknown>,
  index: number,
): XtworkMcpMarketplaceInstallMethod | undefined {
  const config = parseInstallationConfig(installation.config);
  const label =
    firstString(installation.label, installation.name, installation.id) ?? `method-${index + 1}`;
  const id = firstString(installation.id, installation.name) ?? `method-${index + 1}`;
  const prerequisites = coerceStringArray(installation.prerequisites);

  const command = config ? asNonEmptyString(config.command) : asNonEmptyString(installation.command);
  const url = config ? firstString(config.url, config.serverUrl, config.httpUrl) : firstString(installation.url);
  const argsSource = config ? config.args : installation.args;
  const args = Array.isArray(argsSource) ? coerceStringArray(argsSource) : [];
  const envTemplate = coerceStringMap(config ? config.env : installation.env);
  const headersTemplate = coerceStringMap(config ? config.headers : installation.headers);
  const transportsRaw = Array.isArray(installation.transports) ? coerceStringArray(installation.transports) : [];
  const explicitType = config ? config.type : installation.type;

  let transportKind: XtworkMcpTransportKind;
  let remoteTransport: XtworkMcpRemoteTransport | undefined;
  if (url) {
    transportKind = "remote";
    remoteTransport =
      normalizeImportedTransportType(explicitType) ??
      normalizeImportedTransportType(transportsRaw[0]) ??
      (url.endsWith("/sse") ? "sse" : "streamable-http");
  } else if (command) {
    transportKind = "stdio";
  } else {
    return undefined;
  }

  const parametersRaw = Array.isArray(installation.parameters)
    ? installation.parameters
    : Array.isArray(installation.params)
      ? installation.params
      : [];
  const fallbackTarget = transportKind === "stdio" ? "env" : "header";
  const params: XtworkMcpMarketplaceParam[] = [];
  for (const paramRaw of parametersRaw) {
    if (!isPlainObject(paramRaw)) continue;
    const key = asNonEmptyString(paramRaw.key);
    if (!key) continue;
    const paramLabel = firstString(paramRaw.label, paramRaw.name) ?? key;
    const description = firstString(paramRaw.description, paramRaw.placeholder);
    const defaultValue = firstString(paramRaw.defaultValue, paramRaw.default);
    const explicitTarget = paramRaw.target;
    const target =
      explicitTarget === "env" || explicitTarget === "header" || explicitTarget === "arg" || explicitTarget === "url"
        ? explicitTarget
        : inferParamTarget(
            key,
            {
              envTemplates: Object.values(envTemplate),
              headerTemplates: Object.values(headersTemplate),
              argTemplates: args,
              ...(url !== undefined ? { urlTemplate: url } : {}),
            },
            fallbackTarget,
          );
    params.push({
      key,
      label: paramLabel,
      required: paramRaw.required !== false,
      target,
      ...(description !== undefined ? { description } : {}),
      ...(isSensitiveMcpKey(key) || paramRaw.secret === true ? { secret: true } : {}),
      ...(defaultValue !== undefined ? { defaultValue } : {}),
    });
  }

  const method: XtworkMcpMarketplaceInstallMethod = {
    id,
    label,
    transport: transportKind,
    prerequisites,
    params,
    ...(command !== undefined ? { command } : {}),
    ...(args.length > 0 ? { args } : {}),
    ...(url !== undefined ? { url } : {}),
    ...(remoteTransport !== undefined ? { remoteTransport } : {}),
    ...(Object.keys(envTemplate).length > 0 ? { envTemplate } : {}),
    ...(Object.keys(headersTemplate).length > 0 ? { headersTemplate } : {}),
  };
  return method;
}

export function normalizeMarketplaceRegistry(raw: unknown): XtworkMcpMarketplaceSnapshot {
  if (!isPlainObject(raw)) {
    return { servers: [], lastUpdated: "", error: "Registry payload is not an object" };
  }
  const serversRaw = Array.isArray(raw.servers) ? raw.servers : [];
  const lastUpdated =
    typeof raw.generatedAt === "number" && Number.isFinite(raw.generatedAt)
      ? new Date(raw.generatedAt * 1000).toISOString()
      : asNonEmptyString(raw.lastUpdated) ?? "";

  const items: XtworkMcpMarketplaceItem[] = [];
  for (const serverRaw of serversRaw) {
    if (!isPlainObject(serverRaw)) continue;
    const id = asNonEmptyString(serverRaw.id);
    const name = asNonEmptyString(serverRaw.name);
    if (!id || !name) continue;
    const description = typeof serverRaw.description === "string" ? serverRaw.description : "";
    const author = asNonEmptyString(serverRaw.author);
    const category = asNonEmptyString(serverRaw.category) ?? "general";
    const serverUrl = asNonEmptyString(serverRaw.url);
    const homepage = firstString(serverRaw.homepage, serverRaw.docsUrl);
    const repositoryUrl = firstString(serverRaw.repository, serverUrl);

    const methods: XtworkMcpMarketplaceInstallMethod[] = [];
    if (Array.isArray(serverRaw.installations)) {
      serverRaw.installations.forEach((installation, index) => {
        if (!isPlainObject(installation)) return;
        const method = normalizeMarketplaceMethod(installation, index);
        if (method) methods.push(method);
      });
    } else if (isPlainObject(serverRaw.config) || typeof serverRaw.command === "string" || typeof serverRaw.url === "string") {
      const method = normalizeMarketplaceMethod(
        {
          id: "default",
          label: "Default",
          config: serverRaw.config,
          command: serverRaw.command,
          args: serverRaw.args,
          url: typeof serverRaw.config === "undefined" ? serverRaw.url : undefined,
          env: serverRaw.env,
          headers: serverRaw.headers,
          type: serverRaw.type,
          prerequisites: serverRaw.prerequisites,
          parameters: serverRaw.params,
        },
        0,
      );
      if (method) methods.push(method);
    }

    items.push({
      id,
      name,
      description,
      category,
      verified: serverRaw.verified === true,
      featured: serverRaw.featured === true,
      installMethods: methods,
      ...(author !== undefined ? { author } : {}),
      ...(homepage !== undefined ? { docsUrl: homepage } : {}),
      ...(repositoryUrl !== undefined ? { repositoryUrl } : {}),
    });
  }
  return { servers: items, lastUpdated };
}

export type XtworkMcpBuildFromMarketplaceResult =
  | { readonly ok: true; readonly input: XtworkMcpServerInput }
  | { readonly ok: false; readonly error: string };

export function buildServerInputFromMarketplace(
  item: XtworkMcpMarketplaceItem,
  methodIndex: number,
  paramValues: Readonly<Record<string, string>>,
  customName?: string,
): XtworkMcpBuildFromMarketplaceResult {
  const method = item.installMethods[methodIndex];
  if (!method) {
    return { ok: false, error: `Install method ${methodIndex} not found for "${item.name}"` };
  }
  const values: Record<string, string> = {};
  for (const param of method.params) {
    const provided = typeof paramValues[param.key] === "string" ? paramValues[param.key] : undefined;
    const effective = provided !== undefined && provided.length > 0 ? provided : param.defaultValue;
    if ((effective === undefined || effective.length === 0) && param.required) {
      return { ok: false, error: `Missing required parameter "${param.key}" (${param.label})` };
    }
    if (effective !== undefined) {
      values[param.key] = effective;
    }
  }

  const secretKeys = new Set(
    method.params.filter((param) => param.secret === true).map((param) => param.key),
  );
  const plainValues: Record<string, string> = {};
  for (const [key, value] of Object.entries(values)) {
    if (!secretKeys.has(key)) {
      plainValues[key] = value;
    }
  }

  const interpolatedKeys = new Set<string>();
  const noteKeys = (template: string) => {
    for (const key of collectInterpolatedKeys(template)) {
      interpolatedKeys.add(key);
    }
  };

  const name = typeof customName === "string" && customName.trim().length > 0 ? customName.trim() : item.name;

  if (method.transport === "stdio") {
    if (typeof method.command === "string") {
      noteKeys(method.command);
    }
    for (const arg of method.args ?? []) {
      noteKeys(arg);
    }
    for (const template of Object.values(method.envTemplate ?? {})) {
      noteKeys(template);
    }
    const command = typeof method.command === "string" ? interpolateTemplate(method.command, plainValues) : undefined;
    if (!command || command.trim().length === 0) {
      return { ok: false, error: `Install method "${method.label}" has no command` };
    }
    const args: string[] = [];
    for (const arg of method.args ?? []) {
      args.push(interpolateTemplate(arg, plainValues));
    }
    const env: Record<string, string> = {};
    for (const [key, template] of Object.entries(method.envTemplate ?? {})) {
      env[key] = interpolateTemplate(template, plainValues);
    }
    const secretEnvKeys: string[] = [];
    for (const param of method.params) {
      const value = values[param.key];
      if (param.secret === true) {
        if (value === undefined) continue;
        env[param.key] = value;
        if (!secretEnvKeys.includes(param.key)) secretEnvKeys.push(param.key);
        if (param.target === "arg" && !args.some((arg) => collectInterpolatedKeys(arg).includes(param.key))) {
          args.push(`\${${param.key}}`);
        }
        continue;
      }
      if (param.target === "env" && !interpolatedKeys.has(param.key) && value !== undefined) {
        env[param.key] = value;
      }
      if (param.target === "arg" && !interpolatedKeys.has(param.key) && value !== undefined) {
        args.push(value);
      }
    }
    return {
      ok: true,
      input: {
        name,
        registryId: item.id,
        description: item.description,
        transport: {
          type: "stdio",
          command,
          args,
          env,
          ...(secretEnvKeys.length > 0 ? { secretEnvKeys } : {}),
        },
      },
    };
  }

  const urlTemplate = method.url;
  if (!urlTemplate) {
    return { ok: false, error: `Install method "${method.label}" has no url` };
  }
  noteKeys(urlTemplate);
  for (const template of Object.values(method.headersTemplate ?? {})) {
    noteKeys(template);
  }
  const url = interpolateTemplate(urlTemplate, plainValues);
  const headers: Record<string, string> = {};
  const secretHeaderKeys: string[] = [];
  const secretParams: Record<string, string> = {};
  const secretParamKeys: string[] = [];
  const secretReferencedHeaderKeys = new Set<string>();
  for (const [key, template] of Object.entries(method.headersTemplate ?? {})) {
    const referencesSecret = collectInterpolatedKeys(template).some((ref) => secretKeys.has(ref));
    if (referencesSecret) {
      secretReferencedHeaderKeys.add(key);
      headers[key] = interpolateTemplate(template, values);
      if (!secretHeaderKeys.includes(key)) secretHeaderKeys.push(key);
    } else {
      headers[key] = interpolateTemplate(template, plainValues);
    }
  }
  const secretParamsReferencedInTemplates = new Set<string>();
  for (const template of Object.values(method.headersTemplate ?? {})) {
    for (const ref of collectInterpolatedKeys(template)) {
      if (secretKeys.has(ref)) secretParamsReferencedInTemplates.add(ref);
    }
  }
  for (const param of method.params) {
    const value = values[param.key];
    if (param.secret === true) {
      if (value === undefined) continue;
      if (param.target === "url" || collectInterpolatedKeys(urlTemplate).includes(param.key)) {
        secretParams[param.key] = value;
        if (!secretParamKeys.includes(param.key)) secretParamKeys.push(param.key);
        continue;
      }
      if (secretParamsReferencedInTemplates.has(param.key)) {
        continue;
      }
      headers[param.key] = value;
      if (!secretHeaderKeys.includes(param.key)) secretHeaderKeys.push(param.key);
      continue;
    }
    if (param.target === "header" && !interpolatedKeys.has(param.key) && value !== undefined) {
      headers[param.key] = value;
    }
    if (param.target === "env" && !interpolatedKeys.has(param.key) && value !== undefined) {
      headers[param.key] = value;
    }
  }
  return {
    ok: true,
    input: {
      name,
      registryId: item.id,
      description: item.description,
      transport: {
        type: "remote",
        url,
        transport: method.remoteTransport ?? "streamable-http",
        headers,
        ...(secretHeaderKeys.length > 0 ? { secretHeaderKeys } : {}),
        ...(Object.keys(secretParams).length > 0 ? { secretParams } : {}),
        ...(secretParamKeys.length > 0 ? { secretParamKeys } : {}),
      },
    },
  };
}
