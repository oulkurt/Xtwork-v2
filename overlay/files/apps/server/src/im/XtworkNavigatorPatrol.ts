// @effect-diagnostics nodeBuiltinImport:off globalTimers:off globalDate:off globalDateInEffect:off globalJsonInEffect:off effectTryWithoutCatch:off globalErrorInEffectCatch:off globalErrorInEffectFailure:off effectFnOpportunity:off deterministicKeys:off matchBooleanToIsSuccess:off
import { CommandId, EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts";
import { projectThreadAwarenessV2 } from "@t3tools/shared/agentAwareness";
import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstat, realpath } from "node:fs/promises";
import { resolve } from "node:path";
import { promisify } from "node:util";
import type { OrchestratorV2 } from "../orchestration-v2/Orchestrator.ts";
import type { ProjectStoreV2 } from "../orchestration-v2/ProjectStore.ts";
import type { ProjectionStoreV2 } from "../orchestration-v2/ProjectionStore.ts";
import type { ServerSettingsService } from "../serverSettings.ts";
import { isRecord } from "./XtworkImBridgeHost.ts";
import {
  desktopContext,
  evaluateThreadAccess,
  hashArgs,
  imError,
  inside,
  parseAwarenessScopeStrict,
  type AwarenessScope,
} from "./XtworkImSecurity.ts";
import {
  registerLaunchCommitGuard,
  unregisterLaunchCommitGuard,
} from "./XtworkImService.ts";
import type { LeaderRecord, LeaderStore } from "./XtworkLeaderStore.ts";
import type { NavigatorItemRecord, NavigatorItemsStore } from "./XtworkNavigatorItems.ts";
import {
  classifyNavigatorTargetOwnership,
  resolveDefaultXiaotongModelSelection,
  resolveSnapshotThreadAncestors,
} from "./XtworkNavigatorScope.ts";

const execFileAsync = promisify(execFile);

function parseJsonArray(raw: string): readonly unknown[] | null {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export type PatrolKind =
  | "items_due"
  | "threads_attention"
  | "git_repo_health"
  | "pr_ci_watch"
  | "custom_digest";

export type PatrolOutcome = "silent_clean" | "flagged" | "woke_llm" | "skipped_paused" | "error";

export interface PatrolRecord {
  readonly id: string;
  readonly leaderId: string;
  readonly name: string;
  readonly kind: PatrolKind;
  readonly enabled: boolean;
  readonly intervalMinutes: number;
  readonly projectIds: readonly string[];
  readonly config: Record<string, unknown>;
  readonly lastRunAt: number | null;
  readonly nextRunAt: number | null;
  readonly lastFingerprint: string | null;
  readonly lastStatus: string;
  readonly lastSummary: string;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface PatrolRunRecord {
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

export interface PatrolSummaryView {
  readonly totalCount: number;
  readonly enabledCount: number;
  readonly lastOutcome: string | null;
  readonly tokensAvoidedTotal: number;
}

export interface PatrolCommandOutput {
  readonly stdout: string;
  readonly stderr: string;
  readonly ok: boolean;
}

export type PatrolCommandRunner = (input: {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly timeoutMs?: number;
}) => Promise<PatrolCommandOutput>;

const defaultCommandRunner: PatrolCommandRunner = async (input) => {
  try {
    const res = await execFileAsync(input.command, [...input.args], {
      cwd: input.cwd,
      timeout: input.timeoutMs ?? 5_000,
      maxBuffer: 256_000,
    });
    return { stdout: res.stdout ?? "", stderr: res.stderr ?? "", ok: true };
  } catch (error) {
    const rec = isRecord(error) ? error : {};
    return {
      stdout: typeof rec.stdout === "string" ? rec.stdout : "",
      stderr: typeof rec.stderr === "string" ? rec.stderr : error instanceof Error ? error.message : "",
      ok: false,
    };
  }
};

export function sanitizePatrolKind(raw: unknown): PatrolKind | null {
  if (
    raw === "items_due" ||
    raw === "threads_attention" ||
    raw === "git_repo_health" ||
    raw === "pr_ci_watch" ||
    raw === "custom_digest"
  ) {
    return raw;
  }
  return null;
}

function sanitizeProjectIds(raw: unknown): readonly string[] {
  if (!Array.isArray(raw)) return [];
  return [...new Set(raw.filter((item): item is string => typeof item === "string" && item.trim().length > 0))];
}

function parseJsonObject(raw: string | null | undefined): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function parseJsonStringArray(raw: string | null | undefined): readonly string[] {
  if (!raw) return [];
  try {
    return sanitizeProjectIds(JSON.parse(raw));
  } catch {
    return [];
  }
}

type PatrolRow = {
  readonly id: string;
  readonly leaderId: string;
  readonly name: string;
  readonly kind: string;
  readonly enabled: number;
  readonly intervalMinutes: number;
  readonly projectIdsJson: string;
  readonly configJson: string;
  readonly lastRunAt: number | null;
  readonly nextRunAt: number | null;
  readonly lastFingerprint: string | null;
  readonly lastStatus: string;
  readonly lastSummary: string;
  readonly createdAt: number;
  readonly updatedAt: number;
};

type PatrolRunRow = {
  readonly runId: string;
  readonly patrolId: string;
  readonly leaderId: string;
  readonly startedAt: number;
  readonly finishedAt: number;
  readonly outcome: string;
  readonly tokensAvoided: number;
  readonly fingerprint: string | null;
  readonly summary: string;
  readonly itemId: string | null;
};

function rowToPatrol(row: PatrolRow): PatrolRecord {
  return {
    id: row.id,
    leaderId: row.leaderId,
    name: row.name,
    kind: sanitizePatrolKind(row.kind) ?? "items_due",
    enabled: Number(row.enabled) === 1,
    intervalMinutes: Math.max(1, Number(row.intervalMinutes ?? 30)),
    projectIds: parseJsonStringArray(row.projectIdsJson),
    config: parseJsonObject(row.configJson),
    lastRunAt: row.lastRunAt === null || row.lastRunAt === undefined ? null : Number(row.lastRunAt),
    nextRunAt: row.nextRunAt === null || row.nextRunAt === undefined ? null : Number(row.nextRunAt),
    lastFingerprint: row.lastFingerprint,
    lastStatus: row.lastStatus,
    lastSummary: row.lastSummary,
    createdAt: Number(row.createdAt),
    updatedAt: Number(row.updatedAt),
  };
}

function rowToPatrolRun(row: PatrolRunRow): PatrolRunRecord {
  const outcome: PatrolOutcome =
    row.outcome === "silent_clean" ||
    row.outcome === "flagged" ||
    row.outcome === "woke_llm" ||
    row.outcome === "skipped_paused" ||
    row.outcome === "error"
      ? row.outcome
      : "silent_clean";
  return {
    runId: row.runId,
    patrolId: row.patrolId,
    leaderId: row.leaderId,
    startedAt: Number(row.startedAt),
    finishedAt: Number(row.finishedAt),
    outcome,
    tokensAvoided: Number(row.tokensAvoided ?? 0),
    fingerprint: row.fingerprint,
    summary: row.summary,
    itemId: row.itemId,
  };
}

function resolveAuthorizedProjectsForPatrol(
  leader: LeaderRecord,
  patrolProjectIds: readonly string[],
  allProjects: readonly { readonly id: string; readonly title: string; readonly workspaceRoot: string }[],
) {
  const scopeSet =
    leader.awarenessScope.kind === "projects"
      ? new Set(leader.awarenessScope.projectIds)
      : leader.awarenessScope.kind === "all_local"
        ? null
        : new Set<string>();
  const patrolSet = patrolProjectIds.length > 0 ? new Set(patrolProjectIds) : null;
  return allProjects.filter((proj) => {
    if (scopeSet !== null && !scopeSet.has(proj.id)) return false;
    if (patrolSet !== null && !patrolSet.has(proj.id)) return false;
    return true;
  });
}

export const makeNavigatorPatrolService = Effect.fnUntraced(function* (deps: {
  readonly leaders: LeaderStore;
  readonly items: NavigatorItemsStore;
  readonly projection?: ProjectionStoreV2["Service"];
  readonly projectStore?: ProjectStoreV2["Service"];
  readonly orchestrator?: OrchestratorV2["Service"];
  readonly settings?: ServerSettingsService["Service"];
  readonly commandRunner?: PatrolCommandRunner;
}) {
  const sql = yield* SqlClient.SqlClient;
  const runCommand = deps.commandRunner ?? defaultCommandRunner;

  yield* sql`CREATE TABLE IF NOT EXISTS xtwork_navigator_patrols (
    id TEXT PRIMARY KEY,
    leader_id TEXT NOT NULL,
    name TEXT NOT NULL,
    kind TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,
    interval_minutes INTEGER NOT NULL DEFAULT 30,
    project_ids_json TEXT NOT NULL DEFAULT '[]',
    config_json TEXT NOT NULL DEFAULT '{}',
    last_run_at INTEGER,
    last_outcome_at INTEGER,
    next_run_at INTEGER,
    last_fingerprint TEXT,
    last_status TEXT NOT NULL DEFAULT 'idle',
    last_summary TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`;
  const patrolCols = yield* sql<{ readonly name: string }>`PRAGMA table_info(xtwork_navigator_patrols)`;
  if (!patrolCols.some((c) => c.name === "last_outcome_at")) {
    yield* sql`ALTER TABLE xtwork_navigator_patrols ADD COLUMN last_outcome_at INTEGER`;
  }
  let lastOutcomeClock = 0;
  const nextOutcomeTimestamp = (candidateMs: number) => {
    lastOutcomeClock = Math.max(candidateMs, lastOutcomeClock + 1);
    return lastOutcomeClock;
  };
  yield* sql`CREATE INDEX IF NOT EXISTS idx_xtwork_patrols_leader
    ON xtwork_navigator_patrols(leader_id, enabled, next_run_at)`;

  yield* sql`CREATE TABLE IF NOT EXISTS xtwork_navigator_patrol_runs (
    run_id TEXT PRIMARY KEY,
    patrol_id TEXT NOT NULL,
    leader_id TEXT NOT NULL,
    started_at INTEGER NOT NULL,
    finished_at INTEGER NOT NULL,
    outcome TEXT NOT NULL,
    tokens_avoided INTEGER NOT NULL DEFAULT 1,
    fingerprint TEXT,
    summary TEXT NOT NULL DEFAULT '',
    item_id TEXT
  )`;
  yield* sql`CREATE INDEX IF NOT EXISTS idx_xtwork_patrol_runs_patrol
    ON xtwork_navigator_patrol_runs(patrol_id, started_at DESC)`;
  yield* sql`
    UPDATE xtwork_navigator_patrols
    SET last_outcome_at = COALESCE(
      (SELECT MAX(r.finished_at) FROM xtwork_navigator_patrol_runs r WHERE r.patrol_id = xtwork_navigator_patrols.id),
      last_run_at,
      updated_at
    )
    WHERE last_outcome_at IS NULL AND last_status != 'idle'
  `;

  const getPatrol = (patrolId: string) =>
    sql<PatrolRow>`
      SELECT id, leader_id AS "leaderId", name, kind, enabled, interval_minutes AS "intervalMinutes",
        project_ids_json AS "projectIdsJson", config_json AS "configJson",
        last_run_at AS "lastRunAt", next_run_at AS "nextRunAt", last_fingerprint AS "lastFingerprint",
        last_status AS "lastStatus", last_summary AS "lastSummary",
        created_at AS "createdAt", updated_at AS "updatedAt"
      FROM xtwork_navigator_patrols WHERE id = ${patrolId} LIMIT 1
    `.pipe(Effect.map(([row]) => (row ? rowToPatrol(row) : undefined)));

  const listPatrols = (leaderId: string) =>
    sql<PatrolRow>`
      SELECT id, leader_id AS "leaderId", name, kind, enabled, interval_minutes AS "intervalMinutes",
        project_ids_json AS "projectIdsJson", config_json AS "configJson",
        last_run_at AS "lastRunAt", next_run_at AS "nextRunAt", last_fingerprint AS "lastFingerprint",
        last_status AS "lastStatus", last_summary AS "lastSummary",
        created_at AS "createdAt", updated_at AS "updatedAt"
      FROM xtwork_navigator_patrols
      WHERE leader_id = ${leaderId}
      ORDER BY created_at ASC
    `.pipe(Effect.map((rows) => rows.map(rowToPatrol)));

  const listPatrolRuns = (patrolId: string, limit = 20) =>
    sql<PatrolRunRow>`
      SELECT run_id AS "runId", patrol_id AS "patrolId", leader_id AS "leaderId",
        started_at AS "startedAt", finished_at AS "finishedAt", outcome,
        tokens_avoided AS "tokensAvoided", fingerprint, summary, item_id AS "itemId"
      FROM xtwork_navigator_patrol_runs
      WHERE patrol_id = ${patrolId}
      ORDER BY started_at DESC
      LIMIT ${Math.max(1, Math.min(limit, 100))}
    `.pipe(Effect.map((rows) => rows.map(rowToPatrolRun)));

  const getPatrolRun = (runId: string) =>
    sql<PatrolRunRow>`
      SELECT run_id AS "runId", patrol_id AS "patrolId", leader_id AS "leaderId",
        started_at AS "startedAt", finished_at AS "finishedAt", outcome,
        tokens_avoided AS "tokensAvoided", fingerprint, summary, item_id AS "itemId"
      FROM xtwork_navigator_patrol_runs
      WHERE run_id = ${runId}
      LIMIT 1
    `.pipe(Effect.map(([row]) => rowToPatrolRun(row!)));

  const createPatrol = Effect.fnUntraced(function* (input: {
    readonly leaderId: string;
    readonly name: string;
    readonly kind: PatrolKind;
    readonly enabled?: boolean;
    readonly intervalMinutes?: number;
    readonly projectIds?: readonly string[];
    readonly config?: Record<string, unknown>;
  }) {
    const kind = sanitizePatrolKind(input.kind);
    if (!kind) return yield* imError("不支持的巡检类型。");
    const name = input.name.trim();
    if (!name) return yield* imError("巡检名称不能为空。");
    const intervalMinutes = Math.max(1, Math.min(Math.round(input.intervalMinutes ?? 30), 10_080));
    const enabled = input.enabled !== false;
    const now = Date.now();
    const id = `patrol-${randomUUID().slice(0, 10)}`;
    const nextRunAt = enabled ? now + intervalMinutes * 60_000 : null;
    yield* sql`
      INSERT INTO xtwork_navigator_patrols (
        id, leader_id, name, kind, enabled, interval_minutes, project_ids_json, config_json,
        last_run_at, next_run_at, last_fingerprint, last_status, last_summary, created_at, updated_at
      ) VALUES (
        ${id}, ${input.leaderId}, ${name}, ${kind}, ${enabled ? 1 : 0}, ${intervalMinutes},
        ${JSON.stringify(sanitizeProjectIds(input.projectIds))},
        ${JSON.stringify(isRecord(input.config) ? input.config : {})},
        ${null}, ${nextRunAt}, ${null}, 'idle', '', ${now}, ${now}
      )
    `;
    return (yield* getPatrol(id))!;
  });

  const updatePatrol = Effect.fnUntraced(function* (
    patrolId: string,
    leaderId: string,
    patch: Partial<{
      readonly name: string;
      readonly enabled: boolean;
      readonly intervalMinutes: number;
      readonly projectIds: readonly string[];
      readonly config: Record<string, unknown>;
    }>,
  ) {
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const current = yield* getPatrol(patrolId);
        if (!current || current.leaderId !== leaderId) return undefined;
        const now = Date.now();
        const nextName =
          patch.name !== undefined && patch.name.trim() ? patch.name.trim() : current.name;
        const nextEnabled = patch.enabled !== undefined ? patch.enabled : current.enabled;
        const nextInterval =
          patch.intervalMinutes !== undefined
            ? Math.max(1, Math.min(Math.round(patch.intervalMinutes), 10_080))
            : current.intervalMinutes;
        const nextProjectIds =
          patch.projectIds !== undefined ? sanitizeProjectIds(patch.projectIds) : current.projectIds;
        const nextConfig =
          patch.config !== undefined && isRecord(patch.config) ? patch.config : current.config;
        const nextRunAt = nextEnabled
          ? current.nextRunAt ?? now + nextInterval * 60_000
          : null;

        yield* sql`
          UPDATE xtwork_navigator_patrols
          SET name = ${nextName},
            enabled = ${nextEnabled ? 1 : 0},
            interval_minutes = ${nextInterval},
            project_ids_json = ${JSON.stringify(nextProjectIds)},
            config_json = ${JSON.stringify(nextConfig)},
            next_run_at = ${nextRunAt},
            updated_at = ${now}
          WHERE id = ${patrolId} AND leader_id = ${leaderId}
        `;
        return yield* getPatrol(patrolId);
      }),
    );
  });

  const deletePatrol = (patrolId: string, leaderId: string) =>
    sql<{ readonly id: string }>`
      DELETE FROM xtwork_navigator_patrols WHERE id = ${patrolId} AND leader_id = ${leaderId} RETURNING id
    `.pipe(Effect.map((rows) => rows.length > 0));

  const disablePatrolsForLeader = (leaderId: string) =>
    sql`
      UPDATE xtwork_navigator_patrols
      SET enabled = 0, next_run_at = NULL, updated_at = ${Date.now()}
      WHERE leader_id = ${leaderId}
    `.pipe(Effect.asVoid);

  const isProjectInScope = (scope: AwarenessScope, projectId: string): boolean => {
    if (scope.kind === "all_local") return true;
    if (scope.kind === "projects") return scope.projectIds.includes(projectId);
    return false;
  };

  const parseAwarenessScopeJson = (raw: string): AwarenessScope | null => {
    try {
      const strict = parseAwarenessScopeStrict(JSON.parse(raw));
      return strict.ok ? strict.value : null;
    } catch {
      return null;
    }
  };

  const parsePatrolGuardSettings = (
    projectIdsJson: string,
    configJson: string,
  ): { readonly projectIds: readonly string[]; readonly wakeEnabled: boolean } | null => {
    try {
      const projectIds = sanitizeProjectIds(JSON.parse(projectIdsJson));
      const parsedCfg = JSON.parse(configJson);
      const wakeEnabled = isRecord(parsedCfg) && parsedCfg.wakeLlmOnDelta === true;
      return { projectIds, wakeEnabled };
    } catch {
      return null;
    }
  };

  const runDeterministicPrecheck = Effect.fnUntraced(function* (
    patrol: PatrolRecord,
    leader: LeaderRecord,
    nowMs: number,
    mustStayEnabled: boolean,
  ) {
    let allProjects: Array<{ readonly id: string; readonly title: string; readonly workspaceRoot: string }> = [];
    if (deps.projectStore) {
      const shellsRes = yield* deps.projectStore.listShells().pipe(Effect.result);
      if (shellsRes._tag === "Failure") {
        const msg = shellsRes.failure instanceof Error ? shellsRes.failure.message : String(shellsRes.failure);
        return {
          findings: [] as Array<Record<string, unknown>>,
          error: `读取项目列表失败：${msg}`,
          headline: `读取项目列表失败：${msg}`,
        };
      }
      allProjects = shellsRes.success.map((s) => ({
        id: s.id as string,
        title: s.title,
        workspaceRoot: s.workspaceRoot,
      }));
    }
    const authorizedProjects = resolveAuthorizedProjectsForPatrol(leader, patrol.projectIds, allProjects);

    if (patrol.kind === "items_due") {
      const staleHours =
        typeof patrol.config.staleHours === "number" && patrol.config.staleHours > 0
          ? patrol.config.staleHours
          : 24;
      const staleBefore = nowMs - staleHours * 3_600_000;
      const wakeRes = yield* deps.items
        .wakeDueSnoozedItems(nowMs, leader.id, () =>
          Effect.gen(function* () {
            const [leaderRow] = yield* sql<{ readonly status: string }>`
              SELECT status FROM xtwork_leaders WHERE id = ${leader.id} LIMIT 1
            `;
            const [patrolRow] = yield* sql<{ readonly enabled: number }>`
              SELECT enabled FROM xtwork_navigator_patrols WHERE id = ${patrol.id} LIMIT 1
            `;
            return (
              leaderRow !== undefined &&
              leaderRow.status === "active" &&
              patrolRow !== undefined &&
              (!mustStayEnabled || Number(patrolRow.enabled) === 1)
            );
          }),
        )
        .pipe(Effect.result);
      if (wakeRes._tag === "Failure") {
        const msg = wakeRes.failure instanceof Error ? wakeRes.failure.message : String(wakeRes.failure);
        return {
          findings: [] as Array<Record<string, unknown>>,
          error: `唤醒到期延后事项失败：${msg}`,
          headline: `唤醒到期延后事项失败：${msg}`,
        };
      }
      const itemsRes = yield* deps.items
        .listItems({
          leaderId: leader.id,
          includeClosed: false,
          excludeSourceOrigin: "patrol",
          limit: 200,
        })
        .pipe(Effect.result);
      if (itemsRes._tag === "Failure") {
        const msg =
          itemsRes.failure instanceof Error ? itemsRes.failure.message : String(itemsRes.failure);
        return {
          findings: [] as Array<Record<string, unknown>>,
          error: `读取事项列表失败：${msg}`,
          headline: `读取事项列表失败：${msg}`,
        };
      }
      const owedRes = yield* deps.items.listOwedMailEvents(leader.id).pipe(Effect.result);
      if (owedRes._tag === "Failure") {
        const msg =
          owedRes.failure instanceof Error ? owedRes.failure.message : String(owedRes.failure);
        return {
          findings: [] as Array<Record<string, unknown>>,
          error: `读取未提醒事项事件失败：${msg}`,
          headline: `读取未提醒事项事件失败：${msg}`,
        };
      }
      const items = itemsRes.success.filter((item) => item.sourceOrigin !== "patrol");
      const owedEvents = owedRes.success.filter((evt) => evt.actorKind !== "patrol");
      const waitingItems = items.filter((item) => item.status === "waiting_user");
      const staleItems = items.filter(
        (item) => item.status === "in_progress" && item.updatedAt <= staleBefore,
      );
      const findings = [
        ...waitingItems.map((i) => ({ kind: "waiting_user", id: i.id, title: i.title, version: i.version })),
        ...staleItems.map((i) => ({ kind: "stale_in_progress", id: i.id, title: i.title, version: i.version })),
        ...owedEvents.map((e) => ({ kind: "owed_mail", id: e.eventId, itemId: e.itemId, action: e.action })),
      ];
      return {
        findings,
        headline:
          findings.length > 0
            ? `发现 ${waitingItems.length} 项待确认、${staleItems.length} 项超期滞留、${owedEvents.length} 条未提醒变更`
            : "事项状态正常，无阻塞与超期项",
      };
    }

    if (patrol.kind === "threads_attention") {
      if (!deps.projection) {
        return {
          findings: [] as Array<Record<string, unknown>>,
          headline: "受权对话均运行正常",
        };
      }
      const snapshotRes = yield* deps.projection.getAgentAwarenessSnapshot().pipe(Effect.result);
      if (snapshotRes._tag === "Failure") {
        const msg =
          snapshotRes.failure instanceof Error ? snapshotRes.failure.message : String(snapshotRes.failure);
        return {
          findings: [] as Array<Record<string, unknown>>,
          error: `读取对话快照失败：${msg}`,
          headline: `读取对话快照失败：${msg}`,
        };
      }
      const snapshot = snapshotRes.success;
      const projectIdsAllowed = new Set(authorizedProjects.map((p) => p.id));
      const callerThreadId = leader.pinnedThreadId ?? `xtwork-leader-${leader.id}-patrol`;
      const threadsById = new Map(snapshot.threads.map((t) => [t.id as string, t]));
      const findings: Array<Record<string, unknown>> = [];
      for (const thread of snapshot.threads) {
        if (thread.archivedAt !== null) continue;
        if (leader.awarenessScope.kind === "none") continue;
        if (patrol.projectIds.length > 0 && !projectIdsAllowed.has(thread.projectId)) continue;
        const resolvedAncestry = resolveSnapshotThreadAncestors(thread, threadsById);
        const ownership = classifyNavigatorTargetOwnership(
          {
            threadId: thread.id,
            projectId: thread.projectId ?? null,
            forkedFromThreadId: resolvedAncestry.forkedFromThreadId,
            parentThreadId: resolvedAncestry.parentThreadId,
            rootThreadId: resolvedAncestry.rootThreadId,
            ancestorThreadIds: resolvedAncestry.ancestorThreadIds,
          },
          deps.leaders,
        );
        const access = evaluateThreadAccess({
          caller: { ...desktopContext, leaderId: leader.id },
          callerLeaderId: leader.id,
          callerThreadId,
          awarenessScope: leader.awarenessScope,
          action: "history_read",
          target: {
            threadId: thread.id,
            projectId: thread.projectId ?? null,
            isProtected: ownership.isProtected,
            isLeaderDesktop: ownership.isLeaderDesktop,
            replyAudience: ownership.replyAudience,
            leaderId: ownership.ownerLeaderId,
            connectionId: ownership.connectionId,
            chatId: ownership.chatId,
            parentThreadId: resolvedAncestry.parentThreadId ?? resolvedAncestry.forkedFromThreadId,
            rootThreadId: resolvedAncestry.rootThreadId,
          },
        });
        if (!access.allowed) continue;
        const view = projectThreadAwarenessV2({
          environmentId: EnvironmentId.make("local"),
          project: { title: thread.projectId },
          thread,
        });
        if (!view) continue;
        if (
          view.phase === "failed" ||
          view.phase === "waiting_for_approval" ||
          view.phase === "waiting_for_input"
        ) {
          findings.push({
            threadId: thread.id,
            projectId: thread.projectId,
            title: thread.title,
            phase: view.phase,
            headline: view.headline,
          });
        }
      }
      return {
        findings,
        headline:
          findings.length > 0
            ? `发现 ${findings.length} 个需要关注的受权对话`
            : "受权对话均运行正常",
      };
    }

    const inspectGitRepoContainment = async (
      workspaceRoot: string,
    ): Promise<{
      readonly repoDetected: boolean;
      readonly contained: boolean;
      readonly isRepoRoot: boolean;
      readonly probeError?: string;
    }> => {
      const topRes = await runCommand({
        command: "git",
        args: ["rev-parse", "--show-toplevel"],
        cwd: workspaceRoot,
        timeoutMs: 5_000,
      }).catch((error) => ({
        stdout: "",
        stderr: error instanceof Error ? error.message : "git rev-parse execution failed",
        ok: false,
      }));
      if (!topRes.ok) {
        const errText = topRes.stderr.trim();
        if (/not a git repository/iu.test(errText)) {
          return { repoDetected: false, contained: false, isRepoRoot: false };
        }
        return {
          repoDetected: false,
          contained: false,
          isRepoRoot: false,
          probeError: errText || "git rev-parse failed",
        };
      }
      const topLevel = topRes.stdout.trim();
      if (!topLevel) {
        return { repoDetected: false, contained: false, isRepoRoot: false };
      }
      try {
        const wsStat = await lstat(workspaceRoot);
        if (wsStat.isSymbolicLink() || !wsStat.isDirectory()) {
          return { repoDetected: true, contained: false, isRepoRoot: false };
        }
        const [realTop, realWs] = await Promise.all([realpath(topLevel), realpath(workspaceRoot)]);
        return {
          repoDetected: true,
          contained: inside(realTop, realWs),
          isRepoRoot: realTop === realWs,
        };
      } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") {
          const resolvedTop = resolve(topLevel);
          const resolvedWs = resolve(workspaceRoot);
          return {
            repoDetected: true,
            contained: inside(resolvedTop, resolvedWs),
            isRepoRoot: resolvedTop === resolvedWs,
          };
        }
        return { repoDetected: true, contained: false, isRepoRoot: false };
      }
    };

    const validateGitRepoContainment = async (workspaceRoot: string): Promise<boolean> => {
      const info = await inspectGitRepoContainment(workspaceRoot);
      return info.contained;
    };

    if (patrol.kind === "git_repo_health") {
      const findings: Array<Record<string, unknown>> = [];
      const projectErrors: Array<{ readonly projectId: string; readonly message: string }> = [];
      for (const proj of authorizedProjects) {
        if (!proj.workspaceRoot) continue;
        const repoInfo = yield* Effect.tryPromise(() =>
          inspectGitRepoContainment(proj.workspaceRoot),
        ).pipe(
          Effect.orElseSucceed(() => ({
            repoDetected: false,
            contained: false,
            isRepoRoot: false,
            probeError: "git rev-parse failed",
          })),
        );
        if (repoInfo.probeError) {
          projectErrors.push({ projectId: proj.id, message: `${proj.title}: ${repoInfo.probeError}` });
          continue;
        }
        if (!repoInfo.contained) continue;
        const statusRes = yield* Effect.tryPromise(() =>
          runCommand({
            command: "git",
            args: ["status", "--porcelain", "--", "."],
            cwd: proj.workspaceRoot,
            timeoutMs: 5_000,
          }),
        ).pipe(Effect.orElseSucceed(() => ({ stdout: "", stderr: "git status failed", ok: false })));
        if (!statusRes.ok) {
          projectErrors.push({
            projectId: proj.id,
            message: `${proj.title}: ${statusRes.stderr.trim() || "git status failed"}`,
          });
          continue;
        }
        const dirtyLines = statusRes.stdout
          .split(/\r?\n/u)
          .map((line) => line.trim())
          .filter(Boolean);
        let ahead = 0;
        let behind = 0;
        if (repoInfo.isRepoRoot) {
          const aheadRes = yield* Effect.tryPromise({
            try: () =>
              runCommand({
                command: "git",
                args: ["rev-list", "--left-right", "--count", "HEAD...@{u}"],
                cwd: proj.workspaceRoot,
                timeoutMs: 5_000,
              }),
            catch: (cause) => {
              const rec = cause as { readonly stderr?: unknown; readonly message?: unknown } | null;
              return typeof rec?.stderr === "string"
                ? rec.stderr
                : Buffer.isBuffer(rec?.stderr)
                  ? rec.stderr.toString("utf8")
                  : typeof rec?.message === "string"
                    ? rec.message
                    : "git rev-list failed";
            },
          }).pipe(Effect.catch((stderr) => Effect.succeed({ stdout: "", stderr, ok: false })));
          if (!aheadRes.ok) {
            const stderr = aheadRes.stderr.trim();
            if (
              !/no upstream|does not point to a branch|no tracked branch|unknown revision|ambiguous argument.*@\{u\}/iu.test(
                stderr,
              )
            ) {
              projectErrors.push({
                projectId: proj.id,
                message: `${proj.title}: ${stderr || "git rev-list failed"}`,
              });
            }
          } else {
            const aheadParts = aheadRes.stdout.trim().split(/\s+/u);
            ahead = Number(aheadParts[0] ?? 0);
            behind = Number(aheadParts[1] ?? 0);
          }
        }
        if (dirtyLines.length > 0 || behind > 0 || ahead > 0) {
          findings.push({
            projectId: proj.id,
            projectTitle: proj.title,
            dirtyCount: dirtyLines.length,
            ahead,
            behind,
            sample: dirtyLines.slice(0, 5),
          });
        }
      }
      const errorText = projectErrors.length > 0 ? projectErrors.map((e) => e.message).join("; ") : undefined;
      return {
        findings,
        projectErrors,
        ...(errorText ? { error: errorText } : {}),
        headline: errorText
          ? findings.length > 0
            ? `检测到 ${findings.length} 个仓库存在未提交改动或分支同步差异，部分仓库检查失败：${errorText}`
            : `仓库健康巡检失败：${errorText}`
          : findings.length > 0
            ? `检测到 ${findings.length} 个仓库存在未提交改动或分支同步差异`
            : "授权仓库工作区干净且分支同步正常",
      };
    }

    if (patrol.kind === "pr_ci_watch") {
      const findings: Array<Record<string, unknown>> = [];
      const projectErrors: Array<{ readonly projectId: string; readonly message: string }> = [];
      for (const proj of authorizedProjects) {
        if (!proj.workspaceRoot) continue;
        const repoInfo = yield* Effect.tryPromise(() =>
          inspectGitRepoContainment(proj.workspaceRoot),
        ).pipe(
          Effect.orElseSucceed(() => ({
            repoDetected: false,
            contained: false,
            isRepoRoot: false,
            probeError: "git rev-parse failed",
          })),
        );
        if (repoInfo.probeError) {
          projectErrors.push({ projectId: proj.id, message: `${proj.title}: ${repoInfo.probeError}` });
          continue;
        }
        if (repoInfo.repoDetected && (!repoInfo.contained || !repoInfo.isRepoRoot)) {
          continue;
        }
        const runsRes = yield* Effect.tryPromise(() =>
          runCommand({
            command: "gh",
            args: ["run", "list", "--status", "failure", "--limit", "5", "--json", "databaseId,name,headBranch,url"],
            cwd: proj.workspaceRoot,
            timeoutMs: 5_000,
          }),
        ).pipe(Effect.orElseSucceed(() => ({ stdout: "", stderr: "gh run list execution failed", ok: false })));
        if (!runsRes.ok) {
          projectErrors.push({
            projectId: proj.id,
            message: `${proj.title}: ${runsRes.stderr.trim() || "gh run list failed"}`,
          });
        } else if (!runsRes.stdout.trim()) {
          projectErrors.push({ projectId: proj.id, message: `${proj.title}: empty gh run list output` });
        } else {
          const runs = parseJsonArray(runsRes.stdout);
          if (runs === null) {
            projectErrors.push({ projectId: proj.id, message: `${proj.title}: invalid gh run list JSON` });
          } else if (runs.length > 0) {
            findings.push({
              kind: "ci_failures",
              projectId: proj.id,
              projectTitle: proj.title,
              failedRuns: runs.slice(0, 5),
            });
          }
        }

        const prsRes = yield* Effect.tryPromise(() =>
          runCommand({
            command: "gh",
            args: ["pr", "list", "--state", "open", "--limit", "10", "--json", "number,title,headRefName,reviewDecision,url,updatedAt"],
            cwd: proj.workspaceRoot,
            timeoutMs: 5_000,
          }),
        ).pipe(Effect.orElseSucceed(() => ({ stdout: "", stderr: "gh pr list execution failed", ok: false })));
        if (!prsRes.ok) {
          projectErrors.push({
            projectId: proj.id,
            message: `${proj.title}: ${prsRes.stderr.trim() || "gh pr list failed"}`,
          });
        } else if (!prsRes.stdout.trim()) {
          projectErrors.push({ projectId: proj.id, message: `${proj.title}: empty gh pr list output` });
        } else {
          const prs = parseJsonArray(prsRes.stdout);
          if (prs === null) {
            projectErrors.push({ projectId: proj.id, message: `${proj.title}: invalid gh pr list JSON` });
          } else if (prs.length > 0) {
            findings.push({
              kind: "open_prs",
              projectId: proj.id,
              projectTitle: proj.title,
              openPrs: prs.slice(0, 10),
            });
          }
        }
      }
      const errorText = projectErrors.length > 0 ? projectErrors.map((e) => e.message).join("; ") : undefined;
      if (errorText) {
        return {
          findings,
          projectErrors,
          error: errorText,
          headline:
            findings.length > 0
              ? `检测到 ${findings.length} 项 PR 或 CI 告警（部分仓库巡检失败：${errorText}）`
              : `PR/CI 巡检执行失败：${errorText}`,
        };
      }
      return {
        findings,
        projectErrors,
        headline:
          findings.length > 0
            ? `检测到 ${findings.length} 项 PR 或 CI 告警`
            : "未检测到开放 PR 异常或 CI 失败",
      };
    }

    const since = patrol.lastRunAt ?? 0;
    const trackedItemsById = new Map<string, NavigatorItemRecord>();
    let itemCursor: { readonly updatedAt: number; readonly id: string } | undefined;
    while (true) {
      const trackedRes = yield* deps.items
        .listItems({
          leaderId: leader.id,
          statuses: ["done", "open", "in_progress", "waiting_user"],
          includeClosed: true,
          excludeSourceOrigin: "patrol",
          orderByUpdatedAsc: true,
          ...(itemCursor !== undefined ? { updatedAfterCursor: itemCursor } : { updatedAfter: since }),
          limit: 200,
        })
        .pipe(Effect.result);
      if (trackedRes._tag === "Failure") {
        const msg =
          trackedRes.failure instanceof Error
            ? trackedRes.failure.message
            : String(trackedRes.failure);
        return {
          findings: [] as Array<Record<string, unknown>>,
          projectErrors: [{ message: `读取事项列表失败：${msg}` }],
          error: `读取事项列表失败：${msg}`,
          headline: `定时汇总巡检失败：读取事项列表失败：${msg}`,
        };
      }
      const page = trackedRes.success;
      for (const item of page) {
        if (item.sourceOrigin !== "patrol") {
          trackedItemsById.set(item.id, item);
        }
      }
      if (page.length < 200) {
        break;
      }
      const last = page.at(-1);
      if (!last) {
        break;
      }
      if (
        itemCursor !== undefined &&
        last.updatedAt === itemCursor.updatedAt &&
        last.id === itemCursor.id
      ) {
        break;
      }
      itemCursor = { updatedAt: last.updatedAt, id: last.id };
    }
    const trackedItems = Array.from(trackedItemsById.values());
    const changedItems: typeof trackedItems = [];
    const digestErrors: Array<{ readonly projectId?: string; readonly message: string }> = [];
    for (const item of trackedItems) {
      if (item.updatedAt <= since) continue;
      if (item.createdAt > since) {
        changedItems.push(item);
        continue;
      }
      let afterSeq = 0;
      let matchedEvent = false;
      while (true) {
        const eventsRes = yield* deps.items
          .getItemEvents(item.id, { afterSeq, limit: 500 })
          .pipe(Effect.result);
        if (eventsRes._tag === "Failure") {
          const msg =
            eventsRes.failure instanceof Error ? eventsRes.failure.message : String(eventsRes.failure);
          digestErrors.push({ message: `读取事项 ${item.id} 变更历史失败：${msg}` });
          break;
        }
        const batch = eventsRes.success;
        if (batch.some((evt) => evt.createdAt > since && evt.actorKind !== "patrol")) {
          matchedEvent = true;
          break;
        }
        if (batch.length < 500) {
          break;
        }
        const nextAfterSeq = batch.at(-1)?.seq ?? afterSeq;
        if (nextAfterSeq <= afterSeq) {
          break;
        }
        afterSeq = nextAfterSeq;
      }
      if (matchedEvent) {
        changedItems.push(item);
      }
    }
    const repoCommits: Array<Record<string, unknown>> = [];
    for (const proj of authorizedProjects) {
      if (!proj.workspaceRoot) continue;
      const repoInfo = yield* Effect.tryPromise(() =>
        inspectGitRepoContainment(proj.workspaceRoot),
      ).pipe(
        Effect.orElseSucceed(() => ({
          repoDetected: false,
          contained: false,
          isRepoRoot: false,
          probeError: "git rev-parse failed",
        })),
      );
      if ("probeError" in repoInfo && repoInfo.probeError) {
        digestErrors.push({ projectId: proj.id, message: `${proj.title}: ${repoInfo.probeError}` });
        continue;
      }
      if (!repoInfo.contained) continue;
      const logRes = yield* Effect.tryPromise(() =>
        runCommand({
          command: "git",
          args: ["log", "-n", "5", "--oneline", `--since=${Math.floor(since / 1000)}`, "--", "."],
          cwd: proj.workspaceRoot,
          timeoutMs: 5_000,
        }),
      ).pipe(Effect.orElseSucceed(() => ({ stdout: "", stderr: "git log execution failed", ok: false })));
      if (!logRes.ok) {
        digestErrors.push({
          projectId: proj.id,
          message: `${proj.title}: ${logRes.stderr.trim() || "git log failed"}`,
        });
        continue;
      }
      if (logRes.stdout.trim()) {
        repoCommits.push({
          projectId: proj.id,
          projectTitle: proj.title,
          commits: logRes.stdout.trim().split(/\r?\n/u).slice(0, 5),
        });
      }
    }
    const findings = [
      ...changedItems.map((i) => ({ kind: "item", id: i.id, title: i.title, status: i.status, updatedAt: i.updatedAt })),
      ...repoCommits,
    ];
    if (digestErrors.length > 0) {
      const errorText = digestErrors.map((e) => e.message).join("; ");
      return {
        findings,
        projectErrors: digestErrors,
        error: errorText,
        headline:
          findings.length > 0
            ? `汇总 ${changedItems.length} 项事项变动与 ${repoCommits.length} 个仓库新提交（部分仓库失败：${errorText}）`
            : `定时汇总巡检失败：${errorText}`,
      };
    }
    return {
      findings,
      projectErrors: digestErrors,
      headline:
        findings.length > 0
          ? `汇总 ${changedItems.length} 项事项变动与 ${repoCommits.length} 个仓库新提交`
          : "自上次汇总以来暂无新变更",
    };
  });

  const patrolRunLocks = new Map<string, Semaphore.Semaphore>();
  const getPatrolRunLock = (patrolId: string) => {
    let lock = patrolRunLocks.get(patrolId);
    if (!lock) {
      lock = Semaphore.makeUnsafe(1);
      patrolRunLocks.set(patrolId, lock);
    }
    return lock;
  };

  const runPatrolNow = (
    patrolId: string,
    leaderId: string,
    options?: { readonly force?: boolean; readonly nowMs?: number; readonly requireEnabled?: boolean },
  ) =>
    getPatrolRunLock(patrolId).withPermit(
      Effect.gen(function* () {
        const startedAt = options?.nowMs ?? Date.now();
        const patrol = yield* getPatrol(patrolId);
        if (!patrol || patrol.leaderId !== leaderId) {
          return yield* imError("找不到对应的巡检任务。");
        }
        if (options?.requireEnabled && !patrol.enabled) {
          const finishedAt = nextOutcomeTimestamp(Date.now());
          const runId = `prun-${randomUUID().slice(0, 10)}`;
          yield* sql.withTransaction(
            Effect.gen(function* () {
              const [freshSchedule] = yield* sql<{
                readonly enabled: number;
                readonly intervalMinutes: number;
                readonly lastFingerprint: string | null;
              }>`
                SELECT enabled, interval_minutes AS "intervalMinutes", last_fingerprint AS "lastFingerprint"
                FROM xtwork_navigator_patrols
                WHERE id = ${patrol.id}
                LIMIT 1
              `;
              if (freshSchedule) {
                const effectiveNextRunAt =
                  Number(freshSchedule.enabled) === 1
                    ? startedAt + Math.max(1, Number(freshSchedule.intervalMinutes)) * 60_000
                    : null;
                yield* sql`
                  UPDATE xtwork_navigator_patrols
                  SET next_run_at = ${effectiveNextRunAt}, last_status = 'skipped_paused', last_outcome_at = ${finishedAt}, updated_at = ${finishedAt}
                  WHERE id = ${patrol.id}
                `;
              }
              yield* sql`
                INSERT INTO xtwork_navigator_patrol_runs (
                  run_id, patrol_id, leader_id, started_at, finished_at, outcome, tokens_avoided, fingerprint, summary, item_id
                ) VALUES (
                  ${runId}, ${patrol.id}, ${leaderId}, ${startedAt}, ${finishedAt}, 'skipped_paused', 1, ${freshSchedule?.lastFingerprint ?? patrol.lastFingerprint}, '巡检已停用，跳过定时执行。', ${null}
                )
              `;
            }),
          );
          return yield* getPatrolRun(runId);
        }
        const leader = yield* deps.leaders.getLeader(leaderId);
        if (!leader || leader.status !== "active") {
          const finishedAt = nextOutcomeTimestamp(Date.now());
          const runId = `prun-${randomUUID().slice(0, 10)}`;
          yield* sql.withTransaction(
            Effect.gen(function* () {
              const [freshSchedule] = yield* sql<{
                readonly enabled: number;
                readonly intervalMinutes: number;
                readonly lastFingerprint: string | null;
              }>`
                SELECT enabled, interval_minutes AS "intervalMinutes", last_fingerprint AS "lastFingerprint"
                FROM xtwork_navigator_patrols
                WHERE id = ${patrol.id}
                LIMIT 1
              `;
              if (freshSchedule) {
                const effectiveNextRunAt =
                  Number(freshSchedule.enabled) === 1
                    ? startedAt + Math.max(1, Number(freshSchedule.intervalMinutes)) * 60_000
                    : null;
                yield* sql`
                  UPDATE xtwork_navigator_patrols
                  SET next_run_at = ${effectiveNextRunAt}, last_status = 'skipped_paused', last_outcome_at = ${finishedAt}, updated_at = ${finishedAt}
                  WHERE id = ${patrol.id}
                `;
              }
              yield* sql`
                INSERT INTO xtwork_navigator_patrol_runs (
                  run_id, patrol_id, leader_id, started_at, finished_at, outcome, tokens_avoided, fingerprint, summary, item_id
                ) VALUES (
                  ${runId}, ${patrol.id}, ${leaderId}, ${startedAt}, ${finishedAt}, 'skipped_paused', 1, ${freshSchedule?.lastFingerprint ?? patrol.lastFingerprint}, '领航员未激活，跳过巡检。', ${null}
                )
              `;
            }),
          );
          return yield* getPatrolRun(runId);
        }

        const mustStayEnabled = options?.requireEnabled === true || patrol.enabled;
        const precheckRes = yield* runDeterministicPrecheck(
          patrol,
          leader,
          startedAt,
          mustStayEnabled,
        ).pipe(Effect.result);
        const precheckFailure: unknown =
          precheckRes._tag === "Failure" ? precheckRes.failure : undefined;
        const precheck =
          precheckRes._tag === "Success"
            ? precheckRes.success
            : {
                findings: [] as Array<Record<string, unknown>>,
                error:
                  precheckFailure instanceof Error
                    ? precheckFailure.message
                    : String(precheckFailure),
                headline: `巡检预检失败：${
                  precheckFailure instanceof Error
                    ? precheckFailure.message
                    : String(precheckFailure)
                }`,
              };
        const postTx = yield* sql.withTransaction(
          Effect.gen(function* () {
            const freshPatrol = yield* getPatrol(patrol.id);
            const [freshLeaderRow] = yield* sql<{
              readonly id: string;
              readonly status: string;
              readonly pinnedThreadId: string | null;
              readonly awarenessScopeJson: string;
            }>`
              SELECT id, status, pinned_thread_id AS "pinnedThreadId",
                awareness_scope_json AS "awarenessScopeJson"
              FROM xtwork_leaders WHERE id = ${leaderId} LIMIT 1
            `;
            const freshScope = freshLeaderRow
              ? parseAwarenessScopeJson(freshLeaderRow.awarenessScopeJson)
              : null;
            if (
              !freshPatrol ||
              !freshLeaderRow ||
              freshLeaderRow.status !== "active" ||
              !freshScope ||
              (mustStayEnabled && !freshPatrol.enabled)
            ) {
              const finishedAt = nextOutcomeTimestamp(Date.now());
              const runId = `prun-${randomUUID().slice(0, 10)}`;
              if (freshPatrol) {
                const freshNextRunAt = freshPatrol.enabled
                  ? startedAt + freshPatrol.intervalMinutes * 60_000
                  : null;
                yield* sql`
                  UPDATE xtwork_navigator_patrols
                  SET next_run_at = ${freshNextRunAt}, last_status = 'skipped_paused', last_outcome_at = ${finishedAt}, updated_at = ${finishedAt}
                  WHERE id = ${freshPatrol.id}
                `;
                yield* sql`
                  INSERT INTO xtwork_navigator_patrol_runs (
                    run_id, patrol_id, leader_id, started_at, finished_at, outcome, tokens_avoided, fingerprint, summary, item_id
                  ) VALUES (
                    ${runId}, ${freshPatrol.id}, ${leaderId}, ${startedAt}, ${finishedAt}, 'skipped_paused', 1, ${freshPatrol.lastFingerprint}, '预检期间领航员已暂停或巡检已停用，已放弃告警与唤醒。', ${null}
                  )
                `;
                return { done: true as const, run: yield* getPatrolRun(runId) };
              }
              return {
                done: true as const,
                run: {
                  runId,
                  patrolId: patrol.id,
                  leaderId,
                  startedAt,
                  finishedAt,
                  outcome: "skipped_paused" as const,
                  tokensAvoided: 1,
                  fingerprint: patrol.lastFingerprint,
                  summary: "巡检已被移除，已跳过。",
                  itemId: null,
                },
              };
            }
            const nextRunAt = freshPatrol.enabled ? startedAt + freshPatrol.intervalMinutes * 60_000 : null;
            const isProjectAuthorizedNow = (pid: string): boolean => {
              if (!isProjectInScope(freshScope, pid)) return false;
              if (freshPatrol.projectIds.length > 0 && !freshPatrol.projectIds.includes(pid)) {
                return false;
              }
              return true;
            };
            const authorizedFindings = precheck.findings.filter((finding) => {
              const rec = finding as Record<string, unknown>;
              if (typeof rec.projectId !== "string") return true;
              return isProjectAuthorizedNow(rec.projectId);
            });
            const rawProjectErrors =
              "projectErrors" in precheck && Array.isArray(precheck.projectErrors)
                ? precheck.projectErrors
                : undefined;
            const authorizedProjectErrors = rawProjectErrors
              ? rawProjectErrors.filter(
                  (errItem) => !errItem.projectId || isProjectAuthorizedNow(errItem.projectId),
                )
              : undefined;
            const precheckError =
              authorizedProjectErrors !== undefined
                ? authorizedProjectErrors.length > 0
                  ? authorizedProjectErrors.map((e) => e.message).join("; ")
                  : undefined
                : "error" in precheck && precheck.error
                  ? precheck.error
                  : undefined;
            const droppedFindings = authorizedFindings.length < precheck.findings.length;
            const droppedErrors =
              rawProjectErrors !== undefined &&
              authorizedProjectErrors !== undefined &&
              authorizedProjectErrors.length < rawProjectErrors.length;
            const droppedByRevocation = droppedFindings || droppedErrors;
            const effectiveHeadline = droppedByRevocation
              ? precheckError
                ? authorizedFindings.length > 0
                  ? `检测到 ${authorizedFindings.length} 项受权巡检告警（部分受权检查失败：${precheckError}）`
                  : `受权巡检失败：${precheckError}`
                : authorizedFindings.length > 0
                  ? `检测到 ${authorizedFindings.length} 项受权巡检告警`
                  : "授权范围在预检期间收紧，已忽略撤权项目告警。"
              : precheck.headline;

            if (precheckError && authorizedFindings.length === 0) {
              const finishedAt = nextOutcomeTimestamp(Date.now());
              const runId = `prun-${randomUUID().slice(0, 10)}`;
              yield* sql`
                UPDATE xtwork_navigator_patrols
                SET next_run_at = ${nextRunAt},
                  last_status = 'error', last_outcome_at = ${finishedAt}, last_summary = ${effectiveHeadline}, updated_at = ${finishedAt}
                WHERE id = ${freshPatrol.id}
              `;
              yield* sql`
                INSERT INTO xtwork_navigator_patrol_runs (
                  run_id, patrol_id, leader_id, started_at, finished_at, outcome, tokens_avoided, fingerprint, summary, item_id
                ) VALUES (
                  ${runId}, ${freshPatrol.id}, ${freshLeaderRow.id}, ${startedAt}, ${finishedAt}, 'error', 1, ${freshPatrol.lastFingerprint}, ${effectiveHeadline}, ${null}
                )
              `;
              return { done: true as const, run: yield* getPatrolRun(runId) };
            }
            if (droppedByRevocation && authorizedFindings.length === 0) {
              const finishedAt = nextOutcomeTimestamp(Date.now());
              const runId = `prun-${randomUUID().slice(0, 10)}`;
              yield* sql`
                UPDATE xtwork_navigator_patrols
                SET next_run_at = ${nextRunAt},
                  last_status = 'skipped_paused', last_outcome_at = ${finishedAt}, last_summary = ${effectiveHeadline}, updated_at = ${finishedAt}
                WHERE id = ${freshPatrol.id}
              `;
              yield* sql`
                INSERT INTO xtwork_navigator_patrol_runs (
                  run_id, patrol_id, leader_id, started_at, finished_at, outcome, tokens_avoided, fingerprint, summary, item_id
                ) VALUES (
                  ${runId}, ${freshPatrol.id}, ${freshLeaderRow.id}, ${startedAt}, ${finishedAt}, 'skipped_paused', 1, ${freshPatrol.lastFingerprint}, ${effectiveHeadline}, ${null}
                )
              `;
              return { done: true as const, run: yield* getPatrolRun(runId) };
            }
            const fingerprint = hashArgs({ kind: freshPatrol.kind, findings: authorizedFindings });

            if (
              authorizedFindings.length > 0 &&
              !options?.force &&
              fingerprint === freshPatrol.lastFingerprint &&
              precheckError
            ) {
              const finishedAt = nextOutcomeTimestamp(Date.now());
              const runId = `prun-${randomUUID().slice(0, 10)}`;
              const summary = `${effectiveHeadline}（已知告警指纹未变化，仅记录异常跳过重复唤醒）`;
              yield* sql`
                UPDATE xtwork_navigator_patrols
                SET next_run_at = ${nextRunAt}, last_fingerprint = ${fingerprint},
                  last_status = 'error', last_outcome_at = ${finishedAt}, last_summary = ${summary}, updated_at = ${finishedAt}
                WHERE id = ${freshPatrol.id}
              `;
              yield* sql`
                INSERT INTO xtwork_navigator_patrol_runs (
                  run_id, patrol_id, leader_id, started_at, finished_at, outcome, tokens_avoided, fingerprint, summary, item_id
                ) VALUES (
                  ${runId}, ${freshPatrol.id}, ${freshLeaderRow.id}, ${startedAt}, ${finishedAt}, 'error', 1, ${fingerprint}, ${summary}, ${null}
                )
              `;
              return { done: true as const, run: yield* getPatrolRun(runId) };
            }

            if (
              authorizedFindings.length === 0 ||
              (!precheckError && !options?.force && fingerprint === freshPatrol.lastFingerprint)
            ) {
              const finishedAt = nextOutcomeTimestamp(Date.now());
              const runId = `prun-${randomUUID().slice(0, 10)}`;
              const summary =
                authorizedFindings.length === 0
                  ? effectiveHeadline
                  : `${effectiveHeadline}（指纹未变化，零消耗跳过）`;
              yield* sql`
                UPDATE xtwork_navigator_patrols
                SET last_run_at = ${startedAt}, next_run_at = ${nextRunAt}, last_fingerprint = ${fingerprint},
                  last_status = 'silent_clean', last_outcome_at = ${finishedAt}, last_summary = ${summary}, updated_at = ${finishedAt}
                WHERE id = ${freshPatrol.id}
              `;
              yield* sql`
                INSERT INTO xtwork_navigator_patrol_runs (
                  run_id, patrol_id, leader_id, started_at, finished_at, outcome, tokens_avoided, fingerprint, summary, item_id
                ) VALUES (
                  ${runId}, ${freshPatrol.id}, ${freshLeaderRow.id}, ${startedAt}, ${finishedAt}, 'silent_clean', 1, ${fingerprint}, ${summary}, ${null}
                )
              `;
              return { done: true as const, run: yield* getPatrolRun(runId) };
            }

            const detailSummary = `${effectiveHeadline}\n${JSON.stringify(authorizedFindings.slice(0, 5), null, 2)}`;
            const referencedProjectIds = Array.from(
              new Set([
                ...authorizedFindings.flatMap((finding) => {
                  const rec = finding as Record<string, unknown>;
                  return typeof rec.projectId === "string" ? [rec.projectId] : [];
                }),
                ...(authorizedProjectErrors ?? []).flatMap((errItem) =>
                  typeof errItem.projectId === "string" ? [errItem.projectId] : [],
                ),
              ]),
            );
            const flagRes = yield* deps.items
              .appendFlagEvent({
                leaderId: freshLeaderRow.id,
                title: `[巡检] ${freshPatrol.name}`,
                doneMeans: "核查巡检告警并完成处置",
                summary: detailSummary,
                action: "patrol_alert",
                actorKind: "patrol",
                sourcePatrolId: freshPatrol.id,
                mail: "owed",
              })
              .pipe(Effect.result);
            if (flagRes._tag === "Failure") {
              const finishedAt = nextOutcomeTimestamp(Date.now());
              const runId = `prun-${randomUUID().slice(0, 10)}`;
              const flagErr =
                flagRes.failure instanceof Error ? flagRes.failure.message : String(flagRes.failure);
              const errSummary = `写入巡检事项失败，已保留旧指纹等待重试：${flagErr}`;
              yield* sql`
                UPDATE xtwork_navigator_patrols
                SET next_run_at = ${nextRunAt},
                  last_status = 'error', last_outcome_at = ${finishedAt}, last_summary = ${errSummary}, updated_at = ${finishedAt}
                WHERE id = ${freshPatrol.id}
              `;
              yield* sql`
                INSERT INTO xtwork_navigator_patrol_runs (
                  run_id, patrol_id, leader_id, started_at, finished_at, outcome, tokens_avoided, fingerprint, summary, item_id
                ) VALUES (
                  ${runId}, ${freshPatrol.id}, ${freshLeaderRow.id}, ${startedAt}, ${finishedAt}, 'error', 1, ${freshPatrol.lastFingerprint}, ${errSummary}, ${null}
                )
              `;
              return { done: true as const, run: yield* getPatrolRun(runId) };
            }
            const initialFinishedAt = nextOutcomeTimestamp(Date.now());
            const runId = `prun-${randomUUID().slice(0, 10)}`;
            const initialOutcome: PatrolOutcome = precheckError ? "error" : "flagged";
            const itemId = flagRes.success?.item.id ?? null;
            if (precheckError) {
              yield* sql`
                UPDATE xtwork_navigator_patrols
                SET next_run_at = ${nextRunAt}, last_fingerprint = ${fingerprint},
                  last_status = ${initialOutcome}, last_outcome_at = ${initialFinishedAt}, last_summary = ${effectiveHeadline}, updated_at = ${initialFinishedAt}
                WHERE id = ${freshPatrol.id}
              `;
            } else {
              yield* sql`
                UPDATE xtwork_navigator_patrols
                SET last_run_at = ${startedAt}, next_run_at = ${nextRunAt}, last_fingerprint = ${fingerprint},
                  last_status = ${initialOutcome}, last_outcome_at = ${initialFinishedAt}, last_summary = ${effectiveHeadline}, updated_at = ${initialFinishedAt}
                WHERE id = ${freshPatrol.id}
              `;
            }
            yield* sql`
              INSERT INTO xtwork_navigator_patrol_runs (
                run_id, patrol_id, leader_id, started_at, finished_at, outcome, tokens_avoided, fingerprint, summary, item_id
              ) VALUES (
                ${runId}, ${freshPatrol.id}, ${freshLeaderRow.id}, ${startedAt}, ${initialFinishedAt}, ${initialOutcome}, 1, ${fingerprint}, ${effectiveHeadline}, ${itemId}
              )
            `;
            return {
              done: false as const,
              runId,
              freshPatrol,
              freshLeaderId: freshLeaderRow.id,
              freshPinnedThreadId: freshLeaderRow.pinnedThreadId,
              nextRunAt,
              precheckError,
              effectiveHeadline,
              detailSummary,
              referencedProjectIds,
              fingerprint,
              itemId,
            };
          }),
        );
        if (postTx.done) {
          return postTx.run;
        }

        const {
          runId,
          freshPatrol,
          freshLeaderId,
          freshPinnedThreadId,
          nextRunAt,
          precheckError,
          effectiveHeadline,
          detailSummary,
          referencedProjectIds,
          fingerprint,
        } = postTx;

        let outcome: PatrolOutcome = "flagged";
        let tokensAvoided = 1;
        let snapshotReadError: string | undefined;
        let dispatchFailed = false;
        let dispatchGuardBlocked = false;
        if (freshPatrol.config.wakeLlmOnDelta === true && freshPinnedThreadId && deps.orchestrator) {
          let threadBusy = false;
          if (deps.projection) {
            const snapRes = yield* deps.projection
              .getAgentAwarenessSnapshot(ThreadId.make(freshPinnedThreadId))
              .pipe(Effect.result);
            if (snapRes._tag === "Failure") {
              snapshotReadError =
                snapRes.failure instanceof Error ? snapRes.failure.message : String(snapRes.failure);
            } else {
              const pinned = snapRes.success.threads.find((t) => t.id === freshPinnedThreadId);
              if (pinned && (pinned.activeRunId !== null || pinned.activityRunStatus === "running")) {
                threadBusy = true;
              }
            }
          }
          if (!threadBusy && !snapshotReadError) {
            const wakeCommandId = CommandId.make(`patrol-wake:${freshPatrol.id}:${startedAt}`);
            const pinnedThreadId = freshPinnedThreadId;
            yield* deps.leaders
              .persistPolicyBeforeLaunch({
                commandId: wakeCommandId,
                threadId: pinnedThreadId,
                context: { ...desktopContext, leaderId: freshLeaderId, triggerOrigin: "auto" },
              })
              .pipe(Effect.ignore);
            const modelSelection = yield* resolveDefaultXiaotongModelSelection(deps.settings);
            const prompt = [
              `<navigator_patrol_auto patrolId="${freshPatrol.id}" kind="${freshPatrol.kind}">`,
              `巡检「${freshPatrol.name}」检测到新变化（当前为严格只读 auto 回合，仅分析摘要并按需调用 navigator__item_flag）：`,
              detailSummary.slice(0, 3000),
              `</navigator_patrol_auto>`,
            ].join("\n");
            registerLaunchCommitGuard(wakeCommandId, () =>
              Effect.gen(function* () {
                const [guardLeader] = yield* sql<{
                  readonly status: string;
                  readonly pinnedThreadId: string | null;
                  readonly awarenessScopeJson: string;
                }>`
                  SELECT status, pinned_thread_id AS "pinnedThreadId",
                    awareness_scope_json AS "awarenessScopeJson"
                  FROM xtwork_leaders WHERE id = ${freshLeaderId} LIMIT 1
                `;
                if (
                  !guardLeader ||
                  guardLeader.status !== "active" ||
                  guardLeader.pinnedThreadId !== pinnedThreadId
                ) {
                  dispatchGuardBlocked = true;
                  return yield* imError("领航员状态已变更，已取消巡检唤醒。");
                }
                const parsedScope = parseAwarenessScopeJson(guardLeader.awarenessScopeJson);
                if (!parsedScope) {
                  dispatchGuardBlocked = true;
                  return yield* imError("无法校验领航员感知范围，已取消巡检唤醒。");
                }
                const [guardPatrol] = yield* sql<{
                  readonly enabled: number;
                  readonly projectIdsJson: string;
                  readonly configJson: string;
                }>`
                  SELECT enabled, project_ids_json AS "projectIdsJson", config_json AS "configJson"
                  FROM xtwork_navigator_patrols WHERE id = ${freshPatrol.id} LIMIT 1
                `;
                if (!guardPatrol || (mustStayEnabled && Number(guardPatrol.enabled) !== 1)) {
                  dispatchGuardBlocked = true;
                  return yield* imError("巡检已停用或删除，已取消巡检唤醒。");
                }
                const guardSettings = parsePatrolGuardSettings(
                  guardPatrol.projectIdsJson,
                  guardPatrol.configJson,
                );
                if (!guardSettings) {
                  dispatchGuardBlocked = true;
                  return yield* imError("无法校验巡检配置，已取消巡检唤醒。");
                }
                if (!guardSettings.wakeEnabled) {
                  dispatchGuardBlocked = true;
                  return yield* imError("巡检已关闭模型唤醒，已取消本次唤醒。");
                }
                for (const pid of referencedProjectIds) {
                  if (!isProjectInScope(parsedScope, pid)) {
                    dispatchGuardBlocked = true;
                    return yield* imError("项目感知权限已被撤销，已取消巡检唤醒。");
                  }
                  if (guardSettings.projectIds.length > 0 && !guardSettings.projectIds.includes(pid)) {
                    dispatchGuardBlocked = true;
                    return yield* imError("巡检项目范围已收紧，已取消巡检唤醒。");
                  }
                }
              }).pipe(
                Effect.asVoid,
                Effect.catchTag("SqlError", (err) => imError(err)),
              ),
            );
            const sent = yield* deps.orchestrator
              .dispatch({
                type: "message.dispatch",
                commandId: wakeCommandId,
                threadId: ThreadId.make(pinnedThreadId),
                messageId: MessageId.make(`patrol-msg:${freshPatrol.id}:${startedAt}`),
                text: prompt,
                attachments: [],
                modelSelection,
                createdBy: "user",
                creationSource: "server",
                dispatchMode: { type: "queue_after_active" },
              })
              .pipe(
                Effect.ensuring(
                  Effect.sync(() => {
                    unregisterLaunchCommitGuard(wakeCommandId);
                  }),
                ),
                Effect.result,
              );
            if (sent._tag === "Success") {
              outcome = "woke_llm";
              tokensAvoided = 0;
            } else if (!dispatchGuardBlocked) {
              dispatchFailed = true;
            }
          }
        }

        const finishedAt = nextOutcomeTimestamp(Date.now());
        const hasError = Boolean(precheckError || snapshotReadError);
        const recordedOutcome: PatrolOutcome = hasError ? "error" : outcome;
        const finalSummary = snapshotReadError
          ? `${effectiveHeadline}（唤醒前读取置顶对话快照失败，已跳过自动唤醒：${snapshotReadError}）`
          : effectiveHeadline;
        const shouldRestoreFingerprint = Boolean(snapshotReadError || dispatchFailed);
        const nextFingerprint = shouldRestoreFingerprint ? freshPatrol.lastFingerprint : fingerprint;
        const nextLastRunAt = hasError || dispatchFailed ? freshPatrol.lastRunAt : startedAt;
        yield* sql.withTransaction(
          Effect.gen(function* () {
            const [currentSchedule] = yield* sql<{
              readonly enabled: number;
              readonly intervalMinutes: number;
            }>`
              SELECT enabled, interval_minutes AS "intervalMinutes"
              FROM xtwork_navigator_patrols
              WHERE id = ${freshPatrol.id}
              LIMIT 1
            `;
            if (currentSchedule) {
              const effectiveNextRunAt =
                Number(currentSchedule.enabled) === 1
                  ? startedAt + Math.max(1, Number(currentSchedule.intervalMinutes)) * 60_000
                  : null;
              yield* sql`
                UPDATE xtwork_navigator_patrols
                SET last_run_at = ${nextLastRunAt}, next_run_at = ${effectiveNextRunAt}, last_fingerprint = ${nextFingerprint},
                  last_status = ${recordedOutcome}, last_outcome_at = ${finishedAt}, last_summary = ${finalSummary}, updated_at = ${finishedAt}
                WHERE id = ${freshPatrol.id}
              `;
            }
            yield* sql`
              UPDATE xtwork_navigator_patrol_runs
              SET finished_at = ${finishedAt}, outcome = ${recordedOutcome}, tokens_avoided = ${tokensAvoided},
                fingerprint = ${nextFingerprint}, summary = ${finalSummary}
              WHERE run_id = ${runId}
            `;
          }),
        );
        return yield* getPatrolRun(runId);
      }),
    );

  const runDuePatrols = Effect.fnUntraced(function* (nowMs = Date.now()) {
    const dueRows = yield* sql<PatrolRow>`
      SELECT p.id, p.leader_id AS "leaderId", p.name, p.kind, p.enabled, p.interval_minutes AS "intervalMinutes",
        p.project_ids_json AS "projectIdsJson", p.config_json AS "configJson",
        p.last_run_at AS "lastRunAt", p.next_run_at AS "nextRunAt", p.last_fingerprint AS "lastFingerprint",
        p.last_status AS "lastStatus", p.last_summary AS "lastSummary",
        p.created_at AS "createdAt", p.updated_at AS "updatedAt"
      FROM xtwork_navigator_patrols p
      INNER JOIN xtwork_leaders l ON l.id = p.leader_id AND l.status = 'active'
      WHERE p.enabled = 1 AND (p.next_run_at IS NULL OR p.next_run_at <= ${nowMs})
      ORDER BY COALESCE(p.next_run_at, 0) ASC
      LIMIT 20
    `;
    const runs: PatrolRunRecord[] = [];
    for (const row of dueRows) {
      const patrol = rowToPatrol(row);
      const freshPatrol = yield* getPatrol(patrol.id);
      if (!freshPatrol || !freshPatrol.enabled) continue;
      const freshLeader = yield* deps.leaders.getLeader(patrol.leaderId);
      if (!freshLeader || freshLeader.status !== "active") continue;
      const run = yield* runPatrolNow(patrol.id, patrol.leaderId, {
        nowMs,
        requireEnabled: true,
      }).pipe(Effect.orElseSucceed(() => undefined));
      if (run) runs.push(run);
    }
    return runs;
  });

  const summarizeAllLeaders = () =>
    sql<{
      readonly leaderId: string;
      readonly totalCount: number;
      readonly enabledCount: number;
      readonly lastOutcome: string | null;
    }>`
      SELECT outer_p.leader_id AS "leaderId",
        COUNT(*) AS "totalCount",
        SUM(CASE WHEN outer_p.enabled = 1 THEN 1 ELSE 0 END) AS "enabledCount",
        COALESCE(
          (
            SELECT inner_p.last_status
            FROM xtwork_navigator_patrols inner_p
            WHERE inner_p.leader_id = outer_p.leader_id
              AND (
                inner_p.last_outcome_at IS NOT NULL
                OR inner_p.last_run_at IS NOT NULL
                OR (inner_p.last_status IS NOT NULL AND inner_p.last_status != 'idle')
              )
            ORDER BY COALESCE(inner_p.last_outcome_at, inner_p.last_run_at, 0) DESC, inner_p.rowid DESC
            LIMIT 1
          ),
          (
            SELECT inner_r.outcome
            FROM xtwork_navigator_patrol_runs inner_r
            WHERE inner_r.leader_id = outer_p.leader_id
            ORDER BY inner_r.finished_at DESC, inner_r.started_at DESC, inner_r.rowid DESC
            LIMIT 1
          )
        ) AS "lastOutcome"
      FROM xtwork_navigator_patrols outer_p
      GROUP BY outer_p.leader_id
    `.pipe(
      Effect.flatMap((rows) =>
        sql<{ readonly leaderId: string; readonly tokensAvoidedTotal: number }>`
          SELECT leader_id AS "leaderId", COALESCE(SUM(tokens_avoided), 0) AS "tokensAvoidedTotal"
          FROM xtwork_navigator_patrol_runs
          GROUP BY leader_id
        `.pipe(
          Effect.map((runRows) => {
            const avoidedByLeader = new Map(
              runRows.map((r) => [r.leaderId, Number(r.tokensAvoidedTotal ?? 0)]),
            );
            const map = new Map<string, PatrolSummaryView>();
            for (const row of rows) {
              map.set(row.leaderId, {
                totalCount: Number(row.totalCount ?? 0),
                enabledCount: Number(row.enabledCount ?? 0),
                lastOutcome: row.lastOutcome ?? null,
                tokensAvoidedTotal: avoidedByLeader.get(row.leaderId) ?? 0,
              });
            }
            return map;
          }),
        ),
      ),
    );

  const summarizeLeader = (leaderId: string) =>
    summarizeAllLeaders().pipe(
      Effect.map(
        (map): PatrolSummaryView =>
          map.get(leaderId) ?? {
            totalCount: 0,
            enabledCount: 0,
            lastOutcome: null,
            tokensAvoidedTotal: 0,
          },
      ),
    );

  return {
    getPatrol,
    listPatrols,
    listPatrolRuns,
    createPatrol,
    updatePatrol,
    deletePatrol,
    disablePatrolsForLeader,
    runPatrolNow,
    runDuePatrols,
    summarizeAllLeaders,
    summarizeLeader,
  };
});

export type NavigatorPatrolService = Effect.Success<ReturnType<typeof makeNavigatorPatrolService>>;
