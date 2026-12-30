import { createHash } from "node:crypto";
import {
  accessSync,
  constants as fsConstants,
  createReadStream,
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from "node:fs";
import { basename, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
  PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
  isProviderSendTurnSupportedImageMimeType,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";

export interface LegacyResolvedAttachment {
  readonly kind: "file" | "inline_base64";
  readonly filename: string;
  readonly mimeType: string;
  readonly isImage: boolean;
  readonly sizeBytes: number;
  readonly contentSha256: string;
  readonly sourcePath?: string | undefined;
  readonly base64Data?: string | undefined;
  readonly stableHint: string;
}

export interface LegacyAttachmentIssue {
  readonly filename: string;
  readonly reason:
    | "missing"
    | "blocked_external"
    | "symlink_blocked"
    | "oversized"
    | "empty"
    | "remote_unloaded"
    | "unreadable";
  readonly detail: string;
}

const MIME_BY_EXT: Readonly<Record<string, string>> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".pdf": "application/pdf",
  ".txt": "text/plain",
  ".md": "text/markdown",
  ".json": "application/json",
  ".csv": "text/csv",
  ".xml": "application/xml",
  ".html": "text/html",
  ".htm": "text/html",
  ".js": "text/javascript",
  ".ts": "text/typescript",
  ".py": "text/x-python",
  ".zip": "application/zip",
  ".doc": "application/msword",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xls": "application/vnd.ms-excel",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".ppt": "application/vnd.ms-powerpoint",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".rtf": "application/rtf",
};

export type LegacyProjectRootStatus =
  | "available"
  | "missing"
  | "not_directory"
  | "unavailable"
  | "symlink_blocked"
  | "unset";

export interface LegacyProjectRootProbe {
  readonly status: LegacyProjectRootStatus;
  readonly rawPath?: string | undefined;
  readonly realPath?: string | undefined;
  readonly canonicalPathKey?: string | undefined;
  readonly isWindowsPath: boolean;
  readonly isUncPath: boolean;
}

const WINDOWS_RESERVED_DEVICE_SEGMENT_PATTERN = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;
const SAFE_ID_PATTERN = /^[\w.-]{1,200}$/;
export const MAX_JSONL_LINE_BYTES = 16 * 1024 * 1024;
const YIELD_INTERVAL_LINES = 200;
const MIN_SAFE_TIMESTAMP_MS = 1;
const MAX_SAFE_TIMESTAMP_MS = 253402300799999;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

export function sha256BufferHex(value: Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

export function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

export type ParsedTimestampResult =
  | { readonly status: "missing" }
  | { readonly status: "ok"; readonly ms: number }
  | { readonly status: "invalid" };

export function parseSafeTimestamp(value: unknown): ParsedTimestampResult {
  if (value === undefined || value === null || value === "") {
    return { status: "missing" };
  }
  let candidateMs: number | undefined;
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value <= 0) {
      return { status: "invalid" };
    }
    candidateMs = value < 1e11 ? Math.floor(value * 1000) : Math.floor(value);
  } else if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed.length === 0) {
      return { status: "missing" };
    }
    const parsed = Date.parse(trimmed);
    if (!Number.isFinite(parsed) || parsed <= 0) {
      return { status: "invalid" };
    }
    candidateMs = Math.floor(parsed);
  } else {
    return { status: "invalid" };
  }

  if (
    candidateMs < MIN_SAFE_TIMESTAMP_MS ||
    candidateMs > MAX_SAFE_TIMESTAMP_MS ||
    Option.isNone(DateTime.make(candidateMs))
  ) {
    return { status: "invalid" };
  }
  return { status: "ok", ms: candidateMs };
}

export function clampSafeTimestampMs(ms: number): number {
  if (
    Number.isFinite(ms) &&
    ms >= MIN_SAFE_TIMESTAMP_MS &&
    ms <= MAX_SAFE_TIMESTAMP_MS &&
    Option.isSome(DateTime.make(Math.floor(ms)))
  ) {
    return Math.floor(ms);
  }
  const now = Date.now();
  return Number.isFinite(now) && now >= MIN_SAFE_TIMESTAMP_MS && now <= MAX_SAFE_TIMESTAMP_MS
    ? Math.floor(now)
    : 1700000000000;
}

export function mimeFromFilename(filename: string, provided?: string): string {
  if (typeof provided === "string" && /^[\w.+-]+\/[\w.+-]+$/i.test(provided.trim())) {
    return provided.trim().toLowerCase();
  }
  const ext = extname(filename).toLowerCase();
  return MIME_BY_EXT[ext] ?? "application/octet-stream";
}

export function isSafeLegacyId(id: string): boolean {
  return (
    typeof id === "string" &&
    id.length > 0 &&
    id !== "." &&
    id !== ".." &&
    SAFE_ID_PATTERN.test(id)
  );
}

export function isWindowsDevicePath(rawPath: string): boolean {
  const trimmed = rawPath.trim();
  if (trimmed.length === 0) return false;
  if (/^\\\\\.\\/i.test(trimmed) || /^\/\/\.\//.test(trimmed)) {
    return true;
  }
  const stripped = trimmed
    .replace(/^\\\\\?\\UNC\\/i, "//")
    .replace(/^\\\\\?\\/, "")
    .replaceAll("\\", "/");
  const withoutDrive = stripped.replace(/^[A-Za-z]:/, "");
  const segments = withoutDrive.split("/").filter((segment) => segment.length > 0);
  return segments.some((segment) => WINDOWS_RESERVED_DEVICE_SEGMENT_PATTERN.test(segment));
}

function collapseDotSegments(segments: ReadonlyArray<string>): ReadonlyArray<string> {
  const stack: string[] = [];
  for (const segment of segments) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      if (stack.length > 0) stack.pop();
      continue;
    }
    stack.push(segment);
  }
  return stack;
}

export function normalizeLegacyProjectPath(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (trimmed.length === 0 || trimmed.includes("\0")) {
    return "";
  }
  if (/^\\\\\.\\/i.test(trimmed) || /^\/\/\.\//.test(trimmed)) {
    return "";
  }
  let working = trimmed;
  let isUnc = false;
  if (/^\\\\\?\\UNC\\/i.test(working)) {
    isUnc = true;
    working = working.slice(8);
  } else if (/^\\\\\?\\/.test(working)) {
    working = working.slice(4);
  } else if (/^\\\\[^\\]/.test(working) || /^\/\/[^/]/.test(working)) {
    isUnc = true;
    working = working.slice(2);
  }

  const slashed = working.replaceAll("\\", "/");
  if (isUnc) {
    const rawParts = slashed.split("/").filter((segment) => segment.length > 0);
    if (rawParts.length < 2) {
      return rawParts.length === 1 ? `//${rawParts[0]!.toLowerCase()}` : "";
    }
    const server = rawParts[0]!.toLowerCase();
    const share = rawParts[1]!.toLowerCase();
    const rest = collapseDotSegments(rawParts.slice(2)).map((part) => part.toLowerCase());
    return rest.length > 0 ? `//${server}/${share}/${rest.join("/")}` : `//${server}/${share}`;
  }

  const driveMatch = /^([A-Za-z]):(?:\/(.*))?$/.exec(slashed);
  if (driveMatch) {
    const drive = driveMatch[1]!.toLowerCase();
    const restParts = collapseDotSegments((driveMatch[2] ?? "").split("/")).map((part) =>
      part.toLowerCase(),
    );
    return restParts.length > 0 ? `${drive}:/${restParts.join("/")}` : `${drive}:/`;
  }

  if (slashed.startsWith("/")) {
    const parts = collapseDotSegments(slashed.split("/"));
    return parts.length > 0 ? `/${parts.join("/")}` : "/";
  }

  const relParts = collapseDotSegments(slashed.split("/"));
  return relParts.join("/");
}

export function probeLegacyProjectDirectory(
  rawPath: string | undefined,
): LegacyProjectRootProbe {
  if (typeof rawPath !== "string" || rawPath.trim().length === 0) {
    return { status: "unset", isWindowsPath: false, isUncPath: false };
  }
  const trimmed = rawPath.trim();
  const isUncPath =
    /^\\\\\?\\UNC\\/i.test(trimmed) || /^\\\\[^?\\]/.test(trimmed) || /^\/\/[^/]/.test(trimmed);
  const isWindowsDrive = /^(?:\\\\\?\\)?[A-Za-z]:(?:[\\/]|$)/.test(trimmed);
  const isWindowsPath = isUncPath || isWindowsDrive;

  if (trimmed.includes("\0") || isWindowsDevicePath(trimmed)) {
    return {
      status: "unavailable",
      rawPath: trimmed,
      isWindowsPath,
      isUncPath,
    };
  }

  const canonicalRaw = normalizeLegacyProjectPath(trimmed);
  if (!canonicalRaw) {
    return {
      status: "unavailable",
      rawPath: trimmed,
      isWindowsPath,
      isUncPath,
    };
  }

  if (process.platform !== "win32" && isWindowsPath) {
    return {
      status: "missing",
      rawPath: trimmed,
      canonicalPathKey: canonicalRaw,
      isWindowsPath: true,
      isUncPath,
    };
  }

  if (process.platform === "win32" && !isWindowsPath && trimmed.startsWith("/")) {
    return {
      status: "missing",
      rawPath: trimmed,
      canonicalPathKey: canonicalRaw,
      isWindowsPath: false,
      isUncPath: false,
    };
  }

  if (!isWindowsPath && !isAbsolute(trimmed)) {
    return {
      status: "unavailable",
      rawPath: trimmed,
      canonicalPathKey: canonicalRaw,
      isWindowsPath: false,
      isUncPath: false,
    };
  }

  const resolved = resolve(trimmed);
  let lst: ReturnType<typeof lstatSync>;
  try {
    lst = lstatSync(resolved);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return {
        status: "missing",
        rawPath: trimmed,
        canonicalPathKey: normalizeLegacyProjectPath(resolved),
        isWindowsPath,
        isUncPath,
      };
    }
    return {
      status: "unavailable",
      rawPath: trimmed,
      canonicalPathKey: normalizeLegacyProjectPath(resolved),
      isWindowsPath,
      isUncPath,
    };
  }

  if (lst.isSymbolicLink()) {
    return {
      status: "symlink_blocked",
      rawPath: trimmed,
      canonicalPathKey: normalizeLegacyProjectPath(resolved),
      isWindowsPath,
      isUncPath,
    };
  }

  if (!lst.isDirectory()) {
    return {
      status: "not_directory",
      rawPath: trimmed,
      canonicalPathKey: normalizeLegacyProjectPath(resolved),
      isWindowsPath,
      isUncPath,
    };
  }

  try {
    const realPath = realpathSync(resolved);
    if (!statSync(realPath).isDirectory()) {
      return {
        status: "not_directory",
        rawPath: trimmed,
        canonicalPathKey: normalizeLegacyProjectPath(realPath),
        isWindowsPath,
        isUncPath,
      };
    }
    accessSync(realPath, fsConstants.R_OK);
    return {
      status: "available",
      rawPath: trimmed,
      realPath,
      canonicalPathKey: normalizeLegacyProjectPath(realPath),
      isWindowsPath,
      isUncPath,
    };
  } catch {
    return {
      status: "unavailable",
      rawPath: trimmed,
      canonicalPathKey: normalizeLegacyProjectPath(resolved),
      isWindowsPath,
      isUncPath,
    };
  }
}

export function validateLegacySourceDir(rawDir: string):
  | { readonly ok: true; readonly realDir: string }
  | { readonly ok: false; readonly error: string } {
  const trimmed = rawDir.trim();
  if (trimmed.length === 0 || trimmed.includes("\0")) {
    return { ok: false, error: "请选择有效的本地旧版数据目录。" };
  }
  const resolved = resolve(trimmed);
  if (!existsSync(resolved)) {
    return { ok: false, error: "所选目录不存在或无法访问。" };
  }
  try {
    const lstat = lstatSync(resolved);
    if (lstat.isSymbolicLink()) {
      return { ok: false, error: "出于安全限制，不支持选择符号链接作为旧版数据目录。" };
    }
    if (!lstat.isDirectory()) {
      return { ok: false, error: "所选路径不是文件夹。" };
    }
    const realDir = realpathSync(resolved);
    if (!statSync(realDir).isDirectory()) {
      return { ok: false, error: "所选路径不是可读取的文件夹。" };
    }
    return { ok: true, realDir };
  } catch {
    return { ok: false, error: "无法读取所选目录，请检查访问权限后重试。" };
  }
}

export function isRealPathStrictlyInside(realRoot: string, realTarget: string): boolean {
  const rel = relative(realRoot, realTarget);
  return rel.length > 0 && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

export function resolveContainedRegularFile(
  realRoot: string,
  relativePathSegments: ReadonlyArray<string>,
):
  | { readonly ok: true; readonly realPath: string; readonly sizeBytes: number }
  | {
      readonly ok: false;
      readonly reason: "missing" | "symlink_blocked" | "blocked_external" | "unreadable";
    } {
  if (relativePathSegments.length === 0) {
    return { ok: false, reason: "blocked_external" };
  }
  for (const segment of relativePathSegments) {
    if (
      segment.length === 0 ||
      segment === "." ||
      segment === ".." ||
      segment.includes("\0") ||
      segment.includes("/") ||
      segment.includes("\\")
    ) {
      return { ok: false, reason: "blocked_external" };
    }
  }
  let current = realRoot;
  for (let index = 0; index < relativePathSegments.length; index += 1) {
    current = join(current, relativePathSegments[index]!);
    if (!existsSync(current)) {
      return { ok: false, reason: "missing" };
    }
    try {
      const lst = lstatSync(current);
      if (lst.isSymbolicLink()) {
        return { ok: false, reason: "symlink_blocked" };
      }
      const isLast = index === relativePathSegments.length - 1;
      if (isLast) {
        if (!lst.isFile()) {
          return { ok: false, reason: "unreadable" };
        }
        const realFile = realpathSync(current);
        if (!isRealPathStrictlyInside(realRoot, realFile)) {
          return { ok: false, reason: "symlink_blocked" };
        }
        return { ok: true, realPath: realFile, sizeBytes: lst.size };
      }
      if (!lst.isDirectory()) {
        return { ok: false, reason: "missing" };
      }
    } catch {
      return { ok: false, reason: "unreadable" };
    }
  }
  return { ok: false, reason: "missing" };
}

export function readContainedJsonFile(
  realSourceDir: string,
  filename: string,
):
  | { readonly status: "ok"; readonly data: unknown }
  | { readonly status: "missing" }
  | { readonly status: "symlink_blocked" | "corrupted" } {
  const resolved = resolveContainedRegularFile(realSourceDir, [filename]);
  if (!resolved.ok) {
    if (resolved.reason === "missing") return { status: "missing" };
    if (resolved.reason === "symlink_blocked") return { status: "symlink_blocked" };
    return { status: "corrupted" };
  }
  try {
    const raw = readFileSync(resolved.realPath, "utf8");
    const stripped = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
    return { status: "ok", data: JSON.parse(stripped) };
  } catch {
    return { status: "corrupted" };
  }
}

export function listSafeJsonlIds(
  realSourceDir: string,
  subDirName: "conversations" | "agent-sessions",
): {
  readonly ids: ReadonlyArray<string>;
  readonly directoryBlocked: boolean;
  readonly symlinkSkippedCount: number;
} {
  const dirPath = join(realSourceDir, subDirName);
  if (!existsSync(dirPath)) {
    return { ids: [], directoryBlocked: false, symlinkSkippedCount: 0 };
  }
  try {
    const lst = lstatSync(dirPath);
    if (lst.isSymbolicLink() || !lst.isDirectory()) {
      return { ids: [], directoryBlocked: true, symlinkSkippedCount: 0 };
    }
    const realDir = realpathSync(dirPath);
    if (!isRealPathStrictlyInside(realSourceDir, realDir)) {
      return { ids: [], directoryBlocked: true, symlinkSkippedCount: 0 };
    }
    const entries = readdirSync(realDir, { withFileTypes: true });
    const ids: string[] = [];
    let symlinkSkippedCount = 0;
    for (const entry of entries) {
      if (!entry.name.endsWith(".jsonl")) continue;
      if (entry.isSymbolicLink()) {
        symlinkSkippedCount += 1;
        continue;
      }
      if (!entry.isFile()) continue;
      const id = entry.name.slice(0, -".jsonl".length);
      if (isSafeLegacyId(id)) {
        ids.push(id);
      }
    }
    ids.sort();
    return { ids, directoryBlocked: false, symlinkSkippedCount };
  } catch {
    return { ids: [], directoryBlocked: true, symlinkSkippedCount: 0 };
  }
}

export function listSafeConversationAttachmentRoots(
  realSourceDir: string,
  conversationId: string,
): ReadonlyArray<string> {
  const roots: string[] = [];
  const convAttachDir = join(realSourceDir, "attachments", conversationId);
  if (existsSync(convAttachDir)) {
    try {
      const lst = lstatSync(convAttachDir);
      if (!lst.isSymbolicLink() && lst.isDirectory()) {
        const realAttachDir = realpathSync(convAttachDir);
        if (isRealPathStrictlyInside(realSourceDir, realAttachDir)) {
          roots.push(realAttachDir);
        }
      }
    } catch {}
  }
  return roots;
}

export function listCandidateSessionAttachmentRoots(
  realSourceDir: string,
  sessionId: string,
  workspaceSlug?: string,
): ReadonlyArray<string> {
  const roots: string[] = [];
  const addIfSafeDir = (segments: ReadonlyArray<string>) => {
    let current = realSourceDir;
    for (const seg of segments) {
      if (!seg || seg === "." || seg === ".." || seg.includes("/") || seg.includes("\\")) return;
      current = join(current, seg);
      if (!existsSync(current)) return;
      try {
        const lst = lstatSync(current);
        if (lst.isSymbolicLink() || !lst.isDirectory()) return;
      } catch {
        return;
      }
    }
    try {
      const realDir = realpathSync(current);
      if (isRealPathStrictlyInside(realSourceDir, realDir) && !roots.includes(realDir)) {
        roots.push(realDir);
      }
    } catch {}
  };

  if (workspaceSlug && isSafeLegacyId(workspaceSlug)) {
    addIfSafeDir(["agent-workspaces", workspaceSlug, sessionId, "attachments"]);
  } else {
    const wsRoot = join(realSourceDir, "agent-workspaces");
    if (existsSync(wsRoot)) {
      try {
        const lst = lstatSync(wsRoot);
        if (!lst.isSymbolicLink() && lst.isDirectory()) {
          for (const entry of readdirSync(wsRoot, { withFileTypes: true })) {
            if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
            if (!isSafeLegacyId(entry.name)) continue;
            addIfSafeDir(["agent-workspaces", entry.name, sessionId, "attachments"]);
          }
        }
      } catch {}
    }
  }
  addIfSafeDir(["attachments", sessionId]);
  return roots;
}

function splitCleanRelativePath(rawRel: string): ReadonlyArray<string> | null {
  const normalized = rawRel.replaceAll("\\", "/").replace(/^\/+/, "").trim();
  if (normalized.length === 0) return null;
  const parts = normalized.split("/").filter((part) => part.length > 0);
  if (parts.length === 0) return null;
  for (const part of parts) {
    if (part === "." || part === ".." || part.includes("\0")) return null;
  }
  return parts;
}

export function extractChatAttachmentRelativeSegments(
  conversationId: string,
  localPath: string,
): { readonly segments: ReadonlyArray<string> } | { readonly blockedExternal: true } {
  const normalized = localPath.replaceAll("\\", "/").trim();
  if (normalized.length === 0) {
    return { blockedExternal: true };
  }
  const escapedId = conversationId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const relocatedPattern = new RegExp(`(?:^|/)attachments/${escapedId}/(.+)$`);
  const relocatedMatch = relocatedPattern.exec(normalized);
  if (relocatedMatch?.[1]) {
    const segments = splitCleanRelativePath(relocatedMatch[1]);
    return segments ? { segments } : { blockedExternal: true };
  }
  if (!normalized.startsWith("/") && !/^[a-zA-Z]:\//.test(normalized)) {
    const prefix = `${conversationId}/`;
    const rest = normalized.startsWith(prefix) ? normalized.slice(prefix.length) : normalized;
    const segments = splitCleanRelativePath(rest);
    return segments ? { segments } : { blockedExternal: true };
  }
  return { blockedExternal: true };
}

export function extractAgentAttachmentRelativeSegments(
  sessionId: string,
  label: string,
  rawTargetPath: string,
): { readonly segments: ReadonlyArray<string> } | { readonly blockedExternal: true } {
  const normalizedPath = rawTargetPath.replaceAll("\\", "/").trim();
  const normalizedLabel = label.replaceAll("\\", "/").trim();
  const escapedId = sessionId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

  const wsPattern = new RegExp(`(?:^|/)agent-workspaces/[^/]+/${escapedId}/attachments/(.+)$`);
  const wsMatch = wsPattern.exec(normalizedPath);
  if (wsMatch?.[1]) {
    const segments = splitCleanRelativePath(wsMatch[1]);
    return segments ? { segments } : { blockedExternal: true };
  }

  const chatAttachPattern = new RegExp(`(?:^|/)attachments/${escapedId}/(.+)$`);
  const chatAttachMatch = chatAttachPattern.exec(normalizedPath);
  if (chatAttachMatch?.[1]) {
    const segments = splitCleanRelativePath(chatAttachMatch[1]);
    return segments ? { segments } : { blockedExternal: true };
  }

  if (normalizedLabel.startsWith("attachments/")) {
    const relFromLabel = normalizedLabel.slice("attachments/".length);
    const segments = splitCleanRelativePath(relFromLabel);
    if (segments) {
      return { segments };
    }
  }

  if (
    !normalizedPath.startsWith("/") &&
    !/^[a-zA-Z]:\//.test(normalizedPath) &&
    normalizedPath.startsWith("attachments/")
  ) {
    const segments = splitCleanRelativePath(normalizedPath.slice("attachments/".length));
    if (segments) {
      return { segments };
    }
  }

  return { blockedExternal: true };
}

export async function hashFileSha256(realPath: string): Promise<string | null> {
  return new Promise<string | null>((resolveHash) => {
    const hash = createHash("sha256");
    const stream = createReadStream(realPath, { highWaterMark: 64 * 1024 });
    stream.on("data", (chunk) => {
      hash.update(chunk);
    });
    stream.on("end", () => {
      resolveHash(hash.digest("hex"));
    });
    stream.on("error", () => {
      stream.destroy();
      resolveHash(null);
    });
  });
}

export async function resolveFileAttachmentAcrossRoots(input: {
  readonly roots: ReadonlyArray<string>;
  readonly segments: ReadonlyArray<string>;
  readonly filename: string;
  readonly providedMimeType?: string | undefined;
  readonly stableHint: string;
}): Promise<{
  readonly attachment?: LegacyResolvedAttachment | undefined;
  readonly issue?: LegacyAttachmentIssue | undefined;
}> {
  const cleanName = basename(input.filename.replaceAll("\\", "/")).trim() || "attachment";
  let sawSymlink = false;
  let sawBlocked = false;
  for (const root of input.roots) {
    const check = resolveContainedRegularFile(root, input.segments);
    if (check.ok) {
      const mimeType = mimeFromFilename(cleanName, input.providedMimeType);
      const isSupportedImage = isProviderSendTurnSupportedImageMimeType(mimeType);
      if (check.sizeBytes <= 0) {
        return {
          issue: {
            filename: cleanName,
            reason: "empty",
            detail: `附件「${cleanName}」为空文件（0 字节），未复制，正文已保留。`,
          },
        };
      }
      if (isSupportedImage && check.sizeBytes <= PROVIDER_SEND_TURN_MAX_IMAGE_BYTES) {
        const contentSha256 = await hashFileSha256(check.realPath);
        if (!contentSha256) {
          return {
            issue: {
              filename: cleanName,
              reason: "unreadable",
              detail: `附件「${cleanName}」读取校验失败，正文已保留。`,
            },
          };
        }
        return {
          attachment: {
            kind: "file",
            filename: cleanName,
            mimeType,
            isImage: true,
            sizeBytes: check.sizeBytes,
            contentSha256,
            sourcePath: check.realPath,
            stableHint: input.stableHint,
          },
        };
      }
      if (check.sizeBytes > PROVIDER_SEND_TURN_MAX_FILE_BYTES) {
        return {
          issue: {
            filename: cleanName,
            reason: "oversized",
            detail: `附件「${cleanName}」超过 50 MB 上限，未复制，正文已保留。`,
          },
        };
      }
      const contentSha256 = await hashFileSha256(check.realPath);
      if (!contentSha256) {
        return {
          issue: {
            filename: cleanName,
            reason: "unreadable",
            detail: `附件「${cleanName}」读取校验失败，正文已保留。`,
          },
        };
      }
      return {
        attachment: {
          kind: "file",
          filename: cleanName,
          mimeType,
          isImage: false,
          sizeBytes: check.sizeBytes,
          contentSha256,
          sourcePath: check.realPath,
          stableHint: input.stableHint,
        },
      };
    }
    if (check.reason === "symlink_blocked") sawSymlink = true;
    if (check.reason === "blocked_external") sawBlocked = true;
  }
  if (sawSymlink) {
    return {
      issue: {
        filename: cleanName,
        reason: "symlink_blocked",
        detail: `附件「${cleanName}」指向符号链接，已按安全策略跳过。`,
      },
    };
  }
  if (sawBlocked) {
    return {
      issue: {
        filename: cleanName,
        reason: "blocked_external",
        detail: `附件「${cleanName}」路径越界，已按安全策略跳过。`,
      },
    };
  }
  return {
    issue: {
      filename: cleanName,
      reason: "missing",
      detail: `附件「${cleanName}」在旧版目录中缺失，正文已保留。`,
    },
  };
}

export async function streamJsonlRecords(
  filePath: string,
  onRecord: (record: Record<string, unknown>, rawLineNumber: number) => void | Promise<void>,
): Promise<{
  readonly rawLineCount: number;
  readonly corruptedLineCount: number;
  readonly oversizedLineCount: number;
  readonly fileError?: string | undefined;
}> {
  let rawLineCount = 0;
  let corruptedLineCount = 0;
  let oversizedLineCount = 0;
  let lineChunks: Buffer[] = [];
  let lineBytes = 0;
  let lineOversized = false;

  const flushLine = async () => {
    if (lineOversized) {
      rawLineCount += 1;
      corruptedLineCount += 1;
      oversizedLineCount += 1;
      lineChunks = [];
      lineBytes = 0;
      lineOversized = false;
      return;
    }
    if (lineBytes === 0) {
      lineChunks = [];
      return;
    }
    const buf = lineChunks.length === 1 ? lineChunks[0]! : Buffer.concat(lineChunks, lineBytes);
    lineChunks = [];
    lineBytes = 0;
    const rawStr = buf.toString("utf8");
    const stripped =
      rawLineCount === 0 && rawStr.charCodeAt(0) === 0xfeff ? rawStr.slice(1) : rawStr;
    const trimmed = stripped.trim();
    if (trimmed.length === 0) {
      return;
    }
    rawLineCount += 1;
    if (rawLineCount % YIELD_INTERVAL_LINES === 0) {
      await new Promise<void>((resolveYield) => setImmediate(resolveYield));
    }
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (!isRecord(parsed)) {
        corruptedLineCount += 1;
        return;
      }
      await onRecord(parsed, rawLineCount);
    } catch {
      corruptedLineCount += 1;
    }
  };

  try {
    const stream = createReadStream(filePath, { highWaterMark: 64 * 1024 });
    try {
      for await (const rawChunk of stream) {
        const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
        let offset = 0;
        while (offset < chunk.length) {
          const nlIdx = chunk.indexOf(0x0a, offset);
          const sliceEnd = nlIdx === -1 ? chunk.length : nlIdx;
          const sliceLen = sliceEnd - offset;
          if (!lineOversized && sliceLen > 0) {
            if (lineBytes + sliceLen > MAX_JSONL_LINE_BYTES) {
              lineOversized = true;
              lineChunks = [];
              lineBytes = 0;
            } else {
              lineChunks.push(chunk.subarray(offset, sliceEnd));
              lineBytes += sliceLen;
            }
          }
          if (nlIdx !== -1) {
            await flushLine();
            offset = nlIdx + 1;
          } else {
            offset = chunk.length;
          }
        }
      }
      await flushLine();
    } finally {
      stream.destroy();
    }
    return { rawLineCount, corruptedLineCount, oversizedLineCount };
  } catch {
    return {
      rawLineCount,
      corruptedLineCount,
      oversizedLineCount,
      fileError: "读取会话记录文件失败，请检查文件权限或完整性。",
    };
  }
}
