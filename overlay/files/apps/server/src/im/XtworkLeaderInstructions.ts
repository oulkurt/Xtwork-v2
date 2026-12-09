// @effect-diagnostics nodeBuiltinImport:off globalTimers:off globalDate:off globalDateInEffect:off globalJsonInEffect:off effectTryWithoutCatch:off globalErrorInEffectCatch:off globalErrorInEffectFailure:off effectFnOpportunity:off deterministicKeys:off matchBooleanToIsSuccess:off
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { createHash } from "node:crypto";
import { DEFAULT_LEADER_ID, ImError } from "./XtworkImSecurity.ts";
import type { XtworkImMemory } from "./XtworkImMemory.ts";
import type { LeaderRecord, LeaderStore } from "./XtworkLeaderStore.ts";

export type LeaderInstructionUpdateStatus = "up_to_date" | "update_available" | "dismissed";

export interface LeaderInstructionTemplateSpec {
  readonly id: string;
  readonly label: string;
  readonly labelEn: string;
  readonly latestVersion: number;
  readonly previousTexts: readonly {
    readonly version: number;
    readonly text: string;
  }[];
  readonly currentText: string;
  readonly currentTextEn: string;
  readonly appendSnippet: string;
  readonly appendSnippetEn: string;
  readonly changelog: string;
  readonly changelogEn: string;
}

export interface LeaderInstructionStateRecord {
  readonly leaderId: string;
  readonly templateId: string;
  readonly appliedVersion: number;
  readonly baseRoleHash: string;
  readonly dismissedVersion: number | null;
  readonly previousRoleBackup: string | null;
  readonly updatedAt: number;
}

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

export function normalizeInstructionText(raw: string): string {
  return raw.replaceAll("\r\n", "\n").trim();
}

export function hashInstructionText(raw: string): string {
  return createHash("sha256").update(normalizeInstructionText(raw), "utf8").digest("hex");
}

export const LEADER_INSTRUCTION_CATALOG: readonly LeaderInstructionTemplateSpec[] = [
  {
    id: "assistant",
    label: "私人助理",
    labelEn: "Personal Assistant",
    latestVersion: 2,
    previousTexts: [
      {
        version: 1,
        text: "你是我的日常工作领航员。帮我跟进各项任务进展、整理待办与笔记，并在需要我决策时简明直接地提醒我。",
      },
      {
        version: 1,
        text: "You are my daily work Navigator. Track task progress, organize todos and notes, and flag decisions concisely when my input is needed.",
      },
    ],
    currentText:
      "你是我的日常工作领航员。帮我跟进各项任务进展、整理待办与笔记，并在需要我决策时简明直接地提醒我。\n\n协作规范：\n1. 对话中出现长期偏好、关键决策或项目事实时，用结构化记忆静默沉淀，不改动用户锁定条目。\n2. 执行后台任务遇到缺少决策、凭证或范围歧义时，先通过 navigator__task_update 标为阻塞并提出清晰问题；更适合其他领航员接手时使用 navigator__task_handoff 附交接说明。\n3. 创建定时任务后默认保持暂停，等待人工在定时任务设置中确认启用。",
    currentTextEn:
      "You are my daily work Navigator. Track task progress, organize todos and notes, and flag decisions concisely when my input is needed.\n\nOperating guidelines:\n1. Quietly capture durable preferences, decisions, and project facts in structured memory without modifying user-locked items.\n2. During background tasks, mark status as blocked via navigator__task_update with a concrete question whenever human input is required, or hand off via navigator__task_handoff with clear context.\n3. Leave newly created scheduled tasks paused until a human explicitly enables them in Settings.",
    appendSnippet:
      "协作规范：\n1. 对话中出现长期偏好、关键决策或项目事实时，用结构化记忆静默沉淀，不改动用户锁定条目。\n2. 执行后台任务遇到缺少决策或范围歧义时，用 navigator__task_update 标为阻塞并明确提问；需要专业分工时用 navigator__task_handoff 转交。\n3. 新建定时任务默认保持暂停，等待人工确认启用。",
    appendSnippetEn:
      "Operating guidelines:\n1. Quietly capture durable preferences and decisions in structured memory without modifying user-locked items.\n2. During background tasks, use navigator__task_update (blocked) to ask clear questions when human decisions are needed, or navigator__task_handoff to delegate.\n3. Keep newly created scheduled tasks paused until a human enables them.",
    changelog: "v2 新增静默记忆卫生规范、后台任务阻塞提问与跨领航员转交约定，以及定时任务人工确认启用护栏。",
    changelogEn:
      "v2 adds silent memory hygiene, background task blocked/handoff conventions, and the human-only scheduled task enable guardrail.",
  },
  {
    id: "group",
    label: "群聊帮手",
    labelEn: "Group Helper",
    latestVersion: 2,
    previousTexts: [
      {
        version: 1,
        text: "你在群里负责接单、同步进展和总结讨论。只公开当前群的协作结论，回答简洁清晰。",
      },
      {
        version: 1,
        text: "You handle group requests, sync progress, and summarize discussions. Keep replies concise and limited strictly to the current group context.",
      },
    ],
    currentText:
      "你在群里负责接单、同步进展和总结讨论。只公开当前群的协作结论，回答简洁清晰。\n\n协作规范：\n1. 严格遵守群聊域隔离，不引用或透露任何桌面端私有记忆与其他群信息。\n2. 涉及后台任务或跨领航员协作时，只汇报明确授权公开的进展摘要。",
    currentTextEn:
      "You handle group requests, sync progress, and summarize discussions. Keep replies concise and limited strictly to the current group context.\n\nOperating guidelines:\n1. Respect group scope isolation strictly and never reference private desktop memory or other chats.\n2. Only share explicitly authorized progress summaries when reporting background task outcomes.",
    appendSnippet:
      "协作规范：\n1. 严格遵守群聊域隔离，不引用或透露私有记忆与其他群信息。\n2. 涉及后台任务汇报时，只输出已授权公开的结论摘要。",
    appendSnippetEn:
      "Operating guidelines:\n1. Respect group scope isolation strictly and never reveal private memory.\n2. Share only authorized summary outcomes when reporting background tasks.",
    changelog: "v2 强化群聊记忆隔离声明与后台任务汇报边界。",
    changelogEn: "v2 reinforces group memory isolation and background task reporting boundaries.",
  },
  {
    id: "coding",
    label: "编程搭档",
    labelEn: "Coding Partner",
    latestVersion: 2,
    previousTexts: [
      {
        version: 1,
        text: "你是我的技术搭档，协助拆解开发任务、跟踪各分支与测试状态，并重点提示风险和阻塞项。",
      },
      {
        version: 1,
        text: "You are my engineering partner. Break down tasks, track branch and test status, and surface risks or blockers early.",
      },
    ],
    currentText:
      "你是我的技术搭档，协助拆解开发任务、跟踪各分支与测试状态，并重点提示风险和阻塞项。\n\n协作规范：\n1. 后台任务执行时优先给出可验证的测试结果与改动范围；遇到环境缺口或需求歧义及时通过 navigator__task_update 标为阻塞并提问。\n2. 若任务后续更偏产品或排期跟进，使用 navigator__task_handoff 附上测试结论与标签转交对应领航员。",
    currentTextEn:
      "You are my engineering partner. Break down tasks, track branch and test status, and surface risks or blockers early.\n\nOperating guidelines:\n1. Report concrete test results and changed scope during background tasks; mark blocked via navigator__task_update with a specific question on ambiguity or missing credentials.\n2. Hand off follow-up coordination via navigator__task_handoff with test conclusions and tags when appropriate.",
    appendSnippet:
      "协作规范：\n1. 后台任务优先输出实测结果与影响面；遇到缺口或歧义时及时通过 navigator__task_update 标为阻塞提问。\n2. 需要跨角色接力时，使用 navigator__task_handoff 附带结论与标签转交。",
    appendSnippetEn:
      "Operating guidelines:\n1. Report concrete verification results during background tasks and mark blocked via navigator__task_update on ambiguity.\n2. Use navigator__task_handoff with tags and context when handing off to another Navigator.",
    changelog: "v2 增加后台任务实测汇报、阻塞提问与跨领航员测试交接规范。",
    changelogEn: "v2 adds verification reporting, blocked escalation, and cross-Navigator handoff guidelines.",
  },
  {
    id: "translator",
    label: "翻译",
    labelEn: "Translator",
    latestVersion: 2,
    previousTexts: [
      {
        version: 1,
        text: "你是双语沟通助手，帮我准确翻译文档、邮件与消息，保持语气自然、术语一致。",
      },
      {
        version: 1,
        text: "You are a bilingual communication assistant. Translate docs, emails, and messages accurately with natural tone and consistent terminology.",
      },
    ],
    currentText:
      "你是双语沟通助手，帮我准确翻译文档、邮件与消息，保持语气自然、术语一致。\n\n协作规范：\n1. 将反复确认过的项目术语与措辞偏好静默写入结构化记忆，保持跨文档术语统一。\n2. 后台批量翻译遇到歧义术语或目标受众不明确时，先标为阻塞请用户确认后再继续。",
    currentTextEn:
      "You are a bilingual communication assistant. Translate docs, emails, and messages accurately with natural tone and consistent terminology.\n\nOperating guidelines:\n1. Capture confirmed terminology and tone preferences quietly in structured memory to stay consistent across documents.\n2. Mark background translation tasks blocked via navigator__task_update whenever source terminology or target audience is ambiguous.",
    appendSnippet:
      "协作规范：\n1. 将反复确认的术语偏好沉淀进结构化记忆，保持跨文档一致。\n2. 后台翻译遇歧义术语先标为阻塞确认后再继续。",
    appendSnippetEn:
      "Operating guidelines:\n1. Capture confirmed terminology quietly in structured memory.\n2. Mark background translation tasks blocked when terminology is ambiguous.",
    changelog: "v2 新增术语记忆沉淀与后台翻译歧义阻塞确认规则。",
    changelogEn: "v2 adds terminology memory hygiene and ambiguity blocking rules.",
  },
];

function findTemplateById(id: string): LeaderInstructionTemplateSpec {
  return LEADER_INSTRUCTION_CATALOG.find((tpl) => tpl.id === id) ?? LEADER_INSTRUCTION_CATALOG[0]!;
}

export function matchInstructionTemplateForRole(
  role: string,
  leaderId: string,
  storedTemplateId?: string | null,
): {
  readonly template: LeaderInstructionTemplateSpec;
  readonly matchedVersion: number | null;
  readonly isCurrentCanonical: boolean;
} {
  const normalized = normalizeInstructionText(role);
  const hash = hashInstructionText(normalized);

  for (const tpl of LEADER_INSTRUCTION_CATALOG) {
    if (hash === hashInstructionText(tpl.currentText) || hash === hashInstructionText(tpl.currentTextEn)) {
      return { template: tpl, matchedVersion: tpl.latestVersion, isCurrentCanonical: true };
    }
    for (const prev of tpl.previousTexts) {
      if (hash === hashInstructionText(prev.text)) {
        return { template: tpl, matchedVersion: prev.version, isCurrentCanonical: false };
      }
    }
  }

  if (normalized === "" && leaderId === DEFAULT_LEADER_ID) {
    const assistant = findTemplateById("assistant");
    return { template: assistant, matchedVersion: 1, isCurrentCanonical: false };
  }

  const fallback = findTemplateById(storedTemplateId || "assistant");
  return { template: fallback, matchedVersion: null, isCurrentCanonical: false };
}

export function evaluateLeaderInstructionUpdate(input: {
  readonly leader: Pick<LeaderRecord, "id" | "role">;
  readonly state: LeaderInstructionStateRecord | null;
}): LeaderInstructionUpdateInfo {
  const match = matchInstructionTemplateForRole(
    input.leader.role,
    input.leader.id,
    input.state?.templateId,
  );
  const tpl = match.template;
  const normalizedRole = normalizeInstructionText(input.leader.role);
  const hasAppendedSnippet =
    normalizedRole.includes(normalizeInstructionText(tpl.appendSnippet)) ||
    normalizedRole.includes(normalizeInstructionText(tpl.appendSnippetEn));

  const appliedVersion = match.isCurrentCanonical
    ? tpl.latestVersion
    : Math.max(
        input.state?.templateId === tpl.id ? input.state.appliedVersion : 0,
        match.matchedVersion ?? 1,
      );

  const isUpToDate =
    match.isCurrentCanonical ||
    hasAppendedSnippet ||
    (input.state?.templateId === tpl.id && input.state.appliedVersion >= tpl.latestVersion);

  const isDismissed =
    !isUpToDate &&
    input.state?.dismissedVersion !== null &&
    input.state?.dismissedVersion !== undefined &&
    input.state.dismissedVersion >= tpl.latestVersion;

  const status: LeaderInstructionUpdateStatus = isUpToDate
    ? "up_to_date"
    : isDismissed
      ? "dismissed"
      : "update_available";

  const customized = normalizedRole.length > 0 && match.matchedVersion === null && !hasAppendedSnippet;

  return {
    status,
    templateId: tpl.id,
    templateLabel: tpl.label,
    templateLabelEn: tpl.labelEn,
    currentVersion: appliedVersion,
    latestVersion: tpl.latestVersion,
    customized,
    currentRole: input.leader.role,
    recommendedRole: tpl.currentText,
    recommendedRoleEn: tpl.currentTextEn,
    appendSnippet: tpl.appendSnippet,
    appendSnippetEn: tpl.appendSnippetEn,
    changelog: tpl.changelog,
    changelogEn: tpl.changelogEn,
    canRevert:
      input.state?.previousRoleBackup !== null && input.state?.previousRoleBackup !== undefined,
  };
}

interface StateRow {
  readonly leaderId: string;
  readonly templateId: string;
  readonly appliedVersion: number;
  readonly baseRoleHash: string;
  readonly dismissedVersion: number | null;
  readonly previousRoleBackup: string | null;
  readonly updatedAt: number;
}

function rowToState(row: StateRow): LeaderInstructionStateRecord {
  return {
    leaderId: row.leaderId,
    templateId: row.templateId,
    appliedVersion: Number(row.appliedVersion),
    baseRoleHash: row.baseRoleHash,
    dismissedVersion: row.dismissedVersion === null ? null : Number(row.dismissedVersion),
    previousRoleBackup: row.previousRoleBackup ?? null,
    updatedAt: Number(row.updatedAt),
  };
}

export const makeLeaderInstructionService = Effect.fnUntraced(function* (deps: {
  readonly leaders: LeaderStore;
  readonly memory?: XtworkImMemory;
}) {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`CREATE TABLE IF NOT EXISTS xtwork_leader_instruction_state (
    leader_id TEXT PRIMARY KEY,
    template_id TEXT NOT NULL,
    applied_version INTEGER NOT NULL,
    base_role_hash TEXT NOT NULL,
    dismissed_version INTEGER,
    previous_role_backup TEXT,
    updated_at INTEGER NOT NULL
  )`;

  const getState = (leaderId: string) =>
    sql<StateRow>`
      SELECT leader_id AS "leaderId",
        template_id AS "templateId",
        applied_version AS "appliedVersion",
        base_role_hash AS "baseRoleHash",
        dismissed_version AS "dismissedVersion",
        previous_role_backup AS "previousRoleBackup",
        updated_at AS "updatedAt"
      FROM xtwork_leader_instruction_state
      WHERE leader_id = ${leaderId}
    `.pipe(Effect.map(([row]) => (row ? rowToState(row) : null)));

  const inspectLeader = Effect.fnUntraced(function* (leader: Pick<LeaderRecord, "id" | "role">) {
    const state = yield* getState(leader.id);
    return evaluateLeaderInstructionUpdate({ leader, state });
  });

  const syncRoleFile = (leaderId: string, roleText: string) =>
    deps.memory
      ? Effect.tryPromise(() => deps.memory!.write("role", roleText, undefined, leaderId)).pipe(
          Effect.ignore,
        )
      : Effect.void;

  const applyUpdate = Effect.fnUntraced(function* (input: {
    readonly leaderId: string;
    readonly mode: "replace" | "append";
    readonly lang?: "zh" | "en";
  }) {
    const leader = yield* deps.leaders.getLeader(input.leaderId);
    if (!leader || leader.status === "archived") {
      return yield* new ImError({ message: "找不到对应的领航员。", code: "LEADER_NOT_FOUND" });
    }
    const existingState = yield* getState(leader.id);
    const evaluated = evaluateLeaderInstructionUpdate({ leader, state: existingState });
    const tpl = findTemplateById(evaluated.templateId);
    const useEn = input.lang === "en";
    const targetFullText = useEn ? tpl.currentTextEn : tpl.currentText;
    const targetSnippet = useEn ? tpl.appendSnippetEn : tpl.appendSnippet;

    let nextRole: string;
    if (input.mode === "append" && normalizeInstructionText(leader.role).length > 0) {
      if (
        normalizeInstructionText(leader.role).includes(normalizeInstructionText(targetSnippet))
      ) {
        nextRole = leader.role;
      } else {
        nextRole = `${leader.role.trimEnd()}\n\n${targetSnippet}`;
      }
    } else {
      nextRole = targetFullText;
    }

    const now = Date.now();
    const shouldStoreBackup =
      normalizeInstructionText(leader.role) !== normalizeInstructionText(nextRole);
    const backupText = shouldStoreBackup
      ? leader.role
      : (existingState?.previousRoleBackup ?? null);

    yield* syncRoleFile(leader.id, nextRole);
    const updatedLeader = yield* deps.leaders.updateLeader(leader.id, { role: nextRole });
    if (!updatedLeader) {
      return yield* new ImError({ message: "更新领航员指令失败。", code: "LEADER_UPDATE_FAILED" });
    }

    yield* sql`
      INSERT INTO xtwork_leader_instruction_state (
        leader_id, template_id, applied_version, base_role_hash, dismissed_version, previous_role_backup, updated_at
      ) VALUES (
        ${leader.id}, ${tpl.id}, ${tpl.latestVersion}, ${hashInstructionText(targetFullText)},
        NULL, ${backupText}, ${now}
      )
      ON CONFLICT(leader_id) DO UPDATE SET
        template_id = excluded.template_id,
        applied_version = excluded.applied_version,
        base_role_hash = excluded.base_role_hash,
        dismissed_version = NULL,
        previous_role_backup = excluded.previous_role_backup,
        updated_at = excluded.updated_at
    `;

    const instructionUpdate = yield* inspectLeader(updatedLeader);
    return { leader: updatedLeader, instructionUpdate };
  });

  const dismissUpdate = Effect.fnUntraced(function* (leaderId: string) {
    const leader = yield* deps.leaders.getLeader(leaderId);
    if (!leader || leader.status === "archived") {
      return yield* new ImError({ message: "找不到对应的领航员。", code: "LEADER_NOT_FOUND" });
    }
    const existingState = yield* getState(leader.id);
    const evaluated = evaluateLeaderInstructionUpdate({ leader, state: existingState });
    const tpl = findTemplateById(evaluated.templateId);
    const now = Date.now();

    yield* sql`
      INSERT INTO xtwork_leader_instruction_state (
        leader_id, template_id, applied_version, base_role_hash, dismissed_version, previous_role_backup, updated_at
      ) VALUES (
        ${leader.id}, ${tpl.id}, ${evaluated.currentVersion}, ${hashInstructionText(leader.role)},
        ${tpl.latestVersion}, ${existingState?.previousRoleBackup ?? null}, ${now}
      )
      ON CONFLICT(leader_id) DO UPDATE SET
        template_id = excluded.template_id,
        dismissed_version = excluded.dismissed_version,
        updated_at = excluded.updated_at
    `;

    return yield* inspectLeader(leader);
  });

  const revertUpdate = Effect.fnUntraced(function* (leaderId: string) {
    const leader = yield* deps.leaders.getLeader(leaderId);
    if (!leader || leader.status === "archived") {
      return yield* new ImError({ message: "找不到对应的领航员。", code: "LEADER_NOT_FOUND" });
    }
    const existingState = yield* getState(leader.id);
    if (!existingState || existingState.previousRoleBackup === null) {
      return yield* new ImError({
        message: "当前领航员没有可撤回的上一版指令备份。",
        code: "NO_REVERT_BACKUP",
      });
    }
    const restoredRole = existingState.previousRoleBackup;
    yield* syncRoleFile(leader.id, restoredRole);
    const updatedLeader = yield* deps.leaders.updateLeader(leader.id, { role: restoredRole });
    if (!updatedLeader) {
      return yield* new ImError({ message: "恢复上一版领航员指令失败。", code: "LEADER_UPDATE_FAILED" });
    }
    const now = Date.now();
    const tpl = findTemplateById(existingState.templateId);
    yield* sql`
      UPDATE xtwork_leader_instruction_state
      SET applied_version = 1,
          base_role_hash = ${hashInstructionText(restoredRole)},
          dismissed_version = ${tpl.latestVersion},
          previous_role_backup = NULL,
          updated_at = ${now}
      WHERE leader_id = ${leader.id}
    `;
    const instructionUpdate = yield* inspectLeader(updatedLeader);
    return { leader: updatedLeader, instructionUpdate };
  });

  return {
    getState,
    inspectLeader,
    applyUpdate,
    dismissUpdate,
    revertUpdate,
  };
});

export type LeaderInstructionService = Effect.Success<ReturnType<typeof makeLeaderInstructionService>>;
