// @effect-diagnostics nodeBuiltinImport:off extendsNativeError:off
import { createHash, randomBytes } from "node:crypto";
import {
  lstat,
  mkdir,
  readdir,
  readFile,
  readlink,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import {
  EXTERNAL_SKILL_FOLDER_SPECS,
  HIGH_ENABLED_SKILLS_WARNING_THRESHOLD,
  SKILL_SOURCE_IDS,
  SKILL_SOURCE_PRECEDENCE,
  isValidSkillSlug,
  normalizeSkillSlug,
  normalizeXtworkSkillsConfig,
  parseSkillFrontmatter,
  type ParsedSkillFrontmatter,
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

export type SkillsCatalogErrorCode =
  | "INVALID_SLUG"
  | "INVALID_FRONTMATTER"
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

export interface ReconcileActiveSkillsResult {
  readonly activeCount: number;
  readonly added: readonly string[];
  readonly removed: readonly string[];
  readonly kept: readonly string[];
}

export interface WritePersonalSkillInput {
  readonly personalDir: string;
  readonly slug: string;
  readonly content: string;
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

interface RootScanOutcome {
  readonly exists: boolean;
  readonly candidates: readonly DiscoveredSkillCandidate[];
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

async function tryReadSkillCandidate(
  rootDir: string,
  dirPath: string,
): Promise<DiscoveredSkillCandidate | null> {
  const filePath = join(dirPath, "SKILL.md");
  let fileInfo;
  try {
    fileInfo = await stat(filePath);
    if (!fileInfo.isFile()) return null;
  } catch {
    return null;
  }
  let raw: string;
  try {
    raw = await readFile(filePath, "utf8");
  } catch {
    return null;
  }
  const parsed = parseSkillFrontmatter(raw);
  if (!parsed.ok) return null;
  const realFilePath = await realpath(filePath).catch(() => resolve(filePath));
  return {
    rootDir,
    dirPath: resolve(dirPath),
    filePath: resolve(filePath),
    realFilePath,
    updatedAt: fileInfo.mtime.toISOString(),
    parsed,
  };
}

export async function scanSkillDirectory(
  rootDir: string,
  maxDepth = SKILL_GROUP_DEPTH,
): Promise<RootScanOutcome> {
  const resolvedRoot = resolve(rootDir);
  if (!(await isExistingDirectory(resolvedRoot))) {
    return { exists: false, candidates: [] };
  }

  const candidates: DiscoveredSkillCandidate[] = [];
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
        continue;
      }
      if (!childStat.isDirectory()) continue;

      const childReal = await realpath(childPath).catch(() => resolve(childPath));
      if (ancestors.has(childReal)) continue;

      const candidate = await tryReadSkillCandidate(resolvedRoot, childPath);
      if (candidate !== null) {
        candidates.push(candidate);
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
  return { exists: true, candidates };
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
    return { exists: false, candidates: [] };
  }

  const manifestPath = join(resolvedRoot, "installed_plugins.json");
  const parsedManifest = await readJsonFileSafe<unknown>(manifestPath);
  if (parsedManifest === null) {
    return { exists: true, candidates: [] };
  }

  const installPaths = collectInstallPathsFromPluginsJson(parsedManifest);
  const candidates: DiscoveredSkillCandidate[] = [];
  const seenFiles = new Set<string>();

  for (const installPath of installPaths) {
    const pluginSkillsDir = join(installPath, "skills");
    const outcome = await scanSkillDirectory(pluginSkillsDir, maxDepth);
    for (const candidate of outcome.candidates) {
      if (seenFiles.has(candidate.realFilePath)) continue;
      seenFiles.add(candidate.realFilePath);
      candidates.push(candidate);
    }
  }

  return { exists: true, candidates };
}

export function buildStableSkillId(
  source: SkillSourceId,
  dirPath: string,
  rootDir: string,
): string {
  if (source === "bundled" || source === "personal") {
    const rel = relative(resolve(rootDir), resolve(dirPath)).replaceAll("\\", "/");
    const identifier = rel.length > 0 && !rel.startsWith("..") ? rel : basename(dirPath);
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

  const personalOutcome = await scanSkillDirectory(personalDir, SKILL_GROUP_DEPTH);
  candidatesBySource.set("personal", [...personalOutcome.candidates]);

  if (bundledSkillsDir !== undefined) {
    const bundledOutcome = await scanSkillDirectory(bundledSkillsDir, SKILL_GROUP_DEPTH);
    candidatesBySource.set("bundled", [...bundledOutcome.candidates]);
  }

  const folderStatuses: SkillFolderStatus[] = [];
  for (const spec of EXTERNAL_SKILL_FOLDER_SPECS) {
    const enabled = config.folders[spec.key];
    const absRoots = spec.relativePaths.map((rel) => join(homeDir, rel));
    const existenceFlags = await Promise.all(absRoots.map((dir) => isExistingDirectory(dir)));
    const exists = existenceFlags.some(Boolean);

    if (!enabled) {
      folderStatuses.push({
        key: spec.key,
        source: spec.source,
        label: spec.label,
        displayPath: spec.displayPath,
        enabled: false,
        exists,
        count: 0,
      });
      continue;
    }

    const folderCandidates: DiscoveredSkillCandidate[] = [];
    const folderSeenReal = new Set<string>();
    for (const root of absRoots) {
      const outcome =
        spec.source === "claude-plugins"
          ? await scanClaudePluginsRoot(root, SKILL_GROUP_DEPTH)
          : await scanSkillDirectory(root, SKILL_GROUP_DEPTH);
      for (const candidate of outcome.candidates) {
        if (folderSeenReal.has(candidate.realFilePath)) continue;
        folderSeenReal.add(candidate.realFilePath);
        folderCandidates.push(candidate);
      }
    }

    candidatesBySource.get(spec.source)?.push(...folderCandidates);
    folderStatuses.push({
      key: spec.key,
      source: spec.source,
      label: spec.label,
      displayPath: spec.displayPath,
      enabled: true,
      exists,
      count: folderCandidates.length,
    });
  }

  const disabledSet = new Set(config.disabledSkillIds);
  const seenRealFiles = new Set<string>();
  const seenLowerNames = new Set<string>();
  const entriesById = new Map<string, SkillCatalogEntry>();
  const skills: SkillSummary[] = [];
  const countsBySource = buildEmptySourceCounts();

  for (const source of SKILL_SOURCE_PRECEDENCE) {
    const candidates = candidatesBySource.get(source) ?? [];
    for (const candidate of candidates) {
      if (seenRealFiles.has(candidate.realFilePath)) continue;
      const lowerName = candidate.parsed.name.trim().toLowerCase();
      if (seenLowerNames.has(lowerName)) continue;

      seenRealFiles.add(candidate.realFilePath);
      seenLowerNames.add(lowerName);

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

  const snapshot: SkillsCatalogSnapshot = {
    skills,
    countsBySource,
    enabledCount,
    totalCount: skills.length,
    personalDir,
    folders: folderStatuses,
    config,
    warnings,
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

function buildDesiredActiveLinks(
  enabledEntries: readonly SkillCatalogEntry[],
): Map<string, string> {
  const desired = new Map<string, string>();
  for (const entry of enabledEntries) {
    const baseSlug =
      normalizeSkillSlug(entry.summary.name) ||
      normalizeSkillSlug(basename(entry.dirPath)) ||
      "skill";
    let linkName = baseSlug;
    if (desired.has(linkName)) {
      const suffix = sha256Hex(entry.summary.id).slice(0, 8);
      const prefix = baseSlug.slice(0, 54).replace(/-+$/, "") || "skill";
      linkName = `${prefix}-${suffix}`;
    }
    desired.set(linkName, resolve(entry.dirPath));
  }
  return desired;
}

export async function reconcileActiveSkillsDir(
  activeSkillsDir: string,
  enabledEntries: readonly SkillCatalogEntry[],
): Promise<ReconcileActiveSkillsResult> {
  const resolvedActiveDir = resolve(activeSkillsDir);
  await mkdir(resolvedActiveDir, { recursive: true });

  const desired = buildDesiredActiveLinks(enabledEntries);
  const existingNames = await readdir(resolvedActiveDir).catch(() => [] as string[]);
  const linkType = process.platform === "win32" ? "junction" : "dir";

  const added: string[] = [];
  const removed: string[] = [];
  const kept: string[] = [];
  const satisfied = new Set<string>();

  for (const existingName of existingNames) {
    const linkPath = join(resolvedActiveDir, existingName);
    const desiredTarget = desired.get(existingName);
    if (desiredTarget === undefined) {
      await rm(linkPath, { recursive: true, force: true });
      removed.push(existingName);
      continue;
    }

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
        continue;
      }
    }

    await rm(linkPath, { recursive: true, force: true });
    removed.push(existingName);
  }

  for (const [linkName, targetDir] of desired.entries()) {
    if (satisfied.has(linkName)) continue;
    const linkPath = join(resolvedActiveDir, linkName);
    await symlink(targetDir, linkPath, linkType);
    added.push(linkName);
  }

  return {
    activeCount: desired.size,
    added,
    removed,
    kept,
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
  suggestions.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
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

export async function writePersonalSkill(
  input: WritePersonalSkillInput,
): Promise<WritePersonalSkillResult> {
  const slug = input.slug.trim();
  if (!isValidSkillSlug(slug)) {
    throw new SkillsCatalogError(
      "INVALID_SLUG",
      "技能目录名只能包含小写字母、数字和单个连字符，且不能以连字符开头或结尾。",
    );
  }

  const parsed = parseSkillFrontmatter(input.content);
  if (!parsed.ok) {
    throw new SkillsCatalogError(
      "INVALID_FRONTMATTER",
      `SKILL.md 格式无效：${parsed.error}`,
    );
  }

  const resolvedPersonalDir = resolve(input.personalDir);
  const targetDir = resolve(resolvedPersonalDir, slug);
  if (!isPathStrictlyInsideDir(resolvedPersonalDir, targetDir)) {
    throw new SkillsCatalogError("PATH_TRAVERSAL", "非法的技能保存路径。");
  }

  await mkdir(resolvedPersonalDir, { recursive: true });
  const realPersonalDir = await realpath(resolvedPersonalDir).catch(() => resolvedPersonalDir);

  const existingDirStat = await lstat(targetDir).catch(() => null);
  if (existingDirStat !== null) {
    if (existingDirStat.isSymbolicLink()) {
      throw new SkillsCatalogError("PATH_TRAVERSAL", "禁止写入符号链接技能目录。");
    }
    const realTargetDir = await realpath(targetDir).catch(() => targetDir);
    if (!isPathStrictlyInsideDir(realPersonalDir, realTargetDir)) {
      throw new SkillsCatalogError("PATH_TRAVERSAL", "技能目标路径超出了个人技能目录。");
    }
  }

  const skillMdPath = join(targetDir, "SKILL.md");
  const existedBefore = existingDirStat !== null;
  const previousContent = await readFile(skillMdPath, "utf8").catch(() => null);

  try {
    await mkdir(targetDir, { recursive: true });
    await writeTextAtomic(skillMdPath, input.content);
    const readBack = input.verifyReadBack
      ? await input.verifyReadBack(skillMdPath)
      : await readFile(skillMdPath, "utf8");
    const verified = parseSkillFrontmatter(readBack);
    if (!verified.ok) {
      throw new SkillsCatalogError("VERIFY_FAILED", `写入校验失败：${verified.error}`);
    }
    return {
      id: `personal:${slug}`,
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

  const targetLstat = await lstat(resolvedTarget).catch(() => null);
  if (targetLstat === null) return;

  if (!targetLstat.isSymbolicLink()) {
    const [realPersonal, realTarget] = await Promise.all([
      realpath(resolvedPersonalDir).catch(() => resolvedPersonalDir),
      realpath(resolvedTarget).catch(() => resolvedTarget),
    ]);
    if (!isPathStrictlyInsideDir(realPersonal, realTarget)) {
      throw new SkillsCatalogError("FORBIDDEN_DELETE", "只允许删除个人技能目录内的技能。");
    }
  }

  await rm(resolvedTarget, { recursive: true, force: true });
}
