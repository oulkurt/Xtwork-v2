import {
  closeSync,
  constants as fsConstants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import {
  ChatAttachmentId,
  CommandId,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  EventId,
  MessageId,
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
  PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
  ProjectId,
  ThreadId,
  TurnItemId,
  type ChatAttachment,
  type ModelSelection,
  type OrchestrationV2AppThread,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2TurnItem,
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
import { threadHasUnfinishedWork } from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadCommandExecutor from "../orchestration-v2/ThreadCommandExecutor.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ServerSettings from "../serverSettings.ts";
import { type ArtifactRecord, XtworkArtifacts } from "./artifactsService.ts";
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
  type LegacyWorkspaceRootKind,
  type ParsedLegacyConversation,
  type ParsedLegacyWorkspace,
} from "./legacyConversationParser.ts";
import {
  ensureManagedImportedProjectDirectory,
  isRealPathStrictlyInside,
  isRecord,
  isWindowsDevicePath,
  normalizeLegacyProjectPath,
  readContainedJsonFile,
  sha256BufferHex,
  sha256Hex,
  validateManagedImportedProjectLocation,
  validateSyncTargetProjectDirectory,
  type LegacyAttachmentIssue,
  type LegacyProjectRootStatus,
  type SyncTargetDirectoryValidationResult,
} from "./legacySourceSecurity.ts";
import { quickCountLegacySkills } from "./skillImportCore.ts";

const IMPORT_EVENT_PREFIX = "xtwork-legacy-import:v1";
const WRITE_BATCH_SIZE = 150;
const IMPORTED_THREAD_SAFE_RUNTIME_MODE: RuntimeMode = "approval-required";

export const LEGACY_NOT_MIGRATED_NOTES: ReadonlyArray<string> = [
  "旧版 Pi 后台进程与运行态不会迁移，导入后仅保留历史记录并在新版安全工作区中续聊。",
  "旧版模型 API 密钥、OAuth 凭据与账号登录态不会迁移，请在新版「模型渠道」中单独配置。",
  "旧版定时自动任务（automations.json）与自定义 MCP 配置（mcp.json）不会自动迁移，相关历史会话会作为普通对话只读保留。",
  "旧版 Skill 可在同向导「Skill 同步」标签页或「设置 → 技能」一键预览并同步，默认保留原启用/禁用状态且不修改旧版目录。",
  "旧版工作区共享文件（workspace-files/）与工作区记忆（memory/）不会自动复制，可在「文件与附件核验」标签页核对数量并按需手动整理。",
  "旧版工作区目录权限不会自动信任或授予；仅在你预览确认的项目目录上创建或复用项目分组，默认运行模式仍为「需要批准」。旧版普通对话无项目归属，继续保留在「无项目工作区」。",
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

export class LegacyImportProjectTargetError extends Schema.TaggedError<
  LegacyImportProjectTargetError,
  { readonly brand: unique symbol }
>()("LegacyImportProjectTargetError", {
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
  | LegacyImportProjectTargetError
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
  readonly skillCount?: number | undefined;
  readonly workspaceFilesCount?: number | undefined;
  readonly memoryFileCount?: number | undefined;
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

export type LegacyAttachmentVerificationReason = LegacyAttachmentIssue["reason"];

export interface LegacyAttachmentVerificationItem {
  readonly sessionKey: string;
  readonly sessionTitle: string;
  readonly filename: string;
  readonly reason: LegacyAttachmentVerificationReason;
  readonly detail: string;
}

export interface LegacyAttachmentVerificationGroup {
  readonly reason: LegacyAttachmentVerificationReason;
  readonly count: number;
  readonly items: ReadonlyArray<LegacyAttachmentVerificationItem>;
}

export interface LegacyAttachmentVerificationSummary {
  readonly totalReferenced: number;
  readonly importableImages: number;
  readonly importableFiles: number;
  readonly missing: number;
  readonly empty: number;
  readonly oversized: number;
  readonly symlinkBlocked: number;
  readonly blockedExternal: number;
  readonly remoteUnloaded: number;
  readonly unreadable: number;
  readonly groups: ReadonlyArray<LegacyAttachmentVerificationGroup>;
}

export interface LegacyWorkspaceFilesAssetSummary {
  readonly workspaceSlug: string;
  readonly workspaceName: string;
  readonly relativePath: string;
  readonly fileCount: number;
  readonly totalBytes: number;
}

export interface LegacyWorkspaceMemoryAssetSummary {
  readonly workspaceSlug: string;
  readonly workspaceName: string;
  readonly relativePath: string;
  readonly fileCount: number;
  readonly hasMemoryMd: boolean;
}

export interface LegacyAssetsSummary {
  readonly skills: {
    readonly activeCount: number;
    readonly inactiveCount: number;
    readonly defaultCount: number;
    readonly totalCount: number;
  };
  readonly workspaceFiles: ReadonlyArray<LegacyWorkspaceFilesAssetSummary>;
  readonly workspaceFilesTotalCount: number;
  readonly workspaceFilesTotalBytes: number;
  readonly memory: ReadonlyArray<LegacyWorkspaceMemoryAssetSummary>;
  readonly memoryTotalFiles: number;
  readonly notMigratedAssets: {
    readonly automationCount: number;
    readonly mcpServerCount: number;
    readonly hasPlanningDb: boolean;
    readonly hasVault: boolean;
  };
}

export type LegacyProjectOverrideMode =
  | "auto"
  | "bind_path"
  | "managed_group"
  | "keep_scratch";

export interface LegacyProjectOverride {
  readonly workspaceId: string;
  readonly mode: LegacyProjectOverrideMode;
  readonly customPath?: string | undefined;
  readonly targetProjectId?: string | undefined;
  readonly projectTitle?: string | undefined;
}

export type LegacyWorkspaceSyncMode =
  | "reuse_existing"
  | "create_bound"
  | "needs_rebind"
  | "managed_group"
  | "keep_scratch";

export interface LegacyWorkspacePreviewGroup {
  readonly workspaceId: string;
  readonly name: string;
  readonly slug?: string | undefined;
  readonly rootKind: LegacyWorkspaceRootKind;
  readonly originalRootPath?: string | undefined;
  readonly rootStatus: LegacyProjectRootStatus;
  readonly matchedExistingProject?: {
    readonly projectId: string;
    readonly title: string;
    readonly workspaceRoot: string;
  } | undefined;
  readonly suggestedMode: LegacyWorkspaceSyncMode;
  readonly effectiveMode: LegacyWorkspaceSyncMode;
  readonly effectiveTitle: string;
  readonly effectiveTargetPath?: string | undefined;
  readonly conflictWarning?: string | undefined;
  readonly sessionCount: number;
  readonly importCount: number;
  readonly updateCount: number;
  readonly assignProjectCount: number;
  readonly skipExistingCount: number;
  readonly archivedCount: number;
}

export interface LegacySyncedProjectSummary {
  readonly projectId: string;
  readonly title: string;
  readonly mode: string;
  readonly sessionCount: number;
}

export type LegacySessionPreviewAction =
  | "import"
  | "update"
  | "import_as_copy"
  | "assign_project"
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
  readonly workspaceId?: string | undefined;
  readonly workspaceName?: string | undefined;
  readonly targetProjectTitle?: string | undefined;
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
  readonly assignableProject: number;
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
  readonly needsScratchWorkspace: boolean;
  readonly workspaces: ReadonlyArray<LegacyWorkspacePreviewGroup>;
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
  readonly attachmentVerification?: LegacyAttachmentVerificationSummary | undefined;
  readonly legacyAssetsSummary?: LegacyAssetsSummary | undefined;
  readonly notMigratedNotes: ReadonlyArray<string>;
}

export type LegacySessionImportOutcomeStatus =
  | "imported"
  | "updated"
  | "imported_as_copy"
  | "project_assigned"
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
  readonly projectId?: string | undefined;
  readonly projectTitle?: string | undefined;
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
  readonly syncedProjects: ReadonlyArray<LegacySyncedProjectSummary>;
  readonly indexDiagnostics: ReadonlyArray<LegacyIndexDiagnostic>;
  readonly summary: {
    readonly total: number;
    readonly imported: number;
    readonly updated: number;
    readonly importedAsCopy: number;
    readonly projectAssigned: number;
    readonly projectsSynced: number;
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
  readonly source_workspace_id?: string | null;
  readonly source_workspace_name?: string | null;
  readonly source_workspace_root?: string | null;
  readonly target_project_id?: string | null;
  readonly project_sync_mode?: string | null;
  readonly imported_at: string;
  readonly updated_at: string;
}

interface SessionClassification {
  readonly action: LegacySessionPreviewAction;
  readonly existingThreadId?: ThreadId | undefined;
  readonly existingThreadProjectId?: ProjectId | undefined;
  readonly existingThreadRuntimeMode?: RuntimeMode | undefined;
  readonly existingThreadWorktreePath?: string | null | undefined;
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

const MAX_PROJECT_OVERRIDES = 200;
const MAX_OVERRIDE_ID_LENGTH = 200;
const MAX_OVERRIDE_PATH_LENGTH = 1024;
const ALLOWED_OVERRIDE_MODES = new Set<LegacyProjectOverrideMode>([
  "auto",
  "bind_path",
  "managed_group",
  "keep_scratch",
]);

interface ResolvedWorkspacePlan {
  readonly workspace: ParsedLegacyWorkspace;
  readonly displayName: string;
  readonly managedFolderName: string;
  readonly matchedExistingProject?: {
    readonly projectId: ProjectId;
    readonly title: string;
    readonly workspaceRoot: string;
  } | undefined;
  readonly suggestedMode: LegacyWorkspaceSyncMode;
  readonly effectiveMode: LegacyWorkspaceSyncMode;
  readonly effectiveTitle: string;
  readonly effectiveTargetPath?: string | undefined;
  readonly effectiveCanonicalKey?: string | undefined;
  readonly conflictWarning?: string | undefined;
  readonly overrideApplied: boolean;
  readonly overrideMode?: LegacyProjectOverrideMode | undefined;
}

interface WorkspaceProjectTargetPlan {
  readonly workspaceId: string;
  readonly effectiveMode: LegacyWorkspaceSyncMode;
  readonly targetIdentity: string;
  readonly matchedExistingProjectId: string | null;
  readonly effectiveTargetPath: string | null;
  readonly effectiveTitle: string;
}

interface SessionPreviewTargetPlan {
  readonly action: LegacySessionPreviewAction;
  readonly existingThreadId: string | null;
  readonly existingThreadProjectId: string | null;
  readonly existingThreadRuntimeMode: RuntimeMode | null;
  readonly existingThreadWorktreePath: string | null;
  readonly ledgerKey: string | null;
  readonly ledgerContentHash: string | null;
  readonly appendStartIndex: number;
  readonly workspaceId: string | null;
  readonly workspaceEffectiveMode: LegacyWorkspaceSyncMode | null;
  readonly workspaceTargetIdentity: string | null;
  readonly workspaceTargetPath: string | null;
  readonly workspaceMatchedProjectId: string | null;
}

interface PreviewPlanSnapshot {
  readonly sessions: ReadonlyMap<string, SessionPreviewTargetPlan>;
  readonly workspaces: ReadonlyMap<string, WorkspaceProjectTargetPlan>;
}

const MAX_PREVIEW_PLAN_SNAPSHOTS = 64;

function computeWorkspaceTargetIdentity(plan: ResolvedWorkspacePlan): string {
  if (plan.effectiveMode === "reuse_existing" && plan.matchedExistingProject) {
    return `existing:${plan.matchedExistingProject.projectId}`;
  }
  if (plan.effectiveMode === "create_bound") {
    return `will_create:bound:${plan.effectiveCanonicalKey ?? plan.effectiveTargetPath ?? ""}`;
  }
  if (plan.effectiveMode === "managed_group") {
    return `will_create:managed:${plan.effectiveCanonicalKey ?? plan.effectiveTargetPath ?? ""}`;
  }
  return plan.effectiveMode;
}

function toWorkspaceProjectTargetPlan(plan: ResolvedWorkspacePlan): WorkspaceProjectTargetPlan {
  return {
    workspaceId: plan.workspace.workspaceId,
    effectiveMode: plan.effectiveMode,
    targetIdentity: computeWorkspaceTargetIdentity(plan),
    matchedExistingProjectId: plan.matchedExistingProject?.projectId ?? null,
    effectiveTargetPath: plan.effectiveTargetPath ?? null,
    effectiveTitle: plan.effectiveTitle,
  };
}

function sameWorkspaceProjectTargetPlan(
  left: WorkspaceProjectTargetPlan | undefined,
  right: WorkspaceProjectTargetPlan | undefined,
): boolean {
  if (!left && !right) return true;
  if (!left || !right) return false;
  return (
    left.workspaceId === right.workspaceId &&
    left.effectiveMode === right.effectiveMode &&
    left.targetIdentity === right.targetIdentity &&
    left.matchedExistingProjectId === right.matchedExistingProjectId &&
    left.effectiveTargetPath === right.effectiveTargetPath &&
    left.effectiveTitle === right.effectiveTitle
  );
}

function toSessionPreviewTargetPlan(
  classified: SessionClassification,
  workspacePlan?: ResolvedWorkspacePlan,
): SessionPreviewTargetPlan {
  return {
    action: classified.action,
    existingThreadId: classified.existingThreadId ?? null,
    existingThreadProjectId: classified.existingThreadProjectId ?? null,
    existingThreadRuntimeMode: classified.existingThreadRuntimeMode ?? null,
    existingThreadWorktreePath: classified.existingThreadWorktreePath ?? null,
    ledgerKey: classified.ledgerRow?.ledger_key ?? null,
    ledgerContentHash: classified.ledgerRow?.content_hash ?? null,
    appendStartIndex: classified.appendStartIndex,
    workspaceId: workspacePlan?.workspace.workspaceId ?? null,
    workspaceEffectiveMode: workspacePlan?.effectiveMode ?? null,
    workspaceTargetIdentity: workspacePlan ? computeWorkspaceTargetIdentity(workspacePlan) : null,
    workspaceTargetPath: workspacePlan?.effectiveTargetPath ?? null,
    workspaceMatchedProjectId: workspacePlan?.matchedExistingProject?.projectId ?? null,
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
    left.existingThreadProjectId === right.existingThreadProjectId &&
    left.existingThreadRuntimeMode === right.existingThreadRuntimeMode &&
    left.existingThreadWorktreePath === right.existingThreadWorktreePath &&
    left.ledgerKey === right.ledgerKey &&
    left.ledgerContentHash === right.ledgerContentHash &&
    left.appendStartIndex === right.appendStartIndex &&
    left.workspaceId === right.workspaceId &&
    left.workspaceEffectiveMode === right.workspaceEffectiveMode &&
    left.workspaceTargetIdentity === right.workspaceTargetIdentity &&
    left.workspaceTargetPath === right.workspaceTargetPath &&
    left.workspaceMatchedProjectId === right.workspaceMatchedProjectId
  );
}

function isNonScratchWorkspaceMode(mode: LegacyWorkspaceSyncMode): boolean {
  return mode === "reuse_existing" || mode === "create_bound" || mode === "managed_group";
}

function sanitizeLegacyProjectTagName(rawName: string): string {
  return rawName
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .trim()
    .slice(0, 48);
}

function sanitizeManagedFolderSlug(raw: string): string {
  const cleaned = raw
    .normalize("NFKC")
    .replace(/[\u0000-\u001f\u007f<>:"/\\|?*]+/g, "-")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[.-]+|[.-]+$/g, "")
    .slice(0, 40);
  if (!cleaned || isWindowsDevicePath(cleaned)) {
    return "workspace";
  }
  return cleaned;
}

function buildManagedImportedProjectFolderName(
  ws: ParsedLegacyWorkspace,
  displayName: string,
): string {
  const slugBase = sanitizeManagedFolderSlug(ws.slug ?? displayName);
  const hash = sha256Hex(
    JSON.stringify([ws.workspaceId, ws.originalRootPath ?? "", displayName]),
  ).slice(0, 8);
  return `${slugBase}-${hash}`;
}

function deriveDeterministicImportedProjectId(canonicalTargetKey: string): ProjectId {
  return ProjectId.make(`legacy-proj-${sha256Hex(canonicalTargetKey).slice(0, 20)}`);
}

function tryRealpathSync(targetPath: string): string | undefined {
  try {
    return realpathSync(targetPath);
  } catch {
    return undefined;
  }
}

export function validateProjectOverridesInput(
  rawOverrides: ReadonlyArray<LegacyProjectOverride> | undefined,
):
  | { readonly ok: true; readonly byWorkspaceId: ReadonlyMap<string, LegacyProjectOverride> }
  | { readonly ok: false; readonly error: string } {
  const map = new Map<string, LegacyProjectOverride>();
  if (rawOverrides === undefined) {
    return { ok: true, byWorkspaceId: map };
  }
  if (!Array.isArray(rawOverrides)) {
    return { ok: false, error: "项目同步覆盖配置格式无效。" };
  }
  if (rawOverrides.length > MAX_PROJECT_OVERRIDES) {
    return { ok: false, error: "项目同步覆盖配置数量超过上限。" };
  }
  for (const item of rawOverrides) {
    if (!isRecord(item)) {
      return { ok: false, error: "项目同步覆盖配置项格式无效。" };
    }
    const workspaceIdRaw = item.workspaceId;
    if (
      typeof workspaceIdRaw !== "string" ||
      workspaceIdRaw.includes("\0") ||
      workspaceIdRaw.trim().length === 0 ||
      workspaceIdRaw.trim().length > MAX_OVERRIDE_ID_LENGTH
    ) {
      return { ok: false, error: "项目同步配置包含无效的 workspaceId。" };
    }
    const workspaceId = workspaceIdRaw.trim();
    if (map.has(workspaceId)) {
      return { ok: false, error: "项目同步配置包含重复的 workspaceId。" };
    }
    const mode = item.mode;
    if (typeof mode !== "string" || !ALLOWED_OVERRIDE_MODES.has(mode as LegacyProjectOverrideMode)) {
      return { ok: false, error: "项目同步配置包含无效的同步模式。" };
    }
    let customPath: string | undefined;
    if (item.customPath !== undefined) {
      if (
        typeof item.customPath !== "string" ||
        item.customPath.includes("\0") ||
        item.customPath.trim().length === 0 ||
        item.customPath.trim().length > MAX_OVERRIDE_PATH_LENGTH
      ) {
        return { ok: false, error: "项目同步配置包含无效的目录路径。" };
      }
      customPath = item.customPath.trim();
    }
    let targetProjectId: string | undefined;
    if (item.targetProjectId !== undefined) {
      if (
        typeof item.targetProjectId !== "string" ||
        item.targetProjectId.includes("\0") ||
        item.targetProjectId.trim().length === 0 ||
        item.targetProjectId.trim().length > MAX_OVERRIDE_ID_LENGTH
      ) {
        return { ok: false, error: "项目同步配置包含无效的目标项目标识。" };
      }
      targetProjectId = item.targetProjectId.trim();
    }
    let projectTitle: string | undefined;
    if (item.projectTitle !== undefined) {
      if (
        typeof item.projectTitle !== "string" ||
        item.projectTitle.includes("\0") ||
        item.projectTitle.trim().length === 0 ||
        item.projectTitle.trim().length > MAX_OVERRIDE_ID_LENGTH
      ) {
        return { ok: false, error: "项目同步配置包含无效的项目名称。" };
      }
      projectTitle = item.projectTitle.trim();
    }
    if (mode === "bind_path" && !customPath && !targetProjectId) {
      return { ok: false, error: "重绑本机目录时必须提供有效的目录路径或目标项目。" };
    }
    map.set(workspaceId, {
      workspaceId,
      mode: mode as LegacyProjectOverrideMode,
      customPath,
      targetProjectId,
      projectTitle,
    });
  }
  return { ok: true, byWorkspaceId: map };
}

function computeSourcePreviewFingerprint(input: {
  readonly sourceDir: string;
  readonly includeChat: boolean;
  readonly includeAgent: boolean;
  readonly includeArchived: boolean;
  readonly indexDiagnostics: ReadonlyArray<LegacyIndexDiagnostic>;
  readonly scopedWorkspaces: ReadonlyArray<ParsedLegacyWorkspace>;
  readonly scopedConversations: ReadonlyArray<ParsedLegacyConversation>;
}): string {
  return sha256Hex(
    JSON.stringify({
      sourceDir: input.sourceDir,
      includeChat: input.includeChat,
      includeAgent: input.includeAgent,
      includeArchived: input.includeArchived,
      diagnostics: input.indexDiagnostics,
      workspaces: input.scopedWorkspaces.map((ws) => [
        ws.workspaceId,
        ws.name ?? "",
        ws.slug ?? "",
        ws.rootKind,
        ws.originalRootPath ?? "",
        ws.rootStatus,
        ws.canonicalPathKey ?? "",
      ]),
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
  projectPlanEntries: ReadonlyArray<WorkspaceProjectTargetPlan>,
): string {
  const sortedSessions = [...planEntries].sort((a, b) => a[0].localeCompare(b[0]));
  const sortedProjects = [...projectPlanEntries].sort((a, b) =>
    a.workspaceId.localeCompare(b.workspaceId),
  );
  return sha256Hex(
    JSON.stringify({
      projects: sortedProjects.map((project) => [
        project.workspaceId,
        project.effectiveMode,
        project.targetIdentity,
        project.matchedExistingProjectId,
        project.effectiveTargetPath,
        project.effectiveTitle,
      ]),
      sessions: sortedSessions.map(([sessionKey, plan]) => [
        sessionKey,
        plan.action,
        plan.existingThreadId,
        plan.existingThreadProjectId,
        plan.existingThreadRuntimeMode,
        plan.existingThreadWorktreePath,
        plan.ledgerKey,
        plan.ledgerContentHash,
        plan.appendStartIndex,
        plan.workspaceId,
        plan.workspaceEffectiveMode,
        plan.workspaceTargetIdentity,
        plan.workspaceTargetPath,
        plan.workspaceMatchedProjectId,
      ]),
    }),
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
    assignableProject: 0,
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
    assignableProject: current.assignableProject + (action === "assign_project" ? 1 : 0),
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

function resolveContainedSubdirSync(
  baseDir: string,
  relativeSegments: readonly string[],
): string | null {
  let realBase: string;
  try {
    const baseInfo = lstatSync(baseDir);
    if (baseInfo.isSymbolicLink() || !baseInfo.isDirectory()) return null;
    realBase = realpathSync(baseDir);
  } catch {
    return null;
  }

  let current = realBase;
  for (const seg of relativeSegments) {
    if (seg.length === 0 || seg === "." || seg === ".." || seg.includes("/") || seg.includes("\\")) {
      return null;
    }
    current = join(current, seg);
    let info;
    try {
      info = lstatSync(current);
    } catch {
      return null;
    }
    if (info.isSymbolicLink() || !info.isDirectory()) {
      return null;
    }
  }

  let realTarget: string;
  try {
    realTarget = realpathSync(current);
  } catch {
    return null;
  }
  if (!isRealPathStrictlyInside(realBase, realTarget)) {
    return null;
  }
  return realTarget;
}

function countRegularFilesSafely(
  workspaceDir: string,
  relativeSegments: readonly string[],
  maxDepth = 5,
  maxEntries = 5000,
): { readonly fileCount: number; readonly totalBytes: number; readonly hasMemoryMd: boolean } {
  const safeRoot = resolveContainedSubdirSync(workspaceDir, relativeSegments);
  if (safeRoot === null) {
    return { fileCount: 0, totalBytes: 0, hasMemoryMd: false };
  }
  let fileCount = 0;
  let totalBytes = 0;
  let hasMemoryMd = false;
  let visited = 0;

  const walk = (dir: string, depth: number, ancestors: ReadonlySet<string>) => {
    if (depth > maxDepth || visited >= maxEntries) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (visited >= maxEntries) break;
      visited += 1;
      if (entry.name === ".DS_Store" || entry.name === ".git" || entry.name === "node_modules") {
        continue;
      }
      const fullPath = join(dir, entry.name);
      let info;
      try {
        info = lstatSync(fullPath);
      } catch {
        continue;
      }
      if (info.isSymbolicLink()) continue;
      if (info.isDirectory()) {
        let childReal: string;
        try {
          childReal = realpathSync(fullPath);
        } catch {
          continue;
        }
        if (!isRealPathStrictlyInside(safeRoot, childReal) || ancestors.has(childReal)) {
          continue;
        }
        const nextAncestors = new Set(ancestors);
        nextAncestors.add(childReal);
        walk(childReal, depth + 1, nextAncestors);
      } else if (info.isFile()) {
        fileCount += 1;
        totalBytes += info.size;
        if (entry.name.toLowerCase() === "memory.md") {
          hasMemoryMd = true;
        }
      }
    }
  };

  walk(safeRoot, 0, new Set([safeRoot]));
  return { fileCount, totalBytes, hasMemoryMd };
}

function readLegacyWorkspaceNameMapSync(realSourceDir: string): Map<string, string> {
  const map = new Map<string, string>();
  const read = readContainedJsonFile(realSourceDir, "agent-workspaces.json");
  if (read.status !== "ok") return map;
  const items = Array.isArray(read.data)
    ? read.data
    : isRecord(read.data) && Array.isArray(read.data.workspaces)
      ? read.data.workspaces
      : [];
  for (const item of items) {
    if (!isRecord(item)) continue;
    const slug = typeof item.slug === "string" ? item.slug.trim() : "";
    const name = typeof item.name === "string" ? item.name.trim() : "";
    if (slug.length > 0 && name.length > 0) {
      map.set(slug, name);
    }
  }
  return map;
}

function inspectLegacyWorkspaceAssetsSync(realSourceDir: string): {
  readonly workspaceFiles: ReadonlyArray<LegacyWorkspaceFilesAssetSummary>;
  readonly workspaceFilesTotalCount: number;
  readonly workspaceFilesTotalBytes: number;
  readonly memory: ReadonlyArray<LegacyWorkspaceMemoryAssetSummary>;
  readonly memoryTotalFiles: number;
  readonly notMigratedAssets: LegacyAssetsSummary["notMigratedAssets"];
} {
  const nameBySlug = readLegacyWorkspaceNameMapSync(realSourceDir);
  const workspaceFiles: LegacyWorkspaceFilesAssetSummary[] = [];
  const memory: LegacyWorkspaceMemoryAssetSummary[] = [];
  let workspaceFilesTotalCount = 0;
  let workspaceFilesTotalBytes = 0;
  let memoryTotalFiles = 0;
  let mcpServerCount = 0;

  const workspacesRoot = join(realSourceDir, "agent-workspaces");
  let rootLstat;
  try {
    rootLstat = lstatSync(workspacesRoot);
  } catch {
    rootLstat = null;
  }
  if (rootLstat && !rootLstat.isSymbolicLink() && rootLstat.isDirectory()) {
    let entries: ReadonlyArray<import("node:fs").Dirent> = [];
    try {
      entries = readdirSync(workspacesRoot, { withFileTypes: true }).sort((a, b) =>
        a.name.localeCompare(b.name),
      );
    } catch {
      entries = [];
    }
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      const wsDir = join(workspacesRoot, entry.name);
      let wsLstat;
      try {
        wsLstat = lstatSync(wsDir);
      } catch {
        continue;
      }
      if (wsLstat.isSymbolicLink() || !wsLstat.isDirectory()) continue;
      const wsName = nameBySlug.get(entry.name) ?? entry.name;

      let realWsDir: string;
      try {
        realWsDir = realpathSync(wsDir);
      } catch {
        continue;
      }
      if (!isRealPathStrictlyInside(realSourceDir, realWsDir)) continue;

      const filesStats = countRegularFilesSafely(realWsDir, ["workspace-files"]);
      if (filesStats.fileCount > 0) {
        workspaceFilesTotalCount += filesStats.fileCount;
        workspaceFilesTotalBytes += filesStats.totalBytes;
        workspaceFiles.push({
          workspaceSlug: entry.name,
          workspaceName: wsName,
          relativePath: `agent-workspaces/${entry.name}/workspace-files`,
          fileCount: filesStats.fileCount,
          totalBytes: filesStats.totalBytes,
        });
      }

      const directMemory = countRegularFilesSafely(realWsDir, ["memory"]);
      const claudeMemory = countRegularFilesSafely(realWsDir, [".claude", "memory"]);
      const memFiles = directMemory.fileCount + claudeMemory.fileCount;
      if (memFiles > 0) {
        memoryTotalFiles += memFiles;
        memory.push({
          workspaceSlug: entry.name,
          workspaceName: wsName,
          relativePath:
            directMemory.fileCount > 0
              ? `agent-workspaces/${entry.name}/memory`
              : `agent-workspaces/${entry.name}/.claude/memory`,
          fileCount: memFiles,
          hasMemoryMd: directMemory.hasMemoryMd || claudeMemory.hasMemoryMd,
        });
      }

      const mcpPath = join(wsDir, "mcp.json");
      try {
        const mcpStat = lstatSync(mcpPath);
        if (!mcpStat.isSymbolicLink() && mcpStat.isFile() && mcpStat.size <= 1024 * 1024) {
          const parsedMcp: unknown = JSON.parse(readFileSync(mcpPath, "utf8"));
          if (isRecord(parsedMcp) && isRecord(parsedMcp.mcpServers)) {
            mcpServerCount += Object.keys(parsedMcp.mcpServers).length;
          } else if (isRecord(parsedMcp) && isRecord(parsedMcp.servers)) {
            mcpServerCount += Object.keys(parsedMcp.servers).length;
          }
        }
      } catch {}
    }
  }

  let automationCount = 0;
  const automationsRead = readContainedJsonFile(realSourceDir, "automations.json");
  if (automationsRead.status === "ok") {
    if (Array.isArray(automationsRead.data)) {
      automationCount = automationsRead.data.length;
    } else if (isRecord(automationsRead.data) && Array.isArray(automationsRead.data.automations)) {
      automationCount = automationsRead.data.automations.length;
    }
  }

  const checkRegularEntry = (name: string, kind: "file" | "dir"): boolean => {
    try {
      const info = lstatSync(join(realSourceDir, name));
      if (info.isSymbolicLink()) return false;
      return kind === "file" ? info.isFile() : info.isDirectory();
    } catch {
      return false;
    }
  };

  return {
    workspaceFiles,
    workspaceFilesTotalCount,
    workspaceFilesTotalBytes,
    memory,
    memoryTotalFiles,
    notMigratedAssets: {
      automationCount,
      mcpServerCount,
      hasPlanningDb: checkRegularEntry("planning.db", "file"),
      hasVault: checkRegularEntry("vault.json", "file") || checkRegularEntry("vault", "dir"),
    },
  };
}

function buildAttachmentVerificationSummary(
  conversations: ReadonlyArray<ParsedLegacyConversation>,
  totals: {
    readonly totalReferenced: number;
    readonly importableImages: number;
    readonly importableFiles: number;
  },
): LegacyAttachmentVerificationSummary {
  const MAX_ITEMS_PER_REASON = 50;
  const itemsByReason = new Map<LegacyAttachmentVerificationReason, LegacyAttachmentVerificationItem[]>();
  const countsByReason: Record<LegacyAttachmentVerificationReason, number> = {
    missing: 0,
    empty: 0,
    oversized: 0,
    symlink_blocked: 0,
    blocked_external: 0,
    remote_unloaded: 0,
    unreadable: 0,
  };

  for (const conv of conversations) {
    for (const entry of conv.entries) {
      if (entry.type !== "user_message" && entry.type !== "assistant_message") continue;
      for (const issue of entry.attachmentIssues) {
        countsByReason[issue.reason] += 1;
        const list = itemsByReason.get(issue.reason) ?? [];
        if (list.length < MAX_ITEMS_PER_REASON) {
          const safeFilename = sanitizeAttachmentDisplayName(issue.filename, "attachment");
          list.push({
            sessionKey: conv.sessionKey,
            sessionTitle: conv.title,
            filename: safeFilename,
            reason: issue.reason,
            detail: buildSafeAttachmentVerificationDetail(safeFilename, issue.reason),
          });
          itemsByReason.set(issue.reason, list);
        }
      }
    }
  }

  const reasonOrder: readonly LegacyAttachmentVerificationReason[] = [
    "blocked_external",
    "symlink_blocked",
    "missing",
    "oversized",
    "empty",
    "unreadable",
    "remote_unloaded",
  ];
  const groups: LegacyAttachmentVerificationGroup[] = [];
  for (const reason of reasonOrder) {
    const count = countsByReason[reason];
    if (count > 0) {
      groups.push({
        reason,
        count,
        items: itemsByReason.get(reason) ?? [],
      });
    }
  }

  return {
    totalReferenced: totals.totalReferenced,
    importableImages: totals.importableImages,
    importableFiles: totals.importableFiles,
    missing: countsByReason.missing,
    empty: countsByReason.empty,
    oversized: countsByReason.oversized,
    symlinkBlocked: countsByReason.symlink_blocked,
    blockedExternal: countsByReason.blocked_external,
    remoteUnloaded: countsByReason.remote_unloaded,
    unreadable: countsByReason.unreadable,
    groups,
  };
}

function sanitizeAttachmentDisplayName(rawName: string, fallback: string): string {
  const base = basename(rawName.replaceAll("\\", "/"))
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .trim()
    .slice(0, 120);
  return base.length > 0 ? base : fallback;
}

function buildSafeAttachmentVerificationDetail(
  safeFilename: string,
  reason: LegacyAttachmentVerificationReason,
): string {
  switch (reason) {
    case "blocked_external":
      return `附件「${safeFilename}」路径位于允许目录之外，已按安全策略跳过。`;
    case "symlink_blocked":
      return `附件「${safeFilename}」指向符号链接，已按安全策略跳过。`;
    case "missing":
      return `附件「${safeFilename}」在旧版目录中缺失，正文已保留。`;
    case "oversized":
      return `附件「${safeFilename}」超过大小上限，未复制，正文已保留。`;
    case "empty":
      return `附件「${safeFilename}」为空文件（0 字节），未复制，正文已保留。`;
    case "remote_unloaded":
      return `附件「${safeFilename}」为远程链接，未自动加载，已保留消息正文。`;
    case "unreadable":
      return `附件「${safeFilename}」读取校验失败，正文已保留。`;
  }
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
    readonly projectOverrides?: ReadonlyArray<LegacyProjectOverride> | undefined;
  }) => Effect.Effect<LegacyConversationPreviewResult, LegacyImportError>;
  readonly executeImport: (input: {
    readonly sourceDir: string;
    readonly label?: string | undefined;
    readonly includeChat?: boolean | undefined;
    readonly includeAgent?: boolean | undefined;
    readonly includeArchived?: boolean | undefined;
    readonly projectOverrides?: ReadonlyArray<LegacyProjectOverride> | undefined;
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
  const threadCommandExecutor = yield* ThreadCommandExecutor.ThreadCommandExecutor;
  const managedFolders = yield* ManagedProjectFolders.ManagedProjectFolders;
  const projectService = yield* ProjectService.ProjectService;
  const serverConfig = yield* ServerConfig.ServerConfig;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const artifactsService = Option.getOrUndefined(yield* Effect.serviceOption(XtworkArtifacts));
  let schemaEnsured = false;
  let importInFlight = false;
  const previewPlanSnapshots = new Map<string, PreviewPlanSnapshot>();

  const rememberPreviewPlan = (
    fingerprint: string,
    snapshot: PreviewPlanSnapshot,
  ) => {
    if (previewPlanSnapshots.has(fingerprint)) {
      previewPlanSnapshots.delete(fingerprint);
    }
    previewPlanSnapshots.set(fingerprint, snapshot);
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
    if (!colNames.has("source_workspace_id")) {
      yield* sql.unsafe(
        "ALTER TABLE xtwork_legacy_import_threads ADD COLUMN source_workspace_id TEXT",
      );
    }
    if (!colNames.has("source_workspace_name")) {
      yield* sql.unsafe(
        "ALTER TABLE xtwork_legacy_import_threads ADD COLUMN source_workspace_name TEXT",
      );
    }
    if (!colNames.has("source_workspace_root")) {
      yield* sql.unsafe(
        "ALTER TABLE xtwork_legacy_import_threads ADD COLUMN source_workspace_root TEXT",
      );
    }
    if (!colNames.has("target_project_id")) {
      yield* sql.unsafe(
        "ALTER TABLE xtwork_legacy_import_threads ADD COLUMN target_project_id TEXT",
      );
    }
    if (!colNames.has("project_sync_mode")) {
      yield* sql.unsafe(
        "ALTER TABLE xtwork_legacy_import_threads ADD COLUMN project_sync_mode TEXT",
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

  const readLedgerColumnNames = sql<{ readonly name: string }>`
    PRAGMA table_info(xtwork_legacy_import_threads)
  `.pipe(
    Effect.map((cols) => new Set(cols.map((col) => col.name))),
    Effect.mapError(
      () => new LegacyImportExecutionError({ message: "读取导入记录表结构失败，请稍后重试。" }),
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
      const colNames = yield* readLedgerColumnNames;
      const hasProjectSyncCols =
        colNames.has("source_workspace_id") &&
        colNames.has("source_workspace_name") &&
        colNames.has("source_workspace_root") &&
        colNames.has("target_project_id") &&
        colNames.has("project_sync_mode");
      if (hasProjectSyncCols) {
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
            source_workspace_id,
            source_workspace_name,
            source_workspace_root,
            target_project_id,
            project_sync_mode,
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
          NULL AS source_workspace_id,
          NULL AS source_workspace_name,
          NULL AS source_workspace_root,
          NULL AS target_project_id,
          NULL AS project_sync_mode,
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
    projectionStore.getThreadRecords(threadId, ["runs", "runtimeRequests"]).pipe(
      Effect.map((records) => ({
        exists: true as const,
        deleted: records.thread.deletedAt !== null,
        hasRuns: records.runs.length > 0,
        hasUnfinishedWork: threadHasUnfinishedWork(records),
        thread: records.thread,
      })),
      Effect.catchTags({
        ProjectionStoreThreadNotFoundError: () =>
          Effect.succeed({
            exists: false as const,
            deleted: false,
            hasRuns: false,
            hasUnfinishedWork: false,
            thread: null,
          }),
      }),
      Effect.mapError(
        () => new LegacyImportExecutionError({ message: "读取已有对话状态失败，请稍后重试。" }),
      ),
    );

  const collectScratchRootKeys = Effect.gen(function* () {
    const rawRoots =
      managedFolders.allScratchRoots !== undefined
        ? yield* managedFolders.allScratchRoots
        : Option.match(yield* managedFolders.scratchRoot, {
            onNone: () => [] as ReadonlyArray<string>,
            onSome: (root) => [root],
          });
    const keys = new Set<string>();
    for (const root of rawRoots) {
      const resolvedRoot = resolve(root);
      const normResolved = normalizeLegacyProjectPath(resolvedRoot);
      if (normResolved) keys.add(normResolved);
      const real = tryRealpathSync(resolvedRoot);
      if (real) {
        const normReal = normalizeLegacyProjectPath(real);
        if (normReal) keys.add(normReal);
      }
    }
    return [...keys];
  });

  const buildWorkspacePlans = Effect.fn("XtworkLegacyImport.buildWorkspacePlans")(function* (input: {
    readonly scopedWorkspaces: ReadonlyArray<ParsedLegacyWorkspace>;
    readonly overridesByWorkspaceId: ReadonlyMap<string, LegacyProjectOverride>;
    readonly legacySourceDir: string;
  }): Effect.fn.Return<
    {
      readonly plansByWorkspaceId: ReadonlyMap<string, ResolvedWorkspacePlan>;
      readonly scratchRootKeys: ReadonlyArray<string>;
      readonly legacySourceDirKey: string;
    },
    LegacyImportProjectTargetError | LegacyImportExecutionError
  > {
    const scratchRootKeys = yield* collectScratchRootKeys;
    const legacySourceDirKey = normalizeLegacyProjectPath(
      tryRealpathSync(input.legacySourceDir) ?? resolve(input.legacySourceDir),
    );
    const shells = yield* projectService.listShells().pipe(
      Effect.mapError(
        () => new LegacyImportExecutionError({ message: "读取已有项目列表失败，请稍后重试。" }),
      ),
    );

    const nonScratchById = new Map<
      string,
      {
        readonly projectId: ProjectId;
        readonly title: string;
        readonly workspaceRoot: string;
        readonly validation: SyncTargetDirectoryValidationResult;
      }
    >();
    const nonScratchByCanonicalKey = new Map<
      string,
      {
        readonly projectId: ProjectId;
        readonly title: string;
        readonly workspaceRoot: string;
        readonly realPath: string;
        readonly canonicalPathKey: string;
      }
    >();

    for (const shell of shells) {
      const isScratch = yield* managedFolders.isScratchProject(shell.id);
      if (isScratch) continue;
      const validation = validateSyncTargetProjectDirectory({
        rawPath: shell.workspaceRoot,
        scratchRootKeys,
        legacySourceDirKey,
      });
      nonScratchById.set(shell.id, {
        projectId: shell.id,
        title: shell.title,
        workspaceRoot: shell.workspaceRoot,
        validation,
      });
      if (validation.ok && !nonScratchByCanonicalKey.has(validation.canonicalPathKey)) {
        nonScratchByCanonicalKey.set(validation.canonicalPathKey, {
          projectId: shell.id,
          title: shell.title,
          workspaceRoot: validation.realPath,
          realPath: validation.realPath,
          canonicalPathKey: validation.canonicalPathKey,
        });
      }
    }

    const plansByWorkspaceId = new Map<string, ResolvedWorkspacePlan>();
    for (const ws of input.scopedWorkspaces) {
      const displayName = ws.name?.trim() || ws.slug?.trim() || ws.workspaceId;
      const managedFolderName = buildManagedImportedProjectFolderName(ws, displayName);
      const managedCheck = validateManagedImportedProjectLocation({
        baseDir: serverConfig.baseDir,
        folderName: managedFolderName,
        scratchRootKeys,
        legacySourceDirKey,
      });

      let suggestedMode: LegacyWorkspaceSyncMode;
      let suggestedMatch:
        | {
            readonly projectId: ProjectId;
            readonly title: string;
            readonly workspaceRoot: string;
            readonly canonicalPathKey: string;
          }
        | undefined;
      let suggestedTargetPath: string | undefined;
      let suggestedCanonicalKey: string | undefined;
      let conflictWarning: string | undefined;

      if (ws.rootKind === "local") {
        const localCheck = validateSyncTargetProjectDirectory({
          rawPath: ws.originalRootPath,
          scratchRootKeys,
          legacySourceDirKey,
        });
        if (localCheck.ok) {
          const existing = nonScratchByCanonicalKey.get(localCheck.canonicalPathKey);
          if (existing) {
            suggestedMode = "reuse_existing";
            suggestedMatch = existing;
            suggestedTargetPath = existing.workspaceRoot;
            suggestedCanonicalKey = existing.canonicalPathKey;
          } else {
            suggestedMode = "create_bound";
            suggestedTargetPath = localCheck.realPath;
            suggestedCanonicalKey = localCheck.canonicalPathKey;
          }
        } else {
          suggestedMode = "needs_rebind";
          if (
            localCheck.reason === "scratch_conflict" ||
            localCheck.reason === "legacy_source_conflict" ||
            localCheck.reason === "symlink_blocked"
          ) {
            conflictWarning = localCheck.error;
          }
        }
      } else {
        const originalCheck = ws.originalRootPath
          ? validateSyncTargetProjectDirectory({
              rawPath: ws.originalRootPath,
              scratchRootKeys,
              legacySourceDirKey,
            })
          : undefined;
        const existingByOriginal =
          originalCheck && originalCheck.ok
            ? nonScratchByCanonicalKey.get(originalCheck.canonicalPathKey)
            : undefined;
        const existingByManaged = managedCheck.ok
          ? nonScratchByCanonicalKey.get(managedCheck.canonicalPathKey)
          : undefined;
        if (existingByOriginal) {
          suggestedMode = "reuse_existing";
          suggestedMatch = existingByOriginal;
          suggestedTargetPath = existingByOriginal.workspaceRoot;
          suggestedCanonicalKey = existingByOriginal.canonicalPathKey;
        } else if (existingByManaged) {
          suggestedMode = "reuse_existing";
          suggestedMatch = existingByManaged;
          suggestedTargetPath = existingByManaged.workspaceRoot;
          suggestedCanonicalKey = existingByManaged.canonicalPathKey;
        } else if (!managedCheck.ok) {
          suggestedMode = "needs_rebind";
          conflictWarning = managedCheck.error;
        } else {
          suggestedMode = "managed_group";
          suggestedTargetPath = managedCheck.managedPath;
          suggestedCanonicalKey = managedCheck.canonicalPathKey;
        }
      }

      const override = input.overridesByWorkspaceId.get(ws.workspaceId);
      let effectiveMode: LegacyWorkspaceSyncMode = suggestedMode;
      let matchedExistingProject:
        | { readonly projectId: ProjectId; readonly title: string; readonly workspaceRoot: string }
        | undefined = suggestedMatch
        ? {
            projectId: suggestedMatch.projectId,
            title: suggestedMatch.title,
            workspaceRoot: suggestedMatch.workspaceRoot,
          }
        : undefined;
      let effectiveTitle = override?.projectTitle?.trim() || displayName;
      let effectiveTargetPath: string | undefined = suggestedTargetPath;
      let effectiveCanonicalKey: string | undefined = suggestedCanonicalKey;
      let effectiveConflict = conflictWarning;

      if (override && override.mode !== "auto") {
        if (override.mode === "keep_scratch") {
          effectiveMode = "keep_scratch";
          matchedExistingProject = undefined;
          effectiveTitle = displayName;
          effectiveTargetPath = undefined;
          effectiveCanonicalKey = undefined;
          effectiveConflict = undefined;
        } else if (override.mode === "managed_group") {
          if (!managedCheck.ok) {
            return yield* new LegacyImportProjectTargetError({
              message: managedCheck.error,
            });
          }
          const existingManaged = nonScratchByCanonicalKey.get(managedCheck.canonicalPathKey);
          if (existingManaged) {
            effectiveMode = "reuse_existing";
            matchedExistingProject = {
              projectId: existingManaged.projectId,
              title: existingManaged.title,
              workspaceRoot: existingManaged.workspaceRoot,
            };
            effectiveTitle = existingManaged.title;
            effectiveTargetPath = existingManaged.workspaceRoot;
            effectiveCanonicalKey = existingManaged.canonicalPathKey;
          } else {
            effectiveMode = "managed_group";
            matchedExistingProject = undefined;
            effectiveTitle = override.projectTitle?.trim() || displayName;
            effectiveTargetPath = managedCheck.managedPath;
            effectiveCanonicalKey = managedCheck.canonicalPathKey;
          }
          effectiveConflict = undefined;
        } else if (override.mode === "bind_path") {
          if (override.targetProjectId) {
            const targetProject = nonScratchById.get(override.targetProjectId);
            if (!targetProject) {
              return yield* new LegacyImportProjectTargetError({
                message: "所选目标项目不存在或为无项目工作区，请重新选择。",
              });
            }
            if (!targetProject.validation.ok) {
              return yield* new LegacyImportProjectTargetError({
                message: targetProject.validation.error,
              });
            }
            effectiveMode = "reuse_existing";
            matchedExistingProject = {
              projectId: targetProject.projectId,
              title: targetProject.title,
              workspaceRoot: targetProject.validation.realPath,
            };
            effectiveTitle = targetProject.title;
            effectiveTargetPath = targetProject.validation.realPath;
            effectiveCanonicalKey = targetProject.validation.canonicalPathKey;
            effectiveConflict = undefined;
          } else {
            const customCheck = validateSyncTargetProjectDirectory({
              rawPath: override.customPath,
              scratchRootKeys,
              legacySourceDirKey,
            });
            if (!customCheck.ok) {
              return yield* new LegacyImportProjectTargetError({
                message: customCheck.error,
              });
            }
            const existing = nonScratchByCanonicalKey.get(customCheck.canonicalPathKey);
            if (existing) {
              effectiveMode = "reuse_existing";
              matchedExistingProject = {
                projectId: existing.projectId,
                title: existing.title,
                workspaceRoot: existing.workspaceRoot,
              };
              effectiveTitle = existing.title;
              effectiveTargetPath = existing.workspaceRoot;
              effectiveCanonicalKey = existing.canonicalPathKey;
            } else {
              effectiveMode = "create_bound";
              matchedExistingProject = undefined;
              effectiveTitle = override.projectTitle?.trim() || displayName;
              effectiveTargetPath = customCheck.realPath;
              effectiveCanonicalKey = customCheck.canonicalPathKey;
            }
            effectiveConflict = undefined;
          }
        }
      } else if (suggestedMode === "reuse_existing" && suggestedMatch) {
        effectiveTitle = suggestedMatch.title;
        effectiveTargetPath = suggestedMatch.workspaceRoot;
        effectiveCanonicalKey = suggestedMatch.canonicalPathKey;
      }

      plansByWorkspaceId.set(ws.workspaceId, {
        workspace: ws,
        displayName,
        managedFolderName,
        matchedExistingProject,
        suggestedMode,
        effectiveMode,
        effectiveTitle,
        effectiveTargetPath,
        effectiveCanonicalKey,
        conflictWarning: effectiveConflict,
        overrideApplied: override !== undefined && override.mode !== "auto",
        overrideMode: override?.mode,
      });
    }

    return { plansByWorkspaceId, scratchRootKeys, legacySourceDirKey };
  });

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

  const shouldBackfillProjectAssignment = Effect.fn(
    "XtworkLegacyImport.shouldBackfillProjectAssignment",
  )(function* (
    conv: ParsedLegacyConversation,
    row: LedgerRow,
    state: {
      readonly exists: true;
      readonly deleted: boolean;
      readonly hasRuns: boolean;
      readonly hasUnfinishedWork: boolean;
      readonly thread: OrchestrationV2AppThread;
    },
    workspacePlan?: ResolvedWorkspacePlan,
  ): Effect.fn.Return<boolean, LegacyImportExecutionError> {
    if (conv.kind !== "agent" || !workspacePlan) {
      return false;
    }
    if (!isNonScratchWorkspaceMode(workspacePlan.effectiveMode)) {
      return false;
    }
    if (state.hasUnfinishedWork) {
      return false;
    }
    if (state.thread.runtimeMode !== IMPORTED_THREAD_SAFE_RUNTIME_MODE) {
      return false;
    }
    if (state.thread.worktreePath !== null) {
      return false;
    }
    if (row.project_sync_mode === "user_kept_scratch" && !workspacePlan.overrideApplied) {
      return false;
    }
    const isInScratch = yield* managedFolders.isScratchProject(state.thread.projectId);
    if (!isInScratch) {
      return false;
    }
    if (
      workspacePlan.matchedExistingProject &&
      state.thread.projectId === workspacePlan.matchedExistingProject.projectId
    ) {
      return false;
    }
    return true;
  });

  const classifyConversation = Effect.fn("XtworkLegacyImport.classifyConversation")(function* (
    conv: ParsedLegacyConversation,
    allowMissingTable: boolean,
    workspacePlan?: ResolvedWorkspacePlan,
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
            const canAssign = yield* shouldBackfillProjectAssignment(
              conv,
              row,
              state,
              workspacePlan,
            );
            return {
              action: canAssign ? ("assign_project" as const) : ("skip_existing" as const),
              existingThreadId: existingId,
              existingThreadProjectId: state.thread.projectId,
              existingThreadRuntimeMode: state.thread.runtimeMode,
              existingThreadWorktreePath: state.thread.worktreePath,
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
            const canAssign = yield* shouldBackfillProjectAssignment(
              conv,
              row,
              state,
              workspacePlan,
            );
            return {
              action: canAssign ? ("assign_project" as const) : ("skip_existing" as const),
              existingThreadId: existingId,
              existingThreadProjectId: state.thread.projectId,
              existingThreadRuntimeMode: state.thread.runtimeMode,
              existingThreadWorktreePath: state.thread.worktreePath,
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
          readonly hasUnfinishedWork: boolean;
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
              const canAssign = yield* shouldBackfillProjectAssignment(
                conv,
                row,
                state,
                workspacePlan,
              );
              return {
                action: canAssign ? ("assign_project" as const) : ("skip_existing" as const),
                existingThreadId: existingId,
                existingThreadProjectId: state.thread.projectId,
                existingThreadRuntimeMode: state.thread.runtimeMode,
                existingThreadWorktreePath: state.thread.worktreePath,
                ledgerRow: row,
                appendStartIndex: 0,
                reimportIndex: 0,
              };
            }
          }
          if (
            !state.hasRuns &&
            !state.hasUnfinishedWork &&
            isStrictPrefixExtension(prevFingerprints, conv.entryFingerprints)
          ) {
            return {
              action: "update" as const,
              existingThreadId: existingId,
              existingThreadProjectId: state.thread.projectId,
              existingThreadRuntimeMode: state.thread.runtimeMode,
              existingThreadWorktreePath: state.thread.worktreePath,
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
        existingThreadProjectId: activeSameOriginState.thread.projectId,
        existingThreadRuntimeMode: activeSameOriginState.thread.runtimeMode,
        existingThreadWorktreePath: activeSameOriginState.thread.worktreePath,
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
      const skillStats = yield* Effect.promise(() => quickCountLegacySkills(validated.realDir));
      const extraAssets = inspectLegacyWorkspaceAssetsSync(validated.realDir);
      if (!convInfo && !electronInfo && skillStats.totalCount === 0) continue;

      results.push({
        sourceDir: validated.realDir,
        label: candidate.label,
        sourceKind: candidate.sourceKind,
        hasConversations: convInfo?.hasConversations ?? false,
        hasAgentSessions: convInfo?.hasAgentSessions ?? false,
        chatConversationCount: convInfo?.chatConversationCount ?? 0,
        agentSessionCount: convInfo?.agentSessionCount ?? 0,
        skillCount: skillStats.totalCount,
        workspaceFilesCount: extraAssets.workspaceFilesTotalCount,
        memoryFileCount: extraAssets.memoryTotalFiles,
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

    const parsedOverrides = validateProjectOverridesInput(input.projectOverrides);
    if (!parsedOverrides.ok) {
      return yield* new LegacyImportProjectTargetError({ message: parsedOverrides.error });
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

    const referencedWorkspaceIds = new Set<string>();
    for (const conv of filteredConversations) {
      if (conv.kind === "agent" && conv.metadata.workspaceId) {
        referencedWorkspaceIds.add(conv.metadata.workspaceId);
      }
    }
    const scopedWorkspaces = inspected.workspaces.filter((ws) =>
      referencedWorkspaceIds.has(ws.workspaceId),
    );

    const { plansByWorkspaceId } = yield* buildWorkspacePlans({
      scopedWorkspaces,
      overridesByWorkspaceId: parsedOverrides.byWorkspaceId,
      legacySourceDir: inspected.sourceDir,
    });

    const sourceFp = computeSourcePreviewFingerprint({
      sourceDir: inspected.sourceDir,
      includeChat,
      includeAgent,
      includeArchived,
      indexDiagnostics: inspected.indexDiagnostics,
      scopedWorkspaces,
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
    let needsScratchWorkspace = false;

    const workspaceStats = new Map<
      string,
      {
        sessionCount: number;
        importCount: number;
        updateCount: number;
        assignProjectCount: number;
        skipExistingCount: number;
        archivedCount: number;
      }
    >();
    for (const ws of scopedWorkspaces) {
      workspaceStats.set(ws.workspaceId, {
        sessionCount: 0,
        importCount: 0,
        updateCount: 0,
        assignProjectCount: 0,
        skipExistingCount: 0,
        archivedCount: 0,
      });
    }

    const sessions: LegacySessionPreviewItem[] = [];
    const planEntries: Array<readonly [string, SessionPreviewTargetPlan]> = [];

    for (const conv of filteredConversations) {
      const workspacePlan =
        conv.kind === "agent" && conv.metadata.workspaceId
          ? plansByWorkspaceId.get(conv.metadata.workspaceId)
          : undefined;
      const classified = yield* classifyConversation(conv, true, workspacePlan);
      planEntries.push([conv.sessionKey, toSessionPreviewTargetPlan(classified, workspacePlan)]);

      const usesNonScratchTarget =
        workspacePlan !== undefined && isNonScratchWorkspaceMode(workspacePlan.effectiveMode);
      if (
        (classified.action === "import" || classified.action === "import_as_copy") &&
        !usesNonScratchTarget
      ) {
        needsScratchWorkspace = true;
      }

      if (workspacePlan) {
        const stats = workspaceStats.get(workspacePlan.workspace.workspaceId);
        if (stats) {
          stats.sessionCount += 1;
          if (classified.action === "import" || classified.action === "import_as_copy") {
            stats.importCount += 1;
          } else if (classified.action === "update") {
            stats.updateCount += 1;
          } else if (classified.action === "assign_project") {
            stats.assignProjectCount += 1;
          } else if (classified.action === "skip_existing") {
            stats.skipExistingCount += 1;
          }
          if (conv.metadata.archived) {
            stats.archivedCount += 1;
          }
        }
      }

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

      const targetProjectTitle = usesNonScratchTarget
        ? workspacePlan.effectiveTitle
        : "无项目工作区";

      sessions.push({
        sessionKey: conv.sessionKey,
        kind: conv.kind,
        sourceSessionId: conv.sourceSessionId,
        title: conv.title,
        action: classified.action,
        existingThreadId: classified.existingThreadId,
        workspaceId: conv.metadata.workspaceId,
        workspaceName: workspacePlan?.displayName ?? conv.metadata.workspaceName,
        targetProjectTitle,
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

    const workspaces: LegacyWorkspacePreviewGroup[] = scopedWorkspaces.map((ws) => {
      const plan = plansByWorkspaceId.get(ws.workspaceId)!;
      const stats = workspaceStats.get(ws.workspaceId)!;
      return {
        workspaceId: ws.workspaceId,
        name: plan.displayName,
        slug: ws.slug,
        rootKind: ws.rootKind,
        originalRootPath: ws.originalRootPath,
        rootStatus: ws.rootStatus,
        matchedExistingProject: plan.matchedExistingProject
          ? {
              projectId: plan.matchedExistingProject.projectId,
              title: plan.matchedExistingProject.title,
              workspaceRoot: plan.matchedExistingProject.workspaceRoot,
            }
          : undefined,
        suggestedMode: plan.suggestedMode,
        effectiveMode: plan.effectiveMode,
        effectiveTitle: plan.effectiveTitle,
        effectiveTargetPath: plan.effectiveTargetPath,
        conflictWarning: plan.conflictWarning,
        sessionCount: stats.sessionCount,
        importCount: stats.importCount,
        updateCount: stats.updateCount,
        assignProjectCount: stats.assignProjectCount,
        skipExistingCount: stats.skipExistingCount,
        archivedCount: stats.archivedCount,
      };
    });

    const projectPlanEntries = Array.from(plansByWorkspaceId.values(), toWorkspaceProjectTargetPlan);
    const projectPlansMap = new Map<string, WorkspaceProjectTargetPlan>(
      projectPlanEntries.map((entry) => [entry.workspaceId, entry] as const),
    );
    const targetFp = computeTargetPreviewFingerprint(planEntries, projectPlanEntries);
    const previewFingerprint = `${sourceFp}:${targetFp}`;
    rememberPreviewPlan(previewFingerprint, {
      sessions: new Map(planEntries),
      workspaces: projectPlansMap,
    });

    const [skillCounts, extraAssets] = yield* Effect.promise(async () => [
      await quickCountLegacySkills(inspected.sourceDir),
      inspectLegacyWorkspaceAssetsSync(inspected.sourceDir),
    ] as const);

    const attachmentVerification = buildAttachmentVerificationSummary(filteredConversations, {
      totalReferenced,
      importableImages,
      importableFiles,
    });

    const legacyAssetsSummary: LegacyAssetsSummary = {
      skills: skillCounts,
      workspaceFiles: extraAssets.workspaceFiles,
      workspaceFilesTotalCount: extraAssets.workspaceFilesTotalCount,
      workspaceFilesTotalBytes: extraAssets.workspaceFilesTotalBytes,
      memory: extraAssets.memory,
      memoryTotalFiles: extraAssets.memoryTotalFiles,
      notMigratedAssets: extraAssets.notMigratedAssets,
    };

    return {
      sourceDir: inspected.sourceDir,
      label: inspected.label,
      previewFingerprint,
      targetWorkspace,
      needsScratchWorkspace,
      workspaces,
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
      attachmentVerification,
      legacyAssetsSummary,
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

      const parsedOverrides = validateProjectOverridesInput(input.projectOverrides);
      if (!parsedOverrides.ok) {
        return yield* new LegacyImportProjectTargetError({ message: parsedOverrides.error });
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

      const referencedWorkspaceIds = new Set<string>();
      for (const conv of scopedByOptions) {
        if (conv.kind === "agent" && conv.metadata.workspaceId) {
          referencedWorkspaceIds.add(conv.metadata.workspaceId);
        }
      }
      const scopedWorkspaces = inspected.workspaces.filter((ws) =>
        referencedWorkspaceIds.has(ws.workspaceId),
      );

      const { plansByWorkspaceId, scratchRootKeys, legacySourceDirKey } =
        yield* buildWorkspacePlans({
          scopedWorkspaces,
          overridesByWorkspaceId: parsedOverrides.byWorkspaceId,
          legacySourceDir: inspected.sourceDir,
        });

      const liveSourceFp = computeSourcePreviewFingerprint({
        sourceDir: inspected.sourceDir,
        includeChat,
        includeAgent,
        includeArchived,
        indexDiagnostics: inspected.indexDiagnostics,
        scopedWorkspaces,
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
      const liveProjectPlanEntries = Array.from(
        plansByWorkspaceId.values(),
        toWorkspaceProjectTargetPlan,
      );
      const liveProjectPlansMap = new Map<string, WorkspaceProjectTargetPlan>(
        liveProjectPlanEntries.map((entry) => [entry.workspaceId, entry] as const),
      );

      if (input.retrySessionKeys !== undefined && savedPreviewPlan !== undefined) {
        for (const conv of targetConversations) {
          const wsPlan =
            conv.kind === "agent" && conv.metadata.workspaceId
              ? plansByWorkspaceId.get(conv.metadata.workspaceId)
              : undefined;
          const liveClassified = yield* classifyConversation(conv, true, wsPlan);
          const livePlan = toSessionPreviewTargetPlan(liveClassified, wsPlan);
          const expectedPlan = savedPreviewPlan.sessions.get(conv.sessionKey);
          if (!sameSessionPreviewTargetPlan(expectedPlan, livePlan)) {
            return yield* new LegacyImportPreviewDriftedError({
              message: "待重试对话的目标状态在预览后发生变化，已取消写入。请重新预览确认后再导入。",
            });
          }
          if (wsPlan) {
            const expectedWsPlan = savedPreviewPlan.workspaces.get(wsPlan.workspace.workspaceId);
            const liveWsPlan = liveProjectPlansMap.get(wsPlan.workspace.workspaceId);
            if (!sameWorkspaceProjectTargetPlan(expectedWsPlan, liveWsPlan)) {
              return yield* new LegacyImportPreviewDriftedError({
                message: "待重试对话的目标项目配置在预览后发生变化，已取消写入。请重新预览确认后再导入。",
              });
            }
          }
          expectedTargetPlanByKey.set(conv.sessionKey, livePlan);
        }
      } else {
        const livePlanEntries: Array<readonly [string, SessionPreviewTargetPlan]> = [];
        for (const conv of scopedByOptions) {
          const wsPlan =
            conv.kind === "agent" && conv.metadata.workspaceId
              ? plansByWorkspaceId.get(conv.metadata.workspaceId)
              : undefined;
          const liveClassified = yield* classifyConversation(conv, true, wsPlan);
          const livePlan = toSessionPreviewTargetPlan(liveClassified, wsPlan);
          livePlanEntries.push([conv.sessionKey, livePlan]);
          expectedTargetPlanByKey.set(conv.sessionKey, livePlan);
        }
        const liveTargetFp = computeTargetPreviewFingerprint(
          livePlanEntries,
          liveProjectPlanEntries,
        );
        if (liveTargetFp !== parsedExpectedFp.targetFp) {
          return yield* new LegacyImportPreviewDriftedError({
            message: "目标对话或项目状态在预览后发生变化，已取消写入。请重新预览确认后再导入。",
          });
        }
      }

      const needsScratch = targetConversations.some((conv) => {
        const expected = expectedTargetPlanByKey.get(conv.sessionKey);
        if (!expected) return false;
        if (expected.action !== "import" && expected.action !== "import_as_copy") return false;
        const wsPlan =
          conv.kind === "agent" && conv.metadata.workspaceId
            ? plansByWorkspaceId.get(conv.metadata.workspaceId)
            : undefined;
        return wsPlan === undefined || !isNonScratchWorkspaceMode(wsPlan.effectiveMode);
      });

      let cachedScratchProject: { readonly projectId: ProjectId; readonly title: string } | undefined;
      const ensureScratch = Effect.gen(function* () {
        if (cachedScratchProject) return cachedScratchProject;
        const ensured = yield* managedFolders.ensureScratchProject.pipe(
          Effect.mapError(
            () =>
              new LegacyImportTargetUnavailableError({
                message:
                  "无法准备「无项目工作区」，请先在通用设置中选择有效的无项目目录并检查访问权限。",
              }),
          ),
        );
        cachedScratchProject = { projectId: ensured.projectId, title: "无项目工作区" };
        return cachedScratchProject;
      });

      if (needsScratch) {
        yield* ensureScratch;
      }

      yield* ensureLedgerSchema.pipe(
        Effect.mapError(() => new LegacyImportExecutionError({ message: "初始化导入记录表失败。" })),
      );

      interface ResolvedTargetProject {
        readonly projectId: ProjectId;
        readonly title: string;
        readonly workspaceRoot?: string | undefined;
        readonly syncMode: string;
        readonly isScratch: boolean;
      }

      const resolvedProjectByCanonicalKey = new Map<string, ResolvedTargetProject>();
      const resolvedProjectByWorkspaceId = new Map<string, ResolvedTargetProject>();
      const failedProjectByWorkspaceId = new Map<string, string>();
      const syncedProjectMap = new Map<
        string,
        { readonly projectId: string; readonly title: string; readonly mode: string; sessionCount: number }
      >();

      const recordSyncedProject = (project: ResolvedTargetProject) => {
        if (project.isScratch) return;
        const existing = syncedProjectMap.get(project.projectId);
        if (existing) {
          existing.sessionCount += 1;
        } else {
          syncedProjectMap.set(project.projectId, {
            projectId: project.projectId,
            title: project.title,
            mode: project.syncMode,
            sessionCount: 1,
          });
        }
      };

      const allocateFreshProjectId = Effect.fn("XtworkLegacyImport.allocateFreshProjectId")(
        function* (canonicalKey: string) {
          let attempt = 0;
          while (true) {
            const candidate = deriveDeterministicImportedProjectId(
              attempt === 0 ? canonicalKey : `${canonicalKey}:r${attempt}`,
            );
            const existing = yield* projectService
              .getById(candidate, { includeDeleted: true })
              .pipe(
                Effect.mapError(
                  () => new LegacyImportExecutionError({ message: "检查目标项目标识失败。" }),
                ),
              );
            if (Option.isNone(existing)) return candidate;
            attempt += 1;
          }
        },
      );

      const ensureWorkspaceTargetProject = Effect.fn(
        "XtworkLegacyImport.ensureWorkspaceTargetProject",
      )(function* (
        plan: ResolvedWorkspacePlan,
      ): Effect.fn.Return<
        ResolvedTargetProject,
        LegacyImportExecutionError | LegacyImportPreviewDriftedError
      > {
        const cachedWs = resolvedProjectByWorkspaceId.get(plan.workspace.workspaceId);
        if (cachedWs) return cachedWs;
        const priorFailure = failedProjectByWorkspaceId.get(plan.workspace.workspaceId);
        if (priorFailure) {
          return yield* new LegacyImportExecutionError({ message: priorFailure });
        }

        const resolveAndCache = Effect.gen(function* () {
          if (plan.effectiveMode === "reuse_existing" && plan.matchedExistingProject) {
            const existing = yield* projectService
              .getById(plan.matchedExistingProject.projectId)
              .pipe(
                Effect.mapError(
                  () =>
                    new LegacyImportExecutionError({
                      message: `无法读取目标项目「${plan.effectiveTitle}」，请刷新预览后重试。`,
                    }),
                ),
              );
            if (Option.isNone(existing) || existing.value.deletedAt !== null) {
              return yield* new LegacyImportPreviewDriftedError({
                message: `目标项目「${plan.effectiveTitle}」在预览后已不存在，请刷新预览后重试。`,
              });
            }
            if (yield* managedFolders.isScratchProject(existing.value.id)) {
              return yield* new LegacyImportExecutionError({
                message: `目标项目「${plan.effectiveTitle}」为无项目工作区，无法作为同步项目复用。`,
              });
            }
            const validatedDir = validateSyncTargetProjectDirectory({
              rawPath: existing.value.workspaceRoot,
              scratchRootKeys,
              legacySourceDirKey,
            });
            if (!validatedDir.ok) {
              return yield* new LegacyImportExecutionError({
                message: validatedDir.error,
              });
            }
            if (
              plan.effectiveCanonicalKey &&
              validatedDir.canonicalPathKey !== plan.effectiveCanonicalKey
            ) {
              return yield* new LegacyImportPreviewDriftedError({
                message: `目标项目「${plan.effectiveTitle}」绑定目录在预览后发生变化，请刷新预览后重试。`,
              });
            }
            const resolved: ResolvedTargetProject = {
              projectId: existing.value.id,
              title: existing.value.title,
              workspaceRoot: validatedDir.realPath,
              syncMode: "bound_existing",
              isScratch: false,
            };
            if (plan.effectiveCanonicalKey) {
              resolvedProjectByCanonicalKey.set(plan.effectiveCanonicalKey, resolved);
            }
            resolvedProjectByCanonicalKey.set(validatedDir.canonicalPathKey, resolved);
            resolvedProjectByWorkspaceId.set(plan.workspace.workspaceId, resolved);
            return resolved;
          }

          if (plan.effectiveMode === "create_bound") {
            if (!plan.effectiveTargetPath || !plan.effectiveCanonicalKey) {
              return yield* new LegacyImportExecutionError({
                message: `项目「${plan.effectiveTitle}」缺少有效目标目录，请刷新预览后重试。`,
              });
            }
            const cachedCanonical = resolvedProjectByCanonicalKey.get(plan.effectiveCanonicalKey);
            if (cachedCanonical) {
              resolvedProjectByWorkspaceId.set(plan.workspace.workspaceId, cachedCanonical);
              return cachedCanonical;
            }
            const validatedDir = validateSyncTargetProjectDirectory({
              rawPath: plan.effectiveTargetPath,
              scratchRootKeys,
              legacySourceDirKey,
            });
            if (!validatedDir.ok) {
              return yield* new LegacyImportExecutionError({
                message: validatedDir.error,
              });
            }
            if (validatedDir.canonicalPathKey !== plan.effectiveCanonicalKey) {
              return yield* new LegacyImportPreviewDriftedError({
                message: `项目「${plan.effectiveTitle}」的目标目录在预览后发生变化，请刷新预览后重试。`,
              });
            }
            const cachedAfterProbe = resolvedProjectByCanonicalKey.get(
              validatedDir.canonicalPathKey,
            );
            if (cachedAfterProbe) {
              resolvedProjectByWorkspaceId.set(plan.workspace.workspaceId, cachedAfterProbe);
              return cachedAfterProbe;
            }
            const concurrentExisting = yield* projectService
              .getByWorkspaceRoot(validatedDir.realPath)
              .pipe(
                Effect.mapError(
                  () =>
                    new LegacyImportExecutionError({
                      message: `检查项目「${plan.effectiveTitle}」目标目录状态失败，请稍后重试。`,
                    }),
                ),
              );
            if (Option.isSome(concurrentExisting)) {
              return yield* new LegacyImportPreviewDriftedError({
                message: `目标目录在预览后已被项目「${concurrentExisting.value.title}」占用，已取消写入，请刷新预览确认后再导入。`,
              });
            }
            const projectId = yield* allocateFreshProjectId(validatedDir.canonicalPathKey);
            const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
            const commandId = CommandId.make(
              `legacy-import-proj:${projectId}:${sha256Hex(`${nowMs}:${plan.workspace.workspaceId}`).slice(0, 8)}`,
            );
            const created = yield* projectService
              .create({
                commandId,
                projectId,
                title: plan.effectiveTitle,
                workspaceRoot: validatedDir.realPath,
              })
              .pipe(
                Effect.mapError((error) =>
                  error._tag === "ProjectConflictError"
                    ? new LegacyImportPreviewDriftedError({
                        message: `目标目录在预览后已被其他项目绑定，已取消写入，请刷新预览确认后再导入。`,
                      })
                    : new LegacyImportExecutionError({
                        message: `无法为「${plan.effectiveTitle}」创建项目，请检查目标目录权限或是否与仓库配置冲突。`,
                      }),
                ),
              );
            if (yield* managedFolders.isScratchProject(created.id)) {
              return yield* new LegacyImportExecutionError({
                message: `项目「${plan.effectiveTitle}」的目标目录命中无项目工作区，已拒绝绑定。`,
              });
            }
            const syncMode =
              plan.overrideMode === "bind_path" ? "rebound" : "created_project";
            const resolved: ResolvedTargetProject = {
              projectId: created.id,
              title: created.title,
              workspaceRoot: created.workspaceRoot,
              syncMode,
              isScratch: false,
            };
            resolvedProjectByCanonicalKey.set(validatedDir.canonicalPathKey, resolved);
            resolvedProjectByCanonicalKey.set(plan.effectiveCanonicalKey, resolved);
            resolvedProjectByWorkspaceId.set(plan.workspace.workspaceId, resolved);
            return resolved;
          }

          if (plan.effectiveMode === "managed_group") {
            if (!plan.effectiveTargetPath || !plan.effectiveCanonicalKey) {
              return yield* new LegacyImportExecutionError({
                message: `无法计算项目「${plan.effectiveTitle}」的托管分组目录。`,
              });
            }
            const cachedCanonical = resolvedProjectByCanonicalKey.get(plan.effectiveCanonicalKey);
            if (cachedCanonical) {
              resolvedProjectByWorkspaceId.set(plan.workspace.workspaceId, cachedCanonical);
              return cachedCanonical;
            }
            const ensuredDir = ensureManagedImportedProjectDirectory({
              baseDir: serverConfig.baseDir,
              folderName: plan.managedFolderName,
              scratchRootKeys,
              legacySourceDirKey,
            });
            if (!ensuredDir.ok) {
              return yield* new LegacyImportExecutionError({
                message: ensuredDir.error,
              });
            }
            const cleanupUnboundManagedDir = () =>
              projectService.getByWorkspaceRoot(ensuredDir.realPath).pipe(
                Effect.option,
                Effect.tap((existing) =>
                  Option.isSome(existing) && Option.isNone(existing.value)
                    ? Effect.sync(() => ensuredDir.cleanup())
                    : Effect.void,
                ),
                Effect.asVoid,
              );
            if (ensuredDir.canonicalPathKey !== plan.effectiveCanonicalKey) {
              yield* cleanupUnboundManagedDir();
              return yield* new LegacyImportPreviewDriftedError({
                message: `托管分组「${plan.effectiveTitle}」的目录在预览后发生变化，请刷新预览后重试。`,
              });
            }
            const concurrentExisting = yield* projectService
              .getByWorkspaceRoot(ensuredDir.realPath)
              .pipe(
                Effect.mapError(
                  () =>
                    new LegacyImportExecutionError({
                      message: `检查托管分组「${plan.effectiveTitle}」目录状态失败，请稍后重试。`,
                    }),
                ),
              );
            if (Option.isSome(concurrentExisting)) {
              return yield* new LegacyImportPreviewDriftedError({
                message: `托管分组目录在预览后已被项目「${concurrentExisting.value.title}」占用，已取消写入，请刷新预览确认后再导入。`,
              });
            }
            const projectId = yield* allocateFreshProjectId(ensuredDir.canonicalPathKey);
            const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
            const commandId = CommandId.make(
              `legacy-import-managed:${projectId}:${sha256Hex(`${nowMs}:${plan.workspace.workspaceId}`).slice(0, 8)}`,
            );
            const created = yield* projectService
              .create({
                commandId,
                projectId,
                title: plan.effectiveTitle,
                workspaceRoot: ensuredDir.realPath,
              })
              .pipe(
                Effect.tapError((error) =>
                  error._tag === "ProjectConflictError"
                    ? Effect.void
                    : cleanupUnboundManagedDir(),
                ),
                Effect.mapError((error) =>
                  error._tag === "ProjectConflictError"
                    ? new LegacyImportPreviewDriftedError({
                        message: `托管分组目录在预览后已被其他项目占用，已取消写入，请刷新预览确认后再导入。`,
                      })
                    : new LegacyImportExecutionError({
                        message: `无法创建托管分组项目「${plan.effectiveTitle}」，请检查存储目录权限。`,
                      }),
                ),
              );
            if (yield* managedFolders.isScratchProject(created.id)) {
              yield* cleanupUnboundManagedDir();
              return yield* new LegacyImportExecutionError({
                message: `托管分组「${plan.effectiveTitle}」与无项目工作区冲突，已拒绝绑定。`,
              });
            }
            const resolved: ResolvedTargetProject = {
              projectId: created.id,
              title: created.title,
              workspaceRoot: created.workspaceRoot,
              syncMode: "managed_group",
              isScratch: false,
            };
            resolvedProjectByCanonicalKey.set(ensuredDir.canonicalPathKey, resolved);
            resolvedProjectByCanonicalKey.set(plan.effectiveCanonicalKey, resolved);
            resolvedProjectByWorkspaceId.set(plan.workspace.workspaceId, resolved);
            return resolved;
          }

          return yield* new LegacyImportExecutionError({
            message: `项目「${plan.effectiveTitle}」当前同步模式不支持创建项目。`,
          });
        });

        return yield* resolveAndCache.pipe(
          Effect.tapError((error) =>
            Schema.is(LegacyImportPreviewDriftedError)(error)
              ? Effect.void
              : Effect.sync(() => {
                  failedProjectByWorkspaceId.set(plan.workspace.workspaceId, error.message);
                }),
          ),
        );
      });

      const orderedConversations = sortSessionsParentsFirst(targetConversations);
      const { selection: modelSelection } = yield* resolveSafeModelSelection;
      const resolvedAgentThreadIds = new Map<string, ThreadId>();
      const resolvedAgentRootIds = new Map<string, ThreadId>();

      const outcomes: LegacySessionImportOutcome[] = [];
      let imported = 0;
      let updated = 0;
      let importedAsCopy = 0;
      let projectAssigned = 0;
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
        const workspacePlan =
          conv.kind === "agent" && conv.metadata.workspaceId
            ? plansByWorkspaceId.get(conv.metadata.workspaceId)
            : undefined;

        const sessionOutcome = yield* Effect.gen(function* () {
          const classified = yield* classifyConversation(conv, false, workspacePlan);
          const expectedPlan = expectedTargetPlanByKey.get(conv.sessionKey);
          if (
            !sameSessionPreviewTargetPlan(
              expectedPlan,
              toSessionPreviewTargetPlan(classified, workspacePlan),
            )
          ) {
            return yield* new LegacyImportPreviewDriftedError({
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
            if (
              workspacePlan?.overrideApplied &&
              workspacePlan.effectiveMode === "keep_scratch" &&
              classified.ledgerRow !== undefined &&
              classified.ledgerRow.project_sync_mode !== "user_kept_scratch"
            ) {
              const keepThreadId = classified.existingThreadId;
              const keepLedgerKey = classified.ledgerRow.ledger_key;
              const keepNowIso = DateTime.formatIso(yield* DateTime.now);
              yield* threadCommandExecutor.withLock(
                keepThreadId,
                Effect.gen(function* () {
                  const liveState = yield* inspectExistingThreadState(keepThreadId);
                  if (!liveState.exists || liveState.deleted) {
                    return;
                  }
                  const stillInScratch = yield* managedFolders.isScratchProject(
                    liveState.thread.projectId,
                  );
                  if (!stillInScratch) {
                    return;
                  }
                  yield* sql`
                    UPDATE xtwork_legacy_import_threads
                    SET
                      source_workspace_id = COALESCE(${workspacePlan.workspace.workspaceId}, source_workspace_id),
                      source_workspace_name = COALESCE(${workspacePlan.displayName}, source_workspace_name),
                      source_workspace_root = COALESCE(${workspacePlan.workspace.originalRootPath ?? null}, source_workspace_root),
                      target_project_id = ${liveState.thread.projectId},
                      project_sync_mode = ${"user_kept_scratch"},
                      updated_at = ${keepNowIso}
                    WHERE ledger_key = ${keepLedgerKey}
                  `;
                }),
              );
            }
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

          if (
            classified.action === "assign_project" &&
            classified.existingThreadId !== undefined &&
            classified.ledgerRow !== undefined &&
            workspacePlan !== undefined
          ) {
            const targetThreadId = classified.existingThreadId;
            const ledgerKey = classified.ledgerRow.ledger_key;
            const expectedHash = classified.ledgerRow.content_hash;
            const expectedThreadProjectId = expectedPlan?.existingThreadProjectId ?? null;
            const expectedThreadRuntimeMode = expectedPlan?.existingThreadRuntimeMode ?? null;
            const expectedThreadWorktreePath = expectedPlan?.existingThreadWorktreePath ?? null;

            const preAssignState = yield* inspectExistingThreadState(targetThreadId);
            if (!preAssignState.exists || preAssignState.deleted) {
              return yield* new LegacyImportPreviewDriftedError({
                message: "目标对话已被删除，已取消项目归属补全，请刷新预览。",
              });
            }
            if (preAssignState.hasUnfinishedWork) {
              return yield* new LegacyImportPreviewDriftedError({
                message: "目标对话正在执行中或存在待处理请求，暂不调整其项目归属，请等待结束后刷新预览。",
              });
            }
            if (
              preAssignState.thread.runtimeMode !== IMPORTED_THREAD_SAFE_RUNTIME_MODE ||
              (expectedThreadRuntimeMode !== null &&
                preAssignState.thread.runtimeMode !== expectedThreadRuntimeMode) ||
              preAssignState.thread.worktreePath !== null ||
              preAssignState.thread.worktreePath !== expectedThreadWorktreePath ||
              (expectedThreadProjectId !== null &&
                preAssignState.thread.projectId !== expectedThreadProjectId) ||
              !(yield* managedFolders.isScratchProject(preAssignState.thread.projectId))
            ) {
              return yield* new LegacyImportPreviewDriftedError({
                message: "目标对话的权限模式、工作树或归属在预览后发生变化，已保留当前设置，请刷新预览。",
              });
            }

            const assignedProject = yield* ensureWorkspaceTargetProject(workspacePlan);
            const nowAt = yield* DateTime.now;
            const nowIso = DateTime.formatIso(nowAt);

            yield* threadCommandExecutor.withLock(
              targetThreadId,
              Effect.gen(function* () {
                const reassignment = yield* eventSink.withProviderBatch(
                  Effect.gen(function* () {
                    const currentLedgerRows = yield* sql<{
                      readonly content_hash: string;
                      readonly status: string;
                    }>`
                      SELECT content_hash, status
                      FROM xtwork_legacy_import_threads
                      WHERE ledger_key = ${ledgerKey}
                      LIMIT 1
                    `;
                    const currentLedger = currentLedgerRows[0];
                    if (
                      !currentLedger ||
                      (currentLedger.status !== "completed" &&
                        currentLedger.status !== "partial") ||
                      currentLedger.content_hash !== expectedHash
                    ) {
                      return yield* new LegacyImportPreviewDriftedError({
                        message:
                          "目标对话导入记录在补全期间发生变化，已取消归属更新，请刷新预览后重试。",
                      });
                    }

                    const liveState = yield* inspectExistingThreadState(targetThreadId);
                    if (!liveState.exists || liveState.deleted) {
                      return yield* new LegacyImportPreviewDriftedError({
                        message: "目标对话已被删除，已取消项目归属补全，请刷新预览。",
                      });
                    }
                    if (liveState.hasUnfinishedWork) {
                      return yield* new LegacyImportPreviewDriftedError({
                        message:
                          "目标对话正在执行中或存在待处理请求，暂不调整其项目归属，请等待结束后刷新预览。",
                      });
                    }
                    if (
                      liveState.thread.runtimeMode !== IMPORTED_THREAD_SAFE_RUNTIME_MODE ||
                      (expectedThreadRuntimeMode !== null &&
                        liveState.thread.runtimeMode !== expectedThreadRuntimeMode) ||
                      liveState.thread.worktreePath !== null ||
                      liveState.thread.worktreePath !== expectedThreadWorktreePath
                    ) {
                      return yield* new LegacyImportPreviewDriftedError({
                        message:
                          "目标对话的权限模式或工作树在预览后发生变化，已保留当前设置，请刷新预览。",
                      });
                    }
                    const stillInScratch = yield* managedFolders.isScratchProject(
                      liveState.thread.projectId,
                    );
                    if (
                      !stillInScratch ||
                      (expectedThreadProjectId !== null &&
                        liveState.thread.projectId !== expectedThreadProjectId)
                    ) {
                      return yield* new LegacyImportPreviewDriftedError({
                        message: "目标对话归属在预览后发生变化，已保留当前归属，请刷新预览。",
                      });
                    }

                    const prevProjectId = liveState.thread.projectId;
                    const updatedThread: OrchestrationV2AppThread = {
                      ...liveState.thread,
                      projectId: assignedProject.projectId,
                    };
                    yield* eventSink.write({
                      events: [
                        {
                          id: EventId.make(
                            `${IMPORT_EVENT_PREFIX}:assign-project:${targetThreadId}:${assignedProject.projectId}:${sha256Hex(`${nowIso}:${ledgerKey}`).slice(0, 8)}`,
                          ),
                          type: "thread.metadata-updated",
                          threadId: targetThreadId,
                          providerInstanceId: liveState.thread.providerInstanceId,
                          occurredAt: nowAt,
                          payload: updatedThread,
                        },
                      ],
                    });

                    let persistedArtifacts: ReadonlyArray<ArtifactRecord> | undefined;
                    if (artifactsService !== undefined) {
                      persistedArtifacts = yield* artifactsService
                        .persistThreadProjectReassignment({
                          threadId: targetThreadId,
                          fromProjectId: prevProjectId,
                          toProjectId: assignedProject.projectId,
                        })
                        .pipe(
                          Effect.mapError(
                            () =>
                              new LegacyImportExecutionError({
                                message: "同步更新对话关联产物项目归属失败，请重试。",
                              }),
                          ),
                        );
                    } else {
                      const artifactsTableRows = yield* sql<{ readonly name: string }>`
                        SELECT name
                        FROM sqlite_master
                        WHERE type = ${"table"}
                          AND name = ${"xtwork_artifacts"}
                        LIMIT 1
                      `;
                      if (artifactsTableRows.length > 0) {
                        const pendingArtifactRows = yield* sql<{ readonly artifact_id: string }>`
                          SELECT artifact_id
                          FROM xtwork_artifacts
                          WHERE thread_id = ${targetThreadId}
                            AND (project_id = ${prevProjectId} OR project_id IS NULL)
                            AND deleted_at IS NULL
                          LIMIT 1
                        `;
                        if (pendingArtifactRows.length > 0) {
                          return yield* new LegacyImportExecutionError({
                            message: "产物服务不可用，无法安全迁移对话关联产物归属，请稍后重试。",
                          });
                        }
                      }
                    }

                    yield* sql`
                      UPDATE xtwork_legacy_import_threads
                      SET
                        source_workspace_id = ${workspacePlan.workspace.workspaceId},
                        source_workspace_name = ${workspacePlan.displayName},
                        source_workspace_root = ${workspacePlan.workspace.originalRootPath ?? null},
                        target_project_id = ${assignedProject.projectId},
                        project_sync_mode = ${assignedProject.syncMode},
                        updated_at = ${nowIso}
                      WHERE ledger_key = ${ledgerKey}
                    `;
                    return { prevProjectId, persistedArtifacts };
                  }),
                );

                if (artifactsService !== undefined) {
                  yield* artifactsService.syncReassignedThreadProject({
                    threadId: targetThreadId,
                    fromProjectId: reassignment.prevProjectId,
                    toProjectId: assignedProject.projectId,
                    toWorkspaceRoot: assignedProject.workspaceRoot,
                    persistedRecords: reassignment.persistedArtifacts,
                  });
                }
              }),
            );

            recordSyncedProject(assignedProject);
            if (conv.kind === "agent") {
              resolvedAgentThreadIds.set(conv.sourceSessionId, targetThreadId);
              resolvedAgentRootIds.set(conv.sourceSessionId, targetThreadId);
            }

            return {
              sessionKey: conv.sessionKey,
              kind: conv.kind,
              sourceSessionId: conv.sourceSessionId,
              title: conv.title,
              status: "project_assigned" as const,
              threadId: targetThreadId,
              projectId: assignedProject.projectId,
              projectTitle: assignedProject.title,
              archived: conv.metadata.archived,
              pinned: conv.metadata.pinned && !conv.metadata.archived,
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

          let sessionTargetProject: ResolvedTargetProject;
          if (isUpdate) {
            targetThreadId = classified.existingThreadId!;
            ledgerKey = classified.ledgerRow!.ledger_key;
            const existingState = yield* inspectExistingThreadState(targetThreadId);
            if (!existingState.exists || existingState.deleted) {
              return yield* new LegacyImportPreviewDriftedError({
                message: "目标对话在写入前已被删除，已取消原地追加，请刷新预览后重试。",
              });
            }
            if (
              existingState.hasRuns ||
              existingState.hasUnfinishedWork ||
              (expectedPlan?.existingThreadProjectId !== null &&
                expectedPlan?.existingThreadProjectId !== undefined &&
                existingState.thread.projectId !== expectedPlan.existingThreadProjectId) ||
              (expectedPlan?.existingThreadRuntimeMode !== null &&
                expectedPlan?.existingThreadRuntimeMode !== undefined &&
                existingState.thread.runtimeMode !== expectedPlan.existingThreadRuntimeMode) ||
              (expectedPlan !== undefined &&
                existingState.thread.worktreePath !== expectedPlan.existingThreadWorktreePath)
            ) {
              return yield* new LegacyImportPreviewDriftedError({
                message: "目标对话状态或归属在预览后发生变化，已取消原地追加，请刷新预览后重试。",
              });
            }
            const existingProjectId = existingState.thread.projectId;
            const existingIsScratch = yield* managedFolders.isScratchProject(existingProjectId);
            const existingProjectInfo = existingIsScratch
              ? undefined
              : Option.getOrUndefined(
                  yield* projectService
                    .getById(existingProjectId)
                    .pipe(Effect.orElseSucceed(() => Option.none())),
                );
            sessionTargetProject = {
              projectId: existingProjectId,
              title: existingIsScratch
                ? "无项目工作区"
                : (existingProjectInfo?.title ?? "无项目工作区"),
              syncMode:
                existingIsScratch && workspacePlan?.effectiveMode === "keep_scratch"
                  ? "user_kept_scratch"
                  : (classified.ledgerRow!.project_sync_mode ?? "scratch_default"),
              isScratch: existingIsScratch,
            };
          } else {
            if (workspacePlan && isNonScratchWorkspaceMode(workspacePlan.effectiveMode)) {
              sessionTargetProject = yield* ensureWorkspaceTargetProject(workspacePlan);
            } else {
              const scratch = yield* ensureScratch;
              sessionTargetProject = {
                projectId: scratch.projectId,
                title: scratch.title,
                syncMode:
                  workspacePlan?.effectiveMode === "keep_scratch"
                    ? "user_kept_scratch"
                    : "scratch_default",
                isScratch: true,
              };
            }
          }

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
          if (sessionTargetProject.isScratch && conv.kind === "agent" && conv.metadata.workspaceName) {
            const cleanWorkspaceTag = sanitizeLegacyProjectTagName(conv.metadata.workspaceName);
            if (cleanWorkspaceTag) {
              tags.push(`原项目:${cleanWorkspaceTag}`);
            }
          }
          const finalTitle = isCopy ? `${conv.title}（补充导入）` : conv.title;

          const allEvents: OrchestrationV2DomainEvent[] = [];
          if (!isUpdate) {
            const appThread: OrchestrationV2AppThread = {
              createdBy: "system",
              creationSource: "server",
              id: targetThreadId,
              projectId: sessionTargetProject.projectId,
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
          const sourceWorkspaceId = conv.metadata.workspaceId ?? null;
          const sourceWorkspaceName =
            workspacePlan?.displayName ?? conv.metadata.workspaceName ?? null;
          const sourceWorkspaceRoot =
            workspacePlan?.workspace.originalRootPath ??
            conv.metadata.workspaceProjectRootPath ??
            conv.metadata.workspaceProjectFilesRootPath ??
            null;

          const commitBatch = eventSink.withProviderBatch(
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
                  return yield* new LegacyImportPreviewDriftedError({
                    message: "目标对话导入记录在写入期间发生变化，已取消原地追加并回滚，请刷新预览后重试。",
                  });
                }
                const liveUpdateState = yield* inspectExistingThreadState(targetThreadId);
                if (!liveUpdateState.exists || liveUpdateState.deleted) {
                  return yield* new LegacyImportPreviewDriftedError({
                    message: "目标对话在写入期间已被删除或变更，已取消原地追加并回滚，请刷新预览后重试。",
                  });
                }
                if (liveUpdateState.hasRuns || liveUpdateState.hasUnfinishedWork) {
                  return yield* new LegacyImportPreviewDriftedError({
                    message: "目标对话在写入期间已有新续聊或活跃任务，已取消原地追加并回滚，请刷新预览后重新导入。",
                  });
                }
                if (
                  (expectedPlan?.existingThreadProjectId !== null &&
                    expectedPlan?.existingThreadProjectId !== undefined &&
                    liveUpdateState.thread.projectId !== expectedPlan.existingThreadProjectId) ||
                  (expectedPlan?.existingThreadRuntimeMode !== null &&
                    expectedPlan?.existingThreadRuntimeMode !== undefined &&
                    liveUpdateState.thread.runtimeMode !== expectedPlan.existingThreadRuntimeMode) ||
                  (expectedPlan !== undefined &&
                    liveUpdateState.thread.worktreePath !== expectedPlan.existingThreadWorktreePath)
                ) {
                  return yield* new LegacyImportPreviewDriftedError({
                    message: "目标对话归属或设置已在预览后变化，已取消原地追加并回滚，请刷新预览后重试。",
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
                  source_workspace_id,
                  source_workspace_name,
                  source_workspace_root,
                  target_project_id,
                  project_sync_mode,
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
                  ${sourceWorkspaceId},
                  ${sourceWorkspaceName},
                  ${sourceWorkspaceRoot},
                  ${sessionTargetProject.projectId},
                  ${sessionTargetProject.syncMode},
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
                  source_workspace_id = COALESCE(excluded.source_workspace_id, source_workspace_id),
                  source_workspace_name = COALESCE(excluded.source_workspace_name, source_workspace_name),
                  source_workspace_root = COALESCE(excluded.source_workspace_root, source_workspace_root),
                  target_project_id = COALESCE(target_project_id, excluded.target_project_id),
                  project_sync_mode = CASE
                    WHEN excluded.project_sync_mode = ${"user_kept_scratch"} THEN excluded.project_sync_mode
                    ELSE COALESCE(project_sync_mode, excluded.project_sync_mode)
                  END,
                  updated_at = excluded.updated_at
              `;
            }),
          );

          yield* commitBatch;

          if (!isUpdate) {
            recordSyncedProject(sessionTargetProject);
          }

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
            projectId: sessionTargetProject.projectId,
            projectTitle: sessionTargetProject.title,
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
            if (Schema.is(LegacyImportPreviewDriftedError)(error)) {
              return Effect.fail(error);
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
        } else if (sessionOutcome.status === "project_assigned") {
          projectAssigned += 1;
        } else if (sessionOutcome.status === "skipped_existing") {
          skippedExisting += 1;
        } else if (sessionOutcome.status === "skipped_empty") {
          skippedEmpty += 1;
        } else {
          failed += 1;
        }
        yield* Effect.yieldNow;
      }

      const syncedProjects: ReadonlyArray<LegacySyncedProjectSummary> = Array.from(
        syncedProjectMap.values(),
      );
      const primaryTarget = cachedScratchProject
        ? cachedScratchProject
        : syncedProjects[0]
          ? { projectId: syncedProjects[0].projectId, title: syncedProjects[0].title }
          : yield* ensureScratch.pipe(
              Effect.orElseSucceed(() => ({ projectId: "", title: "无项目工作区" })),
            );

      return {
        sourceDir: inspected.sourceDir,
        label: inspected.label,
        targetProjectId: primaryTarget.projectId,
        targetProjectTitle: primaryTarget.title,
        syncedProjects,
        indexDiagnostics: inspected.indexDiagnostics,
        summary: {
          total: outcomes.length,
          imported,
          updated,
          importedAsCopy,
          projectAssigned,
          projectsSynced: syncedProjects.length,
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

export const layer = Layer.effect(XtworkLegacyConversationImporter, make).pipe(
  Layer.provide(ThreadCommandExecutor.layer),
);
