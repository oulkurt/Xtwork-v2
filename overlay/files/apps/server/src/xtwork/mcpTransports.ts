// @effect-diagnostics nodeBuiltinImport:off globalTimers:off globalErrorInEffectCatch:off extendsNativeError:off globalFetch:off
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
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
} {
  if (header === null || header === undefined) return {};
  const out: { resourceMetadataUrl?: string; scope?: string } = {};
  const resourceMatch = /resource_metadata\s*=\s*(?:"([^"]+)"|([^\s,]+))/.exec(header);
  const resourceValue = resourceMatch?.[1] ?? resourceMatch?.[2];
  if (typeof resourceValue === "string" && resourceValue.length > 0) {
    out.resourceMetadataUrl = resourceValue;
  }
  const scopeMatch = /(?:^|[\s,])scope\s*=\s*(?:"([^"]+)"|([^\s,]+))/.exec(header);
  const scopeValue = scopeMatch?.[1] ?? scopeMatch?.[2];
  if (typeof scopeValue === "string" && scopeValue.length > 0) {
    out.scope = scopeValue;
  }
  return out;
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
  readonly send: (message: Record<string, unknown>, fail: (error: Error) => void) => void;
  readonly onClose?: () => Promise<void> | void;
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
    if (message.method !== undefined) return;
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
      const text =
        typeof message.error.message === "string" ? message.error.message : "Unknown JSON-RPC error";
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
          options.send({ jsonrpc: "2.0", id, method, ...(params !== undefined ? { params } : {}) }, fail);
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
  const tools = await withMcpTimeout(listTimeoutSec, "listTools", (signal) =>
    collectPaginated(
      (cursor) => peer.request("tools/list", cursor === undefined ? {} : { cursor }, signal),
      (page) => {
        const raw = pickArray("tools")(page);
        return raw?.map(parseToolDescriptor).filter((tool) => tool !== undefined);
      },
    ),
  );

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
}): McpClientConnection {
  const init = isRecord(input.initResult) ? input.initResult : {};
  const serverInfo = isRecord(init.serverInfo) ? init.serverInfo : undefined;
  const capabilities = isRecord(init.capabilities) ? init.capabilities : {};
  const peer = input.peer;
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
      const result = await withMcpTimeout(
        timeoutSec,
        `tools/call ${toolName}`,
        (inner) => peer.request("tools/call", { name: toolName, arguments: args }, inner),
        signal,
      );
      const record = isRecord(result) ? result : {};
      return {
        content: mapToolResultContent(record.content),
        ...(record.structuredContent !== undefined ? { structuredContent: record.structuredContent } : {}),
        isError: record.isError === true,
      };
    },
    async readResource(uri, timeoutSec, signal) {
      const result = await withMcpTimeout(
        timeoutSec,
        `resources/read ${uri}`,
        (inner) => peer.request("resources/read", { uri }, inner),
        signal,
      );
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
  const stderrRing = new StderrRing();
  let child: ChildProcessWithoutNullStreams;
  try {
    child = spawn(options.command, [...options.args], {
      ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
      env: { ...process.env, ...options.env },
      stdio: ["pipe", "pipe", "pipe"],
    });
  } catch (error) {
    throw new McpTransportError(describeSpawnFailure(error, options.command));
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
  let exitDetail: string | undefined;
  child.once("exit", (code, processSignal) => {
    exited = true;
    exitDetail = `MCP server process exited (code ${String(code)}, signal ${String(processSignal)}).`;
    peer.failAll(new McpTransportError(exitDetail, { stderrTail: stderrRing.tail() }));
  });
  child.once("error", (error) => {
    peer.failAll(
      new McpTransportError(describeSpawnFailure(error, options.command), { stderrTail: stderrRing.tail() }),
    );
  });

  const awaitSpawnOutcome = (): Promise<Error | undefined> =>
    new Promise((resolve) => {
      if (child.exitCode !== null || exited) {
        resolve(
          new McpTransportError(exitDetail ?? "MCP server process exited before initialize.", {
            stderrTail: stderrRing.tail(),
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
            stderrTail: stderrRing.tail(),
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
              stderrTail: stderrRing.tail(),
            });
      }
      return peer.request("initialize", { ...INITIALIZE_PARAMS }, signal);
    });
  } catch (error) {
    await peer.close().catch(() => undefined);
    if (error instanceof McpTransportError) {
      throw error.stderrTail === undefined && stderrRing.tail() !== undefined
        ? new McpTransportError(error.message, { rpcErrorCode: error.rpcErrorCode, stderrTail: stderrRing.tail() })
        : error;
    }
    if (error instanceof Error) {
      throw new McpTransportError(error.message, { stderrTail: stderrRing.tail() });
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
      throw new McpTransportError(error.message, { stderrTail: stderrRing.tail() });
    }
    throw error;
  }

  return makeConnection({
    peer,
    negotiatedTransport: "stdio",
    initResult,
    catalog,
    close: () => peer.close(),
  });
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
  readonly startupTimeoutSec: number;
  readonly listTimeoutSec: number;
}

function buildRemoteHeaders(
  options: RemoteMcpConnectOptions,
  extra?: Record<string, string>,
): Record<string, string> {
  const headers: Record<string, string> = { ...options.headers };
  const hasAuthorization = Object.keys(headers).some((key) => key.toLowerCase() === "authorization");
  if (options.accessToken !== undefined && !hasAuthorization) {
    headers.Authorization = `Bearer ${options.accessToken}`;
  }
  return { ...headers, ...(extra ?? {}) };
}

async function readJsonRpcFromResponse(response: Response, expectedId: number): Promise<unknown> {
  const contentType = response.headers.get("content-type") ?? "";
  if (contentType.includes("text/event-stream")) {
    if (response.body === null) {
      throw new McpTransportError("Streamable HTTP response had no body.");
    }
    for await (const frame of readSseFrames(response.body)) {
      if (frame.event !== "message" && frame.event !== "") continue;
      const message = parseSseJson(frame.data);
      if (!isRecord(message)) continue;
      if (message.id !== expectedId) continue;
      if (!("result" in message) && !("error" in message)) continue;
      return message;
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

async function connectStreamableHttp(
  options: RemoteMcpConnectOptions,
  signal?: AbortSignal,
): Promise<McpClientConnection> {
  const endpoint = options.url;
  let sessionId: string | undefined;
  let closed = false;

  const peer = createJsonRpcPeer({
    send: (message, fail) => {
      if (closed) {
        fail(new McpTransportError("The MCP connection is closed."));
        return;
      }
      const hasId = typeof message.id === "number" || typeof message.id === "string";
      const headers = buildRemoteHeaders(options, {
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
        ...(sessionId !== undefined
          ? { "mcp-session-id": sessionId, "mcp-protocol-version": MCP_PROTOCOL_VERSION }
          : {}),
      });
      void (async () => {
        let response: Response;
        try {
          response = await fetch(endpoint, {
            method: "POST",
            headers,
            body: JSON.stringify(message),
            ...(signal !== undefined ? { signal } : {}),
          });
        } catch (error) {
          fail(error instanceof Error ? error : new McpTransportError(errorMessage(error)));
          return;
        }
        if (sessionId === undefined) {
          const captured = response.headers.get("mcp-session-id");
          if (captured !== null && captured.length > 0) sessionId = captured;
        }
        if (!response.ok) {
          await response.body?.cancel().catch(() => undefined);
          const challenge = authChallengeFromResponse(response.status, response.headers);
          if (challenge !== undefined) {
            fail(challenge);
          } else {
            fail(new McpTransportError(`Streamable HTTP request failed with HTTP ${response.status}.`));
          }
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
          const payload = await readJsonRpcFromResponse(response, message.id as number);
          peer.handleMessage(payload);
        } catch (error) {
          fail(error instanceof Error ? error : new McpTransportError(errorMessage(error)));
        }
      })();
    },
    onClose: async () => {
      if (sessionId !== undefined) {
        const headers = buildRemoteHeaders(options, {
          "mcp-session-id": sessionId,
          "mcp-protocol-version": MCP_PROTOCOL_VERSION,
        });
        await fetch(endpoint, { method: "DELETE", headers }).then(
          (response) => response.body?.cancel().catch(() => undefined),
          () => undefined,
        );
      }
    },
  });

  let initResult: unknown;
  try {
    initResult = await withMcpTimeout(
      options.startupTimeoutSec,
      "initialize",
      (inner) => peer.request("initialize", { ...INITIALIZE_PARAMS }, inner),
      signal,
    );
    peer.notify("notifications/initialized");
    const catalog = await collectServerCatalog(
      peer,
      isRecord(initResult) && isRecord(initResult.capabilities) ? initResult.capabilities : {},
      options.listTimeoutSec,
    );
    return makeConnection({
      peer,
      negotiatedTransport: "streamable-http",
      initResult,
      catalog,
      close: async () => {
        if (closed) return;
        closed = true;
        await peer.close();
      },
    });
  } catch (error) {
    closed = true;
    await peer.close().catch(() => undefined);
    throw error;
  }
}

async function connectLegacySse(
  options: RemoteMcpConnectOptions,
  signal?: AbortSignal,
): Promise<McpClientConnection> {
  const streamAbort = new AbortController();
  const onExternalAbort = () => streamAbort.abort();
  if (signal !== undefined) {
    if (signal.aborted) streamAbort.abort();
    else signal.addEventListener("abort", onExternalAbort, { once: true });
  }

  let response: Response;
  try {
    response = await fetch(options.url, {
      method: "GET",
      headers: buildRemoteHeaders(options, { accept: "text/event-stream" }),
      signal: streamAbort.signal,
    });
  } catch (error) {
    signal?.removeEventListener("abort", onExternalAbort);
    if (error instanceof Error) throw error;
    throw new McpTransportError(errorMessage(error));
  }
  if (!response.ok) {
    const challenge = authChallengeFromResponse(response.status, response.headers);
    await response.body?.cancel().catch(() => undefined);
    signal?.removeEventListener("abort", onExternalAbort);
    if (challenge !== undefined) throw challenge;
    throw new McpTransportError(`Legacy SSE connection failed with HTTP ${response.status}.`);
  }
  if (response.body === null) {
    signal?.removeEventListener("abort", onExternalAbort);
    throw new McpTransportError("Legacy SSE response had no body.");
  }
  const contentType = response.headers.get("content-type") ?? "";
  if (!contentType.includes("text/event-stream")) {
    await response.body.cancel().catch(() => undefined);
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
      signal?.removeEventListener("abort", onExternalAbort);
      throw new McpTransportError("Legacy SSE stream ended before the endpoint event.");
    }
    if (frame.event === "endpoint") {
      const target = frame.data.trim();
      if (target.length === 0) {
        signal?.removeEventListener("abort", onExternalAbort);
        throw new McpTransportError("Legacy SSE endpoint event carried an empty endpoint url.");
      }
      postEndpoint = new URL(target, options.url).toString();
      break;
    }
    preQueue.push(frame);
  }

  const peer = createJsonRpcPeer({
    send: (message, fail) => {
      const headers = buildRemoteHeaders(options, { "content-type": "application/json" });
      void (async () => {
        let posted: Response;
        try {
          posted = await fetch(postEndpoint, {
            method: "POST",
            headers,
            body: JSON.stringify(message),
          });
        } catch (error) {
          fail(error instanceof Error ? error : new McpTransportError(errorMessage(error)));
          return;
        }
        if (!posted.ok) {
          await posted.body?.cancel().catch(() => undefined);
          const challenge = authChallengeFromResponse(posted.status, posted.headers);
          if (challenge !== undefined) {
            fail(challenge);
          } else {
            fail(new McpTransportError(`Legacy SSE POST failed with HTTP ${posted.status}.`));
          }
          return;
        }
        await posted.body?.cancel().catch(() => undefined);
      })();
    },
    onClose: async () => {
      streamAbort.abort();
    },
  });

  for (const frame of preQueue) {
    const message = parseSseJson(frame.data);
    if (message !== undefined) peer.handleMessage(message);
  }

  const pump = (async () => {
    for (;;) {
      const frame = await nextFrame();
      if (frame === undefined) {
        peer.failAll(new McpTransportError("The legacy SSE stream ended unexpectedly."));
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
      signal,
    );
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
        await peer.close();
        streamAbort.abort();
        await pump.catch(() => undefined);
        signal?.removeEventListener("abort", onExternalAbort);
      },
    });
  } catch (error) {
    streamAbort.abort();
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
  if (options.transport === "sse") {
    return connectLegacySse(options, signal);
  }
  try {
    return await connectStreamableHttp(options, signal);
  } catch (streamableError) {
    if (streamableError instanceof McpAuthChallengeError) throw streamableError;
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
