// @effect-diagnostics nodeBuiltinImport:off globalTimers:off globalDate:off globalDateInEffect:off globalJsonInEffect:off effectTryWithoutCatch:off globalErrorInEffectCatch:off globalErrorInEffectFailure:off effectFnOpportunity:off deterministicKeys:off matchBooleanToIsSuccess:off
import {
  CommandId,
  MessageId,
  ProviderInteractionMode,
  RunId,
  RuntimeMode,
  ThreadId,
  isRuntimeModeAbove,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import { randomUUID } from "node:crypto";
import {
  DispatchModeLimit,
  type DispatchModeRefusal,
  type DispatchModes,
  exceededDispatchModeLimit,
} from "../orchestration-v2/DispatchModeLimit.ts";
import type { OrchestratorV2 } from "../orchestration-v2/Orchestrator.ts";
import type { ManagedProjectFolders } from "../project/ManagedProjectFolders.ts";
import type { ProviderRegistry } from "../provider/ProviderRegistry.ts";
import type { ServerSettingsService } from "../serverSettings.ts";
import { activeStatuses, isTerminal } from "./XtworkImDispatch.ts";
import {
  ImError,
  desktopContext,
  evaluateThreadAccess,
  isImThread,
} from "./XtworkImSecurity.ts";
import type { LeaderRecord, LeaderStore } from "./XtworkLeaderStore.ts";
import {
  noAvailableModelErrorMessage,
  resolveServerModelSelection,
} from "./XtworkModelSelectionResolver.ts";

export const MENTION_EXCERPT_MAX_ITEMS = 8;
export const MENTION_EXCERPT_MAX_CHARS_PER_ITEM = 600;
const MENTION_POLL_INTERVAL_MS = 350;
const MENTION_MAX_WAIT_MS = 10 * 60 * 1000;

export type LeaderMentionStatus = "queued" | "running" | "completed" | "failed";

export interface LeaderMentionRecord {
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
  readonly status: LeaderMentionStatus;
  readonly excerptIncluded: boolean;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly completedAt: number | null;
}

interface MentionRow {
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
  readonly status: string;
  readonly excerptIncluded: number;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly completedAt: number | null;
}

function formatMentionModeRefusal(
  leaderName: string,
  exceeded: "runtime" | "interaction",
  origin: DispatchModes,
): string {
  if (exceeded === "interaction") {
    return `这条对话处于规划模式。请到「${leaderName}」对话里发送。`;
  }
  switch (origin.runtimeMode) {
    case "approval-required":
      return `这条对话需要审批。请到「${leaderName}」对话里发送。`;
    case "auto-accept-edits":
      return `这条对话仅自动接受编辑。请到「${leaderName}」对话里发送。`;
    case "auto":
      return `这条对话为自动权限。请到「${leaderName}」对话里发送。`;
    default:
      return `这条对话权限更严格。请到「${leaderName}」对话里发送。`;
  }
}

const isRuntimeMode = Schema.is(RuntimeMode);
const isProviderInteractionMode = Schema.is(ProviderInteractionMode);

function hasStricterMentionCeiling(origin: DispatchModes): boolean {
  return origin.runtimeMode !== "full-access" || origin.interactionMode !== "default";
}

function narrowMentionOriginModes(
  base: DispatchModes,
  requested: {
    readonly runtimeMode?: RuntimeMode | undefined;
    readonly interactionMode?: ProviderInteractionMode | undefined;
  },
  maxRuntimeMode?: RuntimeMode | undefined,
): DispatchModes {
  const afterOrg =
    maxRuntimeMode !== undefined && isRuntimeModeAbove(base.runtimeMode, maxRuntimeMode)
      ? { ...base, runtimeMode: maxRuntimeMode }
      : base;
  const runtimeMode =
    requested.runtimeMode !== undefined &&
    isRuntimeModeAbove(afterOrg.runtimeMode, requested.runtimeMode)
      ? requested.runtimeMode
      : afterOrg.runtimeMode;
  const interactionMode: ProviderInteractionMode =
    afterOrg.interactionMode === "plan" || requested.interactionMode === "plan"
      ? "plan"
      : afterOrg.interactionMode;
  return { runtimeMode, interactionMode };
}

export interface ExcerptMessageInput {
  readonly role: string;
  readonly text: string;
}

export interface OriginThreadExcerpt {
  readonly omittedEarlier: number;
  readonly items: ReadonlyArray<{
    readonly role: string;
    readonly text: string;
    readonly truncated: boolean;
  }>;
  readonly formatted: string;
}

function normalizeMentionStatus(value: string): LeaderMentionStatus {
  if (value === "running" || value === "completed" || value === "failed") {
    return value;
  }
  return "queued";
}

function rowToMention(row: MentionRow): LeaderMentionRecord {
  return {
    id: row.id,
    leaderId: row.leaderId,
    leaderName: row.leaderName,
    leaderAvatar: row.leaderAvatar,
    originThreadId: row.originThreadId,
    targetThreadId: row.targetThreadId ?? null,
    targetRunId: row.targetRunId ?? null,
    prompt: row.prompt,
    replyText: row.replyText ?? null,
    error: row.error ?? null,
    status: normalizeMentionStatus(row.status),
    excerptIncluded: Number(row.excerptIncluded) === 1,
    createdAt: Number(row.createdAt),
    updatedAt: Number(row.updatedAt),
    completedAt: row.completedAt === null || row.completedAt === undefined ? null : Number(row.completedAt),
  };
}

export function buildOriginThreadExcerpt(input: {
  readonly originThreadId: string;
  readonly originThreadTitle: string;
  readonly messages: ReadonlyArray<ExcerptMessageInput>;
  readonly maxItems?: number;
  readonly maxCharsPerItem?: number;
}): OriginThreadExcerpt {
  const maxItems = input.maxItems ?? MENTION_EXCERPT_MAX_ITEMS;
  const maxCharsPerItem = input.maxCharsPerItem ?? MENTION_EXCERPT_MAX_CHARS_PER_ITEM;
  const eligible = input.messages.filter(
    (msg) => (msg.role === "user" || msg.role === "assistant") && typeof msg.text === "string" && msg.text.trim().length > 0,
  );
  const sliced = eligible.slice(-maxItems);
  const omittedEarlier = Math.max(0, eligible.length - sliced.length);
  const items = sliced.map((msg) => {
    const clean = msg.text.trim();
    if (clean.length <= maxCharsPerItem) {
      return { role: msg.role, text: clean, truncated: false };
    }
    const omittedChars = clean.length - maxCharsPerItem;
    return {
      role: msg.role,
      text: `${clean.slice(0, maxCharsPerItem)}...[已截断 ${omittedChars} 字符]`,
      truncated: true,
    };
  });
  const header = [
    `[Cross-thread @mention context]`,
    `Origin thread: ${input.originThreadTitle || input.originThreadId} (${input.originThreadId})`,
    omittedEarlier > 0 ? `Earlier messages omitted: ${omittedEarlier}` : "",
  ]
    .filter(Boolean)
    .join("\n");
  const lines = items.map(
    (item, idx) => `${idx + 1}. [${item.role === "user" ? "User" : "Assistant"}]: ${item.text}`,
  );
  return {
    omittedEarlier,
    items,
    formatted: lines.length > 0 ? `${header}\n${lines.join("\n")}` : header,
  };
}

export function buildMentionPromptText(input: {
  readonly prompt: string;
  readonly originThreadId: string;
  readonly originThreadTitle: string;
  readonly excerpt: OriginThreadExcerpt | null;
}): string {
  const parts: string[] = [];
  if (input.excerpt && input.excerpt.items.length > 0) {
    parts.push(input.excerpt.formatted);
  } else {
    parts.push(
      `[Cross-thread @mention from "${input.originThreadTitle || input.originThreadId}" (${input.originThreadId}); origin messages omitted by scope or empty]`,
    );
  }
  parts.push(`User request:\n${input.prompt.trim()}`);
  return parts.join("\n\n");
}

export const makeLeaderMentionService = Effect.fnUntraced(function* (deps: {
  readonly leaders: LeaderStore;
  readonly orchestrator?: OrchestratorV2["Service"];
  readonly projects?: ManagedProjectFolders["Service"];
  readonly serverSettings?: ServerSettingsService["Service"];
  readonly providerRegistry?: ProviderRegistry["Service"];
  readonly ensureLeaderThread: (leaderId: string) => Effect.Effect<{ readonly leader: LeaderRecord; readonly threadId: string }, ImError>;
  readonly pollIntervalMs?: number;
  readonly maxWaitMs?: number;
}) {
  const sql = yield* SqlClient.SqlClient;
  const pollIntervalMs = deps.pollIntervalMs ?? MENTION_POLL_INTERVAL_MS;
  const maxWaitMs = deps.maxWaitMs ?? MENTION_MAX_WAIT_MS;
  const leaderQueues = new Map<string, Semaphore.Semaphore>();

  const queueForLeader = (leaderId: string): Semaphore.Semaphore => {
    let sem = leaderQueues.get(leaderId);
    if (!sem) {
      sem = Semaphore.makeUnsafe(1);
      leaderQueues.set(leaderId, sem);
    }
    return sem;
  };

  yield* sql`CREATE TABLE IF NOT EXISTS xtwork_leader_mentions (
    id TEXT PRIMARY KEY,
    leader_id TEXT NOT NULL,
    leader_name TEXT NOT NULL,
    leader_avatar TEXT NOT NULL,
    origin_thread_id TEXT NOT NULL,
    target_thread_id TEXT,
    target_run_id TEXT,
    prompt TEXT NOT NULL,
    reply_text TEXT,
    error TEXT,
    status TEXT NOT NULL DEFAULT 'queued',
    excerpt_included INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    completed_at INTEGER
  )`;
  yield* sql`CREATE INDEX IF NOT EXISTS idx_xtwork_leader_mentions_origin
    ON xtwork_leader_mentions(origin_thread_id, created_at DESC)`;
  yield* sql`CREATE INDEX IF NOT EXISTS idx_xtwork_leader_mentions_leader
    ON xtwork_leader_mentions(leader_id, status, created_at ASC)`;

  const getMention = (id: string) =>
    sql<MentionRow>`
      SELECT id, leader_id AS "leaderId", leader_name AS "leaderName", leader_avatar AS "leaderAvatar",
        origin_thread_id AS "originThreadId", target_thread_id AS "targetThreadId", target_run_id AS "targetRunId",
        prompt, reply_text AS "replyText", error, status, excerpt_included AS "excerptIncluded",
        created_at AS "createdAt", updated_at AS "updatedAt", completed_at AS "completedAt"
      FROM xtwork_leader_mentions
      WHERE id = ${id}
      LIMIT 1
    `.pipe(Effect.map(([row]) => (row ? rowToMention(row) : undefined)));

  const listForOriginThread = (originThreadId: string, limit = 20) =>
    sql<MentionRow>`
      SELECT id, leader_id AS "leaderId", leader_name AS "leaderName", leader_avatar AS "leaderAvatar",
        origin_thread_id AS "originThreadId", target_thread_id AS "targetThreadId", target_run_id AS "targetRunId",
        prompt, reply_text AS "replyText", error, status, excerpt_included AS "excerptIncluded",
        created_at AS "createdAt", updated_at AS "updatedAt", completed_at AS "completedAt"
      FROM xtwork_leader_mentions
      WHERE origin_thread_id = ${originThreadId}
      ORDER BY created_at DESC
      LIMIT ${Math.max(1, Math.min(limit, 50))}
    `.pipe(Effect.map((rows) => rows.map(rowToMention)));

  const markMention = Effect.fnUntraced(function* (
    id: string,
    patch: {
      readonly status: LeaderMentionStatus;
      readonly targetThreadId?: string | null;
      readonly targetRunId?: string | null;
      readonly replyText?: string | null;
      readonly error?: string | null;
      readonly completedAt?: number | null;
    },
  ) {
    const now = Date.now();
    const setTargetThread = patch.targetThreadId !== undefined ? 1 : 0;
    const setTargetRun = patch.targetRunId !== undefined ? 1 : 0;
    const setReply = patch.replyText !== undefined ? 1 : 0;
    const setError = patch.error !== undefined ? 1 : 0;
    const setCompleted = patch.completedAt !== undefined ? 1 : 0;
    const [row] = yield* sql<MentionRow>`
      UPDATE xtwork_leader_mentions
      SET status = ${patch.status},
          target_thread_id = CASE WHEN ${setTargetThread} = 1 THEN ${patch.targetThreadId ?? null} ELSE target_thread_id END,
          target_run_id = CASE WHEN ${setTargetRun} = 1 THEN ${patch.targetRunId ?? null} ELSE target_run_id END,
          reply_text = CASE WHEN ${setReply} = 1 THEN ${patch.replyText ?? null} ELSE reply_text END,
          error = CASE WHEN ${setError} = 1 THEN ${patch.error ?? null} ELSE error END,
          completed_at = CASE WHEN ${setCompleted} = 1 THEN ${patch.completedAt ?? null} ELSE completed_at END,
          updated_at = ${now}
      WHERE id = ${id}
      RETURNING id, leader_id AS "leaderId", leader_name AS "leaderName", leader_avatar AS "leaderAvatar",
        origin_thread_id AS "originThreadId", target_thread_id AS "targetThreadId", target_run_id AS "targetRunId",
        prompt, reply_text AS "replyText", error, status, excerpt_included AS "excerptIncluded",
        created_at AS "createdAt", updated_at AS "updatedAt", completed_at AS "completedAt"
    `;
    return row ? rowToMention(row) : undefined;
  });

  const executeQueuedMention = Effect.fnUntraced(function* (input: {
    readonly mentionId: string;
    readonly leaderId: string;
    readonly dispatchText: string;
    readonly originModes: DispatchModes;
  }) {
    if (!deps.orchestrator) {
      yield* markMention(input.mentionId, {
        status: "failed",
        error: "对话编排服务暂不可用。",
        completedAt: Date.now(),
      });
      return;
    }
    const orchestrator = deps.orchestrator;
    yield* queueForLeader(input.leaderId).withPermit(
      Effect.gen(function* () {
        const freshLeader = yield* deps.leaders.getLeader(input.leaderId);
        if (!freshLeader || freshLeader.status === "archived") {
          yield* markMention(input.mentionId, {
            status: "failed",
            error: "目标领航员不存在或已归档。",
            completedAt: Date.now(),
          });
          return;
        }
        if (freshLeader.status === "paused") {
          yield* markMention(input.mentionId, {
            status: "failed",
            error: "目标领航员当前已暂停，本次 @ 请求未执行。",
            completedAt: Date.now(),
          });
          return;
        }

        const ensured = yield* deps.ensureLeaderThread(freshLeader.id).pipe(Effect.result);
        if (ensured._tag === "Failure") {
          yield* markMention(input.mentionId, {
            status: "failed",
            error: ensured.failure.message || "无法打开领航员专属对话。",
            completedAt: Date.now(),
          });
          return;
        }
        const targetThreadId = ThreadId.make(ensured.success.threadId);
        const targetShell = yield* orchestrator
          .getThreadShell(targetThreadId)
          .pipe(Effect.orElseSucceed(() => null));
        if (!targetShell || targetShell.deletedAt !== null || targetShell.archivedAt !== null) {
          yield* markMention(input.mentionId, {
            status: "failed",
            targetThreadId,
            error: "无法核验目标领航员对话权限，已阻止本次跨对话执行。",
            completedAt: Date.now(),
          });
          return;
        }
        const exceededBeforeDispatch = exceededDispatchModeLimit(input.originModes, {
          runtimeMode: targetShell.runtimeMode,
          interactionMode: targetShell.interactionMode,
        });
        if (exceededBeforeDispatch !== undefined) {
          yield* markMention(input.mentionId, {
            status: "failed",
            targetThreadId,
            error: formatMentionModeRefusal(
              freshLeader.name,
              exceededBeforeDispatch,
              input.originModes,
            ),
            completedAt: Date.now(),
          });
          return;
        }

        if (hasStricterMentionCeiling(input.originModes)) {
          const activeTargetRuns = yield* orchestrator
            .getThreadRecords(targetThreadId, ["runs"], {
              runStatuses: [...activeStatuses],
            })
            .pipe(
              Effect.map((records) =>
                records.runs.filter((run) =>
                  (activeStatuses as readonly string[]).includes(run.status),
                ),
              ),
              Effect.orElseSucceed(() => []),
            );
          if (activeTargetRuns.length > 0) {
            yield* markMention(input.mentionId, {
              status: "failed",
              targetThreadId,
              error: `「${freshLeader.name}」正在处理其他任务。请稍后再试，或到「${freshLeader.name}」对话里发送。`,
              completedAt: Date.now(),
            });
            return;
          }
        }

        const modelSelection = yield* resolveServerModelSelection({
          requireBuiltInPi: false,
          allowAuthenticatedCompanyFallback: true,
          allowUnverifiedFallbackWithoutRegistry: true,
          targetThreadId,
          targetThreadModelSelection: targetShell.modelSelection,
          leader: freshLeader,
          orchestrator,
          projects: deps.projects,
          serverSettings: deps.serverSettings,
          providerRegistry: deps.providerRegistry,
        });
        if (modelSelection === null) {
          yield* markMention(input.mentionId, {
            status: "failed",
            targetThreadId,
            error: noAvailableModelErrorMessage(false),
            completedAt: Date.now(),
          });
          return;
        }

        yield* markMention(input.mentionId, {
          status: "running",
          targetThreadId,
        });

        const messageId = MessageId.make(`xtwork-mention:${input.mentionId}`);
        const commandId = CommandId.make(`xtwork-mention:${input.mentionId}`);
        const refusedRef = yield* Ref.make<DispatchModeRefusal | undefined>(undefined);
        const dispatched = yield* orchestrator
          .dispatch({
            type: "message.dispatch",
            commandId,
            threadId: targetThreadId,
            messageId,
            text: input.dispatchText,
            attachments: [],
            modelSelection,
            createdBy: "user",
            creationSource: "server",
            dispatchMode: {
              type: hasStricterMentionCeiling(input.originModes)
                ? "start_immediately"
                : "queue_after_active",
            },
          })
          .pipe(
            Effect.provideService(DispatchModeLimit, {
              runtimeMode: input.originModes.runtimeMode,
              interactionMode: input.originModes.interactionMode,
              refused: refusedRef,
              refuseQueuedBehindActive: hasStricterMentionCeiling(input.originModes),
            }),
            Effect.result,
          );

        if (dispatched._tag === "Failure") {
          const refusal = yield* Ref.get(refusedRef);
          const err = dispatched.failure;
          const taggedMode =
            refusal?.mode ??
            (typeof err === "object" &&
            err !== null &&
            "_tag" in err &&
            err._tag === "OrchestratorThreadAboveModeLimitError" &&
            "mode" in err
              ? (err.mode as "runtime" | "interaction")
              : undefined);
          const isBusyRefusal =
            typeof err === "object" &&
            err !== null &&
            "cause" in err &&
            err.cause === "DISPATCH_MODE_LIMIT_TARGET_BUSY";
          yield* markMention(input.mentionId, {
            status: "failed",
            targetThreadId,
            error:
              taggedMode !== undefined
                ? formatMentionModeRefusal(freshLeader.name, taggedMode, input.originModes)
                : isBusyRefusal
                  ? `「${freshLeader.name}」正在处理其他任务。请稍后再试，或到「${freshLeader.name}」对话里发送。`
                  : err instanceof Error
                    ? err.message
                    : String(err),
            completedAt: Date.now(),
          });
          return;
        }

        const createdRun = dispatched.success.storedEvents.find(
          ({ event }) => event.type === "run.created",
        )?.event;
        const targetRunId =
          createdRun?.type === "run.created" ? createdRun.payload.id : undefined;

        if (!targetRunId) {
          const { messages } = yield* orchestrator
            .getThreadRecords(targetThreadId, ["messages"], { messageIds: [messageId] })
            .pipe(Effect.orElseSucceed(() => ({ messages: [] })));
          const fallbackRunId = messages[0]?.runId;
          const records = yield* orchestrator
            .getThreadRecords(targetThreadId, ["runs"], {
              runIds: fallbackRunId == null ? [] : [fallbackRunId],
            })
            .pipe(Effect.orElseSucceed(() => ({ runs: [] })));
          const fallbackRun = records.runs.find((r) => r.userMessageId === messageId);
          if (!fallbackRun) {
            yield* markMention(input.mentionId, {
              status: "failed",
              targetThreadId,
              error: "未能确认领航员回合创建结果。",
              completedAt: Date.now(),
            });
            return;
          }
          yield* markMention(input.mentionId, {
            status: "running",
            targetThreadId,
            targetRunId: fallbackRun.id,
          });
          yield* waitForRunCompletion(input.mentionId, targetThreadId, fallbackRun.id, orchestrator);
          return;
        }

        yield* markMention(input.mentionId, {
          status: "running",
          targetThreadId,
          targetRunId,
        });
        yield* waitForRunCompletion(input.mentionId, targetThreadId, targetRunId, orchestrator);
      }),
    );
  });

  const waitForRunCompletion = Effect.fnUntraced(function* (
    mentionId: string,
    targetThreadId: ThreadId,
    targetRunId: RunId,
    orchestrator: OrchestratorV2["Service"],
  ) {
    const deadline = Date.now() + maxWaitMs;
    while (Date.now() <= deadline) {
      const records = yield* orchestrator
        .getThreadRecords(targetThreadId, ["runs", "messages"], {
          runIds: [targetRunId],
          messageRunIds: [targetRunId],
          messageRoles: ["assistant"],
        })
        .pipe(Effect.orElseSucceed(() => ({ runs: [], messages: [] })));
      const run = records.runs.find((candidate) => candidate.id === targetRunId);
      if (run && isTerminal(run.status)) {
        const replyText = records.messages
          .filter((msg) => msg.runId === targetRunId && msg.role === "assistant")
          .map((msg) => msg.text.trim())
          .filter(Boolean)
          .join("\n\n");
        if (run.status === "completed") {
          yield* markMention(mentionId, {
            status: "completed",
            targetThreadId,
            targetRunId,
            replyText: replyText || "领航员已完成处理，但未返回文本内容。",
            error: null,
            completedAt: Date.now(),
          });
        } else {
          yield* markMention(mentionId, {
            status: "failed",
            targetThreadId,
            targetRunId,
            replyText: replyText || null,
            error:
              run.status === "interrupted" || run.status === "cancelled"
                ? "领航员本次回复已被中止。"
                : "领航员执行失败，请前往领航员对话查看详情。",
            completedAt: Date.now(),
          });
        }
        return;
      }
      yield* Effect.sleep(`${pollIntervalMs} millis`);
    }
    yield* markMention(mentionId, {
      status: "failed",
      targetThreadId,
      targetRunId,
      error: "等待领航员回复超时，请前往领航员对话查看进展。",
      completedAt: Date.now(),
    });
  });

  const submitMention = Effect.fnUntraced(function* (input: {
    readonly leaderId: string;
    readonly originThreadId: string;
    readonly prompt: string;
    readonly originRuntimeMode?: RuntimeMode | undefined;
    readonly originInteractionMode?: ProviderInteractionMode | undefined;
    readonly maxRuntimeMode?: RuntimeMode | undefined;
    readonly executeInline?: boolean;
  }) {
    if (!deps.orchestrator) {
      return yield* new ImError({ message: "对话编排服务暂不可用。", code: "UNAVAILABLE" });
    }
    if (
      input.originRuntimeMode !== undefined &&
      !isRuntimeMode(input.originRuntimeMode)
    ) {
      return yield* new ImError({ message: "无效的来源运行权限模式。", code: "INVALID_ORIGIN_MODE" });
    }
    if (
      input.originInteractionMode !== undefined &&
      !isProviderInteractionMode(input.originInteractionMode)
    ) {
      return yield* new ImError({ message: "无效的来源交互模式。", code: "INVALID_ORIGIN_MODE" });
    }
    if (input.maxRuntimeMode !== undefined && !isRuntimeMode(input.maxRuntimeMode)) {
      return yield* new ImError({ message: "无效的组织权限上限。", code: "INVALID_ORIGIN_MODE" });
    }
    const prompt = input.prompt.trim();
    if (!prompt) {
      return yield* new ImError({ message: "请填写要交给领航员的问题或任务。", code: "INVALID_PROMPT" });
    }
    const originThreadId = input.originThreadId.trim();
    if (!originThreadId) {
      return yield* new ImError({ message: "缺少来源对话标识。", code: "INVALID_ORIGIN" });
    }
    if (deps.leaders.isProtectedThreadSync(originThreadId) || isImThread(originThreadId)) {
      return yield* new ImError({
        message: "受保护的远程聊天不支持直接 @ 其他领航员跨对话调用。",
        code: "PROTECTED_ORIGIN_FORBIDDEN",
      });
    }

    const targetLeader = yield* deps.leaders.getLeader(input.leaderId);
    if (!targetLeader || targetLeader.status === "archived") {
      return yield* new ImError({ message: "找不到对应的领航员。", code: "LEADER_NOT_FOUND" });
    }
    if (targetLeader.status === "paused") {
      return yield* new ImError({ message: "该领航员当前已暂停，请先恢复后再 @ 它。", code: "LEADER_PAUSED" });
    }
    if (targetLeader.pinnedThreadId && targetLeader.pinnedThreadId === originThreadId) {
      return yield* new ImError({ message: "当前已在该领航员对话中，直接发送即可。", code: "SELF_MENTION" });
    }

    const originShell = yield* deps.orchestrator
      .getThreadShell(ThreadId.make(originThreadId))
      .pipe(Effect.orElseSucceed(() => null));
    if (!originShell || originShell.deletedAt !== null || originShell.archivedAt !== null) {
      return yield* new ImError({ message: "找不到来源对话或来源对话已归档。", code: "ORIGIN_NOT_FOUND" });
    }
    const originModes = narrowMentionOriginModes(
      {
        runtimeMode: originShell.runtimeMode,
        interactionMode: originShell.interactionMode,
      },
      {
        runtimeMode: input.originRuntimeMode,
        interactionMode: input.originInteractionMode,
      },
      input.maxRuntimeMode,
    );

    if (targetLeader.pinnedThreadId) {
      const existingTargetShell = yield* deps.orchestrator
        .getThreadShell(ThreadId.make(targetLeader.pinnedThreadId))
        .pipe(Effect.orElseSucceed(() => null));
      if (
        existingTargetShell !== null &&
        existingTargetShell.deletedAt === null &&
        existingTargetShell.archivedAt === null
      ) {
        const exceeded = exceededDispatchModeLimit(originModes, {
          runtimeMode: existingTargetShell.runtimeMode,
          interactionMode: existingTargetShell.interactionMode,
        });
        if (exceeded !== undefined) {
          return yield* new ImError({
            message: formatMentionModeRefusal(targetLeader.name, exceeded, originModes),
            code: "ORIGIN_MODE_STRICTER_THAN_TARGET",
          });
        }
        if (hasStricterMentionCeiling(originModes)) {
          const activeTargetRuns = yield* deps.orchestrator
            .getThreadRecords(ThreadId.make(targetLeader.pinnedThreadId), ["runs"], {
              runStatuses: [...activeStatuses],
            })
            .pipe(
              Effect.map((records) =>
                records.runs.filter((run) =>
                  (activeStatuses as readonly string[]).includes(run.status),
                ),
              ),
              Effect.orElseSucceed(() => []),
            );
          if (activeTargetRuns.length > 0) {
            return yield* new ImError({
              message: `「${targetLeader.name}」正在处理其他任务。请稍后再试，或到「${targetLeader.name}」对话里发送。`,
              code: "LEADER_BUSY_UNDER_MODE_LIMIT",
            });
          }
        }
      }
    }

    const access = evaluateThreadAccess({
      caller: { ...desktopContext, leaderId: targetLeader.id },
      callerLeaderId: targetLeader.id,
      awarenessScope: targetLeader.awarenessScope,
      target: {
        threadId: originThreadId,
        projectId: originShell.projectId,
        isProtected: false,
        replyAudience: "local_only",
      },
      action: "status_read",
    });

    let excerpt: OriginThreadExcerpt | null = null;
    if (access.allowed) {
      const originRecords = yield* deps.orchestrator
        .getThreadRecords(ThreadId.make(originThreadId), ["messages"])
        .pipe(Effect.orElseSucceed(() => ({ messages: [] })));
      excerpt = buildOriginThreadExcerpt({
        originThreadId,
        originThreadTitle: originShell.title,
        messages: originRecords.messages,
      });
    }

    const dispatchText = buildMentionPromptText({
      prompt,
      originThreadId,
      originThreadTitle: originShell.title,
      excerpt,
    });
    const excerptIncluded = excerpt !== null && excerpt.items.length > 0;
    const mentionId = `mnt-${randomUUID().slice(0, 12)}`;
    const now = Date.now();
    const [inserted] = yield* sql<MentionRow>`
      INSERT INTO xtwork_leader_mentions (
        id, leader_id, leader_name, leader_avatar, origin_thread_id,
        target_thread_id, target_run_id, prompt, reply_text, error,
        status, excerpt_included, created_at, updated_at, completed_at
      ) VALUES (
        ${mentionId}, ${targetLeader.id}, ${targetLeader.name}, ${targetLeader.avatar}, ${originThreadId},
        ${targetLeader.pinnedThreadId}, ${null}, ${prompt}, ${null}, ${null},
        ${"queued"}, ${excerptIncluded ? 1 : 0}, ${now}, ${now}, ${null}
      )
      RETURNING id, leader_id AS "leaderId", leader_name AS "leaderName", leader_avatar AS "leaderAvatar",
        origin_thread_id AS "originThreadId", target_thread_id AS "targetThreadId", target_run_id AS "targetRunId",
        prompt, reply_text AS "replyText", error, status, excerpt_included AS "excerptIncluded",
        created_at AS "createdAt", updated_at AS "updatedAt", completed_at AS "completedAt"
    `;
    const record = rowToMention(inserted!);

    const work = executeQueuedMention({
      mentionId: record.id,
      leaderId: targetLeader.id,
      dispatchText,
      originModes,
    }).pipe(Effect.ignore);

    if (input.executeInline) {
      yield* work;
      const finalRecord = (yield* getMention(record.id)) ?? record;
      return { mention: finalRecord, excerptIncluded };
    }

    yield* Effect.forkDetach(work);
    return { mention: record, excerptIncluded };
  });

  const reconcileStaleMentions = Effect.fnUntraced(function* () {
    const stale = yield* sql<MentionRow>`
      SELECT id, leader_id AS "leaderId", leader_name AS "leaderName", leader_avatar AS "leaderAvatar",
        origin_thread_id AS "originThreadId", target_thread_id AS "targetThreadId", target_run_id AS "targetRunId",
        prompt, reply_text AS "replyText", error, status, excerpt_included AS "excerptIncluded",
        created_at AS "createdAt", updated_at AS "updatedAt", completed_at AS "completedAt"
      FROM xtwork_leader_mentions
      WHERE status IN ('queued', 'running')
    `;
    for (const row of stale) {
      const mention = rowToMention(row);
      if (deps.orchestrator && mention.targetThreadId && mention.targetRunId) {
        const records = yield* deps.orchestrator
          .getThreadRecords(ThreadId.make(mention.targetThreadId), ["runs", "messages"], {
            runIds: [RunId.make(mention.targetRunId)],
            messageRunIds: [RunId.make(mention.targetRunId)],
            messageRoles: ["assistant"],
          })
          .pipe(Effect.orElseSucceed(() => ({ runs: [], messages: [] })));
        const run = records.runs.find((candidate) => candidate.id === mention.targetRunId);
        if (run && isTerminal(run.status)) {
          const replyText = records.messages
            .filter((msg) => msg.runId === run.id && msg.role === "assistant")
            .map((msg) => msg.text.trim())
            .filter(Boolean)
            .join("\n\n");
          yield* markMention(mention.id, {
            status: run.status === "completed" ? "completed" : "failed",
            replyText: replyText || null,
            error: run.status === "completed" ? null : "服务重启前该回合未能正常完成。",
            completedAt: Date.now(),
          });
          continue;
        }
        if (run && (activeStatuses as readonly string[]).includes(run.status)) {
          yield* Effect.forkDetach(
            waitForRunCompletion(
              mention.id,
              ThreadId.make(mention.targetThreadId),
              run.id,
              deps.orchestrator,
            ).pipe(Effect.ignore),
          );
          continue;
        }
      }
      yield* markMention(mention.id, {
        status: "failed",
        error: "服务重启中断了排队中的 @ 领航员请求，请重新发送。",
        completedAt: Date.now(),
      });
    }
  });

  return {
    getMention,
    listForOriginThread,
    submitMention,
    reconcileStaleMentions,
  };
});

export type LeaderMentionService = Effect.Success<ReturnType<typeof makeLeaderMentionService>>;
