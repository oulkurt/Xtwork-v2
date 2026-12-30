import type {
  ArtifactDoctorReport,
  ArtifactEvent,
  ArtifactRecord,
  ArtifactStartSessionRequest,
  ArtifactStartSessionResponse,
  ArtifactStorageConfig,
  ArtifactStorageStatus,
  ArtifactTemplateSummary,
  ArtifactTransferResult,
  OpenArtifactType,
  SynthesizeArtifactsRequest,
} from "@t3tools/shared/xtworkArtifacts";
import {
  readDesktopPrimaryBearerToken,
  refreshDesktopPrimaryBearerToken,
} from "../../environments/primary/desktopAuth";
import { formatXtworkError } from "../xtwork/xtworkErrorMessages";

export type ArtifactApiError = Error & {
  readonly status: number;
  readonly code?: string;
};

const ARTIFACTS_API_BASE = "/api/xtwork/artifacts";
const ARTIFACTS_RECONNECT_INITIAL_MS = 1200;
const ARTIFACTS_RECONNECT_MAX_MS = 15000;

function createArtifactApiError(message: string, status: number, code?: string): ArtifactApiError {
  const error = new Error(message) as ArtifactApiError;
  Object.defineProperty(error, "status", { value: status, enumerable: true });
  if (code !== undefined) {
    Object.defineProperty(error, "code", { value: code, enumerable: true });
  }
  return error;
}

export function isArtifactApiError(error: unknown): error is ArtifactApiError {
  return error instanceof Error && typeof Reflect.get(error, "status") === "number";
}

export function getArtifactErrorMessage(error: unknown, fallback: string): string {
  return formatXtworkError(error, { lang: "zh", fallback });
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

async function artifactsFetch(
  path: string,
  options: {
    readonly method?: "GET" | "POST" | "DELETE";
    readonly body?: unknown;
    readonly signal?: AbortSignal;
  } = {},
): Promise<Response> {
  const token = await readDesktopPrimaryBearerToken();
  if (!token) {
    throw createArtifactApiError("请先连接本机桌面服务后再使用产物功能。", 401);
  }
  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
  };
  if (options.body !== undefined) {
    headers["Content-Type"] = "application/json";
  }
  const execute = (bearerToken: string) =>
    fetch(`${ARTIFACTS_API_BASE}/${path}`, {
      method: options.method ?? "GET",
      headers: { ...headers, Authorization: `Bearer ${bearerToken}` },
      cache: "no-store",
      ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
    });
  let response = await execute(token);
  if (
    response.status === 401 &&
    typeof refreshDesktopPrimaryBearerToken === "function"
  ) {
    const refreshedToken = await refreshDesktopPrimaryBearerToken(token);
    if (refreshedToken) {
      response = await execute(refreshedToken);
    }
  }
  return response;
}

async function artifactsRequest<T>(
  path: string,
  options: {
    readonly method?: "GET" | "POST" | "DELETE";
    readonly body?: unknown;
    readonly signal?: AbortSignal;
  } = {},
): Promise<T> {
  let response: Response;
  try {
    response = await artifactsFetch(path, options);
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") throw error;
    if (isArtifactApiError(error)) throw error;
    throw createArtifactApiError(
      formatXtworkError(error, { fallback: "无法连接本机产物服务，请稍后重试。" }),
      0,
    );
  }
  const rawPayload = await response.json().catch(() => null);
  const record = asRecord(rawPayload);
  if (!response.ok) {
    const rawMessage =
      record && typeof record.error === "string" && record.error.trim().length > 0
        ? record.error.trim()
        : `产物请求失败 (HTTP ${response.status})`;
    const message = formatXtworkError(rawMessage, { lang: "zh" });
    const code =
      record && typeof record.code === "string" && record.code.trim().length > 0
        ? record.code.trim()
        : undefined;
    throw createArtifactApiError(message, response.status, code);
  }
  return rawPayload as T;
}

export interface ArtifactListQuery {
  readonly threadId?: string | undefined;
  readonly runId?: string | undefined;
  readonly projectId?: string | undefined;
  readonly artifactType?: OpenArtifactType | undefined;
  readonly q?: string | undefined;
}

export async function listArtifacts(
  query: ArtifactListQuery = {},
  signal?: AbortSignal,
): Promise<ReadonlyArray<ArtifactRecord>> {
  const params = new URLSearchParams();
  if (query.threadId !== undefined && query.threadId.trim().length > 0) {
    params.set("threadId", query.threadId);
  }
  if (query.runId !== undefined && query.runId.trim().length > 0) {
    params.set("runId", query.runId);
  }
  if (query.projectId !== undefined && query.projectId.trim().length > 0) {
    params.set("projectId", query.projectId);
  }
  if (query.artifactType !== undefined && query.artifactType.trim().length > 0) {
    params.set("artifactType", query.artifactType);
  }
  if (query.q !== undefined && query.q.trim().length > 0) {
    params.set("q", query.q.trim());
  }
  const queryString = params.toString();
  const suffix = queryString.length > 0 ? `?${queryString}` : "";
  const payload = await artifactsRequest<{ readonly artifacts?: unknown }>(
    `list${suffix}`,
    signal ? { signal } : {},
  );
  return Array.isArray(payload.artifacts) ? (payload.artifacts as ArtifactRecord[]) : [];
}

export async function listLibraryArtifacts(
  query?: {
    readonly threadId?: string | undefined;
    readonly projectId?: string | undefined;
    readonly artifactType?: OpenArtifactType | undefined;
    readonly q?: string | undefined;
  },
  signal?: AbortSignal,
): Promise<ReadonlyArray<ArtifactRecord>> {
  return listArtifacts(query ?? {}, signal);
}

export async function getArtifactDoctor(signal?: AbortSignal): Promise<ArtifactDoctorReport> {
  return artifactsRequest<ArtifactDoctorReport>("doctor", signal ? { signal } : {});
}

export async function listArtifactTemplates(
  filter?: {
    readonly artifactType?: OpenArtifactType | undefined;
    readonly q?: string | undefined;
  },
  signal?: AbortSignal,
): Promise<ReadonlyArray<ArtifactTemplateSummary>> {
  const params = new URLSearchParams();
  if (filter?.artifactType !== undefined && filter.artifactType.trim().length > 0) {
    params.set("artifactType", filter.artifactType);
  }
  if (filter?.q !== undefined && filter.q.trim().length > 0) {
    params.set("q", filter.q.trim());
  }
  const queryString = params.toString();
  const suffix = queryString.length > 0 ? `?${queryString}` : "";
  const payload = await artifactsRequest<{ readonly templates?: unknown }>(
    `templates${suffix}`,
    signal ? { signal } : {},
  );
  return Array.isArray(payload.templates) ? (payload.templates as ArtifactTemplateSummary[]) : [];
}

export async function createArtifactFromTemplate(
  input: {
    readonly templateId: string;
    readonly artifactType?: OpenArtifactType | undefined;
    readonly title?: string | undefined;
    readonly threadId?: string | undefined;
    readonly workspace?: string | undefined;
    readonly projectId?: string | null | undefined;
    readonly prompt?: string | undefined;
  },
  signal?: AbortSignal,
): Promise<{
  readonly artifact: ArtifactRecord;
  readonly viewUrl: string | null;
  readonly prompt: string;
}> {
  const payload = await artifactsRequest<{
    readonly artifact?: unknown;
    readonly viewUrl?: unknown;
    readonly prompt?: unknown;
  }>("create-from-template", {
    method: "POST",
    body: input,
    ...(signal ? { signal } : {}),
  });
  const artifact = payload.artifact as ArtifactRecord | undefined;
  if (!artifact || typeof artifact !== "object") {
    throw createArtifactApiError("模板创建结果格式异常，请稍后重试。", 502, "INVALID_ARTIFACT");
  }
  return {
    artifact,
    viewUrl: typeof payload.viewUrl === "string" && payload.viewUrl.length > 0 ? payload.viewUrl : null,
    prompt: typeof payload.prompt === "string" ? payload.prompt : "",
  };
}

export async function exportArtifactsToDirectory(
  input: {
    readonly targetDir: string;
    readonly artifactIds?: readonly string[] | undefined;
  },
  signal?: AbortSignal,
): Promise<ArtifactTransferResult> {
  return artifactsRequest<ArtifactTransferResult>("export-dir", {
    method: "POST",
    body: input,
    ...(signal ? { signal } : {}),
  });
}

export async function importArtifactsFromDirectory(
  input: {
    readonly sourceDir: string;
    readonly threadId?: string | undefined;
    readonly workspace?: string | undefined;
    readonly projectId?: string | null | undefined;
  },
  signal?: AbortSignal,
): Promise<ArtifactTransferResult> {
  return artifactsRequest<ArtifactTransferResult>("import-dir", {
    method: "POST",
    body: input,
    ...(signal ? { signal } : {}),
  });
}

export async function startArtifactSession(
  input: ArtifactStartSessionRequest,
  signal?: AbortSignal,
): Promise<ArtifactStartSessionResponse> {
  return artifactsRequest<ArtifactStartSessionResponse>("start-session", {
    method: "POST",
    body: input,
    ...(signal ? { signal } : {}),
  });
}

export async function getArtifactDetail(
  artifactId: string,
  signal?: AbortSignal,
): Promise<{ readonly artifact: ArtifactRecord; readonly viewUrl: string | null }> {
  const payload = await artifactsRequest<{
    readonly artifact?: unknown;
    readonly viewUrl?: unknown;
  }>(`item/${encodeURIComponent(artifactId)}`, signal ? { signal } : {});
  const artifact = payload.artifact as ArtifactRecord | undefined;
  if (!artifact || typeof artifact !== "object") {
    throw createArtifactApiError("产物数据格式异常，请稍后重试。", 502, "INVALID_ARTIFACT");
  }
  return {
    artifact,
    viewUrl: typeof payload.viewUrl === "string" && payload.viewUrl.length > 0 ? payload.viewUrl : null,
  };
}

export async function getArtifactSettings(
  options?: { readonly projectId?: string },
  signal?: AbortSignal,
): Promise<ArtifactStorageStatus> {
  const params = new URLSearchParams();
  if (options?.projectId !== undefined && options.projectId.trim().length > 0) {
    params.set("projectId", options.projectId);
  }
  const queryString = params.toString();
  const suffix = queryString.length > 0 ? `?${queryString}` : "";
  return artifactsRequest<ArtifactStorageStatus>(`settings${suffix}`, signal ? { signal } : {});
}

export async function updateArtifactSettings(
  patch: Partial<ArtifactStorageConfig>,
  signal?: AbortSignal,
): Promise<ArtifactStorageStatus> {
  return artifactsRequest<ArtifactStorageStatus>("settings", {
    method: "POST",
    body: patch,
    ...(signal ? { signal } : {}),
  });
}

export async function exportArtifact(
  artifactId: string,
  format: string,
  signal?: AbortSignal,
): Promise<{
  readonly ok: boolean;
  readonly path?: string;
  readonly url?: string;
  readonly error?: string;
}> {
  return artifactsRequest(`item/${encodeURIComponent(artifactId)}/export`, {
    method: "POST",
    body: { format },
    ...(signal ? { signal } : {}),
  });
}

export async function requestOpenArtifact(
  input: {
    readonly artifactId?: string;
    readonly artifactUrl?: string;
    readonly threadId?: string;
  },
  signal?: AbortSignal,
): Promise<{ readonly opened: boolean; readonly viewUrl: string | null }> {
  const payload = await artifactsRequest<{
    readonly opened?: unknown;
    readonly viewUrl?: unknown;
  }>("open", {
    method: "POST",
    body: input,
    ...(signal ? { signal } : {}),
  });
  return {
    opened: payload.opened === true,
    viewUrl: typeof payload.viewUrl === "string" && payload.viewUrl.length > 0 ? payload.viewUrl : null,
  };
}

export async function synthesizeArtifacts(
  input: SynthesizeArtifactsRequest,
  signal?: AbortSignal,
): Promise<{ readonly artifact: ArtifactRecord; readonly viewUrl: string | null }> {
  const payload = await artifactsRequest<{
    readonly artifact?: unknown;
    readonly viewUrl?: unknown;
  }>("synthesize", {
    method: "POST",
    body: input,
    ...(signal ? { signal } : {}),
  });
  const artifact = payload.artifact as ArtifactRecord | undefined;
  if (!artifact || typeof artifact !== "object") {
    throw createArtifactApiError("产物综合结果格式异常，请稍后重试。", 502, "INVALID_ARTIFACT");
  }
  return {
    artifact,
    viewUrl: typeof payload.viewUrl === "string" && payload.viewUrl.length > 0 ? payload.viewUrl : null,
  };
}

export async function repairArtifact(
  artifactId: string,
  signal?: AbortSignal,
): Promise<{
  readonly ok: boolean;
  readonly artifact: ArtifactRecord | null;
  readonly repairTriggered: boolean;
  readonly reason?: string;
}> {
  const payload = await artifactsRequest<{
    readonly ok?: unknown;
    readonly artifact?: unknown;
    readonly repairTriggered?: unknown;
    readonly reason?: unknown;
  }>(`item/${encodeURIComponent(artifactId)}/repair`, {
    method: "POST",
    body: {},
    ...(signal ? { signal } : {}),
  });
  return {
    ok: payload.ok === true,
    artifact:
      payload.artifact && typeof payload.artifact === "object"
        ? (payload.artifact as ArtifactRecord)
        : null,
    repairTriggered: payload.repairTriggered === true,
    ...(typeof payload.reason === "string" ? { reason: payload.reason } : {}),
  };
}

export interface ArtifactEventStreamSubscription {
  readonly close: () => void;
}

interface ParsedSseFrame {
  readonly event: string;
  readonly data: string;
}

function parseArtifactSseChunk(buffer: string): {
  readonly events: ReadonlyArray<ParsedSseFrame>;
  readonly remainder: string;
} {
  const events: ParsedSseFrame[] = [];
  let remainder = buffer;
  for (;;) {
    const boundary = remainder.search(/\r?\n\r?\n/u);
    if (boundary < 0) break;
    const rawFrame = remainder.slice(0, boundary);
    const matched = remainder.slice(boundary).match(/^\r?\n\r?\n/u);
    remainder = remainder.slice(boundary + (matched?.[0].length ?? 2));
    let eventName = "message";
    const dataLines: string[] = [];
    for (const line of rawFrame.split(/\r?\n/u)) {
      if (line.startsWith(":")) continue;
      if (line.startsWith("event:")) {
        eventName = line.slice("event:".length).trim();
      } else if (line.startsWith("data:")) {
        dataLines.push(line.slice("data:".length).replace(/^ /u, ""));
      }
    }
    if (dataLines.length > 0) {
      events.push({ event: eventName, data: dataLines.join("\n") });
    }
  }
  return { events, remainder };
}

function isArtifactEventPayload(value: unknown): value is ArtifactEvent {
  const record = asRecord(value);
  if (record === null || typeof record.type !== "string") return false;
  switch (record.type) {
    case "artifact_upserted": {
      const artifact = asRecord(record.artifact);
      return artifact !== null && typeof artifact.artifactId === "string";
    }
    case "artifact_removed":
      return typeof record.artifactId === "string";
    case "artifact_open_requested":
      return typeof record.artifactId === "string" && typeof record.artifactUrl === "string";
    case "settings_updated":
      return asRecord(record.status) !== null;
    default:
      return false;
  }
}

function sleepWithAbort(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export function subscribeArtifactEvents(
  environmentId: string,
  onEvent: (event: ArtifactEvent) => void,
  onError?: (error: Error) => void,
): ArtifactEventStreamSubscription {
  void environmentId;
  let closed = false;
  let activeController: AbortController | null = null;
  let delayMs = ARTIFACTS_RECONNECT_INITIAL_MS;

  const runLoop = async () => {
    while (!closed) {
      const controller = new AbortController();
      activeController = controller;
      try {
        const token = await readDesktopPrimaryBearerToken();
        if (closed) break;
        const headers: Record<string, string> = {
          Accept: "text/event-stream",
        };
        if (token) {
          headers.Authorization = `Bearer ${token}`;
        }
        const response = await fetch(`${ARTIFACTS_API_BASE}/events`, {
          method: "GET",
          headers,
          cache: "no-store",
          signal: controller.signal,
        });
        if (!response.ok || !response.body) {
          throw createArtifactApiError(
            `产物实时通道连接失败 (HTTP ${response.status})`,
            response.status,
          );
        }
        delayMs = ARTIFACTS_RECONNECT_INITIAL_MS;
        const reader = response.body.getReader();
        const decoder = new TextDecoder("utf-8");
        let buffer = "";
        while (!closed) {
          const { done, value } = await reader.read();
          if (closed || done) break;
          buffer += decoder.decode(value, { stream: true });
          const parsed = parseArtifactSseChunk(buffer);
          buffer = parsed.remainder;
          for (const frame of parsed.events) {
            const trimmed = frame.data.trim();
            if (!trimmed) continue;
            try {
              const payload: unknown = JSON.parse(trimmed);
              if (isArtifactEventPayload(payload)) {
                onEvent(payload);
              }
            } catch {
              continue;
            }
          }
        }
      } catch (error: unknown) {
        if (closed || controller.signal.aborted) break;
        onError?.(error instanceof Error ? error : new Error("产物实时通道断开，正在重试。"));
      } finally {
        if (activeController === controller) {
          activeController = null;
        }
      }
      if (closed) break;
      const waitController = new AbortController();
      activeController = waitController;
      const jitter = Math.floor(Math.random() * 200);
      await sleepWithAbort(delayMs + jitter, waitController.signal);
      delayMs = Math.min(ARTIFACTS_RECONNECT_MAX_MS, Math.round(delayMs * 1.8));
    }
  };

  void runLoop();

  return {
    close: () => {
      closed = true;
      activeController?.abort();
      activeController = null;
    },
  };
}
