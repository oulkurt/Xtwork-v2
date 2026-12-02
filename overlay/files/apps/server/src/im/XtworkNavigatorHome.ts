// @effect-diagnostics nodeBuiltinImport:off globalTimers:off globalDate:off globalDateInEffect:off globalJsonInEffect:off effectTryWithoutCatch:off globalErrorInEffectCatch:off globalErrorInEffectFailure:off effectFnOpportunity:off deterministicKeys:off matchBooleanToIsSuccess:off
import * as Effect from "effect/Effect";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { access, lstat, mkdir, open, readdir, rename, rm } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import {
  isValidMarkdownName,
  MAX_COMPANION_FILE_BYTES,
  validateLeaderId,
} from "./XtworkImMemory.ts";
import {
  scopedNoSymlinkPath,
  type CompanionScope,
  type TriggerOrigin,
} from "./XtworkImSecurity.ts";
import type { LeaderRecord, LeaderStore } from "./XtworkLeaderStore.ts";

export const MEMORY_SHRINK_RATIO_THRESHOLD = 0.3;
export const MEMORY_HEADING_DROP_THRESHOLD = 3;
export const MAX_HOME_PROMPT_BYTES = 16_384;
export const MAX_READ_SAFETY_BYTES = 4 * 1024 * 1024;

export type HomeFileKind =
  | "navigator_manifest"
  | "soul"
  | "crew"
  | "memory"
  | "skill";

export interface MemoryDegradationReport {
  readonly degraded: boolean;
  readonly previousChars: number;
  readonly nextChars: number;
  readonly shrinkRatio: number;
  readonly previousHeadings: number;
  readonly nextHeadings: number;
  readonly headingDrop: number;
  readonly previousSha256: string;
  readonly nextSha256: string;
  readonly diffPreview: string;
}

export type CheckedMemoryWriteResult =
  | { readonly status: "written"; readonly sha256: string; readonly relativePath: string }
  | { readonly status: "needs_approval"; readonly relativePath: string; readonly report: MemoryDegradationReport }
  | { readonly status: "conflict"; readonly code: "sha256_mismatch"; readonly actualSha256: string };

export interface MemoryFilesSnapshot {
  readonly primaryExists: boolean;
  readonly primaryContent: string | null;
  readonly primarySha256: string | null;
  readonly fallbackExists: boolean;
  readonly fallbackContent: string | null;
  readonly fallbackSha256: string | null;
  readonly effectiveContent: string;
  readonly effectiveSha256: string;
  readonly relativePath: string;
}

export interface NavigatorHomeSnapshot {
  readonly leaderId: string;
  readonly rootDir: string;
  readonly navigatorManifest: string;
  readonly soul: string;
  readonly soulSha256: string;
  readonly crew: string;
  readonly crewSha256: string;
  readonly privateMemory: string;
  readonly privateMemorySha256: string;
  readonly privateNotes: readonly string[];
  readonly groupScopes: readonly string[];
  readonly skills: readonly string[];
}

export interface NavigatorHomeContextHook {
  readonly loadPromptContext: (input: {
    readonly threadId: string;
    readonly runId?: string | null | undefined;
    readonly userMessageId?: string | null | undefined;
  }) => Effect.Effect<string>;
}

let activeHomeContextHook: NavigatorHomeContextHook | undefined;

export function setActiveNavigatorHomeContextHook(hook: NavigatorHomeContextHook | undefined): void {
  activeHomeContextHook = hook;
}

export function loadNavigatorHomeContextHook(
  threadId: string,
  runId?: string | null,
  userMessageId?: string | null,
): Effect.Effect<string> {
  if (!activeHomeContextHook) return Effect.succeed("");
  return activeHomeContextHook
    .loadPromptContext({ threadId, runId, userMessageId })
    .pipe(Effect.orElseSucceed(() => ""));
}

export function escapePromptSectionXml(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

export function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

export function countMarkdownHeadings(text: string): number {
  let count = 0;
  for (const line of text.split(/\r?\n/u)) {
    if (/^#{1,6}\s+\S/u.test(line.trimStart())) {
      count += 1;
    }
  }
  return count;
}

function buildCompactDiffPreview(previousText: string, nextText: string): string {
  const prevLines = previousText.split(/\r?\n/u);
  const nextSet = new Set(nextText.split(/\r?\n/u));
  const removed = prevLines
    .filter((line) => line.trim().length > 0 && !nextSet.has(line))
    .slice(0, 10)
    .map((line) => `- ${line}`);
  const nextLines = nextText.split(/\r?\n/u);
  const prevSet = new Set(prevLines);
  const added = nextLines
    .filter((line) => line.trim().length > 0 && !prevSet.has(line))
    .slice(0, 10)
    .map((line) => `+ ${line}`);
  const preview = truncateCodePoints([...removed, ...added].join("\n"), 1600);
  return preview || "(content shrunk or reformatted)";
}

export function evaluateMemoryDegradation(
  previousText: string,
  nextText: string,
): MemoryDegradationReport {
  const previousChars = Array.from(previousText).length;
  const nextChars = Array.from(nextText).length;
  const previousHeadings = countMarkdownHeadings(previousText);
  const nextHeadings = countMarkdownHeadings(nextText);
  const shrinkRatio =
    previousChars > 0 ? Math.max(0, (previousChars - nextChars) / previousChars) : 0;
  const headingDrop = Math.max(0, previousHeadings - nextHeadings);
  const degraded =
    previousText.trim().length > 0 &&
    (shrinkRatio > MEMORY_SHRINK_RATIO_THRESHOLD || headingDrop >= MEMORY_HEADING_DROP_THRESHOLD);
  return {
    degraded,
    previousChars,
    nextChars,
    shrinkRatio: Number(shrinkRatio.toFixed(4)),
    previousHeadings,
    nextHeadings,
    headingDrop,
    previousSha256: sha256Hex(previousText),
    nextSha256: sha256Hex(nextText),
    diffPreview: buildCompactDiffPreview(previousText, nextText),
  };
}

async function fileExists(path: string): Promise<boolean> {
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

async function copyMissingNotesDir(srcDir: string, dstDir: string): Promise<void> {
  let entries;
  try {
    await assertDirectoryNotSymlink(srcDir);
    entries = await readdir(srcDir, { withFileTypes: true });
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return;
    throw error;
  }
  await assertDirectoryNotSymlink(dstDir);
  await mkdir(dstDir, { recursive: true, mode: 0o700 });
  const safeDstDir = await scopedNoSymlinkPath(dirname(dstDir), basename(dstDir));
  for (const entry of entries) {
    if (entry.isSymbolicLink() || !entry.isFile() || !entry.name.endsWith(".md")) continue;
    const dstPath = await scopedNoSymlinkPath(safeDstDir, entry.name);
    if (await fileExists(dstPath)) continue;
    const content = await readOptionalUtf8OrMissing(join(srcDir, entry.name));
    if (content === undefined) continue;
    await atomicWriteRawUtf8(dstPath, content);
  }
}

export function truncateCodePoints(text: string, maxChars: number): string {
  if (maxChars <= 0) return "";
  const codePoints = Array.from(text);
  if (codePoints.length <= maxChars) return text;
  return codePoints.slice(0, maxChars).join("");
}

function truncateUtf8Bytes(text: string, maxBytes: number): string {
  const buf = Buffer.from(text, "utf8");
  if (buf.byteLength <= maxBytes) return text;
  let end = maxBytes;
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) {
    end -= 1;
  }
  return buf.subarray(0, end).toString("utf8");
}

function simpleUnicodeCaseFold(text: string): string {
  let out = "";
  for (const ch of text) {
    const up = ch.toUpperCase();
    out += Array.from(up).length === 1 ? up.toLowerCase() : ch.toLowerCase();
  }
  return out;
}

let cachedNtfsUpCaseTable: Uint16Array | undefined;

function getNtfsUpCaseTable(): Uint16Array {
  if (cachedNtfsUpCaseTable) return cachedNtfsUpCaseTable;
  const uc = new Uint16Array(65536);
  for (let i = 0; i < 65536; i += 1) {
    uc[i] = i;
  }
  const runTable: ReadonlyArray<readonly [number, number, number]> = [
    [0x0061, 0x007b, -32], [0x0451, 0x045d, -80], [0x1f70, 0x1f72, 74],
    [0x00e0, 0x00f7, -32], [0x045e, 0x0460, -80], [0x1f72, 0x1f76, 86],
    [0x00f8, 0x00ff, -32], [0x0561, 0x0587, -48], [0x1f76, 0x1f78, 100],
    [0x0256, 0x0258, -205], [0x1f00, 0x1f08, 8], [0x1f78, 0x1f7a, 128],
    [0x028a, 0x028c, -217], [0x1f10, 0x1f16, 8], [0x1f7a, 0x1f7c, 112],
    [0x03ac, 0x03ad, -38], [0x1f20, 0x1f28, 8], [0x1f7c, 0x1f7e, 126],
    [0x03ad, 0x03b0, -37], [0x1f30, 0x1f38, 8], [0x1fb0, 0x1fb2, 8],
    [0x03b1, 0x03c2, -32], [0x1f40, 0x1f46, 8], [0x1fd0, 0x1fd2, 8],
    [0x03c2, 0x03c3, -31], [0x1f51, 0x1f52, 8], [0x1fe0, 0x1fe2, 8],
    [0x03c3, 0x03cc, -32], [0x1f53, 0x1f54, 8], [0x1fe5, 0x1fe6, 7],
    [0x03cc, 0x03cd, -64], [0x1f55, 0x1f56, 8], [0x2170, 0x2180, -16],
    [0x03cd, 0x03cf, -63], [0x1f57, 0x1f58, 8], [0x24d0, 0x24ea, -26],
    [0x0430, 0x0450, -32], [0x1f60, 0x1f68, 8], [0xff41, 0xff5b, -32],
  ];
  const dupTable: ReadonlyArray<readonly [number, number]> = [
    [0x0100, 0x012f], [0x01a0, 0x01a6], [0x03e2, 0x03ef], [0x04cb, 0x04cc],
    [0x0132, 0x0137], [0x01b3, 0x01b7], [0x0460, 0x0481], [0x04d0, 0x04eb],
    [0x0139, 0x0149], [0x01cd, 0x01dd], [0x0490, 0x04bf], [0x04ee, 0x04f5],
    [0x014a, 0x0178], [0x01de, 0x01ef], [0x04bf, 0x04bf], [0x04f8, 0x04f9],
    [0x0179, 0x017e], [0x01f4, 0x01f5], [0x04c1, 0x04c4], [0x1e00, 0x1e95],
    [0x018b, 0x018b], [0x01fa, 0x0218], [0x04c7, 0x04c8], [0x1ea0, 0x1ef9],
  ];
  const byteTable: ReadonlyArray<readonly [number, number]> = [
    [0x00ff, 0x0178], [0x01ad, 0x01ac], [0x01f3, 0x01f1], [0x0269, 0x0196],
    [0x0183, 0x0182], [0x01b0, 0x01af], [0x0253, 0x0181], [0x026f, 0x019c],
    [0x0185, 0x0184], [0x01b9, 0x01b8], [0x0254, 0x0186], [0x0272, 0x019d],
    [0x0188, 0x0187], [0x01bd, 0x01bc], [0x0259, 0x018f], [0x0275, 0x019f],
    [0x018c, 0x018b], [0x01c6, 0x01c4], [0x025b, 0x0190], [0x0283, 0x01a9],
    [0x0192, 0x0191], [0x01c9, 0x01c7], [0x0260, 0x0193], [0x0288, 0x01ae],
    [0x0199, 0x0198], [0x01cc, 0x01ca], [0x0263, 0x0194], [0x0292, 0x01b7],
    [0x01a8, 0x01a7], [0x01dd, 0x018e], [0x0268, 0x0197],
  ];
  const deltaTable: ReadonlyArray<readonly [number, number, number, number]> = [
    [0x037b, 0x037d, 0x0082, 1], [0x1f80, 0x1f87, 0x0008, 1], [0x1f90, 0x1f97, 0x0008, 1],
    [0x1fa0, 0x1fa7, 0x0008, 1], [0x2c30, 0x2c5e, -0x0030, 1], [0x2d00, 0x2d25, -0x1c60, 1],
    [0x2c68, 0x2c6c, -0x0001, 2], [0x0219, 0x021f, -0x0001, 2], [0x0223, 0x0233, -0x0001, 2],
    [0x0247, 0x024f, -0x0001, 2], [0x03d9, 0x03e1, -0x0001, 2], [0x048b, 0x048f, -0x0001, 2],
    [0x04fb, 0x0513, -0x0001, 2], [0x2c81, 0x2ce3, -0x0001, 2], [0x03f8, 0x03fb, -0x0001, 3],
    [0x04c6, 0x04ce, -0x0001, 4], [0x023c, 0x0242, -0x0001, 6], [0x04ed, 0x04f7, -0x0001, 10],
    [0x0450, 0x045d, -0x0050, 13], [0x2c61, 0x2c76, -0x0001, 21], [0x1fcc, 0x1ffc, -0x0009, 48],
    [0x0180, 0x0180, 0x00c3, 1], [0x0195, 0x0195, 0x0061, 1], [0x019a, 0x019a, 0x00a3, 1],
    [0x019e, 0x019e, 0x0082, 1], [0x01bf, 0x01bf, 0x0038, 1], [0x01f9, 0x01f9, -0x0001, 1],
    [0x023a, 0x023a, 0x2a2b, 1], [0x023e, 0x023e, 0x2a28, 1], [0x026b, 0x026b, 0x29f7, 1],
    [0x027d, 0x027d, 0x29e7, 1], [0x0280, 0x0280, -0x00da, 1], [0x0289, 0x0289, -0x0045, 1],
    [0x028c, 0x028c, -0x0047, 1], [0x03f2, 0x03f2, 0x0007, 1], [0x04cf, 0x04cf, -0x000f, 1],
    [0x1d7d, 0x1d7d, 0x0ee6, 1], [0x1fb3, 0x1fb3, 0x0009, 1], [0x214e, 0x214e, -0x001c, 1],
    [0x2184, 0x2184, -0x0001, 1],
    [0x023a, 0x023e, 0x0000, 4], [0x0250, 0x0250, 0x2a1f, 2], [0x0251, 0x0251, 0x2a1c, 2],
    [0x0271, 0x0271, 0x29fd, 2], [0x0371, 0x0373, -0x0001, 2], [0x0377, 0x0377, -0x0001, 2],
    [0x03c2, 0x03c2, 0x0000, 2], [0x03d7, 0x03d7, -0x0008, 2], [0x0515, 0x0523, -0x0001, 2],
    [0x1d79, 0x1d79, -0x75fc, 2], [0x1efb, 0x1eff, -0x0001, 2], [0x1fc3, 0x1ff3, 0x0009, 48],
    [0x1fcc, 0x1ffc, 0x0000, 48], [0x2c65, 0x2c65, -0x2a2b, 2], [0x2c66, 0x2c66, -0x2a28, 2],
    [0x2c73, 0x2c73, -0x0001, 2], [0xa641, 0xa65f, -0x0001, 2], [0xa663, 0xa66d, -0x0001, 2],
    [0xa681, 0xa697, -0x0001, 2], [0xa723, 0xa72f, -0x0001, 2], [0xa733, 0xa76f, -0x0001, 2],
    [0xa77a, 0xa77c, -0x0001, 2], [0xa77f, 0xa787, -0x0001, 2], [0xa78c, 0xa78c, -0x0001, 2],
  ];
  for (const [start, end, offset] of runTable) {
    for (let i = start; i < end; i += 1) {
      uc[i] = (i + offset) & 0xffff;
    }
  }
  for (const [start, end] of dupTable) {
    for (let i = start; i < end; i += 2) {
      uc[i + 1] = i;
    }
  }
  for (const [offset, value] of byteTable) {
    uc[offset] = value;
  }
  for (const [first, last, diff, step] of deltaTable) {
    for (let i = first; i <= last; i += step) {
      uc[i] = (i + diff) & 0xffff;
    }
  }
  cachedNtfsUpCaseTable = uc;
  return uc;
}

function windowsOrdinalUpCase(text: string): string {
  const table = getNtfsUpCaseTable();
  let out = "";
  for (let i = 0; i < text.length; i += 1) {
    out += String.fromCharCode(table[text.charCodeAt(i)]!);
  }
  return out;
}

export function normalizeMemoryGuardPathKey(
  relativePath: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const normalized = relativePath.replace(/\\/gu, "/");
  if (platform === "darwin") {
    return simpleUnicodeCaseFold(normalized.normalize("NFC"));
  }
  if (platform === "win32") {
    return windowsOrdinalUpCase(normalized);
  }
  return normalized;
}

export function normalizeMemoryGuardInquiryKey(
  idempotencyKey: string,
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform === "darwin") {
    return simpleUnicodeCaseFold(idempotencyKey.normalize("NFC"));
  }
  if (platform === "win32") {
    return windowsOrdinalUpCase(idempotencyKey);
  }
  return idempotencyKey;
}

function normalizeLockKey(key: string): string {
  if (process.platform === "darwin") {
    return simpleUnicodeCaseFold(key.normalize("NFC"));
  }
  if (process.platform === "win32") {
    return windowsOrdinalUpCase(key);
  }
  return key;
}

const MAX_ROLE_SYNC_JOURNAL_BYTES = 64 * 1024 * 1024;

function mirrorSyncJournalPath(target: string): string {
  return join(dirname(target), `.xtwork-sync-${sha256Hex(normalizeLockKey(target)).slice(0, 16)}.json`);
}

function roleSyncJournalPath(leaderDir: string): string {
  return join(leaderDir, ".xtwork-role-sync.json");
}

function isPathInsideDir(rootDir: string, candidatePath: string): boolean {
  const resolvedRoot = normalizeLockKey(resolve(rootDir));
  const resolvedCandidate = normalizeLockKey(resolve(candidatePath));
  return resolvedCandidate === resolvedRoot || resolvedCandidate.startsWith(`${resolvedRoot}/`) || resolvedCandidate.startsWith(`${resolvedRoot}\\`);
}

async function readOptionalUtf8OrMissing(
  path: string,
  maxBytes = MAX_READ_SAFETY_BYTES,
): Promise<string | undefined> {
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const stat = await handle.stat();
    if (!stat.isFile()) return undefined;
    if (stat.size > maxBytes) {
      throw new Error("Navigator home file exceeds maximum readable size.");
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

async function readOptionalUtf8(path: string): Promise<string> {
  return (await readOptionalUtf8OrMissing(path)) ?? "";
}

async function atomicWriteRawUtf8(path: string, content: string): Promise<void> {
  const dir = dirname(path);
  await assertDirectoryNotSymlink(dir);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const temp = join(dir, `.${randomUUID()}.tmp`);
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(
      temp,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0),
      0o600,
    );
    await handle.writeFile(content, "utf8");
    await handle.close();
    handle = undefined;
    try {
      const targetStat = await lstat(path);
      if (targetStat.isSymbolicLink()) {
        throw new Error("Path is outside the allowed directory.");
      }
    } catch (statError) {
      if (!(statError instanceof Error && "code" in statError && statError.code === "ENOENT")) {
        throw statError;
      }
    }
    await rename(temp, path);
  } finally {
    await handle?.close().catch(() => undefined);
    await rm(temp, { force: true });
  }
}

async function atomicWriteUtf8(path: string, content: string): Promise<void> {
  if (Buffer.byteLength(content, "utf8") > MAX_COMPANION_FILE_BYTES) {
    throw new Error("Navigator home file must fit within 64 KiB.");
  }
  await atomicWriteRawUtf8(path, content);
}

function validateMarkdownName(name: string): string {
  if (!isValidMarkdownName(name)) {
    throw new Error("Expected a valid Markdown filename.");
  }
  return name;
}

function validateGroupKey(scope: CompanionScope): string | null {
  if (scope === "private") return null;
  if (!/^group:[a-zA-Z0-9_-]{1,160}$/u.test(scope)) {
    throw new Error("Invalid companion group scope.");
  }
  return scope.slice(6);
}

export function renderNavigatorManifestMarkdown(
  leader: LeaderRecord,
  options?: {
    readonly projectTitles?: ReadonlyMap<string, string>;
    readonly enabledPatrolCount?: number;
  },
): string {
  const scopeText =
    leader.awarenessScope.kind === "all_local"
      ? "all_local"
      : leader.awarenessScope.kind === "none"
        ? "none (isolated)"
        : leader.awarenessScope.projectIds
            .map((id) => options?.projectTitles?.get(id) ?? id)
            .join(", ") || "projects (empty)";
  const dispatchText =
    leader.dispatchProjectIds.length > 0
      ? leader.dispatchProjectIds.map((id) => options?.projectTitles?.get(id) ?? id).join(", ")
      : "none (explicit confirmation required)";
  const pluginToolsText =
    leader.pluginToolPolicy.mode === "inherit"
      ? "inherit (all enabled plugins)"
      : leader.pluginToolPolicy.mode === "none"
        ? "none (disabled)"
        : `allowlist: ${leader.pluginToolPolicy.tools.join(", ") || "empty"}`;
  return [
    `# NAVIGATOR.md (Host-Managed Read-Only)`,
    ``,
    `- Navigator ID: \`${leader.id}\``,
    `- Name: ${leader.name}`,
    `- Status: ${leader.status}`,
    `- Capability Tier: \`${leader.capabilityTier}\``,
    `- Template: ${leader.templateId ?? "custom"}`,
    `- Awareness Scope: ${scopeText}`,
    `- Dispatch Whitelist: ${dispatchText}`,
    `- Plugin Tools Policy: ${pluginToolsText}`,
    `- Active Patrols: ${options?.enabledPatrolCount ?? 0}`,
    ``,
    `## Guardrails`,
    `- \`auto\` turns are strictly read-only except \`navigator__item_flag\`.`,
    `- IM turns never read \`CREW.md\` and never cross audience memory boundaries.`,
    `- Memory rewrites shrinking > 30% or dropping >= 3 headings require Owner confirmation.`,
    `- Global concurrent Crew limit: 2 slots (1 per project); max 1 auto coding delegation per Crew.`,
  ].join("\n");
}

const activePathLocks = new AsyncLocalStorage<ReadonlySet<string>>();

export class XtworkNavigatorHome {
  private readonly root: string;
  private readonly pathLocks = new Map<string, Promise<void>>();
  private readonly migratedLeaders = new Set<string>();

  constructor(root: string) {
    this.root = root;
  }

  private async withPathLock<T>(key: string, work: () => Promise<T>): Promise<T> {
    const normalizedKey = normalizeLockKey(key);
    const currentHeld = activePathLocks.getStore();
    if (currentHeld?.has(normalizedKey)) {
      return await work();
    }
    const previous = this.pathLocks.get(normalizedKey) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolveLock) => {
      release = resolveLock;
    });
    const tail = previous.then(() => current, () => current);
    this.pathLocks.set(normalizedKey, tail);
    await previous.catch(() => undefined);
    try {
      const nextHeld = new Set(currentHeld ?? []);
      nextHeld.add(normalizedKey);
      return await activePathLocks.run(nextHeld, work);
    } finally {
      release();
      if (this.pathLocks.get(normalizedKey) === tail) {
        this.pathLocks.delete(normalizedKey);
      }
    }
  }

  async withLeaderRoleLock<T>(leaderId: string, work: () => Promise<T>): Promise<T> {
    const safeLeader = validateLeaderId(leaderId);
    return this.withPathLock(`role-sync:${safeLeader}`, work);
  }

  async withMemoryFileLock<T>(
    input: {
      readonly leaderId: string;
      readonly scope: CompanionScope;
      readonly note?: string;
    },
    work: () => Promise<T>,
  ): Promise<T> {
    const { target } = await this.resolveMemoryTargets(
      input.leaderId,
      input.scope,
      input.note,
      false,
    );
    return this.withPathLock(target, work);
  }

  private async reconcileMirrorSyncsInMemoryDir(
    leaderDir: string,
    memDir: string,
  ): Promise<void> {
    let entries;
    try {
      await assertDirectoryNotSymlink(memDir);
      entries = await readdir(memDir, { withFileTypes: true });
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") return;
      throw error;
    }
    for (const entry of entries) {
      if (
        entry.isSymbolicLink() ||
        !entry.isFile() ||
        !/^\.xtwork-sync-[a-f0-9]{16}\.json$/u.test(entry.name)
      ) {
        continue;
      }
      const syncFilePath = join(memDir, entry.name);
      let raw: string | undefined;
      try {
        raw = await readOptionalUtf8OrMissing(syncFilePath);
      } catch {
        continue;
      }
      if (raw === undefined) continue;
      let parsed:
        | {
            readonly target?: unknown;
            readonly fallbackTarget?: unknown;
            readonly nextSha256?: unknown;
            readonly nextText?: unknown;
          }
        | undefined;
      try {
        parsed = JSON.parse(raw) as typeof parsed;
      } catch {
        continue;
      }
      if (
        !parsed ||
        typeof parsed.target !== "string" ||
        typeof parsed.fallbackTarget !== "string" ||
        typeof parsed.nextSha256 !== "string" ||
        !isPathInsideDir(leaderDir, parsed.target) ||
        !isPathInsideDir(leaderDir, parsed.fallbackTarget)
      ) {
        await rm(syncFilePath, { force: true }).catch(() => undefined);
        continue;
      }
      const syncNextSha = parsed.nextSha256;
      const resolvedTarget = resolve(parsed.target);
      const resolvedFallback = resolve(parsed.fallbackTarget);
      const noteName = basename(resolvedTarget);
      const audienceDir = dirname(memDir);
      const expectedMirror = resolve(join(audienceDir, "notes", noteName));
      if (
        normalizeLockKey(dirname(resolvedTarget)) !== normalizeLockKey(resolve(memDir)) ||
        !isValidMarkdownName(noteName) ||
        normalizeLockKey(resolvedFallback) !== normalizeLockKey(expectedMirror)
      ) {
        await rm(syncFilePath, { force: true }).catch(() => undefined);
        continue;
      }
      let trustedPrimary: string;
      let trustedFallback: string | undefined;
      try {
        await assertDirectoryNotSymlink(audienceDir);
        await assertDirectoryNotSymlink(memDir);
        trustedPrimary = await scopedNoSymlinkPath(memDir, noteName);
        const trustedNotesDir = join(audienceDir, "notes");
        await assertDirectoryNotSymlink(trustedNotesDir);
        if (await fileExists(trustedNotesDir)) {
          trustedFallback = await scopedNoSymlinkPath(trustedNotesDir, noteName);
        }
      } catch {
        continue;
      }
      await this.withPathLock(trustedPrimary, async () => {
        const currentPrimary = await readOptionalUtf8OrMissing(trustedPrimary);
        if (currentPrimary !== undefined && sha256Hex(currentPrimary) === syncNextSha) {
          if (trustedFallback) {
            try {
              const fbStat = await lstat(trustedFallback);
              if (!fbStat.isSymbolicLink() && fbStat.isFile()) {
                await atomicWriteRawUtf8(trustedFallback, currentPrimary);
              }
            } catch (fbError) {
              if (!(fbError instanceof Error && "code" in fbError && fbError.code === "ENOENT")) {
                throw fbError;
              }
            }
          }
        }
        await rm(syncFilePath, { force: true }).catch(() => undefined);
      });
    }
  }

  private async reconcileMirrorSyncsInDir(leaderDir: string): Promise<void> {
    await this.reconcileMirrorSyncsInMemoryDir(leaderDir, join(leaderDir, "private", "memory"));
    const groupsDir = join(leaderDir, "groups");
    try {
      await assertDirectoryNotSymlink(groupsDir);
      const groups = await readdir(groupsDir, { withFileTypes: true });
      for (const groupEntry of groups) {
        if (groupEntry.isSymbolicLink() || !groupEntry.isDirectory()) continue;
        await this.reconcileMirrorSyncsInMemoryDir(
          leaderDir,
          join(groupsDir, groupEntry.name, "memory"),
        );
      }
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) {
        throw error;
      }
    }
  }

  async reconcilePendingMirrorSyncs(leaderId: string): Promise<void> {
    const leaderDir = await this.ensureLeaderHome(leaderId, { skipMirrorReconcile: true });
    await this.reconcileMirrorSyncsInDir(leaderDir);
  }

  async ensureLeaderHome(
    leaderId: string,
    options?: {
      readonly skipLegacyMigration?: boolean | undefined;
      readonly skipMirrorReconcile?: boolean | undefined;
    },
  ): Promise<string> {
    const safeLeader = validateLeaderId(leaderId);
    await assertDirectoryNotSymlink(this.root);
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    const leadersDir = join(this.root, "leaders");
    await assertDirectoryNotSymlink(leadersDir);
    await mkdir(leadersDir, { recursive: true, mode: 0o700 });
    const checkedLeadersDir = await scopedNoSymlinkPath(this.root, "leaders");
    await assertDirectoryNotSymlink(join(checkedLeadersDir, safeLeader));
    const leaderDir = await scopedNoSymlinkPath(checkedLeadersDir, safeLeader);
    await mkdir(leaderDir, { recursive: true, mode: 0o700 });
    await assertDirectoryNotSymlink(join(leaderDir, "private"));
    await mkdir(join(leaderDir, "private"), { recursive: true, mode: 0o700 });
    await assertDirectoryNotSymlink(join(leaderDir, "private", "memory"));
    await mkdir(join(leaderDir, "private", "memory"), { recursive: true, mode: 0o700 });
    await assertDirectoryNotSymlink(join(leaderDir, "skills"));
    await mkdir(join(leaderDir, "skills"), { recursive: true, mode: 0o700 });
    if (!this.migratedLeaders.has(safeLeader) && options?.skipLegacyMigration !== true) {
      const legacyRolePath = join(leaderDir, "ROLE.md");
      const soulPath = join(leaderDir, "SOUL.md");
      if ((await fileExists(legacyRolePath)) && !(await fileExists(soulPath))) {
        const legacyText = await readOptionalUtf8(legacyRolePath);
        if (legacyText) {
          await atomicWriteRawUtf8(soulPath, legacyText);
        }
      }
      await copyMissingNotesDir(
        join(leaderDir, "private", "notes"),
        join(leaderDir, "private", "memory"),
      );
      try {
        await assertDirectoryNotSymlink(join(leaderDir, "groups"));
        const groups = await readdir(join(leaderDir, "groups"), { withFileTypes: true });
        for (const groupEntry of groups) {
          if (groupEntry.isSymbolicLink() || !groupEntry.isDirectory()) continue;
          await copyMissingNotesDir(
            join(leaderDir, "groups", groupEntry.name, "notes"),
            join(leaderDir, "groups", groupEntry.name, "memory"),
          );
        }
      } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) {
          throw error;
        }
      }
      this.migratedLeaders.add(safeLeader);
    }
    if (options?.skipMirrorReconcile !== true) {
      await this.reconcileMirrorSyncsInDir(leaderDir);
    }
    return leaderDir;
  }

  private async resolveMemoryTargets(
    leaderId: string,
    scope: CompanionScope,
    note?: string,
    createDirs = false,
    options?: {
      readonly skipLegacyMigration?: boolean | undefined;
      readonly includeFallbackIfMissing?: boolean | undefined;
      readonly skipMirrorReconcile?: boolean | undefined;
    },
  ): Promise<{
    readonly target: string;
    readonly fallbackTarget?: string;
    readonly shortRel: string;
  }> {
    const leaderDir = await this.ensureLeaderHome(leaderId, {
      skipLegacyMigration: options?.skipLegacyMigration,
      skipMirrorReconcile: options?.skipMirrorReconcile,
    });
    const groupKey = validateGroupKey(scope);
    let audienceDir: string;
    const scopeRel = groupKey === null ? "private" : join("groups", groupKey);
    if (groupKey === null) {
      await assertDirectoryNotSymlink(join(leaderDir, "private"));
      audienceDir = await scopedNoSymlinkPath(leaderDir, "private");
    } else {
      await assertDirectoryNotSymlink(join(leaderDir, "groups"));
      await assertDirectoryNotSymlink(join(leaderDir, "groups", groupKey));
      if (createDirs) {
        await mkdir(join(leaderDir, "groups", groupKey), { recursive: true, mode: 0o700 });
      }
      audienceDir = await scopedNoSymlinkPath(leaderDir, join("groups", groupKey));
    }
    if (note === undefined) {
      return {
        target: await scopedNoSymlinkPath(audienceDir, "MEMORY.md"),
        shortRel: join(scopeRel, "MEMORY.md"),
      };
    }
    const cleanNote = validateMarkdownName(note);
    await assertDirectoryNotSymlink(join(audienceDir, "memory"));
    if (createDirs) {
      await mkdir(join(audienceDir, "memory"), { recursive: true, mode: 0o700 });
    }
    const target = await scopedNoSymlinkPath(audienceDir, join("memory", cleanNote));
    const notesDirPath = join(audienceDir, "notes");
    await assertDirectoryNotSymlink(notesDirPath);
    let fallbackTarget: string | undefined;
    if (options?.includeFallbackIfMissing === true || (await fileExists(notesDirPath))) {
      if (createDirs && options?.includeFallbackIfMissing === true) {
        await mkdir(notesDirPath, { recursive: true, mode: 0o700 });
      }
      fallbackTarget =
        (await fileExists(notesDirPath))
          ? await scopedNoSymlinkPath(audienceDir, join("notes", cleanNote))
          : join(audienceDir, "notes", cleanNote);
    }
    return {
      target,
      ...(fallbackTarget ? { fallbackTarget } : {}),
      shortRel: join(scopeRel, "memory", cleanNote),
    };
  }

  private async resolveSkillTarget(
    leaderId: string,
    name: string,
    createDirs = false,
  ): Promise<{ readonly target: string; readonly shortRel: string }> {
    const leaderDir = await this.ensureLeaderHome(leaderId);
    const skillName = validateMarkdownName(name);
    await assertDirectoryNotSymlink(join(leaderDir, "skills"));
    if (createDirs) {
      await mkdir(join(leaderDir, "skills"), { recursive: true, mode: 0o700 });
    }
    const target = await scopedNoSymlinkPath(leaderDir, join("skills", skillName));
    return { target, shortRel: join("skills", skillName) };
  }

  async syncNavigatorManifest(
    leader: LeaderRecord,
    options?: {
      readonly projectTitles?: ReadonlyMap<string, string>;
      readonly enabledPatrolCount?: number;
    },
  ): Promise<string> {
    const leaderDir = await this.ensureLeaderHome(leader.id);
    const target = await scopedNoSymlinkPath(leaderDir, "NAVIGATOR.md");
    const markdown = renderNavigatorManifestMarkdown(leader, options);
    await this.withPathLock(target, async () => {
      const existing = await readOptionalUtf8(target);
      if (existing === markdown) return;
      await atomicWriteUtf8(target, markdown);
    });
    return markdown;
  }

  async readFile(input: {
    readonly leaderId: string;
    readonly kind: HomeFileKind;
    readonly scope?: CompanionScope;
    readonly name?: string;
    readonly triggerOrigin?: TriggerOrigin;
  }): Promise<{ readonly content: string; readonly exists: boolean; readonly sha256: string; readonly relativePath: string }> {
    if (input.kind === "crew" && input.triggerOrigin === "im_inbound") {
      throw new Error("CREW.md is strictly restricted to desktop sessions.");
    }
    const leaderDir = await this.ensureLeaderHome(input.leaderId);
    if (input.kind === "navigator_manifest") {
      const target = await scopedNoSymlinkPath(leaderDir, "NAVIGATOR.md");
      const raw = await readOptionalUtf8OrMissing(target);
      const content = raw ?? "";
      return { content, exists: raw !== undefined, sha256: sha256Hex(content), relativePath: "NAVIGATOR.md" };
    }
    if (input.kind === "soul") {
      const soulTarget = await scopedNoSymlinkPath(leaderDir, "SOUL.md");
      const primarySoul = await readOptionalUtf8OrMissing(soulTarget);
      const legacyRole =
        primarySoul === undefined
          ? await readOptionalUtf8OrMissing(await scopedNoSymlinkPath(leaderDir, "ROLE.md"))
          : undefined;
      const content = primarySoul ?? legacyRole ?? "";
      return {
        content,
        exists: primarySoul !== undefined || legacyRole !== undefined,
        sha256: sha256Hex(content),
        relativePath: "SOUL.md",
      };
    }
    if (input.kind === "crew") {
      const target = await scopedNoSymlinkPath(leaderDir, "CREW.md");
      const raw = await readOptionalUtf8OrMissing(target);
      const content = raw ?? "";
      return { content, exists: raw !== undefined, sha256: sha256Hex(content), relativePath: "CREW.md" };
    }
    if (input.kind === "skill") {
      const { target, shortRel } = await this.resolveSkillTarget(input.leaderId, input.name ?? "", false);
      const raw = await readOptionalUtf8OrMissing(target);
      const content = raw ?? "";
      return { content, exists: raw !== undefined, sha256: sha256Hex(content), relativePath: shortRel };
    }
    const scope = input.scope ?? "private";
    const { target, fallbackTarget, shortRel } = await this.resolveMemoryTargets(
      input.leaderId,
      scope,
      input.name,
    );
    const primary = await readOptionalUtf8OrMissing(target);
    const fallback =
      primary === undefined && fallbackTarget ? await readOptionalUtf8OrMissing(fallbackTarget) : undefined;
    const content = primary ?? fallback ?? "";
    return {
      content,
      exists: primary !== undefined || fallback !== undefined,
      sha256: sha256Hex(content),
      relativePath: shortRel,
    };
  }

  async writeStaticFile(input: {
    readonly leaderId: string;
    readonly kind: "soul" | "crew" | "skill" | "navigator_manifest";
    readonly name?: string;
    readonly content: string;
    readonly skipLock?: boolean;
  }): Promise<{ readonly sha256: string; readonly relativePath: string }> {
    if (input.kind === "navigator_manifest") {
      throw new Error("NAVIGATOR.md is host-managed read-only and cannot be overwritten.");
    }
    const leaderDir = await this.ensureLeaderHome(input.leaderId, {
      skipMirrorReconcile: input.skipLock,
    });
    if (input.kind === "soul") {
      const soulTarget = await scopedNoSymlinkPath(leaderDir, "SOUL.md");
      const roleTarget = await scopedNoSymlinkPath(leaderDir, "ROLE.md");
      const runSoulWrite = async () => {
        const prevSoul = await readOptionalUtf8OrMissing(soulTarget);
        await atomicWriteUtf8(soulTarget, input.content);
        try {
          await atomicWriteUtf8(roleTarget, input.content);
        } catch (error) {
          try {
            if (prevSoul !== undefined) {
              await atomicWriteRawUtf8(soulTarget, prevSoul);
            } else {
              await rm(soulTarget, { force: true });
            }
          } catch (rollbackError) {
            const writeMsg = error instanceof Error ? error.message : String(error);
            const rollbackMsg = rollbackError instanceof Error ? rollbackError.message : String(rollbackError);
            throw new Error(`Failed to update ROLE.md (${writeMsg}) and failed to rollback SOUL.md (${rollbackMsg}).`);
          }
          throw error;
        }
      };
      if (input.skipLock) {
        await runSoulWrite();
      } else {
        await this.withLeaderRoleLock(input.leaderId, runSoulWrite);
      }
      return { sha256: sha256Hex(input.content), relativePath: "SOUL.md" };
    }
    if (input.kind === "crew") {
      const target = await scopedNoSymlinkPath(leaderDir, "CREW.md");
      const runCrewWrite = async () => {
        await atomicWriteUtf8(target, input.content);
      };
      if (input.skipLock) {
        await runCrewWrite();
      } else {
        await this.withPathLock(target, runCrewWrite);
      }
      return { sha256: sha256Hex(input.content), relativePath: "CREW.md" };
    }
    const { target, shortRel } = await this.resolveSkillTarget(input.leaderId, input.name ?? "", true);
    const runSkillWrite = async () => {
      await atomicWriteUtf8(target, input.content);
    };
    if (input.skipLock) {
      await runSkillWrite();
    } else {
      await this.withPathLock(target, runSkillWrite);
    }
    return { sha256: sha256Hex(input.content), relativePath: shortRel };
  }

  async writeMemoryChecked(input: {
    readonly leaderId: string;
    readonly scope: CompanionScope;
    readonly note?: string;
    readonly nextText: string;
    readonly expectedSha256?: string;
    readonly bypassDegradationCheck?: boolean;
    readonly skipLock?: boolean;
  }): Promise<CheckedMemoryWriteResult> {
    if (Buffer.byteLength(input.nextText, "utf8") > MAX_COMPANION_FILE_BYTES) {
      throw new Error("Memory file must fit within 64 KiB.");
    }
    const { target, fallbackTarget, shortRel } = await this.resolveMemoryTargets(
      input.leaderId,
      input.scope,
      input.note,
      true,
      { skipMirrorReconcile: input.skipLock },
    );

    const runMemoryWrite = async () => {
      const primary = await readOptionalUtf8OrMissing(target);
      const currentText =
        primary !== undefined
          ? primary
          : fallbackTarget
            ? await readOptionalUtf8(fallbackTarget)
            : "";
      const currentSha256 = sha256Hex(currentText);
      if (input.expectedSha256 !== undefined && input.expectedSha256 !== currentSha256) {
        return {
          status: "conflict" as const,
          code: "sha256_mismatch" as const,
          actualSha256: currentSha256,
        };
      }
      const report = evaluateMemoryDegradation(currentText, input.nextText);
      if (report.degraded && input.bypassDegradationCheck !== true) {
        return {
          status: "needs_approval" as const,
          relativePath: shortRel,
          report,
        };
      }
      let hasRegularFallback = false;
      if (fallbackTarget) {
        try {
          const stat = await lstat(fallbackTarget);
          if (stat.isSymbolicLink()) {
            throw new Error("Path is outside the allowed directory.");
          }
          hasRegularFallback = stat.isFile();
        } catch (error) {
          if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) {
            throw error;
          }
        }
      }
      const syncPath = hasRegularFallback ? mirrorSyncJournalPath(target) : undefined;
      if (syncPath && fallbackTarget) {
        await atomicWriteRawUtf8(
          syncPath,
          JSON.stringify({
            target,
            fallbackTarget,
            nextSha256: sha256Hex(input.nextText),
            nextText: input.nextText,
          }),
        );
      }
      let keepSyncJournal = false;
      try {
        await atomicWriteUtf8(target, input.nextText);
        if (hasRegularFallback && fallbackTarget) {
          try {
            const stat = await lstat(fallbackTarget);
            if (stat.isSymbolicLink()) {
              throw new Error("Path is outside the allowed directory.");
            }
            if (stat.isFile()) {
              await atomicWriteUtf8(fallbackTarget, input.nextText);
            }
          } catch (error) {
            if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) {
              try {
                if (primary !== undefined) {
                  await atomicWriteRawUtf8(target, primary);
                } else {
                  await rm(target, { force: true });
                }
              } catch (rollbackError) {
                keepSyncJournal = true;
                const writeMsg = error instanceof Error ? error.message : String(error);
                const rollbackMsg = rollbackError instanceof Error ? rollbackError.message : String(rollbackError);
                throw new Error(`Failed to update legacy note mirror (${writeMsg}) and failed to rollback primary file (${rollbackMsg}).`);
              }
              throw error;
            }
          }
        }
      } catch (writeError) {
        if (syncPath && !keepSyncJournal) {
          await rm(syncPath, { force: true }).catch(() => undefined);
        }
        throw writeError;
      }
      if (syncPath) {
        await rm(syncPath, { force: true }).catch(() => undefined);
      }
      return {
        status: "written" as const,
        sha256: sha256Hex(input.nextText),
        relativePath: shortRel,
      };
    };

    return input.skipLock ? runMemoryWrite() : this.withPathLock(target, runMemoryWrite);
  }

  async inspectMemoryFiles(input: {
    readonly leaderId: string;
    readonly scope: CompanionScope;
    readonly note?: string;
    readonly skipLock?: boolean;
  }): Promise<MemoryFilesSnapshot> {
    const { target, fallbackTarget, shortRel } = await this.resolveMemoryTargets(
      input.leaderId,
      input.scope,
      input.note,
      false,
      { skipMirrorReconcile: input.skipLock },
    );
    const runInspect = async () => {
      const primaryContent = await readOptionalUtf8OrMissing(target);
      const fallbackContent = fallbackTarget
        ? await readOptionalUtf8OrMissing(fallbackTarget)
        : undefined;
      const effectiveContent = primaryContent ?? fallbackContent ?? "";
      return {
        primaryExists: primaryContent !== undefined,
        primaryContent: primaryContent ?? null,
        primarySha256: primaryContent !== undefined ? sha256Hex(primaryContent) : null,
        fallbackExists: fallbackContent !== undefined,
        fallbackContent: fallbackContent ?? null,
        fallbackSha256: fallbackContent !== undefined ? sha256Hex(fallbackContent) : null,
        effectiveContent,
        effectiveSha256: sha256Hex(effectiveContent),
        relativePath: shortRel,
      };
    };
    return input.skipLock ? runInspect() : this.withPathLock(target, runInspect);
  }

  async hasPendingRoleSyncJournal(leaderId: string): Promise<boolean> {
    const leaderDir = await this.ensureLeaderHome(leaderId, {
      skipLegacyMigration: true,
      skipMirrorReconcile: true,
    });
    const journalPath = roleSyncJournalPath(leaderDir);
    try {
      await lstat(journalPath);
      return true;
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") {
        return false;
      }
      return true;
    }
  }

  async inspectSoulFiles(
    leaderId: string,
    options?: { readonly skipLock?: boolean },
  ): Promise<{
    readonly soulExists: boolean;
    readonly soulContent: string | null;
    readonly roleExists: boolean;
    readonly roleContent: string | null;
  }> {
    const leaderDir = await this.ensureLeaderHome(leaderId, {
      skipLegacyMigration: true,
      skipMirrorReconcile: true,
    });
    const soulTarget = await scopedNoSymlinkPath(leaderDir, "SOUL.md");
    const roleTarget = await scopedNoSymlinkPath(leaderDir, "ROLE.md");
    const runInspectSoul = async () => {
      const soulRaw = await readOptionalUtf8OrMissing(soulTarget);
      const roleRaw = await readOptionalUtf8OrMissing(roleTarget);
      return {
        soulExists: soulRaw !== undefined,
        soulContent: soulRaw ?? null,
        roleExists: roleRaw !== undefined,
        roleContent: roleRaw ?? null,
      };
    };
    return options?.skipLock ? runInspectSoul() : this.withLeaderRoleLock(leaderId, runInspectSoul);
  }

  async restoreSoulFiles(
    leaderId: string,
    snapshot: {
      readonly soulExists: boolean;
      readonly soulContent: string | null;
      readonly roleExists: boolean;
      readonly roleContent: string | null;
    },
    options?: { readonly skipLock?: boolean },
  ): Promise<void> {
    const leaderDir = await this.ensureLeaderHome(leaderId, {
      skipLegacyMigration: true,
      skipMirrorReconcile: true,
    });
    const soulTarget = await scopedNoSymlinkPath(leaderDir, "SOUL.md");
    const roleTarget = await scopedNoSymlinkPath(leaderDir, "ROLE.md");
    const runRestoreSoul = async () => {
      if (snapshot.soulExists) {
        await atomicWriteRawUtf8(soulTarget, snapshot.soulContent ?? "");
      } else {
        await rm(soulTarget, { force: true });
      }
      if (snapshot.roleExists) {
        await atomicWriteRawUtf8(roleTarget, snapshot.roleContent ?? "");
      } else {
        await rm(roleTarget, { force: true });
      }
    };
    if (options?.skipLock) {
      await runRestoreSoul();
    } else {
      await this.withLeaderRoleLock(leaderId, runRestoreSoul);
    }
  }

  async restoreMemoryFiles(input: {
    readonly leaderId: string;
    readonly scope: CompanionScope;
    readonly note?: string;
    readonly expectedNextSha256: string;
    readonly primaryExists: boolean;
    readonly primaryContent: string | null;
    readonly fallbackExists: boolean | null;
    readonly fallbackContent: string | null;
    readonly skipLock?: boolean;
  }): Promise<{ readonly restored: boolean }> {
    const { target, fallbackTarget } = await this.resolveMemoryTargets(
      input.leaderId,
      input.scope,
      input.note,
      input.primaryExists,
      {
        skipLegacyMigration: true,
        includeFallbackIfMissing: input.fallbackExists === true,
        skipMirrorReconcile: true,
      },
    );
    const runRestoreMemory = async () => {
      const syncPath = mirrorSyncJournalPath(target);
      const syncRaw = await readOptionalUtf8OrMissing(syncPath).catch(() => undefined);
      if (syncRaw !== undefined) {
        try {
          const parsedSync = JSON.parse(syncRaw) as { readonly nextSha256?: unknown };
          if (parsedSync && parsedSync.nextSha256 === input.expectedNextSha256) {
            await rm(syncPath, { force: true }).catch(() => undefined);
          }
        } catch {
        }
      }
      const currentPrimary = await readOptionalUtf8OrMissing(target);
      const matchesNextPrimary =
        currentPrimary !== undefined && sha256Hex(currentPrimary) === input.expectedNextSha256;
      const strayMigratedPrimary =
        !input.primaryExists &&
        currentPrimary !== undefined &&
        input.fallbackExists === true &&
        currentPrimary === (input.fallbackContent ?? "");
      if (matchesNextPrimary || strayMigratedPrimary) {
        if (input.primaryExists) {
          await mkdir(dirname(target), { recursive: true, mode: 0o700 });
          await atomicWriteRawUtf8(target, input.primaryContent ?? "");
        } else {
          await rm(target, { force: true });
        }
      }
      if (fallbackTarget) {
        const currentFallback = await readOptionalUtf8OrMissing(fallbackTarget);
        if (
          currentFallback !== undefined &&
          sha256Hex(currentFallback) === input.expectedNextSha256
        ) {
          if (input.fallbackExists === true) {
            await assertDirectoryNotSymlink(dirname(fallbackTarget));
            await mkdir(dirname(fallbackTarget), { recursive: true, mode: 0o700 });
            await atomicWriteRawUtf8(fallbackTarget, input.fallbackContent ?? "");
          } else if (input.fallbackExists === null) {
            await assertDirectoryNotSymlink(dirname(fallbackTarget));
            await mkdir(dirname(fallbackTarget), { recursive: true, mode: 0o700 });
            await atomicWriteRawUtf8(fallbackTarget, input.primaryContent ?? "");
          } else {
            await rm(fallbackTarget, { force: true });
          }
        }
      }
      const afterPrimary = await readOptionalUtf8OrMissing(target);
      const afterFallback = fallbackTarget
        ? await readOptionalUtf8OrMissing(fallbackTarget)
        : undefined;
      const primaryMatches = input.primaryExists
        ? afterPrimary === (input.primaryContent ?? "")
        : afterPrimary === undefined;
      const fallbackMatches =
        !fallbackTarget || input.fallbackExists === null
          ? afterFallback === undefined || sha256Hex(afterFallback) !== input.expectedNextSha256
          : input.fallbackExists
            ? afterFallback === (input.fallbackContent ?? "")
            : afterFallback === undefined;
      return { restored: primaryMatches && fallbackMatches };
    };
    return input.skipLock ? runRestoreMemory() : this.withPathLock(target, runRestoreMemory);
  }

  async getHomeSnapshot(leader: LeaderRecord): Promise<NavigatorHomeSnapshot> {
    const leaderDir = await this.ensureLeaderHome(leader.id);
    const [manifest, soul, crew, privMem] = await Promise.all([
      this.readFile({ leaderId: leader.id, kind: "navigator_manifest" }),
      this.readFile({ leaderId: leader.id, kind: "soul" }),
      this.readFile({ leaderId: leader.id, kind: "crew" }),
      this.readFile({ leaderId: leader.id, kind: "memory", scope: "private" }),
    ]);
    const listMarkdown = async (dirPath: string) => {
      try {
        await assertDirectoryNotSymlink(dirPath);
        const entries = await readdir(dirPath, { withFileTypes: true });
        return entries
          .filter((entry) => entry.isFile() && !entry.isSymbolicLink() && entry.name.endsWith(".md"))
          .map((entry) => entry.name)
          .sort();
      } catch {
        return [];
      }
    };
    const [memoryNotes, legacyNotes, skills] = await Promise.all([
      listMarkdown(join(leaderDir, "private", "memory")),
      listMarkdown(join(leaderDir, "private", "notes")),
      listMarkdown(join(leaderDir, "skills")),
    ]);
    const privateNotes = [...new Set([...memoryNotes, ...legacyNotes])].sort();
    let groupScopes: string[] = [];
    try {
      const groupsDir = join(leaderDir, "groups");
      await assertDirectoryNotSymlink(groupsDir);
      const groupEntries = await readdir(groupsDir, { withFileTypes: true });
      groupScopes = groupEntries
        .filter((entry) => entry.isDirectory() && !entry.isSymbolicLink())
        .map((entry) => `group:${entry.name}`)
        .sort();
    } catch {
      groupScopes = [];
    }
    return {
      leaderId: leader.id,
      rootDir: leaderDir,
      navigatorManifest: manifest.content,
      soul: soul.content,
      soulSha256: soul.sha256,
      crew: crew.content,
      crewSha256: crew.sha256,
      privateMemory: privMem.content,
      privateMemorySha256: privMem.sha256,
      privateNotes,
      groupScopes,
      skills,
    };
  }

  async buildDesktopPromptContext(input: {
    readonly leader: LeaderRecord;
    readonly triggerOrigin: TriggerOrigin;
    readonly itemsSummaryText?: string;
    readonly crewSummaryText?: string;
    readonly squadsSummaryText?: string;
    readonly pendingInquiriesCount?: number;
  }): Promise<string> {
    const [manifest, soul, crew, privMem] = await Promise.all([
      this.readFile({ leaderId: input.leader.id, kind: "navigator_manifest" }).catch(() => ({ content: "" })),
      this.readFile({ leaderId: input.leader.id, kind: "soul" }).catch(() => ({ content: "" })),
      input.triggerOrigin === "im_inbound"
        ? Promise.resolve({ content: "" })
        : this.readFile({ leaderId: input.leader.id, kind: "crew", triggerOrigin: input.triggerOrigin }).catch(() => ({ content: "" })),
      this.readFile({ leaderId: input.leader.id, kind: "memory", scope: "private" }).catch(() => ({ content: "" })),
    ]);

    const parts: string[] = [
      `<navigator_home leaderId="${escapePromptSectionXml(input.leader.id)}" triggerOrigin="${input.triggerOrigin}">`,
    ];
    if (manifest.content) {
      parts.push(`<navigator_manifest>\n${escapePromptSectionXml(truncateCodePoints(manifest.content, 3000))}\n</navigator_manifest>`);
    }
    if (soul.content) {
      parts.push(`<navigator_soul>\n${escapePromptSectionXml(truncateCodePoints(soul.content, 3500))}\n</navigator_soul>`);
    }
    if (crew.content && input.triggerOrigin !== "im_inbound") {
      parts.push(`<navigator_crew_manual>\n${escapePromptSectionXml(truncateCodePoints(crew.content, 3500))}\n</navigator_crew_manual>`);
    }
    if (privMem.content) {
      parts.push(`<navigator_private_memory>\n${escapePromptSectionXml(truncateCodePoints(privMem.content, 3500))}\n</navigator_private_memory>`);
    }
    if (input.itemsSummaryText) {
      parts.push(`<navigator_items>\n${escapePromptSectionXml(truncateCodePoints(input.itemsSummaryText, 2000))}\n</navigator_items>`);
    }
    if (input.crewSummaryText) {
      parts.push(`<navigator_crew_slots>\n${escapePromptSectionXml(truncateCodePoints(input.crewSummaryText, 1000))}\n</navigator_crew_slots>`);
    }
    if (input.squadsSummaryText) {
      parts.push(`<navigator_squads>\n${escapePromptSectionXml(truncateCodePoints(input.squadsSummaryText, 1500))}\n</navigator_squads>`);
    }
    if ((input.pendingInquiriesCount ?? 0) > 0) {
      parts.push(`<navigator_pending_inquiries count="${input.pendingInquiriesCount}" />`);
    }
    parts.push("</navigator_home>");
    const combined = parts.join("\n");
    return truncateUtf8Bytes(combined, MAX_HOME_PROMPT_BYTES);
  }
}

interface ValidatedRoleSyncJournal {
  readonly leaderId: string;
  readonly nextRole: string;
  readonly mode?: "update" | "import" | undefined;
  readonly prevSoulExists: boolean;
  readonly prevSoulContent: string | null;
  readonly prevRoleExists: boolean;
  readonly prevRoleContent: string | null;
}

function parseValidRoleSyncJournal(
  raw: string,
  expectedLeaderId: string,
): ValidatedRoleSyncJournal | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return null;
  }
  const rec = parsed as Record<string, unknown>;
  if (rec.leaderId !== expectedLeaderId || typeof rec.nextRole !== "string") {
    return null;
  }
  if (rec.mode !== undefined && rec.mode !== "update" && rec.mode !== "import") {
    return null;
  }
  if (typeof rec.prevSoulExists !== "boolean" || typeof rec.prevRoleExists !== "boolean") {
    return null;
  }
  const prevSoulValid = rec.prevSoulExists
    ? typeof rec.prevSoulContent === "string"
    : rec.prevSoulContent === null;
  const prevRoleValid = rec.prevRoleExists
    ? typeof rec.prevRoleContent === "string"
    : rec.prevRoleContent === null;
  if (!prevSoulValid || !prevRoleValid) {
    return null;
  }
  return {
    leaderId: rec.leaderId,
    nextRole: rec.nextRole,
    ...(rec.mode !== undefined ? { mode: rec.mode } : {}),
    prevSoulExists: rec.prevSoulExists,
    prevSoulContent: rec.prevSoulExists ? (rec.prevSoulContent as string) : null,
    prevRoleExists: rec.prevRoleExists,
    prevRoleContent: rec.prevRoleExists ? (rec.prevRoleContent as string) : null,
  };
}

function isLegacyImportRoleSyncJournal(
  parsed: ValidatedRoleSyncJournal,
  dbRole: string,
): boolean {
  if (parsed.mode !== undefined || dbRole !== "" || parsed.nextRole.length === 0) {
    return false;
  }
  if (parsed.prevSoulExists) {
    return parsed.prevSoulContent === parsed.nextRole;
  }
  return parsed.prevRoleExists && parsed.prevRoleContent === parsed.nextRole;
}

export async function syncLeaderSoulFilesAndDb(input: {
  readonly home: XtworkNavigatorHome;
  readonly leaders?: (Pick<LeaderStore, "updateLeader"> & Partial<Pick<LeaderStore, "getLeader">>) | undefined;
  readonly leaderId: string;
  readonly content: string;
  readonly extraPatch?: Omit<Parameters<LeaderStore["updateLeader"]>[1], "role"> | undefined;
  readonly mode?: "update" | "import" | undefined;
  readonly allowOversized?: boolean | undefined;
}): Promise<
  | {
      readonly ok: true;
      readonly sha256: string;
      readonly relativePath: string;
      readonly leaderUpdated: boolean;
      readonly leader?: LeaderRecord | undefined;
    }
  | {
      readonly ok: false;
      readonly reason: "not_found" | "error";
      readonly message: string;
    }
> {
  if (!input.allowOversized && Buffer.byteLength(input.content, "utf8") > MAX_COMPANION_FILE_BYTES) {
    return {
      ok: false,
      reason: "error",
      message: "Navigator home files must fit within 64 KiB.",
    };
  }
  return input.home.withLeaderRoleLock(input.leaderId, async () => {
    const leaderDir = await input.home.ensureLeaderHome(input.leaderId, {
      skipLegacyMigration: true,
      skipMirrorReconcile: true,
    });
    let prev = await input.home.inspectSoulFiles(input.leaderId, { skipLock: true });
    const journalPath = input.leaders ? roleSyncJournalPath(leaderDir) : undefined;
    if (journalPath) {
      let existingRaw: string | undefined;
      try {
        existingRaw = await readOptionalUtf8OrMissing(journalPath, MAX_ROLE_SYNC_JOURNAL_BYTES);
      } catch (readErr) {
        return {
          ok: false,
          reason: "error",
          message: readErr instanceof Error ? readErr.message : String(readErr),
        };
      }
      let journalMode: "update" | "import" = input.mode ?? "update";
      if (existingRaw !== undefined) {
        const existingParsed = parseValidRoleSyncJournal(existingRaw, input.leaderId);
        if (!existingParsed) {
          return {
            ok: false,
            reason: "error",
            message: "Pending role sync journal is corrupted and must be recovered before saving.",
          };
        }
        const existingDbLeader =
          input.leaders && typeof input.leaders.getLeader === "function"
            ? await Effect.runPromise(input.leaders.getLeader(input.leaderId))
            : undefined;
        if (existingDbLeader && existingDbLeader.role === existingParsed.nextRole) {
          prev = {
            soulExists: true,
            soulContent: existingDbLeader.role,
            roleExists: true,
            roleContent: existingDbLeader.role,
          };
        } else {
          if (
            existingParsed.mode === "import" ||
            isLegacyImportRoleSyncJournal(existingParsed, existingDbLeader?.role ?? "")
          ) {
            journalMode = "import";
          }
          prev = {
            soulExists: existingParsed.prevSoulExists,
            soulContent: existingParsed.prevSoulContent,
            roleExists: existingParsed.prevRoleExists,
            roleContent: existingParsed.prevRoleContent,
          };
        }
      }
      const serializedJournal = JSON.stringify({
        leaderId: input.leaderId,
        nextRole: input.content,
        mode: journalMode,
        prevSoulExists: prev.soulExists,
        prevSoulContent: prev.soulContent,
        prevRoleExists: prev.roleExists,
        prevRoleContent: prev.roleContent,
      });
      if (Buffer.byteLength(serializedJournal, "utf8") > MAX_ROLE_SYNC_JOURNAL_BYTES) {
        return {
          ok: false,
          reason: "error",
          message: "Role sync journal exceeds safety size limit.",
        };
      }
      await atomicWriteRawUtf8(journalPath, serializedJournal);
    }
    let written: { readonly sha256: string; readonly relativePath: string };
    try {
      if (input.allowOversized) {
        await input.home.restoreSoulFiles(
          input.leaderId,
          {
            soulExists: true,
            soulContent: input.content,
            roleExists: true,
            roleContent: input.content,
          },
          { skipLock: true },
        );
        written = {
          sha256: sha256Hex(input.content),
          relativePath: "SOUL.md",
        };
      } else {
        written = await input.home.writeStaticFile({
          leaderId: input.leaderId,
          kind: "soul",
          content: input.content,
          skipLock: true,
        });
      }
    } catch (writeError) {
      try {
        await input.home.restoreSoulFiles(input.leaderId, prev, { skipLock: true });
        if (journalPath) {
          await rm(journalPath, { force: true }).catch(() => undefined);
        }
      } catch {
      }
      throw writeError;
    }
    if (!input.leaders) {
      return {
        ok: true,
        sha256: written.sha256,
        relativePath: written.relativePath,
        leaderUpdated: false,
      };
    }
    try {
      const updated = await Effect.runPromise(
        input.leaders.updateLeader(input.leaderId, {
          ...(input.extraPatch ?? {}),
          role: input.content,
        }),
      );
      if (!updated) {
        try {
          await input.home.restoreSoulFiles(input.leaderId, prev, { skipLock: true });
          if (journalPath) {
            await rm(journalPath, { force: true }).catch(() => undefined);
          }
        } catch {
        }
        return {
          ok: false,
          reason: "not_found",
          message: "找不到对应的领航员。",
        };
      }
      if (journalPath) {
        await rm(journalPath, { force: true }).catch(() => undefined);
      }
      return {
        ok: true,
        sha256: written.sha256,
        relativePath: written.relativePath,
        leaderUpdated: true,
        leader: updated,
      };
    } catch (error) {
      try {
        await input.home.restoreSoulFiles(input.leaderId, prev, { skipLock: true });
        if (journalPath) {
          await rm(journalPath, { force: true }).catch(() => undefined);
        }
      } catch (rollbackError) {
        const updateMsg = error instanceof Error ? error.message : String(error);
        const rollbackMsg =
          rollbackError instanceof Error ? rollbackError.message : String(rollbackError);
        return {
          ok: false,
          reason: "error",
          message: `${updateMsg} (rollback failed: ${rollbackMsg})`,
        };
      }
      return {
        ok: false,
        reason: "error",
        message: error instanceof Error ? error.message : String(error),
      };
    }
  });
}

export async function reconcilePendingRoleSync(input: {
  readonly home: XtworkNavigatorHome;
  readonly leaders: Pick<LeaderStore, "getLeader">;
  readonly leaderId: string;
}): Promise<{ readonly reconciled: boolean }> {
  return input.home.withLeaderRoleLock(input.leaderId, async () => {
    const leaderDir = await input.home.ensureLeaderHome(input.leaderId, {
      skipLegacyMigration: true,
      skipMirrorReconcile: true,
    });
    const journalPath = roleSyncJournalPath(leaderDir);
    const raw = await readOptionalUtf8OrMissing(journalPath, MAX_ROLE_SYNC_JOURNAL_BYTES);
    if (raw === undefined) {
      return { reconciled: false };
    }
    const parsed = parseValidRoleSyncJournal(raw, input.leaderId);
    if (!parsed) {
      throw new Error("Role sync journal is invalid for this leader and cannot be automatically recovered.");
    }
    const dbLeader = await Effect.runPromise(input.leaders.getLeader(input.leaderId));
    const soulTarget = await scopedNoSymlinkPath(leaderDir, "SOUL.md");
    const roleTarget = await scopedNoSymlinkPath(leaderDir, "ROLE.md");
    if (!dbLeader) {
      await input.home.restoreSoulFiles(
        input.leaderId,
        {
          soulExists: parsed.prevSoulExists,
          soulContent: parsed.prevSoulContent,
          roleExists: parsed.prevRoleExists,
          roleContent: parsed.prevRoleContent,
        },
        { skipLock: true },
      );
      await rm(journalPath, { force: true }).catch(() => undefined);
      return { reconciled: true };
    }
    if (dbLeader.role === parsed.nextRole) {
      await atomicWriteRawUtf8(soulTarget, dbLeader.role);
      await atomicWriteRawUtf8(roleTarget, dbLeader.role);
    } else {
      const restorePrevImportOnEmptyDb =
        dbLeader.role === "" &&
        (parsed.mode === "import" || isLegacyImportRoleSyncJournal(parsed, dbLeader.role));
      const bothPrevMatchDb =
        (parsed.prevSoulExists ? parsed.prevSoulContent === dbLeader.role : dbLeader.role === "") &&
        (parsed.prevRoleExists ? parsed.prevRoleContent === dbLeader.role : dbLeader.role === "");
      if (restorePrevImportOnEmptyDb || bothPrevMatchDb) {
        await input.home.restoreSoulFiles(
          input.leaderId,
          {
            soulExists: parsed.prevSoulExists,
            soulContent: parsed.prevSoulContent,
            roleExists: parsed.prevRoleExists,
            roleContent: parsed.prevRoleContent,
          },
          { skipLock: true },
        );
      } else {
        await atomicWriteRawUtf8(soulTarget, dbLeader.role);
        await atomicWriteRawUtf8(roleTarget, dbLeader.role);
      }
    }
    await rm(journalPath, { force: true }).catch(() => undefined);
    return { reconciled: true };
  });
}
