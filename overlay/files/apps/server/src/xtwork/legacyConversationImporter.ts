import {
  closeSync,
  constants as fsConstants,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname } from "node:path";
import {
  ChatAttachmentId,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  EventId,
  MessageId,
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
  PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
  ThreadId,
  TurnItemId,
  type ChatAttachment,
  type ModelSelection,
  type OrchestrationV2AppThread,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2TurnItem,
  type ProjectId,
  type RuntimeMode,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { resolveAttachmentRelativePath } from "../attachmentPaths.ts";
import {
  attachmentFileExtension,
  createDeterministicAttachmentId,
} from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import { inferImageExtension } from "../imageMime.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ServerSettings from "../serverSettings.ts";
import { PI_INHERIT_MODEL, PI_INSTANCE_ID } from "./bundledPiSettings.ts";
import { inspectElectronSourceDir, type PlanningDbReadErrorCode } from "./electronImporter.ts";
import {
  isXtworkLegacyImportedThreadId,
  LEGACY_CONTINUATION_NONE,
  LEGACY_IMPORT_LEDGER_SCHEMA_SQL,
  LEGACY_IMPORT_LEDGER_TABLE,
  readLegacyContinuationPolicySnapshot,
} from "./legacyContinuationFilter.ts";
import {
  inspectLegacyConversationSource,
  listDefaultLegacySourceDefinitions,
  quickInspectLegacyConversationSource,
  validateLegacySourceDir,
  type LegacyAttachmentStats,
  type LegacyConversationKind,
  type LegacyEntryFingerprint,
  type LegacyIndexDiagnostic,
  type LegacyParsedTurnEntry,
  type LegacyResolvedAttachment,
  type LegacySourceCandidate,
  type ParsedLegacyConversation,
} from "./legacyConversationParser.ts";
import { isRecord, sha256BufferHex, sha256Hex } from "./legacySourceSecurity.ts";

const IMPORT_EVENT_PREFIX = "xtwork-legacy-import:v1";
const WRITE_BATCH_SIZE = 150;
const IMPORTED_THREAD_SAFE_RUNTIME_MODE: RuntimeMode = "approval-required";

export const LEGACY_NOT_MIGRATED_NOTES: ReadonlyArray<string> = [
  "旧版 Pi 后台进程与运行态不会迁移，导入后仅保留历史记录并在新版安全工作区中续聊。",
  "旧版模型 API 密钥、OAuth 凭据与账号登录态不会迁移，请在新版「模型渠道」中单独配置。",
  "旧版定时自动任务不会迁移，相关历史会话会作为普通对话只读保留。",
  "旧版工作区目录与本地文件夹权限不会自动信任或授予，导入对话统一归入新版「无项目工作区」。",
];

export class LegacyImportBusyError extends Schema.TaggedError<
  LegacyImportBusyError,
  { readonly brand: unique symbol }
>()("LegacyImportBusyError", {
  message: Schema.String,
}) {}

export class LegacyImportValidationError extends Schema.TaggedError<
  LegacyImportValidationError,
  { readonly brand: unique symbol }
>()("LegacyImportValidationError", {
  message: Schema.String,
}) {}

export class LegacyImportPreviewDriftedError extends Schema.TaggedError<
  LegacyImportPreviewDriftedError,
  { readonly brand: unique symbol }
>()("LegacyImportPreviewDriftedError", {
  message: Schema.String,
}) {}

export class LegacyImportTargetUnavailableError extends Schema.TaggedError<
  LegacyImportTargetUnavailableError,
  { readonly brand: unique symbol }
>()("LegacyImportTargetUnavailableError", {
  message: Schema.String,
}) {}

export class LegacyImportExecutionError extends Schema.TaggedError<
  LegacyImportExecutionError,
  { readonly brand: unique symbol }
>()("LegacyImportExecutionError", {
  message: Schema.String,
}) {}

export type LegacyImportError =
  | LegacyImportBusyError
  | LegacyImportValidationError
  | LegacyImportPreviewDriftedError
  | LegacyImportTargetUnavailableError
  | LegacyImportExecutionError;

export interface UnifiedLegacySourceSummary {
  readonly sourceDir: string;
  readonly label: string;
  readonly sourceKind: LegacySourceCandidate["sourceKind"];
  readonly hasConversations: boolean;
  readonly hasAgentSessions: boolean;
  readonly chatConversationCount: number;
  readonly agentSessionCount: number;
  readonly indexDiagnostics: ReadonlyArray<LegacyIndexDiagnostic>;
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

export type LegacySessionPreviewAction =
  | "import"
  | "update"
  | "import_as_copy"
  | "skip_existing"
  | "skip_empty"
  | "error";

export interface LegacySessionPreviewItem {
  readonly sessionKey: string;
  readonly kind: LegacyConversationKind;
  readonly sourceSessionId: string;
  readonly title: string;
  readonly action: LegacySessionPreviewAction;
  readonly existingThreadId?: string | undefined;
  readonly orphaned: boolean;
  readonly missingRecordFile: boolean;
  readonly rawLineCount: number;
  readonly corruptedLineCount: number;
  readonly messageCount: number;
  readonly newMessageCount: number;
  readonly archived: boolean;
  readonly pinned: boolean;
  readonly starred: boolean;
  readonly hasContextDivider: boolean;
  readonly contextLength?: number | "infinite" | undefined;
  readonly relationshipSummary?: string | undefined;
  readonly attachmentStats: LegacyAttachmentStats;
  readonly warnings: ReadonlyArray<string>;
  readonly error?: string | undefined;
}

export interface LegacyKindPreviewCounts {
  readonly total: number;
  readonly importable: number;
  readonly updatable: number;
  readonly importAsCopy: number;
  readonly alreadyImported: number;
  readonly empty: number;
  readonly corrupted: number;
  readonly rawLines: number;
  readonly messages: number;
  readonly archived: number;
  readonly pinned: number;
  readonly withRelationships: number;
}

export interface LegacyConversationPreviewResult {
  readonly sourceDir: string;
  readonly label: string;
  readonly previewFingerprint: string;
  readonly targetWorkspace: {
    readonly projectId?: string | undefined;
    readonly title: string;
    readonly isScratch: boolean;
    readonly available: boolean;
    readonly unavailableReason?: string | undefined;
  };
  readonly modelStatus: {
    readonly hasConfiguredModel: boolean;
    readonly defaultModelLabel?: string | undefined;
  };
  readonly indexDiagnostics: ReadonlyArray<LegacyIndexDiagnostic>;
  readonly counts: {
    readonly chat: LegacyKindPreviewCounts;
    readonly agent: LegacyKindPreviewCounts;
    readonly attachments: LegacyAttachmentStats;
  };
  readonly sessions: ReadonlyArray<LegacySessionPreviewItem>;
  readonly notMigratedNotes: ReadonlyArray<string>;
}

export type LegacySessionImportOutcomeStatus =
  | "imported"
  | "updated"
  | "imported_as_copy"
  | "skipped_existing"
  | "skipped_empty"
  | "failed";

export interface LegacySessionImportOutcome {
  readonly sessionKey: string;
  readonly kind: LegacyConversationKind;
  readonly sourceSessionId: string;
  readonly title: string;
  readonly status: LegacySessionImportOutcomeStatus;
  readonly threadId?: string | undefined;
  readonly archived: boolean;
  readonly pinned: boolean;
  readonly messageCount: number;
  readonly rawLineCount: number;
  readonly corruptedLineCount: number;
  readonly attachmentsImported: number;
  readonly attachmentsMissing: number;
  readonly attachmentsBlockedExternal: number;
  readonly warnings: ReadonlyArray<string>;
  readonly error?: string | undefined;
}

export interface LegacyConversationImportResult {
  readonly sourceDir: string;
  readonly label: string;
  readonly targetProjectId: string;
  readonly targetProjectTitle: string;
  readonly indexDiagnostics: ReadonlyArray<LegacyIndexDiagnostic>;
  readonly summary: {
    readonly total: number;
    readonly imported: number;
    readonly updated: number;
    readonly importedAsCopy: number;
    readonly skippedExisting: number;
    readonly skippedEmpty: number;
    readonly failed: number;
    readonly messagesImported: number;
    readonly rawLinesProcessed: number;
    readonly corruptedLines: number;
    readonly attachmentsImported: number;
    readonly attachmentsMissing: number;
    readonly attachmentsBlockedExternal: number;
    readonly warningsCount: number;
  };
  readonly items: ReadonlyArray<LegacySessionImportOutcome>;
  readonly notMigratedNotes: ReadonlyArray<string>;
}

interface LedgerRow {
  readonly ledger_key: string;
  readonly kind: string;
  readonly source_session_id: string;
  readonly origin_fingerprint: string;
  readonly content_hash: string;
  readonly thread_id: string;
  readonly imported_item_count: number;
  readonly imported_message_count: number;
  readonly corrupted_line_count: number;
  readonly min_continuation_ordinal: number | null;
  readonly last_source_dir: string;
  readonly status: string;
  readonly warnings_json: string;
  readonly entry_keys_json?: string | null;
  readonly seen_hashes_json?: string | null;
  readonly imported_at: string;
  readonly updated_at: string;
}

interface SessionClassification {
  readonly action: LegacySessionPreviewAction;
  readonly existingThreadId?: ThreadId | undefined;
  readonly ledgerRow?: LedgerRow | undefined;
  readonly appendStartIndex: number;
  readonly copyHash?: string | undefined;
  readonly copyReason?: string | undefined;
  readonly reimportIndex: number;
}

function buildRelationshipSummary(conv: ParsedLegacyConversation): string | undefined {
  const parts: string[] = [];
  if (conv.metadata.explorationParentSessionId) {
    parts.push(
      conv.metadata.explorationSourceLabel
        ? `探索分支（${conv.metadata.explorationSourceLabel}）`
        : "探索分支",
    );
  }
  if (conv.metadata.parentSessionId) {
    parts.push(
      conv.metadata.delegationRole
        ? `委派子会话（${conv.metadata.delegationRole}）`
        : "委派子会话",
    );
  }
  if (conv.metadata.sourceAutomationId) {
    parts.push("定时任务记录");
  }
  return parts.length > 0 ? parts.join(" · ") : undefined;
}

function deriveDeterministicThreadId(input: {
  readonly kind: LegacyConversationKind;
  readonly sourceSessionId: string;
  readonly originFingerprint: string;
  readonly copyHash?: string | undefined;
  readonly reimportIndex?: number | undefined;
}): ThreadId {
  const baseKey = JSON.stringify([
    input.kind,
    input.sourceSessionId,
    input.originFingerprint,
    input.copyHash ?? "",
    input.reimportIndex ?? 0,
  ]);
  const digest = sha256Hex(baseKey).slice(0, 24);
  return ThreadId.make(`legacy-${input.kind}-${digest}`);
}

function buildLedgerKey(
  kind: LegacyConversationKind,
  sourceSessionId: string,
  originFingerprint: string,
  copyHash?: string,
): string {
  return copyHash
    ? `${kind}:${sourceSessionId}:${originFingerprint}:copy:${copyHash}`
    : `${kind}:${sourceSessionId}:${originFingerprint}`;
}

interface SessionPreviewTargetPlan {
  readonly action: LegacySessionPreviewAction;
  readonly existingThreadId: string | null;
  readonly ledgerKey: string | null;
  readonly ledgerContentHash: string | null;
  readonly appendStartIndex: number;
}

const MAX_PREVIEW_PLAN_SNAPSHOTS = 64;

function toSessionPreviewTargetPlan(
  classified: SessionClassification,
): SessionPreviewTargetPlan {
  return {
    action: classified.action,
    existingThreadId: classified.existingThreadId ?? null,
    ledgerKey: classified.ledgerRow?.ledger_key ?? null,
    ledgerContentHash: classified.ledgerRow?.content_hash ?? null,
    appendStartIndex: classified.appendStartIndex,
  };
}

function sameSessionPreviewTargetPlan(
  left: SessionPreviewTargetPlan | undefined,
  right: SessionPreviewTargetPlan,
): boolean {
  if (!left) return false;
  return (
    left.action === right.action &&
    left.existingThreadId === right.existingThreadId &&
    left.ledgerKey === right.ledgerKey &&
    left.ledgerContentHash === right.ledgerContentHash &&
    left.appendStartIndex === right.appendStartIndex
  );
}

function computeSourcePreviewFingerprint(input: {
  readonly sourceDir: string;
  readonly includeChat: boolean;
  readonly includeAgent: boolean;
  readonly includeArchived: boolean;
  readonly indexDiagnostics: ReadonlyArray<LegacyIndexDiagnostic>;
  readonly scopedConversations: ReadonlyArray<ParsedLegacyConversation>;
}): string {
  return sha256Hex(
    JSON.stringify({
      sourceDir: input.sourceDir,
      includeChat: input.includeChat,
      includeAgent: input.includeAgent,
      includeArchived: input.includeArchived,
      diagnostics: input.indexDiagnostics,
      sessions: input.scopedConversations.map((conv) => [
        conv.sessionKey,
        conv.originFingerprint,
        conv.contentHash,
        conv.unreadable,
        conv.empty,
        conv.missingRecordFile,
      ]),
    }),
  ).slice(0, 32);
}

function computeTargetPreviewFingerprint(
  planEntries: ReadonlyArray<readonly [string, SessionPreviewTargetPlan]>,
): string {
  const sorted = [...planEntries].sort((a, b) => a[0].localeCompare(b[0]));
  return sha256Hex(
    JSON.stringify(
      sorted.map(([sessionKey, plan]) => [
        sessionKey,
        plan.action,
        plan.existingThreadId,
        plan.ledgerKey,
        plan.ledgerContentHash,
        plan.appendStartIndex,
      ]),
    ),
  ).slice(0, 32);
}

function parseCombinedPreviewFingerprint(
  raw: string,
): { readonly sourceFp: string; readonly targetFp: string } | null {
  const parts = raw.split(":");
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    return null;
  }
  return { sourceFp: parts[0], targetFp: parts[1] };
}

function parseEntryFingerprintsJson(raw: string | null | undefined): ReadonlyArray<LegacyEntryFingerprint> {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const out: LegacyEntryFingerprint[] = [];
    for (const item of parsed) {
      if (
        isRecord(item) &&
        typeof item.entryKey === "string" &&
        typeof item.entryHash === "string"
      ) {
        out.push({ entryKey: item.entryKey, entryHash: item.entryHash });
      }
    }
    return out;
  } catch {
    return [];
  }
}

function parseSeenHashesJson(raw: string | null | undefined): ReadonlyArray<string> {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is string => typeof item === "string" && item.length > 0);
  } catch {
    return [];
  }
}

function isStrictPrefixExtension(
  previous: ReadonlyArray<LegacyEntryFingerprint>,
  next: ReadonlyArray<LegacyEntryFingerprint>,
): boolean {
  if (previous.length === 0 || next.length <= previous.length) {
    return false;
  }
  for (let i = 0; i < previous.length; i += 1) {
    if (
      previous[i]!.entryKey !== next[i]!.entryKey ||
      previous[i]!.entryHash !== next[i]!.entryHash
    ) {
      return false;
    }
  }
  return true;
}

function isStrictPrefixOrEqual(
  shorter: ReadonlyArray<LegacyEntryFingerprint>,
  longer: ReadonlyArray<LegacyEntryFingerprint>,
): boolean {
  if (shorter.length === 0 || shorter.length > longer.length) {
    return false;
  }
  for (let i = 0; i < shorter.length; i += 1) {
    if (
      shorter[i]!.entryKey !== longer[i]!.entryKey ||
      shorter[i]!.entryHash !== longer[i]!.entryHash
    ) {
      return false;
    }
  }
  return true;
}

function emptyKindCounts(): LegacyKindPreviewCounts {
  return {
    total: 0,
    importable: 0,
    updatable: 0,
    importAsCopy: 0,
    alreadyImported: 0,
    empty: 0,
    corrupted: 0,
    rawLines: 0,
    messages: 0,
    archived: 0,
    pinned: 0,
    withRelationships: 0,
  };
}

function bumpKindCounts(
  current: LegacyKindPreviewCounts,
  conv: ParsedLegacyConversation,
  action: LegacySessionPreviewAction,
): LegacyKindPreviewCounts {
  return {
    total: current.total + 1,
    importable: current.importable + (action === "import" ? 1 : 0),
    updatable: current.updatable + (action === "update" ? 1 : 0),
    importAsCopy: current.importAsCopy + (action === "import_as_copy" ? 1 : 0),
    alreadyImported: current.alreadyImported + (action === "skip_existing" ? 1 : 0),
    empty: current.empty + (action === "skip_empty" ? 1 : 0),
    corrupted: current.corrupted + (action === "error" || conv.corruptedLineCount > 0 ? 1 : 0),
    rawLines: current.rawLines + conv.rawLineCount,
    messages: current.messages + conv.messageCount,
    archived: current.archived + (conv.metadata.archived ? 1 : 0),
    pinned: current.pinned + (conv.metadata.pinned ? 1 : 0),
    withRelationships:
      current.withRelationships +
      (conv.metadata.parentSessionId || conv.metadata.explorationParentSessionId ? 1 : 0),
  };
}

function sortSessionsParentsFirst(
  sessions: ReadonlyArray<ParsedLegacyConversation>,
): ReadonlyArray<ParsedLegacyConversation> {
  const byAgentId = new Map<string, ParsedLegacyConversation>();
  for (const session of sessions) {
    if (session.kind === "agent") {
      byAgentId.set(session.sourceSessionId, session);
    }
  }
  const visited = new Set<string>();
  const visiting = new Set<string>();
  const ordered: ParsedLegacyConversation[] = [];

  const visit = (session: ParsedLegacyConversation) => {
    if (visited.has(session.sessionKey) || visiting.has(session.sessionKey)) return;
    visiting.add(session.sessionKey);
    if (session.kind === "agent") {
      const parentId =
        session.metadata.parentSessionId ?? session.metadata.explorationParentSessionId;
      if (parentId) {
        const parent = byAgentId.get(parentId);
        if (parent) visit(parent);
      }
    }
    visiting.delete(session.sessionKey);
    visited.add(session.sessionKey);
    ordered.push(session);
  };

  for (const session of sessions) {
    visit(session);
  }
  return ordered;
}

function sanitizeAttachmentDisplayName(rawName: string, fallback: string): string {
  const base = basename(rawName.replaceAll("\\", "/"))
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .trim()
    .slice(0, 120);
  return base.length > 0 ? base : fallback;
}

function readSingleVerifiedAttachmentBytes(
  att: LegacyResolvedAttachment,
  safeName: string,
):
  | { readonly ok: true; readonly bytes: Buffer; readonly sha256: string }
  | { readonly ok: false; readonly error: string } {
  if (att.kind === "inline_base64") {
    if (!att.base64Data) {
      return {
        ok: false,
        error: `附件「${safeName}」内联数据无效，已回滚该会话变更，请重新预览后重试。`,
      };
    }
    const bytes = Buffer.from(att.base64Data, "base64");
    if (bytes.byteLength <= 0 || bytes.byteLength > PROVIDER_SEND_TURN_MAX_IMAGE_BYTES) {
      return {
        ok: false,
        error: `附件「${safeName}」大小无效，已回滚该会话变更，请重新预览后重试。`,
      };
    }
    const sha256 = sha256BufferHex(bytes);
    if (sha256 !== att.contentSha256) {
      return {
        ok: false,
        error: `附件「${safeName}」内容校验不一致，已回滚该会话变更，请重新预览后重试。`,
      };
    }
    return { ok: true, bytes, sha256 };
  }

  if (!att.sourcePath) {
    return {
      ok: false,
      error: `附件「${safeName}」来源信息无效，已回滚该会话变更，请重新预览后重试。`,
    };
  }

  const maxBytes = att.isImage
    ? PROVIDER_SEND_TURN_MAX_IMAGE_BYTES
    : PROVIDER_SEND_TURN_MAX_FILE_BYTES;
  const openFlags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
  let fd: number | undefined;
  try {
    fd = openSync(att.sourcePath, openFlags);
    const stat = fstatSync(fd);
    if (!stat.isFile()) {
      return {
        ok: false,
        error: `附件「${safeName}」在写入前变为非常规文件，已回滚该会话变更，请重新预览后重试。`,
      };
    }
    if (stat.size <= 0 || stat.size > maxBytes) {
      return {
        ok: false,
        error: `附件「${safeName}」在写入前大小发生变化或超出限制，已回滚该会话变更，请重新预览后重试。`,
      };
    }
    const bytes = readFileSync(fd);
    if (bytes.byteLength <= 0 || bytes.byteLength > maxBytes) {
      return {
        ok: false,
        error: `附件「${safeName}」在写入前大小发生变化或超出限制，已回滚该会话变更，请重新预览后重试。`,
      };
    }
    const sha256 = sha256BufferHex(bytes);
    if (sha256 !== att.contentSha256) {
      return {
        ok: false,
        error: `附件「${safeName}」在写入前内容发生变化，已回滚该会话变更，请重新预览后重试。`,
      };
    }
    return { ok: true, bytes, sha256 };
  } catch {
    return {
      ok: false,
      error: `附件「${safeName}」在写入前无法读取，已回滚该会话变更，请检查源文件权限或完整性后重试。`,
    };
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {}
    }
  }
}

function writeAttachmentBytesSafely(input: {
  readonly attachmentsDir: string;
  readonly threadId: ThreadId;
  readonly baseStableKey: string;
  readonly filename: string;
  readonly mimeType: string;
  readonly isImage: boolean;
  readonly bytes: Buffer;
  readonly sha256: string;
  readonly createdPaths: string[];
}): { readonly ok: true; readonly attachment: ChatAttachment } | { readonly ok: false } {
  const safeName = sanitizeAttachmentDisplayName(input.filename, "attachment");
  for (let salt = 0; salt < 4; salt += 1) {
    const stableKey = salt === 0 ? input.baseStableKey : `${input.baseStableKey}:s${salt}:${input.sha256}`;
    const baseId = createDeterministicAttachmentId(input.threadId, stableKey);
    if (!baseId) return { ok: false };

    const attachmentIdStr = input.isImage
      ? baseId
      : `${baseId}-${attachmentFileExtension(safeName).replace(/^\./, "")}`;
    const ext = input.isImage
      ? inferImageExtension({ mimeType: input.mimeType, fileName: safeName })
      : attachmentFileExtension(safeName);
    const relativePath = `${attachmentIdStr}${ext}`;
    const destPath = resolveAttachmentRelativePath({
      attachmentsDir: input.attachmentsDir,
      relativePath,
    });
    if (!destPath) return { ok: false };

    let destExists = false;
    try {
      destExists = existsSync(destPath);
    } catch {
      return { ok: false };
    }

    if (destExists) {
      try {
        const existingBytes = readFileSync(destPath);
        if (sha256BufferHex(existingBytes) === input.sha256) {
          return {
            ok: true,
            attachment: input.isImage
              ? {
                  type: "image",
                  id: ChatAttachmentId.make(attachmentIdStr),
                  name: safeName,
                  mimeType: input.mimeType,
                  sizeBytes: input.bytes.byteLength,
                }
              : {
                  type: "file",
                  id: ChatAttachmentId.make(attachmentIdStr),
                  name: safeName,
                  mimeType: input.mimeType,
                  sizeBytes: input.bytes.byteLength,
                },
          };
        }
        continue;
      } catch {
        continue;
      }
    }

    try {
      mkdirSync(dirname(destPath), { recursive: true });
    } catch {
      return { ok: false };
    }

    try {
      writeFileSync(destPath, input.bytes, { flag: "wx" });
      input.createdPaths.push(destPath);
      return {
        ok: true,
        attachment: input.isImage
          ? {
              type: "image",
              id: ChatAttachmentId.make(attachmentIdStr),
              name: safeName,
              mimeType: input.mimeType,
              sizeBytes: input.bytes.byteLength,
            }
          : {
              type: "file",
              id: ChatAttachmentId.make(attachmentIdStr),
              name: safeName,
              mimeType: input.mimeType,
              sizeBytes: input.bytes.byteLength,
            },
      };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code === "EEXIST") {
        try {
          const raceBytes = readFileSync(destPath);
          if (sha256BufferHex(raceBytes) === input.sha256) {
            return {
              ok: true,
              attachment: input.isImage
                ? {
                    type: "image",
                    id: ChatAttachmentId.make(attachmentIdStr),
                    name: safeName,
                    mimeType: input.mimeType,
                    sizeBytes: input.bytes.byteLength,
                  }
                : {
                    type: "file",
                    id: ChatAttachmentId.make(attachmentIdStr),
                    name: safeName,
                    mimeType: input.mimeType,
                    sizeBytes: input.bytes.byteLength,
                  },
            };
          }
          continue;
        } catch {
          continue;
        }
      }
      if (code === "ENOSPC" || code === "EIO" || code === "EFBIG") {
        try {
          unlinkSync(destPath);
        } catch {}
      }
      return { ok: false };
    }
  }
  return { ok: false };
}

function persistLegacyAttachments(input: {
  readonly attachmentsDir: string;
  readonly threadId: ThreadId;
  readonly entryKey: string;
  readonly attachments: ReadonlyArray<LegacyResolvedAttachment>;
  readonly createdPaths: string[];
}):
  | { readonly ok: true; readonly stored: ReadonlyArray<ChatAttachment> }
  | { readonly ok: false; readonly error: string } {
  if (input.attachments.length === 0) {
    return { ok: true, stored: [] };
  }
  try {
    mkdirSync(input.attachmentsDir, { recursive: true });
  } catch {
    return {
      ok: false,
      error: "无法准备附件存储目录，已回滚该会话变更，请检查存储目录权限或磁盘空间后重试。",
    };
  }
  const stored: ChatAttachment[] = [];

  for (let index = 0; index < input.attachments.length; index += 1) {
    const att = input.attachments[index]!;
    const safeName = sanitizeAttachmentDisplayName(att.filename, `attachment-${index + 1}`);
    const readResult = readSingleVerifiedAttachmentBytes(att, safeName);
    if (!readResult.ok) {
      return { ok: false, error: readResult.error };
    }
    const baseStableKey = `${input.entryKey}:${index}:${att.stableHint}:${readResult.sha256.slice(0, 24)}`;
    const written = writeAttachmentBytesSafely({
      attachmentsDir: input.attachmentsDir,
      threadId: input.threadId,
      baseStableKey,
      filename: safeName,
      mimeType: att.mimeType,
      isImage: att.isImage,
      bytes: readResult.bytes,
      sha256: readResult.sha256,
      createdPaths: input.createdPaths,
    });
    if (!written.ok) {
      return {
        ok: false,
        error: `附件「${safeName}」写入失败，已回滚该会话变更，请检查存储目录权限或磁盘空间后重试。`,
      };
    }
    stored.push(written.attachment);
  }

  return { ok: true, stored };
}

function deriveDeterministicTurnItemId(threadId: ThreadId, entryKey: string): TurnItemId {
  const entryHash = sha256Hex(`${threadId}:${entryKey}`).slice(0, 20);
  return TurnItemId.make(`${IMPORT_EVENT_PREFIX}:item:${threadId}:${entryHash}`);
}

function buildEventsForEntry(input: {
  readonly threadId: ThreadId;
  readonly ordinalHint: number;
  readonly entry: LegacyParsedTurnEntry;
  readonly attachments: ReadonlyArray<ChatAttachment>;
}): {
  readonly turnItemId: TurnItemId;
  readonly events: ReadonlyArray<OrchestrationV2DomainEvent>;
} {
  const entryHash = sha256Hex(`${input.threadId}:${input.entry.entryKey}`).slice(0, 20);
  const messageId = MessageId.make(`${IMPORT_EVENT_PREFIX}:msg:${input.threadId}:${entryHash}`);
  const turnItemId = deriveDeterministicTurnItemId(input.threadId, input.entry.entryKey);
  const at = DateTime.makeUnsafe(input.entry.createdAtMs);
  const common = {
    id: turnItemId,
    threadId: input.threadId,
    runId: null,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: input.ordinalHint,
    title: null,
    startedAt: at,
    completedAt: at,
    updatedAt: at,
  };

  const makeTurnItemEvent = (payload: OrchestrationV2TurnItem): OrchestrationV2DomainEvent => ({
    id: EventId.make(`${IMPORT_EVENT_PREFIX}:ev-item:${input.threadId}:${entryHash}`),
    type: "turn-item.updated",
    threadId: input.threadId,
    occurredAt: at,
    payload,
  });

  switch (input.entry.type) {
    case "user_message": {
      const msgPayload: OrchestrationV2ConversationMessage = {
        createdBy: "user",
        creationSource: "server",
        id: messageId,
        threadId: input.threadId,
        runId: null,
        nodeId: null,
        role: "user",
        text: input.entry.text,
        attachments: [...input.attachments],
        streaming: false,
        createdAt: at,
        updatedAt: at,
      };
      const turnItemPayload: OrchestrationV2TurnItem = {
        ...common,
        createdBy: "user",
        creationSource: "server",
        status: "completed",
        type: "user_message",
        messageId,
        inputIntent: "turn_start",
        text: input.entry.text,
        attachments: [...input.attachments],
      };
      return {
        turnItemId,
        events: [
          {
            id: EventId.make(`${IMPORT_EVENT_PREFIX}:ev-msg:${input.threadId}:${entryHash}`),
            type: "message.updated",
            threadId: input.threadId,
            occurredAt: at,
            payload: msgPayload,
          },
          makeTurnItemEvent(turnItemPayload),
        ],
      };
    }
    case "assistant_message": {
      const msgPayload: OrchestrationV2ConversationMessage = {
        createdBy: "agent",
        creationSource: "server",
        id: messageId,
        threadId: input.threadId,
        runId: null,
        nodeId: null,
        role: "assistant",
        text: input.entry.text,
        attachments: [...input.attachments],
        streaming: false,
        createdAt: at,
        updatedAt: at,
      };
      const turnItemPayload: OrchestrationV2TurnItem = {
        ...common,
        status: input.entry.stopped === true ? "interrupted" : "completed",
        type: "assistant_message",
        messageId,
        text: input.entry.text,
        ...(input.attachments.length > 0 ? { attachments: [...input.attachments] } : {}),
        streaming: false,
      };
      return {
        turnItemId,
        events: [
          {
            id: EventId.make(`${IMPORT_EVENT_PREFIX}:ev-msg:${input.threadId}:${entryHash}`),
            type: "message.updated",
            threadId: input.threadId,
            occurredAt: at,
            payload: msgPayload,
          },
          makeTurnItemEvent(turnItemPayload),
        ],
      };
    }
    case "reasoning":
      return {
        turnItemId,
        events: [
          makeTurnItemEvent({
            ...common,
            status: "completed",
            type: "reasoning",
            text: input.entry.text,
            streaming: false,
          }),
        ],
      };
    case "tool_call":
      return {
        turnItemId,
        events: [
          makeTurnItemEvent({
            ...common,
            status: input.entry.isError ? "failed" : "completed",
            title: input.entry.toolName,
            type: "dynamic_tool",
            toolName: input.entry.toolName.trim().slice(0, 128) || "tool",
            input: input.entry.input,
            ...(input.entry.output !== undefined ? { output: input.entry.output } : {}),
          }),
        ],
      };
    case "system_notice":
      return {
        turnItemId,
        events: [
          makeTurnItemEvent({
            ...common,
            status: "completed",
            type: "system_notice",
            message: input.entry.message,
            level: input.entry.level,
          }),
        ],
      };
    case "error": {
      const safeMsg = input.entry.message.trim().slice(0, 4096) || "历史执行出错";
      const safeCode = input.entry.code?.trim().slice(0, 128) || null;
      return {
        turnItemId,
        events: [
          makeTurnItemEvent({
            ...common,
            status: "failed",
            type: "error",
            failure: {
              class: "provider_error",
              message: safeMsg,
              code: safeCode,
              retryable: false,
            },
          }),
        ],
      };
    }
    case "compaction":
      return {
        turnItemId,
        events: [
          makeTurnItemEvent({
            ...common,
            status: input.entry.status,
            type: "compaction",
            driver: null,
            ...(input.entry.summary ? { summary: input.entry.summary } : {}),
            ...(input.entry.afterTokenCount !== undefined
              ? { afterTokenCount: input.entry.afterTokenCount }
              : {}),
          }),
        ],
      };
  }
}

function buildChunks<A>(items: ReadonlyArray<A>, size: number): Array<ReadonlyArray<A>> {
  const result: Array<ReadonlyArray<A>> = [];
  for (let i = 0; i < items.length; i += size) {
    result.push(items.slice(i, i + size));
  }
  return result;
}

export type LegacyThreadContinuationScope =
  | "full"
  | "partial"
  | "none_boundary_unclear"
  | "unavailable";

export interface LegacyThreadContinuationPolicyView {
  readonly threadId: string;
  readonly isLegacyThread: boolean;
  readonly scope: LegacyThreadContinuationScope;
}

export interface LegacyConversationImporterShape {
  readonly detectSources: (options?: {
    readonly includeDefaultPaths?: boolean | undefined;
    readonly customDir?: string | undefined;
    readonly homeDir?: string | undefined;
    readonly includeCalendarAndVault?: boolean | undefined;
  }) => Effect.Effect<ReadonlyArray<UnifiedLegacySourceSummary>, LegacyImportValidationError>;
  readonly previewSource: (input: {
    readonly sourceDir: string;
    readonly label?: string | undefined;
    readonly includeChat?: boolean | undefined;
    readonly includeAgent?: boolean | undefined;
    readonly includeArchived?: boolean | undefined;
  }) => Effect.Effect<LegacyConversationPreviewResult, LegacyImportError>;
  readonly executeImport: (input: {
    readonly sourceDir: string;
    readonly label?: string | undefined;
    readonly includeChat?: boolean | undefined;
    readonly includeAgent?: boolean | undefined;
    readonly includeArchived?: boolean | undefined;
    readonly expectedPreviewFingerprint: string;
    readonly retrySessionKeys?: ReadonlyArray<string> | undefined;
  }) => Effect.Effect<LegacyConversationImportResult, LegacyImportError>;
  readonly readThreadContinuationPolicy: (
    threadId: ThreadId,
  ) => Effect.Effect<LegacyThreadContinuationPolicyView, LegacyImportExecutionError>;
}

export class XtworkLegacyConversationImporter extends Context.Service<
  XtworkLegacyConversationImporter,
  LegacyConversationImporterShape
>()("t3/xtwork/legacyConversationImporter/XtworkLegacyConversationImporter") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const eventSink = yield* EventSink.EventSinkV2;
  const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
  const managedFolders = yield* ManagedProjectFolders.ManagedProjectFolders;
  const projectService = yield* ProjectService.ProjectService;
  const serverConfig = yield* ServerConfig.ServerConfig;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  let schemaEnsured = false;
  let importInFlight = false;
  const previewPlanSnapshots = new Map<string, ReadonlyMap<string, SessionPreviewTargetPlan>>();

  const rememberPreviewPlan = (
    fingerprint: string,
    planMap: ReadonlyMap<string, SessionPreviewTargetPlan>,
  ) => {
    if (previewPlanSnapshots.has(fingerprint)) {
      previewPlanSnapshots.delete(fingerprint);
    }
    previewPlanSnapshots.set(fingerprint, planMap);
    while (previewPlanSnapshots.size > MAX_PREVIEW_PLAN_SNAPSHOTS) {
      const oldestKey = previewPlanSnapshots.keys().next().value;
      if (oldestKey === undefined) break;
      previewPlanSnapshots.delete(oldestKey);
    }
  };

  const ensureLedgerSchema = Effect.gen(function* () {
    if (schemaEnsured) return;
    for (const statement of LEGACY_IMPORT_LEDGER_SCHEMA_SQL.split(";")) {
      const trimmed = statement.trim();
      if (trimmed.length === 0) continue;
      yield* sql.unsafe(trimmed);
    }
    const cols = yield* sql<{ readonly name: string }>`
      PRAGMA table_info(xtwork_legacy_import_threads)
    `;
    const colNames = new Set(cols.map((col) => col.name));
    if (!colNames.has("entry_keys_json")) {
      yield* sql.unsafe(
        "ALTER TABLE xtwork_legacy_import_threads ADD COLUMN entry_keys_json TEXT NOT NULL DEFAULT '[]'",
      );
    }
    if (!colNames.has("seen_hashes_json")) {
      yield* sql.unsafe(
        "ALTER TABLE xtwork_legacy_import_threads ADD COLUMN seen_hashes_json TEXT NOT NULL DEFAULT '[]'",
      );
    }
    schemaEnsured = true;
  });

  const ledgerTableExists = sql<{ readonly name: string }>`
    SELECT name
    FROM sqlite_master
    WHERE type = 'table'
      AND name = ${LEGACY_IMPORT_LEDGER_TABLE}
    LIMIT 1
  `.pipe(
    Effect.map((rows) => rows.length > 0),
    Effect.mapError(
      () => new LegacyImportExecutionError({ message: "读取导入记录状态失败，请稍后重试。" }),
    ),
  );

  const findLedgerRowsForSession = (
    kind: LegacyConversationKind,
    sourceSessionId: string,
    allowMissingTable: boolean,
  ): Effect.Effect<ReadonlyArray<LedgerRow>, LegacyImportExecutionError> =>
    Effect.gen(function* () {
      if (allowMissingTable) {
        const exists = yield* ledgerTableExists;
        if (!exists) return [];
      }
      return yield* sql<LedgerRow>`
        SELECT
          ledger_key,
          kind,
          source_session_id,
          origin_fingerprint,
          content_hash,
          thread_id,
          imported_item_count,
          imported_message_count,
          corrupted_line_count,
          min_continuation_ordinal,
          last_source_dir,
          status,
          warnings_json,
          entry_keys_json,
          seen_hashes_json,
          imported_at,
          updated_at
        FROM xtwork_legacy_import_threads
        WHERE kind = ${kind}
          AND source_session_id = ${sourceSessionId}
        ORDER BY updated_at DESC
      `.pipe(
        Effect.mapError(
          () => new LegacyImportExecutionError({ message: "查询已有导入记录失败，请稍后重试。" }),
        ),
      );
    });

  const inspectExistingThreadState = (threadId: ThreadId) =>
    projectionStore.getThreadRecords(threadId, ["runs"]).pipe(
      Effect.map((records) => ({
        exists: true as const,
        deleted: records.thread.deletedAt !== null,
        hasRuns: records.runs.length > 0,
        thread: records.thread,
      })),
      Effect.catchTags({
        ProjectionStoreThreadNotFoundError: () =>
          Effect.succeed({
            exists: false as const,
            deleted: false,
            hasRuns: false,
            thread: null,
          }),
      }),
      Effect.mapError(
        () => new LegacyImportExecutionError({ message: "读取已有对话状态失败，请稍后重试。" }),
      ),
    );

  const resolveTurnItemOrdinal = (
    threadId: ThreadId,
    entryKey: string,
  ): Effect.Effect<number | null, LegacyImportExecutionError> => {
    const targetItemId = deriveDeterministicTurnItemId(threadId, entryKey);
    return sql<{ readonly ordinal: number }>`
      SELECT ordinal
      FROM orchestration_v2_turn_item_positions
      WHERE thread_id = ${threadId}
        AND turn_item_id = ${targetItemId}
      LIMIT 1
    `.pipe(
      Effect.map((rows) => {
        const ord = rows[0]?.ordinal;
        return typeof ord === "number" && Number.isFinite(ord) ? ord : null;
      }),
      Effect.mapError(
        () => new LegacyImportExecutionError({ message: "读取已有对话边界序号失败，请稍后重试。" }),
      ),
    );
  };

  const isContinuationBoundaryCompatible = Effect.fn(
    "XtworkLegacyImport.isContinuationBoundaryCompatible",
  )(function* (
    existingId: ThreadId,
    row: LedgerRow,
    conv: ParsedLegacyConversation,
    isShortPrefix: boolean,
  ): Effect.fn.Return<boolean, LegacyImportExecutionError> {
    const existingBound =
      row.min_continuation_ordinal === null
        ? 0
        : row.min_continuation_ordinal < 0
          ? Number.POSITIVE_INFINITY
          : row.min_continuation_ordinal;

    let incomingBound: number | null;
    if (conv.continuationRule.mode === "all") {
      incomingBound = 0;
    } else if (conv.continuationRule.mode === "none") {
      incomingBound = Number.POSITIVE_INFINITY;
    } else {
      incomingBound = yield* resolveTurnItemOrdinal(
        existingId,
        conv.continuationRule.firstIncludedEntryKey,
      );
    }

    if (incomingBound === null) {
      return false;
    }
    if (isShortPrefix) {
      return existingBound >= incomingBound;
    }
    return existingBound === incomingBound;
  });

  const classifyConversation = Effect.fn("XtworkLegacyImport.classifyConversation")(function* (
    conv: ParsedLegacyConversation,
    allowMissingTable: boolean,
  ): Effect.fn.Return<SessionClassification, LegacyImportExecutionError> {
    if (conv.unreadable) {
      return {
        action: "error" as const,
        appendStartIndex: 0,
        reimportIndex: 0,
      };
    }
    if (conv.empty) {
      return {
        action: "skip_empty" as const,
        appendStartIndex: 0,
        reimportIndex: 0,
      };
    }

    const rows = yield* findLedgerRowsForSession(
      conv.kind,
      conv.sourceSessionId,
      allowMissingTable,
    );

    for (const row of rows) {
      const seenHashes = parseSeenHashesJson(row.seen_hashes_json);
      const isExactCurrent = row.content_hash === conv.contentHash;
      if (!isExactCurrent && !seenHashes.includes(conv.contentHash)) {
        continue;
      }
      const existingId = ThreadId.make(row.thread_id);
      const state = yield* inspectExistingThreadState(existingId);
      if (state.exists && !state.deleted) {
        if (row.status === "completed" || row.status === "partial") {
          if (isExactCurrent) {
            return {
              action: "skip_existing" as const,
              existingThreadId: existingId,
              ledgerRow: row,
              appendStartIndex: 0,
              reimportIndex: 0,
            };
          }
          const prevFingerprints = parseEntryFingerprintsJson(row.entry_keys_json);
          const isShortPrefix = conv.entryFingerprints.length < prevFingerprints.length;
          const compatible = yield* isContinuationBoundaryCompatible(
            existingId,
            row,
            conv,
            isShortPrefix,
          );
          if (compatible) {
            return {
              action: "skip_existing" as const,
              existingThreadId: existingId,
              ledgerRow: row,
              appendStartIndex: 0,
              reimportIndex: 0,
            };
          }
        }
      }
    }

    const sameOriginRows = rows.filter((row) => row.origin_fingerprint === conv.originFingerprint);
    let activeSameOriginRow: LedgerRow | undefined;
    let activeSameOriginState:
      | {
          readonly exists: true;
          readonly deleted: boolean;
          readonly hasRuns: boolean;
          readonly thread: OrchestrationV2AppThread;
        }
      | undefined;

    for (const row of sameOriginRows) {
      const existingId = ThreadId.make(row.thread_id);
      const state = yield* inspectExistingThreadState(existingId);
      if (state.exists && !state.deleted) {
        if (row.status === "completed" || row.status === "partial") {
          const prevFingerprints = parseEntryFingerprintsJson(row.entry_keys_json);
          if (isStrictPrefixOrEqual(conv.entryFingerprints, prevFingerprints)) {
            const isShortPrefix = conv.entryFingerprints.length < prevFingerprints.length;
            const continuationCompatible = yield* isContinuationBoundaryCompatible(
              existingId,
              row,
              conv,
              isShortPrefix,
            );
            if (continuationCompatible) {
              return {
                action: "skip_existing" as const,
                existingThreadId: existingId,
                ledgerRow: row,
                appendStartIndex: 0,
                reimportIndex: 0,
              };
            }
          }
          if (!state.hasRuns && isStrictPrefixExtension(prevFingerprints, conv.entryFingerprints)) {
            return {
              action: "update" as const,
              existingThreadId: existingId,
              ledgerRow: row,
              appendStartIndex: prevFingerprints.length,
              reimportIndex: 0,
            };
          }
        }
        if (!activeSameOriginRow) {
          activeSameOriginRow = row;
          activeSameOriginState = state;
        }
      }
    }

    if (activeSameOriginRow && activeSameOriginState) {
      const copyReason = activeSameOriginState.hasRuns
        ? "该对话在新版已有续聊记录，将新建独立副本导入，不会覆盖现有对话。"
        : "源记录内容或附件发生修复/分歧，无法安全原地追加；将新建完整副本导入并保留原对话。";
      return {
        action: "import_as_copy" as const,
        existingThreadId: ThreadId.make(activeSameOriginRow.thread_id),
        ledgerRow: activeSameOriginRow,
        appendStartIndex: 0,
        copyHash: conv.contentHash,
        copyReason,
        reimportIndex: 0,
      };
    }

    return {
      action: "import" as const,
      appendStartIndex: 0,
      reimportIndex: sameOriginRows.length,
    };
  });

  const resolveSafeModelSelection = Effect.gen(function* () {
    const settings = yield* serverSettings.getSettings.pipe(Effect.orElseSucceed(() => null));
    const configured = settings?.defaultModelSelection ?? null;
    if (configured !== null) {
      return {
        selection: configured,
        hasConfiguredModel: true,
        defaultModelLabel: `${configured.instanceId} / ${configured.model}`,
      };
    }
    const fallback: ModelSelection = {
      instanceId: PI_INSTANCE_ID,
      model: PI_INHERIT_MODEL,
    };
    return {
      selection: fallback,
      hasConfiguredModel: false,
      defaultModelLabel: undefined as string | undefined,
    };
  });

  const inspectTargetWorkspacePreview = Effect.gen(function* () {
    const scratchRootOpt = yield* managedFolders.scratchRoot;
    if (Option.isNone(scratchRootOpt)) {
      return {
        projectId: undefined as string | undefined,
        title: "无项目工作区",
        isScratch: true,
        available: false,
        unavailableReason:
          "当前「无项目工作区」目录不可用（可能位于 Git 仓库内或为无效路径），请先在「通用设置 → 无项目工作区」选择有效目录。",
      };
    }
    const existing = yield* projectService
      .getByWorkspaceRoot(scratchRootOpt.value)
      .pipe(Effect.orElseSucceed(() => Option.none()));
    return {
      projectId: Option.isSome(existing) ? existing.value.id : undefined,
      title: "无项目工作区",
      isScratch: true,
      available: true,
      unavailableReason: undefined as string | undefined,
    };
  });

  const detectSources: LegacyConversationImporterShape["detectSources"] = Effect.fn(
    "XtworkLegacyImport.detectSources",
  )(function* (options) {
    const includeDefaults = options?.includeDefaultPaths !== false;
    const includeCalendarAndVault = options?.includeCalendarAndVault !== false;
    const customDirRaw = options?.customDir?.trim();
    if (customDirRaw) {
      const check = validateLegacySourceDir(customDirRaw);
      if (!check.ok) {
        return yield* new LegacyImportValidationError({ message: check.error });
      }
    }

    const candidates: Array<{
      readonly dir: string;
      readonly label: string;
      readonly sourceKind: LegacySourceCandidate["sourceKind"];
    }> = [];
    if (customDirRaw) {
      candidates.push({
        dir: customDirRaw,
        label: "手动选择的备份目录",
        sourceKind: "custom",
      });
    }
    if (includeDefaults) {
      candidates.push(...listDefaultLegacySourceDefinitions(options?.homeDir ?? homedir()));
    }

    const seen = new Set<string>();
    const results: UnifiedLegacySourceSummary[] = [];

    for (const candidate of candidates) {
      const validated = validateLegacySourceDir(candidate.dir);
      if (!validated.ok) continue;
      if (seen.has(validated.realDir)) continue;
      seen.add(validated.realDir);

      const convInfo = quickInspectLegacyConversationSource(
        validated.realDir,
        candidate.label,
        candidate.sourceKind,
      );
      const electronInfo = includeCalendarAndVault
        ? inspectElectronSourceDir(validated.realDir, candidate.label, {
            homeDir: options?.homeDir,
          })
        : null;
      if (!convInfo && !electronInfo) continue;

      results.push({
        sourceDir: validated.realDir,
        label: candidate.label,
        sourceKind: candidate.sourceKind,
        hasConversations: convInfo?.hasConversations ?? false,
        hasAgentSessions: convInfo?.hasAgentSessions ?? false,
        chatConversationCount: convInfo?.chatConversationCount ?? 0,
        agentSessionCount: convInfo?.agentSessionCount ?? 0,
        indexDiagnostics: convInfo?.indexDiagnostics ?? [],
        planningDbPath: electronInfo?.planningDbPath,
        planningDbError: electronInfo?.planningDbError,
        planningDbErrorCode: electronInfo?.planningDbErrorCode,
        calendarEventCount: electronInfo?.calendarEventCount ?? 0,
        calendarGroupCount: electronInfo?.calendarGroupCount ?? 0,
        tagCount: electronInfo?.tagCount ?? 0,
        calendarReminderCount: electronInfo?.calendarReminderCount ?? 0,
        vaultConfigPath: electronInfo?.vaultConfigPath,
        vaultRootPath: electronInfo?.vaultRootPath,
        vaultDisplayName: electronInfo?.vaultDisplayName,
        vaultInboxPath: electronInfo?.vaultInboxPath,
        vaultAllowAgentWrites: electronInfo?.vaultAllowAgentWrites,
        vaultRootOutsideSourceDir: electronInfo?.vaultRootOutsideSourceDir,
        vaultRequiresManualSelection: electronInfo?.vaultRequiresManualSelection,
      });
    }

    return results;
  });

  const previewSource: LegacyConversationImporterShape["previewSource"] = Effect.fn(
    "XtworkLegacyImport.previewSource",
  )(function* (input) {
    const validated = validateLegacySourceDir(input.sourceDir);
    if (!validated.ok) {
      return yield* new LegacyImportValidationError({ message: validated.error });
    }

    const includeChat = input.includeChat !== false;
    const includeAgent = input.includeAgent !== false;
    const includeArchived = input.includeArchived !== false;

    const inspected = yield* Effect.tryPromise({
      try: () =>
        inspectLegacyConversationSource({
          sourceDir: validated.realDir,
          label: input.label,
          includeChat,
          includeAgent,
        }),
      catch: () =>
        new LegacyImportValidationError({
          message: "扫描旧版目录失败，请检查目录权限或文件完整性后重试。",
        }),
    });

    const filteredConversations = includeArchived
      ? inspected.conversations
      : inspected.conversations.filter((conv) => !conv.metadata.archived);

    const sourceFp = computeSourcePreviewFingerprint({
      sourceDir: inspected.sourceDir,
      includeChat,
      includeAgent,
      includeArchived,
      indexDiagnostics: inspected.indexDiagnostics,
      scopedConversations: filteredConversations,
    });

    const targetWorkspace = yield* inspectTargetWorkspacePreview;
    const modelState = yield* resolveSafeModelSelection;

    let chatCounts = emptyKindCounts();
    let agentCounts = emptyKindCounts();
    let totalReferenced = 0;
    let importableImages = 0;
    let importableFiles = 0;
    let missing = 0;
    let blockedExternal = 0;
    let oversized = 0;

    const sessions: LegacySessionPreviewItem[] = [];
    const planEntries: Array<readonly [string, SessionPreviewTargetPlan]> = [];

    for (const conv of filteredConversations) {
      const classified = yield* classifyConversation(conv, true);
      planEntries.push([conv.sessionKey, toSessionPreviewTargetPlan(classified)]);
      if (conv.kind === "chat") {
        chatCounts = bumpKindCounts(chatCounts, conv, classified.action);
      } else {
        agentCounts = bumpKindCounts(agentCounts, conv, classified.action);
      }
      totalReferenced += conv.attachmentStats.totalReferenced;
      importableImages += conv.attachmentStats.importableImages;
      importableFiles += conv.attachmentStats.importableFiles;
      missing += conv.attachmentStats.missing;
      blockedExternal += conv.attachmentStats.blockedExternal;
      oversized += conv.attachmentStats.oversized;

      const previewWarnings = [...conv.warnings];
      if (classified.copyReason) {
        previewWarnings.push(classified.copyReason);
      }

      const contentEntries = conv.entries.filter((entry) => entry.entryKey !== "legacy:meta-notice");
      const newMessageCount =
        classified.action === "update"
          ? contentEntries
              .slice(classified.appendStartIndex)
              .filter((entry) => entry.type === "user_message" || entry.type === "assistant_message")
              .length
          : classified.action === "import" || classified.action === "import_as_copy"
            ? conv.messageCount
            : 0;

      sessions.push({
        sessionKey: conv.sessionKey,
        kind: conv.kind,
        sourceSessionId: conv.sourceSessionId,
        title: conv.title,
        action: classified.action,
        existingThreadId: classified.existingThreadId,
        orphaned: conv.orphaned,
        missingRecordFile: conv.missingRecordFile,
        rawLineCount: conv.rawLineCount,
        corruptedLineCount: conv.corruptedLineCount,
        messageCount: conv.messageCount,
        newMessageCount,
        archived: conv.metadata.archived,
        pinned: conv.metadata.pinned,
        starred: conv.metadata.starred,
        hasContextDivider: conv.metadata.hasContextDivider,
        contextLength: conv.metadata.contextLength,
        relationshipSummary: buildRelationshipSummary(conv),
        attachmentStats: conv.attachmentStats,
        warnings: previewWarnings,
        error: conv.unreadableReason,
      });
    }

    const targetFp = computeTargetPreviewFingerprint(planEntries);
    const previewFingerprint = `${sourceFp}:${targetFp}`;
    rememberPreviewPlan(previewFingerprint, new Map(planEntries));

    return {
      sourceDir: inspected.sourceDir,
      label: inspected.label,
      previewFingerprint,
      targetWorkspace,
      modelStatus: {
        hasConfiguredModel: modelState.hasConfiguredModel,
        defaultModelLabel: modelState.defaultModelLabel,
      },
      indexDiagnostics: inspected.indexDiagnostics,
      counts: {
        chat: chatCounts,
        agent: agentCounts,
        attachments: {
          totalReferenced,
          importableImages,
          importableFiles,
          missing,
          blockedExternal,
          oversized,
        },
      },
      sessions,
      notMigratedNotes: LEGACY_NOT_MIGRATED_NOTES,
    };
  });

  const executeImport: LegacyConversationImporterShape["executeImport"] = Effect.fn(
    "XtworkLegacyImport.executeImport",
  )(function* (input) {
    if (importInFlight) {
      return yield* new LegacyImportBusyError({
        message: "已有旧版对话导入正在进行，请等待当前任务完成后再试。",
      });
    }
    importInFlight = true;
    return yield* Effect.gen(function* () {
      const expectedFingerprint = input.expectedPreviewFingerprint?.trim();
      if (!expectedFingerprint) {
        return yield* new LegacyImportValidationError({
          message: "请先预览并确认本次导入范围后再执行导入。",
        });
      }

      const validated = validateLegacySourceDir(input.sourceDir);
      if (!validated.ok) {
        return yield* new LegacyImportValidationError({ message: validated.error });
      }

      if (input.retrySessionKeys !== undefined) {
        if (
          !Array.isArray(input.retrySessionKeys) ||
          input.retrySessionKeys.length === 0 ||
          input.retrySessionKeys.some((key) => typeof key !== "string" || key.trim().length === 0)
        ) {
          return yield* new LegacyImportValidationError({
            message: "重试会话列表为空或包含无效项，请重新预览后再试。",
          });
        }
      }

      const includeChat = input.includeChat !== false;
      const includeAgent = input.includeAgent !== false;
      const includeArchived = input.includeArchived !== false;

      const parsedExpectedFp = parseCombinedPreviewFingerprint(expectedFingerprint);
      if (!parsedExpectedFp) {
        return yield* new LegacyImportPreviewDriftedError({
          message: "预览校验指纹无效或已过期，请重新预览确认后再导入。",
        });
      }

      const inspected = yield* Effect.tryPromise({
        try: () =>
          inspectLegacyConversationSource({
            sourceDir: validated.realDir,
            label: input.label,
            includeChat,
            includeAgent,
          }),
        catch: () =>
          new LegacyImportValidationError({
            message: "读取旧版目录失败，请检查目录权限或文件完整性后重试。",
          }),
      });

      const scopedByOptions = includeArchived
        ? inspected.conversations
        : inspected.conversations.filter((conv) => !conv.metadata.archived);

      const liveSourceFp = computeSourcePreviewFingerprint({
        sourceDir: inspected.sourceDir,
        includeChat,
        includeAgent,
        includeArchived,
        indexDiagnostics: inspected.indexDiagnostics,
        scopedConversations: scopedByOptions,
      });

      if (liveSourceFp !== parsedExpectedFp.sourceFp) {
        return yield* new LegacyImportPreviewDriftedError({
          message: "旧版目录内容或所选范围在预览后发生变化，已取消写入。请重新预览确认后再导入。",
        });
      }

      let targetConversations = scopedByOptions;
      if (input.retrySessionKeys !== undefined) {
        const availableKeys = new Set(scopedByOptions.map((conv) => conv.sessionKey));
        const normalizedKeys = input.retrySessionKeys.map((key) => key.trim());
        const unknownKey = normalizedKeys.find((key) => !availableKeys.has(key));
        if (unknownKey) {
          return yield* new LegacyImportValidationError({
            message: "重试会话列表包含当前范围之外的条目，请重新预览后再试。",
          });
        }
        const retrySet = new Set(normalizedKeys);
        targetConversations = scopedByOptions.filter((conv) => retrySet.has(conv.sessionKey));
      }

      const savedPreviewPlan = previewPlanSnapshots.get(expectedFingerprint);
      const expectedTargetPlanByKey = new Map<string, SessionPreviewTargetPlan>();

      if (input.retrySessionKeys !== undefined && savedPreviewPlan !== undefined) {
        for (const conv of targetConversations) {
          const liveClassified = yield* classifyConversation(conv, true);
          const livePlan = toSessionPreviewTargetPlan(liveClassified);
          const expectedPlan = savedPreviewPlan.get(conv.sessionKey);
          if (!sameSessionPreviewTargetPlan(expectedPlan, livePlan)) {
            return yield* new LegacyImportPreviewDriftedError({
              message: "待重试对话的目标状态在预览后发生变化，已取消写入。请重新预览确认后再导入。",
            });
          }
          expectedTargetPlanByKey.set(conv.sessionKey, livePlan);
        }
      } else {
        const livePlanEntries: Array<readonly [string, SessionPreviewTargetPlan]> = [];
        for (const conv of scopedByOptions) {
          const liveClassified = yield* classifyConversation(conv, true);
          const livePlan = toSessionPreviewTargetPlan(liveClassified);
          livePlanEntries.push([conv.sessionKey, livePlan]);
          expectedTargetPlanByKey.set(conv.sessionKey, livePlan);
        }
        const liveTargetFp = computeTargetPreviewFingerprint(livePlanEntries);
        if (liveTargetFp !== parsedExpectedFp.targetFp) {
          return yield* new LegacyImportPreviewDriftedError({
            message: "目标对话状态在预览后发生变化，已取消写入。请重新预览确认后再导入。",
          });
        }
      }

      const ensuredProject = yield* managedFolders.ensureScratchProject.pipe(
        Effect.mapError(
          () =>
            new LegacyImportTargetUnavailableError({
              message:
                "无法准备「无项目工作区」，请先在通用设置中选择有效的无项目目录并检查访问权限。",
            }),
        ),
      );
      const targetProjectId: ProjectId = ensuredProject.projectId;
      const targetProjectTitle = "无项目工作区";

      yield* ensureLedgerSchema.pipe(
        Effect.mapError(() => new LegacyImportExecutionError({ message: "初始化导入记录表失败。" })),
      );

      const orderedConversations = sortSessionsParentsFirst(targetConversations);
      const { selection: modelSelection } = yield* resolveSafeModelSelection;
      const resolvedAgentThreadIds = new Map<string, ThreadId>();
      const resolvedAgentRootIds = new Map<string, ThreadId>();

      const outcomes: LegacySessionImportOutcome[] = [];
      let imported = 0;
      let updated = 0;
      let importedAsCopy = 0;
      let skippedExisting = 0;
      let skippedEmpty = 0;
      let failed = 0;
      let messagesImported = 0;
      let rawLinesProcessed = 0;
      let corruptedLines = 0;
      let attachmentsImported = 0;
      let attachmentsMissing = 0;
      let attachmentsBlockedExternal = 0;
      let warningsCount = 0;

      for (const conv of orderedConversations) {
        rawLinesProcessed += conv.rawLineCount;
        corruptedLines += conv.corruptedLineCount;
        attachmentsMissing += conv.attachmentStats.missing;
        attachmentsBlockedExternal += conv.attachmentStats.blockedExternal;

        const createdAttachmentPaths: string[] = [];

        const sessionOutcome = yield* Effect.gen(function* () {
          const classified = yield* classifyConversation(conv, false);
          const expectedPlan = expectedTargetPlanByKey.get(conv.sessionKey);
          if (!sameSessionPreviewTargetPlan(expectedPlan, toSessionPreviewTargetPlan(classified))) {
            return yield* new LegacyImportExecutionError({
              message: "目标对话状态在写入前发生变化，已取消该会话写入，请刷新预览后重试。",
            });
          }
          if (classified.action === "error") {
            return {
              sessionKey: conv.sessionKey,
              kind: conv.kind,
              sourceSessionId: conv.sourceSessionId,
              title: conv.title,
              status: "failed" as const,
              archived: conv.metadata.archived,
              pinned: conv.metadata.pinned,
              messageCount: 0,
              rawLineCount: conv.rawLineCount,
              corruptedLineCount: conv.corruptedLineCount,
              attachmentsImported: 0,
              attachmentsMissing: conv.attachmentStats.missing,
              attachmentsBlockedExternal: conv.attachmentStats.blockedExternal,
              warnings: conv.warnings,
              error: conv.unreadableReason ?? "无法解析该会话记录。",
            };
          }
          if (classified.action === "skip_empty") {
            return {
              sessionKey: conv.sessionKey,
              kind: conv.kind,
              sourceSessionId: conv.sourceSessionId,
              title: conv.title,
              status: "skipped_empty" as const,
              archived: conv.metadata.archived,
              pinned: conv.metadata.pinned,
              messageCount: 0,
              rawLineCount: conv.rawLineCount,
              corruptedLineCount: conv.corruptedLineCount,
              attachmentsImported: 0,
              attachmentsMissing: conv.attachmentStats.missing,
              attachmentsBlockedExternal: conv.attachmentStats.blockedExternal,
              warnings: conv.warnings,
            };
          }
          if (classified.action === "skip_existing" && classified.existingThreadId) {
            if (conv.kind === "agent") {
              resolvedAgentThreadIds.set(conv.sourceSessionId, classified.existingThreadId);
              resolvedAgentRootIds.set(conv.sourceSessionId, classified.existingThreadId);
            }
            return {
              sessionKey: conv.sessionKey,
              kind: conv.kind,
              sourceSessionId: conv.sourceSessionId,
              title: conv.title,
              status: "skipped_existing" as const,
              threadId: classified.existingThreadId,
              archived: conv.metadata.archived,
              pinned: conv.metadata.pinned,
              messageCount: 0,
              rawLineCount: conv.rawLineCount,
              corruptedLineCount: conv.corruptedLineCount,
              attachmentsImported: 0,
              attachmentsMissing: conv.attachmentStats.missing,
              attachmentsBlockedExternal: conv.attachmentStats.blockedExternal,
              warnings: conv.warnings,
            };
          }

          const isUpdate =
            classified.action === "update" &&
            classified.existingThreadId !== undefined &&
            classified.ledgerRow !== undefined;
          const isCopy = classified.action === "import_as_copy";
          let targetThreadId: ThreadId;
          let ledgerKey: string;

          if (isUpdate) {
            targetThreadId = classified.existingThreadId!;
            ledgerKey = classified.ledgerRow!.ledger_key;
          } else if (isCopy) {
            let attempt = 0;
            let candidate = deriveDeterministicThreadId({
              kind: conv.kind,
              sourceSessionId: conv.sourceSessionId,
              originFingerprint: conv.originFingerprint,
              copyHash: conv.contentHash,
              reimportIndex: attempt,
            });
            while (true) {
              const probe = yield* inspectExistingThreadState(candidate);
              if (!probe.exists) break;
              attempt += 1;
              candidate = deriveDeterministicThreadId({
                kind: conv.kind,
                sourceSessionId: conv.sourceSessionId,
                originFingerprint: conv.originFingerprint,
                copyHash: conv.contentHash,
                reimportIndex: attempt,
              });
            }
            targetThreadId = candidate;
            ledgerKey = buildLedgerKey(
              conv.kind,
              conv.sourceSessionId,
              conv.originFingerprint,
              attempt > 0 ? `${conv.contentHash}:r${attempt}` : conv.contentHash,
            );
          } else {
            let attempt = classified.reimportIndex;
            let candidate = deriveDeterministicThreadId({
              kind: conv.kind,
              sourceSessionId: conv.sourceSessionId,
              originFingerprint: conv.originFingerprint,
              reimportIndex: attempt,
            });
            while (true) {
              const probe = yield* inspectExistingThreadState(candidate);
              if (!probe.exists) break;
              attempt += 1;
              candidate = deriveDeterministicThreadId({
                kind: conv.kind,
                sourceSessionId: conv.sourceSessionId,
                originFingerprint: conv.originFingerprint,
                reimportIndex: attempt,
              });
            }
            targetThreadId = candidate;
            ledgerKey = buildLedgerKey(
              conv.kind,
              conv.sourceSessionId,
              conv.originFingerprint,
              attempt > 0 ? `r${attempt}` : undefined,
            );
          }

          const sessionWarnings = [...conv.warnings];
          if (classified.copyReason) {
            sessionWarnings.push(classified.copyReason);
          }

          let parentThreadId: ThreadId | null = null;
          let rootThreadId: ThreadId = targetThreadId;
          if (!isUpdate && conv.kind === "agent") {
            const parentSourceId =
              conv.metadata.parentSessionId ?? conv.metadata.explorationParentSessionId;
            if (parentSourceId) {
              const parentId = resolvedAgentThreadIds.get(parentSourceId);
              if (parentId) {
                parentThreadId = parentId;
                rootThreadId = resolvedAgentRootIds.get(parentSourceId) ?? parentId;
              } else {
                const parentLedgerRows = yield* findLedgerRowsForSession("agent", parentSourceId, false);
                for (const parentRow of parentLedgerRows) {
                  const pId = ThreadId.make(parentRow.thread_id);
                  const pState = yield* inspectExistingThreadState(pId);
                  if (pState.exists && !pState.deleted) {
                    parentThreadId = pId;
                    rootThreadId = pState.thread.lineage.rootThreadId;
                    break;
                  }
                }
              }
            }
          }

          const contentEntries = conv.entries.filter((entry) => entry.entryKey !== "legacy:meta-notice");
          const entriesToWrite: ReadonlyArray<LegacyParsedTurnEntry> = isUpdate
            ? contentEntries.slice(classified.appendStartIndex)
            : conv.entries;
          const newlyAddedMessages = entriesToWrite.filter(
            (entry) => entry.type === "user_message" || entry.type === "assistant_message",
          ).length;

          const importedAt = yield* DateTime.now;
          const createdAt = DateTime.makeUnsafe(conv.metadata.createdAtMs);
          const updatedAt = DateTime.makeUnsafe(conv.metadata.updatedAtMs);
          const tags: string[] = ["旧版导入"];
          if (conv.metadata.starred) {
            tags.push("星标");
          }
          const finalTitle = isCopy ? `${conv.title}（补充导入）` : conv.title;

          const allEvents: OrchestrationV2DomainEvent[] = [];
          if (!isUpdate) {
            const appThread: OrchestrationV2AppThread = {
              createdBy: "system",
              creationSource: "server",
              id: targetThreadId,
              projectId: targetProjectId,
              title: finalTitle.trim() || "未命名对话",
              providerInstanceId: modelSelection.instanceId,
              modelSelection,
              runtimeMode: IMPORTED_THREAD_SAFE_RUNTIME_MODE,
              interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
              branch: null,
              worktreePath: null,
              linkedPullRequest: null,
              pullRequests: [],
              branchPullRequest: null,
              activeProviderThreadId: null,
              historyOrigin: "v1_import",
              lineage: {
                parentThreadId,
                relationshipToParent: parentThreadId !== null ? "fork" : null,
                rootThreadId,
              },
              forkedFrom: null,
              createdAt,
              updatedAt,
              archivedAt: conv.metadata.archived ? updatedAt : null,
              settledOverride: null,
              settledAt: null,
              unsettledAt: null,
              autoSettleDisabledAt: conv.metadata.archived ? null : importedAt,
              snoozedUntil: null,
              snoozedAt: null,
              pinnedAt: conv.metadata.pinned && !conv.metadata.archived ? updatedAt : null,
              pinOrderKey: null,
              activeOrderKey: null,
              tags,
              lastVisitedAt: null,
              deletedAt: null,
            };
            allEvents.push({
              id: EventId.make(`${IMPORT_EVENT_PREFIX}:thread:${targetThreadId}:created`),
              type: "thread.created",
              threadId: targetThreadId,
              providerInstanceId: modelSelection.instanceId,
              occurredAt: createdAt,
              payload: appThread,
            });
          }

          let sessionAttachmentsImported = 0;
          const baseOrdinalOffset = isUpdate
            ? (classified.ledgerRow?.imported_item_count ?? classified.appendStartIndex)
            : 0;

          for (let idx = 0; idx < entriesToWrite.length; idx += 1) {
            const entry = entriesToWrite[idx]!;
            let storedAttachments: ReadonlyArray<ChatAttachment> = [];
            if (entry.type === "user_message" || entry.type === "assistant_message") {
              const persisted = persistLegacyAttachments({
                attachmentsDir: serverConfig.attachmentsDir,
                threadId: targetThreadId,
                entryKey: entry.entryKey,
                attachments: entry.attachments,
                createdPaths: createdAttachmentPaths,
              });
              if (!persisted.ok) {
                return yield* new LegacyImportExecutionError({ message: persisted.error });
              }
              storedAttachments = persisted.stored;
              sessionAttachmentsImported += persisted.stored.length;
            }
            const built = buildEventsForEntry({
              threadId: targetThreadId,
              ordinalHint: baseOrdinalOffset + idx + 1,
              entry,
              attachments: storedAttachments,
            });
            allEvents.push(...built.events);
          }

          const seenHashesSet = new Set<string>(
            isUpdate ? parseSeenHashesJson(classified.ledgerRow?.seen_hashes_json) : [],
          );
          if (isUpdate && classified.ledgerRow?.content_hash) {
            seenHashesSet.add(classified.ledgerRow.content_hash);
          }
          seenHashesSet.add(conv.contentHash);

          const nowIso = DateTime.formatIso(yield* DateTime.now);
          const ledgerStatus = sessionWarnings.length > 0 ? "partial" : "completed";

          yield* eventSink.withProviderBatch(
            Effect.gen(function* () {
              if (isUpdate) {
                const expectedHash = classified.ledgerRow?.content_hash ?? "";
                const expectedMinOrdinal = classified.ledgerRow?.min_continuation_ordinal ?? null;
                yield* sql`
                  UPDATE xtwork_legacy_import_threads
                  SET updated_at = ${nowIso}
                  WHERE ledger_key = ${ledgerKey}
                    AND content_hash = ${expectedHash}
                `;
                const currentLedgerRows = yield* sql<{
                  readonly content_hash: string;
                  readonly status: string;
                  readonly min_continuation_ordinal: number | null;
                  readonly updated_at: string;
                }>`
                  SELECT content_hash, status, min_continuation_ordinal, updated_at
                  FROM xtwork_legacy_import_threads
                  WHERE ledger_key = ${ledgerKey}
                  LIMIT 1
                `;
                const currentLedger = currentLedgerRows[0];
                if (
                  !currentLedger ||
                  (currentLedger.status !== "completed" && currentLedger.status !== "partial") ||
                  currentLedger.content_hash !== expectedHash ||
                  currentLedger.min_continuation_ordinal !== expectedMinOrdinal ||
                  currentLedger.updated_at !== nowIso
                ) {
                  return yield* new LegacyImportExecutionError({
                    message: "目标对话导入记录在写入期间发生变化，已取消原地追加并回滚，请刷新预览后重试。",
                  });
                }
                const threadRows = yield* sql<{ readonly deleted_at: string | null }>`
                  SELECT deleted_at
                  FROM orchestration_v2_projection_threads
                  WHERE thread_id = ${targetThreadId}
                  LIMIT 1
                `;
                if (threadRows.length === 0 || threadRows[0]?.deleted_at !== null) {
                  return yield* new LegacyImportExecutionError({
                    message: "目标对话在写入期间已被删除或变更，已取消原地追加并回滚，请刷新预览后重试。",
                  });
                }
                const runRows = yield* sql<{ readonly count: number }>`
                  SELECT COUNT(*) AS count
                  FROM orchestration_v2_projection_runs
                  WHERE thread_id = ${targetThreadId}
                `;
                if ((runRows[0]?.count ?? 0) > 0) {
                  return yield* new LegacyImportExecutionError({
                    message: "目标对话在写入期间已有新续聊，已取消原地追加并回滚，请刷新预览后重新导入。",
                  });
                }
              } else {
                const existingThreadRows = yield* sql<{ readonly thread_id: string }>`
                  SELECT thread_id
                  FROM orchestration_v2_projection_threads
                  WHERE thread_id = ${targetThreadId}
                  LIMIT 1
                `;
                const existingLedgerRows = yield* sql<{ readonly ledger_key: string }>`
                  SELECT ledger_key
                  FROM xtwork_legacy_import_threads
                  WHERE ledger_key = ${ledgerKey}
                  LIMIT 1
                `;
                if (existingThreadRows.length > 0 || existingLedgerRows.length > 0) {
                  return yield* new LegacyImportExecutionError({
                    message: "目标对话已存在并发写入，已取消本次写入并回滚，请刷新预览后重试。",
                  });
                }
              }

              const ordinalByTurnItemId = new Map<string, number>();
              for (const batch of buildChunks(allEvents, WRITE_BATCH_SIZE)) {
                const committed = yield* eventSink.write({ events: batch });
                for (const stored of committed) {
                  if (stored.event.type === "turn-item.updated") {
                    ordinalByTurnItemId.set(stored.event.payload.id, stored.event.payload.ordinal);
                  }
                }
              }

              let minContinuationOrdinal: number | null = null;
              if (conv.continuationRule.mode === "none") {
                minContinuationOrdinal = LEGACY_CONTINUATION_NONE;
              } else if (conv.continuationRule.mode === "from_entry") {
                const targetItemId = deriveDeterministicTurnItemId(
                  targetThreadId,
                  conv.continuationRule.firstIncludedEntryKey,
                );
                const fromCommit = ordinalByTurnItemId.get(targetItemId);
                if (fromCommit !== undefined) {
                  minContinuationOrdinal = fromCommit;
                } else {
                  const posRows = yield* sql<{ readonly ordinal: number }>`
                    SELECT ordinal
                    FROM orchestration_v2_turn_item_positions
                    WHERE thread_id = ${targetThreadId}
                      AND turn_item_id = ${targetItemId}
                    LIMIT 1
                  `;
                  const found = posRows[0]?.ordinal;
                  if (typeof found !== "number" || !Number.isFinite(found)) {
                    return yield* new LegacyImportExecutionError({
                      message: "无法确认该对话的续聊上下文边界序号，已回滚本次写入以防隐私泄露。",
                    });
                  }
                  minContinuationOrdinal = found;
                }
              }

              yield* sql`
                INSERT INTO xtwork_legacy_import_threads (
                  ledger_key,
                  kind,
                  source_session_id,
                  origin_fingerprint,
                  content_hash,
                  thread_id,
                  imported_item_count,
                  imported_message_count,
                  corrupted_line_count,
                  min_continuation_ordinal,
                  last_source_dir,
                  status,
                  warnings_json,
                  entry_keys_json,
                  seen_hashes_json,
                  imported_at,
                  updated_at
                )
                VALUES (
                  ${ledgerKey},
                  ${conv.kind},
                  ${conv.sourceSessionId},
                  ${conv.originFingerprint},
                  ${conv.contentHash},
                  ${targetThreadId},
                  ${conv.entries.length},
                  ${conv.messageCount},
                  ${conv.corruptedLineCount},
                  ${minContinuationOrdinal},
                  ${inspected.sourceDir},
                  ${ledgerStatus},
                  ${JSON.stringify(sessionWarnings)},
                  ${JSON.stringify(conv.entryFingerprints)},
                  ${JSON.stringify([...seenHashesSet])},
                  ${nowIso},
                  ${nowIso}
                )
                ON CONFLICT(ledger_key) DO UPDATE SET
                  content_hash = excluded.content_hash,
                  imported_item_count = excluded.imported_item_count,
                  imported_message_count = excluded.imported_message_count,
                  corrupted_line_count = excluded.corrupted_line_count,
                  min_continuation_ordinal = excluded.min_continuation_ordinal,
                  last_source_dir = excluded.last_source_dir,
                  status = excluded.status,
                  warnings_json = excluded.warnings_json,
                  entry_keys_json = excluded.entry_keys_json,
                  seen_hashes_json = excluded.seen_hashes_json,
                  updated_at = excluded.updated_at
              `;
            }),
          );

          if (conv.kind === "agent") {
            resolvedAgentThreadIds.set(conv.sourceSessionId, targetThreadId);
            resolvedAgentRootIds.set(conv.sourceSessionId, rootThreadId);
          }

          return {
            sessionKey: conv.sessionKey,
            kind: conv.kind,
            sourceSessionId: conv.sourceSessionId,
            title: finalTitle,
            status: isCopy
              ? ("imported_as_copy" as const)
              : isUpdate
                ? ("updated" as const)
                : ("imported" as const),
            threadId: targetThreadId,
            archived: conv.metadata.archived,
            pinned: conv.metadata.pinned && !conv.metadata.archived,
            messageCount: newlyAddedMessages,
            rawLineCount: conv.rawLineCount,
            corruptedLineCount: conv.corruptedLineCount,
            attachmentsImported: sessionAttachmentsImported,
            attachmentsMissing: conv.attachmentStats.missing,
            attachmentsBlockedExternal: conv.attachmentStats.blockedExternal,
            warnings: sessionWarnings,
          };
        }).pipe(
          Effect.catchDefect(() =>
            Effect.fail(
              new LegacyImportExecutionError({
                message: "写入该对话时发生异常，已回滚该会话变更，可点击重试单独补导。",
              }),
            ),
          ),
          Effect.catch((error) => {
            for (const pathToClean of createdAttachmentPaths) {
              try {
                unlinkSync(pathToClean);
              } catch {}
            }
            const errMessage =
              Schema.is(LegacyImportExecutionError)(error) && error.message
                ? error.message
                : "写入该对话时发生错误，已回滚该会话变更，可点击重试单独补导。";
            return Effect.succeed<LegacySessionImportOutcome>({
              sessionKey: conv.sessionKey,
              kind: conv.kind,
              sourceSessionId: conv.sourceSessionId,
              title: conv.title,
              status: "failed",
              archived: conv.metadata.archived,
              pinned: conv.metadata.pinned,
              messageCount: 0,
              rawLineCount: conv.rawLineCount,
              corruptedLineCount: conv.corruptedLineCount,
              attachmentsImported: 0,
              attachmentsMissing: conv.attachmentStats.missing,
              attachmentsBlockedExternal: conv.attachmentStats.blockedExternal,
              warnings: conv.warnings,
              error: errMessage,
            });
          }),
        );

        outcomes.push(sessionOutcome);
        warningsCount += sessionOutcome.warnings.length;
        attachmentsImported += sessionOutcome.attachmentsImported;
        if (sessionOutcome.status === "imported") {
          imported += 1;
          messagesImported += sessionOutcome.messageCount;
        } else if (sessionOutcome.status === "updated") {
          updated += 1;
          messagesImported += sessionOutcome.messageCount;
        } else if (sessionOutcome.status === "imported_as_copy") {
          importedAsCopy += 1;
          messagesImported += sessionOutcome.messageCount;
        } else if (sessionOutcome.status === "skipped_existing") {
          skippedExisting += 1;
        } else if (sessionOutcome.status === "skipped_empty") {
          skippedEmpty += 1;
        } else {
          failed += 1;
        }
        yield* Effect.yieldNow;
      }

      return {
        sourceDir: inspected.sourceDir,
        label: inspected.label,
        targetProjectId,
        targetProjectTitle,
        indexDiagnostics: inspected.indexDiagnostics,
        summary: {
          total: outcomes.length,
          imported,
          updated,
          importedAsCopy,
          skippedExisting,
          skippedEmpty,
          failed,
          messagesImported,
          rawLinesProcessed,
          corruptedLines,
          attachmentsImported,
          attachmentsMissing,
          attachmentsBlockedExternal,
          warningsCount,
        },
        items: outcomes,
        notMigratedNotes: LEGACY_NOT_MIGRATED_NOTES,
      };
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          importInFlight = false;
        }),
      ),
    );
  });

  const readThreadContinuationPolicy = Effect.fn(
    "XtworkLegacyConversationImporter.readThreadContinuationPolicy",
  )(function* (
    threadId: ThreadId,
  ): Effect.fn.Return<LegacyThreadContinuationPolicyView, LegacyImportExecutionError> {
    if (!isXtworkLegacyImportedThreadId(threadId)) {
      return {
        threadId,
        isLegacyThread: false,
        scope: "full",
      };
    }
    const exists = yield* ledgerTableExists;
    if (!exists) {
      return {
        threadId,
        isLegacyThread: true,
        scope: "unavailable",
      };
    }
    const snapshot = yield* readLegacyContinuationPolicySnapshot(sql, threadId).pipe(
      Effect.orElseSucceed(() => null),
    );
    if (snapshot === null) {
      return {
        threadId,
        isLegacyThread: true,
        scope: "unavailable",
      };
    }
    const minOrdinal = snapshot.minContinuationOrdinal;
    const scope: LegacyThreadContinuationScope =
      minOrdinal === null ? "full" : minOrdinal < 0 ? "none_boundary_unclear" : "partial";
    return {
      threadId,
      isLegacyThread: true,
      scope,
    };
  });

  return XtworkLegacyConversationImporter.of({
    detectSources,
    previewSource,
    executeImport,
    readThreadContinuationPolicy,
  });
});

export const layer = Layer.effect(XtworkLegacyConversationImporter, make);
