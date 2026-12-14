import {
  CommandId,
  MessageId,
  ProjectId,
  ThreadId,
  type OrchestrationV2Notification,
  type OrchestrationV2Run,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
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
import { ImError, hashArgs, imError } from "./XtworkImSecurity.ts";
import type { LeaderStore } from "./XtworkLeaderStore.ts";
import {
  TASK_ROW_COLUMNS_SQL,
  normalizeOutcomeKind,
  type Deliverable,
  type LeaderTaskQueue,
  type LeaderTaskRecord,
  type LeaderTaskStatus,
  type OutcomeKind,
  type TaskRow,
  type TaskWaitingReason,
  type WorkspaceMode,
} from "./XtworkLeaderTaskQueue.ts";

export const PERMANENT_REPORT_FAILURE_AT = 8_640_000_000_000_000;
export const DEFAULT_REPORT_BACKOFF_MS = 1_000;
export const MAX_REPORT_BACKOFF_MS = 60_000;
export const DEFAULT_REPORT_POLL_INTERVAL_MS = 1_000;
export const DEFAULT_STREAM_RECONNECT_DELAY_MS = 1_000;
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
  readonly taskId: string;
  readonly runId: string;
  readonly reportKind: ReportKind;
  readonly payloadJson: string;
  readonly payload: TaskReportPayload | null;
  readonly attempts: number;
  readonly nextAttemptAt: number;
  readonly createdAt: number;
  readonly lastError: string | null;
  readonly deliveredAt: number | null;
  readonly supersededAt: number | null;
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
  readonly taskId: string;
  readonly runId: string;
  readonly reportKind: string;
  readonly payloadJson: string;
  readonly attempts: number;
  readonly nextAttemptAt: number;
  readonly createdAt: number;
  readonly lastError: string | null;
  readonly deliveredAt: number | null;
  readonly supersededAt: number | null;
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

export function deriveReportDispatchIds(
  taskId: string,
  runId: string,
  reportKind: ReportKind,
): { readonly commandId: CommandId; readonly messageId: MessageId } {
  const digest = hashArgs([taskId, runId, reportKind]).slice(0, 24);
  return {
    commandId: CommandId.make(`xtwork-report-cmd:${digest}`),
    messageId: MessageId.make(`xtwork-report-msg:${digest}`),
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
          deliverables.push({
            path: (item as { path: string }).path,
            title: (item as { title: string }).title,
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
    taskId: row.taskId,
    runId: row.runId,
    reportKind: normalizeOutcomeKind(row.reportKind) ?? "failed",
    payloadJson: row.payloadJson,
    payload: parseReportPayload(row.payloadJson),
    attempts: Number(row.attempts ?? 0),
    nextAttemptAt: Number(row.nextAttemptAt),
    createdAt: Number(row.createdAt),
    lastError: row.lastError ?? null,
    deliveredAt: row.deliveredAt === null || row.deliveredAt === undefined ? null : Number(row.deliveredAt),
    supersededAt: row.supersededAt === null || row.supersededAt === undefined ? null : Number(row.supersededAt),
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
      `交付物：${payload.deliverables.map((d) => `${d.title} (${d.path})`).join("、")}`,
    );
  }
  return lines.join("\n");
}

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

export function classifyOpenRuntimeRequestsForRun(
  projection: OrchestrationV2ThreadProjection,
  run: OrchestrationV2Run,
): "approval" | "user_input" | null {
  let hasUserInput = false;
  for (const request of projection.runtimeRequests) {
    if (request.status !== "pending") continue;
    if (!runtimeRequestBelongsToRun(projection, request, run)) continue;
    if (isApprovalRuntimeRequestKind(request.kind)) {
      return "approval";
    }
    if (isUserInputRuntimeRequestKind(request.kind)) {
      hasUserInput = true;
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
  isRunTerminal: boolean,
): string | null {
  const candidates = projection.turnItems
    .filter(
      (item): item is Extract<(typeof projection.turnItems)[number], { readonly type: "assistant_message" }> =>
        item.type === "assistant_message" &&
        item.runId === originRunId &&
        item.status !== "cancelled" &&
        item.status !== "failed" &&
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
  const nonCommentary = candidates.filter((item) => item.phase !== "commentary");
  if (nonCommentary.length > 0) {
    return nonCommentary.at(-1)!.messageId;
  }
  if (isRunTerminal) {
    return candidates.at(-1)!.messageId;
  }
  return null;
}

export function computeReportState(
  task: Pick<LeaderTaskRecord, "status" | "outcomeKind" | "runId" | "lastSyncedRunId">,
  reports: readonly TaskReportRecord[],
): WorkCardReportState {
  const active = reports
    .filter((report) => report.supersededAt === null)
    .toSorted((a, b) => b.createdAt - a.createdAt);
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
    Partial<Pick<OrchestratorV2["Service"], "getThreadShell" | "getThreadRecords">>;
  readonly projection?: Pick<ProjectionStoreV2["Service"], "getThreadSnapshot">;
  readonly managedProjects?: Pick<ManagedProjectFolders["Service"], "isScratchProject">;
  readonly projectService?: Pick<ProjectService["Service"], "getById">;
  readonly onTodoSync?: (input: {
    readonly todoItemId: string;
    readonly status: LeaderTaskStatus;
    readonly summary?: string | null;
  }) => Effect.Effect<void>;
  readonly onRunTerminalObserved?: (input: {
    readonly threadId: string;
    readonly runId: string;
  }) => Effect.Effect<void>;
  readonly now?: () => number;
  readonly reportBackoffBaseMs?: number;
  readonly reportBackoffMaxMs?: number;
  readonly reportPollIntervalMs?: number;
  readonly streamReconnectDelayMs?: number;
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
  readonly syncOriginThread: (originThreadId: string) => Effect.Effect<number, ImError>;
  readonly syncWorkThread: (
    threadId: string,
    options?: { readonly deletedHint?: boolean },
  ) => Effect.Effect<boolean, ImError>;
  readonly syncThread: (
    threadId: string,
    options?: { readonly deletedHint?: boolean },
  ) => Effect.Effect<void, ImError>;
  readonly reconcileAllBoundThreads: () => Effect.Effect<void, ImError>;
  readonly drainDueReports: () => Effect.Effect<number, ImError>;
  readonly wakeReportConsumer: () => Effect.Effect<void>;
  readonly startEventSubscription: () => Effect.Effect<void>;
  readonly startReportConsumer: () => Effect.Effect<void>;
  readonly shutdown: () => Effect.Effect<void>;
}

export const makeLeaderTaskProjection = Effect.fnUntraced(function* (
  deps: TaskProjectionDeps,
) {
  const sql = yield* SqlClient.SqlClient;
  const selectCols = sql.unsafe(TASK_ROW_COLUMNS_SQL);
  const selectReportCols = sql.unsafe(
    'task_id AS "taskId", run_id AS "runId", report_kind AS "reportKind", payload_json AS "payloadJson", attempts, next_attempt_at AS "nextAttemptAt", created_at AS "createdAt", last_error AS "lastError", delivered_at AS "deliveredAt", superseded_at AS "supersededAt"',
  );

  const reportBackoffBaseMs = deps.reportBackoffBaseMs ?? DEFAULT_REPORT_BACKOFF_MS;
  const reportBackoffMaxMs = deps.reportBackoffMaxMs ?? MAX_REPORT_BACKOFF_MS;
  const reportPollIntervalMs = deps.reportPollIntervalMs ?? DEFAULT_REPORT_POLL_INTERVAL_MS;
  const streamReconnectDelayMs = deps.streamReconnectDelayMs ?? DEFAULT_STREAM_RECONNECT_DELAY_MS;

  const threadLocks = new Map<string, Semaphore.Semaphore>();
  const projectTitleCache = new Map<string, string>();
  const reportConsumerLock = Semaphore.makeUnsafe(1);
  const sseSubscribers = new Map<string, Set<(event: WorkCardSseEvent) => void>>();
  const pendingCoalesced = new Map<
    string,
    { running: boolean; dirty: boolean; deletedHint: boolean }
  >();
  const activeSyncFibers = new Set<Fiber.Fiber<unknown, unknown>>();
  const backgroundFibers: Array<Fiber.Fiber<unknown, unknown>> = [];
  const reportWakeQueue = yield* Queue.sliding<void>(1);
  let subscriptionStarted = false;
  let consumerStarted = false;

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
            attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts >= 0),
            next_attempt_at INTEGER NOT NULL,
            created_at INTEGER NOT NULL,
            last_error TEXT,
            delivered_at INTEGER,
            superseded_at INTEGER,
            PRIMARY KEY(task_id, run_id, report_kind)
          )
        `;
        yield* sql`
          CREATE INDEX IF NOT EXISTS ix_leader_report_due
            ON xtwork_leader_task_reports(next_attempt_at, created_at)
            WHERE delivered_at IS NULL AND superseded_at IS NULL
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
    for (const listener of [...listeners]) {
      try {
        listener(event);
      } catch {
        continue;
      }
    }
  };

  const subscribeWorkCards = (
    originThreadId: string,
    listener: (event: WorkCardSseEvent) => void,
  ): (() => void) => {
    let listeners = sseSubscribers.get(originThreadId);
    if (!listeners) {
      listeners = new Set();
      sseSubscribers.set(originThreadId, listeners);
    }
    listeners.add(listener);
    return () => {
      const current = sseSubscribers.get(originThreadId);
      if (!current) return;
      current.delete(listener);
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
      ORDER BY created_at ASC, run_id ASC, report_kind ASC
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
      SELECT r.task_id AS "taskId", r.run_id AS "runId", r.report_kind AS "reportKind",
        r.payload_json AS "payloadJson", r.attempts, r.next_attempt_at AS "nextAttemptAt",
        r.created_at AS "createdAt", r.last_error AS "lastError",
        r.delivered_at AS "deliveredAt", r.superseded_at AS "supersededAt"
      FROM xtwork_leader_task_reports AS r
      INNER JOIN xtwork_leader_tasks AS t ON t.id = r.task_id
      WHERE t.origin_thread_id = ${originThreadId}
      ORDER BY r.created_at ASC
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
    const inserted = yield* sql<{ readonly taskId: string }>`
      INSERT INTO xtwork_leader_task_reports (
        task_id, run_id, report_kind, payload_json, next_attempt_at, created_at
      )
      VALUES (
        ${input.task.id}, ${input.runId}, ${input.reportKind}, ${payloadJson}, ${now}, ${now}
      )
      ON CONFLICT(task_id, run_id, report_kind) DO UPDATE SET
        payload_json = excluded.payload_json,
        attempts = 0,
        next_attempt_at = excluded.next_attempt_at,
        last_error = NULL,
        superseded_at = NULL
      WHERE xtwork_leader_task_reports.delivered_at IS NULL
        AND xtwork_leader_task_reports.superseded_at IS NOT NULL
      RETURNING task_id AS "taskId"
    `.pipe(Effect.mapError(imError));
    return inserted.length > 0;
  });

  const loadSnapshot = (
    threadId: string,
  ): Effect.Effect<
    | { readonly status: "ok"; readonly snapshot: ThreadSnapshotResult }
    | { readonly status: "not_found" }
    | { readonly status: "unavailable" }
  > => {
    if (!deps.projection) {
      return Effect.succeed({ status: "unavailable" as const });
    }
    return deps.projection.getThreadSnapshot(ThreadId.make(threadId)).pipe(
      Effect.match({
        onSuccess: (snapshot) =>
          ({ status: "ok", snapshot }) as
            | { readonly status: "ok"; readonly snapshot: ThreadSnapshotResult }
            | { readonly status: "not_found" }
            | { readonly status: "unavailable" },
        onFailure: (error) =>
          isThreadNotFoundError(error)
            ? ({ status: "not_found" } as const)
            : ({ status: "unavailable" } as const),
      }),
    );
  };

  const syncOriginThread = Effect.fnUntraced(function* (originThreadId: string) {
    const unanchoredRows = yield* sql<TaskRow>`
      SELECT ${selectCols}
      FROM xtwork_leader_tasks
      WHERE origin_thread_id = ${originThreadId}
        AND origin_message_id IS NULL
        AND origin_run_id IS NOT NULL
      ORDER BY created_at ASC, id ASC
    `.pipe(Effect.mapError(imError));
    if (unanchoredRows.length === 0) return 0;

    const snapRes = yield* loadSnapshot(originThreadId);
    if (snapRes.status === "unavailable") return 0;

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
        const assistantMsgId = findAnchorAssistantMessageId(
          projection,
          originRunId,
          isRunTerminal,
        );
        if (assistantMsgId !== null) {
          migrations.push({
            originRunId,
            messageId: assistantMsgId,
            fallbackToRequest: false,
          });
        } else if (isRunTerminal) {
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
                  AND origin_message_id IS NULL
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

  const syncWorkThread = Effect.fnUntraced(function* (
    threadId: string,
    options?: { readonly deletedHint?: boolean },
  ) {
    const initialTask = yield* deps.taskQueue
      .getTaskByThreadId(threadId)
      .pipe(Effect.mapError(imError));
    if (!initialTask || initialTask.originThreadId === null) {
      return false;
    }

    const snapRes = yield* loadSnapshot(threadId);
    if (snapRes.status === "unavailable") {
      return false;
    }

    const hasLeaseTable = yield* tableExists("xtwork_leader_run_leases");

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
              changed: false,
              reportInserted: false,
              todoSync: null as { readonly todoItemId: string; readonly summary: string | null } | null,
              terminalRunIds: [] as string[],
            };
          }
          const task = deps.taskQueue.hydrateRow(row);
          if (snapshotSequence < task.lastProjectedSeq) {
            return {
              changed: false,
              reportInserted: false,
              todoSync: null,
              terminalRunIds: [],
            };
          }

          const existingReportRows = yield* sql<ReportRow>`
            SELECT ${selectReportCols}
            FROM xtwork_leader_task_reports
            WHERE task_id = ${task.id}
          `;
          const existingReports = existingReportRows.map(hydrateReportRow);
          const hasReportKind = (runId: string, kind: ReportKind) =>
            existingReports.some((r) => r.runId === runId && r.reportKind === kind);
          const hasAnyTerminalReport = (runId: string) =>
            existingReports.some(
              (r) =>
                r.runId === runId &&
                (r.reportKind === "completed" ||
                  r.reportKind === "failed" ||
                  r.reportKind === "stopped"),
            );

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

          for (const run of terminalRuns) {
            if (runHasRunningProviderTurn(projection, run)) {
              continue;
            }
            terminalRunIds.push(run.id);
            const isDisplayRun = displayRun !== undefined && displayRun.id === run.id;
            const lease = leaseByRunId.get(run.id);
            const isTimeout =
              lease?.stopReason === "timeout" ||
              hasReportKind(run.id, "failed") ||
              (task.lastSyncedRunId === run.id &&
                task.status === "blocked" &&
                task.outcomeKind === "failed");

            if (run.status === "completed") {
              const explicitNeedsUser =
                (task.runId === run.id || task.lastSyncedRunId === run.id) &&
                task.outcomeKind === "needs_user" &&
                Boolean(task.blockedReason && task.blockedReason.trim().length > 0);
              if (explicitNeedsUser) {
                const inserted = yield* insertReportInTxn({
                  task: { ...task, projectId: projectedProjectId },
                  runId: run.id,
                  reportKind: "needs_user",
                  projectTitle,
                  now,
                });
                if (inserted) {
                  reportInserted = true;
                  reportStateChanged = true;
                }
              } else if (!hasAnyTerminalReport(run.id)) {
                const fallbackSummary = extractFinalAssistantSummary(projection, run.id);
                const runSummary =
                  isDisplayRun &&
                  (task.runId === run.id || task.lastSyncedRunId === run.id) &&
                  task.resultSummary
                    ? task.resultSummary
                    : fallbackSummary;
                const runDeliverables =
                  isDisplayRun && (task.runId === run.id || task.lastSyncedRunId === run.id)
                    ? task.deliverables
                    : [];
                const inserted = yield* insertReportInTxn({
                  task: { ...task, projectId: projectedProjectId },
                  runId: run.id,
                  reportKind: "completed",
                  projectTitle,
                  now,
                  summaryOverride: runSummary,
                  blockedReasonOverride: null,
                  deliverablesOverride: runDeliverables,
                });
                if (inserted) {
                  reportInserted = true;
                  reportStateChanged = true;
                }
              }
            } else if (run.status === "failed") {
              if (!hasAnyTerminalReport(run.id)) {
                const failureReason =
                  (isDisplayRun &&
                  (task.runId === run.id || task.lastSyncedRunId === run.id) &&
                  task.blockedReason
                    ? task.blockedReason
                    : extractRunFailureReason(projection, run.id)) ?? "工作线程执行失败。";
                const inserted = yield* insertReportInTxn({
                  task: { ...task, projectId: projectedProjectId },
                  runId: run.id,
                  reportKind: "failed",
                  projectTitle,
                  now,
                  blockedReasonOverride: failureReason,
                });
                if (inserted) {
                  reportInserted = true;
                  reportStateChanged = true;
                }
              }
            } else if (
              run.status === "interrupted" ||
              run.status === "cancelled" ||
              run.status === "rolled_back"
            ) {
              if (!hasAnyTerminalReport(run.id)) {
                const reportKind: ReportKind = isTimeout ? "failed" : "stopped";
                const reason = isTimeout
                  ? (isDisplayRun && task.blockedReason ? task.blockedReason : "任务执行超时，已停止。")
                  : null;
                const inserted = yield* insertReportInTxn({
                  task: { ...task, projectId: projectedProjectId },
                  runId: run.id,
                  reportKind,
                  projectTitle,
                  now,
                  blockedReasonOverride: reason,
                });
                if (inserted) {
                  reportInserted = true;
                  reportStateChanged = true;
                }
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

          const snapshotMissingCurrentRun =
            task.runId !== null &&
            task.status === "queued" &&
            !sortedRuns.some((candidate) => candidate.id === task.runId);

          if (!snapshotMissingCurrentRun && displayRun !== undefined) {
            const lease = leaseByRunId.get(displayRun.id);
            const isNewRun =
              displayRun.id !== task.runId && displayRun.id !== task.lastSyncedRunId;
            const hasActiveTurn = runHasRunningProviderTurn(projection, displayRun);

            if (isNewRun) {
              nextResultSummary = null;
              nextBlockedReason = null;
              nextOutcomeKind = null;
              nextDeliverables = [];
              nextCompletedAt = null;
            }

            if (EXECUTING_RUN_STATUSES.has(displayRun.status)) {
              nextRunId = displayRun.id;
              nextStatus = "in_progress";
              nextCompletedAt = null;
              const isStopping =
                lease?.state === "stopping" ||
                (lease !== undefined && lease.stopReason !== null) ||
                task.waitingReason === "stopping";
              if (isStopping) {
                nextWaitingReason = "stopping";
                nextOutcomeKind = null;
              } else if (lease?.state === "waiting") {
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
                  const superseded = yield* sql<{ readonly taskId: string }>`
                    UPDATE xtwork_leader_task_reports
                    SET superseded_at = ${now}
                    WHERE task_id = ${task.id}
                      AND run_id = ${displayRun.id}
                      AND report_kind = 'needs_user'
                      AND delivered_at IS NULL
                      AND superseded_at IS NULL
                    RETURNING task_id AS "taskId"
                  `;
                  if (superseded.length > 0) {
                    reportStateChanged = true;
                  }
                  nextWaitingReason = null;
                  const hasExplicitBotNeedsUser =
                    !isNewRun &&
                    task.runId === displayRun.id &&
                    task.outcomeKind === "needs_user" &&
                    Boolean(task.blockedReason && task.blockedReason.trim().length > 0);
                  if (!hasExplicitBotNeedsUser) {
                    nextOutcomeKind =
                      !isNewRun && task.runId === displayRun.id && task.outcomeKind === "completed"
                        ? "completed"
                        : null;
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
                const isTimeout =
                  lease?.stopReason === "timeout" ||
                  hasReportKind(displayRun.id, "failed") ||
                  (task.lastSyncedRunId === displayRun.id &&
                    task.status === "blocked" &&
                    task.outcomeKind === "failed");
                nextRunId = null;
                nextLastSyncedRunId = displayRun.id;
                if (displayRun.status === "completed") {
                  const explicitNeedsUser =
                    (task.runId === displayRun.id || task.lastSyncedRunId === displayRun.id) &&
                    task.outcomeKind === "needs_user" &&
                    Boolean(task.blockedReason && task.blockedReason.trim().length > 0);
                  if (explicitNeedsUser) {
                    nextStatus = "blocked";
                    nextOutcomeKind = "needs_user";
                    nextWaitingReason = "user_input";
                    nextCompletedAt = null;
                  } else {
                    const superseded = yield* sql<{ readonly taskId: string }>`
                      UPDATE xtwork_leader_task_reports
                      SET superseded_at = ${now}
                      WHERE task_id = ${task.id}
                        AND run_id = ${displayRun.id}
                        AND report_kind = 'needs_user'
                        AND delivered_at IS NULL
                        AND superseded_at IS NULL
                      RETURNING task_id AS "taskId"
                    `;
                    if (superseded.length > 0) {
                      reportStateChanged = true;
                    }
                    const fallbackSummary = extractFinalAssistantSummary(projection, displayRun.id);
                    const explicitForRun =
                      (task.runId === displayRun.id || task.lastSyncedRunId === displayRun.id) &&
                      task.resultSummary
                        ? task.resultSummary
                        : null;
                    nextStatus = "done";
                    nextOutcomeKind = "completed";
                    nextWaitingReason = null;
                    nextBlockedReason = null;
                    nextResultSummary = explicitForRun ?? fallbackSummary;
                    nextCompletedAt =
                      task.status === "done" && task.lastSyncedRunId === displayRun.id
                        ? (task.completedAt ?? now)
                        : now;
                    if (
                      task.todoItemId !== null &&
                      (task.status !== "done" ||
                        task.outcomeKind !== "completed" ||
                        task.lastSyncedRunId !== displayRun.id)
                    ) {
                      shouldTriggerTodoSync = true;
                    }
                  }
                } else if (displayRun.status === "failed") {
                  const failureReason =
                    ((task.runId === displayRun.id || task.lastSyncedRunId === displayRun.id) &&
                    task.blockedReason
                      ? task.blockedReason
                      : extractRunFailureReason(projection, displayRun.id)) ?? "工作线程执行失败。";
                  nextStatus = "blocked";
                  nextOutcomeKind = "failed";
                  nextWaitingReason = null;
                  nextBlockedReason = failureReason;
                  nextCompletedAt = null;
                } else {
                  if (isTimeout) {
                    nextStatus = "blocked";
                    nextOutcomeKind = "failed";
                    nextWaitingReason = null;
                    nextBlockedReason =
                      (task.blockedReason && task.blockedReason.trim().length > 0
                        ? task.blockedReason
                        : "任务执行超时，已停止。");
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
              if (!hasAnyTerminalReport(reportRunId)) {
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

          return {
            changed: stateChanged || reportStateChanged,
            reportInserted,
            todoSync:
              shouldTriggerTodoSync && task.todoItemId !== null
                ? { todoItemId: task.todoItemId, summary: nextResultSummary }
                : null,
            terminalRunIds,
          };
        }),
      )
      .pipe(Effect.mapError(imError));

    if (txnOutcome.todoSync !== null && deps.onTodoSync) {
      yield* deps
        .onTodoSync({
          todoItemId: txnOutcome.todoSync.todoItemId,
          status: "done",
          summary: txnOutcome.todoSync.summary,
        })
        .pipe(Effect.ignore);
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
    options?: { readonly deletedHint?: boolean },
  ) {
    yield* lockForThread(threadId).withPermit(
      Effect.gen(function* () {
        yield* syncWorkThread(threadId, options);
        yield* syncOriginThread(threadId);
      }),
    );
  });

  const scheduleCoalescedSync = (
    threadId: string,
    options?: { readonly deletedHint?: boolean },
  ): Effect.Effect<void> =>
    Effect.suspend(() => {
      const existing = pendingCoalesced.get(threadId);
      if (existing) {
        existing.dirty = true;
        if (options?.deletedHint === true) {
          existing.deletedHint = true;
        }
        return Effect.void;
      }
      const entry = {
        running: true,
        dirty: false,
        deletedHint: options?.deletedHint === true,
      };
      pendingCoalesced.set(threadId, entry);
      const fiberEffect = Effect.gen(function* () {
        while (true) {
          entry.dirty = false;
          const deletedHint = entry.deletedHint;
          entry.deletedHint = false;
          yield* syncThread(threadId, { deletedHint }).pipe(Effect.ignore);
          if (!entry.dirty) {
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

  const reconcileAllBoundThreads = Effect.fnUntraced(function* () {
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
        AND origin_message_id IS NULL
        AND origin_run_id IS NOT NULL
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
      (tid) => syncThread(tid).pipe(Effect.ignore),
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

  const drainDueReports = Effect.fnUntraced(function* () {
    if (!deps.orchestrator) return 0;
    const orchestrator = deps.orchestrator;
    const outcome = yield* reportConsumerLock.withPermit(
      Effect.gen(function* () {
        const now = yield* nowMs();
        const dueRows = yield* sql<ReportRow>`
          SELECT ${selectReportCols}
          FROM xtwork_leader_task_reports
          WHERE delivered_at IS NULL
            AND superseded_at IS NULL
            AND next_attempt_at <= ${now}
          ORDER BY next_attempt_at ASC, created_at ASC
          LIMIT 50
        `.pipe(Effect.mapError(imError));

        let deliveredCount = 0;
        const mutatedTaskIds = new Set<string>();

        for (const rawRow of dueRows) {
          const report = hydrateReportRow(rawRow);
          const task = yield* deps.taskQueue
            .getTask(report.taskId)
            .pipe(Effect.orElseSucceed(() => undefined));
          if (!task || !task.originThreadId || !task.originLeaderId) {
            yield* markReportPermanentlyFailed(report, "任务缺少原始总主管来源信息。");
            mutatedTaskIds.add(report.taskId);
            continue;
          }

          const originLeader = yield* deps.leaders
            .getLeader(task.originLeaderId)
            .pipe(Effect.orElseSucceed(() => undefined));
          if (!originLeader || originLeader.status === "archived") {
            yield* markReportPermanentlyFailed(
              report,
              "原始总主管已归档或不存在，未改投其他领航员。",
            );
            mutatedTaskIds.add(report.taskId);
            continue;
          }
          if (originLeader.status === "paused") {
            continue;
          }

          const originThreadId = ThreadId.make(task.originThreadId);
          if (orchestrator.getThreadShell) {
            const shellRes = yield* orchestrator
              .getThreadShell(originThreadId)
              .pipe(Effect.result);
            if (shellRes._tag === "Success") {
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
          }

          const payload =
            report.payload ??
            buildReportPayload({
              task,
              runId: report.runId,
              reportKind: report.reportKind,
              projectTitle: yield* resolveProjectTitle(task.projectId),
            });
          const { commandId, messageId } = deriveReportDispatchIds(
            report.taskId,
            report.runId,
            report.reportKind,
          );
          const text = formatWorkThreadReportText(payload, report.reportKind);
          const notification: OrchestrationV2Notification = {
            source: { kind: "system" },
            outcome: mapReportKindToNotificationOutcome(report.reportKind),
            summary: formatNotificationSummary(payload, report.reportKind),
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
            yield* sql
              .withTransaction(
                Effect.gen(function* () {
                  const updated = yield* sql<{ readonly taskId: string }>`
                    UPDATE xtwork_leader_task_reports
                    SET delivered_at = ${finishedAt},
                        last_error = NULL
                    WHERE task_id = ${report.taskId}
                      AND run_id = ${report.runId}
                      AND report_kind = ${report.reportKind}
                      AND delivered_at IS NULL
                      AND superseded_at IS NULL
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
            deliveredCount += 1;
            mutatedTaskIds.add(report.taskId);
            continue;
          }

          const errMsg = errorMessageText(dispatched.failure);
          if (isPermanentReportDispatchError(dispatched.failure)) {
            yield* markReportPermanentlyFailed(report, errMsg);
            mutatedTaskIds.add(report.taskId);
          } else {
            const backoffDelay = Math.min(
              reportBackoffMaxMs,
              reportBackoffBaseMs * Math.pow(2, Math.min(report.attempts, 6)),
            );
            yield* sql`
              UPDATE xtwork_leader_task_reports
              SET attempts = attempts + 1,
                  last_error = ${errMsg},
                  next_attempt_at = ${finishedAt + backoffDelay}
              WHERE task_id = ${report.taskId}
                AND run_id = ${report.runId}
                AND report_kind = ${report.reportKind}
                AND delivered_at IS NULL
                AND superseded_at IS NULL
            `.pipe(Effect.mapError(imError));
            mutatedTaskIds.add(report.taskId);
          }
        }

        return { deliveredCount, mutatedTaskIds: [...mutatedTaskIds] };
      }),
    );

    if (outcome.mutatedTaskIds.length > 0) {
      yield* notifyTasksChanged(outcome.mutatedTaskIds, { wakeReports: false });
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
         OR (origin_thread_id = ${threadId} AND origin_message_id IS NULL)
      LIMIT 1
    `.pipe(Effect.orElseSucceed(() => [] as const));
    return hit !== undefined;
  });

  const startEventSubscription = Effect.fnUntraced(function* () {
    if (subscriptionStarted || !deps.orchestrator) return;
    subscriptionStarted = true;
    const orchestrator = deps.orchestrator;
    let connectCount = 0;
    const streamFiber = yield* Effect.forkDetach(
      Effect.gen(function* () {
        connectCount += 1;
        const isReconnect = connectCount > 1;
        if (isReconnect) {
          yield* reconcileAllBoundThreads().pipe(Effect.ignore);
        }
        yield* orchestrator.streamDomainEvents.pipe(
          Stream.runForEach((event) =>
            Effect.gen(function* () {
              if (!PROJECTED_EVENT_TYPES.has(event.type)) return;
              const relevant = yield* isRelevantThread(event.threadId);
              if (!relevant) return;
              yield* scheduleCoalescedSync(event.threadId, {
                deletedHint: event.type === "thread.deleted",
              });
            }),
          ),
          Effect.ignore,
        );
      }).pipe(
        Effect.repeat(Schedule.spaced(Duration.millis(streamReconnectDelayMs))),
      ),
      { startImmediately: true },
    );
    backgroundFibers.push(streamFiber);
  });

  const startReportConsumer = Effect.fnUntraced(function* () {
    if (consumerStarted) return;
    consumerStarted = true;
    yield* drainDueReports().pipe(Effect.ignore);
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
  });

  const shutdown = Effect.fnUntraced(function* () {
    subscriptionStarted = false;
    consumerStarted = false;
    const fibers = [
      ...backgroundFibers.splice(0, backgroundFibers.length),
      ...activeSyncFibers,
    ];
    activeSyncFibers.clear();
    pendingCoalesced.clear();
    sseSubscribers.clear();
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
    startReportConsumer,
    shutdown,
  };
  return service;
});
