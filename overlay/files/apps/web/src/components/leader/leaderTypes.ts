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

export interface LeaderAwarenessScope {
  readonly kind: "none" | "all_local" | "projects";
  readonly projectIds: readonly string[];
}

export type ImDelegationMode = "always_ask" | "scoped_auto" | "deny";
export type ImProgressReportMode = "silent" | "completion_and_blocked" | "phase_summary";
export type CapabilityTier = "observe" | "propose" | "scoped_dispatch" | "full_crew";

export interface NavigatorPluginToolPolicy {
  readonly mode: "inherit" | "none" | "allowlist";
  readonly tools?: readonly string[];
}

export function normalizePluginToolPolicy(
  policy?: NavigatorPluginToolPolicy | null,
): NavigatorPluginToolPolicy {
  if (!policy) return { mode: "inherit" };
  if (policy.mode === "none") return { mode: "none" };
  if (policy.mode === "allowlist") {
    return {
      mode: "allowlist",
      tools: Array.isArray(policy.tools)
        ? [...new Set(policy.tools.map((s) => s.trim()).filter(Boolean))]
        : [],
    };
  }
  return { mode: "inherit" };
}

export type ItemStatus = "open" | "in_progress" | "waiting_user" | "snoozed" | "done" | "cancelled";
export type ItemPriority = "low" | "normal" | "high" | "urgent";

export interface NavigatorItemLinkRecord {
  readonly id: string;
  readonly itemId: string;
  readonly linkKind: string;
  readonly targetId: string;
  readonly label: string;
  readonly createdAt: number;
}

export interface NavigatorItemRecord {
  readonly id: string;
  readonly leaderId: string;
  readonly title: string;
  readonly description: string;
  readonly doneMeans: string;
  readonly status: ItemStatus;
  readonly priority: ItemPriority;
  readonly version: number;
  readonly othersLastEventId: number;
  readonly latestEventSeq: number;
  readonly owedMailCount: number;
  readonly snoozedUntil: number | null;
  readonly cancelledBy: "owner" | "system" | null;
  readonly sourceOrigin: string;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly closedAt: number | null;
  readonly links: readonly NavigatorItemLinkRecord[];
}

export interface NavigatorItemEventRecord {
  readonly seq: number;
  readonly eventId: string;
  readonly itemId: string;
  readonly leaderId: string;
  readonly action: string;
  readonly actorKind: string;
  readonly actorRunId: string | null;
  readonly payload: Record<string, unknown>;
  readonly mail: "none" | "owed" | "sent";
  readonly createdAt: number;
}

export interface NavigatorItemsSummary {
  readonly openCount: number;
  readonly inProgressCount: number;
  readonly waitingUserCount: number;
  readonly snoozedCount: number;
  readonly doneCount: number;
  readonly cancelledCount: number;
  readonly owedMailCount: number;
}

export type InquiryKind =
  | "ask"
  | "offer"
  | "peer_create"
  | "crew_dispatch"
  | "memory_guard"
  | "squad_handoff";
export type InquiryStatus = "pending" | "accepted" | "rejected" | "cancelled";

export interface AskOption {
  readonly id: string;
  readonly label: string;
  readonly description?: string;
  readonly recommended?: boolean;
}

export interface AskInquiryPayload {
  readonly question: string;
  readonly options: readonly AskOption[];
  readonly multiSelect?: boolean;
  readonly allowCustomText?: boolean;
}

export interface OfferInquiryPayload {
  readonly actionType: "create_item" | "update_item" | "dispatch_crew" | "apply_template" | "custom";
  readonly rationale: string;
  readonly doneMeans?: string;
  readonly fields: Readonly<Record<string, unknown>>;
}

export interface PeerCreateInquiryPayload {
  readonly name: string;
  readonly avatar?: string;
  readonly role: string;
  readonly templateId?: string;
  readonly awarenessScope: LeaderAwarenessScope;
  readonly dispatchProjectIds: readonly string[];
  readonly capabilityTier: CapabilityTier;
  readonly pluginToolPolicy?: NavigatorPluginToolPolicy;
}

export interface CrewDispatchInquiryPayload {
  readonly crewId: string;
  readonly projectId: string;
  readonly projectTitle?: string;
  readonly title: string;
  readonly prompt: string;
  readonly itemId?: string;
}

export interface MemoryGuardInquiryPayload {
  readonly scope: "private" | `group:${string}`;
  readonly note?: string;
  readonly relativePath: string;
  readonly previousSha256: string;
  readonly nextSha256: string;
  readonly proposedText: string;
  readonly shrinkRatio: number;
  readonly previousChars: number;
  readonly nextChars: number;
  readonly previousHeadings: number;
  readonly nextHeadings: number;
  readonly diffPreview: string;
}

export interface SquadHandoffInquiryPayload {
  readonly handoffId: string;
  readonly squadId: string;
  readonly squadName: string;
  readonly fromLeaderId: string;
  readonly fromLeaderName: string;
  readonly toLeaderId: string;
  readonly toLeaderName: string;
  readonly title: string;
  readonly message: string;
  readonly requestedAction: "consult" | "review" | "dispatch";
  readonly projectId?: string;
  readonly projectTitle?: string;
  readonly itemId?: string;
  readonly hopCount: number;
  readonly escalationReasons: readonly string[];
}

export type InquiryPayload =
  | AskInquiryPayload
  | OfferInquiryPayload
  | PeerCreateInquiryPayload
  | CrewDispatchInquiryPayload
  | MemoryGuardInquiryPayload
  | SquadHandoffInquiryPayload;

export type SquadTopology = "hub_only" | "bounded_handoff";
export type SquadHandoffAction = "consult" | "review" | "dispatch";
export type SquadHandoffState =
  | "pending_approval"
  | "queued"
  | "launching"
  | "running"
  | "completed"
  | "failed"
  | "cancelled"
  | "rejected";

export interface SquadMemberRecord {
  readonly squadId: string;
  readonly leaderId: string;
  readonly roleLabel: string;
  readonly status: "active" | "stopped";
  readonly stoppedThroughSequence: number;
  readonly frozenItems: readonly string[];
  readonly joinedAt: number;
  readonly updatedAt: number;
}

export interface SquadHandoffRecord {
  readonly handoffId: string;
  readonly squadId: string;
  readonly squadSequence: number;
  readonly fromLeaderId: string;
  readonly toLeaderId: string;
  readonly parentHandoffId: string | null;
  readonly hopCount: number;
  readonly itemId: string | null;
  readonly projectId: string | null;
  readonly title: string;
  readonly message: string;
  readonly requestedAction: SquadHandoffAction;
  readonly escalationReasons: readonly string[];
  readonly inquiryId: string | null;
  readonly approvalGrant: string;
  readonly state: SquadHandoffState;
  readonly targetThreadId: string | null;
  readonly targetRunId: string | null;
  readonly leaseEpoch: number;
  readonly leaseExpiresAt: number | null;
  readonly outcome: string | null;
  readonly lastError: string | null;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface SquadRecord {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly topology: SquadTopology;
  readonly hubLeaderId: string;
  readonly maxHops: number;
  readonly sequence: number;
  readonly frozenItems: readonly string[];
  readonly status: "active" | "archived";
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly members: readonly SquadMemberRecord[];
  readonly handoffs: readonly SquadHandoffRecord[];
}

export interface NavigatorInquiryRecord {
  readonly id: string;
  readonly leaderId: string;
  readonly threadId: string;
  readonly runId: string | null;
  readonly kind: InquiryKind;
  readonly status: InquiryStatus;
  readonly title: string;
  readonly summary: string;
  readonly payload: InquiryPayload;
  readonly payloadHash: string;
  readonly result: Record<string, unknown> | null;
  readonly idempotencyKey: string | null;
  readonly itemId: string | null;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly decidedAt: number | null;
}

export type CrewRunState =
  | "pending_approval"
  | "queued"
  | "launching"
  | "running"
  | "completed"
  | "failed"
  | "cancelled";

export interface CrewSlotBudgetView {
  readonly activeGlobal: number;
  readonly maxGlobal: number;
  readonly maxPerProject: number;
  readonly activeByProject: Readonly<Record<string, number>>;
  readonly activeCrewIds: readonly string[];
  readonly queuedCount: number;
}

export interface CrewRunRecord {
  readonly crewId: string;
  readonly threadId: string;
  readonly leaderId: string;
  readonly itemId: string | null;
  readonly projectId: string;
  readonly parentThreadId: string;
  readonly parentRunId: string | null;
  readonly clientRequestId: string;
  readonly title: string;
  readonly prompt: string;
  readonly state: CrewRunState;
  readonly approvalGrant: "whitelist" | "explicit";
  readonly leaseEpoch: number;
  readonly leaseExpiresAt: number | null;
  readonly autoCodingUsed: number;
  readonly terminalOutcome: string | null;
  readonly digestState: "none" | "pending" | "dispatched" | "skipped";
  readonly digestDueAt: number | null;
  readonly lastError: string | null;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export type PatrolKind =
  | "items_due"
  | "threads_attention"
  | "git_repo_health"
  | "pr_ci_watch"
  | "custom_digest";

export type PatrolOutcome = "silent_clean" | "flagged" | "woke_llm" | "skipped_paused" | "error";

export interface NavigatorPatrolRecord {
  readonly id: string;
  readonly leaderId: string;
  readonly name: string;
  readonly kind: PatrolKind;
  readonly enabled: boolean;
  readonly intervalMinutes: number;
  readonly projectIds: readonly string[];
  readonly config: Readonly<Record<string, unknown>>;
  readonly lastRunAt: number | null;
  readonly nextRunAt: number | null;
  readonly lastFingerprint: string | null;
  readonly lastStatus: string;
  readonly lastSummary: string;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface NavigatorPatrolRunRecord {
  readonly runId: string;
  readonly patrolId: string;
  readonly leaderId: string;
  readonly startedAt: number;
  readonly finishedAt: number;
  readonly outcome: PatrolOutcome;
  readonly tokensAvoided: number;
  readonly fingerprint: string | null;
  readonly summary: string;
  readonly itemId: string | null;
}

export interface NavigatorPatrolSummary {
  readonly totalCount: number;
  readonly enabledCount: number;
  readonly lastOutcome: string | null;
  readonly tokensAvoidedTotal: number;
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

export interface NavigatorTemplatePatrolPreset {
  readonly name: string;
  readonly nameEn: string;
  readonly kind: PatrolKind;
  readonly intervalMinutes: number;
  readonly config?: Readonly<Record<string, unknown>>;
}

export interface NavigatorScenarioTemplate {
  readonly id: string;
  readonly name: string;
  readonly nameEn: string;
  readonly tagline: string;
  readonly taglineEn: string;
  readonly description: string;
  readonly descriptionEn: string;
  readonly avatar: string;
  readonly defaultCapabilityTier: CapabilityTier;
  readonly recommendedPluginTools: readonly string[];
  readonly soulMarkdown: string;
  readonly soulMarkdownEn: string;
  readonly crewGuidelinesMarkdown: string;
  readonly crewGuidelinesMarkdownEn: string;
  readonly defaultPatrols: readonly NavigatorTemplatePatrolPreset[];
}

export interface NavigatorPluginToolDescriptor {
  readonly pluginId: string;
  readonly pluginName: string;
  readonly name: string;
  readonly title: string;
  readonly description: string;
  readonly readOnly: boolean;
  readonly confirm: boolean;
}

export interface NavigatorCatalogResponse {
  readonly templates: readonly NavigatorScenarioTemplate[];
  readonly pluginTools: readonly NavigatorPluginToolDescriptor[];
}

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
  readonly awarenessScope: LeaderAwarenessScope;
  readonly dispatchProjectIds?: readonly string[];
  readonly capabilityTier?: CapabilityTier;
  readonly pluginToolPolicy?: NavigatorPluginToolPolicy;
  readonly templateId?: string | null;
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
  readonly pendingInquiryCount?: number;
  readonly itemsSummary?: NavigatorItemsSummary;
  readonly crewBudget?: CrewSlotBudgetView;
  readonly patrolsSummary?: NavigatorPatrolSummary;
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

export interface LeaderPluginApprovalItem {
  readonly id: string;
  readonly threadId: string;
  readonly runId?: string;
  readonly pluginId: string;
  readonly toolName: string;
  readonly inputSummary: string;
  readonly createdAt: string;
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
  readonly pluginApprovals?: readonly LeaderPluginApprovalItem[];
  readonly inquiries?: readonly NavigatorInquiryRecord[];
  readonly itemsSummary?: NavigatorItemsSummary;
  readonly crewBudget?: CrewSlotBudgetView;
  readonly patrolsSummary?: NavigatorPatrolSummary;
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

export async function leaderRequest<T>(
  path: string,
  payload?: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<T> {
  const token = await readDesktopPrimaryBearerToken();
  if (!token) throw new Error("请先连接本机服务。");
  const res = await fetch(`/api/xtwork/im/${path}`, {
    headers: {
      Authorization: `Bearer ${token}`,
      ...(payload ? { "Content-Type": "application/json" } : {}),
    },
    ...(signal ? { signal } : {}),
    ...(payload ? { method: "POST", body: JSON.stringify(payload) } : {}),
  });
  const value = await res.json();
  if (!res.ok) {
    const err = new Error(typeof value?.error === "string" ? value.error : "领航员服务暂不可用。");
    Object.assign(err, { status: res.status, data: value });
    throw err;
  }
  return value as T;
}
