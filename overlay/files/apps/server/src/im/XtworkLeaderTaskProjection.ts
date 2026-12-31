import {
  CommandId,
  MessageId,
  ProjectId,
  RunId,
  ThreadId,
  type OrchestrationV2Notification,
  type OrchestrationV2Run,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import type { OrchestratorV2 } from "../orchestration-v2/Orchestrator.ts";
import type { ProjectionStoreV2 } from "../orchestration-v2/ProjectionStore.ts";
import type { ManagedProjectFolders } from "../project/ManagedProjectFolders.ts";
import type { ProjectService } from "../project/ProjectService.ts";
import {
  isOpenArtifactType,
  isValidArtifactUrl,
  type OpenArtifactType,
} from "@t3tools/shared/xtworkArtifacts";
import { ensureTaskDeliverablesRegistered } from "../xtwork/artifactsEnforcer.ts";
import type { ArtifactsService } from "../xtwork/artifactsService.ts";
import { ImError, hashArgs, imError } from "./XtworkImSecurity.ts";
import type { LeaderStore } from "./XtworkLeaderStore.ts";
import {
  TASK_ROW_COLUMNS_SQL,
  isCancelledInitialLaunchRun,
  normalizeOutcomeKind,
  parseDeliverablesJson,
  type Deliverable,
  type LeaderTaskQueue,
  type LeaderTaskRecord,
  type LeaderTaskStatus,
  type OutcomeKind,
  type TaskRow,
  type TaskWaitingReason,
  type WorkspaceMode,
} from "./XtworkLeaderTaskQueue.ts";
import {
  OrderedPrefixWindow,
  classifyRuntimeBlockerKind,
  isProactiveBlockingRequestKind,
  makeFactTodoKey,
  MAX_CAUSAL_ROOT_TOTAL_BUDGET,
  MAX_SINGLE_THREAD_BUDGET,
  makeNativeRequestTodoKey,
  sha256Hex,
  type ProactiveDeliveryBatchRecord,
  type ProactiveDeliveryMember,
  type ProactiveNavigatorService,
  type ProactiveTodoFactKind,
} from "./XtworkProactiveNavigator.ts";

export const PERMANENT_REPORT_FAILURE_AT = 8_640_000_000_000_000;
export const DEFAULT_REPORT_BACKOFF_MS = 1_000;
export const MAX_REPORT_BACKOFF_MS = 60_000;
export const DEFAULT_REPORT_POLL_INTERVAL_MS = 1_000;
export const DEFAULT_STREAM_RECONNECT_DELAY_MS = 1_000;
export const DEFAULT_RECONCILE_POLL_INTERVAL_MS = 2_000;
export const DEFAULT_ARTIFACT_ENRICHMENT_TIMEOUT_MS = 1_500;
export const MAX_CONCURRENT_ARTIFACT_ENRICHMENTS = 2;
export const NO_PROJECT_TITLE = "无项目";
const MAX_FALLBACK_SUMMARY_CHARS = 500;

export type ReportKind = OutcomeKind;
export type WorkCardReportState = "pending" | "delivered" | "failed" | null;

export interface TaskReportPayload {
  readonly title: string;
  readonly assigneeLeaderId: string;
  readonly assigneeName: string;
  readonly summary: string | null;
  readonly deliverables: readonly Deliverable[];
  readonly blockedReason: string | null;
  readonly workThreadId: string;
  readonly projectId: string | null;
  readonly projectTitle: string;
  readonly outcomeKind: OutcomeKind;
  readonly runId: string;
}

export interface TaskReportRecord {
  readonly rowid?: number;
  readonly taskId: string;
  readonly runId: string;
  readonly reportKind: ReportKind;
  readonly payloadJson: string;
  readonly payloadVersion: number;
  readonly payload: TaskReportPayload | null;
  readonly attempts: number;
  readonly nextAttemptAt: number;
  readonly createdAt: number;
  readonly lastError: string | null;
  readonly deliveredAt: number | null;
  readonly supersededAt: number | null;
  readonly causalRootId: string | null;
  readonly originGeneration: number | null;
  readonly originStopVersion: number | null;
  readonly policyVersion: string | null;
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
  readonly workspaceMode: WorkspaceMode;
  readonly status: LeaderTaskStatus;
  readonly outcomeKind: OutcomeKind | null;
  readonly waitingReason: TaskWaitingReason | null;
  readonly resultSummary: string | null;
  readonly blockedReason: string | null;
  readonly deliverables: readonly Deliverable[];
  readonly reportState: WorkCardReportState;
  readonly revision: number;
}

export type WorkCardSseEvent =
  | { readonly type: "snapshot"; readonly tasks: readonly WorkCard[] }
  | { readonly type: "upsert"; readonly task: WorkCard }
  | { readonly type: "remove"; readonly taskId: string; readonly revision: number }
  | { readonly type: "heartbeat" };

type ReportRow = {
  readonly rowid?: number;
  readonly taskId: string;
  readonly runId: string;
  readonly reportKind: string;
  readonly payloadJson: string;
  readonly payloadVersion?: number | null;
  readonly attempts: number;
  readonly nextAttemptAt: number;
  readonly createdAt: number;
  readonly lastError: string | null;
  readonly deliveredAt: number | null;
  readonly supersededAt: number | null;
  readonly causalRootId?: string | null;
  readonly originGeneration?: number | null;
  readonly originStopVersion?: number | null;
  readonly policyVersion?: string | null;
};

type DueReportRow = ReportRow & {
  readonly originThreadId: string | null;
  readonly originLeaderId: string | null;
  readonly originLeaderStatus: string | null;
};

type PendingCursorFact = {
  readonly seq: number;
  readonly sourceKey: string;
  readonly entityType: string;
  readonly entityId: string;
  readonly fact: Record<string, unknown>;
};

type TaskRunMetaRow = {
  readonly runId: string;
  readonly outcomeKind: string | null;
  readonly resultSummary: string | null;
  readonly blockedReason: string | null;
  readonly deliverablesJson: string;
};

type SseSubscriberEntry = {
  readonly listener: (event: WorkCardSseEvent) => void;
  readonly onShutdown?: () => void;
};

type LeaseStateRow = {
  readonly runId: string;
  readonly state: string;
  readonly stopReason: string | null;
};

type ThreadSnapshotResult = {
  readonly snapshotSequence: number;
  readonly projection: OrchestrationV2ThreadProjection;
};

const PROJECTED_EVENT_TYPES = new Set([
  "run.created",
  "run.updated",
  "provider-turn.updated",
  "runtime-request.updated",
  "message.updated",
  "turn-item.updated",
  "thread.metadata-updated",
  "thread.archived",
  "thread.deleted",
]);

const LEASE_WAITING_REASONS = new Set<TaskWaitingReason>([
  "checkout_busy",
  "capacity",
  "navigator_paused",
  "preparing",
]);

const PERMANENT_ORCHESTRATOR_ERROR_TAGS = new Set([
  "OrchestratorCommandRejectedError",
  "OrchestratorCommandPreviouslyRejectedError",
  "OrchestratorCommandIdConflictError",
  "OrchestratorSubagentThreadReadOnlyError",
  "OrchestratorThreadAboveModeLimitError",
  "OrchestratorRuntimeModeAboveCeilingError",
  "OrchestratorThreadAlreadyExistsError",
  "ProjectionStoreThreadNotFoundError",
]);

const TERMINAL_RUN_STATUSES = new Set([
  "completed",
  "failed",
  "interrupted",
  "cancelled",
  "rolled_back",
]);

const EXECUTING_RUN_STATUSES = new Set([
  "preparing",
  "starting",
  "running",
  "waiting",
]);

const TERMINAL_PROVIDER_TURN_STATUSES = new Set([
  "completed",
  "interrupted",
  "failed",
  "cancelled",
]);

const APPROVAL_RUNTIME_REQUEST_KINDS = new Set<string>([
  "command",
  "file-read",
  "file-change",
  "mcp-elicitation",
  "permission",
]);

export function isApprovalRuntimeRequestKind(kind: string): boolean {
  return APPROVAL_RUNTIME_REQUEST_KINDS.has(kind);
}

export function isUserInputRuntimeRequestKind(kind: string): boolean {
  return kind === "user_input";
}

export function isBlockingRuntimeRequestKind(kind: unknown): boolean {
  return isProactiveBlockingRequestKind(kind);
}

function mapBlockerCategoryToTodoFactKind(kind: unknown): ProactiveTodoFactKind {
  const category = classifyRuntimeBlockerKind(kind);
  if (category === "unknown") return "unknown_blocker";
  return category;
}

function mapRuntimeRequestTerminalStatus(
  status: string,
): "resolved" | "expired" | "cancelled" {
  if (status === "expired") return "expired";
  if (status === "cancelled") return "cancelled";
  return "resolved";
}

function describeRuntimeRequestDetail(kind: unknown, blockedReason: string | null): string {
  if (blockedReason && blockedReason.trim().length > 0) {
    return blockedReason.trim();
  }
  const category = classifyRuntimeBlockerKind(kind);
  if (category === "user_input") return "工作线程正在等待用户回答。";
  if (category === "auth_refresh") return "工作线程正在等待身份认证刷新。";
  if (category === "dynamic_tool_call") return "工作线程正在等待动态工具调用确认。";
  if (category === "approval") return "工作线程正在等待系统审批确认。";
  return "工作线程存在待处理的未知阻塞请求。";
}

export const WORK_REPORT_MESSAGE_PREFIX = "xtwork-report-msg:";

export function deriveReportDispatchIds(
  taskId: string,
  runId: string,
  reportKind: ReportKind,
  payloadVersion?: number,
): { readonly commandId: CommandId; readonly messageId: MessageId } {
  const keyParts =
    reportKind === "needs_user" && payloadVersion !== undefined && payloadVersion > 1
      ? [taskId, runId, reportKind, payloadVersion]
      : [taskId, runId, reportKind];
  const digest = hashArgs(keyParts).slice(0, 24);
  return {
    commandId: CommandId.make(`xtwork-report-cmd:${digest}`),
    messageId: MessageId.make(`${WORK_REPORT_MESSAGE_PREFIX}${digest}`),
  };
}

function stringifyJson(value: unknown): string {
  return JSON.stringify(value);
}

function parseReportPayload(raw: string): TaskReportPayload | null {
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    const obj = parsed as Record<string, unknown>;
    const outcomeKind = normalizeOutcomeKind(obj.outcomeKind);
    if (
      typeof obj.title !== "string" ||
      typeof obj.assigneeLeaderId !== "string" ||
      typeof obj.assigneeName !== "string" ||
      typeof obj.workThreadId !== "string" ||
      typeof obj.projectTitle !== "string" ||
      typeof obj.runId !== "string" ||
      outcomeKind === null
    ) {
      return null;
    }
    const deliverables: Deliverable[] = [];
    if (Array.isArray(obj.deliverables)) {
      for (const item of obj.deliverables) {
        if (
          item &&
          typeof item === "object" &&
          typeof (item as { path?: unknown }).path === "string" &&
          typeof (item as { title?: unknown }).title === "string"
        ) {
          const record = item as { path: string; title: string; artifactUrl?: unknown; artifactType?: unknown };
          const artifactUrl = isValidArtifactUrl(record.artifactUrl) ? record.artifactUrl.trim() : undefined;
          const artifactType = isOpenArtifactType(record.artifactType)
            ? (record.artifactType as OpenArtifactType)
            : undefined;
          deliverables.push({
            path: record.path,
            title: record.title,
            ...(artifactUrl !== undefined ? { artifactUrl } : {}),
            ...(artifactType !== undefined ? { artifactType } : {}),
          });
        }
      }
    }
    return {
      title: obj.title,
      assigneeLeaderId: obj.assigneeLeaderId,
      assigneeName: obj.assigneeName,
      summary: typeof obj.summary === "string" ? obj.summary : null,
      deliverables,
      blockedReason: typeof obj.blockedReason === "string" ? obj.blockedReason : null,
      workThreadId: obj.workThreadId,
      projectId: typeof obj.projectId === "string" ? obj.projectId : null,
      projectTitle: obj.projectTitle,
      outcomeKind,
      runId: obj.runId,
    };
  } catch {
    return null;
  }
}

function hydrateReportRow(row: ReportRow): TaskReportRecord {
  return {
    ...(row.rowid !== undefined ? { rowid: Number(row.rowid) } : {}),
    taskId: row.taskId,
    runId: row.runId,
    reportKind: normalizeOutcomeKind(row.reportKind) ?? "failed",
    payloadJson: row.payloadJson,
    payloadVersion: Number(row.payloadVersion ?? 1),
    payload: parseReportPayload(row.payloadJson),
    attempts: Number(row.attempts ?? 0),
    nextAttemptAt: Number(row.nextAttemptAt),
    createdAt: Number(row.createdAt),
    lastError: row.lastError ?? null,
    deliveredAt: row.deliveredAt === null || row.deliveredAt === undefined ? null : Number(row.deliveredAt),
    supersededAt: row.supersededAt === null || row.supersededAt === undefined ? null : Number(row.supersededAt),
    causalRootId: row.causalRootId == null ? null : String(row.causalRootId),
    originGeneration: row.originGeneration == null ? null : Number(row.originGeneration),
    originStopVersion: row.originStopVersion == null ? null : Number(row.originStopVersion),
    policyVersion: row.policyVersion == null ? null : String(row.policyVersion),
  };
}

function isThreadNotFoundError(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 8 && current != null; depth += 1) {
    if (typeof current === "object") {
      const rec = current as { readonly _tag?: unknown; readonly cause?: unknown };
      if (rec._tag === "ProjectionStoreThreadNotFoundError") return true;
      current = rec.cause;
      continue;
    }
    break;
  }
  return false;
}

export function isPermanentReportDispatchError(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 10 && current != null; depth += 1) {
    if (typeof current === "object") {
      const rec = current as {
        readonly _tag?: unknown;
        readonly code?: unknown;
        readonly message?: unknown;
        readonly cause?: unknown;
      };
      if (typeof rec._tag === "string" && PERMANENT_ORCHESTRATOR_ERROR_TAGS.has(rec._tag)) {
        return true;
      }
      if (
        rec.code === "PERMANENT_REJECTION" ||
        rec.code === "ORIGIN_ARCHIVED" ||
        rec.code === "ORIGIN_DELETED"
      ) {
        return true;
      }
      if (
        typeof rec.message === "string" &&
        (rec.message.includes("was previously rejected") ||
          rec.message.includes("cannot be replayed for"))
      ) {
        return true;
      }
      current = rec.cause;
      continue;
    }
    break;
  }
  return false;
}

function errorMessageText(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  if (typeof error === "object" && error !== null) {
    const rec = error as { readonly message?: unknown; readonly detail?: unknown };
    if (typeof rec.message === "string" && rec.message.trim().length > 0) return rec.message.trim();
    if (typeof rec.detail === "string" && rec.detail.trim().length > 0) return rec.detail.trim();
  }
  return String(error);
}

function mapReportKindToNotificationOutcome(
  kind: ReportKind,
): OrchestrationV2Notification["outcome"] {
  if (kind === "completed") return "completed";
  if (kind === "failed") return "failed";
  if (kind === "stopped") return "cancelled";
  return "updated";
}

function formatNotificationSummary(payload: TaskReportPayload, reportKind: ReportKind): string {
  const prefix =
    reportKind === "completed"
      ? "工作线程已完成"
      : reportKind === "needs_user"
        ? "工作线程需要用户确认"
        : reportKind === "stopped"
          ? "工作线程已停止"
          : "工作线程执行失败";
  return `${prefix}：${payload.title}`;
}

export function formatWorkThreadReportText(
  payload: TaskReportPayload,
  reportKind: ReportKind,
): string {
  const header = formatNotificationSummary(payload, reportKind);
  const lines = [
    `[Work thread report · ${payload.workThreadId}]`,
    header,
    `执行领航员：${payload.assigneeName}`,
    `项目：${payload.projectTitle}`,
  ];
  if (payload.summary) {
    lines.push(`摘要：${payload.summary}`);
  }
  if (payload.blockedReason) {
    lines.push(`待确认/原因：${payload.blockedReason}`);
  }
  if (payload.deliverables.length > 0) {
    lines.push(
      `交付物：${payload.deliverables
        .map((d) =>
          d.artifactUrl !== undefined
            ? `${d.title} (${d.artifactUrl})`
            : `${d.title} (${d.path})`,
        )
        .join("、")}`,
    );
  }
  return lines.join("\n");
}

export function formatProactiveSafeReportText(
  items: readonly {
    readonly taskId: string;
    readonly runId: string;
    readonly reportKind: ReportKind;
    readonly payloadVersion: number;
    readonly payload: TaskReportPayload;
  }[],
): string {
  if (items.length === 0) return "";
  const lines: string[] = [];
  if (items.length === 1) {
    const item = items[0]!;
    lines.push(`[Work thread report · ${item.payload.workThreadId}]`);
    lines.push(formatNotificationSummary(item.payload, item.reportKind));
    lines.push(`任务标识：${item.taskId} · 版本：v${item.payloadVersion} · 状态：${item.reportKind}`);
    lines.push(`执行领航员：${item.payload.assigneeName}`);
    lines.push(`项目：${item.payload.projectTitle}`);
    if (item.payload.deliverables.length > 0) {
      lines.push(`交付物数量：${item.payload.deliverables.length}`);
    }
    return lines.join("\n");
  }
  lines.push(`[Work thread report batch · ${items.length} items]`);
  for (const item of items) {
    const deliverableNote =
      item.payload.deliverables.length > 0
        ? ` · 交付物：${item.payload.deliverables.length}`
        : "";
    lines.push(
      `- ${item.taskId} (${item.payload.workThreadId}) · ${item.reportKind} · v${item.payloadVersion} · ${item.payload.assigneeName} · ${item.payload.projectTitle}${deliverableNote}`,
    );
  }
  return lines.join("\n");
}

export const resolveTaskDoneDeliverables = Effect.fnUntraced(function* (
  service: ArtifactsService,
  input: {
    readonly taskId: string;
    readonly taskTitle: string;
    readonly threadId: string;
    readonly runId: string;
    readonly workspace: string;
    readonly projectId?: string | null;
    readonly summary?: string | null;
    readonly deliverables: readonly Deliverable[];
    readonly now?: number;
    readonly timeoutMs?: number;
    readonly onSettled?: () => void;
  },
) {
  const timeoutMs =
    input.timeoutMs !== undefined && Number.isFinite(input.timeoutMs) && input.timeoutMs > 0
      ? Math.floor(input.timeoutMs)
      : DEFAULT_ARTIFACT_ENRICHMENT_TIMEOUT_MS;
  const fiber = yield* Effect.forkDetach(
    ensureTaskDeliverablesRegistered(service, {
      taskId: input.taskId,
      taskTitle: input.taskTitle,
      threadId: input.threadId,
      runId: input.runId,
      workspace: input.workspace,
      ...(input.projectId !== undefined && input.projectId !== null
        ? { projectId: input.projectId }
        : {}),
      ...(input.summary !== undefined && input.summary !== null && input.summary.trim().length > 0
        ? { summary: input.summary }
        : {}),
      deliverables: input.deliverables.map((deliverable) => ({
        path: deliverable.path,
        title: deliverable.title,
        ...(deliverable.artifactUrl !== undefined ? { artifactUrl: deliverable.artifactUrl } : {}),
        ...(deliverable.artifactType !== undefined ? { artifactType: deliverable.artifactType } : {}),
      })),
      ...(input.now !== undefined ? { now: DateTime.toDate(DateTime.makeUnsafe(input.now)) } : {}),
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          input.onSettled?.();
        }),
      ),
    ),
  );
  const timed = yield* Fiber.join(fiber).pipe(
    Effect.timeoutOption(Duration.millis(timeoutMs)),
    Effect.result,
  );
  if (timed._tag === "Failure" || Option.isNone(timed.success)) {
    yield* Effect.forkDetach(Fiber.interrupt(fiber));
    return null;
  }
  const resolvedValue = timed.success.value;
  const deliverables: Deliverable[] = [];
  for (const entry of resolvedValue.deliverables as readonly unknown[]) {
    if (typeof entry !== "object" || entry === null) continue;
    const record = entry as {
      readonly path?: unknown;
      readonly title?: unknown;
      readonly artifactUrl?: unknown;
      readonly artifactType?: unknown;
    };
    if (typeof record.path !== "string" || typeof record.title !== "string") continue;
    const artifactUrl = isValidArtifactUrl(record.artifactUrl) ? record.artifactUrl.trim() : undefined;
    const artifactType = isOpenArtifactType(record.artifactType)
      ? (record.artifactType as OpenArtifactType)
      : undefined;
    deliverables.push({
      path: record.path,
      title: record.title,
      ...(artifactUrl !== undefined ? { artifactUrl } : {}),
      ...(artifactType !== undefined ? { artifactType } : {}),
    });
  }
  return {
    deliverables,
    autoWrappedCount:
      typeof (resolvedValue as { readonly autoWrappedCount?: unknown }).autoWrappedCount === "number"
        ? (resolvedValue as { readonly autoWrappedCount: number }).autoWrappedCount
        : 0,
  };
});

function buildReportPayload(input: {
  readonly task: LeaderTaskRecord;
  readonly runId: string;
  readonly reportKind: ReportKind;
  readonly projectTitle: string;
  readonly summaryOverride?: string | null;
  readonly blockedReasonOverride?: string | null;
  readonly deliverablesOverride?: readonly Deliverable[];
}): TaskReportPayload {
  const summary =
    input.summaryOverride !== undefined ? input.summaryOverride : input.task.resultSummary;
  const blockedReason =
    input.blockedReasonOverride !== undefined
      ? input.blockedReasonOverride
      : input.task.blockedReason;
  const deliverables =
    input.deliverablesOverride !== undefined
      ? input.deliverablesOverride
      : input.task.deliverables;
  return {
    title: input.task.title,
    assigneeLeaderId: input.task.leaderId,
    assigneeName: input.task.leaderName,
    summary: summary ?? null,
    deliverables,
    blockedReason: blockedReason ?? null,
    workThreadId: input.task.threadId ?? "",
    projectId: input.task.projectId,
    projectTitle: input.projectTitle,
    outcomeKind: input.reportKind,
    runId: input.runId,
  };
}

function compareRuns(a: OrchestrationV2Run, b: OrchestrationV2Run): number {
  if (a.ordinal !== b.ordinal) return a.ordinal - b.ordinal;
  return String(a.id).localeCompare(String(b.id));
}

function runHasRunningProviderTurn(
  projection: OrchestrationV2ThreadProjection,
  run: OrchestrationV2Run,
): boolean {
  const attemptIds = new Set<string>(
    projection.attempts
      .filter((attempt) => attempt.runId === run.id)
      .map((attempt) => attempt.id),
  );
  if (run.activeAttemptId !== null) {
    attemptIds.add(run.activeAttemptId);
  }
  return projection.providerTurns.some(
    (turn) =>
      turn.runAttemptId !== null &&
      attemptIds.has(turn.runAttemptId) &&
      !TERMINAL_PROVIDER_TURN_STATUSES.has(turn.status),
  );
}

function runtimeRequestBelongsToRun(
  projection: OrchestrationV2ThreadProjection,
  request: OrchestrationV2RuntimeRequest,
  run: OrchestrationV2Run,
): boolean {
  const node = projection.nodes.find((candidate) => candidate.id === request.nodeId);
  if (node !== undefined) {
    return node.runId === run.id;
  }
  if (request.providerTurnId !== null) {
    const turn = projection.providerTurns.find((candidate) => candidate.id === request.providerTurnId);
    if (turn?.runAttemptId !== null && turn?.runAttemptId !== undefined) {
      const attempt = projection.attempts.find((candidate) => candidate.id === turn.runAttemptId);
      if (attempt !== undefined) {
        return attempt.runId === run.id;
      }
    }
  }
  if (run.rootNodeId !== null && request.nodeId === run.rootNodeId) {
    return true;
  }
  return projection.nodes.length === 0 && projection.providerTurns.length === 0;
}

function resolveRunIdForRuntimeRequest(
  projection: OrchestrationV2ThreadProjection,
  request: OrchestrationV2RuntimeRequest,
  fallbackRunId: string | null,
): string | null {
  const node = projection.nodes.find((candidate) => candidate.id === request.nodeId);
  if (node !== undefined) {
    return node.runId;
  }
  if (request.providerTurnId !== null) {
    const turn = projection.providerTurns.find((candidate) => candidate.id === request.providerTurnId);
    if (turn?.runAttemptId !== null && turn?.runAttemptId !== undefined) {
      const attempt = projection.attempts.find((candidate) => candidate.id === turn.runAttemptId);
      if (attempt !== undefined) {
        return attempt.runId;
      }
    }
  }
  const rootRun = projection.runs.find((candidate) => candidate.rootNodeId === request.nodeId);
  if (rootRun !== undefined) {
    return rootRun.id;
  }
  return fallbackRunId;
}

export function classifyOpenRuntimeRequestsForRun(
  projection: OrchestrationV2ThreadProjection,
  run: OrchestrationV2Run,
): "approval" | "user_input" | null {
  let hasUserInput = false;
  for (const request of projection.runtimeRequests) {
    if (request.status !== "pending") continue;
    if (!runtimeRequestBelongsToRun(projection, request, run)) continue;
    const category = classifyRuntimeBlockerKind(request.kind);
    if (category === "user_input") {
      hasUserInput = true;
    } else if (isBlockingRuntimeRequestKind(request.kind)) {
      return "approval";
    }
  }
  return hasUserInput ? "user_input" : null;
}

function truncateSummary(text: string): string | null {
  const normalized = text.replace(/\r\n/g, "\n").trim();
  if (!normalized) return null;
  if (normalized.length <= MAX_FALLBACK_SUMMARY_CHARS) return normalized;
  return `${normalized.slice(0, MAX_FALLBACK_SUMMARY_CHARS - 1).trimEnd()}…`;
}

function extractFinalAssistantSummary(
  projection: OrchestrationV2ThreadProjection,
  runId: string,
): string | null {
  const assistantTurnItems = projection.turnItems
    .filter(
      (item): item is Extract<(typeof projection.turnItems)[number], { readonly type: "assistant_message" }> =>
        item.type === "assistant_message" &&
        item.runId === runId &&
        item.status !== "cancelled" &&
        item.status !== "failed" &&
        item.text.trim().length > 0,
    )
    .toSorted((a, b) => a.ordinal - b.ordinal);
  if (assistantTurnItems.length > 0) {
    const finalItem = assistantTurnItems.at(-1)!;
    return truncateSummary(finalItem.text);
  }
  const assistantMessages = projection.messages.filter(
    (msg) => msg.runId === runId && msg.role === "assistant" && msg.text.trim().length > 0,
  );
  if (assistantMessages.length > 0) {
    return truncateSummary(assistantMessages.at(-1)!.text);
  }
  return null;
}

function extractRunFailureReason(
  projection: OrchestrationV2ThreadProjection,
  runId: string,
): string | null {
  const errorItems = projection.turnItems
    .filter(
      (item): item is Extract<(typeof projection.turnItems)[number], { readonly type: "error" }> =>
        item.type === "error" && item.runId === runId,
    )
    .toSorted((a, b) => a.ordinal - b.ordinal);
  const lastErr = errorItems.at(-1);
  if (lastErr) {
    const msg = lastErr.failure?.message?.trim() || lastErr.title?.trim() || "";
    if (msg) return msg;
  }
  return null;
}

function findAnchorAssistantMessageId(
  projection: OrchestrationV2ThreadProjection,
  originRunId: string,
): string | null {
  const candidates = projection.turnItems
    .filter(
      (item): item is Extract<(typeof projection.turnItems)[number], { readonly type: "assistant_message" }> =>
        item.type === "assistant_message" &&
        item.runId === originRunId &&
        item.status === "completed" &&
        item.streaming !== true &&
        item.phase !== "commentary" &&
        item.phase !== "partial_answer" &&
        typeof item.messageId === "string" &&
        item.messageId.trim().length > 0 &&
        (item.text.trim().length > 0 ||
          (item.attachments?.length ?? 0) > 0 ||
          item.textOmitted === true),
    )
    .toSorted((a, b) => a.ordinal - b.ordinal);

  if (candidates.length === 0) return null;
  const finalAnswers = candidates.filter((item) => item.phase === "final_answer");
  if (finalAnswers.length > 0) {
    return finalAnswers.at(-1)!.messageId;
  }
  return candidates.at(-1)!.messageId;
}

function hasStreamingAssistantItemForRun(
  projection: OrchestrationV2ThreadProjection,
  originRunId: string,
): boolean {
  return projection.turnItems.some(
    (item) =>
      item.type === "assistant_message" &&
      item.runId === originRunId &&
      (item.streaming === true || item.status === "running"),
  );
}

export function computeReportState(
  task: Pick<LeaderTaskRecord, "status" | "outcomeKind" | "runId" | "lastSyncedRunId">,
  reports: readonly TaskReportRecord[],
): WorkCardReportState {
  const currentRunId = task.runId ?? task.lastSyncedRunId;
  const active = reports
    .filter((report) => report.supersededAt === null)
    .toSorted((a, b) => {
      if (currentRunId !== null) {
        const aMatches = a.runId === currentRunId ? 0 : 1;
        const bMatches = b.runId === currentRunId ? 0 : 1;
        if (aMatches !== bMatches) return aMatches - bMatches;
      }
      if (b.createdAt !== a.createdAt) return b.createdAt - a.createdAt;
      return (b.rowid ?? 0) - (a.rowid ?? 0);
    });
  if (active.length === 0) return null;
  if (active.some((report) => report.deliveredAt === null && report.nextAttemptAt < PERMANENT_REPORT_FAILURE_AT)) {
    return "pending";
  }
  const latest = active[0]!;
  if (latest.deliveredAt === null && latest.nextAttemptAt >= PERMANENT_REPORT_FAILURE_AT) {
    return "failed";
  }
  if (latest.deliveredAt !== null) {
    const isTerminalOrNeedsUser =
      task.status === "done" ||
      task.status === "blocked" ||
      task.status === "cancelled" ||
      task.outcomeKind === "needs_user";
    if (
      isTerminalOrNeedsUser ||
      (task.runId !== null && latest.runId === task.runId) ||
      (task.lastSyncedRunId !== null && latest.runId === task.lastSyncedRunId)
    ) {
      return "delivered";
    }
  }
  return null;
}

export interface TaskProjectionDeps {
  readonly leaders: LeaderStore;
  readonly taskQueue: LeaderTaskQueue;
  readonly orchestrator?: Pick<
    OrchestratorV2["Service"],
    "dispatch" | "streamDomainEvents"
  > &
    Partial<
      Pick<
        OrchestratorV2["Service"],
        "getThreadShell" | "getThreadRecords" | "streamStoredEventsFrom"
      >
    >;
  readonly projection?: Pick<ProjectionStoreV2["Service"], "getThreadSnapshot">;
  readonly managedProjects?: Pick<ManagedProjectFolders["Service"], "isScratchProject">;
  readonly projectService?: Pick<ProjectService["Service"], "getById">;
  readonly artifacts?: ArtifactsService;
  readonly proactiveNavigator?: ProactiveNavigatorService;
  readonly onTodoSync?: (input: {
    readonly todoItemId: string;
    readonly status: LeaderTaskStatus;
    readonly summary?: string | null;
  }) => Effect.Effect<void>;
  readonly onRunTerminalObserved?: (input: {
    readonly threadId: string;
    readonly runId: string;
  }) => Effect.Effect<void>;
  readonly onCancelledLaunchRunObserved?: (input: {
    readonly threadId: string;
    readonly runId: string;
    readonly userMessageId?: string | null;
  }) => Effect.Effect<void>;
  readonly now?: () => number;
  readonly reportBackoffBaseMs?: number;
  readonly reportBackoffMaxMs?: number;
  readonly reportPollIntervalMs?: number;
  readonly streamReconnectDelayMs?: number;
  readonly reconcilePollIntervalMs?: number;
  readonly artifactEnrichmentTimeoutMs?: number;
}

export interface InsertReportInTxnInput {
  readonly task: LeaderTaskRecord;
  readonly runId: string;
  readonly reportKind: ReportKind;
  readonly projectTitle?: string;
  readonly now?: number;
  readonly summaryOverride?: string | null;
  readonly blockedReasonOverride?: string | null;
  readonly deliverablesOverride?: readonly Deliverable[];
}

export interface LeaderTaskProjection {
  readonly resolveProjectTitle: (projectId: string | null) => Effect.Effect<string>;
  readonly insertReportInTxn: (
    input: InsertReportInTxnInput,
  ) => Effect.Effect<boolean, ImError>;
  readonly listReportsForTask: (
    taskId: string,
  ) => Effect.Effect<readonly TaskReportRecord[], ImError>;
  readonly buildWorkCard: (task: LeaderTaskRecord) => Effect.Effect<WorkCard, ImError>;
  readonly listWorkCardsForOriginThread: (
    originThreadId: string,
  ) => Effect.Effect<readonly WorkCard[], ImError>;
  readonly subscribeWorkCards: (
    originThreadId: string,
    listener: (event: WorkCardSseEvent) => void,
    onShutdown?: () => void,
  ) => () => void;
  readonly notifyTaskChanged: (
    taskId: string,
    options?: { readonly wakeReports?: boolean },
  ) => Effect.Effect<void>;
  readonly notifyTasksChanged: (
    taskIds: readonly string[],
    options?: { readonly wakeReports?: boolean },
  ) => Effect.Effect<void>;
  readonly notifyTaskRemoved: (
    originThreadId: string,
    taskId: string,
    revision: number,
  ) => Effect.Effect<void>;
  readonly syncOriginThread: (
    originThreadId: string,
    options?: { readonly strict?: boolean },
  ) => Effect.Effect<number, ImError>;
  readonly syncWorkThread: (
    threadId: string,
    options?: { readonly deletedHint?: boolean; readonly strict?: boolean },
  ) => Effect.Effect<boolean, ImError>;
  readonly syncThread: (
    threadId: string,
    options?: { readonly deletedHint?: boolean; readonly strict?: boolean },
  ) => Effect.Effect<void, ImError>;
  readonly reconcileAllBoundThreads: (options?: {
    readonly strict?: boolean;
  }) => Effect.Effect<void, ImError>;
  readonly drainDueReports: () => Effect.Effect<number, ImError>;
  readonly wakeReportConsumer: () => Effect.Effect<void>;
  readonly startEventSubscription: (options?: {
    readonly deferDrain?: boolean;
  }) => Effect.Effect<void>;
  readonly enableEventDrain: () => Effect.Effect<void>;
  readonly startReportConsumer: (options?: {
    readonly strict?: boolean;
    readonly deferInitialDrain?: boolean;
  }) => Effect.Effect<void, ImError>;
  readonly shutdown: () => Effect.Effect<void>;
}

export const makeLeaderTaskProjection = Effect.fnUntraced(function* (
  deps: TaskProjectionDeps,
) {
  const sql = yield* SqlClient.SqlClient;
  const selectCols = sql.unsafe(TASK_ROW_COLUMNS_SQL);
  const selectReportCols = sql.unsafe(
    'rowid, task_id AS "taskId", run_id AS "runId", report_kind AS "reportKind", payload_json AS "payloadJson", payload_version AS "payloadVersion", attempts, next_attempt_at AS "nextAttemptAt", created_at AS "createdAt", last_error AS "lastError", delivered_at AS "deliveredAt", superseded_at AS "supersededAt", causal_root_id AS "causalRootId", origin_generation AS "originGeneration", origin_stop_version AS "originStopVersion", policy_version AS "policyVersion"',
  );

  const reportBackoffBaseMs = deps.reportBackoffBaseMs ?? DEFAULT_REPORT_BACKOFF_MS;
  const reportBackoffMaxMs = deps.reportBackoffMaxMs ?? MAX_REPORT_BACKOFF_MS;
  const reportPollIntervalMs = deps.reportPollIntervalMs ?? DEFAULT_REPORT_POLL_INTERVAL_MS;
  const streamReconnectDelayMs = deps.streamReconnectDelayMs ?? DEFAULT_STREAM_RECONNECT_DELAY_MS;
  const reconcilePollIntervalMs =
    deps.reconcilePollIntervalMs ?? DEFAULT_RECONCILE_POLL_INTERVAL_MS;
  const artifactEnrichmentTimeoutMs =
    deps.artifactEnrichmentTimeoutMs ?? DEFAULT_ARTIFACT_ENRICHMENT_TIMEOUT_MS;

  const threadLocks = new Map<string, Semaphore.Semaphore>();
  const inFlightEnrichments = new Set<string>();
  const projectTitleCache = new Map<string, string>();
  const reportConsumerLock = Semaphore.makeUnsafe(1);
  const sseSubscribers = new Map<string, Set<SseSubscriberEntry>>();
  const LEADER_TASK_PROJECTION_CONSUMER_ID = "leader-task-projection";
  const cursorWindow = new OrderedPrefixWindow(0);
  const pendingCoalesced = new Map<
    string,
    {
      running: boolean;
      dirty: boolean;
      deletedHint: boolean;
      pendingFacts: PendingCursorFact[];
    }
  >();
  const bufferedDuringHold = new Map<
    string,
    { deletedHint: boolean; pendingFacts: PendingCursorFact[] }
  >();
  const activeSyncFibers = new Set<Fiber.Fiber<unknown, unknown>>();
  const backgroundFibers: Array<Fiber.Fiber<unknown, unknown>> = [];
  const reportWakeQueue = yield* Queue.sliding<void>(1);
  let subscriptionStarted = false;
  let consumerStarted = false;
  let drainHoldCount = 0;
  let startupDrainHeld = false;

  const nowMs = (): Effect.Effect<number> =>
    deps.now ? Effect.sync(deps.now) : Clock.currentTimeMillis;

  const lockForThread = (threadId: string): Semaphore.Semaphore => {
    let sem = threadLocks.get(threadId);
    if (!sem) {
      sem = Semaphore.makeUnsafe(1);
      threadLocks.set(threadId, sem);
    }
    return sem;
  };

  yield* sql
    .withTransaction(
      Effect.gen(function* () {
        yield* sql`
          CREATE TABLE IF NOT EXISTS xtwork_leader_task_reports (
            task_id TEXT NOT NULL REFERENCES xtwork_leader_tasks(id),
            run_id TEXT NOT NULL,
            report_kind TEXT NOT NULL CHECK(report_kind IN (
              'completed','needs_user','failed','stopped'
            )),
            payload_json TEXT NOT NULL CHECK(json_valid(payload_json)),
            payload_version INTEGER NOT NULL DEFAULT 1,
            attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts >= 0),
            next_attempt_at INTEGER NOT NULL,
            created_at INTEGER NOT NULL,
            last_error TEXT,
            delivered_at INTEGER,
            superseded_at INTEGER,
            causal_root_id TEXT,
            origin_generation INTEGER,
            origin_stop_version INTEGER,
            policy_version TEXT,
            PRIMARY KEY(task_id, run_id, report_kind)
          )
        `;
        const reportCols = yield* sql<{ readonly name: string }>`
          PRAGMA table_info(xtwork_leader_task_reports)
        `;
        if (!reportCols.some((c) => c.name === "payload_version")) {
          yield* sql`
            ALTER TABLE xtwork_leader_task_reports
            ADD COLUMN payload_version INTEGER NOT NULL DEFAULT 1
          `;
        }
        if (!reportCols.some((c) => c.name === "causal_root_id")) {
          yield* sql`
            ALTER TABLE xtwork_leader_task_reports
            ADD COLUMN causal_root_id TEXT
          `;
        }
        if (!reportCols.some((c) => c.name === "origin_generation")) {
          yield* sql`
            ALTER TABLE xtwork_leader_task_reports
            ADD COLUMN origin_generation INTEGER
          `;
        }
        if (!reportCols.some((c) => c.name === "origin_stop_version")) {
          yield* sql`
            ALTER TABLE xtwork_leader_task_reports
            ADD COLUMN origin_stop_version INTEGER
          `;
        }
        if (!reportCols.some((c) => c.name === "policy_version")) {
          yield* sql`
            ALTER TABLE xtwork_leader_task_reports
            ADD COLUMN policy_version TEXT
          `;
        }
        yield* sql`
          CREATE INDEX IF NOT EXISTS ix_leader_report_due
            ON xtwork_leader_task_reports(next_attempt_at, created_at)
            WHERE delivered_at IS NULL AND superseded_at IS NULL
        `;
        yield* sql`
          CREATE TABLE IF NOT EXISTS xtwork_leader_task_run_meta (
            task_id TEXT NOT NULL REFERENCES xtwork_leader_tasks(id),
            run_id TEXT NOT NULL,
            outcome_kind TEXT CHECK(outcome_kind IN ('completed','needs_user','failed','stopped')),
            result_summary TEXT,
            blocked_reason TEXT,
            deliverables_json TEXT NOT NULL DEFAULT '[]'
              CHECK(json_valid(deliverables_json) AND json_type(deliverables_json)='array'),
            updated_at INTEGER NOT NULL,
            PRIMARY KEY(task_id, run_id)
          )
        `;
      }),
    )
    .pipe(Effect.mapError(imError));

  const tableExists = (tableName: string): Effect.Effect<boolean> =>
    sql<{ readonly name: string }>`
      SELECT name FROM sqlite_master WHERE type = 'table' AND name = ${tableName} LIMIT 1
    `.pipe(
      Effect.map((rows) => rows.length > 0),
      Effect.orElseSucceed(() => false),
    );

  const resolveProjectTitleSync = (projectId: string | null): string => {
    if (projectId === null || projectId.trim().length === 0) {
      return NO_PROJECT_TITLE;
    }
    return projectTitleCache.get(projectId) ?? projectId;
  };

  const resolveProjectTitle = Effect.fnUntraced(function* (projectId: string | null) {
    if (projectId === null || projectId.trim().length === 0) {
      return NO_PROJECT_TITLE;
    }
    if (deps.projectService) {
      const found = yield* deps.projectService
        .getById(ProjectId.make(projectId))
        .pipe(Effect.orElseSucceed(() => Option.none()));
      if (Option.isSome(found) && found.value.title.trim().length > 0) {
        projectTitleCache.set(projectId, found.value.title);
        return found.value.title;
      }
    }
    return projectTitleCache.get(projectId) ?? projectId;
  });

  const publishSse = (originThreadId: string | null, event: WorkCardSseEvent): void => {
    if (!originThreadId) return;
    const listeners = sseSubscribers.get(originThreadId);
    if (!listeners || listeners.size === 0) return;
    for (const entry of [...listeners]) {
      try {
        entry.listener(event);
      } catch {
        continue;
      }
    }
  };

  const subscribeWorkCards = (
    originThreadId: string,
    listener: (event: WorkCardSseEvent) => void,
    onShutdown?: () => void,
  ): (() => void) => {
    let listeners = sseSubscribers.get(originThreadId);
    if (!listeners) {
      listeners = new Set();
      sseSubscribers.set(originThreadId, listeners);
    }
    const entry: SseSubscriberEntry = {
      listener,
      ...(onShutdown !== undefined ? { onShutdown } : {}),
    };
    listeners.add(entry);
    return () => {
      const current = sseSubscribers.get(originThreadId);
      if (!current) return;
      current.delete(entry);
      if (current.size === 0) {
        sseSubscribers.delete(originThreadId);
      }
    };
  };

  const listReportsForTask = Effect.fnUntraced(function* (taskId: string) {
    const rows = yield* sql<ReportRow>`
      SELECT ${selectReportCols}
      FROM xtwork_leader_task_reports
      WHERE task_id = ${taskId}
      ORDER BY created_at ASC, rowid ASC
    `.pipe(Effect.mapError(imError));
    return rows.map(hydrateReportRow);
  });

  const buildWorkCardFromData = (
    task: LeaderTaskRecord,
    projectTitle: string,
    reports: readonly TaskReportRecord[],
  ): WorkCard => ({
    taskId: task.id,
    threadId: task.threadId ?? "",
    originMessageId: task.originMessageId ?? task.originRequestMessageId ?? "",
    dispatchGroupId: task.dispatchGroupId ?? "",
    assigneeLeaderId: task.leaderId,
    assigneeName: task.leaderName,
    title: task.title,
    projectId: task.projectId,
    projectTitle,
    isNoProject: task.projectId === null,
    workspaceMode: task.workspaceMode,
    status: task.status,
    outcomeKind: task.outcomeKind,
    waitingReason: task.waitingReason,
    resultSummary: task.resultSummary,
    blockedReason: task.blockedReason,
    deliverables: task.deliverables,
    reportState: computeReportState(task, reports),
    revision: task.revision,
  });

  const buildWorkCard = Effect.fnUntraced(function* (task: LeaderTaskRecord) {
    const projectTitle = yield* resolveProjectTitle(task.projectId);
    const reports = yield* listReportsForTask(task.id);
    return buildWorkCardFromData(task, projectTitle, reports);
  });

  const listWorkCardsForOriginThread = Effect.fnUntraced(function* (originThreadId: string) {
    const rows = yield* sql<TaskRow>`
      SELECT ${selectCols}
      FROM xtwork_leader_tasks
      WHERE origin_thread_id = ${originThreadId}
        AND thread_id IS NOT NULL
      ORDER BY created_at ASC, id ASC
    `.pipe(Effect.mapError(imError));
    if (rows.length === 0) return [] as readonly WorkCard[];
    const tasks = rows.map(deps.taskQueue.hydrateRow);
    const reportRows = yield* sql<ReportRow>`
      SELECT r.rowid, r.task_id AS "taskId", r.run_id AS "runId", r.report_kind AS "reportKind",
        r.payload_json AS "payloadJson", r.payload_version AS "payloadVersion", r.attempts, r.next_attempt_at AS "nextAttemptAt",
        r.created_at AS "createdAt", r.last_error AS "lastError",
        r.delivered_at AS "deliveredAt", r.superseded_at AS "supersededAt"
      FROM xtwork_leader_task_reports AS r
      INNER JOIN xtwork_leader_tasks AS t ON t.id = r.task_id
      WHERE t.origin_thread_id = ${originThreadId}
      ORDER BY r.created_at ASC, r.rowid ASC
    `.pipe(Effect.mapError(imError));
    const reportsByTask = new Map<string, TaskReportRecord[]>();
    for (const row of reportRows) {
      const hydrated = hydrateReportRow(row);
      const list = reportsByTask.get(hydrated.taskId);
      if (list) {
        list.push(hydrated);
      } else {
        reportsByTask.set(hydrated.taskId, [hydrated]);
      }
    }
    const projectTitleCache = new Map<string, string>();
    const cards: WorkCard[] = [];
    for (const task of tasks) {
      const cacheKey = task.projectId ?? "";
      let projectTitle = projectTitleCache.get(cacheKey);
      if (projectTitle === undefined) {
        projectTitle = yield* resolveProjectTitle(task.projectId);
        projectTitleCache.set(cacheKey, projectTitle);
      }
      cards.push(buildWorkCardFromData(task, projectTitle, reportsByTask.get(task.id) ?? []));
    }
    return cards;
  });

  const wakeReportConsumer = (): Effect.Effect<void> =>
    Effect.sync(() => {
      Queue.offerUnsafe(reportWakeQueue, undefined);
    });

  const notifyTaskChanged = Effect.fnUntraced(function* (
    taskId: string,
    options?: { readonly wakeReports?: boolean },
  ) {
    const task = yield* deps.taskQueue.getTask(taskId).pipe(Effect.orElseSucceed(() => undefined));
    if (task && task.originThreadId !== null) {
      const card = yield* buildWorkCard(task).pipe(Effect.orElseSucceed(() => undefined));
      if (card) {
        publishSse(task.originThreadId, { type: "upsert", task: card });
      }
    }
    if (options?.wakeReports === true) {
      yield* wakeReportConsumer();
    }
  });

  const notifyTasksChanged = Effect.fnUntraced(function* (
    taskIds: readonly string[],
    options?: { readonly wakeReports?: boolean },
  ) {
    const uniqueIds = [...new Set(taskIds)];
    for (const taskId of uniqueIds) {
      yield* notifyTaskChanged(taskId, { wakeReports: false });
    }
    if (options?.wakeReports === true) {
      yield* wakeReportConsumer();
    }
  });

  const notifyTaskRemoved = (
    originThreadId: string,
    taskId: string,
    revision: number,
  ): Effect.Effect<void> =>
    Effect.sync(() => {
      publishSse(originThreadId, { type: "remove", taskId, revision });
    });

  const insertReportInTxn = Effect.fnUntraced(function* (input: InsertReportInTxnInput) {
    const now = input.now ?? (yield* nowMs());
    const isTerminalKind =
      input.reportKind === "completed" ||
      input.reportKind === "failed" ||
      input.reportKind === "stopped";
    if (isTerminalKind) {
      const existingTerminal = yield* sql<{ readonly reportKind: string }>`
        SELECT report_kind AS "reportKind"
        FROM xtwork_leader_task_reports
        WHERE task_id = ${input.task.id}
          AND run_id = ${input.runId}
          AND report_kind IN ('completed', 'failed', 'stopped')
        LIMIT 1
      `.pipe(Effect.mapError(imError));
      if (existingTerminal.length > 0) {
        return false;
      }
      yield* sql`
        UPDATE xtwork_leader_task_reports
        SET superseded_at = ${now}
        WHERE task_id = ${input.task.id}
          AND run_id = ${input.runId}
          AND report_kind = 'needs_user'
          AND delivered_at IS NULL
          AND superseded_at IS NULL
      `.pipe(Effect.mapError(imError));
    }
    const projectTitle =
      input.projectTitle ?? resolveProjectTitleSync(input.task.projectId);
    const payload = buildReportPayload({
      task: input.task,
      runId: input.runId,
      reportKind: input.reportKind,
      projectTitle,
      ...(input.summaryOverride !== undefined ? { summaryOverride: input.summaryOverride } : {}),
      ...(input.blockedReasonOverride !== undefined
        ? { blockedReasonOverride: input.blockedReasonOverride }
        : {}),
      ...(input.deliverablesOverride !== undefined
        ? { deliverablesOverride: input.deliverablesOverride }
        : {}),
    });
    const payloadJson = stringifyJson(payload);
    let causalRootId: string | null = null;
    let originGeneration: number | null = null;
    let originStopVersion: number | null = null;
    const policyVersion = `${input.task.originLeaderId ?? ""}:${input.task.projectId ?? "scratch"}:${input.task.workspaceMode}`;
    if (deps.proactiveNavigator && input.task.originThreadId) {
      const chainRows = yield* sql<Record<string, unknown>>`
        SELECT causal_root_id, current_generation, stop_version
        FROM xtwork_proactive_causal_chains
        WHERE environment_id = 'local'
          AND source_thread_id = ${input.task.originThreadId}
        LIMIT 1
      `.pipe(Effect.mapError(imError));
      if (chainRows[0]) {
        causalRootId = String(chainRows[0].causal_root_id);
        originGeneration = Number(chainRows[0].current_generation ?? 1);
        originStopVersion = Number(chainRows[0].stop_version ?? 0);
      } else {
        const rootId = `cr-${sha256Hex(`local:${input.task.originThreadId}`).slice(0, 24)}`;
        yield* sql`
          INSERT OR IGNORE INTO xtwork_proactive_causal_chains (
            causal_root_id,
            environment_id,
            source_thread_id,
            current_generation,
            stop_version,
            total_used,
            total_reserved,
            single_thread_used,
            single_thread_reserved,
            last_human_input_id,
            updated_at
          )
          VALUES (${rootId}, 'local', ${input.task.originThreadId}, 1, 0, 0, 0, 0, 0, NULL, ${now})
        `.pipe(Effect.mapError(imError));
        const ensured = yield* sql<Record<string, unknown>>`
          SELECT causal_root_id, current_generation, stop_version
          FROM xtwork_proactive_causal_chains
          WHERE environment_id = 'local'
            AND source_thread_id = ${input.task.originThreadId}
          LIMIT 1
        `.pipe(Effect.mapError(imError));
        causalRootId = ensured[0] ? String(ensured[0].causal_root_id) : rootId;
        originGeneration = ensured[0] ? Number(ensured[0].current_generation ?? 1) : 1;
        originStopVersion = ensured[0] ? Number(ensured[0].stop_version ?? 0) : 0;
      }
    }
    const inserted = yield* sql<{ readonly taskId: string }>`
      INSERT INTO xtwork_leader_task_reports (
        task_id, run_id, report_kind, payload_json, payload_version, next_attempt_at, created_at,
        causal_root_id, origin_generation, origin_stop_version, policy_version
      )
      VALUES (
        ${input.task.id}, ${input.runId}, ${input.reportKind}, ${payloadJson}, 1, ${now}, ${now},
        ${causalRootId}, ${originGeneration}, ${originStopVersion}, ${policyVersion}
      )
      ON CONFLICT(task_id, run_id, report_kind) DO UPDATE SET
        payload_json = excluded.payload_json,
        payload_version = xtwork_leader_task_reports.payload_version + 1,
        attempts = 0,
        next_attempt_at = excluded.next_attempt_at,
        last_error = NULL,
        superseded_at = NULL,
        causal_root_id = COALESCE(xtwork_leader_task_reports.causal_root_id, excluded.causal_root_id),
        origin_generation = COALESCE(xtwork_leader_task_reports.origin_generation, excluded.origin_generation),
        origin_stop_version = COALESCE(xtwork_leader_task_reports.origin_stop_version, excluded.origin_stop_version),
        policy_version = COALESCE(excluded.policy_version, xtwork_leader_task_reports.policy_version)
      WHERE xtwork_leader_task_reports.delivered_at IS NULL
        AND (
          xtwork_leader_task_reports.superseded_at IS NOT NULL
          OR (
            excluded.report_kind = 'needs_user'
            AND xtwork_leader_task_reports.payload_json != excluded.payload_json
          )
        )
      RETURNING task_id AS "taskId"
    `.pipe(Effect.mapError(imError));
    return inserted.length > 0;
  });

  const loadSnapshot = (
    threadId: string,
  ): Effect.Effect<
    | { readonly status: "ok"; readonly snapshot: ThreadSnapshotResult }
    | { readonly status: "not_found" }
    | { readonly status: "no_projection" }
    | { readonly status: "error"; readonly error: ImError }
  > => {
    if (!deps.projection) {
      return Effect.succeed({ status: "no_projection" as const });
    }
    return deps.projection.getThreadSnapshot(ThreadId.make(threadId)).pipe(
      Effect.match({
        onSuccess: (snapshot) =>
          ({ status: "ok", snapshot }) as
            | { readonly status: "ok"; readonly snapshot: ThreadSnapshotResult }
            | { readonly status: "not_found" }
            | { readonly status: "no_projection" }
            | { readonly status: "error"; readonly error: ImError },
        onFailure: (error) =>
          isThreadNotFoundError(error)
            ? ({ status: "not_found" } as const)
            : ({ status: "error", error: imError(error) } as const),
      }),
    );
  };

  const syncOriginThread = Effect.fnUntraced(function* (
    originThreadId: string,
    options?: { readonly strict?: boolean },
  ) {
    const unanchoredRows = yield* sql<TaskRow>`
      SELECT ${selectCols}
      FROM xtwork_leader_tasks
      WHERE origin_thread_id = ${originThreadId}
        AND origin_run_id IS NOT NULL
        AND (origin_message_id IS NULL OR origin_message_id = origin_request_message_id)
      ORDER BY created_at ASC, id ASC
    `.pipe(Effect.mapError(imError));
    if (unanchoredRows.length === 0) return 0;

    const snapRes = yield* loadSnapshot(originThreadId);
    if (snapRes.status === "no_projection") return 0;
    if (snapRes.status === "error") {
      if (options?.strict === true) {
        return yield* snapRes.error;
      }
      return 0;
    }

    const tasks = unanchoredRows.map(deps.taskQueue.hydrateRow);
    const byRunId = new Map<string, LeaderTaskRecord[]>();
    for (const task of tasks) {
      if (!task.originRunId) continue;
      const list = byRunId.get(task.originRunId);
      if (list) list.push(task);
      else byRunId.set(task.originRunId, [task]);
    }

    const migrations: Array<{
      readonly originRunId: string;
      readonly messageId: string | null;
      readonly fallbackToRequest: boolean;
    }> = [];

    if (snapRes.status === "not_found") {
      for (const originRunId of byRunId.keys()) {
        migrations.push({ originRunId, messageId: null, fallbackToRequest: true });
      }
    } else {
      const projection = snapRes.snapshot.projection;
      const threadClosed =
        projection.thread.archivedAt !== null || projection.thread.deletedAt !== null;
      for (const originRunId of byRunId.keys()) {
        const originRun = projection.runs.find((run) => run.id === originRunId);
        const isRunTerminal =
          originRun !== undefined ? TERMINAL_RUN_STATUSES.has(originRun.status) : threadClosed;
        const assistantMsgId = findAnchorAssistantMessageId(projection, originRunId);
        if (assistantMsgId !== null) {
          migrations.push({
            originRunId,
            messageId: assistantMsgId,
            fallbackToRequest: false,
          });
        } else if (
          isRunTerminal &&
          !hasStreamingAssistantItemForRun(projection, originRunId)
        ) {
          migrations.push({
            originRunId,
            messageId: null,
            fallbackToRequest: true,
          });
        }
      }
    }

    if (migrations.length === 0) return 0;

    const now = yield* nowMs();
    const migratedTaskIds = yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const updatedIds: string[] = [];
          for (const migration of migrations) {
            if (migration.fallbackToRequest) {
              const rows = yield* sql<{ readonly id: string }>`
                UPDATE xtwork_leader_tasks
                SET origin_message_id = origin_request_message_id,
                    revision = revision + 1,
                    updated_at = ${now}
                WHERE origin_thread_id = ${originThreadId}
                  AND origin_run_id = ${migration.originRunId}
                  AND origin_message_id IS NULL
                  AND origin_request_message_id IS NOT NULL
                RETURNING id
              `;
              for (const r of rows) updatedIds.push(r.id);
            } else if (migration.messageId !== null) {
              const rows = yield* sql<{ readonly id: string }>`
                UPDATE xtwork_leader_tasks
                SET origin_message_id = ${migration.messageId},
                    revision = revision + 1,
                    updated_at = ${now}
                WHERE origin_thread_id = ${originThreadId}
                  AND origin_run_id = ${migration.originRunId}
                  AND (origin_message_id IS NULL OR origin_message_id = origin_request_message_id)
                  AND (origin_message_id IS NULL OR origin_message_id != ${migration.messageId})
                RETURNING id
              `;
              for (const r of rows) updatedIds.push(r.id);
            }
          }
          return updatedIds;
        }),
      )
      .pipe(Effect.mapError(imError));

    if (migratedTaskIds.length > 0) {
      yield* notifyTasksChanged(migratedTaskIds, { wakeReports: false });
    }
    return migratedTaskIds.length;
  });

  const resolveEnrichmentWorkspace = Effect.fnUntraced(function* (
    projection: OrchestrationV2ThreadProjection,
    projectedProjectId: string | null,
  ) {
    const worktreePath = projection.thread.worktreePath;
    if (typeof worktreePath === "string" && worktreePath.trim().length > 0) {
      return worktreePath;
    }
    if (projectedProjectId !== null && deps.projectService) {
      const found = yield* deps.projectService
        .getById(ProjectId.make(projectedProjectId))
        .pipe(Effect.orElseSucceed(() => Option.none()));
      if (Option.isSome(found) && found.value.workspaceRoot.trim().length > 0) {
        return found.value.workspaceRoot;
      }
    }
    return "";
  });

  const syncWorkThread = Effect.fnUntraced(function* (
    threadId: string,
    options?: {
      readonly deletedHint?: boolean;
      readonly strict?: boolean;
      readonly atomicFacts?: {
        readonly facts: readonly PendingCursorFact[];
        readonly committedPrefixSeq: number;
        readonly onCommitted: () => void;
      };
    },
  ) {
    const initialTask = yield* deps.taskQueue
      .getTaskByThreadId(threadId)
      .pipe(Effect.mapError(imError));
    if (!initialTask || initialTask.originThreadId === null) {
      return false;
    }

    const snapRes = yield* loadSnapshot(threadId);
    if (snapRes.status === "no_projection") {
      return false;
    }
    if (snapRes.status === "error") {
      if (options?.strict === true) {
        return yield* snapRes.error;
      }
      return false;
    }

    const hasLeaseTable = yield* tableExists("xtwork_leader_run_leases");
    const hasRunMetaTable = yield* tableExists("xtwork_leader_task_run_meta");

    if (snapRes.status === "not_found") {
      const treatAsDeleted = options?.deletedHint === true || initialTask.lastProjectedSeq > 0;
      if (!treatAsDeleted) {
        return false;
      }
      const deletedProjectTitle = yield* resolveProjectTitle(initialTask.projectId);
      const now = yield* nowMs();
      const outcome = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const [row] = yield* sql<TaskRow>`
              SELECT ${selectCols}
              FROM xtwork_leader_tasks
              WHERE id = ${initialTask.id}
              LIMIT 1
            `;
            if (!row) return { changed: false, reportInserted: false };
            const task = deps.taskQueue.hydrateRow(row);
            if (task.status !== "queued" && task.status !== "in_progress") {
              return { changed: false, reportInserted: false };
            }
            const reason = "工作线程已被删除，无法继续。";
            const [updatedRow] = yield* sql<TaskRow>`
              UPDATE xtwork_leader_tasks
              SET status = 'cancelled',
                  outcome_kind = 'stopped',
                  waiting_reason = NULL,
                  blocked_reason = ${reason},
                  run_id = NULL,
                  completed_at = COALESCE(completed_at, ${now}),
                  revision = revision + 1,
                  updated_at = ${now}
              WHERE id = ${task.id}
              RETURNING ${selectCols}
            `;
            const updatedTask = updatedRow ? deps.taskQueue.hydrateRow(updatedRow) : task;
            const reportRunId = task.runId ?? `launch/deleted:${task.id}`;
            const reportInserted = yield* insertReportInTxn({
              task: updatedTask,
              runId: reportRunId,
              reportKind: "stopped",
              projectTitle: deletedProjectTitle,
              now,
              blockedReasonOverride: reason,
            });
            return { changed: true, reportInserted };
          }),
        )
        .pipe(Effect.mapError(imError));
      if (deps.proactiveNavigator) {
        const pendingTodos = yield* deps.proactiveNavigator
          .listPendingTodos({ sourceThreadId: threadId })
          .pipe(Effect.orElseSucceed(() => [] as const));
        for (const todo of pendingTodos) {
          yield* deps.proactiveNavigator
            .resolvePendingTodo({ todoKey: todo.todoKey, status: "cancelled" })
            .pipe(Effect.ignore);
        }
      }
      if (outcome.changed || outcome.reportInserted) {
        yield* notifyTaskChanged(initialTask.id, { wakeReports: outcome.reportInserted });
      }
      return outcome.changed || outcome.reportInserted;
    }

    const { snapshotSequence, projection } = snapRes.snapshot;
    const isScratchProject =
      projection.thread.projectId !== null && deps.managedProjects
        ? yield* deps.managedProjects
            .isScratchProject(projection.thread.projectId)
            .pipe(Effect.orElseSucceed(() => false))
        : false;
    const projectedProjectId: string | null = isScratchProject
      ? null
      : (projection.thread.projectId ?? null);
    const projectTitle = yield* resolveProjectTitle(projectedProjectId);

    const sortedRuns = [...projection.runs].toSorted(compareRuns);
    const executingRuns = sortedRuns.filter((run) => EXECUTING_RUN_STATUSES.has(run.status));
    const queuedRuns = sortedRuns.filter((run) => run.status === "queued");
    const terminalRuns = sortedRuns.filter((run) => TERMINAL_RUN_STATUSES.has(run.status));

    const displayRun: OrchestrationV2Run | undefined =
      executingRuns.at(-1) ?? queuedRuns[0] ?? terminalRuns.at(-1);
    const isThreadArchived = projection.thread.archivedAt !== null;
    const isThreadDeleted = projection.thread.deletedAt !== null;
    const now = yield* nowMs();

    const enrichedByRunId = new Map<
      string,
      { readonly sourceFingerprint: string; readonly deliverables: readonly Deliverable[] }
    >();
    if (
      deps.artifacts !== undefined &&
      !isThreadArchived &&
      !isThreadDeleted &&
      initialTask.workspaceMode !== "read" &&
      terminalRuns.some(
        (run) =>
          run.status === "completed" && !runHasRunningProviderTurn(projection, run),
      )
    ) {
      yield* Effect.gen(function* () {
        const artifactsService = deps.artifacts;
        if (artifactsService === undefined) return;
        const liveTaskResult = yield* sql<TaskRow>`
          SELECT ${selectCols}
          FROM xtwork_leader_tasks
          WHERE id = ${initialTask.id}
          LIMIT 1
        `.pipe(Effect.result);
        if (liveTaskResult._tag === "Failure") return;
        const liveTaskRow = liveTaskResult.success[0];
        if (!liveTaskRow) return;
        const liveTask = deps.taskQueue.hydrateRow(liveTaskRow);
        if (liveTask.workspaceMode === "read") return;
        const assigneeResult = yield* sql<{ readonly id: string; readonly status: string }>`
          SELECT id, status
          FROM xtwork_leaders
          WHERE id = ${liveTask.leaderId}
          LIMIT 1
        `.pipe(Effect.result);
        if (assigneeResult._tag === "Failure") return;
        const assigneeRow = assigneeResult.success[0];
        if (!assigneeRow || assigneeRow.status === "archived" || assigneeRow.status === "paused") {
          return;
        }
        if (liveTask.originThreadId !== null) {
          if (!liveTask.originLeaderId) return;
          const originResult = yield* sql<{ readonly id: string; readonly status: string }>`
            SELECT id, status
            FROM xtwork_leaders
            WHERE id = ${liveTask.originLeaderId}
            LIMIT 1
          `.pipe(Effect.result);
          if (originResult._tag === "Failure") return;
          const originRow = originResult.success[0];
          if (!originRow || originRow.status === "archived") return;
        }
        if (projection.thread.projectId !== null && deps.managedProjects) {
          const liveScratchResult = yield* deps.managedProjects
            .isScratchProject(projection.thread.projectId)
            .pipe(Effect.result);
          if (liveScratchResult._tag === "Failure") return;
          if (liveTask.projectId === null && liveScratchResult.success !== true) return;
          if (liveTask.projectId !== null && liveScratchResult.success === true) return;
        }
        if (liveTask.projectId !== null && projectedProjectId !== liveTask.projectId) return;
        const preReportRows = yield* sql<{ readonly runId: string; readonly reportKind: string }>`
          SELECT run_id AS "runId", report_kind AS "reportKind"
          FROM xtwork_leader_task_reports
          WHERE task_id = ${initialTask.id}
        `.pipe(Effect.orElseSucceed(() => [] as Array<{ readonly runId: string; readonly reportKind: string }>));
        const preCommittedTerminalRunIds = new Set<string>();
        for (const row of preReportRows) {
          if (
            row.reportKind === "completed" ||
            row.reportKind === "failed" ||
            row.reportKind === "stopped"
          ) {
            preCommittedTerminalRunIds.add(row.runId);
          }
        }
        const preHasLaunchStopReport = preReportRows.some(
          (row) =>
            row.runId === `launch/stop:${initialTask.id}` && row.reportKind === "stopped",
        );
        const preMetaRows = hasRunMetaTable
          ? yield* sql<TaskRunMetaRow>`
              SELECT run_id AS "runId",
                     outcome_kind AS "outcomeKind",
                     result_summary AS "resultSummary",
                     blocked_reason AS "blockedReason",
                     deliverables_json AS "deliverablesJson"
              FROM xtwork_leader_task_run_meta
              WHERE task_id = ${initialTask.id}
            `.pipe(Effect.orElseSucceed(() => [] as TaskRunMetaRow[]))
          : ([] as TaskRunMetaRow[]);
        const preMetaByRunId = new Map<string, TaskRunMetaRow>();
        for (const metaRow of preMetaRows) {
          preMetaByRunId.set(metaRow.runId, metaRow);
        }
        const preLeaseByRunId = new Map<string, LeaseStateRow>();
        if (hasLeaseTable) {
          const preLeaseRows = yield* sql<LeaseStateRow>`
            SELECT run_id AS "runId", state, stop_reason AS "stopReason"
            FROM xtwork_leader_run_leases
            WHERE thread_id = ${threadId}
          `.pipe(Effect.orElseSucceed(() => [] as LeaseStateRow[]));
          for (const leaseRow of preLeaseRows) {
            preLeaseByRunId.set(leaseRow.runId, leaseRow);
          }
        }
        const candidateRuns = terminalRuns.filter(
          (run) =>
            run.status === "completed" &&
            !runHasRunningProviderTurn(projection, run) &&
            !preCommittedTerminalRunIds.has(run.id) &&
            !isCancelledInitialLaunchRun(initialTask, run, preHasLaunchStopReport) &&
            preLeaseByRunId.get(run.id)?.stopReason !== "timeout" &&
            preLeaseByRunId.get(run.id)?.stopReason !== "user",
        );
        if (candidateRuns.length === 0) return;
        const workspace = yield* resolveEnrichmentWorkspace(projection, projectedProjectId);
        for (const run of candidateRuns) {
          const metaRow = preMetaByRunId.get(run.id);
          let candidateDeliverables: readonly Deliverable[] = [];
          let candidateSummary: string | null = null;
          let candidateBlockedReason: string | null = null;
          let candidateOutcomeKind: OutcomeKind | null = null;
          if (metaRow) {
            candidateOutcomeKind = normalizeOutcomeKind(metaRow.outcomeKind);
            candidateSummary = metaRow.resultSummary ?? null;
            candidateBlockedReason = metaRow.blockedReason ?? null;
            candidateDeliverables = parseDeliverablesJson(metaRow.deliverablesJson);
          } else if (
            preMetaByRunId.size === 0 &&
            (initialTask.runId === run.id ||
              (initialTask.runId === null && initialTask.lastSyncedRunId === run.id))
          ) {
            candidateOutcomeKind = initialTask.outcomeKind;
            candidateSummary = initialTask.resultSummary;
            candidateBlockedReason = initialTask.blockedReason;
            candidateDeliverables = initialTask.deliverables;
          }
          const isExplicitNeedsUser =
            candidateOutcomeKind === "needs_user" &&
            candidateBlockedReason !== null &&
            candidateBlockedReason.trim().length > 0;
          if (isExplicitNeedsUser) continue;
          const sourceFingerprint = stringifyJson(candidateDeliverables);
          const enrichmentKey = `${initialTask.id}:${run.id}`;
          if (
            inFlightEnrichments.has(enrichmentKey) ||
            inFlightEnrichments.size >= MAX_CONCURRENT_ARTIFACT_ENRICHMENTS
          ) {
            continue;
          }
          if (typeof artifactsService.verifyRunWriteAllowed === "function") {
            const writeAllowed = yield* artifactsService.verifyRunWriteAllowed({
              threadId,
              runId: run.id,
              workspace,
              projectId: projectedProjectId,
              taskId: initialTask.id,
            });
            if (!writeAllowed) continue;
          }
          inFlightEnrichments.add(enrichmentKey);
          const resolved = yield* resolveTaskDoneDeliverables(artifactsService, {
            taskId: initialTask.id,
            taskTitle: initialTask.title,
            threadId,
            runId: run.id,
            workspace,
            projectId: projectedProjectId,
            summary: candidateSummary ?? extractFinalAssistantSummary(projection, run.id),
            deliverables: candidateDeliverables,
            now,
            timeoutMs: artifactEnrichmentTimeoutMs,
            onSettled: () => {
              inFlightEnrichments.delete(enrichmentKey);
            },
          });
          if (resolved !== null) {
            enrichedByRunId.set(run.id, {
              sourceFingerprint,
              deliverables: resolved.deliverables,
            });
          }
        }
      }).pipe(Effect.ignore);
    }

    const txnOutcome = yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const [row] = yield* sql<TaskRow>`
            SELECT ${selectCols}
            FROM xtwork_leader_tasks
            WHERE id = ${initialTask.id}
            LIMIT 1
          `;
          if (!row) {
            return {
              skippedStale: true,
              changed: false,
              reportInserted: false,
              todoSync: null as { readonly todoItemId: string; readonly summary: string | null } | null,
              terminalRunIds: [] as string[],
              cancelledLaunchRunsToStop: [] as Array<{
                readonly runId: string;
                readonly userMessageId: string | null;
              }>,
              taskSnapshot: initialTask,
              proactiveStoppedRunIds: new Set<string>(),
              proactiveCompletedRunIds: new Set<string>(),
              proactiveFailureRuns: [] as Array<{
                readonly runId: string;
                readonly factKind: "failed" | "timeout";
                readonly detail: string;
              }>,
              threadUserStopped: false,
            };
          }
          const task = deps.taskQueue.hydrateRow(row);
          if (snapshotSequence < task.lastProjectedSeq) {
            return {
              skippedStale: true,
              changed: false,
              reportInserted: false,
              todoSync: null,
              terminalRunIds: [],
              cancelledLaunchRunsToStop: [] as Array<{
                readonly runId: string;
                readonly userMessageId: string | null;
              }>,
              taskSnapshot: task,
              proactiveStoppedRunIds: new Set<string>(),
              proactiveCompletedRunIds: new Set<string>(),
              proactiveFailureRuns: [] as Array<{
                readonly runId: string;
                readonly factKind: "failed" | "timeout";
                readonly detail: string;
              }>,
              threadUserStopped: false,
            };
          }

          const existingReportRows = yield* sql<ReportRow>`
            SELECT ${selectReportCols}
            FROM xtwork_leader_task_reports
            WHERE task_id = ${task.id}
          `;
          const existingReports = existingReportRows.map(hydrateReportRow);
          const hasPreLaunchStopReport = existingReports.some(
            (report) =>
              report.runId === `launch/stop:${task.id}` && report.reportKind === "stopped",
          );
          const committedTerminalByRunId = new Map<string, "completed" | "failed" | "stopped">();
          const hadCommittedCompletedBeforeTxn = new Set<string>();
          for (const report of existingReports) {
            if (
              report.reportKind === "completed" ||
              report.reportKind === "failed" ||
              report.reportKind === "stopped"
            ) {
              if (!committedTerminalByRunId.has(report.runId)) {
                committedTerminalByRunId.set(report.runId, report.reportKind);
              }
              if (report.reportKind === "completed") {
                hadCommittedCompletedBeforeTxn.add(report.runId);
              }
            }
          }

          const runMetaByRunId = new Map<string, TaskRunMetaRow>();
          if (hasRunMetaTable) {
            const metaRows = yield* sql<TaskRunMetaRow>`
              SELECT run_id AS "runId",
                     outcome_kind AS "outcomeKind",
                     result_summary AS "resultSummary",
                     blocked_reason AS "blockedReason",
                     deliverables_json AS "deliverablesJson"
              FROM xtwork_leader_task_run_meta
              WHERE task_id = ${task.id}
            `;
            for (const mr of metaRows) {
              runMetaByRunId.set(mr.runId, mr);
            }
          }

          const getExplicitMetaForRun = (runId: string) => {
            const meta = runMetaByRunId.get(runId);
            if (meta) {
              return {
                outcomeKind: normalizeOutcomeKind(meta.outcomeKind),
                resultSummary: meta.resultSummary ?? null,
                blockedReason: meta.blockedReason ?? null,
                deliverables: parseDeliverablesJson(meta.deliverablesJson),
                hasExplicitRow: true,
              };
            }
            if (
              runMetaByRunId.size === 0 &&
              (task.runId === runId || (task.runId === null && task.lastSyncedRunId === runId))
            ) {
              return {
                outcomeKind: task.outcomeKind,
                resultSummary: task.resultSummary,
                blockedReason: task.blockedReason,
                deliverables: task.deliverables,
                hasExplicitRow: false,
              };
            }
            return {
              outcomeKind: null as OutcomeKind | null,
              resultSummary: null as string | null,
              blockedReason: null as string | null,
              deliverables: [] as readonly Deliverable[],
              hasExplicitRow: false,
            };
          };

          const enrichedDeliverablesForRun = (
            runId: string,
            fallback: readonly Deliverable[],
          ): readonly Deliverable[] => {
            const enrichment = enrichedByRunId.get(runId);
            if (enrichment && enrichment.sourceFingerprint === stringifyJson(fallback)) {
              return enrichment.deliverables;
            }
            return fallback;
          };

          const leaseByRunId = new Map<string, LeaseStateRow>();
          if (hasLeaseTable) {
            const leaseRows = yield* sql<LeaseStateRow>`
              SELECT run_id AS "runId", state, stop_reason AS "stopReason"
              FROM xtwork_leader_run_leases
              WHERE thread_id = ${threadId}
            `;
            for (const lr of leaseRows) {
              leaseByRunId.set(lr.runId, lr);
            }
          }

          let reportInserted = false;
          let reportStateChanged = false;
          const terminalRunIds: string[] = [];
          const cancelledLaunchRunsToStop: Array<{
            readonly runId: string;
            readonly userMessageId: string | null;
          }> = [];
          const proactiveStoppedRunIds = new Set<string>();
          const proactiveCompletedRunIds = new Set<string>();
          const proactiveFailureRuns: Array<{
            readonly runId: string;
            readonly factKind: "failed" | "timeout";
            readonly detail: string;
          }> = [];

          const supersedeUndeliveredNeedsUser = (targetRunId: string) =>
            sql<{ readonly taskId: string }>`
              UPDATE xtwork_leader_task_reports
              SET superseded_at = ${now}
              WHERE task_id = ${task.id}
                AND run_id = ${targetRunId}
                AND report_kind = 'needs_user'
                AND delivered_at IS NULL
                AND superseded_at IS NULL
              RETURNING task_id AS "taskId"
            `.pipe(
              Effect.tap((rows) =>
                Effect.sync(() => {
                  if (rows.length > 0) {
                    reportStateChanged = true;
                  }
                }),
              ),
              Effect.asVoid,
            );

          for (const run of terminalRuns) {
            if (runHasRunningProviderTurn(projection, run)) {
              continue;
            }
            terminalRunIds.push(run.id);
            if (isCancelledInitialLaunchRun(task, run, hasPreLaunchStopReport)) {
              yield* supersedeUndeliveredNeedsUser(run.id);
              proactiveStoppedRunIds.add(run.id);
              if (hasPreLaunchStopReport) {
                committedTerminalByRunId.set(run.id, "stopped");
                continue;
              }
              if (!committedTerminalByRunId.has(run.id)) {
                const inserted = yield* insertReportInTxn({
                  task: { ...task, projectId: projectedProjectId },
                  runId: run.id,
                  reportKind: "stopped",
                  projectTitle,
                  now,
                  blockedReasonOverride: null,
                });
                committedTerminalByRunId.set(run.id, "stopped");
                if (inserted) {
                  reportInserted = true;
                  reportStateChanged = true;
                }
              }
              continue;
            }
            const existingTerminal = committedTerminalByRunId.get(run.id) ?? null;
            if (existingTerminal !== null) {
              yield* supersedeUndeliveredNeedsUser(run.id);
              if (existingTerminal === "stopped") {
                proactiveStoppedRunIds.add(run.id);
              } else if (existingTerminal === "completed") {
                proactiveCompletedRunIds.add(run.id);
              } else if (existingTerminal === "failed") {
                const existingLease = leaseByRunId.get(run.id);
                const existingMeta = getExplicitMetaForRun(run.id);
                const detail =
                  (task.lastSyncedRunId === run.id ? task.blockedReason : null) ??
                  existingMeta.blockedReason ??
                  extractRunFailureReason(projection, run.id) ??
                  (existingLease?.stopReason === "timeout"
                    ? "任务执行超时，已停止。"
                    : "工作线程执行失败。");
                const factKind: "failed" | "timeout" =
                  existingLease?.stopReason === "timeout" ||
                  detail.includes("超时") ||
                  run.status !== "failed"
                    ? "timeout"
                    : "failed";
                proactiveFailureRuns.push({ runId: run.id, factKind, detail });
              }
              continue;
            }
            const lease = leaseByRunId.get(run.id);
            const meta = getExplicitMetaForRun(run.id);
            const isTimeout =
              lease?.stopReason === "timeout" ||
              (task.lastSyncedRunId === run.id &&
                task.status === "blocked" &&
                task.outcomeKind === "failed" &&
                run.status !== "completed");

            if (lease?.stopReason === "timeout") {
              yield* supersedeUndeliveredNeedsUser(run.id);
              const reason =
                (meta.blockedReason && meta.blockedReason.trim().length > 0
                  ? meta.blockedReason
                  : null) ?? "任务执行超时，已停止。";
              const inserted = yield* insertReportInTxn({
                task: { ...task, projectId: projectedProjectId },
                runId: run.id,
                reportKind: "failed",
                projectTitle,
                now,
                summaryOverride: meta.resultSummary,
                blockedReasonOverride: reason,
                deliverablesOverride: meta.deliverables,
              });
              committedTerminalByRunId.set(run.id, "failed");
              proactiveFailureRuns.push({ runId: run.id, factKind: "timeout", detail: reason });
              if (inserted) {
                reportInserted = true;
                reportStateChanged = true;
              }
            } else if (lease?.stopReason === "user") {
              yield* supersedeUndeliveredNeedsUser(run.id);
              const inserted = yield* insertReportInTxn({
                task: { ...task, projectId: projectedProjectId },
                runId: run.id,
                reportKind: "stopped",
                projectTitle,
                now,
                summaryOverride: meta.resultSummary,
                blockedReasonOverride: null,
                deliverablesOverride: meta.deliverables,
              });
              committedTerminalByRunId.set(run.id, "stopped");
              proactiveStoppedRunIds.add(run.id);
              if (inserted) {
                reportInserted = true;
                reportStateChanged = true;
              }
            } else if (run.status === "completed") {
              const explicitNeedsUser =
                meta.outcomeKind === "needs_user" &&
                Boolean(meta.blockedReason && meta.blockedReason.trim().length > 0);
              if (explicitNeedsUser) {
                const inserted = yield* insertReportInTxn({
                  task: { ...task, projectId: projectedProjectId },
                  runId: run.id,
                  reportKind: "needs_user",
                  projectTitle,
                  now,
                  summaryOverride: meta.resultSummary,
                  blockedReasonOverride: meta.blockedReason,
                  deliverablesOverride: meta.deliverables,
                });
                if (inserted) {
                  reportInserted = true;
                  reportStateChanged = true;
                }
              } else {
                yield* supersedeUndeliveredNeedsUser(run.id);
                const fallbackSummary = extractFinalAssistantSummary(projection, run.id);
                const runSummary = meta.resultSummary ?? fallbackSummary;
                const enrichedDeliverables = enrichedDeliverablesForRun(run.id, meta.deliverables);
                const inserted = yield* insertReportInTxn({
                  task: { ...task, projectId: projectedProjectId },
                  runId: run.id,
                  reportKind: "completed",
                  projectTitle,
                  now,
                  summaryOverride: runSummary,
                  blockedReasonOverride: null,
                  deliverablesOverride: enrichedDeliverables,
                });
                if (enrichedDeliverables !== meta.deliverables && meta.hasExplicitRow) {
                  yield* sql`
                    UPDATE xtwork_leader_task_run_meta
                    SET deliverables_json = ${stringifyJson(enrichedDeliverables)},
                        updated_at = ${now}
                    WHERE task_id = ${task.id}
                      AND run_id = ${run.id}
                  `.pipe(Effect.mapError(imError));
                }
                committedTerminalByRunId.set(run.id, "completed");
                proactiveCompletedRunIds.add(run.id);
                if (inserted) {
                  reportInserted = true;
                  reportStateChanged = true;
                }
              }
            } else if (run.status === "failed") {
              yield* supersedeUndeliveredNeedsUser(run.id);
              const failureReason =
                meta.blockedReason ??
                extractRunFailureReason(projection, run.id) ??
                "工作线程执行失败。";
              const inserted = yield* insertReportInTxn({
                task: { ...task, projectId: projectedProjectId },
                runId: run.id,
                reportKind: "failed",
                projectTitle,
                now,
                summaryOverride: meta.resultSummary,
                blockedReasonOverride: failureReason,
                deliverablesOverride: meta.deliverables,
              });
              committedTerminalByRunId.set(run.id, "failed");
              proactiveFailureRuns.push({ runId: run.id, factKind: "failed", detail: failureReason });
              if (inserted) {
                reportInserted = true;
                reportStateChanged = true;
              }
            } else if (
              run.status === "interrupted" ||
              run.status === "cancelled" ||
              run.status === "rolled_back"
            ) {
              yield* supersedeUndeliveredNeedsUser(run.id);
              const reportKind: "failed" | "stopped" = isTimeout ? "failed" : "stopped";
              const reason = isTimeout
                ? (meta.blockedReason ?? "任务执行超时，已停止。")
                : null;
              const inserted = yield* insertReportInTxn({
                task: { ...task, projectId: projectedProjectId },
                runId: run.id,
                reportKind,
                projectTitle,
                now,
                summaryOverride: meta.resultSummary,
                blockedReasonOverride: reason,
                deliverablesOverride: meta.deliverables,
              });
              committedTerminalByRunId.set(run.id, reportKind);
              if (reportKind === "failed") {
                proactiveFailureRuns.push({
                  runId: run.id,
                  factKind: "timeout",
                  detail: reason ?? "任务执行超时，已停止。",
                });
              } else {
                proactiveStoppedRunIds.add(run.id);
              }
              if (inserted) {
                reportInserted = true;
                reportStateChanged = true;
              }
            }
          }

          let nextStatus: LeaderTaskStatus = task.status;
          let nextOutcomeKind: OutcomeKind | null = task.outcomeKind;
          let nextWaitingReason: TaskWaitingReason | null = task.waitingReason;
          let nextResultSummary: string | null = task.resultSummary;
          let nextBlockedReason: string | null = task.blockedReason;
          let nextDeliverables: readonly Deliverable[] = task.deliverables;
          let nextRunId: string | null = task.runId;
          let nextLastSyncedRunId: string | null = task.lastSyncedRunId;
          let nextCompletedAt: number | null = task.completedAt;
          let shouldTriggerTodoSync = false;

          const queuedStopRunIds = new Set<string>();
          for (const candidate of [...executingRuns, ...queuedRuns]) {
            if (isCancelledInitialLaunchRun(task, candidate, hasPreLaunchStopReport)) {
              queuedStopRunIds.add(candidate.id);
              cancelledLaunchRunsToStop.push({
                runId: candidate.id,
                userMessageId: candidate.userMessageId ?? null,
              });
            }
          }

          const snapshotMissingCurrentRun =
            task.runId !== null &&
            task.status === "queued" &&
            !sortedRuns.some((candidate) => candidate.id === task.runId);

          if (!snapshotMissingCurrentRun && displayRun !== undefined) {
            const lease = leaseByRunId.get(displayRun.id);
            const meta = getExplicitMetaForRun(displayRun.id);
            const isNewRun =
              displayRun.id !== task.runId && displayRun.id !== task.lastSyncedRunId;
            const hasActiveTurn = runHasRunningProviderTurn(projection, displayRun);
            const isCancelledInitialDisplay = isCancelledInitialLaunchRun(
              task,
              displayRun,
              hasPreLaunchStopReport,
            );

            if (isCancelledInitialDisplay) {
              nextStatus = "cancelled";
              nextOutcomeKind = "stopped";
              nextWaitingReason = null;
              nextRunId = null;
              nextCompletedAt = task.completedAt ?? now;
              if (
                EXECUTING_RUN_STATUSES.has(displayRun.status) ||
                displayRun.status === "queued" ||
                hasActiveTurn
              ) {
                if (!queuedStopRunIds.has(displayRun.id)) {
                  queuedStopRunIds.add(displayRun.id);
                  cancelledLaunchRunsToStop.push({
                    runId: displayRun.id,
                    userMessageId: displayRun.userMessageId ?? null,
                  });
                }
              } else if (TERMINAL_RUN_STATUSES.has(displayRun.status)) {
                nextLastSyncedRunId = displayRun.id;
              }
            } else {
              nextResultSummary = meta.resultSummary;
              nextBlockedReason = meta.blockedReason;
              nextDeliverables = meta.deliverables;
              if (isNewRun) {
                nextOutcomeKind = null;
                nextCompletedAt = null;
              }

              if (EXECUTING_RUN_STATUSES.has(displayRun.status)) {
                nextRunId = displayRun.id;
                nextStatus = "in_progress";
                nextCompletedAt = null;
                const isStopping =
                  lease?.state === "stopping" ||
                  (lease !== undefined && lease.stopReason !== null) ||
                  (task.runId === displayRun.id && task.waitingReason === "stopping");
                if (isStopping) {
                  yield* supersedeUndeliveredNeedsUser(displayRun.id);
                  if (lease?.stopReason === "user") {
                    proactiveStoppedRunIds.add(displayRun.id);
                  }
                  nextWaitingReason = "stopping";
                  nextOutcomeKind = null;
                } else if (lease?.state === "waiting") {
                  yield* supersedeUndeliveredNeedsUser(displayRun.id);
                  nextWaitingReason =
                    task.waitingReason !== null && LEASE_WAITING_REASONS.has(task.waitingReason)
                      ? task.waitingReason
                      : "preparing";
                  if (!nextBlockedReason) {
                    nextOutcomeKind = null;
                  }
                } else {
                  const openReq = classifyOpenRuntimeRequestsForRun(projection, displayRun);
                  if (openReq === "approval") {
                    nextWaitingReason = "approval";
                    nextOutcomeKind = "needs_user";
                    const inserted = yield* insertReportInTxn({
                      task: {
                        ...task,
                        projectId: projectedProjectId,
                        resultSummary: nextResultSummary,
                        blockedReason: nextBlockedReason,
                        deliverables: nextDeliverables,
                      },
                      runId: displayRun.id,
                      reportKind: "needs_user",
                      projectTitle,
                      now,
                      blockedReasonOverride: nextBlockedReason ?? "工作线程正在等待系统审批确认。",
                    });
                    if (inserted) {
                      reportInserted = true;
                      reportStateChanged = true;
                    }
                  } else if (openReq === "user_input") {
                    nextWaitingReason = "user_input";
                    nextOutcomeKind = "needs_user";
                    const inserted = yield* insertReportInTxn({
                      task: {
                        ...task,
                        projectId: projectedProjectId,
                        resultSummary: nextResultSummary,
                        blockedReason: nextBlockedReason,
                        deliverables: nextDeliverables,
                      },
                      runId: displayRun.id,
                      reportKind: "needs_user",
                      projectTitle,
                      now,
                      blockedReasonOverride: nextBlockedReason ?? "工作线程正在等待用户回答。",
                    });
                    if (inserted) {
                      reportInserted = true;
                      reportStateChanged = true;
                    }
                  } else {
                    yield* supersedeUndeliveredNeedsUser(displayRun.id);
                    nextWaitingReason = null;
                    const hasExplicitBotNeedsUser =
                      meta.outcomeKind === "needs_user" &&
                      Boolean(meta.blockedReason && meta.blockedReason.trim().length > 0);
                    if (hasExplicitBotNeedsUser) {
                      nextOutcomeKind = "needs_user";
                    } else {
                      nextOutcomeKind = meta.outcomeKind === "completed" ? "completed" : null;
                    }
                  }
                }
              } else if (displayRun.status === "queued") {
                nextRunId = displayRun.id;
                nextStatus = "queued";
                nextOutcomeKind = null;
                nextWaitingReason =
                  lease?.state === "waiting" &&
                  task.waitingReason !== null &&
                  LEASE_WAITING_REASONS.has(task.waitingReason)
                    ? task.waitingReason
                    : null;
                nextCompletedAt = null;
              } else if (TERMINAL_RUN_STATUSES.has(displayRun.status)) {
                if (hasActiveTurn) {
                  nextRunId = displayRun.id;
                  nextStatus = "in_progress";
                  nextWaitingReason = "stopping";
                  nextOutcomeKind = null;
                } else {
                  const committedTerminal = committedTerminalByRunId.get(displayRun.id) ?? null;
                  nextRunId = null;
                  nextLastSyncedRunId = displayRun.id;
                  if (committedTerminal === "failed") {
                    nextStatus = "blocked";
                    nextOutcomeKind = "failed";
                    nextWaitingReason = null;
                    nextBlockedReason =
                      (task.lastSyncedRunId === displayRun.id && task.blockedReason
                        ? task.blockedReason
                        : null) ??
                      meta.blockedReason ??
                      extractRunFailureReason(projection, displayRun.id) ??
                      (lease?.stopReason === "timeout" || displayRun.status !== "failed"
                        ? "任务执行超时，已停止。"
                        : "工作线程执行失败。");
                    nextCompletedAt = null;
                  } else if (committedTerminal === "stopped") {
                    nextStatus = "cancelled";
                    nextOutcomeKind = "stopped";
                    nextWaitingReason = null;
                    nextCompletedAt =
                      task.status === "cancelled" && task.lastSyncedRunId === displayRun.id
                        ? (task.completedAt ?? now)
                        : now;
                  } else if (committedTerminal === "completed" || displayRun.status === "completed") {
                    const explicitNeedsUser =
                      committedTerminal === null &&
                      meta.outcomeKind === "needs_user" &&
                      Boolean(meta.blockedReason && meta.blockedReason.trim().length > 0);
                    if (explicitNeedsUser) {
                      nextStatus = "blocked";
                      nextOutcomeKind = "needs_user";
                      nextWaitingReason = "user_input";
                      nextCompletedAt = null;
                    } else {
                      yield* supersedeUndeliveredNeedsUser(displayRun.id);
                      const fallbackSummary = extractFinalAssistantSummary(projection, displayRun.id);
                      nextStatus = "done";
                      nextOutcomeKind = "completed";
                      nextWaitingReason = null;
                      nextBlockedReason = null;
                      nextResultSummary = meta.resultSummary ?? fallbackSummary;
                      nextDeliverables = enrichedDeliverablesForRun(displayRun.id, meta.deliverables);
                      nextCompletedAt =
                        task.status === "done" && task.lastSyncedRunId === displayRun.id
                          ? (task.completedAt ?? now)
                          : now;
                      if (
                        task.todoItemId !== null &&
                        !hadCommittedCompletedBeforeTxn.has(displayRun.id) &&
                        (task.status !== "done" ||
                          task.outcomeKind !== "completed" ||
                          task.lastSyncedRunId !== displayRun.id)
                      ) {
                        shouldTriggerTodoSync = true;
                      }
                    }
                  } else if (displayRun.status === "failed") {
                    const failureReason =
                      meta.blockedReason ??
                      extractRunFailureReason(projection, displayRun.id) ??
                      "工作线程执行失败。";
                    nextStatus = "blocked";
                    nextOutcomeKind = "failed";
                    nextWaitingReason = null;
                    nextBlockedReason = failureReason;
                    nextCompletedAt = null;
                  } else {
                    nextStatus = "cancelled";
                    nextOutcomeKind = "stopped";
                    nextWaitingReason = null;
                    nextCompletedAt =
                      task.status === "cancelled" && task.lastSyncedRunId === displayRun.id
                        ? (task.completedAt ?? now)
                        : now;
                  }
                }
              }
            }
          }

          if ((isThreadDeleted || isThreadArchived) && (nextStatus === "queued" || nextStatus === "in_progress")) {
            const hasStoppingTurn =
              displayRun !== undefined && runHasRunningProviderTurn(projection, displayRun);
            if (!hasStoppingTurn) {
              const reason = isThreadDeleted
                ? "工作线程已被删除，无法继续。"
                : "工作线程已归档，无法继续。";
              nextStatus = "cancelled";
              nextOutcomeKind = "stopped";
              nextWaitingReason = null;
              nextBlockedReason = reason;
              nextRunId = null;
              nextCompletedAt = nextCompletedAt ?? now;
              const reportRunId = displayRun?.id ?? task.runId ?? `launch/archived:${task.id}`;
              if (!committedTerminalByRunId.has(reportRunId)) {
                const inserted = yield* insertReportInTxn({
                  task: {
                    ...task,
                    projectId: projectedProjectId,
                    status: nextStatus,
                    outcomeKind: nextOutcomeKind,
                    blockedReason: reason,
                  },
                  runId: reportRunId,
                  reportKind: "stopped",
                  projectTitle,
                  now,
                  blockedReasonOverride: reason,
                });
                committedTerminalByRunId.set(reportRunId, "stopped");
                if (inserted) {
                  reportInserted = true;
                  reportStateChanged = true;
                }
              }
            }
          }

          const nextDeliverablesJson = stringifyJson(nextDeliverables);
          const prevDeliverablesJson = stringifyJson(task.deliverables);
          const stateChanged =
            projectedProjectId !== task.projectId ||
            nextStatus !== task.status ||
            nextOutcomeKind !== task.outcomeKind ||
            nextWaitingReason !== task.waitingReason ||
            nextResultSummary !== task.resultSummary ||
            nextBlockedReason !== task.blockedReason ||
            nextDeliverablesJson !== prevDeliverablesJson ||
            nextRunId !== task.runId ||
            nextLastSyncedRunId !== task.lastSyncedRunId;

          const nextProjectedSeq = Math.max(task.lastProjectedSeq, snapshotSequence);

          if (stateChanged || reportStateChanged) {
            yield* sql`
              UPDATE xtwork_leader_tasks
              SET project_id = ${projectedProjectId},
                  status = ${nextStatus},
                  outcome_kind = ${nextOutcomeKind},
                  waiting_reason = ${nextWaitingReason},
                  result_summary = ${nextResultSummary},
                  blocked_reason = ${nextBlockedReason},
                  deliverables_json = ${nextDeliverablesJson},
                  run_id = ${nextRunId},
                  last_synced_run_id = ${nextLastSyncedRunId},
                  last_projected_seq = ${nextProjectedSeq},
                  completed_at = ${nextCompletedAt},
                  revision = revision + 1,
                  updated_at = ${now}
              WHERE id = ${task.id}
            `;
          } else if (nextProjectedSeq > task.lastProjectedSeq) {
            yield* sql`
              UPDATE xtwork_leader_tasks
              SET last_projected_seq = ${nextProjectedSeq}
              WHERE id = ${task.id}
            `;
          }

          const taskSnapshot = {
            ...task,
            projectId: projectedProjectId,
            status: nextStatus,
            outcomeKind: nextOutcomeKind,
            waitingReason: nextWaitingReason,
            resultSummary: nextResultSummary,
            blockedReason: nextBlockedReason,
            deliverables: nextDeliverables,
            runId: nextRunId,
            lastSyncedRunId: nextLastSyncedRunId,
          };
          const threadUserStopped =
            isThreadDeleted || isThreadArchived || nextOutcomeKind === "stopped";

          if (deps.proactiveNavigator) {
            const proactiveNavigator = deps.proactiveNavigator;
            const existingTodos = yield* proactiveNavigator.listPendingTodos({
              sourceThreadId: threadId,
              includeResolved: true,
            });
            const existingByKey = new Map(existingTodos.map((todo) => [todo.todoKey, todo]));
            const resolvedTodoKeys = new Set<string>();
            const observedRequestTodoKeys = new Set<string>();
            const fallbackRunId =
              displayRun?.id ??
              taskSnapshot.runId ??
              taskSnapshot.lastSyncedRunId ??
              "unknown-run";

            for (const request of projection.runtimeRequests) {
              const reqRunId =
                resolveRunIdForRuntimeRequest(projection, request, fallbackRunId) ?? fallbackRunId;
              const todoKey = makeNativeRequestTodoKey({
                sourceThreadId: threadId,
                runId: reqRunId,
                requestId: String(request.id),
              });
              observedRequestTodoKeys.add(todoKey);
              const existing = existingByKey.get(todoKey);
              const isRunStopped =
                threadUserStopped || proactiveStoppedRunIds.has(reqRunId);
              const isRunCompleted = proactiveCompletedRunIds.has(reqRunId);
              if (
                request.status === "pending" &&
                !isRunStopped &&
                !isRunCompleted &&
                isBlockingRuntimeRequestKind(request.kind)
              ) {
                const factKind = mapBlockerCategoryToTodoFactKind(request.kind);
                const detail = describeRuntimeRequestDetail(
                  request.kind,
                  taskSnapshot.blockedReason,
                );
                const nextStep =
                  factKind === "user_input"
                    ? "请前往工作线程回答问题。"
                    : "请前往工作线程处理原生审批或交互请求。";
                const needsUpsert =
                  !existing ||
                  (existing.status === "pending" &&
                    (existing.requestKind !== String(request.kind) ||
                      existing.title !== taskSnapshot.title ||
                      existing.detail !== detail));
                if (needsUpsert) {
                  yield* proactiveNavigator.upsertPendingTodoInTxn({
                    todoKey,
                    sourceThreadId: threadId,
                    targetLeaderId: taskSnapshot.originLeaderId,
                    targetThreadId: taskSnapshot.originThreadId,
                    taskId: taskSnapshot.id,
                    runId: reqRunId,
                    requestId: String(request.id),
                    factKind,
                    requestKind: String(request.kind),
                    priority: "P0",
                    status: "pending",
                    title: taskSnapshot.title,
                    detail,
                    nextStep,
                  });
                }
              } else if (existing && existing.status === "pending") {
                const targetStatus = isRunStopped
                  ? "cancelled"
                  : request.status === "pending"
                    ? "resolved"
                    : mapRuntimeRequestTerminalStatus(request.status);
                yield* proactiveNavigator.resolvePendingTodoInTxn({
                  todoKey,
                  status: targetStatus,
                  expectedRequestId: String(request.id),
                });
                resolvedTodoKeys.add(todoKey);
              }
            }

            for (const failure of proactiveFailureRuns) {
              if (proactiveStoppedRunIds.has(failure.runId)) {
                continue;
              }
              const factId = `${taskSnapshot.id}:${failure.runId}:${failure.factKind}`;
              const todoKey = makeFactTodoKey({
                factKind: failure.factKind,
                sourceThreadId: threadId,
                runId: failure.runId,
                factId,
              });
              if (!existingByKey.has(todoKey)) {
                yield* proactiveNavigator.upsertPendingTodoInTxn({
                  todoKey,
                  sourceThreadId: threadId,
                  targetLeaderId: taskSnapshot.originLeaderId,
                  targetThreadId: taskSnapshot.originThreadId,
                  taskId: taskSnapshot.id,
                  runId: failure.runId,
                  factKind: failure.factKind,
                  priority: "P0",
                  status: "pending",
                  title: taskSnapshot.title,
                  detail: failure.detail,
                  nextStep: "请查看工作线程失败原因并决定重试或处理。",
                  factId,
                });
              }
            }

            const knownRunIds = new Set(projection.runs.map((run) => String(run.id)));
            for (const todo of existingTodos) {
              if (todo.status !== "pending" || resolvedTodoKeys.has(todo.todoKey)) continue;
              if (
                threadUserStopped ||
                (todo.runId !== null && proactiveStoppedRunIds.has(todo.runId))
              ) {
                yield* proactiveNavigator.resolvePendingTodoInTxn({
                  todoKey: todo.todoKey,
                  status: "cancelled",
                });
              } else if (
                todo.requestId !== null &&
                todo.runId !== null &&
                (proactiveCompletedRunIds.has(todo.runId) ||
                  (!observedRequestTodoKeys.has(todo.todoKey) && knownRunIds.has(todo.runId)))
              ) {
                yield* proactiveNavigator.resolvePendingTodoInTxn({
                  todoKey: todo.todoKey,
                  status: "resolved",
                  expectedRequestId: todo.requestId,
                });
              }
            }
          }

          let committedFactsInTxn = false;
          if (
            deps.proactiveNavigator &&
            options?.atomicFacts &&
            options.atomicFacts.facts.length > 0
          ) {
            yield* deps.proactiveNavigator.commitConsumerFactsInTxn({
              consumerId: LEADER_TASK_PROJECTION_CONSUMER_ID,
              facts: options.atomicFacts.facts.map((pf) => ({
                seq: pf.seq,
                sourceKey: pf.sourceKey,
                entityType: pf.entityType,
                entityId: pf.entityId,
                fact: pf.fact,
              })),
              committedPrefixSeq: options.atomicFacts.committedPrefixSeq,
            });
            committedFactsInTxn = true;
          }

          return {
            skippedStale: false,
            changed: stateChanged || reportStateChanged,
            reportInserted,
            committedFactsInTxn,
            todoSync:
              shouldTriggerTodoSync && task.todoItemId !== null
                ? { todoItemId: task.todoItemId, summary: nextResultSummary }
                : null,
            terminalRunIds,
            cancelledLaunchRunsToStop,
            taskSnapshot,
            proactiveStoppedRunIds,
            proactiveCompletedRunIds,
            proactiveFailureRuns,
            threadUserStopped,
          };
        }),
      )
      .pipe(Effect.mapError(imError));

    if ("committedFactsInTxn" in txnOutcome && txnOutcome.committedFactsInTxn) {
      options?.atomicFacts?.onCommitted();
    }

    if (txnOutcome.todoSync !== null && deps.onTodoSync) {
      yield* deps
        .onTodoSync({
          todoItemId: txnOutcome.todoSync.todoItemId,
          status: "done",
          summary: txnOutcome.todoSync.summary,
        })
        .pipe(Effect.ignore);
    }

    if (txnOutcome.cancelledLaunchRunsToStop.length > 0) {
      for (const item of txnOutcome.cancelledLaunchRunsToStop) {
        if (deps.onCancelledLaunchRunObserved) {
          yield* deps
            .onCancelledLaunchRunObserved({
              threadId,
              runId: item.runId,
              userMessageId: item.userMessageId,
            })
            .pipe(Effect.ignore);
        } else if (deps.orchestrator) {
          yield* deps.orchestrator
            .dispatch({
              type: "run.interrupt",
              commandId: CommandId.make(`xtwork-stop:user:${threadId}:${item.runId}`),
              threadId: ThreadId.make(threadId),
              runId: RunId.make(item.runId),
              reason: "Stopped by user.",
            })
            .pipe(Effect.ignore);
        }
      }
    }

    if (deps.onRunTerminalObserved && txnOutcome.terminalRunIds.length > 0) {
      for (const runId of txnOutcome.terminalRunIds) {
        yield* deps.onRunTerminalObserved({ threadId, runId }).pipe(Effect.ignore);
      }
    }

    if (txnOutcome.changed || txnOutcome.reportInserted) {
      yield* notifyTaskChanged(initialTask.id, { wakeReports: txnOutcome.reportInserted });
    }
    return txnOutcome.changed || txnOutcome.reportInserted;
  });

  const syncThread = Effect.fnUntraced(function* (
    threadId: string,
    options?: {
      readonly deletedHint?: boolean;
      readonly strict?: boolean;
      readonly atomicFacts?: {
        readonly facts: readonly PendingCursorFact[];
        readonly committedPrefixSeq: number;
        readonly onCommitted: () => void;
      };
    },
  ) {
    yield* lockForThread(threadId).withPermit(
      Effect.gen(function* () {
        yield* syncWorkThread(threadId, options);
        yield* syncOriginThread(threadId, {
          ...(options?.strict !== undefined ? { strict: options.strict } : {}),
        });
      }),
    );
  });

  const scheduleCoalescedSync = (
    threadId: string,
    options?: {
      readonly deletedHint?: boolean;
      readonly pendingFact?: PendingCursorFact;
    },
  ): Effect.Effect<void> =>
    Effect.suspend(() => {
      if (drainHoldCount > 0) {
        const held = bufferedDuringHold.get(threadId);
        if (held) {
          if (options?.deletedHint === true) {
            held.deletedHint = true;
          }
          if (options?.pendingFact) {
            held.pendingFacts.push(options.pendingFact);
          }
        } else {
          bufferedDuringHold.set(threadId, {
            deletedHint: options?.deletedHint === true,
            pendingFacts: options?.pendingFact ? [options.pendingFact] : [],
          });
        }
        return Effect.void;
      }
      const existing = pendingCoalesced.get(threadId);
      if (existing) {
        existing.dirty = true;
        if (options?.deletedHint === true) {
          existing.deletedHint = true;
        }
        if (options?.pendingFact) {
          existing.pendingFacts.push(options.pendingFact);
        }
        return Effect.void;
      }
      const entry = {
        running: true,
        dirty: false,
        deletedHint: options?.deletedHint === true,
        pendingFacts: options?.pendingFact ? [options.pendingFact] : [],
      };
      pendingCoalesced.set(threadId, entry);
      const fiberEffect = Effect.gen(function* () {
        while (true) {
          entry.dirty = false;
          const deletedHint = entry.deletedHint;
          entry.deletedHint = false;
          const batchFacts = entry.pendingFacts.splice(0, entry.pendingFacts.length);
          batchFacts.sort((a, b) => a.seq - b.seq);
          const candidatePrefixSeq =
            batchFacts.length > 0
              ? cursorWindow.peekCommittedAfter(batchFacts.map((pf) => pf.seq))
              : cursorWindow.getCommittedSeq();
          let factsCommittedInSyncTxn = false;
          const syncRes = yield* syncThread(threadId, {
            deletedHint,
            ...(deps.proactiveNavigator ? { strict: true } : {}),
            ...(deps.proactiveNavigator && batchFacts.length > 0
              ? {
                  atomicFacts: {
                    facts: batchFacts,
                    committedPrefixSeq: candidatePrefixSeq,
                    onCommitted: () => {
                      factsCommittedInSyncTxn = true;
                    },
                  },
                }
              : {}),
          }).pipe(Effect.result);
          if (batchFacts.length > 0) {
            if (syncRes._tag === "Success") {
              if (deps.proactiveNavigator) {
                const proactiveNavigator = deps.proactiveNavigator;
                if (factsCommittedInSyncTxn) {
                  for (const pf of batchFacts) {
                    cursorWindow.markCommitted(pf.seq);
                  }
                } else {
                  const commitRes = yield* sql
                    .withTransaction(
                      proactiveNavigator.commitConsumerFactsInTxn({
                        consumerId: LEADER_TASK_PROJECTION_CONSUMER_ID,
                        facts: batchFacts.map((pf) => ({
                          seq: pf.seq,
                          sourceKey: pf.sourceKey,
                          entityType: pf.entityType,
                          entityId: pf.entityId,
                          fact: pf.fact,
                        })),
                        committedPrefixSeq: candidatePrefixSeq,
                      }),
                    )
                    .pipe(Effect.result);
                  if (commitRes._tag === "Success") {
                    for (const pf of batchFacts) {
                      cursorWindow.markCommitted(pf.seq);
                    }
                  } else {
                    for (const pf of batchFacts) {
                      cursorWindow.fail(pf.seq);
                    }
                    yield* proactiveNavigator
                      .markConsumerDegraded({
                        consumerId: LEADER_TASK_PROJECTION_CONSUMER_ID,
                        reason: `fact_commit_failed:${errorMessageText(commitRes.failure)}`,
                        gapFromSeq: batchFacts[0]?.seq ?? null,
                        gapToSeq: batchFacts.at(-1)?.seq ?? null,
                      })
                      .pipe(Effect.ignore);
                  }
                }
              } else {
                for (const pf of batchFacts) {
                  cursorWindow.markCommitted(pf.seq);
                }
              }
            } else {
              for (const pf of batchFacts) {
                cursorWindow.fail(pf.seq);
              }
              if (deps.proactiveNavigator) {
                yield* deps.proactiveNavigator
                  .markConsumerDegraded({
                    consumerId: LEADER_TASK_PROJECTION_CONSUMER_ID,
                    reason: `sync_failed:${errorMessageText(syncRes.failure)}`,
                    gapFromSeq: batchFacts[0]?.seq ?? null,
                    gapToSeq: batchFacts.at(-1)?.seq ?? null,
                  })
                  .pipe(Effect.ignore);
              }
            }
          }
          if (!entry.dirty && entry.pendingFacts.length === 0) {
            pendingCoalesced.delete(threadId);
            return;
          }
        }
      });
      return Effect.forkDetach(fiberEffect).pipe(
        Effect.tap((fiber) =>
          Effect.sync(() => {
            activeSyncFibers.add(fiber);
          }),
        ),
        Effect.tap((fiber) =>
          Effect.forkDetach(
            Fiber.await(fiber).pipe(
              Effect.andThen(
                Effect.sync(() => {
                  activeSyncFibers.delete(fiber);
                }),
              ),
              Effect.ignore,
            ),
          ),
        ),
        Effect.asVoid,
      );
    });

  const flushHeldEvents = Effect.fnUntraced(function* () {
    if (drainHoldCount > 0 || bufferedDuringHold.size === 0) return;
    const entries = [...bufferedDuringHold.entries()];
    bufferedDuringHold.clear();
    for (const [threadId, opts] of entries) {
      if (opts.pendingFacts.length === 0) {
        yield* scheduleCoalescedSync(threadId, { deletedHint: opts.deletedHint });
      } else {
        for (let i = 0; i < opts.pendingFacts.length; i += 1) {
          yield* scheduleCoalescedSync(threadId, {
            deletedHint: i === 0 ? opts.deletedHint : false,
            pendingFact: opts.pendingFacts[i]!,
          });
        }
      }
    }
  });

  const reconcileAllBoundThreads = Effect.fnUntraced(function* (options?: {
    readonly strict?: boolean;
  }) {
    const strict = options?.strict === true;
    if (strict) {
      yield* sql<ReportRow>`
        SELECT ${selectReportCols}
        FROM xtwork_leader_task_reports
        LIMIT 1
      `.pipe(Effect.mapError(imError));
    }
    const workThreadRows = yield* sql<{ readonly threadId: string }>`
      SELECT DISTINCT thread_id AS "threadId"
      FROM xtwork_leader_tasks
      WHERE origin_thread_id IS NOT NULL
        AND thread_id IS NOT NULL
    `.pipe(Effect.mapError(imError));
    const originThreadRows = yield* sql<{ readonly originThreadId: string }>`
      SELECT DISTINCT origin_thread_id AS "originThreadId"
      FROM xtwork_leader_tasks
      WHERE origin_thread_id IS NOT NULL
        AND origin_run_id IS NOT NULL
        AND (origin_message_id IS NULL OR origin_message_id = origin_request_message_id)
    `.pipe(Effect.mapError(imError));

    const threadIds = new Set<string>();
    for (const row of workThreadRows) {
      if (row.threadId) threadIds.add(row.threadId);
    }
    for (const row of originThreadRows) {
      if (row.originThreadId) threadIds.add(row.originThreadId);
    }

    yield* Effect.forEach(
      [...threadIds],
      (tid) =>
        strict
          ? syncThread(tid, { strict: true })
          : syncThread(tid).pipe(Effect.ignore),
      { concurrency: 4, discard: true },
    );
  });

  const markReportPermanentlyFailed = Effect.fnUntraced(function* (
    report: TaskReportRecord,
    reason: string,
  ) {
    yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const updated = yield* sql<{ readonly taskId: string }>`
            UPDATE xtwork_leader_task_reports
            SET attempts = attempts + 1,
                last_error = ${reason},
                next_attempt_at = ${PERMANENT_REPORT_FAILURE_AT}
            WHERE task_id = ${report.taskId}
              AND run_id = ${report.runId}
              AND report_kind = ${report.reportKind}
              AND delivered_at IS NULL
              AND superseded_at IS NULL
              AND payload_version = ${report.payloadVersion}
              AND payload_json = ${report.payloadJson}
            RETURNING task_id AS "taskId"
          `;
          if (updated.length > 0) {
            yield* sql`
              UPDATE xtwork_leader_tasks
              SET revision = revision + 1
              WHERE id = ${report.taskId}
            `;
          }
        }),
      )
      .pipe(Effect.mapError(imError));
  });

  const scheduleReportTransientRetry = Effect.fnUntraced(function* (
    report: TaskReportRecord,
    reason: string,
    now: number,
  ) {
    const backoffDelay = Math.min(
      reportBackoffMaxMs,
      reportBackoffBaseMs * Math.pow(2, Math.min(report.attempts, 6)),
    );
    yield* sql`
      UPDATE xtwork_leader_task_reports
      SET attempts = attempts + 1,
          last_error = ${reason},
          next_attempt_at = ${now + backoffDelay}
      WHERE task_id = ${report.taskId}
        AND run_id = ${report.runId}
        AND report_kind = ${report.reportKind}
        AND delivered_at IS NULL
        AND superseded_at IS NULL
        AND payload_version = ${report.payloadVersion}
        AND payload_json = ${report.payloadJson}
    `.pipe(Effect.mapError(imError));
  });

  const reloadPendingReportRow = (report: Pick<ReportRow, "taskId" | "runId" | "reportKind">) =>
    sql<ReportRow>`
      SELECT ${selectReportCols}
      FROM xtwork_leader_task_reports
      WHERE task_id = ${report.taskId}
        AND run_id = ${report.runId}
        AND report_kind = ${report.reportKind}
        AND delivered_at IS NULL
        AND superseded_at IS NULL
      LIMIT 1
    `.pipe(
      Effect.map(([row]) => row),
      Effect.mapError(imError),
    );

  const markReportsDeliveredInTxn = Effect.fnUntraced(function* (
    reports: readonly TaskReportRecord[],
    finishedAt: number,
  ) {
    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const deliveredTaskIds: string[] = [];
          for (const freshReport of reports) {
            const updated = yield* sql<{ readonly taskId: string }>`
              UPDATE xtwork_leader_task_reports
              SET delivered_at = ${finishedAt},
                  last_error = NULL
              WHERE task_id = ${freshReport.taskId}
                AND run_id = ${freshReport.runId}
                AND report_kind = ${freshReport.reportKind}
                AND delivered_at IS NULL
                AND superseded_at IS NULL
                AND payload_version = ${freshReport.payloadVersion}
                AND payload_json = ${freshReport.payloadJson}
              RETURNING task_id AS "taskId"
            `;
            if (updated.length > 0) {
              yield* sql`
                UPDATE xtwork_leader_tasks
                SET revision = revision + 1
                WHERE id = ${freshReport.taskId}
              `;
              deliveredTaskIds.push(freshReport.taskId);
            }
          }
          return deliveredTaskIds;
        }),
      )
      .pipe(Effect.mapError(imError));
  });

  const markReportDeliveredInTxn = Effect.fnUntraced(function* (
    freshReport: TaskReportRecord,
    finishedAt: number,
  ) {
    const delivered = yield* markReportsDeliveredInTxn([freshReport], finishedAt);
    return delivered.length > 0;
  });

  const hasOriginBlockingRuntimeRequest = Effect.fnUntraced(function* (
    originThreadId: string,
    proactiveNavigator: ProactiveNavigatorService,
  ) {
    const snap = yield* loadSnapshot(originThreadId);
    if (snap.status === "error") {
      return { blocked: true, reason: "snapshot_read_failed" };
    }
    if (snap.status === "ok") {
      const hasPendingRequest = snap.snapshot.projection.runtimeRequests.some(
        (req) => req.status === "pending" && isBlockingRuntimeRequestKind(req.kind),
      );
      if (hasPendingRequest) {
        return { blocked: true, reason: "pending_runtime_request" };
      }
    }
    const todosRes = yield* proactiveNavigator
      .listPendingTodos({ sourceThreadId: originThreadId })
      .pipe(Effect.result);
    if (todosRes._tag === "Failure") {
      return { blocked: true, reason: "todo_read_failed" };
    }
    const hasInteractiveTodo = todosRes.success.some(
      (todo) =>
        todo.status === "pending" &&
        (todo.factKind === "approval" ||
          todo.factKind === "user_input" ||
          todo.factKind === "auth_refresh" ||
          todo.factKind === "dynamic_tool_call" ||
          todo.factKind === "unknown_blocker"),
    );
    if (hasInteractiveTodo) {
      return { blocked: true, reason: "pending_interactive_todo" };
    }
    return { blocked: false, reason: null };
  });

  const drainDueReports = Effect.fnUntraced(function* () {
    if (!deps.orchestrator) return 0;
    const orchestrator = deps.orchestrator;
    const outcome = yield* reportConsumerLock.withPermit(
      Effect.gen(function* () {
        const now = yield* nowMs();
        const dueRows = yield* sql<DueReportRow>`
          SELECT
            rowid,
            task_id AS "taskId",
            run_id AS "runId",
            report_kind AS "reportKind",
            payload_json AS "payloadJson",
            payload_version AS "payloadVersion",
            attempts,
            next_attempt_at AS "nextAttemptAt",
            created_at AS "createdAt",
            last_error AS "lastError",
            delivered_at AS "deliveredAt",
            superseded_at AS "supersededAt",
            causal_root_id AS "causalRootId",
            origin_generation AS "originGeneration",
            origin_stop_version AS "originStopVersion",
            policy_version AS "policyVersion",
            origin_thread_id AS "originThreadId",
            origin_leader_id AS "originLeaderId",
            origin_leader_status AS "originLeaderStatus"
          FROM (
            SELECT
              r.rowid AS rowid,
              r.task_id,
              r.run_id,
              r.report_kind,
              r.payload_json,
              r.payload_version,
              r.attempts,
              r.next_attempt_at,
              r.created_at,
              r.last_error,
              r.delivered_at,
              r.superseded_at,
              r.causal_root_id,
              r.origin_generation,
              r.origin_stop_version,
              r.policy_version,
              t.origin_thread_id,
              t.origin_leader_id,
              l.status AS origin_leader_status,
              CASE WHEN r.report_kind IN ('needs_user', 'failed') THEN 0 ELSE 1 END AS priority_rank,
              ROW_NUMBER() OVER (
                PARTITION BY COALESCE(t.origin_leader_id, r.task_id)
                ORDER BY
                  CASE WHEN r.report_kind IN ('needs_user', 'failed') THEN 0 ELSE 1 END ASC,
                  r.next_attempt_at ASC,
                  r.created_at ASC,
                  r.rowid ASC
              ) AS leader_rank
            FROM xtwork_leader_task_reports AS r
            INNER JOIN xtwork_leader_tasks AS t ON t.id = r.task_id
            LEFT JOIN xtwork_leaders AS l ON l.id = t.origin_leader_id
            WHERE r.delivered_at IS NULL
              AND r.superseded_at IS NULL
              AND r.next_attempt_at <= ${now}
              AND (l.status IS NULL OR l.status != 'paused')
          )
          ORDER BY priority_rank ASC, leader_rank ASC, next_attempt_at ASC, created_at ASC, rowid ASC
          LIMIT 50
        `.pipe(Effect.mapError(imError));

        if (dueRows.length === 0) {
          return { deliveredCount: 0, mutatedTaskIds: [] as string[], needsRedrain: false };
        }

        let deliveredCount = 0;
        let needsRedrain = false;
        const mutatedTaskIds = new Set<string>();

        if (deps.proactiveNavigator) {
          const proactiveNavigator = deps.proactiveNavigator;
          interface PreparedProactiveItem {
            readonly report: TaskReportRecord;
            readonly task: LeaderTaskRecord;
            readonly payload: TaskReportPayload;
            readonly originLeaderId: string;
            readonly originThreadId: string;
            readonly policyVersion: string;
            readonly causalRootId: string;
            readonly generation: number;
            readonly stopVersion: number;
            readonly bucketKey: string | null;
          }
          const groups = new Map<string, PreparedProactiveItem[]>();
          const groupOrder: string[] = [];

          for (const rawRow of dueRows) {
            const initialFresh = yield* reloadPendingReportRow(rawRow);
            if (!initialFresh) continue;
            const report = hydrateReportRow(initialFresh);
            const taskRes = yield* deps.taskQueue.getTask(report.taskId).pipe(Effect.result);
            if (taskRes._tag === "Failure") {
              const failAt = yield* nowMs();
              yield* scheduleReportTransientRetry(report, errorMessageText(taskRes.failure), failAt);
              mutatedTaskIds.add(report.taskId);
              continue;
            }
            const task = taskRes.success;
            if (!task || !task.originThreadId || !task.originLeaderId) {
              yield* markReportPermanentlyFailed(report, "任务缺少原始总主管来源信息。");
              mutatedTaskIds.add(report.taskId);
              continue;
            }

            const originLeaderRes = yield* deps.leaders
              .getLeader(task.originLeaderId)
              .pipe(Effect.result);
            if (originLeaderRes._tag === "Failure") {
              const failAt = yield* nowMs();
              yield* scheduleReportTransientRetry(
                report,
                errorMessageText(originLeaderRes.failure),
                failAt,
              );
              mutatedTaskIds.add(report.taskId);
              continue;
            }
            const originLeader = originLeaderRes.success;
            if (!originLeader || originLeader.status === "archived") {
              yield* markReportPermanentlyFailed(
                report,
                "原始总主管已归档或不存在，未改投其他领航员。",
              );
              mutatedTaskIds.add(report.taskId);
              continue;
            }
            if (originLeader.status === "paused" || originLeader.autonomyMode === "observe") {
              continue;
            }

            const chainRes = yield* proactiveNavigator
              .getCausalChain(task.originThreadId)
              .pipe(Effect.result);
            if (chainRes._tag === "Failure") {
              continue;
            }
            const chain = chainRes.success;
            const reportStopVersion = report.originStopVersion ?? 0;
            const reportGeneration = report.originGeneration ?? chain.currentGeneration;
            if (
              chain.stopVersion !== reportStopVersion ||
              chain.currentGeneration !== reportGeneration
            ) {
              continue;
            }
            if (
              chain.totalUsed + chain.totalReserved >= MAX_CAUSAL_ROOT_TOTAL_BUDGET ||
              chain.singleThreadUsed + chain.singleThreadReserved >= MAX_SINGLE_THREAD_BUDGET
            ) {
              continue;
            }

            const originThreadId = ThreadId.make(task.originThreadId);
            if (orchestrator.getThreadShell) {
              const shellRes = yield* orchestrator
                .getThreadShell(originThreadId)
                .pipe(Effect.result);
              if (shellRes._tag === "Failure") {
                if (isPermanentReportDispatchError(shellRes.failure)) {
                  yield* markReportPermanentlyFailed(
                    report,
                    "原始总主管对话已归档或删除，未改投其他领航员。",
                  );
                } else {
                  const failAt = yield* nowMs();
                  yield* scheduleReportTransientRetry(
                    report,
                    errorMessageText(shellRes.failure),
                    failAt,
                  );
                }
                mutatedTaskIds.add(report.taskId);
                continue;
              }
              const shell = shellRes.success;
              if (shell === null || shell.deletedAt !== null || shell.archivedAt !== null) {
                yield* markReportPermanentlyFailed(
                  report,
                  "原始总主管对话已归档或删除，未改投其他领航员。",
                );
                mutatedTaskIds.add(report.taskId);
                continue;
              }
            }

            const blockerCheck = yield* hasOriginBlockingRuntimeRequest(
              task.originThreadId,
              proactiveNavigator,
            );
            if (blockerCheck.blocked) {
              continue;
            }

            const preDispatchFresh = yield* reloadPendingReportRow(report);
            if (!preDispatchFresh) continue;
            const freshReport = hydrateReportRow(preDispatchFresh);
            const payload =
              freshReport.payload ??
              buildReportPayload({
                task,
                runId: freshReport.runId,
                reportKind: freshReport.reportKind,
                projectTitle: yield* resolveProjectTitle(task.projectId),
              });
            const policyVersion =
              freshReport.policyVersion ??
              `${task.originLeaderId}:${task.projectId ?? "scratch"}:${task.workspaceMode}`;
            const causalRootId = freshReport.causalRootId ?? chain.causalRootId;
            const isP1 = freshReport.reportKind === "completed";
            const bucketKey = isP1
              ? `p1:local:${task.originLeaderId}:${task.originThreadId}:desktop_owner:${policyVersion}:${causalRootId}:g${reportGeneration}:s${reportStopVersion}`
              : null;
            const groupKey =
              bucketKey ??
              `p0:${freshReport.taskId}:${freshReport.runId}:${freshReport.reportKind}:v${freshReport.payloadVersion}`;

            const existingGroup = groups.get(groupKey);
            const item: PreparedProactiveItem = {
              report: freshReport,
              task,
              payload,
              originLeaderId: task.originLeaderId,
              originThreadId: task.originThreadId,
              policyVersion,
              causalRootId,
              generation: reportGeneration,
              stopVersion: reportStopVersion,
              bucketKey,
            };
            if (existingGroup) {
              existingGroup.push(item);
            } else {
              groups.set(groupKey, [item]);
              groupOrder.push(groupKey);
            }
          }

          for (const groupKey of groupOrder) {
            const items = groups.get(groupKey);
            if (!items || items.length === 0) continue;
            const head = items[0]!;

            if (head.bucketKey !== null) {
              let bucketDueAt: number | null = null;
              let coalesceFailed = false;
              const sortedByCreated = [...items].sort(
                (a, b) => a.report.createdAt - b.report.createdAt,
              );
              for (const item of sortedByCreated) {
                const eventKey = `${item.report.taskId}:${item.report.runId}:${item.report.reportKind}:v${item.report.payloadVersion}`;
                const coalesceRes = yield* proactiveNavigator
                  .recordP1CoalesceEvent({
                    bucketKey: head.bucketKey,
                    eventKey,
                    eventAt: item.report.createdAt,
                  })
                  .pipe(Effect.result);
                if (coalesceRes._tag === "Failure") {
                  coalesceFailed = true;
                  break;
                }
                bucketDueAt = coalesceRes.success.window.dueAt;
              }
              if (coalesceFailed || bucketDueAt === null || now < bucketDueAt) {
                continue;
              }
            }

            const candidates: ProactiveDeliveryMember[] = items.map((item) => ({
              factId: `${item.report.taskId}:${item.report.runId}:${item.report.reportKind}`,
              factVersion: item.report.payloadVersion,
              reportKind: item.report.reportKind,
              taskId: item.report.taskId,
              runId: item.report.runId,
              payloadHash: hashArgs({ payloadJson: item.report.payloadJson }),
              text: formatProactiveSafeReportText([
                {
                  taskId: item.report.taskId,
                  runId: item.report.runId,
                  reportKind: item.report.reportKind,
                  payloadVersion: item.report.payloadVersion,
                  payload: item.payload,
                },
              ]),
            }));

            const singleCommandIdOverride =
              items.length === 1
                ? deriveReportDispatchIds(
                    head.report.taskId,
                    head.report.runId,
                    head.report.reportKind,
                    head.report.payloadVersion,
                  ).commandId
                : undefined;

            const claimRes = yield* proactiveNavigator
              .claimDeliveryBatch({
                targetLeaderId: head.originLeaderId,
                targetThreadId: head.originThreadId,
                audience: "desktop_owner",
                policyVersion: head.policyVersion,
                causalRootId: head.causalRootId,
                generation: head.generation,
                stopVersion: head.stopVersion,
                ...(singleCommandIdOverride !== undefined
                  ? { commandIdOverride: singleCommandIdOverride }
                  : {}),
                candidates,
              })
              .pipe(Effect.result);
            if (claimRes._tag === "Failure") {
              const claimErr = claimRes.failure;
              for (const item of items) {
                if (
                  claimErr.code === "DELIVERY_PAYLOAD_COLLISION" ||
                  claimErr.code === "COMMAND_PAYLOAD_COLLISION"
                ) {
                  yield* markReportPermanentlyFailed(item.report, errorMessageText(claimErr));
                } else {
                  const failAt = yield* nowMs();
                  yield* scheduleReportTransientRetry(item.report, errorMessageText(claimErr), failAt);
                }
                mutatedTaskIds.add(item.report.taskId);
              }
              continue;
            }

            if (claimRes.success.batch === null) {
              const existingBatches = yield* proactiveNavigator
                .listDeliveryBatches({ targetThreadId: head.originThreadId })
                .pipe(Effect.orElseSucceed(() => [] as const));
              const acceptedMemberKeys = new Set<string>();
              for (const batch of existingBatches) {
                if (
                  batch.deliveryState === "orchestrator_accepted" ||
                  batch.deliveryState === "provider_verified"
                ) {
                  for (const member of batch.members) {
                    acceptedMemberKeys.add(`${member.factId}@${member.factVersion}`);
                  }
                }
              }
              const toAck = items
                .filter((item) =>
                  acceptedMemberKeys.has(
                    `${item.report.taskId}:${item.report.runId}:${item.report.reportKind}@${item.report.payloadVersion}`,
                  ),
                )
                .map((item) => item.report);
              if (toAck.length > 0) {
                const syncFinishedAt = yield* nowMs();
                const ackedTaskIds = yield* markReportsDeliveredInTxn(toAck, syncFinishedAt).pipe(
                  Effect.orElseSucceed(() => [] as string[]),
                );
                deliveredCount += ackedTaskIds.length;
                for (const tid of ackedTaskIds) mutatedTaskIds.add(tid);
              }
              continue;
            }

            const claimedBatch = claimRes.success.batch;
            const claimedMemberSet = new Set(
              claimedBatch.members.map((m) => `${m.factId}@${m.factVersion}`),
            );
            const includedItems = items.filter((item) =>
              claimedMemberSet.has(
                `${item.report.taskId}:${item.report.runId}:${item.report.reportKind}@${item.report.payloadVersion}`,
              ),
            );
            if (includedItems.length === 0) {
              yield* proactiveNavigator
                .markBatchState({
                  batchId: claimedBatch.batchId,
                  expectedClaimGeneration: claimedBatch.claimGeneration,
                  expectedPolicyVersion: claimedBatch.policyVersion,
                  expectedGeneration: claimedBatch.generation,
                  nextState: "invalidated",
                })
                .pipe(Effect.ignore);
              continue;
            }

            const budgetRes = yield* proactiveNavigator
              .reserveCausalBudget({
                causalRootId: claimedBatch.causalRootId,
                generation: claimedBatch.generation,
                stopVersion: claimedBatch.stopVersion,
                kind: "multi_thread",
                units: 1,
                commandId: claimedBatch.commandId,
              })
              .pipe(Effect.result);
            if (
              budgetRes._tag === "Failure" ||
              !budgetRes.success.granted ||
              !budgetRes.success.reservationId
            ) {
              yield* proactiveNavigator
                .markBatchState({
                  batchId: claimedBatch.batchId,
                  expectedClaimGeneration: claimedBatch.claimGeneration,
                  expectedPolicyVersion: claimedBatch.policyVersion,
                  expectedGeneration: claimedBatch.generation,
                  nextState: "invalidated",
                })
                .pipe(Effect.ignore);
              continue;
            }
            const reservationId = budgetRes.success.reservationId;

            const abortBeforeDispatch = Effect.fnUntraced(function* (stopped: boolean) {
              yield* proactiveNavigator
                .settleCausalBudget({
                  reservationId,
                  expectedGeneration: claimedBatch.generation,
                  outcome: stopped ? "invalidated" : "released_unsent",
                })
                .pipe(Effect.ignore);
              yield* proactiveNavigator
                .markBatchState({
                  batchId: claimedBatch.batchId,
                  expectedClaimGeneration: claimedBatch.claimGeneration,
                  expectedPolicyVersion: claimedBatch.policyVersion,
                  expectedGeneration: claimedBatch.generation,
                  nextState: "invalidated",
                })
                .pipe(Effect.ignore);
            });

            const recheckLeader = yield* deps.leaders
              .getLeader(head.originLeaderId)
              .pipe(Effect.result);
            if (
              recheckLeader._tag === "Failure" ||
              !recheckLeader.success ||
              recheckLeader.success.status !== "active" ||
              recheckLeader.success.autonomyMode === "observe"
            ) {
              yield* abortBeforeDispatch(false);
              continue;
            }

            const recheckChain = yield* proactiveNavigator
              .getCausalChain(head.originThreadId)
              .pipe(Effect.result);
            if (
              recheckChain._tag === "Failure" ||
              recheckChain.success.stopVersion !== claimedBatch.stopVersion ||
              recheckChain.success.currentGeneration !== claimedBatch.generation
            ) {
              yield* abortBeforeDispatch(true);
              continue;
            }

            const recheckBatch = yield* proactiveNavigator
              .getDeliveryBatch(claimedBatch.batchId)
              .pipe(Effect.result);
            if (
              recheckBatch._tag === "Failure" ||
              !recheckBatch.success ||
              recheckBatch.success.deliveryState !== "claimed" ||
              recheckBatch.success.claimGeneration !== claimedBatch.claimGeneration
            ) {
              yield* abortBeforeDispatch(true);
              continue;
            }

            const recheckBlocker = yield* hasOriginBlockingRuntimeRequest(
              head.originThreadId,
              proactiveNavigator,
            );
            if (recheckBlocker.blocked) {
              yield* abortBeforeDispatch(false);
              continue;
            }

            const safeText = formatProactiveSafeReportText(
              includedItems.map((item) => ({
                taskId: item.report.taskId,
                runId: item.report.runId,
                reportKind: item.report.reportKind,
                payloadVersion: item.report.payloadVersion,
                payload: item.payload,
              })),
            );
            const summaryLine =
              includedItems.length === 1
                ? formatNotificationSummary(includedItems[0]!.payload, includedItems[0]!.report.reportKind)
                : `已完成 ${includedItems.length} 项工作线程汇报`;
            const notification: OrchestrationV2Notification = {
              source: { kind: "system" },
              outcome: mapReportKindToNotificationOutcome(includedItems[0]!.report.reportKind),
              summary: summaryLine,
              detail: safeText,
            };

            const dispatched = yield* orchestrator
              .dispatch({
                type: "message.dispatch",
                commandId: CommandId.make(claimedBatch.commandId),
                threadId: ThreadId.make(head.originThreadId),
                messageId: MessageId.make(claimedBatch.messageId),
                text: safeText,
                attachments: [],
                createdBy: "agent",
                creationSource: "server",
                dispatchMode: { type: "queue_after_active" },
                notification,
              })
              .pipe(Effect.result);

            const finishedAt = yield* nowMs();
            if (dispatched._tag === "Success") {
              const ackRes = yield* markReportsDeliveredInTxn(
                includedItems.map((item) => item.report),
                finishedAt,
              ).pipe(Effect.result);
              if (ackRes._tag === "Failure") {
                yield* proactiveNavigator
                  .markBatchState({
                    batchId: claimedBatch.batchId,
                    expectedClaimGeneration: claimedBatch.claimGeneration,
                    expectedPolicyVersion: claimedBatch.policyVersion,
                    expectedGeneration: claimedBatch.generation,
                    nextState: "outcome_unknown",
                  })
                  .pipe(Effect.ignore);
                yield* proactiveNavigator
                  .settleCausalBudget({
                    reservationId,
                    expectedGeneration: claimedBatch.generation,
                    outcome: "outcome_unknown",
                  })
                  .pipe(Effect.ignore);
                return yield* ackRes.failure;
              }
              yield* proactiveNavigator
                .markBatchState({
                  batchId: claimedBatch.batchId,
                  expectedClaimGeneration: claimedBatch.claimGeneration,
                  expectedPolicyVersion: claimedBatch.policyVersion,
                  expectedGeneration: claimedBatch.generation,
                  nextState: "orchestrator_accepted",
                })
                .pipe(Effect.ignore);
              yield* proactiveNavigator
                .settleCausalBudget({
                  reservationId,
                  expectedGeneration: claimedBatch.generation,
                  outcome: "settled_used",
                })
                .pipe(Effect.ignore);
              if (head.bucketKey !== null) {
                if (claimRes.success.overflowMembers.length === 0) {
                  yield* proactiveNavigator
                    .clearCoalesceWindow(head.bucketKey)
                    .pipe(Effect.ignore);
                } else {
                  needsRedrain = true;
                }
              }
              deliveredCount += ackRes.success.length;
              for (const tid of ackRes.success) {
                mutatedTaskIds.add(tid);
              }
              if (ackRes.success.length < includedItems.length) {
                needsRedrain = true;
              }
              continue;
            }

            const errMsg = errorMessageText(dispatched.failure);
            if (isPermanentReportDispatchError(dispatched.failure)) {
              yield* proactiveNavigator
                .markBatchState({
                  batchId: claimedBatch.batchId,
                  expectedClaimGeneration: claimedBatch.claimGeneration,
                  expectedPolicyVersion: claimedBatch.policyVersion,
                  expectedGeneration: claimedBatch.generation,
                  nextState: "invalidated",
                })
                .pipe(Effect.ignore);
              yield* proactiveNavigator
                .settleCausalBudget({
                  reservationId,
                  expectedGeneration: claimedBatch.generation,
                  outcome: "released_unsent",
                })
                .pipe(Effect.ignore);
              for (const item of includedItems) {
                yield* markReportPermanentlyFailed(item.report, errMsg);
                mutatedTaskIds.add(item.report.taskId);
              }
            } else {
              yield* proactiveNavigator
                .markBatchState({
                  batchId: claimedBatch.batchId,
                  expectedClaimGeneration: claimedBatch.claimGeneration,
                  expectedPolicyVersion: claimedBatch.policyVersion,
                  expectedGeneration: claimedBatch.generation,
                  nextState: "outcome_unknown",
                })
                .pipe(Effect.ignore);
              yield* proactiveNavigator
                .settleCausalBudget({
                  reservationId,
                  expectedGeneration: claimedBatch.generation,
                  outcome: "outcome_unknown",
                })
                .pipe(Effect.ignore);
              for (const item of includedItems) {
                yield* scheduleReportTransientRetry(item.report, errMsg, finishedAt);
                mutatedTaskIds.add(item.report.taskId);
              }
            }
          }

          return { deliveredCount, mutatedTaskIds: [...mutatedTaskIds], needsRedrain };
        }

        for (const rawRow of dueRows) {
          const initialFresh = yield* reloadPendingReportRow(rawRow);
          if (!initialFresh) {
            continue;
          }
          const report = hydrateReportRow(initialFresh);
          const taskRes = yield* deps.taskQueue.getTask(report.taskId).pipe(Effect.result);
          if (taskRes._tag === "Failure") {
            const failAt = yield* nowMs();
            yield* scheduleReportTransientRetry(report, errorMessageText(taskRes.failure), failAt);
            mutatedTaskIds.add(report.taskId);
            continue;
          }
          const task = taskRes.success;
          if (!task || !task.originThreadId || !task.originLeaderId) {
            yield* markReportPermanentlyFailed(report, "任务缺少原始总主管来源信息。");
            mutatedTaskIds.add(report.taskId);
            continue;
          }

          const originLeaderRes = yield* deps.leaders
            .getLeader(task.originLeaderId)
            .pipe(Effect.result);
          if (originLeaderRes._tag === "Failure") {
            const failAt = yield* nowMs();
            yield* scheduleReportTransientRetry(
              report,
              errorMessageText(originLeaderRes.failure),
              failAt,
            );
            mutatedTaskIds.add(report.taskId);
            continue;
          }
          const originLeader = originLeaderRes.success;
          if (!originLeader || originLeader.status === "archived") {
            yield* markReportPermanentlyFailed(
              report,
              "原始总主管已归档或不存在，未改投其他领航员。",
            );
            mutatedTaskIds.add(report.taskId);
            continue;
          }
          if (originLeader.status === "paused" || originLeader.autonomyMode === "observe") {
            continue;
          }

          const originThreadId = ThreadId.make(task.originThreadId);
          if (orchestrator.getThreadShell) {
            const shellRes = yield* orchestrator
              .getThreadShell(originThreadId)
              .pipe(Effect.result);
            if (shellRes._tag === "Failure") {
              if (isPermanentReportDispatchError(shellRes.failure)) {
                yield* markReportPermanentlyFailed(
                  report,
                  "原始总主管对话已归档或删除，未改投其他领航员。",
                );
              } else {
                const failAt = yield* nowMs();
                yield* scheduleReportTransientRetry(
                  report,
                  errorMessageText(shellRes.failure),
                  failAt,
                );
              }
              mutatedTaskIds.add(report.taskId);
              continue;
            }
            const shell = shellRes.success;
            if (shell === null || shell.deletedAt !== null || shell.archivedAt !== null) {
              yield* markReportPermanentlyFailed(
                report,
                "原始总主管对话已归档或删除，未改投其他领航员。",
              );
              mutatedTaskIds.add(report.taskId);
              continue;
            }
          }

          const preDispatchFresh = yield* reloadPendingReportRow(report);
          if (!preDispatchFresh) {
            continue;
          }
          const freshReport = hydrateReportRow(preDispatchFresh);
          const payload =
            freshReport.payload ??
            buildReportPayload({
              task,
              runId: freshReport.runId,
              reportKind: freshReport.reportKind,
              projectTitle: yield* resolveProjectTitle(task.projectId),
            });
          const { commandId, messageId } = deriveReportDispatchIds(
            freshReport.taskId,
            freshReport.runId,
            freshReport.reportKind,
            freshReport.payloadVersion,
          );
          const text = formatWorkThreadReportText(payload, freshReport.reportKind);
          const notification: OrchestrationV2Notification = {
            source: { kind: "system" },
            outcome: mapReportKindToNotificationOutcome(freshReport.reportKind),
            summary: formatNotificationSummary(payload, freshReport.reportKind),
            detail: text,
          };

          const dispatched = yield* orchestrator
            .dispatch({
              type: "message.dispatch",
              commandId,
              threadId: originThreadId,
              messageId,
              text,
              attachments: [],
              createdBy: "agent",
              creationSource: "server",
              dispatchMode: { type: "queue_after_active" },
              notification,
            })
            .pipe(Effect.result);

          const finishedAt = yield* nowMs();
          if (dispatched._tag === "Success") {
            const acked = yield* markReportDeliveredInTxn(freshReport, finishedAt);
            if (acked) {
              deliveredCount += 1;
              mutatedTaskIds.add(freshReport.taskId);
            } else {
              const replacement = yield* reloadPendingReportRow(freshReport);
              if (replacement) {
                needsRedrain = true;
              }
            }
            continue;
          }

          const errMsg = errorMessageText(dispatched.failure);
          if (isPermanentReportDispatchError(dispatched.failure)) {
            yield* markReportPermanentlyFailed(freshReport, errMsg);
            mutatedTaskIds.add(freshReport.taskId);
          } else {
            yield* scheduleReportTransientRetry(freshReport, errMsg, finishedAt);
            mutatedTaskIds.add(freshReport.taskId);
          }
        }

        return { deliveredCount, mutatedTaskIds: [...mutatedTaskIds], needsRedrain };
      }),
    );

    if (outcome.mutatedTaskIds.length > 0) {
      yield* notifyTasksChanged(outcome.mutatedTaskIds, { wakeReports: false });
    }
    if (outcome.needsRedrain) {
      yield* wakeReportConsumer();
    }
    return outcome.deliveredCount;
  });

  const isRelevantThread = Effect.fnUntraced(function* (threadId: string) {
    const bound = deps.taskQueue.getTaskBindingByThreadSync(threadId);
    if (bound?.isWorkThread === true) return true;
    if (deps.leaders.getLeaderByPinnedThreadSync(threadId) !== undefined) return true;
    const [hit] = yield* sql<{ readonly matched: number }>`
      SELECT 1 AS matched
      FROM xtwork_leader_tasks
      WHERE (thread_id = ${threadId} AND origin_thread_id IS NOT NULL)
         OR (
           origin_thread_id = ${threadId}
           AND (origin_message_id IS NULL OR origin_message_id = origin_request_message_id)
         )
      LIMIT 1
    `.pipe(Effect.orElseSucceed(() => [] as const));
    return hit !== undefined;
  });

  const readOrchestrationEventSequenceBounds = Effect.fnUntraced(function* () {
    const existsRes = yield* sql<{ readonly name: string }>`
      SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'orchestration_events' LIMIT 1
    `.pipe(Effect.result);
    if (existsRes._tag === "Failure") {
      return { latestSeq: 0, earliestAvailableSeq: 0, readFailed: true };
    }
    if (existsRes.success.length === 0) {
      return { latestSeq: 0, earliestAvailableSeq: 0, readFailed: false };
    }
    const rowsRes = yield* sql<{
      readonly maxSeq: number | null;
      readonly minSeq: number | null;
    }>`
      SELECT COALESCE(MAX(sequence), 0) AS "maxSeq",
             COALESCE(MIN(sequence), 0) AS "minSeq"
      FROM orchestration_events
    `.pipe(Effect.result);
    if (rowsRes._tag === "Failure") {
      return { latestSeq: 0, earliestAvailableSeq: 0, readFailed: true };
    }
    return {
      latestSeq: Number(rowsRes.success[0]?.maxSeq ?? 0),
      earliestAvailableSeq: Number(rowsRes.success[0]?.minSeq ?? 0),
      readFailed: false,
    };
  });

  const spawnCatchUpReconcile = Effect.fnUntraced(function* () {
    const delays = [50, 150, 400];
    const fiber = yield* Effect.forkDetach(
      Effect.gen(function* () {
        for (const ms of delays) {
          yield* Effect.sleep(Duration.millis(ms));
          if (!subscriptionStarted) return;
          if (drainHoldCount === 0) {
            yield* reconcileAllBoundThreads().pipe(Effect.ignore);
          }
        }
      }),
    );
    activeSyncFibers.add(fiber);
    yield* Effect.forkDetach(
      Fiber.await(fiber).pipe(
        Effect.andThen(
          Effect.sync(() => {
            activeSyncFibers.delete(fiber);
          }),
        ),
        Effect.ignore,
      ),
    );
    return fiber;
  });

  const enableEventDrain = Effect.fnUntraced(function* () {
    if (!startupDrainHeld) return;
    startupDrainHeld = false;
    drainHoldCount = Math.max(0, drainHoldCount - 1);
    yield* flushHeldEvents();
    if (subscriptionStarted) {
      yield* spawnCatchUpReconcile();
    }
  });

  const startEventSubscription = Effect.fnUntraced(function* (options?: {
    readonly deferDrain?: boolean;
  }) {
    if (subscriptionStarted || !deps.orchestrator) return;
    subscriptionStarted = true;
    if (options?.deferDrain === true && !startupDrainHeld) {
      startupDrainHeld = true;
      drainHoldCount += 1;
    }
    const orchestrator = deps.orchestrator;
    const initialBounds = yield* readOrchestrationEventSequenceBounds();
    let lastObservedGlobalSeq = initialBounds.latestSeq;
    if (deps.proactiveNavigator) {
      const cursorState = yield* deps.proactiveNavigator
        .initializeConsumerCursor({
          consumerId: LEADER_TASK_PROJECTION_CONSUMER_ID,
          latestSeq: initialBounds.latestSeq,
          earliestAvailableSeq: initialBounds.earliestAvailableSeq,
          readFailed: initialBounds.readFailed,
        })
        .pipe(Effect.orElseSucceed(() => null));
      if (cursorState) {
        cursorWindow.reset(cursorState.committedSeq);
        lastObservedGlobalSeq = cursorState.committedSeq;
      } else {
        cursorWindow.reset(initialBounds.latestSeq);
      }
    } else {
      cursorWindow.reset(initialBounds.latestSeq);
    }
    let connectCount = 0;
    const streamFiber = yield* Effect.forkDetach(
      Effect.gen(function* () {
        connectCount += 1;
        const isReconnect = connectCount > 1;
        let heldForReconnect = false;
        if (isReconnect) {
          drainHoldCount += 1;
          heldForReconnect = true;
        }
        const handleStreamEvent = Effect.fnUntraced(function* (
          event: {
            readonly type: string;
            readonly threadId: string;
          },
          storedSequence?: number,
        ) {
          if (storedSequence !== undefined) {
            cursorWindow.register(storedSequence);
          }
          if (!PROJECTED_EVENT_TYPES.has(event.type)) {
            if (storedSequence !== undefined) {
              cursorWindow.markCommitted(storedSequence);
            }
            return;
          }
          const relevant = yield* isRelevantThread(event.threadId);
          if (!relevant) {
            if (storedSequence !== undefined) {
              cursorWindow.markCommitted(storedSequence);
            }
            return;
          }
          yield* scheduleCoalescedSync(event.threadId, {
            deletedHint: event.type === "thread.deleted",
            ...(storedSequence !== undefined
              ? {
                  pendingFact: {
                    seq: storedSequence,
                    sourceKey: `seq:${storedSequence}:${event.type}:${event.threadId}`,
                    entityType: "thread",
                    entityId: event.threadId,
                    fact: {
                      type: event.type,
                      threadId: event.threadId,
                      sequence: storedSequence,
                    },
                  },
                }
              : {}),
          });
        });
        let consumerFiber: Fiber.Fiber<unknown, unknown>;
        if (orchestrator.streamStoredEventsFrom) {
          const startAfterSeq = deps.proactiveNavigator
            ? cursorWindow.getCommittedSeq()
            : lastObservedGlobalSeq;
          consumerFiber = yield* Effect.forkDetach(
            orchestrator.streamStoredEventsFrom({ afterSequence: startAfterSeq }).pipe(
              Stream.runForEach((stored) =>
                Effect.gen(function* () {
                  if (stored.sequence > lastObservedGlobalSeq) {
                    lastObservedGlobalSeq = stored.sequence;
                  }
                  yield* handleStreamEvent(stored.event, stored.sequence);
                }),
              ),
              Effect.tapError((err) =>
                deps.proactiveNavigator
                  ? deps.proactiveNavigator
                      .markConsumerDegraded({
                        consumerId: LEADER_TASK_PROJECTION_CONSUMER_ID,
                        reason: `event_stream_error:${errorMessageText(err)}`,
                        gapFromSeq: cursorWindow.getCommittedSeq() + 1,
                      })
                      .pipe(Effect.ignore)
                  : Effect.void,
              ),
              Effect.ignore,
            ),
            { startImmediately: true },
          );
        } else {
          consumerFiber = yield* Effect.forkDetach(
            orchestrator.streamDomainEvents.pipe(
              Stream.runForEach((event) => handleStreamEvent(event)),
              Effect.tapError((err) =>
                deps.proactiveNavigator
                  ? deps.proactiveNavigator
                      .markConsumerDegraded({
                        consumerId: LEADER_TASK_PROJECTION_CONSUMER_ID,
                        reason: `event_stream_error:${errorMessageText(err)}`,
                        gapFromSeq: cursorWindow.getCommittedSeq() + 1,
                      })
                      .pipe(Effect.ignore)
                  : Effect.void,
              ),
              Effect.ignore,
            ),
            { startImmediately: true },
          );
        }
        activeSyncFibers.add(consumerFiber);
        let catchUpFiber: Fiber.Fiber<unknown, unknown> | undefined;
        yield* Effect.gen(function* () {
          yield* Effect.yieldNow;
          if (isReconnect) {
            yield* reconcileAllBoundThreads().pipe(Effect.ignore);
            drainHoldCount = Math.max(0, drainHoldCount - 1);
            heldForReconnect = false;
            yield* flushHeldEvents();
            catchUpFiber = yield* spawnCatchUpReconcile();
          } else if (!startupDrainHeld) {
            catchUpFiber = yield* spawnCatchUpReconcile();
          }
          yield* Fiber.await(consumerFiber).pipe(Effect.ignore);
        }).pipe(
          Effect.ensuring(
            Effect.gen(function* () {
              if (heldForReconnect) {
                drainHoldCount = Math.max(0, drainHoldCount - 1);
                heldForReconnect = false;
                yield* flushHeldEvents();
              }
              if (catchUpFiber !== undefined) {
                activeSyncFibers.delete(catchUpFiber);
                yield* Fiber.interrupt(catchUpFiber).pipe(Effect.ignore);
              }
              activeSyncFibers.delete(consumerFiber);
              yield* Fiber.interrupt(consumerFiber).pipe(Effect.ignore);
            }),
          ),
        );
      }).pipe(
        Effect.repeat(Schedule.spaced(Duration.millis(streamReconnectDelayMs))),
      ),
      { startImmediately: true },
    );
    const periodicReconcileFiber = yield* Effect.forkDetach(
      Effect.sleep(Duration.millis(reconcilePollIntervalMs)).pipe(
        Effect.andThen(
          Effect.gen(function* () {
            if (!subscriptionStarted || drainHoldCount > 0) return;
            yield* reconcileAllBoundThreads().pipe(Effect.ignore);
          }),
        ),
        Effect.forever,
      ),
    );
    backgroundFibers.push(streamFiber, periodicReconcileFiber);
    yield* Effect.yieldNow;
  });

  const startReportConsumer = Effect.fnUntraced(function* (options?: {
    readonly strict?: boolean;
    readonly deferInitialDrain?: boolean;
  }) {
    if (consumerStarted) return;
    if (options?.deferInitialDrain !== true) {
      if (options?.strict === true) {
        yield* drainDueReports();
      } else {
        yield* drainDueReports().pipe(Effect.ignore);
      }
    }
    consumerStarted = true;
    const wakeFiber = yield* Effect.forkDetach(
      Queue.take(reportWakeQueue).pipe(
        Effect.flatMap(() => drainDueReports().pipe(Effect.ignore)),
        Effect.forever,
      ),
    );
    const pollFiber = yield* Effect.forkDetach(
      drainDueReports().pipe(
        Effect.ignore,
        Effect.repeat(Schedule.spaced(Duration.millis(reportPollIntervalMs))),
      ),
    );
    backgroundFibers.push(wakeFiber, pollFiber);
    if (options?.deferInitialDrain === true) {
      yield* wakeReportConsumer();
    }
  });

  const invokeShutdownCallbacks = (callbacks: readonly (() => void)[]): void => {
    for (const cb of callbacks) {
      try {
        cb();
      } catch {
        continue;
      }
    }
  };

  const shutdown = Effect.fnUntraced(function* () {
    subscriptionStarted = false;
    consumerStarted = false;
    drainHoldCount = 0;
    startupDrainHeld = false;
    const fibers = [
      ...backgroundFibers.splice(0, backgroundFibers.length),
      ...activeSyncFibers,
    ];
    activeSyncFibers.clear();
    pendingCoalesced.clear();
    bufferedDuringHold.clear();
    const shutdownCallbacks: Array<() => void> = [];
    for (const entries of sseSubscribers.values()) {
      for (const entry of entries) {
        if (entry.onShutdown) {
          shutdownCallbacks.push(entry.onShutdown);
        }
      }
    }
    sseSubscribers.clear();
    invokeShutdownCallbacks(shutdownCallbacks);
    yield* Effect.forEach(fibers, (fiber) => Fiber.interrupt(fiber).pipe(Effect.ignore), {
      discard: true,
    });
  });

  const service: LeaderTaskProjection = {
    resolveProjectTitle,
    insertReportInTxn,
    listReportsForTask,
    buildWorkCard,
    listWorkCardsForOriginThread,
    subscribeWorkCards,
    notifyTaskChanged,
    notifyTasksChanged,
    notifyTaskRemoved,
    syncOriginThread,
    syncWorkThread,
    syncThread,
    reconcileAllBoundThreads,
    drainDueReports,
    wakeReportConsumer,
    startEventSubscription,
    enableEventDrain,
    startReportConsumer,
    shutdown,
  };
  return service;
});
