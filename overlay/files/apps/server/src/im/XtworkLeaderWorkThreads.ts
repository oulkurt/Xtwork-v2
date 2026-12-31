import {
  CommandId,
  MessageId,
  ProjectId,
  RunId,
  ThreadId,
  type ModelSelection,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts";
import { isOpenArtifactType, isValidArtifactUrl } from "@t3tools/shared/xtworkArtifacts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import { resolveMessageDispatchIntent } from "../orchestration-v2/CommandPolicy.ts";
import type { OrchestratorV2 } from "../orchestration-v2/Orchestrator.ts";
import type { ProjectionStoreV2 } from "../orchestration-v2/ProjectionStore.ts";
import type { ThreadLaunchService, ThreadLaunchWorkspaceStrategy } from "../orchestration-v2/ThreadLaunchService.ts";
import type { ManagedProjectFolders } from "../project/ManagedProjectFolders.ts";
import type { ProjectService } from "../project/ProjectService.ts";
import type { ScratchThreadPromotion } from "../project/ScratchThreadPromotion.ts";
import type { ProviderRegistry } from "../provider/ProviderRegistry.ts";
import type { ServerSettingsService } from "../serverSettings.ts";
import { isRecord } from "./XtworkImBridgeHost.ts";
import { activeStatuses } from "./XtworkImDispatch.ts";
import {
  ImError,
  hashArgs,
  imError,
  isImThread,
  scopedPath,
  type AwarenessScope,
} from "./XtworkImSecurity.ts";
import type { LeaderStore } from "./XtworkLeaderStore.ts";
import {
  NO_AVAILABLE_MODEL_ERROR_CODE,
  noAvailableModelErrorMessage,
  resolveServerModelSelection,
} from "./XtworkModelSelectionResolver.ts";
import {
  LEADER_TASK_MAX_DESC_CHARS,
  LEADER_TASK_MAX_TITLE_CHARS,
  TASK_ROW_COLUMNS_SQL,
  type Deliverable,
  type LeaderTaskQueue,
  type LeaderTaskRecord,
  type LeaderTaskStatus,
  type TaskRow,
  type WorkspaceMode,
} from "./XtworkLeaderTaskQueue.ts";
import { isProactiveBlockingRequestKind } from "./XtworkProactiveNavigator.ts";

function isBlockingRuntimeRequestForCaller(
  kind: unknown,
  callerKind: ContinueTaskCaller["kind"],
): boolean {
  if (!isProactiveBlockingRequestKind(kind)) return false;
  if (callerKind === "desktop") {
    return typeof kind !== "string" || kind.trim() !== "user_input";
  }
  return true;
}

export const MAX_DISPATCH_ITEMS = 10;
export const MAX_DELIVERABLES = 20;
export const MAX_DELIVERABLE_TITLE_CHARS = 200;
export const MAX_DELIVERABLE_PATH_CHARS = 500;
export const MAX_CONTINUE_TEXT_CHARS = 16_000;

export type ContinueTaskCaller =
  | {
      readonly kind: "desktop";
      readonly originThreadId: string;
    }
  | {
      readonly kind: "primary_navigator";
      readonly leaderId: string;
      readonly threadId: string;
    };

export interface ContinueTaskInput {
  readonly taskId: string;
  readonly text: string;
  readonly clientRequestId: string;
  readonly caller: ContinueTaskCaller;
}

export type ContinueDeliveryKind = "steered" | "queued" | "started";

export interface ContinueTaskResult {
  readonly taskId: string;
  readonly threadId: string;
  readonly runId: string | null;
  readonly delivery: ContinueDeliveryKind;
  readonly replayed: boolean;
}

type ContinuationRow = {
  readonly taskId: string;
  readonly clientRequestId: string;
  readonly textHash: string;
  readonly commandId: string;
  readonly messageId: string;
  readonly runId: string | null;
  readonly delivery: string;
  readonly status: string;
  readonly createdAt: number;
};

function isCommandIdConflictError(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 8 && current != null; depth += 1) {
    if (typeof current === "object") {
      const rec = current as { readonly _tag?: unknown; readonly cause?: unknown };
      if (rec._tag === "OrchestratorCommandIdConflictError") return true;
      current = rec.cause;
      continue;
    }
    break;
  }
  return false;
}

export interface PromoteWorkThreadInput {
  readonly taskId: string;
  readonly originThreadId?: string;
}

export interface PromoteWorkThreadResult {
  readonly projectId: string;
  readonly threadId: string;
  readonly task: LeaderTaskRecord;
}

export function deriveContinueDispatchIds(
  taskId: string,
  clientRequestId: string,
): { readonly commandId: CommandId; readonly messageId: MessageId } {
  const digest = hashArgs([taskId, clientRequestId]).slice(0, 24);
  return {
    commandId: CommandId.make(`work-continue-cmd:${digest}`),
    messageId: MessageId.make(`work-continue-msg:${digest}`),
  };
}

export interface WorkThreadOrigin {
  readonly leaderId: string;
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly providerSessionId: string;
}

export interface DispatchWorkItemInput {
  readonly title: string;
  readonly description: string;
  readonly projectId?: string | null;
  readonly assigneeLeaderId?: string;
  readonly workspaceMode?: WorkspaceMode;
}

export interface DispatchGroupInput {
  readonly origin: WorkThreadOrigin;
  readonly clientRequestId: string;
  readonly items: readonly DispatchWorkItemInput[];
}

export interface DispatchGroupTaskSummary {
  readonly taskId: string;
  readonly threadId: string;
  readonly status: LeaderTaskStatus;
  readonly assigneeLeaderId: string;
  readonly projectId: string | null;
  readonly workspaceMode: WorkspaceMode;
}

export interface DispatchGroupResult {
  readonly dispatchGroupId: string;
  readonly replayed: boolean;
  readonly tasks: readonly DispatchGroupTaskSummary[];
}

export interface WorkspaceListResult {
  readonly projects: ReadonlyArray<{ readonly id: string; readonly title: string }>;
  readonly navigators: ReadonlyArray<{ readonly id: string; readonly name: string }>;
  readonly defaultProjectId: string | null;
  readonly noProjectAllowed: boolean;
}

export function scopeAllowsProject(scope: AwarenessScope, projectId: string): boolean {
  if (scope.kind === "none") return false;
  if (scope.kind === "all_local") return true;
  return scope.projectIds.includes(projectId);
}

export function scopeAllowsNoProject(scope: AwarenessScope): boolean {
  return scope.kind === "all_local";
}

export function resolveAuthorizedWorkspaces(input: {
  readonly chiefScope: AwarenessScope;
  readonly assigneeScope: AwarenessScope;
  readonly activeRealProjects: ReadonlyArray<{ readonly id: string; readonly title: string }>;
}): {
  readonly projects: ReadonlyArray<{ readonly id: string; readonly title: string }>;
  readonly allowedProjectIds: ReadonlySet<string>;
  readonly noProjectAllowed: boolean;
} {
  const projects = input.activeRealProjects.filter(
    (project) =>
      scopeAllowsProject(input.chiefScope, project.id) &&
      scopeAllowsProject(input.assigneeScope, project.id),
  );
  const allowedProjectIds = new Set(projects.map((p) => p.id));
  const noProjectAllowed =
    scopeAllowsNoProject(input.chiefScope) && scopeAllowsNoProject(input.assigneeScope);
  return { projects, allowedProjectIds, noProjectAllowed };
}

export function parseRelativeDeliverablePath(raw: unknown): string {
  if (typeof raw !== "string") {
    throw new Error("交付物路径必须为非空字符串。");
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_DELIVERABLE_PATH_CHARS) {
    throw new Error("交付物路径长度无效。");
  }
  if (
    trimmed.includes("\0") ||
    trimmed.startsWith("/") ||
    trimmed.startsWith("\\") ||
    trimmed.startsWith("~") ||
    trimmed.startsWith("@") ||
    /^[a-zA-Z]:/.test(trimmed)
  ) {
    throw new Error("交付物仅接受目标工作目录内的相对路径。");
  }
  const segments = trimmed.split(/[\\/]+/);
  if (segments.some((seg) => seg === "..")) {
    throw new Error("交付物路径不可越出目标工作目录。");
  }
  return trimmed.replaceAll("\\", "/");
}

export function sanitizeDeliverablesInput(raw: unknown): readonly Deliverable[] {
  if (!Array.isArray(raw)) {
    throw new Error("deliverables 必须为数组。");
  }
  if (raw.length > MAX_DELIVERABLES) {
    throw new Error(`交付物数量不能超过 ${MAX_DELIVERABLES} 项。`);
  }
  const out: Deliverable[] = [];
  for (const item of raw) {
    if (!isRecord(item)) {
      throw new Error("每项交付物必须为包含 path 和 title 的对象。");
    }
    const keys = Object.keys(item);
    for (const key of keys) {
      if (key !== "path" && key !== "title" && key !== "artifactUrl" && key !== "artifactType") {
        throw new Error(`交付物包含不支持的字段：${key}`);
      }
    }
    const path = parseRelativeDeliverablePath(item.path);
    const title = typeof item.title === "string" ? item.title.trim() : "";
    if (!title || title.length > MAX_DELIVERABLE_TITLE_CHARS) {
      throw new Error("每项交付物必须提供非空标题。");
    }
    let artifactUrl: string | undefined;
    if (item.artifactUrl !== undefined) {
      if (typeof item.artifactUrl !== "string" || !isValidArtifactUrl(item.artifactUrl)) {
        throw new Error(
          "交付物 artifactUrl 必须为合法的 open-artifacts://artifact/<id> 链接，不接受其他协议或路径。",
        );
      }
      artifactUrl = item.artifactUrl;
    }
    let artifactType: Deliverable["artifactType"];
    if (item.artifactType !== undefined) {
      if (!isOpenArtifactType(item.artifactType)) {
        throw new Error(`交付物 artifactType 不受支持：${String(item.artifactType)}`);
      }
      artifactType = item.artifactType;
    }
    out.push({
      path,
      title,
      ...(artifactUrl !== undefined ? { artifactUrl } : {}),
      ...(artifactType !== undefined ? { artifactType } : {}),
    });
  }
  return out;
}

export function buildWorkThreadPrompt(task: {
  readonly id: string;
  readonly title: string;
  readonly description: string;
  readonly workspaceMode: WorkspaceMode;
}): string {
  const isReadOnly = task.workspaceMode === "read";
  const modeLine = isReadOnly
    ? "Workspace mode: read-only (may: { create: false, modify: false, remove: false }). Inspect files and report findings without modifying workspace files. You may inspect existing Open Artifacts with read-only Artifact actions (list/read/history), but you must not create, modify or remove artifacts or workspace files."
    : "Workspace mode: read-write. Reports, plans, tables, diagrams and every deliverable must be produced as Open Artifacts via the Artifact tool (docs for reports and summaries, data for dashboards and comparisons, whiteboard for architecture diagrams).";
  const deliverableLine = isReadOnly
    ? `- Use navigator__task_update with taskId="${task.id}" to record structured progress, concise resultSummary, relative deliverable paths, and outcomeKind ("completed" when done, or "needs_user" with a specific blockedReason if user input is needed). Report findings through resultSummary rather than creating files.`
    : `- Use navigator__task_update with taskId="${task.id}" to record structured progress, concise resultSummary, deliverables, and outcomeKind ("completed" when done, or "needs_user" with a specific blockedReason if user input is needed). Every deliverable created with the Artifact tool must report its artifactUrl (open-artifacts://artifact/<id>) and artifactType inside the deliverables entries.`;
  return [
    `[Work thread · ${task.id}]`,
    `Title: ${task.title}`,
    `Details:\n${task.description}`,
    modeLine,
    "",
    "Reporting instructions:",
    deliverableLine,
    "- Do not spawn sub-threads or dispatch new work threads.",
  ].join("\n");
}

export const makeLeaderWorkThreads = Effect.fnUntraced(function* (deps: {
  readonly leaders: LeaderStore;
  readonly taskQueue: LeaderTaskQueue;
  readonly orchestrator?: OrchestratorV2["Service"];
  readonly projection?: Pick<ProjectionStoreV2["Service"], "getThreadSnapshot">;
  readonly threadLaunch?: ThreadLaunchService["Service"];
  readonly projects?: ManagedProjectFolders["Service"];
  readonly projectService?: ProjectService["Service"];
  readonly scratchPromotion?: ScratchThreadPromotion["Service"];
  readonly serverSettings?: ServerSettingsService["Service"];
  readonly providerRegistry?: ProviderRegistry["Service"];
  readonly onWorkThreadDispatched?: (input: {
    readonly taskId: string;
    readonly threadId: ThreadId;
    readonly runId: RunId | null;
    readonly workspaceMode: WorkspaceMode;
    readonly userMessageId?: MessageId;
  }) => Effect.Effect<void>;
  readonly onWorkThreadCancelledDuringLaunch?: (input: {
    readonly taskId: string;
    readonly threadId: ThreadId;
    readonly runId: RunId;
    readonly userMessageId?: MessageId;
  }) => Effect.Effect<void>;
  readonly resolveProjectTitle?: (projectId: string | null) => Effect.Effect<string>;
  readonly onLaunchPreFailureInTxn?: (input: {
    readonly task: LeaderTaskRecord;
    readonly launchCommandId: string;
    readonly reason: string;
    readonly projectTitle?: string;
    readonly now: number;
  }) => Effect.Effect<void, ImError>;
  readonly onTasksChanged?: (
    taskIds: readonly string[],
    options?: { readonly wakeReports?: boolean },
  ) => Effect.Effect<void>;
}) {
  const sql = yield* SqlClient.SqlClient;
  const selectCols = sql.unsafe(TASK_ROW_COLUMNS_SQL);
  const groupLocks = new Map<string, Semaphore.Semaphore>();
  const continueLocks = new Map<string, Semaphore.Semaphore>();

  yield* sql
    .withTransaction(
      Effect.gen(function* () {
        yield* sql`
          CREATE TABLE IF NOT EXISTS xtwork_leader_task_continuations (
            task_id TEXT NOT NULL REFERENCES xtwork_leader_tasks(id),
            client_request_id TEXT NOT NULL,
            text_hash TEXT NOT NULL,
            command_id TEXT NOT NULL,
            message_id TEXT NOT NULL,
            run_id TEXT,
            delivery TEXT NOT NULL CHECK(delivery IN ('steered','queued','started')),
            status TEXT NOT NULL DEFAULT 'accepted' CHECK(status IN ('pending','accepted')),
            created_at INTEGER NOT NULL,
            PRIMARY KEY(task_id, client_request_id)
          )
        `;
        const contCols = yield* sql<{ readonly name: string }>`
          PRAGMA table_info(xtwork_leader_task_continuations)
        `;
        if (!contCols.some((c) => c.name === "status")) {
          yield* sql`
            ALTER TABLE xtwork_leader_task_continuations
            ADD COLUMN status TEXT NOT NULL DEFAULT 'accepted' CHECK(status IN ('pending','accepted'))
          `;
        }
      }),
    )
    .pipe(Effect.mapError(imError));

  const lockForGroup = (groupId: string): Semaphore.Semaphore => {
    let sem = groupLocks.get(groupId);
    if (!sem) {
      sem = Semaphore.makeUnsafe(1);
      groupLocks.set(groupId, sem);
    }
    return sem;
  };

  const lockForContinue = (taskId: string): Semaphore.Semaphore => {
    let sem = continueLocks.get(taskId);
    if (!sem) {
      sem = Semaphore.makeUnsafe(1);
      continueLocks.set(taskId, sem);
    }
    return sem;
  };

  const hasTable = (tableName: string): Effect.Effect<boolean> =>
    sql<{ readonly name: string }>`
      SELECT name FROM sqlite_master WHERE type = 'table' AND name = ${tableName} LIMIT 1
    `.pipe(
      Effect.map((rows) => rows.length > 0),
      Effect.orElseSucceed(() => false),
    );

  const hasLeaseTable = (): Effect.Effect<boolean> => hasTable("xtwork_leader_run_leases");
  const hasReportsTable = (): Effect.Effect<boolean> => hasTable("xtwork_leader_task_reports");

  const listActiveRealProjects = Effect.fnUntraced(function* () {
    if (!deps.projectService) {
      return [] as Array<{ readonly id: string; readonly title: string; readonly workspaceRoot: string }>;
    }
    const snapshot = yield* deps.projectService.snapshot.pipe(
      Effect.mapError((cause) => imError(cause)),
    );
    const out: Array<{ readonly id: string; readonly title: string; readonly workspaceRoot: string }> = [];
    for (const project of snapshot.projects) {
      const isScratch = deps.projects
        ? yield* deps.projects.isScratchProject(project.id).pipe(Effect.orElseSucceed(() => false))
        : false;
      if (isScratch) continue;
      out.push({
        id: project.id,
        title: project.title,
        workspaceRoot: project.workspaceRoot,
      });
    }
    return out;
  });

  const listWorkspaces = Effect.fnUntraced(function* (input: {
    readonly chiefLeaderId: string;
    readonly assigneeLeaderId?: string;
  }) {
    const primary = yield* deps.leaders.getPrimaryLeader();
    if (!primary || primary.status === "archived" || primary.id !== input.chiefLeaderId) {
      return yield* new ImError({
        message: "仅当前总主管可查询可用项目与领航员。",
        code: "FORBIDDEN_ORIGIN",
      });
    }
    const assigneeId = input.assigneeLeaderId?.trim() || primary.id;
    const assignee =
      assigneeId === primary.id ? primary : yield* deps.leaders.getLeader(assigneeId);
    if (!assignee || assignee.status === "archived") {
      return yield* new ImError({
        message: "指定的执行领航员不存在或已归档。",
        code: "ASSIGNEE_NOT_FOUND",
      });
    }
    const activeRealProjects = yield* listActiveRealProjects();
    const access = resolveAuthorizedWorkspaces({
      chiefScope: primary.awarenessScope,
      assigneeScope: assignee.awarenessScope,
      activeRealProjects: activeRealProjects.map((p) => ({ id: p.id, title: p.title })),
    });
    const allLeaders = yield* deps.leaders.listLeaders();
    const defaultProjectId =
      assignee.defaultProjectId && access.allowedProjectIds.has(assignee.defaultProjectId)
        ? assignee.defaultProjectId
        : null;
    return {
      projects: access.projects,
      navigators: allLeaders.map((l) => ({ id: l.id, name: l.name })),
      defaultProjectId,
      noProjectAllowed: access.noProjectAllowed,
    } satisfies WorkspaceListResult;
  });

  const resolveTaskWorkspaceRoot = Effect.fnUntraced(function* (task: LeaderTaskRecord) {
    if (!task.threadId || !deps.orchestrator) return undefined;
    const shell = yield* deps.orchestrator
      .getThreadShell(ThreadId.make(task.threadId))
      .pipe(Effect.orElseSucceed(() => null));
    if (!shell) return undefined;
    if (shell.worktreePath) return shell.worktreePath;
    if (deps.projectService) {
      const proj = yield* deps.projectService
        .getById(shell.projectId)
        .pipe(Effect.orElseSucceed(() => Option.none()));
      if (Option.isSome(proj)) return proj.value.workspaceRoot;
    }
    return undefined;
  });

  const validateDeliverablesForTask = Effect.fnUntraced(function* (
    taskId: string,
    rawDeliverables: unknown,
  ) {
    const parsed = yield* Effect.try({
      try: () => sanitizeDeliverablesInput(rawDeliverables),
      catch: (cause) =>
        new ImError({
          message: cause instanceof Error ? cause.message : "交付物参数无效。",
          code: "INVALID_DELIVERABLES",
        }),
    });
    const task = yield* deps.taskQueue.getTask(taskId);
    if (!task) {
      return yield* new ImError({ message: "找不到对应的工作任务。", code: "TASK_NOT_FOUND" });
    }
    const workspaceRoot = yield* resolveTaskWorkspaceRoot(task);
    if (workspaceRoot) {
      for (const item of parsed) {
        yield* Effect.tryPromise({
          try: () => scopedPath(workspaceRoot, item.path),
          catch: () =>
            new ImError({
              message: `交付物路径超出目标工作目录：${item.path}`,
              code: "INVALID_DELIVERABLE_PATH",
            }),
        });
      }
    }
    return parsed;
  });

  const dispatchGroup = Effect.fnUntraced(function* (input: DispatchGroupInput) {
    const { origin } = input;
    if (!origin.leaderId || !origin.threadId || !origin.runId || !origin.providerSessionId) {
      return yield* new ImError({
        message: "缺少已认证的调用者上下文。",
        code: "FORBIDDEN_ORIGIN",
      });
    }
    if (deps.leaders.isProtectedThreadSync(origin.threadId) || isImThread(origin.threadId)) {
      return yield* new ImError({
        message: "受保护的远程对话禁止派发本地工作线程。",
        code: "FORBIDDEN_ORIGIN",
      });
    }
    const originBinding = deps.taskQueue.getTaskBindingByThreadSync(origin.threadId);
    if (originBinding?.isWorkThread) {
      return yield* new ImError({
        message: "工作线程禁止递归派发新的工作线程。",
        code: "RECURSIVE_DISPATCH_FORBIDDEN",
      });
    }
    const primary = yield* deps.leaders.getPrimaryLeader();
    if (
      !primary ||
      primary.status === "archived" ||
      primary.id !== origin.leaderId ||
      primary.pinnedThreadId !== origin.threadId
    ) {
      return yield* new ImError({
        message: "仅本机当前总主管的专属对话允许派发工作线程。",
        code: "FORBIDDEN_ORIGIN",
      });
    }
    if (!deps.orchestrator || !deps.threadLaunch) {
      return yield* new ImError({
        message: "工作线程启动服务暂不可用。",
        code: "WORK_THREAD_SERVICE_UNAVAILABLE",
      });
    }

    const originRecords = yield* deps.orchestrator
      .getThreadRecords(origin.threadId, ["runs"], { runIds: [origin.runId] })
      .pipe(Effect.mapError((cause) => imError(cause)));
    const originRun = originRecords.runs.find((r) => r.id === origin.runId);
    if (!originRun || !(activeStatuses as readonly string[]).includes(originRun.status)) {
      return yield* new ImError({
        message: "派单来源运行不存在或已结束。",
        code: "ORIGIN_RUN_INACTIVE",
      });
    }
    const originRequestMessageId = originRun.userMessageId;
    if (!originRequestMessageId) {
      return yield* new ImError({
        message: "无法解析派单来源请求消息。",
        code: "ORIGIN_MESSAGE_MISSING",
      });
    }

    const cleanRequestId = typeof input.clientRequestId === "string" ? input.clientRequestId.trim() : "";
    if (!cleanRequestId) {
      return yield* new ImError({
        message: "必须提供非空的 clientRequestId。",
        code: "INVALID_REQUEST_ID",
      });
    }
    if (!Array.isArray(input.items) || input.items.length === 0 || input.items.length > MAX_DISPATCH_ITEMS) {
      return yield* new ImError({
        message: `每次派单需包含 1 到 ${MAX_DISPATCH_ITEMS} 项工作任务。`,
        code: "INVALID_DISPATCH_ITEMS",
      });
    }

    const normalizedRawItems: Array<{
      readonly title: string;
      readonly description: string;
      readonly rawProject:
        | { readonly mode: "default" }
        | { readonly mode: "explicit"; readonly value: string | null };
      readonly assigneeLeaderId: string;
      readonly workspaceMode: WorkspaceMode;
    }> = [];

    for (const rawItem of input.items) {
      const title = typeof rawItem.title === "string" ? rawItem.title.trim() : "";
      if (!title || title.length > LEADER_TASK_MAX_TITLE_CHARS) {
        return yield* new ImError({
          message: `任务标题需为 1 到 ${LEADER_TASK_MAX_TITLE_CHARS} 个字符。`,
          code: "INVALID_TASK_TITLE",
        });
      }
      const description = typeof rawItem.description === "string" ? rawItem.description.trim() : "";
      if (!description || description.length > LEADER_TASK_MAX_DESC_CHARS) {
        return yield* new ImError({
          message: `任务说明需为 1 到 ${LEADER_TASK_MAX_DESC_CHARS} 个字符。`,
          code: "INVALID_TASK_DESCRIPTION",
        });
      }
      const workspaceMode: WorkspaceMode = rawItem.workspaceMode ?? "write";
      if (workspaceMode !== "read" && workspaceMode !== "write") {
        return yield* new ImError({
          message: "workspaceMode 仅支持 read 或 write。",
          code: "INVALID_WORKSPACE_MODE",
        });
      }
      const assigneeLeaderId =
        rawItem.assigneeLeaderId !== undefined ? rawItem.assigneeLeaderId.trim() : primary.id;
      if (!assigneeLeaderId) {
        return yield* new ImError({
          message: "执行领航员标识不能为空。",
          code: "ASSIGNEE_NOT_FOUND",
        });
      }
      let rawProject:
        | { readonly mode: "default" }
        | { readonly mode: "explicit"; readonly value: string | null };
      if (rawItem.projectId === undefined) {
        rawProject = { mode: "default" };
      } else if (rawItem.projectId === null) {
        rawProject = { mode: "explicit", value: null };
      } else if (typeof rawItem.projectId === "string") {
        const cleanPid = rawItem.projectId.trim();
        if (!cleanPid) {
          return yield* new ImError({
            message: "项目标识不能为空字符串。",
            code: "INVALID_PROJECT_ID",
          });
        }
        rawProject = { mode: "explicit", value: cleanPid };
      } else {
        return yield* new ImError({
          message: "无效的项目标识类型。",
          code: "INVALID_PROJECT_ID",
        });
      }
      normalizedRawItems.push({
        title,
        description,
        rawProject,
        assigneeLeaderId,
        workspaceMode,
      });
    }

    const dispatchGroupId = `dg-${hashArgs([primary.id, origin.threadId, cleanRequestId]).slice(0, 24)}`;
    const dispatchHash = hashArgs(normalizedRawItems);
    const groupShort = dispatchGroupId.slice(3, 19);

    return yield* lockForGroup(dispatchGroupId).withPermit(
      Effect.gen(function* () {
        const existingBefore = yield* sql<TaskRow>`
          SELECT ${selectCols}
          FROM xtwork_leader_tasks
          WHERE dispatch_group_id = ${dispatchGroupId}
          ORDER BY id ASC
        `;

        let resolvedItems:
          | Array<{
              readonly title: string;
              readonly description: string;
              readonly projectId: string | null;
              readonly assigneeLeaderId: string;
              readonly workspaceMode: WorkspaceMode;
            }>
          | undefined;

        if (existingBefore.length === 0) {
          const activeRealProjects = yield* listActiveRealProjects();
          const realProjectById = new Map(activeRealProjects.map((p) => [p.id, p]));
          resolvedItems = [];
          for (const rawItem of normalizedRawItems) {
            const assignee =
              rawItem.assigneeLeaderId === primary.id
                ? primary
                : yield* deps.leaders.getLeader(rawItem.assigneeLeaderId);
            if (!assignee || assignee.status === "archived") {
              return yield* new ImError({
                message: "指定的执行领航员不存在或已归档。",
                code: "ASSIGNEE_NOT_FOUND",
              });
            }

            const access = resolveAuthorizedWorkspaces({
              chiefScope: primary.awarenessScope,
              assigneeScope: assignee.awarenessScope,
              activeRealProjects: activeRealProjects.map((p) => ({ id: p.id, title: p.title })),
            });

            let resolvedProjectId: string | null;
            if (rawItem.rawProject.mode === "default") {
              if (assignee.defaultProjectId !== null) {
                if (!realProjectById.has(assignee.defaultProjectId)) {
                  return yield* new ImError({
                    message: `执行领航员的默认项目不存在：${assignee.defaultProjectId}`,
                    code: "PROJECT_NOT_FOUND",
                  });
                }
                if (!access.allowedProjectIds.has(assignee.defaultProjectId)) {
                  return yield* new ImError({
                    message: `当前权限不允许访问项目：${assignee.defaultProjectId}`,
                    code: "PROJECT_UNAUTHORIZED",
                  });
                }
                resolvedProjectId = assignee.defaultProjectId;
              } else {
                if (!access.noProjectAllowed) {
                  return yield* new ImError({
                    message: "当前权限范围不允许创建无项目工作线程。",
                    code: "PROJECT_UNAUTHORIZED",
                  });
                }
                resolvedProjectId = null;
              }
            } else if (rawItem.rawProject.value === null) {
              if (!access.noProjectAllowed) {
                return yield* new ImError({
                  message: "当前权限范围不允许创建无项目工作线程。",
                  code: "PROJECT_UNAUTHORIZED",
                });
              }
              resolvedProjectId = null;
            } else {
              const cleanPid = rawItem.rawProject.value;
              if (!realProjectById.has(cleanPid)) {
                return yield* new ImError({
                  message: `找不到指定的活跃项目：${cleanPid}`,
                  code: "PROJECT_NOT_FOUND",
                });
              }
              if (!access.allowedProjectIds.has(cleanPid)) {
                return yield* new ImError({
                  message: `当前权限不允许派单到项目：${cleanPid}`,
                  code: "PROJECT_UNAUTHORIZED",
                });
              }
              resolvedProjectId = cleanPid;
            }

            resolvedItems.push({
              title: rawItem.title,
              description: rawItem.description,
              projectId: resolvedProjectId,
              assigneeLeaderId: assignee.id,
              workspaceMode: rawItem.workspaceMode,
            });
          }
        }

        const persisted = yield* sql.withTransaction(
          Effect.gen(function* () {
            const existingRows = yield* sql<TaskRow>`
              SELECT ${selectCols}
              FROM xtwork_leader_tasks
              WHERE dispatch_group_id = ${dispatchGroupId}
              ORDER BY id ASC
            `;
            if (existingRows.length > 0) {
              const firstHash = existingRows[0]?.dispatchHash ?? null;
              if (existingRows.length !== normalizedRawItems.length || firstHash !== dispatchHash) {
                return yield* new ImError({
                  message: "相同的 clientRequestId 携带了不同的任务内容。",
                  code: "DISPATCH_HASH_CONFLICT",
                });
              }
              return {
                replayed: true as const,
                tasks: existingRows.map(deps.taskQueue.hydrateRow),
              };
            }

            const toInsert = resolvedItems!;
            const distinctLeaderIds = new Set<string>([primary.id]);
            for (const item of toInsert) {
              distinctLeaderIds.add(item.assigneeLeaderId);
            }
            for (const leaderId of distinctLeaderIds) {
              const [leaderRow] = yield* sql<{ readonly id: string; readonly status: string }>`
                SELECT id, status
                FROM xtwork_leaders
                WHERE id = ${leaderId}
                LIMIT 1
              `;
              if (!leaderRow || leaderRow.status === "archived") {
                return yield* new ImError({
                  message:
                    leaderId === primary.id
                      ? "当前总主管不存在或已归档。"
                      : "指定的执行领航员不存在或已归档。",
                  code:
                    leaderId === primary.id
                      ? "PRIMARY_LEADER_UNAVAILABLE"
                      : "ASSIGNEE_NOT_FOUND",
                });
              }
            }
            const now = yield* Clock.currentTimeMillis;
            const created: LeaderTaskRecord[] = [];
            for (let idx = 0; idx < toInsert.length; idx += 1) {
              const item = toInsert[idx]!;
              const taskId = `wt-${groupShort}-${String(idx).padStart(2, "0")}`;
              const threadId = `xtwork-work-${hashArgs([dispatchGroupId, idx, "thread"]).slice(0, 20)}`;
              const initialMessageId = `work-msg:${dispatchGroupId}:${idx}`;
              const [inserted] = yield* sql<TaskRow>`
                INSERT INTO xtwork_leader_tasks (
                  id, leader_id, todo_item_id, title, description, project_id, status, tags_json,
                  blocked_reason, result_summary, handoff_note, handoff_from_leader_id,
                  thread_id, run_id, attempt_count, max_attempts, created_at, updated_at, started_at, completed_at,
                  origin_leader_id, origin_thread_id, origin_run_id, origin_request_message_id, origin_message_id,
                  dispatch_group_id, dispatch_hash, workspace_mode, outcome_kind, waiting_reason,
                  deliverables_json, last_synced_run_id, last_projected_seq, revision, launch_message_id
                ) VALUES (
                  ${taskId}, ${item.assigneeLeaderId}, ${null}, ${item.title}, ${item.description},
                  ${item.projectId}, ${"queued"}, ${"[]"},
                  ${null}, ${null}, ${null}, ${null},
                  ${threadId}, ${null}, ${0}, ${5}, ${now + idx}, ${now + idx}, ${null}, ${null},
                  ${primary.id}, ${origin.threadId}, ${origin.runId}, ${originRequestMessageId}, ${null},
                  ${dispatchGroupId}, ${dispatchHash}, ${item.workspaceMode}, ${null}, ${null},
                  ${"[]"}, ${null}, ${0}, ${1}, ${initialMessageId}
                )
                RETURNING ${selectCols}
              `;
              created.push(deps.taskQueue.hydrateRow(inserted!));
            }
            return { replayed: false as const, tasks: created };
          }),
        );

        deps.taskQueue.registerTaskBindings(persisted.tasks);
        if (!persisted.replayed && deps.onTasksChanged) {
          yield* deps
            .onTasksChanged(
              persisted.tasks.map((t) => t.id),
              { wakeReports: false },
            )
            .pipe(Effect.ignore);
        }

        const markClaimedFailed = Effect.fnUntraced(function* (
          taskId: string,
          reason: string,
          launchCommandId: string,
          projectId: string | null,
        ) {
          const projectTitle = deps.resolveProjectTitle
            ? yield* deps.resolveProjectTitle(projectId).pipe(Effect.orElseSucceed(() => undefined))
            : undefined;
          const failedAt = yield* Clock.currentTimeMillis;
          const outcome = yield* sql.withTransaction(
            Effect.gen(function* () {
              const updatedRows = yield* sql<TaskRow>`
                UPDATE xtwork_leader_tasks
                SET status = 'blocked',
                    outcome_kind = 'failed',
                    blocked_reason = ${reason},
                    waiting_reason = NULL,
                    revision = revision + 1,
                    updated_at = ${failedAt}
                WHERE id = ${taskId}
                  AND run_id IS NULL
                  AND status IN ('queued', 'in_progress')
                  AND (waiting_reason IS NULL OR waiting_reason != 'stopping')
                RETURNING ${selectCols}
              `;
              if (updatedRows.length === 0) {
                return { updated: undefined as LeaderTaskRecord | undefined, reportInserted: false };
              }
              const updatedTask = deps.taskQueue.hydrateRow(updatedRows[0]!);
              let reportInserted = false;
              if (updatedTask.originThreadId !== null && deps.onLaunchPreFailureInTxn) {
                yield* deps.onLaunchPreFailureInTxn({
                  task: updatedTask,
                  launchCommandId,
                  reason,
                  ...(projectTitle !== undefined ? { projectTitle } : {}),
                  now: failedAt,
                });
                reportInserted = true;
              }
              return { updated: updatedTask, reportInserted };
            }),
          );
          if (outcome.updated) {
            if (deps.onTasksChanged) {
              yield* deps
                .onTasksChanged([outcome.updated.id], { wakeReports: outcome.reportInserted })
                .pipe(Effect.ignore);
            }
            return outcome.updated;
          }
          return yield* deps.taskQueue.getTask(taskId);
        });

        const finalTasks: DispatchGroupTaskSummary[] = [];
        let launchedOrExistingCount = 0;
        let firstScratchError: string | undefined;

        for (let idx = 0; idx < persisted.tasks.length; idx += 1) {
          const persistedTask = persisted.tasks[idx]!;
          const targetThreadId = ThreadId.make(persistedTask.threadId!);
          const existingShell = yield* deps.orchestrator!
            .getThreadShell(targetThreadId)
            .pipe(Effect.orElseSucceed(() => null));

          if (existingShell !== null && existingShell.deletedAt === null) {
            const fresh = (yield* deps.taskQueue.getTask(persistedTask.id)) ?? persistedTask;
            launchedOrExistingCount += 1;
            finalTasks.push({
              taskId: fresh.id,
              threadId: fresh.threadId!,
              status: fresh.status,
              assigneeLeaderId: fresh.leaderId,
              projectId: fresh.projectId,
              workspaceMode: fresh.workspaceMode,
            });
            continue;
          }

          const claimNow = yield* Clock.currentTimeMillis;
          const launchCommandId = CommandId.make(`work-launch:${dispatchGroupId}:${idx}`);
          const initialMessageId = MessageId.make(`work-msg:${dispatchGroupId}:${idx}`);
          const claimedRows = yield* sql<TaskRow>`
            UPDATE xtwork_leader_tasks
            SET status = 'in_progress',
                waiting_reason = 'preparing',
                attempt_count = CASE WHEN attempt_count = 0 THEN 1 ELSE attempt_count END,
                started_at = COALESCE(started_at, ${claimNow}),
                launch_message_id = COALESCE(launch_message_id, ${initialMessageId}),
                revision = revision + 1,
                updated_at = ${claimNow}
            WHERE id = ${persistedTask.id}
              AND launch_cancelled_at IS NULL
              AND (
                status = 'queued'
                OR (status = 'in_progress' AND waiting_reason = 'preparing' AND run_id IS NULL AND outcome_kind IS NULL)
              )
            RETURNING ${selectCols}
          `;
          if (claimedRows.length === 0) {
            const current = (yield* deps.taskQueue.getTask(persistedTask.id)) ?? persistedTask;
            launchedOrExistingCount += 1;
            finalTasks.push({
              taskId: current.id,
              threadId: current.threadId!,
              status: current.status,
              assigneeLeaderId: current.leaderId,
              projectId: current.projectId,
              workspaceMode: current.workspaceMode,
            });
            continue;
          }
          const task = deps.taskQueue.hydrateRow(claimedRows[0]!);

          let launchProjectId: ProjectId;
          let workspaceStrategy: ThreadLaunchWorkspaceStrategy;
          if (task.projectId !== null) {
            launchProjectId = ProjectId.make(task.projectId);
            workspaceStrategy = { type: "root" };
          } else {
            if (!deps.projects) {
              const reason = "无项目工作目录服务暂不可用，已停止启动。";
              const failedRow =
                (yield* markClaimedFailed(
                  task.id,
                  reason,
                  launchCommandId,
                  task.projectId,
                )) ?? task;
              firstScratchError ??= reason;
              finalTasks.push({
                taskId: failedRow.id,
                threadId: failedRow.threadId!,
                status: failedRow.status,
                assigneeLeaderId: failedRow.leaderId,
                projectId: failedRow.projectId,
                workspaceMode: failedRow.workspaceMode,
              });
              continue;
            }
            const ensured = yield* deps.projects.ensureScratchProject.pipe(
              Effect.mapError((cause) => imError(cause)),
              Effect.result,
            );
            if (ensured._tag === "Failure") {
              const reason = ensured.failure.message || "无法准备无项目工作区，已停止启动。";
              const failedRow =
                (yield* markClaimedFailed(
                  task.id,
                  reason,
                  launchCommandId,
                  task.projectId,
                )) ?? task;
              firstScratchError ??= reason;
              finalTasks.push({
                taskId: failedRow.id,
                threadId: failedRow.threadId!,
                status: failedRow.status,
                assigneeLeaderId: failedRow.leaderId,
                projectId: failedRow.projectId,
                workspaceMode: failedRow.workspaceMode,
              });
              continue;
            }
            const folderRes = yield* deps.projects
              .folderForThread({
                projectId: ensured.success.projectId,
                threadId: targetThreadId,
                text: task.title,
              })
              .pipe(Effect.mapError((cause) => imError(cause)), Effect.result);
            if (folderRes._tag === "Failure" || Option.isNone(folderRes.success)) {
              const reason =
                folderRes._tag === "Failure"
                  ? folderRes.failure.message
                  : "无法为无项目工作线程分配独立工作目录，已停止启动。";
              const failedRow =
                (yield* markClaimedFailed(
                  task.id,
                  reason,
                  launchCommandId,
                  task.projectId,
                )) ?? task;
              firstScratchError ??= reason;
              finalTasks.push({
                taskId: failedRow.id,
                threadId: failedRow.threadId!,
                status: failedRow.status,
                assigneeLeaderId: failedRow.leaderId,
                projectId: failedRow.projectId,
                workspaceMode: failedRow.workspaceMode,
              });
              continue;
            }
            launchProjectId = ensured.success.projectId;
            workspaceStrategy = { type: "existing_worktree", worktreePath: folderRes.success.value };
          }

          const preLaunchCheck = yield* deps.taskQueue.getTask(task.id);
          if (
            !preLaunchCheck ||
            preLaunchCheck.launchCancelledAt !== null ||
            preLaunchCheck.status !== "in_progress" ||
            preLaunchCheck.waitingReason === "stopping"
          ) {
            const current = preLaunchCheck ?? task;
            launchedOrExistingCount += 1;
            finalTasks.push({
              taskId: current.id,
              threadId: current.threadId!,
              status: current.status,
              assigneeLeaderId: current.leaderId,
              projectId: current.projectId,
              workspaceMode: current.workspaceMode,
            });
            continue;
          }

          const requireBuiltInPi = task.workspaceMode === "read";
          const assigneeLeader =
            deps.leaders.getLeaderSync(task.leaderId) ??
            (yield* deps.leaders.getLeader(task.leaderId).pipe(Effect.orElseSucceed(() => undefined)));
          const modelSelection = yield* resolveServerModelSelection({
            requireBuiltInPi,
            allowAuthenticatedCompanyFallback: true,
            allowUnverifiedFallbackWithoutRegistry: true,
            leader: assigneeLeader,
            projectId: task.projectId,
            orchestrator: deps.orchestrator,
            projects: deps.projects,
            serverSettings: deps.serverSettings,
            providerRegistry: deps.providerRegistry,
          });
          if (modelSelection === null) {
            const reason = noAvailableModelErrorMessage(requireBuiltInPi);
            const failedRow =
              (yield* markClaimedFailed(
                task.id,
                reason,
                launchCommandId,
                task.projectId,
              )) ?? task;
            finalTasks.push({
              taskId: failedRow.id,
              threadId: failedRow.threadId!,
              status: failedRow.status,
              assigneeLeaderId: failedRow.leaderId,
              projectId: failedRow.projectId,
              workspaceMode: failedRow.workspaceMode,
            });
            continue;
          }

          const launched = yield* deps.threadLaunch!
            .launch({
              commandId: launchCommandId,
              threadId: targetThreadId,
              projectId: launchProjectId,
              title: task.title,
              modelSelection,
              runtimeMode: "approval-required",
              interactionMode: "default",
              workspaceStrategy,
              initialMessage: {
                messageId: initialMessageId,
                text: buildWorkThreadPrompt(task),
                attachments: [],
              },
              createdBy: "agent",
              creationSource: "server",
            })
            .pipe(Effect.mapError((cause) => imError(cause)), Effect.result);

          if (launched._tag === "Failure") {
            const reason = launched.failure.message || "无法启动工作线程。";
            const failedRow =
              (yield* markClaimedFailed(
                task.id,
                reason,
                launchCommandId,
                task.projectId,
              )) ?? task;
            finalTasks.push({
              taskId: failedRow.id,
              threadId: failedRow.threadId!,
              status: failedRow.status,
              assigneeLeaderId: failedRow.leaderId,
              projectId: failedRow.projectId,
              workspaceMode: failedRow.workspaceMode,
            });
            continue;
          }

          launchedOrExistingCount += 1;
          const projection = launched.success.projection;
          const activeLaunchedRun = projection.runs.find((r) =>
            (activeStatuses as readonly string[]).includes(r.status),
          );
          const runId = activeLaunchedRun?.id ?? projection.runs.at(-1)?.id ?? null;
          const now = yield* Clock.currentTimeMillis;
          const postLaunchRows = yield* sql<TaskRow>`
            UPDATE xtwork_leader_tasks
            SET run_id = COALESCE(run_id, ${runId}),
                waiting_reason = CASE
                  WHEN waiting_reason = 'preparing' AND ${runId} IS NULL THEN NULL
                  ELSE waiting_reason
                END,
                revision = revision + 1,
                updated_at = ${now}
            WHERE id = ${task.id}
              AND launch_cancelled_at IS NULL
              AND status IN ('queued', 'in_progress')
              AND (run_id IS NULL OR run_id = ${runId})
              AND (last_synced_run_id IS NULL OR last_synced_run_id != ${runId})
              AND (waiting_reason IS NULL OR waiting_reason != 'stopping')
              AND (outcome_kind IS NULL OR outcome_kind != 'stopped')
            RETURNING ${selectCols}
          `;
          const latestAfterLaunch =
            postLaunchRows.length > 0
              ? deps.taskQueue.hydrateRow(postLaunchRows[0]!)
              : ((yield* deps.taskQueue.getTask(task.id)) ?? task);
          const stoppedDuringLaunch =
            postLaunchRows.length === 0 &&
            (latestAfterLaunch.launchCancelledAt !== null ||
              latestAfterLaunch.status === "cancelled" ||
              latestAfterLaunch.waitingReason === "stopping");
          const alreadySettledRun = runId !== null && latestAfterLaunch.lastSyncedRunId === runId;
          if (stoppedDuringLaunch) {
            if (runId) {
              if (deps.onWorkThreadCancelledDuringLaunch) {
                yield* deps
                  .onWorkThreadCancelledDuringLaunch({
                    taskId: task.id,
                    threadId: targetThreadId,
                    runId: RunId.make(runId),
                    userMessageId: initialMessageId,
                  })
                  .pipe(Effect.ignore);
              } else {
                yield* deps.orchestrator!
                  .dispatch({
                    type: "run.interrupt",
                    commandId: CommandId.make(`work-cancel-launch:${task.id}:${runId}`),
                    threadId: targetThreadId,
                    runId: RunId.make(runId),
                    reason: "Work thread was cancelled during launch.",
                  })
                  .pipe(Effect.ignore);
              }
            }
          } else if (!alreadySettledRun && deps.onWorkThreadDispatched) {
            yield* deps
              .onWorkThreadDispatched({
                taskId: task.id,
                threadId: targetThreadId,
                runId: runId ? RunId.make(runId) : null,
                workspaceMode: task.workspaceMode,
                userMessageId: initialMessageId,
              })
              .pipe(Effect.ignore);
          }
          const finalRow = (yield* deps.taskQueue.getTask(task.id)) ?? latestAfterLaunch;
          if (postLaunchRows.length > 0 && deps.onTasksChanged) {
            yield* deps.onTasksChanged([finalRow.id], { wakeReports: false }).pipe(Effect.ignore);
          }
          finalTasks.push({
            taskId: finalRow.id,
            threadId: finalRow.threadId!,
            status: finalRow.status,
            assigneeLeaderId: finalRow.leaderId,
            projectId: finalRow.projectId,
            workspaceMode: finalRow.workspaceMode,
          });
        }

        if (firstScratchError !== undefined && launchedOrExistingCount === 0) {
          return yield* new ImError({
            message: firstScratchError,
            code: "SCRATCH_FOLDER_UNAVAILABLE",
          });
        }

        return {
          dispatchGroupId,
          replayed: persisted.replayed,
          tasks: finalTasks,
        } satisfies DispatchGroupResult;
      }),
    );
  });

  const continueTask = Effect.fnUntraced(function* (input: ContinueTaskInput) {
    const cleanTaskId = typeof input.taskId === "string" ? input.taskId.trim() : "";
    if (!cleanTaskId) {
      return yield* new ImError({ message: "缺少有效的工作任务标识。", code: "TASK_NOT_FOUND" });
    }
    const cleanText = typeof input.text === "string" ? input.text.trim() : "";
    if (!cleanText || cleanText.length > MAX_CONTINUE_TEXT_CHARS) {
      return yield* new ImError({
        message: `继续工作回复需为 1 到 ${MAX_CONTINUE_TEXT_CHARS} 个字符。`,
        code: "INVALID_CONTINUE_TEXT",
      });
    }
    const cleanRequestId =
      typeof input.clientRequestId === "string" ? input.clientRequestId.trim() : "";
    if (!cleanRequestId) {
      return yield* new ImError({
        message: "必须提供非空的 clientRequestId。",
        code: "INVALID_REQUEST_ID",
      });
    }
    if (!deps.orchestrator) {
      return yield* new ImError({
        message: "对话编排服务暂不可用。",
        code: "WORK_THREAD_SERVICE_UNAVAILABLE",
      });
    }
    const orchestrator = deps.orchestrator;

    return yield* lockForContinue(cleanTaskId).withPermit(
      Effect.gen(function* () {
        const task = yield* deps.taskQueue.getTask(cleanTaskId);
        if (!task || !task.threadId || task.originThreadId === null || task.originLeaderId === null) {
          return yield* new ImError({
            message: "找不到对应的工作线程任务。",
            code: "TASK_NOT_FOUND",
          });
        }

        if (input.caller.kind === "desktop") {
          if (task.originThreadId !== input.caller.originThreadId) {
            return yield* new ImError({
              message: "找不到当前总主管对话下的目标工作线程任务。",
              code: "TASK_NOT_FOUND",
            });
          }
        } else {
          if (
            deps.leaders.isProtectedThreadSync(input.caller.threadId) ||
            isImThread(input.caller.threadId)
          ) {
            return yield* new ImError({
              message: "受保护的远程对话禁止继续本地工作线程。",
              code: "FORBIDDEN_ORIGIN",
            });
          }
          const primary = yield* deps.leaders.getPrimaryLeader();
          if (
            !primary ||
            primary.status === "archived" ||
            primary.id !== input.caller.leaderId ||
            primary.pinnedThreadId !== input.caller.threadId
          ) {
            return yield* new ImError({
              message: "仅本机当前总主管的专属对话允许继续工作线程。",
              code: "FORBIDDEN_ORIGIN",
            });
          }
          if (
            task.originLeaderId !== input.caller.leaderId ||
            task.originThreadId !== input.caller.threadId
          ) {
            return yield* new ImError({
              message: "仅允许继续当前总主管对话发出的工作线程。",
              code: "FORBIDDEN_ORIGIN",
            });
          }
        }

        const textHash = hashArgs({ text: cleanText });
        const [existingContinuation] = yield* sql<ContinuationRow>`
          SELECT task_id AS "taskId",
                 client_request_id AS "clientRequestId",
                 text_hash AS "textHash",
                 command_id AS "commandId",
                 message_id AS "messageId",
                 run_id AS "runId",
                 delivery,
                 status,
                 created_at AS "createdAt"
          FROM xtwork_leader_task_continuations
          WHERE task_id = ${task.id} AND client_request_id = ${cleanRequestId}
          LIMIT 1
        `;
        if (existingContinuation) {
          if (existingContinuation.textHash !== textHash) {
            return yield* new ImError({
              message: "相同的 clientRequestId 携带了不同的继续内容。",
              code: "CONTINUE_HASH_CONFLICT",
            });
          }
          if (existingContinuation.status === "accepted") {
            return {
              taskId: task.id,
              threadId: task.threadId,
              runId: existingContinuation.runId ?? null,
              delivery: existingContinuation.delivery as ContinueDeliveryKind,
              replayed: true,
            } satisfies ContinueTaskResult;
          }
        }

        const assignee = yield* deps.leaders.getLeader(task.leaderId);
        if (!assignee || assignee.status === "archived") {
          return yield* new ImError({
            message: "该工作线程的执行领航员不存在或已归档，无法继续。",
            code: "ASSIGNEE_NOT_FOUND",
          });
        }

        const workThreadId = ThreadId.make(task.threadId);
        const shell = yield* orchestrator
          .getThreadShell(workThreadId)
          .pipe(Effect.orElseSucceed(() => null));
        if (!shell || shell.deletedAt !== null || shell.archivedAt !== null) {
          return yield* new ImError({
            message: "工作线程已归档或已删除，无法继续。",
            code: "WORK_THREAD_UNAVAILABLE",
          });
        }

        if (task.waitingReason === "stopping") {
          return yield* new ImError({
            message: "工作线程正在停止中，请等待停止完成后再继续。",
            code: "WORK_THREAD_STOPPING",
          });
        }

        if (yield* hasLeaseTable()) {
          const stoppingLeases = yield* sql<{ readonly runId: string }>`
            SELECT run_id AS "runId"
            FROM xtwork_leader_run_leases
            WHERE task_id = ${task.id}
              AND (state = 'stopping' OR stop_reason IS NOT NULL)
            LIMIT 1
          `.pipe(Effect.mapError(imError));
          if (stoppingLeases.length > 0) {
            return yield* new ImError({
              message: "工作线程正在停止中，请等待停止完成后再继续。",
              code: "WORK_THREAD_STOPPING",
            });
          }
        }

        let preProjection: OrchestrationV2ThreadProjection | undefined;
        let hasPendingApproval = false;
        if (deps.projection) {
          const snapRes = yield* deps.projection.getThreadSnapshot(workThreadId).pipe(Effect.result);
          if (snapRes._tag === "Success") {
            preProjection = snapRes.success.projection;
            hasPendingApproval = preProjection.runtimeRequests.some(
              (req) =>
                req.status === "pending" &&
                isBlockingRuntimeRequestForCaller(req.kind, input.caller.kind),
            );
          }
        }
        if (preProjection === undefined) {
          const recordsRes = yield* orchestrator
            .getThreadRecords(workThreadId, ["runs", "runtimeRequests"])
            .pipe(Effect.result);
          if (recordsRes._tag === "Failure") {
            return yield* new ImError({
              message: "无法读取工作线程的审批与运行状态，已拒绝继续执行。",
              code: "WORK_THREAD_STATE_UNAVAILABLE",
            });
          }
          hasPendingApproval = recordsRes.success.runtimeRequests.some(
            (req) =>
              req.status === "pending" &&
              isBlockingRuntimeRequestForCaller(req.kind, input.caller.kind),
          );
        }
        if (hasPendingApproval) {
          return yield* new ImError({
            message: "该工作线程存在待处理的原生审批请求，请前往工作线程处理审批，不可用普通文本替代批准。",
            code: "WORK_THREAD_APPROVAL_REQUIRED",
          });
        }

        let continueModelSelection: ModelSelection | undefined;
        if (deps.providerRegistry !== undefined) {
          const requireBuiltInPi = task.workspaceMode === "read";
          const resolvedContinueModel = yield* resolveServerModelSelection({
            requireBuiltInPi,
            allowAuthenticatedCompanyFallback: true,
            targetThreadId: workThreadId,
            targetThreadModelSelection: shell.modelSelection,
            leader: assignee,
            projectId: task.projectId,
            orchestrator,
            projects: deps.projects,
            serverSettings: deps.serverSettings,
            providerRegistry: deps.providerRegistry,
          });
          if (resolvedContinueModel === null) {
            return yield* new ImError({
              message: noAvailableModelErrorMessage(requireBuiltInPi),
              code: NO_AVAILABLE_MODEL_ERROR_CODE,
            });
          }
          continueModelSelection = resolvedContinueModel;
        }

        const preDispatchSeq = task.lastProjectedSeq;
        const { commandId, messageId } = deriveContinueDispatchIds(task.id, cleanRequestId);
        const reservedAt = yield* Clock.currentTimeMillis;
        const reservation = yield* sql.withTransaction(
          Effect.gen(function* () {
            const [currentRow] = yield* sql<ContinuationRow>`
              SELECT task_id AS "taskId",
                     client_request_id AS "clientRequestId",
                     text_hash AS "textHash",
                     command_id AS "commandId",
                     message_id AS "messageId",
                     run_id AS "runId",
                     delivery,
                     status,
                     created_at AS "createdAt"
              FROM xtwork_leader_task_continuations
              WHERE task_id = ${task.id} AND client_request_id = ${cleanRequestId}
              LIMIT 1
            `;
            if (currentRow) {
              if (currentRow.textHash !== textHash) {
                return yield* new ImError({
                  message: "相同的 clientRequestId 携带了不同的继续内容。",
                  code: "CONTINUE_HASH_CONFLICT",
                });
              }
              if (currentRow.status === "accepted") {
                return { kind: "accepted" as const, row: currentRow };
              }
              return { kind: "pending" as const, insertedFresh: false };
            }
            yield* sql`
              INSERT INTO xtwork_leader_task_continuations (
                task_id, client_request_id, text_hash, command_id, message_id, run_id, delivery, status, created_at
              )
              VALUES (
                ${task.id}, ${cleanRequestId}, ${textHash}, ${commandId}, ${messageId},
                NULL, 'started', 'pending', ${reservedAt}
              )
            `;
            return { kind: "pending" as const, insertedFresh: true };
          }),
        );
        if (reservation.kind === "accepted") {
          return {
            taskId: task.id,
            threadId: task.threadId,
            runId: reservation.row.runId ?? null,
            delivery: reservation.row.delivery as ContinueDeliveryKind,
            replayed: true,
          } satisfies ContinueTaskResult;
        }

        const dispatchRes = yield* orchestrator
          .dispatch({
            type: "message.dispatch",
            commandId,
            threadId: workThreadId,
            messageId,
            text: cleanText,
            attachments: [],
            ...(continueModelSelection !== undefined ? { modelSelection: continueModelSelection } : {}),
            createdBy: input.caller.kind === "desktop" ? "user" : "agent",
            creationSource: "server",
            deliveryIntent: "auto",
            dispatchMode: { type: "queue_after_active" },
          })
          .pipe(Effect.result);

        if (dispatchRes._tag === "Failure") {
          const isConflict = isCommandIdConflictError(dispatchRes.failure);
          if (!isConflict && reservation.insertedFresh) {
            yield* sql`
              DELETE FROM xtwork_leader_task_continuations
              WHERE task_id = ${task.id}
                AND client_request_id = ${cleanRequestId}
                AND status = 'pending'
            `.pipe(Effect.ignore);
          }
          return yield* isConflict
            ? new ImError({
                message: "相同的 clientRequestId 携带了不同的继续内容。",
                code: "CONTINUE_HASH_CONFLICT",
              })
            : imError(dispatchRes.failure);
        }
        const dispatched = dispatchRes.success;

        if (dispatched.replayed === true) {
          const replayedMsgs = yield* orchestrator
            .getThreadRecords(workThreadId, ["messages"], { messageIds: [messageId] })
            .pipe(Effect.orElseSucceed(() => ({ messages: [] })));
          const existingMsg = replayedMsgs.messages.find((m) => m.id === messageId);
          if (existingMsg && hashArgs({ text: existingMsg.text.trim() }) !== textHash) {
            return yield* new ImError({
              message: "相同的 clientRequestId 携带了不同的继续内容。",
              code: "CONTINUE_HASH_CONFLICT",
            });
          }
        }

        let delivery: ContinueDeliveryKind | undefined;
        let resolvedRunId: string | null = null;

        for (const stored of dispatched.storedEvents) {
          const ev = stored.event;
          if (ev.type === "run.created") {
            resolvedRunId = ev.payload.id;
            delivery = ev.payload.status === "queued" ? "queued" : "started";
            break;
          }
        }

        if (delivery === undefined) {
          for (const stored of dispatched.storedEvents) {
            const ev = stored.event;
            if (
              ev.type === "turn-item.updated" &&
              ev.payload.type === "user_message" &&
              ev.payload.messageId === messageId
            ) {
              resolvedRunId = ev.payload.runId ?? ev.runId ?? null;
              delivery = "steered";
              break;
            }
            if (ev.type === "message.updated" && ev.payload.id === messageId) {
              resolvedRunId = ev.payload.runId ?? ev.runId ?? null;
              delivery = "steered";
              break;
            }
          }
        }

        if (delivery === undefined && preProjection !== undefined) {
          const intended = resolveMessageDispatchIntent(
            preProjection,
            { type: "queue_after_active" },
            "auto",
          );
          if (intended.type === "steer_active" || intended.type === "restart_active") {
            delivery = "steered";
            resolvedRunId = intended.targetRunId;
          } else if (intended.type === "queue_after_active") {
            delivery = "queued";
          } else {
            delivery = "started";
          }
        }

        if (delivery === undefined || resolvedRunId === null) {
          const records = yield* orchestrator
            .getThreadRecords(workThreadId, ["runs", "messages"])
            .pipe(Effect.orElseSucceed(() => ({ runs: [], messages: [] })));
          const matchedMsg = records.messages.find((m) => m.id === messageId);
          if (resolvedRunId === null && matchedMsg?.runId) {
            resolvedRunId = matchedMsg.runId;
          }
          const matchedRun =
            (resolvedRunId !== null
              ? records.runs.find((r) => r.id === resolvedRunId)
              : undefined) ?? records.runs.find((r) => r.userMessageId === messageId);
          if (matchedRun) {
            resolvedRunId = matchedRun.id;
            if (delivery === undefined) {
              delivery =
                matchedRun.userMessageId !== messageId
                  ? "steered"
                  : matchedRun.status === "queued"
                    ? "queued"
                    : "started";
            }
          }
          if (delivery === undefined) {
            const activeRun = records.runs.find((r) =>
              (activeStatuses as readonly string[]).includes(r.status),
            );
            delivery = activeRun ? "queued" : "started";
            if (resolvedRunId === null && activeRun) {
              resolvedRunId = activeRun.id;
            }
          }
        }

        const finalDelivery: ContinueDeliveryKind = delivery;
        const dispatchSeq =
          typeof dispatched.sequence === "number" && Number.isFinite(dispatched.sequence)
            ? dispatched.sequence
            : 0;
        const now = yield* Clock.currentTimeMillis;
        const reportsTableExists = yield* hasReportsTable();

        const postOutcome = yield* sql.withTransaction(
          Effect.gen(function* () {
            yield* sql`
              INSERT INTO xtwork_leader_task_continuations (
                task_id, client_request_id, text_hash, command_id, message_id, run_id, delivery, status, created_at
              )
              VALUES (
                ${task.id}, ${cleanRequestId}, ${textHash}, ${commandId}, ${messageId},
                ${resolvedRunId}, ${finalDelivery}, 'accepted', ${now}
              )
              ON CONFLICT(task_id, client_request_id) DO UPDATE SET
                run_id = excluded.run_id,
                delivery = excluded.delivery,
                status = 'accepted'
              WHERE xtwork_leader_task_continuations.text_hash = excluded.text_hash
            `;
            if (dispatched.replayed === true) {
              return { updated: false, alreadySettled: false };
            }
            const [currentRow] = yield* sql<TaskRow>`
              SELECT ${selectCols}
              FROM xtwork_leader_tasks
              WHERE id = ${task.id}
              LIMIT 1
            `;
            if (!currentRow) {
              return { updated: false, alreadySettled: true };
            }
            const current = deps.taskQueue.hydrateRow(currentRow);
            let alreadySettled =
              resolvedRunId !== null && current.lastSyncedRunId === resolvedRunId;
            if (!alreadySettled && resolvedRunId !== null && reportsTableExists) {
              const terminalRows = yield* sql<{ readonly reportKind: string }>`
                SELECT report_kind AS "reportKind"
                FROM xtwork_leader_task_reports
                WHERE task_id = ${task.id}
                  AND run_id = ${resolvedRunId}
                  AND report_kind IN ('completed', 'failed', 'stopped')
                LIMIT 1
              `;
              alreadySettled = terminalRows.length > 0;
            }
            const projectionAdvanced = current.lastProjectedSeq > preDispatchSeq;
            if (projectionAdvanced || alreadySettled) {
              return { updated: false, alreadySettled };
            }
            if (finalDelivery === "started") {
              const schedulerAlreadyAdmitted =
                resolvedRunId !== null &&
                current.runId === resolvedRunId &&
                current.status === "in_progress";
              if (schedulerAlreadyAdmitted) {
                const updatedRows = yield* sql<{ readonly id: string }>`
                  UPDATE xtwork_leader_tasks
                  SET attempt_count = attempt_count + 1,
                      last_projected_seq = MAX(last_projected_seq, ${dispatchSeq}),
                      updated_at = ${now}
                  WHERE id = ${task.id}
                    AND last_projected_seq = ${preDispatchSeq}
                  RETURNING id
                `;
                return { updated: updatedRows.length > 0, alreadySettled: false };
              }
              const updatedRows = yield* sql<{ readonly id: string }>`
                UPDATE xtwork_leader_tasks
                SET status = 'queued',
                    outcome_kind = NULL,
                    waiting_reason = NULL,
                    result_summary = NULL,
                    blocked_reason = NULL,
                    deliverables_json = '[]',
                    run_id = ${resolvedRunId},
                    attempt_count = attempt_count + 1,
                    completed_at = NULL,
                    last_projected_seq = MAX(last_projected_seq, ${dispatchSeq}),
                    revision = revision + 1,
                    updated_at = ${now}
                WHERE id = ${task.id}
                  AND last_projected_seq = ${preDispatchSeq}
                RETURNING id
              `;
              return { updated: updatedRows.length > 0, alreadySettled: false };
            }
            if (finalDelivery === "steered") {
              if (
                current.waitingReason === "user_input" ||
                current.status !== "in_progress"
              ) {
                const updatedRows = yield* sql<{ readonly id: string }>`
                  UPDATE xtwork_leader_tasks
                  SET status = 'in_progress',
                      outcome_kind = CASE WHEN waiting_reason = 'user_input' THEN NULL ELSE outcome_kind END,
                      waiting_reason = CASE WHEN waiting_reason = 'user_input' THEN NULL ELSE waiting_reason END,
                      run_id = COALESCE(${resolvedRunId}, run_id),
                      last_projected_seq = MAX(last_projected_seq, ${dispatchSeq}),
                      revision = revision + 1,
                      updated_at = ${now}
                  WHERE id = ${task.id}
                    AND last_projected_seq = ${preDispatchSeq}
                  RETURNING id
                `;
                return { updated: updatedRows.length > 0, alreadySettled: false };
              }
            }
            return { updated: false, alreadySettled: false };
          }),
        );

        if (dispatched.replayed !== true) {
          if (
            finalDelivery === "started" &&
            resolvedRunId !== null &&
            !postOutcome.alreadySettled &&
            deps.onWorkThreadDispatched
          ) {
            yield* deps
              .onWorkThreadDispatched({
                taskId: task.id,
                threadId: workThreadId,
                runId: RunId.make(resolvedRunId),
                workspaceMode: task.workspaceMode,
                userMessageId: messageId,
              })
              .pipe(Effect.ignore);
          }
          if ((postOutcome.updated || finalDelivery === "queued") && deps.onTasksChanged) {
            yield* deps.onTasksChanged([task.id], { wakeReports: false }).pipe(Effect.ignore);
          }
        }

        return {
          taskId: task.id,
          threadId: task.threadId,
          runId: resolvedRunId,
          delivery: finalDelivery,
          replayed: dispatched.replayed === true,
        } satisfies ContinueTaskResult;
      }).pipe(Effect.mapError(imError)),
    );
  });

  const promoteWorkThread = Effect.fnUntraced(function* (
    input: string | PromoteWorkThreadInput,
  ) {
    const taskId = typeof input === "string" ? input.trim() : input.taskId.trim();
    const expectedOriginThreadId =
      typeof input === "string" ? undefined : input.originThreadId?.trim();
    if (!deps.scratchPromotion) {
      return yield* new ImError({
        message: "保存为项目服务暂不可用。",
        code: "PROMOTION_UNAVAILABLE",
      });
    }
    if (!taskId) {
      return yield* new ImError({
        message: "找不到对应的工作线程任务。",
        code: "TASK_NOT_FOUND",
      });
    }
    const task = yield* deps.taskQueue.getTask(taskId).pipe(Effect.mapError(imError));
    if (
      !task ||
      !task.threadId ||
      task.originThreadId === null ||
      (expectedOriginThreadId !== undefined && task.originThreadId !== expectedOriginThreadId)
    ) {
      return yield* new ImError({
        message: "找不到对应的工作线程任务。",
        code: "TASK_NOT_FOUND",
      });
    }
    if (task.status === "queued" || task.status === "in_progress") {
      return yield* new ImError({
        message: "工作线程仍在运行或排队中，请等待完成或停止后再保存为项目。",
        code: "WORK_THREAD_ACTIVE",
      });
    }
    if (yield* hasLeaseTable()) {
      const activeLeases = yield* sql<{ readonly runId: string }>`
        SELECT run_id AS "runId"
        FROM xtwork_leader_run_leases
        WHERE task_id = ${task.id} OR thread_id = ${task.threadId}
        LIMIT 1
      `.pipe(Effect.mapError(imError));
      if (activeLeases.length > 0) {
        return yield* new ImError({
          message: "工作线程仍有活跃执行租约，请等待完成或停止后再保存为项目。",
          code: "WORK_THREAD_ACTIVE",
        });
      }
    }
    const promoted = yield* deps.scratchPromotion
      .promote({ threadId: ThreadId.make(task.threadId) })
      .pipe(
        Effect.mapError((cause) => {
          const msg = cause instanceof Error ? cause.message : String(cause);
          if (msg.includes("still working") || msg.includes("Finish or stop")) {
            return new ImError({
              message: "工作线程仍有未完成的执行回合，请等待完成或停止后再保存为项目。",
              code: "WORK_THREAD_ACTIVE",
            });
          }
          if (msg.includes("Only a No project thread")) {
            return new ImError({
              message: "仅拥有独立工作目录的无项目工作线程可保存为项目。",
              code: "PROMOTION_NOT_ELIGIBLE",
            });
          }
          return imError(cause);
        }),
      );
    const promotedAt = yield* Clock.currentTimeMillis;
    const { updatedTask, changed } = yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const [currentRow] = yield* sql<TaskRow>`
            SELECT ${selectCols}
            FROM xtwork_leader_tasks
            WHERE id = ${task.id}
            LIMIT 1
          `;
          const current = currentRow ? deps.taskQueue.hydrateRow(currentRow) : task;
          if (current.projectId === promoted.projectId) {
            return { updatedTask: current, changed: false };
          }
          const [updatedRow] = yield* sql<TaskRow>`
            UPDATE xtwork_leader_tasks
            SET project_id = ${promoted.projectId},
                revision = revision + 1,
                updated_at = ${promotedAt}
            WHERE id = ${task.id}
            RETURNING ${selectCols}
          `;
          return {
            updatedTask: updatedRow ? deps.taskQueue.hydrateRow(updatedRow) : current,
            changed: true,
          };
        }),
      )
      .pipe(Effect.mapError(imError));
    if (changed && deps.onTasksChanged) {
      yield* deps.onTasksChanged([updatedTask.id], { wakeReports: false }).pipe(Effect.ignore);
    }
    return {
      projectId: promoted.projectId,
      threadId: task.threadId,
      task: updatedTask,
    } satisfies PromoteWorkThreadResult;
  });

  return {
    listWorkspaces,
    dispatchGroup,
    continueTask,
    validateDeliverablesForTask,
    promoteWorkThread,
  };
});

export type LeaderWorkThreads = Effect.Success<ReturnType<typeof makeLeaderWorkThreads>>;
