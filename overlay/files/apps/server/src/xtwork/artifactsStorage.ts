// @effect-diagnostics nodeBuiltinImport:off globalDate:off
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";

import type { ArtifactStorageConfig } from "@t3tools/shared/xtworkArtifacts";

import { buildScratchThreadSlug } from "./scratchDirectory.ts";

export const DEFAULT_WINDOWS_ARTIFACTS_FOLDER_NAME = "XtworkArtifacts";

export interface WindowsDriveCandidate {
  readonly drive: string;
  readonly rootPath: string;
  readonly freeBytes: number;
  readonly writable: boolean;
  readonly fixed: boolean;
}

export type WindowsDriveProber = () => ReadonlyArray<WindowsDriveCandidate>;

export type RealpathSyncFn = (target: string) => string;

export interface ResolveArtifactStorageRootInput {
  readonly platform: string;
  readonly config: ArtifactStorageConfig;
  readonly projectId?: string | null | undefined;
  readonly workspaceRoot?: string | null | undefined;
  readonly scratchCwd?: string | null | undefined;
  readonly documentsDir?: string | null | undefined;
  readonly dataDir: string;
  readonly homeDir?: string | null | undefined;
  readonly probeDrives?: WindowsDriveProber | undefined;
  readonly realpathSync?: RealpathSyncFn | undefined;
}

export type ArtifactStorageRootSource =
  | "project_override"
  | "custom"
  | "windows_non_c_default"
  | "workspace_default"
  | "scratch_default"
  | "fallback";

export interface ArtifactStorageRootResolution {
  readonly effectiveRoot: string;
  readonly resolvedDefaultRoot: string;
  readonly nonCDriveUsed: boolean;
  readonly detectedNonCDrives: readonly string[];
  readonly source: ArtifactStorageRootSource;
}

const WINDOWS_DRIVE_ABSOLUTE_PATTERN = /^[a-zA-Z]:[\\/]/u;
const WINDOWS_DRIVE_LETTER_PATTERN = /^[a-zA-Z]:$/u;
const UNC_OR_DEVICE_PATH_PATTERN = /^[\\/]{2}|^\\\?\?[\\/]/u;
const POSIX_SYSTEM_DIRS = ["/system", "/usr", "/bin", "/sbin", "/etc", "/var", "/library"] as const;
const WINDOWS_SYSTEM_DIR_PREFIXES = [
  "c:\\windows",
  "c:\\program files",
  "c:\\program files (x86)",
  "c:\\programdata",
] as const;

function isWindowsPlatform(platform: string): boolean {
  return platform === "win32";
}

function separatorFor(platform: string): string {
  return isWindowsPlatform(platform) ? "\\" : "/";
}

function normalizeSlashesFor(platform: string, value: string): string {
  if (isWindowsPlatform(platform)) {
    const converted = value.replace(/\//gu, "\\");
    if (converted.startsWith("\\\\")) {
      return `\\${converted.slice(1).replace(/\\{2,}/gu, "\\")}`;
    }
    return converted.replace(/\\{2,}/gu, "\\");
  }
  return value.replace(/\/{2,}/gu, "/");
}

function stripTrailingSeparators(value: string): string {
  return value.replace(/[\\/]+$/u, "");
}

export function joinPathForPlatform(platform: string, ...segments: readonly string[]): string {
  const sep = separatorFor(platform);
  const parts: string[] = [];
  for (const segment of segments) {
    if (segment === "") continue;
    parts.push(segment);
  }
  if (parts.length === 0) return "";
  let joined = parts[0] ?? "";
  for (let index = 1; index < parts.length; index += 1) {
    const next = (parts[index] ?? "").replace(/^[\\/]+/u, "");
    const baseEnded = /[\\/]$/u.test(joined);
    joined = baseEnded ? `${joined}${next}` : `${joined}${sep}${next}`;
  }
  return normalizeSlashesFor(platform, joined);
}

function dirnameForPlatform(platform: string, value: string): string {
  const normalized = normalizeSlashesFor(platform, value);
  const sep = separatorFor(platform);
  const trimmed = stripTrailingSeparators(normalized);
  if (trimmed === "") return normalized;
  if (isWindowsPlatform(platform)) {
    if (WINDOWS_DRIVE_LETTER_PATTERN.test(trimmed)) return `${trimmed}\\`;
    const index = trimmed.lastIndexOf(sep);
    if (index < 0) return trimmed;
    if (index === 0) return sep;
    if (index === 2 && WINDOWS_DRIVE_ABSOLUTE_PATTERN.test(trimmed)) {
      return trimmed.slice(0, 3);
    }
    return trimmed.slice(0, index);
  }
  const index = trimmed.lastIndexOf(sep);
  if (index < 0) return trimmed;
  if (index === 0) return sep;
  return trimmed.slice(0, index);
}

function isFilesystemRootFor(platform: string, value: string): boolean {
  const normalized = normalizeSlashesFor(platform, value);
  if (isWindowsPlatform(platform)) {
    if (/^[a-zA-Z]:\\$/u.test(normalized)) return true;
    if (/^[a-zA-Z]:$/u.test(normalized)) return true;
    if (/^\\+$/u.test(normalized)) return true;
    if (/^\\\\[^\\]+(?:\\[^\\]+)?\\?$/u.test(normalized)) return true;
    return false;
  }
  return normalized === "/";
}

function isUncOrDevicePath(value: string): boolean {
  return UNC_OR_DEVICE_PATH_PATTERN.test(value);
}

function isAbsoluteFor(platform: string, value: string): boolean {
  if (isUncOrDevicePath(value)) return false;
  if (isWindowsPlatform(platform)) {
    return WINDOWS_DRIVE_ABSOLUTE_PATTERN.test(value);
  }
  return value.startsWith("/");
}

function hasTraversalSegment(value: string): boolean {
  for (const segment of value.split(/[\\/]+/u)) {
    if (segment === "..") return true;
  }
  return false;
}

function windowsComparisonKey(value: string): string {
  return stripTrailingSeparators(value.replace(/\//gu, "\\").replace(/\\{2,}/gu, "\\")).toLowerCase();
}

function posixComparisonKey(value: string): string {
  return stripTrailingSeparators(value.replace(/\/{2,}/gu, "/")).toLowerCase();
}

function isWindowsSystemPath(value: string): boolean {
  const key = windowsComparisonKey(value);
  for (const systemDir of WINDOWS_SYSTEM_DIR_PREFIXES) {
    if (key === systemDir) return true;
    if (key.startsWith(`${systemDir}\\`)) return true;
  }
  return false;
}

function isPosixSystemPath(value: string): boolean {
  const key = posixComparisonKey(value);
  for (const systemDir of POSIX_SYSTEM_DIRS) {
    if (key === systemDir) return true;
    if (key.startsWith(`${systemDir}/`)) return true;
  }
  return false;
}

function resolveRealPathBestEffort(
  target: string,
  platform: string,
  realpathSync: RealpathSyncFn,
): string {
  let current = stripTrailingSeparators(normalizeSlashesFor(platform, target));
  if (current === "") current = target;
  const missing: string[] = [];
  for (let depth = 0; depth < 64; depth += 1) {
    try {
      const resolvedBase = realpathSync(current);
      const strippedBase = stripTrailingSeparators(resolvedBase);
      const anchoredBase =
        strippedBase === "" && isFilesystemRootFor(platform, resolvedBase)
          ? resolvedBase
          : strippedBase;
      let rebuilt = anchoredBase;
      for (let index = missing.length - 1; index >= 0; index -= 1) {
        rebuilt = joinPathForPlatform(platform, rebuilt, missing[index] ?? "");
      }
      return rebuilt;
    } catch {
      if (isFilesystemRootFor(platform, current)) {
        return normalizeSlashesFor(platform, target);
      }
      const parent = dirnameForPlatform(platform, current);
      if (parent === current) {
        return normalizeSlashesFor(platform, target);
      }
      const leaf = current.slice(parent.length).replace(/^[\\/]+/u, "");
      missing.push(leaf);
      current = parent;
    }
  }
  return normalizeSlashesFor(platform, target);
}

export function validateArtifactStorageRootPath(
  rawPath: string,
  options?: {
    readonly platform?: string | undefined;
    readonly realpathSync?: RealpathSyncFn | undefined;
  },
): string | null {
  if (typeof rawPath !== "string") return null;
  const trimmed = rawPath.trim();
  if (trimmed.length === 0) return null;
  if (trimmed.includes("\u0000")) return null;
  if (isUncOrDevicePath(trimmed)) return null;
  if (hasTraversalSegment(trimmed)) return null;

  const platform = options?.platform ?? process.platform;
  const realpathSync = options?.realpathSync ?? ((target: string) => fs.realpathSync(target));

  if (!isAbsoluteFor(platform, trimmed)) return null;
  if (isFilesystemRootFor(platform, trimmed)) return null;
  if (isWindowsSystemPath(trimmed) || isPosixSystemPath(trimmed)) return null;

  const real = resolveRealPathBestEffort(trimmed, platform, realpathSync);
  if (isUncOrDevicePath(real)) return null;
  if (isFilesystemRootFor(platform, real)) return null;
  if (isWindowsSystemPath(real) || isPosixSystemPath(real)) return null;

  return trimmed;
}

function defaultProbeWindowsDrives(): ReadonlyArray<WindowsDriveCandidate> {
  const candidates: WindowsDriveCandidate[] = [];
  for (let code = "D".charCodeAt(0); code <= "Z".charCodeAt(0); code += 1) {
    const letter = String.fromCharCode(code);
    const drive = `${letter}:`;
    const rootPath = `${drive}\\`;
    let freeBytes = 0;
    let fixed = false;
    try {
      const stats = fs.statfsSync(rootPath);
      freeBytes = Number(stats.bavail) * Number(stats.bsize);
      fixed = true;
    } catch {
      continue;
    }
    let writable = false;
    try {
      fs.accessSync(rootPath, fs.constants.W_OK);
      writable = true;
    } catch {
      writable = false;
    }
    candidates.push({ drive, rootPath, freeBytes, writable, fixed });
  }
  return candidates;
}

export function probeWindowsNonCDrives(options?: {
  readonly prober?: WindowsDriveProber | undefined;
}): ReadonlyArray<WindowsDriveCandidate> {
  const raw = options?.prober ? options.prober() : defaultProbeWindowsDrives();
  const filtered = raw.filter(
    (candidate) =>
      WINDOWS_DRIVE_LETTER_PATTERN.test(candidate.drive) &&
      candidate.drive.toUpperCase() !== "C:" &&
      candidate.writable &&
      candidate.fixed,
  );
  return [...filtered].sort((a, b) => {
    if (b.freeBytes !== a.freeBytes) return b.freeBytes - a.freeBytes;
    return a.drive.localeCompare(b.drive);
  });
}

function resolveWindowsDefaultRoot(input: {
  readonly probeDrives: WindowsDriveProber | undefined;
  readonly documentsDir: string | null | undefined;
  readonly dataDir: string;
  readonly realpathSync: RealpathSyncFn | undefined;
}): {
  readonly root: string;
  readonly nonCDriveUsed: boolean;
  readonly detectedNonCDrives: readonly string[];
  readonly source: "windows_non_c_default" | "fallback";
} {
  const drives = probeWindowsNonCDrives({ prober: input.probeDrives });
  const detectedNonCDrives = drives.map((candidate) => candidate.drive);
  const best = drives[0];
  if (best !== undefined) {
    return {
      root: joinPathForPlatform("win32", best.rootPath, DEFAULT_WINDOWS_ARTIFACTS_FOLDER_NAME),
      nonCDriveUsed: true,
      detectedNonCDrives,
      source: "windows_non_c_default",
    };
  }
  const documentsDir = typeof input.documentsDir === "string" ? input.documentsDir.trim() : "";
  if (documentsDir !== "") {
    return {
      root: joinPathForPlatform("win32", documentsDir, DEFAULT_WINDOWS_ARTIFACTS_FOLDER_NAME),
      nonCDriveUsed: false,
      detectedNonCDrives,
      source: "fallback",
    };
  }
  return {
    root: joinPathForPlatform("win32", input.dataDir, "artifacts"),
    nonCDriveUsed: false,
    detectedNonCDrives,
    source: "fallback",
  };
}

function resolvePosixDefaultRoot(input: {
  readonly platform: string;
  readonly workspaceRoot: string | null | undefined;
  readonly scratchCwd: string | null | undefined;
  readonly dataDir: string;
}): {
  readonly root: string;
  readonly source: "workspace_default" | "scratch_default" | "fallback";
} {
  const workspaceRoot = typeof input.workspaceRoot === "string" ? input.workspaceRoot.trim() : "";
  if (workspaceRoot !== "") {
    return {
      root: joinPathForPlatform(input.platform, workspaceRoot, ".xtwork", "artifacts"),
      source: "workspace_default",
    };
  }
  const scratchCwd = typeof input.scratchCwd === "string" ? input.scratchCwd.trim() : "";
  if (scratchCwd !== "") {
    return {
      root: joinPathForPlatform(input.platform, scratchCwd, "outputs", "artifacts"),
      source: "scratch_default",
    };
  }
  return {
    root: joinPathForPlatform(input.platform, input.dataDir, "artifacts"),
    source: "fallback",
  };
}

export function resolveArtifactStorageRoot(
  input: ResolveArtifactStorageRootInput,
): ArtifactStorageRootResolution {
  const platform = input.platform;
  const realpathSync = input.realpathSync;
  const validate = (candidate: string): string | null =>
    validateArtifactStorageRootPath(candidate, { platform, realpathSync });

  let windowsDefaults:
    | {
        readonly root: string;
        readonly nonCDriveUsed: boolean;
        readonly detectedNonCDrives: readonly string[];
        readonly source: "windows_non_c_default" | "fallback";
      }
    | undefined;
  let posixDefaults:
    | {
        readonly root: string;
        readonly source: "workspace_default" | "scratch_default" | "fallback";
      }
    | undefined;

  if (isWindowsPlatform(platform)) {
    windowsDefaults = resolveWindowsDefaultRoot({
      probeDrives: input.probeDrives,
      documentsDir: input.documentsDir,
      dataDir: input.dataDir,
      realpathSync,
    });
  } else {
    posixDefaults = resolvePosixDefaultRoot({
      platform,
      workspaceRoot: input.workspaceRoot,
      scratchCwd: input.scratchCwd,
      dataDir: input.dataDir,
    });
  }

  const defaultRoot = windowsDefaults?.root ?? posixDefaults?.root ?? "";
  const detectedNonCDrives = windowsDefaults?.detectedNonCDrives ?? [];
  const defaultSource: ArtifactStorageRootSource =
    windowsDefaults?.source ?? posixDefaults?.source ?? "fallback";

  const projectId = typeof input.projectId === "string" ? input.projectId.trim() : "";
  if (projectId !== "") {
    const overrideRaw = input.config.projectOverrides[projectId];
    if (typeof overrideRaw === "string" && overrideRaw.trim() !== "") {
      const validated = validate(overrideRaw);
      if (validated !== null) {
        return {
          effectiveRoot: validated,
          resolvedDefaultRoot: defaultRoot,
          nonCDriveUsed: false,
          detectedNonCDrives,
          source: "project_override",
        };
      }
    }
  }

  const customRaw = typeof input.config.customRootDir === "string" ? input.config.customRootDir : "";
  if (customRaw.trim() !== "") {
    const validated = validate(customRaw);
    if (validated !== null) {
      return {
        effectiveRoot: validated,
        resolvedDefaultRoot: defaultRoot,
        nonCDriveUsed: false,
        detectedNonCDrives,
        source: "custom",
      };
    }
  }

  return {
    effectiveRoot: defaultRoot,
    resolvedDefaultRoot: defaultRoot,
    nonCDriveUsed: windowsDefaults?.nonCDriveUsed ?? false,
    detectedNonCDrives,
    source: defaultSource,
  };
}

function shortArtifactIdPart(artifactId: string): string {
  const withoutPrefix = artifactId.replace(/^art[_-]/iu, "");
  const cleaned = withoutPrefix.toLowerCase().replace(/[^a-z0-9]+/gu, "");
  if (cleaned.length >= 6) return cleaned.slice(0, 6);
  if (cleaned.length > 0) return cleaned;
  return "000000";
}

function formatDatePart(now: Date): string {
  const year = String(now.getFullYear());
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const day = String(now.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

export function buildArtifactFolderPath(
  baseRoot: string,
  options: {
    readonly title: string;
    readonly artifactId?: string;
    readonly now?: Date | undefined;
    readonly platform?: string | undefined;
  },
): string {
  const slug = buildScratchThreadSlug(options.title) || "artifact";
  const suffix = options.artifactId === undefined ? randomUUID() : shortArtifactIdPart(options.artifactId);
  const folderName = `${formatDatePart(options.now ?? new Date())}-${slug}-${suffix}`;
  return joinPathForPlatform(options.platform ?? process.platform, baseRoot, folderName);
}
