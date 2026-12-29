// @effect-diagnostics nodeBuiltinImport:off globalTimers:off extendsNativeError:off - owns a Node child and its JSONL pipes.
import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";
import type * as NodeStream from "node:stream";
import type * as Schema from "effect/Schema";
import type { ToolJson } from "effect/ai/McpSchema";
import type { PluginBroker } from "../xtwork/pluginBroker.ts";

export interface PluginTool {
  readonly name: string;
  readonly title: string;
  readonly description: string;
  readonly confirm?: boolean;
  readonly readOnly?: boolean;
  readonly surface?: "chip";
  readonly inputSchema: ToolJson;
}

export interface PluginToolDetail {
  readonly name: string;
  readonly title: string;
  readonly description: string;
  readonly confirm?: boolean;
  readonly readOnly?: boolean;
  readonly surface?: "chip";
}

export interface PluginViewDescriptor {
  readonly id: string;
  readonly title: string;
  readonly shortTitle?: string;
  readonly placement: string;
  readonly defaultSurface?: "modal" | "right-panel";
  readonly entry: string;
}

export interface PluginContextKind {
  readonly kind: string;
  readonly label: string;
  readonly mentionable: boolean;
}

export interface PluginSnapshot {
  readonly permissionKey?: string;
  readonly pluginId: string;
  readonly name: string;
  readonly version: string;
  readonly description?: string;
  readonly icon?: string;
  readonly kind: string;
  readonly source: string;
  readonly revision?: string;
  readonly enabled: boolean;
  readonly state: string;
  readonly capabilities: ReadonlyArray<string>;
  readonly grantedCapabilities: ReadonlyArray<string>;
  readonly pendingCapabilities: ReadonlyArray<string>;
  readonly folderPath?: string;
  readonly tools: ReadonlyArray<string>;
  readonly toolDetails?: ReadonlyArray<PluginToolDetail>;
  readonly view: boolean;
  readonly views?: ReadonlyArray<PluginViewDescriptor>;
  readonly contextKinds?: ReadonlyArray<PluginContextKind>;
  readonly theme?: unknown;
  readonly error?: string;
}

export interface PluginAuditRecord {
  readonly ts: string;
  readonly pluginId: string;
  readonly kind: string;
  readonly name: string;
  readonly threadId?: string;
  readonly ok: boolean;
  readonly error?: string;
  readonly summary?: string;
}

export interface PluginViewAsset {
  readonly contentType: string;
  readonly bodyBase64: string;
}

export interface PluginContextItem {
  readonly pluginId: string;
  readonly kind: string;
  readonly id: string;
  readonly label: string;
  readonly description: string;
  readonly meta?: Readonly<Record<string, unknown>>;
}

export interface PluginContextResolved {
  readonly pluginId: string;
  readonly kind: string;
  readonly id: string;
  readonly label: string;
  readonly payload: Readonly<Record<string, unknown>>;
}

export type PluginHostEventListener = (event: string, payload: unknown) => void;

export class PluginHostRpcError extends Error {
  readonly code: string | undefined;
  readonly details: Readonly<Record<string, unknown>> | undefined;
  readonly retryable: boolean | undefined;
  readonly recovery: string | undefined;

  constructor(
    message: string,
    options?: {
      readonly code?: string | undefined;
      readonly details?: Readonly<Record<string, unknown>> | undefined;
      readonly retryable?: boolean | undefined;
      readonly recovery?: string | undefined;
    },
  ) {
    super(message);
    this.name = "PluginHostRpcError";
    this.code = options?.code;
    this.details = options?.details;
    this.retryable = options?.retryable;
    this.recovery = options?.recovery;
  }
}

type Request = {
  readonly resolve: (result: unknown) => void;
  readonly reject: (error: Error) => void;
};

type Connection = {
  readonly child: NodeChildProcess.ChildProcessByStdio<NodeStream.Writable, NodeStream.Readable, null>;
  readonly pending: Map<number, Request>;
  readonly exited: Promise<void>;
  readonly controller: AbortController;
};

export type HostOptions = {
  readonly executable: string;
  readonly pluginsDir: string;
  readonly dataDir: string;
  readonly disabled: string;
  readonly broker?: PluginBroker;
};

const REQUEST_TIMEOUT_MS = 45_000;
const MAX_PENDING_REQUESTS = 64;

export const isPluginToolName = (name: string) => /^[a-z][a-z0-9_]*__[a-z][a-z0-9_]*$/u.test(name);

export const pluginHostOptions = (stateDir: string): HostOptions | undefined => {
  const executable = process.env.XTWORK_PLUGIN_HOST_BIN;
  if (!executable) return undefined;
  const pluginsDir = process.env.XTWORK_PLUGINS_DIR;
  const dataDir = process.env.XTWORK_PLUGIN_DATA_DIR || NodePath.join(stateDir, "plugins");
  if (!pluginsDir || ![executable, pluginsDir, dataDir].every(NodePath.isAbsolute)) {
    throw new Error(
      "Xtwork plugin host requires absolute XTWORK_PLUGIN_HOST_BIN and XTWORK_PLUGINS_DIR paths.",
    );
  }
  return { executable, pluginsDir, dataDir, disabled: process.env.XTWORK_PLUGINS_DISABLED ?? "" };
};

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isTool = (value: unknown): value is PluginTool =>
  isRecord(value) &&
  typeof value.name === "string" &&
  isPluginToolName(value.name) &&
  typeof value.title === "string" &&
  typeof value.description === "string" &&
  isRecord(value.inputSchema) &&
  value.inputSchema.type === "object" &&
  (value.confirm === undefined || typeof value.confirm === "boolean") &&
  (value.readOnly === undefined || typeof value.readOnly === "boolean") &&
  (value.surface === undefined || value.surface === "chip");

export class XtworkPluginHost {
  private connection: Connection | undefined;
  private stopped = Promise.resolve();
  private nextId = 0;
  private closed = false;
  private readonly eventListeners = new Set<PluginHostEventListener>();
  private readonly options: HostOptions;

  constructor(options: HostOptions) {
    this.options = options;
  }

  onEvent(listener: PluginHostEventListener): () => void {
    this.eventListeners.add(listener);
    return () => {
      this.eventListeners.delete(listener);
    };
  }

  async listPlugins(signal: AbortSignal): Promise<ReadonlyArray<PluginSnapshot>> {
    const result = await this.request("plugins.list", {}, signal);
    if (!Array.isArray(result)) {
      throw new Error("The plugin host returned an invalid plugin list.");
    }
    return result as ReadonlyArray<PluginSnapshot>;
  }

  async setPluginEnabled(
    pluginId: string,
    enabled: boolean,
    approveCapabilities: boolean,
    signal: AbortSignal,
    permissionKey?: string,
  ): Promise<PluginSnapshot> {
    const result = await this.request(
      "plugins.setEnabled",
      { pluginId, enabled, approveCapabilities, permissionKey },
      signal,
    );
    if (!isRecord(result)) {
      throw new Error("The plugin host returned an invalid plugin snapshot.");
    }
    return result as unknown as PluginSnapshot;
  }

  async setPluginFolder(
    pluginId: string,
    folderPath: string,
    signal: AbortSignal,
  ): Promise<PluginSnapshot> {
    const result = await this.request("plugins.setFolder", { pluginId, folderPath }, signal);
    if (!isRecord(result)) {
      throw new Error("The plugin host returned an invalid plugin snapshot.");
    }
    return result as unknown as PluginSnapshot;
  }

  async installPlugin(
    sourceDir: string,
    approveCapabilities: boolean,
    signal: AbortSignal,
  ): Promise<PluginSnapshot> {
    const result = await this.request(
      "plugins.install",
      { sourceDir, approveCapabilities },
      signal,
    );
    if (!isRecord(result)) {
      throw new Error("The plugin host returned an invalid plugin snapshot.");
    }
    return result as unknown as PluginSnapshot;
  }

  async reloadPlugin(pluginId: string, signal: AbortSignal): Promise<PluginSnapshot> {
    const result = await this.request("plugins.reload", { pluginId }, signal);
    if (!isRecord(result)) {
      throw new Error("The plugin host returned an invalid plugin snapshot.");
    }
    return result as unknown as PluginSnapshot;
  }

  async uninstallPlugin(
    pluginId: string,
    deleteData: boolean,
    signal: AbortSignal,
  ): Promise<{ readonly uninstalled: boolean }> {
    const result = await this.request("plugins.uninstall", { pluginId, deleteData }, signal);
    if (!isRecord(result) || typeof result.uninstalled !== "boolean") {
      throw new Error("The plugin host returned an invalid uninstall response.");
    }
    return { uninstalled: result.uninstalled };
  }

  async auditPlugins(
    pluginId: string | undefined,
    limit: number | undefined,
    signal: AbortSignal,
  ): Promise<ReadonlyArray<PluginAuditRecord>> {
    const result = await this.request(
      "plugins.audit",
      {
        ...(pluginId !== undefined ? { pluginId } : {}),
        ...(limit !== undefined ? { limit } : {}),
      },
      signal,
    );
    if (!Array.isArray(result)) {
      throw new Error("The plugin host returned an invalid audit log.");
    }
    return result as ReadonlyArray<PluginAuditRecord>;
  }

  async list(signal: AbortSignal): Promise<ReadonlyArray<PluginTool>> {
    const tools = await this.request("tools.list", {}, signal);
    if (!Array.isArray(tools) || !tools.every(isTool)) {
      throw new Error("The plugin host returned an invalid tool catalog.");
    }
    return tools;
  }

  invoke(
    name: string,
    input: Schema.Json,
    context: {
      readonly threadId: string;
      readonly operationKey: string | undefined;
      readonly scope?: string;
    },
    signal: AbortSignal,
    approved = false,
  ) {
    return this.request("tools.invoke", { name, input, context, approved }, signal);
  }

  callView(
    nameOrTarget: string | { readonly pluginId: string; readonly method: string },
    input: Schema.Json,
    signal: AbortSignal,
  ) {
    const params =
      typeof nameOrTarget === "string"
        ? { name: nameOrTarget, input }
        : { pluginId: nameOrTarget.pluginId, method: nameOrTarget.method, input };
    return this.request("views.call", params, signal);
  }

  async getViewAsset(
    pluginId: string,
    viewId: string,
    assetPath: string | undefined,
    signal: AbortSignal,
  ): Promise<PluginViewAsset> {
    const result = await this.request(
      "views.asset",
      {
        pluginId,
        viewId,
        ...(assetPath !== undefined ? { assetPath } : {}),
      },
      signal,
    );
    if (
      !isRecord(result) ||
      typeof result.contentType !== "string" ||
      typeof result.bodyBase64 !== "string"
    ) {
      throw new Error("The plugin host returned an invalid view asset.");
    }
    return {
      contentType: result.contentType,
      bodyBase64: result.bodyBase64,
    };
  }

  async searchContext(
    params: {
      readonly pluginId?: string;
      readonly kind?: string;
      readonly query: string;
      readonly limit?: number;
    },
    signal: AbortSignal,
  ): Promise<ReadonlyArray<PluginContextItem>> {
    const result = await this.request("context.search", params, signal);
    if (!Array.isArray(result)) {
      throw new Error("The plugin host returned invalid context search results.");
    }
    return result as ReadonlyArray<PluginContextItem>;
  }

  async resolveContext(
    params: {
      readonly pluginId: string;
      readonly kind: string;
      readonly id: string;
    },
    signal: AbortSignal,
  ): Promise<PluginContextResolved> {
    const result = await this.request("context.resolve", params, signal);
    if (!isRecord(result) || !isRecord(result.payload)) {
      throw new Error("The plugin host returned an invalid resolved context item.");
    }
    return result as unknown as PluginContextResolved;
  }

  async suggestContext(
    params: {
      readonly pluginId?: string;
      readonly text: string;
    },
    signal: AbortSignal,
  ): Promise<ReadonlyArray<PluginContextItem>> {
    const result = await this.request("context.suggest", params, signal);
    if (!Array.isArray(result)) {
      throw new Error("The plugin host returned invalid context suggestions.");
    }
    return result as ReadonlyArray<PluginContextItem>;
  }

  async close() {
    this.closed = true;
    if (this.connection !== undefined) {
      this.disconnect(this.connection, new Error("The plugin host stopped."));
    }
    await this.stopped;
  }

  private emitEvent(event: string, payload: unknown): void {
    for (const listener of [...this.eventListeners]) {
      try {
        listener(event, payload);
      } catch {}
    }
  }

  private start(): Connection {
    const { executable, pluginsDir, dataDir, disabled } = this.options;
    const child = NodeChildProcess.spawn(
      executable,
      [
        "serve",
        "--plugins-dir",
        pluginsDir,
        "--data-dir",
        dataDir,
        "--disabled",
        disabled,
        "--time-zone",
        Intl.DateTimeFormat().resolvedOptions().timeZone,
      ],
      { env: {}, stdio: ["pipe", "pipe", "inherit"], windowsHide: true },
    );
    const exited = new Promise<void>((resolve) => child.once("close", () => resolve()));
    const connection = {
      child,
      pending: new Map<number, Request>(),
      exited,
      controller: new AbortController(),
    };
    this.connection = connection;
    child.on("error", (error) => this.disconnect(connection, error));
    child.once("close", () => this.disconnect(connection, new Error("The plugin host exited.")));
    child.stdin.on("error", (error) => this.disconnect(connection, error));
    NodeReadline.createInterface({ input: child.stdout, crlfDelay: Infinity }).on("line", (line) => {
      try {
        const message: unknown = JSON.parse(line);
        if (!isRecord(message)) {
          throw new Error("The plugin host returned an invalid message.");
        }
        if (typeof message.brokerId === "number") {
          void this.answerBroker(connection, message);
          return;
        }
        if (typeof message.event === "string" && (message.id === undefined || message.id === null)) {
          this.emitEvent(message.event, message.payload);
          return;
        }
        if (typeof message.id !== "number") {
          throw new Error("The plugin host returned an invalid response.");
        }
        const pending = connection.pending.get(message.id);
        if (pending === undefined) return;
        if (isRecord(message.error) && typeof message.error.message === "string") {
          pending.reject(
            new PluginHostRpcError(message.error.message, {
              code: typeof message.error.code === "string" ? message.error.code : undefined,
              details: isRecord(message.error.details) ? message.error.details : undefined,
              retryable:
                typeof message.error.retryable === "boolean" ? message.error.retryable : undefined,
              recovery:
                typeof message.error.recovery === "string" ? message.error.recovery : undefined,
            }),
          );
        } else if ("result" in message) {
          pending.resolve(message.result);
        } else {
          throw new Error("The plugin host returned an empty response.");
        }
      } catch (error) {
        this.disconnect(connection, error instanceof Error ? error : new Error(String(error)));
      }
    });
    return connection;
  }

  private async answerBroker(connection: Connection, message: Record<string, unknown>) {
    const signal = connection.controller.signal;
    if (signal.aborted) return;
    const brokerId = message.brokerId;
    let body: string;
    try {
      const reply = await this.options.broker?.(message, signal);
      body = JSON.stringify({ brokerId, ...(reply ?? { failure: "broker_unavailable" }) });
    } catch {
      body = JSON.stringify({ brokerId, failure: "broker_failed" });
    }
    if (!signal.aborted) connection.child.stdin.write(body + "\n");
  }

  private async request(method: string, params: unknown, signal: AbortSignal): Promise<unknown> {
    await this.stopped;
    if (this.closed) throw new Error("The plugin host stopped.");
    if (signal.aborted) throw new Error("The plugin call was canceled.");
    const connection = this.connection ?? this.start();
    if (connection.pending.size >= MAX_PENDING_REQUESTS) {
      throw new Error("The plugin host is busy.");
    }
    const id = ++this.nextId;
    const line = `${JSON.stringify({ id, method, params })}\n`;
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        cleanup();
        reject(new Error("The plugin call was canceled."));
      };
      const cleanup = () => {
        clearTimeout(timer);
        connection.pending.delete(id);
        signal.removeEventListener("abort", onAbort);
      };
      const timer = setTimeout(
        () => this.disconnect(connection, new Error("The plugin host timed out.")),
        REQUEST_TIMEOUT_MS,
      );
      signal.addEventListener("abort", onAbort, { once: true });
      connection.pending.set(id, {
        resolve: (value) => {
          cleanup();
          resolve(value);
        },
        reject: (error) => {
          cleanup();
          reject(error);
        },
      });
      connection.child.stdin.write(line);
    });
  }

  private disconnect(connection: Connection, error: Error) {
    if (this.connection === connection) {
      this.connection = undefined;
      this.stopped = connection.exited;
    }
    connection.controller.abort();
    connection.child.stdin.destroy();
    connection.child.kill();
    for (const pending of connection.pending.values()) pending.reject(error);
  }
}
