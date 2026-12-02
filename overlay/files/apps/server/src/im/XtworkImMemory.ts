// @effect-diagnostics nodeBuiltinImport:off globalTimers:off globalDate:off globalDateInEffect:off globalJsonInEffect:off effectTryWithoutCatch:off globalErrorInEffectCatch:off globalErrorInEffectFailure:off effectFnOpportunity:off deterministicKeys:off matchBooleanToIsSuccess:off
import { constants } from "node:fs";
import { access, lstat, mkdir, open, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { dirname, join, relative } from "node:path";
import { DEFAULT_LEADER_ID, scopedNoSymlinkPath, type CompanionScope, type MemoryScope } from "./XtworkImSecurity.ts";

export const MAX_COMPANION_FILE_BYTES = 65_536;
const MAX_READ_COMPANION_BYTES = 4 * 1024 * 1024;

export function memoryScope(value: unknown): MemoryScope {
  if (value === "role" || value === "private") return value;
  if (typeof value === "string" && /^group:[a-zA-Z0-9_-]{1,160}$/u.test(value)) {
    return value as MemoryScope;
  }
  throw new Error("Unknown companion memory scope.");
}

export function validateLeaderId(leaderId: string): string {
  if (!/^[a-zA-Z0-9_-]{1,64}$/u.test(leaderId)) {
    throw new Error("Invalid leader ID.");
  }
  return leaderId;
}

export function isValidMarkdownName(name: string): boolean {
  if (
    name.length === 0 ||
    name.length > 255 ||
    Buffer.byteLength(name, "utf8") > 255 ||
    !name.endsWith(".md")
  ) {
    return false;
  }
  const stem = name.slice(0, -3);
  if (!/^[\p{L}\p{N}_-][\p{L}\p{N}\p{M}_-]{0,249}$/u.test(stem)) {
    return false;
  }
  const nfcStem = stem.normalize("NFC");
  if (
    Buffer.byteLength(`${nfcStem}.md`, "utf8") > 255 ||
    !/^[\p{L}\p{N}_-][\p{L}\p{N}\p{M}_-]{0,249}$/u.test(nfcStem)
  ) {
    return false;
  }
  const baseLen = Array.from(nfcStem.replace(/\p{M}+/gu, "")).length;
  return baseLen >= 1 && baseLen <= 100;
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function assertDirectoryNotSymlink(path: string): Promise<void> {
  try {
    const stat = await lstat(path);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new Error("Path is outside the allowed directory.");
    }
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return;
    throw error;
  }
}

async function copyMissingEntries(src: string, dst: string, root: string): Promise<void> {
  let stat;
  try {
    stat = await lstat(src);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return;
    throw error;
  }
  if (stat.isSymbolicLink()) return;
  try {
    const dstStat = await lstat(dst);
    if (dstStat.isSymbolicLink()) {
      throw new Error("Path is outside the allowed directory.");
    }
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) {
      throw error;
    }
  }
  const safeDst = await scopedNoSymlinkPath(root, relative(root, dst));
  if (stat.isFile()) {
    if (await exists(safeDst)) return;
    await assertDirectoryNotSymlink(dirname(safeDst));
    await mkdir(dirname(safeDst), { recursive: true, mode: 0o700 });
    const data = await readFile(src);
    const temp = join(dirname(safeDst), `.${randomUUID()}.migrate.tmp`);
    try {
      await writeFile(temp, data, { flag: "wx", mode: 0o600 });
      if (await exists(safeDst)) return;
      await rename(temp, safeDst);
    } finally {
      await rm(temp, { force: true });
    }
    return;
  }
  if (stat.isDirectory()) {
    await mkdir(safeDst, { recursive: true, mode: 0o700 });
    await assertDirectoryNotSymlink(safeDst);
    const entries = await readdir(src, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      await copyMissingEntries(join(src, entry.name), join(safeDst, entry.name), root);
    }
  }
}

export class XtworkImMemory {
  private readonly root: string;
  private migrated = false;

  constructor(root: string) {
    this.root = root;
  }

  async ensureMigrated(defaultLeaderId = DEFAULT_LEADER_ID): Promise<void> {
    if (this.migrated) return;
    const leaderId = validateLeaderId(defaultLeaderId);
    await assertDirectoryNotSymlink(this.root);
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    const leaderDir = await scopedNoSymlinkPath(this.root, join("leaders", leaderId));
    await mkdir(leaderDir, { recursive: true, mode: 0o700 });

    const legacyItems = ["ROLE.md", "private", "groups"] as const;
    for (const item of legacyItems) {
      const src = join(this.root, item);
      const dst = join(leaderDir, item);
      if (await exists(src)) {
        await copyMissingEntries(src, dst, leaderDir);
      }
    }
    this.migrated = true;
  }

  private async resolvePaths(
    scope: MemoryScope,
    note?: string,
    leaderId = DEFAULT_LEADER_ID,
    createDirs = false,
  ): Promise<{ readonly primary: string; readonly fallback?: string }> {
    await this.ensureMigrated();
    const safeLeader = validateLeaderId(leaderId);
    if (note !== undefined && (scope === "role" || !isValidMarkdownName(note))) {
      throw new Error("Expected a Markdown note name.");
    }
    await assertDirectoryNotSymlink(this.root);
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    await assertDirectoryNotSymlink(join(this.root, "leaders"));
    const leaderDir = await scopedNoSymlinkPath(this.root, join("leaders", safeLeader));
    await assertDirectoryNotSymlink(leaderDir);
    if (scope === "role") {
      if (createDirs) {
        await mkdir(leaderDir, { recursive: true, mode: 0o700 });
      }
      return {
        primary: await scopedNoSymlinkPath(leaderDir, "ROLE.md"),
      };
    }
    if (scope !== "private") {
      const groupKey = scope.slice(6);
      await assertDirectoryNotSymlink(join(leaderDir, "groups"));
      await assertDirectoryNotSymlink(join(leaderDir, "groups", groupKey));
    }
    const audienceRel = scope === "private" ? "private" : join("groups", scope.slice(6));
    const audienceDir = await scopedNoSymlinkPath(leaderDir, audienceRel);
    await assertDirectoryNotSymlink(audienceDir);
    if (note === undefined) {
      if (createDirs) {
        await mkdir(audienceDir, { recursive: true, mode: 0o700 });
      }
      return {
        primary: await scopedNoSymlinkPath(audienceDir, "MEMORY.md"),
      };
    }
    await assertDirectoryNotSymlink(join(audienceDir, "memory"));
    if (createDirs) {
      await mkdir(join(audienceDir, "memory"), { recursive: true, mode: 0o700 });
    }
    const primary = await scopedNoSymlinkPath(audienceDir, join("memory", note));
    const notesDirPath = join(audienceDir, "notes");
    await assertDirectoryNotSymlink(notesDirPath);
    let fallback: string | undefined;
    if (await exists(notesDirPath)) {
      fallback = await scopedNoSymlinkPath(audienceDir, join("notes", note));
    }
    return {
      primary,
      ...(fallback ? { fallback } : {}),
    };
  }

  private async readOptional(path: string): Promise<string | undefined> {
    let handle: Awaited<ReturnType<typeof open>> | undefined;
    try {
      handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      const stat = await handle.stat();
      if (!stat.isFile()) return undefined;
      if (stat.size > MAX_READ_COMPANION_BYTES) {
        throw new Error("Companion file exceeds maximum readable size.");
      }
      return await handle.readFile({ encoding: "utf8" });
    } catch (error) {
      if (error instanceof Error && "code" in error) {
        if (error.code === "ENOENT") return undefined;
        if (error.code === "ELOOP") {
          throw new Error("Path is outside the allowed directory.");
        }
      }
      throw error;
    } finally {
      await handle?.close().catch(() => undefined);
    }
  }

  private async atomicWrite(path: string, text: string): Promise<void> {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    const temp = join(dirname(path), `.${randomUUID()}.tmp`);
    try {
      await writeFile(temp, text, { flag: "wx", mode: 0o600 });
      await rename(temp, path);
    } finally {
      await rm(temp, { force: true });
    }
  }

  async read(scope: MemoryScope, note?: string, leaderId = DEFAULT_LEADER_ID) {
    const { primary, fallback } = await this.resolvePaths(scope, note, leaderId, false);
    const content = await this.readOptional(primary);
    if (content !== undefined) return content;
    if (fallback) {
      return (await this.readOptional(fallback)) ?? "";
    }
    return "";
  }

  async write(scope: MemoryScope, text: string, note?: string, leaderId = DEFAULT_LEADER_ID) {
    if (Buffer.byteLength(text) > MAX_COMPANION_FILE_BYTES) throw new Error("Companion files must fit within 64 KiB.");
    const { primary, fallback } = await this.resolvePaths(scope, note, leaderId, true);
    const previousPrimary = await this.readOptional(primary);
    await this.atomicWrite(primary, text);
    if (fallback) {
      try {
        const stat = await lstat(fallback);
        if (stat.isSymbolicLink()) {
          throw new Error("Path is outside the allowed directory.");
        }
        if (stat.isFile()) {
          await this.atomicWrite(fallback, text);
        }
      } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") {
          return;
        }
        try {
          if (previousPrimary !== undefined) {
            await this.atomicWrite(primary, previousPrimary);
          } else {
            await rm(primary, { force: true });
          }
        } catch (rollbackError) {
          const writeMsg = error instanceof Error ? error.message : String(error);
          const rollbackMsg = rollbackError instanceof Error ? rollbackError.message : String(rollbackError);
          throw new Error(`Failed to update legacy note mirror (${writeMsg}) and failed to rollback primary file (${rollbackMsg}).`);
        }
        throw error;
      }
    }
  }

  async writeSharedSnapshot(
    targetScope: CompanionScope,
    snapshotHash: string,
    content: string,
    leaderId = DEFAULT_LEADER_ID,
  ): Promise<string> {
    if (!targetScope.startsWith("group:")) {
      throw new Error("Shared snapshots must target a group scope.");
    }
    if (Buffer.byteLength(content, "utf8") > MAX_READ_COMPANION_BYTES) {
      throw new Error("Shared snapshot exceeds maximum size.");
    }
    const shortHash = snapshotHash.replace(/[^a-f0-9]/giu, "").slice(0, 12) || "snapshot";
    const note = `shared-${shortHash}.md`;
    const { primary, fallback } = await this.resolvePaths(targetScope, note, leaderId, true);
    const prevPrimary = await this.readOptional(primary);
    await this.atomicWrite(primary, content);
    if (fallback) {
      const rollbackPrimary = async (cause: unknown, phase: string) => {
        try {
          if (prevPrimary !== undefined) {
            await this.atomicWrite(primary, prevPrimary);
          } else {
            await rm(primary, { force: true });
          }
        } catch (rollbackError) {
          const writeMsg = cause instanceof Error ? cause.message : String(cause);
          const rollbackMsg = rollbackError instanceof Error ? rollbackError.message : String(rollbackError);
          throw new Error(
            `Failed to ${phase} shared snapshot mirror (${writeMsg}) and failed to rollback primary (${rollbackMsg}).`,
          );
        }
      };
      let shouldWriteFallback = false;
      try {
        const stat = await lstat(fallback);
        if (stat.isSymbolicLink()) {
          throw new Error("Path is outside the allowed directory.");
        }
        shouldWriteFallback = stat.isFile();
      } catch (statError) {
        if (!(statError instanceof Error && "code" in statError && statError.code === "ENOENT")) {
          await rollbackPrimary(statError, "inspect");
          throw statError;
        }
      }
      if (shouldWriteFallback) {
        try {
          await this.atomicWrite(fallback, content);
        } catch (writeError) {
          await rollbackPrimary(writeError, "update");
          throw writeError;
        }
      }
    }
    return note;
  }
}
