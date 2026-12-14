import type {
  XtworkMcpCatalogSnapshot,
  XtworkMcpLocalDetectedServer,
  XtworkMcpLocalImportSource,
  XtworkMcpMarketplaceSnapshot,
  XtworkMcpOAuthState,
  XtworkMcpResourceReadResult,
  XtworkMcpServerInput,
  XtworkMcpServerSnapshot,
  XtworkMcpStreamEvent,
} from "@t3tools/shared/xtworkMcp";
import { formatXtworkError } from "../components/xtwork/xtworkErrorMessages";
import { readDesktopPrimaryBearerToken } from "../environments/primary/desktopAuth";

const MCP_API_BASE = "/api/xtwork/mcp";
const SSE_INITIAL_BACKOFF_MS = 1000;
const SSE_MAX_BACKOFF_MS = 15000;
const SSE_HEALTHY_CONNECTION_MS = 5000;

export type McpApiError = Error & {
  readonly status: number;
  readonly code?: string;
};

export type McpServerMutationResponse = {
  readonly server: XtworkMcpServerSnapshot;
  readonly snapshot: XtworkMcpCatalogSnapshot;
};

export type DeleteMcpServerResponse = {
  readonly deletedId: string;
  readonly snapshot: XtworkMcpCatalogSnapshot;
};

export type ImportMcpServersErrorEntry = {
  readonly name: string;
  readonly error: string;
};

export type ImportMcpServersResponse = {
  readonly importedIds: readonly string[];
  readonly skippedIds: readonly string[];
  readonly errors: readonly ImportMcpServersErrorEntry[];
  readonly snapshot: XtworkMcpCatalogSnapshot;
};

export type McpLocalImportSelection = {
  readonly source: XtworkMcpLocalImportSource;
  readonly name: string;
};

export type McpOAuthStartResponse =
  | { readonly status: "redirect"; readonly authUrl: string; readonly oauth: XtworkMcpOAuthState }
  | { readonly status: "authorized"; readonly oauth: XtworkMcpOAuthState }
  | { readonly status: "error"; readonly error: string; readonly oauth: XtworkMcpOAuthState };

export type McpOAuthCancelResponse = {
  readonly cancelled: boolean;
  readonly oauth: XtworkMcpOAuthState;
};

export type McpOAuthRevokeResponse = {
  readonly revoked: boolean;
  readonly oauth: XtworkMcpOAuthState;
  readonly snapshot: XtworkMcpCatalogSnapshot;
};

export type McpLocalConfigsResponse = {
  readonly detected: readonly XtworkMcpLocalDetectedServer[];
};

export type McpExportResponse = {
  readonly json: string;
  readonly configPath: string;
};

function createMcpApiError(message: string, status: number, code?: string): McpApiError {
  const error = new Error(message) as McpApiError;
  Object.defineProperty(error, "status", { value: status, enumerable: true });
  if (code !== undefined) {
    Object.defineProperty(error, "code", { value: code, enumerable: true });
  }
  return error;
}

export function isMcpApiError(error: unknown): error is McpApiError {
  return error instanceof Error && typeof Reflect.get(error, "status") === "number";
}

export function getMcpErrorMessage(error: unknown, fallback: string): string {
  return formatXtworkError(error, {
    lang: "zh",
    fallback,
  });
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function isConnectionState(value: unknown): boolean {
  const record = asRecord(value);
  return record !== null && typeof record.status === "string";
}

function isServerSnapshot(value: unknown): value is XtworkMcpServerSnapshot {
  const record = asRecord(value);
  return (
    record !== null &&
    asRecord(record.config) !== null &&
    isConnectionState(record.connection) &&
    asRecord(record.oauth) !== null &&
    Array.isArray(record.tools) &&
    Array.isArray(record.resources) &&
    Array.isArray(record.resourceTemplates)
  );
}

function isCatalogSnapshot(value: unknown): value is XtworkMcpCatalogSnapshot {
  const record = asRecord(value);
  return (
    record !== null &&
    Array.isArray(record.servers) &&
    typeof record.configPath === "string" &&
    typeof record.activeToolCount === "number" &&
    typeof record.connectedCount === "number"
  );
}

function unwrapCatalogSnapshot(payload: unknown): XtworkMcpCatalogSnapshot {
  if (isCatalogSnapshot(payload)) {
    return payload;
  }
  const record = asRecord(payload);
  if (record && isCatalogSnapshot(record.snapshot)) {
    return record.snapshot;
  }
  throw createMcpApiError("MCP 服务器目录数据格式异常，请稍后重试。", 502, "INVALID_MCP_SNAPSHOT");
}

function unwrapServerSnapshot(payload: unknown): XtworkMcpServerSnapshot {
  if (isServerSnapshot(payload)) {
    return payload;
  }
  const record = asRecord(payload);
  if (record && isServerSnapshot(record.server)) {
    return record.server;
  }
  throw createMcpApiError("MCP 服务器数据格式异常，请稍后重试。", 502, "INVALID_MCP_SERVER");
}

function unwrapServerMutation(payload: unknown): McpServerMutationResponse {
  const record = asRecord(payload);
  if (record && isServerSnapshot(record.server)) {
    return {
      server: record.server,
      snapshot: unwrapCatalogSnapshot(payload),
    };
  }
  throw createMcpApiError("MCP 服务器响应格式异常，请稍后重试。", 502, "INVALID_MCP_SERVER_MUTATION");
}

function isStreamEvent(value: unknown): value is XtworkMcpStreamEvent {
  const record = asRecord(value);
  if (!record || typeof record.type !== "string" || typeof record.timestamp !== "string") {
    return false;
  }
  if (record.type === "snapshot_updated") {
    return isCatalogSnapshot(record.snapshot);
  }
  if (record.type === "server_updated") {
    return typeof record.serverId === "string" && isServerSnapshot(record.snapshot);
  }
  if (record.type === "oauth_updated") {
    return typeof record.serverId === "string" && asRecord(record.oauth) !== null;
  }
  return false;
}

async function mcpRequest<T>(
  path: string,
  options: {
    readonly method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
    readonly body?: unknown;
    readonly signal?: AbortSignal;
  } = {},
): Promise<T> {
  const token = await readDesktopPrimaryBearerToken();
  const headers: Record<string, string> = {};
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  if (options.body !== undefined) {
    headers["Content-Type"] = "application/json";
  }
  const url = path.length === 0 ? MCP_API_BASE : `${MCP_API_BASE}/${path}`;
  const response = await fetch(url, {
    method: options.method ?? "GET",
    headers,
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
  });
  const rawPayload = await response.json().catch(() => null);
  const record = asRecord(rawPayload);
  if (!response.ok) {
    const rawMessage =
      record && typeof record.error === "string" && record.error.trim().length > 0
        ? record.error.trim()
        : `请求失败 (HTTP ${response.status})`;
    const message = formatXtworkError(rawMessage, { lang: "zh" });
    const code =
      record && typeof record.code === "string" && record.code.trim().length > 0
        ? record.code.trim()
        : undefined;
    throw createMcpApiError(message, response.status, code);
  }
  return rawPayload as T;
}

function serverPath(id: string, suffix?: string): string {
  const base = `servers/${encodeURIComponent(id)}`;
  return suffix !== undefined && suffix.length > 0 ? `${base}/${suffix}` : base;
}

export async function fetchMcpCatalog(signal?: AbortSignal): Promise<XtworkMcpCatalogSnapshot> {
  const payload = await mcpRequest<unknown>("", signal ? { signal } : {});
  return unwrapCatalogSnapshot(payload);
}

export async function fetchMcpServer(
  id: string,
  signal?: AbortSignal,
): Promise<XtworkMcpServerSnapshot> {
  const payload = await mcpRequest<unknown>(serverPath(id), signal ? { signal } : {});
  return unwrapServerSnapshot(payload);
}

export async function createMcpServer(
  input: XtworkMcpServerInput,
): Promise<McpServerMutationResponse> {
  const payload = await mcpRequest<unknown>("servers", {
    method: "POST",
    body: input,
  });
  return unwrapServerMutation(payload);
}

function unwrapImportResponse(payload: Record<string, unknown>): ImportMcpServersResponse {
  const importedIds = Array.isArray(payload.importedIds)
    ? payload.importedIds.filter((entry): entry is string => typeof entry === "string")
    : [];
  const skippedIds = Array.isArray(payload.skippedIds)
    ? payload.skippedIds.filter((entry): entry is string => typeof entry === "string")
    : [];
  const errors = Array.isArray(payload.errors)
    ? payload.errors
        .map((entry) => asRecord(entry))
        .filter(
          (entry): entry is Record<string, unknown> =>
            entry !== null && typeof entry.name === "string" && typeof entry.error === "string",
        )
        .map((entry) => ({ name: entry.name as string, error: entry.error as string }))
    : [];
  return {
    importedIds,
    skippedIds,
    errors,
    snapshot: unwrapCatalogSnapshot(payload),
  };
}

export async function importMcpServers(
  servers: readonly XtworkMcpServerInput[],
  overwrite?: boolean,
): Promise<ImportMcpServersResponse> {
  const payload = await mcpRequest<Record<string, unknown>>("servers/import", {
    method: "POST",
    body: {
      servers: [...servers],
      ...(overwrite === true ? { overwrite: true } : {}),
    },
  });
  return unwrapImportResponse(payload);
}

export async function importLocalMcpConfigs(
  localSelections: readonly McpLocalImportSelection[],
  overwrite?: boolean,
): Promise<ImportMcpServersResponse> {
  const payload = await mcpRequest<Record<string, unknown>>("servers/import", {
    method: "POST",
    body: {
      localSelections: localSelections.map((selection) => ({
        source: selection.source,
        name: selection.name,
      })),
      ...(overwrite === true ? { overwrite: true } : {}),
    },
  });
  return unwrapImportResponse(payload);
}

export async function updateMcpServer(
  id: string,
  input: XtworkMcpServerInput,
): Promise<McpServerMutationResponse> {
  const payload = await mcpRequest<unknown>(serverPath(id), {
    method: "PUT",
    body: input,
  });
  return unwrapServerMutation(payload);
}

export async function deleteMcpServer(id: string): Promise<DeleteMcpServerResponse> {
  const payload = await mcpRequest<Record<string, unknown>>(serverPath(id), {
    method: "DELETE",
  });
  const deletedId =
    typeof payload.deletedId === "string" && payload.deletedId.trim().length > 0
      ? payload.deletedId
      : id;
  return {
    deletedId,
    snapshot: unwrapCatalogSnapshot(payload),
  };
}

export async function reconnectMcpServer(id: string): Promise<McpServerMutationResponse> {
  const payload = await mcpRequest<unknown>(serverPath(id, "reconnect"), {
    method: "POST",
  });
  return unwrapServerMutation(payload);
}

export async function refreshMcpCatalog(): Promise<XtworkMcpCatalogSnapshot> {
  const payload = await mcpRequest<unknown>("refresh", {
    method: "POST",
  });
  return unwrapCatalogSnapshot(payload);
}

export async function toggleMcpTool(
  id: string,
  toolName: string,
  enabled: boolean,
): Promise<McpServerMutationResponse> {
  const payload = await mcpRequest<unknown>(serverPath(id, "tools"), {
    method: "PATCH",
    body: { toolName, enabled },
  });
  return unwrapServerMutation(payload);
}

export async function readMcpResource(
  id: string,
  uri: string,
  signal?: AbortSignal,
): Promise<XtworkMcpResourceReadResult> {
  const payload = await mcpRequest<unknown>(serverPath(id, "resources/read"), {
    method: "POST",
    body: { uri },
    ...(signal ? { signal } : {}),
  });
  const record = asRecord(payload);
  if (
    record !== null &&
    typeof record.uri === "string" &&
    (record.kind === "text" || record.kind === "blob")
  ) {
    return payload as XtworkMcpResourceReadResult;
  }
  throw createMcpApiError("资源内容响应格式异常。", 502, "INVALID_MCP_RESOURCE");
}

export async function fetchMcpOAuthStatus(
  id: string,
  signal?: AbortSignal,
): Promise<XtworkMcpOAuthState> {
  const payload = await mcpRequest<unknown>(serverPath(id, "oauth/status"), signal ? { signal } : {});
  const record = asRecord(payload);
  if (record !== null && typeof record.status === "string") {
    return payload as XtworkMcpOAuthState;
  }
  throw createMcpApiError("授权状态响应格式异常。", 502, "INVALID_MCP_OAUTH_STATUS");
}

export async function startMcpOAuth(
  id: string,
  serverUrl?: string,
): Promise<McpOAuthStartResponse> {
  const payload = await mcpRequest<Record<string, unknown>>(serverPath(id, "oauth/start"), {
    method: "POST",
    body: serverUrl !== undefined ? { serverUrl } : {},
  });
  const status = payload.status;
  const record = asRecord(payload.oauth);
  if ((status === "redirect" || status === "authorized" || status === "error") && record !== null) {
    return payload as unknown as McpOAuthStartResponse;
  }
  throw createMcpApiError("授权启动响应格式异常。", 502, "INVALID_MCP_OAUTH_START");
}

export async function cancelMcpOAuth(id: string): Promise<McpOAuthCancelResponse> {
  const payload = await mcpRequest<Record<string, unknown>>(serverPath(id, "oauth/cancel"), {
    method: "POST",
  });
  const record = asRecord(payload.oauth);
  return {
    cancelled: payload.cancelled === true,
    oauth: record !== null ? (payload.oauth as XtworkMcpOAuthState) : { status: "no_auth" },
  };
}

export async function revokeMcpOAuth(id: string): Promise<McpOAuthRevokeResponse> {
  const payload = await mcpRequest<Record<string, unknown>>(serverPath(id, "oauth"), {
    method: "DELETE",
  });
  const record = asRecord(payload.oauth);
  return {
    revoked: payload.revoked === true,
    oauth: record !== null ? (payload.oauth as XtworkMcpOAuthState) : { status: "no_auth" },
    snapshot: unwrapCatalogSnapshot(payload),
  };
}

export async function fetchMcpMarketplace(
  refresh?: boolean,
  signal?: AbortSignal,
): Promise<XtworkMcpMarketplaceSnapshot> {
  const query = refresh === true ? "?refresh=1" : "";
  const payload = await mcpRequest<Record<string, unknown>>(
    `marketplace${query}`,
    signal ? { signal } : {},
  );
  const servers = Array.isArray(payload.servers) ? payload.servers : [];
  return {
    servers: servers as XtworkMcpMarketplaceSnapshot["servers"],
    lastUpdated: typeof payload.lastUpdated === "string" ? payload.lastUpdated : "",
    ...(payload.stale === true ? { stale: true } : {}),
    ...(typeof payload.error === "string" ? { error: payload.error } : {}),
  };
}

export async function fetchLocalMcpConfigs(
  signal?: AbortSignal,
): Promise<McpLocalConfigsResponse> {
  const payload = await mcpRequest<Record<string, unknown>>(
    "local-configs",
    signal ? { signal } : {},
  );
  const detected = Array.isArray(payload.detected) ? payload.detected : [];
  return {
    detected: detected as readonly XtworkMcpLocalDetectedServer[],
  };
}

export async function exportMcpConfig(signal?: AbortSignal): Promise<McpExportResponse> {
  const payload = await mcpRequest<Record<string, unknown>>("export", signal ? { signal } : {});
  if (typeof payload.json !== "string") {
    throw createMcpApiError("导出配置响应格式异常。", 502, "INVALID_MCP_EXPORT");
  }
  return {
    json: payload.json,
    configPath: typeof payload.configPath === "string" ? payload.configPath : "",
  };
}

function extractSseDataPayload(frame: string): string | null {
  const dataLines: string[] = [];
  for (const rawLine of frame.split("\n")) {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (line.length === 0 || line.startsWith(":")) continue;
    if (line.startsWith("data:")) {
      const value = line.slice(5);
      dataLines.push(value.startsWith(" ") ? value.slice(1) : value);
    }
  }
  if (dataLines.length === 0) return null;
  return dataLines.join("\n");
}

function dispatchSseFrame(frame: string, onEvent: (event: XtworkMcpStreamEvent) => void): void {
  const rawData = extractSseDataPayload(frame);
  if (!rawData) return;
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawData);
  } catch {
    return;
  }
  if (!isStreamEvent(parsed)) return;
  try {
    onEvent(parsed);
  } catch {
    return;
  }
}

function consumeSseBuffer(
  buffer: string,
  onEvent: (event: XtworkMcpStreamEvent) => void,
  flushAll = false,
): string {
  const normalized = buffer.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const frames = normalized.split("\n\n");
  if (flushAll) {
    for (const frame of frames) {
      if (frame.trim().length > 0) {
        dispatchSseFrame(frame, onEvent);
      }
    }
    return "";
  }
  const remainder = frames.pop() ?? "";
  for (const frame of frames) {
    if (frame.trim().length > 0) {
      dispatchSseFrame(frame, onEvent);
    }
  }
  return remainder;
}

export function subscribeMcpEvents(
  onEvent: (event: XtworkMcpStreamEvent) => void,
  options?: { readonly onReconnect?: () => void },
): () => void {
  let closed = false;
  let activeController: AbortController | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let reconnectAttempt = 0;
  let everConnected = false;

  const scheduleReconnect = () => {
    if (closed) return;
    const delay = Math.min(SSE_MAX_BACKOFF_MS, SSE_INITIAL_BACKOFF_MS * Math.pow(2, reconnectAttempt));
    reconnectAttempt += 1;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      void connect();
    }, delay);
  };

  const connect = async () => {
    if (closed) return;
    const controller = new AbortController();
    activeController = controller;
    const startedAt = Date.now();

    try {
      const token = await readDesktopPrimaryBearerToken();
      if (closed || controller.signal.aborted) return;

      const headers: Record<string, string> = {
        Accept: "text/event-stream",
      };
      if (token) {
        headers.Authorization = `Bearer ${token}`;
      }

      const response = await fetch(`${MCP_API_BASE}/events`, {
        method: "GET",
        headers,
        signal: controller.signal,
      });

      if (closed || controller.signal.aborted) return;
      if (!response.ok) {
        scheduleReconnect();
        return;
      }

      const isReconnect = everConnected || reconnectAttempt > 0;
      everConnected = true;
      if (isReconnect && options?.onReconnect !== undefined) {
        try {
          options.onReconnect();
        } catch {}
      }

      const contentType = response.headers.get("content-type") ?? "";
      if (response.body && typeof response.body.getReader === "function") {
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        try {
          while (!closed && !controller.signal.aborted) {
            const chunk = await reader.read();
            if (chunk.done) break;
            if (chunk.value) {
              buffer += decoder.decode(chunk.value, { stream: true });
              buffer = consumeSseBuffer(buffer, onEvent, false);
            }
          }
          buffer += decoder.decode();
          if (!closed && !controller.signal.aborted && buffer.trim().length > 0) {
            consumeSseBuffer(buffer, onEvent, true);
          }
        } finally {
          reader.releaseLock();
        }
      } else if (contentType.includes("text/event-stream")) {
        const text = await response.text();
        if (!closed && !controller.signal.aborted && text.trim().length > 0) {
          consumeSseBuffer(text, onEvent, true);
        }
      }

      if (Date.now() - startedAt >= SSE_HEALTHY_CONNECTION_MS) {
        reconnectAttempt = 0;
      }
      scheduleReconnect();
    } catch {
      if (closed || controller.signal.aborted) return;
      scheduleReconnect();
    } finally {
      if (activeController === controller) {
        activeController = null;
      }
    }
  };

  void connect();

  return () => {
    closed = true;
    if (reconnectTimer !== null) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    if (activeController !== null) {
      activeController.abort();
      activeController = null;
    }
  };
}
