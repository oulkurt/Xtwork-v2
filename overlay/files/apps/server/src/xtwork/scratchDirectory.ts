import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import { foldLatinDiacritics } from "@t3tools/shared/path";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { isFilesystemRoot } from "../worktreesDirectory.ts";

export const SCRATCH_SUBDIRECTORIES = ["outputs", "work", "tmp"] as const;
export const DEFAULT_SCRATCH_FOLDER_NAME = "Xtwork";
export const DATE_FOLDER_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

const WINDOWS_RESERVED_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
const SCRATCH_SUBDIRECTORY_SET = new Set<string>(SCRATCH_SUBDIRECTORIES);

export interface ScratchDirectorySettingsLike {
  readonly scratchDirectory: string;
  readonly previousScratchDirectories: ReadonlyArray<string>;
}

function expandHomeCrossPlatform(raw: string, home: string): string {
  const trimmed = raw.trim();
  if (trimmed === "~") return home;
  if (trimmed.startsWith("~\\")) {
    return `${home}${trimmed.slice(1)}`;
  }
  return expandHomePath(trimmed, home);
}

export function legacyScratchDirectory(baseDir: string, path: Path.Path): string {
  return path.resolve(baseDir, "scratch");
}

export function resolveDefaultScratchDirectory(input: {
  readonly baseDir: string;
  readonly mode: "web" | "desktop";
  readonly home: string;
  readonly documentsDir?: string | undefined;
  readonly path: Path.Path;
}): string {
  const explicitDocs = input.documentsDir?.trim() ?? "";
  if (explicitDocs !== "") {
    return input.path.resolve(explicitDocs, DEFAULT_SCRATCH_FOLDER_NAME);
  }
  if (input.mode === "desktop" && input.home.trim() !== "") {
    return input.path.resolve(input.home, "Documents", DEFAULT_SCRATCH_FOLDER_NAME);
  }
  return legacyScratchDirectory(input.baseDir, input.path);
}

export function resolveScratchDirectory(
  setting: string,
  defaultDir: string,
  path: Path.Path,
  home: string,
): string | null {
  const trimmed = setting.trim();
  if (trimmed === "") return defaultDir;
  const expanded = expandHomeCrossPlatform(trimmed, home);
  if (!path.isAbsolute(expanded)) return null;
  const resolved = path.resolve(expanded);
  return isFilesystemRoot(resolved, path) ? null : resolved;
}

export function managedScratchDirectories(input: {
  readonly settings: ScratchDirectorySettingsLike;
  readonly defaultDir: string;
  readonly legacyDir: string;
  readonly path: Path.Path;
  readonly home: string;
}): ReadonlyArray<string> {
  const directories = new Set<string>();
  const active = resolveScratchDirectory(
    input.settings.scratchDirectory,
    input.defaultDir,
    input.path,
    input.home,
  );
  if (active !== null) directories.add(active);
  if (!isFilesystemRoot(input.defaultDir, input.path)) directories.add(input.defaultDir);
  for (const prev of input.settings.previousScratchDirectories) {
    const resolved = resolveScratchDirectory(prev, input.defaultDir, input.path, input.home);
    if (resolved !== null) directories.add(resolved);
  }
  if (!isFilesystemRoot(input.legacyDir, input.path)) directories.add(input.legacyDir);
  return [...directories];
}

function normalizeComparisonKey(target: string, path: Path.Path, caseFold: boolean): string {
  const normalized = path.resolve(target);
  return caseFold ? normalized.toLowerCase() : normalized;
}

export function isDateFolderName(name: string): boolean {
  return DATE_FOLDER_PATTERN.test(name);
}

export function isScratchThreadFolder(
  folder: string,
  roots: ReadonlyArray<string>,
  path: Path.Path,
  caseFold = process.platform === "win32",
): boolean {
  if (roots.length === 0) return false;
  const rootKeys = new Set(roots.map((root) => normalizeComparisonKey(root, path, caseFold)));
  const resolved = path.resolve(folder);
  const leaf = path.basename(resolved);
  const parent = path.dirname(resolved);
  if (parent === resolved) return false;
  const parentKey = normalizeComparisonKey(parent, path, caseFold);
  if (rootKeys.has(parentKey)) {
    return !isDateFolderName(leaf);
  }
  const parentName = path.basename(parent);
  if (!isDateFolderName(parentName)) return false;
  const grandParent = path.dirname(parent);
  if (grandParent === parent) return false;
  return rootKeys.has(normalizeComparisonKey(grandParent, path, caseFold));
}

export function formatLocalDateFolder(dateTime: DateTime.DateTime): string {
  const parts = DateTime.toParts(DateTime.setZone(dateTime, DateTime.zoneMakeLocal()));
  const year = String(parts.year);
  const month = String(parts.month).padStart(2, "0");
  const day = String(parts.day).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

export function buildScratchThreadSlug(text: string, maxCodePoints = 24): string {
  const expandedUrls = text.replace(/https?:\/\/\S+/gi, (rawUrl) => {
    try {
      const parsed = new URL(rawUrl);
      return `${parsed.hostname} ${parsed.pathname}`;
    } catch {
      return rawUrl;
    }
  });
  const cleaned = foldLatinDiacritics(expandedUrls)
    .replace(/[\\/:*?"<>|]+/g, " ")
    .replace(/[\p{Cc}\p{Cf}]/gu, "")
    .replace(/[^\p{L}\p{N}\s_-]+/gu, " ")
    .trim()
    .replace(/[\s_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .toLowerCase();
  const codePoints = Array.from(cleaned);
  let slug =
    codePoints.length > maxCodePoints ? codePoints.slice(0, maxCodePoints).join("") : cleaned;
  slug = slug.replace(/^[-.]+|[-.\s]+$/g, "");
  if (slug === "" || WINDOWS_RESERVED_NAME.test(slug)) {
    return "";
  }
  return slug;
}

export function buildScratchThreadFolderName(text: string, idPart: string): string {
  const slug = buildScratchThreadSlug(text);
  return [slug || "chat", idPart].filter(Boolean).join("-");
}

export const ensureScratchScaffold = Effect.fn("ensureScratchScaffold")(function* (
  folder: string,
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
) {
  yield* fileSystem.makeDirectory(folder, { recursive: true });
  for (const sub of SCRATCH_SUBDIRECTORIES) {
    yield* fileSystem.makeDirectory(path.join(folder, sub), { recursive: true });
  }
});

export const hasScratchScaffold = Effect.fn("hasScratchScaffold")(function* (
  folder: string,
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
) {
  for (const sub of SCRATCH_SUBDIRECTORIES) {
    const subPath = path.join(folder, sub);
    const stat = yield* fileSystem.stat(subPath).pipe(Effect.orElseSucceed(() => null));
    if (stat === null || stat.type !== "Directory") return false;
  }
  return true;
});

export const findScratchLocalFile = Effect.fn("findScratchLocalFile")(function* (
  folder: string,
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
) {
  const topEntries = yield* fileSystem.readDirectory(folder);
  for (const entry of topEntries) {
    if (entry === "node_modules") continue;
    if (!SCRATCH_SUBDIRECTORY_SET.has(entry)) {
      return entry;
    }
    const subPath = path.join(folder, entry);
    const stat = yield* fileSystem.stat(subPath).pipe(Effect.orElseSucceed(() => null));
    if (stat === null || stat.type !== "Directory") {
      return entry;
    }
    const children = yield* fileSystem
      .readDirectory(subPath)
      .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<string>));
    const child = children.find((name) => name !== "node_modules");
    if (child !== undefined) {
      return `${entry}/${child}`;
    }
  }
  return undefined;
});

export function buildScratchWorkspacePrompt(input: {
  readonly cwd: string;
  readonly scratchRoot?: string | null | undefined;
  readonly hasScaffold: boolean;
  readonly path?: Pick<Path.Path, "join"> | undefined;
}): string {
  const joinPath = input.path
    ? (...parts: string[]) => input.path!.join(...parts)
    : (...parts: string[]) => parts.join("/");
  const outputsDir = joinPath(input.cwd, "outputs");
  const workDir = joinPath(input.cwd, "work");
  const tmpDir = joinPath(input.cwd, "tmp");
  const lines = [
    "<no_project_workspace>",
    "当前会话处于「无项目（No project）」独立工作区。",
    `- 会话工作目录（cwd）：${input.cwd}`,
    ...(input.scratchRoot ? [`- 无项目默认根目录：${input.scratchRoot}`] : []),
  ];
  if (input.hasScaffold) {
    lines.push(
      `- 交付产物目录：${outputsDir}`,
      `- 脚本与工作草稿目录：${workDir}`,
      `- 临时文件目录：${tmpDir}（TMPDIR/TMP/TEMP 已指向此目录）`,
      "",
      "目录使用规范：",
      "1. 仅当用户要求生成、导出或修改文件时才写入磁盘；所有新建文件都必须留在当前会话工作目录内，禁止写入用户主目录（~）、系统 /tmp 或应用数据目录，除非用户显式指定其他路径。",
      "2. 最终交付给用户的文件（文档、表格、PPT、报告、导出结果、最终代码包等）统一放入 `outputs/`，完成后在回复中明确给出文件路径；通过 Open Artifacts 创建的结构化交付物与讨论摘要无需手动落盘，系统会自动保存在 `outputs/artifacts/` 下，同样符合本目录约定。",
      "3. 临时编写的辅助脚本（Python/Node/Shell）、工作源代码、中间草稿放入 `work/`。",
      "4. 临时缓存、下载素材、解压或转换中间产物放入 `tmp/`。",
      "5. 防滥用约束：这些目录的存在不代表默认授权创建文件。对于纯问答、阅读、核查、讨论或总结任务，直接在对话中回答，不要擅自创建报告、计划书或临时脚本。",
      "6. 目录整洁：交付前清理自己放在 `outputs/` 里的编译中间产物、测试脚手架或临时文件，确保 `outputs/` 只保留最终交付物。",
    );
  } else {
    lines.push(
      "所有新建文件都必须留在当前会话工作目录内，禁止写入用户主目录（~）或系统 /tmp，除非用户显式指定其他路径。纯问答与只读任务不要擅自创建文件。",
    );
  }
  lines.push("</no_project_workspace>");
  return lines.join("\n");
}
