// @effect-diagnostics nodeBuiltinImport:off globalFetch:off globalDate:off globalTimers:off extendsNativeError:off
import * as fs from "node:fs";
import * as nodePath from "node:path";

import {
  extractArtifactIdFromUrl,
  isValidArtifactUrl,
} from "@t3tools/shared/xtworkArtifacts";

import {
  SAMPLE_REFUSAL_CODES,
  type AdapterSampleCaps,
  type HarnessOptions,
  type MediaOptions,
  type MediaRunContext,
  type MediaRunResult,
  type SampleOptions,
  type SampleRound,
  type SampleRoundResult,
  type SampleRoundStop,
  type SampleRunContext,
  type SessionModelChoice,
  type SessionModelsResult,
  type StartSessionRequest,
} from "../vendor/open-artifacts/harness-kit.mjs";

export const DEFAULT_SAMPLE_TIMEOUT_MS = 45_000;
export const DEFAULT_SAMPLE_MAX_PROMPT_BYTES = 256 * 1024;
export const DEFAULT_SAMPLE_MAX_OUTPUT_TOKENS = 8_192;
export const DEFAULT_SAMPLE_MAX_RESPONSE_BYTES = 512 * 1024;
export const DEFAULT_MEDIA_TIMEOUT_MS = 60_000;
export const DEFAULT_MEDIA_MAX_PAYLOAD_BYTES = 20 * 1024 * 1024;

export type SampleRefusalCode = (typeof SAMPLE_REFUSAL_CODES)[number];
export type MediaRefusalCode =
  | "rate_limited"
  | "unavailable"
  | "not_granted"
  | "session_expired"
  | "unsupported"
  | "invalid_request";

const SAMPLE_REFUSAL_CODE_SET = new Set<string>(SAMPLE_REFUSAL_CODES);
const MEDIA_REFUSAL_CODE_SET = new Set<string>([
  "rate_limited",
  "unavailable",
  "not_granted",
  "session_expired",
  "unsupported",
  "invalid_request",
]);

const ANTHROPIC_PROVIDER_TYPES = new Set<string>([
  "anthropic",
  "anthropic-compatible",
  "qwen-anthropic",
  "kimi-coding",
  "zhipu-coding",
  "zhipu-coding-team",
  "minimax",
  "xiaomi-token-plan",
  "qwen-token-plan",
]);

export class ArtifactsBridgeError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "ArtifactsBridgeError";
    this.code = code;
  }
}

export type SampleProtocol = "openai-completions" | "anthropic-messages";

export interface ResolvedSampleTarget {
  readonly protocol: SampleProtocol;
  readonly endpointUrl: string;
  readonly model: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly apiKey?: string;
  readonly gatewayToken?: string;
}

export type ResolveSampleTargetFn = (
  round: SampleRound,
) => ResolvedSampleTarget | null | Promise<ResolvedSampleTarget | null>;

export type SampleRunnerFn = (
  round: SampleRound,
  context: SampleRunContext,
) => Promise<SampleRoundResult>;

export interface ArtifactsSampleBridgeOptions {
  readonly sampleRunner?: SampleRunnerFn | undefined;
  readonly resolveModelTarget?: ResolveSampleTargetFn | undefined;
  readonly fetchImpl?: typeof fetch | undefined;
  readonly timeoutMs?: number | undefined;
  readonly maxPromptBytes?: number | undefined;
  readonly maxOutputTokens?: number | undefined;
  readonly maxResponseBytes?: number | undefined;
  readonly caps?: Partial<AdapterSampleCaps> | undefined;
}

export type ArtifactsMediaKind = "image" | "speech" | "transcript";

export type MediaBackendRunFn = (
  request: Record<string, unknown>,
  context: MediaRunContext,
) => Promise<MediaRunResult>;

export interface ArtifactsMediaBackends {
  readonly image?: MediaBackendRunFn;
  readonly speech?: MediaBackendRunFn;
  readonly transcript?: MediaBackendRunFn;
}

export interface ArtifactsMediaBridgeOptions {
  readonly backends?: ArtifactsMediaBackends;
  readonly timeoutMs?: number;
  readonly maxPayloadBytes?: number;
}

export type DispatchStartSessionFn = (
  request: StartSessionRequest,
) =>
  | Promise<{ readonly session?: string; readonly workspace?: string } | false | void>
  | { readonly session?: string; readonly workspace?: string }
  | false
  | void;

export interface StartSessionBridgeOptions {
  readonly dispatchStartSession?: DispatchStartSessionFn;
  readonly fallbackStartSession?: DispatchStartSessionFn;
}

export type ResolveSessionModelsFn = () => SessionModelsResult | Promise<SessionModelsResult>;

export interface SessionModelsBridgeOptions {
  readonly resolveSessionModels?: ResolveSessionModelsFn | undefined;
}

export interface GatewayChannelModelSummary {
  readonly id: string;
  readonly name: string;
  readonly enabled: boolean;
}

export interface GatewayChannelSummary {
  readonly id: string;
  readonly name: string;
  readonly provider: string;
  readonly enabled: boolean;
  readonly hasCredentials: boolean;
  readonly models: ReadonlyArray<GatewayChannelModelSummary>;
}

export interface GatewayChannelsSnapshot {
  readonly channels: ReadonlyArray<GatewayChannelSummary>;
  readonly defaultModelSlug: string | null;
}

export interface GatewayBridgeSource {
  readonly getGatewayPort: () => number | undefined;
  readonly getGatewayToken: () => string | undefined;
  readonly getChannelsSnapshot: () => GatewayChannelsSnapshot | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function redactBridgeSecrets(
  input: string,
  extraSecrets: readonly (string | undefined)[] = [],
): string {
  let output = input;
  for (const secret of extraSecrets) {
    if (typeof secret === "string" && secret.length >= 6) {
      output = output.split(secret).join("[REDACTED]");
    }
  }
  output = output.replace(/\bBearer\s+[A-Za-z0-9._~+/-]+=*/giu, "Bearer [REDACTED]");
  output = output.replace(/\b(?:sk|rk|pk|gho|ghp|github_pat|xai)-[A-Za-z0-9_-]{8,}/gu, "[REDACTED]");
  output = output.replace(
    /((?:api[_-]?key|x-api-key|x-xtwork-gateway-token|authorization|token|secret)\s*[:=]\s*)["']?[^\s"',;}{]+["']?/giu,
    "$1[REDACTED]",
  );
  return output;
}

function createAbortError(message: string): Error {
  const error = new Error(message);
  error.name = "AbortError";
  return error;
}

function isAbortError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return error.name === "AbortError" || error.name === "TimeoutError";
}

function positiveIntOr(value: number | undefined, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 1) return fallback;
  return Math.floor(value);
}

function measureSamplePromptBytes(round: SampleRound): number {
  let total = Buffer.byteLength(typeof round.system === "string" ? round.system : "", "utf8");
  try {
    total += Buffer.byteLength(JSON.stringify(round.turns ?? []), "utf8");
  } catch {
    return Number.MAX_SAFE_INTEGER;
  }
  if (Array.isArray(round.tools) && round.tools.length > 0) {
    try {
      total += Buffer.byteLength(JSON.stringify(round.tools), "utf8");
    } catch {
      return Number.MAX_SAFE_INTEGER;
    }
  }
  return total;
}

function clampMaxOutputTokens(requested: number | undefined, cap: number): number {
  if (typeof requested !== "number" || !Number.isFinite(requested)) {
    return Math.max(1, cap);
  }
  return Math.min(cap, Math.max(1, Math.floor(requested)));
}

function normalizeTurnText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const part of content) {
      if (typeof part === "string") {
        parts.push(part);
      } else if (isRecord(part) && typeof part.text === "string") {
        parts.push(part.text);
      }
    }
    return parts.join("\n");
  }
  if (isRecord(content) && typeof content.text === "string") {
    return content.text;
  }
  try {
    return JSON.stringify(content ?? "");
  } catch {
    return "";
  }
}

function toOpenAiMessages(round: SampleRound): Array<{ readonly role: string; readonly content: string }> {
  const messages: Array<{ readonly role: string; readonly content: string }> = [];
  if (typeof round.system === "string" && round.system.trim() !== "") {
    messages.push({ role: "system", content: round.system });
  }
  for (const turn of Array.isArray(round.turns) ? round.turns : []) {
    const role = turn.role === "assistant" || turn.role === "system" ? turn.role : "user";
    messages.push({ role, content: normalizeTurnText(turn.content) });
  }
  return messages;
}

function toAnthropicMessages(round: SampleRound): Array<{ readonly role: "user" | "assistant"; readonly content: string }> {
  const messages: Array<{ readonly role: "user" | "assistant"; readonly content: string }> = [];
  for (const turn of Array.isArray(round.turns) ? round.turns : []) {
    const role = turn.role === "assistant" ? "assistant" : "user";
    messages.push({ role, content: normalizeTurnText(turn.content) });
  }
  if (messages.length === 0) {
    messages.push({ role: "user", content: "" });
  }
  return messages;
}

function mapHttpStatusToSampleCode(status: number, bodyText: string): SampleRefusalCode {
  if (status === 429) return "rate_limited";
  if (status === 401) return "session_expired";
  if (status === 403) return "not_granted";
  if (status === 413) return "prompt_too_large";
  if (
    status === 400 &&
    /context[_\s-]?length|prompt[_\s-]?too[_\s-]?long|maximum context|too many tokens|input is too long/iu.test(
      bodyText,
    )
  ) {
    return "prompt_too_large";
  }
  return "unavailable";
}

function mapOpenAiStopReason(reason: unknown): SampleRoundStop {
  if (reason === "length" || reason === "max_tokens") return "length";
  if (reason === "tool_calls" || reason === "function_call") return "tools";
  if (reason === "content_filter") return "refusal";
  return "end";
}

function mapAnthropicStopReason(reason: unknown): SampleRoundStop {
  if (reason === "max_tokens") return "length";
  if (reason === "tool_use") return "tools";
  if (reason === "refusal") return "refusal";
  return "end";
}

async function readResponseTextBounded(
  response: Response,
  maxBytes: number,
  signal: AbortSignal,
): Promise<string> {
  if (!response.body) {
    const text = await response.text();
    if (Buffer.byteLength(text, "utf8") > maxBytes) {
      throw new ArtifactsBridgeError("unavailable", "模型响应体积超出安全上限。");
    }
    return text;
  }
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  const onAbort = () => {
    void reader.cancel().catch(() => undefined);
  };
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    while (true) {
      if (signal.aborted) {
        throw createAbortError("Sampling aborted.");
      }
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new ArtifactsBridgeError("unavailable", "模型响应体积超出安全上限。");
      }
      chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
    }
  } finally {
    signal.removeEventListener("abort", onAbort);
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total).toString("utf8");
}

async function consumeSseLines(
  response: Response,
  maxBytes: number,
  signal: AbortSignal,
  onDataLine: (data: string) => void,
): Promise<void> {
  if (!response.body) {
    const text = await response.text();
    if (Buffer.byteLength(text, "utf8") > maxBytes) {
      throw new ArtifactsBridgeError("unavailable", "模型流式响应体积超出安全上限。");
    }
    for (const rawLine of text.split(/\r?\n/u)) {
      if (rawLine.startsWith("data:")) {
        onDataLine(rawLine.slice(5).trim());
      }
    }
    return;
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8");
  let totalBytes = 0;
  let buffer = "";
  const onAbort = () => {
    void reader.cancel().catch(() => undefined);
  };
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    while (true) {
      if (signal.aborted) {
        throw createAbortError("Sampling aborted.");
      }
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new ArtifactsBridgeError("unavailable", "模型流式响应体积超出安全上限。");
      }
      buffer += decoder.decode(value, { stream: true });
      let newlineIndex = buffer.indexOf("\n");
      while (newlineIndex >= 0) {
        const line = buffer.slice(0, newlineIndex).replace(/\r$/u, "");
        buffer = buffer.slice(newlineIndex + 1);
        if (line.startsWith("data:")) {
          onDataLine(line.slice(5).trim());
        }
        newlineIndex = buffer.indexOf("\n");
      }
    }
    buffer += decoder.decode();
    if (buffer.startsWith("data:")) {
      onDataLine(buffer.slice(5).trim());
    }
  } finally {
    signal.removeEventListener("abort", onAbort);
    reader.releaseLock();
  }
}

async function runWithLinkedTimeout<T>(
  parentSignal: AbortSignal,
  timeoutMs: number,
  timeoutMessage: string,
  work: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  if (parentSignal.aborted) {
    throw createAbortError("Operation aborted.");
  }
  const controller = new AbortController();
  let timedOut = false;
  let rejectTimeout: ((reason: Error) => void) | null = null;

  const onParentAbort = () => {
    if (!controller.signal.aborted) {
      controller.abort();
    }
    rejectTimeout?.(createAbortError("Operation aborted."));
  };
  parentSignal.addEventListener("abort", onParentAbort, { once: true });

  const timer = setTimeout(() => {
    timedOut = true;
    if (!controller.signal.aborted) {
      controller.abort();
    }
    rejectTimeout?.(new ArtifactsBridgeError("unavailable", timeoutMessage));
  }, timeoutMs);
  timer.unref?.();

  const abortRace = new Promise<never>((_, reject) => {
    rejectTimeout = reject;
  });

  try {
    return await Promise.race([work(controller.signal), abortRace]);
  } catch (error) {
    if (parentSignal.aborted) {
      throw createAbortError("Operation aborted.");
    }
    if (timedOut) {
      throw new ArtifactsBridgeError("unavailable", timeoutMessage);
    }
    throw error;
  } finally {
    clearTimeout(timer);
    parentSignal.removeEventListener("abort", onParentAbort);
  }
}

async function executeOpenAiSample(
  target: ResolvedSampleTarget,
  round: SampleRound,
  fetchImpl: typeof fetch,
  maxResponseBytes: number,
  onText: (delta: string) => void,
  signal: AbortSignal,
): Promise<SampleRoundResult> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "text/event-stream, application/json",
    ...(target.headers ?? {}),
  };
  if (target.gatewayToken) {
    headers["x-xtwork-gateway-token"] = target.gatewayToken;
    headers.authorization = `Bearer ${target.gatewayToken}`;
  } else if (target.apiKey) {
    headers.authorization = `Bearer ${target.apiKey}`;
  }

  const response = await fetchImpl(target.endpointUrl, {
    method: "POST",
    headers,
    body: JSON.stringify({
      model: target.model,
      messages: toOpenAiMessages(round),
      max_tokens: round.maxOutputTokens,
      stream: true,
    }),
    signal,
    redirect: "error",
  });

  if (!response.ok) {
    const errorBody = await readResponseTextBounded(
      response,
      Math.min(maxResponseBytes, 16 * 1024),
      signal,
    ).catch(() => "");
    const code = mapHttpStatusToSampleCode(response.status, errorBody);
    const detail = redactBridgeSecrets(errorBody.slice(0, 240), [
      target.apiKey,
      target.gatewayToken,
    ]);
    throw new ArtifactsBridgeError(
      code,
      detail ? `模型调用失败 (${response.status}): ${detail}` : `模型调用失败 (${response.status})`,
    );
  }

  const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
  if (contentType.includes("text/event-stream")) {
    let text = "";
    let stop: SampleRoundStop = "end";
    let responseModel = target.model;
    let usage: { input: number; output: number } | undefined;

    await consumeSseLines(response, maxResponseBytes, signal, (data) => {
      if (!data || data === "[DONE]") return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(data);
      } catch {
        return;
      }
      if (!isRecord(parsed)) return;
      if (typeof parsed.model === "string" && parsed.model.trim() !== "") {
        responseModel = parsed.model.trim();
      }
      if (isRecord(parsed.usage)) {
        const input = Number(parsed.usage.prompt_tokens);
        const output = Number(parsed.usage.completion_tokens);
        if (Number.isFinite(input) && Number.isFinite(output)) {
          usage = { input, output };
        }
      }
      const choices = Array.isArray(parsed.choices) ? parsed.choices : [];
      const first = choices[0];
      if (!isRecord(first)) return;
      if (first.finish_reason !== null && first.finish_reason !== undefined) {
        stop = mapOpenAiStopReason(first.finish_reason);
      }
      const delta = isRecord(first.delta) ? first.delta : undefined;
      if (delta && typeof delta.content === "string" && delta.content.length > 0) {
        text += delta.content;
        if (Buffer.byteLength(text, "utf8") > maxResponseBytes) {
          throw new ArtifactsBridgeError("unavailable", "模型响应文本超出安全上限。");
        }
        onText(delta.content);
      }
    });

    return {
      text,
      stop,
      model: responseModel,
      ...(usage !== undefined ? { usage } : {}),
    };
  }

  const rawText = await readResponseTextBounded(response, maxResponseBytes, signal);
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw new ArtifactsBridgeError("unavailable", "模型响应不是合法的 JSON。");
  }
  if (!isRecord(parsed)) {
    throw new ArtifactsBridgeError("unavailable", "模型响应格式无效。");
  }
  const choices = Array.isArray(parsed.choices) ? parsed.choices : [];
  const first = choices[0];
  const message = isRecord(first) && isRecord(first.message) ? first.message : undefined;
  const text = message ? normalizeTurnText(message.content) : "";
  if (Buffer.byteLength(text, "utf8") > maxResponseBytes) {
    throw new ArtifactsBridgeError("unavailable", "模型响应文本超出安全上限。");
  }
  if (text.length > 0) {
    onText(text);
  }
  const stop = isRecord(first) ? mapOpenAiStopReason(first.finish_reason) : "end";
  const responseModel =
    typeof parsed.model === "string" && parsed.model.trim() !== ""
      ? parsed.model.trim()
      : target.model;
  let usage: { input: number; output: number } | undefined;
  if (isRecord(parsed.usage)) {
    const input = Number(parsed.usage.prompt_tokens);
    const output = Number(parsed.usage.completion_tokens);
    if (Number.isFinite(input) && Number.isFinite(output)) {
      usage = { input, output };
    }
  }
  return {
    text,
    stop,
    model: responseModel,
    ...(usage !== undefined ? { usage } : {}),
  };
}

async function executeAnthropicSample(
  target: ResolvedSampleTarget,
  round: SampleRound,
  fetchImpl: typeof fetch,
  maxResponseBytes: number,
  onText: (delta: string) => void,
  signal: AbortSignal,
): Promise<SampleRoundResult> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "text/event-stream, application/json",
    "anthropic-version": "2023-06-01",
    ...(target.headers ?? {}),
  };
  if (target.gatewayToken) {
    headers["x-xtwork-gateway-token"] = target.gatewayToken;
    headers["x-api-key"] = target.gatewayToken;
  } else if (target.apiKey) {
    headers["x-api-key"] = target.apiKey;
  }

  const requestBody: Record<string, unknown> = {
    model: target.model,
    max_tokens: round.maxOutputTokens,
    messages: toAnthropicMessages(round),
    stream: true,
  };
  if (typeof round.system === "string" && round.system.trim() !== "") {
    requestBody.system = round.system;
  }

  const response = await fetchImpl(target.endpointUrl, {
    method: "POST",
    headers,
    body: JSON.stringify(requestBody),
    signal,
    redirect: "error",
  });

  if (!response.ok) {
    const errorBody = await readResponseTextBounded(
      response,
      Math.min(maxResponseBytes, 16 * 1024),
      signal,
    ).catch(() => "");
    const code = mapHttpStatusToSampleCode(response.status, errorBody);
    const detail = redactBridgeSecrets(errorBody.slice(0, 240), [
      target.apiKey,
      target.gatewayToken,
    ]);
    throw new ArtifactsBridgeError(
      code,
      detail ? `模型调用失败 (${response.status}): ${detail}` : `模型调用失败 (${response.status})`,
    );
  }

  const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
  if (contentType.includes("text/event-stream")) {
    let text = "";
    let stop: SampleRoundStop = "end";
    let responseModel = target.model;
    let inputTokens: number | undefined;
    let outputTokens: number | undefined;

    await consumeSseLines(response, maxResponseBytes, signal, (data) => {
      if (!data || data === "[DONE]") return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(data);
      } catch {
        return;
      }
      if (!isRecord(parsed)) return;
      if (parsed.type === "message_start" && isRecord(parsed.message)) {
        if (typeof parsed.message.model === "string" && parsed.message.model.trim() !== "") {
          responseModel = parsed.message.model.trim();
        }
        if (isRecord(parsed.message.usage)) {
          const input = Number(parsed.message.usage.input_tokens);
          if (Number.isFinite(input)) inputTokens = input;
        }
      } else if (parsed.type === "content_block_delta" && isRecord(parsed.delta)) {
        if (
          parsed.delta.type === "text_delta" &&
          typeof parsed.delta.text === "string" &&
          parsed.delta.text.length > 0
        ) {
          text += parsed.delta.text;
          if (Buffer.byteLength(text, "utf8") > maxResponseBytes) {
            throw new ArtifactsBridgeError("unavailable", "模型响应文本超出安全上限。");
          }
          onText(parsed.delta.text);
        }
      } else if (parsed.type === "message_delta") {
        if (isRecord(parsed.delta) && parsed.delta.stop_reason !== undefined) {
          stop = mapAnthropicStopReason(parsed.delta.stop_reason);
        }
        if (isRecord(parsed.usage)) {
          const output = Number(parsed.usage.output_tokens);
          if (Number.isFinite(output)) outputTokens = output;
        }
      }
    });

    return {
      text,
      stop,
      model: responseModel,
      ...(inputTokens !== undefined && outputTokens !== undefined
        ? { usage: { input: inputTokens, output: outputTokens } }
        : {}),
    };
  }

  const rawText = await readResponseTextBounded(response, maxResponseBytes, signal);
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw new ArtifactsBridgeError("unavailable", "模型响应不是合法的 JSON。");
  }
  if (!isRecord(parsed)) {
    throw new ArtifactsBridgeError("unavailable", "模型响应格式无效。");
  }
  const text = normalizeTurnText(parsed.content);
  if (Buffer.byteLength(text, "utf8") > maxResponseBytes) {
    throw new ArtifactsBridgeError("unavailable", "模型响应文本超出安全上限。");
  }
  if (text.length > 0) {
    onText(text);
  }
  const stop = mapAnthropicStopReason(parsed.stop_reason);
  const responseModel =
    typeof parsed.model === "string" && parsed.model.trim() !== ""
      ? parsed.model.trim()
      : target.model;
  let usage: { input: number; output: number } | undefined;
  if (isRecord(parsed.usage)) {
    const input = Number(parsed.usage.input_tokens);
    const output = Number(parsed.usage.output_tokens);
    if (Number.isFinite(input) && Number.isFinite(output)) {
      usage = { input, output };
    }
  }
  return {
    text,
    stop,
    model: responseModel,
    ...(usage !== undefined ? { usage } : {}),
  };
}

export function createGatewayModelTargetResolver(
  source: GatewayBridgeSource,
): ResolveSampleTargetFn {
  return (round) => {
    const port = source.getGatewayPort();
    const gatewayToken = asNonEmptyString(source.getGatewayToken());
    const snapshot = source.getChannelsSnapshot();
    if (
      typeof port !== "number" ||
      !Number.isFinite(port) ||
      port <= 0 ||
      gatewayToken === undefined ||
      snapshot === null
    ) {
      return null;
    }

    const enabledChannels = snapshot.channels.filter(
      (channel) => channel.enabled && channel.hasCredentials,
    );
    if (enabledChannels.length === 0) return null;

    const pickBySlug = (
      slug: string | undefined,
    ): { readonly channel: GatewayChannelSummary; readonly modelId: string } | null => {
      if (slug === undefined) return null;
      const slash = slug.indexOf("/");
      if (slash <= 0 || slash === slug.length - 1) return null;
      const channelId = slug.slice(0, slash);
      const modelId = slug.slice(slash + 1);
      const channel = enabledChannels.find((entry) => entry.id === channelId);
      if (channel === undefined) return null;
      const matched = channel.models.find((entry) => entry.enabled && entry.id === modelId);
      if (matched === undefined) return null;
      return { channel, modelId: matched.id };
    };

    let selected =
      pickBySlug(asNonEmptyString(round.model)) ??
      pickBySlug(asNonEmptyString(snapshot.defaultModelSlug ?? undefined));

    if (selected === null) {
      for (const channel of enabledChannels) {
        const firstModel = channel.models.find((entry) => entry.enabled);
        if (firstModel !== undefined) {
          selected = { channel, modelId: firstModel.id };
          break;
        }
      }
    }
    if (selected === null) return null;

    const protocol: SampleProtocol = ANTHROPIC_PROVIDER_TYPES.has(selected.channel.provider)
      ? "anthropic-messages"
      : "openai-completions";
    const subpath = protocol === "anthropic-messages" ? "/v1/messages" : "/v1/chat/completions";
    const endpointUrl = `http://127.0.0.1:${port}/c/${encodeURIComponent(selected.channel.id)}/${protocol}${subpath}`;
    return {
      protocol,
      endpointUrl,
      model: selected.modelId,
      gatewayToken,
    };
  };
}

export function createGatewaySessionModelsResolver(
  source: GatewayBridgeSource,
): ResolveSessionModelsFn {
  return () => {
    const snapshot = source.getChannelsSnapshot();
    if (snapshot === null) {
      return { models: [] };
    }
    const models: SessionModelChoice[] = [];
    const seen = new Set<string>();
    for (const channel of snapshot.channels) {
      if (!channel.enabled || !channel.hasCredentials) continue;
      for (const model of channel.models) {
        if (!model.enabled) continue;
        const id = `${channel.id}/${model.id}`;
        if (seen.has(id)) continue;
        seen.add(id);
        models.push({
          id,
          label: asNonEmptyString(model.name) ?? model.id,
          group: asNonEmptyString(channel.name) ?? channel.id,
        });
      }
    }
    const defaultSlug = asNonEmptyString(snapshot.defaultModelSlug ?? undefined);
    const hasDefault = defaultSlug !== undefined && seen.has(defaultSlug);
    return {
      models,
      ...(hasDefault ? { default: { model: defaultSlug } } : {}),
    };
  };
}

export function createArtifactsSampleBridge(
  options?: ArtifactsSampleBridgeOptions,
): SampleOptions {
  const timeoutMs = positiveIntOr(options?.timeoutMs, DEFAULT_SAMPLE_TIMEOUT_MS);
  const maxPromptBytes = positiveIntOr(options?.maxPromptBytes, DEFAULT_SAMPLE_MAX_PROMPT_BYTES);
  const maxOutputTokensCap = positiveIntOr(
    options?.maxOutputTokens,
    DEFAULT_SAMPLE_MAX_OUTPUT_TOKENS,
  );
  const maxResponseBytes = positiveIntOr(
    options?.maxResponseBytes,
    DEFAULT_SAMPLE_MAX_RESPONSE_BYTES,
  );
  const fetchImpl = options?.fetchImpl ?? globalThis.fetch;

  const caps: AdapterSampleCaps = {
    tiers: ["default", "quick", "complex"],
    images: false,
    tools: false,
    stream: true,
    inherit: true,
    ...(options?.caps ?? {}),
  };

  return {
    caps,
    async run(round: SampleRound, context: SampleRunContext): Promise<SampleRoundResult> {
      if (context.signal.aborted) {
        throw createAbortError("Sampling aborted.");
      }

      const promptBytes = measureSamplePromptBytes(round);
      if (promptBytes > maxPromptBytes) {
        throw new ArtifactsBridgeError(
          "prompt_too_large",
          `输入提示词大小（${promptBytes} 字节）超过允许上限（${maxPromptBytes} 字节）。`,
        );
      }

      const clampedRound: SampleRound = {
        ...round,
        maxOutputTokens: clampMaxOutputTokens(round.maxOutputTokens, maxOutputTokensCap),
      };

      let emittedAnyDelta = false;
      let streamedBytes = 0;
      let streamExceeded = false;
      let abortOnOverflow: (() => void) | null = null;
      const safeOnText = (delta: string): void => {
        if (context.signal.aborted || streamExceeded || typeof delta !== "string" || delta.length === 0) return;
        const nextBytes = streamedBytes + Buffer.byteLength(delta, "utf8");
        if (nextBytes > maxResponseBytes) {
          streamExceeded = true;
          abortOnOverflow?.();
          throw new ArtifactsBridgeError("unavailable", "模型响应文本超出安全上限。");
        }
        streamedBytes = nextBytes;
        emittedAnyDelta = true;
        context.onText(delta);
      };

      if (options?.sampleRunner !== undefined) {
        const runner = options.sampleRunner;
        const runnerAbortController = new AbortController();
        let rejectOverflow: ((reason: Error) => void) | null = null;
        const overflowPromise = new Promise<never>((_, reject) => {
          rejectOverflow = reject;
        });
        abortOnOverflow = () => {
          if (!runnerAbortController.signal.aborted) {
            runnerAbortController.abort();
          }
          rejectOverflow?.(new ArtifactsBridgeError("unavailable", "模型响应文本超出安全上限。"));
        };
        try {
          const result = await runWithLinkedTimeout(
            context.signal,
            timeoutMs,
            "模型采样超时，请稍后重试。",
            (signal) => {
              const onSignalAbort = () => {
                if (!runnerAbortController.signal.aborted) {
                  runnerAbortController.abort();
                }
              };
              if (signal.aborted) {
                onSignalAbort();
              } else {
                signal.addEventListener("abort", onSignalAbort, { once: true });
              }
              const runnerPromise = Promise.resolve()
                .then(() => runner(clampedRound, { onText: safeOnText, signal: runnerAbortController.signal }))
                .finally(() => {
                  signal.removeEventListener("abort", onSignalAbort);
                });
              return Promise.race([runnerPromise, overflowPromise]);
            },
          );
          if (streamExceeded || Buffer.byteLength(result.text ?? "", "utf8") > maxResponseBytes) {
            throw new ArtifactsBridgeError("unavailable", "模型响应文本超出安全上限。");
          }
          if (!emittedAnyDelta && typeof result.text === "string" && result.text.length > 0) {
            safeOnText(result.text);
          }
          return result;
        } catch (error) {
          if (context.signal.aborted) {
            throw error;
          }
          if (streamExceeded) {
            throw new ArtifactsBridgeError("unavailable", "模型响应文本超出安全上限。");
          }
          if (isAbortError(error)) {
            throw error;
          }
          if (error instanceof ArtifactsBridgeError) {
            throw new ArtifactsBridgeError(error.code, redactBridgeSecrets(error.message));
          }
          const rawCode =
            isRecord(error) && typeof error.code === "string" ? error.code : undefined;
          const code =
            rawCode !== undefined && SAMPLE_REFUSAL_CODE_SET.has(rawCode) ? rawCode : "unavailable";
          const rawMessage = error instanceof Error ? error.message : String(error ?? "模型采样失败");
          throw new ArtifactsBridgeError(code, redactBridgeSecrets(rawMessage));
        }
      }

      const target =
        options?.resolveModelTarget !== undefined
          ? await options.resolveModelTarget(clampedRound)
          : null;
      if (target === null) {
        throw new ArtifactsBridgeError(
          "unavailable",
          "当前未配置可用的模型渠道，请先在模型设置中启用渠道。",
        );
      }

      const extraSecrets = [target.apiKey, target.gatewayToken];
      try {
        return await runWithLinkedTimeout(
          context.signal,
          timeoutMs,
          "模型采样超时，请稍后重试。",
          async (signal) => {
            if (target.protocol === "anthropic-messages") {
              return await executeAnthropicSample(
                target,
                clampedRound,
                fetchImpl,
                maxResponseBytes,
                safeOnText,
                signal,
              );
            }
            return await executeOpenAiSample(
              target,
              clampedRound,
              fetchImpl,
              maxResponseBytes,
              safeOnText,
              signal,
            );
          },
        );
      } catch (error) {
        if (context.signal.aborted) {
          throw error;
        }
        if (error instanceof ArtifactsBridgeError) {
          throw new ArtifactsBridgeError(
            error.code,
            redactBridgeSecrets(error.message, extraSecrets),
          );
        }
        const rawCode =
          isRecord(error) && typeof error.code === "string" ? error.code : undefined;
        const code =
          rawCode !== undefined && SAMPLE_REFUSAL_CODE_SET.has(rawCode) ? rawCode : "unavailable";
        const rawMessage = error instanceof Error ? error.message : String(error ?? "模型采样失败");
        throw new ArtifactsBridgeError(code, redactBridgeSecrets(rawMessage, extraSecrets));
      }
    },
  };
}

function isContainedInDirectory(rootRealPath: string, candidateRealPath: string): boolean {
  const relative = nodePath.relative(rootRealPath, candidateRealPath);
  if (relative === "") return false;
  if (relative === ".." || relative.startsWith(`..${nodePath.sep}`)) return false;
  if (nodePath.isAbsolute(relative)) return false;
  return true;
}

function validateMediaOutputPath(
  outDir: string,
  outDirReal: string,
  rawFilePath: string,
  maxPayloadBytes: number,
): { readonly relativePath: string; readonly bytes: number } {
  if (typeof rawFilePath !== "string" || rawFilePath.trim() === "" || rawFilePath.includes("\u0000")) {
    throw new ArtifactsBridgeError("invalid_request", "媒体输出文件路径无效。");
  }
  const resolvedCandidate = nodePath.resolve(outDir, rawFilePath);
  if (!isContainedInDirectory(outDir, resolvedCandidate) && !isContainedInDirectory(outDirReal, resolvedCandidate)) {
    throw new ArtifactsBridgeError("invalid_request", "媒体输出文件路径超出允许的输出目录。");
  }
  let lstat: fs.Stats;
  try {
    lstat = fs.lstatSync(resolvedCandidate);
  } catch {
    throw new ArtifactsBridgeError("invalid_request", "媒体输出文件不存在。");
  }
  if (lstat.isSymbolicLink() || !lstat.isFile()) {
    throw new ArtifactsBridgeError("invalid_request", "媒体输出文件必须是输出目录内的普通文件。");
  }
  let fileReal: string;
  try {
    fileReal = fs.realpathSync(resolvedCandidate);
  } catch {
    throw new ArtifactsBridgeError("invalid_request", "无法解析媒体输出文件真实路径。");
  }
  if (!isContainedInDirectory(outDirReal, fileReal)) {
    throw new ArtifactsBridgeError("invalid_request", "媒体输出文件真实路径超出允许的输出目录。");
  }
  if (lstat.size > maxPayloadBytes) {
    throw new ArtifactsBridgeError("invalid_request", "媒体输出文件大小超过允许上限。");
  }
  return {
    relativePath: nodePath.relative(outDirReal, fileReal),
    bytes: lstat.size,
  };
}

function validateMediaInputs(
  request: Record<string, unknown>,
  context: MediaRunContext,
  maxPayloadBytes: number,
): void {
  let requestBytes = 0;
  try {
    requestBytes = Buffer.byteLength(JSON.stringify(request ?? {}), "utf8");
  } catch {
    throw new ArtifactsBridgeError("invalid_request", "媒体请求参数无法序列化。");
  }
  if (requestBytes > maxPayloadBytes) {
    throw new ArtifactsBridgeError("invalid_request", "媒体请求参数大小超过允许上限。");
  }
  let totalInputBytes = 0;
  for (const input of Array.isArray(context.inputs) ? context.inputs : []) {
    if (typeof input?.path !== "string" || input.path.trim() === "") continue;
    try {
      const stat = fs.statSync(input.path);
      totalInputBytes += stat.size;
      if (totalInputBytes > maxPayloadBytes) {
        throw new ArtifactsBridgeError("invalid_request", "媒体输入文件总大小超过允许上限。");
      }
    } catch (error) {
      if (error instanceof ArtifactsBridgeError) throw error;
    }
  }
}

function createMediaKindHandler(
  kind: ArtifactsMediaKind,
  caps: Record<string, unknown>,
  backend: MediaBackendRunFn | undefined,
  timeoutMs: number,
  maxPayloadBytes: number,
) {
  return {
    caps,
    async run(request: Record<string, unknown>, context: MediaRunContext): Promise<MediaRunResult> {
      if (context.signal.aborted) {
        throw createAbortError("Media call aborted.");
      }
      if (backend === undefined) {
        throw new ArtifactsBridgeError(
          "unavailable",
          `当前未配置 ${kind} 媒体生成后端，无法执行该媒体请求。`,
        );
      }
      if (typeof context.outDir !== "string" || !nodePath.isAbsolute(context.outDir)) {
        throw new ArtifactsBridgeError("invalid_request", "媒体输出目录无效。");
      }
      let outDirReal: string;
      try {
        outDirReal = fs.realpathSync(context.outDir);
        if (!fs.statSync(outDirReal).isDirectory()) {
          throw new Error("not_directory");
        }
      } catch {
        throw new ArtifactsBridgeError("invalid_request", "媒体输出目录不存在或不可访问。");
      }

      validateMediaInputs(request, context, maxPayloadBytes);

      try {
        const result = await runWithLinkedTimeout(
          context.signal,
          timeoutMs,
          `媒体生成（${kind}）超时，请稍后重试。`,
          (signal) =>
            backend(request, {
              ...context,
              outDir: outDirReal,
              signal,
            }),
        );

        if (Array.isArray(result.files)) {
          let totalOutputBytes = 0;
          const sanitizedFiles: NonNullable<MediaRunResult["files"]> = [];
          for (const file of result.files) {
            const validated = validateMediaOutputPath(
              context.outDir,
              outDirReal,
              file.path,
              maxPayloadBytes,
            );
            totalOutputBytes += validated.bytes;
            if (totalOutputBytes > maxPayloadBytes) {
              throw new ArtifactsBridgeError("invalid_request", "媒体输出总大小超过允许上限。");
            }
            sanitizedFiles.push({
              ...file,
              path: validated.relativePath,
            });
          }
          return {
            ...result,
            files: sanitizedFiles,
          };
        }
        return result;
      } catch (error) {
        if (context.signal.aborted) {
          throw error;
        }
        if (error instanceof ArtifactsBridgeError) {
          throw new ArtifactsBridgeError(error.code, redactBridgeSecrets(error.message));
        }
        const rawCode =
          isRecord(error) && typeof error.code === "string" ? error.code : undefined;
        const code =
          rawCode !== undefined && MEDIA_REFUSAL_CODE_SET.has(rawCode) ? rawCode : "unavailable";
        const rawMessage = error instanceof Error ? error.message : String(error ?? "媒体生成失败");
        throw new ArtifactsBridgeError(code, redactBridgeSecrets(rawMessage));
      }
    },
  };
}

export function createArtifactsMediaBridge(
  options?: ArtifactsMediaBridgeOptions,
): MediaOptions {
  const timeoutMs = positiveIntOr(options?.timeoutMs, DEFAULT_MEDIA_TIMEOUT_MS);
  const maxPayloadBytes = positiveIntOr(options?.maxPayloadBytes, DEFAULT_MEDIA_MAX_PAYLOAD_BYTES);
  const backends = options?.backends;

  return {
    image: createMediaKindHandler(
      "image",
      { maxCount: 4, references: false, transparent: false, formats: ["png", "jpeg", "webp"] },
      backends?.image,
      timeoutMs,
      maxPayloadBytes,
    ),
    speech: createMediaKindHandler(
      "speech",
      { formats: ["mp3", "wav"], timestamps: false, instructions: false },
      backends?.speech,
      timeoutMs,
      maxPayloadBytes,
    ),
    transcript: createMediaKindHandler(
      "transcript",
      { formats: ["mp3", "wav", "m4a", "webm"] },
      backends?.transcript,
      timeoutMs,
      maxPayloadBytes,
    ),
    remote: false,
  };
}

export function createStartSessionBridge(
  options?: StartSessionBridgeOptions,
): NonNullable<HarnessOptions["startSession"]> {
  return async (request: StartSessionRequest) => {
    const artifact = request?.artifact;
    if (!artifact || !isValidArtifactUrl(artifact.url)) {
      return false;
    }
    const urlId = extractArtifactIdFromUrl(artifact.url);
    const id = asNonEmptyString(artifact.id);
    if (urlId === null || (id !== undefined && id !== urlId)) {
      return false;
    }
    const normalizedRequest: StartSessionRequest = {
      text: typeof request.text === "string" ? request.text : "",
      artifact: {
        ...artifact,
        id: urlId,
        url: artifact.url.trim(),
      },
      ...(asNonEmptyString(request.model) !== undefined ? { model: asNonEmptyString(request.model)! } : {}),
      ...(asNonEmptyString(request.effort) !== undefined ? { effort: asNonEmptyString(request.effort)! } : {}),
    };
    const handler = options?.dispatchStartSession ?? options?.fallbackStartSession;
    if (handler === undefined) {
      return false;
    }
    try {
      const answer = await handler(normalizedRequest);
      if (answer === false || answer === undefined) return false;
      const session = asNonEmptyString(answer.session);
      const workspace = asNonEmptyString(answer.workspace);
      return {
        ...(session !== undefined ? { session } : {}),
        ...(workspace !== undefined ? { workspace } : {}),
      };
    } catch {
      return false;
    }
  };
}

export function createSessionModelsBridge(
  options?: SessionModelsBridgeOptions,
): NonNullable<HarnessOptions["sessionModels"]> {
  return async () => {
    if (options?.resolveSessionModels === undefined) {
      return { models: [] };
    }
    try {
      const result = await options.resolveSessionModels();
      if (!result || !Array.isArray(result.models)) {
        return { models: [] };
      }
      const models: SessionModelChoice[] = [];
      for (const item of result.models) {
        const id = asNonEmptyString(item?.id);
        if (id === undefined) continue;
        models.push({
          id,
          label: asNonEmptyString(item.label) ?? id,
          ...(asNonEmptyString(item.group) !== undefined ? { group: asNonEmptyString(item.group)! } : {}),
          ...(Array.isArray(item.efforts) ? { efforts: item.efforts } : {}),
          ...(asNonEmptyString(item.defaultEffort) !== undefined
            ? { defaultEffort: asNonEmptyString(item.defaultEffort)! }
            : {}),
        });
      }
      const defaultModel = asNonEmptyString(result.default?.model);
      const defaultEffort = asNonEmptyString(result.default?.effort);
      return {
        models,
        ...(defaultModel !== undefined
          ? {
              default: {
                model: defaultModel,
                ...(defaultEffort !== undefined ? { effort: defaultEffort } : {}),
              },
            }
          : {}),
      };
    } catch {
      return { models: [] };
    }
  };
}
