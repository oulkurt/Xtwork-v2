// @effect-diagnostics globalDateInEffect:off nodeBuiltinImport:off globalJsonInEffect:off
import { lstatSync, readdirSync, readFileSync, realpathSync, statSync, type Dirent } from "node:fs";
import {
  dirname as dirnamePath,
  isAbsolute as pathIsAbsolute,
  join as joinPath,
  relative as relativePath,
  resolve as resolvePath,
  sep as pathSep,
} from "node:path";
import {
  ARTIFACT_TYPE_META,
  DEFAULT_ARTIFACT_ENFORCEMENT_THRESHOLD_CHARS,
  MAX_ARTIFACT_REPAIR_TURNS,
  STRICT_ARTIFACT_ENFORCEMENT_THRESHOLD_CHARS,
  extractArtifactIdFromUrl,
  isOpenArtifactType,
  isValidArtifactUrl,
  parseArtifactValidationReport,
  type ArtifactEnforcementMode,
  type ArtifactRecord,
  type ArtifactValidationDiagnostic,
  type ArtifactValidationReport,
  type ArtifactValidationStatus,
  type OpenArtifactType,
  type SynthesizeArtifactsRequest,
  type TeamArtifactSummary,
} from "@t3tools/shared/xtworkArtifacts";
import * as Effect from "effect/Effect";

// @effect-diagnostics globalDateInEffect:off nodeBuiltinImport:off globalJsonInEffect:off
import { verifyXtworkLiveWritePolicy } from "../im/XtworkThreadPolicySnapshot.ts";
import {
  ArtifactsServiceError,
  extractArtifactIdentity,
  type ArtifactRunConstraint,
  type ArtifactToolCaller,
  type ArtifactToolResult,
  type ArtifactsService,
} from "./artifactsService.ts";
// @effect-diagnostics globalDateInEffect:off nodeBuiltinImport:off globalJsonInEffect:off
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
  const slashed = root.replace(/\\/gu, "/");
  const driveMatch = /^([a-zA-Z]:)(?:\/(.*))?$/u.exec(slashed);
  const leadingSlash = driveMatch === null && slashed.startsWith("/");
  const body = driveMatch !== null ? (driveMatch[2] ?? "") : slashed;
  const parts: string[] = [];
  for (const segment of body.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      if (parts.length > 0 && parts[parts.length - 1] !== "..") {
        parts.pop();
      } else if (!leadingSlash && driveMatch === null) {
        parts.push("..");
      }
      continue;
    }
    parts.push(segment);
  }
  if (driveMatch !== null) {
    const drive = driveMatch[1]!.toLowerCase();
    return parts.length > 0 ? `${drive}/${parts.join("/")}` : drive;
  }
  if (leadingSlash) {
    return `/${parts.join("/")}`;
  }
  return parts.join("/");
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
    if (normalizedRoot === "" || normalizedRoot === "/") continue;
    if (normalizedFile === normalizedRoot) return true;
    if (normalizedFile.startsWith(`${normalizedRoot}/`)) return true;
  }
  return false;
}

function targetsRawDeliverable(filePath: string): boolean {
  return deliverableTypeForPath(filePath, false) !== null;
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

const STRAY_SCAN_SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  ".build",
  ".xtwork",
  "dist",
  "target",
  "vendor",
]);

const STRAY_SCAN_MAX_DEPTH = 3;
const STRAY_IMPORT_MAX_BYTES = 2 * 1024 * 1024;
const MAX_STRAY_ADOPTIONS_PER_TURN = 4;
const TEXT_IMPORTABLE_EXTENSIONS = new Set([".html", ".htm", ".csv", ".md", ".svg"]);
const UNC_OR_DEVICE_PATH_PATTERN = /^[\\/]{2}|^\\\?\?[\\/]/u;
const WINDOWS_DRIVE_ABSOLUTE_PATTERN = /^[a-zA-Z]:[\\/]/u;

function isUncOrDevicePath(value: string): boolean {
  return UNC_OR_DEVICE_PATH_PATTERN.test(value);
}

export function isValidWorkspaceRootPath(workspaceRoot: string): boolean {
  if (typeof workspaceRoot !== "string") return false;
  const trimmed = workspaceRoot.trim();
  if (trimmed === "" || trimmed.includes("\u0000")) return false;
  if (isUncOrDevicePath(trimmed)) return false;
  for (const segment of trimmed.split(/[\\/]+/u)) {
    if (segment === "..") return false;
  }
  const isAbs = pathIsAbsolute(trimmed) || WINDOWS_DRIVE_ABSOLUTE_PATTERN.test(trimmed);
  if (!isAbs) return false;
  const stripped = trimmed.replace(/[\\/]+$/u, "");
  if (stripped === "" || /^[a-zA-Z]:$/u.test(stripped)) return false;
  return true;
}

function isPathStrictlyInsideRoot(rootDir: string, targetPath: string): boolean {
  const rel = relativePath(rootDir, targetPath);
  if (
    rel === "" ||
    rel === ".." ||
    rel.startsWith(`..${pathSep}`) ||
    rel.startsWith("../") ||
    rel.startsWith("..\\")
  ) {
    return false;
  }
  if (pathIsAbsolute(rel) || WINDOWS_DRIVE_ABSOLUTE_PATTERN.test(rel)) {
    return false;
  }
  return true;
}

function resolveBestEffortRealPath(targetPath: string): string {
  let current = targetPath;
  const missing: string[] = [];
  for (let depth = 0; depth < 64; depth += 1) {
    try {
      const resolvedBase = realpathSync(current);
      return missing.length === 0 ? resolvedBase : joinPath(resolvedBase, ...missing.reverse());
    } catch {
      const parent = dirnamePath(current);
      if (parent === current) return targetPath;
      const base = current.slice(parent.length).replace(/^[\\/]+/u, "");
      if (base !== "") missing.push(base);
      current = parent;
    }
  }
  return targetPath;
}

function resolveContainedWorkspaceFileInternal(
  workspaceRoot: string,
  candidatePath: string,
  options?: { readonly mustExist?: boolean },
): { readonly displayPath: string; readonly realPath: string } | null {
  if (typeof workspaceRoot !== "string" || typeof candidatePath !== "string") return null;
  const trimmedRoot = workspaceRoot.trim();
  const trimmedCandidate = candidatePath.trim();
  if (trimmedRoot === "" || trimmedCandidate === "") return null;
  if (trimmedRoot.includes("\u0000") || trimmedCandidate.includes("\u0000")) return null;
  if (isUncOrDevicePath(trimmedRoot) || isUncOrDevicePath(trimmedCandidate)) return null;

  const candidateWinDrive = /^([a-zA-Z]):[\\/]/u.exec(trimmedCandidate);
  const rootWinDrive = /^([a-zA-Z]):[\\/]/u.exec(trimmedRoot);
  if (candidateWinDrive !== null) {
    if (
      rootWinDrive === null ||
      candidateWinDrive[1]!.toLowerCase() !== rootWinDrive[1]!.toLowerCase()
    ) {
      return null;
    }
  }

  const normalizedRoot = resolvePath(trimmedRoot);
  const resolvedCandidate = pathIsAbsolute(trimmedCandidate)
    ? resolvePath(trimmedCandidate)
    : resolvePath(normalizedRoot, trimmedCandidate);

  if (!isPathStrictlyInsideRoot(normalizedRoot, resolvedCandidate)) {
    return null;
  }

  let realRoot = normalizedRoot;
  try {
    realRoot = realpathSync(normalizedRoot);
  } catch {
    realRoot = resolveBestEffortRealPath(normalizedRoot);
  }

  let lstat: ReturnType<typeof lstatSync> | null = null;
  try {
    lstat = lstatSync(resolvedCandidate);
  } catch (error) {
    const code =
      typeof error === "object" && error !== null ? (error as { code?: unknown }).code : undefined;
    if (code !== "ENOENT") return null;
  }

  if (lstat !== null) {
    let realTarget: string;
    try {
      realTarget = realpathSync(resolvedCandidate);
    } catch {
      return null;
    }
    if (!isPathStrictlyInsideRoot(realRoot, realTarget)) {
      return null;
    }
    try {
      const targetStat = statSync(realTarget);
      if (!targetStat.isFile()) return null;
    } catch {
      return null;
    }
    const relFromRealRoot = relativePath(realRoot, realTarget);
    return {
      displayPath: joinPath(normalizedRoot, relFromRealRoot),
      realPath: realTarget,
    };
  }

  if (options?.mustExist === true) {
    return null;
  }

  const bestEffortReal = resolveBestEffortRealPath(resolvedCandidate);
  if (!isPathStrictlyInsideRoot(realRoot, bestEffortReal)) {
    return null;
  }
  const relFromRealRoot = relativePath(realRoot, bestEffortReal);
  return {
    displayPath: joinPath(normalizedRoot, relFromRealRoot),
    realPath: bestEffortReal,
  };
}

export function resolveContainedWorkspaceFile(
  workspaceRoot: string,
  candidatePath: string,
  options?: { readonly mustExist?: boolean },
): string | null {
  return resolveContainedWorkspaceFileInternal(workspaceRoot, candidatePath, options)?.displayPath ?? null;
}

export function scanWorkspaceStrayDeliverables(options: {
  readonly workspaceRoot: string;
  readonly registeredArtifactRoots: readonly string[];
  readonly candidateFiles?: readonly string[];
  readonly sinceMs?: number;
  readonly isGitSourceOnly?: boolean;
}): readonly string[] {
  const workspaceRoot = typeof options.workspaceRoot === "string" ? options.workspaceRoot.trim() : "";
  if (workspaceRoot === "") return [];
  const isGitSourceOnly = options.isGitSourceOnly === true;
  const isStray = (filePath: string): boolean => {
    if (typeof filePath !== "string" || filePath.trim() === "") return false;
    if (isInsideRegisteredArtifactRoot(filePath, options.registeredArtifactRoots)) return false;
    return deliverableTypeForPath(filePath, isGitSourceOnly) !== null;
  };

  if (options.candidateFiles !== undefined) {
    const matches = new Set<string>();
    for (const candidate of options.candidateFiles) {
      if (typeof candidate !== "string") continue;
      const contained = resolveContainedWorkspaceFile(workspaceRoot, candidate);
      if (contained === null) continue;
      if (isStray(contained)) matches.add(contained);
    }
    return [...matches].sort();
  }

  const matches = new Set<string>();
  const visit = (dir: string, depth: number): void => {
    if (depth > STRAY_SCAN_MAX_DEPTH) return;
    let entries: ReadonlyArray<Dirent>;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const fullPath = joinPath(dir, entry.name);
      if (entry.isSymbolicLink()) {
        const containedLink = resolveContainedWorkspaceFileInternal(workspaceRoot, fullPath, {
          mustExist: true,
        });
        if (containedLink === null) continue;
        if (!isStray(containedLink.displayPath)) continue;
        if (options.sinceMs !== undefined) {
          try {
            const stat = statSync(containedLink.realPath);
            if (stat.mtimeMs < options.sinceMs) continue;
          } catch {
            continue;
          }
        }
        matches.add(containedLink.displayPath);
        continue;
      }
      if (entry.isDirectory()) {
        if (STRAY_SCAN_SKIP_DIRS.has(entry.name)) continue;
        visit(fullPath, depth + 1);
        continue;
      }
      if (!entry.isFile()) continue;
      const contained = resolveContainedWorkspaceFileInternal(workspaceRoot, fullPath, {
        mustExist: true,
      });
      if (contained === null) continue;
      if (!isStray(contained.displayPath)) continue;
      if (options.sinceMs !== undefined) {
        try {
          const stat = statSync(contained.realPath);
          if (stat.mtimeMs < options.sinceMs) continue;
        } catch {
          continue;
        }
      }
      matches.add(contained.displayPath);
    }
  };
  visit(workspaceRoot, 0);
  return [...matches].sort();
}

function resolveDeliverableImportFormat(filePath: string): string | null {
  const ext = extensionOf(normalizeFileKey(filePath));
  if (!TEXT_IMPORTABLE_EXTENSIONS.has(ext)) return null;
  if (ext === ".md") return "markdown";
  if (ext === ".csv") return "csv";
  if (ext === ".html" || ext === ".htm") return "html";
  if (ext === ".svg") return "svg";
  return null;
}

function readDeliverableContent(workspaceRoot: string, filePath: string): string | null {
  const contained = resolveContainedWorkspaceFileInternal(workspaceRoot, filePath, {
    mustExist: true,
  });
  if (contained === null) return null;
  const format = resolveDeliverableImportFormat(contained.displayPath);
  if (format === null) return null;
  try {
    const stat = statSync(contained.realPath);
    if (!stat.isFile() || stat.size > STRAY_IMPORT_MAX_BYTES) return null;
    return readFileSync(contained.realPath, "utf8");
  } catch {
    return null;
  }
}

function deriveDiagnostics(
  summary: string,
  status: ArtifactValidationStatus,
): ArtifactValidationDiagnostic[] {
  const diagnostics: ArtifactValidationDiagnostic[] = [];
  const lines = summary
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
  for (const line of lines) {
    if (diagnostics.length >= 20) break;
    const lowered = line.toLowerCase();
    const level = /(error|fail|错误|失败)/u.test(lowered)
      ? ("error" as const)
      : /(warn|警告)/u.test(lowered)
        ? ("warning" as const)
        : ("info" as const);
    const targetMatch = /(?:^|\s)((?:[\w.-]+\/)*[\w.-]+\.[a-z0-9]{1,8})(?::\d+)?(?:\s|$|:)/iu.exec(line);
    diagnostics.push({
      level,
      message: line.slice(0, 300),
      ...(targetMatch !== null ? { target: targetMatch[1] } : {}),
    });
  }
  if (diagnostics.length === 0 && summary.trim() !== "" && status !== "passed") {
    diagnostics.push({
      level: status === "failed" ? "error" : status === "warning" ? "warning" : "info",
      message: summary.trim().slice(0, 300),
    });
  }
  return diagnostics;
}

function buildValidationReport(input: {
  readonly status: ArtifactValidationStatus;
  readonly summary: string;
  readonly checkedAt: number;
  readonly repairAttempt: number;
}): ArtifactValidationReport {
  const summary = input.summary.slice(0, 2000);
  return {
    status: input.status,
    checkedAt: input.checkedAt,
    repairAttempt: input.repairAttempt,
    maxRepairTurns: MAX_ARTIFACT_REPAIR_TURNS,
    summary,
    diagnostics: deriveDiagnostics(summary, input.status),
  };
}

const repairAttemptsByArtifact = new Map<string, number>();
const repairInFlight = new Set<string>();

function effectiveRepairAttempt(artifact: ArtifactRecord, inputAttempt?: number): number {
  const persisted = parseArtifactValidationReport(artifact.validationSummary)?.repairAttempt ?? 0;
  const memory = repairAttemptsByArtifact.get(artifact.artifactId) ?? 0;
  return Math.max(persisted, memory, inputAttempt ?? 0);
}

function noteRepairAttempt(artifactId: string, attempt: number): void {
  const current = repairAttemptsByArtifact.get(artifactId) ?? 0;
  if (attempt > current) repairAttemptsByArtifact.set(artifactId, attempt);
}

function normalizeMatchKey(filePath: string): string {
  return filePath.replace(/\\/gu, "/").replace(/\/+$/u, "").toLowerCase();
}

function artifactMatchesDeliverablePath(artifact: ArtifactRecord, deliverablePath: string): boolean {
  const key = normalizeMatchKey(deliverablePath);
  const rootKey = normalizeMatchKey(artifact.rootPath);
  if (rootKey !== "" && (key === rootKey || key.startsWith(`${rootKey}/`))) return true;
  return false;
}

function artifactMatchesTitle(artifact: ArtifactRecord, title: string): boolean {
  const normalized = title.trim().toLowerCase();
  if (normalized === "") return false;
  return artifact.title.trim().toLowerCase() === normalized;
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
  readonly scanStrayFiles?: boolean;
  readonly turnStartedAtMs?: number;
  readonly repairAttempt?: number;
  readonly readOnly?: boolean;
  readonly runConstraint?: ArtifactRunConstraint | null;
  readonly requireRunAuthorization?: boolean;
  readonly requireAttachedSession?: boolean;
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

interface EnforcerWriteAuthInput {
  readonly threadId: string;
  readonly runId: string;
  readonly workspace: string;
  readonly projectId?: string | null;
  readonly taskId?: string | null;
  readonly readOnly?: boolean;
  readonly runConstraint?: ArtifactRunConstraint | null;
  readonly requireRunAuthorization?: boolean;
  readonly requireAttachedSession?: boolean;
}

function isEnforcerWriteDisallowed(
  service: ArtifactsService,
  input: EnforcerWriteAuthInput,
): boolean {
  if (input.readOnly === true) return true;
  if (input.requireAttachedSession === true) {
    if (typeof service.isSessionAttached !== "function" || !service.isSessionAttached(input.threadId)) {
      return true;
    }
    const attachedWs =
      typeof service.getAttachedWorkspace === "function"
        ? normalizeMatchKey(service.getAttachedWorkspace(input.threadId) ?? "")
        : "";
    const inputWs = normalizeMatchKey(input.workspace);
    if (attachedWs === "" || inputWs === "" || attachedWs !== inputWs) {
      return true;
    }
  }
  const activeRunId =
    typeof service.getActiveRunId === "function" ? service.getActiveRunId(input.threadId) : undefined;
  if (activeRunId !== undefined && activeRunId !== input.runId) {
    return true;
  }
  const liveConstraint =
    typeof service.getRunConstraint === "function"
      ? service.getRunConstraint(input.threadId, input.runId)
      : undefined;
  const constraint = liveConstraint ?? input.runConstraint ?? undefined;
  if (input.requireRunAuthorization === true && constraint === undefined) {
    return true;
  }
  if (constraint !== undefined) {
    if (constraint.readOnly || constraint.protected || !constraint.verified) {
      return true;
    }
    const constraintWs = normalizeMatchKey(constraint.workspace);
    const inputWs = normalizeMatchKey(input.workspace);
    if (constraintWs !== "" && inputWs !== "" && constraintWs !== inputWs) {
      return true;
    }
    if (
      input.projectId !== undefined &&
      constraint.projectId !== null &&
      input.projectId !== constraint.projectId
    ) {
      return true;
    }
  }
  if (typeof service.isRunWriteAllowed === "function") {
    const allowed = service.isRunWriteAllowed({
      threadId: input.threadId,
      runId: input.runId,
      workspace: input.workspace,
      ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
      ...(input.taskId !== undefined ? { taskId: input.taskId } : {}),
      ...(input.readOnly !== undefined ? { readOnly: input.readOnly } : {}),
      ...(input.requireRunAuthorization === true ? { requireVerifiedRunConstraint: true } : {}),
      ...(input.requireAttachedSession === true ? { requireAttachedSession: true } : {}),
    });
    if (!allowed) return true;
  }
  return false;
}

const isEnforcerWriteDisallowedAsync = Effect.fnUntraced(function* (
  service: ArtifactsService,
  input: EnforcerWriteAuthInput,
) {
  if (isEnforcerWriteDisallowed(service, input)) return true;
  if (typeof service.verifyRunWriteAllowed === "function") {
    const allowed = yield* service.verifyRunWriteAllowed({
      threadId: input.threadId,
      runId: input.runId,
      workspace: input.workspace,
      ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
      ...(input.taskId !== undefined ? { taskId: input.taskId } : {}),
      ...(input.readOnly !== undefined ? { readOnly: input.readOnly } : {}),
      ...(input.requireRunAuthorization === true ? { requireVerifiedRunConstraint: true } : {}),
      ...(input.requireAttachedSession === true ? { requireAttachedSession: true } : {}),
    });
    if (!allowed) return true;
  } else {
    const verdict = yield* verifyXtworkLiveWritePolicy({
      threadId: input.threadId,
      runId: input.runId,
      workspace: input.workspace,
      ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
      ...(input.taskId !== undefined ? { taskId: input.taskId } : {}),
    });
    if (!verdict.allowed || verdict.protected || verdict.readOnly || verdict.failClosed) {
      return true;
    }
  }
  return isEnforcerWriteDisallowed(service, input);
});

function unauthorizedEnforcerResult(): EnforcerTurnResult {
  return {
    artifactsCreated: [],
    validations: [],
    repairRequested: false,
    autoWrapped: false,
    classification: {
      requiresArtifact: false,
      reason: "read_only_or_unauthorized",
      suggestedType: null,
    },
  };
}

function isWriteAuthorizationError(error: unknown): boolean {
  if (typeof error === "object" && error !== null) {
    const candidate = error as { readonly code?: unknown; readonly status?: unknown };
    return candidate.code === "ARTIFACTS_READ_ONLY" || candidate.status === 403;
  }
  return false;
}

export const finalizeTurnWithEnforcer = Effect.fnUntraced(function* (
  service: ArtifactsService,
  input: EnforcerTurnInput,
) {
  if (yield* isEnforcerWriteDisallowedAsync(service, input)) {
    return unauthorizedEnforcerResult();
  }

  const callerBase = {
    threadId: input.threadId,
    workspace: input.workspace,
    runId: input.runId,
    ...(input.messageId !== undefined && input.messageId !== null ? { messageId: input.messageId } : {}),
    ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
    ...(input.requireRunAuthorization === true ? { requireVerifiedRunConstraint: true } : {}),
    ...(input.requireAttachedSession === true ? { requireAttachedSession: true } : {}),
  } as const;

  const created: ArtifactRecord[] = [];
  const validations: ArtifactValidationOutcome[] = [];
  let repairRequested = false;

  const existingArtifacts = yield* service
    .listArtifacts({ threadId: input.threadId, runId: input.runId })
    .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<ArtifactRecord>));

  if (yield* isEnforcerWriteDisallowedAsync(service, input)) {
    return unauthorizedEnforcerResult();
  }

  if (existingArtifacts.length > 0) {
    const mutableArtifacts = [...existingArtifacts];
    for (const artifact of existingArtifacts) {
      if (ARTIFACT_TYPE_META[artifact.artifactType].supportsCheck !== true) continue;
      if (yield* isEnforcerWriteDisallowedAsync(service, input)) {
        return unauthorizedEnforcerResult();
      }
      const nowMs = (input.now ?? new Date()).getTime();
      const baseAttempt = effectiveRepairAttempt(artifact, input.repairAttempt);
      const checkOutcome = yield* service
        .callTool(
          "Artifact",
          { action: "call", url: artifact.artifactUrl, name: "check" },
          callerBase,
        )
        .pipe(Effect.result);
      if (checkOutcome._tag === "Failure" && isWriteAuthorizationError(checkOutcome.failure)) {
        return unauthorizedEnforcerResult();
      }
      if (yield* isEnforcerWriteDisallowedAsync(service, input)) {
        return unauthorizedEnforcerResult();
      }
      const checkResult = checkOutcome._tag === "Success" ? checkOutcome.success : null;
      if (checkResult === null) {
        const failedReport = buildValidationReport({
          status: "warning",
          summary: "check_call_failed",
          checkedAt: nowMs,
          repairAttempt: baseAttempt,
        });
        const failedRecord: ArtifactRecord = {
          ...artifact,
          validationStatus: "warning",
          validationSummary: JSON.stringify(failedReport),
          updatedAt: nowMs,
        };
        const recordOutcome = yield* service.recordArtifact(failedRecord).pipe(Effect.result);
        if (recordOutcome._tag === "Failure" && isWriteAuthorizationError(recordOutcome.failure)) {
          return unauthorizedEnforcerResult();
        }
        validations.push({ artifactId: artifact.artifactId, status: "warning", summary: "check_call_failed" });
        const failedIndex = mutableArtifacts.findIndex((entry) => entry.artifactId === artifact.artifactId);
        if (failedIndex >= 0) mutableArtifacts[failedIndex] = failedRecord;
        continue;
      }
      const summary = summarizeToolResult(checkResult);
      const failed = toolResultSignalsFailure(checkResult);
      const warning =
        failed === false &&
        /(^|[^a-z])(warn|warning|警告)([^a-z]|$)/u.test(summary.toLowerCase());
      const status: ArtifactValidationStatus = failed ? "failed" : warning ? "warning" : "passed";
      const report = buildValidationReport({
        status,
        summary,
        checkedAt: nowMs,
        repairAttempt: baseAttempt,
      });
      let updatedRecord: ArtifactRecord = {
        ...artifact,
        validationStatus: status,
        validationSummary: JSON.stringify(report),
        updatedAt: nowMs,
      };
      const recordOutcome = yield* service.recordArtifact(updatedRecord).pipe(Effect.result);
      if (recordOutcome._tag === "Failure" && isWriteAuthorizationError(recordOutcome.failure)) {
        return unauthorizedEnforcerResult();
      }
      validations.push({ artifactId: artifact.artifactId, status, summary });
      const index = mutableArtifacts.findIndex((entry) => entry.artifactId === artifact.artifactId);
      if (index >= 0) mutableArtifacts[index] = updatedRecord;

      if (
        status === "failed" &&
        baseAttempt < MAX_ARTIFACT_REPAIR_TURNS &&
        input.requestRepair !== undefined &&
        !repairRequested &&
        !repairInFlight.has(artifact.artifactId)
      ) {
        if (yield* isEnforcerWriteDisallowedAsync(service, input)) {
          return unauthorizedEnforcerResult();
        }
        repairRequested = true;
        repairInFlight.add(artifact.artifactId);
        const triggeredAttempt = baseAttempt + 1;
        noteRepairAttempt(artifact.artifactId, triggeredAttempt);
        const repairAborted = yield* Effect.gen(function* () {
          if (yield* isEnforcerWriteDisallowedAsync(service, input)) {
            return true;
          }
          const repairedReport = buildValidationReport({
            status,
            summary,
            checkedAt: nowMs,
            repairAttempt: triggeredAttempt,
          });
          updatedRecord = {
            ...updatedRecord,
            validationSummary: JSON.stringify(repairedReport),
            updatedAt: (input.now ?? new Date()).getTime(),
          };
          const repairRecordOutcome = yield* service.recordArtifact(updatedRecord).pipe(Effect.result);
          if (
            repairRecordOutcome._tag === "Failure" &&
            isWriteAuthorizationError(repairRecordOutcome.failure)
          ) {
            return true;
          }
          if (index >= 0) mutableArtifacts[index] = updatedRecord;
          if (yield* isEnforcerWriteDisallowedAsync(service, input)) {
            return true;
          }
          const requestRepair = input.requestRepair!;
          yield* Effect.promise(() =>
            Promise.resolve(
              requestRepair({
                artifactId: artifact.artifactId,
                artifactUrl: artifact.artifactUrl,
                checkErrors: summary,
              }),
            ).catch(() => undefined),
          );
          return false;
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              repairInFlight.delete(artifact.artifactId);
            }),
          ),
        );
        if (repairAborted) {
          return unauthorizedEnforcerResult();
        }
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
  const explicitWrittenFiles = Array.isArray(input.writtenFiles)
    ? input.writtenFiles
        .filter((entry): entry is string => typeof entry === "string" && entry.trim() !== "")
        .map((entry) => resolveContainedWorkspaceFile(input.workspace, entry))
        .filter((entry): entry is string => entry !== null)
    : [];

  let strayFiles: readonly string[] = [];
  if (input.scanStrayFiles === true && explicitWrittenFiles.length === 0) {
    const threadRecords = yield* service
      .listArtifacts({ threadId: input.threadId })
      .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<ArtifactRecord>));
    if (yield* isEnforcerWriteDisallowedAsync(service, input)) {
      return unauthorizedEnforcerResult();
    }
    const roots = threadRecords
      .map((entry) => entry.rootPath)
      .filter((root) => typeof root === "string" && root.trim() !== "");
    strayFiles = scanWorkspaceStrayDeliverables({
      workspaceRoot: input.workspace,
      registeredArtifactRoots: roots,
      ...(input.turnStartedAtMs !== undefined ? { sinceMs: input.turnStartedAtMs } : {}),
      isGitSourceOnly: input.isGitSourceOnly === true,
    });
  }

  const writtenFiles = [
    ...explicitWrittenFiles,
    ...strayFiles.filter((entry) => !explicitWrittenFiles.includes(entry)),
  ];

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
    writtenFiles,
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
  if (yield* isEnforcerWriteDisallowedAsync(service, input)) {
    return unauthorizedEnforcerResult();
  }
  const effectiveRoot = statusResult?.effectiveRoot ?? input.workspace;

  const isGitSourceOnly = input.isGitSourceOnly === true;
  const deliverableFiles = writtenFiles
    .filter((filePath) => deliverableTypeForPath(filePath, isGitSourceOnly) !== null)
    .slice(0, MAX_STRAY_ADOPTIONS_PER_TURN);

  const recordCreated = Effect.fnUntraced(function* (inputRecord: ArtifactRecord) {
    if (yield* isEnforcerWriteDisallowedAsync(service, input)) {
      return false;
    }
    const outcome = yield* service.recordArtifact(inputRecord).pipe(Effect.result);
    if (outcome._tag === "Failure") {
      if (isWriteAuthorizationError(outcome.failure)) {
        return false;
      }
      return yield* new ArtifactsServiceError({
        status: 500,
        message: "自动封装产物登记失败。",
        code: "ARTIFACTS_AUTOWRAP_RECORD_FAILED",
      });
    }
    created.push(inputRecord);
    return true;
  });

  if (deliverableFiles.length > 0) {
    for (const filePath of deliverableFiles) {
      if (yield* isEnforcerWriteDisallowedAsync(service, input)) {
        return unauthorizedEnforcerResult();
      }
      const fileType = deliverableTypeForPath(filePath, isGitSourceOnly) ?? artifactType;
      const fileTitle = deriveAdoptionTitle(filePath, input.text, fileType);
      const adoption = yield* adoptOrImportDeliverable(service, callerBase, filePath, fileType, fileTitle);
      if (yield* isEnforcerWriteDisallowedAsync(service, input)) {
        return unauthorizedEnforcerResult();
      }
      if (adoption === null) continue;
      const rootPath = buildArtifactFolderPath(effectiveRoot, {
        title: fileTitle,
        artifactId: adoption.artifactId,
        now,
        platform: statusResult?.platform,
      });
      const recorded = yield* recordCreated({
        artifactId: adoption.artifactId,
        artifactUrl: adoption.artifactUrl,
        artifactType: fileType,
        title: fileTitle,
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
        sourceMode: "auto_adopted",
        validationStatus: ARTIFACT_TYPE_META[fileType].supportsCheck ? "pending" : "not_applicable",
        validationSummary: null,
        viewUrl: null,
        thumbnailUrl: null,
        createdAt: nowMs,
        updatedAt: nowMs,
      });
      if (!recorded) {
        return unauthorizedEnforcerResult();
      }
    }
  }

  if (created.length === 0 && (deliverableFiles.length === 0 || input.text.trim() !== "")) {
    if (yield* isEnforcerWriteDisallowedAsync(service, input)) {
      return unauthorizedEnforcerResult();
    }
    const title = deriveTitle(input.text, artifactType);
    const folder = buildArtifactFolderPath(effectiveRoot, { title, now, platform: statusResult?.platform });
    const publishOutcome = yield* service
      .callTool(
        "Artifact",
        {
          action: "publish",
          type_url: `open-artifacts://type/${artifactType}`,
          title,
          folder,
          open: "never",
        },
        callerBase,
      )
      .pipe(Effect.result);
    if (publishOutcome._tag === "Failure") {
      if (isWriteAuthorizationError(publishOutcome.failure)) {
        return unauthorizedEnforcerResult();
      }
      return yield* publishOutcome.failure;
    }
    if (yield* isEnforcerWriteDisallowedAsync(service, input)) {
      return unauthorizedEnforcerResult();
    }
    const publishResult = publishOutcome.success;
    const identity = extractArtifactIdentity(publishResult);
    if (identity !== null) {
      if (input.text.trim() !== "") {
        const write = artifactType === "docs"
          ? { name: "create", args: { call: { name: title, doc: { markdown: input.text } } } }
          : {
              name: "import",
              args: { format: artifactType === "sheets" ? "csv" : "markdown", content: input.text },
            };
        const writeOutcome = yield* service
          .callTool(
            "Artifact",
            { action: "call", url: identity.artifactUrl, ...write },
            callerBase,
          )
          .pipe(Effect.result);
        if (writeOutcome._tag === "Failure") {
          if (isWriteAuthorizationError(writeOutcome.failure)) {
            return unauthorizedEnforcerResult();
          }
          return yield* writeOutcome.failure;
        }
        if (yield* isEnforcerWriteDisallowedAsync(service, input)) {
          return unauthorizedEnforcerResult();
        }
        if (writeOutcome.success.isError) {
          return yield* new ArtifactsServiceError({
            status: 502,
            message: "写入产物内容失败。",
            code: "ARTIFACTS_WRAP_WRITE_FAILED",
          });
        }
      }
      const published = yield* service.getArtifact(identity.artifactId);
      if (yield* isEnforcerWriteDisallowedAsync(service, input)) {
        return unauthorizedEnforcerResult();
      }
      const recorded = yield* recordCreated({
        ...identity,
        artifactType,
        title,
        rootPath: published?.rootPath || folder,
        workspaceRoot: input.workspace,
        projectId: input.projectId ?? null,
        threadId: input.threadId,
        runId: input.runId,
        messageId: input.messageId ?? null,
        teamChannelId: null,
        teamMessageId: null,
        leaderTaskId: null,
        discussionGroupId: null,
        sourceMode: "auto_wrapped",
        validationStatus: ARTIFACT_TYPE_META[artifactType].supportsCheck ? "pending" : "not_applicable",
        validationSummary: null,
        viewUrl: published?.viewUrl ?? null,
        thumbnailUrl: null,
        createdAt: published?.createdAt ?? nowMs,
        updatedAt: published?.updatedAt ?? nowMs,
      });
      if (!recorded) {
        return unauthorizedEnforcerResult();
      }
    }
  }

  if (created.length === 0) {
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

function deriveAdoptionTitle(
  filePath: string,
  turnText: string,
  artifactType: OpenArtifactType,
): string {
  const base = baseNameOf(normalizeFileKey(filePath)).replace(/\.[a-z0-9]+$/iu, "").trim();
  if (base !== "") return base.slice(0, 60);
  return deriveTitle(turnText, artifactType);
}

export const adoptOrImportDeliverable = Effect.fnUntraced(function* (
  service: ArtifactsService,
  caller: ArtifactToolCaller,
  filePath: string,
  artifactType: OpenArtifactType,
  title: string,
) {
  const containedPath = resolveContainedWorkspaceFile(caller.workspace, filePath);
  if (containedPath === null) return null;

  const adoptOutcome = yield* service
    .callTool("Artifact", { action: "adopt", folder: containedPath }, caller)
    .pipe(Effect.result);
  if (adoptOutcome._tag === "Failure" && isWriteAuthorizationError(adoptOutcome.failure)) {
    return null;
  }
  const adoptResult = adoptOutcome._tag === "Success" ? adoptOutcome.success : null;
  const adoptIdentity = extractArtifactIdentity(adoptResult);
  if (adoptIdentity !== null) {
    return { ...adoptIdentity, adopted: true } as const;
  }

  const publishOutcome = yield* service
    .callTool(
      "Artifact",
      {
        action: "publish",
        type_url: `open-artifacts://type/${artifactType}`,
        title,
        open: "never",
      },
      caller,
    )
    .pipe(Effect.result);
  if (publishOutcome._tag === "Failure" && isWriteAuthorizationError(publishOutcome.failure)) {
    return null;
  }
  const publishResult = publishOutcome._tag === "Success" ? publishOutcome.success : null;
  const publishIdentity = extractArtifactIdentity(publishResult);
  if (publishIdentity === null) return null;

  const content = readDeliverableContent(caller.workspace, containedPath);
  const format = content !== null ? resolveDeliverableImportFormat(containedPath) : null;
  if (content !== null && format !== null) {
    yield* service
      .callTool(
        "Artifact",
        {
          action: "call",
          url: publishIdentity.artifactUrl,
          name: "import",
          args: { format, content },
        },
        caller,
      )
      .pipe(Effect.ignore);
  }
  return { ...publishIdentity, adopted: false } as const;
});

export interface EnforceTeamTurnInput {
  readonly channelId: string;
  readonly channelName: string;
  readonly threadId: string;
  readonly workspace: string;
  readonly runId: string;
  readonly messageId: string;
  readonly text: string;
  readonly writtenFiles?: readonly string[];
  readonly now?: Date;
}

export interface EnforceTeamTurnResult {
  readonly artifacts: ReadonlyArray<ArtifactRecord>;
  readonly summaries: ReadonlyArray<TeamArtifactSummary>;
  readonly autoWrapped: boolean;
}

function toTeamArtifactSummary(record: ArtifactRecord): TeamArtifactSummary {
  return {
    artifactId: record.artifactId,
    artifactUrl: record.artifactUrl,
    artifactType: record.artifactType,
    title: record.title,
    previewUrl: `/api/team/artifacts/${encodeURIComponent(record.artifactId)}/snapshot`,
    exportFormats: ARTIFACT_TYPE_META[record.artifactType].exportFormats,
    validationStatus: record.validationStatus,
    sourceMode: record.sourceMode,
  };
}

const runSupportsCheckValidation = Effect.fnUntraced(function* (
  service: ArtifactsService,
  caller: ArtifactToolCaller,
  artifact: ArtifactRecord,
  nowMs: number,
) {
  if (ARTIFACT_TYPE_META[artifact.artifactType].supportsCheck !== true) return artifact;
  const checkOutcome = yield* service
    .callTool("Artifact", { action: "call", url: artifact.artifactUrl, name: "check" }, caller)
    .pipe(Effect.result);
  if (checkOutcome._tag === "Failure" && isWriteAuthorizationError(checkOutcome.failure)) {
    return null;
  }
  const checkResult = checkOutcome._tag === "Success" ? checkOutcome.success : null;
  const attempt = effectiveRepairAttempt(artifact);
  if (checkResult === null) {
    const report = buildValidationReport({
      status: "warning",
      summary: "check_call_failed",
      checkedAt: nowMs,
      repairAttempt: attempt,
    });
    return {
      ...artifact,
      validationStatus: "warning" as const,
      validationSummary: JSON.stringify(report),
      updatedAt: nowMs,
    };
  }
  const summary = summarizeToolResult(checkResult);
  const failed = toolResultSignalsFailure(checkResult);
  const warning =
    failed === false && /(^|[^a-z])(warn|warning|警告)([^a-z]|$)/u.test(summary.toLowerCase());
  const status: ArtifactValidationStatus = failed ? "failed" : warning ? "warning" : "passed";
  const report = buildValidationReport({ status, summary, checkedAt: nowMs, repairAttempt: attempt });
  return {
    ...artifact,
    validationStatus: status,
    validationSummary: JSON.stringify(report),
    updatedAt: nowMs,
  };
});

export const enforceTeamTurnOutput = Effect.fnUntraced(function* (
  service: ArtifactsService,
  input: EnforceTeamTurnInput,
) {
  const teamAuthInput: EnforcerWriteAuthInput = {
    threadId: input.threadId,
    runId: input.runId,
    workspace: input.workspace,
    requireAttachedSession: true,
  };
  if (yield* isEnforcerWriteDisallowedAsync(service, teamAuthInput)) {
    return { artifacts: [], summaries: [], autoWrapped: false } satisfies EnforceTeamTurnResult;
  }
  const caller: ArtifactToolCaller = {
    threadId: input.threadId,
    workspace: input.workspace,
    runId: input.runId,
    messageId: input.messageId,
    requireAttachedSession: true,
  };
  const nowMs = (input.now ?? new Date()).getTime();

  const existing = yield* service
    .listArtifacts({ threadId: input.threadId, runId: input.runId })
    .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<ArtifactRecord>));
  if (yield* isEnforcerWriteDisallowedAsync(service, teamAuthInput)) {
    return { artifacts: [], summaries: [], autoWrapped: false } satisfies EnforceTeamTurnResult;
  }

  if (existing.length > 0) {
    const stamped: ArtifactRecord[] = [];
    for (const artifact of existing) {
      if (yield* isEnforcerWriteDisallowedAsync(service, teamAuthInput)) {
        return { artifacts: [], summaries: [], autoWrapped: false } satisfies EnforceTeamTurnResult;
      }
      const validated = yield* runSupportsCheckValidation(service, caller, artifact, nowMs);
      if (validated === null || (yield* isEnforcerWriteDisallowedAsync(service, teamAuthInput))) {
        return { artifacts: [], summaries: [], autoWrapped: false } satisfies EnforceTeamTurnResult;
      }
      const next: ArtifactRecord = {
        ...validated,
        teamChannelId: input.channelId,
        teamMessageId: input.messageId,
        updatedAt: nowMs,
      };
      const recordOutcome = yield* service.recordArtifact(next).pipe(Effect.result);
      if (recordOutcome._tag === "Failure" && isWriteAuthorizationError(recordOutcome.failure)) {
        return { artifacts: [], summaries: [], autoWrapped: false } satisfies EnforceTeamTurnResult;
      }
      stamped.push(next);
    }
    return {
      artifacts: stamped,
      summaries: stamped.map(toTeamArtifactSummary),
      autoWrapped: false,
    } satisfies EnforceTeamTurnResult;
  }

  const hasDeliverables = (input.writtenFiles ?? []).some(
    (filePath) => typeof filePath === "string" && deliverableTypeForPath(filePath, false) !== null,
  );
  if (input.text.trim().length === 0 && !hasDeliverables) {
    return { artifacts: [], summaries: [], autoWrapped: false } satisfies EnforceTeamTurnResult;
  }

  const finalized = yield* finalizeTurnWithEnforcer(service, {
    threadId: input.threadId,
    workspace: input.workspace,
    runId: input.runId,
    messageId: input.messageId,
    text: input.text,
    isDiscussionSummary: true,
    scanStrayFiles: true,
    requireAttachedSession: true,
    ...(input.writtenFiles !== undefined ? { writtenFiles: input.writtenFiles } : {}),
    ...(input.now !== undefined ? { now: input.now } : {}),
  }).pipe(
    Effect.orElseSucceed(() => null),
  );

  if (finalized === null || finalized.artifactsCreated.length === 0) {
    return { artifacts: [], summaries: [], autoWrapped: false } satisfies EnforceTeamTurnResult;
  }

  const stamped: ArtifactRecord[] = [];
  for (const artifact of finalized.artifactsCreated) {
    if (yield* isEnforcerWriteDisallowedAsync(service, teamAuthInput)) {
      return { artifacts: [], summaries: [], autoWrapped: false } satisfies EnforceTeamTurnResult;
    }
    const validated = yield* runSupportsCheckValidation(service, caller, artifact, nowMs);
    if (validated === null || (yield* isEnforcerWriteDisallowedAsync(service, teamAuthInput))) {
      return { artifacts: [], summaries: [], autoWrapped: false } satisfies EnforceTeamTurnResult;
    }
    const next: ArtifactRecord = {
      ...validated,
      teamChannelId: input.channelId,
      teamMessageId: input.messageId,
      updatedAt: nowMs,
    };
    const recordOutcome = yield* service.recordArtifact(next).pipe(Effect.result);
    if (recordOutcome._tag === "Failure" && isWriteAuthorizationError(recordOutcome.failure)) {
      return { artifacts: [], summaries: [], autoWrapped: false } satisfies EnforceTeamTurnResult;
    }
    stamped.push(next);
  }
  return {
    artifacts: stamped,
    summaries: stamped.map(toTeamArtifactSummary),
    autoWrapped: true,
  } satisfies EnforceTeamTurnResult;
});

export interface TaskDeliverableLike {
  readonly path: string;
  readonly title: string;
  readonly artifactUrl?: string | undefined;
  readonly artifactType?: OpenArtifactType | undefined;
}

export interface EnsureTaskDeliverablesInput {
  readonly taskId: string;
  readonly taskTitle: string;
  readonly threadId: string;
  readonly runId: string;
  readonly workspace: string;
  readonly projectId?: string | null;
  readonly summary?: string | null;
  readonly deliverables: ReadonlyArray<TaskDeliverableLike>;
  readonly now?: Date;
}

export interface EnsureTaskDeliverablesResult {
  readonly deliverables: ReadonlyArray<TaskDeliverableLike>;
  readonly artifacts: ReadonlyArray<ArtifactRecord>;
  readonly autoWrappedCount: number;
}

export const ensureTaskDeliverablesRegistered = Effect.fnUntraced(function* (
  service: ArtifactsService,
  input: EnsureTaskDeliverablesInput & { readonly readOnly?: boolean },
) {
  const taskAuthInput: EnforcerWriteAuthInput = {
    threadId: input.threadId,
    runId: input.runId,
    workspace: input.workspace,
    taskId: input.taskId,
    ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
    ...(input.readOnly !== undefined ? { readOnly: input.readOnly } : {}),
  };
  if (yield* isEnforcerWriteDisallowedAsync(service, taskAuthInput)) {
    return {
      deliverables: input.deliverables,
      artifacts: [],
      autoWrappedCount: 0,
    } satisfies EnsureTaskDeliverablesResult;
  }
  const caller: ArtifactToolCaller = {
    threadId: input.threadId,
    workspace: input.workspace,
    runId: input.runId,
    taskId: input.taskId,
    ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
  };
  const now = input.now ?? new Date();
  const nowMs = now.getTime();

  const statusResult = yield* service
    .getSettingsStatus({
      projectId: input.projectId ?? null,
      workspaceRoot: input.workspace,
    })
    .pipe(Effect.orElseSucceed(() => null));
  const effectiveRoot = statusResult?.effectiveRoot ?? input.workspace;

  const threadArtifacts = yield* service
    .listArtifacts({ threadId: input.threadId })
    .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<ArtifactRecord>));
  if (yield* isEnforcerWriteDisallowedAsync(service, taskAuthInput)) {
    return {
      deliverables: input.deliverables,
      artifacts: [],
      autoWrappedCount: 0,
    } satisfies EnsureTaskDeliverablesResult;
  }
  const runArtifacts = threadArtifacts.filter((artifact) => artifact.runId === input.runId);

  const outArtifacts: ArtifactRecord[] = [];
  const outArtifactIds = new Set<string>();
  const outDeliverables: TaskDeliverableLike[] = [];
  let autoWrappedCount = 0;

  const pushArtifact = (record: ArtifactRecord): void => {
    if (!outArtifactIds.has(record.artifactId)) {
      outArtifactIds.add(record.artifactId);
      outArtifacts.push(record);
    }
  };

  const stampLeaderTask = Effect.fnUntraced(function* (artifact: ArtifactRecord) {
    if (yield* isEnforcerWriteDisallowedAsync(service, taskAuthInput)) {
      return artifact;
    }
    const validated = yield* runSupportsCheckValidation(service, caller, artifact, nowMs);
    if (validated === null || (yield* isEnforcerWriteDisallowedAsync(service, taskAuthInput))) {
      return artifact;
    }
    const next: ArtifactRecord = {
      ...validated,
      leaderTaskId: input.taskId,
      updatedAt: nowMs,
    };
    const recordOutcome = yield* service.recordArtifact(next).pipe(Effect.result);
    if (recordOutcome._tag === "Failure" && isWriteAuthorizationError(recordOutcome.failure)) {
      return artifact;
    }
    pushArtifact(next);
    return next;
  });

  const wrapTextArtifact = Effect.fnUntraced(function* (title: string, text: string) {
    if (yield* isEnforcerWriteDisallowedAsync(service, taskAuthInput)) {
      return null;
    }
    const publishResult = yield* service
      .callTool(
        "Artifact",
        {
          action: "publish",
          type_url: "open-artifacts://type/docs",
          title,
          open: "never",
        },
        caller,
      )
      .pipe(Effect.orElseSucceed(() => null));
    if (yield* isEnforcerWriteDisallowedAsync(service, taskAuthInput)) {
      return null;
    }
    const identity = extractArtifactIdentity(publishResult);
    if (identity === null) return null;
    if (text.trim() !== "") {
      const importOutcome = yield* service
        .callTool(
          "Artifact",
          {
            action: "call",
            url: identity.artifactUrl,
            name: "import",
            args: { format: "markdown", content: text },
          },
          caller,
        )
        .pipe(Effect.result);
      if (importOutcome._tag === "Failure" && isWriteAuthorizationError(importOutcome.failure)) {
        return null;
      }
      if (yield* isEnforcerWriteDisallowedAsync(service, taskAuthInput)) {
        return null;
      }
    }
    const rootPath = buildArtifactFolderPath(effectiveRoot, {
      title,
      artifactId: identity.artifactId,
      now,
      platform: statusResult?.platform,
    });
    const record: ArtifactRecord = {
      artifactId: identity.artifactId,
      artifactUrl: identity.artifactUrl,
      artifactType: "docs",
      title,
      rootPath,
      workspaceRoot: input.workspace,
      projectId: input.projectId ?? null,
      threadId: input.threadId,
      runId: input.runId,
      messageId: null,
      teamChannelId: null,
      teamMessageId: null,
      leaderTaskId: input.taskId,
      discussionGroupId: null,
      sourceMode: "auto_wrapped",
      validationStatus: "not_applicable",
      validationSummary: null,
      viewUrl: null,
      thumbnailUrl: null,
      createdAt: nowMs,
      updatedAt: nowMs,
    };
    if (yield* isEnforcerWriteDisallowedAsync(service, taskAuthInput)) {
      return null;
    }
    const recordOutcome = yield* service.recordArtifact(record).pipe(Effect.result);
    if (recordOutcome._tag === "Failure") {
      if (isWriteAuthorizationError(recordOutcome.failure)) {
        return null;
      }
      return yield* new ArtifactsServiceError({
        status: 500,
        message: "任务交付物登记失败。",
        code: "ARTIFACTS_AUTOWRAP_RECORD_FAILED",
      });
    }
    pushArtifact(record);
    return record;
  });

  if (input.deliverables.length === 0) {
    if (runArtifacts.length > 0) {
      for (const artifact of runArtifacts) {
        const stamped = yield* stampLeaderTask(artifact);
        outDeliverables.push({
          path: stamped.rootPath !== "" ? stamped.rootPath : stamped.artifactUrl,
          title: stamped.title,
          artifactUrl: stamped.artifactUrl,
          artifactType: stamped.artifactType,
        });
      }
      return { deliverables: outDeliverables, artifacts: outArtifacts, autoWrappedCount } satisfies EnsureTaskDeliverablesResult;
    }
    const summary = typeof input.summary === "string" ? input.summary : "";
    if (summary.trim() !== "") {
      const record = yield* wrapTextArtifact(input.taskTitle, summary);
      if (record !== null) {
        autoWrappedCount = 1;
        outDeliverables.push({
          path: record.rootPath !== "" ? record.rootPath : record.artifactUrl,
          title: record.title,
          artifactUrl: record.artifactUrl,
          artifactType: record.artifactType,
        });
      }
    }
    return { deliverables: outDeliverables, artifacts: outArtifacts, autoWrappedCount } satisfies EnsureTaskDeliverablesResult;
  }

  for (const deliverable of input.deliverables) {
    if (isValidArtifactUrl(deliverable.artifactUrl)) {
      const artifactId = extractArtifactIdFromUrl(deliverable.artifactUrl ?? "");
      const existing = artifactId !== null ? yield* service.getArtifact(artifactId) : undefined;
      if (existing !== undefined) {
        const stamped = yield* stampLeaderTask(existing);
        outDeliverables.push({
          ...deliverable,
          artifactUrl: stamped.artifactUrl,
          artifactType: deliverable.artifactType ?? stamped.artifactType,
        });
        continue;
      }
    }

    const containedPath = resolveContainedWorkspaceFile(input.workspace, deliverable.path);
    const matched =
      (containedPath !== null
        ? threadArtifacts.find((artifact) => artifactMatchesDeliverablePath(artifact, containedPath))
        : undefined) ??
      threadArtifacts.find((artifact) => artifactMatchesTitle(artifact, deliverable.title));
    if (matched !== undefined) {
      const stamped = yield* stampLeaderTask(matched);
      outDeliverables.push({
        ...deliverable,
        artifactUrl: stamped.artifactUrl,
        artifactType: stamped.artifactType,
      });
      continue;
    }

    const existingContainedPath = resolveContainedWorkspaceFile(input.workspace, deliverable.path, {
      mustExist: true,
    });
    const typeSourcePath = existingContainedPath ?? containedPath ?? deliverable.path;
    const fileType = deliverable.artifactType ?? deliverableTypeForPath(typeSourcePath, false) ?? "docs";
    const fileTitle =
      deliverable.title.trim() !== ""
        ? deliverable.title
        : deriveAdoptionTitle(typeSourcePath, "", fileType);

    if (existingContainedPath !== null) {
      if (yield* isEnforcerWriteDisallowedAsync(service, taskAuthInput)) {
        return { deliverables: outDeliverables, artifacts: outArtifacts, autoWrappedCount } satisfies EnsureTaskDeliverablesResult;
      }
      const adoption = yield* adoptOrImportDeliverable(
        service,
        caller,
        existingContainedPath,
        fileType,
        fileTitle,
      );
      if (yield* isEnforcerWriteDisallowedAsync(service, taskAuthInput)) {
        return { deliverables: outDeliverables, artifacts: outArtifacts, autoWrappedCount } satisfies EnsureTaskDeliverablesResult;
      }
      if (adoption !== null) {
        autoWrappedCount += 1;
        const rootPath = buildArtifactFolderPath(effectiveRoot, {
          title: fileTitle,
          artifactId: adoption.artifactId,
          now,
          platform: statusResult?.platform,
        });
        const record: ArtifactRecord = {
          artifactId: adoption.artifactId,
          artifactUrl: adoption.artifactUrl,
          artifactType: fileType,
          title: fileTitle,
          rootPath,
          workspaceRoot: input.workspace,
          projectId: input.projectId ?? null,
          threadId: input.threadId,
          runId: input.runId,
          messageId: null,
          teamChannelId: null,
          teamMessageId: null,
          leaderTaskId: input.taskId,
          discussionGroupId: null,
          sourceMode: "auto_adopted",
          validationStatus: ARTIFACT_TYPE_META[fileType].supportsCheck ? "pending" : "not_applicable",
          validationSummary: null,
          viewUrl: null,
          thumbnailUrl: null,
          createdAt: nowMs,
          updatedAt: nowMs,
        };
        const initialRecordOutcome = yield* service.recordArtifact(record).pipe(Effect.result);
        if (initialRecordOutcome._tag === "Failure" && isWriteAuthorizationError(initialRecordOutcome.failure)) {
          return { deliverables: outDeliverables, artifacts: outArtifacts, autoWrappedCount } satisfies EnsureTaskDeliverablesResult;
        }
        const stamped = yield* runSupportsCheckValidation(service, caller, record, nowMs);
        if (stamped === null || (yield* isEnforcerWriteDisallowedAsync(service, taskAuthInput))) {
          return { deliverables: outDeliverables, artifacts: outArtifacts, autoWrappedCount } satisfies EnsureTaskDeliverablesResult;
        }
        const finalRecord = { ...stamped, leaderTaskId: input.taskId, updatedAt: nowMs };
        const finalRecordOutcome = yield* service.recordArtifact(finalRecord).pipe(Effect.result);
        if (finalRecordOutcome._tag === "Failure" && isWriteAuthorizationError(finalRecordOutcome.failure)) {
          return { deliverables: outDeliverables, artifacts: outArtifacts, autoWrappedCount } satisfies EnsureTaskDeliverablesResult;
        }
        pushArtifact(finalRecord);
        outDeliverables.push({
          ...deliverable,
          artifactUrl: adoption.artifactUrl,
          artifactType: fileType,
        });
        continue;
      }
    }

    const fallbackText = typeof input.summary === "string" ? input.summary : "";
    const record = yield* wrapTextArtifact(fileTitle, fallbackText);
    if (record !== null) {
      autoWrappedCount += 1;
      const validated = yield* runSupportsCheckValidation(service, caller, record, nowMs);
      if (validated === null || (yield* isEnforcerWriteDisallowedAsync(service, taskAuthInput))) {
        return { deliverables: outDeliverables, artifacts: outArtifacts, autoWrappedCount } satisfies EnsureTaskDeliverablesResult;
      }
      const finalRecord = { ...validated, leaderTaskId: input.taskId, updatedAt: nowMs };
      yield* service.recordArtifact(finalRecord).pipe(Effect.ignore);
      outArtifactIds.delete(record.artifactId);
      pushArtifact(finalRecord);
      outDeliverables.push({
        ...deliverable,
        artifactUrl: record.artifactUrl,
        artifactType: record.artifactType,
      });
      continue;
    }
    outDeliverables.push(deliverable);
  }

  return { deliverables: outDeliverables, artifacts: outArtifacts, autoWrappedCount } satisfies EnsureTaskDeliverablesResult;
});

const synthesizeEscapeCell = (value: string): string =>
  value.replace(/\|/gu, "\\|").replace(/\r?\n/gu, " ").trim();

function firstMeaningfulLine(text: string, maxLength: number): string {
  const line = text
    .split("\n")
    .map((entry) => entry.replace(/^#+\s*/u, "").trim())
    .find((entry) => entry.length > 0);
  if (line === undefined) return "";
  return line.length > maxLength ? `${line.slice(0, maxLength)}…` : line;
}

export const synthesizeComparisonArtifact = (
  service: ArtifactsService,
  input: SynthesizeArtifactsRequest & { readonly runId?: string; readonly now?: Date },
): Effect.Effect<
  { readonly artifact: ArtifactRecord; readonly viewUrl: string | null },
  ArtifactsServiceError
> =>
  Effect.gen(function* () {
    if (!Array.isArray(input.items) || input.items.length === 0) {
      return yield* new ArtifactsServiceError({
        status: 400,
        message: "缺少待综合的方案条目。",
        code: "ARTIFACTS_SYNTHESIZE_EMPTY",
      });
    }
    const caller: ArtifactToolCaller = {
      threadId: input.threadId,
      workspace: input.workspace,
      ...(input.runId !== undefined ? { runId: input.runId } : {}),
      ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
    };
    const now = input.now ?? new Date();
    const nowMs = now.getTime();
    const title =
      typeof input.title === "string" && input.title.trim() !== "" ? input.title.trim() : "多模型方案对比";

    const rows = input.items.map((item, index) => {
      const label =
        item.label.trim() !== "" ? item.label.trim() : item.model?.trim() || `方案 ${index + 1}`;
      const modelCell = synthesizeEscapeCell(item.model?.trim() || label);
      const status = item.text.trim() !== "" ? "已完成" : "无输出";
      const chars = String(item.text.trim().length);
      const digest = synthesizeEscapeCell(firstMeaningfulLine(item.text, 80)) || "（空）";
      return `| ${modelCell} | ${status} | ${chars} | ${digest} |`;
    });

    const overviewLines = [
      `# ${title}`,
      "",
      ...(typeof input.prompt === "string" && input.prompt.trim() !== ""
        ? ["## 任务背景", "", input.prompt.trim(), ""]
        : []),
      "## 对比总览",
      "",
      "| 模型 / 角色 | 状态 | 字数 | 核心摘要 |",
      "| --- | --- | --- | --- |",
      ...rows,
      "",
      "## 要点",
      "",
      ...input.items.map((item, index) => {
        const label =
          item.label.trim() !== "" ? item.label.trim() : item.model?.trim() || `方案 ${index + 1}`;
        const highlight = firstMeaningfulLine(item.text, 120) || "（该方案无输出内容）";
        return `- **${label}**：${highlight}`;
      }),
    ];

    const tabs = input.items.map((item, index) => {
      const label =
        item.label.trim() !== "" ? item.label.trim() : item.model?.trim() || `方案 ${index + 1}`;
      return {
        title: label,
        content: item.text.trim() !== "" ? item.text : "（该方案无输出内容）",
      };
    });

    const fullMarkdown = [
      overviewLines.join("\n"),
      "",
      ...tabs.map((tab) => ["", `## ${tab.title}`, "", tab.content].join("\n")),
    ].join("\n");

    const publishResult = yield* service
      .callTool(
        "Artifact",
        {
          action: "publish",
          type_url: "open-artifacts://type/docs",
          title,
          open: "never",
        },
        caller,
      )
      .pipe(
        Effect.mapError(
          () =>
            new ArtifactsServiceError({
              status: 503,
              message: "综合对比作品创建失败。",
              code: "ARTIFACTS_SYNTHESIZE_PUBLISH_FAILED",
            }),
        ),
      );
    const identity = extractArtifactIdentity(publishResult);
    if (identity === null) {
      return yield* new ArtifactsServiceError({
        status: 502,
        message: "综合对比作品创建失败：未返回作品标识。",
        code: "ARTIFACTS_SYNTHESIZE_PUBLISH_FAILED",
      });
    }

    yield* service
      .callTool(
        "Artifact",
        {
          action: "call",
          url: identity.artifactUrl,
          name: "import",
          args: { format: "markdown", content: fullMarkdown, tabs },
        },
        caller,
      )
      .pipe(Effect.ignore);

    const statusResult = yield* service
      .getSettingsStatus({
        projectId: input.projectId ?? null,
        workspaceRoot: input.workspace,
      })
      .pipe(Effect.orElseSucceed(() => null));
    const effectiveRoot = statusResult?.effectiveRoot ?? input.workspace;
    const rootPath = buildArtifactFolderPath(effectiveRoot, {
      title,
      artifactId: identity.artifactId,
      now,
      platform: statusResult?.platform,
    });

    const record: ArtifactRecord = {
      artifactId: identity.artifactId,
      artifactUrl: identity.artifactUrl,
      artifactType: "docs",
      title,
      rootPath,
      workspaceRoot: input.workspace,
      projectId: input.projectId ?? null,
      threadId: input.threadId,
      runId: input.runId ?? null,
      messageId: null,
      teamChannelId: null,
      teamMessageId: null,
      leaderTaskId: null,
      discussionGroupId: input.discussionGroupId ?? null,
      sourceMode: "auto_wrapped",
      validationStatus: "not_applicable",
      validationSummary: null,
      viewUrl: null,
      thumbnailUrl: null,
      createdAt: nowMs,
      updatedAt: nowMs,
    };
    yield* service.recordArtifact(record);
    const viewUrl = yield* service.getViewUrl(identity.artifactId).pipe(Effect.orElseSucceed(() => null));
    return { artifact: record, viewUrl };
  });

export const triggerBoundedArtifactRepair = Effect.fnUntraced(function* (
  service: ArtifactsService,
  input: {
    readonly artifactId: string;
    readonly requestRepair?: ((validation: {
      readonly artifactId: string;
      readonly artifactUrl: string;
      readonly checkErrors: string;
    }) => void | Promise<void>);
    readonly now?: Date;
  },
) {
  const artifactId = input.artifactId;
  if (
    repairInFlight.has(artifactId) ||
    (repairAttemptsByArtifact.get(artifactId) ?? 0) >= MAX_ARTIFACT_REPAIR_TURNS
  ) {
    const existing = yield* service
      .getArtifact(artifactId)
      .pipe(Effect.orElseSucceed(() => undefined));
    if (existing === undefined) {
      return { ok: false, artifact: null, repairTriggered: false, reason: "artifact_not_found" } as const;
    }
    return { ok: false, artifact: existing, repairTriggered: false, reason: "repair_limit_reached" } as const;
  }

  repairInFlight.add(artifactId);
  return yield* Effect.gen(function* () {
    const artifact = yield* service.getArtifact(artifactId).pipe(
      Effect.mapError(
        () =>
          new ArtifactsServiceError({
            status: 500,
            message: "读取产物记录失败。",
            code: "ARTIFACTS_REPAIR_LOOKUP_FAILED",
          }),
      ),
    );
    if (artifact === undefined) {
      return { ok: false, artifact: null, repairTriggered: false, reason: "artifact_not_found" } as const;
    }

    const attempt = effectiveRepairAttempt(artifact);
    if (attempt >= MAX_ARTIFACT_REPAIR_TURNS) {
      return { ok: false, artifact, repairTriggered: false, reason: "repair_limit_reached" } as const;
    }
    if (ARTIFACT_TYPE_META[artifact.artifactType].supportsCheck !== true) {
      return { ok: false, artifact, repairTriggered: false, reason: "check_not_supported" } as const;
    }

    const triggeredAttempt = attempt + 1;
    noteRepairAttempt(artifact.artifactId, triggeredAttempt);
    const nowMs = (input.now ?? new Date()).getTime();

    const priorReport = parseArtifactValidationReport(artifact.validationSummary);
    const seedSummary = priorReport?.summary ?? "";
    const pendingReport = buildValidationReport({
      status: "pending",
      summary: seedSummary !== "" ? seedSummary : "repair_in_progress",
      checkedAt: nowMs,
      repairAttempt: triggeredAttempt,
    });
    let current: ArtifactRecord = {
      ...artifact,
      validationStatus: "pending",
      validationSummary: JSON.stringify(pendingReport),
      updatedAt: nowMs,
    };
    yield* service.recordArtifact(current).pipe(Effect.ignore);

    if (input.requestRepair !== undefined) {
      const requestRepair = input.requestRepair;
      yield* Effect.promise(() =>
        Promise.resolve(
          requestRepair({
            artifactId: artifact.artifactId,
            artifactUrl: artifact.artifactUrl,
            checkErrors: seedSummary,
          }),
        ).catch(() => undefined),
      );
      return { ok: true, artifact: current, repairTriggered: true, reason: "repair_triggered" } as const;
    }

    const caller: ArtifactToolCaller = {
      threadId: artifact.threadId,
      workspace: artifact.workspaceRoot,
      ...(artifact.runId !== null && artifact.runId !== undefined ? { runId: artifact.runId } : {}),
    };
    const checkResult = yield* service
      .callTool("Artifact", { action: "call", url: artifact.artifactUrl, name: "check" }, caller)
      .pipe(Effect.orElseSucceed(() => null));
    if (checkResult === null) {
      const report = buildValidationReport({
        status: "warning",
        summary: "check_call_failed",
        checkedAt: nowMs,
        repairAttempt: triggeredAttempt,
      });
      current = {
        ...current,
        validationStatus: "warning",
        validationSummary: JSON.stringify(report),
        updatedAt: nowMs,
      };
      yield* service.recordArtifact(current).pipe(Effect.ignore);
      return { ok: true, artifact: current, repairTriggered: true, reason: "repair_triggered" } as const;
    }
    const summary = summarizeToolResult(checkResult);
    const failed = toolResultSignalsFailure(checkResult);
    const warning =
      failed === false && /(^|[^a-z])(warn|warning|警告)([^a-z]|$)/u.test(summary.toLowerCase());
    const status: ArtifactValidationStatus = failed ? "failed" : warning ? "warning" : "passed";
    const report = buildValidationReport({
      status,
      summary,
      checkedAt: nowMs,
      repairAttempt: triggeredAttempt,
    });
    current = {
      ...current,
      validationStatus: status,
      validationSummary: JSON.stringify(report),
      updatedAt: nowMs,
    };
    yield* service.recordArtifact(current).pipe(Effect.ignore);
    return { ok: true, artifact: current, repairTriggered: true, reason: "repair_triggered" } as const;
  }).pipe(
    Effect.ensuring(
      Effect.sync(() => {
        repairInFlight.delete(artifactId);
      }),
    ),
  );
});
