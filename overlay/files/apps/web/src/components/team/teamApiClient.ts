import {
  TEAM_MAX_IMAGE_BYTES,
  TEAM_RECONNECT_INITIAL_MS,
  TEAM_RECONNECT_MAX_MS,
  decodeBase64DataUrlBytes,
  type ArtifactCollabMode,
  type ArtifactCollabSessionInfo,
  type TeamAuditEntry,
  type TeamChannel,
  type TeamMessageQuery,
  type TeamMessagesResponse,
  type TeamShareableThread,
  type TeamDraft,
  type TeamImageUploadInput,
  type TeamInviteCreated,
  type TeamInviteRecord,
  type TeamMembersView,
  type TeamMessage,
  type TeamPolicy,
  type TeamStatusResponse,
  type TeamSubmitResult,
  type TeamWireEvent,
} from "@t3tools/shared/xtworkTeam";
import { readDesktopPrimaryBearerToken } from "../../environments/primary/desktopAuth";
import { formatXtworkError } from "../xtwork/xtworkErrorMessages";
import { calculateImageCompressionParams, parseSseChunk } from "./teamViewHelpers";

export const TEAM_STATUS_CHANGED_EVENT = "xtwork:team-status-changed";

export function dispatchTeamStatusChanged(status?: TeamStatusResponse): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(
    new CustomEvent<TeamStatusResponse | undefined>(TEAM_STATUS_CHANGED_EVENT, {
      detail: status,
    }),
  );
}

export type TeamApiError = Error & {
  readonly status: number;
  readonly code?: string;
};

export interface TeamSearchResult extends TeamMessage {
  readonly channelName: string;
}

export interface TeamHostEnableInput {
  readonly port?: number;
  readonly hostName?: string;
  readonly teamName?: string;
  readonly email?: string;
  readonly relayEnabled?: boolean;
  readonly relayUrl?: string;
  readonly relayToken?: string;
}

export interface TeamHostRelayUpdateInput {
  readonly enabled?: boolean;
  readonly serverUrl?: string;
  readonly relayToken?: string;
  readonly regenerateCode?: boolean;
}

export interface TeamInviteCreateInput {
  readonly name?: string;
  readonly ttlHours?: number;
}

export interface TeamJoinInput {
  readonly inviteLink: string;
  readonly name: string;
  readonly email?: string;
}

export interface TeamProfileUpdateInput {
  readonly name?: string;
  readonly email?: string;
}

export interface TeamSubmitInput {
  readonly text: string;
  readonly files?: ReadonlyArray<TeamImageUploadInput>;
  readonly replyToId?: string;
  readonly quote?: string;
  readonly askTeamAi?: boolean;
  readonly sentAtTimeZone?: string;
}

export interface TeamEventStreamOptions {
  readonly onEvent: (event: TeamWireEvent) => void;
  readonly onConnectionChange?: (connected: boolean) => void;
  readonly onError?: (error: Error) => void;
}

export interface TeamEventStreamSubscription {
  readonly close: () => void;
}

function createTeamApiError(message: string, status: number, code?: string): TeamApiError {
  const error = new Error(message) as TeamApiError;
  Object.defineProperty(error, "status", { value: status, enumerable: true });
  if (code !== undefined) {
    Object.defineProperty(error, "code", { value: code, enumerable: true });
  }
  return error;
}

export function isTeamApiError(error: unknown): error is TeamApiError {
  return error instanceof Error && typeof Reflect.get(error, "status") === "number";
}

export function getTeamErrorMessage(
  error: unknown,
  fallback: string,
  options?: { readonly draftPreserved?: boolean },
): string {
  return formatXtworkError(error, {
    lang: "zh",
    fallback,
    ...(options?.draftPreserved ? { draftPreserved: true } : {}),
  });
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

async function teamRequest<T>(
  path: string,
  options: {
    readonly method?: "GET" | "POST" | "PATCH" | "DELETE";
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
  const response = await fetch(`/api/xtwork/team/${path}`, {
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
    throw createTeamApiError(message, response.status, code);
  }
  return rawPayload as T;
}

export function fetchTeamStatus(signal?: AbortSignal): Promise<TeamStatusResponse> {
  return teamRequest<TeamStatusResponse>("status", signal ? { signal } : {});
}

export function enableTeamHost(input: TeamHostEnableInput): Promise<TeamStatusResponse> {
  return teamRequest<TeamStatusResponse>("host/enable", {
    method: "POST",
    body: input,
  });
}

export function disableTeamHost(): Promise<TeamStatusResponse> {
  return teamRequest<TeamStatusResponse>("host/disable", {
    method: "POST",
  });
}

export function updateTeamHostRelay(input: TeamHostRelayUpdateInput): Promise<TeamStatusResponse> {
  return teamRequest<TeamStatusResponse>("host/relay", {
    method: "POST",
    body: input,
  });
}

export function createTeamHostInvite(
  input: TeamInviteCreateInput = {},
): Promise<TeamInviteCreated> {
  return teamRequest<TeamInviteCreated>("host/invites", {
    method: "POST",
    body: input,
  });
}

export function fetchTeamHostInvites(
  signal?: AbortSignal,
): Promise<{ readonly invites: ReadonlyArray<TeamInviteRecord> }> {
  return teamRequest<{ readonly invites: ReadonlyArray<TeamInviteRecord> }>(
    "host/invites",
    signal ? { signal } : {},
  );
}

export function revokeTeamHostInvite(id: string): Promise<{ readonly revoked: boolean }> {
  return teamRequest<{ readonly revoked: boolean }>(`host/invites/${encodeURIComponent(id)}`, {
    method: "DELETE",
  });
}

export function fetchTeamMembers(signal?: AbortSignal): Promise<TeamMembersView> {
  return teamRequest<TeamMembersView>("members", signal ? { signal } : {});
}

export function revokeTeamMember(id: string): Promise<{ readonly revoked: boolean }> {
  return teamRequest<{ readonly revoked: boolean }>(`members/${encodeURIComponent(id)}/revoke`, {
    method: "POST",
  });
}

export function fetchTeamPolicy(
  signal?: AbortSignal,
): Promise<{ readonly policy: TeamPolicy }> {
  return teamRequest<{ readonly policy: TeamPolicy }>("policy", signal ? { signal } : {});
}

export function updateTeamPolicy(
  input: Partial<TeamPolicy>,
): Promise<{ readonly policy: TeamPolicy }> {
  return teamRequest<{ readonly policy: TeamPolicy }>("policy", {
    method: "POST",
    body: input,
  });
}

export function joinTeam(input: TeamJoinInput): Promise<TeamStatusResponse> {
  return teamRequest<TeamStatusResponse>("join", {
    method: "POST",
    body: input,
  });
}

export function leaveTeam(): Promise<TeamStatusResponse> {
  return teamRequest<TeamStatusResponse>("leave", {
    method: "POST",
  });
}

export function updateTeamProfile(input: TeamProfileUpdateInput): Promise<TeamStatusResponse> {
  return teamRequest<TeamStatusResponse>("profile", {
    method: "POST",
    body: input,
  });
}

export function fetchTeamChannels(
  signal?: AbortSignal,
): Promise<{ readonly channels: ReadonlyArray<TeamChannel> }> {
  return teamRequest<{ readonly channels: ReadonlyArray<TeamChannel> }>(
    "channels",
    signal ? { signal } : {},
  );
}

export function createTeamChannel(input: {
  readonly name: string;
}): Promise<{ readonly channel: TeamChannel }> {
  return teamRequest<{ readonly channel: TeamChannel }>("channels", {
    method: "POST",
    body: input,
  });
}

export function fetchTeamChannelMessages(
  channelId: string,
  options: TeamMessageQuery = {},
  signal?: AbortSignal,
): Promise<TeamMessagesResponse & { readonly offlineCached?: boolean }> {
  const params = new URLSearchParams({ limit: String(options.limit ?? 100) });
  if (options.afterSeq !== undefined) params.set("afterSeq", String(options.afterSeq));
  if (options.beforeSeq !== undefined) params.set("beforeSeq", String(options.beforeSeq));
  return teamRequest(
    `channels/${encodeURIComponent(channelId)}/messages?${params}`,
    signal ? { signal } : {},
  );
}

export function renameTeamChannel(channelId: string, name: string) {
  return teamRequest<{ channel: TeamChannel }>(`channels/${encodeURIComponent(channelId)}`, {
    method: "PATCH",
    body: { name },
  });
}

export function archiveTeamChannel(channelId: string) {
  return teamRequest<{ channel: TeamChannel }>(
    `channels/${encodeURIComponent(channelId)}/archive`,
    { method: "POST" },
  );
}

export function unarchiveTeamChannel(channelId: string) {
  return teamRequest<{ channel: TeamChannel }>(
    `channels/${encodeURIComponent(channelId)}/unarchive`,
    { method: "POST" },
  );
}

export function fetchShareableThreads(signal?: AbortSignal) {
  return teamRequest<{ threads: readonly TeamShareableThread[] }>(
    "shareable-threads",
    signal ? { signal } : {},
  );
}

export function shareTeamThread(input: { threadId: string; name?: string }) {
  return teamRequest<{ channel: TeamChannel }>("channels/share", { method: "POST", body: input });
}

export function unshareTeamThread(channelId: string) {
  return teamRequest<{ unshared: boolean }>(`channels/${encodeURIComponent(channelId)}/unshare`, {
    method: "POST",
  });
}

export function stopTeamChannelGeneration(channelId: string) {
  return teamRequest<{ stopped: boolean }>(`channels/${encodeURIComponent(channelId)}/stop`, {
    method: "POST",
  });
}

export function updateTeamChannelCollabMode(
  channelId: string,
  mode: ArtifactCollabMode,
): Promise<{ readonly channel: TeamChannel }> {
  return teamRequest<{ readonly channel: TeamChannel }>(
    `channels/${encodeURIComponent(channelId)}/collab-mode`,
    {
      method: "POST",
      body: { mode },
    },
  );
}

export function openTeamArtifactCollabSession(
  artifactId: string,
  options?: { readonly channelId?: string; readonly signal?: AbortSignal },
): Promise<ArtifactCollabSessionInfo> {
  return teamRequest<ArtifactCollabSessionInfo>(
    `artifacts/${encodeURIComponent(artifactId)}/collab-session`,
    {
      method: "POST",
      body: options?.channelId ? { channelId: options.channelId } : {},
      ...(options?.signal ? { signal: options.signal } : {}),
    },
  );
}

export function fetchTeamAuditEntries(limit?: number, signal?: AbortSignal) {
  return teamRequest<{ entries: readonly TeamAuditEntry[] }>(
    limit === undefined ? "audit" : `audit?limit=${limit}`,
    signal ? { signal } : {},
  );
}

export function submitTeamChannelMessage(
  channelId: string,
  input: TeamSubmitInput,
): Promise<TeamSubmitResult> {
  return teamRequest<TeamSubmitResult>(`channels/${encodeURIComponent(channelId)}/submit`, {
    method: "POST",
    body: { sentAtTimeZone: Intl.DateTimeFormat().resolvedOptions().timeZone, ...input },
  });
}

export function fetchTeamDraft(channelId: string, signal: AbortSignal) {
  return teamRequest<{ readonly draft: TeamDraft | null }>(
    `drafts?channelId=${encodeURIComponent(channelId)}`,
    { signal },
  );
}

export function saveTeamDraft(input: {
  readonly channelId: string;
  readonly text: string;
  readonly replyToId?: string;
}): Promise<{ readonly draft: TeamDraft }> {
  return teamRequest<{ readonly draft: TeamDraft }>("drafts", {
    method: "POST",
    body: input,
  });
}

export function clearTeamDraft(channelId?: string): Promise<{ readonly cleared: true }> {
  const path = channelId ? `drafts?channelId=${encodeURIComponent(channelId)}` : "drafts";
  return teamRequest<{ readonly cleared: true }>(path, {
    method: "DELETE",
  });
}

export function searchTeamMessages(
  query: string,
  signal?: AbortSignal,
): Promise<{ readonly results: ReadonlyArray<TeamSearchResult> }> {
  const params = new URLSearchParams();
  params.set("q", query);
  return teamRequest<{ readonly results: ReadonlyArray<TeamSearchResult> }>(
    `search?${params.toString()}`,
    signal ? { signal } : {},
  );
}

async function teamBinaryFetch(
  path: string,
  options: {
    readonly method?: "GET" | "POST";
    readonly body?: unknown;
    readonly signal?: AbortSignal;
  } = {},
): Promise<Response> {
  const token = await readDesktopPrimaryBearerToken();
  const headers: Record<string, string> = {};
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  if (options.body !== undefined) {
    headers["Content-Type"] = "application/json";
  }
  const response = await fetch(`/api/xtwork/team/${path}`, {
    method: options.method ?? "GET",
    headers,
    cache: "no-store",
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
  });
  if (!response.ok) {
    const rawPayload = await response.json().catch(() => null);
    const record = asRecord(rawPayload);
    const rawMessage =
      record && typeof record.error === "string" && record.error.trim().length > 0
        ? record.error.trim()
        : `请求失败 (HTTP ${response.status})`;
    const message = formatXtworkError(rawMessage, { lang: "zh" });
    const code =
      record && typeof record.code === "string" && record.code.trim().length > 0
        ? record.code.trim()
        : undefined;
    throw createTeamApiError(message, response.status, code);
  }
  return response;
}

export async function fetchTeamArtifactSnapshot(
  artifactId: string,
  format: "html" | "json" = "html",
  options?: { readonly channelId?: string; readonly signal?: AbortSignal },
): Promise<{ readonly contentType: string; readonly body: string }> {
  const params = new URLSearchParams({ format });
  if (options?.channelId) params.set("channelId", options.channelId);
  const response = await teamBinaryFetch(
    `artifacts/${encodeURIComponent(artifactId)}/snapshot?${params.toString()}`,
    options?.signal ? { signal: options.signal } : {},
  );
  const body = await response.text();
  return {
    contentType: response.headers.get("content-type") ?? "text/html; charset=utf-8",
    body,
  };
}

function parseContentDispositionFilename(header: string | null): string | null {
  if (!header) return null;
  const match = /filename="([^"]+)"/u.exec(header);
  return match?.[1] ?? null;
}

export async function exportTeamArtifact(
  artifactId: string,
  format: string,
  options?: { readonly channelId?: string; readonly signal?: AbortSignal },
): Promise<{ readonly filename: string | null; readonly contentType: string }> {
  const response = await teamBinaryFetch(
    `artifacts/${encodeURIComponent(artifactId)}/export`,
    {
      method: "POST",
      body: {
        format,
        ...(options?.channelId ? { channelId: options.channelId } : {}),
      },
      ...(options?.signal ? { signal: options.signal } : {}),
    },
  );
  const blob = await response.blob();
  const filename =
    parseContentDispositionFilename(response.headers.get("content-disposition")) ??
    `artifact.${format}`;
  const contentType = response.headers.get("content-type") ?? "application/octet-stream";
  const objectUrl = URL.createObjectURL(blob);
  try {
    const anchor = document.createElement("a");
    anchor.href = objectUrl;
    anchor.download = filename;
    anchor.rel = "noopener";
    document.body.append(anchor);
    anchor.click();
    anchor.remove();
  } finally {
    window.setTimeout(() => URL.revokeObjectURL(objectUrl), 10_000);
  }
  return { filename, contentType };
}

function isTeamWireEventPayload(value: unknown): value is TeamWireEvent {
  const record = asRecord(value);
  return record !== null && typeof record.type === "string" && typeof record.timestamp === "string";
}

function sleepWithAbort(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = window.setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      window.clearTimeout(timer);
      resolve();
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export function subscribeTeamEvents(
  options: TeamEventStreamOptions,
): TeamEventStreamSubscription {
  let closed = false;
  let activeController: AbortController | null = null;
  let delayMs = TEAM_RECONNECT_INITIAL_MS;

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

        const response = await fetch("/api/xtwork/team/events", {
          method: "GET",
          headers,
          cache: "no-store",
          signal: controller.signal,
        });

        if (!response.ok || !response.body) {
          throw createTeamApiError(
            formatXtworkError(`HTTP ${response.status}`, {
              lang: "zh",
              fallback: `团队实时通道连接失败 (HTTP ${response.status})`,
            }),
            response.status,
          );
        }

        delayMs = TEAM_RECONNECT_INITIAL_MS;
        options.onConnectionChange?.(true);

        const reader = response.body.getReader();
        const decoder = new TextDecoder("utf-8");
        let buffer = "";

        while (!closed) {
          const { done, value } = await reader.read();
          if (closed || done) break;
          buffer += decoder.decode(value, { stream: true });
          const parsed = parseSseChunk(buffer);
          buffer = parsed.remainder;
          for (const frame of parsed.events) {
            if (frame.event !== "team" && frame.event !== "message") continue;
            const trimmed = frame.data.trim();
            if (!trimmed) continue;
            try {
              const payload: unknown = JSON.parse(trimmed);
              if (isTeamWireEventPayload(payload)) {
                options.onEvent(payload);
              }
            } catch {
              continue;
            }
          }
        }
      } catch (error: unknown) {
        if (closed || controller.signal.aborted) {
          break;
        }
        options.onError?.(
          error instanceof Error ? error : new Error("团队实时通道断开，正在重试。"),
        );
      } finally {
        if (activeController === controller) {
          activeController = null;
        }
        options.onConnectionChange?.(false);
      }

      if (closed) break;
      const waitController = new AbortController();
      activeController = waitController;
      const jitter = Math.floor(Math.random() * 200);
      await sleepWithAbort(delayMs + jitter, waitController.signal);
      delayMs = Math.min(TEAM_RECONNECT_MAX_MS, Math.round(delayMs * 1.8));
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

export async function fetchTeamAttachmentObjectUrl(
  url: string,
  signal?: AbortSignal,
): Promise<{ readonly src: string; readonly revoke: () => void }> {
  if (!/^\/api\/xtwork\/team\/files\/[^/?#\\]+$/u.test(url)) {
    throw createTeamApiError("无效的团队图片地址。", 400);
  }
  const token = await readDesktopPrimaryBearerToken();
  const headers: Record<string, string> = {};
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  const response = await fetch(url, {
    method: "GET",
    headers,
    ...(signal ? { signal } : {}),
  });
  if (!response.ok) {
    throw createTeamApiError(
      formatXtworkError(`HTTP ${response.status}`, {
        lang: "zh",
        fallback: `图片加载失败 (HTTP ${response.status})`,
      }),
      response.status,
    );
  }
  const blob = await response.blob();
  const objectUrl = URL.createObjectURL(blob);
  return {
    src: objectUrl,
    revoke: () => URL.revokeObjectURL(objectUrl),
  };
}

function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === "string") {
        resolve(reader.result);
      } else {
        reject(new Error("无法读取图片内容。"));
      }
    };
    reader.onerror = () => reject(new Error("读取图片文件失败。"));
    reader.readAsDataURL(file);
  });
}

function loadImageElement(file: File): Promise<{ readonly img: HTMLImageElement; readonly revoke: () => void }> {
  return new Promise((resolve, reject) => {
    const objectUrl = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => resolve({ img, revoke: () => URL.revokeObjectURL(objectUrl) });
    img.onerror = () => {
      URL.revokeObjectURL(objectUrl);
      reject(new Error("无法解析图片尺寸。"));
    };
    img.src = objectUrl;
  });
}

function replaceFilenameExtension(filename: string, mimeType: string): string {
  const base = filename.trim() || "screenshot";
  if (mimeType !== "image/jpeg") return base;
  if (/\.jpe?g$/iu.test(base)) return base;
  return `${base.replace(/\.[^.]+$/u, "")}.jpg`;
}

export async function compressTeamImageFile(file: File): Promise<TeamImageUploadInput> {
  if (!file.type.startsWith("image/")) {
    throw new Error("仅支持上传图片文件。");
  }

  let dataUrl: string;
  let mimeType = file.type.toLowerCase();

  try {
    const { img, revoke } = await loadImageElement(file);
    try {
      const params = calculateImageCompressionParams({
        width: img.naturalWidth || img.width || 1,
        height: img.naturalHeight || img.height || 1,
        byteSize: file.size,
        mimeType,
      });

      if (!params.shouldReencode) {
        dataUrl = await readFileAsDataUrl(file);
      } else {
        const canvas = document.createElement("canvas");
        canvas.width = params.targetWidth;
        canvas.height = params.targetHeight;
        const ctx = canvas.getContext("2d");
        if (!ctx) {
          dataUrl = await readFileAsDataUrl(file);
        } else {
          if (params.outputMimeType === "image/jpeg") {
            ctx.fillStyle = "#ffffff";
            ctx.fillRect(0, 0, canvas.width, canvas.height);
          }
          ctx.imageSmoothingEnabled = true;
          ctx.imageSmoothingQuality = "high";
          ctx.drawImage(img, 0, 0, canvas.width, canvas.height);

          mimeType = params.outputMimeType;
          const qualities = [params.quality, 0.72, 0.58];
          dataUrl = canvas.toDataURL(mimeType, params.quality);
          for (const candidateQuality of qualities) {
            const candidate = canvas.toDataURL(mimeType, candidateQuality);
            const decoded = decodeBase64DataUrlBytes(candidate);
            dataUrl = candidate;
            if (decoded && decoded.byteLength <= TEAM_MAX_IMAGE_BYTES) {
              break;
            }
          }
        }
      }
    } finally {
      revoke();
    }
  } catch {
    dataUrl = await readFileAsDataUrl(file);
  }

  const verified = decodeBase64DataUrlBytes(dataUrl);
  if (!verified) {
    throw new Error("图片编码无效，请更换其他图片重试。");
  }
  if (verified.byteLength > TEAM_MAX_IMAGE_BYTES) {
    throw new Error("图片压缩后仍超过 8 MB 限制，请裁剪后再发送。");
  }

  return {
    filename: replaceFilenameExtension(file.name, verified.mimeType),
    mimeType: verified.mimeType,
    dataUrl,
  };
}
