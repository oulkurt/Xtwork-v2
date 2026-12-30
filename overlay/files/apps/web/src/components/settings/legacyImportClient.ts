import * as desktopAuth from "../../environments/primary/desktopAuth";
import { formatXtworkError } from "../xtwork/xtworkErrorMessages";

export type LegacyConversationKind = "chat" | "agent";

export interface LegacyIndexDiagnostic {
  readonly kind: LegacyConversationKind | "workspace";
  readonly code: "missing_index" | "corrupted_index" | "unreadable_directory" | "symlink_blocked";
  readonly message: string;
}

export interface UnifiedLegacySourceSummary {
  readonly sourceDir: string;
  readonly label: string;
  readonly sourceKind: "xiaotong-work" | "xiaotong-work-dev" | "custom";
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
  readonly planningDbErrorCode?: string | undefined;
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

export interface LegacyAttachmentStats {
  readonly totalReferenced: number;
  readonly importableImages: number;
  readonly importableFiles: number;
  readonly missing: number;
  readonly blockedExternal: number;
  readonly oversized: number;
}

export type LegacyAttachmentVerificationReason =
  | "missing"
  | "blocked_external"
  | "symlink_blocked"
  | "oversized"
  | "empty"
  | "remote_unloaded"
  | "unreadable";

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

export type LegacyProjectRootStatus =
  | "available"
  | "missing"
  | "not_directory"
  | "unavailable"
  | "symlink_blocked"
  | "unset";

export type LegacyWorkspaceRootKind = "local" | "managed" | "unset";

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
  readonly assignableProject?: number | undefined;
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
  readonly needsScratchWorkspace?: boolean | undefined;
  readonly workspaces?: ReadonlyArray<LegacyWorkspacePreviewGroup> | undefined;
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
  readonly syncedProjects?: ReadonlyArray<LegacySyncedProjectSummary> | undefined;
  readonly indexDiagnostics: ReadonlyArray<LegacyIndexDiagnostic>;
  readonly summary: {
    readonly total: number;
    readonly imported: number;
    readonly updated: number;
    readonly importedAsCopy: number;
    readonly projectAssigned?: number | undefined;
    readonly projectsSynced?: number | undefined;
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

export function isLegacyImportDriftedError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { readonly code?: unknown }).code === "preview_drifted"
  );
}

async function postLegacyImportRequest(
  url: string,
  body: unknown,
  token: string,
  signal?: AbortSignal,
): Promise<Response> {
  const headers = new Headers({
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
  });
  try {
    return await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      ...(signal ? { signal } : {}),
    });
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") {
      throw error;
    }
    throw Object.assign(
      new Error(formatXtworkError(error, { fallback: "无法连接本机导入服务，请稍后重试。" })),
      { status: 0 },
    );
  }
}

async function requestLegacyImportJson<T>(
  url: string,
  body: unknown,
  signal?: AbortSignal,
): Promise<T> {
  const token = await desktopAuth.readDesktopPrimaryBearerToken();
  if (!token) {
    throw Object.assign(new Error("请先连接本机桌面服务后再执行旧版数据导入。"), { status: 401 });
  }
  let response = await postLegacyImportRequest(url, body, token, signal);
  if (
    response.status === 401 &&
    typeof desktopAuth.refreshDesktopPrimaryBearerToken === "function"
  ) {
    const refreshedToken = await desktopAuth.refreshDesktopPrimaryBearerToken(token);
    if (refreshedToken) {
      response = await postLegacyImportRequest(url, body, refreshedToken, signal);
    }
  }
  const payload = (await response.json().catch(() => null)) as {
    readonly error?: string;
    readonly code?: string;
  } | null;
  if (!response.ok) {
    const message = payload?.error ?? `旧版导入请求失败（HTTP ${response.status}）`;
    throw Object.assign(new Error(message), {
      status: response.status,
      code: payload?.code,
    });
  }
  return payload as T;
}

export async function detectLegacyImportSources(
  options?: {
    readonly includeDefaultPaths?: boolean | undefined;
    readonly customDir?: string | undefined;
    readonly includeCalendarAndVault?: boolean | undefined;
  },
  signal?: AbortSignal,
): Promise<ReadonlyArray<UnifiedLegacySourceSummary>> {
  const response = await requestLegacyImportJson<{
    readonly sources?: ReadonlyArray<UnifiedLegacySourceSummary>;
  }>(
    "/api/xtwork/legacy-import/sources",
    {
      includeDefaultPaths: options?.includeDefaultPaths ?? true,
      ...(options?.customDir ? { customDir: options.customDir } : {}),
      ...(options?.includeCalendarAndVault !== undefined
        ? { includeCalendarAndVault: options.includeCalendarAndVault }
        : {}),
    },
    signal,
  );
  return Array.isArray(response.sources) ? response.sources : [];
}

export async function previewLegacyConversationSource(
  input: {
    readonly sourceDir: string;
    readonly label?: string | undefined;
    readonly includeChat?: boolean | undefined;
    readonly includeAgent?: boolean | undefined;
    readonly includeArchived?: boolean | undefined;
    readonly projectOverrides?: ReadonlyArray<LegacyProjectOverride> | undefined;
  },
  signal?: AbortSignal,
): Promise<LegacyConversationPreviewResult> {
  return requestLegacyImportJson<LegacyConversationPreviewResult>(
    "/api/xtwork/legacy-import/preview",
    input,
    signal,
  );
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

const LEGACY_THREAD_ID_PATTERN = /^legacy-(?:chat|agent)-/;

export function isXtworkLegacyThreadId(threadId: string | null | undefined): boolean {
  return typeof threadId === "string" && LEGACY_THREAD_ID_PATTERN.test(threadId);
}

export async function fetchLegacyThreadContinuationPolicy(
  threadId: string,
  signal?: AbortSignal,
): Promise<LegacyThreadContinuationPolicyView> {
  return requestLegacyImportJson<LegacyThreadContinuationPolicyView>(
    "/api/xtwork/legacy-import/thread-policy",
    { threadId },
    signal,
  );
}

export async function executeLegacyConversationImport(
  input: {
    readonly sourceDir: string;
    readonly label?: string | undefined;
    readonly includeChat?: boolean | undefined;
    readonly includeAgent?: boolean | undefined;
    readonly includeArchived?: boolean | undefined;
    readonly projectOverrides?: ReadonlyArray<LegacyProjectOverride> | undefined;
    readonly expectedPreviewFingerprint: string;
    readonly retrySessionKeys?: ReadonlyArray<string> | undefined;
  },
  signal?: AbortSignal,
): Promise<LegacyConversationImportResult> {
  return requestLegacyImportJson<LegacyConversationImportResult>(
    "/api/xtwork/legacy-import/execute",
    input,
    signal,
  );
}
