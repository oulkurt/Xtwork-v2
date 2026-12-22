// @effect-diagnostics nodeBuiltinImport:off
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  rmSync,
  statSync,
  writeSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import type { PlanningStore } from "./planningStore.ts";
import type { VaultService } from "./vaultService.ts";
import type { VaultSummary } from "./vaultTypes.ts";
import { DEFAULT_LEGACY_XIAOTONG_SOURCES } from "./legacyDefaultSources.ts";
import { isHiddenVaultEntryName } from "./vaultFileKind.ts";

const SQLITE_WAL_HEADER_BYTES = 32;
const SQLITE_WAL_MAGIC_LE = 0x377f0682;
const SQLITE_WAL_MAGIC_BE = 0x377f0683;
const SQLITE_WAL_FORMAT_VERSION = 3007000;
const FILE_COPY_CHUNK_BYTES = 256 * 1024;
const OPEN_READONLY_FLAGS =
  fsConstants.O_RDONLY | (typeof fsConstants.O_NOFOLLOW === "number" ? fsConstants.O_NOFOLLOW : 0);

export type PlanningDbReadErrorCode =
  | "missing"
  | "symlink_blocked"
  | "unreadable"
  | "corrupted"
  | "source_unstable"
  | "schema_incompatible";

export interface PlanningDbReadError extends Error {
  readonly code: PlanningDbReadErrorCode;
}

export function createPlanningDbReadError(
  code: PlanningDbReadErrorCode,
  message: string,
): PlanningDbReadError {
  return Object.assign(new Error(message), {
    name: "PlanningDbReadError",
    code,
  });
}

export function isPlanningDbReadError(error: unknown): error is PlanningDbReadError {
  return (
    error instanceof Error &&
    error.name === "PlanningDbReadError" &&
    "code" in error &&
    typeof (error as { code?: unknown }).code === "string"
  );
}

export interface ElectronDataSourceInfo {
  readonly sourceDir: string;
  readonly label: string;
  readonly planningDbPath?: string | undefined;
  readonly planningDbError?: string | undefined;
  readonly planningDbErrorCode?: PlanningDbReadErrorCode | undefined;
  readonly calendarEventCount: number;
  readonly calendarGroupCount: number;
  readonly tagCount: number;
  readonly calendarReminderCount: number;
  readonly vaultConfigPath?: string | undefined;
  readonly vaultRootPath?: string | undefined;
  readonly vaultDisplayName?: string | undefined;
  readonly vaultInboxPath?: string | undefined;
  readonly vaultAllowAgentWrites?: boolean | undefined;
  readonly vaultRootOutsideSourceDir?: boolean | undefined;
  readonly vaultRequiresManualSelection?: boolean | undefined;
}

export interface ElectronCalendarImportResult {
  readonly sourceDir: string;
  readonly groupsImported: number;
  readonly tagsImported: number;
  readonly eventsImported: number;
  readonly remindersImported: number;
  readonly skippedExisting: number;
}

export interface ElectronVaultImportResult {
  readonly sourceDir: string;
  readonly summary: VaultSummary;
  readonly alreadyConfigured: boolean;
}

interface RawElectronVaultJson {
  readonly rootPath?: unknown | undefined;
  readonly displayName?: unknown | undefined;
  readonly inboxPath?: unknown | undefined;
  readonly allowAgentWrites?: unknown | undefined;
}

interface FileStatSnapshot {
  readonly exists: boolean;
  readonly dev?: bigint | undefined;
  readonly ino?: bigint | undefined;
  readonly size?: bigint | undefined;
  readonly mtimeNs?: bigint | undefined;
  readonly ctimeNs?: bigint | undefined;
}

interface PlanningDbFilesSnapshot {
  readonly db: FileStatSnapshot;
  readonly wal: FileStatSnapshot;
  readonly shm: FileStatSnapshot;
  readonly journal: FileStatSnapshot;
}

function isWindowsAbsolutePath(value: string): boolean {
  return new RegExp("^[A-Za-z]:[\\\\/]").test(value) || value.startsWith("\\\\");
}

function isPathWithinOrSameDir(rootDir: string, targetDir: string): boolean {
  const rel = relative(rootDir, targetDir);
  return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel));
}

function sanitizeOptionalInboxPath(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim().replaceAll("\\", "/").replace(/^\/+|\/+$/g, "");
  if (!trimmed || trimmed.includes("\0")) return undefined;
  if (trimmed === "." || trimmed === "./") return "";
  if (isAbsolute(trimmed) || isWindowsAbsolutePath(trimmed)) return undefined;
  const parts = trimmed.split("/");
  if (parts.some((part) => !part || part === "." || part === ".." || isHiddenVaultEntryName(part))) {
    return undefined;
  }
  return parts.join("/");
}

function resolveSafeSourceDir(sourceDir: string): string | null {
  if (typeof sourceDir !== "string" || sourceDir.trim().length === 0 || sourceDir.includes("\0")) {
    return null;
  }
  const resolved = resolve(sourceDir);
  try {
    const lst = lstatSync(resolved);
    if (lst.isSymbolicLink() || !lst.isDirectory()) return null;
    const realDir = realpathSync(resolved);
    if (!statSync(realDir).isDirectory()) return null;
    return realDir;
  } catch {
    return null;
  }
}

function isDefaultElectronSourceDir(realSourceDir: string, homeDir?: string): boolean {
  const home = homeDir ?? homedir();
  for (const entry of DEFAULT_LEGACY_XIAOTONG_SOURCES) {
    const candidate = resolveSafeSourceDir(join(home, entry.dirName));
    if (candidate && candidate === realSourceDir) return true;
  }
  return false;
}

function readElectronVaultMeta(
  realSourceDir: string,
  homeDir?: string,
): {
  readonly vaultConfigPath?: string | undefined;
  readonly vaultRootPath?: string | undefined;
  readonly vaultDisplayName?: string | undefined;
  readonly vaultInboxPath?: string | undefined;
  readonly vaultAllowAgentWrites?: boolean | undefined;
  readonly vaultRootOutsideSourceDir?: boolean | undefined;
  readonly vaultRequiresManualSelection?: boolean | undefined;
} {
  const vaultJsonPath = join(realSourceDir, "vault.json");
  try {
    const jsonStat = lstatSync(vaultJsonPath);
    if (!jsonStat.isSymbolicLink() && jsonStat.isFile()) {
      const parsed = JSON.parse(readFileSync(vaultJsonPath, "utf-8")) as RawElectronVaultJson;
      if (
        typeof parsed.rootPath === "string" &&
        parsed.rootPath.trim().length > 0 &&
        !parsed.rootPath.includes("\0") &&
        isAbsolute(parsed.rootPath.trim())
      ) {
        const candidateRoot = resolve(parsed.rootPath.trim());
        const rootLstat = lstatSync(candidateRoot);
        if (!rootLstat.isSymbolicLink() && rootLstat.isDirectory()) {
          const realRootPath = realpathSync(candidateRoot);
          if (statSync(realRootPath).isDirectory()) {
            const inboxPath = sanitizeOptionalInboxPath(parsed.inboxPath);
            const outside = !isPathWithinOrSameDir(realSourceDir, realRootPath);
            const requiresManual = outside && !isDefaultElectronSourceDir(realSourceDir, homeDir);
            return {
              vaultConfigPath: vaultJsonPath,
              vaultRootPath: realRootPath,
              vaultDisplayName: basename(realRootPath) || "Vault",
              ...(inboxPath !== undefined ? { vaultInboxPath: inboxPath } : {}),
              vaultAllowAgentWrites: false,
              vaultRootOutsideSourceDir: outside,
              vaultRequiresManualSelection: requiresManual,
            };
          }
        }
      }
    }
  } catch {}

  const managedVaultDir = join(realSourceDir, "vault");
  try {
    const managedStat = lstatSync(managedVaultDir);
    if (!managedStat.isSymbolicLink() && managedStat.isDirectory()) {
      const realManagedDir = realpathSync(managedVaultDir);
      if (statSync(realManagedDir).isDirectory()) {
        return {
          vaultRootPath: realManagedDir,
          vaultDisplayName: "小瞳 Work Vault",
          vaultInboxPath: "小瞳 Work Inbox",
          vaultAllowAgentWrites: false,
          vaultRootOutsideSourceDir: false,
          vaultRequiresManualSelection: false,
        };
      }
    }
  } catch {}

  return {};
}

function statSnapshot(filePath: string): FileStatSnapshot {
  try {
    const st = lstatSync(filePath, { bigint: true });
    if (st.isSymbolicLink()) {
      throw createPlanningDbReadError(
        "symlink_blocked",
        "旧版日程数据库相关文件为符号链接，已按安全策略拒绝读取。",
      );
    }
    if (!st.isFile()) {
      throw createPlanningDbReadError("unreadable", "旧版日程数据库路径不是普通文件，无法读取。");
    }
    return {
      exists: true,
      dev: st.dev,
      ino: st.ino,
      size: st.size,
      mtimeNs: st.mtimeNs,
      ctimeNs: st.ctimeNs,
    };
  } catch (error) {
    if (isPlanningDbReadError(error)) throw error;
    const errno = (error as NodeJS.ErrnoException | null)?.code;
    if (errno === "ENOENT") {
      return { exists: false };
    }
    throw createPlanningDbReadError(
      "unreadable",
      "无法读取旧版日程数据库文件，请检查文件权限或先关闭旧版小瞳 Work 后重试。",
    );
  }
}

function snapshotPlanningDbFiles(planningDbPath: string): PlanningDbFilesSnapshot {
  return {
    db: statSnapshot(planningDbPath),
    wal: statSnapshot(`${planningDbPath}-wal`),
    shm: statSnapshot(`${planningDbPath}-shm`),
    journal: statSnapshot(`${planningDbPath}-journal`),
  };
}

function fileSnapshotEqual(left: FileStatSnapshot, right: FileStatSnapshot): boolean {
  return (
    left.exists === right.exists &&
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.size === right.size &&
    left.mtimeNs === right.mtimeNs &&
    left.ctimeNs === right.ctimeNs
  );
}

function snapshotsEqual(left: PlanningDbFilesSnapshot, right: PlanningDbFilesSnapshot): boolean {
  return (
    fileSnapshotEqual(left.db, right.db) &&
    fileSnapshotEqual(left.wal, right.wal) &&
    fileSnapshotEqual(left.shm, right.shm) &&
    fileSnapshotEqual(left.journal, right.journal)
  );
}

function assertSnapshotStable(before: PlanningDbFilesSnapshot, planningDbPath: string): void {
  const after = snapshotPlanningDbFiles(planningDbPath);
  if (!snapshotsEqual(before, after)) {
    throw createPlanningDbReadError(
      "source_unstable",
      "检测到旧版日程数据库正在变动，请先关闭旧版小瞳 Work 后重试。",
    );
  }
}

function validateWalHeader(
  walPath: string,
  before: PlanningDbFilesSnapshot,
  planningDbPath: string,
): void {
  let fd: number | null = null;
  let size = 0;
  let bytesRead = 0;
  const header = Buffer.alloc(SQLITE_WAL_HEADER_BYTES);
  try {
    fd = openSync(walPath, OPEN_READONLY_FLAGS);
    const st = fstatSync(fd);
    if (!st.isFile()) {
      throw createPlanningDbReadError("unreadable", "旧版日程数据库 WAL 不是普通文件，无法读取。");
    }
    size = st.size;
    const toRead = Math.min(size, SQLITE_WAL_HEADER_BYTES);
    while (bytesRead < toRead) {
      const n = readSync(fd, header, bytesRead, toRead - bytesRead, bytesRead);
      if (n <= 0) break;
      bytesRead += n;
    }
  } catch (error) {
    if (isPlanningDbReadError(error)) throw error;
    const errno = (error as NodeJS.ErrnoException | null)?.code;
    if (errno === "ELOOP") {
      throw createPlanningDbReadError(
        "symlink_blocked",
        "旧版日程数据库相关文件为符号链接，已按安全策略拒绝读取。",
      );
    }
    if (errno === "ENOENT") {
      throw createPlanningDbReadError(
        "source_unstable",
        "检测到旧版日程数据库正在变动，请先关闭旧版小瞳 Work 后重试。",
      );
    }
    throw createPlanningDbReadError(
      "unreadable",
      "无法读取旧版日程数据库文件，请检查文件权限或先关闭旧版小瞳 Work 后重试。",
    );
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {}
    }
  }

  if (size < SQLITE_WAL_HEADER_BYTES || bytesRead < SQLITE_WAL_HEADER_BYTES) {
    assertSnapshotStable(before, planningDbPath);
    throw createPlanningDbReadError(
      "corrupted",
      "旧版日程数据库的 WAL 日志不完整或已损坏，请先关闭旧版小瞳 Work 后检查数据库。",
    );
  }
  const magic = header.readUInt32BE(0);
  const format = header.readUInt32BE(4);
  if (
    (magic !== SQLITE_WAL_MAGIC_LE && magic !== SQLITE_WAL_MAGIC_BE) ||
    format !== SQLITE_WAL_FORMAT_VERSION
  ) {
    assertSnapshotStable(before, planningDbPath);
    throw createPlanningDbReadError(
      "corrupted",
      "旧版日程数据库的 WAL 日志损坏，请先关闭旧版小瞳 Work 后检查数据库。",
    );
  }
}

function copyFileNoFollow(sourcePath: string, destPath: string, expectedSize: bigint): void {
  let srcFd: number | null = null;
  let dstFd: number | null = null;
  try {
    srcFd = openSync(sourcePath, OPEN_READONLY_FLAGS);
    const st = fstatSync(srcFd, { bigint: true });
    if (!st.isFile()) {
      throw createPlanningDbReadError("unreadable", "旧版日程数据库路径不是普通文件，无法读取。");
    }
    if (st.size !== expectedSize) {
      throw createPlanningDbReadError(
        "source_unstable",
        "检测到旧版日程数据库正在变动，请先关闭旧版小瞳 Work 后重试。",
      );
    }
    dstFd = openSync(
      destPath,
      fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL,
      0o600,
    );
    const buffer = Buffer.allocUnsafe(FILE_COPY_CHUNK_BYTES);
    let totalCopied = 0n;
    for (;;) {
      const bytesRead = readSync(srcFd, buffer, 0, buffer.length, null);
      if (bytesRead <= 0) break;
      let written = 0;
      while (written < bytesRead) {
        const chunk = writeSync(dstFd, buffer, written, bytesRead - written);
        if (chunk <= 0) {
          throw createPlanningDbReadError("unreadable", "暂存旧版日程数据库快照失败，请稍后重试。");
        }
        written += chunk;
      }
      totalCopied += BigInt(bytesRead);
    }
    if (totalCopied !== expectedSize) {
      throw createPlanningDbReadError(
        "source_unstable",
        "检测到旧版日程数据库正在变动，请先关闭旧版小瞳 Work 后重试。",
      );
    }
  } catch (error) {
    if (isPlanningDbReadError(error)) throw error;
    const errno = (error as NodeJS.ErrnoException | null)?.code;
    if (errno === "ELOOP") {
      throw createPlanningDbReadError(
        "symlink_blocked",
        "旧版日程数据库相关文件为符号链接，已按安全策略拒绝读取。",
      );
    }
    if (errno === "ENOENT") {
      throw createPlanningDbReadError(
        "source_unstable",
        "检测到旧版日程数据库正在变动，请先关闭旧版小瞳 Work 后重试。",
      );
    }
    throw createPlanningDbReadError(
      "unreadable",
      "无法读取旧版日程数据库文件，请检查文件权限或先关闭旧版小瞳 Work 后重试。",
    );
  } finally {
    if (dstFd !== null) {
      try {
        closeSync(dstFd);
      } catch {}
    }
    if (srcFd !== null) {
      try {
        closeSync(srcFd);
      } catch {}
    }
  }
}

function classifyReadError(
  error: unknown,
  before: PlanningDbFilesSnapshot,
  planningDbPath: string,
): PlanningDbReadError {
  if (isPlanningDbReadError(error)) return error;
  try {
    const after = snapshotPlanningDbFiles(planningDbPath);
    if (!snapshotsEqual(before, after)) {
      return createPlanningDbReadError(
        "source_unstable",
        "检测到旧版日程数据库正在变动，请先关闭旧版小瞳 Work 后重试。",
      );
    }
  } catch (snapshotError) {
    if (isPlanningDbReadError(snapshotError)) return snapshotError;
  }

  const errObj = error as { errcode?: unknown } | null;
  const errcode = typeof errObj?.errcode === "number" ? errObj.errcode : undefined;
  if (errcode === 5 || errcode === 6) {
    return createPlanningDbReadError(
      "source_unstable",
      "旧版日程数据库当前被占用，请先关闭旧版小瞳 Work 后重试。",
    );
  }
  if (errcode === 11 || errcode === 26) {
    return createPlanningDbReadError("corrupted", "旧版日程数据库损坏或格式无效，无法读取。");
  }
  if (errcode === 10 || errcode === 14) {
    return createPlanningDbReadError(
      "unreadable",
      "无法读取旧版日程数据库，请检查文件权限或先关闭旧版小瞳 Work 后重试。",
    );
  }
  return createPlanningDbReadError(
    "unreadable",
    "读取旧版日程数据库失败，请先关闭旧版小瞳 Work 并检查数据库完整性后重试。",
  );
}

function listSqliteTables(db: DatabaseSync): Set<string> {
  const rows = db
    .prepare("SELECT name FROM sqlite_master WHERE type IN ('table', 'view')")
    .all() as Array<{ name?: unknown }>;
  const tables = new Set<string>();
  for (const row of rows) {
    if (typeof row.name === "string" && row.name.length > 0) {
      tables.add(row.name);
    }
  }
  return tables;
}

function getTableColumns(db: DatabaseSync, table: string): Set<string> {
  const rows = db.prepare(`PRAGMA table_info("${table}")`).all() as Array<{ name?: unknown }>;
  const cols = new Set<string>();
  for (const row of rows) {
    if (typeof row.name === "string" && row.name.length > 0) {
      cols.add(row.name);
    }
  }
  return cols;
}

function assertSqliteIntegrity(db: DatabaseSync): void {
  const rows = db.prepare("PRAGMA quick_check(1)").all() as Array<{ quick_check?: unknown }>;
  if (rows.length !== 1 || rows[0]?.quick_check !== "ok") {
    throw createPlanningDbReadError("corrupted", "旧版日程数据库损坏或校验未通过，无法读取。");
  }
}

export function withReadOnlyPlanningDb<T>(
  planningDbPath: string,
  reader: (db: DatabaseSync, tables: ReadonlySet<string>) => T,
): T {
  const before = snapshotPlanningDbFiles(planningDbPath);
  if (!before.db.exists) {
    throw createPlanningDbReadError("missing", `未找到 Electron 日程数据库: ${planningDbPath}`);
  }

  const hasNonEmptyWal = before.wal.exists && (before.wal.size ?? 0n) > 0n;
  const hasNonEmptyJournal = before.journal.exists && (before.journal.size ?? 0n) > 0n;

  let stageDir: string | null = null;
  let db: DatabaseSync | null = null;
  try {
    if (hasNonEmptyWal || hasNonEmptyJournal) {
      if (hasNonEmptyWal) {
        validateWalHeader(`${planningDbPath}-wal`, before, planningDbPath);
      }
      stageDir = mkdtempSync(join(tmpdir(), "xtwork-legacy-planning-"));
      try {
        chmodSync(stageDir, 0o700);
      } catch {}
      const stagedDbPath = join(stageDir, "planning.db");
      copyFileNoFollow(planningDbPath, stagedDbPath, before.db.size ?? 0n);
      if (hasNonEmptyWal) {
        copyFileNoFollow(`${planningDbPath}-wal`, `${stagedDbPath}-wal`, before.wal.size ?? 0n);
      }
      if (hasNonEmptyJournal) {
        copyFileNoFollow(
          `${planningDbPath}-journal`,
          `${stagedDbPath}-journal`,
          before.journal.size ?? 0n,
        );
      }
      assertSnapshotStable(before, planningDbPath);
      db = new DatabaseSync(stagedDbPath);
      db.exec("PRAGMA query_only = ON;");
    } else {
      const immutableUri = `${pathToFileURL(planningDbPath).href}?immutable=1`;
      db = new DatabaseSync(immutableUri, { readOnly: true });
    }

    assertSqliteIntegrity(db);
    const tables = listSqliteTables(db);
    const result = reader(db, tables);
    db.close();
    db = null;
    assertSnapshotStable(before, planningDbPath);
    return result;
  } catch (error) {
    throw classifyReadError(error, before, planningDbPath);
  } finally {
    if (db) {
      try {
        db.close();
      } catch {}
    }
    if (stageDir) {
      try {
        rmSync(stageDir, { recursive: true, force: true });
      } catch {}
    }
  }
}

function queryCount(db: DatabaseSync, sql: string): number {
  const row = db.prepare(sql).get() as { count?: number | bigint } | undefined;
  return Number(row?.count ?? 0);
}

function inspectPlanningDbCounts(dbPath: string):
  | {
      readonly ok: true;
      readonly calendarEventCount: number;
      readonly calendarGroupCount: number;
      readonly tagCount: number;
      readonly calendarReminderCount: number;
    }
  | {
      readonly ok: false;
      readonly errorCode: PlanningDbReadErrorCode;
      readonly errorMessage: string;
    } {
  try {
    const counts = withReadOnlyPlanningDb(dbPath, (db, tables) => {
      if (!tables.has("calendar_events")) {
        throw createPlanningDbReadError(
          "schema_incompatible",
          "旧版日程数据库缺少 calendar_events 表，无法读取。",
        );
      }
      const eventCols = getTableColumns(db, "calendar_events");
      const hasNativeConnectionId = eventCols.has("native_connection_id");
      const localEventsSql = hasNativeConnectionId
        ? "SELECT COUNT(*) AS count FROM calendar_events WHERE COALESCE(native_connection_id, '') = ''"
        : "SELECT COUNT(*) AS count FROM calendar_events";

      let calendarReminderCount = 0;
      if (tables.has("planning_reminders")) {
        const reminderCols = getTableColumns(db, "planning_reminders");
        if (reminderCols.has("target_type") && reminderCols.has("target_id") && eventCols.has("id")) {
          calendarReminderCount = queryCount(
            db,
            hasNativeConnectionId
              ? "SELECT COUNT(*) AS count FROM planning_reminders WHERE target_type = 'calendar_event' AND target_id IN (SELECT id FROM calendar_events WHERE COALESCE(native_connection_id, '') = '')"
              : "SELECT COUNT(*) AS count FROM planning_reminders WHERE target_type = 'calendar_event'",
          );
        } else if (reminderCols.has("target_type")) {
          calendarReminderCount = queryCount(
            db,
            "SELECT COUNT(*) AS count FROM planning_reminders WHERE target_type = 'calendar_event'",
          );
        }
      }

      return {
        calendarEventCount: queryCount(db, localEventsSql),
        calendarGroupCount: tables.has("calendar_groups")
          ? queryCount(db, "SELECT COUNT(*) AS count FROM calendar_groups")
          : 0,
        tagCount: tables.has("tags") ? queryCount(db, "SELECT COUNT(*) AS count FROM tags") : 0,
        calendarReminderCount,
      };
    });
    return { ok: true, ...counts };
  } catch (error) {
    if (isPlanningDbReadError(error)) {
      return {
        ok: false,
        errorCode: error.code,
        errorMessage: error.message,
      };
    }
    return {
      ok: false,
      errorCode: "unreadable",
      errorMessage: "读取旧版日程数据库失败，请先关闭旧版小瞳 Work 后重试。",
    };
  }
}

function pathEntryExists(filePath: string): boolean {
  try {
    lstatSync(filePath);
    return true;
  } catch {
    return false;
  }
}

export function inspectElectronSourceDir(
  sourceDir: string,
  label?: string,
  options?: { readonly homeDir?: string | undefined },
): ElectronDataSourceInfo | null {
  const realDir = resolveSafeSourceDir(sourceDir);
  if (!realDir) return null;

  const planningDbPath = join(realDir, "planning.db");
  const hasPlanningDb = pathEntryExists(planningDbPath);
  const inspectedDb = hasPlanningDb ? inspectPlanningDbCounts(planningDbPath) : null;
  const vaultMeta = readElectronVaultMeta(realDir, options?.homeDir);
  if (!hasPlanningDb && !vaultMeta.vaultRootPath) return null;

  return {
    sourceDir: realDir,
    label: label ?? realDir,
    planningDbPath: hasPlanningDb ? planningDbPath : undefined,
    ...(inspectedDb && !inspectedDb.ok
      ? {
          planningDbError: inspectedDb.errorMessage,
          planningDbErrorCode: inspectedDb.errorCode,
          calendarEventCount: 0,
          calendarGroupCount: 0,
          tagCount: 0,
          calendarReminderCount: 0,
        }
      : {
          calendarEventCount: inspectedDb?.ok ? inspectedDb.calendarEventCount : 0,
          calendarGroupCount: inspectedDb?.ok ? inspectedDb.calendarGroupCount : 0,
          tagCount: inspectedDb?.ok ? inspectedDb.tagCount : 0,
          calendarReminderCount: inspectedDb?.ok ? inspectedDb.calendarReminderCount : 0,
        }),
    ...vaultMeta,
  };
}

export function detectElectronSources(options?: {
  readonly homeDir?: string | undefined;
  readonly customDir?: string | undefined;
}): ElectronDataSourceInfo[] {
  const home = options?.homeDir ?? homedir();
  const candidates: Array<{ readonly dir: string; readonly label: string }> =
    DEFAULT_LEGACY_XIAOTONG_SOURCES.map((entry) => ({
      dir: join(home, entry.dirName),
      label: entry.label,
    }));
  if (options?.customDir?.trim()) {
    candidates.unshift({ dir: options.customDir.trim(), label: "手动选择的备份目录" });
  }

  const seen = new Set<string>();
  const results: ElectronDataSourceInfo[] = [];
  for (const candidate of candidates) {
    const resolved = resolveSafeSourceDir(candidate.dir);
    if (!resolved || seen.has(resolved)) continue;
    seen.add(resolved);
    const inspected = inspectElectronSourceDir(resolved, candidate.label, { homeDir: home });
    if (inspected) results.push(inspected);
  }
  return results;
}

export function importElectronCalendar(options: {
  readonly store: PlanningStore;
  readonly sourceDir: string;
}): ElectronCalendarImportResult {
  const resolvedDir = resolveSafeSourceDir(options.sourceDir);
  if (!resolvedDir) {
    throw createPlanningDbReadError("unreadable", "所选旧版目录无效、不可读取或为符号链接。");
  }
  const planningDbPath = join(resolvedDir, "planning.db");
  if (!pathEntryExists(planningDbPath)) {
    throw createPlanningDbReadError("missing", `未找到 Electron 日程数据库: ${planningDbPath}`);
  }

  const fallbackNow = Date.now();
  const loaded = withReadOnlyPlanningDb(planningDbPath, (sourceDb, tables) => {
    if (!tables.has("calendar_events")) {
      throw createPlanningDbReadError(
        "schema_incompatible",
        "旧版日程数据库缺少 calendar_events 表，无法导入。",
      );
    }

    const eventCols = getTableColumns(sourceDb, "calendar_events");
    if (!eventCols.has("id") || !eventCols.has("title") || !eventCols.has("start_at")) {
      throw createPlanningDbReadError(
        "schema_incompatible",
        "旧版日程数据库缺少必要字段（id/title/start_at），无法导入。",
      );
    }

    const groups = (() => {
      if (!tables.has("calendar_groups")) return [];
      const cols = getTableColumns(sourceDb, "calendar_groups");
      if (!cols.has("id") || !cols.has("name")) return [];
      const selectSql = [
        "id",
        "name",
        cols.has("color") ? "color" : "NULL AS color",
        cols.has("sort_order") ? "sort_order" : "0 AS sort_order",
        cols.has("created_at") ? "created_at" : `${fallbackNow} AS created_at`,
        cols.has("updated_at")
          ? "updated_at"
          : cols.has("created_at")
            ? "created_at AS updated_at"
            : `${fallbackNow} AS updated_at`,
      ].join(", ");
      return sourceDb.prepare(`SELECT ${selectSql} FROM calendar_groups`).all() as Array<{
        id: string;
        name: string;
        color: string | null;
        sort_order: number;
        created_at: number;
        updated_at: number;
      }>;
    })();

    const tags = (() => {
      if (!tables.has("tags")) return [];
      const cols = getTableColumns(sourceDb, "tags");
      if (!cols.has("id") || !cols.has("name")) return [];
      const selectSql = [
        "id",
        "name",
        cols.has("color") ? "color" : "NULL AS color",
        cols.has("created_at") ? "created_at" : `${fallbackNow} AS created_at`,
        cols.has("updated_at")
          ? "updated_at"
          : cols.has("created_at")
            ? "created_at AS updated_at"
            : `${fallbackNow} AS updated_at`,
      ].join(", ");
      return sourceDb.prepare(`SELECT ${selectSql} FROM tags`).all() as Array<{
        id: string;
        name: string;
        color: string | null;
        created_at: number;
        updated_at: number;
      }>;
    })();

    const eventSelectSql = [
      "id",
      "title",
      eventCols.has("notes") ? "notes" : "NULL AS notes",
      "start_at",
      eventCols.has("end_at") ? "end_at" : "NULL AS end_at",
      eventCols.has("all_day") ? "all_day" : "0 AS all_day",
      eventCols.has("calendar_group_id") ? "calendar_group_id" : "NULL AS calendar_group_id",
      eventCols.has("workspace_id") ? "workspace_id" : "NULL AS workspace_id",
      eventCols.has("todo_id") ? "todo_id" : "NULL AS todo_id",
      eventCols.has("created_at") ? "created_at" : "start_at AS created_at",
      eventCols.has("updated_at")
        ? "updated_at"
        : eventCols.has("created_at")
          ? "created_at AS updated_at"
          : "start_at AS updated_at",
    ].join(", ");
    const eventsQuery = eventCols.has("native_connection_id")
      ? `SELECT ${eventSelectSql} FROM calendar_events WHERE COALESCE(native_connection_id, '') = ''`
      : `SELECT ${eventSelectSql} FROM calendar_events`;
    const events = sourceDb.prepare(eventsQuery).all() as Array<{
      id: string;
      title: string;
      notes: string | null;
      start_at: number;
      end_at: number | null;
      all_day: number;
      calendar_group_id: string | null;
      workspace_id: string | null;
      todo_id: string | null;
      created_at: number;
      updated_at: number;
    }>;

    const eventTags = (() => {
      if (!tables.has("calendar_event_tags")) return [];
      const cols = getTableColumns(sourceDb, "calendar_event_tags");
      if (!cols.has("calendar_event_id") || !cols.has("tag_id")) return [];
      return sourceDb
        .prepare("SELECT calendar_event_id, tag_id FROM calendar_event_tags")
        .all() as Array<{
        calendar_event_id: string;
        tag_id: string;
      }>;
    })();

    const reminders = (() => {
      if (!tables.has("planning_reminders")) return [];
      const cols = getTableColumns(sourceDb, "planning_reminders");
      if (
        !cols.has("id") ||
        !cols.has("target_type") ||
        !cols.has("target_id") ||
        !cols.has("trigger_at")
      ) {
        return [];
      }
      const selectSql = [
        "id",
        "target_type",
        "target_id",
        "trigger_at",
        cols.has("snoozed_until") ? "snoozed_until" : "NULL AS snoozed_until",
        cols.has("status") ? "status" : "'pending' AS status",
        cols.has("origin") ? "origin" : "'manual' AS origin",
        cols.has("acknowledged_at") ? "acknowledged_at" : "NULL AS acknowledged_at",
        cols.has("last_notified_at") ? "last_notified_at" : "NULL AS last_notified_at",
        cols.has("created_at") ? "created_at" : `${fallbackNow} AS created_at`,
        cols.has("updated_at")
          ? "updated_at"
          : cols.has("created_at")
            ? "created_at AS updated_at"
            : `${fallbackNow} AS updated_at`,
      ].join(", ");
      return sourceDb
        .prepare(`SELECT ${selectSql} FROM planning_reminders WHERE target_type = 'calendar_event'`)
        .all() as Array<{
        id: string;
        target_type: string;
        target_id: string;
        trigger_at: number;
        snoozed_until: number | null;
        status: string;
        origin: string;
        acknowledged_at: number | null;
        last_notified_at: number | null;
        created_at: number;
        updated_at: number;
      }>;
    })();

    return { groups, tags, events, eventTags, reminders };
  });

  let groupsImported = 0;
  let tagsImported = 0;
  let eventsImported = 0;
  let remindersImported = 0;
  let skippedExisting = 0;

  options.store.runInTransaction((targetDb) => {
    const groupIdMap = new Map<string, string>();
    for (const group of loaded.groups) {
      const existingByName = targetDb
        .prepare("SELECT id FROM calendar_groups WHERE name = :name COLLATE NOCASE")
        .get({ name: group.name }) as { id: string } | undefined;
      if (existingByName) {
        groupIdMap.set(group.id, existingByName.id);
        skippedExisting += 1;
        continue;
      }
      const result = targetDb
        .prepare(
          "INSERT OR IGNORE INTO calendar_groups (id, name, color, sort_order, created_at, updated_at) VALUES (:id, :name, :color, :sortOrder, :createdAt, :updatedAt)",
        )
        .run({
          id: group.id,
          name: group.name,
          color: group.color,
          sortOrder: group.sort_order ?? 0,
          createdAt: group.created_at ?? fallbackNow,
          updatedAt: group.updated_at ?? group.created_at ?? fallbackNow,
        }) as { changes?: number | bigint };
      groupIdMap.set(group.id, group.id);
      if (Number(result.changes ?? 0) > 0) groupsImported += 1;
      else skippedExisting += 1;
    }

    const tagIdMap = new Map<string, string>();
    for (const tag of loaded.tags) {
      const existingByName = targetDb
        .prepare("SELECT id FROM tags WHERE name = :name COLLATE NOCASE")
        .get({ name: tag.name }) as { id: string } | undefined;
      if (existingByName) {
        tagIdMap.set(tag.id, existingByName.id);
        skippedExisting += 1;
        continue;
      }
      const result = targetDb
        .prepare(
          "INSERT OR IGNORE INTO tags (id, name, color, created_at, updated_at) VALUES (:id, :name, :color, :createdAt, :updatedAt)",
        )
        .run({
          id: tag.id,
          name: tag.name,
          color: tag.color,
          createdAt: tag.created_at ?? fallbackNow,
          updatedAt: tag.updated_at ?? tag.created_at ?? fallbackNow,
        }) as { changes?: number | bigint };
      tagIdMap.set(tag.id, tag.id);
      if (Number(result.changes ?? 0) > 0) tagsImported += 1;
      else skippedExisting += 1;
    }

    const activeProfiles = targetDb
      .prepare("SELECT id, target_id FROM planning_sync_profiles WHERE entity = 'calendar' AND enabled = 1")
      .all() as Array<{ id: string; target_id: string }>;
    const syncNow = Date.now();
    const validEventIds = new Set<string>();
    for (const event of loaded.events) {
      const mappedGroupId = event.calendar_group_id
        ? (groupIdMap.get(event.calendar_group_id) ?? null)
        : null;
      const result = targetDb
        .prepare(
          "INSERT OR IGNORE INTO calendar_events (id, title, notes, start_at, end_at, all_day, calendar_group_id, workspace_id, todo_id, created_at, updated_at) VALUES (:id, :title, :notes, :startAt, :endAt, :allDay, :groupId, :workspaceId, :todoId, :createdAt, :updatedAt)",
        )
        .run({
          id: event.id,
          title: event.title,
          notes: event.notes,
          startAt: event.start_at,
          endAt: event.end_at,
          allDay: event.all_day ? 1 : 0,
          groupId: mappedGroupId,
          workspaceId: event.workspace_id,
          todoId: event.todo_id,
          createdAt: event.created_at ?? event.start_at,
          updatedAt: event.updated_at ?? event.created_at ?? event.start_at,
        }) as { changes?: number | bigint };
      validEventIds.add(event.id);
      if (Number(result.changes ?? 0) > 0) {
        eventsImported += 1;
        for (const profile of activeProfiles) {
          targetDb
            .prepare(
              `INSERT INTO planning_sync_outbox (id, profile_id, target_id, operation, proma_entity_id, native_start_at, attempts, next_attempt_at, created_at, updated_at)
               VALUES (:id, :profileId, :targetId, 'upsert', :promaEntityId, :nativeStartAt, 0, :now, :now, :now)
               ON CONFLICT(profile_id, proma_entity_id) DO UPDATE SET
                 target_id=excluded.target_id, operation='upsert', native_start_at=excluded.native_start_at,
                 attempts=0, next_attempt_at=excluded.next_attempt_at, last_error=NULL,
                 revision=planning_sync_outbox.revision+1, updated_at=excluded.updated_at`,
            )
            .run({
              id: randomUUID(),
              profileId: profile.id,
              targetId: profile.target_id,
              promaEntityId: event.id,
              nativeStartAt: event.start_at,
              now: syncNow,
            });
        }
      } else {
        skippedExisting += 1;
      }
    }

    for (const link of loaded.eventTags) {
      if (!validEventIds.has(link.calendar_event_id)) continue;
      const mappedTagId = tagIdMap.get(link.tag_id);
      if (!mappedTagId) continue;
      targetDb
        .prepare(
          "INSERT OR IGNORE INTO calendar_event_tags (calendar_event_id, tag_id) VALUES (:eventId, :tagId)",
        )
        .run({ eventId: link.calendar_event_id, tagId: mappedTagId });
    }

    for (const reminder of loaded.reminders) {
      if (!validEventIds.has(reminder.target_id)) continue;
      const result = targetDb
        .prepare(
          "INSERT OR IGNORE INTO planning_reminders (id, target_type, target_id, trigger_at, snoozed_until, status, origin, acknowledged_at, last_notified_at, created_at, updated_at) VALUES (:id, 'calendar_event', :targetId, :triggerAt, :snoozedUntil, :status, :origin, :acknowledgedAt, :lastNotifiedAt, :createdAt, :updatedAt)",
        )
        .run({
          id: reminder.id,
          targetId: reminder.target_id,
          triggerAt: reminder.trigger_at,
          snoozedUntil: reminder.snoozed_until,
          status: reminder.status || "pending",
          origin: reminder.origin || "manual",
          acknowledgedAt: reminder.acknowledged_at,
          lastNotifiedAt: reminder.last_notified_at,
          createdAt: reminder.created_at ?? fallbackNow,
          updatedAt: reminder.updated_at ?? reminder.created_at ?? fallbackNow,
        }) as { changes?: number | bigint };
      if (Number(result.changes ?? 0) > 0) remindersImported += 1;
      else skippedExisting += 1;
    }
  });

  return {
    sourceDir: resolvedDir,
    groupsImported,
    tagsImported,
    eventsImported,
    remindersImported,
    skippedExisting,
  };
}

export function importElectronVault(options: {
  readonly vaultService: VaultService;
  readonly sourceDir: string;
  readonly expectedRootPath: string;
  readonly homeDir?: string | undefined;
}): ElectronVaultImportResult {
  const resolvedDir = resolveSafeSourceDir(options.sourceDir);
  if (!resolvedDir) {
    throw new Error("所选旧版目录无效、不可读取或为符号链接");
  }
  const trimmedExpected =
    typeof options.expectedRootPath === "string" ? options.expectedRootPath.trim() : "";
  if (!trimmedExpected || trimmedExpected.includes("\0") || !isAbsolute(trimmedExpected)) {
    throw new Error("请先确认要连接的本机笔记库文件夹路径");
  }
  let resolvedExpected: string;
  try {
    const candidate = resolve(trimmedExpected);
    const lst = lstatSync(candidate);
    if (lst.isSymbolicLink() || !lst.isDirectory()) {
      throw new Error("旧版笔记库目标文件夹不可用，请重新检测后再试");
    }
    resolvedExpected = realpathSync(candidate);
  } catch (error) {
    if (error instanceof Error && error.message.includes("旧版笔记库")) throw error;
    throw new Error("旧版笔记库目标文件夹不可用，请重新检测后再试");
  }

  const meta = readElectronVaultMeta(resolvedDir, options.homeDir);
  if (!meta.vaultRootPath) {
    throw new Error(`未在 ${resolvedDir} 找到可用的 Electron Vault 配置或目录`);
  }
  if (resolvedExpected !== meta.vaultRootPath) {
    throw new Error("旧版笔记库目标文件夹已发生变化，请重新检测并确认后再连接");
  }

  const existingConfig = options.vaultService.getConfig();
  if (existingConfig !== null && existingConfig.rootPath === meta.vaultRootPath) {
    const existingSummary = options.vaultService.getSummary();
    if (existingSummary) {
      return {
        sourceDir: resolvedDir,
        summary: existingSummary,
        alreadyConfigured: true,
      };
    }
  }

  if (meta.vaultRequiresManualSelection) {
    throw new Error("备份指向另一个文件夹，请重新选择");
  }

  const summary = options.vaultService.configureVault(meta.vaultRootPath, {
    inboxPath: meta.vaultInboxPath ?? "小瞳 Work Inbox",
    allowAgentWrites: false,
  });
  return {
    sourceDir: resolvedDir,
    summary,
    alreadyConfigured: false,
  };
}
