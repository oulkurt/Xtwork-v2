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
  allocateFreshPersonalSlug,
  buildStableSkillId,
  findSkillManifestFilename,
  isPathStrictlyInsideDir,
  readJsonFileSafe,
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

interface InternalSkillCandidate {
  readonly publicCandidate: SkillImportCandidate;
  readonly normalizedMarkdown: string;
  readonly sourceDir: string;
}

interface InternalPreviewOutcome {
  readonly preview: SkillImportPreviewResult;
  readonly internalCandidates: readonly InternalSkillCandidate[];
  readonly cleanupDirs: readonly string[];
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
  const resolved = resolve(target);
  return process.platform === "win32" || process.platform === "darwin"
    ? resolved.replace(/[\\/]+$/, "").toLowerCase()
    : resolved.replace(/\/+$/, "");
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

export async function assertSafeLocalSourcePath(
  rawPath: string,
  expectedKind: "directory" | "file",
): Promise<string> {
  if (typeof rawPath !== "string" || rawPath.trim().length === 0) {
    throw new SkillImportError("INVALID_REQUEST", "源路径不能为空。", 400);
  }
  const trimmed = rawPath.trim();
  if (trimmed.includes("\0")) {
    throw new SkillImportError("PATH_TRAVERSAL", "源路径包含非法空字符。", 400);
  }
  if (isUncOrDevicePath(trimmed)) {
    throw new SkillImportError(
      "UNC_OR_DEVICE_BLOCKED",
      "不支持从 UNC 网络共享路径或 Windows 设备路径直接导入，请先复制到本机目录。",
      400,
    );
  }
  if (hasNtfsAlternateDataStream(trimmed)) {
    throw new SkillImportError(
      "UNC_OR_DEVICE_BLOCKED",
      "不支持包含 NTFS 备用数据流（:）的路径。",
      400,
    );
  }
  if (hasUnsafeWindowsSegments(trimmed)) {
    throw new SkillImportError(
      "PATH_TRAVERSAL",
      "源路径包含非法片段、上级目录跳转或 Windows 保留设备名。",
      400,
    );
  }
  if (!isAbsolute(trimmed)) {
    throw new SkillImportError("PATH_TRAVERSAL", "导入源路径必须为绝对路径。", 400);
  }

  const resolved = resolve(trimmed);
  let targetLstat;
  try {
    targetLstat = await lstat(resolved);
  } catch {
    throw new SkillImportError("IO_ERROR", `找不到指定路径：${trimmed}`, 400);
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

export async function extractArchiveToPrivateTempDir(
  archiveName: string,
  rawBytes: Uint8Array,
): Promise<{ readonly tempDir: string; readonly scanRoot: string }> {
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

  const tempDir = await mkdtemp(join(tmpdir(), "xtwork-skill-import-"));
  await chmod(tempDir, 0o700).catch(() => undefined);
  const realTempDir = await realpath(tempDir);

  try {
    let cursor = cdOffset;
    let totalUncompressed = 0;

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

      const isDirectory = rawEntryName.endsWith("/") || rawEntryName.endsWith("\\") || unixMode === 0o040000;
      const destPath = resolve(realTempDir, safeRelPath);
      if (!isPathStrictlyInsideDir(realTempDir, destPath)) {
        throw new SkillImportError(
          "ZIP_SLIP_BLOCKED",
          `压缩包条目越界：${rawEntryName}`,
          400,
        );
      }

      if (isDirectory) {
        await mkdir(destPath, { recursive: true });
        continue;
      }

      if (uncompressedSize > MAX_ARCHIVE_ENTRY_BYTES) {
        throw new SkillImportError(
          "ZIP_BOMB_LIMIT",
          `压缩包内文件「${safeRelPath}」超过单条 20 MB 上限，已拦截。`,
          400,
        );
      }
      if (totalUncompressed + uncompressedSize > MAX_ARCHIVE_TOTAL_UNCOMPRESSED_BYTES) {
        throw new SkillImportError(
          "ZIP_BOMB_LIMIT",
          "压缩包解压总体积超过 150 MB 上限，已拦截。",
          400,
        );
      }
      if (
        compressionMethod === 8 &&
        compressedSize > 0 &&
        uncompressedSize > 1024 &&
        uncompressedSize / compressedSize > MAX_ARCHIVE_EXPANSION_RATIO
      ) {
        throw new SkillImportError(
          "ZIP_BOMB_LIMIT",
          `压缩包条目「${safeRelPath}」膨胀比超过 100 倍上限，已拦截。`,
          400,
        );
      }

      if (localHeaderOffset + 30 > cdOffset) {
        throw new SkillImportError("INVALID_ARCHIVE", "压缩包本地文件头偏移越界。", 400);
      }
      if (buffer.readUInt32LE(localHeaderOffset) !== LFH_SIGNATURE) {
        throw new SkillImportError("INVALID_ARCHIVE", "压缩包本地文件头签名无效。", 400);
      }

      const lfhNameLen = buffer.readUInt16LE(localHeaderOffset + 26);
      const lfhExtraLen = buffer.readUInt16LE(localHeaderOffset + 28);
      const dataStart = localHeaderOffset + 30 + lfhNameLen + lfhExtraLen;
      const dataEnd = dataStart + compressedSize;
      if (dataEnd > cdOffset) {
        throw new SkillImportError("INVALID_ARCHIVE", "压缩包数据段越界。", 400);
      }

      const compressedSlice = buffer.subarray(dataStart, dataEnd);
      let fileData: Buffer;
      if (compressionMethod === 0) {
        if (compressedSlice.byteLength > MAX_ARCHIVE_ENTRY_BYTES) {
          throw new SkillImportError("ZIP_BOMB_LIMIT", "压缩包单文件体积超限。", 400);
        }
        fileData = compressedSlice;
      } else if (compressionMethod === 8) {
        const remaining = MAX_ARCHIVE_TOTAL_UNCOMPRESSED_BYTES - totalUncompressed;
        fileData = await inflateEntryBounded(
          compressedSlice,
          MAX_ARCHIVE_ENTRY_BYTES,
          remaining,
        );
      } else {
        throw new SkillImportError(
          "INVALID_ARCHIVE",
          `不支持的压缩方式（method=${compressionMethod}）。`,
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
    if (rootManifest === null) {
      const topEntries = (await readdir(realTempDir, { withFileTypes: true })).filter(
        (entry) => entry.name !== "__MACOSX" && entry.name !== ".DS_Store",
      );
      if (topEntries.length === 1 && topEntries[0]!.isDirectory()) {
        scanRoot = join(realTempDir, topEntries[0]!.name);
      }
    }

    return { tempDir: realTempDir, scanRoot };
  } catch (error) {
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
    throw error;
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
    const entries = await readdir(currentDir, { withFileTypes: true }).catch(() => []);
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (relDir.length === 0 && entry.name.toLowerCase() === manifestFilename.toLowerCase()) {
        continue;
      }
      if (IGNORED_SCAN_DIRS.has(entry.name) || entry.name === ".DS_Store") continue;
      if (isWindowsReservedSkillSegment(entry.name)) continue;

      const fullPath = join(currentDir, entry.name);
      const nextRel = relDir.length > 0 ? `${relDir}/${entry.name}` : entry.name;
      const entryInfo = await lstat(fullPath).catch(() => null);
      if (entryInfo === null) continue;

      if (entryInfo.isSymbolicLink()) {
        skippedSymlinks += 1;
        continue;
      }

      if (entryInfo.isDirectory()) {
        const childReal = await realpath(fullPath).catch(() => null);
        if (
          childReal === null ||
          !isPathStrictlyInsideDir(realRoot, childReal) ||
          ancestors.has(childReal)
        ) {
          continue;
        }
        const nextAncestors = new Set(ancestors);
        nextAncestors.add(childReal);
        await walk(fullPath, nextRel, nextAncestors);
        continue;
      }

      if (entryInfo.isFile()) {
        count += 1;
        const fileBytes = await readFile(fullPath).catch(() => null);
        const digest = fileBytes !== null ? sha256Hex(fileBytes).slice(0, 16) : "unreadable";
        fingerprintParts.push(`${nextRel}:${entryInfo.size}:${digest}`);
      }
    }
  };

  await walk(realRoot, "", new Set([realRoot]));
  return { count, fingerprintParts, skippedSymlinks };
}

interface DiscoveredImportDir {
  readonly dirPath: string;
  readonly displayPath: string;
  readonly manifestFilename: string;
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

  const walk = async (
    currentDir: string,
    depth: number,
    ancestors: ReadonlySet<string>,
  ): Promise<void> => {
    const manifestFilename = await findSkillManifestFilename(currentDir);
    if (manifestFilename !== null) {
      const manifestPath = join(currentDir, manifestFilename);
      const manifestLstat = await lstat(manifestPath).catch(() => null);
      if (manifestLstat !== null && !manifestLstat.isSymbolicLink() && manifestLstat.isFile()) {
        results.push({
          dirPath: currentDir,
          displayPath: buildDisplayPath(currentDir),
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
    }

    if (depth >= maxDepth) return;

    const entries = await readdir(currentDir, { withFileTypes: true }).catch(() => []);
    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      if (IGNORED_SCAN_DIRS.has(entry.name) || entry.name.startsWith(".")) continue;
      if (isWindowsReservedSkillSegment(entry.name)) continue;

      const childPath = join(currentDir, entry.name);
      const childLstat = await lstat(childPath).catch(() => null);
      if (childLstat === null || childLstat.isSymbolicLink() || !childLstat.isDirectory()) {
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

function findPersonalConflict(
  existingSkills: readonly SkillSummary[],
  targetSlug: string,
  name: string,
): SkillImportConflictInfo | undefined {
  const lowerSlug = targetSlug.toLowerCase();
  const lowerName = name.trim().toLowerCase();
  for (const skill of existingSkills) {
    if (skill.source !== "personal") continue;
    const skillSlug = basename(skill.path).toLowerCase();
    if (skillSlug === lowerSlug || skill.name.trim().toLowerCase() === lowerName) {
      return {
        skillId: skill.id,
        name: skill.name,
        source: skill.source,
        slug: basename(skill.path),
      };
    }
  }
  return undefined;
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

async function buildInternalImportPreview(
  request: SkillImportSourceRequest,
  existingSkills: readonly SkillSummary[],
): Promise<InternalPreviewOutcome> {
  const conflictPolicy: SkillImportConflictPolicy = request.conflictPolicy ?? "skip";
  const preserveLegacyDisabledState = request.preserveLegacyDisabledState !== false;
  const cleanupDirs: string[] = [];
  const discovered: DiscoveredImportDir[] = [];
  const topWarnings: string[] = [];

  try {
    if (request.sourceKind === "directory") {
      if (!request.directoryPath) {
        throw new SkillImportError("INVALID_REQUEST", "请选择要扫描的技能目录。", 400);
      }
      const safeDir = await assertSafeLocalSourcePath(request.directoryPath, "directory");
      discovered.push(...(await scanImportDirectory(safeDir, { originKind: "folder" })));
    } else if (request.sourceKind === "directories") {
      const dirs = request.directoryPaths ?? [];
      if (dirs.length === 0) {
        throw new SkillImportError("INVALID_REQUEST", "请至少选择一个技能目录。", 400);
      }
      const seenRealDirs = new Set<string>();
      for (const rawDir of dirs) {
        const safeDir = await assertSafeLocalSourcePath(rawDir, "directory");
        const key = normalizePathForCompare(safeDir);
        if (seenRealDirs.has(key)) continue;
        seenRealDirs.add(key);
        discovered.push(...(await scanImportDirectory(safeDir, { originKind: "folder" })));
      }
    } else if (request.sourceKind === "archive") {
      const archivePaths = request.archivePaths ?? [];
      const uploadedArchives = request.archives ?? [];
      if (archivePaths.length === 0 && uploadedArchives.length === 0) {
        throw new SkillImportError("INVALID_REQUEST", "请至少选择一个 .zip 或 .skill 文件。", 400);
      }
      for (const archivePath of archivePaths) {
        const safeFile = await assertSafeLocalSourcePath(archivePath, "file");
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
            originKind: "archive",
          })),
        );
      }
      for (const uploaded of uploadedArchives) {
        const extracted = await extractArchiveToPrivateTempDir(uploaded.name, uploaded.bytes);
        cleanupDirs.push(extracted.tempDir);
        discovered.push(
          ...(await scanImportDirectory(extracted.scanRoot, {
            displayPrefix: uploaded.name,
            originKind: "archive",
          })),
        );
      }
    } else if (request.sourceKind === "legacy") {
      if (!request.legacySourceDir) {
        throw new SkillImportError("INVALID_REQUEST", "缺少旧版小瞳数据目录路径。", 400);
      }
      discovered.push(...(await scanLegacySkillsFromSourceDir(request.legacySourceDir)));
    } else {
      throw new SkillImportError("INVALID_REQUEST", "不支持的技能导入来源类型。", 400);
    }

    const usedSlugsLower = new Set<string>();
    for (const skill of existingSkills) {
      if (skill.source === "personal") {
        usedSlugsLower.add(basename(skill.path).toLowerCase());
      }
    }

    const seenCandidateIds = new Set<string>();
    const internalCandidates: InternalSkillCandidate[] = [];

    for (const item of discovered) {
      const manifestPath = join(item.dirPath, item.manifestFilename);
      const rawBytes = await readFile(manifestPath).catch(() => null);
      const fallbackName = basename(item.dirPath);
      const baseCandidateId = sha256Hex(
        `${item.originKind}|${item.workspaceSlug ?? ""}|${item.displayPath}|${item.manifestFilename}`,
      ).slice(0, 16);
      let candidateId = baseCandidateId;
      let dedup = 2;
      while (seenCandidateIds.has(candidateId)) {
        candidateId = `${baseCandidateId}-${dedup}`;
        dedup += 1;
      }
      seenCandidateIds.add(candidateId);

      const sourceMetaFromFile = await readLegacySourceMetadata(item.dirPath);
      const companions = await countSafeCompanionFiles(item.dirPath, item.manifestFilename);

      if (rawBytes === null) {
        const fallbackSlug = deriveStableSkillSlug(fallbackName, candidateId);
        internalCandidates.push({
          sourceDir: item.dirPath,
          normalizedMarkdown: "",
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
      const personalConflict = findPersonalConflict(existingSkills, targetSlug, parsed.name);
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

      let plannedAction: SkillImportCandidateAction = "import";
      let plannedSlug = targetSlug;

      if (personalConflict !== undefined) {
        if (conflictPolicy === "skip") {
          plannedAction = "skip";
          plannedSlug = personalConflict.slug;
          defaultSelected = false;
        } else if (conflictPolicy === "overwrite") {
          plannedAction = "overwrite";
          plannedSlug = personalConflict.slug;
        } else {
          plannedAction = "rename";
          plannedSlug = allocatePreviewRenameSlug(targetSlug, usedSlugsLower);
          usedSlugsLower.add(plannedSlug.toLowerCase());
        }
      } else if (usedSlugsLower.has(targetSlug.toLowerCase())) {
        if (conflictPolicy === "skip") {
          plannedAction = "skip";
          defaultSelected = false;
          warnings.push("本次待导入列表中存在同名或同目录项，按策略跳过重复项");
        } else if (conflictPolicy === "overwrite") {
          plannedAction = "overwrite";
          plannedSlug = targetSlug;
        } else {
          plannedAction = "rename";
          plannedSlug = allocatePreviewRenameSlug(targetSlug, usedSlugsLower);
          usedSlugsLower.add(plannedSlug.toLowerCase());
        }
      } else {
        usedSlugsLower.add(targetSlug.toLowerCase());
      }

      const status =
        parsed.needsNormalization || decoded.encoding !== "utf-8" || item.manifestFilename !== "SKILL.md"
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
          ...(personalConflict !== undefined ? { conflictWith: personalConflict } : {}),
          plannedAction,
          plannedSlug,
          repairs: parsed.repairs,
          warnings,
          ...(mergedMeta !== undefined ? { sourceMeta: mergedMeta } : {}),
          contentFingerprint,
        },
      });
    }

    const candidates = internalCandidates.map((entry) => entry.publicCandidate);
    const personalStateDigest = sha256Hex(
      JSON.stringify(
        existingSkills
          .filter((skill) => skill.source === "personal")
          .map((skill) => [skill.id, skill.name, basename(skill.path), skill.updatedAt])
          .sort((a, b) => a[0]!.localeCompare(b[0]!)),
      ),
    ).slice(0, 16);

    const previewFingerprint = sha256Hex(
      JSON.stringify({
        sourceKind: request.sourceKind,
        conflictPolicy,
        preserveLegacyDisabledState,
        personalStateDigest,
        candidates: candidates.map((c) => [
          c.candidateId,
          c.contentFingerprint,
          c.targetSlug,
          c.plannedAction,
          c.plannedSlug,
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
): Promise<SkillImportPreviewResult> {
  const outcome = await buildInternalImportPreview(request, existingSkills);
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
    const entries = await readdir(currentSrcDir, { withFileTypes: true }).catch(() => []);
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
        continue;
      }

      const srcLstat = await lstat(srcPath).catch(() => null);
      if (srcLstat === null || srcLstat.isSymbolicLink()) {
        continue;
      }

      if (srcLstat.isDirectory()) {
        const childReal = await realpath(srcPath).catch(() => null);
        if (
          childReal === null ||
          !isPathStrictlyInsideDir(realSourceRoot, childReal) ||
          ancestors.has(childReal)
        ) {
          continue;
        }
        await mkdir(dstPath, { recursive: true });
        const nextAncestors = new Set(ancestors);
        nextAncestors.add(childReal);
        await walk(srcPath, nextRel, nextAncestors);
        continue;
      }

      if (srcLstat.isFile()) {
        await mkdir(dirname(dstPath), { recursive: true });
        await copyFile(srcPath, dstPath, constants.COPYFILE_EXCL);
        await chmod(dstPath, srcLstat.mode & 0o666).catch(() => undefined);
      }
    }
  };

  await walk(realSourceRoot, "", new Set([realSourceRoot]));
}

async function writeImportedSkillAtomic(input: {
  readonly personalDir: string;
  readonly slug: string;
  readonly content: string;
  readonly sourceDir: string;
  readonly sourceManifestFilename: string;
  readonly allowOverwrite: boolean;
}): Promise<{ readonly id: string; readonly slug: string; readonly dirPath: string }> {
  if (!isValidSkillSlug(input.slug)) {
    throw new SkillImportError("PATH_TRAVERSAL", `非法的技能目录名：${input.slug}`, 400);
  }
  const verifiedParsed = parseSkillFrontmatter(input.content);
  if (!verifiedParsed.ok) {
    throw new SkillImportError(
      "INVALID_REQUEST",
      `SKILL.md 校验失败：${verifiedParsed.error}`,
      400,
    );
  }

  const resolvedPersonalDir = resolve(input.personalDir);
  await mkdir(resolvedPersonalDir, { recursive: true });
  const realPersonalDir = await realpath(resolvedPersonalDir);
  const targetDir = resolve(realPersonalDir, input.slug);
  if (!isPathStrictlyInsideDir(realPersonalDir, targetDir)) {
    throw new SkillImportError("PATH_TRAVERSAL", "技能目标路径越界。", 400);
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
    if (!input.allowOverwrite) {
      throw new SkillImportError("IO_ERROR", `目标目录「${input.slug}」已存在。`, 409);
    }
  }

  const token = randomBytes(6).toString("hex");
  const stagingDir = join(realPersonalDir, `.import-staging-${process.pid}-${token}`);
  const backupDir = join(realPersonalDir, `.import-backup-${process.pid}-${token}`);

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

    if (existingStat !== null) {
      await rename(targetDir, backupDir);
      movedExistingToBackup = true;
    }

    await rename(stagingDir, targetDir);
    if (movedExistingToBackup) {
      await rm(backupDir, { recursive: true, force: true }).catch(() => undefined);
    }

    return {
      id: buildStableSkillId("personal", targetDir, resolvedPersonalDir),
      slug: input.slug,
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

export async function executeSkillImport(
  input: SkillImportExecuteInput,
  options: {
    readonly personalDir: string;
    readonly existingSkills: readonly SkillSummary[];
  },
): Promise<SkillImportExecutionOutcome> {
  const expectedFp = input.expectedPreviewFingerprint?.trim();
  if (!expectedFp) {
    throw new SkillImportError("INVALID_REQUEST", "请先预览后再执行技能导入。", 400);
  }

  const outcome = await buildInternalImportPreview(input, options.existingSkills);
  try {
    if (outcome.preview.previewFingerprint !== expectedFp) {
      throw new SkillImportError(
        "PREVIEW_DRIFTED",
        "源目录内容或当前技能列表已发生变化，请刷新预览后再执行导入。",
        409,
      );
    }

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
    const occupiedLowerNames = new Set(
      options.existingSkills
        .filter((skill) => skill.source === "personal")
        .map((skill) => skill.name.trim().toLowerCase()),
    );
    const personalByLowerName = new Map<string, string>();
    const personalByLowerSlug = new Map<string, string>();
    for (const skill of options.existingSkills) {
      if (skill.source !== "personal") continue;
      const slug = basename(skill.path);
      personalByLowerName.set(skill.name.trim().toLowerCase(), slug);
      personalByLowerSlug.set(slug.toLowerCase(), slug);
    }

    const reports: SkillImportItemReport[] = [];
    const newlyDisabledSkillIds: string[] = [];
    let importedCount = 0;
    let overwrittenCount = 0;
    let renamedCount = 0;
    let skippedCount = 0;
    let failedCount = 0;

    for (const entry of outcome.internalCandidates) {
      const candidate = entry.publicCandidate;
      if (!selectedSet.has(candidate.candidateId)) {
        continue;
      }

      if (candidate.status === "invalid") {
        failedCount += 1;
        reports.push({
          candidateId: candidate.candidateId,
          name: candidate.name,
          sourcePath: candidate.sourceDisplayPath,
          status: "failed",
          reason: candidate.error ?? "技能文件格式无效，无法导入。",
          warnings: candidate.warnings,
          ...(candidate.sourceMeta !== undefined ? { sourceMeta: candidate.sourceMeta } : {}),
        });
        continue;
      }

      try {
        const lowerName = candidate.name.trim().toLowerCase();
        const existingSlug =
          personalByLowerSlug.get(candidate.targetSlug.toLowerCase()) ??
          personalByLowerName.get(lowerName);

        let finalSlug = candidate.targetSlug;
        let finalContent = entry.normalizedMarkdown;
        let finalName = candidate.name;
        let allowOverwrite = false;
        let outcomeStatus: "imported" | "overwritten" | "renamed" = "imported";

        if (existingSlug !== undefined) {
          if (conflictPolicy === "skip") {
            skippedCount += 1;
            reports.push({
              candidateId: candidate.candidateId,
              name: candidate.name,
              slug: existingSlug,
              sourcePath: candidate.sourceDisplayPath,
              status: "skipped",
              reason: "个人技能目录中已存在同名技能，已按策略跳过。",
              warnings: candidate.warnings,
              ...(candidate.sourceMeta !== undefined ? { sourceMeta: candidate.sourceMeta } : {}),
            });
            continue;
          }
          if (conflictPolicy === "overwrite") {
            finalSlug = existingSlug;
            allowOverwrite = true;
            outcomeStatus = "overwritten";
          } else {
            finalSlug = await allocateFreshPersonalSlug(options.personalDir, candidate.targetSlug);
            finalName = allocateRenamedSkillName(candidate.name, occupiedLowerNames);
            const rewritten = rewriteSkillFrontmatterName(finalContent, finalName);
            if (rewritten === null) {
              throw new SkillImportError("INVALID_REQUEST", "无法为副本更新技能名称。", 400);
            }
            finalContent = rewritten;
            outcomeStatus = "renamed";
          }
        }

        const written = await writeImportedSkillAtomic({
          personalDir: options.personalDir,
          slug: finalSlug,
          content: finalContent,
          sourceDir: entry.sourceDir,
          sourceManifestFilename: candidate.sourceFileName,
          allowOverwrite,
        });

        personalByLowerSlug.set(written.slug.toLowerCase(), written.slug);
        personalByLowerName.set(finalName.trim().toLowerCase(), written.slug);
        occupiedLowerNames.add(finalName.trim().toLowerCase());

        let preservedDisabled = false;
        if (preserveLegacyDisabledState && candidate.originalEnabled === false) {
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
