import { readDesktopPrimaryBearerToken } from "../../environments/primary/desktopAuth";

export const pluginsChangedEvent = "xtwork:plugins-changed";
export const openPluginPanelEvent = "xtwork:open-plugin-panel";
export const pluginViewsNotifyEvent = "xtwork:plugin-views-notify";
export const pluginInsertContextEvent = "xtwork:plugin-insert-context";
export const toggleTodoDockEvent = "xtwork:toggle-todo-dock";

export type PluginOpenSurface = "auto" | "modal" | "right-panel";

export interface PluginInsertContextDetail {
  readonly pluginId: string;
  readonly kind: string;
  readonly id: string;
  readonly label: string;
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

export interface PluginThemeManifest {
  readonly id: string;
  readonly tokens: Readonly<Record<string, string>>;
}

interface PluginServiceAccess {
  readonly pluginId: string;
  readonly method: string;
}

export interface PluginPermissions {
  readonly httpOrigins?: readonly string[];
  readonly externalOrigins?: readonly string[];
  readonly channel?: { readonly baseUrl: string; readonly models: readonly string[] };
  readonly provides?: readonly PluginServiceAccess[];
  readonly uses?: readonly PluginServiceAccess[];
}

export interface PluginSnapshot {
  readonly permissions?: PluginPermissions;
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
  readonly theme?: PluginThemeManifest;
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

export interface PluginApprovalRequest {
  readonly id: string;
  readonly threadId: string;
  readonly runId?: string;
  readonly pluginId: string;
  readonly toolName: string;
  readonly inputSummary: string;
  readonly input: unknown;
  readonly createdAt: string;
}

export interface PluginDiagnostic {
  readonly file: string;
  readonly pointer: string;
  readonly message: string;
}

export interface PluginSseEvent {
  readonly event: string;
  readonly data: unknown;
}

export interface PluginApiError extends Error {
  readonly status: number;
  readonly code: string | undefined;
  readonly details: Readonly<Record<string, unknown>> | undefined;
}

function createPluginApiError(
  message: string,
  status: number,
  code?: string,
  details?: Readonly<Record<string, unknown>>,
): PluginApiError {
  return Object.assign(new Error(message), {
    name: "PluginApiError",
    status,
    code,
    details,
  });
}

function isPluginApiError(error: unknown): error is PluginApiError {
  return error instanceof Error && error.name === "PluginApiError" && "status" in error;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function extractPendingCapabilities(error: unknown): ReadonlyArray<string> {
  if (!isPluginApiError(error)) return [];
  const raw = error.details?.pendingCapabilities;
  return Array.isArray(raw) ? raw.filter((item): item is string => typeof item === "string") : [];
}

export function extractPermissionScope(error: unknown) {
  if (!isPluginApiError(error)) return undefined;
  const details = error.details;
  if (typeof details?.permissionKey !== "string" || !isRecord(details.permissions)) return undefined;
  return { key: details.permissionKey, permissions: details.permissions as PluginPermissions };
}

export function extractPluginDiagnostics(error: unknown): ReadonlyArray<PluginDiagnostic> {
  if (!isPluginApiError(error)) return [];
  const raw = error.details?.diagnostics;
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((entry) =>
    isRecord(entry) && typeof entry.message === "string"
      ? [
          {
            file: typeof entry.file === "string" ? entry.file : "",
            pointer: typeof entry.pointer === "string" ? entry.pointer : "",
            message: entry.message,
          },
        ]
      : [],
  );
}

export function dispatchPluginsChanged(plugins?: ReadonlyArray<PluginSnapshot>): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(
    new CustomEvent(pluginsChangedEvent, {
      detail: plugins !== undefined ? { plugins } : undefined,
    }),
  );
}

export function openPluginPanel(
  pluginId: string,
  viewId?: string,
  surface: PluginOpenSurface = "auto",
  toggle = false,
): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(
    new CustomEvent(openPluginPanelEvent, {
      detail: {
        pluginId,
        ...(viewId !== undefined ? { viewId } : {}),
        surface,
        toggle,
      },
    }),
  );
}

export function dispatchPluginInsertContext(detail: PluginInsertContextDetail): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent(pluginInsertContextEvent, { detail }));
}

export function dispatchToggleTodoDock(): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent(toggleTodoDockEvent));
}

export function dispatchPluginViewsNotify(pluginId?: string): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(
    new CustomEvent(pluginViewsNotifyEvent, {
      detail: pluginId !== undefined ? { pluginId } : undefined,
    }),
  );
}

async function requireToken(): Promise<string> {
  const token = await readDesktopPrimaryBearerToken();
  if (!token) {
    throw createPluginApiError("请先连接本机服务", 401);
  }
  return token;
}

async function parseErrorResponse(response: Response): Promise<PluginApiError> {
  let payload: unknown = null;
  try {
    payload = await response.json();
  } catch {}
  if (isRecord(payload)) {
    const message =
      typeof payload.error === "string" && payload.error.trim().length > 0
        ? payload.error
        : `Request failed (${response.status})`;
    const code = typeof payload.code === "string" ? payload.code : undefined;
    const details: Record<string, unknown> = isRecord(payload.details) ? { ...payload.details } : {};
    if (Array.isArray(payload.pendingCapabilities) && !("pendingCapabilities" in details)) {
      details.pendingCapabilities = payload.pendingCapabilities;
    }
    if (Array.isArray(payload.diagnostics) && !("diagnostics" in details)) {
      details.diagnostics = payload.diagnostics;
    }
    return createPluginApiError(
      message,
      response.status,
      code,
      Object.keys(details).length > 0 ? details : undefined,
    );
  }
  return createPluginApiError(`Request failed (${response.status})`, response.status);
}

async function requestJson<T>(
  url: string,
  options?: {
    readonly method?: string;
    readonly body?: unknown;
    readonly signal?: AbortSignal | undefined;
  },
): Promise<T> {
  const token = await requireToken();
  const headers = new Headers({ Authorization: `Bearer ${token}` });
  if (options?.body !== undefined) {
    headers.set("Content-Type", "application/json");
  }
  const response = await fetch(url, {
    headers,
    ...(options?.method !== undefined ? { method: options.method } : {}),
    ...(options?.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
    ...(options?.signal !== undefined ? { signal: options.signal } : {}),
  });
  if (!response.ok) {
    throw await parseErrorResponse(response);
  }
  return (await response.json()) as T;
}

export async function listPlugins(signal?: AbortSignal): Promise<ReadonlyArray<PluginSnapshot>> {
  const data = await requestJson<{ readonly plugins: ReadonlyArray<PluginSnapshot> }>(
    "/api/xtwork/plugins",
    { signal },
  );
  return Array.isArray(data.plugins) ? data.plugins : [];
}

export async function setPluginEnabled(
  pluginId: string,
  enabled: boolean,
  approveCapabilities = false,
  permissionKey?: string,
): Promise<PluginSnapshot> {
  const data = await requestJson<{ readonly plugin: PluginSnapshot }>(
    `/api/xtwork/plugins/${encodeURIComponent(pluginId)}/enable`,
    {
      method: "POST",
      body: { enabled, approveCapabilities, permissionKey },
    },
  );
  dispatchPluginsChanged();
  return data.plugin;
}

export async function setPluginFolder(pluginId: string, folderPath: string): Promise<PluginSnapshot> {
  const data = await requestJson<{ readonly plugin: PluginSnapshot }>(
    `/api/xtwork/plugins/${encodeURIComponent(pluginId)}/folder`,
    {
      method: "POST",
      body: { folderPath },
    },
  );
  dispatchPluginsChanged();
  return data.plugin;
}

export async function reloadPlugin(pluginId: string): Promise<PluginSnapshot> {
  const data = await requestJson<{ readonly plugin: PluginSnapshot }>(
    `/api/xtwork/plugins/${encodeURIComponent(pluginId)}/reload`,
    {
      method: "POST",
      body: {},
    },
  );
  dispatchPluginsChanged();
  return data.plugin;
}

export async function installPlugin(
  sourceDir: string,
  approveCapabilities = false,
): Promise<PluginSnapshot> {
  const data = await requestJson<{ readonly plugin: PluginSnapshot }>(
    "/api/xtwork/plugins/install",
    {
      method: "POST",
      body: { sourceDir, approveCapabilities },
    },
  );
  dispatchPluginsChanged();
  return data.plugin;
}

export async function uninstallPlugin(
  pluginId: string,
  deleteData = false,
): Promise<{ readonly uninstalled: boolean }> {
  const data = await requestJson<{ readonly uninstalled: boolean }>(
    `/api/xtwork/plugins/${encodeURIComponent(pluginId)}`,
    {
      method: "DELETE",
      body: { deleteData },
    },
  );
  dispatchPluginsChanged();
  return data;
}

export async function callPluginView(
  pluginId: string,
  method: string,
  input: unknown = {},
): Promise<unknown> {
  return requestJson<unknown>(`/api/xtwork/plugins/${encodeURIComponent(pluginId)}/view-call`, {
    method: "POST",
    body: { method, input },
  });
}

export async function fetchPluginViewHtml(
  pluginId: string,
  viewId: string,
  signal?: AbortSignal,
): Promise<string> {
  const token = await requireToken();
  const response = await fetch(
    `/api/xtwork/plugins/${encodeURIComponent(pluginId)}/view/${encodeURIComponent(viewId)}`,
    {
      headers: { Authorization: `Bearer ${token}` },
      ...(signal !== undefined ? { signal } : {}),
    },
  );
  if (!response.ok) {
    throw await parseErrorResponse(response);
  }
  return response.text();
}

export async function searchPluginContext(
  params: {
    readonly query: string;
    readonly pluginId?: string;
    readonly kind?: string;
    readonly limit?: number;
  },
  signal?: AbortSignal,
): Promise<ReadonlyArray<PluginContextItem>> {
  const searchParams = new URLSearchParams({ query: params.query });
  if (params.pluginId !== undefined) searchParams.set("pluginId", params.pluginId);
  if (params.kind !== undefined) searchParams.set("kind", params.kind);
  if (params.limit !== undefined) searchParams.set("limit", String(params.limit));
  const data = await requestJson<{ readonly items: ReadonlyArray<PluginContextItem> }>(
    `/api/xtwork/plugins/context/search?${searchParams.toString()}`,
    { signal },
  );
  return Array.isArray(data.items) ? data.items : [];
}

export async function resolvePluginContext(
  params: {
    readonly pluginId: string;
    readonly kind: string;
    readonly id: string;
  },
  signal?: AbortSignal,
): Promise<PluginContextResolved> {
  return requestJson<PluginContextResolved>("/api/xtwork/plugins/context/resolve", {
    method: "POST",
    body: params,
    signal,
  });
}

export async function suggestPluginContext(
  params: {
    readonly text: string;
    readonly pluginId?: string;
    readonly limit?: number;
  },
  signal?: AbortSignal,
): Promise<ReadonlyArray<PluginContextItem>> {
  const data = await requestJson<{ readonly items: ReadonlyArray<PluginContextItem> }>(
    "/api/xtwork/plugins/context/suggest",
    {
      method: "POST",
      body: params,
      signal,
    },
  );
  return Array.isArray(data.items) ? data.items : [];
}

export async function listPluginApprovals(
  threadId?: string,
  signal?: AbortSignal,
): Promise<ReadonlyArray<PluginApprovalRequest>> {
  const query = threadId !== undefined ? `?threadId=${encodeURIComponent(threadId)}` : "";
  const data = await requestJson<{ readonly approvals: ReadonlyArray<PluginApprovalRequest> }>(
    `/api/xtwork/plugins/approvals${query}`,
    { signal },
  );
  return Array.isArray(data.approvals) ? data.approvals : [];
}

export async function decidePluginApproval(
  id: string,
  approved: boolean,
  threadId?: string,
): Promise<{ readonly decided: boolean }> {
  return requestJson<{ readonly decided: boolean }>(
    `/api/xtwork/plugins/approvals/${encodeURIComponent(id)}/decide`,
    {
      method: "POST",
      body: { approved, ...(threadId !== undefined ? { threadId } : {}) },
    },
  );
}

export async function listPluginAudit(
  params?: { readonly pluginId?: string; readonly limit?: number },
  signal?: AbortSignal,
): Promise<ReadonlyArray<PluginAuditRecord>> {
  const searchParams = new URLSearchParams();
  if (params?.pluginId !== undefined) searchParams.set("pluginId", params.pluginId);
  if (params?.limit !== undefined) searchParams.set("limit", String(params.limit));
  const qs = searchParams.toString();
  const data = await requestJson<{ readonly records: ReadonlyArray<PluginAuditRecord> }>(
    `/api/xtwork/plugins/audit${qs ? `?${qs}` : ""}`,
    { signal },
  );
  return Array.isArray(data.records) ? data.records : [];
}

function parseSseBlock(block: string): PluginSseEvent | null {
  let eventName = "message";
  const dataLines: string[] = [];
  for (const rawLine of block.split(/\r?\n/)) {
    if (!rawLine || rawLine.startsWith(":")) continue;
    const colon = rawLine.indexOf(":");
    const field = colon === -1 ? rawLine : rawLine.slice(0, colon);
    const value = colon === -1 ? "" : rawLine.slice(colon + 1).replace(/^ /, "");
    if (field === "event") {
      eventName = value;
    } else if (field === "data") {
      dataLines.push(value);
    }
  }
  if (dataLines.length === 0) return null;
  const rawData = dataLines.join("\n");
  let data: unknown = rawData;
  try {
    data = JSON.parse(rawData);
  } catch {}
  return { event: eventName, data };
}

export async function subscribePluginEvents(
  onEvent: (event: PluginSseEvent) => void,
  signal: AbortSignal,
): Promise<void> {
  let retryDelayMs = 1000;
  while (!signal.aborted) {
    try {
      const token = await requireToken();
      if (signal.aborted) return;
      const response = await fetch("/api/xtwork/plugins/events", {
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "text/event-stream",
        },
        signal,
      });
      if (!response.ok || !response.body) {
        throw new Error(`SSE connection failed (${response.status})`);
      }
      retryDelayMs = 1000;
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      while (!signal.aborted) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const parts = buffer.split(/\r?\n\r?\n/);
        buffer = parts.pop() ?? "";
        for (const part of parts) {
          const parsed = parseSseBlock(part);
          if (parsed) onEvent(parsed);
        }
      }
      if (buffer.trim().length > 0) {
        const parsed = parseSseBlock(buffer);
        if (parsed) onEvent(parsed);
      }
    } catch {
      if (signal.aborted) return;
    }
    await new Promise<void>((resolve) => {
      if (signal.aborted) {
        resolve();
        return;
      }
      const timer = window.setTimeout(() => {
        signal.removeEventListener("abort", onAbort);
        resolve();
      }, retryDelayMs);
      const onAbort = () => {
        window.clearTimeout(timer);
        resolve();
      };
      signal.addEventListener("abort", onAbort, { once: true });
    });
    retryDelayMs = Math.min(retryDelayMs * 2, 15_000);
  }
}

const sseListeners = new Set<(event: PluginSseEvent) => void>();
let activeStreamController: AbortController | null = null;

export function acquirePluginEventStream(listener: (event: PluginSseEvent) => void): () => void {
  sseListeners.add(listener);
  if (sseListeners.size === 1 && activeStreamController === null) {
    const controller = new AbortController();
    activeStreamController = controller;
    void subscribePluginEvents((event) => {
      for (const entry of [...sseListeners]) {
        try {
          entry(event);
        } catch {}
      }
    }, controller.signal);
  }
  return () => {
    sseListeners.delete(listener);
    if (sseListeners.size === 0 && activeStreamController !== null) {
      activeStreamController.abort();
      activeStreamController = null;
    }
  };
}
