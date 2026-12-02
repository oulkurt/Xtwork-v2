import {
  DEFAULT_FEEDBACK_API_URL,
  DEFAULT_FEEDBACK_REPOSITORY,
  type FeedbackBoardSnapshot,
  type FeedbackBootstrapResponse,
  type FeedbackCategory,
  type FeedbackDraft,
  type FeedbackIdentityState,
  type FeedbackItem,
  type FeedbackReply,
  type FeedbackSignoff,
  type FeedbackStatus,
  type FeedbackSubmitRequest,
  type FeedbackSubmitResponse,
  type SessionDiagnosticPreview,
  parseFeedbackBoardSnapshot,
  parseFeedbackItem,
} from "@t3tools/shared/xtworkFeedback";
import { readDesktopPrimaryBearerToken } from "../../environments/primary/desktopAuth";

export type FeedbackApiError = Error & {
  readonly status: number;
  readonly code?: string;
};

function createFeedbackApiError(
  message: string,
  status: number,
  code?: string,
): FeedbackApiError {
  const error = new Error(message) as FeedbackApiError;
  Object.defineProperty(error, "status", { value: status, enumerable: true });
  if (code !== undefined) {
    Object.defineProperty(error, "code", { value: code, enumerable: true });
  }
  return error;
}

export function isFeedbackApiError(error: unknown): error is FeedbackApiError {
  return (
    error instanceof Error &&
    typeof Reflect.get(error, "status") === "number"
  );
}

export function getFeedbackErrorMessage(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message.trim().length > 0) {
    return error.message;
  }
  return fallback;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

async function feedbackRequest<T>(
  path: string,
  options: {
    readonly method?: "GET" | "POST" | "DELETE";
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
  const response = await fetch(`/api/xtwork/feedback/${path}`, {
    method: options.method ?? "GET",
    headers,
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
  });
  const rawPayload = await response.json().catch(() => null);
  const record = asRecord(rawPayload);
  if (!response.ok) {
    const message =
      record && typeof record.error === "string" && record.error.trim().length > 0
        ? record.error.trim()
        : `请求失败 (HTTP ${response.status})`;
    const code =
      record && typeof record.code === "string" && record.code.trim().length > 0
        ? record.code.trim()
        : undefined;
    throw createFeedbackApiError(message, response.status, code);
  }
  return rawPayload as T;
}

function normalizeBoardSnapshot(raw: unknown): FeedbackBoardSnapshot {
  const record = asRecord(raw);
  const candidate =
    record && "board" in record && asRecord(record.board) !== null ? record.board : raw;
  const parsed = parseFeedbackBoardSnapshot(candidate, {
    endpointUrl: DEFAULT_FEEDBACK_API_URL,
    repository: DEFAULT_FEEDBACK_REPOSITORY,
  });
  if (!parsed) {
    throw createFeedbackApiError("意见箱看板数据格式异常，请稍后重试。", 502, "INVALID_BOARD");
  }
  return parsed;
}

function normalizeItemResponse(raw: unknown): { readonly item: FeedbackItem } {
  const record = asRecord(raw);
  const candidate = record && "item" in record ? record.item : raw;
  const parsed = parseFeedbackItem(candidate);
  if (!parsed) {
    throw createFeedbackApiError("意见条目数据格式异常。", 502, "INVALID_ITEM");
  }
  return { item: parsed };
}

export async function fetchFeedbackBootstrap(
  signal?: AbortSignal,
): Promise<FeedbackBootstrapResponse> {
  const payload = await feedbackRequest<Record<string, unknown>>(
    "bootstrap",
    signal ? { signal } : {},
  );
  const board = normalizeBoardSnapshot(payload.board);
  const identity = payload.identity as FeedbackIdentityState;
  const recentThreads = Array.isArray(payload.recentThreads)
    ? (payload.recentThreads as FeedbackBootstrapResponse["recentThreads"])
    : [];
  const drafts = Array.isArray(payload.drafts)
    ? (payload.drafts as FeedbackBootstrapResponse["drafts"])
    : [];
  return {
    identity,
    board,
    recentThreads,
    drafts,
  };
}

export async function fetchFeedbackBoard(
  options?: { readonly forceRefresh?: boolean },
  signal?: AbortSignal,
): Promise<FeedbackBoardSnapshot> {
  const path = options?.forceRefresh ? "board?refresh=1" : "board";
  const payload = await feedbackRequest<unknown>(path, signal ? { signal } : {});
  return normalizeBoardSnapshot(payload);
}

export async function fetchFeedbackItem(
  number: number,
  signal?: AbortSignal,
): Promise<{ readonly item: FeedbackItem }> {
  const encoded = encodeURIComponent(String(number));
  const payload = await feedbackRequest<unknown>(`items/${encoded}`, signal ? { signal } : {});
  return normalizeItemResponse(payload);
}

export async function updateFeedbackProfile(
  nickname: string,
): Promise<{ readonly identity: FeedbackIdentityState }> {
  const payload = await feedbackRequest<unknown>("profile", {
    method: "POST",
    body: { nickname },
  });
  const record = asRecord(payload);
  const identity =
    record && "identity" in record && asRecord(record.identity) !== null
      ? (record.identity as FeedbackIdentityState)
      : (payload as FeedbackIdentityState);
  return { identity };
}

export async function previewSessionDiagnostic(
  input: { readonly threadId: string; readonly includeConversationText: boolean },
  signal?: AbortSignal,
): Promise<SessionDiagnosticPreview> {
  const payload = await feedbackRequest<unknown>("diagnostic/preview", {
    method: "POST",
    body: input,
    ...(signal ? { signal } : {}),
  });
  const record = asRecord(payload);
  if (record && "preview" in record && asRecord(record.preview) !== null) {
    return record.preview as SessionDiagnosticPreview;
  }
  return payload as SessionDiagnosticPreview;
}

export async function submitFeedback(
  payload: FeedbackSubmitRequest,
): Promise<FeedbackSubmitResponse> {
  const response = await feedbackRequest<FeedbackSubmitResponse>("submit", {
    method: "POST",
    body: payload,
  });
  const parsedItem = parseFeedbackItem(response.item);
  if (!parsedItem) {
    throw createFeedbackApiError("提交成功但返回数据异常。", 502, "INVALID_ITEM");
  }
  return {
    ...response,
    item: parsedItem,
  };
}

export async function replyToFeedback(input: {
  readonly number: number;
  readonly body: string;
}): Promise<{ readonly reply: FeedbackReply; readonly item: FeedbackItem }> {
  const response = await feedbackRequest<{
    readonly reply: FeedbackReply;
    readonly item: FeedbackItem;
  }>("reply", {
    method: "POST",
    body: input,
  });
  const parsedItem = parseFeedbackItem(response.item);
  if (!parsedItem) {
    throw createFeedbackApiError("回复数据格式异常。", 502, "INVALID_ITEM");
  }
  return {
    reply: response.reply,
    item: parsedItem,
  };
}

export async function signoffFeedback(input: {
  readonly number: number;
  readonly signedBy?: string;
}): Promise<{ readonly signoff: FeedbackSignoff; readonly item: FeedbackItem }> {
  const response = await feedbackRequest<{
    readonly signoff: FeedbackSignoff;
    readonly item: FeedbackItem;
  }>("signoff", {
    method: "POST",
    body: input,
  });
  const parsedItem = parseFeedbackItem(response.item);
  if (!parsedItem) {
    throw createFeedbackApiError("签收数据格式异常。", 502, "INVALID_ITEM");
  }
  return {
    signoff: response.signoff,
    item: parsedItem,
  };
}

export async function fetchFeedbackDraft(
  draftId: string,
  signal?: AbortSignal,
): Promise<{ readonly draft: FeedbackDraft }> {
  const encoded = encodeURIComponent(draftId);
  const payload = await feedbackRequest<unknown>(
    `drafts/${encoded}`,
    signal ? { signal } : {},
  );
  const record = asRecord(payload);
  const draft =
    record && "draft" in record && asRecord(record.draft) !== null
      ? (record.draft as FeedbackDraft)
      : (payload as FeedbackDraft);
  return { draft };
}

export async function deleteFeedbackDraft(
  draftId: string,
): Promise<{ readonly deleted: boolean }> {
  const encoded = encodeURIComponent(draftId);
  return feedbackRequest<{ readonly deleted: boolean }>(`drafts/${encoded}`, {
    method: "DELETE",
  });
}

export const FEEDBACK_CATEGORY_LABELS: Readonly<Record<FeedbackCategory, string>> = {
  bug: "Bug",
  improvement: "已有功能意见",
  feature: "新功能请求",
};

export const FEEDBACK_CATEGORY_BADGE_CLASSES: Readonly<Record<FeedbackCategory, string>> = {
  bug: "border-rose-500/20 bg-rose-500/10 text-rose-700 dark:border-rose-400/25 dark:bg-rose-400/14 dark:text-rose-300",
  improvement:
    "border-sky-500/20 bg-sky-500/10 text-sky-700 dark:border-sky-400/25 dark:bg-sky-400/14 dark:text-sky-300",
  feature:
    "border-teal-500/20 bg-teal-500/10 text-teal-700 dark:border-teal-400/25 dark:bg-teal-400/14 dark:text-teal-300",
};

export const FEEDBACK_STATUS_LABELS: Readonly<Record<FeedbackStatus, string>> = {
  proposed: "已提议",
  accepted: "已接管",
  resolved: "已解决",
  declined: "已搁置",
};

export function getAvatarInitials(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) return "?";
  const firstChar = Array.from(trimmed)[0] ?? "?";
  if (/[\u4e00-\u9fff]/.test(firstChar)) {
    return firstChar;
  }
  const parts = trimmed.split(/\s+/).filter(Boolean);
  if (parts.length >= 2) {
    const a = Array.from(parts[0] ?? "")[0] ?? "";
    const b = Array.from(parts[1] ?? "")[0] ?? "";
    return `${a}${b}`.toUpperCase();
  }
  return Array.from(trimmed).slice(0, 2).join("").toUpperCase();
}

export function formatRelativeTimeZh(isoDate: string, nowMs = Date.now()): string {
  const parsed = Date.parse(isoDate);
  if (!Number.isFinite(parsed)) return "";
  const diffSeconds = Math.max(0, Math.floor((nowMs - parsed) / 1000));
  if (diffSeconds < 60) return "刚刚";
  const diffMinutes = Math.floor(diffSeconds / 60);
  if (diffMinutes < 60) return `${diffMinutes} 分钟前`;
  const diffHours = Math.floor(diffMinutes / 60);
  if (diffHours < 24) return `${diffHours} 小时前`;
  const diffDays = Math.floor(diffHours / 24);
  if (diffDays < 7) return `${diffDays} 天前`;
  const diffWeeks = Math.floor(diffDays / 7);
  if (diffWeeks < 5) return `${diffWeeks} 周前`;
  const diffMonths = Math.floor(diffDays / 30);
  if (diffMonths < 12) return `${diffMonths} 个月前`;
  const diffYears = Math.floor(diffDays / 365);
  return `${diffYears} 年前`;
}

export function formatCalendarDateZh(isoDate: string): string {
  const parsed = Date.parse(isoDate);
  if (!Number.isFinite(parsed)) return isoDate;
  try {
    return new Date(parsed).toLocaleDateString("zh-CN", {
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    });
  } catch {
    return isoDate;
  }
}

export function formatByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb < 10 ? kb.toFixed(1) : Math.round(kb)} KB`;
  const mb = kb / 1024;
  return `${mb.toFixed(2)} MB`;
}

export function openExternalFeedbackUrl(url: string): void {
  const bridge = window.desktopBridge;
  if (bridge && typeof bridge.openExternal === "function") {
    void bridge.openExternal(url);
    return;
  }
  window.open(url, "_blank", "noopener,noreferrer");
}
