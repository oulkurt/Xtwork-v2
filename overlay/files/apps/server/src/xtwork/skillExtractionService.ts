// @effect-diagnostics nodeBuiltinImport:off globalTimers:off
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, win32 as win32Path } from "node:path";
import {
  ThreadId,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import {
  normalizeSkillSlug,
  parseSkillFrontmatter,
  shouldTriggerSkillExtraction,
  type ParsedSkillFrontmatter,
  type SkillExtractionStage,
  type SkillExtractionSuggestion,
  type SkillSummary,
} from "@t3tools/shared/xtworkSkills";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { isProtectedXtworkThread } from "../im/XtworkImService.ts";
import { OrchestratorV2, type OrchestratorV2Error } from "../orchestration-v2/Orchestrator.ts";
import { ProjectionStoreV2 } from "../orchestration-v2/ProjectionStore.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import { PI_INHERIT_MODEL, PI_INSTANCE_ID } from "./bundledPiSettings.ts";
import { resolveStdioSpawnInvocation } from "./mcpTransports.ts";
import { XtworkSkills, type SkillsService } from "./skillsService.ts";

const RECENT_MESSAGE_COUNT = 8;
const EARLIER_MESSAGE_MAX_CHARS = 300;
const EARLIER_BLOCK_MAX_CHARS = 3_000;
const RECENT_MESSAGE_MAX_CHARS = 3_000;
const TOOL_SUMMARY_MAX_CHARS = 240;
const MAX_TRANSCRIPT_CHARS = 18_000;
const PI_EXTRACTION_TIMEOUT_MS = 60_000;
const CLIENT_SETTINGS_FILENAME = "client-settings.json";
const DEFAULT_APP_LANGUAGE = "zh";

export function normalizeAppLanguage(language: string | null | undefined): string {
  if (typeof language !== "string") return DEFAULT_APP_LANGUAGE;
  const trimmed = language.trim();
  if (trimmed.length === 0) return DEFAULT_APP_LANGUAGE;
  const lower = trimmed.toLowerCase();
  if (lower === "system") return DEFAULT_APP_LANGUAGE;
  if (!/^[a-z]{2,3}(?:[-_][a-z0-9]{2,8})*$/i.test(trimmed)) return DEFAULT_APP_LANGUAGE;
  if (lower === "en" || lower.startsWith("en-") || lower.startsWith("en_")) return "en";
  if (lower === "zh" || lower.startsWith("zh-") || lower.startsWith("zh_")) return "zh";
  return trimmed.replaceAll("_", "-");
}

export async function readAppLanguageFromDisk(baseDir: string): Promise<string> {
  try {
    const raw = await readFile(join(baseDir, CLIENT_SETTINGS_FILENAME), "utf8");
    const parsed = JSON.parse(raw) as { readonly language?: unknown } | null;
    if (parsed && typeof parsed === "object" && typeof parsed.language === "string") {
      return normalizeAppLanguage(parsed.language);
    }
    return DEFAULT_APP_LANGUAGE;
  } catch {
    return DEFAULT_APP_LANGUAGE;
  }
}

export class SkillExtractionError extends Schema.TaggedError<
  SkillExtractionError,
  { readonly brand: unique symbol }
>()("SkillExtractionError", {
  reason: Schema.Literals(["no_model", "timeout", "model_error", "parse_error", "unavailable"]),
  message: Schema.String,
}) {}

export interface ExtractionTranscriptMessage {
  readonly role: "user" | "assistant" | "system";
  readonly text: string;
  readonly runId?: string | null;
}

export interface ExtractionTranscriptToolCall {
  readonly name: string;
  readonly summary?: string;
  readonly runId?: string | null;
}

export interface SkillExtractionAnalysis {
  readonly worthy: boolean;
  readonly skillName: string;
  readonly skillDescription: string;
  readonly reasoning: string;
  readonly existingSkillToUpdate: string | null;
}

export interface SkillExtractionModelRequest {
  readonly systemPrompt: string;
  readonly userPrompt: string;
  readonly cwd?: string;
}

export type SkillExtractionModelRunner = (
  input: SkillExtractionModelRequest,
) => Effect.Effect<string, SkillExtractionError>;

export interface LoadedThreadExtractionData {
  readonly messages: readonly ExtractionTranscriptMessage[];
  readonly toolCalls: readonly ExtractionTranscriptToolCall[];
  readonly totalToolCalls: number;
  readonly cwd?: string;
}

export type SkillExtractionOutcome =
  | { readonly status: "skipped"; readonly reason: string }
  | { readonly status: "suggested"; readonly suggestion: SkillExtractionSuggestion }
  | { readonly status: "saved"; readonly suggestion: SkillExtractionSuggestion }
  | { readonly status: "error"; readonly message: string };

export interface SkillExtractionService {
  readonly evaluateCompletedRun: (input: {
    readonly threadId: string;
    readonly runId: string;
    readonly cwd?: string;
  }) => Effect.Effect<SkillExtractionOutcome>;
  readonly isInFlight: (threadId: string) => boolean;
}

export class XtworkSkillExtraction extends Context.Service<
  XtworkSkillExtraction,
  SkillExtractionService
>()("t3/xtwork/skillExtractionService/XtworkSkillExtraction") {}

export interface MakeSkillExtractionServiceOptions {
  readonly skills?: SkillsService;
  readonly modelRunner?: SkillExtractionModelRunner;
  readonly loadThreadData?: (
    threadId: string,
  ) => Effect.Effect<LoadedThreadExtractionData | null>;
  readonly eventStream?: Stream.Stream<OrchestrationV2DomainEvent, OrchestratorV2Error>;
  readonly isThreadProtected?: (threadId: string) => boolean;
  readonly readAppLanguage?: () => Effect.Effect<string>;
  readonly startWatcher?: boolean;
}

function truncateText(text: string, maxChars: number): string {
  const normalized = text.trim();
  if (normalized.length <= maxChars) return normalized;
  return `${normalized.slice(0, Math.max(0, maxChars - 3))}...`;
}

function summarizeUnknownInput(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed.length > 0 ? truncateText(trimmed, TOOL_SUMMARY_MAX_CHARS) : undefined;
  }
  try {
    const serialized = JSON.stringify(value);
    return serialized && serialized !== "{}"
      ? truncateText(serialized, TOOL_SUMMARY_MAX_CHARS)
      : undefined;
  } catch {
    return undefined;
  }
}

export function extractThreadConversationForSkills(input: {
  readonly messages: readonly Pick<OrchestrationV2ConversationMessage, "role" | "text" | "runId">[];
  readonly turnItems: readonly OrchestrationV2TurnItem[];
  readonly nodes?: readonly Pick<OrchestrationV2ExecutionNode, "id" | "kind" | "runId">[];
  readonly cwd?: string;
}): LoadedThreadExtractionData {
  const messages: ExtractionTranscriptMessage[] = [];
  for (const msg of input.messages) {
    if (msg.role === "system") continue;
    const text = typeof msg.text === "string" ? msg.text.trim() : "";
    if (text.length === 0) continue;
    messages.push({
      role: msg.role,
      text,
      runId: msg.runId ?? null,
    });
  }

  const toolCalls: ExtractionTranscriptToolCall[] = [];
  const countedNodeIds = new Set<string>();

  for (const item of input.turnItems) {
    const dynamicKind = (item as { readonly kind?: unknown }).kind;
    if (item.type === "command_execution") {
      if (item.nodeId) countedNodeIds.add(item.nodeId);
      const summary = summarizeUnknownInput(item.input);
      toolCalls.push({
        name: item.title?.trim() || "command_execution",
        ...(summary !== undefined ? { summary } : {}),
        runId: item.runId ?? null,
      });
      continue;
    }
    if (item.type === "file_change") {
      if (item.nodeId) countedNodeIds.add(item.nodeId);
      toolCalls.push({
        name: item.title?.trim() || "file_change",
        summary: truncateText(item.fileName, TOOL_SUMMARY_MAX_CHARS),
        runId: item.runId ?? null,
      });
      continue;
    }
    if (item.type === "file_search") {
      if (item.nodeId) countedNodeIds.add(item.nodeId);
      const summary = item.pattern ? truncateText(item.pattern, TOOL_SUMMARY_MAX_CHARS) : undefined;
      toolCalls.push({
        name: item.title?.trim() || "file_search",
        ...(summary !== undefined ? { summary } : {}),
        runId: item.runId ?? null,
      });
      continue;
    }
    if (item.type === "web_search") {
      if (item.nodeId) countedNodeIds.add(item.nodeId);
      const summary =
        item.patterns && item.patterns.length > 0
          ? truncateText(item.patterns.join(", "), TOOL_SUMMARY_MAX_CHARS)
          : undefined;
      toolCalls.push({
        name: item.title?.trim() || "web_search",
        ...(summary !== undefined ? { summary } : {}),
        runId: item.runId ?? null,
      });
      continue;
    }
    if (item.type === "dynamic_tool") {
      if (item.nodeId) countedNodeIds.add(item.nodeId);
      const summary = summarizeUnknownInput(item.input);
      toolCalls.push({
        name: item.toolName?.trim() || item.title?.trim() || "tool",
        ...(summary !== undefined ? { summary } : {}),
        runId: item.runId ?? null,
      });
      continue;
    }
    if (dynamicKind === "tool_call") {
      if (item.nodeId) countedNodeIds.add(item.nodeId);
      const nameCandidate = (item as { readonly toolName?: unknown }).toolName;
      toolCalls.push({
        name:
          typeof nameCandidate === "string" && nameCandidate.trim().length > 0
            ? nameCandidate.trim()
            : item.title?.trim() || "tool",
        runId: item.runId ?? null,
      });
    }
  }

  if (input.nodes !== undefined) {
    for (const node of input.nodes) {
      if (node.kind !== "tool_call") continue;
      if (countedNodeIds.has(node.id)) continue;
      countedNodeIds.add(node.id);
      toolCalls.push({
        name: "tool_call",
        runId: node.runId ?? null,
      });
    }
  }

  return {
    messages,
    toolCalls,
    totalToolCalls: toolCalls.length,
    ...(input.cwd !== undefined ? { cwd: input.cwd } : {}),
  };
}

export function buildSkillExtractionTranscript(
  messages: readonly ExtractionTranscriptMessage[],
  toolCalls: readonly ExtractionTranscriptToolCall[],
): string {
  const relevantMessages = messages.filter(
    (msg) => msg.role !== "system" && msg.text.trim().length > 0,
  );
  const splitIndex = Math.max(0, relevantMessages.length - RECENT_MESSAGE_COUNT);
  const earlierMessages = relevantMessages.slice(0, splitIndex);
  const recentMessages = relevantMessages.slice(splitIndex);

  const earlierRunIds = new Set<string>();
  const recentRunIds = new Set<string>();
  for (const msg of earlierMessages) {
    if (msg.runId) earlierRunIds.add(msg.runId);
  }
  for (const msg of recentMessages) {
    if (msg.runId) recentRunIds.add(msg.runId);
  }

  const toolsByRun = new Map<string, ExtractionTranscriptToolCall[]>();
  const unattributedTools: ExtractionTranscriptToolCall[] = [];
  for (const call of toolCalls) {
    if (call.runId) {
      const list = toolsByRun.get(call.runId) ?? [];
      list.push(call);
      toolsByRun.set(call.runId, list);
    } else {
      unattributedTools.push(call);
    }
  }

  const sections: string[] = [];

  if (earlierMessages.length > 0) {
    const earlierLines: string[] = [];
    const emittedRuns = new Set<string>();
    for (const msg of earlierMessages) {
      const label = msg.role === "user" ? "User" : "Assistant";
      earlierLines.push(`**${label}:** ${truncateText(msg.text, EARLIER_MESSAGE_MAX_CHARS)}`);
      if (msg.runId && !emittedRuns.has(msg.runId) && !recentRunIds.has(msg.runId)) {
        emittedRuns.add(msg.runId);
        const runTools = toolsByRun.get(msg.runId) ?? [];
        if (runTools.length > 0) {
          earlierLines.push(runTools.map((tool) => `[Tool: ${tool.name}]`).join(" "));
        }
      }
    }
    const earlierBlock = earlierLines.join("\n");
    sections.push(
      earlierBlock.length > EARLIER_BLOCK_MAX_CHARS
        ? `${earlierBlock.slice(0, EARLIER_BLOCK_MAX_CHARS)}\n...(earlier messages truncated)`
        : earlierBlock,
    );
  }

  const recentLines: string[] = [];
  const emittedRecentRuns = new Set<string>();
  for (const msg of recentMessages) {
    const label = msg.role === "user" ? "User" : "Assistant";
    recentLines.push(`**${label}:** ${truncateText(msg.text, RECENT_MESSAGE_MAX_CHARS)}`);
    if (msg.runId && !emittedRecentRuns.has(msg.runId)) {
      emittedRecentRuns.add(msg.runId);
      const runTools = toolsByRun.get(msg.runId) ?? [];
      for (const tool of runTools) {
        const detail = tool.summary ? ` — ${truncateText(tool.summary, TOOL_SUMMARY_MAX_CHARS)}` : "";
        recentLines.push(`**Tool:** ${tool.name}${detail}`);
      }
    }
  }

  const leftoverTools: ExtractionTranscriptToolCall[] = [...unattributedTools];
  for (const [runId, calls] of toolsByRun.entries()) {
    if (!earlierRunIds.has(runId) && !recentRunIds.has(runId)) {
      leftoverTools.push(...calls);
    }
  }
  for (const tool of leftoverTools) {
    const detail = tool.summary ? ` — ${truncateText(tool.summary, TOOL_SUMMARY_MAX_CHARS)}` : "";
    recentLines.push(`**Tool:** ${tool.name}${detail}`);
  }

  if (recentLines.length > 0) {
    sections.push(recentLines.join("\n\n"));
  }

  const full = sections.join("\n\n---\n\n");
  if (full.length <= MAX_TRANSCRIPT_CHARS) {
    return full;
  }
  const suffix = "\n...(truncated)";
  return `${full.slice(0, MAX_TRANSCRIPT_CHARS - suffix.length)}${suffix}`;
}

export function buildAnalysisPrompt(input: {
  readonly transcript: string;
  readonly totalToolCalls: number;
  readonly existingSkills: readonly Pick<SkillSummary, "id" | "name" | "description" | "source">[];
  readonly appLanguage?: string;
}): { readonly systemPrompt: string; readonly userPrompt: string } {
  const locale = normalizeAppLanguage(input.appLanguage);
  const descriptionRule =
    locale === "en"
      ? "- skillDescription must be written in concise English, stating both what the skill does and when to trigger it."
      : locale === "zh"
        ? "- skillDescription must keep clear English purpose and trigger phrasing AND include a concise Simplified Chinese summary so Chinese UI users understand it at a glance."
        : `- skillDescription must keep clear English purpose and trigger phrasing AND include a concise summary in locale "${locale}".`;
  const reasoningRule =
    locale === "en"
      ? "- reasoning must briefly explain in English why this workflow is worth saving or updating."
      : locale === "zh"
        ? "- reasoning must briefly explain in Simplified Chinese why this workflow is worth saving or updating."
        : `- reasoning must briefly explain in locale "${locale}" why this workflow is worth saving or updating.`;

  const systemPrompt = [
    "You are a selective skill analyst for an AI desktop assistant.",
    "Evaluate whether the completed conversation contains a reusable, non-trivial multi-step workflow, domain convention, or troubleshooting playbook worth saving as a Skill (or updating an existing skill).",
    "Reject one-off Q&A, trivial edits, greetings, or conversations whose only value is private secrets or credentials.",
    "Respond with STRICT JSON ONLY and no extra text, matching this schema:",
    '{"worthy": boolean, "skillName": string, "skillDescription": string, "reasoning": string, "existingSkillToUpdate": string | null}',
    "Rules:",
    "- skillName must be a concise lowercase kebab-case slug (e.g. deploy-release-check) when worthy is true, or empty string when worthy is false.",
    descriptionRule,
    reasoningRule,
    "- existingSkillToUpdate must be the exact id or name of an existing skill if this conversation substantially improves it, otherwise null.",
  ].join("\n");

  const existingBlock =
    input.existingSkills.length > 0
      ? input.existingSkills
          .slice(0, 80)
          .map((skill) => `- ${skill.name} (id: ${skill.id}, source: ${skill.source}): ${skill.description}`)
          .join("\n")
      : "(none)";

  const userPrompt = [
    `Total tool calls in thread: ${input.totalToolCalls}`,
    "",
    "Existing skills:",
    existingBlock,
    "",
    "<conversation>",
    input.transcript,
    "</conversation>",
    "",
    "Return the JSON evaluation now.",
  ].join("\n");

  return { systemPrompt, userPrompt };
}

export function buildAuthorPrompt(input: {
  readonly transcript: string;
  readonly analysis: SkillExtractionAnalysis;
  readonly existingSkillContent?: string;
  readonly appLanguage?: string;
}): { readonly systemPrompt: string; readonly userPrompt: string } {
  const locale = normalizeAppLanguage(input.appLanguage);
  const frontmatterDescriptionSpec =
    locale === "en"
      ? "Required frontmatter fields: name (lowercase kebab-case slug), description (clear English purpose and trigger condition)."
      : locale === "zh"
        ? "Required frontmatter fields: name (lowercase kebab-case slug), description (keep clear English purpose and trigger condition AND include a concise Simplified Chinese summary so Chinese UI users understand it at a glance)."
        : `Required frontmatter fields: name (lowercase kebab-case slug), description (keep clear English purpose and trigger condition AND include a concise summary in locale "${locale}").`;

  const systemPrompt = [
    "You are a technical skill author writing a reusable SKILL.md playbook.",
    "Output ONLY the complete SKILL.md file content starting with --- YAML frontmatter.",
    frontmatterDescriptionSpec,
    "Optional frontmatter field: allowed-tools (comma-separated list if relevant).",
    "Write the SKILL.md body instructions in concise, imperative English capturing the exact workflow steps, edge cases, pitfalls, and verification checks.",
    "NEVER include secrets, tokens, passwords, private keys, or personal paths.",
  ].join("\n");

  const parts = [
    `Target skill name: ${input.analysis.skillName}`,
    `Target description: ${input.analysis.skillDescription}`,
    `Extraction rationale: ${input.analysis.reasoning}`,
  ];

  if (input.existingSkillContent && input.existingSkillContent.trim().length > 0) {
    parts.push("", "<existing_skill>", input.existingSkillContent.trim(), "</existing_skill>");
    parts.push("", "Update and improve the existing skill with the new learnings while preserving useful existing guidance.");
  }

  parts.push("", "<conversation>", input.transcript, "</conversation>", "", "Write the complete SKILL.md now.");

  return {
    systemPrompt,
    userPrompt: parts.join("\n"),
  };
}

function extractFirstJsonObject(raw: string): string | null {
  const stripped = raw
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();

  const start = stripped.indexOf("{");
  if (start === -1) return null;

  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = start; index < stripped.length; index += 1) {
    const ch = stripped[index];
    if (inString) {
      if (escaped) {
        escaped = false;
        continue;
      }
      if (ch === "\\") {
        escaped = true;
        continue;
      }
      if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === "{") {
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        return stripped.slice(start, index + 1);
      }
    }
  }
  return null;
}

export function parseAnalysisResponse(
  rawText: string,
):
  | { readonly ok: true; readonly analysis: SkillExtractionAnalysis }
  | { readonly ok: false; readonly error: string } {
  const jsonText = extractFirstJsonObject(rawText);
  if (jsonText === null) {
    return { ok: false, error: "分析结果未包含有效的 JSON 对象。" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch {
    return { ok: false, error: "分析结果 JSON 解析失败。" };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { ok: false, error: "分析结果格式无效。" };
  }
  const record = parsed as Record<string, unknown>;
  if (typeof record.worthy !== "boolean") {
    return { ok: false, error: "分析结果缺少布尔字段 worthy。" };
  }

  const reasoning = typeof record.reasoning === "string" ? record.reasoning.trim() : "";
  if (!record.worthy) {
    return {
      ok: true,
      analysis: {
        worthy: false,
        skillName: "",
        skillDescription: "",
        reasoning,
        existingSkillToUpdate: null,
      },
    };
  }

  const rawName = typeof record.skillName === "string" ? record.skillName.trim() : "";
  const normalizedName = normalizeSkillSlug(rawName);
  if (normalizedName.length === 0) {
    return { ok: false, error: "分析结果缺少有效的技能名称 skillName。" };
  }
  const skillDescription =
    typeof record.skillDescription === "string" ? record.skillDescription.trim() : "";
  if (skillDescription.length === 0) {
    return { ok: false, error: "分析结果缺少技能描述 skillDescription。" };
  }
  const existingSkillToUpdate =
    typeof record.existingSkillToUpdate === "string" &&
    record.existingSkillToUpdate.trim().length > 0
      ? record.existingSkillToUpdate.trim()
      : null;

  return {
    ok: true,
    analysis: {
      worthy: true,
      skillName: normalizedName,
      skillDescription,
      reasoning,
      existingSkillToUpdate,
    },
  };
}

export function normalizeGeneratedSkillMarkdown(
  rawText: string,
):
  | {
      readonly ok: true;
      readonly markdown: string;
      readonly parsed: Extract<ParsedSkillFrontmatter, { readonly ok: true }>;
    }
  | { readonly ok: false; readonly error: string } {
  let cleaned = rawText.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").trim();
  const fenceMatch = /^```(?:markdown|md|yaml)?[ \t]*\n([\s\S]*?)\n```$/i.exec(cleaned);
  if (fenceMatch && fenceMatch[1] !== undefined) {
    cleaned = fenceMatch[1].trim();
  }
  const frontmatterIndex = cleaned.search(/^---[ \t]*$/m);
  if (frontmatterIndex > 0) {
    cleaned = cleaned.slice(frontmatterIndex).trim();
  }
  if (!cleaned.endsWith("\n")) {
    cleaned = `${cleaned}\n`;
  }
  const parsed = parseSkillFrontmatter(cleaned);
  if (!parsed.ok) {
    return { ok: false, error: `生成的 SKILL.md 校验失败：${parsed.error}` };
  }
  return { ok: true, markdown: cleaned, parsed };
}

function splitPiModelSlug(slug: string): { readonly provider: string; readonly modelId: string } | null {
  const separator = slug.indexOf("/");
  if (separator <= 0 || separator === slug.length - 1) return null;
  return {
    provider: slug.slice(0, separator),
    modelId: slug.slice(separator + 1),
  };
}

const isExistingRegularFile = (filePath: string): boolean => {
  try {
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
};

export function resolveSkillExtractionPiInvocation(
  binaryPath: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  options?: {
    readonly platform?: NodeJS.Platform;
    readonly cwd?: string;
    readonly isFile?: (filePath: string) => boolean;
    readonly execPath?: string;
  },
): {
  readonly command: string;
  readonly args: readonly string[];
  readonly windowsVerbatimArguments?: boolean;
} {
  const platform = options?.platform ?? process.platform;
  if (platform !== "win32") {
    return { command: binaryPath, args: [...args] };
  }
  const isFile = options?.isFile ?? isExistingRegularFile;
  if (/\.(?:cmd|bat)$/i.test(binaryPath)) {
    const runtimeDir = win32Path.dirname(binaryPath);
    const launchScript = win32Path.join(runtimeDir, "launch.mjs");
    if (isFile(launchScript)) {
      const bundledNodeCandidates = [
        win32Path.resolve(runtimeDir, "..", "..", "node", "bin", "node.exe"),
        ...(env.XTWORK_BUNDLED_NODE_BIN?.trim()
          ? [win32Path.join(env.XTWORK_BUNDLED_NODE_BIN.trim(), "node.exe")]
          : []),
        ...((options?.execPath ?? process.execPath).toLowerCase().endsWith("node.exe")
          ? [options?.execPath ?? process.execPath]
          : []),
      ];
      for (const candidate of bundledNodeCandidates) {
        if (isFile(candidate)) {
          return {
            command: candidate,
            args: [launchScript, ...args],
          };
        }
      }
    }
  }
  return resolveStdioSpawnInvocation(binaryPath, args, env, {
    platform,
    ...(options?.cwd !== undefined ? { cwd: options.cwd } : {}),
    isFile,
  });
}

function runEphemeralPiRpc(input: {
  readonly binaryPath: string;
  readonly env: NodeJS.ProcessEnv;
  readonly modelSlug: string;
  readonly systemPrompt: string;
  readonly userPrompt: string;
  readonly cwd?: string;
  readonly timeoutMs?: number;
}): Promise<string> {
  return new Promise((resolvePromise, rejectPromise) => {
    const baseArgs = [
      "--mode",
      "rpc",
      "--no-session",
      "--offline",
      "--no-approve",
      "--no-extensions",
      "--no-skills",
      "--no-prompt-templates",
      "--no-tools",
    ];

    const sanitizedEnv: NodeJS.ProcessEnv = { ...input.env };
    delete sanitizedEnv.T3_MCP_URL;
    delete sanitizedEnv.T3_MCP_BEARER;
    delete sanitizedEnv.T3_PI_MCP_EXTENSION_PATH;

    let tempPromptDir: string | undefined;
    let invocation: {
      readonly command: string;
      readonly args: readonly string[];
      readonly windowsVerbatimArguments?: boolean;
    };
    const inlineArgs = [...baseArgs, "--system-prompt", input.systemPrompt];
    const probeInvocation = resolveSkillExtractionPiInvocation(
      input.binaryPath,
      baseArgs,
      sanitizedEnv,
      { ...(input.cwd !== undefined ? { cwd: input.cwd } : {}) },
    );
    if (probeInvocation.windowsVerbatimArguments) {
      tempPromptDir = mkdtempSync(join(tmpdir(), "xtwork-skill-prompt-"));
      const tempPromptPath = join(tempPromptDir, "system-prompt.md");
      writeFileSync(tempPromptPath, input.systemPrompt, "utf8");
      invocation = resolveSkillExtractionPiInvocation(
        input.binaryPath,
        [...baseArgs, "--system-prompt", tempPromptPath],
        sanitizedEnv,
        { ...(input.cwd !== undefined ? { cwd: input.cwd } : {}) },
      );
    } else {
      invocation = resolveSkillExtractionPiInvocation(
        input.binaryPath,
        inlineArgs,
        sanitizedEnv,
        { ...(input.cwd !== undefined ? { cwd: input.cwd } : {}) },
      );
    }

    const child = spawn(invocation.command, [...invocation.args], {
      ...(input.cwd !== undefined ? { cwd: input.cwd } : {}),
      env: sanitizedEnv,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      ...(invocation.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
    });

    let settled = false;
    let stdoutBuffer = "";
    let turnError: string | undefined;
    let stage: "set_model" | "prompt" | "await_settle" | "get_text" = "prompt";

    const cleanup = () => {
      clearTimeout(timer);
      if (tempPromptDir !== undefined) {
        const dirToRemove = tempPromptDir;
        tempPromptDir = undefined;
        try {
          rmSync(dirToRemove, { recursive: true, force: true });
        } catch {}
      }
      if (!child.killed && child.exitCode === null) {
        try {
          child.kill("SIGTERM");
        } catch {}
        const killTimer = setTimeout(() => {
          if (!child.killed && child.exitCode === null) {
            try {
              child.kill("SIGKILL");
            } catch {}
          }
        }, 1_000);
        killTimer.unref?.();
      }
    };

    const fail = (reason: SkillExtractionError["reason"], message: string) => {
      if (settled) return;
      settled = true;
      cleanup();
      rejectPromise(new SkillExtractionError({ reason, message }));
    };

    const succeed = (text: string) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolvePromise(text);
    };

    const sendRecord = (record: Record<string, unknown>) => {
      if (settled || !child.stdin.writable) return;
      child.stdin.write(`${JSON.stringify(record)}\n`);
    };

    const timer = setTimeout(() => {
      fail("timeout", "技能提取模型调用超时。");
    }, input.timeoutMs ?? PI_EXTRACTION_TIMEOUT_MS);
    timer.unref?.();

    const handleRecord = (record: Record<string, unknown>) => {
      if (record.type === "response" && typeof record.id === "string") {
        if (record.id === "req-set-model" && stage === "set_model") {
          if (record.success !== true) {
            fail("model_error", "设置技能提取模型失败。");
            return;
          }
          stage = "prompt";
          sendRecord({ id: "req-prompt", type: "prompt", message: input.userPrompt });
          return;
        }
        if (record.id === "req-prompt" && stage === "prompt") {
          if (record.success !== true) {
            fail("model_error", "技能提取请求被模型拒绝。");
            return;
          }
          stage = "await_settle";
          return;
        }
        if (record.id === "req-get-text" && stage === "get_text") {
          if (record.success !== true) {
            fail("model_error", turnError ?? "获取技能提取响应文本失败。");
            return;
          }
          const data = record.data;
          const text =
            typeof data === "object" &&
            data !== null &&
            typeof (data as { text?: unknown }).text === "string"
              ? (data as { text: string }).text.trim()
              : "";
          if (text.length === 0) {
            fail("model_error", turnError ?? "模型返回了空内容。");
            return;
          }
          succeed(text);
          return;
        }
      }

      if (record.type === "message_end") {
        const message = record.message;
        if (
          typeof message === "object" &&
          message !== null &&
          (message as { role?: unknown }).role === "assistant"
        ) {
          const stopReason = (message as { stopReason?: unknown }).stopReason;
          if (stopReason === "error") {
            const errMsg = (message as { errorMessage?: unknown }).errorMessage;
            turnError = typeof errMsg === "string" ? errMsg.slice(0, 200) : "模型调用出错。";
          } else {
            turnError = undefined;
          }
        }
      }

      if (record.type === "agent_settled" && (stage === "await_settle" || stage === "prompt")) {
        stage = "get_text";
        sendRecord({ id: "req-get-text", type: "get_last_assistant_text" });
      }
    };

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdoutBuffer += chunk;
      while (true) {
        const newline = stdoutBuffer.indexOf("\n");
        if (newline === -1) break;
        const line = stdoutBuffer.slice(0, newline).replace(/\r$/, "");
        stdoutBuffer = stdoutBuffer.slice(newline + 1);
        if (line.length === 0) continue;
        try {
          const parsed: unknown = JSON.parse(line);
          if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
            handleRecord(parsed as Record<string, unknown>);
          }
        } catch {}
      }
    });

    child.on("error", (error) => {
      fail("unavailable", error.message || "启动内置模型运行时失败。");
    });

    child.on("close", (code) => {
      if (!settled) {
        fail("model_error", turnError ?? `内置模型进程异常退出（code ${code ?? "null"}）。`);
      }
    });

    const parsedModel = splitPiModelSlug(input.modelSlug);
    if (parsedModel !== null) {
      stage = "set_model";
      sendRecord({
        id: "req-set-model",
        type: "set_model",
        provider: parsedModel.provider,
        modelId: parsedModel.modelId,
      });
    } else {
      stage = "prompt";
      sendRecord({ id: "req-prompt", type: "prompt", message: input.userPrompt });
    }
  });
}

const isSkillExtractionError = Schema.is(SkillExtractionError);

function makeDefaultPiModelRunner(
  serverSettings: ServerSettings.ServerSettingsService["Service"] | undefined,
): SkillExtractionModelRunner {
  return (request) =>
    Effect.gen(function* () {
      const bundledPi = serverSettings?.bundledPi;
      if (bundledPi === undefined || bundledPi.isZeroChannelState()) {
        return yield* new SkillExtractionError({
          reason: "no_model",
          message: "未配置可用模型渠道，已跳过自动技能提取。",
        });
      }

      const settings = yield* serverSettings!.getSettings.pipe(Effect.option);
      let modelSlug: string | null = null;
      if (Option.isSome(settings)) {
        const candidates = [
          settings.value.textGenerationModelSelection,
          settings.value.defaultModelSelection,
        ];
        for (const selection of candidates) {
          if (
            selection !== null &&
            selection !== undefined &&
            selection.instanceId === PI_INSTANCE_ID &&
            selection.model !== PI_INHERIT_MODEL
          ) {
            modelSlug = selection.model;
            break;
          }
        }
      }
      modelSlug = modelSlug ?? bundledPi.getDefaultModelSlug();
      if (!modelSlug) {
        return yield* new SkillExtractionError({
          reason: "no_model",
          message: "未找到可用的内置模型，已跳过自动技能提取。",
        });
      }

      const mergedEnv: NodeJS.ProcessEnv = { ...process.env };
      for (const entry of bundledPi.environment) {
        mergedEnv[entry.name] = entry.value;
      }

      return yield* Effect.tryPromise({
        try: () =>
          runEphemeralPiRpc({
            binaryPath: bundledPi.config.binaryPath,
            env: mergedEnv,
            modelSlug,
            systemPrompt: request.systemPrompt,
            userPrompt: request.userPrompt,
            ...(request.cwd !== undefined ? { cwd: request.cwd } : {}),
          }),
        catch: (error) =>
          isSkillExtractionError(error)
            ? error
            : new SkillExtractionError({
                reason: "model_error",
                message: error instanceof Error ? error.message : "技能提取模型执行失败。",
              }),
      });
    });
}

function findMatchingExistingSkill(
  skills: readonly SkillSummary[],
  ref: string | null,
): SkillSummary | undefined {
  if (ref === null || ref.trim().length === 0) return undefined;
  const trimmed = ref.trim();
  const byId = skills.find((skill) => skill.id === trimmed);
  if (byId !== undefined) return byId;
  const lower = trimmed.toLowerCase();
  return skills.find((skill) => skill.name.trim().toLowerCase() === lower);
}

function defaultProtectedThreadCheck(threadId: string): boolean {
  return (
    isProtectedXtworkThread(threadId) ||
    threadId.startsWith("xtwork-team-") ||
    threadId.startsWith("xtwork-leader-")
  );
}

export const startSkillExtractionWatcher = (input: {
  readonly service: SkillExtractionService;
  readonly eventStream: Stream.Stream<OrchestrationV2DomainEvent, OrchestratorV2Error>;
}): Effect.Effect<void, never, Scope.Scope> =>
  forkParked(
    Stream.runForEach(input.eventStream, (event) => {
      if (event.type !== "run.updated" || event.payload.status !== "completed") {
        return Effect.void;
      }
      const threadId = String(event.payload.threadId);
      const runId = String(event.payload.id);
      return input.service
        .evaluateCompletedRun({ threadId, runId })
        .pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Skill extraction background run failed", {
              threadId,
              runId,
              cause,
            }),
          ),
          Effect.asVoid,
          Effect.forkScoped,
          Effect.asVoid,
        );
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Skill extraction event watcher stopped", { cause }),
      ),
    ),
  );

export const makeSkillExtractionService = Effect.fnUntraced(function* (
  options?: MakeSkillExtractionServiceOptions,
) {
  const skillsOpt = yield* Effect.serviceOption(XtworkSkills);
  const projectionOpt = yield* Effect.serviceOption(ProjectionStoreV2);
  const orchestratorOpt = yield* Effect.serviceOption(OrchestratorV2);
  const serverSettingsOpt = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);

  const skills = options?.skills ?? Option.getOrUndefined(skillsOpt);
  if (skills === undefined) {
    return yield* Effect.die("XtworkSkills service is required for XtworkSkillExtraction.");
  }

  const projectionStore = Option.getOrUndefined(projectionOpt);
  const orchestrator = Option.getOrUndefined(orchestratorOpt);
  const serverSettings = Option.getOrUndefined(serverSettingsOpt);
  const modelRunner = options?.modelRunner ?? makeDefaultPiModelRunner(serverSettings);
  const isThreadProtected = options?.isThreadProtected ?? defaultProtectedThreadCheck;
  const readAppLanguage =
    options?.readAppLanguage ??
    (() =>
      Effect.tryPromise({
        try: () => readAppLanguageFromDisk(skills.baseDir),
        catch: () => new Error("failed to read app language"),
      }).pipe(Effect.orElseSucceed(() => DEFAULT_APP_LANGUAGE)));

  const loadThreadData =
    options?.loadThreadData ??
    ((threadId: string): Effect.Effect<LoadedThreadExtractionData | null> => {
      if (projectionStore === undefined) {
        return Effect.succeed(null);
      }
      return projectionStore
        .getThreadRecords(ThreadId.make(threadId), ["messages", "turnItems", "nodes"])
        .pipe(
          Effect.map((records) =>
            extractThreadConversationForSkills({
              messages: records.messages,
              turnItems: records.turnItems,
              nodes: records.nodes,
              ...(records.thread.worktreePath ? { cwd: records.thread.worktreePath } : {}),
            }),
          ),
          Effect.orElseSucceed(() => null),
        );
    });

  const inFlightThreads = new Set<string>();
  const nowIso = Effect.map(DateTime.now, DateTime.formatIso);

  const emitProgress = (input: {
    readonly threadId: string;
    readonly runId: string;
    readonly stage: SkillExtractionStage;
    readonly message?: string;
    readonly suggestionId?: string;
    readonly skillName?: string;
    readonly savedPath?: string;
  }) =>
    nowIso.pipe(
      Effect.flatMap((timestamp) =>
        skills.emitEvent({
          type: "extraction_progress",
          timestamp,
          threadId: input.threadId,
          runId: input.runId,
          stage: input.stage,
          ...(input.message !== undefined ? { message: input.message } : {}),
          ...(input.suggestionId !== undefined ? { suggestionId: input.suggestionId } : {}),
          ...(input.skillName !== undefined ? { skillName: input.skillName } : {}),
          ...(input.savedPath !== undefined ? { savedPath: input.savedPath } : {}),
        }),
      ),
    );

  const evaluateCompletedRun: SkillExtractionService["evaluateCompletedRun"] = Effect.fn(
    "evaluateCompletedRun",
  )(function* (input) {
      const config = yield* skills.getConfig();
      if (!config.extraction.enabled) {
        return { status: "skipped", reason: "disabled" } satisfies SkillExtractionOutcome;
      }

      if (isThreadProtected(input.threadId)) {
        return { status: "skipped", reason: "protected_thread" } satisfies SkillExtractionOutcome;
      }

      if (inFlightThreads.has(input.threadId)) {
        return { status: "skipped", reason: "in_flight" } satisfies SkillExtractionOutcome;
      }

      inFlightThreads.add(input.threadId);
      return yield* Effect.gen(function* () {
        const threadData = yield* loadThreadData(input.threadId);
        if (threadData === null) {
          return { status: "skipped", reason: "thread_not_found" } satisfies SkillExtractionOutcome;
        }

        const cursor = yield* skills.getExtractionCursor(input.threadId);
        const lastAnalyzedToolCallCount = cursor?.lastAnalyzedToolCallCount ?? 0;
        const shouldRun = shouldTriggerSkillExtraction({
          enabled: config.extraction.enabled,
          minToolCalls: config.extraction.minToolCalls,
          totalToolCalls: threadData.totalToolCalls,
          lastAnalyzedToolCallCount,
        });
        if (!shouldRun) {
          return {
            status: "skipped",
            reason: "threshold_not_met",
          } satisfies SkillExtractionOutcome;
        }

        yield* emitProgress({
          threadId: input.threadId,
          runId: input.runId,
          stage: "analyzing",
          message: "正在分析本次会话是否包含可复用的技能流程…",
        });

        const snapshot = yield* skills.getSnapshot();
        const appLanguage = yield* readAppLanguage();
        const transcript = buildSkillExtractionTranscript(
          threadData.messages,
          threadData.toolCalls,
        );
        const analysisPrompt = buildAnalysisPrompt({
          transcript,
          totalToolCalls: threadData.totalToolCalls,
          existingSkills: snapshot.skills,
          appLanguage,
        });
        const cwd = input.cwd ?? threadData.cwd;

        const rawAnalysisResult = yield* modelRunner({
          systemPrompt: analysisPrompt.systemPrompt,
          userPrompt: analysisPrompt.userPrompt,
          ...(cwd !== undefined ? { cwd } : {}),
        }).pipe(Effect.result);

        if (rawAnalysisResult._tag === "Failure") {
          const error = rawAnalysisResult.failure;
          if (error.reason === "no_model") {
            yield* emitProgress({
              threadId: input.threadId,
              runId: input.runId,
              stage: "skipped",
              message: error.message,
            });
            return { status: "skipped", reason: "no_model" } satisfies SkillExtractionOutcome;
          }
          yield* emitProgress({
            threadId: input.threadId,
            runId: input.runId,
            stage: "error",
            message: error.message,
          });
          return { status: "error", message: error.message } satisfies SkillExtractionOutcome;
        }

        const afterAnalysisConfig = yield* skills.getConfig();
        if (!afterAnalysisConfig.extraction.enabled) {
          yield* emitProgress({
            threadId: input.threadId,
            runId: input.runId,
            stage: "skipped",
            message: "自动技能提取已关闭。",
          });
          return { status: "skipped", reason: "disabled" } satisfies SkillExtractionOutcome;
        }

        const analyzedAt = yield* nowIso;
        yield* skills
          .recordExtractionCursor({
            threadId: input.threadId,
            lastAnalyzedToolCallCount: threadData.totalToolCalls,
            lastRunId: input.runId,
            updatedAt: analyzedAt,
          })
          .pipe(Effect.ignore);

        const parsedAnalysis = parseAnalysisResponse(rawAnalysisResult.success);
        if (!parsedAnalysis.ok) {
          yield* emitProgress({
            threadId: input.threadId,
            runId: input.runId,
            stage: "error",
            message: parsedAnalysis.error,
          });
          return { status: "error", message: parsedAnalysis.error } satisfies SkillExtractionOutcome;
        }

        const analysis = parsedAnalysis.analysis;
        if (!analysis.worthy) {
          yield* emitProgress({
            threadId: input.threadId,
            runId: input.runId,
            stage: "skipped",
            message: analysis.reasoning || "当前会话未发现值得沉淀的新技能。",
          });
          return { status: "skipped", reason: "not_worthy" } satisfies SkillExtractionOutcome;
        }

        const matchedSkill = findMatchingExistingSkill(
          snapshot.skills,
          analysis.existingSkillToUpdate,
        );
        const action: "create" | "update" = matchedSkill !== undefined ? "update" : "create";
        let existingSkillContent: string | undefined;
        if (matchedSkill !== undefined) {
          const detailOpt = yield* skills.getSkillDetail(matchedSkill.id).pipe(Effect.option);
          if (Option.isSome(detailOpt)) {
            existingSkillContent = detailOpt.value.fullContent;
          }
        }

        const beforeAuthorConfig = yield* skills.getConfig();
        if (!beforeAuthorConfig.extraction.enabled) {
          yield* emitProgress({
            threadId: input.threadId,
            runId: input.runId,
            stage: "skipped",
            message: "自动技能提取已关闭。",
          });
          return { status: "skipped", reason: "disabled" } satisfies SkillExtractionOutcome;
        }

        yield* emitProgress({
          threadId: input.threadId,
          runId: input.runId,
          stage: "extracting",
          skillName: analysis.skillName,
          message: `正在生成技能「${analysis.skillName}」内容…`,
        });

        const authorPrompt = buildAuthorPrompt({
          transcript,
          analysis,
          appLanguage,
          ...(existingSkillContent !== undefined ? { existingSkillContent } : {}),
        });

        const rawSkillResult = yield* modelRunner({
          systemPrompt: authorPrompt.systemPrompt,
          userPrompt: authorPrompt.userPrompt,
          ...(cwd !== undefined ? { cwd } : {}),
        }).pipe(Effect.result);

        if (rawSkillResult._tag === "Failure") {
          const error = rawSkillResult.failure;
          yield* emitProgress({
            threadId: input.threadId,
            runId: input.runId,
            stage: "error",
            skillName: analysis.skillName,
            message: error.message,
          });
          return { status: "error", message: error.message } satisfies SkillExtractionOutcome;
        }

        const normalizedMarkdown = normalizeGeneratedSkillMarkdown(rawSkillResult.success);
        if (!normalizedMarkdown.ok) {
          yield* emitProgress({
            threadId: input.threadId,
            runId: input.runId,
            stage: "error",
            skillName: analysis.skillName,
            message: normalizedMarkdown.error,
          });
          return {
            status: "error",
            message: normalizedMarkdown.error,
          } satisfies SkillExtractionOutcome;
        }

        const latestConfig = yield* skills.getConfig();
        if (!latestConfig.extraction.enabled) {
          yield* emitProgress({
            threadId: input.threadId,
            runId: input.runId,
            stage: "skipped",
            message: "自动技能提取已关闭。",
          });
          return { status: "skipped", reason: "disabled" } satisfies SkillExtractionOutcome;
        }
        const suggestionId = `sug_${randomBytes(8).toString("hex")}`;
        const skillName = normalizedMarkdown.parsed.name;
        const skillDescription = normalizedMarkdown.parsed.description;

        if (latestConfig.extraction.autoSave) {
          yield* emitProgress({
            threadId: input.threadId,
            runId: input.runId,
            stage: "saving",
            suggestionId,
            skillName,
          });
        }

        const commitResult = yield* skills
          .commitExtractionOutcome({
            id: suggestionId,
            threadId: input.threadId,
            runId: input.runId,
            action,
            skillName,
            skillDescription,
            reasoning: analysis.reasoning,
            content: normalizedMarkdown.markdown,
            ...(matchedSkill !== undefined
              ? { targetSkillId: matchedSkill.id, targetSkillPath: matchedSkill.path }
              : {}),
          })
          .pipe(Effect.result);

        if (commitResult._tag === "Failure") {
          yield* emitProgress({
            threadId: input.threadId,
            runId: input.runId,
            stage: "error",
            suggestionId,
            skillName,
            message: commitResult.failure.message,
          });
          return {
            status: "error",
            message: commitResult.failure.message,
          } satisfies SkillExtractionOutcome;
        }

        const committed = commitResult.success;
        if (committed.status === "skipped") {
          yield* emitProgress({
            threadId: input.threadId,
            runId: input.runId,
            stage: "skipped",
            message: "自动技能提取已关闭。",
          });
          return { status: "skipped", reason: committed.reason } satisfies SkillExtractionOutcome;
        }

        if (committed.status === "saved") {
          yield* emitProgress({
            threadId: input.threadId,
            runId: input.runId,
            stage: "done",
            suggestionId,
            skillName: committed.suggestion.skillName,
            ...(committed.suggestion.savedPath !== undefined
              ? { savedPath: committed.suggestion.savedPath }
              : {}),
          });
          return {
            status: "saved",
            suggestion: committed.suggestion,
          } satisfies SkillExtractionOutcome;
        }

        yield* emitProgress({
          threadId: input.threadId,
          runId: input.runId,
          stage: "suggested",
          suggestionId,
          skillName: committed.suggestion.skillName,
        });
        return {
          status: "suggested",
          suggestion: committed.suggestion,
        } satisfies SkillExtractionOutcome;
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            inFlightThreads.delete(input.threadId);
          }),
        ),
      );
    });

  const service: SkillExtractionService = {
    evaluateCompletedRun,
    isInFlight: (threadId: string) => inFlightThreads.has(threadId),
  };

  const eventStream = options?.eventStream ?? orchestrator?.streamDomainEvents;
  if (options?.startWatcher !== false && eventStream !== undefined) {
    yield* startSkillExtractionWatcher({ service, eventStream });
  }

  return service;
});

export const layer = Layer.effect(XtworkSkillExtraction, makeSkillExtractionService());
