import { statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import {
  PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
  isProviderSendTurnSupportedImageMimeType,
} from "@t3tools/contracts";
import {
  DEFAULT_LEGACY_XIAOTONG_SOURCES,
  type DefaultLegacySourceKind,
} from "./legacyDefaultSources.ts";
import {
  asNonEmptyString,
  clampSafeTimestampMs,
  extractAgentAttachmentRelativeSegments,
  extractChatAttachmentRelativeSegments,
  isRecord,
  isSafeLegacyId,
  listCandidateSessionAttachmentRoots,
  listSafeConversationAttachmentRoots,
  listSafeJsonlIds,
  parseSafeTimestamp,
  probeLegacyProjectDirectory,
  readContainedJsonFile,
  resolveContainedRegularFile,
  resolveFileAttachmentAcrossRoots,
  sha256BufferHex,
  sha256Hex,
  streamJsonlRecords,
  validateLegacySourceDir,
  type LegacyAttachmentIssue,
  type LegacyProjectRootStatus,
  type LegacyResolvedAttachment,
} from "./legacySourceSecurity.ts";

export { isSafeLegacyId, validateLegacySourceDir };
export type { LegacyAttachmentIssue, LegacyResolvedAttachment };

export type LegacyConversationKind = "chat" | "agent";

export interface LegacyIndexDiagnostic {
  readonly kind: LegacyConversationKind | "workspace";
  readonly code: "missing_index" | "corrupted_index" | "unreadable_directory" | "symlink_blocked";
  readonly message: string;
}

export interface LegacyAttachmentStats {
  readonly totalReferenced: number;
  readonly importableImages: number;
  readonly importableFiles: number;
  readonly missing: number;
  readonly blockedExternal: number;
  readonly oversized: number;
}

export type LegacyParsedTurnEntry =
  | {
      readonly entryKey: string;
      readonly type: "user_message";
      readonly createdAtMs: number;
      readonly text: string;
      readonly attachments: ReadonlyArray<LegacyResolvedAttachment>;
      readonly attachmentIssues: ReadonlyArray<LegacyAttachmentIssue>;
      readonly chatMessageIndex?: number | undefined;
    }
  | {
      readonly entryKey: string;
      readonly type: "assistant_message";
      readonly createdAtMs: number;
      readonly text: string;
      readonly stopped?: boolean | undefined;
      readonly model?: string | undefined;
      readonly attachments: ReadonlyArray<LegacyResolvedAttachment>;
      readonly attachmentIssues: ReadonlyArray<LegacyAttachmentIssue>;
      readonly chatMessageIndex?: number | undefined;
    }
  | {
      readonly entryKey: string;
      readonly type: "reasoning";
      readonly createdAtMs: number;
      readonly text: string;
    }
  | {
      readonly entryKey: string;
      readonly type: "tool_call";
      readonly createdAtMs: number;
      readonly toolCallId: string;
      readonly toolName: string;
      readonly input: unknown;
      readonly output?: unknown | undefined;
      readonly isError: boolean;
    }
  | {
      readonly entryKey: string;
      readonly type: "system_notice";
      readonly createdAtMs: number;
      readonly message: string;
      readonly level: "info" | "warning" | "error";
    }
  | {
      readonly entryKey: string;
      readonly type: "error";
      readonly createdAtMs: number;
      readonly message: string;
      readonly code?: string | undefined;
    }
  | {
      readonly entryKey: string;
      readonly type: "compaction";
      readonly createdAtMs: number;
      readonly status: "completed" | "failed";
      readonly summary?: string | undefined;
      readonly afterTokenCount?: number | undefined;
    };

export type LegacyContinuationRule =
  | { readonly mode: "all" }
  | { readonly mode: "none" }
  | { readonly mode: "from_entry"; readonly firstIncludedEntryKey: string };

export interface LegacyEntryFingerprint {
  readonly entryKey: string;
  readonly entryHash: string;
}

export interface LegacySessionMetadata {
  readonly pinned: boolean;
  readonly archived: boolean;
  readonly starred: boolean;
  readonly isDraft: boolean;
  readonly modelId?: string | undefined;
  readonly channelId?: string | undefined;
  readonly workspaceId?: string | undefined;
  readonly workspaceName?: string | undefined;
  readonly workspaceSlug?: string | undefined;
  readonly workspaceProjectRootPath?: string | undefined;
  readonly workspaceProjectFilesRootPath?: string | undefined;
  readonly parentSessionId?: string | undefined;
  readonly rootSessionId?: string | undefined;
  readonly sourceDelegationId?: string | undefined;
  readonly delegationRole?: string | undefined;
  readonly delegationStatus?: string | undefined;
  readonly delegationGoal?: string | undefined;
  readonly explorationParentSessionId?: string | undefined;
  readonly explorationSourceLabel?: string | undefined;
  readonly sourceAutomationId?: string | undefined;
  readonly hasContextDivider: boolean;
  readonly contextLength?: number | "infinite" | undefined;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
}

export interface ParsedLegacyConversation {
  readonly sessionKey: string;
  readonly kind: LegacyConversationKind;
  readonly sourceSessionId: string;
  readonly title: string;
  readonly orphaned: boolean;
  readonly missingRecordFile: boolean;
  readonly rawLineCount: number;
  readonly corruptedLineCount: number;
  readonly messageCount: number;
  readonly empty: boolean;
  readonly unreadable: boolean;
  readonly unreadableReason?: string | undefined;
  readonly originFingerprint: string;
  readonly contentHash: string;
  readonly entryFingerprints: ReadonlyArray<LegacyEntryFingerprint>;
  readonly metadata: LegacySessionMetadata;
  readonly entries: ReadonlyArray<LegacyParsedTurnEntry>;
  readonly continuationRule: LegacyContinuationRule;
  readonly attachmentStats: LegacyAttachmentStats;
  readonly warnings: ReadonlyArray<string>;
}

export interface LegacySourceCandidate {
  readonly sourceDir: string;
  readonly label: string;
  readonly sourceKind: DefaultLegacySourceKind | "custom";
  readonly hasConversations: boolean;
  readonly hasAgentSessions: boolean;
  readonly chatConversationCount: number;
  readonly agentSessionCount: number;
  readonly indexDiagnostics: ReadonlyArray<LegacyIndexDiagnostic>;
}

export type LegacyWorkspaceRootKind = "local" | "managed" | "unset";

export interface ParsedLegacyWorkspace {
  readonly workspaceId: string;
  readonly name?: string | undefined;
  readonly slug?: string | undefined;
  readonly projectRootPath?: string | undefined;
  readonly projectFilesRootPath?: string | undefined;
  readonly rootKind: LegacyWorkspaceRootKind;
  readonly originalRootPath?: string | undefined;
  readonly rootStatus: LegacyProjectRootStatus;
  readonly resolvedRealPath?: string | undefined;
  readonly canonicalPathKey?: string | undefined;
  readonly createdAtMs?: number | undefined;
  readonly updatedAtMs?: number | undefined;
}

export interface InspectedLegacyConversationSource {
  readonly sourceDir: string;
  readonly label: string;
  readonly sourceFingerprint: string;
  readonly indexDiagnostics: ReadonlyArray<LegacyIndexDiagnostic>;
  readonly workspaces: ReadonlyArray<ParsedLegacyWorkspace>;
  readonly conversations: ReadonlyArray<ParsedLegacyConversation>;
}

const SCHEDULED_RUN_MARKER = "<!--PROMA_SCHEDULED_RUN-->";
const THINK_OPEN_TAG = "<think>";
const THINK_CLOSE_TAG = "</think>";

const ALLOWED_NON_CONTENT_SDK_TYPES = new Set<string>([
  "result",
  "tool_progress",
  "tool_use_summary",
  "prompt_suggestion",
  "stream_event",
  "rate_limit_event",
  "auth_status",
  "queue-operation",
  "file-history-snapshot",
  "summary",
]);

const KNOWN_SDK_BLOCK_TYPES = new Set<string>([
  "text",
  "thinking",
  "redacted_thinking",
  "tool_use",
  "server_tool_use",
  "tool_result",
  "web_search_tool_result",
  "image",
  "document",
]);

interface RawChatAttachmentMeta {
  readonly id?: string | undefined;
  readonly filename: string;
  readonly mediaType?: string | undefined;
  readonly localPath: string;
  readonly size?: number | undefined;
}

interface RawChatMessage {
  readonly id: string;
  readonly role: "user" | "assistant" | "system";
  readonly content: string;
  readonly createdAt: number;
  readonly model?: string | undefined;
  readonly reasoning?: string | undefined;
  readonly stopped?: boolean | undefined;
  readonly error?: string | undefined;
  readonly attachments?: ReadonlyArray<RawChatAttachmentMeta> | undefined;
  readonly toolActivities?: ReadonlyArray<{
    readonly toolCallId: string;
    readonly toolName: string;
    readonly type: "start" | "result";
    readonly result?: string | undefined;
    readonly isError?: boolean | undefined;
    readonly input?: unknown;
  }> | undefined;
}

function parseRawChatMessage(
  record: Record<string, unknown>,
  fallbackIndex: number,
  fallbackTimeMs: number,
): { readonly message: RawChatMessage | null; readonly invalidTimestamp: boolean } {
  const role = record.role;
  if (role !== "user" && role !== "assistant" && role !== "system") {
    return { message: null, invalidTimestamp: false };
  }
  const hasContent = typeof record.content === "string";
  const hasError = typeof record.error === "string" && record.error.trim().length > 0;
  const hasReasoning = typeof record.reasoning === "string" && record.reasoning.trim().length > 0;
  const hasTools = Array.isArray(record.toolActivities) && record.toolActivities.length > 0;
  const hasAttachments = Array.isArray(record.attachments) && record.attachments.length > 0;
  if (!hasContent && !hasError && !hasReasoning && !hasTools && !hasAttachments) {
    return { message: null, invalidTimestamp: false };
  }
  const id = asNonEmptyString(record.id) ?? `msg-${fallbackIndex}`;
  const tsParsed = parseSafeTimestamp(record.createdAt);
  const createdAt = tsParsed.status === "ok" ? tsParsed.ms : clampSafeTimestampMs(fallbackTimeMs);
  const attachments = Array.isArray(record.attachments)
    ? record.attachments.flatMap((item) => {
        if (!isRecord(item)) return [];
        const filename = asNonEmptyString(item.filename);
        const localPath = asNonEmptyString(item.localPath);
        if (!filename || !localPath) return [];
        return [
          {
            id: asNonEmptyString(item.id),
            filename,
            mediaType: asNonEmptyString(item.mediaType),
            localPath,
            size: typeof item.size === "number" && Number.isFinite(item.size) ? item.size : undefined,
          },
        ];
      })
    : undefined;
  const toolActivities = Array.isArray(record.toolActivities)
    ? record.toolActivities.flatMap((item) => {
        if (!isRecord(item)) return [];
        const toolCallId = asNonEmptyString(item.toolCallId);
        const toolName = asNonEmptyString(item.toolName);
        const type: "start" | "result" | undefined =
          item.type === "start" ? "start" : item.type === "result" ? "result" : undefined;
        if (!toolCallId || !toolName || !type) return [];
        return [
          {
            toolCallId,
            toolName,
            type,
            result: typeof item.result === "string" ? item.result : undefined,
            isError: item.isError === true,
            input: item.input,
          },
        ];
      })
    : undefined;
  return {
    invalidTimestamp: tsParsed.status === "invalid",
    message: {
      id,
      role,
      content: typeof record.content === "string" ? record.content : "",
      createdAt,
      model: asNonEmptyString(record.model),
      reasoning: typeof record.reasoning === "string" ? record.reasoning : undefined,
      stopped: record.stopped === true,
      error: typeof record.error === "string" ? record.error : undefined,
      attachments,
      toolActivities,
    },
  };
}

export type ChatContinuationComputation =
  | { readonly mode: "all" }
  | {
      readonly mode: "none";
      readonly reason:
        | "context_length_zero"
        | "after_last_divider_empty"
        | "unlocatable_divider"
        | "corrupted_dividers"
        | "invalid_context_length"
        | "orphaned_unknown_boundary";
    }
  | { readonly mode: "from_index"; readonly index: number };

export function computeLegacyChatContinuationMessageIndex(
  messages: ReadonlyArray<Pick<RawChatMessage, "id" | "role" | "content" | "attachments">>,
  rawContextDividers?: unknown,
  rawContextLength?: unknown,
  options?: { readonly orphaned?: boolean | undefined },
): ChatContinuationComputation {
  if (options?.orphaned === true) {
    return { mode: "none", reason: "orphaned_unknown_boundary" };
  }

  let effectiveContextLength: number | "infinite" | undefined;
  if (rawContextLength !== undefined) {
    if (rawContextLength === "infinite") {
      effectiveContextLength = "infinite";
    } else if (
      typeof rawContextLength === "number" &&
      Number.isFinite(rawContextLength) &&
      rawContextLength >= 0
    ) {
      effectiveContextLength = Math.floor(rawContextLength);
    } else {
      return { mode: "none", reason: "invalid_context_length" };
    }
  }

  let afterDividerStart = 0;
  let restricted = false;

  if (rawContextDividers !== undefined) {
    if (!Array.isArray(rawContextDividers)) {
      return { mode: "none", reason: "corrupted_dividers" };
    }
    if (rawContextDividers.length > 0) {
      for (const entry of rawContextDividers) {
        if (typeof entry !== "string" || entry.trim().length === 0) {
          return { mode: "none", reason: "corrupted_dividers" };
        }
      }
      const lastDividerId = rawContextDividers[rawContextDividers.length - 1] as string;
      let dividerPos = -1;
      for (let idx = messages.length - 1; idx >= 0; idx -= 1) {
        if (messages[idx]!.id === lastDividerId) {
          dividerPos = idx;
          break;
        }
      }
      if (dividerPos < 0) {
        return { mode: "none", reason: "unlocatable_divider" };
      }
      afterDividerStart = dividerPos + 1;
      restricted = true;
    }
  }

  const candidateIndexed = messages
    .map((message, index) => ({ message, index }))
    .slice(afterDividerStart)
    .filter(
      ({ message }) =>
        !(
          message.role === "assistant" &&
          message.content.trim().length === 0 &&
          (message.attachments?.length ?? 0) === 0
        ),
    );

  if (effectiveContextLength === 0) {
    return { mode: "none", reason: "context_length_zero" };
  }

  let filtered = candidateIndexed;
  if (typeof effectiveContextLength === "number" && effectiveContextLength > 0) {
    const collected: Array<{
      readonly message: Pick<RawChatMessage, "id" | "role" | "content" | "attachments">;
      readonly index: number;
    }> = [];
    let roundCount = 0;
    for (let i = filtered.length - 1; i >= 0; i -= 1) {
      const current = filtered[i]!;
      collected.unshift(current);
      if (current.message.role === "user") {
        roundCount += 1;
        if (roundCount >= effectiveContextLength) break;
      }
    }
    if (collected.length < filtered.length) {
      restricted = true;
    }
    filtered = collected;
  }

  if (!restricted) {
    return { mode: "all" };
  }
  if (filtered.length === 0) {
    return { mode: "none", reason: "after_last_divider_empty" };
  }
  return { mode: "from_index", index: filtered[0]!.index };
}

function formatNeutralLegacyChatTitle(createdAtMs: number, fallbackId: string): string {
  const datePart = new Date(clampSafeTimestampMs(createdAtMs)).toISOString().slice(0, 10);
  const shortTag = sha256Hex(fallbackId).slice(0, 6);
  return `旧版对话 ${datePart} · ${shortTag}`;
}

function summarizeTitleFromEntries(
  entries: ReadonlyArray<LegacyParsedTurnEntry>,
  fallbackId: string,
): string {
  const firstUser = entries.find((entry) => entry.type === "user_message" && entry.text.trim().length > 0);
  if (firstUser && firstUser.type === "user_message") {
    const compact = firstUser.text.replace(/\s+/g, " ").trim();
    if (compact.length > 0) {
      return compact.length > 48 ? `${compact.slice(0, 48)}…` : compact;
    }
  }
  return `未命名对话 (${fallbackId.slice(0, 8)})`;
}

function accumulateAttachmentStats(entries: ReadonlyArray<LegacyParsedTurnEntry>): LegacyAttachmentStats {
  let importableImages = 0;
  let importableFiles = 0;
  let missing = 0;
  let blockedExternal = 0;
  let oversized = 0;

  for (const entry of entries) {
    if (entry.type !== "user_message" && entry.type !== "assistant_message") continue;
    for (const att of entry.attachments) {
      if (att.isImage) importableImages += 1;
      else importableFiles += 1;
    }
    for (const issue of entry.attachmentIssues) {
      if (
        issue.reason === "missing" ||
        issue.reason === "remote_unloaded" ||
        issue.reason === "unreadable"
      ) {
        missing += 1;
      } else if (issue.reason === "blocked_external" || issue.reason === "symlink_blocked") {
        blockedExternal += 1;
      } else if (issue.reason === "oversized" || issue.reason === "empty") {
        oversized += 1;
      }
    }
  }

  return {
    totalReferenced: importableImages + importableFiles + missing + blockedExternal + oversized,
    importableImages,
    importableFiles,
    missing,
    blockedExternal,
    oversized,
  };
}

function computeEntryContentHash(entry: LegacyParsedTurnEntry): string {
  let payload: unknown;
  switch (entry.type) {
    case "user_message":
      payload = [
        entry.type,
        entry.createdAtMs,
        entry.text,
        entry.attachments.map((att) => [
          att.filename,
          att.mimeType,
          att.sizeBytes,
          att.contentSha256,
          att.stableHint,
        ]),
        entry.attachmentIssues.map((issue) => [issue.filename, issue.reason]),
      ];
      break;
    case "assistant_message":
      payload = [
        entry.type,
        entry.createdAtMs,
        entry.text,
        entry.stopped === true,
        entry.attachments.map((att) => [
          att.filename,
          att.mimeType,
          att.sizeBytes,
          att.contentSha256,
          att.stableHint,
        ]),
        entry.attachmentIssues.map((issue) => [issue.filename, issue.reason]),
      ];
      break;
    case "reasoning":
      payload = [entry.type, entry.createdAtMs, entry.text];
      break;
    case "tool_call":
      payload = [
        entry.type,
        entry.toolCallId,
        entry.toolName,
        entry.isError,
        entry.input ?? null,
        entry.output ?? null,
      ];
      break;
    case "system_notice":
      payload = [entry.type, entry.level, entry.message];
      break;
    case "error":
      payload = [entry.type, entry.code ?? "", entry.message];
      break;
    case "compaction":
      payload = [entry.type, entry.status, entry.summary ?? "", entry.afterTokenCount ?? null];
      break;
  }
  return sha256Hex(JSON.stringify(payload)).slice(0, 24);
}

function computeFingerprints(input: {
  readonly kind: LegacyConversationKind;
  readonly sourceSessionId: string;
  readonly createdAtMs: number;
  readonly entries: ReadonlyArray<LegacyParsedTurnEntry>;
  readonly corruptedLineCount: number;
  readonly title: string;
  readonly archived: boolean;
  readonly pinned: boolean;
  readonly starred: boolean;
  readonly continuationRule: LegacyContinuationRule;
}): {
  readonly originFingerprint: string;
  readonly contentHash: string;
  readonly entryFingerprints: ReadonlyArray<LegacyEntryFingerprint>;
} {
  const firstAnchor = input.entries.find(
    (entry) => entry.type === "user_message" || entry.type === "assistant_message",
  );
  const originPayload =
    firstAnchor !== undefined &&
    (firstAnchor.type === "user_message" || firstAnchor.type === "assistant_message")
      ? JSON.stringify([
          input.kind,
          input.sourceSessionId,
          firstAnchor.type,
          firstAnchor.createdAtMs,
          firstAnchor.text.slice(0, 512),
        ])
      : JSON.stringify([input.kind, input.sourceSessionId, "empty", input.createdAtMs, input.title]);
  const originFingerprint = sha256Hex(originPayload).slice(0, 24);

  const entryFingerprints: LegacyEntryFingerprint[] = [];
  for (const entry of input.entries) {
    if (entry.entryKey === "legacy:meta-notice") continue;
    entryFingerprints.push({
      entryKey: entry.entryKey,
      entryHash: computeEntryContentHash(entry),
    });
  }

  const contentHash = sha256Hex(
    JSON.stringify({
      kind: input.kind,
      sourceSessionId: input.sourceSessionId,
      title: input.title,
      archived: input.archived,
      pinned: input.pinned,
      starred: input.starred,
      corruptedLineCount: input.corruptedLineCount,
      continuationRule: input.continuationRule,
      entryFingerprints,
    }),
  ).slice(0, 32);

  return { originFingerprint, contentHash, entryFingerprints };
}

function buildMetadataNotice(input: {
  readonly kind: LegacyConversationKind;
  readonly orphaned: boolean;
  readonly metadata: LegacySessionMetadata;
  readonly corruptedLineCount: number;
  readonly attachmentStats: LegacyAttachmentStats;
}): string {
  const parts: string[] = [
    input.kind === "chat" ? "导入自旧版普通对话" : "导入自旧版 Agent 会话",
  ];
  if (input.orphaned) {
    parts.push("（原索引缺失，已按会话文件恢复）");
  }
  if (input.metadata.workspaceName) {
    parts.push(`原工作区：${input.metadata.workspaceName}（未自动信任或授权旧目录）`);
  }
  if (input.metadata.modelId) {
    parts.push(`原记录模型：${input.metadata.modelId}`);
  }
  if (input.metadata.explorationParentSessionId) {
    parts.push(
      input.metadata.explorationSourceLabel
        ? `探索分支来源：${input.metadata.explorationSourceLabel}`
        : `探索分支自会话 ${input.metadata.explorationParentSessionId}`,
    );
  }
  if (input.metadata.parentSessionId) {
    const detail = [
      input.metadata.delegationRole ? `角色 ${input.metadata.delegationRole}` : null,
      input.metadata.delegationStatus ? `原状态 ${input.metadata.delegationStatus}` : null,
      input.metadata.delegationGoal ? `目标：${input.metadata.delegationGoal}` : null,
    ]
      .filter((item): item is string => item !== null)
      .join("，");
    parts.push(
      detail
        ? `委派子会话（父会话 ${input.metadata.parentSessionId}，${detail}）`
        : `子会话（父会话 ${input.metadata.parentSessionId}）`,
    );
  }
  if (input.metadata.sourceAutomationId) {
    parts.push("原由旧版定时任务生成（仅保留历史记录，定时任务本身未迁移）");
  }
  if (input.corruptedLineCount > 0) {
    parts.push(`跳过 ${input.corruptedLineCount} 行损坏记录`);
  }
  if (input.attachmentStats.missing > 0) {
    parts.push(`${input.attachmentStats.missing} 个附件在旧目录中缺失`);
  }
  if (input.attachmentStats.blockedExternal > 0) {
    parts.push(`${input.attachmentStats.blockedExternal} 个外部路径附件未自动读取`);
  }
  if (input.attachmentStats.oversized > 0) {
    parts.push(`${input.attachmentStats.oversized} 个附件超限或为空未复制`);
  }
  parts.push("历史工具调用与思考仅作只读展示，不会重新执行。");
  return parts.join(" · ");
}

function extractCrossPlatformSafeFilename(rawName: string, fallback: string): string {
  const base = basename(rawName.replaceAll("\\", "/"))
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .trim()
    .slice(0, 120);
  return base.length > 0 ? base : fallback;
}

async function resolveChatMessageAttachments(input: {
  readonly conversationId: string;
  readonly msgId: string;
  readonly roleTag: "user" | "assistant";
  readonly attachments: ReadonlyArray<RawChatAttachmentMeta> | undefined;
  readonly attachmentRoots: ReadonlyArray<string>;
}): Promise<{
  readonly resolvedAttachments: ReadonlyArray<LegacyResolvedAttachment>;
  readonly attachmentIssues: ReadonlyArray<LegacyAttachmentIssue>;
}> {
  const resolvedAttachments: LegacyResolvedAttachment[] = [];
  const attachmentIssues: LegacyAttachmentIssue[] = [];
  for (let aIdx = 0; aIdx < (input.attachments ?? []).length; aIdx += 1) {
    const att = input.attachments![aIdx]!;
    const extracted = extractChatAttachmentRelativeSegments(input.conversationId, att.localPath);
    if ("blockedExternal" in extracted) {
      const safeName = extractCrossPlatformSafeFilename(att.filename, "attachment");
      attachmentIssues.push({
        filename: safeName,
        reason: "blocked_external",
        detail: `附件「${safeName}」路径位于当前对话附件目录之外，已按安全策略跳过。`,
      });
      continue;
    }
    const resolved = await resolveFileAttachmentAcrossRoots({
      roots: input.attachmentRoots,
      segments: extracted.segments,
      filename: att.filename,
      providedMimeType: att.mediaType,
      stableHint: `${input.roleTag}:${input.msgId}:${aIdx}:${extracted.segments.join("/")}`,
    });
    if (resolved.attachment) resolvedAttachments.push(resolved.attachment);
    if (resolved.issue) attachmentIssues.push(resolved.issue);
  }
  return { resolvedAttachments, attachmentIssues };
}

async function parseChatConversation(input: {
  readonly realSourceDir: string;
  readonly conversationId: string;
  readonly indexMeta?: Record<string, unknown> | undefined;
  readonly orphaned: boolean;
}): Promise<ParsedLegacyConversation> {
  const warnings: string[] = [];
  const fileCheck = resolveContainedRegularFile(input.realSourceDir, [
    "conversations",
    `${input.conversationId}.jsonl`,
  ]);
  const fallbackNowMs = clampSafeTimestampMs(Date.now());
  const metaCreatedParsed = parseSafeTimestamp(input.indexMeta?.createdAt);
  const metaUpdatedParsed = parseSafeTimestamp(input.indexMeta?.updatedAt);
  let invalidTimestampCount =
    (metaCreatedParsed.status === "invalid" ? 1 : 0) +
    (metaUpdatedParsed.status === "invalid" ? 1 : 0);
  const metaCreatedAt = metaCreatedParsed.status === "ok" ? metaCreatedParsed.ms : undefined;
  const metaUpdatedAt = metaUpdatedParsed.status === "ok" ? metaUpdatedParsed.ms : undefined;

  const rawContextDividers = input.indexMeta?.contextDividers;
  const contextDividers = Array.isArray(rawContextDividers)
    ? rawContextDividers.filter(
        (item): item is string => typeof item === "string" && item.trim().length > 0,
      )
    : [];
  const hasCorruptedDividersField =
    rawContextDividers !== undefined &&
    (!Array.isArray(rawContextDividers) ||
      rawContextDividers.some((item) => typeof item !== "string" || item.trim().length === 0));
  const rawContextLength = input.indexMeta?.contextLength;
  const contextLength: number | "infinite" | undefined =
    rawContextLength === "infinite"
      ? "infinite"
      : typeof rawContextLength === "number" &&
          Number.isFinite(rawContextLength) &&
          rawContextLength >= 0
        ? Math.floor(rawContextLength)
        : undefined;

  let rawLineCount = 0;
  let corruptedLineCount = 0;
  let oversizedLineCount = 0;
  let missingRecordFile = false;
  let unreadable = false;
  let unreadableReason: string | undefined;
  const validMessages: RawChatMessage[] = [];
  let fileMtimeMs: number | undefined;

  if (!fileCheck.ok) {
    if (fileCheck.reason === "missing") {
      missingRecordFile = true;
      warnings.push("没有记录文件，可能为空或未备份。");
    } else if (fileCheck.reason === "symlink_blocked") {
      unreadable = true;
      unreadableReason = "会话文件为符号链接，已按安全策略拒绝读取。";
      warnings.push(unreadableReason);
    } else if (fileCheck.reason === "unreadable") {
      unreadable = true;
      unreadableReason = "会话文件无法读取，请检查文件权限。";
      warnings.push(unreadableReason);
    }
  } else {
    try {
      fileMtimeMs = clampSafeTimestampMs(Math.floor(statSync(fileCheck.realPath).mtimeMs));
    } catch {}
    const baseTime = metaCreatedAt ?? fileMtimeMs ?? fallbackNowMs;
    let parsedIndex = 0;
    const streamed = await streamJsonlRecords(fileCheck.realPath, (record) => {
      const parsed = parseRawChatMessage(record, parsedIndex, baseTime + parsedIndex);
      parsedIndex += 1;
      if (parsed.invalidTimestamp) {
        invalidTimestampCount += 1;
      }
      if (parsed.message === null) {
        corruptedLineCount += 1;
        return;
      }
      validMessages.push(parsed.message);
    });
    rawLineCount = streamed.rawLineCount;
    corruptedLineCount += streamed.corruptedLineCount;
    oversizedLineCount = streamed.oversizedLineCount;
    if (streamed.fileError) {
      unreadable = true;
      unreadableReason = streamed.fileError;
      warnings.push(streamed.fileError);
    }
    if (rawLineCount > 0 && validMessages.length === 0 && corruptedLineCount > 0) {
      unreadable = true;
      unreadableReason = `全部 ${corruptedLineCount} 行记录均已损坏，无法解析有效对话内容。`;
    }
  }

  const attachmentRoots = listSafeConversationAttachmentRoots(
    input.realSourceDir,
    input.conversationId,
  );
  const dividerSet = new Set(contextDividers);
  const rawEntries: LegacyParsedTurnEntry[] = [];
  const entryKeyByChatMessageIndex = new Map<number, string>();

  for (let i = 0; i < validMessages.length; i += 1) {
    const msg = validMessages[i]!;
    if (msg.role === "user") {
      const { resolvedAttachments, attachmentIssues } = await resolveChatMessageAttachments({
        conversationId: input.conversationId,
        msgId: msg.id,
        roleTag: "user",
        attachments: msg.attachments,
        attachmentRoots,
      });
      const entryKey = `chat:${i}:user:${msg.id}`;
      entryKeyByChatMessageIndex.set(i, entryKey);
      rawEntries.push({
        entryKey,
        type: "user_message",
        createdAtMs: msg.createdAt,
        text: msg.content,
        attachments: resolvedAttachments,
        attachmentIssues,
        chatMessageIndex: i,
      });
      if (attachmentIssues.length > 0) {
        rawEntries.push({
          entryKey: `chat:${i}:att-warn:${msg.id}`,
          type: "system_notice",
          createdAtMs: msg.createdAt,
          level: "warning",
          message: attachmentIssues.map((issue) => issue.detail).join(" "),
        });
      }
    } else if (msg.role === "assistant") {
      const { resolvedAttachments, attachmentIssues } = await resolveChatMessageAttachments({
        conversationId: input.conversationId,
        msgId: msg.id,
        roleTag: "assistant",
        attachments: msg.attachments,
        attachmentRoots,
      });
      let firstEntryKeyForMessage: string | undefined;
      if (msg.reasoning && msg.reasoning.trim().length > 0) {
        const reasoningKey = `chat:${i}:reasoning:${msg.id}`;
        firstEntryKeyForMessage ??= reasoningKey;
        rawEntries.push({
          entryKey: reasoningKey,
          type: "reasoning",
          createdAtMs: msg.createdAt,
          text: msg.reasoning,
        });
      }
      if (msg.toolActivities && msg.toolActivities.length > 0) {
        const mergedOrder: string[] = [];
        const mergedById = new Map<
          string,
          {
            toolCallId: string;
            toolName: string;
            input: unknown;
            output?: unknown;
            isError: boolean;
          }
        >();
        for (const activity of msg.toolActivities) {
          const existing = mergedById.get(activity.toolCallId);
          if (!existing) {
            mergedOrder.push(activity.toolCallId);
            mergedById.set(activity.toolCallId, {
              toolCallId: activity.toolCallId,
              toolName: activity.toolName,
              input: activity.input ?? {},
              output: activity.type === "result" ? activity.result : undefined,
              isError: activity.isError === true,
            });
          } else {
            if (activity.input !== undefined) existing.input = activity.input;
            if (activity.type === "result") {
              existing.output = activity.result;
              existing.isError = activity.isError === true;
            }
          }
        }
        mergedOrder.forEach((toolCallId, toolIndex) => {
          const merged = mergedById.get(toolCallId)!;
          const toolKey = `chat:${i}:tool:${toolIndex}:${toolCallId}`;
          firstEntryKeyForMessage ??= toolKey;
          rawEntries.push({
            entryKey: toolKey,
            type: "tool_call",
            createdAtMs: msg.createdAt,
            toolCallId: merged.toolCallId,
            toolName: merged.toolName,
            input: merged.input,
            output: merged.output,
            isError: merged.isError,
          });
        });
      }
      if (
        msg.content.length > 0 ||
        resolvedAttachments.length > 0 ||
        attachmentIssues.length > 0 ||
        !msg.error
      ) {
        const assistantKey = `chat:${i}:assistant:${msg.id}`;
        entryKeyByChatMessageIndex.set(i, assistantKey);
        rawEntries.push({
          entryKey: assistantKey,
          type: "assistant_message",
          createdAtMs: msg.createdAt,
          text: msg.content,
          stopped: msg.stopped,
          model: msg.model,
          attachments: resolvedAttachments,
          attachmentIssues,
          chatMessageIndex: i,
        });
        if (attachmentIssues.length > 0) {
          rawEntries.push({
            entryKey: `chat:${i}:assistant-att-warn:${msg.id}`,
            type: "system_notice",
            createdAtMs: msg.createdAt,
            level: "warning",
            message: attachmentIssues.map((issue) => issue.detail).join(" "),
          });
        }
      } else if (firstEntryKeyForMessage) {
        entryKeyByChatMessageIndex.set(i, firstEntryKeyForMessage);
      }
      if (msg.error && msg.error.trim().length > 0) {
        const errorKey = `chat:${i}:error:${msg.id}`;
        if (!entryKeyByChatMessageIndex.has(i)) {
          entryKeyByChatMessageIndex.set(i, errorKey);
        }
        rawEntries.push({
          entryKey: errorKey,
          type: "error",
          createdAtMs: msg.createdAt,
          message: msg.error.trim(),
        });
      }
    } else {
      const systemKey = `chat:${i}:system:${msg.id}`;
      entryKeyByChatMessageIndex.set(i, systemKey);
      rawEntries.push({
        entryKey: systemKey,
        type: "system_notice",
        createdAtMs: msg.createdAt,
        level: "info",
        message: msg.content,
      });
    }

    if (dividerSet.has(msg.id)) {
      rawEntries.push({
        entryKey: `chat:${i}:divider:${msg.id}`,
        type: "system_notice",
        createdAtMs: msg.createdAt,
        level: "info",
        message: "上下文分隔线（以下为新上下文；上方历史记录仍保留查看，续聊时不会发给模型）",
      });
    }
  }

  const continuationCalc = computeLegacyChatContinuationMessageIndex(
    validMessages,
    rawContextDividers,
    rawContextLength,
    { orphaned: input.orphaned },
  );
  let continuationRule: LegacyContinuationRule = { mode: "all" };
  if (continuationCalc.mode === "none") {
    continuationRule = { mode: "none" };
    const noticeTime = validMessages.at(-1)?.createdAt ?? metaUpdatedAt ?? fallbackNowMs;
    if (continuationCalc.reason === "orphaned_unknown_boundary") {
      const msgText =
        "conversations.json 索引缺失或损坏，无法确认原对话是否设置过上下文分隔线或历史轮数限制；全部可恢复记录仅保留回看，续聊时不会自动将旧历史发给模型。";
      warnings.push(msgText);
      if (rawEntries.length > 0) {
        rawEntries.push({
          entryKey: "chat:orphaned-unknown-boundary",
          type: "system_notice",
          createdAtMs: noticeTime,
          level: "warning",
          message: msgText,
        });
      }
    } else if (continuationCalc.reason === "corrupted_dividers") {
      const msgText =
        "原对话上下文分隔线配置损坏，无法确认安全边界；全部可恢复记录仅保留回看，续聊时不会向模型发送旧历史。";
      warnings.push(msgText);
      if (rawEntries.length > 0) {
        rawEntries.push({
          entryKey: "chat:divider-corrupted",
          type: "system_notice",
          createdAtMs: noticeTime,
          level: "warning",
          message: msgText,
        });
      }
    } else if (continuationCalc.reason === "unlocatable_divider") {
      const msgText =
        "原对话记录了上下文分隔线，但对应分隔消息已缺失或损坏，无法确认边界；全部可恢复记录仅保留回看，续聊时不会向模型发送旧历史。";
      warnings.push(msgText);
      if (rawEntries.length > 0) {
        rawEntries.push({
          entryKey: "chat:divider-unlocatable",
          type: "system_notice",
          createdAtMs: noticeTime,
          level: "warning",
          message: msgText,
        });
      }
    } else if (continuationCalc.reason === "invalid_context_length") {
      const msgText =
        "原对话上下文轮数配置损坏，已按安全策略禁止在续聊时发送旧历史，历史内容仍可完整回看。";
      warnings.push(msgText);
      if (rawEntries.length > 0) {
        rawEntries.push({
          entryKey: "chat:context-length-invalid",
          type: "system_notice",
          createdAtMs: noticeTime,
          level: "warning",
          message: msgText,
        });
      }
    } else if (validMessages.length > 0 && continuationCalc.reason === "context_length_zero") {
      rawEntries.push({
        entryKey: "chat:context-length-zero",
        type: "system_notice",
        createdAtMs: noticeTime,
        level: "info",
        message: "原对话设置为不携带历史上下文（上下文轮数 = 0），继续对话时不会把以上旧消息发给模型。",
      });
    }
  } else if (continuationCalc.mode === "from_index") {
    const firstKey = entryKeyByChatMessageIndex.get(continuationCalc.index);
    if (firstKey) {
      continuationRule = { mode: "from_entry", firstIncludedEntryKey: firstKey };
    } else {
      continuationRule = { mode: "none" };
      warnings.push("无法定位续聊起始消息，已按安全策略禁止向模型发送旧历史。");
    }
  }

  const firstMsgTime = validMessages[0]?.createdAt;
  const lastMsgTime = validMessages.at(-1)?.createdAt;
  const createdAtMs = clampSafeTimestampMs(metaCreatedAt ?? firstMsgTime ?? fileMtimeMs ?? fallbackNowMs);
  const updatedAtMs = clampSafeTimestampMs(
    Math.max(createdAtMs, metaUpdatedAt ?? lastMsgTime ?? fileMtimeMs ?? createdAtMs),
  );

  const attachmentStats = accumulateAttachmentStats(rawEntries);
  const metadata: LegacySessionMetadata = {
    pinned: input.indexMeta?.pinned === true,
    archived: input.indexMeta?.archived === true,
    starred: false,
    isDraft: false,
    modelId: asNonEmptyString(input.indexMeta?.modelId),
    channelId: asNonEmptyString(input.indexMeta?.channelId),
    hasContextDivider: contextDividers.length > 0 || hasCorruptedDividersField,
    contextLength,
    createdAtMs,
    updatedAtMs,
  };

  if (invalidTimestampCount > 0) {
    warnings.push(`检测到 ${invalidTimestampCount} 处无效时间戳，已回退为安全时间。`);
  }
  if (oversizedLineCount > 0) {
    warnings.push(`跳过 ${oversizedLineCount} 行超过单行大小上限的记录。`);
  }
  if (corruptedLineCount > 0 && !unreadable) {
    warnings.push(`跳过 ${corruptedLineCount} 行损坏记录，其余内容已保留。`);
  }
  if (input.orphaned) {
    warnings.push("conversations.json 中缺少该条目，已直接从 JSONL 文件恢复。");
  }
  if (attachmentStats.missing > 0) {
    warnings.push(`${attachmentStats.missing} 个附件缺失，消息正文已保留。`);
  }
  if (attachmentStats.blockedExternal > 0) {
    warnings.push(`${attachmentStats.blockedExternal} 个附件位于安全目录外，未自动读取。`);
  }
  if (attachmentStats.oversized > 0) {
    warnings.push(`${attachmentStats.oversized} 个附件超过大小限制或为空，未复制。`);
  }

  const messageCount = rawEntries.filter(
    (entry) => entry.type === "user_message" || entry.type === "assistant_message",
  ).length;
  const empty = !unreadable && rawEntries.length === 0 && corruptedLineCount === 0;
  const title =
    asNonEmptyString(input.indexMeta?.title) ??
    formatNeutralLegacyChatTitle(createdAtMs, input.conversationId);

  const entries: LegacyParsedTurnEntry[] =
    rawEntries.length > 0
      ? [
          {
            entryKey: "legacy:meta-notice",
            type: "system_notice",
            createdAtMs,
            level: "info",
            message: buildMetadataNotice({
              kind: "chat",
              orphaned: input.orphaned,
              metadata,
              corruptedLineCount,
              attachmentStats,
            }),
          },
          ...rawEntries,
        ]
      : [];

  const { originFingerprint, contentHash, entryFingerprints } = computeFingerprints({
    kind: "chat",
    sourceSessionId: input.conversationId,
    createdAtMs,
    entries,
    corruptedLineCount,
    title,
    archived: metadata.archived,
    pinned: metadata.pinned,
    starred: metadata.starred,
    continuationRule,
  });

  return {
    sessionKey: `chat:${input.conversationId}`,
    kind: "chat",
    sourceSessionId: input.conversationId,
    title,
    orphaned: input.orphaned,
    missingRecordFile,
    rawLineCount,
    corruptedLineCount,
    messageCount,
    empty,
    unreadable,
    unreadableReason,
    originFingerprint,
    contentHash,
    entryFingerprints,
    metadata,
    entries,
    continuationRule,
    attachmentStats,
    warnings,
  };
}

interface NormalizedSdkBlock {
  readonly type: string;
  readonly text?: string | undefined;
  readonly thinking?: string | undefined;
  readonly id?: string | undefined;
  readonly name?: string | undefined;
  readonly input?: unknown;
  readonly tool_use_id?: string | undefined;
  readonly content?: unknown;
  readonly is_error?: boolean | undefined;
  readonly source?: unknown;
  readonly data?: string | undefined;
  readonly mimeType?: string | undefined;
}

function stripSingleTrailingBreak(value: string): string {
  if (value.endsWith("\r\n\r\n")) return value.slice(0, -4);
  if (value.endsWith("\n\n")) return value.slice(0, -2);
  if (value.endsWith("\r\n")) return value.slice(0, -2);
  if (value.endsWith("\n")) return value.slice(0, -1);
  return value;
}

function stripSingleLeadingBreak(value: string): string {
  if (value.startsWith("\r\n\r\n")) return value.slice(4);
  if (value.startsWith("\n\n")) return value.slice(2);
  if (value.startsWith("\r\n")) return value.slice(2);
  if (value.startsWith("\n")) return value.slice(1);
  return value;
}

function parseThinkTagsFromText(
  text: string,
): Array<
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "thinking"; readonly thinking: string }
> {
  const lowerText = text.toLowerCase();
  const blocks: Array<
    | { readonly type: "text"; readonly text: string }
    | { readonly type: "thinking"; readonly thinking: string }
  > = [];
  let cursor = 0;
  let justClosedThink = false;

  while (cursor < text.length) {
    const token = /(^ {0,3}(`{3,}|~{3,})[^\n]*(?:\n|$))|(`+)|<think>/gim;
    token.lastIndex = cursor;
    let match: RegExpExecArray | null;
    let openIndex = -1;
    while ((match = token.exec(text))) {
      if (match[2]) {
        const marker = match[2][0]!;
        const closing = new RegExp(`^ {0,3}${marker}{${match[2].length},}[ \\t]*$`, "gm");
        closing.lastIndex = token.lastIndex;
        const end = closing.exec(text);
        token.lastIndex = end ? closing.lastIndex : text.length;
      } else if (match[3]) {
        const closing = new RegExp(`(?<!\`)${"`".repeat(match[3].length)}(?!\`)`, "g");
        closing.lastIndex = token.lastIndex;
        if (closing.exec(text)) token.lastIndex = closing.lastIndex;
      } else {
        openIndex = match.index;
        break;
      }
    }
    if (openIndex === -1) {
      const rawRest = text.slice(cursor);
      const rest = justClosedThink ? stripSingleLeadingBreak(rawRest) : rawRest;
      if (rest.trim().length > 0) blocks.push({ type: "text", text: rest });
      break;
    }

    const rawBefore = text.slice(cursor, openIndex);
    const before = stripSingleTrailingBreak(
      justClosedThink ? stripSingleLeadingBreak(rawBefore) : rawBefore,
    );
    if (before.trim().length > 0) blocks.push({ type: "text", text: before });

    const contentStart = openIndex + THINK_OPEN_TAG.length;
    const closeIndex = lowerText.indexOf(THINK_CLOSE_TAG, contentStart);
    if (closeIndex === -1) {
      const thought = text.slice(contentStart).trim();
      if (thought.length > 0) blocks.push({ type: "thinking", thinking: thought });
      break;
    }

    const thought = text.slice(contentStart, closeIndex).trim();
    if (thought.length > 0) blocks.push({ type: "thinking", thinking: thought });
    cursor = closeIndex + THINK_CLOSE_TAG.length;
    justClosedThink = true;
  }

  return blocks;
}

function normalizeContentToBlocksWithValidation(rawContent: unknown): {
  readonly blocks: ReadonlyArray<NormalizedSdkBlock>;
  readonly invalidContent: boolean;
  readonly malformedBlockCount: number;
} {
  if (typeof rawContent === "string") {
    return {
      blocks: rawContent.length > 0 ? [{ type: "text", text: rawContent }] : [],
      invalidContent: false,
      malformedBlockCount: 0,
    };
  }
  if (!Array.isArray(rawContent)) {
    return {
      blocks: [],
      invalidContent: rawContent !== undefined,
      malformedBlockCount: 0,
    };
  }
  const blocks: NormalizedSdkBlock[] = [];
  let malformedBlockCount = 0;
  for (const item of rawContent) {
    if (typeof item === "string") {
      blocks.push({ type: "text", text: item });
      continue;
    }
    if (!isRecord(item) || typeof item.type !== "string" || !KNOWN_SDK_BLOCK_TYPES.has(item.type)) {
      malformedBlockCount += 1;
      continue;
    }
    if (item.type === "text" && typeof item.text !== "string") {
      malformedBlockCount += 1;
      continue;
    }
    if (item.type === "thinking" && typeof item.thinking !== "string") {
      malformedBlockCount += 1;
      continue;
    }
    if (
      (item.type === "tool_use" || item.type === "server_tool_use") &&
      typeof item.name !== "string"
    ) {
      malformedBlockCount += 1;
      continue;
    }
    if (item.type === "tool_result" && typeof item.tool_use_id !== "string") {
      malformedBlockCount += 1;
      continue;
    }
    blocks.push({
      type: item.type,
      text: typeof item.text === "string" ? item.text : undefined,
      thinking: typeof item.thinking === "string" ? item.thinking : undefined,
      id: typeof item.id === "string" ? item.id : undefined,
      name: typeof item.name === "string" ? item.name : undefined,
      input: item.input,
      tool_use_id: typeof item.tool_use_id === "string" ? item.tool_use_id : undefined,
      content: item.content,
      is_error: item.is_error === true,
      source: item.source,
      data: typeof item.data === "string" ? item.data : undefined,
      mimeType: typeof item.mimeType === "string" ? item.mimeType : undefined,
    });
  }
  return { blocks, invalidContent: false, malformedBlockCount };
}

function normalizeContentToBlocks(rawContent: unknown): ReadonlyArray<NormalizedSdkBlock> {
  return normalizeContentToBlocksWithValidation(rawContent).blocks;
}

function normalizeThinkBlocks(
  blocks: ReadonlyArray<NormalizedSdkBlock>,
): ReadonlyArray<NormalizedSdkBlock> {
  const out: NormalizedSdkBlock[] = [];
  for (let i = 0; i < blocks.length; i += 1) {
    const block = blocks[i]!;
    if (block.type === "text" && typeof block.text === "string") {
      const run: string[] = [block.text];
      while (blocks[i + 1]?.type === "text" && typeof blocks[i + 1]?.text === "string") {
        i += 1;
        run.push(blocks[i]!.text!);
      }
      if (run.some((text) => text.toLowerCase().includes(THINK_OPEN_TAG))) {
        out.push(...parseThinkTagsFromText(run.join("\n\n")));
      } else {
        for (const text of run) {
          out.push({ type: "text", text });
        }
      }
    } else {
      out.push(block);
    }
  }
  return out;
}

function getSdkCompactStatus(
  record: Record<string, unknown>,
): "compacting" | "success" | "failed" | "noop" | undefined {
  const subtype = record.subtype;
  if (subtype === "compact_boundary") return "success";
  if (subtype === "compacting") return "compacting";
  if (subtype !== "status") return undefined;
  if (
    record.compact_result === "success" ||
    record.compact_result === "failed" ||
    record.compact_result === "noop"
  ) {
    return record.compact_result;
  }
  if (record.status === "compacting") return "compacting";
  if (typeof record.compact_error === "string" && record.compact_error.trim().length > 0) {
    return "failed";
  }
  return undefined;
}

function isPersistableSdkSystemRecord(record: Record<string, unknown>): boolean {
  return record.subtype === "permission_denied" || getSdkCompactStatus(record) !== undefined;
}

function extractInlineImageFromBlock(
  block: NormalizedSdkBlock,
  stableHint: string,
  index: number,
): {
  readonly attachment?: LegacyResolvedAttachment | undefined;
  readonly issue?: LegacyAttachmentIssue | undefined;
} | null {
  if (block.type !== "image") return null;
  let mimeType: string | undefined;
  let base64: string | undefined;

  if (isRecord(block.source)) {
    if (block.source.type === "url") {
      return {
        issue: {
          filename: `remote-image-${index + 1}`,
          reason: "remote_unloaded",
          detail: "历史消息中的远程图片链接未自动加载，已保留消息正文。",
        },
      };
    }
    if (block.source.type === "base64" && typeof block.source.data === "string") {
      base64 = block.source.data.trim();
      mimeType = asNonEmptyString(block.source.media_type) ?? "image/png";
    }
  } else if (typeof block.data === "string") {
    base64 = block.data.trim();
    mimeType = asNonEmptyString(block.mimeType) ?? "image/png";
  }

  if (!base64 || !mimeType) {
    return {
      issue: {
        filename: `image-${index + 1}`,
        reason: "missing",
        detail: "历史消息中的内联图片数据已截断或缺失，已保留消息正文。",
      },
    };
  }
  const normalizedMime = mimeType.toLowerCase();
  if (!isProviderSendTurnSupportedImageMimeType(normalizedMime)) {
    return {
      issue: {
        filename: `image-${index + 1}`,
        reason: "unreadable",
        detail: `内联图片格式（${normalizedMime}）不受支持，已跳过。`,
      },
    };
  }
  const cleaned = base64.replace(/\s+/g, "");
  const estimatedBytes = Math.floor((cleaned.length * 3) / 4);
  if (estimatedBytes <= 0) {
    return {
      issue: {
        filename: `image-${index + 1}`,
        reason: "empty",
        detail: "历史内联图片为空，已跳过。",
      },
    };
  }
  if (estimatedBytes > PROVIDER_SEND_TURN_MAX_IMAGE_BYTES) {
    return {
      issue: {
        filename: `image-${index + 1}`,
        reason: "oversized",
        detail: "历史内联图片超过 10 MB 上限，未复制。",
      },
    };
  }
  const decoded = Buffer.from(cleaned, "base64");
  if (decoded.byteLength <= 0 || decoded.byteLength > PROVIDER_SEND_TURN_MAX_IMAGE_BYTES) {
    return {
      issue: {
        filename: `image-${index + 1}`,
        reason: decoded.byteLength <= 0 ? "empty" : "oversized",
        detail: "历史内联图片大小异常，未复制。",
      },
    };
  }
  const contentSha256 = sha256BufferHex(decoded);
  const ext =
    normalizedMime === "image/jpeg"
      ? ".jpg"
      : normalizedMime === "image/gif"
        ? ".gif"
        : normalizedMime === "image/webp"
          ? ".webp"
          : ".png";
  return {
    attachment: {
      kind: "inline_base64",
      filename: `image-${index + 1}${ext}`,
      mimeType: normalizedMime,
      isImage: true,
      sizeBytes: decoded.byteLength,
      contentSha256,
      base64Data: cleaned,
      stableHint: `${stableHint}:${contentSha256.slice(0, 16)}`,
    },
  };
}

function isPlausibleAttachmentPath(rawPath: string, label: string): boolean {
  const pathText = rawPath.trim();
  if (pathText.length === 0 || pathText.includes("\0")) return false;
  if (/^(?:https?|data|javascript|mailto):/i.test(pathText)) return false;
  if (pathText.startsWith("/") && !pathText.startsWith("//") && pathText.length > 1) return true;
  if (/^[a-zA-Z]:[\\/].+/.test(pathText)) return true;
  if (/^\\\\[^\\\s]+\\.+/.test(pathText)) return true;
  if (/^~[\\/].+/.test(pathText)) return true;
  if (/^(?:\.\.?|attachments|agent-workspaces)[\\/].+/.test(pathText)) return true;
  const normalizedLabel = label.replaceAll("\\", "/").trim();
  if (normalizedLabel.startsWith("attachments/") && /[\\/]/.test(pathText)) return true;
  return false;
}

function parseAttachedFileLine(
  rawLine: string,
): { readonly label: string; readonly rawPath: string } | null {
  const bulletMatch = /^-\s+/.exec(rawLine);
  if (!bulletMatch) return null;
  const body = rawLine.slice(bulletMatch[0].length).trimEnd();
  const candidates: Array<{ readonly label: string; readonly rawPath: string }> = [];
  const separatorRegex = /:\s+/g;
  let sepMatch: RegExpExecArray | null;
  while ((sepMatch = separatorRegex.exec(body)) !== null) {
    const label = body.slice(0, sepMatch.index).trim();
    const rawPath = body.slice(sepMatch.index + sepMatch[0].length).trim();
    if (label.length === 0 || rawPath.length === 0) continue;
    if (isPlausibleAttachmentPath(rawPath, label)) {
      candidates.push({ label, rawPath });
    }
  }
  if (candidates.length === 0) return null;
  if (candidates.length === 1) return candidates[0]!;
  const exactTail = candidates.find(({ label, rawPath }) => {
    const normalizedPath = rawPath.replaceAll("\\", "/");
    const normalizedLabel = label.replaceAll("\\", "/");
    return (
      normalizedPath === normalizedLabel ||
      normalizedPath.endsWith(`/${normalizedLabel}`)
    );
  });
  return exactTail ?? candidates[0]!;
}

function extractAttachedFileRefsFromUserText(text: string): {
  readonly cleanedText: string;
  readonly refs: ReadonlyArray<{ readonly label: string; readonly rawPath: string }>;
} {
  const withoutMarker = text
    .replace(new RegExp(`${SCHEDULED_RUN_MARKER}(?:\\r?\\n){1,2}`, "g"), "")
    .replaceAll(SCHEDULED_RUN_MARKER, "");

  const openMatch = /^<attached_files>[ \t]*\r?\n/.exec(withoutMarker);
  if (!openMatch) {
    return { cleanedText: withoutMarker, refs: [] };
  }

  const afterOpen = withoutMarker.slice(openMatch[0].length);
  const closeMatch = /^<\/attached_files>[ \t]*(?:\r?\n|$)/m.exec(afterOpen);
  if (!closeMatch) {
    return { cleanedText: withoutMarker, refs: [] };
  }

  const body = afterOpen.slice(0, closeMatch.index);
  const refs: Array<{ readonly label: string; readonly rawPath: string }> = [];
  for (const rawLine of body.split(/\r?\n/)) {
    if (rawLine.trim().length === 0) continue;
    const parsed = parseAttachedFileLine(rawLine);
    if (!parsed) {
      return { cleanedText: withoutMarker, refs: [] };
    }
    refs.push(parsed);
  }

  if (refs.length === 0) {
    return { cleanedText: withoutMarker, refs: [] };
  }

  let rest = afterOpen.slice(closeMatch.index + closeMatch[0].length);
  const trailingBlankLine = /^\r?\n/.exec(rest);
  if (trailingBlankLine) {
    rest = rest.slice(trailingBlankLine[0].length);
  }
  return { cleanedText: rest, refs };
}

function formatToolResultOutput(content: unknown): unknown {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const item of content) {
      if (typeof item === "string") {
        parts.push(item);
      } else if (isRecord(item)) {
        if (item.type === "text" && typeof item.text === "string") {
          parts.push(item.text);
        } else if (item.type === "image") {
          parts.push("[图片输出]");
        } else {
          try {
            parts.push(JSON.stringify(item));
          } catch {}
        }
      }
    }
    return parts.join("\n");
  }
  return content;
}

function convertFlatLegacyAgentRecord(
  record: Record<string, unknown>,
  fallbackTimeMs: number,
): {
  readonly records: ReadonlyArray<Record<string, unknown>>;
  readonly invalidTimestamp: boolean;
} {
  const role = record.role;
  const tsParsed = parseSafeTimestamp(record.createdAt);
  const createdAt = tsParsed.status === "ok" ? tsParsed.ms : clampSafeTimestampMs(fallbackTimeMs);
  const invalidTimestamp = tsParsed.status === "invalid";
  const content = typeof record.content === "string" ? record.content : "";
  if (role === "user") {
    return {
      invalidTimestamp,
      records: [
        {
          type: "user",
          message: { content: [{ type: "text", text: content }] },
          parent_tool_use_id: null,
          _legacy: true,
          _createdAt: createdAt,
        },
      ],
    };
  }
  if (role === "assistant") {
    const blocks: Array<Record<string, unknown>> = [];
    const toolResultBlocks: Array<Record<string, unknown>> = [];
    if (Array.isArray(record.events)) {
      for (const ev of record.events) {
        if (!isRecord(ev)) continue;
        if (
          ev.type === "tool_start" &&
          typeof ev.toolUseId === "string" &&
          typeof ev.toolName === "string"
        ) {
          blocks.push({
            type: "tool_use",
            id: ev.toolUseId,
            name: ev.toolName,
            input: isRecord(ev.input) ? ev.input : {},
          });
        } else if (ev.type === "tool_result" && typeof ev.toolUseId === "string") {
          toolResultBlocks.push({
            type: "tool_result",
            tool_use_id: ev.toolUseId,
            content: typeof ev.result === "string" ? ev.result : "",
            is_error: ev.isError === true,
          });
        }
      }
    }
    if (content.length > 0 || blocks.length === 0) {
      blocks.push({ type: "text", text: content });
    }
    const out: Array<Record<string, unknown>> = [
      {
        type: "assistant",
        message: {
          content: blocks,
          ...(typeof record.model === "string" ? { model: record.model } : {}),
        },
        parent_tool_use_id: null,
        _legacy: true,
        _createdAt: createdAt,
      },
    ];
    if (toolResultBlocks.length > 0) {
      out.push({
        type: "user",
        message: { content: toolResultBlocks },
        parent_tool_use_id: null,
        _legacy: true,
        _createdAt: createdAt,
      });
    }
    return { invalidTimestamp, records: out };
  }
  if (role === "tool") {
    const toolCallId = asNonEmptyString(record.id) ?? `legacy-tool-${createdAt}`;
    return {
      invalidTimestamp,
      records: [
        {
          type: "assistant",
          message: {
            content: [
              {
                type: "tool_use",
                id: toolCallId,
                name: asNonEmptyString(record.toolName) ?? "tool",
                input: {},
              },
            ],
          },
          parent_tool_use_id: null,
          _legacy: true,
          _createdAt: createdAt,
        },
        {
          type: "user",
          message: {
            content: [
              {
                type: "tool_result",
                tool_use_id: toolCallId,
                content,
                is_error: false,
              },
            ],
          },
          parent_tool_use_id: null,
          _legacy: true,
          _createdAt: createdAt,
        },
      ],
    };
  }
  if (role === "status") {
    const title = asNonEmptyString(record.errorTitle);
    const details = Array.isArray(record.errorDetails)
      ? record.errorDetails.filter((item): item is string => typeof item === "string")
      : [];
    const text = [title, content, ...details]
      .filter((part): part is string => Boolean(part && part.trim()))
      .join("\n");
    return {
      invalidTimestamp,
      records: [
        {
          type: "assistant",
          message: { content: [] },
          parent_tool_use_id: null,
          error: {
            message: text || "执行异常",
            errorType: asNonEmptyString(record.errorCode),
          },
          _legacy: true,
          _createdAt: createdAt,
        },
      ],
    };
  }
  return { invalidTimestamp, records: [] };
}

function isHumanUserSdkRecord(record: Record<string, unknown>): boolean {
  if (record.type !== "user") return false;
  if (record.parent_tool_use_id != null) return false;
  if (record.isSynthetic === true) return false;
  if (record.isReplay === true) return false;
  const message = isRecord(record.message) ? record.message : undefined;
  const blocks = normalizeContentToBlocks(message?.content);
  if (blocks.some((block) => block.type === "tool_result")) return false;
  return blocks.some(
    (block) =>
      (block.type === "text" && typeof block.text === "string" && block.text.length > 0) ||
      block.type === "image",
  );
}

interface AgentAssistantTurnGroup {
  readonly kind: "assistant_turn";
  readonly assistantRecords: Array<Record<string, unknown>>;
  readonly turnRecords: Array<Record<string, unknown>>;
  readonly model?: string | undefined;
  readonly createdAtMs: number;
  readonly startsAfterWake: boolean;
}

type AgentGroupedUnit =
  | { readonly kind: "user"; readonly record: Record<string, unknown>; readonly createdAtMs: number }
  | { kind: "system"; message: Record<string, unknown>; readonly createdAtMs: number }
  | AgentAssistantTurnGroup;

function resolveRecordTimestamp(
  rec: Record<string, unknown>,
  fallbackMs: number,
  onInvalidTimestamp: () => void,
): number {
  const first = parseSafeTimestamp(rec._createdAt);
  if (first.status === "ok") return first.ms;
  if (first.status === "invalid") onInvalidTimestamp();
  const second = parseSafeTimestamp(rec.timestamp);
  if (second.status === "ok") return second.ms;
  if (second.status === "invalid") onInvalidTimestamp();
  return clampSafeTimestampMs(fallbackMs);
}

function groupSdkAgentRecords(
  records: ReadonlyArray<Record<string, unknown>>,
  fallbackTimeMs: number,
  sessionModelId: string | undefined,
  onInvalidTimestamp: () => void,
): ReadonlyArray<AgentGroupedUnit> {
  const groups: AgentGroupedUnit[] = [];
  let currentTurn: AgentAssistantTurnGroup | null = null;
  let trailingResultTarget: AgentAssistantTurnGroup | null = null;
  let pendingWakeBoundary = false;

  const flushTurn = () => {
    if (currentTurn && currentTurn.assistantRecords.length > 0) {
      groups.push(currentTurn);
      trailingResultTarget = currentTurn;
    }
    currentTurn = null;
  };

  for (let i = 0; i < records.length; i += 1) {
    const rec = records[i]!;
    const type = typeof rec.type === "string" ? rec.type : "";
    const createdAtMs = resolveRecordTimestamp(rec, fallbackTimeMs + i, onInvalidTimestamp);

    if (type === "user") {
      if (isHumanUserSdkRecord(rec)) {
        flushTurn();
        groups.push({ kind: "user", record: rec, createdAtMs });
        pendingWakeBoundary = false;
        trailingResultTarget = null;
      } else if (currentTurn) {
        currentTurn.turnRecords.push(rec);
      } else {
        const message = isRecord(rec.message) ? rec.message : undefined;
        const blocks = normalizeContentToBlocks(message?.content);
        if (blocks.some((block) => block.type === "tool_result")) {
          currentTurn = {
            kind: "assistant_turn",
            assistantRecords: [],
            turnRecords: [rec],
            model: sessionModelId,
            createdAtMs,
            startsAfterWake: pendingWakeBoundary,
          };
          groups.push(currentTurn);
          currentTurn = null;
        }
      }
    } else if (type === "assistant") {
      if (rec.isReplay === true) continue;
      const msgObj = isRecord(rec.message) ? rec.message : undefined;
      const model =
        asNonEmptyString(rec._channelModelId) ??
        asNonEmptyString(msgObj?.model) ??
        sessionModelId;
      if (!currentTurn) {
        currentTurn = {
          kind: "assistant_turn",
          assistantRecords: [rec],
          turnRecords: [rec],
          model,
          createdAtMs,
          startsAfterWake: pendingWakeBoundary,
        };
        pendingWakeBoundary = false;
      } else {
        currentTurn.assistantRecords.push(rec);
        currentTurn.turnRecords.push(rec);
      }
    } else if (type === "system") {
      if (isPersistableSdkSystemRecord(rec)) {
        flushTurn();
        const previous = groups.at(-1);
        const compactStatus = getSdkCompactStatus(rec);
        const prevCompactStatus =
          previous?.kind === "system" ? getSdkCompactStatus(previous.message) : undefined;
        const startsNewCompactCycle =
          compactStatus === "compacting" &&
          prevCompactStatus !== undefined &&
          prevCompactStatus !== "compacting";
        if (
          compactStatus !== undefined &&
          previous?.kind === "system" &&
          prevCompactStatus !== undefined &&
          !startsNewCompactCycle
        ) {
          previous.message = rec;
        } else {
          groups.push({ kind: "system", message: rec, createdAtMs });
        }
      } else if (rec.subtype === "task_notification") {
        const activeTurn = currentTurn as AgentAssistantTurnGroup | null;
        if (activeTurn) {
          activeTurn.turnRecords.push(rec);
        } else {
          pendingWakeBoundary = true;
        }
      } else {
        const activeTurn = currentTurn as AgentAssistantTurnGroup | null;
        if (activeTurn) {
          activeTurn.turnRecords.push(rec);
        }
      }
    } else {
      if (type === "prompt_suggestion") continue;
      const activeTurn = currentTurn as AgentAssistantTurnGroup | null;
      const prevResultTarget = trailingResultTarget as AgentAssistantTurnGroup | null;
      if (activeTurn) {
        activeTurn.turnRecords.push(rec);
      } else if (type === "result" && prevResultTarget) {
        prevResultTarget.turnRecords.push(rec);
      }
      if (type === "result") {
        trailingResultTarget = null;
      }
    }
  }

  flushTurn();

  const merged: AgentGroupedUnit[] = [];
  for (const group of groups) {
    if (group.kind !== "assistant_turn" || group.startsAfterWake) {
      merged.push(group);
      continue;
    }
    let targetIdx = -1;
    for (let j = merged.length - 1; j >= 0; j -= 1) {
      const prev = merged[j]!;
      if (prev.kind === "user" || prev.kind === "system") break;
      if (prev.kind === "assistant_turn") {
        if (prev.model === group.model) {
          targetIdx = j;
        }
        break;
      }
    }
    if (targetIdx >= 0) {
      const target = merged[targetIdx] as AgentAssistantTurnGroup;
      target.assistantRecords.push(...group.assistantRecords);
      target.turnRecords.push(...group.turnRecords);
    } else {
      merged.push(group);
    }
  }

  return merged;
}

function dedupTurnAssistantSnapshotsByMessageId(
  assistantRecords: ReadonlyArray<Record<string, unknown>>,
): ReadonlyArray<Record<string, unknown>> {
  const lastByKey = new Map<string, Record<string, unknown>>();
  const order: string[] = [];
  let anonIndex = 0;

  for (const rec of assistantRecords) {
    const msgObj = isRecord(rec.message) ? rec.message : undefined;
    const messageId = asNonEmptyString(msgObj?.id);
    const key = messageId ? `mid:${messageId}` : `anon:${anonIndex++}`;
    if (!lastByKey.has(key)) {
      order.push(key);
    }
    lastByKey.set(key, rec);
  }
  return order.map((key) => lastByKey.get(key)!);
}

interface WorkspaceMetaLookup {
  readonly id: string;
  readonly name?: string | undefined;
  readonly slug?: string | undefined;
  readonly projectRootPath?: string | undefined;
  readonly projectFilesRootPath?: string | undefined;
  readonly createdAtMs?: number | undefined;
  readonly updatedAtMs?: number | undefined;
}

async function parseAgentSession(input: {
  readonly realSourceDir: string;
  readonly sessionId: string;
  readonly indexMeta?: Record<string, unknown> | undefined;
  readonly workspacesById: ReadonlyMap<string, WorkspaceMetaLookup>;
  readonly orphaned: boolean;
}): Promise<ParsedLegacyConversation> {
  const warnings: string[] = [];
  const fileCheck = resolveContainedRegularFile(input.realSourceDir, [
    "agent-sessions",
    `${input.sessionId}.jsonl`,
  ]);
  const fallbackNowMs = clampSafeTimestampMs(Date.now());
  const metaCreatedParsed = parseSafeTimestamp(input.indexMeta?.createdAt);
  const metaUpdatedParsed = parseSafeTimestamp(input.indexMeta?.updatedAt);
  let invalidTimestampCount =
    (metaCreatedParsed.status === "invalid" ? 1 : 0) +
    (metaUpdatedParsed.status === "invalid" ? 1 : 0);
  const metaCreatedAt = metaCreatedParsed.status === "ok" ? metaCreatedParsed.ms : undefined;
  const metaUpdatedAt = metaUpdatedParsed.status === "ok" ? metaUpdatedParsed.ms : undefined;
  const workspaceId = asNonEmptyString(input.indexMeta?.workspaceId);
  const wsMeta = workspaceId ? input.workspacesById.get(workspaceId) : undefined;
  const sessionModelId = asNonEmptyString(input.indexMeta?.modelId);

  let rawLineCount = 0;
  let corruptedLineCount = 0;
  let oversizedLineCount = 0;
  let malformedBlockCount = 0;
  let missingRecordFile = false;
  let unreadable = false;
  let unreadableReason: string | undefined;
  let fileMtimeMs: number | undefined;
  const normalizedRecords: Array<Record<string, unknown>> = [];

  if (!fileCheck.ok) {
    if (fileCheck.reason === "missing") {
      missingRecordFile = true;
      warnings.push("没有记录文件，可能为空或未备份。");
    } else if (fileCheck.reason === "symlink_blocked") {
      unreadable = true;
      unreadableReason = "会话文件为符号链接，已按安全策略拒绝读取。";
      warnings.push(unreadableReason);
    } else if (fileCheck.reason === "unreadable") {
      unreadable = true;
      unreadableReason = "会话文件无法读取，请检查文件权限。";
      warnings.push(unreadableReason);
    }
  } else {
    try {
      fileMtimeMs = clampSafeTimestampMs(Math.floor(statSync(fileCheck.realPath).mtimeMs));
    } catch {}
    const baseTime = metaCreatedAt ?? fileMtimeMs ?? fallbackNowMs;
    let parsedIndex = 0;
    const streamed = await streamJsonlRecords(fileCheck.realPath, (rec) => {
      const idx = parsedIndex++;
      if (typeof rec.type === "string" && rec.type.trim().length > 0) {
        const type = rec.type.trim();
        if (type === "user" || type === "assistant") {
          const msgObj = isRecord(rec.message) ? rec.message : undefined;
          const hasError = isRecord(rec.error);
          if (!msgObj && !hasError) {
            corruptedLineCount += 1;
            return;
          }
          if (msgObj) {
            const validation = normalizeContentToBlocksWithValidation(msgObj.content);
            if (validation.invalidContent && !hasError) {
              corruptedLineCount += 1;
              return;
            }
            if (validation.malformedBlockCount > 0) {
              malformedBlockCount += validation.malformedBlockCount;
              if (validation.blocks.length === 0 && !hasError) {
                corruptedLineCount += 1;
                return;
              }
            }
          }
          normalizedRecords.push(rec);
        } else if (type === "system" || ALLOWED_NON_CONTENT_SDK_TYPES.has(type)) {
          normalizedRecords.push(rec);
        } else {
          corruptedLineCount += 1;
        }
      } else if (typeof rec.role === "string") {
        const converted = convertFlatLegacyAgentRecord(rec, baseTime + idx);
        if (converted.invalidTimestamp) {
          invalidTimestampCount += 1;
        }
        if (converted.records.length === 0) {
          corruptedLineCount += 1;
        } else {
          normalizedRecords.push(...converted.records);
        }
      } else {
        corruptedLineCount += 1;
      }
    });
    rawLineCount = streamed.rawLineCount;
    corruptedLineCount += streamed.corruptedLineCount;
    oversizedLineCount = streamed.oversizedLineCount;
    if (streamed.fileError) {
      unreadable = true;
      unreadableReason = streamed.fileError;
      warnings.push(streamed.fileError);
    }
  }

  const attachmentRoots = listCandidateSessionAttachmentRoots(
    input.realSourceDir,
    input.sessionId,
    wsMeta?.slug,
  );
  const grouped = groupSdkAgentRecords(
    normalizedRecords,
    metaCreatedAt ?? fileMtimeMs ?? fallbackNowMs,
    sessionModelId,
    () => {
      invalidTimestampCount += 1;
    },
  );

  const rawEntries: LegacyParsedTurnEntry[] = [];
  let minTimestampMs: number | undefined;
  let maxTimestampMs: number | undefined;
  const noteTs = (ts: number) => {
    if (minTimestampMs === undefined || ts < minTimestampMs) minTimestampMs = ts;
    if (maxTimestampMs === undefined || ts > maxTimestampMs) maxTimestampMs = ts;
  };

  for (let groupIdx = 0; groupIdx < grouped.length; groupIdx += 1) {
    const group = grouped[groupIdx]!;
    noteTs(group.createdAtMs);

    if (group.kind === "user") {
      const msgObj = isRecord(group.record.message) ? group.record.message : undefined;
      const blocks = normalizeContentToBlocks(msgObj?.content);
      const textParts: string[] = [];
      const attachments: LegacyResolvedAttachment[] = [];
      const attachmentIssues: LegacyAttachmentIssue[] = [];

      for (let bIdx = 0; bIdx < blocks.length; bIdx += 1) {
        const block = blocks[bIdx]!;
        if (block.type === "text" && typeof block.text === "string") {
          const extracted = extractAttachedFileRefsFromUserText(block.text);
          if (extracted.cleanedText.trim().length > 0) {
            textParts.push(extracted.cleanedText);
          }
          for (let rIdx = 0; rIdx < extracted.refs.length; rIdx += 1) {
            const ref = extracted.refs[rIdx]!;
            const rel = extractAgentAttachmentRelativeSegments(
              input.sessionId,
              ref.label,
              ref.rawPath,
            );
            if ("blockedExternal" in rel) {
              const name = extractCrossPlatformSafeFilename(ref.label, "外部文件");
              attachmentIssues.push({
                filename: name,
                reason: "blocked_external",
                detail: `附件「${name}」指向旧工作区外部路径，已按安全策略拒绝读取。`,
              });
              continue;
            }
            const resolved = await resolveFileAttachmentAcrossRoots({
              roots: attachmentRoots,
              segments: rel.segments,
              filename: ref.label,
              stableHint: `agent:${groupIdx}:ref:${bIdx}:${rIdx}:${rel.segments.join("/")}`,
            });
            if (resolved.attachment) attachments.push(resolved.attachment);
            if (resolved.issue) attachmentIssues.push(resolved.issue);
          }
        } else if (block.type === "image") {
          const inline = extractInlineImageFromBlock(block, `agent:${groupIdx}:img:${bIdx}`, bIdx);
          if (inline?.attachment) attachments.push(inline.attachment);
          if (inline?.issue) attachmentIssues.push(inline.issue);
        }
      }

      const finalUserText = textParts.join("\n\n");
      if (finalUserText.trim().length > 0 || attachments.length > 0 || attachmentIssues.length > 0) {
        rawEntries.push({
          entryKey: `agent:${groupIdx}:user`,
          type: "user_message",
          createdAtMs: group.createdAtMs,
          text:
            finalUserText.trim().length > 0
              ? finalUserText
              : attachments.length > 0
                ? ""
                : "[附件引用]",
          attachments,
          attachmentIssues,
        });
        if (attachmentIssues.length > 0) {
          rawEntries.push({
            entryKey: `agent:${groupIdx}:user-att-warn`,
            type: "system_notice",
            createdAtMs: group.createdAtMs,
            level: "warning",
            message: attachmentIssues.map((issue) => issue.detail).join(" "),
          });
        }
      }
      continue;
    }

    if (group.kind === "system") {
      const compactStatus = getSdkCompactStatus(group.message);
      if (compactStatus !== undefined) {
        if (compactStatus === "noop") {
          rawEntries.push({
            entryKey: `agent:${groupIdx}:system-noop`,
            type: "system_notice",
            createdAtMs: group.createdAtMs,
            level: "info",
            message: asNonEmptyString(group.message.message) ?? "当前上下文无需压缩",
          });
        } else {
          const summary =
            asNonEmptyString(group.message.summary) ??
            asNonEmptyString(group.message.compact_error) ??
            asNonEmptyString(group.message.message);
          const afterTokens =
            typeof group.message.compactionEstimatedTokensAfter === "number" &&
            Number.isFinite(group.message.compactionEstimatedTokensAfter) &&
            group.message.compactionEstimatedTokensAfter >= 0
              ? Math.floor(group.message.compactionEstimatedTokensAfter)
              : undefined;
          rawEntries.push({
            entryKey: `agent:${groupIdx}:compaction`,
            type: "compaction",
            createdAtMs: group.createdAtMs,
            status: compactStatus === "failed" ? "failed" : "completed",
            summary,
            afterTokenCount: afterTokens,
          });
        }
      } else if (group.message.subtype === "permission_denied") {
        const toolName = asNonEmptyString(group.message.tool_name);
        const reason =
          asNonEmptyString(group.message.decision_reason) ??
          asNonEmptyString(group.message.message);
        rawEntries.push({
          entryKey: `agent:${groupIdx}:perm-denied`,
          type: "system_notice",
          createdAtMs: group.createdAtMs,
          level: "warning",
          message: [
            "旧版权限检查已拒绝操作",
            toolName ? `（工具：${toolName}）` : "",
            reason ? `：${reason}` : "",
          ].join(""),
        });
      }
      continue;
    }

    const toolResultsById = new Map<string, { readonly output: unknown; readonly isError: boolean }>();
    for (const turnRec of group.turnRecords) {
      if (turnRec.type !== "user") continue;
      const msgObj = isRecord(turnRec.message) ? turnRec.message : undefined;
      for (const block of normalizeContentToBlocks(msgObj?.content)) {
        if (block.type === "tool_result" && block.tool_use_id) {
          toolResultsById.set(block.tool_use_id, {
            output: formatToolResultOutput(block.content),
            isError: block.is_error === true,
          });
        }
      }
    }

    const dedupedAssistants = dedupTurnAssistantSnapshotsByMessageId(group.assistantRecords);
    const consumedToolResultIds = new Set<string>();
    let emittedAssistantError = false;

    for (let aIdx = 0; aIdx < dedupedAssistants.length; aIdx += 1) {
      const aRec = dedupedAssistants[aIdx]!;
      const ts = resolveRecordTimestamp(aRec, group.createdAtMs, () => {
        invalidTimestampCount += 1;
      });
      noteTs(ts);
      const msgObj = isRecord(aRec.message) ? aRec.message : undefined;
      const blocks = normalizeThinkBlocks(normalizeContentToBlocks(msgObj?.content));

      let pendingTexts: string[] = [];
      let pendingAttachments: LegacyResolvedAttachment[] = [];
      let pendingAttachmentIssues: LegacyAttachmentIssue[] = [];
      let textPartCounter = 0;

      const flushAssistantText = () => {
        const joined = pendingTexts.join("\n\n");
        if (
          joined.trim().length === 0 &&
          pendingAttachments.length === 0 &&
          pendingAttachmentIssues.length === 0
        ) {
          pendingTexts = [];
          pendingAttachments = [];
          pendingAttachmentIssues = [];
          return;
        }
        rawEntries.push({
          entryKey: `agent:${groupIdx}:a:${aIdx}:text:${textPartCounter++}`,
          type: "assistant_message",
          createdAtMs: ts,
          text:
            joined.trim().length > 0
              ? joined
              : pendingAttachments.length > 0
                ? ""
                : "[附件引用]",
          model:
            asNonEmptyString(aRec._channelModelId) ??
            asNonEmptyString(msgObj?.model) ??
            group.model,
          attachments: pendingAttachments,
          attachmentIssues: pendingAttachmentIssues,
        });
        if (pendingAttachmentIssues.length > 0) {
          rawEntries.push({
            entryKey: `agent:${groupIdx}:a:${aIdx}:att-warn:${textPartCounter}`,
            type: "system_notice",
            createdAtMs: ts,
            level: "warning",
            message: pendingAttachmentIssues.map((issue) => issue.detail).join(" "),
          });
        }
        pendingTexts = [];
        pendingAttachments = [];
        pendingAttachmentIssues = [];
      };

      for (let bIdx = 0; bIdx < blocks.length; bIdx += 1) {
        const block = blocks[bIdx]!;
        if (
          block.type === "thinking" &&
          typeof block.thinking === "string" &&
          block.thinking.trim().length > 0
        ) {
          flushAssistantText();
          rawEntries.push({
            entryKey: `agent:${groupIdx}:a:${aIdx}:thinking:${bIdx}`,
            type: "reasoning",
            createdAtMs: ts,
            text: block.thinking,
          });
        } else if (block.type === "tool_use" || block.type === "server_tool_use") {
          flushAssistantText();
          const toolCallId = block.id ?? `tool-${groupIdx}-${aIdx}-${bIdx}`;
          const toolName = block.name ?? "tool";
          const result = block.id ? toolResultsById.get(block.id) : undefined;
          if (block.id && result) consumedToolResultIds.add(block.id);
          rawEntries.push({
            entryKey: `agent:${groupIdx}:a:${aIdx}:tool:${bIdx}:${toolCallId}`,
            type: "tool_call",
            createdAtMs: ts,
            toolCallId,
            toolName,
            input: block.input ?? {},
            output: result?.output,
            isError: result?.isError === true,
          });
        } else if (
          block.type === "text" &&
          typeof block.text === "string" &&
          block.text.trim().length > 0
        ) {
          pendingTexts.push(block.text);
        } else if (block.type === "image") {
          const inline = extractInlineImageFromBlock(
            block,
            `agent:${groupIdx}:a:${aIdx}:img:${bIdx}`,
            bIdx,
          );
          if (inline?.attachment) pendingAttachments.push(inline.attachment);
          if (inline?.issue) pendingAttachmentIssues.push(inline.issue);
        }
      }
      flushAssistantText();

      if (
        isRecord(aRec.error) &&
        typeof aRec.error.message === "string" &&
        aRec.error.message.trim().length > 0
      ) {
        emittedAssistantError = true;
        rawEntries.push({
          entryKey: `agent:${groupIdx}:a:${aIdx}:error`,
          type: "error",
          createdAtMs: ts,
          message: aRec.error.message.trim(),
          code: asNonEmptyString(aRec.error.errorType) ?? asNonEmptyString(aRec._errorCode),
        });
      }
    }

    let orphanToolIdx = 0;
    for (const [toolUseId, result] of toolResultsById.entries()) {
      if (consumedToolResultIds.has(toolUseId)) continue;
      rawEntries.push({
        entryKey: `agent:${groupIdx}:orphan-tool:${orphanToolIdx++}:${toolUseId}`,
        type: "tool_call",
        createdAtMs: group.createdAtMs,
        toolCallId: toolUseId,
        toolName: "tool_result",
        input: {},
        output: result.output,
        isError: result.isError,
      });
    }

    if (!emittedAssistantError) {
      for (let rIdx = 0; rIdx < group.turnRecords.length; rIdx += 1) {
        const turnRec = group.turnRecords[rIdx]!;
        if (turnRec.type !== "result") continue;
        if (turnRec.subtype === "success") continue;
        const errors = Array.isArray(turnRec.errors)
          ? turnRec.errors.filter(
              (item): item is string => typeof item === "string" && item.trim().length > 0,
            )
          : [];
        const reason =
          errors.join("\n") ||
          asNonEmptyString(turnRec.terminal_reason) ||
          `执行结束：${String(turnRec.subtype ?? "error")}`;
        rawEntries.push({
          entryKey: `agent:${groupIdx}:result-error:${rIdx}`,
          type: "error",
          createdAtMs: resolveRecordTimestamp(turnRec, group.createdAtMs, () => {
            invalidTimestampCount += 1;
          }),
          message: reason,
          code: asNonEmptyString(turnRec.subtype),
        });
      }
    }
  }

  if (
    !unreadable &&
    rawLineCount > 0 &&
    rawEntries.length === 0 &&
    (corruptedLineCount > 0 || malformedBlockCount > 0)
  ) {
    unreadable = true;
    unreadableReason = `记录文件包含 ${corruptedLineCount + malformedBlockCount} 处损坏或无法识别的结构，未能解析出有效会话内容。`;
  } else if (!unreadable && rawLineCount > 0 && rawEntries.length === 0) {
    warnings.push("记录文件仅包含运行过程事件，无可见对话消息。");
  }

  const createdAtMs = clampSafeTimestampMs(metaCreatedAt ?? minTimestampMs ?? fileMtimeMs ?? fallbackNowMs);
  const updatedAtMs = clampSafeTimestampMs(
    Math.max(createdAtMs, metaUpdatedAt ?? maxTimestampMs ?? fileMtimeMs ?? createdAtMs),
  );
  const attachmentStats = accumulateAttachmentStats(rawEntries);
  const isDraft = input.indexMeta?.isDraft === true;
  const metadata: LegacySessionMetadata = {
    pinned: input.indexMeta?.pinned === true,
    archived: input.indexMeta?.archived === true,
    starred: input.indexMeta?.starred === true,
    isDraft,
    modelId: sessionModelId,
    channelId: asNonEmptyString(input.indexMeta?.channelId),
    workspaceId,
    workspaceName: wsMeta?.name,
    workspaceSlug: wsMeta?.slug,
    workspaceProjectRootPath: wsMeta?.projectRootPath,
    workspaceProjectFilesRootPath: wsMeta?.projectFilesRootPath,
    parentSessionId: asNonEmptyString(input.indexMeta?.parentSessionId),
    rootSessionId: asNonEmptyString(input.indexMeta?.rootSessionId),
    sourceDelegationId: asNonEmptyString(input.indexMeta?.sourceDelegationId),
    delegationRole: asNonEmptyString(input.indexMeta?.delegationRole),
    delegationStatus: asNonEmptyString(input.indexMeta?.delegationStatus),
    delegationGoal: asNonEmptyString(input.indexMeta?.delegationGoal),
    explorationParentSessionId: asNonEmptyString(input.indexMeta?.explorationParentSessionId),
    explorationSourceLabel: asNonEmptyString(input.indexMeta?.explorationSourceLabel),
    sourceAutomationId: asNonEmptyString(input.indexMeta?.sourceAutomationId),
    hasContextDivider: false,
    createdAtMs,
    updatedAtMs,
  };

  if (invalidTimestampCount > 0) {
    warnings.push(`检测到 ${invalidTimestampCount} 处无效时间戳，已回退为安全时间。`);
  }
  if (oversizedLineCount > 0) {
    warnings.push(`跳过 ${oversizedLineCount} 行超过单行大小上限的记录。`);
  }
  if (malformedBlockCount > 0 && !unreadable) {
    warnings.push(`跳过 ${malformedBlockCount} 个格式无效或未知类型的消息块。`);
  }
  if (corruptedLineCount > 0 && !unreadable) {
    warnings.push(`跳过 ${corruptedLineCount} 行损坏或无法识别的记录，其余内容已保留。`);
  }
  if (input.orphaned) {
    warnings.push("agent-sessions.json 中缺少该条目，已直接从 JSONL 文件恢复。");
  }
  if (attachmentStats.missing > 0) {
    warnings.push(`${attachmentStats.missing} 个附件缺失，消息正文已保留。`);
  }
  if (attachmentStats.blockedExternal > 0) {
    warnings.push(`${attachmentStats.blockedExternal} 个附件位于安全目录外，未自动读取。`);
  }
  if (attachmentStats.oversized > 0) {
    warnings.push(`${attachmentStats.oversized} 个附件超过大小限制或为空，未复制。`);
  }

  const messageCount = rawEntries.filter(
    (entry) => entry.type === "user_message" || entry.type === "assistant_message",
  ).length;
  const empty = !unreadable && rawEntries.length === 0 && corruptedLineCount === 0 && malformedBlockCount === 0;
  const title =
    asNonEmptyString(input.indexMeta?.title) ??
    summarizeTitleFromEntries(rawEntries, input.sessionId);

  const entries: LegacyParsedTurnEntry[] =
    rawEntries.length > 0
      ? [
          {
            entryKey: "legacy:meta-notice",
            type: "system_notice",
            createdAtMs,
            level: "info",
            message: buildMetadataNotice({
              kind: "agent",
              orphaned: input.orphaned,
              metadata,
              corruptedLineCount,
              attachmentStats,
            }),
          },
          ...rawEntries,
        ]
      : [];

  const continuationRule: LegacyContinuationRule = { mode: "all" };
  const { originFingerprint, contentHash, entryFingerprints } = computeFingerprints({
    kind: "agent",
    sourceSessionId: input.sessionId,
    createdAtMs,
    entries,
    corruptedLineCount: corruptedLineCount + malformedBlockCount,
    title,
    archived: metadata.archived,
    pinned: metadata.pinned,
    starred: metadata.starred,
    continuationRule,
  });

  return {
    sessionKey: `agent:${input.sessionId}`,
    kind: "agent",
    sourceSessionId: input.sessionId,
    title,
    orphaned: input.orphaned,
    missingRecordFile,
    rawLineCount,
    corruptedLineCount: corruptedLineCount + malformedBlockCount,
    messageCount,
    empty,
    unreadable,
    unreadableReason,
    originFingerprint,
    contentHash,
    entryFingerprints,
    metadata,
    entries,
    continuationRule,
    attachmentStats,
    warnings,
  };
}

function readWorkspacesLookup(
  realSourceDir: string,
  diagnostics: LegacyIndexDiagnostic[],
): Map<string, WorkspaceMetaLookup> {
  const map = new Map<string, WorkspaceMetaLookup>();
  const read = readContainedJsonFile(realSourceDir, "agent-workspaces.json");
  if (read.status === "missing") return map;
  if (read.status === "symlink_blocked") {
    diagnostics.push({
      kind: "workspace",
      code: "symlink_blocked",
      message: "agent-workspaces.json 为符号链接，已跳过读取。",
    });
    return map;
  }
  if (read.status !== "ok" || !isRecord(read.data) || !Array.isArray(read.data.workspaces)) {
    diagnostics.push({
      kind: "workspace",
      code: "corrupted_index",
      message: "agent-workspaces.json 损坏或格式无效，将继续仅按会话记录恢复。",
    });
    return map;
  }
  for (const ws of read.data.workspaces) {
    if (!isRecord(ws)) continue;
    const id = asNonEmptyString(ws.id);
    if (!id) continue;
    const createdParsed = parseSafeTimestamp(ws.createdAt);
    const updatedParsed = parseSafeTimestamp(ws.updatedAt);
    map.set(id, {
      id,
      name: asNonEmptyString(ws.name),
      slug: asNonEmptyString(ws.slug),
      projectRootPath: asNonEmptyString(ws.projectRootPath),
      projectFilesRootPath: asNonEmptyString(ws.projectFilesRootPath),
      createdAtMs: createdParsed.status === "ok" ? createdParsed.ms : undefined,
      updatedAtMs: updatedParsed.status === "ok" ? updatedParsed.ms : undefined,
    });
  }
  return map;
}

function buildParsedLegacyWorkspaces(
  workspacesById: ReadonlyMap<string, WorkspaceMetaLookup>,
): ReadonlyArray<ParsedLegacyWorkspace> {
  const results: ParsedLegacyWorkspace[] = [];
  for (const ws of workspacesById.values()) {
    const rootKind: LegacyWorkspaceRootKind = ws.projectRootPath
      ? "local"
      : ws.projectFilesRootPath
        ? "managed"
        : "unset";
    const originalRootPath =
      rootKind === "local"
        ? ws.projectRootPath
        : rootKind === "managed"
          ? ws.projectFilesRootPath
          : undefined;
    const probe = probeLegacyProjectDirectory(originalRootPath);
    results.push({
      workspaceId: ws.id,
      name: ws.name,
      slug: ws.slug,
      projectRootPath: ws.projectRootPath,
      projectFilesRootPath: ws.projectFilesRootPath,
      rootKind,
      originalRootPath,
      rootStatus: probe.status,
      resolvedRealPath: probe.realPath,
      canonicalPathKey: probe.canonicalPathKey,
      createdAtMs: ws.createdAtMs,
      updatedAtMs: ws.updatedAtMs,
    });
  }
  results.sort((left, right) => left.workspaceId.localeCompare(right.workspaceId));
  return results;
}

export function quickInspectLegacyConversationSource(
  rawDir: string,
  label: string,
  sourceKind: LegacySourceCandidate["sourceKind"],
): LegacySourceCandidate | null {
  const validated = validateLegacySourceDir(rawDir);
  if (!validated.ok) return null;
  const realDir = validated.realDir;
  const diagnostics: LegacyIndexDiagnostic[] = [];

  const chatIndexRead = readContainedJsonFile(realDir, "conversations.json");
  const chatFiles = listSafeJsonlIds(realDir, "conversations");
  const chatIds = new Set<string>(chatFiles.ids);
  if (chatFiles.directoryBlocked) {
    diagnostics.push({
      kind: "chat",
      code: "unreadable_directory",
      message: "conversations 目录不可读或为符号链接。",
    });
  }
  if (chatIndexRead.status === "ok") {
    if (isRecord(chatIndexRead.data) && Array.isArray(chatIndexRead.data.conversations)) {
      for (const item of chatIndexRead.data.conversations) {
        if (isRecord(item) && typeof item.id === "string" && isSafeLegacyId(item.id)) {
          chatIds.add(item.id);
        }
      }
    } else {
      diagnostics.push({
        kind: "chat",
        code: "corrupted_index",
        message: "conversations.json 格式损坏，将尝试直接扫描 conversations/*.jsonl。",
      });
    }
  } else if (chatIndexRead.status === "corrupted") {
    diagnostics.push({
      kind: "chat",
      code: "corrupted_index",
      message: "conversations.json 无法解析，将尝试直接扫描 conversations/*.jsonl。",
    });
  } else if (chatIndexRead.status === "symlink_blocked") {
    diagnostics.push({
      kind: "chat",
      code: "symlink_blocked",
      message: "conversations.json 为符号链接，已拒绝读取。",
    });
  } else if (chatFiles.ids.length > 0) {
    diagnostics.push({
      kind: "chat",
      code: "missing_index",
      message: "未找到 conversations.json，已发现可恢复的孤立普通对话文件。",
    });
  }

  const agentIndexRead = readContainedJsonFile(realDir, "agent-sessions.json");
  const agentFiles = listSafeJsonlIds(realDir, "agent-sessions");
  const agentIds = new Set<string>(agentFiles.ids);
  if (agentFiles.directoryBlocked) {
    diagnostics.push({
      kind: "agent",
      code: "unreadable_directory",
      message: "agent-sessions 目录不可读或为符号链接。",
    });
  }
  if (agentIndexRead.status === "ok") {
    if (isRecord(agentIndexRead.data) && Array.isArray(agentIndexRead.data.sessions)) {
      for (const item of agentIndexRead.data.sessions) {
        if (isRecord(item) && typeof item.id === "string" && isSafeLegacyId(item.id)) {
          agentIds.add(item.id);
        }
      }
    } else {
      diagnostics.push({
        kind: "agent",
        code: "corrupted_index",
        message: "agent-sessions.json 格式损坏，将尝试直接扫描 agent-sessions/*.jsonl。",
      });
    }
  } else if (agentIndexRead.status === "corrupted") {
    diagnostics.push({
      kind: "agent",
      code: "corrupted_index",
      message: "agent-sessions.json 无法解析，将尝试直接扫描 agent-sessions/*.jsonl。",
    });
  } else if (agentIndexRead.status === "symlink_blocked") {
    diagnostics.push({
      kind: "agent",
      code: "symlink_blocked",
      message: "agent-sessions.json 为符号链接，已拒绝读取。",
    });
  } else if (agentFiles.ids.length > 0) {
    diagnostics.push({
      kind: "agent",
      code: "missing_index",
      message: "未找到 agent-sessions.json，已发现可恢复的孤立 Agent 会话文件。",
    });
  }

  const hasConversations =
    chatIds.size > 0 || chatIndexRead.status === "ok" || chatIndexRead.status === "corrupted";
  const hasAgentSessions =
    agentIds.size > 0 || agentIndexRead.status === "ok" || agentIndexRead.status === "corrupted";

  if (!hasConversations && !hasAgentSessions && diagnostics.length === 0) {
    return null;
  }

  return {
    sourceDir: realDir,
    label,
    sourceKind,
    hasConversations,
    hasAgentSessions,
    chatConversationCount: chatIds.size,
    agentSessionCount: agentIds.size,
    indexDiagnostics: diagnostics,
  };
}

export function listDefaultLegacySourceDefinitions(homeDir = homedir()): ReadonlyArray<{
  readonly dir: string;
  readonly label: string;
  readonly sourceKind: DefaultLegacySourceKind;
}> {
  return DEFAULT_LEGACY_XIAOTONG_SOURCES.map((entry) => ({
    dir: join(homeDir, entry.dirName),
    label: entry.label,
    sourceKind: entry.sourceKind,
  }));
}

export async function inspectLegacyConversationSource(options: {
  readonly sourceDir: string;
  readonly label?: string | undefined;
  readonly includeChat?: boolean | undefined;
  readonly includeAgent?: boolean | undefined;
}): Promise<InspectedLegacyConversationSource> {
  const validated = validateLegacySourceDir(options.sourceDir);
  if (!validated.ok) {
    throw new Error(validated.error);
  }
  const realDir = validated.realDir;
  const includeChat = options.includeChat !== false;
  const includeAgent = options.includeAgent !== false;
  const indexDiagnostics: LegacyIndexDiagnostic[] = [];
  const conversations: ParsedLegacyConversation[] = [];
  let workspaces: ReadonlyArray<ParsedLegacyWorkspace> = [];

  if (includeChat) {
    const chatIndexById = new Map<string, Record<string, unknown>>();
    const chatIndexRead = readContainedJsonFile(realDir, "conversations.json");
    const chatFiles = listSafeJsonlIds(realDir, "conversations");

    if (chatFiles.directoryBlocked) {
      indexDiagnostics.push({
        kind: "chat",
        code: "unreadable_directory",
        message: "conversations 目录不可读或为符号链接。",
      });
    } else if (chatFiles.symlinkSkippedCount > 0) {
      indexDiagnostics.push({
        kind: "chat",
        code: "symlink_blocked",
        message: `conversations 目录中跳过了 ${chatFiles.symlinkSkippedCount} 个符号链接文件。`,
      });
    }

    if (chatIndexRead.status === "ok") {
      if (isRecord(chatIndexRead.data) && Array.isArray(chatIndexRead.data.conversations)) {
        for (const item of chatIndexRead.data.conversations) {
          if (!isRecord(item) || typeof item.id !== "string" || !isSafeLegacyId(item.id)) continue;
          chatIndexById.set(item.id, item);
        }
      } else {
        indexDiagnostics.push({
          kind: "chat",
          code: "corrupted_index",
          message: "conversations.json 格式损坏，已切换为按 conversations/*.jsonl 恢复。",
        });
      }
    } else if (chatIndexRead.status === "corrupted") {
      indexDiagnostics.push({
        kind: "chat",
        code: "corrupted_index",
        message: "conversations.json 无法解析，已切换为按 conversations/*.jsonl 恢复。",
      });
    } else if (chatIndexRead.status === "symlink_blocked") {
      indexDiagnostics.push({
        kind: "chat",
        code: "symlink_blocked",
        message: "conversations.json 为符号链接，已按安全策略跳过。",
      });
    } else if (chatFiles.ids.length > 0) {
      indexDiagnostics.push({
        kind: "chat",
        code: "missing_index",
        message: "缺少 conversations.json 索引，已直接扫描 conversations/*.jsonl 恢复。",
      });
    }

    const allChatIds = new Set<string>([...chatIndexById.keys(), ...chatFiles.ids]);
    for (const id of allChatIds) {
      const indexMeta = chatIndexById.get(id);
      const parsed = await parseChatConversation({
        realSourceDir: realDir,
        conversationId: id,
        indexMeta,
        orphaned: indexMeta === undefined,
      });
      conversations.push(parsed);
    }
  }

  if (includeAgent) {
    const workspacesById = readWorkspacesLookup(realDir, indexDiagnostics);
    workspaces = buildParsedLegacyWorkspaces(workspacesById);
    const agentIndexById = new Map<string, Record<string, unknown>>();
    const agentIndexRead = readContainedJsonFile(realDir, "agent-sessions.json");
    const agentFiles = listSafeJsonlIds(realDir, "agent-sessions");

    if (agentFiles.directoryBlocked) {
      indexDiagnostics.push({
        kind: "agent",
        code: "unreadable_directory",
        message: "agent-sessions 目录不可读或为符号链接。",
      });
    } else if (agentFiles.symlinkSkippedCount > 0) {
      indexDiagnostics.push({
        kind: "agent",
        code: "symlink_blocked",
        message: `agent-sessions 目录中跳过了 ${agentFiles.symlinkSkippedCount} 个符号链接文件。`,
      });
    }

    if (agentIndexRead.status === "ok") {
      if (isRecord(agentIndexRead.data) && Array.isArray(agentIndexRead.data.sessions)) {
        for (const item of agentIndexRead.data.sessions) {
          if (!isRecord(item) || typeof item.id !== "string" || !isSafeLegacyId(item.id)) continue;
          agentIndexById.set(item.id, item);
        }
      } else {
        indexDiagnostics.push({
          kind: "agent",
          code: "corrupted_index",
          message: "agent-sessions.json 格式损坏，已切换为按 agent-sessions/*.jsonl 恢复。",
        });
      }
    } else if (agentIndexRead.status === "corrupted") {
      indexDiagnostics.push({
        kind: "agent",
        code: "corrupted_index",
        message: "agent-sessions.json 无法解析，已切换为按 agent-sessions/*.jsonl 恢复。",
      });
    } else if (agentIndexRead.status === "symlink_blocked") {
      indexDiagnostics.push({
        kind: "agent",
        code: "symlink_blocked",
        message: "agent-sessions.json 为符号链接，已按安全策略跳过。",
      });
    } else if (agentFiles.ids.length > 0) {
      indexDiagnostics.push({
        kind: "agent",
        code: "missing_index",
        message: "缺少 agent-sessions.json 索引，已直接扫描 agent-sessions/*.jsonl 恢复。",
      });
    }

    const allAgentIds = new Set<string>([...agentIndexById.keys(), ...agentFiles.ids]);
    for (const id of allAgentIds) {
      const indexMeta = agentIndexById.get(id);
      const parsed = await parseAgentSession({
        realSourceDir: realDir,
        sessionId: id,
        indexMeta,
        workspacesById,
        orphaned: indexMeta === undefined,
      });
      conversations.push(parsed);
    }
  }

  conversations.sort((left, right) => {
    if (left.metadata.updatedAtMs !== right.metadata.updatedAtMs) {
      return right.metadata.updatedAtMs - left.metadata.updatedAtMs;
    }
    return left.sessionKey.localeCompare(right.sessionKey);
  });

  const sourceFingerprint = sha256Hex(
    JSON.stringify({
      sourceDir: realDir,
      diagnostics: indexDiagnostics,
      workspaces: workspaces.map((ws) => [
        ws.workspaceId,
        ws.name ?? "",
        ws.slug ?? "",
        ws.rootKind,
        ws.originalRootPath ?? "",
        ws.rootStatus,
        ws.canonicalPathKey ?? "",
      ]),
      sessions: conversations.map((conv) => [
        conv.sessionKey,
        conv.originFingerprint,
        conv.contentHash,
        conv.unreadable,
        conv.empty,
        conv.missingRecordFile,
      ]),
    }),
  ).slice(0, 32);

  return {
    sourceDir: realDir,
    label: options.label ?? realDir,
    sourceFingerprint,
    indexDiagnostics,
    workspaces,
    conversations,
  };
}
