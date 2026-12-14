import { readDesktopPrimaryBearerToken } from "../../environments/primary/desktopAuth";
import { useClientSettings } from "../../hooks/useSettings";
import type { RemoteImChannel } from "../settings/remoteImThemes";

export type NavigatorLang = "zh" | "en";

export function useNavigatorLang(): NavigatorLang {
  const language = useClientSettings((settings) => settings.language);
  return language === "en" ? "en" : "zh";
}

export function emitNavigatorsChanged(): void {
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent("xtwork:leaders-changed"));
  }
}

export function emitNavigatorCardsChanged(threadId?: string): void {
  if (typeof window !== "undefined") {
    window.dispatchEvent(
      new CustomEvent("xtwork:navigator-cards-changed", {
        detail: threadId ? { threadId } : undefined,
      }),
    );
  }
}

export function emitOpenNavigatorConfig(leaderId?: string): void {
  if (typeof window !== "undefined") {
    window.dispatchEvent(
      new CustomEvent("xtwork:open-navigator-config", {
        detail: leaderId ? { leaderId } : undefined,
      }),
    );
  }
}

export interface LeaderMemoryItem {
  readonly id: string;
  readonly leaderId: string;
  readonly scope: string;
  readonly owner: "user" | "bot";
  readonly text: string;
  readonly source: "manual" | "remember_command" | "auto" | "legacy_markdown";
  readonly sourceThreadId: string | null;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly inContext: boolean;
}

export interface LeaderMemoryListResponse {
  readonly scope: string;
  readonly entries: readonly LeaderMemoryItem[];
  readonly usedChars: number;
  readonly budgetChars: number;
  readonly omittedCount: number;
  readonly maxEntries?: number;
  readonly maxEntryChars?: number;
}

export interface LeaderMentionItem {
  readonly id: string;
  readonly leaderId: string;
  readonly leaderName: string;
  readonly leaderAvatar: string;
  readonly originThreadId: string;
  readonly targetThreadId: string | null;
  readonly targetRunId: string | null;
  readonly prompt: string;
  readonly replyText: string | null;
  readonly error: string | null;
  readonly status: "queued" | "running" | "completed" | "failed";
  readonly excerptIncluded: boolean;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly completedAt: number | null;
}

export interface LeaderMemoryReceiptItem {
  readonly id: string;
  readonly leaderId: string;
  readonly leaderName: string;
  readonly leaderAvatar: string;
  readonly scope: string;
  readonly owner: "user" | "bot";
  readonly text: string;
  readonly source: "manual" | "remember_command" | "auto" | "legacy_markdown";
  readonly sourceThreadId: string | null;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export type WorkCardWorkspaceMode = "read" | "write";
export type WorkCardOutcomeKind = "completed" | "needs_user" | "failed" | "stopped";
export type WorkCardWaitingReason =
  | "checkout_busy"
  | "capacity"
  | "navigator_paused"
  | "preparing"
  | "approval"
  | "user_input"
  | "stopping";
export type WorkCardReportState = "pending" | "delivered" | "failed" | null;

export interface WorkCardDeliverable {
  readonly path: string;
  readonly title: string;
}

export interface WorkCard {
  readonly taskId: string;
  readonly threadId: string;
  readonly originMessageId: string;
  readonly dispatchGroupId: string;
  readonly assigneeLeaderId: string;
  readonly assigneeName: string;
  readonly title: string;
  readonly projectId: string | null;
  readonly projectTitle: string;
  readonly isNoProject: boolean;
  readonly workspaceMode: WorkCardWorkspaceMode;
  readonly status: LeaderTaskStatus;
  readonly outcomeKind: WorkCardOutcomeKind | null;
  readonly waitingReason: WorkCardWaitingReason | null;
  readonly resultSummary: string | null;
  readonly blockedReason: string | null;
  readonly deliverables: readonly WorkCardDeliverable[];
  readonly reportState: WorkCardReportState;
  readonly revision: number;
}

export type WorkCardSseEvent =
  | { readonly type: "snapshot"; readonly tasks: readonly WorkCard[] }
  | { readonly type: "upsert"; readonly task: WorkCard }
  | { readonly type: "remove"; readonly taskId: string; readonly revision: number }
  | { readonly type: "heartbeat" };

export interface PrimaryLeaderResponse {
  readonly primaryLeaderId: string | null;
  readonly leader: LeaderProfile | null;
  readonly onboardingRequired: boolean;
}

export interface CreatePrimaryLeaderResponse {
  readonly primaryLeaderId: string;
  readonly leader: LeaderProfile;
  readonly threadId: string;
}

export type ContinueWorkTaskDelivery = "steered" | "queued" | "started";

export interface ContinueWorkTaskResponse {
  readonly task?: LeaderTaskItem;
  readonly card?: WorkCard;
  readonly continuation: {
    readonly taskId: string;
    readonly threadId: string;
    readonly runId: string | null;
    readonly delivery: ContinueWorkTaskDelivery;
    readonly replayed?: boolean;
  };
}

export interface PromoteWorkThreadResponse {
  readonly projectId: string;
  readonly threadId: string;
  readonly task?: LeaderTaskItem;
  readonly card?: WorkCard;
}

export interface StopWorkTaskResponse {
  readonly task?: LeaderTaskItem;
  readonly stop?: unknown;
}

export interface DispatchedWorkThreadSummary {
  readonly taskId: string;
  readonly threadId: string;
  readonly title: string;
  readonly assigneeLeaderId: string;
  readonly assigneeName: string;
  readonly originLeaderId: string | null;
  readonly originThreadId: string | null;
  readonly projectId: string | null;
  readonly status: LeaderTaskStatus;
  readonly workspaceMode: WorkCardWorkspaceMode;
  readonly waitingReason: WorkCardWaitingReason | null;
  readonly outcomeKind: WorkCardOutcomeKind | null;
  readonly revision: number;
}

export interface NavigatorThreadCardsResponse {
  readonly mentions: readonly LeaderMentionItem[];
  readonly memoryReceipts: readonly LeaderMemoryReceiptItem[];
  readonly tasks?: readonly WorkCard[];
}

export interface LeaderAwarenessScope {
  readonly kind: "none" | "all_local" | "projects";
  readonly projectIds: readonly string[];
}

export type ImDelegationMode = "always_ask" | "scoped_auto" | "deny";
export type ImProgressReportMode = "silent" | "completion_and_blocked" | "phase_summary";

export interface ImAudiencePolicy {
  readonly delegationMode: ImDelegationMode;
  readonly progressReportMode: ImProgressReportMode;
  readonly allowedProjectIds: readonly string[];
}

export interface ImDelegationPolicy {
  readonly ownerDm: ImAudiencePolicy;
  readonly group: ImAudiencePolicy;
}

export const DEFAULT_IM_DELEGATION_POLICY: ImDelegationPolicy = {
  ownerDm: {
    delegationMode: "always_ask",
    progressReportMode: "completion_and_blocked",
    allowedProjectIds: [],
  },
  group: {
    delegationMode: "always_ask",
    progressReportMode: "completion_and_blocked",
    allowedProjectIds: [],
  },
};

export function normalizeImPolicy(policy?: ImDelegationPolicy | null): ImDelegationPolicy {
  if (!policy) return DEFAULT_IM_DELEGATION_POLICY;
  const ownerDmMode: ImDelegationMode =
    policy.ownerDm?.delegationMode === "scoped_auto" || policy.ownerDm?.delegationMode === "deny"
      ? policy.ownerDm.delegationMode
      : "always_ask";
  const groupMode: ImDelegationMode =
    policy.group?.delegationMode === "deny" ? "deny" : "always_ask";
  const normReport = (value?: string): ImProgressReportMode =>
    value === "silent" || value === "phase_summary" || value === "completion_and_blocked"
      ? value
      : "completion_and_blocked";
  return {
    ownerDm: {
      delegationMode: ownerDmMode,
      progressReportMode: normReport(policy.ownerDm?.progressReportMode),
      allowedProjectIds: Array.isArray(policy.ownerDm?.allowedProjectIds)
        ? [...new Set(policy.ownerDm.allowedProjectIds.filter((id) => typeof id === "string" && id.length > 0))]
        : [],
    },
    group: {
      delegationMode: groupMode,
      progressReportMode: normReport(policy.group?.progressReportMode),
      allowedProjectIds: [],
    },
  };
}

export interface LeaderProfile {
  readonly id: string;
  readonly name: string;
  readonly avatar: string;
  readonly role: string;
  readonly status: "active" | "paused" | "archived";
  readonly pinnedThreadId: string | null;
  readonly defaultProjectId?: string | null;
  readonly awarenessScope: LeaderAwarenessScope;
  readonly ownerDmDesktopGrants: readonly string[];
  readonly imPolicy?: ImDelegationPolicy;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface LeaderConnectionSummary {
  readonly id?: string;
  readonly platform: RemoteImChannel;
  readonly lifecycleState?: string;
  readonly state?: string;
  readonly paused?: boolean;
  readonly leaderPaused?: boolean;
  readonly botName?: string;
  readonly leaderId?: string;
  readonly bindingId?: string;
  readonly bindingEpoch?: number;
  readonly desiredLeaderId?: string;
  readonly desiredBindingId?: string;
  readonly desiredBindingEpoch?: number;
  readonly syncPending?: boolean;
}

export interface LeaderBindingSummary {
  readonly bindingId: string;
  readonly connectionId: string;
  readonly epoch: number;
  readonly platform?: string | null;
  readonly claimed?: boolean;
}

export type LeaderTaskStatus = "queued" | "in_progress" | "blocked" | "done" | "cancelled";

export interface LeaderTaskItem {
  readonly id: string;
  readonly leaderId: string;
  readonly leaderName: string;
  readonly leaderAvatar: string;
  readonly todoItemId: string | null;
  readonly title: string;
  readonly description: string;
  readonly projectId: string | null;
  readonly status: LeaderTaskStatus;
  readonly tags: readonly string[];
  readonly blockedReason: string | null;
  readonly resultSummary: string | null;
  readonly handoffNote: string | null;
  readonly handoffFromLeaderId: string | null;
  readonly threadId: string | null;
  readonly runId: string | null;
  readonly attemptCount: number;
  readonly maxAttempts: number;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly startedAt: number | null;
  readonly completedAt: number | null;
  readonly originLeaderId?: string | null;
  readonly originThreadId?: string | null;
  readonly originRunId?: string | null;
  readonly originRequestMessageId?: string | null;
  readonly originMessageId?: string | null;
  readonly dispatchGroupId?: string | null;
  readonly workspaceMode?: WorkCardWorkspaceMode;
  readonly outcomeKind?: WorkCardOutcomeKind | null;
  readonly waitingReason?: WorkCardWaitingReason | null;
  readonly deliverables?: readonly WorkCardDeliverable[];
  readonly revision?: number;
}

export interface LeaderTaskSummaryCounts {
  readonly queuedCount: number;
  readonly inProgressCount: number;
  readonly blockedCount: number;
  readonly doneCount: number;
  readonly totalActiveCount: number;
}

export interface LeaderTaskListResponse {
  readonly tasks: readonly LeaderTaskItem[];
  readonly counts: LeaderTaskSummaryCounts;
}

export type LeaderInstructionUpdateStatus = "up_to_date" | "update_available" | "dismissed";

export interface LeaderInstructionUpdateInfo {
  readonly status: LeaderInstructionUpdateStatus;
  readonly templateId: string;
  readonly templateLabel: string;
  readonly templateLabelEn: string;
  readonly currentVersion: number;
  readonly latestVersion: number;
  readonly customized: boolean;
  readonly currentRole: string;
  readonly recommendedRole: string;
  readonly recommendedRoleEn: string;
  readonly appendSnippet: string;
  readonly appendSnippetEn: string;
  readonly changelog: string;
  readonly changelogEn: string;
  readonly canRevert: boolean;
}

export type ScheduledTaskConcurrencyPolicy = "forbid" | "forbid_unarchived" | "allow";

export interface ScheduledTaskGuardItem {
  readonly taskId: string;
  readonly concurrencyPolicy: ScheduledTaskConcurrencyPolicy;
  readonly consecutiveFailures: number;
  readonly maxConsecutiveFailures: number;
  readonly circuitOpen: boolean;
  readonly circuitOpenedAt: string | null;
  readonly circuitReason: string | null;
  readonly lastSpawnedThreadId: string | null;
  readonly lastSkippedAt: string | null;
  readonly lastSkipReason: string | null;
  readonly humanEnableRequired: boolean;
  readonly updatedAt: string;
}

export interface LeaderListItem {
  readonly leader: LeaderProfile;
  readonly bindings: readonly LeaderBindingSummary[];
  readonly boundPlatforms?: readonly string[];
  readonly connections: readonly LeaderConnectionSummary[];
  readonly needsYouCount: number;
  readonly runningCount: number;
  readonly startingCount?: number;
  readonly waitingCount?: number;
  readonly failedCount?: number;
  readonly completedCount?: number;
  readonly latestCompletedKey?: string | null;
  readonly latestCompletedAtMs?: number | null;
  readonly pendingApprovalCount: number;
  readonly pausedPendingCount: number;
  readonly taskCounts?: LeaderTaskSummaryCounts;
  readonly hasInstructionUpdate?: boolean;
}

export interface LeaderScopedThread {
  readonly threadId: string;
  readonly projectId: string;
  readonly projectTitle: string;
  readonly title: string;
  readonly phase: string;
  readonly headline: string;
  readonly detail?: string;
  readonly replyAudience: "local_only" | "owner_dm" | "group";
  readonly isProtected: boolean;
  readonly updatedAt: string;
  readonly pendingApprovalCount: number;
}

export interface LeaderApprovalItem {
  readonly id: string;
  readonly turnId: string;
  readonly threadId?: string;
  readonly leaderId: string;
  readonly toolName: string;
  readonly replyAudience: "local_only" | "owner_dm" | "group";
  readonly details: string;
  readonly snapshotHash?: string;
  readonly targetScope?: string;
  readonly targetChatId?: string;
  readonly targetChatName?: string;
  readonly contentSnapshot?: string;
  readonly contentPreview?: string;
}

export interface LeaderPausedItem {
  readonly id: string;
  readonly connectionId: string;
  readonly platform: RemoteImChannel;
  readonly chatId: string;
  readonly chatKind: string;
  readonly chatName?: string | null;
  readonly senderName?: string | null;
  readonly idempotencyKey?: string | null;
  readonly leaderId?: string | null;
  readonly bindingId?: string | null;
  readonly bindingEpoch?: number | null;
  readonly body: string;
  readonly createdAt: number;
}

export interface LeaderOverview {
  readonly leader: LeaderProfile;
  readonly bindings?: readonly LeaderBindingSummary[];
  readonly boundPlatforms?: readonly string[];
  readonly connections: readonly LeaderConnectionSummary[];
  readonly pausedPending: readonly LeaderPausedItem[];
  readonly needsYou: {
    readonly snapshotSequence: number;
    readonly needsYouCount: number;
    readonly runningCount: number;
    readonly startingCount?: number;
    readonly waitingCount?: number;
    readonly completedCount: number;
    readonly failedCount: number;
    readonly latestCompletedKey?: string | null;
    readonly latestCompletedAtMs?: number | null;
    readonly pendingApprovalCount: number;
    readonly threads: readonly LeaderScopedThread[];
  };
  readonly approvals: readonly LeaderApprovalItem[];
  readonly tasks?: readonly LeaderTaskItem[];
  readonly taskCounts?: LeaderTaskSummaryCounts;
  readonly instructionUpdate?: LeaderInstructionUpdateInfo;
}

export function navigatorChannelLabel(platform: RemoteImChannel, lang: NavigatorLang): string {
  if (lang === "en") {
    if (platform === "feishu") return "Feishu";
    if (platform === "wecom") return "WeCom";
    if (platform === "wechat") return "WeChat";
    return platform;
  }
  if (platform === "feishu") return "飞书";
  if (platform === "wecom") return "企业微信";
  if (platform === "wechat") return "微信";
  return platform;
}

export const LEADER_ROLE_TEMPLATES: readonly {
  readonly id: string;
  readonly label: string;
  readonly labelEn: string;
  readonly prompt: string;
  readonly promptEn: string;
}[] = [
  {
    id: "assistant",
    label: "私人助理",
    labelEn: "Personal Assistant",
    prompt: "你是我的日常工作领航员。帮我跟进各项任务进展、整理待办与笔记，并在需要我决策时简明直接地提醒我。",
    promptEn: "You are my daily work Navigator. Track task progress, organize todos and notes, and flag decisions concisely when my input is needed.",
  },
  {
    id: "group",
    label: "群聊帮手",
    labelEn: "Group Helper",
    prompt: "你在群里负责接单、同步进展和总结讨论。只公开当前群的协作结论，回答简洁清晰。",
    promptEn: "You handle group requests, sync progress, and summarize discussions. Keep replies concise and limited strictly to the current group context.",
  },
  {
    id: "coding",
    label: "编程搭档",
    labelEn: "Coding Partner",
    prompt: "你是我的技术搭档，协助拆解开发任务、跟踪各分支与测试状态，并重点提示风险和阻塞项。",
    promptEn: "You are my engineering partner. Break down tasks, track branch and test status, and surface risks or blockers early.",
  },
  {
    id: "translator",
    label: "翻译",
    labelEn: "Translator",
    prompt: "你是双语沟通助手，帮我准确翻译文档、邮件与消息，保持语气自然、术语一致。",
    promptEn: "You are a bilingual translator. Translate documents, emails, and messages accurately with consistent terminology and natural tone.",
  },
  {
    id: "study",
    label: "学习搭档",
    labelEn: "Study Partner",
    prompt: "你是我的学习搭档，帮我拆解复杂概念、整理知识卡片并制定循序渐进的练习计划。",
    promptEn: "You are my study partner. Break down complex topics, build structured notes, and create step-by-step practice plans.",
  },
  {
    id: "habit",
    label: "习惯教练",
    labelEn: "Habit Coach",
    prompt: "你是我的习惯教练，帮我跟踪日常目标、复盘卡点并给出可执行的小步调整建议。",
    promptEn: "You are my habit coach. Track daily goals, review friction points, and suggest small actionable adjustments.",
  },
];

export type LeaderApiError = Error & {
  readonly status: number;
  readonly code?: string;
};

export function createLeaderApiError(
  message: string,
  status: number,
  code?: string,
): LeaderApiError {
  const error = new Error(message) as LeaderApiError;
  Object.defineProperty(error, "status", { value: status, enumerable: true });
  if (code !== undefined) {
    Object.defineProperty(error, "code", { value: code, enumerable: true });
  }
  return error;
}

export function isLeaderApiError(error: unknown): error is LeaderApiError {
  return error instanceof Error && typeof Reflect.get(error, "status") === "number";
}

export async function leaderApiRequest<T>(
  path: string,
  options: {
    readonly method?: "GET" | "POST" | "PATCH" | "DELETE";
    readonly body?: unknown;
    readonly signal?: AbortSignal;
  } = {},
): Promise<T> {
  const token = await readDesktopPrimaryBearerToken();
  if (!token) throw createLeaderApiError("请先连接本机服务。", 401, "NO_DESKTOP_TOKEN");
  const hasBody = options.body !== undefined;
  const method = options.method ?? (hasBody ? "POST" : "GET");
  const res = await fetch(`/api/xtwork/im/${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(hasBody ? { "Content-Type": "application/json" } : {}),
    },
    ...(options.signal ? { signal: options.signal } : {}),
    ...(hasBody ? { body: JSON.stringify(options.body) } : {}),
  });
  if (!res.ok) {
    const rawErrorText = await res.text().catch(() => "");
    let value: Record<string, unknown> | null = null;
    if (rawErrorText.trim().length > 0) {
      try {
        const parsed = JSON.parse(rawErrorText) as unknown;
        if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
          value = parsed as Record<string, unknown>;
        }
      } catch {
        value = null;
      }
    }
    const message =
      value && typeof value.error === "string" && value.error.trim().length > 0
        ? value.error
        : "领航员服务暂不可用。";
    const code =
      value && typeof value.code === "string" && value.code.trim().length > 0
        ? value.code
        : undefined;
    throw createLeaderApiError(message, res.status, code);
  }
  if (res.status === 204 || res.status === 205) {
    return undefined as T;
  }
  const rawText = await res.text();
  if (rawText.trim().length === 0) {
    if (res.headers.get("content-length") === "0") {
      return {} as T;
    }
    throw createLeaderApiError("服务返回了空响应，请重试。", res.status, "INVALID_RESPONSE_BODY");
  }
  try {
    return JSON.parse(rawText) as T;
  } catch {
    throw createLeaderApiError("服务响应解析失败，请重试。", res.status, "INVALID_RESPONSE_BODY");
  }
}

export async function leaderRequest<T>(
  path: string,
  payload?: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<T> {
  return leaderApiRequest<T>(path, {
    ...(payload !== undefined ? { method: "POST", body: payload } : { method: "GET" }),
    ...(signal ? { signal } : {}),
  });
}
