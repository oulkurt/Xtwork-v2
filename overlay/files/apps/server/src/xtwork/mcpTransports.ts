// @effect-diagnostics nodeBuiltinImport:off globalTimers:off globalErrorInEffectCatch:off extendsNativeError:off globalFetch:off
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { statSync } from "node:fs";
import { win32 as win32Path } from "node:path";
import { createInterface } from "node:readline";
import type {
  XtworkMcpResourceInfo,
  XtworkMcpResourceReadResult,
  XtworkMcpResourceTemplateInfo,
  XtworkMcpToolAnnotations,
} from "@t3tools/shared/xtworkMcp";

export const MCP_PROTOCOL_VERSION = "2025-06-18";
export const MCP_CLIENT_NAME = "xtwork";
export const MCP_CLIENT_VERSION = "2.0.0";

const STDERR_RING_MAX_LINES = 40;
const STDERR_RING_MAX_CHARS = 8_192;
const MAX_PAGINATION_PAGES = 1_000;
const JSON_RPC_METHOD_NOT_FOUND = -32_601;
const CLOSE_GRACE_MS = 1_500;
const WIN_CMD_META_CHARS = /([()\][%!^"`<>&|;, *?])/g;
const WIN_DEFAULT_PATHEXT = [".com", ".exe", ".bat", ".cmd"] as const;
const WIN_BATCH_SHIM_COMMANDS = new Set(["npm", "npx", "pnpm", "yarn", "corepack"]);

export type StdioSpawnInvocation = {
  readonly command: string;
  readonly args: readonly string[];
  readonly windowsVerbatimArguments?: boolean;
};

const defaultIsRegularFile = (filePath: string): boolean => {
  try {
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
};

const readEnvCaseInsensitive = (
  env: NodeJS.ProcessEnv,
  targetKey: string,
): string | undefined => {
  const exact = env[targetKey];
  if (typeof exact === "string" && exact.length > 0) return exact;
  const lower = targetKey.toLowerCase();
  for (const [key, value] of Object.entries(env)) {
    if (key.toLowerCase() === lower && typeof value === "string" && value.length > 0) {
      return value;
    }
  }
  return undefined;
};

const parseWindowsPathExt = (env: NodeJS.ProcessEnv): readonly string[] => {
  const raw = readEnvCaseInsensitive(env, "PATHEXT");
  if (!raw) return WIN_DEFAULT_PATHEXT;
  const parsed = raw
    .split(";")
    .map((entry) => entry.trim().toLowerCase())
    .filter((entry) => entry.startsWith(".") && entry.length > 1);
  return parsed.length > 0 ? parsed : WIN_DEFAULT_PATHEXT;
};

const isWindowsBatchPath = (target: string): boolean => /\.(?:cmd|bat)$/i.test(target);

const escapeWinCmdCommand = (command: string): string =>
  command.replace(WIN_CMD_META_CHARS, "^$1");

const escapeWinCmdArgument = (arg: string): string => {
  let escaped = arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, "$1$1");
  escaped = `"${escaped}"`;
  escaped = escaped.replace(WIN_CMD_META_CHARS, "^$1");
  escaped = escaped.replace(WIN_CMD_META_CHARS, "^$1");
  return escaped;
};

const findWindowsCommand = (
  command: string,
  env: NodeJS.ProcessEnv,
  cwd: string | undefined,
  baseDir: string,
  isFile: (filePath: string) => boolean,
): string | null => {
  const pathExt = parseWindowsPathExt(env);
  const lower = command.toLowerCase();
  const hasPathExt = pathExt.some((ext) => lower.endsWith(ext.toLowerCase()));

  if (command.includes("/") || command.includes("\\")) {
    const resolvedBase = win32Path.isAbsolute(command)
      ? command
      : cwd !== undefined
        ? win32Path.resolve(win32Path.resolve(baseDir, cwd), command)
        : win32Path.resolve(baseDir, command);
    const candidates = hasPathExt
      ? [resolvedBase]
      : [...pathExt.map((ext) => `${resolvedBase}${ext}`), resolvedBase];
    for (const candidate of candidates) {
      if (isFile(candidate)) return candidate;
    }
    return null;
  }

  const rawPath = readEnvCaseInsensitive(env, "PATH") ?? "";
  const pathDirs = rawPath
    .split(";")
    .map((entry) => entry.trim().replace(/^"+|"+$/g, ""))
    .filter((entry) => entry.length > 0);
  const bundledNodeBin = readEnvCaseInsensitive(env, "XTWORK_BUNDLED_NODE_BIN")?.trim();
  const searchDirs =
    bundledNodeBin && bundledNodeBin.length > 0 ? [...pathDirs, bundledNodeBin] : pathDirs;

  const uniqueDirs: string[] = [];
  const seen = new Set<string>();
  for (const dir of searchDirs) {
    const dedupeKey = dir.toLowerCase();
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    uniqueDirs.push(dir);
  }

  for (const dir of uniqueDirs) {
    const base = win32Path.join(dir, command);
    const candidates = hasPathExt ? [base] : pathExt.map((ext) => `${base}${ext}`);
    for (const candidate of candidates) {
      if (isFile(candidate)) return candidate;
    }
  }

  if (!hasPathExt) {
    for (const dir of uniqueDirs) {
      const bareCandidate = win32Path.join(dir, command);
      if (isFile(bareCandidate)) return bareCandidate;
    }
  }
  return null;
};

export function resolveStdioSpawnInvocation(
  command: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  options?: {
    readonly platform?: NodeJS.Platform;
    readonly cwd?: string;
    readonly baseDir?: string;
    readonly isFile?: (filePath: string) => boolean;
  },
): StdioSpawnInvocation {
  const platform = options?.platform ?? process.platform;
  if (platform !== "win32") {
    return { command, args: [...args] };
  }

  const isFile = options?.isFile ?? defaultIsRegularFile;
  const baseDir = options?.baseDir ?? process.cwd();
  const resolved = findWindowsCommand(command, env, options?.cwd, baseDir, isFile) ?? command;
  const hasExplicitExt = /\.[A-Za-z0-9]+$/.test(win32Path.basename(resolved));
  const needsCmdShell =
    isWindowsBatchPath(resolved) ||
    (!hasExplicitExt && WIN_BATCH_SHIM_COMMANDS.has(resolved.toLowerCase()));

  if (!needsCmdShell) {
    return { command: resolved, args: [...args] };
  }

  for (const token of [resolved, ...args]) {
    if (/[\0\r\n]/.test(token)) {
      throw new McpTransportError(
        `Refused to launch Windows batch MCP command "${command}" with control characters in arguments.`,
      );
    }
  }

  const comspec = readEnvCaseInsensitive(env, "ComSpec") ?? "cmd.exe";
  const commandLine = [
    escapeWinCmdCommand(resolved),
    ...args.map(escapeWinCmdArgument),
  ].join(" ");
  return {
    command: comspec,
    args: ["/d", "/s", "/c", `"${commandLine}"`],
    windowsVerbatimArguments: true,
  };
}

export type XtworkMcpDiscoveredTool = {
  readonly name: string;
  readonly title?: string;
  readonly description?: string;
  readonly inputSchema: Readonly<Record<string, unknown>>;
  readonly annotations?: XtworkMcpToolAnnotations;
};

export type XtworkMcpToolResultContent =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "image"; readonly data: string; readonly mimeType: string }
  | { readonly type: "audio"; readonly data: string; readonly mimeType: string }
  | {
      readonly type: "resource";
      readonly resource: {
        readonly uri: string;
        readonly mimeType?: string;
        readonly text?: string;
        readonly blob?: string;
      };
    }
  | {
      readonly type: "resource_link";
      readonly uri: string;
      readonly name?: string;
      readonly description?: string;
      readonly mimeType?: string;
    };

export type XtworkMcpToolCallResult = {
  readonly content: readonly XtworkMcpToolResultContent[];
  readonly structuredContent?: unknown;
  readonly isError: boolean;
};

export interface McpClientConnection {
  readonly negotiatedTransport: "stdio" | "streamable-http" | "sse";
  readonly protocolVersion?: string;
  readonly serverInfo?: { readonly name?: string; readonly version?: string };
  readonly capabilities: Readonly<Record<string, unknown>>;
  readonly tools: readonly XtworkMcpDiscoveredTool[];
  readonly resources: readonly XtworkMcpResourceInfo[];
  readonly resourceTemplates: readonly XtworkMcpResourceTemplateInfo[];
  readonly supportsResourceSubscription: boolean;
  callTool(
    toolName: string,
    args: Record<string, unknown>,
    timeoutSec: number,
    signal?: AbortSignal,
  ): Promise<XtworkMcpToolCallResult>;
  readResource(uri: string, timeoutSec: number, signal?: AbortSignal): Promise<XtworkMcpResourceReadResult>;
  close(): Promise<void>;
}

export class McpTransportError extends Error {
  readonly tag = "McpTransportError" as const;
  readonly rpcErrorCode?: number;
  readonly stderrTail?: string;

  constructor(
    message: string,
    options?: {
      readonly rpcErrorCode?: number | undefined;
      readonly stderrTail?: string | undefined;
      readonly cause?: unknown;
    },
  ) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "McpTransportError";
    if (options?.rpcErrorCode !== undefined) this.rpcErrorCode = options.rpcErrorCode;
    if (options?.stderrTail !== undefined) this.stderrTail = options.stderrTail;
  }
}

export class McpAuthChallengeError extends Error {
  readonly tag = "McpAuthChallengeError" as const;
  readonly resourceMetadataUrl?: string;
  readonly scope?: string;

  constructor(
    message: string,
    options?: { readonly resourceMetadataUrl?: string | undefined; readonly scope?: string | undefined },
  ) {
    super(message);
    this.name = "McpAuthChallengeError";
    if (options?.resourceMetadataUrl !== undefined) this.resourceMetadataUrl = options.resourceMetadataUrl;
    if (options?.scope !== undefined) this.scope = options.scope;
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

export function parseWwwAuthenticate(header: string | null | undefined): {
  readonly resourceMetadataUrl?: string;
  readonly scope?: string;
  readonly error?: string;
  readonly errorDescription?: string;
} {
  if (header === null || header === undefined) return {};
  const schemeMatch = /(^|,)\s*bearer(?:\s+|$)/i.exec(header);
  if (schemeMatch === null) return {};
  let rest = header.slice(schemeMatch.index + schemeMatch[0].length);
  const params: Record<string, string> = {};
  for (;;) {
    rest = rest.replace(/^[\s,]+/, "");
    if (rest.length === 0) break;
    const keyMatch = /^[A-Za-z][A-Za-z0-9_-]*/.exec(rest);
    if (keyMatch === null) break;
    const key = keyMatch[0].toLowerCase();
    let pos = keyMatch[0].length;
    while (pos < rest.length && (rest[pos] === " " || rest[pos] === "\t")) pos += 1;
    if (rest[pos] !== "=") break;
    pos += 1;
    while (pos < rest.length && (rest[pos] === " " || rest[pos] === "\t")) pos += 1;
    let value = "";
    if (rest[pos] === '"') {
      pos += 1;
      let closed = false;
      while (pos < rest.length) {
        const ch = rest[pos]!;
        if (ch === "\\" && pos + 1 < rest.length && (rest[pos + 1] === '"' || rest[pos + 1] === "\\")) {
          value += rest[pos + 1];
          pos += 2;
          continue;
        }
        if (ch === '"') {
          closed = true;
          pos += 1;
          break;
        }
        value += ch;
        pos += 1;
      }
      if (!closed) break;
    } else {
      const tokenMatch = /^[^\s,]+/.exec(rest.slice(pos));
      if (tokenMatch === null) break;
      value = tokenMatch[0];
      pos += tokenMatch[0].length;
    }
    if (!(key in params)) {
      params[key] = value;
    }
    rest = rest.slice(pos);
    if (!rest.trimStart().startsWith(",")) break;
  }
  const out: {
    resourceMetadataUrl?: string;
    scope?: string;
    error?: string;
    errorDescription?: string;
  } = {};
  if (typeof params.resource_metadata === "string" && params.resource_metadata.length > 0) {
    out.resourceMetadataUrl = params.resource_metadata;
  }
  if (typeof params.scope === "string" && params.scope.length > 0) {
    out.scope = params.scope;
  }
  if (typeof params.error === "string" && params.error.length > 0) {
    out.error = params.error;
  }
  if (typeof params.error_description === "string" && params.error_description.length > 0) {
    out.errorDescription = params.error_description;
  }
  return out;
}

export const MCP_REDACTED_SECRET_PLACEHOLDER = "[REDACTED]";
const MIN_SCRUBBED_SECRET_LENGTH = 3;
const AUTH_SCHEME_VALUE_PATTERN = /^(?:Bearer|Basic|Token)\s+(.+)$/iu;

function expandScrubCandidates(values: readonly string[]): string[] {
  const expanded = new Set<string>();
  for (const raw of values) {
    if (typeof raw !== "string") continue;
    if (raw.length >= MIN_SCRUBBED_SECRET_LENGTH) {
      expanded.add(raw);
    }
    const authMatch = AUTH_SCHEME_VALUE_PATTERN.exec(raw.trim());
    if (authMatch !== null) {
      const inner = (authMatch[1] ?? "").trim();
      if (inner.length >= MIN_SCRUBBED_SECRET_LENGTH) {
        expanded.add(inner);
      }
    }
  }
  return Array.from(expanded).sort((left, right) => right.length - left.length);
}

export function scrubSecretText(text: string, secretValues: readonly string[] | undefined): string {
  if (secretValues === undefined || secretValues.length === 0) return text;
  const eligible = expandScrubCandidates(secretValues);
  let out = text;
  for (const secret of eligible) {
    out = out.split(secret).join(MCP_REDACTED_SECRET_PLACEHOLDER);
  }
  return out;
}

type SecretValueSource = {
  readonly secretValues?: readonly string[] | undefined;
  readonly getSecretValues?: (() => readonly string[]) | undefined;
};

function resolveLiveSecretValues(source: SecretValueSource): readonly string[] {
  let dynamic: readonly string[] = [];
  if (source.getSecretValues !== undefined) {
    try {
      const evaluated = source.getSecretValues();
      if (Array.isArray(evaluated)) {
        dynamic = evaluated.filter((entry): entry is string => typeof entry === "string");
      }
    } catch {
      dynamic = [];
    }
  }
  const combined = [...dynamic, ...(source.secretValues ?? [])];
  return Array.from(new Set(combined)).sort((left, right) => right.length - left.length);
}

function scrubTransportErrorWithValues(error: unknown, secretValues: readonly string[] | undefined): unknown {
  if (secretValues === undefined || secretValues.length === 0) return error;
  if (!(error instanceof Error)) return error;
  const scrubbedMessage = scrubSecretText(error.message, secretValues);
  const scrubbedTail =
    error instanceof McpTransportError && error.stderrTail !== undefined
      ? scrubSecretText(error.stderrTail, secretValues)
      : undefined;
  if (scrubbedMessage === error.message && scrubbedTail === undefined) return error;
  if (error instanceof McpAuthChallengeError) {
    return new McpAuthChallengeError(scrubbedMessage, {
      ...(error.resourceMetadataUrl !== undefined ? { resourceMetadataUrl: error.resourceMetadataUrl } : {}),
      ...(error.scope !== undefined ? { scope: error.scope } : {}),
    });
  }
  if (error instanceof McpTransportError) {
    return new McpTransportError(scrubbedMessage, {
      ...(error.rpcErrorCode !== undefined ? { rpcErrorCode: error.rpcErrorCode } : {}),
      ...(scrubbedTail !== undefined || error.stderrTail !== undefined
        ? { stderrTail: scrubbedTail ?? error.stderrTail }
        : {}),
      cause: error.cause,
    });
  }
  return new McpTransportError(scrubbedMessage, { cause: error });
}

function scrubTransportErrorForSource(error: unknown, source: SecretValueSource): unknown {
  const values = resolveLiveSecretValues(source);
  return scrubTransportErrorWithValues(error, values);
}

function combineAbortSignals(signals: readonly (AbortSignal | undefined)[]): AbortSignal | undefined {
  const present = signals.filter((signal): signal is AbortSignal => signal !== undefined);
  if (present.length === 0) return undefined;
  if (present.length === 1) return present[0];
  return AbortSignal.any(present);
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_SAFE_REDIRECT_HOPS = 5;

async function fetchSameOriginOrSafeRedirect(
  fetchFn: typeof fetch,
  initialUrl: string,
  init: RequestInit,
): Promise<Response> {
  let currentUrl = initialUrl;
  let method = (init.method ?? "GET").toUpperCase();
  let body = init.body;
  for (let hop = 0; hop <= MAX_SAFE_REDIRECT_HOPS; hop += 1) {
    const attemptInit: RequestInit = {
      ...init,
      method,
      redirect: "manual",
    };
    if (method === "GET" || method === "HEAD" || body === undefined) {
      delete attemptInit.body;
    } else {
      attemptInit.body = body;
    }
    const response = await fetchFn(currentUrl, attemptInit);
    if (!REDIRECT_STATUSES.has(response.status)) {
      return response;
    }
    const location = response.headers.get("location");
    if (location === null || location.length === 0) {
      return response;
    }
    await response.body?.cancel().catch(() => undefined);
    let nextUrl: URL;
    let currentParsed: URL;
    try {
      currentParsed = new URL(currentUrl);
      nextUrl = new URL(location, currentUrl);
    } catch {
      throw new McpTransportError(`Redirect location "${location}" is not a valid url.`);
    }
    if (nextUrl.origin !== currentParsed.origin) {
      throw new McpTransportError("Refusing cross-origin redirect with credentials");
    }
    if (response.status !== 307 && response.status !== 308) {
      method = "GET";
      body = undefined;
    }
    if (hop === MAX_SAFE_REDIRECT_HOPS) {
      throw new McpTransportError(`Too many redirects (>${MAX_SAFE_REDIRECT_HOPS}) for credentialed request.`);
    }
    currentUrl = nextUrl.toString();
  }
  throw new McpTransportError("Redirect handling failed unexpectedly.");
}

export function authChallengeFromResponse(status: number, headers: Headers): McpAuthChallengeError | undefined {
  if (status !== 401) return undefined;
  const parsed = parseWwwAuthenticate(headers.get("www-authenticate"));
  return new McpAuthChallengeError("The MCP server requires OAuth authorization (HTTP 401).", parsed);
}

export async function withMcpTimeout<A>(
  timeoutSec: number,
  label: string,
  run: (signal: AbortSignal) => Promise<A>,
  externalSignal?: AbortSignal,
): Promise<A> {
  const controller = new AbortController();
  const timeout = setTimeout(() => {
    controller.abort(new McpTransportError(`${label} timeout after ${timeoutSec}s`));
  }, Math.max(1, timeoutSec) * 1_000);
  const onExternalAbort = () => {
    controller.abort(
      externalSignal?.reason instanceof Error
        ? externalSignal.reason
        : new McpTransportError(`${label} aborted`),
    );
  };
  if (externalSignal !== undefined) {
    if (externalSignal.aborted) {
      onExternalAbort();
    } else {
      externalSignal.addEventListener("abort", onExternalAbort, { once: true });
    }
  }
  try {
    return await Promise.race([
      run(controller.signal),
      new Promise<never>((_resolve, reject) => {
        controller.signal.addEventListener(
          "abort",
          () => {
            reject(
              controller.signal.reason instanceof Error
                ? controller.signal.reason
                : new McpTransportError(`${label} aborted`),
            );
          },
          { once: true },
        );
      }),
    ]);
  } finally {
    clearTimeout(timeout);
    externalSignal?.removeEventListener("abort", onExternalAbort);
  }
}

type PendingRequest = {
  readonly resolve: (result: unknown) => void;
  readonly reject: (error: Error) => void;
};

interface JsonRpcPeer {
  request(method: string, params: unknown, signal?: AbortSignal): Promise<unknown>;
  notify(method: string, params?: unknown): void;
  close(): Promise<void>;
}

function createJsonRpcPeer(options: {
  readonly send: (message: Record<string, unknown>, fail: (error: Error) => void, signal?: AbortSignal) => void;
  readonly onClose?: () => Promise<void> | void;
  readonly scrubErrorText?: (text: string) => string;
}): JsonRpcPeer & { handleMessage(message: unknown): void; failAll(error: Error): void } {
  let nextId = 1;
  const pending = new Map<number, PendingRequest>();
  let closed = false;

  const failAll = (error: Error) => {
    for (const entry of pending.values()) {
      entry.reject(error);
    }
    pending.clear();
  };

  const handleMessage = (message: unknown) => {
    if (!isRecord(message)) return;
    if (typeof message.method === "string") {
      if (message.id !== undefined) {
        if (closed) return;
        const response: Record<string, unknown> =
          message.method === "ping"
            ? { jsonrpc: "2.0", id: message.id, result: {} }
            : {
                jsonrpc: "2.0",
                id: message.id,
                error: { code: JSON_RPC_METHOD_NOT_FOUND, message: "Method not found" },
              };
        try {
          options.send(response, () => undefined);
        } catch {
        }
      }
      return;
    }
    const rawId = message.id;
    const key =
      typeof rawId === "number"
        ? rawId
        : typeof rawId === "string" && /^\d+$/.test(rawId)
          ? Number.parseInt(rawId, 10)
          : undefined;
    if (key === undefined) return;
    const entry = pending.get(key);
    if (entry === undefined) return;
    pending.delete(key);
    if (isRecord(message.error)) {
      const code = typeof message.error.code === "number" ? message.error.code : -32_000;
      const rawText =
        typeof message.error.message === "string" ? message.error.message : "Unknown JSON-RPC error";
      const text = options.scrubErrorText !== undefined ? options.scrubErrorText(rawText) : rawText;
      entry.reject(new McpTransportError(text, { rpcErrorCode: code }));
    } else {
      entry.resolve(message.result);
    }
  };

  return {
    handleMessage,
    failAll,
    request(method, params, signal) {
      if (closed) return Promise.reject(new McpTransportError("The MCP connection is closed."));
      const id = nextId;
      nextId += 1;
      return new Promise((resolve, reject) => {
        const onAbort = () => {
          pending.delete(id);
          reject(
            signal?.reason instanceof Error
              ? signal.reason
              : new McpTransportError(`"${method}" request aborted`),
          );
        };
        if (signal !== undefined) {
          if (signal.aborted) {
            onAbort();
            return;
          }
          signal.addEventListener("abort", onAbort, { once: true });
        }
        const fail = (error: Error) => {
          pending.delete(id);
          signal?.removeEventListener("abort", onAbort);
          reject(error);
        };
        pending.set(id, {
          resolve: (result) => {
            signal?.removeEventListener("abort", onAbort);
            resolve(result);
          },
          reject: (error) => {
            signal?.removeEventListener("abort", onAbort);
            reject(error);
          },
        });
        try {
          options.send(
            { jsonrpc: "2.0", id, method, ...(params !== undefined ? { params } : {}) },
            fail,
            signal,
          );
        } catch (error) {
          fail(error instanceof Error ? error : new McpTransportError(errorMessage(error)));
        }
      });
    },
    notify(method, params) {
      if (closed) return;
      try {
        options.send({ jsonrpc: "2.0", method, ...(params !== undefined ? { params } : {}) }, () => undefined);
      } catch {
      }
    },
    async close() {
      if (closed) return;
      closed = true;
      failAll(new McpTransportError("The MCP connection was closed."));
      await options.onClose?.();
    },
  };
}

function isMethodNotFound(error: unknown): boolean {
  return error instanceof McpTransportError && error.rpcErrorCode === JSON_RPC_METHOD_NOT_FOUND;
}

export async function collectPaginated<A>(
  fetchPage: (cursor: string | undefined) => Promise<unknown>,
  pick: (page: unknown) => readonly A[] | undefined,
): Promise<A[]> {
  const out: A[] = [];
  const seenCursors = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; page < MAX_PAGINATION_PAGES; page += 1) {
    const result = await fetchPage(cursor);
    out.push(...(pick(result) ?? []));
    const nextCursor =
      isRecord(result) && typeof result.nextCursor === "string" ? result.nextCursor : undefined;
    if (nextCursor === undefined || nextCursor.length === 0 || seenCursors.has(nextCursor)) break;
    seenCursors.add(nextCursor);
    cursor = nextCursor;
  }
  return out;
}

const INITIALIZE_PARAMS = {
  protocolVersion: MCP_PROTOCOL_VERSION,
  capabilities: {},
  clientInfo: { name: MCP_CLIENT_NAME, version: MCP_CLIENT_VERSION },
} as const;

function readAnnotations(value: unknown): XtworkMcpToolAnnotations | undefined {
  if (!isRecord(value)) return undefined;
  const out: {
    title?: string;
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
    openWorldHint?: boolean;
  } = {};
  if (typeof value.title === "string") out.title = value.title;
  if (typeof value.readOnlyHint === "boolean") out.readOnlyHint = value.readOnlyHint;
  if (typeof value.destructiveHint === "boolean") out.destructiveHint = value.destructiveHint;
  if (typeof value.idempotentHint === "boolean") out.idempotentHint = value.idempotentHint;
  if (typeof value.openWorldHint === "boolean") out.openWorldHint = value.openWorldHint;
  return Object.keys(out).length > 0 ? out : undefined;
}

function parseToolDescriptor(value: unknown): XtworkMcpDiscoveredTool | undefined {
  if (!isRecord(value) || typeof value.name !== "string" || value.name.length === 0) return undefined;
  const inputSchema = isRecord(value.inputSchema) ? value.inputSchema : { type: "object" as const };
  const annotations = readAnnotations(value.annotations);
  return {
    name: value.name,
    ...(typeof value.title === "string" ? { title: value.title } : {}),
    ...(typeof value.description === "string" ? { description: value.description } : {}),
    inputSchema,
    ...(annotations !== undefined ? { annotations } : {}),
  };
}

function parseResourceInfo(value: unknown): XtworkMcpResourceInfo | undefined {
  if (!isRecord(value) || typeof value.uri !== "string" || typeof value.name !== "string") return undefined;
  return {
    uri: value.uri,
    name: value.name,
    ...(typeof value.title === "string" ? { title: value.title } : {}),
    ...(typeof value.description === "string" ? { description: value.description } : {}),
    ...(typeof value.mimeType === "string" ? { mimeType: value.mimeType } : {}),
    ...(typeof value.size === "number" && Number.isFinite(value.size) ? { size: value.size } : {}),
  };
}

function parseResourceTemplateInfo(value: unknown): XtworkMcpResourceTemplateInfo | undefined {
  if (!isRecord(value) || typeof value.uriTemplate !== "string" || typeof value.name !== "string") {
    return undefined;
  }
  return {
    uriTemplate: value.uriTemplate,
    name: value.name,
    ...(typeof value.title === "string" ? { title: value.title } : {}),
    ...(typeof value.description === "string" ? { description: value.description } : {}),
    ...(typeof value.mimeType === "string" ? { mimeType: value.mimeType } : {}),
  };
}

function pickArray(recordKey: string) {
  return (page: unknown): readonly Record<string, unknown>[] | undefined => {
    if (!isRecord(page)) return undefined;
    const value = page[recordKey];
    return Array.isArray(value) ? (value as readonly Record<string, unknown>[]) : undefined;
  };
}

function mapToolResultContent(value: unknown): XtworkMcpToolResultContent[] {
  if (!Array.isArray(value)) return [];
  const out: XtworkMcpToolResultContent[] = [];
  for (const block of value) {
    if (!isRecord(block) || typeof block.type !== "string") continue;
    if (block.type === "text" && typeof block.text === "string") {
      out.push({ type: "text", text: block.text });
    } else if (
      (block.type === "image" || block.type === "audio") &&
      typeof block.data === "string" &&
      typeof block.mimeType === "string"
    ) {
      out.push({ type: block.type, data: block.data, mimeType: block.mimeType });
    } else if (block.type === "resource" && isRecord(block.resource) && typeof block.resource.uri === "string") {
      out.push({
        type: "resource",
        resource: {
          uri: block.resource.uri,
          ...(typeof block.resource.mimeType === "string" ? { mimeType: block.resource.mimeType } : {}),
          ...(typeof block.resource.text === "string" ? { text: block.resource.text } : {}),
          ...(typeof block.resource.blob === "string" ? { blob: block.resource.blob } : {}),
        },
      });
    } else if (block.type === "resource_link" && typeof block.uri === "string") {
      out.push({
        type: "resource_link",
        uri: block.uri,
        ...(typeof block.name === "string" ? { name: block.name } : {}),
        ...(typeof block.description === "string" ? { description: block.description } : {}),
        ...(typeof block.mimeType === "string" ? { mimeType: block.mimeType } : {}),
      });
    }
  }
  return out;
}

async function collectServerCatalog(
  peer: JsonRpcPeer,
  capabilities: Readonly<Record<string, unknown>>,
  listTimeoutSec: number,
): Promise<{
  readonly tools: readonly XtworkMcpDiscoveredTool[];
  readonly resources: readonly XtworkMcpResourceInfo[];
  readonly resourceTemplates: readonly XtworkMcpResourceTemplateInfo[];
  readonly supportsResourceSubscription: boolean;
}> {
  let tools: readonly XtworkMcpDiscoveredTool[] = [];
  if (capabilities.tools !== undefined) {
    try {
      tools = await withMcpTimeout(listTimeoutSec, "listTools", (signal) =>
        collectPaginated(
          (cursor) => peer.request("tools/list", cursor === undefined ? {} : { cursor }, signal),
          (page) => {
            const raw = pickArray("tools")(page);
            return raw?.map(parseToolDescriptor).filter((tool) => tool !== undefined);
          },
        ),
      );
    } catch (error) {
      if (!isMethodNotFound(error)) throw error;
      tools = [];
    }
  }

  let resources: readonly XtworkMcpResourceInfo[] = [];
  let resourceTemplates: readonly XtworkMcpResourceTemplateInfo[] = [];
  let supportsResourceSubscription = false;
  if (isRecord(capabilities.resources)) {
    supportsResourceSubscription = capabilities.resources.subscribe === true;
    try {
      resources = await withMcpTimeout(listTimeoutSec, "listResources", (signal) =>
        collectPaginated(
          (cursor) => peer.request("resources/list", cursor === undefined ? {} : { cursor }, signal),
          (page) => {
            const raw = pickArray("resources")(page);
            return raw?.map(parseResourceInfo).filter((entry) => entry !== undefined);
          },
        ),
      );
    } catch (error) {
      if (!isMethodNotFound(error)) throw error;
    }
    try {
      resourceTemplates = await withMcpTimeout(listTimeoutSec, "listResourceTemplates", (signal) =>
        collectPaginated(
          (cursor) => peer.request("resources/templates/list", cursor === undefined ? {} : { cursor }, signal),
          (page) => {
            const raw = pickArray("resourceTemplates")(page);
            return raw?.map(parseResourceTemplateInfo).filter((entry) => entry !== undefined);
          },
        ),
      );
    } catch (error) {
      if (!isMethodNotFound(error)) throw error;
    }
  }
  return { tools, resources, resourceTemplates, supportsResourceSubscription };
}

function makeConnection(input: {
  readonly peer: JsonRpcPeer;
  readonly negotiatedTransport: "stdio" | "streamable-http" | "sse";
  readonly initResult: unknown;
  readonly catalog: {
    readonly tools: readonly XtworkMcpDiscoveredTool[];
    readonly resources: readonly XtworkMcpResourceInfo[];
    readonly resourceTemplates: readonly XtworkMcpResourceTemplateInfo[];
    readonly supportsResourceSubscription: boolean;
  };
  readonly close: () => Promise<void>;
  readonly scrubError?: ((error: unknown) => unknown) | undefined;
}): McpClientConnection {
  const init = isRecord(input.initResult) ? input.initResult : {};
  const serverInfo = isRecord(init.serverInfo) ? init.serverInfo : undefined;
  const capabilities = isRecord(init.capabilities) ? init.capabilities : {};
  const peer = input.peer;
  const scrub = input.scrubError;
  const scrubThrown = (error: unknown): unknown => (scrub === undefined ? error : scrub(error));
  return {
    negotiatedTransport: input.negotiatedTransport,
    ...(typeof init.protocolVersion === "string" ? { protocolVersion: init.protocolVersion } : {}),
    ...(serverInfo !== undefined
      ? {
          serverInfo: {
            ...(typeof serverInfo.name === "string" ? { name: serverInfo.name } : {}),
            ...(typeof serverInfo.version === "string" ? { version: serverInfo.version } : {}),
          },
        }
      : {}),
    capabilities,
    tools: input.catalog.tools,
    resources: input.catalog.resources,
    resourceTemplates: input.catalog.resourceTemplates,
    supportsResourceSubscription: input.catalog.supportsResourceSubscription,
    async callTool(toolName, args, timeoutSec, signal) {
      let result: unknown;
      try {
        result = await withMcpTimeout(
          timeoutSec,
          `tools/call ${toolName}`,
          (inner) => peer.request("tools/call", { name: toolName, arguments: args }, inner),
          signal,
        );
      } catch (error) {
        throw scrubThrown(error);
      }
      const record = isRecord(result) ? result : {};
      return {
        content: mapToolResultContent(record.content),
        ...(record.structuredContent !== undefined ? { structuredContent: record.structuredContent } : {}),
        isError: record.isError === true,
      };
    },
    async readResource(uri, timeoutSec, signal) {
      let result: unknown;
      try {
        result = await withMcpTimeout(
          timeoutSec,
          `resources/read ${uri}`,
          (inner) => peer.request("resources/read", { uri }, inner),
          signal,
        );
      } catch (error) {
        throw scrubThrown(error);
      }
      const record = isRecord(result) ? result : {};
      const contents = Array.isArray(record.contents) ? record.contents : [];
      const first = contents.find((entry) => isRecord(entry));
      if (!isRecord(first)) {
        throw new McpTransportError(`Resource "${uri}" returned no contents.`);
      }
      const mimeType = typeof first.mimeType === "string" ? first.mimeType : undefined;
      if (typeof first.text === "string") {
        return {
          uri: typeof first.uri === "string" ? first.uri : uri,
          ...(mimeType !== undefined ? { mimeType } : {}),
          kind: "text",
          text: first.text,
        };
      }
      if (typeof first.blob === "string") {
        return {
          uri: typeof first.uri === "string" ? first.uri : uri,
          ...(mimeType !== undefined ? { mimeType } : {}),
          kind: "blob",
          byteLength: Buffer.byteLength(first.blob, "base64"),
        };
      }
      throw new McpTransportError(`Resource "${uri}" returned neither text nor blob content.`);
    },
    close: input.close,
  };
}

export interface StdioMcpConnectOptions {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd?: string;
  readonly env: Readonly<Record<string, string>>;
  readonly startupTimeoutSec: number;
  readonly listTimeoutSec: number;
  readonly secretValues?: readonly string[];
  readonly getSecretValues?: (() => readonly string[]) | undefined;
  readonly onDisconnect?: ((reason: Error) => void) | undefined;
}

class StderrRing {
  private lines: string[] = [];
  private chars = 0;

  push(chunk: string): void {
    for (const rawLine of chunk.split("\n")) {
      const line = rawLine.trimEnd();
      if (line.length === 0) continue;
      this.lines.push(line);
      this.chars += line.length;
      while (this.lines.length > STDERR_RING_MAX_LINES || this.chars > STDERR_RING_MAX_CHARS) {
        const removed = this.lines.shift();
        if (removed === undefined) break;
        this.chars -= removed.length;
      }
    }
  }

  tail(): string | undefined {
    const joined = this.lines.join("\n").trim();
    return joined.length > 0 ? joined : undefined;
  }
}

function describeSpawnFailure(error: unknown, command: string): string {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  if (code === "ENOENT") {
    return `MCP server command "${command}" was not found.`;
  }
  if (code === "EACCES") {
    return `MCP server command "${command}" is not executable.`;
  }
  return `Failed to spawn MCP server command "${command}": ${errorMessage(error)}`;
}

async function terminateChild(child: ChildProcessWithoutNullStreams): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  await new Promise<void>((resolve) => {
    let finished = false;
    const killTimer = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) {
        try {
          child.kill("SIGKILL");
        } catch {
        }
      }
      done();
    }, CLOSE_GRACE_MS);
    killTimer.unref();
    const done = () => {
      if (finished) return;
      finished = true;
      clearTimeout(killTimer);
      resolve();
    };
    child.once("exit", done);
    try {
      child.kill("SIGTERM");
    } catch {
      done();
    }
  });
}

export async function connectStdioMcpServer(options: StdioMcpConnectOptions): Promise<McpClientConnection> {
  const secretSource: SecretValueSource = {
    secretValues: options.secretValues,
    getSecretValues: options.getSecretValues,
  };
  try {
    return await connectStdioInner();
  } catch (error) {
    throw scrubTransportErrorForSource(error, secretSource);
  }

  async function connectStdioInner(): Promise<McpClientConnection> {
    const stderrRing = new StderrRing();
    const scrubbedTail = () => {
      const tail = stderrRing.tail();
      return tail === undefined ? undefined : scrubSecretText(tail, resolveLiveSecretValues(secretSource));
    };
    let child: ChildProcessWithoutNullStreams;
    try {
      const childEnv: NodeJS.ProcessEnv = { ...process.env, ...options.env };
      const invocation = resolveStdioSpawnInvocation(options.command, options.args, childEnv, {
        ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
      });
      child = spawn(invocation.command, [...invocation.args], {
        ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
        env: childEnv,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
        ...(invocation.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
      });
    } catch (error) {
      throw error instanceof McpTransportError
        ? error
        : new McpTransportError(describeSpawnFailure(error, options.command));
    }

    child.stderr.on("data", (chunk: Buffer) => {
      stderrRing.push(chunk.toString("utf8"));
    });

    const peer = createJsonRpcPeer({
      send: (message, fail) => {
        try {
          child.stdin.write(`${JSON.stringify(message)}\n`, (error) => {
            if (error) fail(error);
          });
        } catch (error) {
          fail(error instanceof Error ? error : new McpTransportError(errorMessage(error)));
        }
      },
      onClose: async () => {
        try {
          child.stdin.end();
        } catch {
        }
        await terminateChild(child);
      },
      scrubErrorText: (text) => scrubSecretText(text, resolveLiveSecretValues(secretSource)),
    });

    child.stdin.on("error", (error: Error) => {
      peer.failAll(
        new McpTransportError(`MCP server stdin pipe failed: ${error.message}`, {
          stderrTail: scrubbedTail(),
        }),
      );
    });

    createInterface({ input: child.stdout, crlfDelay: Infinity }).on("line", (line) => {
      const trimmed = line.trim();
      if (trimmed.length === 0) return;
      try {
        peer.handleMessage(JSON.parse(trimmed));
      } catch {
      }
    });

    let exited = false;
    let closedIntentionally = false;
    let exitDetail: string | undefined;
    const notifyUnexpectedDisconnect = (error: McpTransportError) => {
      peer.failAll(error);
      if (!closedIntentionally) {
        try {
          options.onDisconnect?.(error);
        } catch {
        }
      }
    };
    child.once("exit", (code, processSignal) => {
      exited = true;
      exitDetail = `MCP server process exited (code ${String(code)}, signal ${String(processSignal)}).`;
      notifyUnexpectedDisconnect(new McpTransportError(exitDetail, { stderrTail: scrubbedTail() }));
    });
    child.once("error", (error) => {
      notifyUnexpectedDisconnect(
        new McpTransportError(describeSpawnFailure(error, options.command), { stderrTail: scrubbedTail() }),
      );
    });

    const awaitSpawnOutcome = (): Promise<Error | undefined> =>
      new Promise((resolve) => {
        if (child.exitCode !== null || exited) {
          resolve(
            new McpTransportError(exitDetail ?? "MCP server process exited before initialize.", {
              stderrTail: scrubbedTail(),
            }),
          );
          return;
        }
        const cleanup = () => {
          child.off("spawn", onSpawn);
          child.off("error", onError);
          child.off("exit", onExit);
        };
        const onSpawn = () => {
          cleanup();
          resolve(undefined);
        };
        const onError = (error: Error) => {
          cleanup();
          resolve(error);
        };
        const onExit = () => {
          cleanup();
          resolve(
            new McpTransportError(exitDetail ?? "MCP server process exited before initialize.", {
              stderrTail: scrubbedTail(),
            }),
          );
        };
        child.once("spawn", onSpawn);
        child.once("error", onError);
        child.once("exit", onExit);
      });

    let initResult: unknown;
    try {
      initResult = await withMcpTimeout(options.startupTimeoutSec, "initialize", async (signal) => {
        const spawnError = await awaitSpawnOutcome();
        if (spawnError !== undefined) {
          throw spawnError instanceof McpTransportError
            ? spawnError
            : new McpTransportError(describeSpawnFailure(spawnError, options.command), {
                stderrTail: scrubbedTail(),
              });
        }
        return peer.request("initialize", { ...INITIALIZE_PARAMS }, signal);
      });
    } catch (error) {
      await peer.close().catch(() => undefined);
      if (error instanceof McpTransportError) {
        throw error.stderrTail === undefined && scrubbedTail() !== undefined
          ? new McpTransportError(error.message, { rpcErrorCode: error.rpcErrorCode, stderrTail: scrubbedTail() })
          : error;
      }
      if (error instanceof Error) {
        throw new McpTransportError(error.message, { stderrTail: scrubbedTail() });
      }
      throw error;
    }

    let catalog;
    try {
      peer.notify("notifications/initialized");
      catalog = await collectServerCatalog(
        peer,
        isRecord(initResult) && isRecord(initResult.capabilities) ? initResult.capabilities : {},
        options.listTimeoutSec,
      );
    } catch (error) {
      await peer.close().catch(() => undefined);
      if (error instanceof Error && !(error instanceof McpTransportError)) {
        throw new McpTransportError(error.message, { stderrTail: scrubbedTail() });
      }
      throw error;
    }

    return makeConnection({
      peer,
      negotiatedTransport: "stdio",
      initResult,
      catalog,
      close: async () => {
        closedIntentionally = true;
        await peer.close();
      },
      scrubError: (error) => scrubTransportErrorForSource(error, secretSource),
    });
  }
}

type SseFrame = {
  readonly event: string;
  readonly data: string;
};

async function* readSseFrames(
  body: ReadableStream<Uint8Array>,
  signal?: AbortSignal,
): AsyncGenerator<SseFrame, void, void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let event = "message";
  let dataLines: string[] = [];
  const flush = (): SseFrame | undefined => {
    if (dataLines.length === 0) {
      event = "message";
      return undefined;
    }
    const frame: SseFrame = { event, data: dataLines.join("\n") };
    event = "message";
    dataLines = [];
    return frame;
  };
  try {
    for (;;) {
      if (signal?.aborted) return;
      const { done, value } = await reader.read();
      if (done) {
        const final = flush();
        if (final !== undefined) yield final;
        return;
      }
      buffer += decoder.decode(value, { stream: true });
      let newlineIndex = buffer.indexOf("\n");
      while (newlineIndex !== -1) {
        const rawLine = buffer.slice(0, newlineIndex);
        buffer = buffer.slice(newlineIndex + 1);
        newlineIndex = buffer.indexOf("\n");
        const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
        if (line === "") {
          const frame = flush();
          if (frame !== undefined) yield frame;
          continue;
        }
        if (line.startsWith(":")) continue;
        const colonIndex = line.indexOf(":");
        const field = colonIndex === -1 ? line : line.slice(0, colonIndex);
        let valuePart = colonIndex === -1 ? "" : line.slice(colonIndex + 1);
        if (valuePart.startsWith(" ")) valuePart = valuePart.slice(1);
        if (field === "event") {
          event = valuePart;
        } else if (field === "data") {
          dataLines.push(valuePart);
        }
      }
    }
  } finally {
    reader.releaseLock();
    await body.cancel().catch(() => undefined);
  }
}

function parseSseJson(data: string): unknown {
  try {
    return JSON.parse(data);
  } catch {
    return undefined;
  }
}

export interface RemoteMcpConnectOptions {
  readonly url: string;
  readonly transport: "streamable-http" | "sse";
  readonly headers: Readonly<Record<string, string>>;
  readonly accessToken?: string;
  readonly getAccessToken?: (() => Promise<string | undefined>) | undefined;
  readonly onAuthRejected?:
    | ((rejectedToken: string | undefined, challenge: McpAuthChallengeError) => Promise<boolean>)
    | undefined;
  readonly startupTimeoutSec: number;
  readonly listTimeoutSec: number;
  readonly secretValues?: readonly string[];
  readonly getSecretValues?: (() => readonly string[]) | undefined;
  readonly onDisconnect?: ((reason: Error) => void) | undefined;
}

function raceWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (signal === undefined) return promise;
  if (signal.aborted) {
    return Promise.reject(
      signal.reason instanceof Error ? signal.reason : new McpTransportError("The MCP operation was aborted."),
    );
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(
        signal.reason instanceof Error ? signal.reason : new McpTransportError("The MCP operation was aborted."),
      );
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

async function resolveAccessToken(
  options: RemoteMcpConnectOptions,
  signal?: AbortSignal,
): Promise<string | undefined> {
  if (options.getAccessToken !== undefined) {
    try {
      const fresh = await raceWithAbort(options.getAccessToken(), signal);
      return fresh ?? options.accessToken;
    } catch (error) {
      if (signal?.aborted) throw error;
      return options.accessToken;
    }
  }
  return options.accessToken;
}

function buildRemoteHeaders(
  options: RemoteMcpConnectOptions,
  accessToken: string | undefined,
  extra?: Record<string, string>,
): Record<string, string> {
  const headers: Record<string, string> = { ...options.headers };
  const hasAuthorization = Object.keys(headers).some((key) => key.toLowerCase() === "authorization");
  if (accessToken !== undefined && !hasAuthorization) {
    headers.Authorization = `Bearer ${accessToken}`;
  }
  return { ...headers, ...(extra ?? {}) };
}

async function readJsonRpcFromResponse(
  response: Response,
  expectedId: number,
  signal?: AbortSignal,
  onServerRequest?: ((message: Record<string, unknown>) => void) | undefined,
): Promise<unknown> {
  const contentType = response.headers.get("content-type") ?? "";
  if (contentType.includes("text/event-stream")) {
    if (response.body === null) {
      throw new McpTransportError("Streamable HTTP response had no body.");
    }
    for await (const frame of readSseFrames(response.body, signal)) {
      if (frame.event !== "message" && frame.event !== "") continue;
      const message = parseSseJson(frame.data);
      if (!isRecord(message)) continue;
      if (typeof message.method === "string") {
        if (message.id !== undefined && onServerRequest !== undefined) {
          try {
            onServerRequest(message);
          } catch {
          }
        }
        continue;
      }
      if (message.id !== expectedId) continue;
      if (!("result" in message) && !("error" in message)) continue;
      return message;
    }
    if (signal?.aborted) {
      throw new McpTransportError("Streamable HTTP SSE stream aborted before a JSON-RPC response.");
    }
    throw new McpTransportError("Streamable HTTP SSE stream ended without a JSON-RPC response.");
  }
  const text = await response.text();
  if (text.trim().length === 0) {
    throw new McpTransportError("Streamable HTTP response carried no JSON-RPC payload.");
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new McpTransportError(`Streamable HTTP response was not valid JSON (HTTP ${response.status}).`);
  }
}

export class McpStreamablePostInitializeError extends Error {
  readonly tag = "McpStreamablePostInitializeError" as const;
  override readonly cause?: unknown;

  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause));
    this.name = "McpStreamablePostInitializeError";
    this.cause = cause;
  }
}

const STREAMABLE_DELETE_TIMEOUT_MS = 2_500;

async function connectStreamableHttp(
  options: RemoteMcpConnectOptions,
  signal?: AbortSignal,
): Promise<McpClientConnection> {
  const endpoint = options.url;
  const secretSource: SecretValueSource = {
    secretValues: options.secretValues,
    getSecretValues: options.getSecretValues,
  };
  let sessionId: string | undefined;
  let negotiatedProtocolVersion = MCP_PROTOCOL_VERSION;
  let initializeSucceeded = false;
  let closed = false;
  let lastAccessToken = options.accessToken;
  const closeController = new AbortController();
  const onExternalCloseAbort = () => closeController.abort();
  if (signal !== undefined) {
    if (signal.aborted) closeController.abort();
    else signal.addEventListener("abort", onExternalCloseAbort, { once: true });
  }

  const peer = createJsonRpcPeer({
    send: (message, fail, requestSignal) => {
      if (closed) {
        fail(new McpTransportError("The MCP connection is closed."));
        return;
      }
      const hasId = typeof message.id === "number" || typeof message.id === "string";
      const combined = combineAbortSignals([requestSignal, closeController.signal]);
      void (async () => {
        let response: Response | undefined;
        let failure: Error | undefined;
        let retriedAfterAuth = false;
        for (;;) {
          let accessToken: string | undefined;
          try {
            accessToken = await resolveAccessToken(options, combined);
          } catch (error) {
            fail(error instanceof Error ? error : new McpTransportError(errorMessage(error)));
            return;
          }
          if (accessToken !== undefined) lastAccessToken = accessToken;
          const headers = buildRemoteHeaders(options, accessToken, {
            accept: "application/json, text/event-stream",
            "content-type": "application/json",
            ...(initializeSucceeded ? { "mcp-protocol-version": negotiatedProtocolVersion } : {}),
            ...(sessionId !== undefined ? { "mcp-session-id": sessionId } : {}),
          });
          try {
            response = await fetchSameOriginOrSafeRedirect(fetch, endpoint, {
              method: "POST",
              headers,
              body: JSON.stringify(message),
              ...(combined !== undefined ? { signal: combined } : {}),
            });
          } catch (error) {
            fail(error instanceof Error ? error : new McpTransportError(errorMessage(error)));
            return;
          }
          if (sessionId === undefined) {
            const captured = response.headers.get("mcp-session-id");
            if (captured !== null && captured.length > 0) sessionId = captured;
          }
          if (response.ok) {
            failure = undefined;
            break;
          }
          const failedStatus = response.status;
          const failedHeaders = response.headers;
          await response.body?.cancel().catch(() => undefined);
          response = undefined;
          const challenge = authChallengeFromResponse(failedStatus, failedHeaders);
          if (challenge !== undefined && options.onAuthRejected !== undefined) {
            let recovered = false;
            try {
              recovered = await raceWithAbort(options.onAuthRejected(accessToken, challenge), combined);
            } catch (error) {
              if (combined?.aborted) {
                fail(error instanceof Error ? error : new McpTransportError(errorMessage(error)));
                return;
              }
              recovered = false;
            }
            if (recovered === true && !retriedAfterAuth) {
              retriedAfterAuth = true;
              continue;
            }
          }
          failure =
            challenge ??
            new McpTransportError(`Streamable HTTP request failed with HTTP ${failedStatus}.`);
          break;
        }
        if (failure !== undefined || response === undefined) {
          fail(failure ?? new McpTransportError("Streamable HTTP request failed."));
          return;
        }
        if (!hasId) {
          await response.body?.cancel().catch(() => undefined);
          return;
        }
        if (response.status === 202) {
          return;
        }
        try {
          const payload = await readJsonRpcFromResponse(response, message.id as number, combined, (serverRequest) => {
            peer.handleMessage(serverRequest);
          });
          peer.handleMessage(payload);
        } catch (error) {
          fail(error instanceof Error ? error : new McpTransportError(errorMessage(error)));
        }
      })();
    },
    onClose: async () => {
      closeController.abort();
      if (sessionId !== undefined) {
        const headers = buildRemoteHeaders(options, lastAccessToken, {
          "mcp-session-id": sessionId,
          "mcp-protocol-version": negotiatedProtocolVersion,
        });
        try {
          await fetchSameOriginOrSafeRedirect(fetch, endpoint, {
            method: "DELETE",
            headers,
            signal: AbortSignal.timeout(STREAMABLE_DELETE_TIMEOUT_MS),
          }).then(
            (response) => response.body?.cancel().catch(() => undefined),
            () => undefined,
          );
        } catch {
        }
      }
    },
    scrubErrorText: (text) => scrubSecretText(text, resolveLiveSecretValues(secretSource)),
  });

  let initResult: unknown;
  try {
    initResult = await withMcpTimeout(
      options.startupTimeoutSec,
      "initialize",
      (inner) => peer.request("initialize", { ...INITIALIZE_PARAMS }, inner),
      closeController.signal,
    );
    initializeSucceeded = true;
    if (isRecord(initResult) && typeof initResult.protocolVersion === "string" && initResult.protocolVersion.length > 0) {
      negotiatedProtocolVersion = initResult.protocolVersion;
    }
    peer.notify("notifications/initialized");
    const catalog = await collectServerCatalog(
      peer,
      isRecord(initResult) && isRecord(initResult.capabilities) ? initResult.capabilities : {},
      options.listTimeoutSec,
    ).catch((error: unknown) => {
      throw new McpStreamablePostInitializeError(error);
    });
    return makeConnection({
      peer,
      negotiatedTransport: "streamable-http",
      initResult,
      catalog,
      close: async () => {
        if (closed) return;
        closed = true;
        signal?.removeEventListener("abort", onExternalCloseAbort);
        await peer.close();
      },
      scrubError: (error) => scrubTransportErrorForSource(error, secretSource),
    });
  } catch (error) {
    closed = true;
    signal?.removeEventListener("abort", onExternalCloseAbort);
    closeController.abort();
    await peer.close().catch(() => undefined);
    throw error;
  }
}

function assertSseEndpointSameOrigin(target: string, serverUrl: string): string {
  let resolved: URL;
  let origin: URL;
  try {
    resolved = new URL(target, serverUrl);
    origin = new URL(serverUrl);
  } catch {
    throw new McpTransportError(`SSE endpoint origin mismatch: endpoint "${target}" is not a valid url.`);
  }
  if (
    resolved.origin !== origin.origin ||
    (resolved.protocol !== "http:" && resolved.protocol !== "https:")
  ) {
    throw new McpTransportError(
      `SSE endpoint origin mismatch: endpoint "${resolved.origin}" does not match server origin "${origin.origin}".`,
    );
  }
  return resolved.toString();
}

async function connectLegacySse(
  options: RemoteMcpConnectOptions,
  signal?: AbortSignal,
): Promise<McpClientConnection> {
  const secretSource: SecretValueSource = {
    secretValues: options.secretValues,
    getSecretValues: options.getSecretValues,
  };
  const streamAbort = new AbortController();
  const closeController = new AbortController();
  const onExternalAbort = () => {
    streamAbort.abort();
    closeController.abort();
  };
  if (signal !== undefined) {
    if (signal.aborted) onExternalAbort();
    else signal.addEventListener("abort", onExternalAbort, { once: true });
  }

  const handshakeTimer = setTimeout(() => {
    streamAbort.abort(
      new McpTransportError(`Legacy SSE handshake timeout after ${options.startupTimeoutSec}s`),
    );
  }, Math.max(1, options.startupTimeoutSec) * 1_000);
  handshakeTimer.unref();

  const abortOpeningGet = () => {
    clearTimeout(handshakeTimer);
    signal?.removeEventListener("abort", onExternalAbort);
  };

  const openStream = async (): Promise<Response> => {
    let retriedOpeningGet = false;
    for (;;) {
      let accessToken: string | undefined;
      try {
        accessToken = await resolveAccessToken(options, streamAbort.signal);
      } catch (error) {
        abortOpeningGet();
        if (error instanceof Error) throw error;
        throw new McpTransportError(errorMessage(error));
      }
      let attempt: Response;
      try {
        attempt = await fetchSameOriginOrSafeRedirect(fetch, options.url, {
          method: "GET",
          headers: buildRemoteHeaders(options, accessToken, { accept: "text/event-stream" }),
          signal: streamAbort.signal,
        });
      } catch (error) {
        abortOpeningGet();
        if (error instanceof Error) throw error;
        throw new McpTransportError(errorMessage(error));
      }
      if (attempt.ok) return attempt;
      const failedStatus = attempt.status;
      const failedHeaders = attempt.headers;
      await attempt.body?.cancel().catch(() => undefined);
      const challenge = authChallengeFromResponse(failedStatus, failedHeaders);
      if (challenge !== undefined && options.onAuthRejected !== undefined) {
        let recovered = false;
        try {
          recovered = await raceWithAbort(options.onAuthRejected(accessToken, challenge), streamAbort.signal);
        } catch (error) {
          if (streamAbort.signal.aborted) {
            abortOpeningGet();
            if (error instanceof Error) throw error;
            throw new McpTransportError(errorMessage(error));
          }
          recovered = false;
        }
        if (recovered === true && !retriedOpeningGet) {
          retriedOpeningGet = true;
          continue;
        }
      }
      abortOpeningGet();
      if (challenge !== undefined) throw challenge;
      throw new McpTransportError(`Legacy SSE connection failed with HTTP ${failedStatus}.`);
    }
  };
  const response = await openStream();
  if (response.body === null) {
    clearTimeout(handshakeTimer);
    signal?.removeEventListener("abort", onExternalAbort);
    throw new McpTransportError("Legacy SSE response had no body.");
  }
  const contentType = response.headers.get("content-type") ?? "";
  if (!contentType.includes("text/event-stream")) {
    await response.body.cancel().catch(() => undefined);
    clearTimeout(handshakeTimer);
    signal?.removeEventListener("abort", onExternalAbort);
    throw new McpTransportError(`Legacy SSE endpoint answered with unexpected content-type "${contentType}".`);
  }

  const frames = readSseFrames(response.body, streamAbort.signal);
  const nextFrame = async (): Promise<SseFrame | undefined> => {
    const step = await frames.next();
    return step.done === true ? undefined : step.value;
  };

  let postEndpoint: string;
  const preQueue: SseFrame[] = [];
  for (;;) {
    const frame = await nextFrame();
    if (frame === undefined) {
      clearTimeout(handshakeTimer);
      signal?.removeEventListener("abort", onExternalAbort);
      const reason = streamAbort.signal.reason;
      throw reason instanceof McpTransportError
        ? reason
        : new McpTransportError("Legacy SSE stream ended before the endpoint event.");
    }
    if (frame.event === "endpoint") {
      const target = frame.data.trim();
      if (target.length === 0) {
        clearTimeout(handshakeTimer);
        streamAbort.abort();
        signal?.removeEventListener("abort", onExternalAbort);
        throw new McpTransportError("Legacy SSE endpoint event carried an empty endpoint url.");
      }
      try {
        postEndpoint = assertSseEndpointSameOrigin(target, options.url);
      } catch (error) {
        clearTimeout(handshakeTimer);
        streamAbort.abort();
        signal?.removeEventListener("abort", onExternalAbort);
        throw error;
      }
      break;
    }
    preQueue.push(frame);
  }

  let closedIntentionally = false;
  const notifyUnexpectedDisconnect = (error: McpTransportError) => {
    if (closedIntentionally) {
      peer.failAll(error);
      return;
    }
    peer.failAll(error);
    try {
      options.onDisconnect?.(error);
    } catch {
    }
  };

  const peer = createJsonRpcPeer({
    send: (message, fail, requestSignal) => {
      const combined = combineAbortSignals([requestSignal, closeController.signal]);
      void (async () => {
        let posted: Response | undefined;
        let retriedAfterAuth = false;
        for (;;) {
          let accessToken: string | undefined;
          try {
            accessToken = await resolveAccessToken(options, combined);
          } catch (error) {
            fail(error instanceof Error ? error : new McpTransportError(errorMessage(error)));
            return;
          }
          const headers = buildRemoteHeaders(options, accessToken, { "content-type": "application/json" });
          try {
            posted = await fetchSameOriginOrSafeRedirect(fetch, postEndpoint, {
              method: "POST",
              headers,
              body: JSON.stringify(message),
              ...(combined !== undefined ? { signal: combined } : {}),
            });
          } catch (error) {
            fail(error instanceof Error ? error : new McpTransportError(errorMessage(error)));
            return;
          }
          if (posted.ok) break;
          const failedStatus = posted.status;
          const failedHeaders = posted.headers;
          await posted.body?.cancel().catch(() => undefined);
          posted = undefined;
          const challenge = authChallengeFromResponse(failedStatus, failedHeaders);
          if (challenge !== undefined && options.onAuthRejected !== undefined) {
            let recovered = false;
            try {
              recovered = await raceWithAbort(options.onAuthRejected(accessToken, challenge), combined);
            } catch (error) {
              if (combined?.aborted) {
                fail(error instanceof Error ? error : new McpTransportError(errorMessage(error)));
                return;
              }
              recovered = false;
            }
            if (recovered === true && !retriedAfterAuth) {
              retriedAfterAuth = true;
              continue;
            }
          }
          if (challenge !== undefined) {
            fail(challenge);
          } else {
            fail(new McpTransportError(`Legacy SSE POST failed with HTTP ${failedStatus}.`));
          }
          return;
        }
        if (posted === undefined) {
          fail(new McpTransportError("Legacy SSE POST failed unexpectedly."));
          return;
        }
        await posted.body?.cancel().catch(() => undefined);
      })();
    },
    onClose: async () => {
      streamAbort.abort();
      closeController.abort();
    },
    scrubErrorText: (text) => scrubSecretText(text, resolveLiveSecretValues(secretSource)),
  });

  for (const frame of preQueue) {
    const message = parseSseJson(frame.data);
    if (message !== undefined) peer.handleMessage(message);
  }

  const pump = (async () => {
    for (;;) {
      let frame: SseFrame | undefined;
      try {
        frame = await nextFrame();
      } catch (error) {
        const reason = error instanceof Error ? error : new McpTransportError(errorMessage(error));
        notifyUnexpectedDisconnect(
          new McpTransportError(`The legacy SSE stream read failed: ${reason.message}`),
        );
        return;
      }
      if (frame === undefined) {
        if (streamAbort.signal.aborted) return;
        notifyUnexpectedDisconnect(new McpTransportError("The legacy SSE stream ended unexpectedly."));
        return;
      }
      if (frame.event !== "message" && frame.event !== "") continue;
      const message = parseSseJson(frame.data);
      if (message !== undefined) peer.handleMessage(message);
    }
  })();
  pump.catch(() => undefined);

  try {
    const initResult = await withMcpTimeout(
      options.startupTimeoutSec,
      "initialize",
      (inner) => peer.request("initialize", { ...INITIALIZE_PARAMS }, inner),
      closeController.signal,
    );
    clearTimeout(handshakeTimer);
    peer.notify("notifications/initialized");
    const catalog = await collectServerCatalog(
      peer,
      isRecord(initResult) && isRecord(initResult.capabilities) ? initResult.capabilities : {},
      options.listTimeoutSec,
    );
    return makeConnection({
      peer,
      negotiatedTransport: "sse",
      initResult,
      catalog,
      close: async () => {
        closedIntentionally = true;
        signal?.removeEventListener("abort", onExternalAbort);
        await peer.close();
        streamAbort.abort();
        closeController.abort();
        await pump.catch(() => undefined);
      },
      scrubError: (error) => scrubTransportErrorForSource(error, secretSource),
    });
  } catch (error) {
    clearTimeout(handshakeTimer);
    streamAbort.abort();
    closeController.abort();
    await pump.catch(() => undefined);
    signal?.removeEventListener("abort", onExternalAbort);
    await peer.close().catch(() => undefined);
    throw error;
  }
}

export async function connectRemoteMcpServer(
  options: RemoteMcpConnectOptions,
  signal?: AbortSignal,
): Promise<McpClientConnection> {
  try {
    return await connectRemoteInner(options, signal);
  } catch (error) {
    throw scrubTransportErrorForSource(error, {
      secretValues: options.secretValues,
      getSecretValues: options.getSecretValues,
    });
  }
}

async function connectRemoteInner(
  options: RemoteMcpConnectOptions,
  signal?: AbortSignal,
): Promise<McpClientConnection> {
  if (options.transport === "sse") {
    return connectLegacySse(options, signal);
  }
  try {
    return await connectStreamableHttp(options, signal);
  } catch (streamableError) {
    if (streamableError instanceof McpAuthChallengeError) throw streamableError;
    if (streamableError instanceof McpStreamablePostInitializeError) {
      throw streamableError.cause instanceof Error
        ? streamableError.cause
        : new McpTransportError(errorMessage(streamableError.cause));
    }
    try {
      return await connectLegacySse(options, signal);
    } catch (sseError) {
      if (sseError instanceof McpAuthChallengeError) throw sseError;
      throw new McpTransportError(
        `Streamable HTTP error: ${errorMessage(streamableError)}; SSE error: ${errorMessage(sseError)}`,
      );
    }
  }
}
