// @effect-diagnostics nodeBuiltinImport:off globalTimers:off globalDate:off globalDateInEffect:off globalJsonInEffect:off effectTryWithoutCatch:off globalErrorInEffectCatch:off globalErrorInEffectFailure:off effectFnOpportunity:off deterministicKeys:off matchBooleanToIsSuccess:off
import { CommandId, MessageId, ProjectId, RunId, ThreadId } from "@t3tools/contracts";
import {
  isOpenArtifactType,
  isValidArtifactUrl,
  type OpenArtifactType,
} from "@t3tools/shared/xtworkArtifacts";
import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import { randomUUID } from "node:crypto";
import type { OrchestratorV2 } from "../orchestration-v2/Orchestrator.ts";
import type { ManagedProjectFolders } from "../project/ManagedProjectFolders.ts";
import type { ProviderRegistry } from "../provider/ProviderRegistry.ts";
import type { ServerSettingsService } from "../serverSettings.ts";
import { activeStatuses, isTerminal } from "./XtworkImDispatch.ts";
import { ImError, imError } from "./XtworkImSecurity.ts";
import type { LeaderStore } from "./XtworkLeaderStore.ts";
import {
  noAvailableModelErrorMessage,
  resolveServerModelSelection,
} from "./XtworkModelSelectionResolver.ts";

export const LEADER_TASK_MAX_TITLE_CHARS = 200;
export const LEADER_TASK_MAX_DESC_CHARS = 4_000;
export const LEADER_TASK_MAX_TAGS = 16;
export const LEADER_TASK_MAX_TAG_CHARS = 40;
export const LEADER_TASK_DEFAULT_MAX_ATTEMPTS = 5;
const TASK_POLL_INTERVAL_MS = 400;
const TASK_MAX_WAIT_MS = 15 * 60 * 1000;

export type LeaderTaskStatus = "queued" | "in_progress" | "blocked" | "done" | "cancelled";
export type WorkspaceMode = "read" | "write";
export type OutcomeKind = "completed" | "needs_user" | "failed" | "stopped";
export type TaskWaitingReason =
  | "checkout_busy"
  | "capacity"
  | "navigator_paused"
  | "preparing"
  | "approval"
  | "user_input"
  | "stopping";

export interface Deliverable {
  readonly path: string;
  readonly title: string;
  readonly artifactUrl?: string | undefined;
  readonly artifactType?: OpenArtifactType | undefined;
}

export interface TaskThreadBinding {
  readonly taskId: string;
  readonly leaderId: string;
  readonly originLeaderId: string | null;
  readonly originThreadId: string | null;
  readonly workspaceMode: WorkspaceMode;
  readonly isWorkThread: boolean;
}

export const ALLOWED_TASK_TRANSITIONS: Readonly<Record<LeaderTaskStatus, ReadonlySet<LeaderTaskStatus>>> = {
  queued: new Set(["in_progress", "blocked", "done", "cancelled"]),
  in_progress: new Set(["queued", "blocked", "done", "cancelled"]),
  blocked: new Set(["queued", "done", "cancelled"]),
  done: new Set(["queued"]),
  cancelled: new Set(["queued"]),
};

export function isTerminalTaskStatus(status: LeaderTaskStatus): boolean {
  return status === "done" || status === "cancelled";
}

export function canTransitionTaskStatus(from: LeaderTaskStatus, to: LeaderTaskStatus): boolean {
  if (from === to) return true;
  return ALLOWED_TASK_TRANSITIONS[from].has(to);
}

export function normalizeTaskStatus(value: unknown): LeaderTaskStatus {
  if (
    value === "queued" ||
    value === "in_progress" ||
    value === "blocked" ||
    value === "done" ||
    value === "cancelled"
  ) {
    return value;
  }
  return "queued";
}

export function normalizeWorkspaceMode(value: unknown): WorkspaceMode {
  return value === "read" ? "read" : "write";
}

export function normalizeOutcomeKind(value: unknown): OutcomeKind | null {
  if (
    value === "completed" ||
    value === "needs_user" ||
    value === "failed" ||
    value === "stopped"
  ) {
    return value;
  }
  return null;
}

export function normalizeWaitingReason(value: unknown): TaskWaitingReason | null {
  if (
    value === "checkout_busy" ||
    value === "capacity" ||
    value === "navigator_paused" ||
    value === "preparing" ||
    value === "approval" ||
    value === "user_input" ||
    value === "stopping"
  ) {
    return value;
  }
  return null;
}

export function sanitizeTaskTags(raw: unknown): readonly string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const clean = item.trim().slice(0, LEADER_TASK_MAX_TAG_CHARS);
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
    if (out.length >= LEADER_TASK_MAX_TAGS) break;
  }
  return out;
}

export function mergeTaskTags(
  existing: readonly string[],
  additions: readonly string[],
): readonly string[] {
  return sanitizeTaskTags([...existing, ...additions]);
}

export function parseDeliverablesJson(raw: string | null | undefined): readonly Deliverable[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const out: Deliverable[] = [];
    for (const item of parsed) {
      if (
        item &&
        typeof item === "object" &&
        typeof (item as { path?: unknown }).path === "string" &&
        typeof (item as { title?: unknown }).title === "string"
      ) {
        const path = (item as { path: string }).path.trim();
        const title = (item as { title: string }).title.trim();
        if (path && title) {
          const record = item as {
            readonly path: string;
            readonly title: string;
            readonly artifactUrl?: unknown;
            readonly artifactType?: unknown;
          };
          const artifactUrl =
            typeof record.artifactUrl === "string" && isValidArtifactUrl(record.artifactUrl)
              ? record.artifactUrl
              : undefined;
          const artifactType = isOpenArtifactType(record.artifactType)
            ? record.artifactType
            : undefined;
          out.push({
            path,
            title,
            ...(artifactUrl !== undefined ? { artifactUrl } : {}),
            ...(artifactType !== undefined ? { artifactType } : {}),
          });
        }
      }
    }
    return out;
  } catch {
    return [];
  }
}

export interface LeaderTaskRecord {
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
  readonly originLeaderId: string | null;
  readonly originThreadId: string | null;
  readonly originRunId: string | null;
  readonly originRequestMessageId: string | null;
  readonly originMessageId: string | null;
  readonly dispatchGroupId: string | null;
  readonly dispatchHash: string | null;
  readonly workspaceMode: WorkspaceMode;
  readonly outcomeKind: OutcomeKind | null;
  readonly waitingReason: TaskWaitingReason | null;
  readonly deliverables: readonly Deliverable[];
  readonly lastSyncedRunId: string | null;
  readonly lastProjectedSeq: number;
  readonly revision: number;
  readonly launchMessageId: string | null;
  readonly launchCancelledAt: number | null;
}

export interface LeaderTaskSummaryCounts {
  readonly queuedCount: number;
  readonly inProgressCount: number;
  readonly blockedCount: number;
  readonly doneCount: number;
  readonly totalActiveCount: number;
}

export interface TaskRow {
  readonly id: string;
  readonly leaderId: string;
  readonly todoItemId: string | null;
  readonly title: string;
  readonly description: string;
  readonly projectId: string | null;
  readonly status: string;
  readonly tagsJson: string;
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
  readonly dispatchHash?: string | null;
  readonly workspaceMode?: string | null;
  readonly outcomeKind?: string | null;
  readonly waitingReason?: string | null;
  readonly deliverablesJson?: string | null;
  readonly lastSyncedRunId?: string | null;
  readonly lastProjectedSeq?: number | null;
  readonly revision?: number | null;
  readonly launchMessageId?: string | null;
  readonly launchCancelledAt?: number | null;
}

export const TASK_ROW_COLUMNS_SQL = `id, leader_id AS "leaderId", todo_item_id AS "todoItemId", title, description,
  project_id AS "projectId", status, tags_json AS "tagsJson", blocked_reason AS "blockedReason",
  result_summary AS "resultSummary", handoff_note AS "handoffNote",
  handoff_from_leader_id AS "handoffFromLeaderId", thread_id AS "threadId", run_id AS "runId",
  attempt_count AS "attemptCount", max_attempts AS "maxAttempts",
  created_at AS "createdAt", updated_at AS "updatedAt",
  started_at AS "startedAt", completed_at AS "completedAt",
  origin_leader_id AS "originLeaderId", origin_thread_id AS "originThreadId",
  origin_run_id AS "originRunId", origin_request_message_id AS "originRequestMessageId",
  origin_message_id AS "originMessageId", dispatch_group_id AS "dispatchGroupId",
  dispatch_hash AS "dispatchHash", workspace_mode AS "workspaceMode",
  outcome_kind AS "outcomeKind", waiting_reason AS "waitingReason",
  deliverables_json AS "deliverablesJson", last_synced_run_id AS "lastSyncedRunId",
  last_projected_seq AS "lastProjectedSeq", revision,
  launch_message_id AS "launchMessageId", launch_cancelled_at AS "launchCancelledAt"`;

export function isCancelledInitialLaunchRun(
  task: {
    readonly launchCancelledAt: number | null;
    readonly launchMessageId: string | null;
    readonly lastSyncedRunId: string | null;
  },
  run: {
    readonly id: string;
    readonly userMessageId?: string | null | undefined;
  },
  hasPreLaunchStopReport = false,
): boolean {
  if (task.launchCancelledAt === null && !hasPreLaunchStopReport) {
    return false;
  }
  const runUserMessageId = run.userMessageId ?? null;
  if (runUserMessageId !== null && runUserMessageId.startsWith("work-continue-msg:")) {
    return false;
  }
  if (task.launchMessageId !== null && runUserMessageId !== null) {
    return runUserMessageId === task.launchMessageId;
  }
  return task.lastSyncedRunId === null || task.lastSyncedRunId === run.id;
}

function parseTagsJson(raw: string): readonly string[] {
  try {
    return sanitizeTaskTags(JSON.parse(raw));
  } catch {
    return [];
  }
}

export function buildTaskExecutionPrompt(input: {
  readonly task: Pick<LeaderTaskRecord, "id" | "title" | "description" | "tags" | "handoffNote">;
  readonly isWakeup: boolean;
  readonly fromLeaderName?: string;
}): string {
  const { task } = input;
  const header = input.isWakeup
    ? `[Background task wakeup · ${task.id}]`
    : `[Background task assigned · ${task.id}]`;
  const lines = [
    header,
    `Title: ${task.title}`,
    task.description ? `Details:\n${task.description}` : "",
    task.tags.length > 0 ? `Tags: ${task.tags.join(", ")}` : "",
    task.handoffNote
      ? input.isWakeup
        ? `User clarification / wakeup reply:\n${task.handoffNote}`
        : `Handoff context${input.fromLeaderName ? ` from ${input.fromLeaderName}` : ""}:\n${task.handoffNote}`
      : "",
    "",
    "Execution instructions:",
    `- Work autonomously to complete this task. Use navigator__task_update with taskId="${task.id}" to report progress:`,
    '  - Set status="done" with a concise resultSummary when finished.',
    '  - Set status="blocked" with a specific blockedReason question if you need a human decision or missing credential/input.',
    `- If another Navigator is better suited for the next stage, call navigator__task_handoff with taskId="${task.id}", targetLeaderId, and a handoff note.`,
  ];
  return lines.filter((line, idx) => line !== "" || idx > 0).join("\n").trim();
}

export function summarizeTaskCounts(tasks: readonly Pick<LeaderTaskRecord, "status">[]): LeaderTaskSummaryCounts {
  let queuedCount = 0;
  let inProgressCount = 0;
  let blockedCount = 0;
  let doneCount = 0;
  for (const task of tasks) {
    if (task.status === "queued") queuedCount += 1;
    else if (task.status === "in_progress") inProgressCount += 1;
    else if (task.status === "blocked") blockedCount += 1;
    else if (task.status === "done") doneCount += 1;
  }
  return {
    queuedCount,
    inProgressCount,
    blockedCount,
    doneCount,
    totalActiveCount: queuedCount + inProgressCount + blockedCount,
  };
}

export const makeLeaderTaskQueue = Effect.fnUntraced(function* (deps: {
  readonly leaders: LeaderStore;
  readonly orchestrator?: OrchestratorV2["Service"];
  readonly projects?: ManagedProjectFolders["Service"];
  readonly serverSettings?: ServerSettingsService["Service"];
  readonly providerRegistry?: ProviderRegistry["Service"];
  readonly onTodoSync?: (input: {
    readonly todoItemId: string;
    readonly status: LeaderTaskStatus;
    readonly summary?: string | null;
  }) => Effect.Effect<void>;
  readonly onStopWorkThread?: (taskId: string) => Effect.Effect<unknown, ImError>;
  readonly onTaskMutated?: (taskId: string) => Effect.Effect<void>;
  readonly pollIntervalMs?: number;
  readonly maxWaitMs?: number;
}) {
  const sql = yield* SqlClient.SqlClient;
  const pollIntervalMs = deps.pollIntervalMs ?? TASK_POLL_INTERVAL_MS;
  const maxWaitMs = deps.maxWaitMs ?? TASK_MAX_WAIT_MS;
  const leaderSemaphores = new Map<string, Semaphore.Semaphore>();
  const taskBindingByThread = new Map<string, TaskThreadBinding>();

  const semaphoreForLeader = (leaderId: string): Semaphore.Semaphore => {
    let sem = leaderSemaphores.get(leaderId);
    if (!sem) {
      sem = Semaphore.makeUnsafe(1);
      leaderSemaphores.set(leaderId, sem);
    }
    return sem;
  };

  yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* sql`CREATE TABLE IF NOT EXISTS xtwork_leader_tasks (
        id TEXT PRIMARY KEY,
        leader_id TEXT NOT NULL,
        todo_item_id TEXT,
        title TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        project_id TEXT,
        status TEXT NOT NULL DEFAULT 'queued',
        tags_json TEXT NOT NULL DEFAULT '[]',
        blocked_reason TEXT,
        result_summary TEXT,
        handoff_note TEXT,
        handoff_from_leader_id TEXT,
        thread_id TEXT,
        run_id TEXT,
        attempt_count INTEGER NOT NULL DEFAULT 0,
        max_attempts INTEGER NOT NULL DEFAULT 5,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        started_at INTEGER,
        completed_at INTEGER,
        origin_leader_id TEXT,
        origin_thread_id TEXT,
        origin_run_id TEXT,
        origin_request_message_id TEXT,
        origin_message_id TEXT,
        dispatch_group_id TEXT,
        dispatch_hash TEXT,
        workspace_mode TEXT NOT NULL DEFAULT 'write' CHECK(workspace_mode IN ('read','write')),
        outcome_kind TEXT CHECK(outcome_kind IN ('completed','needs_user','failed','stopped')),
        waiting_reason TEXT CHECK(waiting_reason IN (
          'checkout_busy','capacity','navigator_paused','preparing',
          'approval','user_input','stopping'
        )),
        deliverables_json TEXT NOT NULL DEFAULT '[]'
          CHECK(json_valid(deliverables_json) AND json_type(deliverables_json)='array'),
        last_synced_run_id TEXT,
        last_projected_seq INTEGER NOT NULL DEFAULT 0 CHECK(last_projected_seq >= 0),
        revision INTEGER NOT NULL DEFAULT 0 CHECK(revision >= 0),
        launch_message_id TEXT,
        launch_cancelled_at INTEGER
      )`;

      const taskCols = yield* sql<{ readonly name: string }>`PRAGMA table_info(xtwork_leader_tasks)`;
      const hasCol = (name: string) => taskCols.some((c) => c.name === name);
      if (!hasCol("origin_leader_id")) {
        yield* sql`ALTER TABLE xtwork_leader_tasks ADD COLUMN origin_leader_id TEXT`;
      }
      if (!hasCol("origin_thread_id")) {
        yield* sql`ALTER TABLE xtwork_leader_tasks ADD COLUMN origin_thread_id TEXT`;
      }
      if (!hasCol("origin_run_id")) {
        yield* sql`ALTER TABLE xtwork_leader_tasks ADD COLUMN origin_run_id TEXT`;
      }
      if (!hasCol("origin_request_message_id")) {
        yield* sql`ALTER TABLE xtwork_leader_tasks ADD COLUMN origin_request_message_id TEXT`;
      }
      if (!hasCol("origin_message_id")) {
        yield* sql`ALTER TABLE xtwork_leader_tasks ADD COLUMN origin_message_id TEXT`;
      }
      if (!hasCol("dispatch_group_id")) {
        yield* sql`ALTER TABLE xtwork_leader_tasks ADD COLUMN dispatch_group_id TEXT`;
      }
      if (!hasCol("dispatch_hash")) {
        yield* sql`ALTER TABLE xtwork_leader_tasks ADD COLUMN dispatch_hash TEXT`;
      }
      if (!hasCol("workspace_mode")) {
        yield* sql`ALTER TABLE xtwork_leader_tasks ADD COLUMN workspace_mode TEXT NOT NULL DEFAULT 'write' CHECK(workspace_mode IN ('read','write'))`;
      }
      if (!hasCol("outcome_kind")) {
        yield* sql`ALTER TABLE xtwork_leader_tasks ADD COLUMN outcome_kind TEXT CHECK(outcome_kind IN ('completed','needs_user','failed','stopped'))`;
      }
      if (!hasCol("waiting_reason")) {
        yield* sql`ALTER TABLE xtwork_leader_tasks ADD COLUMN waiting_reason TEXT CHECK(waiting_reason IN (
          'checkout_busy','capacity','navigator_paused','preparing',
          'approval','user_input','stopping'
        ))`;
      }
      if (!hasCol("deliverables_json")) {
        yield* sql`ALTER TABLE xtwork_leader_tasks ADD COLUMN deliverables_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(deliverables_json) AND json_type(deliverables_json)='array')`;
      }
      if (!hasCol("last_synced_run_id")) {
        yield* sql`ALTER TABLE xtwork_leader_tasks ADD COLUMN last_synced_run_id TEXT`;
      }
      if (!hasCol("last_projected_seq")) {
        yield* sql`ALTER TABLE xtwork_leader_tasks ADD COLUMN last_projected_seq INTEGER NOT NULL DEFAULT 0 CHECK(last_projected_seq >= 0)`;
      }
      if (!hasCol("revision")) {
        yield* sql`ALTER TABLE xtwork_leader_tasks ADD COLUMN revision INTEGER NOT NULL DEFAULT 0 CHECK(revision >= 0)`;
      }
      if (!hasCol("launch_message_id")) {
        yield* sql`ALTER TABLE xtwork_leader_tasks ADD COLUMN launch_message_id TEXT`;
      }
      if (!hasCol("launch_cancelled_at")) {
        yield* sql`ALTER TABLE xtwork_leader_tasks ADD COLUMN launch_cancelled_at INTEGER`;
      }

      yield* sql`CREATE INDEX IF NOT EXISTS idx_xtwork_leader_tasks_leader_status
        ON xtwork_leader_tasks(leader_id, status, created_at ASC)`;
      yield* sql`CREATE INDEX IF NOT EXISTS idx_xtwork_leader_tasks_todo
        ON xtwork_leader_tasks(todo_item_id, updated_at DESC)`;
      yield* sql`CREATE INDEX IF NOT EXISTS idx_xtwork_leader_tasks_thread
        ON xtwork_leader_tasks(thread_id)`;
      yield* sql`CREATE UNIQUE INDEX IF NOT EXISTS ux_leader_work_thread
        ON xtwork_leader_tasks(thread_id)
        WHERE thread_id IS NOT NULL AND origin_thread_id IS NOT NULL`;
      yield* sql`CREATE INDEX IF NOT EXISTS ix_leader_work_origin
        ON xtwork_leader_tasks(
          origin_leader_id, origin_thread_id, origin_message_id, created_at, id
        )`;
      yield* sql`CREATE INDEX IF NOT EXISTS ix_leader_work_group
        ON xtwork_leader_tasks(dispatch_group_id, id)`;
      yield* sql`CREATE TABLE IF NOT EXISTS xtwork_leader_task_run_meta (
        task_id TEXT NOT NULL REFERENCES xtwork_leader_tasks(id),
        run_id TEXT NOT NULL,
        outcome_kind TEXT CHECK(outcome_kind IN ('completed','needs_user','failed','stopped')),
        result_summary TEXT,
        blocked_reason TEXT,
        deliverables_json TEXT NOT NULL DEFAULT '[]'
          CHECK(json_valid(deliverables_json) AND json_type(deliverables_json)='array'),
        updated_at INTEGER NOT NULL,
        PRIMARY KEY(task_id, run_id)
      )`;
    }),
  );

  const selectCols = sql.unsafe(TASK_ROW_COLUMNS_SQL);

  const hydrateRow = (row: TaskRow): LeaderTaskRecord => {
    const leader = deps.leaders.getLeaderSync(row.leaderId);
    return {
      id: row.id,
      leaderId: row.leaderId,
      leaderName: leader?.name ?? row.leaderId,
      leaderAvatar: leader?.avatar ?? "",
      todoItemId: row.todoItemId ?? null,
      title: row.title,
      description: row.description ?? "",
      projectId: row.projectId ?? null,
      status: normalizeTaskStatus(row.status),
      tags: parseTagsJson(row.tagsJson),
      blockedReason: row.blockedReason ?? null,
      resultSummary: row.resultSummary ?? null,
      handoffNote: row.handoffNote ?? null,
      handoffFromLeaderId: row.handoffFromLeaderId ?? null,
      threadId: row.threadId ?? null,
      runId: row.runId ?? null,
      attemptCount: Number(row.attemptCount ?? 0),
      maxAttempts: Number(row.maxAttempts ?? LEADER_TASK_DEFAULT_MAX_ATTEMPTS),
      createdAt: Number(row.createdAt),
      updatedAt: Number(row.updatedAt),
      startedAt: row.startedAt === null || row.startedAt === undefined ? null : Number(row.startedAt),
      completedAt: row.completedAt === null || row.completedAt === undefined ? null : Number(row.completedAt),
      originLeaderId: row.originLeaderId ?? null,
      originThreadId: row.originThreadId ?? null,
      originRunId: row.originRunId ?? null,
      originRequestMessageId: row.originRequestMessageId ?? null,
      originMessageId: row.originMessageId ?? null,
      dispatchGroupId: row.dispatchGroupId ?? null,
      dispatchHash: row.dispatchHash ?? null,
      workspaceMode: normalizeWorkspaceMode(row.workspaceMode),
      outcomeKind: normalizeOutcomeKind(row.outcomeKind),
      waitingReason: normalizeWaitingReason(row.waitingReason),
      deliverables: parseDeliverablesJson(row.deliverablesJson),
      lastSyncedRunId: row.lastSyncedRunId ?? null,
      lastProjectedSeq: Number(row.lastProjectedSeq ?? 0),
      revision: Number(row.revision ?? 0),
      launchMessageId: row.launchMessageId ?? null,
      launchCancelledAt:
        row.launchCancelledAt === null || row.launchCancelledAt === undefined
          ? null
          : Number(row.launchCancelledAt),
    };
  };

  const syncTaskBindingCache = (task: Pick<LeaderTaskRecord, "id" | "leaderId" | "threadId" | "originLeaderId" | "originThreadId" | "workspaceMode">) => {
    if (!task.threadId) return;
    taskBindingByThread.set(task.threadId, {
      taskId: task.id,
      leaderId: task.leaderId,
      originLeaderId: task.originLeaderId,
      originThreadId: task.originThreadId,
      workspaceMode: task.workspaceMode,
      isWorkThread: task.originThreadId !== null,
    });
  };

  const registerTaskBindings = (
    tasks: ReadonlyArray<Pick<LeaderTaskRecord, "id" | "leaderId" | "threadId" | "originLeaderId" | "originThreadId" | "workspaceMode">>,
  ) => {
    for (const task of tasks) {
      syncTaskBindingCache(task);
    }
  };

  const existingBound = yield* sql<{
    readonly id: string;
    readonly leaderId: string;
    readonly threadId: string;
    readonly originLeaderId: string | null;
    readonly originThreadId: string | null;
    readonly workspaceMode: string | null;
  }>`
    SELECT id, leader_id AS "leaderId", thread_id AS "threadId",
      origin_leader_id AS "originLeaderId", origin_thread_id AS "originThreadId",
      workspace_mode AS "workspaceMode"
    FROM xtwork_leader_tasks
    WHERE thread_id IS NOT NULL
  `;
  for (const row of existingBound) {
    taskBindingByThread.set(row.threadId, {
      taskId: row.id,
      leaderId: row.leaderId,
      originLeaderId: row.originLeaderId ?? null,
      originThreadId: row.originThreadId ?? null,
      workspaceMode: normalizeWorkspaceMode(row.workspaceMode),
      isWorkThread: row.originThreadId !== null,
    });
  }

  const getTaskBindingByThreadSync = (threadId: string | undefined): TaskThreadBinding | undefined =>
    threadId ? taskBindingByThread.get(threadId) : undefined;

  const isLeaderTaskThreadSync = (threadId: string | undefined): boolean =>
    Boolean(
      threadId &&
        (taskBindingByThread.has(threadId) ||
          threadId.startsWith("xtwork-task-") ||
          threadId.startsWith("xtwork-work-")),
    );

  const getTask = (taskId: string) =>
    sql<TaskRow>`
      SELECT ${selectCols}
      FROM xtwork_leader_tasks
      WHERE id = ${taskId}
      LIMIT 1
    `.pipe(Effect.map(([row]) => (row ? hydrateRow(row) : undefined)));

  const getTaskByThreadId = (threadId: string) =>
    sql<TaskRow>`
      SELECT ${selectCols}
      FROM xtwork_leader_tasks
      WHERE thread_id = ${threadId}
      ORDER BY (origin_thread_id IS NOT NULL) DESC, updated_at DESC
      LIMIT 1
    `.pipe(Effect.map(([row]) => (row ? hydrateRow(row) : undefined)));

  const getTasksByDispatchGroup = (dispatchGroupId: string) =>
    sql<TaskRow>`
      SELECT ${selectCols}
      FROM xtwork_leader_tasks
      WHERE dispatch_group_id = ${dispatchGroupId}
      ORDER BY id ASC
    `.pipe(Effect.map((rows) => rows.map(hydrateRow)));

  const listTasks = Effect.fnUntraced(function* (filter?: {
    readonly taskId?: string;
    readonly leaderId?: string;
    readonly status?: LeaderTaskStatus;
    readonly todoItemId?: string;
    readonly originLeaderId?: string;
    readonly originThreadId?: string;
    readonly dispatchGroupId?: string;
    readonly limit?: number;
    readonly unbounded?: boolean;
  }) {
    const rows =
      filter?.unbounded === true
        ? yield* sql<TaskRow>`
            SELECT ${selectCols}
            FROM xtwork_leader_tasks
            WHERE (${filter?.taskId ?? null} IS NULL OR id = ${filter?.taskId ?? null})
              AND (${filter?.leaderId ?? null} IS NULL OR leader_id = ${filter?.leaderId ?? null})
              AND (${filter?.status ?? null} IS NULL OR status = ${filter?.status ?? null})
              AND (${filter?.todoItemId ?? null} IS NULL OR todo_item_id = ${filter?.todoItemId ?? null})
              AND (${filter?.originLeaderId ?? null} IS NULL OR origin_leader_id = ${filter?.originLeaderId ?? null})
              AND (${filter?.originThreadId ?? null} IS NULL OR origin_thread_id = ${filter?.originThreadId ?? null})
              AND (${filter?.dispatchGroupId ?? null} IS NULL OR dispatch_group_id = ${filter?.dispatchGroupId ?? null})
            ORDER BY
              CASE status
                WHEN 'blocked' THEN 0
                WHEN 'in_progress' THEN 1
                WHEN 'queued' THEN 2
                WHEN 'done' THEN 3
                ELSE 4
              END ASC,
              updated_at DESC,
              created_at DESC,
              id ASC
          `
        : yield* sql<TaskRow>`
            SELECT ${selectCols}
            FROM xtwork_leader_tasks
            WHERE (${filter?.taskId ?? null} IS NULL OR id = ${filter?.taskId ?? null})
              AND (${filter?.leaderId ?? null} IS NULL OR leader_id = ${filter?.leaderId ?? null})
              AND (${filter?.status ?? null} IS NULL OR status = ${filter?.status ?? null})
              AND (${filter?.todoItemId ?? null} IS NULL OR todo_item_id = ${filter?.todoItemId ?? null})
              AND (${filter?.originLeaderId ?? null} IS NULL OR origin_leader_id = ${filter?.originLeaderId ?? null})
              AND (${filter?.originThreadId ?? null} IS NULL OR origin_thread_id = ${filter?.originThreadId ?? null})
              AND (${filter?.dispatchGroupId ?? null} IS NULL OR dispatch_group_id = ${filter?.dispatchGroupId ?? null})
            ORDER BY
              CASE status
                WHEN 'blocked' THEN 0
                WHEN 'in_progress' THEN 1
                WHEN 'queued' THEN 2
                WHEN 'done' THEN 3
                ELSE 4
              END ASC,
              updated_at DESC,
              created_at DESC,
              id ASC
            LIMIT ${Math.max(1, Math.min(filter?.limit ?? 100, 200))}
          `;
    return rows.map(hydrateRow);
  });

  const summarizeLeaderTasks = (leaderId: string) =>
    listTasks({ leaderId, limit: 200 }).pipe(Effect.map(summarizeTaskCounts));

  const syncTodoBestEffort = (
    todoItemId: string | null,
    status: LeaderTaskStatus,
    outcomeKind: OutcomeKind | null,
    summary?: string | null,
  ) => {
    if (!todoItemId || !deps.onTodoSync) return Effect.void;
    if (status === "done" && outcomeKind !== "completed") return Effect.void;
    return deps.onTodoSync({ todoItemId, status, ...(summary !== undefined ? { summary } : {}) }).pipe(Effect.ignore);
  };

  const waitAndSettleTaskRun = Effect.fnUntraced(function* (input: {
    readonly taskId: string;
    readonly leaderId: string;
    readonly threadId: ThreadId;
    readonly runId: RunId;
    readonly orchestrator: OrchestratorV2["Service"];
  }) {
    const deadline = Date.now() + maxWaitMs;
    while (Date.now() <= deadline) {
      const currentTask = yield* getTask(input.taskId);
      if (
        !currentTask ||
        currentTask.leaderId !== input.leaderId ||
        currentTask.status !== "in_progress" ||
        currentTask.runId !== input.runId
      ) {
        return;
      }
      const records = yield* input.orchestrator
        .getThreadRecords(input.threadId, ["runs", "messages"], {
          runIds: [input.runId],
          messageRunIds: [input.runId],
          messageRoles: ["assistant"],
        })
        .pipe(Effect.orElseSucceed(() => ({ runs: [], messages: [] })));
      const run = records.runs.find((candidate) => candidate.id === input.runId);
      if (run && isTerminal(run.status)) {
        const refreshed = yield* getTask(input.taskId);
        if (
          !refreshed ||
          refreshed.leaderId !== input.leaderId ||
          refreshed.status !== "in_progress" ||
          refreshed.runId !== input.runId
        ) {
          return;
        }
        const assistantReply = records.messages
          .filter((msg) => msg.runId === input.runId && msg.role === "assistant")
          .map((msg) => msg.text.trim())
          .filter(Boolean)
          .join("\n\n");
        const now = Date.now();
        if (run.status === "completed") {
          const summary = assistantReply || "后台任务已执行完成。";
          yield* sql`
            UPDATE xtwork_leader_tasks
            SET status = 'done',
                outcome_kind = 'completed',
                result_summary = ${summary},
                blocked_reason = NULL,
                waiting_reason = NULL,
                revision = revision + 1,
                updated_at = ${now},
                completed_at = ${now}
            WHERE id = ${input.taskId} AND status = 'in_progress' AND run_id = ${input.runId}
          `;
          yield* syncTodoBestEffort(refreshed.todoItemId, "done", "completed", summary);
        } else {
          const reason =
            run.status === "interrupted" || run.status === "cancelled"
              ? "后台执行已中止，请补充说明或点击唤醒重试。"
              : "后台执行遇到错误，请查看任务对话详情后唤醒重试。";
          yield* sql`
            UPDATE xtwork_leader_tasks
            SET status = 'blocked',
                outcome_kind = 'failed',
                blocked_reason = ${reason},
                waiting_reason = NULL,
                result_summary = COALESCE(${assistantReply || null}, result_summary),
                revision = revision + 1,
                updated_at = ${now}
            WHERE id = ${input.taskId} AND status = 'in_progress' AND run_id = ${input.runId}
          `;
          yield* syncTodoBestEffort(refreshed.todoItemId, "blocked", "failed", reason);
        }
        return;
      }
      yield* Effect.sleep(`${pollIntervalMs} millis`);
    }

    const now = Date.now();
    const timedOut = yield* getTask(input.taskId);
    if (timedOut && timedOut.status === "in_progress" && timedOut.runId === input.runId) {
      const reason = "后台执行超时，请检查执行对话后决定是否唤醒继续。";
      yield* sql`
        UPDATE xtwork_leader_tasks
        SET status = 'blocked',
            outcome_kind = 'failed',
            blocked_reason = ${reason},
            waiting_reason = NULL,
            revision = revision + 1,
            updated_at = ${now}
        WHERE id = ${input.taskId} AND status = 'in_progress' AND run_id = ${input.runId}
      `;
      yield* syncTodoBestEffort(timedOut.todoItemId, "blocked", "failed", reason);
    }
  });

  const executeSingleTask = Effect.fnUntraced(function* (task: LeaderTaskRecord) {
    if (!deps.orchestrator) {
      const now = Date.now();
      yield* sql`
        UPDATE xtwork_leader_tasks
        SET status = 'blocked',
            outcome_kind = 'failed',
            blocked_reason = ${"对话编排服务暂不可用，请稍后唤醒重试。"},
            revision = revision + 1,
            updated_at = ${now}
        WHERE id = ${task.id} AND status = 'in_progress'
      `;
      return;
    }
    const orchestrator = deps.orchestrator;
    const isWakeup = Boolean(task.threadId);
    let targetThreadId: ThreadId;

    if (task.threadId) {
      const shell = yield* orchestrator
        .getThreadShell(ThreadId.make(task.threadId))
        .pipe(Effect.orElseSucceed(() => null));
      if (shell && shell.deletedAt === null && shell.archivedAt === null) {
        targetThreadId = ThreadId.make(task.threadId);
      } else {
        targetThreadId = ThreadId.make(`xtwork-task-${task.id}-${task.attemptCount}`);
      }
    } else {
      targetThreadId = ThreadId.make(`xtwork-task-${task.id}-${task.attemptCount}`);
    }

    const existingShell = yield* orchestrator
      .getThreadShell(targetThreadId)
      .pipe(Effect.orElseSucceed(() => null));

    const ownerLeader =
      deps.leaders.getLeaderSync(task.leaderId) ??
      (yield* deps.leaders.getLeader(task.leaderId).pipe(Effect.orElseSucceed(() => undefined)));
    const modelSelection = yield* resolveServerModelSelection({
      requireBuiltInPi: false,
      allowAuthenticatedCompanyFallback: true,
      allowUnverifiedFallbackWithoutRegistry: true,
      targetThreadId,
      targetThreadModelSelection:
        existingShell && existingShell.deletedAt === null && existingShell.archivedAt === null
          ? existingShell.modelSelection
          : undefined,
      leader: ownerLeader,
      projectId: task.projectId,
      orchestrator,
      projects: deps.projects,
      serverSettings: deps.serverSettings,
      providerRegistry: deps.providerRegistry,
    });
    if (modelSelection === null) {
      const now = Date.now();
      const reason = noAvailableModelErrorMessage(false);
      yield* sql`
        UPDATE xtwork_leader_tasks
        SET status = 'blocked',
            outcome_kind = 'failed',
            blocked_reason = ${reason},
            revision = revision + 1,
            updated_at = ${now}
        WHERE id = ${task.id} AND status = 'in_progress'
      `;
      yield* syncTodoBestEffort(task.todoItemId, "blocked", "failed", reason);
      return;
    }

    if (!existingShell) {
      let projectId: ProjectId;
      if (task.projectId) {
        projectId = ProjectId.make(task.projectId);
      } else if (deps.projects) {
        const scratch = yield* deps.projects.ensureScratchProject;
        projectId = scratch.projectId;
      } else {
        projectId = ProjectId.make("proj-scratch");
      }
      const created = yield* orchestrator
        .dispatch({
          type: "thread.create",
          commandId: CommandId.make(`leader-task-thread:${task.id}:${task.attemptCount}`),
          threadId: targetThreadId,
          projectId,
          title: `任务 · ${task.title}`,
          modelSelection,
          worktreePath: null,
          branch: null,
          runtimeMode: "approval-required",
          interactionMode: "default",
          createdBy: "user",
          creationSource: "server",
        })
        .pipe(Effect.result);
      if (created._tag === "Failure") {
        const now = Date.now();
        yield* sql`
          UPDATE xtwork_leader_tasks
          SET status = 'blocked',
              outcome_kind = 'failed',
              blocked_reason = ${created.failure instanceof Error ? created.failure.message : "无法创建任务执行对话。"},
              revision = revision + 1,
              updated_at = ${now}
          WHERE id = ${task.id} AND status = 'in_progress'
        `;
        return;
      }
    }

    yield* sql`
      UPDATE xtwork_leader_tasks
      SET thread_id = ${targetThreadId}, revision = revision + 1, updated_at = ${Date.now()}
      WHERE id = ${task.id}
    `;
    syncTaskBindingCache({
      id: task.id,
      leaderId: task.leaderId,
      threadId: targetThreadId,
      originLeaderId: task.originLeaderId,
      originThreadId: task.originThreadId,
      workspaceMode: task.workspaceMode,
    });

    const fromLeader = task.handoffFromLeaderId
      ? deps.leaders.getLeaderSync(task.handoffFromLeaderId)
      : undefined;
    const promptText = buildTaskExecutionPrompt({
      task,
      isWakeup,
      ...(fromLeader?.name !== undefined ? { fromLeaderName: fromLeader.name } : {}),
    });
    const messageId = MessageId.make(`xtwork-task:${task.id}:${task.attemptCount}`);
    const commandId = CommandId.make(`xtwork-task-run:${task.id}:${task.attemptCount}:${randomUUID().slice(0, 6)}`);
    const dispatched = yield* orchestrator
      .dispatch({
        type: "message.dispatch",
        commandId,
        threadId: targetThreadId,
        messageId,
        text: promptText,
        attachments: [],
        modelSelection,
        createdBy: "user",
        creationSource: "server",
        dispatchMode: { type: "queue_after_active" },
      })
      .pipe(Effect.result);

    if (dispatched._tag === "Failure") {
      const now = Date.now();
      const reason =
        dispatched.failure instanceof Error ? dispatched.failure.message : String(dispatched.failure);
      yield* sql`
        UPDATE xtwork_leader_tasks
        SET status = 'blocked',
            outcome_kind = 'failed',
            blocked_reason = ${reason},
            revision = revision + 1,
            updated_at = ${now}
        WHERE id = ${task.id} AND status = 'in_progress'
      `;
      yield* syncTodoBestEffort(task.todoItemId, "blocked", "failed", reason);
      return;
    }

    const createdRun = dispatched.success.storedEvents.find(
      ({ event }) => event.type === "run.created",
    )?.event;
    let runId = createdRun?.type === "run.created" ? createdRun.payload.id : undefined;
    if (!runId) {
      const { messages } = yield* orchestrator
        .getThreadRecords(targetThreadId, ["messages"], { messageIds: [messageId] })
        .pipe(Effect.orElseSucceed(() => ({ messages: [] })));
      const fallbackRunId = messages[0]?.runId;
      const records = yield* orchestrator
        .getThreadRecords(targetThreadId, ["runs"], {
          runIds: fallbackRunId == null ? [] : [fallbackRunId],
        })
        .pipe(Effect.orElseSucceed(() => ({ runs: [] })));
      runId = records.runs.find((r) => r.userMessageId === messageId)?.id;
    }
    if (!runId) {
      const now = Date.now();
      yield* sql`
        UPDATE xtwork_leader_tasks
        SET status = 'blocked',
            outcome_kind = 'failed',
            blocked_reason = ${"未能确认后台任务回合启动，请点击唤醒重试。"},
            revision = revision + 1,
            updated_at = ${now}
        WHERE id = ${task.id} AND status = 'in_progress'
      `;
      return;
    }

    yield* sql`
      UPDATE xtwork_leader_tasks
      SET run_id = ${runId}, revision = revision + 1, updated_at = ${Date.now()}
      WHERE id = ${task.id}
    `;
    yield* waitAndSettleTaskRun({
      taskId: task.id,
      leaderId: task.leaderId,
      threadId: targetThreadId,
      runId,
      orchestrator,
    });
  });

  const drainLeaderQueue = Effect.fnUntraced(function* (leaderId: string) {
    yield* semaphoreForLeader(leaderId).withPermit(
      Effect.gen(function* () {
        while (true) {
          const leader = yield* deps.leaders.getLeader(leaderId);
          if (!leader || leader.status !== "active") {
            return;
          }
          const claimed = yield* sql.withTransaction(
            Effect.gen(function* () {
              const [nextRow] = yield* sql<TaskRow>`
                SELECT ${selectCols}
                FROM xtwork_leader_tasks
                WHERE leader_id = ${leaderId} AND status = 'queued' AND origin_thread_id IS NULL
                ORDER BY created_at ASC, id ASC
                LIMIT 1
              `;
              if (!nextRow) return undefined;
              const now = Date.now();
              if (Number(nextRow.attemptCount) >= Number(nextRow.maxAttempts)) {
                yield* sql`
                  UPDATE xtwork_leader_tasks
                  SET status = 'blocked',
                      outcome_kind = 'failed',
                      blocked_reason = ${`已达到最大自动执行次数（${nextRow.maxAttempts} 次），请人工确认后再唤醒。`},
                      revision = revision + 1,
                      updated_at = ${now}
                  WHERE id = ${nextRow.id}
                `;
                return null;
              }
              const [updated] = yield* sql<TaskRow>`
                UPDATE xtwork_leader_tasks
                SET status = 'in_progress',
                    attempt_count = attempt_count + 1,
                    started_at = COALESCE(started_at, ${now}),
                    revision = revision + 1,
                    updated_at = ${now}
                WHERE id = ${nextRow.id} AND status = 'queued' AND origin_thread_id IS NULL
                RETURNING ${selectCols}
              `;
              return updated ? hydrateRow(updated) : undefined;
            }),
          );
          if (claimed === undefined) return;
          if (claimed === null) continue;
          syncTaskBindingCache(claimed);
          yield* executeSingleTask(claimed);
        }
      }),
    );
  });

  const kickLeader = (leaderId: string) =>
    Effect.forkDetach(drainLeaderQueue(leaderId).pipe(Effect.ignore)).pipe(Effect.asVoid);

  const enqueueTask = Effect.fnUntraced(function* (input: {
    readonly leaderId: string;
    readonly title: string;
    readonly description?: string;
    readonly todoItemId?: string | null;
    readonly projectId?: string | null;
    readonly tags?: readonly string[];
    readonly maxAttempts?: number;
    readonly autoStart?: boolean;
    readonly executeInline?: boolean;
  }) {
    const title = input.title.trim();
    if (!title || title.length > LEADER_TASK_MAX_TITLE_CHARS) {
      return yield* new ImError({
        message: `任务标题需为 1 到 ${LEADER_TASK_MAX_TITLE_CHARS} 个字符。`,
        code: "INVALID_TASK_TITLE",
      });
    }
    const description = (input.description ?? "").trim();
    if (description.length > LEADER_TASK_MAX_DESC_CHARS) {
      return yield* new ImError({
        message: `任务说明不能超过 ${LEADER_TASK_MAX_DESC_CHARS} 个字符。`,
        code: "TASK_DESC_TOO_LONG",
      });
    }
    const leader = yield* deps.leaders.getLeader(input.leaderId);
    if (!leader || leader.status === "archived") {
      return yield* new ImError({ message: "找不到对应的领航员。", code: "LEADER_NOT_FOUND" });
    }
    const todoItemId =
      typeof input.todoItemId === "string" && input.todoItemId.trim().length > 0
        ? input.todoItemId.trim()
        : null;
    const projectId =
      typeof input.projectId === "string" && input.projectId.trim().length > 0
        ? input.projectId.trim()
        : null;
    const tags = sanitizeTaskTags(input.tags ?? (todoItemId ? ["todo"] : []));
    const maxAttempts =
      typeof input.maxAttempts === "number" && Number.isInteger(input.maxAttempts) && input.maxAttempts > 0
        ? Math.min(input.maxAttempts, 20)
        : LEADER_TASK_DEFAULT_MAX_ATTEMPTS;

    const result = yield* sql.withTransaction(
      Effect.gen(function* () {
        if (todoItemId) {
          const [existingActive] = yield* sql<TaskRow>`
            SELECT ${selectCols}
            FROM xtwork_leader_tasks
            WHERE todo_item_id = ${todoItemId}
              AND status IN ('queued', 'in_progress', 'blocked')
            ORDER BY updated_at DESC
            LIMIT 1
          `;
          if (existingActive) {
            return { task: hydrateRow(existingActive), deduped: true as const };
          }
        }
        const id = `task-${randomUUID().slice(0, 12)}`;
        const now = Date.now();
        const [inserted] = yield* sql<TaskRow>`
          INSERT INTO xtwork_leader_tasks (
            id, leader_id, todo_item_id, title, description, project_id, status, tags_json,
            blocked_reason, result_summary, handoff_note, handoff_from_leader_id,
            thread_id, run_id, attempt_count, max_attempts, created_at, updated_at, started_at, completed_at
          ) VALUES (
            ${id}, ${leader.id}, ${todoItemId}, ${title}, ${description}, ${projectId}, ${"queued"},
            ${JSON.stringify(tags)}, ${null}, ${null}, ${null}, ${null},
            ${null}, ${null}, ${0}, ${maxAttempts}, ${now}, ${now}, ${null}, ${null}
          )
          RETURNING ${selectCols}
        `;
        return { task: hydrateRow(inserted!), deduped: false as const };
      }),
    );

    syncTaskBindingCache(result.task);
    if (!result.deduped && input.executeInline) {
      yield* drainLeaderQueue(leader.id);
      const finalTask = (yield* getTask(result.task.id)) ?? result.task;
      return { task: finalTask, deduped: false as const };
    }
    if (!result.deduped && input.autoStart !== false && leader.status === "active") {
      yield* kickLeader(leader.id);
    }
    return result;
  });

  const updateTask = Effect.fnUntraced(function* (input: {
    readonly taskId: string;
    readonly actor: "user" | "bot";
    readonly callerLeaderId?: string;
    readonly callerRunId?: string;
    readonly status?: LeaderTaskStatus;
    readonly outcomeKind?: OutcomeKind;
    readonly blockedReason?: string | null;
    readonly resultSummary?: string | null;
    readonly deliverables?: readonly Deliverable[];
    readonly tags?: readonly string[];
    readonly addTags?: readonly string[];
  }) {
    const existing = yield* getTask(input.taskId);
    if (!existing) {
      return yield* new ImError({ message: "找不到对应的后台任务。", code: "TASK_NOT_FOUND" });
    }
    if (existing.originThreadId !== null && input.actor !== "bot") {
      return yield* new ImError({
        message: "工作线程状态由真实线程执行同步，不可通过旧版任务面板直接改写。",
        code: "WORK_THREAD_UPDATE_FORBIDDEN",
      });
    }
    if (input.actor === "bot" && input.callerLeaderId && existing.leaderId !== input.callerLeaderId) {
      return yield* new ImError({ message: "无权修改其他领航员的任务。", code: "TASK_FORBIDDEN" });
    }

    const isWorkThreadBotUpdate = input.actor === "bot" && existing.originThreadId !== null;
    if (isWorkThreadBotUpdate) {
      if (!input.callerRunId || !existing.runId || input.callerRunId !== existing.runId) {
        return yield* new ImError({
          message: "工作线程仅可在当前活跃运行中更新自身绑定任务。",
          code: "TASK_RUN_MISMATCH",
        });
      }
      const callerRunId = input.callerRunId;
      const updated = yield* sql.withTransaction(
        Effect.gen(function* () {
          const [currentRow] = yield* sql<TaskRow>`
            SELECT ${selectCols}
            FROM xtwork_leader_tasks
            WHERE id = ${existing.id} AND run_id = ${callerRunId}
            LIMIT 1
          `;
          if (!currentRow) {
            return yield* new ImError({
              message: "任务运行已变更，无法写入过期的状态更新。",
              code: "TASK_RUN_MISMATCH",
            });
          }
          const current = hydrateRow(currentRow);
          const [prevMeta] = yield* sql<{
            readonly outcomeKind: string | null;
            readonly resultSummary: string | null;
            readonly blockedReason: string | null;
            readonly deliverablesJson: string;
          }>`
            SELECT outcome_kind AS "outcomeKind",
                   result_summary AS "resultSummary",
                   blocked_reason AS "blockedReason",
                   deliverables_json AS "deliverablesJson"
            FROM xtwork_leader_task_run_meta
            WHERE task_id = ${current.id} AND run_id = ${callerRunId}
            LIMIT 1
          `;
          const baseOutcome = prevMeta
            ? normalizeOutcomeKind(prevMeta.outcomeKind)
            : current.outcomeKind;
          const baseBlockedReason = prevMeta ? prevMeta.blockedReason : current.blockedReason;
          const baseResultSummary = prevMeta ? prevMeta.resultSummary : current.resultSummary;
          const baseDeliverables = prevMeta
            ? parseDeliverablesJson(prevMeta.deliverablesJson)
            : current.deliverables;

          const nextOutcome: OutcomeKind | null =
            input.outcomeKind !== undefined
              ? input.outcomeKind
              : input.status === "done"
                ? "completed"
                : input.status === "blocked"
                  ? "needs_user"
                  : baseOutcome;
          const blockedReason =
            nextOutcome === "needs_user" || input.status === "blocked"
              ? (input.blockedReason ?? baseBlockedReason ?? "").trim()
              : input.blockedReason !== undefined
                ? (input.blockedReason ?? "").trim() || null
                : nextOutcome === "completed"
                  ? null
                  : baseBlockedReason;
          if ((nextOutcome === "needs_user" || input.status === "blocked") && !blockedReason) {
            return yield* new ImError({
              message: "将任务标记为需要用户确认时必须写明具体问题或原因。",
              code: "BLOCKED_REASON_REQUIRED",
            });
          }
          const resultSummary =
            input.resultSummary !== undefined
              ? (input.resultSummary ?? "").trim() || null
              : baseResultSummary;
          const nextDeliverables =
            input.deliverables !== undefined ? input.deliverables : baseDeliverables;
          const nextTags =
            input.tags !== undefined
              ? sanitizeTaskTags(input.tags)
              : input.addTags !== undefined
                ? mergeTaskTags(current.tags, input.addTags)
                : current.tags;
          const deliverablesJson = JSON.stringify(nextDeliverables);
          const now = Date.now();
          yield* sql`
            INSERT INTO xtwork_leader_task_run_meta (
              task_id, run_id, outcome_kind, result_summary, blocked_reason, deliverables_json, updated_at
            )
            VALUES (
              ${current.id}, ${callerRunId}, ${nextOutcome}, ${resultSummary},
              ${blockedReason}, ${deliverablesJson}, ${now}
            )
            ON CONFLICT(task_id, run_id) DO UPDATE SET
              outcome_kind = excluded.outcome_kind,
              result_summary = excluded.result_summary,
              blocked_reason = excluded.blocked_reason,
              deliverables_json = excluded.deliverables_json,
              updated_at = excluded.updated_at
          `;
          const [updatedRow] = yield* sql<TaskRow>`
            UPDATE xtwork_leader_tasks
            SET outcome_kind = ${nextOutcome},
                tags_json = ${JSON.stringify(nextTags)},
                blocked_reason = ${blockedReason},
                result_summary = ${resultSummary},
                deliverables_json = ${deliverablesJson},
                revision = revision + 1,
                updated_at = ${now}
            WHERE id = ${current.id} AND run_id = ${callerRunId}
            RETURNING ${selectCols}
          `;
          if (!updatedRow) {
            return yield* new ImError({
              message: "任务运行已变更，无法写入过期的状态更新。",
              code: "TASK_RUN_MISMATCH",
            });
          }
          return hydrateRow(updatedRow);
        }),
      );
      syncTaskBindingCache(updated);
      if (deps.onTaskMutated) {
        yield* deps.onTaskMutated(updated.id).pipe(Effect.ignore);
      }
      return updated;
    }

    const nextStatus = input.status ?? existing.status;
    if (!canTransitionTaskStatus(existing.status, nextStatus)) {
      return yield* new ImError({
        message: `任务不能从 ${existing.status} 状态直接变更为 ${nextStatus}。`,
        code: "INVALID_TASK_TRANSITION",
      });
    }
    const blockedReason =
      nextStatus === "blocked"
        ? (input.blockedReason ?? existing.blockedReason ?? "").trim()
        : null;
    if (nextStatus === "blocked" && !blockedReason) {
      return yield* new ImError({
        message: "将任务标记为阻塞时必须写明需要用户确认的问题或原因。",
        code: "BLOCKED_REASON_REQUIRED",
      });
    }
    const nextOutcome: OutcomeKind | null =
      input.outcomeKind !== undefined
        ? input.outcomeKind
        : nextStatus === "done"
          ? "completed"
          : nextStatus === "cancelled"
            ? "stopped"
            : nextStatus === "blocked"
              ? existing.outcomeKind ?? "needs_user"
              : null;
    const resultSummary =
      input.resultSummary !== undefined
        ? (input.resultSummary ?? "").trim() || null
        : existing.resultSummary;
    const nextDeliverables = input.deliverables !== undefined ? input.deliverables : existing.deliverables;
    const nextTags =
      input.tags !== undefined
        ? sanitizeTaskTags(input.tags)
        : input.addTags !== undefined
          ? mergeTaskTags(existing.tags, input.addTags)
          : existing.tags;
    const now = Date.now();
    const completedAt = isTerminalTaskStatus(nextStatus)
      ? (existing.completedAt ?? now)
      : null;

    const [updatedRow] = yield* sql<TaskRow>`
      UPDATE xtwork_leader_tasks
      SET status = ${nextStatus},
          outcome_kind = ${nextOutcome},
          tags_json = ${JSON.stringify(nextTags)},
          blocked_reason = ${blockedReason},
          result_summary = ${resultSummary},
          deliverables_json = ${JSON.stringify(nextDeliverables)},
          revision = revision + 1,
          updated_at = ${now},
          completed_at = ${completedAt}
      WHERE id = ${existing.id}
      RETURNING ${selectCols}
    `;
    const updated = hydrateRow(updatedRow!);
    syncTaskBindingCache(updated);
    if (nextStatus === "done" || nextStatus === "blocked") {
      yield* syncTodoBestEffort(
        updated.todoItemId,
        nextStatus,
        updated.outcomeKind,
        nextStatus === "done" ? updated.resultSummary : updated.blockedReason,
      );
    }
    return updated;
  });

  const handoffTask = Effect.fnUntraced(function* (input: {
    readonly taskId: string;
    readonly toLeaderId: string;
    readonly actor: "user" | "bot";
    readonly callerLeaderId?: string;
    readonly note?: string;
    readonly addTags?: readonly string[];
    readonly autoStart?: boolean;
    readonly executeInline?: boolean;
  }) {
    const existing = yield* getTask(input.taskId);
    if (!existing) {
      return yield* new ImError({ message: "找不到对应的后台任务。", code: "TASK_NOT_FOUND" });
    }
    if (existing.originThreadId !== null) {
      return yield* new ImError({
        message: "工作线程不支持旧版转交，请在总主管处重新派单。",
        code: "WORK_THREAD_HANDOFF_FORBIDDEN",
      });
    }
    if (input.actor === "bot" && input.callerLeaderId && existing.leaderId !== input.callerLeaderId) {
      return yield* new ImError({ message: "无权转交其他领航员的任务。", code: "TASK_FORBIDDEN" });
    }
    if (isTerminalTaskStatus(existing.status)) {
      return yield* new ImError({ message: "已结束的任务不可转交。", code: "INVALID_TASK_TRANSITION" });
    }
    const targetLeader = yield* deps.leaders.getLeader(input.toLeaderId);
    if (!targetLeader || targetLeader.status === "archived") {
      return yield* new ImError({ message: "目标领航员不存在或已归档。", code: "LEADER_NOT_FOUND" });
    }
    if (targetLeader.id === existing.leaderId) {
      return yield* new ImError({ message: "任务当前已归属该领航员，无需重复转交。", code: "SAME_LEADER_HANDOFF" });
    }
    const fromLeader = deps.leaders.getLeaderSync(existing.leaderId);
    const handoffTag = `handoff:${fromLeader?.name ?? existing.leaderId}`;
    const nextTags = mergeTaskTags(existing.tags, [handoffTag, ...(input.addTags ?? [])]);
    const handoffNote = (input.note ?? "").trim() || `由「${fromLeader?.name ?? existing.leaderId}」转交处理。`;
    const now = Date.now();
    const [updatedRow] = yield* sql<TaskRow>`
      UPDATE xtwork_leader_tasks
      SET leader_id = ${targetLeader.id},
          status = 'queued',
          tags_json = ${JSON.stringify(nextTags)},
          blocked_reason = NULL,
          handoff_from_leader_id = ${existing.leaderId},
          handoff_note = ${handoffNote},
          thread_id = NULL,
          run_id = NULL,
          revision = revision + 1,
          updated_at = ${now},
          completed_at = NULL
      WHERE id = ${existing.id}
      RETURNING ${selectCols}
    `;
    const handed = hydrateRow(updatedRow!);
    if (existing.threadId) {
      taskBindingByThread.delete(existing.threadId);
    }
    if (input.executeInline && targetLeader.status === "active") {
      yield* drainLeaderQueue(targetLeader.id);
      return (yield* getTask(handed.id)) ?? handed;
    }
    if (input.autoStart !== false && targetLeader.status === "active") {
      yield* kickLeader(targetLeader.id);
    }
    return handed;
  });

  const wakeTask = Effect.fnUntraced(function* (input: {
    readonly taskId: string;
    readonly replyText?: string;
    readonly addTags?: readonly string[];
    readonly autoStart?: boolean;
    readonly executeInline?: boolean;
  }) {
    const existing = yield* getTask(input.taskId);
    if (!existing) {
      return yield* new ImError({ message: "找不到对应的后台任务。", code: "TASK_NOT_FOUND" });
    }
    if (existing.originThreadId !== null) {
      return yield* new ImError({
        message: "工作线程不支持旧版唤醒操作，请在总主管对话中继续任务。",
        code: "WORK_THREAD_WAKE_FORBIDDEN",
      });
    }
    if (existing.status !== "blocked") {
      return yield* new ImError({
        message: "仅处于阻塞状态的任务可执行唤醒。",
        code: "TASK_NOT_BLOCKED",
      });
    }
    const leader = yield* deps.leaders.getLeader(existing.leaderId);
    if (!leader || leader.status === "archived") {
      return yield* new ImError({ message: "所属领航员不可用，请先转交给其他领航员。", code: "LEADER_NOT_FOUND" });
    }
    const reply = (input.replyText ?? "").trim() || "请继续执行当前任务。";
    const nextTags = input.addTags ? mergeTaskTags(existing.tags, input.addTags) : existing.tags;
    const nextMaxAttempts = Math.max(existing.maxAttempts, existing.attemptCount + 2);
    const now = Date.now();
    const [updatedRow] = yield* sql<TaskRow>`
      UPDATE xtwork_leader_tasks
      SET status = 'queued',
          outcome_kind = NULL,
          waiting_reason = NULL,
          tags_json = ${JSON.stringify(nextTags)},
          blocked_reason = NULL,
          handoff_note = ${reply},
          max_attempts = ${nextMaxAttempts},
          revision = revision + 1,
          updated_at = ${now},
          completed_at = NULL
      WHERE id = ${existing.id} AND status = 'blocked'
      RETURNING ${selectCols}
    `;
    if (!updatedRow) {
      return yield* new ImError({ message: "任务状态已变化，无法唤醒。", code: "TASK_NOT_BLOCKED" });
    }
    const woken = hydrateRow(updatedRow);
    syncTaskBindingCache(woken);
    if (input.executeInline && leader.status === "active") {
      yield* drainLeaderQueue(leader.id);
      return (yield* getTask(woken.id)) ?? woken;
    }
    if (input.autoStart !== false && leader.status === "active") {
      yield* kickLeader(leader.id);
    }
    return woken;
  });

  const cancelTask = Effect.fnUntraced(function* (taskId: string) {
    const existing = yield* getTask(taskId);
    if (!existing) {
      return yield* new ImError({ message: "找不到对应的后台任务。", code: "TASK_NOT_FOUND" });
    }
    if (existing.status === "cancelled" || existing.status === "done") {
      return existing;
    }
    if (existing.originThreadId !== null) {
      if (!deps.onStopWorkThread) {
        return yield* new ImError({
          message: "工作线程停止必须经过调度器确认，当前调度服务暂不可用。",
          code: "WORK_THREAD_SCHEDULER_UNAVAILABLE",
        });
      }
      yield* deps.onStopWorkThread(existing.id);
      const latest = (yield* getTask(existing.id)) ?? existing;
      syncTaskBindingCache(latest);
      return latest;
    }
    const now = Date.now();
    const [updatedRow] = yield* sql<TaskRow>`
      UPDATE xtwork_leader_tasks
      SET status = 'cancelled',
          outcome_kind = 'stopped',
          waiting_reason = NULL,
          blocked_reason = NULL,
          revision = revision + 1,
          updated_at = ${now},
          completed_at = ${now}
      WHERE id = ${existing.id}
      RETURNING ${selectCols}
    `;
    if (deps.orchestrator && existing.threadId && existing.runId) {
      yield* deps.orchestrator
        .dispatch({
          type: "run.interrupt",
          threadId: ThreadId.make(existing.threadId),
          runId: RunId.make(existing.runId),
          commandId: CommandId.make(`leader-task-cancel:${existing.id}:${now}`),
          reason: "Owner cancelled background Navigator task.",
        })
        .pipe(Effect.ignore);
    }
    const cancelled = hydrateRow(updatedRow!);
    syncTaskBindingCache(cancelled);
    return cancelled;
  });

  const reconcileStaleTasks = Effect.fnUntraced(function* () {
    const stale = yield* sql<TaskRow>`
      SELECT ${selectCols}
      FROM xtwork_leader_tasks
      WHERE status = 'in_progress' AND origin_thread_id IS NULL
    `;
    for (const row of stale) {
      const task = hydrateRow(row);
      if (deps.orchestrator && task.threadId && task.runId) {
        const records = yield* deps.orchestrator
          .getThreadRecords(ThreadId.make(task.threadId), ["runs", "messages"], {
            runIds: [RunId.make(task.runId)],
            messageRunIds: [RunId.make(task.runId)],
            messageRoles: ["assistant"],
          })
          .pipe(Effect.orElseSucceed(() => ({ runs: [], messages: [] })));
        const run = records.runs.find((candidate) => candidate.id === task.runId);
        if (run && isTerminal(run.status)) {
          const assistantReply = records.messages
            .filter((msg) => msg.runId === run.id && msg.role === "assistant")
            .map((msg) => msg.text.trim())
            .filter(Boolean)
            .join("\n\n");
          const now = Date.now();
          if (run.status === "completed") {
            yield* sql`
              UPDATE xtwork_leader_tasks
              SET status = 'done',
                  outcome_kind = 'completed',
                  result_summary = ${assistantReply || "后台任务已执行完成。"},
                  blocked_reason = NULL,
                  waiting_reason = NULL,
                  revision = revision + 1,
                  updated_at = ${now},
                  completed_at = ${now}
              WHERE id = ${task.id} AND status = 'in_progress'
            `;
            yield* syncTodoBestEffort(task.todoItemId, "done", "completed", assistantReply);
          } else {
            yield* sql`
              UPDATE xtwork_leader_tasks
              SET status = 'blocked',
                  outcome_kind = 'failed',
                  blocked_reason = ${"服务重启前任务未能正常完成，请检查后唤醒重试。"},
                  waiting_reason = NULL,
                  revision = revision + 1,
                  updated_at = ${now}
              WHERE id = ${task.id} AND status = 'in_progress'
            `;
          }
          continue;
        }
        if (run && (activeStatuses as readonly string[]).includes(run.status)) {
          yield* Effect.forkDetach(
            waitAndSettleTaskRun({
              taskId: task.id,
              leaderId: task.leaderId,
              threadId: ThreadId.make(task.threadId),
              runId: run.id,
              orchestrator: deps.orchestrator,
            }).pipe(Effect.ignore),
          );
          continue;
        }
      }
      yield* sql`
        UPDATE xtwork_leader_tasks
        SET status = 'blocked',
            outcome_kind = 'failed',
            blocked_reason = ${"服务重启中断了后台执行，请确认后点击唤醒重试。"},
            waiting_reason = NULL,
            revision = revision + 1,
            updated_at = ${Date.now()}
        WHERE id = ${task.id} AND status = 'in_progress'
      `;
    }

    const queuedLeaders = yield* sql<{ readonly leaderId: string }>`
      SELECT DISTINCT leader_id AS "leaderId"
      FROM xtwork_leader_tasks
      WHERE status = 'queued' AND origin_thread_id IS NULL
    `;
    for (const row of queuedLeaders) {
      yield* kickLeader(row.leaderId);
    }
  });

  return {
    getTask,
    getTaskByThreadId,
    getTasksByDispatchGroup,
    listTasks,
    summarizeLeaderTasks,
    enqueueTask,
    updateTask,
    handoffTask,
    wakeTask,
    cancelTask,
    kickLeader,
    drainLeaderQueue,
    reconcileStaleTasks,
    isLeaderTaskThreadSync,
    getTaskBindingByThreadSync,
    registerTaskBindings,
    hydrateRow,
  };
});

export type LeaderTaskQueue = Effect.Success<ReturnType<typeof makeLeaderTaskQueue>>;
export type LeaderTaskQueueService = LeaderTaskQueue;
