// @effect-diagnostics nodeBuiltinImport:off
import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  closeSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
  type Dirent,
} from "node:fs";
import { homedir, platform } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  getVaultFileKind,
  isHiddenVaultEntryName,
  isValidImageBytes,
  isVaultImagePath,
  matchesVaultImageSignature,
  MAX_VAULT_IMPORT_IMAGE_BYTES,
} from "./vaultFileKind.ts";
import type {
  VaultCandidate,
  VaultConfig,
  VaultConfigureOptions,
  VaultDeleteInput,
  VaultFocus,
  VaultImportImageBytesInput,
  VaultImportImageInput,
  VaultImportImageResult,
  VaultReadResult,
  VaultRenameInput,
  VaultSavePastedImageBytesInput,
  VaultSavePastedImageInput,
  VaultSearchHit,
  VaultSummary,
  VaultTreeEntry,
  VaultUserContextSnapshot,
  VaultWriteInput,
  VaultWriteResult,
} from "./vaultTypes.ts";

export const MAX_VAULT_FILE_BYTES = 2 * 1024 * 1024;
export const MAX_VAULT_FILES = 5_000;
export const MAX_VAULT_IMAGES = 2_000;
export const MAX_VAULT_FOLDERS = 1_000;
export const MAX_VAULT_DEPTH = 16;
export const MAX_VAULT_PASTED_IMAGE_BYTES = 10 * 1024 * 1024;

const MAX_VAULT_PASTED_IMAGE_BASE64_CHARS = Math.ceil(MAX_VAULT_PASTED_IMAGE_BYTES / 3) * 4;
const PASTED_IMAGE_EXTENSIONS: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
};

function sha256(content: string): string {
  return createHash("sha256").update(content, "utf-8").digest("hex");
}

function writeJsonFileAtomic(filePath: string, data: object, skipBackup = false): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp`;
  const bakPath = `${filePath}.bak`;
  if (!skipBackup && existsSync(filePath)) {
    try {
      copyFileSync(filePath, bakPath);
    } catch {}
  }
  writeFileSync(tmpPath, JSON.stringify(data, null, 2), "utf-8");
  renameSync(tmpPath, filePath);
}

function readJsonFileSafe<T>(filePath: string): T | null {
  const tmpPath = `${filePath}.tmp`;
  const bakPath = `${filePath}.bak`;
  if (existsSync(filePath)) {
    try {
      const raw = readFileSync(filePath, "utf-8");
      if (raw.trim().length > 0) return JSON.parse(raw) as T;
    } catch {}
  }
  if (existsSync(tmpPath)) {
    try {
      const raw = readFileSync(tmpPath, "utf-8");
      if (raw.trim().length > 0) {
        const parsed = JSON.parse(raw) as T;
        renameSync(tmpPath, filePath);
        return parsed;
      }
    } catch {}
    try {
      unlinkSync(tmpPath);
    } catch {}
  }
  if (existsSync(bakPath)) {
    try {
      const raw = readFileSync(bakPath, "utf-8");
      if (raw.trim().length > 0) {
        const parsed = JSON.parse(raw) as T;
        writeJsonFileAtomic(filePath, parsed as object, true);
        return parsed;
      }
    } catch {}
  }
  return null;
}

function writeTextFileAtomic(filePath: string, content: string): void {
  const parent = dirname(filePath);
  const stem = basename(filePath);
  let tmpPath: string | null = null;
  let descriptor: number | null = null;
  try {
    for (let attempt = 0; attempt < 16; attempt += 1) {
      const candidate = join(parent, `.${stem}.xtwork-${randomBytes(12).toString("hex")}.tmp`);
      try {
        descriptor = openSync(candidate, "wx", 0o600);
        tmpPath = candidate;
        break;
      } catch (error) {
        if (error && typeof error === "object" && "code" in error && error.code === "EEXIST") {
          continue;
        }
        throw error;
      }
    }
    if (descriptor === null || tmpPath === null) {
      throw new Error(`无法为原子写入创建临时文件: ${filePath}`);
    }
    writeFileSync(descriptor, content, "utf-8");
    closeSync(descriptor);
    descriptor = null;
    renameSync(tmpPath, filePath);
    tmpPath = null;
  } finally {
    if (descriptor !== null) closeSync(descriptor);
    if (tmpPath !== null) {
      try {
        unlinkSync(tmpPath);
      } catch {}
    }
  }
}

function isWindowsAbsolutePath(value: string): boolean {
  return new RegExp("^[A-Za-z]:[\\\\/]").test(value) || value.startsWith("\\\\");
}

function normalizeRelativeVaultFilePath(value: string): string {
  if (typeof value !== "string" || value.trim().length === 0 || value.includes("\0")) {
    throw new Error("Vault 相对路径不能为空");
  }
  if (isAbsolute(value) || isWindowsAbsolutePath(value)) {
    throw new Error("Vault 不接受绝对路径");
  }
  const normalized = value.replace(new RegExp("\\\\", "g"), "/").replace(new RegExp("^\\./"), "");
  const parts = normalized.split("/");
  if (
    parts.some((part) => !part || part === "." || part === ".." || isHiddenVaultEntryName(part))
  ) {
    throw new Error("Vault 路径不能包含隐藏目录、空段或上级目录");
  }
  return parts.join("/");
}

function normalizeRelativeMarkdownPath(value: string): string {
  const normalized = normalizeRelativeVaultFilePath(value);
  if (!normalized.toLowerCase().endsWith(".md")) {
    throw new Error("Vault 仅支持 Markdown (.md) 文件");
  }
  return normalized;
}

function normalizeRelativeVaultFolderPath(value: string): string {
  if (typeof value !== "string" || value.includes("\0")) {
    throw new Error("Vault 文件夹路径非法");
  }
  const normalized = value
    .trim()
    .replace(new RegExp("\\\\", "g"), "/")
    .replace(new RegExp("^\\./"), "")
    .replace(new RegExp("/$"), "");
  if (!normalized) return "";
  if (isAbsolute(normalized) || isWindowsAbsolutePath(normalized)) {
    throw new Error("Vault 不接受绝对路径");
  }
  const parts = normalized.split("/");
  if (
    parts.some((part) => !part || part === "." || part === ".." || isHiddenVaultEntryName(part))
  ) {
    throw new Error("Vault 文件夹路径不能包含隐藏目录、空段或上级目录");
  }
  return parts.join("/");
}

function isWithinRoot(rootPath: string, targetPath: string): boolean {
  const fromRoot = relative(rootPath, targetPath);
  return (
    fromRoot === "" ||
    (!fromRoot.startsWith(`..${sep}`) && fromRoot !== ".." && !isAbsolute(fromRoot))
  );
}

function assertVaultRoot(rootPath: string): string {
  const resolved = realpathSync(resolve(rootPath));
  if (!statSync(resolved).isDirectory()) {
    throw new Error("Vault 根路径不是目录");
  }
  return resolved;
}

function getSafeVaultPath(
  rootPath: string,
  relativePath: string,
): { absolutePath: string; relativePath: string } {
  const absolutePath = resolve(rootPath, relativePath);
  if (!isWithinRoot(rootPath, absolutePath)) {
    throw new Error("Vault 路径超出授权根目录");
  }
  let current = rootPath;
  for (const segment of relativePath.split("/").filter(Boolean)) {
    current = join(current, segment);
    let stats: ReturnType<typeof lstatSync>;
    try {
      stats = lstatSync(current);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") continue;
      throw error;
    }
    if (stats.isSymbolicLink()) {
      throw new Error("Vault 不允许通过软链接访问文件");
    }
  }
  return { absolutePath, relativePath };
}

function normalizeInboxFolderPath(inboxPath: string): string {
  const trimmed = inboxPath.trim().replaceAll("\\", "/").replace(/^\/+|\/+$/g, "");
  if (!trimmed || trimmed === "." || trimmed === "./") return "";
  return normalizeRelativeVaultFolderPath(trimmed);
}

function getSafeVaultTarget(
  rootPath: string,
  relativePath: string,
): { absolutePath: string; relativePath: string } {
  return getSafeVaultPath(rootPath, normalizeRelativeMarkdownPath(relativePath));
}

function getSafeVaultFolderTarget(
  rootPath: string,
  relativePath: string,
): { absolutePath: string; relativePath: string } {
  return getSafeVaultPath(rootPath, normalizeRelativeVaultFolderPath(relativePath));
}

function getSafeVaultFileTarget(
  rootPath: string,
  relativePath: string,
): { absolutePath: string; relativePath: string } {
  return getSafeVaultPath(rootPath, normalizeRelativeVaultFilePath(relativePath));
}

function getSafeVaultEntryTarget(
  rootPath: string,
  relativePath: string,
): { absolutePath: string; relativePath: string } {
  return getVaultFileKind(relativePath) === "markdown"
    ? getSafeVaultTarget(rootPath, relativePath)
    : getSafeVaultFileTarget(rootPath, relativePath);
}

function toRelativePath(rootPath: string, absolutePath: string): string {
  return relative(rootPath, absolutePath)
    .split(new RegExp("[/\\\\]"))
    .join("/");
}

function formatLocalDate(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function untitledNoteFilename(date: Date, sequence: number): string {
  const suffix = sequence === 1 ? "" : ` ${sequence}`;
  return `Untitled ${formatLocalDate(date)}${suffix}.md`;
}

function deduplicatedFileName(fileName: string, sequence: number): string {
  if (sequence <= 1) return fileName;
  const dot = fileName.lastIndexOf(".");
  return `${fileName.slice(0, dot)}-${sequence - 1}${fileName.slice(dot)}`;
}

function createFileExclusively(filePath: string, content: string): boolean {
  let descriptor: number | undefined;
  try {
    descriptor = openSync(filePath, "wx");
    writeFileSync(descriptor, content, "utf-8");
    return true;
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "EEXIST") {
      return false;
    }
    throw error;
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
  }
}

export function normalizeVaultFocus(rootPath: string, focus: VaultFocus): VaultFocus {
  if (
    !focus ||
    (focus.kind !== "file" && focus.kind !== "folder") ||
    !Number.isSafeInteger(focus.sequence) ||
    focus.sequence < 0
  ) {
    throw new Error("Vault focus 非法");
  }
  const target =
    focus.kind === "file"
      ? getSafeVaultEntryTarget(rootPath, focus.relativePath)
      : getSafeVaultFolderTarget(rootPath, focus.relativePath);
  if (!existsSync(target.absolutePath)) {
    throw new Error("Vault focus 目标不存在");
  }
  const stats = lstatSync(target.absolutePath);
  if (focus.kind === "file" ? !stats.isFile() : !stats.isDirectory()) {
    throw new Error(`Vault focus 目标不是${focus.kind === "file" ? "文件" : "文件夹"}`);
  }
  return { kind: focus.kind, relativePath: target.relativePath, sequence: focus.sequence };
}

export interface VaultFileSystem {
  readonly rootPath: string;
  readonly listFiles: () => VaultTreeEntry[];
  readonly readFile: (relativePath: string) => VaultReadResult;
  readonly searchNotes: (query: string, limit?: number) => VaultSearchHit[];
  readonly resolveMedia: (noteRelativePath: string, src: string) => string | null;
  readonly resolveImage: (relativePath: string) => string | null;
  readonly importImage: (input: VaultImportImageInput) => VaultImportImageResult;
  readonly importImageBytes: (input: VaultImportImageBytesInput) => VaultImportImageResult;
  readonly savePastedImage: (input: VaultSavePastedImageInput) => { src: string } | null;
  readonly savePastedImageBytes: (input: VaultSavePastedImageBytesInput) => { src: string } | null;
  readonly writeFile: (input: VaultWriteInput) => VaultWriteResult;
  readonly createUntitledNote: (
    inboxPath: string,
    content?: string,
    now?: Date,
  ) => VaultWriteResult;
  readonly createUntitledNoteInFolder: (
    folderPath: string,
    content?: string,
    now?: Date,
  ) => VaultWriteResult;
  readonly createFolder: (relativePath: string) => void;
  readonly renameFile: (input: VaultRenameInput) => VaultReadResult;
  readonly deleteFile: (input: VaultDeleteInput) => void;
}

export function createVaultFileSystem(rootPath: string): VaultFileSystem {
  const root = assertVaultRoot(rootPath);

  const listFiles = (): VaultTreeEntry[] => {
    const entries: VaultTreeEntry[] = [];
    let fileCount = 0;
    let imageCount = 0;
    let folderCount = 0;

    const walk = (currentDir: string, depth: number): void => {
      if (depth > MAX_VAULT_DEPTH) return;
      let dirEntries: Dirent[];
      try {
        dirEntries = readdirSync(currentDir, { withFileTypes: true });
      } catch {
        return;
      }

      for (const entry of dirEntries) {
        if (isHiddenVaultEntryName(entry.name) || entry.isSymbolicLink()) continue;
        const absolutePath = join(currentDir, entry.name);
        if (entry.isDirectory()) {
          if (depth >= MAX_VAULT_DEPTH || folderCount >= MAX_VAULT_FOLDERS) continue;
          entries.push({
            kind: "folder",
            relativePath: toRelativePath(root, absolutePath),
            name: entry.name,
          });
          folderCount += 1;
          walk(absolutePath, depth + 1);
          continue;
        }
        if (!entry.isFile()) continue;
        const fileKind = getVaultFileKind(entry.name);
        if (fileKind === null) continue;
        if (
          fileKind === "markdown"
            ? fileCount >= MAX_VAULT_FILES
            : imageCount >= MAX_VAULT_IMAGES
        ) {
          continue;
        }
        try {
          const stats = statSync(absolutePath);
          entries.push({
            kind: "file",
            relativePath: toRelativePath(root, absolutePath),
            name: entry.name,
            fileKind,
            size: stats.size,
            modifiedAt: stats.mtimeMs,
          });
          if (fileKind === "markdown") fileCount += 1;
          else imageCount += 1;
        } catch {}
      }
    };

    walk(root, 0);
    return entries.sort((left, right) => left.relativePath.localeCompare(right.relativePath));
  };

  const readFile = (relativePath: string): VaultReadResult => {
    const target = getSafeVaultTarget(root, relativePath);
    if (!existsSync(target.absolutePath)) {
      throw new Error(`Vault 文件不存在: ${target.relativePath}`);
    }
    const stats = lstatSync(target.absolutePath);
    if (!stats.isFile()) throw new Error("Vault 目标不是普通文件");
    if (stats.size > MAX_VAULT_FILE_BYTES) throw new Error("Vault 文件超过 2 MB 读取上限");
    const content = readFileSync(target.absolutePath, "utf-8");
    return {
      relativePath: target.relativePath,
      content,
      sha256: sha256(content),
      modifiedAt: stats.mtimeMs,
    };
  };

  const searchNotes = (query: string, limit = 30): VaultSearchHit[] => {
    const normalizedQuery = query.trim().toLowerCase();
    const maxHits = Math.max(1, Math.min(200, Math.floor(limit)));
    const markdownFiles = listFiles().filter(
      (entry): entry is Extract<VaultTreeEntry, { kind: "file" }> =>
        entry.kind === "file" && entry.fileKind === "markdown",
    );
    if (!normalizedQuery) {
      return markdownFiles
        .slice()
        .sort((left, right) => right.modifiedAt - left.modifiedAt)
        .slice(0, maxHits)
        .map((entry) => ({
          relativePath: entry.relativePath,
          name: entry.name,
          lineNumber: 1,
          snippet: entry.relativePath,
          modifiedAt: entry.modifiedAt,
        }));
    }

    const hits: VaultSearchHit[] = [];
    for (const entry of markdownFiles) {
      if (hits.length >= maxHits) break;
      const pathMatch = entry.relativePath.toLowerCase().includes(normalizedQuery);
      if (entry.size > MAX_VAULT_FILE_BYTES) {
        if (pathMatch) {
          hits.push({
            relativePath: entry.relativePath,
            name: entry.name,
            lineNumber: 1,
            snippet: entry.relativePath,
            modifiedAt: entry.modifiedAt,
          });
        }
        continue;
      }
      try {
        const target = getSafeVaultTarget(root, entry.relativePath);
        const stats = lstatSync(target.absolutePath);
        if (!stats.isFile() || stats.size > MAX_VAULT_FILE_BYTES) continue;
        const content = readFileSync(target.absolutePath, "utf-8");
        const lowered = content.toLowerCase();
        const matchOffset = lowered.indexOf(normalizedQuery);
        if (matchOffset >= 0 && !normalizedQuery.includes("\n") && lowered.length === content.length) {
          let lineNumber = 1;
          let lineStart = 0;
          for (
            let cursor = content.indexOf("\n");
            cursor !== -1 && cursor < matchOffset;
            cursor = content.indexOf("\n", cursor + 1)
          ) {
            lineNumber += 1;
            lineStart = cursor + 1;
          }
          const nextBreak = content.indexOf("\n", matchOffset);
          const rawLine = nextBreak === -1 ? content.slice(lineStart) : content.slice(lineStart, nextBreak);
          const matchedText = rawLine.trim().slice(0, 200);
          hits.push({
            relativePath: entry.relativePath,
            name: entry.name,
            lineNumber,
            snippet: matchedText || entry.relativePath,
            modifiedAt: entry.modifiedAt,
          });
        } else if (matchOffset >= 0) {
          const lines = content.split(/\r?\n/);
          let matchedLine = -1;
          let matchedText = "";
          for (let index = 0; index < lines.length; index += 1) {
            const line = lines[index] ?? "";
            if (line.toLowerCase().includes(normalizedQuery)) {
              matchedLine = index + 1;
              matchedText = line.trim().slice(0, 200);
              break;
            }
          }
          if (matchedLine > 0 || pathMatch) {
            hits.push({
              relativePath: entry.relativePath,
              name: entry.name,
              lineNumber: matchedLine > 0 ? matchedLine : 1,
              snippet: matchedText || lines[0]?.trim().slice(0, 200) || entry.relativePath,
              modifiedAt: entry.modifiedAt,
            });
          }
        } else if (pathMatch) {
          const firstBreak = content.indexOf("\n");
          const firstLine = (firstBreak === -1 ? content : content.slice(0, firstBreak)).trim().slice(0, 200);
          hits.push({
            relativePath: entry.relativePath,
            name: entry.name,
            lineNumber: 1,
            snippet: firstLine || entry.relativePath,
            modifiedAt: entry.modifiedAt,
          });
        }
      } catch {}
    }
    return hits;
  };

  const resolveMedia = (noteRelativePath: string, src: string): string | null => {
    if (typeof src !== "string" || !src.trim() || src.includes("\0")) return null;
    const note = getSafeVaultTarget(root, noteRelativePath);
    const source = src.trim().replace(/[?#].*$/, "");
    if (!source) return null;

    let candidate: string;
    try {
      candidate = source.toLowerCase().startsWith("file:")
        ? decodeURIComponent(new URL(source).pathname)
        : resolve(dirname(note.absolutePath), decodeURIComponent(source));
    } catch {
      return null;
    }
    if (!isWithinRoot(root, candidate)) return null;

    const relativeCandidate = toRelativePath(root, candidate);
    if (!isVaultImagePath(relativeCandidate)) return null;
    try {
      const target = getSafeVaultFileTarget(root, relativeCandidate);
      const stats = lstatSync(target.absolutePath);
      return !stats.isSymbolicLink() && stats.isFile() ? target.absolutePath : null;
    } catch {
      return null;
    }
  };

  const resolveImage = (relativePath: string): string | null => {
    if (typeof relativePath !== "string" || !relativePath.trim() || relativePath.includes("\0")) {
      return null;
    }
    if (!isVaultImagePath(relativePath)) return null;
    try {
      const target = getSafeVaultFileTarget(root, relativePath);
      return existsSync(target.absolutePath) && lstatSync(target.absolutePath).isFile()
        ? target.absolutePath
        : null;
    } catch {
      return null;
    }
  };

  const savePastedImageBytes = (
    input: VaultSavePastedImageBytesInput,
  ): { src: string } | null => {
    const extension = PASTED_IMAGE_EXTENSIONS[input.mimeType.trim().toLowerCase()];
    if (!extension) return null;
    const data = input.bytes;
    if (
      data.length === 0 ||
      data.length > MAX_VAULT_PASTED_IMAGE_BYTES ||
      !isValidImageBytes(input.mimeType, data)
    ) {
      return null;
    }
    const note = getSafeVaultTarget(root, input.noteRelativePath);
    const directory = dirname(note.relativePath);
    const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
    const filename = `pasted-image-${timestamp}-${randomUUID()}.${extension}`;
    const mediaRelativePath =
      directory === "." ? `assets/${filename}` : `${directory}/assets/${filename}`;
    const target = getSafeVaultPath(root, mediaRelativePath);
    mkdirSync(dirname(target.absolutePath), { recursive: true });
    const revalidated = getSafeVaultPath(root, mediaRelativePath);
    writeFileSync(revalidated.absolutePath, data, { flag: "wx" });
    return { src: toRelativePath(dirname(note.absolutePath), revalidated.absolutePath) };
  };

  const savePastedImage = (input: VaultSavePastedImageInput): { src: string } | null => {
    const extension = PASTED_IMAGE_EXTENSIONS[input.mimeType.trim().toLowerCase()];
    if (
      !extension ||
      typeof input.base64 !== "string" ||
      input.base64.length === 0 ||
      input.base64.length > MAX_VAULT_PASTED_IMAGE_BASE64_CHARS
    ) {
      return null;
    }
    const normalizedBase64 = input.base64.replace(/\s/g, "");
    if (
      !normalizedBase64 ||
      normalizedBase64.length > MAX_VAULT_PASTED_IMAGE_BASE64_CHARS ||
      normalizedBase64.length % 4 !== 0 ||
      !new RegExp("^[A-Za-z0-9+/]*={0,2}$").test(normalizedBase64)
    ) {
      return null;
    }
    let data: Buffer;
    try {
      data = Buffer.from(normalizedBase64, "base64");
    } catch {
      return null;
    }
    return savePastedImageBytes({
      noteRelativePath: input.noteRelativePath,
      mimeType: input.mimeType,
      bytes: data,
    });
  };

  const importImageBytes = (input: VaultImportImageBytesInput): VaultImportImageResult => {
    const folderPath = typeof input.folderPath === "string" ? input.folderPath : "";
    const folder = getSafeVaultFolderTarget(root, folderPath);
    if (!existsSync(folder.absolutePath) || !lstatSync(folder.absolutePath).isDirectory()) {
      throw new Error("目标文件夹不存在");
    }
    const fileName = basename(input.fileName.trim());
    if (!fileName || fileName.includes("\0")) {
      throw new Error("仅支持导入受支持的图片文件");
    }
    if (isHiddenVaultEntryName(fileName) || getVaultFileKind(fileName) !== "image") {
      throw new Error("仅支持导入受支持的图片文件");
    }
    if (input.bytes.length <= 0) {
      throw new Error("图片文件为空");
    }
    if (input.bytes.length > MAX_VAULT_IMPORT_IMAGE_BYTES) {
      throw new Error(
        `图片超过 ${Math.round(MAX_VAULT_IMPORT_IMAGE_BYTES / 1024 / 1024)} MB 导入上限`,
      );
    }
    if (!matchesVaultImageSignature(fileName, input.bytes)) {
      throw new Error("图片内容与扩展名不匹配");
    }

    for (let sequence = 1; sequence <= Number.MAX_SAFE_INTEGER; sequence += 1) {
      const candidateName = deduplicatedFileName(fileName, sequence);
      const relativePath = folder.relativePath
        ? `${folder.relativePath}/${candidateName}`
        : candidateName;
      const target = getSafeVaultFileTarget(root, relativePath);
      if (existsSync(target.absolutePath)) continue;
      try {
        writeFileSync(target.absolutePath, input.bytes, { flag: "wx" });
        return { relativePath: target.relativePath, name: candidateName };
      } catch (error) {
        if (error && typeof error === "object" && "code" in error && error.code === "EEXIST") {
          continue;
        }
        throw error;
      }
    }
    throw new Error("Vault 无法为导入图片分配文件名");
  };

  const importImage = (input: VaultImportImageInput): VaultImportImageResult => {
    const sourcePath = input.sourcePath;
    if (typeof sourcePath !== "string" || !sourcePath.trim() || sourcePath.includes("\0")) {
      throw new Error("图片来源路径非法");
    }
    const sourceStats = statSync(sourcePath);
    if (!sourceStats.isFile()) throw new Error("只能导入文件");
    if (sourceStats.size <= 0) throw new Error("图片文件为空");
    if (sourceStats.size > MAX_VAULT_IMPORT_IMAGE_BYTES) {
      throw new Error(
        `图片超过 ${Math.round(MAX_VAULT_IMPORT_IMAGE_BYTES / 1024 / 1024)} MB 导入上限`,
      );
    }
    const fileName = basename(sourcePath);
    if (isHiddenVaultEntryName(fileName) || getVaultFileKind(fileName) !== "image") {
      throw new Error("仅支持导入受支持的图片文件");
    }
    const bytes = readFileSync(sourcePath);
    return importImageBytes({
      folderPath: input.folderPath,
      fileName,
      bytes,
    });
  };

  const writeFile = (input: VaultWriteInput): VaultWriteResult => {
    if (Buffer.byteLength(input.content, "utf-8") > MAX_VAULT_FILE_BYTES) {
      throw new Error("Vault 写入内容超过 2 MB 限制");
    }
    const target = getSafeVaultTarget(root, input.relativePath);
    const exists = existsSync(target.absolutePath);
    if (exists) {
      const current = readFile(target.relativePath);
      if (input.createOnly) throw new Error(`Vault 文件已存在: ${target.relativePath}`);
      if (input.expectedSha256 && input.expectedSha256 !== current.sha256) {
        return {
          ok: false,
          reason: "conflict",
          currentSha256: current.sha256,
          currentModifiedAt: current.modifiedAt,
        };
      }
    } else if (input.expectedSha256) {
      throw new Error("Vault 文件已不存在，无法按预期版本写入");
    }

    mkdirSync(dirname(target.absolutePath), { recursive: true });
    const revalidated = getSafeVaultTarget(root, target.relativePath);
    writeTextFileAtomic(revalidated.absolutePath, input.content);
    const result = readFile(revalidated.relativePath);
    return {
      ok: true,
      relativePath: result.relativePath,
      sha256: result.sha256,
      modifiedAt: result.modifiedAt,
    };
  };

  const createUntitledNote = (
    inboxPath: string,
    content = "",
    now = new Date(),
  ): VaultWriteResult => {
    if (Buffer.byteLength(content, "utf-8") > MAX_VAULT_FILE_BYTES) {
      throw new Error("Vault 写入内容超过 2 MB 限制");
    }
    const normalizedInboxPath = normalizeInboxFolderPath(inboxPath);

    for (let sequence = 1; sequence <= Number.MAX_SAFE_INTEGER; sequence += 1) {
      const filename = untitledNoteFilename(now, sequence);
      const candidatePath = normalizedInboxPath ? `${normalizedInboxPath}/${filename}` : filename;
      const target = getSafeVaultTarget(root, candidatePath);
      mkdirSync(dirname(target.absolutePath), { recursive: true });
      const revalidated = getSafeVaultTarget(root, target.relativePath);
      if (!createFileExclusively(revalidated.absolutePath, content)) continue;
      const result = readFile(revalidated.relativePath);
      return {
        ok: true,
        relativePath: result.relativePath,
        sha256: result.sha256,
        modifiedAt: result.modifiedAt,
      };
    }

    throw new Error("Vault 无法分配未命名笔记文件名");
  };

  const createUntitledNoteInFolder = (
    folderPath: string,
    content = "",
    now = new Date(),
  ): VaultWriteResult => {
    if (Buffer.byteLength(content, "utf-8") > MAX_VAULT_FILE_BYTES) {
      throw new Error("Vault 写入内容超过 2 MB 限制");
    }
    const folder = getSafeVaultFolderTarget(root, folderPath);
    if (!existsSync(folder.absolutePath) || !lstatSync(folder.absolutePath).isDirectory()) {
      throw new Error("目标 Vault 文件夹不存在");
    }

    for (let sequence = 1; sequence <= Number.MAX_SAFE_INTEGER; sequence += 1) {
      const relativePath = folder.relativePath
        ? `${folder.relativePath}/${untitledNoteFilename(now, sequence)}`
        : untitledNoteFilename(now, sequence);
      const target = getSafeVaultTarget(root, relativePath);
      if (!createFileExclusively(target.absolutePath, content)) continue;
      const result = readFile(target.relativePath);
      return {
        ok: true,
        relativePath: result.relativePath,
        sha256: result.sha256,
        modifiedAt: result.modifiedAt,
      };
    }

    throw new Error("Vault 无法分配未命名笔记文件名");
  };

  const createFolder = (relativePath: string): void => {
    const target = getSafeVaultFolderTarget(root, relativePath);
    if (!target.relativePath) throw new Error("不能创建 Vault 根文件夹");
    if (existsSync(target.absolutePath)) throw new Error("同名文件或文件夹已存在");

    const parent = dirname(target.absolutePath);
    if (!existsSync(parent) || !lstatSync(parent).isDirectory()) {
      throw new Error("目标 Vault 父文件夹不存在");
    }
    const revalidated = getSafeVaultFolderTarget(root, target.relativePath);
    try {
      mkdirSync(revalidated.absolutePath);
    } catch (error) {
      if (error && typeof error === "object" && "code" in error && error.code === "EEXIST") {
        throw new Error("同名文件或文件夹已存在");
      }
      throw error;
    }
  };

  const renameFile = (input: VaultRenameInput): VaultReadResult => {
    const source = getSafeVaultTarget(root, input.relativePath);
    const current = readFile(source.relativePath);
    if (input.expectedSha256 && input.expectedSha256 !== current.sha256) {
      throw new Error("文件已在外部修改，请刷新后再重命名");
    }

    const requestedName = input.name.trim();
    if (
      !requestedName ||
      requestedName.includes("/") ||
      requestedName.includes("\\") ||
      requestedName.includes("\0")
    ) {
      throw new Error("文件名不能为空且不能包含路径分隔符");
    }
    const filename = requestedName.toLowerCase().endsWith(".md")
      ? requestedName
      : `${requestedName}.md`;
    const parentPath = source.relativePath.includes("/")
      ? source.relativePath.slice(0, source.relativePath.lastIndexOf("/"))
      : "";
    const target = getSafeVaultTarget(root, parentPath ? `${parentPath}/${filename}` : filename);
    if (target.relativePath === source.relativePath) return current;
    if (existsSync(target.absolutePath)) throw new Error("同名 Markdown 文件已存在");

    mkdirSync(dirname(target.absolutePath), { recursive: true });
    const revalidatedTarget = getSafeVaultTarget(root, target.relativePath);
    renameSync(source.absolutePath, revalidatedTarget.absolutePath);
    return readFile(revalidatedTarget.relativePath);
  };

  const deleteFile = (input: VaultDeleteInput): void => {
    const fileKind = getVaultFileKind(input.relativePath);
    if (fileKind === null) {
      throw new Error("Vault 仅支持删除 Markdown 笔记与受支持的图片");
    }
    const target = getSafeVaultEntryTarget(root, input.relativePath);
    if (!existsSync(target.absolutePath)) {
      throw new Error(`Vault 文件不存在: ${target.relativePath}`);
    }
    const stats = lstatSync(target.absolutePath);
    if (!stats.isFile()) throw new Error("Vault 目标不是普通文件");
    if (input.expectedSha256) {
      if (fileKind === "markdown" && stats.size > MAX_VAULT_FILE_BYTES) {
        throw new Error("Vault 文件超过 2 MB 校验上限");
      }
      if (fileKind !== "markdown" && stats.size > MAX_VAULT_IMPORT_IMAGE_BYTES) {
        throw new Error(
          `图片超过 ${Math.round(MAX_VAULT_IMPORT_IMAGE_BYTES / 1024 / 1024)} MB 校验上限`,
        );
      }
      const currentSha256 =
        fileKind === "markdown"
          ? readFile(target.relativePath).sha256
          : createHash("sha256").update(readFileSync(target.absolutePath)).digest("hex");
      if (input.expectedSha256 !== currentSha256) {
        throw new Error("文件已在外部修改，请刷新后再删除");
      }
    }

    const revalidated = getSafeVaultEntryTarget(root, target.relativePath);
    const revalidatedStats = lstatSync(revalidated.absolutePath);
    if (!revalidatedStats.isFile()) throw new Error("Vault 目标不是普通文件");
    unlinkSync(revalidated.absolutePath);
  };

  return {
    rootPath: root,
    listFiles,
    readFile,
    searchNotes,
    resolveMedia,
    resolveImage,
    importImage,
    importImageBytes,
    savePastedImage,
    savePastedImageBytes,
    writeFile,
    createUntitledNote,
    createUntitledNoteInFolder,
    createFolder,
    renameFile,
    deleteFile,
  };
}

function computeVaultId(rootPath: string): string {
  return createHash("sha256").update(rootPath, "utf-8").digest("hex");
}

function vaultSummaryFromConfig(config: VaultConfig): VaultSummary {
  return {
    vaultId: computeVaultId(config.rootPath),
    displayName: config.displayName,
    inboxPath: config.inboxPath,
    allowAgentWrites: config.allowAgentWrites,
    configuredAt: config.configuredAt,
  };
}

function parseVaultConfig(value: unknown, requireAvailableRoot = true): VaultConfig | null {
  if (!value || typeof value !== "object") return null;
  const config = value as Record<string, unknown>;
  if (
    typeof config.rootPath !== "string" ||
    typeof config.displayName !== "string" ||
    typeof config.inboxPath !== "string" ||
    typeof config.allowAgentWrites !== "boolean" ||
    typeof config.configuredAt !== "number"
  ) {
    return null;
  }
  try {
    if (!requireAvailableRoot && (!isAbsolute(config.rootPath) || config.rootPath.includes("\0"))) {
      return null;
    }
    const rootPath = requireAvailableRoot
      ? assertVaultRoot(config.rootPath)
      : resolve(config.rootPath);
    return {
      rootPath,
      displayName: config.displayName,
      inboxPath: normalizeInboxFolderPath(config.inboxPath),
      allowAgentWrites: config.allowAgentWrites,
      configuredAt: config.configuredAt,
    };
  } catch {
    return null;
  }
}

export interface VaultService {
  readonly configPath: string;
  readonly defaultVaultDir: string;
  readonly getConfig: () => VaultConfig | null;
  readonly getWatcherRootPath: () => string | null;
  readonly getSummary: () => VaultSummary | null;
  readonly configureVault: (rootPath: string, options?: VaultConfigureOptions) => VaultSummary;
  readonly updateConfig: (options: VaultConfigureOptions) => VaultSummary;
  readonly disconnectVault: () => void;
  readonly selectDefaultVault: () => VaultSummary;
  readonly authorizeDiscoveredVault: (
    rootPath: string,
    options?: VaultConfigureOptions,
  ) => VaultSummary;
  readonly discoverObsidianVaultCandidates: () => VaultCandidate[];
  readonly discoverVaultCandidates: () => VaultCandidate[];
  readonly getFileSystem: () => VaultFileSystem;
  readonly createUntitledVaultFile: () => VaultWriteResult;
  readonly createUntitledVaultFileInFolder: (folderPath: string) => VaultWriteResult;
  readonly createVaultFolder: (relativePath: string) => void;
  readonly setUserContext: (sessionId: string, focus: VaultFocus | null) => void;
  readonly getUserContext: (sessionId: string) => VaultUserContextSnapshot | null;
  readonly clearUserContext: (sessionId: string) => void;
  readonly getLatestUserContext: () => VaultUserContextSnapshot | null;
}

export function createVaultService(options: {
  readonly stateDir: string;
  readonly obsidianConfigPaths?: ReadonlyArray<string>;
  readonly onConfigChanged?: () => void;
}): VaultService {
  const baseDir = resolve(options.stateDir);
  const configPath = join(baseDir, "vault-config.json");
  const defaultVaultDir = join(baseDir, "vault");
  const focusBySession = new Map<string, VaultUserContextSnapshot>();
  let lastFocusedSessionId: string | null = null;

  const defaultObsidianConfigPaths = (): ReadonlyArray<string> => {
    if (options.obsidianConfigPaths) return options.obsidianConfigPaths;
    if (platform() === "darwin") {
      return [join(homedir(), "Library", "Application Support", "obsidian", "obsidian.json")];
    }
    if (platform() === "win32") {
      return [
        join(
          process.env.APPDATA ?? join(homedir(), "AppData", "Roaming"),
          "obsidian",
          "obsidian.json",
        ),
      ];
    }
    return [
      join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "obsidian", "obsidian.json"),
    ];
  };

  const getConfig = (): VaultConfig | null => {
    return parseVaultConfig(readJsonFileSafe<unknown>(configPath), true);
  };

  const getWatcherRootPath = (): string | null => {
    return parseVaultConfig(readJsonFileSafe<unknown>(configPath), false)?.rootPath ?? null;
  };

  const getSummary = (): VaultSummary | null => {
    const config = getConfig();
    return config ? vaultSummaryFromConfig(config) : null;
  };

  const configureVault = (rootPath: string, opts: VaultConfigureOptions = {}): VaultSummary => {
    const root = assertVaultRoot(rootPath);
    const current = getConfig();
    if (
      current !== null &&
      current.rootPath === root &&
      opts.inboxPath === undefined &&
      opts.allowAgentWrites === undefined
    ) {
      return vaultSummaryFromConfig(current);
    }
    const inboxPath = opts.inboxPath !== undefined ? opts.inboxPath.trim() : current?.inboxPath ?? "小瞳 Work Inbox";
    const normalizedInboxPath = normalizeInboxFolderPath(inboxPath);
    const isManagedRoot = existsSync(defaultVaultDir) && root === realpathSync(defaultVaultDir);
    const allowAgentWrites =
      opts.allowAgentWrites !== undefined
        ? opts.allowAgentWrites === true
        : current?.rootPath === root
          ? current.allowAgentWrites
          : false;
    const config: VaultConfig = {
      rootPath: root,
      displayName: isManagedRoot ? "小瞳 Work Vault" : basename(root) || "Vault",
      inboxPath: normalizedInboxPath,
      allowAgentWrites,
      configuredAt: Date.now(),
    };
    writeJsonFileAtomic(configPath, config);
    options.onConfigChanged?.();
    return vaultSummaryFromConfig(config);
  };

  const updateConfig = (opts: VaultConfigureOptions): VaultSummary => {
    const current = getConfig();
    if (!current) throw new Error("尚未选择 Vault");
    return configureVault(current.rootPath, {
      inboxPath: opts.inboxPath ?? current.inboxPath,
      allowAgentWrites:
        opts.allowAgentWrites !== undefined ? opts.allowAgentWrites : current.allowAgentWrites,
    });
  };

  const disconnectVault = (): void => {
    focusBySession.clear();
    lastFocusedSessionId = null;
    for (const path of [configPath, `${configPath}.tmp`, `${configPath}.bak`]) {
      if (existsSync(path)) {
        try {
          unlinkSync(path);
        } catch {}
      }
    }
    options.onConfigChanged?.();
  };

  const selectDefaultVault = (): VaultSummary => {
    mkdirSync(defaultVaultDir, { recursive: true });
    return configureVault(defaultVaultDir, {
      inboxPath: "小瞳 Work Inbox",
      allowAgentWrites: false,
    });
  };

  const discoverObsidianVaultCandidates = (): VaultCandidate[] => {
    let managedRoot: string | null = null;
    try {
      managedRoot = existsSync(defaultVaultDir) ? assertVaultRoot(defaultVaultDir) : null;
    } catch {
      managedRoot = null;
    }
    const candidates = new Map<string, VaultCandidate>();
    for (const obsidianConfigPath of defaultObsidianConfigPaths()) {
      try {
        const raw = JSON.parse(readFileSync(obsidianConfigPath, "utf-8")) as {
          vaults?: Record<string, { path?: unknown }>;
        };
        for (const vault of Object.values(raw.vaults ?? {})) {
          if (typeof vault.path !== "string" || !vault.path) continue;
          try {
            const root = assertVaultRoot(vault.path);
            if (root === managedRoot) continue;
            candidates.set(root, {
              path: root,
              displayName: basename(root) || "Vault",
              isObsidianVault: existsSync(join(root, ".obsidian")),
              isPromaManaged: false,
            });
          } catch {}
        }
      } catch {}
    }
    return [...candidates.values()].sort((left, right) =>
      left.displayName.localeCompare(right.displayName),
    );
  };

  const discoverVaultCandidates = (): VaultCandidate[] => {
    let managedRoot: string | null = null;
    try {
      managedRoot = existsSync(defaultVaultDir) ? assertVaultRoot(defaultVaultDir) : null;
    } catch {
      managedRoot = null;
    }
    const candidates: VaultCandidate[] = managedRoot
      ? [
          {
            path: managedRoot,
            displayName: "小瞳 Work Vault",
            isObsidianVault: existsSync(join(managedRoot, ".obsidian")),
            isPromaManaged: true,
          },
        ]
      : [];
    return [...candidates, ...discoverObsidianVaultCandidates()];
  };

  const authorizeDiscoveredVault = (
    rootPath: string,
    opts: VaultConfigureOptions = {},
  ): VaultSummary => {
    const candidate = discoverVaultCandidates().find((item) => item.path === rootPath);
    if (!candidate) {
      throw new Error("Vault 候选已失效，请通过系统文件夹选择器重新授权");
    }
    return configureVault(candidate.path, opts);
  };

  const getFileSystem = (): VaultFileSystem => {
    const config = getConfig();
    if (!config) throw new Error("尚未选择 Vault");
    return createVaultFileSystem(config.rootPath);
  };

  const setUserContext = (sessionId: string, focus: VaultFocus | null): void => {
    if (!sessionId) return;
    if (!focus) {
      focusBySession.delete(sessionId);
      if (lastFocusedSessionId === sessionId) lastFocusedSessionId = null;
      return;
    }
    const config = getConfig();
    if (!config) {
      focusBySession.delete(sessionId);
      return;
    }
    const previous = focusBySession.get(sessionId);
    if (previous && focus.sequence < previous.focus.sequence) return;
    if (focusBySession.has(sessionId)) {
      focusBySession.delete(sessionId);
    } else if (focusBySession.size >= 128) {
      const oldest = focusBySession.keys().next().value;
      if (oldest !== undefined) focusBySession.delete(oldest);
    }
    focusBySession.set(sessionId, {
      rootPath: config.rootPath,
      displayName: config.displayName,
      focus: normalizeVaultFocus(config.rootPath, focus),
      openedAt: Date.now(),
    });
    lastFocusedSessionId = sessionId;
  };

  const getUserContext = (sessionId: string): VaultUserContextSnapshot | null => {
    const context = focusBySession.get(sessionId);
    if (!context) return null;
    const config = getConfig();
    if (!config || config.rootPath !== context.rootPath) {
      focusBySession.delete(sessionId);
      return null;
    }
    try {
      return {
        ...context,
        focus: normalizeVaultFocus(context.rootPath, context.focus),
        displayName: config.displayName,
      };
    } catch {
      focusBySession.delete(sessionId);
      return null;
    }
  };

  const clearUserContext = (sessionId: string): void => {
    focusBySession.delete(sessionId);
    if (lastFocusedSessionId === sessionId) lastFocusedSessionId = null;
  };

  const getLatestUserContext = (): VaultUserContextSnapshot | null => {
    if (lastFocusedSessionId) {
      const ctx = getUserContext(lastFocusedSessionId);
      if (ctx) return ctx;
    }
    for (const sessionId of focusBySession.keys()) {
      const ctx = getUserContext(sessionId);
      if (ctx) return ctx;
    }
    return null;
  };

  return {
    configPath,
    defaultVaultDir,
    getConfig,
    getWatcherRootPath,
    getSummary,
    configureVault,
    updateConfig,
    disconnectVault,
    selectDefaultVault,
    authorizeDiscoveredVault,
    discoverObsidianVaultCandidates,
    discoverVaultCandidates,
    getFileSystem,
    createUntitledVaultFile: () => {
      const config = getConfig();
      if (!config) throw new Error("尚未选择 Vault");
      return createVaultFileSystem(config.rootPath).createUntitledNote(config.inboxPath);
    },
    createUntitledVaultFileInFolder: (folderPath) => {
      const config = getConfig();
      if (!config) throw new Error("尚未选择 Vault");
      return createVaultFileSystem(config.rootPath).createUntitledNoteInFolder(folderPath);
    },
    createVaultFolder: (relativePath) => {
      const config = getConfig();
      if (!config) throw new Error("尚未选择 Vault");
      createVaultFileSystem(config.rootPath).createFolder(relativePath);
    },
    setUserContext,
    getUserContext,
    clearUserContext,
    getLatestUserContext,
  };
}
