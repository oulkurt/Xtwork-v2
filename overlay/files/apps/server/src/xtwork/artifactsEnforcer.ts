// @effect-diagnostics globalDateInEffect:off
import {
  ARTIFACT_TYPE_META,
  DEFAULT_ARTIFACT_ENFORCEMENT_THRESHOLD_CHARS,
  STRICT_ARTIFACT_ENFORCEMENT_THRESHOLD_CHARS,
  isOpenArtifactType,
  type ArtifactEnforcementMode,
  type ArtifactRecord,
  type ArtifactValidationStatus,
  type OpenArtifactType,
} from "@t3tools/shared/xtworkArtifacts";
import * as Effect from "effect/Effect";

// @effect-diagnostics globalDateInEffect:off
import {
  ArtifactsServiceError,
  type ArtifactToolResult,
  type ArtifactsService,
} from "./artifactsService.ts";
// @effect-diagnostics globalDateInEffect:off
import { buildArtifactFolderPath } from "./artifactsStorage.ts";

export const RAW_ARTIFACT_WRITE_BLOCK_REASON =
  "Direct raw artifact files are disabled. Create a managed artifact via Artifact {action:'publish', type_url:'open-artifacts://type/...'}";

const BALANCED_HEADING_PATTERN = /^#{2,3}\s/gm;
const STRICT_HEADING_PATTERN = /^#{1,6}\s/gm;
const TABLE_ROW_PATTERN = /^\s*\|[^\n]*\|[^\n]*$/gm;
const TABLE_DIVIDER_PATTERN = /^\s*\|?[\s:|-]+\|[\s:|-]*$/m;
const BULLET_PATTERN = /^\s*(?:[-*+]|\d+[.)])\s+\S/gm;
const MERMAID_FENCE_PATTERN = /```\s*mermaid/i;

const SOURCE_CODE_EXTENSIONS = new Set([
  ".ts",
  ".tsx",
  ".js",
  ".mjs",
  ".cjs",
  ".jsx",
  ".go",
  ".py",
  ".rs",
  ".java",
  ".c",
  ".cpp",
  ".h",
  ".hpp",
  ".json",
  ".yaml",
  ".yml",
  ".toml",
  ".patch",
  ".css",
  ".scss",
  ".sh",
  ".sql",
  ".lua",
  ".rb",
  ".swift",
  ".kt",
]);

const OFFICE_DELIVERABLE_EXTENSIONS = new Set([".pptx", ".docx", ".xlsx", ".csv"]);

const WRITE_TOOL_NAMES = new Set([
  "write",
  "edit",
  "notebook_edit",
  "notebookedit",
  "multi_edit",
  "multiedit",
  "write_file",
  "edit_file",
  "fs_write",
  "fs_edit",
  "str_replace",
  "str_replace_editor",
  "create_file",
  "apply_patch",
]);

export interface ClassifyTurnOutputInput {
  readonly text: string;
  readonly mode: ArtifactEnforcementMode;
  readonly isDiscussionSummary?: boolean;
  readonly explicitArtifactRequest?: boolean;
  readonly writtenFiles?: readonly string[];
  readonly existingArtifactsCount?: number;
  readonly isGitSourceOnly?: boolean;
}

export interface ClassifyTurnOutputResult {
  readonly requiresArtifact: boolean;
  readonly reason: string;
  readonly suggestedType: OpenArtifactType | null;
  readonly sourceFilePath?: string;
}

export interface WritePolicyInput {
  readonly toolName: string;
  readonly filePath?: string;
  readonly mode: ArtifactEnforcementMode;
  readonly registeredArtifactRoots: readonly string[];
}

export interface WritePolicyResult {
  readonly allowed: boolean;
  readonly reason?: string;
}

function normalizeFileKey(filePath: string): string {
  return filePath.replace(/\\/gu, "/").toLowerCase();
}

function extensionOf(fileKey: string): string {
  const slash = fileKey.lastIndexOf("/");
  const base = fileKey.slice(slash + 1);
  const dot = base.lastIndexOf(".");
  if (dot <= 0) return "";
  return base.slice(dot);
}

function baseNameOf(fileKey: string): string {
  const slash = fileKey.lastIndexOf("/");
  return fileKey.slice(slash + 1);
}

function isUnderOutputs(fileKey: string): boolean {
  if (fileKey === "outputs") return false;
  if (fileKey.startsWith("outputs/")) return true;
  return fileKey.includes("/outputs/");
}
export function isSourceCodePath(filePath: string): boolean {
  return SOURCE_CODE_EXTENSIONS.has(extensionOf(normalizeFileKey(filePath)));
}

export function deliverableTypeForPath(
  filePath: string,
  isGitSourceOnly: boolean,
): OpenArtifactType | null {
  const fileKey = normalizeFileKey(filePath);
  const ext = extensionOf(fileKey);
  if (ext === "" || SOURCE_CODE_EXTENSIONS.has(ext)) return null;

  if (OFFICE_DELIVERABLE_EXTENSIONS.has(ext)) {
    if (ext === ".pptx") return "slides";
    if (ext === ".xlsx" || ext === ".csv") return "sheets";
    return "docs";
  }

  if (ext === ".md") {
    if (!isUnderOutputs(fileKey)) return null;
    return "docs";
  }

  if (ext === ".html" || ext === ".htm") {
    if (isUnderOutputs(fileKey)) return "page";
    return isGitSourceOnly ? null : "page";
  }

  if (ext === ".svg") {
    if (isUnderOutputs(fileKey)) return "design";
    return isGitSourceOnly ? null : "design";
  }

  return null;
}

function countMatches(text: string, pattern: RegExp): number {
  const matches = text.match(pattern);
  return matches === null ? 0 : matches.length;
}

function hasMarkdownTable(text: string): boolean {
  const rows = countMatches(text, TABLE_ROW_PATTERN);
  if (rows === 0) return false;
  return TABLE_DIVIDER_PATTERN.test(text) || rows >= 2;
}

function inferExplicitType(text: string): OpenArtifactType | null {
  const typeUrlMatch = /open-artifacts:\/\/type\/([a-z-]+)/iu.exec(text);
  if (typeUrlMatch !== null && isOpenArtifactType(typeUrlMatch[1])) {
    return typeUrlMatch[1];
  }
  const lowered = text.toLowerCase();
  const keywordMap: ReadonlyArray<readonly [RegExp, OpenArtifactType]> = [
    [/(ppt|slides?|演示|幻灯片)/u, "slides"],
    [/(spreadsheet|sheets?|xlsx|csv|表格)/u, "sheets"],
    [/(dashboard|看板|图表报表)/u, "data"],
    [/(whiteboard|白板)/u, "whiteboard"],
    [/(design[- ]system|设计系统)/u, "design-system"],
    [/(design|设计稿|原型|海报)/u, "design"],
    [/(motion|视频|动效)/u, "motion"],
    [/(html page|网页|交互页面|计算器)/u, "page"],
  ];
  for (const [pattern, type] of keywordMap) {
    if (pattern.test(lowered)) return type;
  }
  return null;
}

export function classifyTurnOutput(input: ClassifyTurnOutputInput): ClassifyTurnOutputResult {
  const text = typeof input.text === "string" ? input.text : "";
  const writtenFiles = Array.isArray(input.writtenFiles)
    ? input.writtenFiles.filter((entry): entry is string => typeof entry === "string" && entry.trim() !== "")
    : [];
  const isGitSourceOnly = input.isGitSourceOnly === true;

  if ((input.existingArtifactsCount ?? 0) > 0) {
    return {
      requiresArtifact: false,
      reason: "already_produced_native_artifact",
      suggestedType: null,
    };
  }

  if (input.isDiscussionSummary === true || input.explicitArtifactRequest === true) {
    const inferred = inferExplicitType(text);
    return {
      requiresArtifact: true,
      reason: input.isDiscussionSummary === true ? "mandatory_class_a_discussion_summary" : "mandatory_class_a_explicit_request",
      suggestedType: inferred ?? "docs",
    };
  }

  for (const filePath of writtenFiles) {
    const type = deliverableTypeForPath(filePath, isGitSourceOnly);
    if (type !== null) {
      return {
        requiresArtifact: true,
        reason: "mandatory_class_b_raw_deliverable_file",
        suggestedType: type,
        sourceFilePath: filePath,
      };
    }
  }

  if (MERMAID_FENCE_PATTERN.test(text)) {
    if (meetsLengthThreshold(text, input.mode)) {
      return {
        requiresArtifact: true,
        reason: `mandatory_class_b_structured_${input.mode}_mermaid`,
        suggestedType: "docs",
      };
    }
    return { requiresArtifact: false, reason: "exempt_short_answer", suggestedType: null };
  }

  const table = hasMarkdownTable(text);
  if (input.mode === "strict") {
    const headings = countMatches(text, STRICT_HEADING_PATTERN);
    const bullets = countMatches(text, BULLET_PATTERN);
    const structured = headings >= 1 || table || bullets >= 5;
    if (text.length >= STRICT_ARTIFACT_ENFORCEMENT_THRESHOLD_CHARS && structured) {
      return {
        requiresArtifact: true,
        reason: "mandatory_class_b_structured_strict",
        suggestedType: "docs",
      };
    }
    return { requiresArtifact: false, reason: "exempt_short_answer", suggestedType: null };
  }

  const balancedHeadings = countMatches(text, BALANCED_HEADING_PATTERN);
  const structured = balancedHeadings >= 2 || table;
  if (text.length >= DEFAULT_ARTIFACT_ENFORCEMENT_THRESHOLD_CHARS && structured) {
    return {
      requiresArtifact: true,
      reason: "mandatory_class_b_structured_balanced",
      suggestedType: "docs",
    };
  }
  return { requiresArtifact: false, reason: "exempt_short_or_code_only", suggestedType: null };
}

function meetsLengthThreshold(text: string, mode: ArtifactEnforcementMode): boolean {
  return text.length >=
    (mode === "strict"
      ? STRICT_ARTIFACT_ENFORCEMENT_THRESHOLD_CHARS
      : DEFAULT_ARTIFACT_ENFORCEMENT_THRESHOLD_CHARS);
}

function normalizeRootKey(root: string): string {
  return root.replace(/\\/gu, "/").replace(/\/+$/u, "");
}

export function isInsideRegisteredArtifactRoot(
  filePath: string,
  registeredArtifactRoots: readonly string[],
): boolean {
  if (typeof filePath !== "string" || filePath.trim() === "") return false;
  const normalizedFile = normalizeRootKey(filePath.trim());
  for (const root of registeredArtifactRoots) {
    if (typeof root !== "string" || root.trim() === "") continue;
    const normalizedRoot = normalizeRootKey(root.trim());
    if (normalizedRoot === "") continue;
    if (normalizedFile === normalizedRoot) return true;
    if (normalizedFile.startsWith(`${normalizedRoot}/`)) return true;
  }
  return false;
}

function targetsRawDeliverable(filePath: string): boolean {
  const fileKey = normalizeFileKey(filePath);
  const base = baseNameOf(fileKey);
  const underOutputs = isUnderOutputs(fileKey);

  if (base.endsWith(".deck.html") || base === "deck.html") return true;
  if (base.endsWith(".html") && (base.includes("report") || base.includes("dashboard"))) {
    return true;
  }
  if (!underOutputs) return false;
  return (
    base.endsWith(".md") ||
    base.endsWith(".pptx") ||
    base.endsWith(".docx") ||
    base.endsWith(".xlsx") ||
    base.endsWith(".html") ||
    base.endsWith(".htm")
  );
}

export function evaluateWritePolicy(input: WritePolicyInput): WritePolicyResult {
  if (input.mode !== "strict") {
    return { allowed: true };
  }
  const toolName = typeof input.toolName === "string" ? input.toolName.toLowerCase() : "";
  if (!WRITE_TOOL_NAMES.has(toolName)) {
    return { allowed: true };
  }
  const filePath = typeof input.filePath === "string" ? input.filePath : "";
  if (filePath === "" || !targetsRawDeliverable(filePath)) {
    return { allowed: true };
  }
  if (isInsideRegisteredArtifactRoot(filePath, input.registeredArtifactRoots)) {
    return { allowed: true };
  }
  return { allowed: false, reason: RAW_ARTIFACT_WRITE_BLOCK_REASON };
}

export interface EnforcerTurnInput {
  readonly threadId: string;
  readonly workspace: string;
  readonly runId: string;
  readonly text: string;
  readonly projectId?: string | null;
  readonly messageId?: string | null;
  readonly writtenFiles?: readonly string[];
  readonly isDiscussionSummary?: boolean;
  readonly explicitArtifactRequest?: boolean;
  readonly isGitSourceOnly?: boolean;
  readonly repairAttempt?: number;
  readonly requestRepair?: ((validation: {
    readonly artifactId: string;
    readonly artifactUrl: string;
    readonly checkErrors: string;
  }) => void | Promise<void>);
  readonly now?: Date;
}

export interface ArtifactValidationOutcome {
  readonly artifactId: string;
  readonly status: ArtifactValidationStatus;
  readonly summary: string;
}

export interface EnforcerTurnResult {
  readonly artifactsCreated: ReadonlyArray<ArtifactRecord>;
  readonly validations: ReadonlyArray<ArtifactValidationOutcome>;
  readonly repairRequested: boolean;
  readonly autoWrapped: boolean;
  readonly classification: ClassifyTurnOutputResult;
}

function artifactIdentityFromResult(
  result: ArtifactToolResult,
): { readonly artifactId: string; readonly artifactUrl: string } | null {
  const structured = result.structuredContent;
  if (structured !== undefined) {
    const url = typeof structured.url === "string" ? structured.url : undefined;
    const id = typeof structured.id === "string" ? structured.id : undefined;
    if (url !== undefined && /^open-artifacts:\/\/artifact\/[A-Za-z0-9_-]+$/u.test(url)) {
      return { artifactId: id ?? url.slice("open-artifacts://artifact/".length), artifactUrl: url };
    }
    const nested = structured.artifact;
    if (typeof nested === "object" && nested !== null) {
      const nestedRecord = nested as Record<string, unknown>;
      const nestedUrl = typeof nestedRecord.url === "string" ? nestedRecord.url : undefined;
      const nestedId = typeof nestedRecord.id === "string" ? nestedRecord.id : undefined;
      if (nestedUrl !== undefined && /^open-artifacts:\/\/artifact\/[A-Za-z0-9_-]+$/u.test(nestedUrl)) {
        return {
          artifactId: nestedId ?? nestedUrl.slice("open-artifacts://artifact/".length),
          artifactUrl: nestedUrl,
        };
      }
    }
  }
  for (const part of result.content) {
    if (typeof part.text !== "string") continue;
    const match = /open-artifacts:\/\/artifact\/[A-Za-z0-9_-]+/u.exec(part.text);
    if (match !== null) {
      return {
        artifactId: match[0].slice("open-artifacts://artifact/".length),
        artifactUrl: match[0],
      };
    }
  }
  return null;
}

function summarizeToolResult(result: ArtifactToolResult): string {
  const parts: string[] = [];
  for (const part of result.content) {
    if (typeof part.text === "string") parts.push(part.text);
  }
  if (parts.length === 0 && result.structuredContent !== undefined) {
    try {
      parts.push(JSON.stringify(result.structuredContent));
    } catch {
      void 0;
    }
  }
  return parts.join("\n").slice(0, 2000);
}

function toolResultSignalsFailure(result: ArtifactToolResult): boolean {
  if (result.isError === true) return true;
  const haystack = summarizeToolResult(result).toLowerCase();
  return /(^|[^a-z])(fail|failed|error|错误|失败)([^a-z]|$)/u.test(haystack) && !/(^|[^a-z])(pass|passed|ok|通过)([^a-z]|$)/u.test(haystack);
}

export const finalizeTurnWithEnforcer = Effect.fnUntraced(function* (
  service: ArtifactsService,
  input: EnforcerTurnInput,
) {
  const callerBase = {
    threadId: input.threadId,
    workspace: input.workspace,
    runId: input.runId,
    ...(input.messageId !== undefined && input.messageId !== null ? { messageId: input.messageId } : {}),
    ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
  } as const;

  const created: ArtifactRecord[] = [];
  const validations: ArtifactValidationOutcome[] = [];
  let repairRequested = false;

  const existingArtifacts = yield* service
    .listArtifacts({ threadId: input.threadId, runId: input.runId })
    .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<ArtifactRecord>));

  if (existingArtifacts.length > 0) {
    const mutableArtifacts = [...existingArtifacts];
    for (const artifact of existingArtifacts) {
      if (ARTIFACT_TYPE_META[artifact.artifactType].supportsCheck !== true) continue;
      const checkResult = yield* service
        .callTool(
          "Artifact",
          { action: "call", url: artifact.artifactUrl, name: "check" },
          callerBase,
        )
        .pipe(Effect.orElseSucceed(() => null));
      if (checkResult === null) {
        validations.push({ artifactId: artifact.artifactId, status: "warning", summary: "check_call_failed" });
        continue;
      }
      const summary = summarizeToolResult(checkResult);
      const failed = toolResultSignalsFailure(checkResult);
      const status: ArtifactValidationStatus = failed ? "failed" : "passed";
      validations.push({ artifactId: artifact.artifactId, status, summary });
      const updatedRecord: ArtifactRecord = {
        ...artifact,
        validationStatus: status,
        validationSummary: summary.slice(0, 4000),
        updatedAt: (input.now ?? new Date()).getTime(),
      };
      yield* service.recordArtifact(updatedRecord).pipe(Effect.ignore);
      const index = mutableArtifacts.findIndex((entry) => entry.artifactId === artifact.artifactId);
      if (index >= 0) mutableArtifacts[index] = updatedRecord;

      if (
        status === "failed" &&
        (input.repairAttempt ?? 0) < 1 &&
        input.requestRepair !== undefined &&
        !repairRequested
      ) {
        repairRequested = true;
        const requestRepair = input.requestRepair;
        yield* Effect.promise(() =>
          Promise.resolve(
            requestRepair({
              artifactId: artifact.artifactId,
              artifactUrl: artifact.artifactUrl,
              checkErrors: summary,
            }),
          ).catch(() => undefined),
        );
      }
    }
    const finalArtifacts = yield* service
      .listArtifacts({ threadId: input.threadId, runId: input.runId })
      .pipe(Effect.orElseSucceed(() => mutableArtifacts));
    return {
      artifactsCreated: finalArtifacts,
      validations,
      repairRequested,
      autoWrapped: false,
      classification: {
        requiresArtifact: false,
        reason: "already_produced_native_artifact",
        suggestedType: null,
      },
    } satisfies EnforcerTurnResult;
  }

  const mode = service.getConfigSync().enforcementMode;
  const classification = classifyTurnOutput({
    text: input.text,
    mode,
    existingArtifactsCount: 0,
    ...(input.isDiscussionSummary !== undefined
      ? { isDiscussionSummary: input.isDiscussionSummary }
      : {}),
    ...(input.explicitArtifactRequest !== undefined
      ? { explicitArtifactRequest: input.explicitArtifactRequest }
      : {}),
    ...(input.writtenFiles !== undefined ? { writtenFiles: input.writtenFiles } : {}),
    ...(input.isGitSourceOnly !== undefined ? { isGitSourceOnly: input.isGitSourceOnly } : {}),
  });

  if (!classification.requiresArtifact || classification.suggestedType === null) {
    return {
      artifactsCreated: created,
      validations,
      repairRequested,
      autoWrapped: false,
      classification,
    } satisfies EnforcerTurnResult;
  }

  const artifactType = classification.suggestedType;
  const now = input.now ?? new Date();
  const nowMs = now.getTime();

  const statusResult = yield* service
    .getSettingsStatus({
      projectId: input.projectId ?? null,
      workspaceRoot: input.workspace,
    })
    .pipe(Effect.orElseSucceed(() => null));
  const effectiveRoot = statusResult?.effectiveRoot ?? input.workspace;

  let identity: { readonly artifactId: string; readonly artifactUrl: string } | null = null;

  if (classification.sourceFilePath !== undefined) {
    const adoptResult = yield* service
      .callTool(
        "Artifact",
        { action: "adopt", folder: classification.sourceFilePath },
        callerBase,
      )
      .pipe(Effect.orElseSucceed(() => null));
    identity = adoptResult !== null ? artifactIdentityFromResult(adoptResult) : null;
  } else {
    const publishResult = yield* service
      .callTool(
        "Artifact",
        {
          action: "publish",
          type_url: `open-artifacts://type/${artifactType}`,
          title: deriveTitle(input.text, artifactType),
          open: "never",
        },
        callerBase,
      )
      .pipe(Effect.orElseSucceed(() => null));
    identity = publishResult !== null ? artifactIdentityFromResult(publishResult) : null;

    if (identity !== null && input.text.trim() !== "") {
      yield* service
        .callTool(
          "Artifact",
          {
            action: "call",
            url: identity.artifactUrl,
            name: "import",
            args: {
              format: artifactType === "sheets" ? "csv" : "markdown",
              content: input.text,
            },
          },
          callerBase,
        )
        .pipe(Effect.ignore);
    }
  }

  if (identity === null) {
    return {
      artifactsCreated: created,
      validations,
      repairRequested,
      autoWrapped: false,
      classification: {
        ...classification,
        reason: `${classification.reason}_wrap_publish_failed`,
      },
    } satisfies EnforcerTurnResult;
  }

  const rootPath = buildArtifactFolderPath(effectiveRoot, {
    title: deriveTitle(input.text, artifactType),
    artifactId: identity.artifactId,
    now,
    platform: statusResult?.platform,
  });

  const record: ArtifactRecord = {
    artifactId: identity.artifactId,
    artifactUrl: identity.artifactUrl,
    artifactType,
    title: deriveTitle(input.text, artifactType),
    rootPath,
    workspaceRoot: input.workspace,
    projectId: input.projectId ?? null,
    threadId: input.threadId,
    runId: input.runId,
    messageId: input.messageId ?? null,
    teamChannelId: null,
    teamMessageId: null,
    leaderTaskId: null,
    discussionGroupId: null,
    sourceMode: classification.sourceFilePath !== undefined ? "auto_adopted" : "auto_wrapped",
    validationStatus: ARTIFACT_TYPE_META[artifactType].supportsCheck ? "pending" : "not_applicable",
    validationSummary: null,
    viewUrl: null,
    thumbnailUrl: null,
    createdAt: nowMs,
    updatedAt: nowMs,
  };
  yield* service.recordArtifact(record).pipe(
    Effect.mapError(
      () =>
        new ArtifactsServiceError({
          status: 500,
          message: "自动封装产物登记失败。",
          code: "ARTIFACTS_AUTOWRAP_RECORD_FAILED",
        }),
    ),
  );
  created.push(record);

  return {
    artifactsCreated: created,
    validations,
    repairRequested,
    autoWrapped: true,
    classification,
  } satisfies EnforcerTurnResult;
});

function deriveTitle(text: string, artifactType: OpenArtifactType): string {
  const firstLine = text
    .split("\n")
    .map((line) => line.replace(/^#+\s*/u, "").trim())
    .find((line) => line.length > 0);
  const base = firstLine !== undefined ? firstLine.slice(0, 60) : "";
  if (base !== "") return base;
  return ARTIFACT_TYPE_META[artifactType].labelZh;
}
