// @effect-diagnostics nodeBuiltinImport:off extendsNativeError:off
import { createHash, randomBytes } from "node:crypto";
import { constants } from "node:fs";
import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, parse as parsePath, relative, resolve } from "node:path";
import { createInflateRaw } from "node:zlib";
import {
  deriveStableSkillSlug,
  isValidSkillSlug,
  isWindowsReservedSkillSegment,
  parseSkillFrontmatter,
  parseSkillFrontmatterLenient,
  rewriteSkillFrontmatterName,
  type SkillImportCandidate,
  type SkillImportCandidateAction,
  type SkillImportConflictInfo,
  type SkillImportConflictPolicy,
  type SkillImportEncoding,
  type SkillImportItemReport,
  type SkillImportOriginKind,
  type SkillImportPreviewResult,
  type SkillImportReport,
  type SkillImportSourceKind,
  type SkillImportSourceMeta,
  type SkillSummary,
} from "@t3tools/shared/xtworkSkills";
import {
  SKILL_GROUP_DEPTH,
  allocateFreshPersonalSlug,
  buildStableSkillId,
  findSkillManifestFilename,
  isPathStrictlyInsideDir,
  readJsonFileSafe,
  scanSkillDirectory,
} from "./skillsCatalog.ts";

export const IMPORT_SCAN_MAX_DEPTH = 5;
export const MAX_ARCHIVE_COMPRESSED_BYTES = 50 * 1024 * 1024;
export const MAX_ARCHIVE_ENTRY_BYTES = 20 * 1024 * 1024;
export const MAX_ARCHIVE_TOTAL_UNCOMPRESSED_BYTES = 150 * 1024 * 1024;
export const MAX_ARCHIVE_ENTRIES = 2000;
export const MAX_ARCHIVE_EXPANSION_RATIO = 100;

const IGNORED_SCAN_DIRS = new Set([".git", "node_modules", "__MACOSX", "dist"]);
const ALLOWED_ARCHIVE_EXTENSIONS = new Set([".zip", ".skill"]);
const EOCD_SIGNATURE = 0x06054b50;
const CD_SIGNATURE = 0x02014b50;
const LFH_SIGNATURE = 0x04034b50;
const ZIP64_EOCD_LOCATOR_SIGNATURE = 0x07064b50;

export type SkillImportErrorCode =
  | "INVALID_REQUEST"
  | "SECURITY_BLOCKED"
  | "PATH_TRAVERSAL"
  | "SYMLINK_BLOCKED"
  | "UNC_OR_DEVICE_BLOCKED"
  | "ZIP_SLIP_BLOCKED"
  | "ZIP_SYMLINK_BLOCKED"
  | "ZIP_BOMB_LIMIT"
  | "INVALID_ARCHIVE"
  | "PREVIEW_DRIFTED"
  | "IO_ERROR";

export class SkillImportError extends Error {
  readonly code: SkillImportErrorCode;
  readonly status: number;

  constructor(code: SkillImportErrorCode, message: string, status = 400) {
    super(message);
    this.name = "SkillImportError";
    this.code = code;
    this.status = status;
  }
}

export interface UploadedArchiveInput {
  readonly name: string;
  readonly bytes: Uint8Array;
}

export interface SkillImportSourceRequest {
  readonly sourceKind: SkillImportSourceKind;
  readonly directoryPath?: string | undefined;
  readonly directoryPaths?: readonly string[] | undefined;
  readonly archivePaths?: readonly string[] | undefined;
  readonly archives?: readonly UploadedArchiveInput[] | undefined;
  readonly legacySourceDir?: string | undefined;
  readonly conflictPolicy?: SkillImportConflictPolicy | undefined;
  readonly preserveLegacyDisabledState?: boolean | undefined;
}

export interface SkillImportExecuteInput extends SkillImportSourceRequest {
  readonly expectedPreviewFingerprint: string;
  readonly selectedCandidateIds?: readonly string[] | undefined;
}

export interface SkillImportExecutionOutcome {
  readonly report: SkillImportReport;
  readonly newlyDisabledSkillIds: readonly string[];
  readonly importedAny: boolean;
}

interface ResolvedImportTarget {
  readonly action: SkillImportCandidateAction;
  readonly relativeDir: string;
  readonly targetDir?: string | undefined;
  readonly targetSkillId?: string | undefined;
  readonly targetRealDir?: string | undefined;
  readonly allowOverwrite: boolean;
  readonly error?: string | undefined;
}

interface InternalSkillCandidate {
  readonly publicCandidate: SkillImportCandidate;
  readonly normalizedMarkdown: string;
  readonly sourceDir: string;
  readonly resolvedTarget: ResolvedImportTarget;
}

interface InternalPreviewOutcome {
  readonly preview: SkillImportPreviewResult;
  readonly internalCandidates: readonly InternalSkillCandidate[];
  readonly cleanupDirs: readonly string[];
  readonly protectedInputPaths: readonly string[];
}

interface DecodedMarkdownResult {
  readonly ok: true;
  readonly text: string;
  readonly encoding: SkillImportEncoding;
  readonly warnings: readonly string[];
}

interface DecodedMarkdownFailure {
  readonly ok: false;
  readonly error: string;
}

function sha256Hex(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

function normalizePathForCompare(target: string): string {
  const resolved = resolve(target).replaceAll("\\", "/");
  const stripped = resolved.length > 1 ? resolved.replace(/\/+$/, "") : resolved;
  return process.platform === "win32" || process.platform === "darwin"
    ? stripped.toLowerCase()
    : stripped;
}

function isSameOrAncestorPath(ancestor: string, descendant: string): boolean {
  const normAncestor = normalizePathForCompare(ancestor);
  const normDescendant = normalizePathForCompare(descendant);
  if (normAncestor === normDescendant) return true;
  const prefix = normAncestor.endsWith("/") ? normAncestor : `${normAncestor}/`;
  return normDescendant.startsWith(prefix);
}

function arePathsOverlapping(pathA: string, pathB: string): boolean {
  return isSameOrAncestorPath(pathA, pathB) || isSameOrAncestorPath(pathB, pathA);
}

function formatFsError(error: unknown): string {
  if (error instanceof Error && error.message.length > 0) {
    return error.message;
  }
  return "文件系统访问失败";
}

function stripArchiveExtension(rawName: string): string {
  const base = basename(rawName.replaceAll("\\", "/")).trim();
  const stripped = base.replace(/\.(?:zip|skill)$/i, "").trim();
  if (stripped.length === 0 || stripped === "." || stripped === "..") {
    return "untitled-skill";
  }
  return stripped;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isUncOrDevicePath(rawPath: string): boolean {
  const trimmed = rawPath.trim();
  if (trimmed.length === 0) return true;
  if (trimmed.includes("\0")) return true;
  if (
    /^\\\\/.test(trimmed) ||
    /^\/\//.test(trimmed) ||
    /^\\\?\?/.test(trimmed) ||
    /^\/\?\?/.test(trimmed)
  ) {
    return true;
  }
  return false;
}

export function hasNtfsAlternateDataStream(rawPath: string): boolean {
  const normalized = rawPath.trim().replaceAll("\\", "/");
  const withoutDrive = /^[A-Za-z]:\//.test(normalized) ? normalized.slice(2) : normalized;
  return withoutDrive.includes(":");
}

export function hasUnsafeWindowsSegments(rawPath: string): boolean {
  const normalized = rawPath.replaceAll("\\", "/");
  const withoutDrive = /^[A-Za-z]:\//.test(normalized) ? normalized.slice(2) : normalized;
  const segments = withoutDrive.split("/").filter((segment) => segment.length > 0);
  return segments.some(
    (segment) =>
      segment === ".." ||
      segment.includes("\0") ||
      segment.includes(":") ||
      isWindowsReservedSkillSegment(segment),
  );
}

function isDarwinSystemRootAlias(prefix: string): boolean {
  if (process.platform !== "darwin") return false;
  return prefix === "/var" || prefix === "/tmp" || prefix === "/etc";
}

async function assertNoSymlinkInHierarchy(resolvedPath: string): Promise<void> {
  const parsed = parsePath(resolvedPath);
  const root = parsed.root;
  const remainder = resolvedPath.slice(root.length);
  const segments = remainder.split(/[\\/]+/).filter((segment) => segment.length > 0);

  let current = root;
  for (let index = 0; index < segments.length; index += 1) {
    current = join(current, segments[index]!);
    let info;
    try {
      info = await lstat(current);
    } catch {
      throw new SkillImportError("IO_ERROR", "指定的源路径不存在或不可访问。", 400);
    }
    const isLast = index === segments.length - 1;
    if (info.isSymbolicLink()) {
      if (!isLast && isDarwinSystemRootAlias(current)) {
        continue;
      }
      throw new SkillImportError(
        "SYMLINK_BLOCKED",
        "出于安全限制，不允许使用符号链接目录或文件作为导入源。",
        400,
      );
    }
  }
}

async function assertSafePersonalOutputDir(personalDir: string): Promise<string> {
  if (typeof personalDir !== "string" || personalDir.trim().length === 0) {
    throw new SkillImportError("INVALID_REQUEST", "个人技能目录路径无效。", 400);
  }
  const resolvedPersonalDir = resolve(personalDir);
  const parsed = parsePath(resolvedPersonalDir);
  const root = parsed.root;
  const remainder = resolvedPersonalDir.slice(root.length);
  const segments = remainder.split(/[\\/]+/).filter((segment) => segment.length > 0);

  let current = root;
  let missingFromIndex = -1;
  for (let index = 0; index < segments.length; index += 1) {
    current = join(current, segments[index]!);
    let info;
    try {
      info = await lstat(current);
    } catch (err) {
      if ((err as NodeJS.ErrnoException | null)?.code === "ENOENT") {
        missingFromIndex = index;
        break;
      }
      throw new SkillImportError("IO_ERROR", "无法校验个人技能目录路径。", 400);
    }
    const isLast = index === segments.length - 1;
    if (info.isSymbolicLink()) {
      if (!isLast && isDarwinSystemRootAlias(current)) {
        continue;
      }
      throw new SkillImportError(
        "SYMLINK_BLOCKED",
        "个人技能目录或其父目录为符号链接，出于安全限制已拒绝写入。",
        400,
      );
    }
    if (!info.isDirectory()) {
      throw new SkillImportError(
        "SYMLINK_BLOCKED",
        "个人技能目录路径包含非目录项，已拒绝写入。",
        400,
      );
    }
  }

  if (missingFromIndex !== -1) {
    let createPath = root;
    for (let i = 0; i < missingFromIndex; i += 1) {
      createPath = join(createPath, segments[i]!);
    }
    for (let i = missingFromIndex; i < segments.length; i += 1) {
      createPath = join(createPath, segments[i]!);
      try {
        await mkdir(createPath);
      } catch (err) {
        if ((err as NodeJS.ErrnoException | null)?.code !== "EEXIST") {
          throw err;
        }
      }
      const createdInfo = await lstat(createPath);
      if (createdInfo.isSymbolicLink() || !createdInfo.isDirectory()) {
        throw new SkillImportError(
          "SYMLINK_BLOCKED",
          "个人技能目录或其父目录为符号链接，出于安全限制已拒绝写入。",
          400,
        );
      }
    }
  }

  const finalInfo = await lstat(resolvedPersonalDir);
  if (finalInfo.isSymbolicLink() || !finalInfo.isDirectory()) {
    throw new SkillImportError(
      "SYMLINK_BLOCKED",
      "个人技能目录为符号链接或非目录，已拒绝写入。",
      400,
    );
  }
  return await realpath(resolvedPersonalDir);
}

export async function assertSafeLocalSourcePath(
  rawPath: string,
  expectedKind: "directory" | "file",
): Promise<string> {
  if (typeof rawPath !== "string" || rawPath.trim().length === 0) {
    throw new SkillImportError("INVALID_REQUEST", "源路径不能为空。", 400);
  }
  if (rawPath.includes("\0")) {
    throw new SkillImportError("PATH_TRAVERSAL", "源路径包含非法空字符。", 400);
  }
  if (isUncOrDevicePath(rawPath)) {
    throw new SkillImportError(
      "UNC_OR_DEVICE_BLOCKED",
      "不支持从 UNC 网络共享路径或 Windows 设备路径直接导入，请先复制到本机目录。",
      400,
    );
  }
  if (hasNtfsAlternateDataStream(rawPath)) {
    throw new SkillImportError(
      "UNC_OR_DEVICE_BLOCKED",
      "不支持包含 NTFS 备用数据流（:）的路径。",
      400,
    );
  }
  if (hasUnsafeWindowsSegments(rawPath)) {
    throw new SkillImportError(
      "PATH_TRAVERSAL",
      "源路径包含非法片段、上级目录跳转或 Windows 保留设备名。",
      400,
    );
  }
  if (/^\s/.test(rawPath) || !isAbsolute(rawPath)) {
    throw new SkillImportError("PATH_TRAVERSAL", "导入源路径必须为绝对路径。", 400);
  }

  const resolved = resolve(rawPath);
  let targetLstat;
  try {
    targetLstat = await lstat(resolved);
  } catch {
    throw new SkillImportError("IO_ERROR", `找不到指定路径：${rawPath}`, 400);
  }
  if (targetLstat.isSymbolicLink()) {
    throw new SkillImportError(
      "SYMLINK_BLOCKED",
      "出于安全限制，不支持从符号链接路径导入，请选择真实目录或文件。",
      400,
    );
  }
  await assertNoSymlinkInHierarchy(resolved);

  if (expectedKind === "directory" && !targetLstat.isDirectory()) {
    throw new SkillImportError("INVALID_REQUEST", "所选路径不是文件夹。", 400);
  }
  if (expectedKind === "file" && !targetLstat.isFile()) {
    throw new SkillImportError("INVALID_REQUEST", "所选路径不是有效文件。", 400);
  }
  return await realpath(resolved);
}

export function decodeSkillMarkdownBuffer(
  bytes: Uint8Array,
): DecodedMarkdownResult | DecodedMarkdownFailure {
  if (bytes.byteLength === 0) {
    return { ok: false, error: "SKILL.md 文件为空。" };
  }

  if (bytes.byteLength >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    try {
      const text = new TextDecoder("utf-16le", { fatal: true }).decode(bytes.subarray(2));
      return {
        ok: true,
        text,
        encoding: "utf-16le",
        warnings: ["源文件为 UTF-16LE 编码，导入时将转换为 UTF-8（不改动源文件）"],
      };
    } catch {
      return { ok: false, error: "无法按 UTF-16LE 解码 SKILL.md 文件。" };
    }
  }

  if (bytes.byteLength >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    try {
      const text = new TextDecoder("utf-16be", { fatal: true }).decode(bytes.subarray(2));
      return {
        ok: true,
        text,
        encoding: "utf-16be",
        warnings: ["源文件为 UTF-16BE 编码，导入时将转换为 UTF-8（不改动源文件）"],
      };
    } catch {
      return { ok: false, error: "无法按 UTF-16BE 解码 SKILL.md 文件。" };
    }
  }

  const hasUtf8Bom =
    bytes.byteLength >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    if (text.includes("\0")) {
      return { ok: false, error: "SKILL.md 包含二进制空字节，无法读取。" };
    }
    return {
      ok: true,
      text: hasUtf8Bom ? text : text,
      encoding: "utf-8",
      warnings: [],
    };
  } catch {
    for (let i = 0; i < bytes.byteLength; i += 1) {
      if (bytes[i] === 0) {
        return { ok: false, error: "SKILL.md 包含二进制空字节，无法读取。" };
      }
    }
    try {
      const text = new TextDecoder("gb18030", { fatal: true }).decode(bytes);
      return {
        ok: true,
        text,
        encoding: "gb18030",
        warnings: ["源文件为 GBK/GB18030 编码，导入时将转换为 UTF-8（不改动源文件）"],
      };
    } catch {
      return { ok: false, error: "无法识别 SKILL.md 文件编码（非 UTF-8/UTF-16/GB18030）。" };
    }
  }
}

function decodeZipFilename(bytes: Uint8Array, isUtf8Flag: boolean): string {
  if (isUtf8Flag) {
    return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    try {
      return new TextDecoder("gb18030", { fatal: false }).decode(bytes);
    } catch {
      return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
    }
  }
}

export function validateZipEntryPath(rawEntryName: string): string | null {
  if (typeof rawEntryName !== "string" || rawEntryName.length === 0) {
    throw new SkillImportError("ZIP_SLIP_BLOCKED", "压缩包包含空路径条目。", 400);
  }
  if (rawEntryName.includes("\0")) {
    throw new SkillImportError("ZIP_SLIP_BLOCKED", "压缩包条目路径包含非法空字符。", 400);
  }
  if (
    rawEntryName.startsWith("/") ||
    rawEntryName.startsWith("\\") ||
    /^[A-Za-z]:/.test(rawEntryName) ||
    isUncOrDevicePath(rawEntryName)
  ) {
    throw new SkillImportError(
      "ZIP_SLIP_BLOCKED",
      `压缩包包含危险的绝对路径或网络路径条目：${rawEntryName}`,
      400,
    );
  }

  const normalized = rawEntryName.replaceAll("\\", "/");
  const rawSegments = normalized.split("/");
  const cleanSegments: string[] = [];
  for (let i = 0; i < rawSegments.length; i += 1) {
    const seg = rawSegments[i]!;
    if (seg.length === 0) {
      if (i === rawSegments.length - 1) continue;
      continue;
    }
    if (seg === ".") continue;
    if (seg === "..") {
      throw new SkillImportError(
        "ZIP_SLIP_BLOCKED",
        `压缩包包含越界路径穿越条目：${rawEntryName}`,
        400,
      );
    }
    if (seg.includes(":")) {
      throw new SkillImportError(
        "ZIP_SLIP_BLOCKED",
        `压缩包条目包含非法字符（:）：${rawEntryName}`,
        400,
      );
    }
    if (isWindowsReservedSkillSegment(seg)) {
      throw new SkillImportError(
        "ZIP_SLIP_BLOCKED",
        `压缩包条目包含 Windows 保留名称或非法尾随字符：${rawEntryName}`,
        400,
      );
    }
    cleanSegments.push(seg);
  }

  if (cleanSegments.length === 0) return null;
  if (cleanSegments[0] === "__MACOSX") return null;
  return cleanSegments.join("/");
}

async function inflateEntryBounded(
  compressedData: Uint8Array,
  maxEntryBytes: number,
  remainingTotalBytes: number,
): Promise<Buffer> {
  return await new Promise<Buffer>((resolvePromise, rejectPromise) => {
    const inflater = createInflateRaw();
    const chunks: Buffer[] = [];
    let totalWritten = 0;
    let settled = false;

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      inflater.destroy();
      rejectPromise(err);
    };

    inflater.on("data", (chunk: Buffer) => {
      totalWritten += chunk.byteLength;
      if (totalWritten > maxEntryBytes) {
        fail(
          new SkillImportError(
            "ZIP_BOMB_LIMIT",
            "压缩包内单个文件解压体积超过 20 MB 上限，已拦截。",
            400,
          ),
        );
        return;
      }
      if (totalWritten > remainingTotalBytes) {
        fail(
          new SkillImportError(
            "ZIP_BOMB_LIMIT",
            "压缩包解压总体积超过 150 MB 上限，已拦截。",
            400,
          ),
        );
        return;
      }
      if (
        totalWritten > 1024 &&
        compressedData.byteLength > 0 &&
        totalWritten / compressedData.byteLength > MAX_ARCHIVE_EXPANSION_RATIO
      ) {
        fail(
          new SkillImportError(
            "ZIP_BOMB_LIMIT",
            "压缩包解压膨胀比超过 100 倍安全上限，已拦截。",
            400,
          ),
        );
        return;
      }
      chunks.push(chunk);
    });

    inflater.on("error", () => {
      fail(new SkillImportError("INVALID_ARCHIVE", "压缩包数据损坏，无法解压。", 400));
    });

    inflater.on("end", () => {
      if (settled) return;
      settled = true;
      resolvePromise(Buffer.concat(chunks, totalWritten));
    });

    inflater.end(compressedData);
  });
}

function findZipEocdOffset(buffer: Buffer): number {
  const minOffset = Math.max(0, buffer.byteLength - 65557);
  for (let offset = buffer.byteLength - 22; offset >= minOffset; offset -= 1) {
    if (buffer.readUInt32LE(offset) === EOCD_SIGNATURE) {
      const commentLen = buffer.readUInt16LE(offset + 20);
      if (offset + 22 + commentLen === buffer.byteLength) {
        return offset;
      }
    }
  }
  return -1;
}

interface ParsedZipArchiveEntry {
  readonly safeRelPath: string;
  readonly isDirectory: boolean;
  readonly compressionMethod: number;
  readonly compressedSize: number;
  readonly uncompressedSize: number;
  readonly localHeaderOffset: number;
}

export async function extractArchiveToPrivateTempDir(
  archiveName: string,
  rawBytes: Uint8Array,
): Promise<{
  readonly tempDir: string;
  readonly scanRoot: string;
  readonly rootFallbackName: string;
}> {
  const ext = extname(archiveName).toLowerCase();
  if (!ALLOWED_ARCHIVE_EXTENSIONS.has(ext)) {
    throw new SkillImportError(
      "INVALID_ARCHIVE",
      `仅支持 .zip 与 .skill 格式归档包（当前：${archiveName}）。`,
      400,
    );
  }
  if (rawBytes.byteLength === 0) {
    throw new SkillImportError("INVALID_ARCHIVE", "压缩包为空，无法解压。", 400);
  }
  if (rawBytes.byteLength > MAX_ARCHIVE_COMPRESSED_BYTES) {
    throw new SkillImportError(
      "ZIP_BOMB_LIMIT",
      "单个压缩包体积超过 50 MB 上限，已拒绝解压。",
      413,
    );
  }

  const buffer = Buffer.isBuffer(rawBytes)
    ? rawBytes
    : Buffer.from(rawBytes.buffer, rawBytes.byteOffset, rawBytes.byteLength);

  const eocdOffset = findZipEocdOffset(buffer);
  if (eocdOffset === -1) {
    throw new SkillImportError("INVALID_ARCHIVE", "无效的 ZIP/.skill 归档包结构。", 400);
  }

  if (eocdOffset >= 20 && buffer.readUInt32LE(eocdOffset - 20) === ZIP64_EOCD_LOCATOR_SIGNATURE) {
    throw new SkillImportError("ZIP_BOMB_LIMIT", "不支持 ZIP64 超大压缩包。", 400);
  }

  const diskNumber = buffer.readUInt16LE(eocdOffset + 4);
  const cdDiskNumber = buffer.readUInt16LE(eocdOffset + 6);
  const totalEntries = buffer.readUInt16LE(eocdOffset + 10);
  const cdSize = buffer.readUInt32LE(eocdOffset + 12);
  const cdOffset = buffer.readUInt32LE(eocdOffset + 16);

  if (
    diskNumber !== 0 ||
    cdDiskNumber !== 0 ||
    totalEntries === 0xffff ||
    cdSize === 0xffffffff ||
    cdOffset === 0xffffffff
  ) {
    throw new SkillImportError("INVALID_ARCHIVE", "不支持分卷或 ZIP64 归档包。", 400);
  }

  if (totalEntries > MAX_ARCHIVE_ENTRIES) {
    throw new SkillImportError(
      "ZIP_BOMB_LIMIT",
      `压缩包条目数超过 ${MAX_ARCHIVE_ENTRIES} 安全上限，已拦截。`,
      400,
    );
  }

  if (cdOffset + cdSize > eocdOffset) {
    throw new SkillImportError("INVALID_ARCHIVE", "压缩包目录索引越界或已损坏。", 400);
  }

  const parsedEntries: ParsedZipArchiveEntry[] = [];
  const seenPaths = new Map<
    string,
    { readonly originalPath: string; readonly kind: "dir" | "file"; readonly explicit: boolean }
  >();

  let cursor = cdOffset;
  for (let entryIndex = 0; entryIndex < totalEntries; entryIndex += 1) {
    if (cursor + 46 > cdOffset + cdSize) {
      throw new SkillImportError("INVALID_ARCHIVE", "压缩包目录表提前结束。", 400);
    }
    if (buffer.readUInt32LE(cursor) !== CD_SIGNATURE) {
      throw new SkillImportError("INVALID_ARCHIVE", "压缩包目录表签名无效。", 400);
    }

    const versionMadeBy = buffer.readUInt16LE(cursor + 4);
    const flags = buffer.readUInt16LE(cursor + 8);
    const compressionMethod = buffer.readUInt16LE(cursor + 10);
    const compressedSize = buffer.readUInt32LE(cursor + 20);
    const uncompressedSize = buffer.readUInt32LE(cursor + 24);
    const fileNameLength = buffer.readUInt16LE(cursor + 28);
    const extraLength = buffer.readUInt16LE(cursor + 30);
    const commentLength = buffer.readUInt16LE(cursor + 32);
    const externalAttr = buffer.readUInt32LE(cursor + 38);
    const localHeaderOffset = buffer.readUInt32LE(cursor + 42);

    const headerEnd = cursor + 46 + fileNameLength + extraLength + commentLength;
    if (headerEnd > cdOffset + cdSize) {
      throw new SkillImportError("INVALID_ARCHIVE", "压缩包条目元信息越界。", 400);
    }

    if ((flags & 0x1) !== 0) {
      throw new SkillImportError("INVALID_ARCHIVE", "不支持导入加密压缩包。", 400);
    }

    const rawNameBytes = buffer.subarray(cursor + 46, cursor + 46 + fileNameLength);
    const rawEntryName = decodeZipFilename(rawNameBytes, (flags & 0x800) !== 0);
    cursor = headerEnd;

    const hostOs = versionMadeBy >> 8;
    const unixMode = (externalAttr >>> 16) & 0o170000;
    if (unixMode === 0o120000) {
      throw new SkillImportError(
        "ZIP_SYMLINK_BLOCKED",
        `压缩包包含符号链接条目，已拒绝：${rawEntryName}`,
        400,
      );
    }
    if (
      hostOs === 3 &&
      unixMode !== 0 &&
      unixMode !== 0o100000 &&
      unixMode !== 0o040000
    ) {
      throw new SkillImportError(
        "ZIP_SYMLINK_BLOCKED",
        `压缩包包含非普通文件/目录特殊条目，已拒绝：${rawEntryName}`,
        400,
      );
    }

    const safeRelPath = validateZipEntryPath(rawEntryName);
    if (safeRelPath === null) {
      continue;
    }

    const isDirectory =
      rawEntryName.endsWith("/") || rawEntryName.endsWith("\\") || unixMode === 0o040000;
    const segments = safeRelPath.split("/");
    for (let segIdx = 0; segIdx < segments.length - 1; segIdx += 1) {
      const origPrefix = segments.slice(0, segIdx + 1).join("/");
      const lowerPrefix = origPrefix.toLowerCase();
      const existing = seenPaths.get(lowerPrefix);
      if (existing !== undefined) {
        if (existing.kind === "file") {
          throw new SkillImportError(
            "INVALID_ARCHIVE",
            `压缩包内存在同名文件与目录冲突：「${existing.originalPath}」与「${origPrefix}」，已拒绝该压缩包。`,
            400,
          );
        }
        if (existing.originalPath !== origPrefix) {
          throw new SkillImportError(
            "INVALID_ARCHIVE",
            `压缩包内存在大小写路径冲突：「${existing.originalPath}」与「${origPrefix}」，已拒绝该压缩包。`,
            400,
          );
        }
      } else {
        seenPaths.set(lowerPrefix, { originalPath: origPrefix, kind: "dir", explicit: false });
      }
    }

    const lowerFullPath = safeRelPath.toLowerCase();
    const existingEntry = seenPaths.get(lowerFullPath);
    if (isDirectory) {
      if (existingEntry !== undefined) {
        if (existingEntry.kind === "file") {
          throw new SkillImportError(
            "INVALID_ARCHIVE",
            `压缩包内存在同名文件与目录冲突：「${existingEntry.originalPath}」与「${safeRelPath}」，已拒绝该压缩包。`,
            400,
          );
        }
        if (existingEntry.originalPath !== safeRelPath) {
          throw new SkillImportError(
            "INVALID_ARCHIVE",
            `压缩包内存在大小写路径冲突：「${existingEntry.originalPath}」与「${safeRelPath}」，已拒绝该压缩包。`,
            400,
          );
        }
        if (existingEntry.explicit) {
          throw new SkillImportError(
            "INVALID_ARCHIVE",
            `压缩包内存在重复目录条目：「${safeRelPath}」，已拒绝该压缩包。`,
            400,
          );
        }
      }
      seenPaths.set(lowerFullPath, { originalPath: safeRelPath, kind: "dir", explicit: true });
    } else {
      if (existingEntry !== undefined) {
        if (existingEntry.kind === "dir") {
          throw new SkillImportError(
            "INVALID_ARCHIVE",
            `压缩包内存在同名文件与目录冲突：「${existingEntry.originalPath}」与「${safeRelPath}」，已拒绝该压缩包。`,
            400,
          );
        }
        if (existingEntry.originalPath !== safeRelPath) {
          throw new SkillImportError(
            "INVALID_ARCHIVE",
            `压缩包内存在大小写路径冲突：「${existingEntry.originalPath}」与「${safeRelPath}」，已拒绝该压缩包。`,
            400,
          );
        }
        throw new SkillImportError(
          "INVALID_ARCHIVE",
          `压缩包内存在重复文件条目：「${safeRelPath}」，已拒绝该压缩包。`,
          400,
        );
      }
      seenPaths.set(lowerFullPath, { originalPath: safeRelPath, kind: "file", explicit: true });
    }

    parsedEntries.push({
      safeRelPath,
      isDirectory,
      compressionMethod,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
    });
  }

  const tempDir = await mkdtemp(join(tmpdir(), "xtwork-skill-import-"));
  let realTempDir: string | undefined;
  let succeeded = false;

  try {
    await chmod(tempDir, 0o700);
    realTempDir = await realpath(tempDir);
    let totalUncompressed = 0;

    for (const entry of parsedEntries) {
      const destPath = resolve(realTempDir, entry.safeRelPath);
      if (!isPathStrictlyInsideDir(realTempDir, destPath)) {
        throw new SkillImportError(
          "ZIP_SLIP_BLOCKED",
          `压缩包条目越界：${entry.safeRelPath}`,
          400,
        );
      }

      if (entry.isDirectory) {
        await mkdir(destPath, { recursive: true });
        continue;
      }

      if (entry.uncompressedSize > MAX_ARCHIVE_ENTRY_BYTES) {
        throw new SkillImportError(
          "ZIP_BOMB_LIMIT",
          `压缩包内文件「${entry.safeRelPath}」超过单条 20 MB 上限，已拦截。`,
          400,
        );
      }
      if (totalUncompressed + entry.uncompressedSize > MAX_ARCHIVE_TOTAL_UNCOMPRESSED_BYTES) {
        throw new SkillImportError(
          "ZIP_BOMB_LIMIT",
          "压缩包解压总体积超过 150 MB 上限，已拦截。",
          400,
        );
      }
      if (
        entry.compressionMethod === 8 &&
        entry.compressedSize > 0 &&
        entry.uncompressedSize > 1024 &&
        entry.uncompressedSize / entry.compressedSize > MAX_ARCHIVE_EXPANSION_RATIO
      ) {
        throw new SkillImportError(
          "ZIP_BOMB_LIMIT",
          `压缩包条目「${entry.safeRelPath}」膨胀比超过 100 倍上限，已拦截。`,
          400,
        );
      }

      if (entry.localHeaderOffset + 30 > cdOffset) {
        throw new SkillImportError("INVALID_ARCHIVE", "压缩包本地文件头偏移越界。", 400);
      }
      if (buffer.readUInt32LE(entry.localHeaderOffset) !== LFH_SIGNATURE) {
        throw new SkillImportError("INVALID_ARCHIVE", "压缩包本地文件头签名无效。", 400);
      }

      const lfhNameLen = buffer.readUInt16LE(entry.localHeaderOffset + 26);
      const lfhExtraLen = buffer.readUInt16LE(entry.localHeaderOffset + 28);
      const dataStart = entry.localHeaderOffset + 30 + lfhNameLen + lfhExtraLen;
      const dataEnd = dataStart + entry.compressedSize;
      if (dataEnd > cdOffset) {
        throw new SkillImportError("INVALID_ARCHIVE", "压缩包数据段越界。", 400);
      }

      const compressedSlice = buffer.subarray(dataStart, dataEnd);
      let fileData: Buffer;
      if (entry.compressionMethod === 0) {
        if (compressedSlice.byteLength > MAX_ARCHIVE_ENTRY_BYTES) {
          throw new SkillImportError("ZIP_BOMB_LIMIT", "压缩包单文件体积超限。", 400);
        }
        fileData = compressedSlice;
      } else if (entry.compressionMethod === 8) {
        const remaining = MAX_ARCHIVE_TOTAL_UNCOMPRESSED_BYTES - totalUncompressed;
        fileData = await inflateEntryBounded(
          compressedSlice,
          MAX_ARCHIVE_ENTRY_BYTES,
          remaining,
        );
      } else {
        throw new SkillImportError(
          "INVALID_ARCHIVE",
          `不支持的压缩方式（method=${entry.compressionMethod}）。`,
          400,
        );
      }

      totalUncompressed += fileData.byteLength;
      if (totalUncompressed > MAX_ARCHIVE_TOTAL_UNCOMPRESSED_BYTES) {
        throw new SkillImportError(
          "ZIP_BOMB_LIMIT",
          "压缩包解压总体积超过 150 MB 上限，已拦截。",
          400,
        );
      }

      await mkdir(dirname(destPath), { recursive: true });
      const parentReal = await realpath(dirname(destPath));
      if (
        normalizePathForCompare(parentReal) !== normalizePathForCompare(realTempDir) &&
        !isPathStrictlyInsideDir(realTempDir, parentReal)
      ) {
        throw new SkillImportError("ZIP_SLIP_BLOCKED", "解压目标父目录越界。", 400);
      }
      await writeFile(destPath, fileData);
    }

    const rootManifest = await findSkillManifestFilename(realTempDir);
    let scanRoot = realTempDir;
    let rootFallbackName = stripArchiveExtension(archiveName);
    if (rootManifest === null) {
      const topEntries = (await readdir(realTempDir, { withFileTypes: true })).filter(
        (entry) => entry.name !== "__MACOSX" && entry.name !== ".DS_Store",
      );
      if (topEntries.length === 1 && topEntries[0]!.isDirectory()) {
        scanRoot = join(realTempDir, topEntries[0]!.name);
        rootFallbackName = topEntries[0]!.name;
      }
    }

    succeeded = true;
    return { tempDir: realTempDir, scanRoot, rootFallbackName };
  } finally {
    if (!succeeded) {
      await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}

async function readLegacySourceMetadata(dirPath: string): Promise<SkillImportSourceMeta | undefined> {
  const sourceJsonPath = join(dirPath, ".source.json");
  const info = await lstat(sourceJsonPath).catch(() => null);
  if (info === null || info.isSymbolicLink() || !info.isFile()) return undefined;
  const raw = await readJsonFileSafe<unknown>(sourceJsonPath);
  if (!isPlainRecord(raw)) return undefined;
  const sourceWorkspaceSlug =
    typeof raw.sourceWorkspaceSlug === "string" && raw.sourceWorkspaceSlug.trim().length > 0
      ? raw.sourceWorkspaceSlug.trim()
      : undefined;
  const sourceWorkspaceName =
    typeof raw.sourceWorkspaceName === "string" && raw.sourceWorkspaceName.trim().length > 0
      ? raw.sourceWorkspaceName.trim()
      : undefined;
  const importedAt =
    typeof raw.importedAt === "string" && raw.importedAt.trim().length > 0
      ? raw.importedAt.trim()
      : undefined;
  const sourceVersion =
    typeof raw.sourceVersion === "string" && raw.sourceVersion.trim().length > 0
      ? raw.sourceVersion.trim()
      : undefined;
  if (
    sourceWorkspaceSlug === undefined &&
    sourceWorkspaceName === undefined &&
    importedAt === undefined &&
    sourceVersion === undefined
  ) {
    return undefined;
  }
  return {
    ...(sourceWorkspaceSlug !== undefined ? { sourceWorkspaceSlug } : {}),
    ...(sourceWorkspaceName !== undefined ? { sourceWorkspaceName } : {}),
    ...(importedAt !== undefined ? { importedAt } : {}),
    ...(sourceVersion !== undefined ? { sourceVersion } : {}),
  };
}

async function countSafeCompanionFiles(
  skillDir: string,
  manifestFilename: string,
): Promise<{ readonly count: number; readonly fingerprintParts: readonly string[]; readonly skippedSymlinks: number }> {
  const realRoot = await realpath(skillDir);
  let count = 0;
  let skippedSymlinks = 0;
  const fingerprintParts: string[] = [];

  const walk = async (currentDir: string, relDir: string, ancestors: ReadonlySet<string>): Promise<void> => {
    let entries;
    try {
      entries = await readdir(currentDir, { withFileTypes: true });
    } catch (error) {
      throw new SkillImportError(
        "IO_ERROR",
        `无法读取附属目录「${relDir || "."}」：${formatFsError(error)}`,
        400,
      );
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (relDir.length === 0 && entry.name.toLowerCase() === manifestFilename.toLowerCase()) {
        continue;
      }
      if (IGNORED_SCAN_DIRS.has(entry.name) || entry.name === ".DS_Store") continue;
      if (isWindowsReservedSkillSegment(entry.name)) continue;

      const fullPath = join(currentDir, entry.name);
      const nextRel = relDir.length > 0 ? `${relDir}/${entry.name}` : entry.name;
      let entryInfo;
      try {
        entryInfo = await lstat(fullPath);
      } catch (error) {
        throw new SkillImportError(
          "IO_ERROR",
          `无法读取附属项信息「${nextRel}」：${formatFsError(error)}`,
          400,
        );
      }

      if (entryInfo.isSymbolicLink()) {
        skippedSymlinks += 1;
        continue;
      }

      if (entryInfo.isDirectory()) {
        let childReal: string;
        try {
          childReal = await realpath(fullPath);
        } catch (error) {
          throw new SkillImportError(
            "IO_ERROR",
            `无法解析附属目录真实路径「${nextRel}」：${formatFsError(error)}`,
            400,
          );
        }
        if (!isPathStrictlyInsideDir(realRoot, childReal) || ancestors.has(childReal)) {
          throw new SkillImportError(
            "SYMLINK_BLOCKED",
            `附属目录「${nextRel}」超出源目录边界或存在循环引用，已拒绝导入。`,
            400,
          );
        }
        const nextAncestors = new Set(ancestors);
        nextAncestors.add(childReal);
        await walk(fullPath, nextRel, nextAncestors);
        continue;
      }

      if (entryInfo.isFile()) {
        if (entryInfo.nlink > 1) {
          throw new SkillImportError(
            "SYMLINK_BLOCKED",
            `附属文件「${nextRel}」为硬链接，出于安全限制已拒绝导入。`,
            400,
          );
        }
        let fileBytes: Buffer;
        try {
          fileBytes = await readFile(fullPath);
        } catch (error) {
          throw new SkillImportError(
            "IO_ERROR",
            `无法读取附属文件「${nextRel}」：${formatFsError(error)}`,
            400,
          );
        }
        count += 1;
        const digest = sha256Hex(fileBytes).slice(0, 16);
        fingerprintParts.push(`${nextRel}:${entryInfo.size}:${digest}`);
        continue;
      }

      throw new SkillImportError(
        "SYMLINK_BLOCKED",
        `附属项「${nextRel}」不是常规文件或目录，已拒绝导入。`,
        400,
      );
    }
  };

  await walk(realRoot, "", new Set([realRoot]));
  return { count, fingerprintParts, skippedSymlinks };
}

interface DiscoveredImportDir {
  readonly dirPath: string;
  readonly displayPath: string;
  readonly fallbackName: string;
  readonly manifestFilename: string;
  readonly manifestError?: string;
  readonly originKind: SkillImportOriginKind;
  readonly workspaceName?: string;
  readonly workspaceSlug?: string;
  readonly originalEnabled?: boolean;
}

export async function scanImportDirectory(
  rootDir: string,
  options?: {
    readonly maxDepth?: number;
    readonly displayPrefix?: string;
    readonly rootFallbackName?: string;
    readonly originKind?: SkillImportOriginKind;
    readonly workspaceName?: string;
    readonly workspaceSlug?: string;
    readonly originalEnabled?: boolean;
  },
): Promise<readonly DiscoveredImportDir[]> {
  const maxDepth = options?.maxDepth ?? IMPORT_SCAN_MAX_DEPTH;
  const originKind = options?.originKind ?? "folder";
  const realRoot = await realpath(rootDir);
  const results: DiscoveredImportDir[] = [];

  const buildDisplayPath = (dirPath: string): string => {
    const rel = relative(realRoot, dirPath).replaceAll("\\", "/");
    if (options?.displayPrefix) {
      return rel.length > 0 ? `${options.displayPrefix}/${rel}` : options.displayPrefix;
    }
    return dirPath;
  };

  const resolveFallbackName = (dirPath: string): string => {
    if (
      options?.rootFallbackName !== undefined &&
      normalizePathForCompare(dirPath) === normalizePathForCompare(realRoot)
    ) {
      return options.rootFallbackName;
    }
    return basename(dirPath);
  };

  const walk = async (
    currentDir: string,
    depth: number,
    ancestors: ReadonlySet<string>,
  ): Promise<void> => {
    let entries;
    try {
      entries = await readdir(currentDir, { withFileTypes: true });
    } catch (error) {
      throw new SkillImportError(
        "IO_ERROR",
        `无法读取扫描目录「${buildDisplayPath(currentDir)}」：${formatFsError(error)}`,
        400,
      );
    }

    let manifestFilename: string | null = null;
    for (const entry of entries) {
      if (entry.name === "SKILL.md") {
        manifestFilename = entry.name;
        break;
      }
      if (manifestFilename === null && entry.name.toLowerCase() === "skill.md") {
        manifestFilename = entry.name;
      }
    }

    if (manifestFilename !== null) {
      const manifestPath = join(currentDir, manifestFilename);
      let manifestLstat;
      try {
        manifestLstat = await lstat(manifestPath);
      } catch (error) {
        results.push({
          dirPath: currentDir,
          displayPath: buildDisplayPath(currentDir),
          fallbackName: resolveFallbackName(currentDir),
          manifestFilename,
          manifestError: `无法读取 ${manifestFilename} 元信息：${formatFsError(error)}`,
          originKind,
          ...(options?.workspaceName !== undefined ? { workspaceName: options.workspaceName } : {}),
          ...(options?.workspaceSlug !== undefined ? { workspaceSlug: options.workspaceSlug } : {}),
          ...(options?.originalEnabled !== undefined
            ? { originalEnabled: options.originalEnabled }
            : {}),
        });
        return;
      }
      if (manifestLstat.isSymbolicLink()) {
        results.push({
          dirPath: currentDir,
          displayPath: buildDisplayPath(currentDir),
          fallbackName: resolveFallbackName(currentDir),
          manifestFilename,
          manifestError: `${manifestFilename} 为符号链接，出于安全限制已拒绝导入。`,
          originKind,
          ...(options?.workspaceName !== undefined ? { workspaceName: options.workspaceName } : {}),
          ...(options?.workspaceSlug !== undefined ? { workspaceSlug: options.workspaceSlug } : {}),
          ...(options?.originalEnabled !== undefined
            ? { originalEnabled: options.originalEnabled }
            : {}),
        });
        return;
      }
      if (!manifestLstat.isFile()) {
        results.push({
          dirPath: currentDir,
          displayPath: buildDisplayPath(currentDir),
          fallbackName: resolveFallbackName(currentDir),
          manifestFilename,
          manifestError: `${manifestFilename} 不是常规文件，无法导入。`,
          originKind,
          ...(options?.workspaceName !== undefined ? { workspaceName: options.workspaceName } : {}),
          ...(options?.workspaceSlug !== undefined ? { workspaceSlug: options.workspaceSlug } : {}),
          ...(options?.originalEnabled !== undefined
            ? { originalEnabled: options.originalEnabled }
            : {}),
        });
        return;
      }
      if (manifestLstat.nlink > 1) {
        results.push({
          dirPath: currentDir,
          displayPath: buildDisplayPath(currentDir),
          fallbackName: resolveFallbackName(currentDir),
          manifestFilename,
          manifestError: `${manifestFilename} 为硬链接文件，出于安全限制已拒绝导入。`,
          originKind,
          ...(options?.workspaceName !== undefined ? { workspaceName: options.workspaceName } : {}),
          ...(options?.workspaceSlug !== undefined ? { workspaceSlug: options.workspaceSlug } : {}),
          ...(options?.originalEnabled !== undefined
            ? { originalEnabled: options.originalEnabled }
            : {}),
        });
        return;
      }
      results.push({
        dirPath: currentDir,
        displayPath: buildDisplayPath(currentDir),
        fallbackName: resolveFallbackName(currentDir),
        manifestFilename,
        originKind,
        ...(options?.workspaceName !== undefined ? { workspaceName: options.workspaceName } : {}),
        ...(options?.workspaceSlug !== undefined ? { workspaceSlug: options.workspaceSlug } : {}),
        ...(options?.originalEnabled !== undefined
          ? { originalEnabled: options.originalEnabled }
          : {}),
      });
      return;
    }

    if (depth >= maxDepth) return;

    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      if (IGNORED_SCAN_DIRS.has(entry.name) || entry.name.startsWith(".")) continue;
      if (isWindowsReservedSkillSegment(entry.name)) continue;

      const childPath = join(currentDir, entry.name);
      let childLstat;
      try {
        childLstat = await lstat(childPath);
      } catch (error) {
        throw new SkillImportError(
          "IO_ERROR",
          `无法读取子目录「${buildDisplayPath(childPath)}」：${formatFsError(error)}`,
          400,
        );
      }
      if (childLstat.isSymbolicLink() || !childLstat.isDirectory()) {
        continue;
      }
      const childReal = await realpath(childPath).catch(() => null);
      if (
        childReal === null ||
        !isPathStrictlyInsideDir(realRoot, childReal) ||
        ancestors.has(childReal)
      ) {
        continue;
      }
      const nextAncestors = new Set(ancestors);
      nextAncestors.add(childReal);
      await walk(childPath, depth + 1, nextAncestors);
    }
  };

  await walk(realRoot, 0, new Set([realRoot]));
  return results;
}

async function readLegacyWorkspaceNames(sourceDir: string): Promise<Map<string, string>> {
  const namesBySlug = new Map<string, string>();
  const indexPath = join(sourceDir, "agent-workspaces.json");
  const info = await lstat(indexPath).catch(() => null);
  if (info === null || info.isSymbolicLink() || !info.isFile()) return namesBySlug;
  const raw = await readJsonFileSafe<unknown>(indexPath);
  const items = Array.isArray(raw)
    ? raw
    : isPlainRecord(raw) && Array.isArray(raw.workspaces)
      ? raw.workspaces
      : [];
  for (const item of items) {
    if (!isPlainRecord(item)) continue;
    const slug = typeof item.slug === "string" ? item.slug.trim() : "";
    const name = typeof item.name === "string" ? item.name.trim() : "";
    if (slug.length > 0 && name.length > 0) {
      namesBySlug.set(slug, name);
    }
  }
  return namesBySlug;
}

export async function scanLegacySkillsFromSourceDir(
  rawSourceDir: string,
): Promise<readonly DiscoveredImportDir[]> {
  const realSourceDir = await assertSafeLocalSourcePath(rawSourceDir, "directory");
  const workspaceNames = await readLegacyWorkspaceNames(realSourceDir);
  const discovered: DiscoveredImportDir[] = [];

  const workspacesRoot = join(realSourceDir, "agent-workspaces");
  const workspacesLstat = await lstat(workspacesRoot).catch(() => null);
  if (workspacesLstat !== null && !workspacesLstat.isSymbolicLink() && workspacesLstat.isDirectory()) {
    const wsEntries = await readdir(workspacesRoot, { withFileTypes: true }).catch(() => []);
    wsEntries.sort((a, b) => a.name.localeCompare(b.name));
    for (const wsEntry of wsEntries) {
      if (wsEntry.name.startsWith(".") || isWindowsReservedSkillSegment(wsEntry.name)) continue;
      const wsDir = join(workspacesRoot, wsEntry.name);
      const wsLstat = await lstat(wsDir).catch(() => null);
      if (wsLstat === null || wsLstat.isSymbolicLink() || !wsLstat.isDirectory()) continue;
      const wsName = workspaceNames.get(wsEntry.name) ?? wsEntry.name;

      const activeDir = join(wsDir, "skills");
      const activeLstat = await lstat(activeDir).catch(() => null);
      if (activeLstat !== null && !activeLstat.isSymbolicLink() && activeLstat.isDirectory()) {
        const items = await scanImportDirectory(activeDir, {
          maxDepth: 2,
          displayPrefix: `agent-workspaces/${wsEntry.name}/skills`,
          originKind: "legacy-active",
          workspaceName: wsName,
          workspaceSlug: wsEntry.name,
          originalEnabled: true,
        });
        discovered.push(...items);
      }

      const inactiveDir = join(wsDir, "skills-inactive");
      const inactiveLstat = await lstat(inactiveDir).catch(() => null);
      if (inactiveLstat !== null && !inactiveLstat.isSymbolicLink() && inactiveLstat.isDirectory()) {
        const items = await scanImportDirectory(inactiveDir, {
          maxDepth: 2,
          displayPrefix: `agent-workspaces/${wsEntry.name}/skills-inactive`,
          originKind: "legacy-inactive",
          workspaceName: wsName,
          workspaceSlug: wsEntry.name,
          originalEnabled: false,
        });
        discovered.push(...items);
      }
    }
  }

  const defaultSkillsDir = join(realSourceDir, "default-skills");
  const defaultLstat = await lstat(defaultSkillsDir).catch(() => null);
  if (defaultLstat !== null && !defaultLstat.isSymbolicLink() && defaultLstat.isDirectory()) {
    const items = await scanImportDirectory(defaultSkillsDir, {
      maxDepth: 2,
      displayPrefix: "default-skills",
      originKind: "legacy-default",
      workspaceName: "旧版默认模板",
      originalEnabled: true,
    });
    discovered.push(...items);
  }

  return discovered;
}

export async function quickCountLegacySkills(rawSourceDir: string): Promise<{
  readonly activeCount: number;
  readonly inactiveCount: number;
  readonly defaultCount: number;
  readonly totalCount: number;
}> {
  try {
    const items = await scanLegacySkillsFromSourceDir(rawSourceDir);
    let activeCount = 0;
    let inactiveCount = 0;
    let defaultCount = 0;
    for (const item of items) {
      if (item.originKind === "legacy-active") activeCount += 1;
      else if (item.originKind === "legacy-inactive") inactiveCount += 1;
      else if (item.originKind === "legacy-default") defaultCount += 1;
    }
    return {
      activeCount,
      inactiveCount,
      defaultCount,
      totalCount: items.length,
    };
  } catch {
    return { activeCount: 0, inactiveCount: 0, defaultCount: 0, totalCount: 0 };
  }
}

interface PersonalSkillOnDisk {
  readonly id: string;
  readonly name: string;
  readonly relativeDir: string;
  readonly dirPath: string;
  readonly realDirPath: string;
  readonly diskDigest: string;
}

interface OccupiedTopEntry {
  readonly name: string;
  readonly kind: "directory" | "file" | "symlink";
}

interface InspectedPersonalDirState {
  readonly status: "ready" | "missing" | "symlink_blocked";
  readonly realPersonalDir?: string | undefined;
  readonly personalSkills: readonly PersonalSkillOnDisk[];
  readonly existingTopEntriesLower: ReadonlySet<string>;
  readonly existingTopEntriesByLower: ReadonlyMap<string, OccupiedTopEntry>;
  readonly personalStateDigest: string;
}

async function computeDirectoryDiskDigest(dirPath: string): Promise<string> {
  let rootLstat;
  try {
    rootLstat = await lstat(dirPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code === "ENOENT") {
      return "missing";
    }
    return `err:${formatFsError(error)}`;
  }
  if (rootLstat.isSymbolicLink()) {
    return "symlink";
  }
  if (!rootLstat.isDirectory()) {
    return `non-dir:${rootLstat.mode}`;
  }
  const realRoot = await realpath(dirPath);
  const parts: string[] = [`root:${normalizePathForCompare(realRoot)}`];

  const walk = async (
    currentDir: string,
    relDir: string,
    ancestors: ReadonlySet<string>,
  ): Promise<void> => {
    const entries = await readdir(currentDir, { withFileTypes: true }).catch(() => []);
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (
        entry.name === ".DS_Store" ||
        entry.name.startsWith(".import-staging-") ||
        entry.name.startsWith(".import-backup-")
      ) {
        continue;
      }
      const fullPath = join(currentDir, entry.name);
      const nextRel = relDir.length > 0 ? `${relDir}/${entry.name}` : entry.name;
      const info = await lstat(fullPath).catch(() => null);
      if (info === null) {
        parts.push(`missing:${nextRel}`);
        continue;
      }
      if (info.isSymbolicLink()) {
        parts.push(`link:${nextRel}`);
        continue;
      }
      if (info.isDirectory()) {
        const childReal = await realpath(fullPath).catch(() => null);
        if (
          childReal === null ||
          !isPathStrictlyInsideDir(realRoot, childReal) ||
          ancestors.has(childReal)
        ) {
          parts.push(`dir-blocked:${nextRel}`);
          continue;
        }
        parts.push(`dir:${nextRel}`);
        const nextAncestors = new Set(ancestors);
        nextAncestors.add(childReal);
        await walk(fullPath, nextRel, nextAncestors);
        continue;
      }
      if (info.isFile()) {
        const bytes = await readFile(fullPath).catch(() => null);
        const digest = bytes !== null ? sha256Hex(bytes).slice(0, 16) : "unreadable";
        parts.push(`file:${nextRel}:${info.size}:${digest}`);
      }
    }
  };

  await walk(realRoot, "", new Set([realRoot]));
  return sha256Hex(JSON.stringify(parts)).slice(0, 24);
}

async function inspectPersonalDirOnDisk(personalDir: string): Promise<InspectedPersonalDirState> {
  const resolvedPersonalDir = resolve(personalDir);
  const parsed = parsePath(resolvedPersonalDir);
  const root = parsed.root;
  const remainder = resolvedPersonalDir.slice(root.length);
  const segments = remainder.split(/[\\/]+/).filter((segment) => segment.length > 0);

  let current = root;
  for (let index = 0; index < segments.length; index += 1) {
    current = join(current, segments[index]!);
    let info;
    try {
      info = await lstat(current);
    } catch (err) {
      if ((err as NodeJS.ErrnoException | null)?.code === "ENOENT") {
        return {
          status: "missing",
          personalSkills: [],
          existingTopEntriesLower: new Set(),
          existingTopEntriesByLower: new Map(),
          personalStateDigest: "missing",
        };
      }
      return {
        status: "symlink_blocked",
        personalSkills: [],
        existingTopEntriesLower: new Set(),
        existingTopEntriesByLower: new Map(),
        personalStateDigest: "unreadable",
      };
    }
    const isLast = index === segments.length - 1;
    if (info.isSymbolicLink()) {
      if (!isLast && isDarwinSystemRootAlias(current)) {
        continue;
      }
      return {
        status: "symlink_blocked",
        personalSkills: [],
        existingTopEntriesLower: new Set(),
        existingTopEntriesByLower: new Map(),
        personalStateDigest: "symlink_blocked",
      };
    }
    if (!info.isDirectory()) {
      return {
        status: "symlink_blocked",
        personalSkills: [],
        existingTopEntriesLower: new Set(),
        existingTopEntriesByLower: new Map(),
        personalStateDigest: "non_directory",
      };
    }
  }

  const realPersonalDir = await realpath(resolvedPersonalDir);
  const scanOutcome = await scanSkillDirectory(realPersonalDir, SKILL_GROUP_DEPTH);
  const personalSkills: PersonalSkillOnDisk[] = [];
  for (const candidate of scanOutcome.candidates) {
    const relativeDir = relative(realPersonalDir, candidate.dirPath).replaceAll("\\", "/");
    if (relativeDir.length === 0 || relativeDir.startsWith("..") || isAbsolute(relativeDir)) {
      continue;
    }
    const realDirPath = await realpath(candidate.dirPath).catch(() => candidate.dirPath);
    const diskDigest = await computeDirectoryDiskDigest(candidate.dirPath);
    personalSkills.push({
      id: buildStableSkillId("personal", candidate.dirPath, realPersonalDir),
      name: candidate.parsed.name,
      relativeDir,
      dirPath: candidate.dirPath,
      realDirPath,
      diskDigest,
    });
  }

  const existingTopEntriesLower = new Set<string>();
  const existingTopEntriesByLower = new Map<string, OccupiedTopEntry>();
  const topEntryDigests: string[] = [];
  const topEntries = await readdir(realPersonalDir, { withFileTypes: true }).catch(() => []);
  topEntries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of topEntries) {
    if (
      entry.name === ".DS_Store" ||
      entry.name === "config.json" ||
      entry.name === "suggestions.json" ||
      entry.name.startsWith(".import-staging-") ||
      entry.name.startsWith(".import-backup-")
    ) {
      continue;
    }
    const entryPath = join(realPersonalDir, entry.name);
    const entryStat = await lstat(entryPath).catch(() => null);
    if (entryStat === null) continue;
    const lowerName = entry.name.toLowerCase();
    existingTopEntriesLower.add(lowerName);
    const entryKind: OccupiedTopEntry["kind"] = entryStat.isSymbolicLink()
      ? "symlink"
      : entryStat.isDirectory()
        ? "directory"
        : "file";
    existingTopEntriesByLower.set(lowerName, { name: entry.name, kind: entryKind });
    if (entryStat.isSymbolicLink()) {
      topEntryDigests.push(`link:${entry.name}`);
    } else if (entryStat.isDirectory()) {
      const digest = await computeDirectoryDiskDigest(entryPath);
      topEntryDigests.push(`dir:${entry.name}:${digest}`);
    } else {
      topEntryDigests.push(`file:${entry.name}:${entryStat.size}`);
    }
  }

  const personalStateDigest = sha256Hex(
    JSON.stringify({
      skills: personalSkills
        .map((skill) => [
          skill.id,
          skill.name,
          skill.relativeDir,
          normalizePathForCompare(skill.realDirPath),
          skill.diskDigest,
        ])
        .sort((a, b) => a[0]!.localeCompare(b[0]!)),
      topEntries: topEntryDigests,
    }),
  ).slice(0, 24);

  return {
    status: "ready",
    realPersonalDir,
    personalSkills,
    existingTopEntriesLower,
    existingTopEntriesByLower,
    personalStateDigest,
  };
}

function buildFallbackPersonalSkills(
  existingSkills: readonly SkillSummary[],
): readonly PersonalSkillOnDisk[] {
  return existingSkills
    .filter((skill) => skill.source === "personal")
    .map((skill) => {
      const relativeDir = skill.id.startsWith("personal:")
        ? skill.id.slice("personal:".length)
        : basename(skill.path);
      return {
        id: skill.id,
        name: skill.name,
        relativeDir,
        dirPath: skill.path,
        realDirPath: skill.path,
        diskDigest: sha256Hex(`${skill.id}|${skill.name}|${skill.updatedAt}`).slice(0, 16),
      };
    });
}

function isGroupParentRelativeDir(
  relativeDir: string,
  personalSkills: readonly PersonalSkillOnDisk[],
): boolean {
  const normalized = relativeDir.replaceAll("\\", "/").replace(/\/+$/, "").toLowerCase();
  if (normalized.length === 0) return false;
  const prefix = `${normalized}/`;
  return personalSkills.some((skill) =>
    skill.relativeDir.replaceAll("\\", "/").toLowerCase().startsWith(prefix),
  );
}

function findMatchingPersonalSkills(
  personalSkills: readonly PersonalSkillOnDisk[],
  targetSlug: string,
  name: string,
): readonly PersonalSkillOnDisk[] {
  const lowerSlug = targetSlug.toLowerCase();
  const lowerName = name.trim().toLowerCase();
  return personalSkills.filter(
    (skill) =>
      skill.relativeDir.replaceAll("\\", "/").toLowerCase() === lowerSlug ||
      skill.name.trim().toLowerCase() === lowerName,
  );
}

function findBundledMatch(
  existingSkills: readonly SkillSummary[],
  name: string,
  slug: string,
): SkillSummary | undefined {
  const lowerName = name.trim().toLowerCase();
  const lowerSlug = slug.toLowerCase();
  return existingSkills.find(
    (skill) =>
      skill.source === "bundled" &&
      (skill.name.trim().toLowerCase() === lowerName ||
        basename(skill.path).toLowerCase() === lowerSlug),
  );
}

function allocatePreviewRenameSlug(
  baseSlug: string,
  usedSlugsLower: Set<string>,
): string {
  for (let suffix = 2; suffix < 10_000; suffix += 1) {
    const suffixText = String(suffix);
    const maxPrefixLen = Math.max(1, 63 - suffixText.length - 1);
    const prefix = baseSlug.slice(0, maxPrefixLen).replace(/-+$/, "") || "skill";
    const candidate = `${prefix}-${suffixText}`;
    if (isValidSkillSlug(candidate) && !usedSlugsLower.has(candidate.toLowerCase())) {
      return candidate;
    }
  }
  return `${baseSlug.slice(0, 54)}-copy`;
}

export interface PreviewSkillImportOptions {
  readonly personalDir?: string | undefined;
}

async function buildInternalImportPreview(
  request: SkillImportSourceRequest,
  existingSkills: readonly SkillSummary[],
  options?: PreviewSkillImportOptions,
): Promise<InternalPreviewOutcome> {
  const conflictPolicy: SkillImportConflictPolicy = request.conflictPolicy ?? "skip";
  const preserveLegacyDisabledState = request.preserveLegacyDisabledState !== false;
  const cleanupDirs: string[] = [];
  const protectedInputPaths: string[] = [];
  const discovered: DiscoveredImportDir[] = [];
  const failedArchiveEntries: Array<{
    readonly displayPath: string;
    readonly name: string;
    readonly error: string;
  }> = [];
  const topWarnings: string[] = [];

  try {
    if (request.sourceKind === "directory") {
      if (!request.directoryPath) {
        throw new SkillImportError("INVALID_REQUEST", "请选择要扫描的技能目录。", 400);
      }
      const safeDir = await assertSafeLocalSourcePath(request.directoryPath, "directory");
      protectedInputPaths.push(safeDir);
      discovered.push(...(await scanImportDirectory(safeDir, { originKind: "folder" })));
    } else if (request.sourceKind === "directories") {
      const dirs = request.directoryPaths ?? [];
      if (dirs.length === 0) {
        throw new SkillImportError("INVALID_REQUEST", "请至少选择一个技能目录。", 400);
      }
      const seenRealDirs = new Set<string>();
      for (const rawDir of dirs) {
        const safeDir = await assertSafeLocalSourcePath(rawDir, "directory");
        protectedInputPaths.push(safeDir);
        const key = normalizePathForCompare(safeDir);
        if (seenRealDirs.has(key)) continue;
        seenRealDirs.add(key);
        discovered.push(...(await scanImportDirectory(safeDir, { originKind: "folder" })));
      }
    } else if (request.sourceKind === "archive") {
      const archivePaths = request.archivePaths ?? [];
      const uploadedArchives = request.archives ?? [];
      const totalArchives = archivePaths.length + uploadedArchives.length;
      if (totalArchives === 0) {
        throw new SkillImportError("INVALID_REQUEST", "请至少选择一个 .zip 或 .skill 文件。", 400);
      }
      for (const archivePath of archivePaths) {
        const displayName = basename(archivePath.replaceAll("\\", "/")) || archivePath;
        let recordedSafeArchive = false;
        try {
          const safeFile = await assertSafeLocalSourcePath(archivePath, "file");
          protectedInputPaths.push(safeFile);
          recordedSafeArchive = true;
          const info = await stat(safeFile);
          if (info.size > MAX_ARCHIVE_COMPRESSED_BYTES) {
            throw new SkillImportError(
              "ZIP_BOMB_LIMIT",
              `压缩包「${basename(safeFile)}」超过 50 MB 大小上限。`,
              413,
            );
          }
          const bytes = await readFile(safeFile);
          const extracted = await extractArchiveToPrivateTempDir(basename(safeFile), bytes);
          cleanupDirs.push(extracted.tempDir);
          discovered.push(
            ...(await scanImportDirectory(extracted.scanRoot, {
              displayPrefix: basename(safeFile),
              rootFallbackName: extracted.rootFallbackName,
              originKind: "archive",
            })),
          );
        } catch (error) {
          if (!recordedSafeArchive && !isUncOrDevicePath(archivePath)) {
            const fallbackReal = await realpath(archivePath).catch(() => null);
            if (fallbackReal !== null) {
              protectedInputPaths.push(fallbackReal);
            }
          }
          if (totalArchives === 1) {
            throw error;
          }
          const message =
            error instanceof Error && error.message.length > 0
              ? error.message
              : "压缩包校验或解压失败。";
          topWarnings.push(`${displayName}：${message}`);
          failedArchiveEntries.push({
            displayPath: displayName,
            name: stripArchiveExtension(displayName),
            error: message,
          });
        }
      }
      for (const uploaded of uploadedArchives) {
        const displayName = basename(uploaded.name.replaceAll("\\", "/")) || uploaded.name;
        try {
          const extracted = await extractArchiveToPrivateTempDir(uploaded.name, uploaded.bytes);
          cleanupDirs.push(extracted.tempDir);
          discovered.push(
            ...(await scanImportDirectory(extracted.scanRoot, {
              displayPrefix: uploaded.name,
              rootFallbackName: extracted.rootFallbackName,
              originKind: "archive",
            })),
          );
        } catch (error) {
          if (totalArchives === 1) {
            throw error;
          }
          const message =
            error instanceof Error && error.message.length > 0
              ? error.message
              : "压缩包校验或解压失败。";
          topWarnings.push(`${displayName}：${message}`);
          failedArchiveEntries.push({
            displayPath: displayName,
            name: stripArchiveExtension(displayName),
            error: message,
          });
        }
      }
    } else if (request.sourceKind === "legacy") {
      if (!request.legacySourceDir) {
        throw new SkillImportError("INVALID_REQUEST", "缺少旧版小瞳数据目录路径。", 400);
      }
      discovered.push(...(await scanLegacySkillsFromSourceDir(request.legacySourceDir)));
    } else {
      throw new SkillImportError("INVALID_REQUEST", "不支持的技能导入来源类型。", 400);
    }

    const inspectedPersonal =
      options?.personalDir !== undefined
        ? await inspectPersonalDirOnDisk(options.personalDir)
        : undefined;
    const personalSkills =
      inspectedPersonal !== undefined
        ? inspectedPersonal.personalSkills
        : buildFallbackPersonalSkills(existingSkills);
    const effectivePersonalBaseDir =
      inspectedPersonal?.realPersonalDir ??
      (options?.personalDir !== undefined ? resolve(options.personalDir) : undefined);

    const usedRelativeDirsLower = new Set<string>();
    for (const skill of personalSkills) {
      const normalizedRel = skill.relativeDir.replaceAll("\\", "/").toLowerCase();
      usedRelativeDirsLower.add(normalizedRel);
      const firstSeg = normalizedRel.split("/")[0];
      if (firstSeg) {
        usedRelativeDirsLower.add(firstSeg);
      }
    }
    if (inspectedPersonal !== undefined) {
      for (const topDir of inspectedPersonal.existingTopEntriesLower) {
        usedRelativeDirsLower.add(topDir);
      }
    }

    const batchRelativeDirsLower = new Set<string>();
    const batchRelativeDirByLowerName = new Map<string, string>();
    const seenCandidateIds = new Set<string>();
    const internalCandidates: InternalSkillCandidate[] = [];

    const nextCandidateId = (seed: string): string => {
      const baseCandidateId = sha256Hex(seed).slice(0, 16);
      let candidateId = baseCandidateId;
      let dedup = 2;
      while (seenCandidateIds.has(candidateId)) {
        candidateId = `${baseCandidateId}-${dedup}`;
        dedup += 1;
      }
      seenCandidateIds.add(candidateId);
      return candidateId;
    };

    for (const failedArchive of failedArchiveEntries) {
      const candidateId = nextCandidateId(`archive-error|${failedArchive.displayPath}`);
      const fallbackSlug = deriveStableSkillSlug(failedArchive.name, candidateId);
      internalCandidates.push({
        sourceDir: "",
        normalizedMarkdown: "",
        resolvedTarget: {
          action: "invalid",
          relativeDir: fallbackSlug,
          allowOverwrite: false,
          error: failedArchive.error,
        },
        publicCandidate: {
          candidateId,
          name: failedArchive.name,
          description: "",
          targetSlug: fallbackSlug,
          sourcePath: failedArchive.displayPath,
          sourceDisplayPath: failedArchive.displayPath,
          sourceFileName: "",
          originKind: "archive",
          companionFileCount: 0,
          encoding: "utf-8",
          status: "invalid",
          defaultSelected: false,
          plannedAction: "invalid",
          plannedSlug: fallbackSlug,
          repairs: [],
          warnings: [],
          error: failedArchive.error,
          contentFingerprint: sha256Hex(`archive-error:${failedArchive.displayPath}:${failedArchive.error}`).slice(
            0,
            24,
          ),
        },
      });
    }

    for (const item of discovered) {
      const manifestPath = join(item.dirPath, item.manifestFilename);
      const fallbackName = item.fallbackName;
      const candidateId = nextCandidateId(
        `${item.originKind}|${item.workspaceSlug ?? ""}|${item.displayPath}|${item.manifestFilename}`,
      );
      const sourceMetaFromFile = await readLegacySourceMetadata(item.dirPath);

      if (item.manifestError !== undefined) {
        const fallbackSlug = deriveStableSkillSlug(fallbackName, candidateId);
        internalCandidates.push({
          sourceDir: item.dirPath,
          normalizedMarkdown: "",
          resolvedTarget: {
            action: "invalid",
            relativeDir: fallbackSlug,
            allowOverwrite: false,
            error: item.manifestError,
          },
          publicCandidate: {
            candidateId,
            name: fallbackName,
            description: "",
            targetSlug: fallbackSlug,
            sourcePath: item.dirPath,
            sourceDisplayPath: item.displayPath,
            sourceFileName: item.manifestFilename,
            originKind: item.originKind,
            ...(item.workspaceName !== undefined ? { workspaceName: item.workspaceName } : {}),
            ...(item.workspaceSlug !== undefined ? { workspaceSlug: item.workspaceSlug } : {}),
            ...(item.originalEnabled !== undefined
              ? { originalEnabled: item.originalEnabled }
              : {}),
            companionFileCount: 0,
            encoding: "utf-8",
            status: "invalid",
            defaultSelected: false,
            plannedAction: "invalid",
            plannedSlug: fallbackSlug,
            repairs: [],
            warnings: [],
            error: item.manifestError,
            ...(sourceMetaFromFile !== undefined ? { sourceMeta: sourceMetaFromFile } : {}),
            contentFingerprint: sha256Hex(`manifest-error:${item.displayPath}:${item.manifestError}`).slice(
              0,
              24,
            ),
          },
        });
        continue;
      }

      let companions: {
        readonly count: number;
        readonly fingerprintParts: readonly string[];
        readonly skippedSymlinks: number;
      };
      try {
        companions = await countSafeCompanionFiles(item.dirPath, item.manifestFilename);
      } catch (error) {
        const fallbackSlug = deriveStableSkillSlug(fallbackName, candidateId);
        const companionError =
          error instanceof Error && error.message.length > 0
            ? error.message
            : "读取技能附属文件失败。";
        internalCandidates.push({
          sourceDir: item.dirPath,
          normalizedMarkdown: "",
          resolvedTarget: {
            action: "invalid",
            relativeDir: fallbackSlug,
            allowOverwrite: false,
            error: companionError,
          },
          publicCandidate: {
            candidateId,
            name: fallbackName,
            description: "",
            targetSlug: fallbackSlug,
            sourcePath: item.dirPath,
            sourceDisplayPath: item.displayPath,
            sourceFileName: item.manifestFilename,
            originKind: item.originKind,
            ...(item.workspaceName !== undefined ? { workspaceName: item.workspaceName } : {}),
            ...(item.workspaceSlug !== undefined ? { workspaceSlug: item.workspaceSlug } : {}),
            ...(item.originalEnabled !== undefined
              ? { originalEnabled: item.originalEnabled }
              : {}),
            companionFileCount: 0,
            encoding: "utf-8",
            status: "invalid",
            defaultSelected: false,
            plannedAction: "invalid",
            plannedSlug: fallbackSlug,
            repairs: [],
            warnings: [],
            error: companionError,
            ...(sourceMetaFromFile !== undefined ? { sourceMeta: sourceMetaFromFile } : {}),
            contentFingerprint: sha256Hex(`companion-error:${item.displayPath}:${companionError}`).slice(
              0,
              24,
            ),
          },
        });
        continue;
      }

      const rawBytes = await readFile(manifestPath).catch(() => null);
      if (rawBytes === null) {
        const fallbackSlug = deriveStableSkillSlug(fallbackName, candidateId);
        internalCandidates.push({
          sourceDir: item.dirPath,
          normalizedMarkdown: "",
          resolvedTarget: {
            action: "invalid",
            relativeDir: fallbackSlug,
            allowOverwrite: false,
            error: "无法读取 SKILL.md 文件。",
          },
          publicCandidate: {
            candidateId,
            name: fallbackName,
            description: "",
            targetSlug: fallbackSlug,
            sourcePath: item.dirPath,
            sourceDisplayPath: item.displayPath,
            sourceFileName: item.manifestFilename,
            originKind: item.originKind,
            ...(item.workspaceName !== undefined ? { workspaceName: item.workspaceName } : {}),
            ...(item.workspaceSlug !== undefined ? { workspaceSlug: item.workspaceSlug } : {}),
            ...(item.originalEnabled !== undefined
              ? { originalEnabled: item.originalEnabled }
              : {}),
            companionFileCount: companions.count,
            encoding: "utf-8",
            status: "invalid",
            defaultSelected: false,
            plannedAction: "invalid",
            plannedSlug: fallbackSlug,
            repairs: [],
            warnings: [],
            error: "无法读取 SKILL.md 文件。",
            ...(sourceMetaFromFile !== undefined ? { sourceMeta: sourceMetaFromFile } : {}),
            contentFingerprint: sha256Hex(`unreadable:${item.displayPath}`).slice(0, 24),
          },
        });
        continue;
      }

      const decoded = decodeSkillMarkdownBuffer(rawBytes);
      if (!decoded.ok) {
        const fallbackSlug = deriveStableSkillSlug(fallbackName, candidateId);
        internalCandidates.push({
          sourceDir: item.dirPath,
          normalizedMarkdown: "",
          resolvedTarget: {
            action: "invalid",
            relativeDir: fallbackSlug,
            allowOverwrite: false,
            error: decoded.error,
          },
          publicCandidate: {
            candidateId,
            name: fallbackName,
            description: "",
            targetSlug: fallbackSlug,
            sourcePath: item.dirPath,
            sourceDisplayPath: item.displayPath,
            sourceFileName: item.manifestFilename,
            originKind: item.originKind,
            ...(item.workspaceName !== undefined ? { workspaceName: item.workspaceName } : {}),
            ...(item.workspaceSlug !== undefined ? { workspaceSlug: item.workspaceSlug } : {}),
            ...(item.originalEnabled !== undefined
              ? { originalEnabled: item.originalEnabled }
              : {}),
            companionFileCount: companions.count,
            encoding: "utf-8",
            status: "invalid",
            defaultSelected: false,
            plannedAction: "invalid",
            plannedSlug: fallbackSlug,
            repairs: [],
            warnings: [],
            error: decoded.error,
            ...(sourceMetaFromFile !== undefined ? { sourceMeta: sourceMetaFromFile } : {}),
            contentFingerprint: sha256Hex(rawBytes).slice(0, 24),
          },
        });
        continue;
      }

      const parsed = parseSkillFrontmatterLenient(decoded.text, fallbackName);
      if (!parsed.ok) {
        const fallbackSlug = deriveStableSkillSlug(fallbackName, candidateId);
        internalCandidates.push({
          sourceDir: item.dirPath,
          normalizedMarkdown: "",
          resolvedTarget: {
            action: "invalid",
            relativeDir: fallbackSlug,
            allowOverwrite: false,
            error: parsed.error,
          },
          publicCandidate: {
            candidateId,
            name: fallbackName,
            description: "",
            targetSlug: fallbackSlug,
            sourcePath: item.dirPath,
            sourceDisplayPath: item.displayPath,
            sourceFileName: item.manifestFilename,
            originKind: item.originKind,
            ...(item.workspaceName !== undefined ? { workspaceName: item.workspaceName } : {}),
            ...(item.workspaceSlug !== undefined ? { workspaceSlug: item.workspaceSlug } : {}),
            ...(item.originalEnabled !== undefined
              ? { originalEnabled: item.originalEnabled }
              : {}),
            companionFileCount: companions.count,
            encoding: decoded.encoding,
            status: "invalid",
            defaultSelected: false,
            plannedAction: "invalid",
            plannedSlug: fallbackSlug,
            repairs: [],
            warnings: [...decoded.warnings],
            error: parsed.error,
            ...(sourceMetaFromFile !== undefined ? { sourceMeta: sourceMetaFromFile } : {}),
            contentFingerprint: sha256Hex(rawBytes).slice(0, 24),
          },
        });
        continue;
      }

      const warnings: string[] = [...decoded.warnings, ...parsed.repairMessages];
      if (item.manifestFilename !== "SKILL.md") {
        warnings.push(`源文件名为 ${item.manifestFilename}，导入时将统一写为 SKILL.md`);
      }
      if (companions.skippedSymlinks > 0) {
        warnings.push(`目录内含 ${companions.skippedSymlinks} 个符号链接附属项，导入时将安全跳过`);
      }

      const mergedMeta: SkillImportSourceMeta | undefined =
        sourceMetaFromFile !== undefined ||
        parsed.group !== undefined ||
        parsed.version !== undefined
          ? {
              ...(sourceMetaFromFile ?? {}),
              ...(parsed.group !== undefined ? { group: parsed.group } : {}),
              ...(parsed.version !== undefined ? { version: parsed.version } : {}),
            }
          : undefined;
      if (sourceMetaFromFile?.sourceWorkspaceName) {
        warnings.push(`原工作区来源记录：${sourceMetaFromFile.sourceWorkspaceName}`);
      }

      const targetSlug = deriveStableSkillSlug(parsed.name, fallbackName);
      const matchingExisting = findMatchingPersonalSkills(personalSkills, targetSlug, parsed.name);
      const primaryConflictSkill = matchingExisting[0];
      const personalConflict: SkillImportConflictInfo | undefined =
        primaryConflictSkill !== undefined
          ? {
              skillId: primaryConflictSkill.id,
              name: primaryConflictSkill.name,
              source: "personal",
              slug: primaryConflictSkill.relativeDir,
            }
          : undefined;
      const bundledMatch = findBundledMatch(existingSkills, parsed.name, targetSlug);

      let defaultSelected = true;
      if (item.originKind === "legacy-default") {
        if (bundledMatch !== undefined) {
          defaultSelected = false;
          warnings.push(`新版内置已包含同名技能「${bundledMatch.name}」，默认不勾选以避免覆盖内置版本`);
        } else if (
          parsed.name.trim().toLowerCase() === "proma-coach" &&
          existingSkills.some(
            (skill) => skill.source === "bundled" && skill.name.trim().toLowerCase() === "xiaotong-coach",
          )
        ) {
          defaultSelected = false;
          warnings.push("旧版 proma-coach 已由新版内置 xiaotong-coach 替代，默认不勾选");
        }
      }

      let effectiveConflict: SkillImportConflictInfo | undefined = personalConflict;
      let plannedAction: SkillImportCandidateAction = "import";
      let plannedSlug = targetSlug;
      let targetError: string | undefined;
      let resolvedTarget: ResolvedImportTarget;
      const lowerName = parsed.name.trim().toLowerCase();
      const occupiedDiskEntry = inspectedPersonal?.existingTopEntriesByLower.get(
        targetSlug.toLowerCase(),
      );
      const targetDirForRelative = (relDir: string): string | undefined =>
        effectivePersonalBaseDir !== undefined
          ? resolve(effectivePersonalBaseDir, relDir)
          : undefined;

      if (matchingExisting.length > 1) {
        if (conflictPolicy === "skip") {
          plannedAction = "skip";
          plannedSlug = primaryConflictSkill!.relativeDir;
          defaultSelected = false;
          resolvedTarget = {
            action: "skip",
            relativeDir: primaryConflictSkill!.relativeDir,
            targetDir: primaryConflictSkill!.dirPath,
            targetSkillId: primaryConflictSkill!.id,
            targetRealDir: primaryConflictSkill!.realDirPath,
            allowOverwrite: false,
          };
        } else if (conflictPolicy === "overwrite") {
          const targetsDesc = matchingExisting.map((skill) => skill.relativeDir).join("、");
          targetError = `存在多个冲突的个人技能目标（${targetsDesc}），存在歧义，已拒绝覆盖以避免误删无关技能。请先手动处理冲突或改用「另存副本」。`;
          plannedAction = "invalid";
          plannedSlug = targetSlug;
          defaultSelected = false;
          resolvedTarget = {
            action: "invalid",
            relativeDir: targetSlug,
            allowOverwrite: false,
            error: targetError,
          };
        } else {
          plannedAction = "rename";
          plannedSlug = allocatePreviewRenameSlug(targetSlug, usedRelativeDirsLower);
          usedRelativeDirsLower.add(plannedSlug.toLowerCase());
          batchRelativeDirsLower.add(plannedSlug.toLowerCase());
          resolvedTarget = {
            action: "rename",
            relativeDir: plannedSlug,
            targetDir: targetDirForRelative(plannedSlug),
            allowOverwrite: false,
          };
        }
      } else if (matchingExisting.length === 1) {
        const matched = matchingExisting[0]!;
        if (conflictPolicy === "skip") {
          plannedAction = "skip";
          plannedSlug = matched.relativeDir;
          defaultSelected = false;
          resolvedTarget = {
            action: "skip",
            relativeDir: matched.relativeDir,
            targetDir: matched.dirPath,
            targetSkillId: matched.id,
            targetRealDir: matched.realDirPath,
            allowOverwrite: false,
          };
        } else if (conflictPolicy === "overwrite") {
          if (isGroupParentRelativeDir(matched.relativeDir, personalSkills)) {
            targetError = `目标目录「${matched.relativeDir}」包含其他子技能，禁止覆盖以避免误删无关技能。`;
            plannedAction = "invalid";
            plannedSlug = matched.relativeDir;
            defaultSelected = false;
            resolvedTarget = {
              action: "invalid",
              relativeDir: matched.relativeDir,
              targetDir: matched.dirPath,
              targetSkillId: matched.id,
              targetRealDir: matched.realDirPath,
              allowOverwrite: false,
              error: targetError,
            };
          } else {
            plannedAction = "overwrite";
            plannedSlug = matched.relativeDir;
            usedRelativeDirsLower.add(matched.relativeDir.toLowerCase());
            resolvedTarget = {
              action: "overwrite",
              relativeDir: matched.relativeDir,
              targetDir: matched.dirPath,
              targetSkillId: matched.id,
              targetRealDir: matched.realDirPath,
              allowOverwrite: true,
            };
          }
        } else {
          plannedAction = "rename";
          plannedSlug = allocatePreviewRenameSlug(targetSlug, usedRelativeDirsLower);
          usedRelativeDirsLower.add(plannedSlug.toLowerCase());
          batchRelativeDirsLower.add(plannedSlug.toLowerCase());
          resolvedTarget = {
            action: "rename",
            relativeDir: plannedSlug,
            targetDir: targetDirForRelative(plannedSlug),
            allowOverwrite: false,
          };
        }
      } else if (isGroupParentRelativeDir(targetSlug, personalSkills)) {
        if (conflictPolicy === "rename") {
          plannedAction = "rename";
          plannedSlug = allocatePreviewRenameSlug(targetSlug, usedRelativeDirsLower);
          usedRelativeDirsLower.add(plannedSlug.toLowerCase());
          batchRelativeDirsLower.add(plannedSlug.toLowerCase());
          resolvedTarget = {
            action: "rename",
            relativeDir: plannedSlug,
            targetDir: targetDirForRelative(plannedSlug),
            allowOverwrite: false,
          };
        } else {
          targetError = `目标目录「${targetSlug}」为包含其他子技能的分组父目录，禁止写入或覆盖以避免误删无关技能。请改用「另存副本」或调整目录结构。`;
          plannedAction = "invalid";
          plannedSlug = targetSlug;
          defaultSelected = false;
          resolvedTarget = {
            action: "invalid",
            relativeDir: targetSlug,
            targetDir: targetDirForRelative(targetSlug),
            allowOverwrite: false,
            error: targetError,
          };
        }
      } else if (occupiedDiskEntry !== undefined) {
        effectiveConflict = {
          skillId: `personal:${occupiedDiskEntry.name}`,
          name: occupiedDiskEntry.name,
          source: "personal",
          slug: occupiedDiskEntry.name,
        };
        if (conflictPolicy === "skip") {
          plannedAction = "skip";
          plannedSlug = occupiedDiskEntry.name;
          defaultSelected = false;
          warnings.push(
            `目标目录「${occupiedDiskEntry.name}」已被非技能文件或无效 SKILL.md 占用，已按策略跳过。`,
          );
          resolvedTarget = {
            action: "skip",
            relativeDir: occupiedDiskEntry.name,
            targetDir: targetDirForRelative(occupiedDiskEntry.name),
            allowOverwrite: false,
          };
        } else if (conflictPolicy === "overwrite") {
          targetError =
            occupiedDiskEntry.kind === "symlink"
              ? `目标路径「${occupiedDiskEntry.name}」为符号链接，已禁止覆盖以避免写入外部路径。请跳过或改用「另存副本」。`
              : `目标目录「${occupiedDiskEntry.name}」已被非技能文件或无效 SKILL.md 占用，已拒绝覆盖以避免误删现有文件。请跳过或改用「另存副本」。`;
          plannedAction = "invalid";
          plannedSlug = occupiedDiskEntry.name;
          defaultSelected = false;
          resolvedTarget = {
            action: "invalid",
            relativeDir: occupiedDiskEntry.name,
            targetDir: targetDirForRelative(occupiedDiskEntry.name),
            allowOverwrite: false,
            error: targetError,
          };
        } else {
          plannedAction = "rename";
          plannedSlug = allocatePreviewRenameSlug(targetSlug, usedRelativeDirsLower);
          usedRelativeDirsLower.add(plannedSlug.toLowerCase());
          batchRelativeDirsLower.add(plannedSlug.toLowerCase());
          batchRelativeDirByLowerName.set(lowerName, plannedSlug);
          warnings.push(
            `目标目录「${occupiedDiskEntry.name}」已被非技能文件或无效 SKILL.md 占用，将另存为副本「${plannedSlug}」。`,
          );
          resolvedTarget = {
            action: "rename",
            relativeDir: plannedSlug,
            targetDir: targetDirForRelative(plannedSlug),
            allowOverwrite: false,
          };
        }
      } else if (
        batchRelativeDirsLower.has(targetSlug.toLowerCase()) ||
        batchRelativeDirByLowerName.has(lowerName)
      ) {
        const batchTargetRelDir = batchRelativeDirByLowerName.get(lowerName) ?? targetSlug;
        if (conflictPolicy === "skip") {
          plannedAction = "skip";
          plannedSlug = batchTargetRelDir;
          defaultSelected = false;
          warnings.push("本次待导入列表中存在同名或同目录项，按策略跳过重复项");
          resolvedTarget = {
            action: "skip",
            relativeDir: batchTargetRelDir,
            targetDir: targetDirForRelative(batchTargetRelDir),
            allowOverwrite: false,
          };
        } else if (conflictPolicy === "overwrite") {
          plannedAction = "overwrite";
          plannedSlug = batchTargetRelDir;
          resolvedTarget = {
            action: "overwrite",
            relativeDir: batchTargetRelDir,
            targetDir: targetDirForRelative(batchTargetRelDir),
            allowOverwrite: true,
          };
        } else {
          plannedAction = "rename";
          plannedSlug = allocatePreviewRenameSlug(targetSlug, usedRelativeDirsLower);
          usedRelativeDirsLower.add(plannedSlug.toLowerCase());
          batchRelativeDirsLower.add(plannedSlug.toLowerCase());
          resolvedTarget = {
            action: "rename",
            relativeDir: plannedSlug,
            targetDir: targetDirForRelative(plannedSlug),
            allowOverwrite: false,
          };
        }
      } else {
        usedRelativeDirsLower.add(targetSlug.toLowerCase());
        batchRelativeDirsLower.add(targetSlug.toLowerCase());
        batchRelativeDirByLowerName.set(lowerName, targetSlug);
        resolvedTarget = {
          action: "import",
          relativeDir: targetSlug,
          targetDir: targetDirForRelative(targetSlug),
          allowOverwrite: false,
        };
      }

      const status =
        targetError !== undefined
          ? "invalid"
          : parsed.needsNormalization ||
              decoded.encoding !== "utf-8" ||
              item.manifestFilename !== "SKILL.md"
            ? "needs_repair"
            : "ready";

      const contentFingerprint = sha256Hex(
        JSON.stringify([
          sha256Hex(rawBytes),
          companions.fingerprintParts,
          item.originKind,
          item.originalEnabled ?? null,
        ]),
      ).slice(0, 24);

      internalCandidates.push({
        sourceDir: item.dirPath,
        normalizedMarkdown: parsed.normalizedMarkdown,
        resolvedTarget,
        publicCandidate: {
          candidateId,
          name: parsed.name,
          description: parsed.description,
          targetSlug,
          sourcePath: item.dirPath,
          sourceDisplayPath: item.displayPath,
          sourceFileName: item.manifestFilename,
          originKind: item.originKind,
          ...(item.workspaceName !== undefined ? { workspaceName: item.workspaceName } : {}),
          ...(item.workspaceSlug !== undefined ? { workspaceSlug: item.workspaceSlug } : {}),
          ...(item.originalEnabled !== undefined ? { originalEnabled: item.originalEnabled } : {}),
          companionFileCount: companions.count,
          encoding: decoded.encoding,
          status,
          defaultSelected,
          ...(effectiveConflict !== undefined ? { conflictWith: effectiveConflict } : {}),
          plannedAction,
          plannedSlug,
          repairs: parsed.repairs,
          warnings,
          ...(targetError !== undefined ? { error: targetError } : {}),
          ...(mergedMeta !== undefined ? { sourceMeta: mergedMeta } : {}),
          contentFingerprint,
        },
      });
    }

    if (effectivePersonalBaseDir !== undefined) {
      const overlapIndices = new Set<number>();
      for (let i = 0; i < internalCandidates.length; i += 1) {
        const entryA = internalCandidates[i]!;
        if (
          entryA.resolvedTarget.action !== "import" &&
          entryA.resolvedTarget.action !== "overwrite" &&
          entryA.resolvedTarget.action !== "rename"
        ) {
          continue;
        }
        const targetDirA =
          entryA.resolvedTarget.targetDir ??
          resolve(effectivePersonalBaseDir, entryA.resolvedTarget.relativeDir);
        if (entryA.sourceDir.length > 0 && arePathsOverlapping(entryA.sourceDir, targetDirA)) {
          overlapIndices.add(i);
        }
        for (const protectedPath of protectedInputPaths) {
          if (arePathsOverlapping(targetDirA, protectedPath)) {
            overlapIndices.add(i);
          }
        }
        for (let j = 0; j < internalCandidates.length; j += 1) {
          if (i === j) continue;
          const entryB = internalCandidates[j]!;
          if (entryB.sourceDir.length === 0) continue;
          if (arePathsOverlapping(targetDirA, entryB.sourceDir)) {
            overlapIndices.add(i);
            overlapIndices.add(j);
          }
        }
      }

      const overlapMessage = "导入来源路径与目标目录存在路径重叠，已禁止写入以保护源文件。";
      for (const idx of overlapIndices) {
        const prev = internalCandidates[idx]!;
        internalCandidates[idx] = {
          ...prev,
          resolvedTarget: {
            ...prev.resolvedTarget,
            action: "invalid",
            allowOverwrite: false,
            error: overlapMessage,
          },
          publicCandidate: {
            ...prev.publicCandidate,
            status: "invalid",
            defaultSelected: false,
            plannedAction: "invalid",
            error: overlapMessage,
          },
        };
      }
    }

    const candidates = internalCandidates.map((entry) => entry.publicCandidate);
    const personalStateDigest =
      inspectedPersonal !== undefined
        ? inspectedPersonal.personalStateDigest
        : sha256Hex(
            JSON.stringify(
              personalSkills
                .map((skill) => [skill.id, skill.name, skill.relativeDir, skill.diskDigest])
                .sort((a, b) => a[0]!.localeCompare(b[0]!)),
            ),
          ).slice(0, 24);

    const previewFingerprint = sha256Hex(
      JSON.stringify({
        sourceKind: request.sourceKind,
        conflictPolicy,
        preserveLegacyDisabledState,
        personalStateDigest,
        candidates: internalCandidates.map((entry) => [
          entry.publicCandidate.candidateId,
          entry.publicCandidate.contentFingerprint,
          entry.publicCandidate.targetSlug,
          entry.publicCandidate.plannedAction,
          entry.publicCandidate.plannedSlug,
          entry.resolvedTarget.relativeDir,
          entry.resolvedTarget.targetSkillId ?? "",
          entry.resolvedTarget.error ?? "",
        ]),
      }),
    ).slice(0, 32);

    const summary = {
      total: candidates.length,
      ready: candidates.filter((c) => c.status === "ready").length,
      needsRepair: candidates.filter((c) => c.status === "needs_repair").length,
      invalid: candidates.filter((c) => c.status === "invalid").length,
      conflicts: candidates.filter((c) => c.conflictWith !== undefined).length,
      selectedDefault: candidates.filter((c) => c.defaultSelected).length,
    };

    return {
      preview: {
        sourceKind: request.sourceKind,
        previewFingerprint,
        conflictPolicy,
        preserveLegacyDisabledState,
        candidates,
        warnings: topWarnings,
        summary,
      },
      internalCandidates,
      cleanupDirs,
      protectedInputPaths,
    };
  } catch (error) {
    for (const dir of cleanupDirs) {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
    throw error;
  }
}

export async function previewSkillImport(
  request: SkillImportSourceRequest,
  existingSkills: readonly SkillSummary[],
  options?: PreviewSkillImportOptions,
): Promise<SkillImportPreviewResult> {
  const outcome = await buildInternalImportPreview(request, existingSkills, options);
  try {
    return outcome.preview;
  } finally {
    for (const dir of outcome.cleanupDirs) {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}

async function copySafeCompanionFilesToStaging(
  sourceDir: string,
  stagingDir: string,
  manifestFilename: string,
): Promise<void> {
  const realSourceRoot = await realpath(sourceDir);
  const realStagingRoot = await realpath(stagingDir);

  const walk = async (
    currentSrcDir: string,
    relDir: string,
    ancestors: ReadonlySet<string>,
  ): Promise<void> => {
    let entries;
    try {
      entries = await readdir(currentSrcDir, { withFileTypes: true });
    } catch (error) {
      throw new SkillImportError(
        "IO_ERROR",
        `复制附属目录「${relDir || "."}」失败：${formatFsError(error)}`,
        400,
      );
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      if (relDir.length === 0 && entry.name.toLowerCase() === manifestFilename.toLowerCase()) {
        continue;
      }
      if (IGNORED_SCAN_DIRS.has(entry.name) || entry.name === ".DS_Store") continue;
      if (isWindowsReservedSkillSegment(entry.name)) continue;

      const srcPath = join(currentSrcDir, entry.name);
      const nextRel = relDir.length > 0 ? join(relDir, entry.name) : entry.name;
      const dstPath = resolve(realStagingRoot, nextRel);
      if (!isPathStrictlyInsideDir(realStagingRoot, dstPath)) {
        throw new SkillImportError("PATH_TRAVERSAL", `附属文件路径越界：${nextRel}`, 400);
      }

      let srcLstat;
      try {
        srcLstat = await lstat(srcPath);
      } catch (error) {
        throw new SkillImportError(
          "IO_ERROR",
          `读取附属项「${nextRel}」失败：${formatFsError(error)}`,
          400,
        );
      }
      if (srcLstat.isSymbolicLink()) {
        continue;
      }

      if (srcLstat.isDirectory()) {
        let childReal: string;
        try {
          childReal = await realpath(srcPath);
        } catch (error) {
          throw new SkillImportError(
            "IO_ERROR",
            `解析附属目录「${nextRel}」失败：${formatFsError(error)}`,
            400,
          );
        }
        if (!isPathStrictlyInsideDir(realSourceRoot, childReal) || ancestors.has(childReal)) {
          throw new SkillImportError(
            "SYMLINK_BLOCKED",
            `附属目录「${nextRel}」超出源目录边界或存在循环引用，已拒绝复制。`,
            400,
          );
        }
        await mkdir(dstPath, { recursive: true });
        const nextAncestors = new Set(ancestors);
        nextAncestors.add(childReal);
        await walk(srcPath, nextRel, nextAncestors);
        continue;
      }

      if (srcLstat.isFile()) {
        if (srcLstat.nlink > 1) {
          throw new SkillImportError(
            "SYMLINK_BLOCKED",
            `附属文件「${nextRel}」为硬链接，出于安全限制已拒绝复制。`,
            400,
          );
        }
        await mkdir(dirname(dstPath), { recursive: true });
        await copyFile(srcPath, dstPath, constants.COPYFILE_EXCL);
        await chmod(dstPath, srcLstat.mode & 0o666);
        continue;
      }

      throw new SkillImportError(
        "SYMLINK_BLOCKED",
        `附属项「${nextRel}」不是常规文件或目录，已拒绝复制。`,
        400,
      );
    }
  };

  await walk(realSourceRoot, "", new Set([realSourceRoot]));
}

async function hasNestedSkillManifestOnDisk(
  targetDir: string,
  depth = 0,
  ancestors?: ReadonlySet<string>,
): Promise<boolean> {
  if (depth >= SKILL_GROUP_DEPTH) return false;
  const realCurrent = await realpath(targetDir).catch(() => null);
  if (realCurrent === null) return false;
  const seen = ancestors ?? new Set([realCurrent]);
  const entries = await readdir(targetDir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
    const childPath = join(targetDir, entry.name);
    const childLstat = await lstat(childPath).catch(() => null);
    if (childLstat === null || childLstat.isSymbolicLink() || !childLstat.isDirectory()) {
      continue;
    }
    const childReal = await realpath(childPath).catch(() => null);
    if (childReal === null || seen.has(childReal)) continue;
    const childManifest = await findSkillManifestFilename(childPath);
    if (childManifest !== null) {
      return true;
    }
    const nextSeen = new Set(seen);
    nextSeen.add(childReal);
    if (await hasNestedSkillManifestOnDisk(childPath, depth + 1, nextSeen)) {
      return true;
    }
  }
  return false;
}

async function hasValidSkillManifestOnDisk(dirPath: string): Promise<boolean> {
  const manifestName = await findSkillManifestFilename(dirPath);
  if (manifestName === null) {
    return false;
  }
  const manifestPath = join(dirPath, manifestName);
  const manifestLstat = await lstat(manifestPath).catch(() => null);
  if (manifestLstat === null || manifestLstat.isSymbolicLink() || !manifestLstat.isFile()) {
    return false;
  }
  let rawBytes: Buffer;
  try {
    rawBytes = await readFile(manifestPath);
  } catch {
    return false;
  }
  let raw: string;
  try {
    raw = new TextDecoder("utf-8", { fatal: true }).decode(rawBytes);
  } catch {
    return false;
  }
  return parseSkillFrontmatter(raw).ok;
}

function parseSafeTargetRelativeSegments(
  relativeDir: string,
  allowNested: boolean,
): readonly string[] {
  const normalized = relativeDir.replaceAll("\\", "/").replace(/^\/+|\/+$/g, "");
  const segments = normalized.split("/").filter((segment) => segment.length > 0);
  if (segments.length === 0 || segments.length > SKILL_GROUP_DEPTH) {
    throw new SkillImportError("PATH_TRAVERSAL", `非法的技能目标目录：${relativeDir}`, 400);
  }
  if (!allowNested && segments.length > 1) {
    throw new SkillImportError("PATH_TRAVERSAL", `非法的技能目录名：${relativeDir}`, 400);
  }
  for (const seg of segments) {
    if (
      seg === "." ||
      seg === ".." ||
      seg.includes("\0") ||
      seg.includes(":") ||
      isWindowsReservedSkillSegment(seg)
    ) {
      throw new SkillImportError("PATH_TRAVERSAL", `非法的技能目录段：${relativeDir}`, 400);
    }
  }
  if (!allowNested && !isValidSkillSlug(segments[0]!)) {
    throw new SkillImportError("PATH_TRAVERSAL", `非法的技能目录名：${relativeDir}`, 400);
  }
  return segments;
}

async function writeImportedSkillAtomic(input: {
  readonly personalDir: string;
  readonly relativeDir: string;
  readonly content: string;
  readonly sourceDir: string;
  readonly sourceManifestFilename: string;
  readonly allowOverwrite: boolean;
  readonly expectedTargetRealDir?: string | undefined;
  readonly protectedSourcePaths?: readonly string[] | undefined;
  readonly renameDir?: ((oldPath: string, newPath: string) => Promise<void>) | undefined;
}): Promise<{ readonly id: string; readonly slug: string; readonly dirPath: string }> {
  const segments = parseSafeTargetRelativeSegments(input.relativeDir, input.allowOverwrite);
  const verifiedParsed = parseSkillFrontmatter(input.content);
  if (!verifiedParsed.ok) {
    throw new SkillImportError(
      "INVALID_REQUEST",
      `SKILL.md 校验失败：${verifiedParsed.error}`,
      400,
    );
  }

  const realPersonalDir = await assertSafePersonalOutputDir(input.personalDir);
  let parentCursor = realPersonalDir;
  for (let index = 0; index < segments.length - 1; index += 1) {
    parentCursor = join(parentCursor, segments[index]!);
    let parentInfo;
    try {
      parentInfo = await lstat(parentCursor);
    } catch {
      throw new SkillImportError("PATH_TRAVERSAL", "目标分组父目录不存在或不可访问。", 400);
    }
    if (parentInfo.isSymbolicLink() || !parentInfo.isDirectory()) {
      throw new SkillImportError("SYMLINK_BLOCKED", "禁止写入符号链接分组目录。", 400);
    }
    const parentReal = await realpath(parentCursor);
    if (!isPathStrictlyInsideDir(realPersonalDir, parentReal)) {
      throw new SkillImportError("PATH_TRAVERSAL", "目标分组目录真实路径越界。", 400);
    }
  }

  const targetDir = resolve(realPersonalDir, ...segments);
  if (!isPathStrictlyInsideDir(realPersonalDir, targetDir)) {
    throw new SkillImportError("PATH_TRAVERSAL", "技能目标路径越界。", 400);
  }

  const realSourceDir = await realpath(input.sourceDir);
  if (arePathsOverlapping(realSourceDir, targetDir)) {
    throw new SkillImportError(
      "SECURITY_BLOCKED",
      "导入来源路径与目标目录存在路径重叠，已禁止写入以保护源文件。",
      400,
    );
  }
  for (const protectedPath of input.protectedSourcePaths ?? []) {
    if (arePathsOverlapping(targetDir, protectedPath)) {
      throw new SkillImportError(
        "SECURITY_BLOCKED",
        "导入来源路径与目标目录存在路径重叠，已禁止写入以保护源文件。",
        400,
      );
    }
  }

  const existingStat = await lstat(targetDir).catch((err: NodeJS.ErrnoException) => {
    if (err.code === "ENOENT") return null;
    throw err;
  });
  if (existingStat !== null) {
    if (existingStat.isSymbolicLink() || !existingStat.isDirectory()) {
      throw new SkillImportError("SYMLINK_BLOCKED", "禁止写入符号链接或非目录目标。", 400);
    }
    const realExisting = await realpath(targetDir);
    if (!isPathStrictlyInsideDir(realPersonalDir, realExisting)) {
      throw new SkillImportError("PATH_TRAVERSAL", "目标目录真实路径越界。", 400);
    }
    if (
      input.expectedTargetRealDir !== undefined &&
      normalizePathForCompare(realExisting) !== normalizePathForCompare(input.expectedTargetRealDir)
    ) {
      throw new SkillImportError(
        "PREVIEW_DRIFTED",
        "目标目录身份已发生变化，请刷新预览后再执行导入。",
        409,
      );
    }
    if (await hasNestedSkillManifestOnDisk(targetDir)) {
      throw new SkillImportError(
        "SECURITY_BLOCKED",
        `目标目录「${segments.join("/")}」包含其他子技能目录，禁止覆盖以避免误删无关技能。`,
        400,
      );
    }
    if (!input.allowOverwrite) {
      throw new SkillImportError("IO_ERROR", `目标目录「${segments.join("/")}」已存在。`, 409);
    }
    if (!(await hasValidSkillManifestOnDisk(targetDir))) {
      throw new SkillImportError(
        "SECURITY_BLOCKED",
        `目标目录「${segments.join("/")}」已被非技能文件或无效 SKILL.md 占用，已禁止覆盖以避免误删现有文件。`,
        409,
      );
    }
  }

  const parentDir = dirname(targetDir);
  const token = randomBytes(6).toString("hex");
  const stagingDir = join(parentDir, `.import-staging-${process.pid}-${token}`);
  const backupDir = join(parentDir, `.import-backup-${process.pid}-${token}`);
  if (
    arePathsOverlapping(realSourceDir, stagingDir) ||
    arePathsOverlapping(realSourceDir, backupDir)
  ) {
    throw new SkillImportError(
      "SECURITY_BLOCKED",
      "导入来源路径与暂存目录存在路径重叠，已禁止写入以保护源文件。",
      400,
    );
  }
  for (const protectedPath of input.protectedSourcePaths ?? []) {
    if (
      arePathsOverlapping(stagingDir, protectedPath) ||
      arePathsOverlapping(backupDir, protectedPath)
    ) {
      throw new SkillImportError(
        "SECURITY_BLOCKED",
        "导入来源路径与暂存目录存在路径重叠，已禁止写入以保护源文件。",
        400,
      );
    }
  }

  await mkdir(stagingDir, { mode: 0o700 });
  let movedExistingToBackup = false;

  try {
    await copySafeCompanionFilesToStaging(
      input.sourceDir,
      stagingDir,
      input.sourceManifestFilename,
    );
    const stagedManifest = join(stagingDir, "SKILL.md");
    await writeFile(stagedManifest, input.content, "utf8");
    const readBack = await readFile(stagedManifest, "utf8");
    const readBackParsed = parseSkillFrontmatter(readBack);
    if (!readBackParsed.ok) {
      throw new SkillImportError("IO_ERROR", `写入校验失败：${readBackParsed.error}`, 500);
    }

    const renameFn = input.renameDir ?? rename;
    if (existingStat !== null) {
      await renameFn(targetDir, backupDir);
      movedExistingToBackup = true;
    }

    await renameFn(stagingDir, targetDir);
    if (movedExistingToBackup) {
      await rm(backupDir, { recursive: true, force: true }).catch(() => undefined);
    }

    return {
      id: buildStableSkillId("personal", targetDir, realPersonalDir),
      slug: segments.join("/"),
      dirPath: targetDir,
    };
  } catch (error) {
    if (movedExistingToBackup) {
      await rm(targetDir, { recursive: true, force: true }).catch(() => undefined);
      await rename(backupDir, targetDir).catch(() => undefined);
    }
    await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}

function allocateRenamedSkillName(
  baseName: string,
  occupiedLowerNames: Set<string>,
): string {
  const trimmed = baseName.trim() || "skill";
  for (let suffix = 2; suffix < 10_000; suffix += 1) {
    const candidate = `${trimmed}-${suffix}`;
    if (!occupiedLowerNames.has(candidate.toLowerCase())) {
      occupiedLowerNames.add(candidate.toLowerCase());
      return candidate;
    }
  }
  return `${trimmed}-copy`;
}

export interface ExecuteSkillImportOptions {
  readonly personalDir: string;
  readonly existingSkills: readonly SkillSummary[];
  readonly beforeWriteDisabledSkill?: (skillId: string) => Promise<boolean | void>;
  readonly rollbackDisabledSkill?: (skillId: string) => Promise<void>;
  readonly renameDir?: ((oldPath: string, newPath: string) => Promise<void>) | undefined;
}

export async function executeSkillImport(
  input: SkillImportExecuteInput,
  options: ExecuteSkillImportOptions,
): Promise<SkillImportExecutionOutcome> {
  const expectedFp = input.expectedPreviewFingerprint?.trim();
  if (!expectedFp) {
    throw new SkillImportError("INVALID_REQUEST", "请先预览后再执行技能导入。", 400);
  }

  const outcome = await buildInternalImportPreview(input, options.existingSkills, {
    personalDir: options.personalDir,
  });
  try {
    if (outcome.preview.previewFingerprint !== expectedFp) {
      throw new SkillImportError(
        "PREVIEW_DRIFTED",
        "源目录内容或当前技能列表已发生变化，请刷新预览后再执行导入。",
        409,
      );
    }

    const realPersonalDir = await assertSafePersonalOutputDir(options.personalDir);

    const selectedSet =
      input.selectedCandidateIds !== undefined
        ? new Set(input.selectedCandidateIds)
        : new Set(
            outcome.preview.candidates
              .filter((candidate) => candidate.defaultSelected)
              .map((candidate) => candidate.candidateId),
          );

    const conflictPolicy = outcome.preview.conflictPolicy;
    const preserveLegacyDisabledState = outcome.preview.preserveLegacyDisabledState;
    const livePersonal = await inspectPersonalDirOnDisk(realPersonalDir);
    const occupiedLowerNames = new Set(
      livePersonal.personalSkills.map((skill) => skill.name.trim().toLowerCase()),
    );
    const usedBatchRelativeDirsLower = new Set<string>(livePersonal.existingTopEntriesLower);
    const batchWrittenRelativeDirsLower = new Set<string>();
    for (const skill of livePersonal.personalSkills) {
      usedBatchRelativeDirsLower.add(skill.relativeDir.toLowerCase());
    }

    const selectedEntries = outcome.internalCandidates.filter((entry) =>
      selectedSet.has(entry.publicCandidate.candidateId),
    );
    const preCommitOverlapIds = new Set<string>();
    for (let i = 0; i < selectedEntries.length; i += 1) {
      const entryA = selectedEntries[i]!;
      const actionA = entryA.resolvedTarget.action;
      if (actionA !== "import" && actionA !== "overwrite" && actionA !== "rename") {
        continue;
      }
      const targetDirA = resolve(realPersonalDir, entryA.resolvedTarget.relativeDir);
      if (entryA.sourceDir.length > 0 && arePathsOverlapping(entryA.sourceDir, targetDirA)) {
        preCommitOverlapIds.add(entryA.publicCandidate.candidateId);
      }
      for (const protectedPath of outcome.protectedInputPaths) {
        if (arePathsOverlapping(targetDirA, protectedPath)) {
          preCommitOverlapIds.add(entryA.publicCandidate.candidateId);
        }
      }
      for (const entryB of outcome.internalCandidates) {
        if (entryB.publicCandidate.candidateId === entryA.publicCandidate.candidateId) continue;
        if (entryB.sourceDir.length === 0) continue;
        if (arePathsOverlapping(targetDirA, entryB.sourceDir)) {
          preCommitOverlapIds.add(entryA.publicCandidate.candidateId);
          preCommitOverlapIds.add(entryB.publicCandidate.candidateId);
        }
      }
    }

    const reports: SkillImportItemReport[] = [];
    const newlyDisabledSkillIds: string[] = [];
    let importedCount = 0;
    let overwrittenCount = 0;
    let renamedCount = 0;
    let skippedCount = 0;
    let failedCount = 0;

    for (const entry of selectedEntries) {
      const candidate = entry.publicCandidate;

      if (preCommitOverlapIds.has(candidate.candidateId)) {
        failedCount += 1;
        reports.push({
          candidateId: candidate.candidateId,
          name: candidate.name,
          sourcePath: candidate.sourceDisplayPath,
          status: "failed",
          reason: "导入来源路径与目标目录存在路径重叠，已禁止写入以保护源文件。",
          warnings: candidate.warnings,
          ...(candidate.sourceMeta !== undefined ? { sourceMeta: candidate.sourceMeta } : {}),
        });
        continue;
      }

      if (candidate.status === "invalid" || entry.resolvedTarget.action === "invalid") {
        failedCount += 1;
        reports.push({
          candidateId: candidate.candidateId,
          name: candidate.name,
          sourcePath: candidate.sourceDisplayPath,
          status: "failed",
          reason: entry.resolvedTarget.error ?? candidate.error ?? "技能文件格式无效，无法导入。",
          warnings: candidate.warnings,
          ...(candidate.sourceMeta !== undefined ? { sourceMeta: candidate.sourceMeta } : {}),
        });
        continue;
      }

      if (entry.resolvedTarget.action === "skip") {
        skippedCount += 1;
        reports.push({
          candidateId: candidate.candidateId,
          name: candidate.name,
          slug: entry.resolvedTarget.relativeDir,
          sourcePath: candidate.sourceDisplayPath,
          status: "skipped",
          reason: "个人技能目录中已存在同名技能，已按策略跳过。",
          warnings: candidate.warnings,
          ...(candidate.sourceMeta !== undefined ? { sourceMeta: candidate.sourceMeta } : {}),
        });
        continue;
      }

      try {
        let finalRelativeDir = entry.resolvedTarget.relativeDir;
        let finalContent = entry.normalizedMarkdown;
        let finalName = candidate.name;
        let allowOverwrite = entry.resolvedTarget.allowOverwrite;
        let outcomeStatus: "imported" | "overwritten" | "renamed" =
          entry.resolvedTarget.action === "overwrite"
            ? "overwritten"
            : entry.resolvedTarget.action === "rename"
              ? "renamed"
              : "imported";

        if (entry.resolvedTarget.action === "rename") {
          const plannedCandidatePath = resolve(realPersonalDir, finalRelativeDir);
          const plannedExists =
            usedBatchRelativeDirsLower.has(finalRelativeDir.toLowerCase()) ||
            (await lstat(plannedCandidatePath).then(() => true).catch(() => false));
          if (plannedExists) {
            finalRelativeDir = await allocateFreshPersonalSlug(
              realPersonalDir,
              candidate.targetSlug,
            );
          }
          finalName = allocateRenamedSkillName(candidate.name, occupiedLowerNames);
          const rewritten = rewriteSkillFrontmatterName(finalContent, finalName);
          if (rewritten === null) {
            throw new SkillImportError("INVALID_REQUEST", "无法为副本更新技能名称。", 400);
          }
          finalContent = rewritten;
          allowOverwrite = false;
        } else if (entry.resolvedTarget.action === "overwrite") {
          const plannedTargetPath = resolve(realPersonalDir, finalRelativeDir);
          const existsOnDisk = await lstat(plannedTargetPath)
            .then(() => true)
            .catch(() => false);
          if (!existsOnDisk && entry.resolvedTarget.targetSkillId === undefined) {
            outcomeStatus = "imported";
            allowOverwrite = false;
          } else if (
            existsOnDisk &&
            entry.resolvedTarget.targetSkillId === undefined &&
            !batchWrittenRelativeDirsLower.has(finalRelativeDir.toLowerCase())
          ) {
            throw new SkillImportError(
              "SECURITY_BLOCKED",
              `目标目录「${finalRelativeDir}」已被非技能文件或无效 SKILL.md 占用，已拒绝覆盖以避免误删现有文件。`,
              409,
            );
          }
        }

        const plannedTargetDir = resolve(realPersonalDir, finalRelativeDir);
        const plannedSkillId = buildStableSkillId("personal", plannedTargetDir, realPersonalDir);
        const shouldPreserveDisabled =
          preserveLegacyDisabledState && candidate.originalEnabled === false;

        let disabledNewlyAdded = false;
        if (shouldPreserveDisabled && options.beforeWriteDisabledSkill !== undefined) {
          const added = await options.beforeWriteDisabledSkill(plannedSkillId);
          disabledNewlyAdded = added !== false;
        }

        let written: { readonly id: string; readonly slug: string; readonly dirPath: string };
        try {
          written = await writeImportedSkillAtomic({
            personalDir: options.personalDir,
            relativeDir: finalRelativeDir,
            content: finalContent,
            sourceDir: entry.sourceDir,
            sourceManifestFilename: candidate.sourceFileName,
            allowOverwrite,
            expectedTargetRealDir: entry.resolvedTarget.targetRealDir,
            protectedSourcePaths: outcome.protectedInputPaths,
            renameDir: options.renameDir,
          });
        } catch (writeError) {
          if (disabledNewlyAdded && options.rollbackDisabledSkill !== undefined) {
            await options.rollbackDisabledSkill(plannedSkillId).catch(() => undefined);
          }
          throw writeError;
        }

        usedBatchRelativeDirsLower.add(written.slug.toLowerCase());
        batchWrittenRelativeDirsLower.add(written.slug.toLowerCase());
        occupiedLowerNames.add(finalName.trim().toLowerCase());

        let preservedDisabled = false;
        if (shouldPreserveDisabled) {
          newlyDisabledSkillIds.push(written.id);
          preservedDisabled = true;
        }

        if (outcomeStatus === "imported") importedCount += 1;
        else if (outcomeStatus === "overwritten") overwrittenCount += 1;
        else renamedCount += 1;

        reports.push({
          candidateId: candidate.candidateId,
          name: finalName,
          slug: written.slug,
          skillId: written.id,
          sourcePath: candidate.sourceDisplayPath,
          status: outcomeStatus,
          ...(preservedDisabled ? { preservedDisabled: true } : {}),
          warnings: candidate.warnings,
          ...(candidate.sourceMeta !== undefined ? { sourceMeta: candidate.sourceMeta } : {}),
        });
      } catch (error) {
        failedCount += 1;
        reports.push({
          candidateId: candidate.candidateId,
          name: candidate.name,
          sourcePath: candidate.sourceDisplayPath,
          status: "failed",
          reason:
            error instanceof Error && error.message.length > 0
              ? error.message
              : "写入技能失败，请检查目录权限或内容格式后重试。",
          warnings: candidate.warnings,
          ...(candidate.sourceMeta !== undefined ? { sourceMeta: candidate.sourceMeta } : {}),
        });
      }
    }

    return {
      report: {
        previewFingerprint: outcome.preview.previewFingerprint,
        conflictPolicy,
        summary: {
          total: reports.length,
          imported: importedCount,
          overwritten: overwrittenCount,
          renamed: renamedCount,
          skipped: skippedCount,
          failed: failedCount,
        },
        items: reports,
      },
      newlyDisabledSkillIds,
      importedAny: importedCount + overwrittenCount + renamedCount > 0,
    };
  } finally {
    for (const dir of outcome.cleanupDirs) {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}
