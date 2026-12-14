// @effect-diagnostics nodeBuiltinImport:off globalTimers:off globalDate:off globalDateInEffect:off globalJsonInEffect:off effectTryWithoutCatch:off globalErrorInEffectCatch:off globalErrorInEffectFailure:off effectFnOpportunity:off deterministicKeys:off matchBooleanToIsSuccess:off
import { CommandId, MessageId, ProjectId, RunId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import { isAbsolute } from "node:path";
import type { OrchestratorV2 } from "../orchestration-v2/Orchestrator.ts";
import type { ThreadLaunchService, ThreadLaunchWorkspaceStrategy } from "../orchestration-v2/ThreadLaunchService.ts";
import type { ManagedProjectFolders } from "../project/ManagedProjectFolders.ts";
import type { ProjectService } from "../project/ProjectService.ts";
import type { ScratchThreadPromotion } from "../project/ScratchThreadPromotion.ts";
import { PI_INSTANCE_ID } from "../xtwork/bundledPiSettings.ts";
import { MODEL_PROVIDER, STANDARD_MODEL } from "../xtwork/gateway.ts";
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

export const MAX_DISPATCH_ITEMS = 10;
export const MAX_DELIVERABLES = 20;
export const MAX_DELIVERABLE_TITLE_CHARS = 200;
export const MAX_DELIVERABLE_PATH_CHARS = 500;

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
    /^[a-zA-Z]:/.test(trimmed) ||
    isAbsolute(trimmed)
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
      if (key !== "path" && key !== "title") {
        throw new Error(`交付物包含不支持的字段：${key}`);
      }
    }
    const path = parseRelativeDeliverablePath(item.path);
    const title = typeof item.title === "string" ? item.title.trim() : "";
    if (!title || title.length > MAX_DELIVERABLE_TITLE_CHARS) {
      throw new Error("每项交付物必须提供非空标题。");
    }
    out.push({ path, title });
  }
  return out;
}

export function buildWorkThreadPrompt(task: {
  readonly id: string;
  readonly title: string;
  readonly description: string;
  readonly workspaceMode: WorkspaceMode;
}): string {
  const modeLine =
    task.workspaceMode === "read"
      ? "Workspace mode: read-only (inspect files and report findings without modifying workspace files)."
      : "Workspace mode: read-write.";
  return [
    `[Work thread · ${task.id}]`,
    `Title: ${task.title}`,
    `Details:\n${task.description}`,
    modeLine,
    "",
    "Reporting instructions:",
    `- Use navigator__task_update with taskId="${task.id}" to record structured progress, concise resultSummary, relative deliverable paths, and outcomeKind ("completed" when done, or "needs_user" with a specific blockedReason if user input is needed).`,
    "- Do not spawn sub-threads or dispatch new work threads.",
  ].join("\n");
}

export const makeLeaderWorkThreads = Effect.fnUntraced(function* (deps: {
  readonly leaders: LeaderStore;
  readonly taskQueue: LeaderTaskQueue;
  readonly orchestrator?: OrchestratorV2["Service"];
  readonly threadLaunch?: ThreadLaunchService["Service"];
  readonly projects?: ManagedProjectFolders["Service"];
  readonly projectService?: ProjectService["Service"];
  readonly scratchPromotion?: ScratchThreadPromotion["Service"];
  readonly onWorkThreadDispatched?: (input: {
    readonly taskId: string;
    readonly threadId: ThreadId;
    readonly runId: RunId | null;
    readonly workspaceMode: WorkspaceMode;
  }) => Effect.Effect<void>;
}) {
  const sql = yield* SqlClient.SqlClient;
  const selectCols = sql.unsafe(TASK_ROW_COLUMNS_SQL);
  const groupLocks = new Map<string, Semaphore.Semaphore>();

  const lockForGroup = (groupId: string): Semaphore.Semaphore => {
    let sem = groupLocks.get(groupId);
    if (!sem) {
      sem = Semaphore.makeUnsafe(1);
      groupLocks.set(groupId, sem);
    }
    return sem;
  };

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

    const activeRealProjects = yield* listActiveRealProjects();
    const realProjectById = new Map(activeRealProjects.map((p) => [p.id, p]));

    const resolvedItems: Array<{
      readonly title: string;
      readonly description: string;
      readonly projectId: string | null;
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
      const assignee =
        assigneeLeaderId === primary.id ? primary : yield* deps.leaders.getLeader(assigneeLeaderId);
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
      if (rawItem.projectId === undefined) {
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
      } else if (rawItem.projectId === null) {
        if (!access.noProjectAllowed) {
          return yield* new ImError({
            message: "当前权限范围不允许创建无项目工作线程。",
            code: "PROJECT_UNAUTHORIZED",
          });
        }
        resolvedProjectId = null;
      } else if (typeof rawItem.projectId === "string") {
        const cleanPid = rawItem.projectId.trim();
        if (!cleanPid) {
          return yield* new ImError({
            message: "项目标识不能为空字符串。",
            code: "INVALID_PROJECT_ID",
          });
        }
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
      } else {
        return yield* new ImError({
          message: "无效的项目标识类型。",
          code: "INVALID_PROJECT_ID",
        });
      }

      resolvedItems.push({
        title,
        description,
        projectId: resolvedProjectId,
        assigneeLeaderId: assignee.id,
        workspaceMode,
      });
    }

    const dispatchGroupId = `dg-${hashArgs([primary.id, origin.threadId, cleanRequestId]).slice(0, 24)}`;
    const dispatchHash = hashArgs(resolvedItems);
    const groupShort = dispatchGroupId.slice(3, 19);

    return yield* lockForGroup(dispatchGroupId).withPermit(
      Effect.gen(function* () {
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
              if (existingRows.length !== resolvedItems.length || firstHash !== dispatchHash) {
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

            const now = Date.now();
            const created: LeaderTaskRecord[] = [];
            for (let idx = 0; idx < resolvedItems.length; idx += 1) {
              const item = resolvedItems[idx]!;
              const taskId = `wt-${groupShort}-${String(idx).padStart(2, "0")}`;
              const threadId = `xtwork-work-${hashArgs([dispatchGroupId, idx, "thread"]).slice(0, 20)}`;
              const [inserted] = yield* sql<TaskRow>`
                INSERT INTO xtwork_leader_tasks (
                  id, leader_id, todo_item_id, title, description, project_id, status, tags_json,
                  blocked_reason, result_summary, handoff_note, handoff_from_leader_id,
                  thread_id, run_id, attempt_count, max_attempts, created_at, updated_at, started_at, completed_at,
                  origin_leader_id, origin_thread_id, origin_run_id, origin_request_message_id, origin_message_id,
                  dispatch_group_id, dispatch_hash, workspace_mode, outcome_kind, waiting_reason,
                  deliverables_json, last_synced_run_id, last_projected_seq, revision
                ) VALUES (
                  ${taskId}, ${item.assigneeLeaderId}, ${null}, ${item.title}, ${item.description},
                  ${item.projectId}, ${"queued"}, ${"[]"},
                  ${null}, ${null}, ${null}, ${null},
                  ${threadId}, ${null}, ${0}, ${5}, ${now + idx}, ${now + idx}, ${null}, ${null},
                  ${primary.id}, ${origin.threadId}, ${origin.runId}, ${originRequestMessageId}, ${null},
                  ${dispatchGroupId}, ${dispatchHash}, ${item.workspaceMode}, ${null}, ${null},
                  ${"[]"}, ${null}, ${0}, ${1}
                )
                RETURNING ${selectCols}
              `;
              created.push(deps.taskQueue.hydrateRow(inserted!));
            }
            return { replayed: false as const, tasks: created };
          }),
        );

        deps.taskQueue.registerTaskBindings(persisted.tasks);

        const finalTasks: DispatchGroupTaskSummary[] = [];
        for (let idx = 0; idx < persisted.tasks.length; idx += 1) {
          const task = persisted.tasks[idx]!;
          const targetThreadId = ThreadId.make(task.threadId!);
          const existingShell = yield* deps.orchestrator!
            .getThreadShell(targetThreadId)
            .pipe(Effect.orElseSucceed(() => null));

          if (existingShell !== null && existingShell.deletedAt === null) {
            finalTasks.push({
              taskId: task.id,
              threadId: task.threadId!,
              status: task.status,
              assigneeLeaderId: task.leaderId,
              projectId: task.projectId,
              workspaceMode: task.workspaceMode,
            });
            continue;
          }

          if (persisted.replayed && (task.status === "done" || task.status === "cancelled")) {
            finalTasks.push({
              taskId: task.id,
              threadId: task.threadId!,
              status: task.status,
              assigneeLeaderId: task.leaderId,
              projectId: task.projectId,
              workspaceMode: task.workspaceMode,
            });
            continue;
          }

          let launchProjectId: ProjectId;
          let workspaceStrategy: ThreadLaunchWorkspaceStrategy;
          if (task.projectId !== null) {
            launchProjectId = ProjectId.make(task.projectId);
            workspaceStrategy = { type: "root" };
          } else {
            if (!deps.projects) {
              const reason = "无项目工作目录服务暂不可用，已停止启动。";
              yield* sql`
                UPDATE xtwork_leader_tasks
                SET status = 'blocked',
                    outcome_kind = 'failed',
                    blocked_reason = ${reason},
                    waiting_reason = NULL,
                    revision = revision + 1,
                    updated_at = ${Date.now()}
                WHERE id = ${task.id}
              `;
              return yield* new ImError({ message: reason, code: "SCRATCH_FOLDER_UNAVAILABLE" });
            }
            const ensured = yield* deps.projects.ensureScratchProject.pipe(
              Effect.mapError((cause) => imError(cause)),
              Effect.result,
            );
            if (ensured._tag === "Failure") {
              const reason = ensured.failure.message || "无法准备无项目工作区，已停止启动。";
              yield* sql`
                UPDATE xtwork_leader_tasks
                SET status = 'blocked',
                    outcome_kind = 'failed',
                    blocked_reason = ${reason},
                    waiting_reason = NULL,
                    revision = revision + 1,
                    updated_at = ${Date.now()}
                WHERE id = ${task.id}
              `;
              return yield* new ImError({ message: reason, code: "SCRATCH_FOLDER_UNAVAILABLE" });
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
              yield* sql`
                UPDATE xtwork_leader_tasks
                SET status = 'blocked',
                    outcome_kind = 'failed',
                    blocked_reason = ${reason},
                    waiting_reason = NULL,
                    revision = revision + 1,
                    updated_at = ${Date.now()}
                WHERE id = ${task.id}
              `;
              return yield* new ImError({ message: reason, code: "SCRATCH_FOLDER_UNAVAILABLE" });
            }
            launchProjectId = ensured.success.projectId;
            workspaceStrategy = { type: "existing_worktree", worktreePath: folderRes.success.value };
          }

          const launchCommandId = CommandId.make(`work-launch:${dispatchGroupId}:${idx}`);
          const initialMessageId = MessageId.make(`work-msg:${dispatchGroupId}:${idx}`);
          const launched = yield* deps.threadLaunch!
            .launch({
              commandId: launchCommandId,
              threadId: targetThreadId,
              projectId: launchProjectId,
              title: task.title,
              modelSelection: {
                instanceId: PI_INSTANCE_ID,
                model: `${MODEL_PROVIDER}/${STANDARD_MODEL}`,
              },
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
            yield* sql`
              UPDATE xtwork_leader_tasks
              SET status = 'blocked',
                  outcome_kind = 'failed',
                  blocked_reason = ${reason},
                  waiting_reason = NULL,
                  revision = revision + 1,
                  updated_at = ${Date.now()}
              WHERE id = ${task.id}
            `;
            finalTasks.push({
              taskId: task.id,
              threadId: task.threadId!,
              status: "blocked",
              assigneeLeaderId: task.leaderId,
              projectId: task.projectId,
              workspaceMode: task.workspaceMode,
            });
            continue;
          }

          const projection = launched.success.projection;
          const activeLaunchedRun = projection.runs.find((r) =>
            (activeStatuses as readonly string[]).includes(r.status),
          );
          const runId = activeLaunchedRun?.id ?? projection.runs.at(-1)?.id ?? null;
          const now = Date.now();
          yield* sql`
            UPDATE xtwork_leader_tasks
            SET status = 'in_progress',
                run_id = COALESCE(${runId}, run_id),
                waiting_reason = ${runId ? "preparing" : null},
                attempt_count = CASE WHEN attempt_count = 0 THEN 1 ELSE attempt_count END,
                started_at = COALESCE(started_at, ${now}),
                revision = revision + 1,
                updated_at = ${now}
            WHERE id = ${task.id}
          `;
          if (deps.onWorkThreadDispatched) {
            yield* deps
              .onWorkThreadDispatched({
                taskId: task.id,
                threadId: targetThreadId,
                runId: runId ? RunId.make(runId) : null,
                workspaceMode: task.workspaceMode,
              })
              .pipe(Effect.ignore);
          }
          finalTasks.push({
            taskId: task.id,
            threadId: task.threadId!,
            status: "in_progress",
            assigneeLeaderId: task.leaderId,
            projectId: task.projectId,
            workspaceMode: task.workspaceMode,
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

  const promoteWorkThread = Effect.fnUntraced(function* (taskId: string) {
    if (!deps.scratchPromotion) {
      return yield* new ImError({
        message: "保存为项目服务暂不可用。",
        code: "PROMOTION_UNAVAILABLE",
      });
    }
    const task = yield* deps.taskQueue.getTask(taskId);
    if (!task || !task.threadId || task.originThreadId === null) {
      return yield* new ImError({
        message: "找不到对应的工作线程任务。",
        code: "TASK_NOT_FOUND",
      });
    }
    const promoted = yield* deps.scratchPromotion
      .promote({ threadId: ThreadId.make(task.threadId) })
      .pipe(Effect.mapError((cause) => imError(cause)));
    yield* sql`
      UPDATE xtwork_leader_tasks
      SET project_id = ${promoted.projectId},
          revision = revision + 1,
          updated_at = ${Date.now()}
      WHERE id = ${task.id}
    `;
    return { projectId: promoted.projectId, threadId: task.threadId };
  });

  return {
    listWorkspaces,
    dispatchGroup,
    validateDeliverablesForTask,
    promoteWorkThread,
  };
});

export type LeaderWorkThreads = Effect.Success<ReturnType<typeof makeLeaderWorkThreads>>;
