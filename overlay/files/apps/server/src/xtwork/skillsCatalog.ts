// @effect-diagnostics nodeBuiltinImport:off extendsNativeError:off
import { createHash, randomBytes } from "node:crypto";
import { constants, realpathSync } from "node:fs";
import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  readdir,
  readFile,
  readlink,
  realpath,
  rename,
  rm,
  rmdir,
  stat,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import * as DateTime from "effect/DateTime";
import {
  EXTERNAL_SKILL_FOLDER_SPECS,
  HIGH_ENABLED_SKILLS_WARNING_THRESHOLD,
  SKILL_SOURCE_IDS,
  SKILL_SOURCE_PRECEDENCE,
  deriveStableSkillSlug,
  isValidSkillSlug,
  normalizeSkillSlug,
  normalizeXtworkSkillsConfig,
  parseSkillFrontmatter,
  type ParsedSkillFrontmatter,
  type SkillCatalogDiagnostics,
  type SkillCatalogShadowedEntry,
  type SkillCatalogSkippedEntry,
  type SkillDetail,
  type SkillExtractionSuggestion,
  type SkillFolderStatus,
  type SkillSourceId,
  type SkillSummary,
  type SkillsCatalogSnapshot,
  type XtworkSkillsConfig,
} from "@t3tools/shared/xtworkSkills";

export const SKILL_GROUP_DEPTH = 3;
export const MAX_STORED_SUGGESTIONS = 200;
export const SKILLS_CONFIG_FILENAME = "config.json";
export const SKILLS_SUGGESTIONS_FILENAME = "suggestions.json";
export const ACTIVE_SKILLS_REVISION_FILENAME = "active-skills-revision.json";

export type SkillsCatalogErrorCode =
  | "INVALID_SLUG"
  | "INVALID_FRONTMATTER"
  | "SKILL_ALREADY_EXISTS"
  | "PATH_TRAVERSAL"
  | "FORBIDDEN_DELETE"
  | "VERIFY_FAILED"
  | "IO_ERROR";

export class SkillsCatalogError extends Error {
  readonly code: SkillsCatalogErrorCode;

  constructor(code: SkillsCatalogErrorCode, message: string) {
    super(message);
    this.name = "SkillsCatalogError";
    this.code = code;
  }
}

export interface SkillCatalogEntry {
  readonly summary: SkillSummary;
  readonly filePath: string;
  readonly dirPath: string;
}

export interface SkillCatalogScanResult {
  readonly snapshot: SkillsCatalogSnapshot;
  readonly entriesById: ReadonlyMap<string, SkillCatalogEntry>;
}

export interface ScanSkillsCatalogOptions {
  readonly personalDir: string;
  readonly bundledSkillsDir?: string | undefined;
  readonly homeDir: string;
  readonly config: XtworkSkillsConfig;
}

export interface ThreadExtractionCursor {
  readonly threadId: string;
  readonly lastAnalyzedToolCallCount: number;
  readonly lastRunId?: string;
  readonly updatedAt: string;
}

export interface SkillsSuggestionsStoreData {
  readonly version: 1;
  readonly cursors: Readonly<Record<string, ThreadExtractionCursor>>;
  readonly suggestions: readonly SkillExtractionSuggestion[];
}

export interface ReconcileActiveSkillFailure {
  readonly skillId: string;
  readonly name: string;
  readonly dirPath: string;
  readonly source: SkillSourceId;
  readonly code: string;
  readonly reason: string;
}

export interface ReconcileActiveSkillsOptions {
  readonly platform?: NodeJS.Platform;
  readonly symlinkFn?: (target: string, path: string, type?: string) => Promise<void>;
}

export interface ReconcileActiveSkillsResult {
  readonly activeCount: number;
  readonly added: readonly string[];
  readonly removed: readonly string[];
  readonly kept: readonly string[];
  readonly failed: readonly ReconcileActiveSkillFailure[];
  readonly revision: string;
}

export interface WritePersonalSkillInput {
  readonly personalDir: string;
  readonly slug: string;
  readonly content: string;
  readonly failIfExists?: boolean;
  readonly targetDirPath?: string;
  readonly companionSourceDir?: string;
  readonly verifyReadBack?: (filePath: string) => Promise<string>;
}

export interface WritePersonalSkillResult {
  readonly id: string;
  readonly slug: string;
  readonly dirPath: string;
  readonly filePath: string;
  readonly parsed: Extract<ParsedSkillFrontmatter, { readonly ok: true }>;
}

interface DiscoveredSkillCandidate {
  readonly rootDir: string;
  readonly dirPath: string;
  readonly filePath: string;
  readonly realFilePath: string;
  readonly updatedAt: string;
  readonly parsed: Extract<ParsedSkillFrontmatter, { readonly ok: true }>;
}

interface RootScanSkipped {
  readonly path: string;
  readonly code: SkillCatalogSkippedEntry["code"];
  readonly reason: string;
}

interface RootScanOutcome {
  readonly exists: boolean;
  readonly candidates: readonly DiscoveredSkillCandidate[];
  readonly skipped: readonly RootScanSkipped[];
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function normalizePathForCompare(target: string): string {
  const resolved = resolve(target);
  return process.platform === "win32" ? resolved.replace(/[\\/]+$/, "").toLowerCase() : resolved.replace(/\/+$/, "");
}

export function isPathStrictlyInsideDir(parentDir: string, candidatePath: string): boolean {
  const resolvedParent = resolve(parentDir);
  const resolvedCandidate = resolve(candidatePath);
  const rel = relative(resolvedParent, resolvedCandidate);
  if (rel.length === 0) return false;
  if (rel === ".." || rel.startsWith("../") || rel.startsWith("..\\")) return false;
  if (isAbsolute(rel)) return false;
  return true;
}

async function isExistingDirectory(dirPath: string): Promise<boolean> {
  try {
    const info = await stat(dirPath);
    return info.isDirectory();
  } catch {
    return false;
  }
}

export async function findSkillManifestFilename(dirPath: string): Promise<string | null> {
  let entries;
  try {
    entries = await readdir(dirPath, { withFileTypes: true });
  } catch {
    return null;
  }
  let fallback: string | null = null;
  for (const entry of entries) {
    if (entry.name === "SKILL.md") {
      return entry.name;
    }
    if (fallback === null && entry.name.toLowerCase() === "skill.md") {
      fallback = entry.name;
    }
  }
  return fallback;
}

type TryReadSkillResult =
  | { readonly kind: "found"; readonly candidate: DiscoveredSkillCandidate }
  | { readonly kind: "none" }
  | { readonly kind: "skipped"; readonly skipped: RootScanSkipped };

async function tryReadSkillCandidate(
  rootDir: string,
  dirPath: string,
): Promise<TryReadSkillResult> {
  const manifestName = await findSkillManifestFilename(dirPath);
  if (manifestName === null) {
    return { kind: "none" };
  }
  const filePath = join(dirPath, manifestName);
  let fileInfo;
  try {
    fileInfo = await stat(filePath);
    if (!fileInfo.isFile()) return { kind: "none" };
  } catch {
    const linkInfo = await lstat(filePath).catch(() => null);
    if (linkInfo?.isSymbolicLink()) {
      return {
        kind: "skipped",
        skipped: {
          path: resolve(filePath),
          code: "symlink_broken",
          reason: "SKILL.md 符号链接目标不存在或无法访问。",
        },
      };
    }
    return {
      kind: "skipped",
      skipped: {
        path: resolve(filePath),
        code: "read_error",
        reason: "无法访问 SKILL.md 文件。",
      },
    };
  }
  let rawBytes: Buffer;
  try {
    rawBytes = await readFile(filePath);
  } catch {
    return {
      kind: "skipped",
      skipped: {
        path: resolve(filePath),
        code: "read_error",
        reason: "读取 SKILL.md 文件失败。",
      },
    };
  }
  let raw: string;
  try {
    raw = new TextDecoder("utf-8", { fatal: true }).decode(rawBytes);
  } catch {
    return {
      kind: "skipped",
      skipped: {
        path: resolve(filePath),
        code: "encoding_error",
        reason: "SKILL.md 不是有效的 UTF-8 编码，请通过「导入技能」自动转码后导入。",
      },
    };
  }
  const parsed = parseSkillFrontmatter(raw);
  if (!parsed.ok) {
    return {
      kind: "skipped",
      skipped: {
        path: resolve(filePath),
        code: "invalid_frontmatter",
        reason: `SKILL.md 格式不符合规范（${parsed.error}），可通过「导入技能」自动修复。`,
      },
    };
  }
  const realFilePath = await realpath(filePath).catch(() => resolve(filePath));
  return {
    kind: "found",
    candidate: {
      rootDir,
      dirPath: resolve(dirPath),
      filePath: resolve(filePath),
      realFilePath,
      updatedAt: fileInfo.mtime.toISOString(),
      parsed,
    },
  };
}

export async function scanSkillDirectory(
  rootDir: string,
  maxDepth = SKILL_GROUP_DEPTH,
): Promise<RootScanOutcome> {
  const resolvedRoot = resolve(rootDir);
  if (!(await isExistingDirectory(resolvedRoot))) {
    return { exists: false, candidates: [], skipped: [] };
  }

  const candidates: DiscoveredSkillCandidate[] = [];
  const skipped: RootScanSkipped[] = [];
  const rootReal = await realpath(resolvedRoot).catch(() => resolvedRoot);

  const walk = async (
    currentDir: string,
    depth: number,
    ancestors: ReadonlySet<string>,
  ): Promise<void> => {
    if (depth >= maxDepth) return;
    let entries;
    try {
      entries = await readdir(currentDir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
      const childPath = join(currentDir, entry.name);
      let childStat;
      try {
        childStat = await stat(childPath);
      } catch {
        const linkStat = await lstat(childPath).catch(() => null);
        if (linkStat?.isSymbolicLink()) {
          skipped.push({
            path: resolve(childPath),
            code: "symlink_broken",
            reason: "技能目录符号链接失效或目标不存在。",
          });
        }
        continue;
      }
      if (!childStat.isDirectory()) continue;

      const childReal = await realpath(childPath).catch(() => resolve(childPath));
      if (ancestors.has(childReal)) continue;

      const result = await tryReadSkillCandidate(resolvedRoot, childPath);
      if (result.kind === "found") {
        candidates.push(result.candidate);
        continue;
      }
      if (result.kind === "skipped") {
        skipped.push(result.skipped);
        continue;
      }

      if (depth + 1 < maxDepth) {
        const nextAncestors = new Set(ancestors);
        nextAncestors.add(childReal);
        await walk(childPath, depth + 1, nextAncestors);
      }
    }
  };

  await walk(resolvedRoot, 0, new Set([rootReal]));
  return { exists: true, candidates, skipped };
}

function collectInstallPathsFromPluginsJson(raw: unknown): string[] {
  const found: string[] = [];
  const seen = new Set<string>();
  const addPath = (value: unknown) => {
    if (typeof value !== "string") return;
    const trimmed = value.trim();
    if (trimmed.length === 0) return;
    const resolved = resolve(trimmed);
    if (seen.has(resolved)) return;
    seen.add(resolved);
    found.push(resolved);
  };

  const visitEntry = (entry: unknown) => {
    if (Array.isArray(entry)) {
      for (const item of entry) {
        visitEntry(item);
      }
      return;
    }
    if (!isPlainRecord(entry)) return;
    if (typeof entry.installPath === "string") {
      addPath(entry.installPath);
      return;
    }
    if (typeof entry.path === "string") {
      addPath(entry.path);
    }
  };

  if (Array.isArray(raw)) {
    visitEntry(raw);
    return found;
  }
  if (!isPlainRecord(raw)) return found;

  const pluginsField = raw.plugins;
  if (Array.isArray(pluginsField)) {
    visitEntry(pluginsField);
    return found;
  }
  if (isPlainRecord(pluginsField)) {
    for (const value of Object.values(pluginsField)) {
      visitEntry(value);
    }
    return found;
  }

  for (const value of Object.values(raw)) {
    visitEntry(value);
  }
  return found;
}

export async function scanClaudePluginsRoot(
  pluginsRootDir: string,
  maxDepth = SKILL_GROUP_DEPTH,
): Promise<RootScanOutcome> {
  const resolvedRoot = resolve(pluginsRootDir);
  if (!(await isExistingDirectory(resolvedRoot))) {
    return { exists: false, candidates: [], skipped: [] };
  }

  const manifestPath = join(resolvedRoot, "installed_plugins.json");
  const parsedManifest = await readJsonFileSafe<unknown>(manifestPath);
  if (parsedManifest === null) {
    return { exists: true, candidates: [], skipped: [] };
  }

  const installPaths = collectInstallPathsFromPluginsJson(parsedManifest);
  const candidates: DiscoveredSkillCandidate[] = [];
  const skipped: RootScanSkipped[] = [];
  const seenFiles = new Set<string>();

  for (const installPath of installPaths) {
    const pluginSkillsDir = join(installPath, "skills");
    const outcome = await scanSkillDirectory(pluginSkillsDir, maxDepth);
    for (const candidate of outcome.candidates) {
      if (seenFiles.has(candidate.realFilePath)) continue;
      seenFiles.add(candidate.realFilePath);
      candidates.push(candidate);
    }
    skipped.push(...outcome.skipped);
  }

  return { exists: true, candidates, skipped };
}

export function buildStableSkillId(
  source: SkillSourceId,
  dirPath: string,
  rootDir: string,
): string {
  if (source === "bundled" || source === "personal") {
    const resolvedRoot = resolve(rootDir);
    const resolvedDir = resolve(dirPath);
    let rel = relative(resolvedRoot, resolvedDir).replaceAll("\\", "/");
    if (rel.length === 0 || rel.startsWith("..") || isAbsolute(rel)) {
      try {
        rel = relative(realpathSync(resolvedRoot), realpathSync(resolvedDir)).replaceAll("\\", "/");
      } catch {}
    }
    const identifier =
      rel.length > 0 && !rel.startsWith("..") && !isAbsolute(rel) ? rel : basename(dirPath);
    return `${source}:${identifier}`;
  }
  return `${source}:${sha256Hex(resolve(dirPath)).slice(0, 16)}`;
}

function buildEmptySourceCounts(): Record<SkillSourceId, number> {
  const counts = {} as Record<SkillSourceId, number>;
  for (const source of SKILL_SOURCE_IDS) {
    counts[source] = 0;
  }
  return counts;
}

export async function scanSkillsCatalog(
  options: ScanSkillsCatalogOptions,
): Promise<SkillCatalogScanResult> {
  const config = normalizeXtworkSkillsConfig(options.config);
  const personalDir = resolve(options.personalDir);
  const homeDir = resolve(options.homeDir);
  const bundledSkillsDir =
    options.bundledSkillsDir !== undefined && options.bundledSkillsDir.trim().length > 0
      ? resolve(options.bundledSkillsDir)
      : undefined;

  const candidatesBySource = new Map<SkillSourceId, DiscoveredSkillCandidate[]>();
  for (const source of SKILL_SOURCE_IDS) {
    candidatesBySource.set(source, []);
  }

  const [personalOutcome, bundledOutcome, externalResults] = await Promise.all([
    scanSkillDirectory(personalDir, SKILL_GROUP_DEPTH),
    bundledSkillsDir !== undefined
      ? scanSkillDirectory(bundledSkillsDir, SKILL_GROUP_DEPTH)
      : Promise.resolve(undefined),
    Promise.all(
      EXTERNAL_SKILL_FOLDER_SPECS.map(async (spec) => {
        const enabled = config.folders[spec.key];
        const absRoots = spec.relativePaths.map((rel) => join(homeDir, rel));
        const existenceFlags = await Promise.all(absRoots.map((dir) => isExistingDirectory(dir)));
        const exists = existenceFlags.some(Boolean);
        if (!enabled) {
          return {
            source: spec.source,
            candidates: [] as DiscoveredSkillCandidate[],
            skipped: [] as RootScanSkipped[],
            status: {
              key: spec.key,
              source: spec.source,
              label: spec.label,
              displayPath: spec.displayPath,
              enabled: false,
              exists,
              count: 0,
            } satisfies SkillFolderStatus,
          };
        }
        const rootOutcomes = await Promise.all(
          absRoots.map((root) =>
            spec.source === "claude-plugins"
              ? scanClaudePluginsRoot(root, SKILL_GROUP_DEPTH)
              : scanSkillDirectory(root, SKILL_GROUP_DEPTH),
          ),
        );
        const folderCandidates: DiscoveredSkillCandidate[] = [];
        const folderSkipped: RootScanSkipped[] = [];
        const folderSeenReal = new Set<string>();
        for (const outcome of rootOutcomes) {
          for (const candidate of outcome.candidates) {
            if (folderSeenReal.has(candidate.realFilePath)) continue;
            folderSeenReal.add(candidate.realFilePath);
            folderCandidates.push(candidate);
          }
          folderSkipped.push(...outcome.skipped);
        }
        return {
          source: spec.source,
          candidates: folderCandidates,
          skipped: folderSkipped,
          status: {
            key: spec.key,
            source: spec.source,
            label: spec.label,
            displayPath: spec.displayPath,
            enabled: true,
            exists,
            count: folderCandidates.length,
          } satisfies SkillFolderStatus,
        };
      }),
    ),
  ]);

  const skippedDiagnostics: SkillCatalogSkippedEntry[] = [];
  const shadowedDiagnostics: SkillCatalogShadowedEntry[] = [];

  candidatesBySource.set("personal", [...personalOutcome.candidates]);
  for (const item of personalOutcome.skipped) {
    skippedDiagnostics.push({ ...item, source: "personal" });
  }
  if (bundledOutcome !== undefined) {
    candidatesBySource.set("bundled", [...bundledOutcome.candidates]);
    for (const item of bundledOutcome.skipped) {
      skippedDiagnostics.push({ ...item, source: "bundled" });
    }
  }

  const folderStatuses: SkillFolderStatus[] = [];
  for (const item of externalResults) {
    if (item.candidates.length > 0) {
      candidatesBySource.get(item.source)?.push(...item.candidates);
    }
    for (const skippedItem of item.skipped) {
      skippedDiagnostics.push({ ...skippedItem, source: item.source });
    }
    folderStatuses.push(item.status);
  }

  const disabledSet = new Set(config.disabledSkillIds);
  const seenRealFiles = new Set<string>();
  const winnerByLowerName = new Map<string, { readonly source: SkillSourceId; readonly path: string }>();
  const entriesById = new Map<string, SkillCatalogEntry>();
  const skills: SkillSummary[] = [];
  const countsBySource = buildEmptySourceCounts();

  for (const source of SKILL_SOURCE_PRECEDENCE) {
    const candidates = candidatesBySource.get(source) ?? [];
    for (const candidate of candidates) {
      if (seenRealFiles.has(candidate.realFilePath)) continue;
      const lowerName = candidate.parsed.name.trim().toLowerCase();
      const winner = winnerByLowerName.get(lowerName);
      if (winner !== undefined) {
        shadowedDiagnostics.push({
          name: candidate.parsed.name,
          winnerSource: winner.source,
          winnerPath: winner.path,
          shadowedSource: source,
          shadowedPath: candidate.dirPath,
        });
        continue;
      }

      seenRealFiles.add(candidate.realFilePath);
      winnerByLowerName.set(lowerName, { source, path: candidate.dirPath });

      const id = buildStableSkillId(source, candidate.dirPath, candidate.rootDir);
      const isPersonal = source === "personal";
      const summary: SkillSummary = {
        id,
        name: candidate.parsed.name,
        description: candidate.parsed.description,
        path: candidate.dirPath,
        filePath: candidate.filePath,
        source,
        enabled: !disabledSet.has(id),
        editable: isPersonal,
        deletable: isPersonal,
        updatedAt: candidate.updatedAt,
        ...(candidate.parsed.license !== undefined ? { license: candidate.parsed.license } : {}),
        ...(candidate.parsed.allowedTools !== undefined
          ? { allowedTools: candidate.parsed.allowedTools }
          : {}),
        ...(candidate.parsed.alwaysInject !== undefined
          ? { alwaysInject: candidate.parsed.alwaysInject }
          : {}),
      };

      skills.push(summary);
      entriesById.set(id, {
        summary,
        filePath: candidate.filePath,
        dirPath: candidate.dirPath,
      });
      countsBySource[source] += 1;
    }
  }

  const enabledCount = skills.reduce((acc, item) => acc + (item.enabled ? 1 : 0), 0);
  const warnings: string[] = [];
  if (enabledCount > HIGH_ENABLED_SKILLS_WARNING_THRESHOLD) {
    warnings.push(
      `当前已启用 ${enabledCount} 个技能，超过建议数量（${HIGH_ENABLED_SKILLS_WARNING_THRESHOLD} 个），可能会增加上下文占用并影响模型选择技能的准确度，建议停用暂不需要的技能。`,
    );
  }

  const diagnostics: SkillCatalogDiagnostics = {
    skipped: skippedDiagnostics,
    shadowed: shadowedDiagnostics,
  };

  const snapshot: SkillsCatalogSnapshot = {
    skills,
    countsBySource,
    enabledCount,
    totalCount: skills.length,
    personalDir,
    folders: folderStatuses,
    config,
    warnings,
    diagnostics,
  };

  return { snapshot, entriesById };
}

export async function readSkillDetail(entry: SkillCatalogEntry): Promise<SkillDetail | null> {
  let fullContent: string;
  let updatedAt = entry.summary.updatedAt;
  try {
    const [content, info] = await Promise.all([
      readFile(entry.filePath, "utf8"),
      stat(entry.filePath),
    ]);
    fullContent = content;
    updatedAt = info.mtime.toISOString();
  } catch {
    return null;
  }

  const parsed = parseSkillFrontmatter(fullContent);
  if (!parsed.ok) return null;

  return {
    ...entry.summary,
    name: parsed.name,
    description: parsed.description,
    updatedAt,
    ...(parsed.license !== undefined ? { license: parsed.license } : {}),
    ...(parsed.allowedTools !== undefined ? { allowedTools: parsed.allowedTools } : {}),
    ...(parsed.alwaysInject !== undefined ? { alwaysInject: parsed.alwaysInject } : {}),
    content: parsed.body,
    fullContent,
  };
}

function buildDesiredActiveEntries(
  enabledEntries: readonly SkillCatalogEntry[],
): Map<string, SkillCatalogEntry> {
  const desired = new Map<string, SkillCatalogEntry>();
  for (const entry of enabledEntries) {
    const baseSlug =
      normalizeSkillSlug(entry.summary.name) ||
      normalizeSkillSlug(basename(entry.dirPath)) ||
      deriveStableSkillSlug(entry.summary.name, entry.summary.id);
    let candidate = baseSlug;
    let attempt = 0;
    while (desired.has(candidate)) {
      attempt += 1;
      const hashInput = attempt === 1 ? entry.summary.id : `${entry.summary.id}#${attempt}`;
      const suffix =
        attempt <= 2
          ? sha256Hex(hashInput).slice(0, 8)
          : `${sha256Hex(entry.summary.id).slice(0, 6)}-${attempt}`;
      const maxPrefixLen = Math.max(1, 63 - suffix.length - 1);
      const prefix = baseSlug.slice(0, maxPrefixLen).replace(/-+$/, "") || "skill";
      candidate = `${prefix}-${suffix}`;
    }
    desired.set(candidate, entry);
  }
  return desired;
}

async function removeLinkOrFileSafely(targetPath: string): Promise<void> {
  try {
    await unlink(targetPath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code === "ENOENT") return;
    if (process.platform === "win32" && (code === "EPERM" || code === "EISDIR")) {
      try {
        await rmdir(targetPath);
        return;
      } catch (rmdirError) {
        const rmdirCode = (rmdirError as NodeJS.ErrnoException | null)?.code;
        if (rmdirCode === "ENOENT") return;
      }
    }
    await rm(targetPath, { force: true });
  }
}

async function ensureRealActiveSkillsDir(activeSkillsDir: string): Promise<string> {
  const resolvedActiveDir = resolve(activeSkillsDir);
  let existingStat = null;
  try {
    existingStat = await lstat(resolvedActiveDir);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code !== "ENOENT") {
      throw new SkillsCatalogError("PATH_TRAVERSAL", "生效技能目录路径不可访问。");
    }
  }

  if (existingStat !== null && (existingStat.isSymbolicLink() || !existingStat.isDirectory())) {
    await removeLinkOrFileSafely(resolvedActiveDir);
  }

  await mkdir(resolvedActiveDir, { recursive: true });
  const verifiedStat = await lstat(resolvedActiveDir).catch(() => null);
  if (verifiedStat === null || !verifiedStat.isDirectory() || verifiedStat.isSymbolicLink()) {
    throw new SkillsCatalogError("PATH_TRAVERSAL", "生效技能目录必须是真实目录，不能是符号链接。");
  }
  return resolvedActiveDir;
}

async function computeActiveSkillsRevision(
  desiredEntries: ReadonlyMap<string, SkillCatalogEntry>,
): Promise<string> {
  const sortedNames = [...desiredEntries.keys()].sort((a, b) => a.localeCompare(b));
  const parts: string[] = [];
  for (const linkName of sortedNames) {
    const entry = desiredEntries.get(linkName)!;
    const rawContent = await readFile(entry.filePath, "utf8").catch(() => null);
    const contentDigest =
      rawContent !== null ? sha256Hex(rawContent) : sha256Hex(entry.summary.updatedAt);
    parts.push(`${linkName}\0${resolve(entry.dirPath)}\0${contentDigest}`);
  }
  return sha256Hex(parts.join("\n"));
}

async function removeActiveEntrySafely(entryPath: string): Promise<void> {
  let info = null;
  try {
    info = await lstat(entryPath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code === "ENOENT") return;
    throw error;
  }
  if (info.isSymbolicLink() || !info.isDirectory()) {
    await removeLinkOrFileSafely(entryPath);
    return;
  }
  await rm(entryPath, { recursive: true, force: true });
}

export async function reconcileActiveSkillsDir(
  activeSkillsDir: string,
  enabledEntries: readonly SkillCatalogEntry[],
  options?: ReconcileActiveSkillsOptions,
): Promise<ReconcileActiveSkillsResult> {
  const resolvedActiveDir = await ensureRealActiveSkillsDir(activeSkillsDir);
  const platform = options?.platform ?? process.platform;
  const createSymlink =
    options?.symlinkFn ??
    ((target: string, path: string, type?: string) => symlink(target, path, type));

  const desiredEntries = buildDesiredActiveEntries(enabledEntries);
  const existingNames = await readdir(resolvedActiveDir).catch(() => [] as string[]);
  const linkType = platform === "win32" ? "junction" : "dir";

  const added: string[] = [];
  const removed: string[] = [];
  const kept: string[] = [];
  const failed: ReconcileActiveSkillFailure[] = [];
  const satisfied = new Set<string>();
  const projectedEntries = new Map<string, SkillCatalogEntry>();

  for (const existingName of existingNames) {
    const linkPath = join(resolvedActiveDir, existingName);
    const desiredEntry = desiredEntries.get(existingName);
    if (desiredEntry === undefined) {
      await removeActiveEntrySafely(linkPath);
      removed.push(existingName);
      continue;
    }

    const desiredTarget = resolve(desiredEntry.dirPath);
    let existingStat;
    try {
      existingStat = await lstat(linkPath);
    } catch {
      continue;
    }

    if (existingStat.isSymbolicLink()) {
      const currentTarget = await readlink(linkPath).catch(() => null);
      if (
        currentTarget !== null &&
        normalizePathForCompare(resolve(resolvedActiveDir, currentTarget)) ===
          normalizePathForCompare(desiredTarget)
      ) {
        kept.push(existingName);
        satisfied.add(existingName);
        projectedEntries.set(existingName, desiredEntry);
        continue;
      }
    }

    await removeActiveEntrySafely(linkPath);
    removed.push(existingName);
  }

  for (const [linkName, entry] of desiredEntries.entries()) {
    if (satisfied.has(linkName)) continue;
    const linkPath = join(resolvedActiveDir, linkName);
    try {
      await createSymlink(resolve(entry.dirPath), linkPath, linkType);
      added.push(linkName);
      projectedEntries.set(linkName, entry);
    } catch (error) {
      const errCode = (error as NodeJS.ErrnoException | null)?.code ?? "SYMLINK_ERROR";
      await removeActiveEntrySafely(linkPath).catch(() => undefined);
      const reason =
        platform === "win32"
          ? `无法为技能「${entry.summary.name}」创建 Windows 目录联接（${errCode}，可能位于 UNC 网络路径或跨权限目录），已跳过该项以保证其余技能正常加载。`
          : `无法为技能「${entry.summary.name}」创建生效目录链接（${errCode}），已跳过该项。`;
      failed.push({
        skillId: entry.summary.id,
        name: entry.summary.name,
        dirPath: entry.dirPath,
        source: entry.summary.source,
        code: errCode,
        reason,
      });
    }
  }

  const revision = await computeActiveSkillsRevision(projectedEntries);
  const revisionPath = join(dirname(resolvedActiveDir), ACTIVE_SKILLS_REVISION_FILENAME);
  const previousRevision = await readJsonFileSafe<{ readonly revision?: unknown }>(revisionPath);
  if (previousRevision?.revision !== revision) {
    await writeJsonAtomic(revisionPath, {
      revision,
      updatedAt: DateTime.formatIso(DateTime.nowUnsafe()),
    });
  }

  return {
    activeCount: projectedEntries.size,
    added,
    removed,
    kept,
    failed,
    revision,
  };
}

export async function readJsonFileSafe<T>(filePath: string): Promise<T | null> {
  let raw: string;
  try {
    raw = await readFile(filePath, "utf8");
  } catch {
    return null;
  }
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

export async function writeJsonAtomic(filePath: string, data: unknown): Promise<void> {
  const resolvedPath = resolve(filePath);
  await mkdir(dirname(resolvedPath), { recursive: true });
  const tmpPath = `${resolvedPath}.tmp.${process.pid}.${randomBytes(6).toString("hex")}`;
  try {
    await writeFile(tmpPath, `${JSON.stringify(data, null, 2)}\n`, "utf8");
    await rename(tmpPath, resolvedPath);
  } finally {
    await rm(tmpPath, { force: true }).catch(() => undefined);
  }
}

export async function readSkillsConfig(configPath: string): Promise<XtworkSkillsConfig> {
  const raw = await readJsonFileSafe<unknown>(configPath);
  return normalizeXtworkSkillsConfig(raw);
}

export async function writeSkillsConfig(
  configPath: string,
  config: XtworkSkillsConfig,
): Promise<XtworkSkillsConfig> {
  const normalized = normalizeXtworkSkillsConfig(config);
  await writeJsonAtomic(configPath, normalized);
  return normalized;
}

function normalizeCursor(raw: unknown): ThreadExtractionCursor | null {
  if (!isPlainRecord(raw)) return null;
  if (typeof raw.threadId !== "string" || raw.threadId.trim().length === 0) return null;
  if (typeof raw.lastAnalyzedToolCallCount !== "number" || !Number.isFinite(raw.lastAnalyzedToolCallCount)) {
    return null;
  }
  const updatedAt = typeof raw.updatedAt === "string" ? raw.updatedAt : "1970-01-01T00:00:00.000Z";
  const lastRunId = typeof raw.lastRunId === "string" && raw.lastRunId.trim().length > 0 ? raw.lastRunId : undefined;
  return {
    threadId: raw.threadId.trim(),
    lastAnalyzedToolCallCount: Math.max(0, Math.floor(raw.lastAnalyzedToolCallCount)),
    ...(lastRunId !== undefined ? { lastRunId } : {}),
    updatedAt,
  };
}

function normalizeSuggestion(raw: unknown): SkillExtractionSuggestion | null {
  if (!isPlainRecord(raw)) return null;
  if (typeof raw.id !== "string" || raw.id.trim().length === 0) return null;
  if (typeof raw.threadId !== "string" || raw.threadId.trim().length === 0) return null;
  if (typeof raw.runId !== "string" || raw.runId.trim().length === 0) return null;
  if (
    raw.status !== "pending" &&
    raw.status !== "created" &&
    raw.status !== "updated" &&
    raw.status !== "dismissed"
  ) {
    return null;
  }
  if (raw.action !== "create" && raw.action !== "update") return null;
  if (typeof raw.skillName !== "string" || raw.skillName.trim().length === 0) return null;
  if (typeof raw.skillDescription !== "string") return null;
  if (typeof raw.reasoning !== "string") return null;
  if (typeof raw.content !== "string") return null;
  const createdAt = typeof raw.createdAt === "string" ? raw.createdAt : "1970-01-01T00:00:00.000Z";
  const updatedAt = typeof raw.updatedAt === "string" ? raw.updatedAt : createdAt;
  const targetSkillId =
    typeof raw.targetSkillId === "string" && raw.targetSkillId.trim().length > 0
      ? raw.targetSkillId.trim()
      : undefined;
  const targetSkillPath =
    typeof raw.targetSkillPath === "string" && raw.targetSkillPath.trim().length > 0
      ? raw.targetSkillPath.trim()
      : undefined;
  const savedPath =
    typeof raw.savedPath === "string" && raw.savedPath.trim().length > 0
      ? raw.savedPath.trim()
      : undefined;

  return {
    id: raw.id.trim(),
    threadId: raw.threadId.trim(),
    runId: raw.runId.trim(),
    status: raw.status,
    action: raw.action,
    skillName: raw.skillName.trim(),
    skillDescription: raw.skillDescription,
    reasoning: raw.reasoning,
    content: raw.content,
    ...(targetSkillId !== undefined ? { targetSkillId } : {}),
    ...(targetSkillPath !== undefined ? { targetSkillPath } : {}),
    ...(savedPath !== undefined ? { savedPath } : {}),
    createdAt,
    updatedAt,
  };
}

export function normalizeSuggestionsStoreData(raw: unknown): SkillsSuggestionsStoreData {
  if (!isPlainRecord(raw)) {
    return { version: 1, cursors: {}, suggestions: [] };
  }
  const cursors: Record<string, ThreadExtractionCursor> = {};
  if (isPlainRecord(raw.cursors)) {
    for (const [key, value] of Object.entries(raw.cursors)) {
      const normalized = normalizeCursor(value);
      if (normalized !== null) {
        cursors[key] = normalized;
      }
    }
  }
  const suggestions: SkillExtractionSuggestion[] = [];
  const seenIds = new Set<string>();
  if (Array.isArray(raw.suggestions)) {
    for (const item of raw.suggestions) {
      const normalized = normalizeSuggestion(item);
      if (normalized === null || seenIds.has(normalized.id)) continue;
      seenIds.add(normalized.id);
      suggestions.push(normalized);
    }
  }
  suggestions.sort(
    (a, b) =>
      b.createdAt.localeCompare(a.createdAt) || b.updatedAt.localeCompare(a.updatedAt),
  );
  return {
    version: 1,
    cursors,
    suggestions: suggestions.slice(0, MAX_STORED_SUGGESTIONS),
  };
}

export async function readSuggestionsStore(storePath: string): Promise<SkillsSuggestionsStoreData> {
  const raw = await readJsonFileSafe<unknown>(storePath);
  return normalizeSuggestionsStoreData(raw);
}

export async function writeSuggestionsStore(
  storePath: string,
  data: SkillsSuggestionsStoreData,
): Promise<SkillsSuggestionsStoreData> {
  const normalized = normalizeSuggestionsStoreData(data);
  await writeJsonAtomic(storePath, normalized);
  return normalized;
}

async function writeTextAtomic(filePath: string, content: string): Promise<void> {
  const resolvedPath = resolve(filePath);
  await mkdir(dirname(resolvedPath), { recursive: true });
  const tmpPath = `${resolvedPath}.tmp.${process.pid}.${randomBytes(6).toString("hex")}`;
  try {
    await writeFile(tmpPath, content, "utf8");
    await rename(tmpPath, resolvedPath);
  } finally {
    await rm(tmpPath, { force: true }).catch(() => undefined);
  }
}

async function copyCompanionFileIfMissing(
  srcFile: string,
  dstFile: string,
  mode: number,
): Promise<void> {
  const existingDst = await lstat(dstFile).catch(() => null);
  if (existingDst !== null) return;
  await mkdir(dirname(dstFile), { recursive: true });
  try {
    await copyFile(srcFile, dstFile, constants.COPYFILE_EXCL);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code === "EEXIST") return;
    throw error;
  }
  await chmod(dstFile, mode & 0o777).catch(() => undefined);
}

export async function verifySkillSourceDirOnDisk(dirPath: string): Promise<string | null> {
  const trimmed = dirPath.trim();
  if (trimmed.length === 0) return null;
  const realDir = await realpath(resolve(trimmed)).catch(() => null);
  if (realDir === null) return null;
  const dirInfo = await stat(realDir).catch(() => null);
  if (dirInfo === null || !dirInfo.isDirectory()) return null;
  const manifestName = await findSkillManifestFilename(realDir);
  if (manifestName === null) return null;
  const skillMdInfo = await stat(join(realDir, manifestName)).catch(() => null);
  if (skillMdInfo === null || !skillMdInfo.isFile()) return null;
  return realDir;
}

export async function readSkillFrontmatterNameOnDisk(dirPath: string): Promise<string | null> {
  const manifestName = await findSkillManifestFilename(dirPath);
  if (manifestName === null) return null;
  const raw = await readFile(join(dirPath, manifestName), "utf8").catch(() => null);
  if (raw === null) return null;
  const parsed = parseSkillFrontmatter(raw);
  return parsed.ok ? parsed.name : null;
}

async function copySkillCompanionFiles(sourceDir: string, targetDir: string): Promise<void> {
  const resolvedSource = resolve(sourceDir);
  const resolvedTarget = resolve(targetDir);
  if (normalizePathForCompare(resolvedSource) === normalizePathForCompare(resolvedTarget)) {
    return;
  }
  const realSourceRoot = await realpath(resolvedSource).catch(() => null);
  if (realSourceRoot === null) return;
  const rootStat = await stat(realSourceRoot).catch(() => null);
  if (rootStat === null || !rootStat.isDirectory()) return;

  await mkdir(resolvedTarget, { recursive: true });
  const realTargetRoot = await realpath(resolvedTarget).catch(() => resolvedTarget);
  const normalizedResolvedTarget = normalizePathForCompare(resolvedTarget);
  const normalizedRealTarget = normalizePathForCompare(realTargetRoot);
  if (normalizePathForCompare(realSourceRoot) === normalizedRealTarget) {
    return;
  }

  const isTargetOrInsideTarget = (candidatePath: string): boolean => {
    const normalized = normalizePathForCompare(candidatePath);
    return (
      normalized === normalizedResolvedTarget ||
      normalized === normalizedRealTarget ||
      isPathStrictlyInsideDir(resolvedTarget, candidatePath) ||
      isPathStrictlyInsideDir(realTargetRoot, candidatePath)
    );
  };

  const walkCopy = async (
    currentSrcDir: string,
    relDir: string,
    ancestors: ReadonlySet<string>,
  ): Promise<void> => {
    let entries;
    try {
      entries = await readdir(currentSrcDir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));

    const currentDstDir = relDir.length > 0 ? join(resolvedTarget, relDir) : resolvedTarget;
    for (const entry of entries) {
      if (relDir.length === 0 && entry.name === "SKILL.md") continue;
      if (entry.name === ".git" || entry.name === "node_modules") continue;

      const srcPath = join(currentSrcDir, entry.name);
      if (isTargetOrInsideTarget(srcPath)) continue;
      const dstPath = join(currentDstDir, entry.name);
      const nextRel = relDir.length > 0 ? join(relDir, entry.name) : entry.name;

      let entryLstat;
      try {
        entryLstat = await lstat(srcPath);
      } catch {
        continue;
      }

      if (entryLstat.isSymbolicLink()) {
        const resolvedLink = await realpath(srcPath).catch(() => null);
        if (
          resolvedLink === null ||
          !isPathStrictlyInsideDir(realSourceRoot, resolvedLink) ||
          isTargetOrInsideTarget(resolvedLink)
        ) {
          continue;
        }
        const linkedStat = await stat(resolvedLink).catch(() => null);
        if (linkedStat === null) continue;
        if (linkedStat.isDirectory()) {
          if (ancestors.has(resolvedLink)) continue;
          const dstLstat = await lstat(dstPath).catch(() => null);
          if (dstLstat !== null && (dstLstat.isSymbolicLink() || !dstLstat.isDirectory())) continue;
          if (dstLstat === null) {
            await mkdir(dstPath, { recursive: true });
          }
          const nextAncestors = new Set(ancestors);
          nextAncestors.add(resolvedLink);
          await walkCopy(resolvedLink, nextRel, nextAncestors);
        } else if (linkedStat.isFile()) {
          await copyCompanionFileIfMissing(resolvedLink, dstPath, linkedStat.mode);
        }
        continue;
      }

      if (entryLstat.isDirectory()) {
        const realChildDir = await realpath(srcPath).catch(() => null);
        if (
          realChildDir === null ||
          !isPathStrictlyInsideDir(realSourceRoot, realChildDir) ||
          isTargetOrInsideTarget(realChildDir) ||
          ancestors.has(realChildDir)
        ) {
          continue;
        }
        const dstLstat = await lstat(dstPath).catch(() => null);
        if (dstLstat !== null && (dstLstat.isSymbolicLink() || !dstLstat.isDirectory())) continue;
        if (dstLstat === null) {
          await mkdir(dstPath, { recursive: true });
        }
        const nextAncestors = new Set(ancestors);
        nextAncestors.add(realChildDir);
        await walkCopy(srcPath, nextRel, nextAncestors);
        continue;
      }

      if (entryLstat.isFile()) {
        await copyCompanionFileIfMissing(srcPath, dstPath, entryLstat.mode);
      }
    }
  };

  await walkCopy(realSourceRoot, "", new Set([realSourceRoot]));
}

async function isPersonalSlugAvailable(
  resolvedPersonalDir: string,
  slug: string,
): Promise<boolean> {
  const dirPath = resolve(resolvedPersonalDir, slug);
  if (!isPathStrictlyInsideDir(resolvedPersonalDir, dirPath)) {
    return false;
  }

  try {
    await lstat(dirPath);
    return false;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    return code === "ENOENT";
  }
}

export async function allocateFreshPersonalSlug(
  personalDir: string,
  candidateSlug: string,
): Promise<string> {
  const baseSlug = candidateSlug.trim();
  if (!isValidSkillSlug(baseSlug)) {
    throw new SkillsCatalogError(
      "INVALID_SLUG",
      "技能目录名只能包含小写字母、数字和单个连字符，且不能以连字符开头或结尾。",
    );
  }

  const resolvedPersonalDir = resolve(personalDir);
  if (await isPersonalSlugAvailable(resolvedPersonalDir, baseSlug)) {
    return baseSlug;
  }

  for (let suffixNum = 2; suffixNum < 10_000; suffixNum += 1) {
    const suffix = String(suffixNum);
    const maxPrefixLen = Math.max(1, 63 - suffix.length - 1);
    const prefix = baseSlug.slice(0, maxPrefixLen).replace(/-+$/, "") || "skill";
    const nextSlug = `${prefix}-${suffix}`;
    if (!isValidSkillSlug(nextSlug)) continue;
    if (await isPersonalSlugAvailable(resolvedPersonalDir, nextSlug)) {
      return nextSlug;
    }
  }

  throw new SkillsCatalogError("IO_ERROR", "无法为个人技能分配不冲突的目录名。");
}

function assertDirWithinPersonalBoundary(realPersonalDir: string, realCandidateParent: string): void {
  const normalizedPersonal = normalizePathForCompare(realPersonalDir);
  const normalizedParent = normalizePathForCompare(realCandidateParent);
  if (
    normalizedParent !== normalizedPersonal &&
    !isPathStrictlyInsideDir(realPersonalDir, realCandidateParent)
  ) {
    throw new SkillsCatalogError("PATH_TRAVERSAL", "技能目标路径超出了个人技能目录。");
  }
}

export async function writePersonalSkill(
  input: WritePersonalSkillInput,
): Promise<WritePersonalSkillResult> {
  const parsed = parseSkillFrontmatter(input.content);
  if (!parsed.ok) {
    throw new SkillsCatalogError(
      "INVALID_FRONTMATTER",
      `SKILL.md 格式无效：${parsed.error}`,
    );
  }

  const resolvedPersonalDir = resolve(input.personalDir);
  let targetDir: string;
  let slug: string;

  if (input.targetDirPath !== undefined) {
    targetDir = resolve(input.targetDirPath);
    slug = basename(targetDir);
    if (!isPathStrictlyInsideDir(resolvedPersonalDir, targetDir)) {
      throw new SkillsCatalogError("PATH_TRAVERSAL", "非法的技能保存路径。");
    }
  } else {
    slug = input.slug.trim();
    if (!isValidSkillSlug(slug)) {
      throw new SkillsCatalogError(
        "INVALID_SLUG",
        "技能目录名只能包含小写字母、数字和单个连字符，且不能以连字符开头或结尾。",
      );
    }
    targetDir = resolve(resolvedPersonalDir, slug);
    if (!isPathStrictlyInsideDir(resolvedPersonalDir, targetDir)) {
      throw new SkillsCatalogError("PATH_TRAVERSAL", "非法的技能保存路径。");
    }
  }

  await mkdir(resolvedPersonalDir, { recursive: true });
  const realPersonalDir = await realpath(resolvedPersonalDir);

  let realParentDir: string;
  try {
    realParentDir = await realpath(dirname(targetDir));
  } catch {
    throw new SkillsCatalogError("PATH_TRAVERSAL", "技能父目录不存在或不可访问。");
  }
  assertDirWithinPersonalBoundary(realPersonalDir, realParentDir);

  let existingDirStat = null;
  try {
    existingDirStat = await lstat(targetDir);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code !== "ENOENT") {
      throw new SkillsCatalogError("IO_ERROR", "检查技能目录状态失败。");
    }
  }

  if (existingDirStat !== null) {
    if (input.failIfExists) {
      throw new SkillsCatalogError(
        "SKILL_ALREADY_EXISTS",
        `个人技能「${slug}」已存在，请更换名称或编辑现有技能。`,
      );
    }
    if (existingDirStat.isSymbolicLink() || !existingDirStat.isDirectory()) {
      throw new SkillsCatalogError("PATH_TRAVERSAL", "禁止写入符号链接或非目录技能路径。");
    }
    const realTargetDir = await realpath(targetDir);
    if (!isPathStrictlyInsideDir(realPersonalDir, realTargetDir)) {
      throw new SkillsCatalogError("PATH_TRAVERSAL", "技能目标路径超出了个人技能目录。");
    }
  }

  const existedBefore = existingDirStat !== null;
  if (input.failIfExists) {
    try {
      await mkdir(targetDir);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (code === "EEXIST") {
        throw new SkillsCatalogError(
          "SKILL_ALREADY_EXISTS",
          `个人技能「${slug}」已存在，请更换名称或编辑现有技能。`,
        );
      }
      throw new SkillsCatalogError(
        "IO_ERROR",
        error instanceof Error ? error.message : "创建技能目录失败。",
      );
    }
  }

  const skillMdPath = join(targetDir, "SKILL.md");
  const previousContent = existedBefore
    ? await readFile(skillMdPath, "utf8").catch(() => null)
    : null;

  try {
    if (!input.failIfExists) {
      await mkdir(targetDir, { recursive: true });
    }
    if (input.companionSourceDir !== undefined) {
      await copySkillCompanionFiles(input.companionSourceDir, targetDir);
    }
    await writeTextAtomic(skillMdPath, input.content);
    const readBack = input.verifyReadBack
      ? await input.verifyReadBack(skillMdPath)
      : await readFile(skillMdPath, "utf8");
    const verified = parseSkillFrontmatter(readBack);
    if (!verified.ok) {
      throw new SkillsCatalogError("VERIFY_FAILED", `写入校验失败：${verified.error}`);
    }
    return {
      id: buildStableSkillId("personal", targetDir, resolvedPersonalDir),
      slug,
      dirPath: targetDir,
      filePath: skillMdPath,
      parsed: verified,
    };
  } catch (error) {
    if (previousContent !== null) {
      await writeTextAtomic(skillMdPath, previousContent).catch(() => undefined);
    } else if (!existedBefore) {
      await rm(targetDir, { recursive: true, force: true }).catch(() => undefined);
    } else {
      await rm(skillMdPath, { force: true }).catch(() => undefined);
    }
    if (error instanceof SkillsCatalogError) {
      throw error;
    }
    throw new SkillsCatalogError(
      "IO_ERROR",
      error instanceof Error ? error.message : "保存个人技能失败。",
    );
  }
}

export async function deletePersonalSkill(input: {
  readonly personalDir: string;
  readonly dirPath: string;
}): Promise<void> {
  const resolvedPersonalDir = resolve(input.personalDir);
  const resolvedTarget = resolve(input.dirPath);
  if (!isPathStrictlyInsideDir(resolvedPersonalDir, resolvedTarget)) {
    throw new SkillsCatalogError("FORBIDDEN_DELETE", "只允许删除个人技能目录内的技能。");
  }

  let realPersonalDir: string;
  try {
    realPersonalDir = await realpath(resolvedPersonalDir);
  } catch {
    throw new SkillsCatalogError("FORBIDDEN_DELETE", "只允许删除个人技能目录内的技能。");
  }

  let realParentDir: string;
  try {
    realParentDir = await realpath(dirname(resolvedTarget));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code === "ENOENT") return;
    throw new SkillsCatalogError("FORBIDDEN_DELETE", "只允许删除个人技能目录内的技能。");
  }

  const normalizedPersonal = normalizePathForCompare(realPersonalDir);
  const normalizedParent = normalizePathForCompare(realParentDir);
  if (
    normalizedParent !== normalizedPersonal &&
    !isPathStrictlyInsideDir(realPersonalDir, realParentDir)
  ) {
    throw new SkillsCatalogError("FORBIDDEN_DELETE", "只允许删除个人技能目录内的技能。");
  }

  let targetLstat = null;
  try {
    targetLstat = await lstat(resolvedTarget);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code === "ENOENT") return;
    throw new SkillsCatalogError("FORBIDDEN_DELETE", "只允许删除个人技能目录内的技能。");
  }

  if (targetLstat.isSymbolicLink()) {
    await removeLinkOrFileSafely(resolvedTarget);
    return;
  }

  let realTargetDir: string;
  try {
    realTargetDir = await realpath(resolvedTarget);
  } catch {
    throw new SkillsCatalogError("FORBIDDEN_DELETE", "只允许删除个人技能目录内的技能。");
  }
  if (!isPathStrictlyInsideDir(realPersonalDir, realTargetDir)) {
    throw new SkillsCatalogError("FORBIDDEN_DELETE", "只允许删除个人技能目录内的技能。");
  }

  await rm(resolvedTarget, { recursive: true, force: false });
}
