import type {
  SkillDetail,
  SkillExtractionSuggestion,
  SkillsCatalogSnapshot,
  SkillsStreamEvent,
  XtworkSkillExtractionConfig,
  XtworkSkillFoldersConfig,
} from "@t3tools/shared/xtworkSkills";
import { formatXtworkError } from "../components/xtwork/xtworkErrorMessages";
import { readDesktopPrimaryBearerToken } from "../environments/primary/desktopAuth";

const SKILLS_API_BASE = "/api/xtwork/skills";
const SSE_INITIAL_BACKOFF_MS = 1000;
const SSE_MAX_BACKOFF_MS = 15000;
const SSE_HEALTHY_CONNECTION_MS = 5000;

export type SkillsApiError = Error & {
  readonly status: number;
  readonly code?: string;
};

export type UpdateSkillsConfigPatch = {
  readonly folders?: Partial<XtworkSkillFoldersConfig>;
  readonly extraction?: Partial<XtworkSkillExtractionConfig>;
};

export type CreatePersonalSkillInput = {
  readonly name: string;
  readonly content: string;
};

export type CreatePersonalSkillResponse = {
  readonly skill: SkillDetail;
  readonly snapshot: SkillsCatalogSnapshot;
};

export type DeletePersonalSkillResponse = {
  readonly deletedId: string;
  readonly snapshot: SkillsCatalogSnapshot;
};

export type OpenSkillsFolderResponse = {
  readonly opened: boolean;
  readonly path: string;
};

export type ThreadSkillSuggestionResponse = {
  readonly suggestion: SkillExtractionSuggestion | null;
  readonly suggestions: readonly SkillExtractionSuggestion[];
};

export type AcceptSkillSuggestionResponse = {
  readonly suggestion: SkillExtractionSuggestion;
  readonly snapshot: SkillsCatalogSnapshot;
};

export type DismissSkillSuggestionResponse = {
  readonly suggestion: SkillExtractionSuggestion;
};

function createSkillsApiError(
  message: string,
  status: number,
  code?: string,
): SkillsApiError {
  const error = new Error(message) as SkillsApiError;
  Object.defineProperty(error, "status", { value: status, enumerable: true });
  if (code !== undefined) {
    Object.defineProperty(error, "code", { value: code, enumerable: true });
  }
  return error;
}

export function isSkillsApiError(error: unknown): error is SkillsApiError {
  return (
    error instanceof Error &&
    typeof Reflect.get(error, "status") === "number"
  );
}

export function getSkillsErrorMessage(error: unknown, fallback: string): string {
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

function isCatalogSnapshot(value: unknown): value is SkillsCatalogSnapshot {
  const record = asRecord(value);
  return (
    record !== null &&
    Array.isArray(record.skills) &&
    Array.isArray(record.folders) &&
    asRecord(record.config) !== null
  );
}

function unwrapCatalogSnapshot(payload: unknown): SkillsCatalogSnapshot {
  if (isCatalogSnapshot(payload)) {
    return payload;
  }
  const record = asRecord(payload);
  if (record && isCatalogSnapshot(record.snapshot)) {
    return record.snapshot;
  }
  throw createSkillsApiError("技能目录数据格式异常，请稍后重试。", 502, "INVALID_SKILLS_SNAPSHOT");
}

function isSkillDetail(value: unknown): value is SkillDetail {
  const record = asRecord(value);
  return (
    record !== null &&
    typeof record.id === "string" &&
    typeof record.name === "string" &&
    typeof record.content === "string"
  );
}

function unwrapSkillDetail(payload: unknown): SkillDetail {
  if (isSkillDetail(payload)) {
    return payload;
  }
  const record = asRecord(payload);
  if (record && isSkillDetail(record.skill)) {
    return record.skill;
  }
  throw createSkillsApiError("技能内容数据格式异常，请稍后重试。", 502, "INVALID_SKILL_DETAIL");
}

function isSuggestionRecord(value: unknown): value is SkillExtractionSuggestion {
  const record = asRecord(value);
  return (
    record !== null &&
    typeof record.id === "string" &&
    typeof record.threadId === "string" &&
    typeof record.skillName === "string" &&
    typeof record.status === "string"
  );
}

function isSkillsStreamEvent(value: unknown): value is SkillsStreamEvent {
  const record = asRecord(value);
  if (!record || typeof record.type !== "string" || typeof record.timestamp !== "string") {
    return false;
  }
  if (record.type === "skills_changed") {
    return true;
  }
  if (record.type === "suggestion_updated") {
    return isSuggestionRecord(record.suggestion);
  }
  if (record.type === "extraction_progress") {
    return (
      typeof record.threadId === "string" &&
      typeof record.runId === "string" &&
      typeof record.stage === "string"
    );
  }
  return false;
}

async function skillsRequest<T>(
  path: string,
  options: {
    readonly method?: "GET" | "POST" | "PUT" | "DELETE";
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
  const url = path.length === 0 ? SKILLS_API_BASE : `${SKILLS_API_BASE}/${path}`;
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
    throw createSkillsApiError(message, response.status, code);
  }
  return rawPayload as T;
}

export async function fetchSkillsCatalog(signal?: AbortSignal): Promise<SkillsCatalogSnapshot> {
  const payload = await skillsRequest<unknown>("", signal ? { signal } : {});
  return unwrapCatalogSnapshot(payload);
}

export async function fetchSkillDetail(id: string, signal?: AbortSignal): Promise<SkillDetail> {
  const payload = await skillsRequest<unknown>(
    encodeURIComponent(id),
    signal ? { signal } : {},
  );
  return unwrapSkillDetail(payload);
}

export async function updateSkillsConfig(
  patch: UpdateSkillsConfigPatch,
): Promise<SkillsCatalogSnapshot> {
  const payload = await skillsRequest<unknown>("config", {
    method: "PUT",
    body: patch,
  });
  return unwrapCatalogSnapshot(payload);
}

export async function setSkillEnabled(
  id: string,
  enabled: boolean,
): Promise<SkillsCatalogSnapshot> {
  const payload = await skillsRequest<unknown>(encodeURIComponent(id), {
    method: "PUT",
    body: { enabled },
  });
  return unwrapCatalogSnapshot(payload);
}

export async function createPersonalSkill(
  input: CreatePersonalSkillInput,
): Promise<CreatePersonalSkillResponse> {
  const payload = await skillsRequest<Record<string, unknown>>("", {
    method: "POST",
    body: {
      name: input.name,
      content: input.content,
    },
  });
  return {
    skill: unwrapSkillDetail(payload),
    snapshot: unwrapCatalogSnapshot(payload),
  };
}

export async function deletePersonalSkill(id: string): Promise<DeletePersonalSkillResponse> {
  const payload = await skillsRequest<Record<string, unknown>>(encodeURIComponent(id), {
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

export async function refreshSkillsCatalog(): Promise<SkillsCatalogSnapshot> {
  const payload = await skillsRequest<unknown>("refresh", {
    method: "POST",
  });
  return unwrapCatalogSnapshot(payload);
}

export async function openPersonalSkillsFolder(): Promise<OpenSkillsFolderResponse> {
  const payload = await skillsRequest<Record<string, unknown>>("open-folder", {
    method: "POST",
  });
  return {
    opened: payload.opened === true,
    path: typeof payload.path === "string" ? payload.path : "",
  };
}

export async function fetchThreadSkillSuggestion(
  threadId: string,
  signal?: AbortSignal,
): Promise<ThreadSkillSuggestionResponse> {
  const payload = await skillsRequest<Record<string, unknown>>(
    `suggestions?threadId=${encodeURIComponent(threadId)}`,
    signal ? { signal } : {},
  );
  const rawList = Array.isArray(payload.suggestions)
    ? payload.suggestions.filter(isSuggestionRecord)
    : [];
  const direct = isSuggestionRecord(payload.suggestion) ? payload.suggestion : null;
  const suggestion = direct ?? rawList[0] ?? null;
  const suggestions = rawList.length > 0 ? rawList : suggestion ? [suggestion] : [];
  return {
    suggestion,
    suggestions,
  };
}

export async function acceptSkillSuggestion(
  id: string,
  content?: string,
): Promise<AcceptSkillSuggestionResponse> {
  const payload = await skillsRequest<Record<string, unknown>>(
    `suggestions/${encodeURIComponent(id)}/accept`,
    {
      method: "POST",
      body: content !== undefined ? { content } : {},
    },
  );
  if (!isSuggestionRecord(payload.suggestion)) {
    throw createSkillsApiError("技能建议响应格式异常。", 502, "INVALID_SKILL_SUGGESTION");
  }
  return {
    suggestion: payload.suggestion,
    snapshot: unwrapCatalogSnapshot(payload),
  };
}

export async function dismissSkillSuggestion(
  id: string,
): Promise<DismissSkillSuggestionResponse> {
  const payload = await skillsRequest<unknown>(
    `suggestions/${encodeURIComponent(id)}/dismiss`,
    {
      method: "POST",
    },
  );
  const record = asRecord(payload);
  const suggestion = isSuggestionRecord(record?.suggestion)
    ? record.suggestion
    : isSuggestionRecord(payload)
      ? payload
      : null;
  if (!suggestion) {
    throw createSkillsApiError("技能建议响应格式异常。", 502, "INVALID_SKILL_SUGGESTION");
  }
  return {
    suggestion,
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

function dispatchSseFrame(frame: string, onEvent: (event: SkillsStreamEvent) => void): void {
  const rawData = extractSseDataPayload(frame);
  if (!rawData) return;
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawData);
  } catch {
    return;
  }
  if (!isSkillsStreamEvent(parsed)) return;
  try {
    onEvent(parsed);
  } catch {
    return;
  }
}

function consumeSseBuffer(
  buffer: string,
  onEvent: (event: SkillsStreamEvent) => void,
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

export function subscribeSkillsEvents(onEvent: (event: SkillsStreamEvent) => void): () => void {
  let closed = false;
  let activeController: AbortController | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let reconnectAttempt = 0;

  const scheduleReconnect = () => {
    if (closed) return;
    const delay = Math.min(
      SSE_MAX_BACKOFF_MS,
      SSE_INITIAL_BACKOFF_MS * Math.pow(2, reconnectAttempt),
    );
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

      const response = await fetch(`${SKILLS_API_BASE}/events`, {
        method: "GET",
        headers,
        signal: controller.signal,
      });

      if (closed || controller.signal.aborted) return;
      if (!response.ok) {
        scheduleReconnect();
        return;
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
