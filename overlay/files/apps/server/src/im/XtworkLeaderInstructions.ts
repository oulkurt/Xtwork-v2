// @effect-diagnostics nodeBuiltinImport:off globalTimers:off globalDate:off globalDateInEffect:off globalJsonInEffect:off effectTryWithoutCatch:off globalErrorInEffectCatch:off globalErrorInEffectFailure:off effectFnOpportunity:off deterministicKeys:off matchBooleanToIsSuccess:off
import {
  CHIEF_NAVIGATOR_ROLE_PRESETS,
  CURRENT_NAVIGATOR_ROLE_VERSION,
  DEFAULT_CHIEF_NAVIGATOR_ROLE,
  NAVIGATOR_ROLE_TEMPLATES,
  matchChiefNavigatorRolePreset,
  matchNavigatorRoleTemplate,
  normalizeNavigatorRoleText,
} from "@t3tools/shared/xtworkTeam";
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

const LEGACY_CHIEF_ROLE_MAP: ReadonlyMap<string, "chief" | "engineering" | "assistant"> = new Map([
  ["帮我安排工作、跟进进度、汇总结果", "chief"],
  ["Help me plan work, track progress, and summarize results", "chief"],
  ["帮我拆解研发任务、跟进代码与测试进展、汇总结论", "engineering"],
  ["Break down engineering tasks, track code and test progress, and summarize outcomes", "engineering"],
  ["帮我安排日常工作、整理待办与资料、及时提醒关键决策", "assistant"],
  ["Organize daily work, maintain todos and notes, and surface key decisions promptly", "assistant"],
]);

function matchLegacyChiefPreset(role: string) {
  const presetId = LEGACY_CHIEF_ROLE_MAP.get(normalizeNavigatorRoleText(role));
  if (!presetId) return undefined;
  return CHIEF_NAVIGATOR_ROLE_PRESETS.find((preset) => preset.id === presetId);
}

export function resolveEffectiveLeaderRole(input: {
  readonly role: string;
  readonly isPrimary?: boolean;
}): string {
  const normalized = normalizeNavigatorRoleText(input.role);
  if (!normalized) {
    return input.isPrimary ? DEFAULT_CHIEF_NAVIGATOR_ROLE : "";
  }
  if (input.isPrimary) {
    const legacyChief = matchLegacyChiefPreset(normalized);
    if (legacyChief) return legacyChief.roleZh;
  }
  return input.role;
}

export function normalizeInstructionText(raw: string): string {
  return normalizeNavigatorRoleText(raw);
}

export function hashInstructionText(raw: string): string {
  return createHash("sha256").update(normalizeInstructionText(raw), "utf8").digest("hex");
}

export const LEADER_INSTRUCTION_CATALOG: readonly LeaderInstructionTemplateSpec[] =
  NAVIGATOR_ROLE_TEMPLATES.map((tpl) => ({
    id: tpl.id,
    label: tpl.label,
    labelEn: tpl.labelEn,
    latestVersion: CURRENT_NAVIGATOR_ROLE_VERSION,
    previousTexts: [],
    currentText: tpl.prompt,
    currentTextEn: tpl.prompt,
    appendSnippet: "",
    appendSnippetEn: "",
    changelog: "",
    changelogEn: "",
  }));

export function evaluateLeaderInstructionUpdate(input: {
  readonly leader: Pick<LeaderRecord, "id" | "role">;
  readonly state: LeaderInstructionStateRecord | null;
  readonly isPrimary?: boolean;
}): LeaderInstructionUpdateInfo {
  const normalizedRole = normalizeInstructionText(input.leader.role);
  const isPrimary = input.isPrimary ?? input.leader.id === DEFAULT_LEADER_ID;
  const matchedTemplate = matchNavigatorRoleTemplate(normalizedRole);
  const matchedChief = matchChiefNavigatorRolePreset(normalizedRole);
  const matchedLegacyChief = isPrimary ? matchLegacyChiefPreset(normalizedRole) : undefined;

  let templateId = "custom";
  let templateLabel = "自定义";
  let templateLabelEn = "Custom";
  let customized = normalizedRole.length > 0;
  let recommendedRole = input.leader.role;

  if (matchedTemplate) {
    templateId = matchedTemplate.id;
    templateLabel = matchedTemplate.label;
    templateLabelEn = matchedTemplate.labelEn;
    customized = false;
    recommendedRole = matchedTemplate.prompt;
  } else if (matchedChief) {
    templateId = "chief";
    templateLabel = "总主管";
    templateLabelEn = "Chief Navigator";
    customized = false;
    recommendedRole = matchedChief.roleZh;
  } else if (matchedLegacyChief) {
    templateId = "chief";
    templateLabel = "总主管";
    templateLabelEn = "Chief Navigator";
    customized = false;
    recommendedRole = matchedLegacyChief.roleZh;
  } else if (normalizedRole === "" && isPrimary) {
    templateId = "chief";
    templateLabel = "总主管";
    templateLabelEn = "Chief Navigator";
    customized = false;
    recommendedRole = DEFAULT_CHIEF_NAVIGATOR_ROLE;
  }

  return {
    status: "up_to_date",
    templateId,
    templateLabel,
    templateLabelEn,
    currentVersion: CURRENT_NAVIGATOR_ROLE_VERSION,
    latestVersion: CURRENT_NAVIGATOR_ROLE_VERSION,
    customized,
    currentRole: input.leader.role,
    recommendedRole,
    recommendedRoleEn: recommendedRole,
    appendSnippet: "",
    appendSnippetEn: "",
    changelog: "",
    changelogEn: "",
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

  const resolveIsPrimary = (leaderId: string, override?: boolean) =>
    override !== undefined
      ? Effect.succeed(override)
      : deps.leaders
          .getPrimaryLeaderId()
          .pipe(
            Effect.map((primaryId) =>
              primaryId ? primaryId === leaderId : leaderId === DEFAULT_LEADER_ID,
            ),
            Effect.orElseSucceed(() => leaderId === DEFAULT_LEADER_ID),
          );

  const inspectLeader = Effect.fnUntraced(function* (
    leader: Pick<LeaderRecord, "id" | "role">,
    options?: { readonly isPrimary?: boolean },
  ) {
    const state = yield* getState(leader.id);
    const isPrimary = yield* resolveIsPrimary(leader.id, options?.isPrimary);
    return evaluateLeaderInstructionUpdate({ leader, state, isPrimary });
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
    const isPrimary = yield* resolveIsPrimary(leader.id);
    const evaluated = evaluateLeaderInstructionUpdate({ leader, state: existingState, isPrimary });

    let nextRole = leader.role;
    if (input.mode === "replace" && isPrimary && !evaluated.customized) {
      nextRole = resolveEffectiveLeaderRole({ role: leader.role, isPrimary: true });
    }

    if (normalizeInstructionText(leader.role) === normalizeInstructionText(nextRole)) {
      return { leader, instructionUpdate: evaluated };
    }

    const now = Date.now();
    yield* syncRoleFile(leader.id, nextRole);
    const updatedLeader = yield* deps.leaders.updateLeader(leader.id, { role: nextRole });
    if (!updatedLeader) {
      return yield* new ImError({ message: "更新领航员指令失败。", code: "LEADER_UPDATE_FAILED" });
    }

    yield* sql`
      INSERT INTO xtwork_leader_instruction_state (
        leader_id, template_id, applied_version, base_role_hash, dismissed_version, previous_role_backup, updated_at
      ) VALUES (
        ${leader.id}, ${evaluated.templateId}, ${CURRENT_NAVIGATOR_ROLE_VERSION}, ${hashInstructionText(nextRole)},
        NULL, ${leader.role}, ${now}
      )
      ON CONFLICT(leader_id) DO UPDATE SET
        template_id = excluded.template_id,
        applied_version = excluded.applied_version,
        base_role_hash = excluded.base_role_hash,
        dismissed_version = NULL,
        previous_role_backup = excluded.previous_role_backup,
        updated_at = excluded.updated_at
    `;

    const instructionUpdate = yield* inspectLeader(updatedLeader, { isPrimary });
    return { leader: updatedLeader, instructionUpdate };
  });

  const dismissUpdate = Effect.fnUntraced(function* (leaderId: string) {
    const leader = yield* deps.leaders.getLeader(leaderId);
    if (!leader || leader.status === "archived") {
      return yield* new ImError({ message: "找不到对应的领航员。", code: "LEADER_NOT_FOUND" });
    }
    const existingState = yield* getState(leader.id);
    const isPrimary = yield* resolveIsPrimary(leader.id);
    const evaluated = evaluateLeaderInstructionUpdate({ leader, state: existingState, isPrimary });
    const now = Date.now();

    yield* sql`
      INSERT INTO xtwork_leader_instruction_state (
        leader_id, template_id, applied_version, base_role_hash, dismissed_version, previous_role_backup, updated_at
      ) VALUES (
        ${leader.id}, ${evaluated.templateId}, ${CURRENT_NAVIGATOR_ROLE_VERSION}, ${hashInstructionText(leader.role)},
        ${CURRENT_NAVIGATOR_ROLE_VERSION}, ${existingState?.previousRoleBackup ?? null}, ${now}
      )
      ON CONFLICT(leader_id) DO UPDATE SET
        template_id = excluded.template_id,
        dismissed_version = excluded.dismissed_version,
        updated_at = excluded.updated_at
    `;

    return yield* inspectLeader(leader, { isPrimary });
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
    yield* sql`
      UPDATE xtwork_leader_instruction_state
      SET applied_version = ${CURRENT_NAVIGATOR_ROLE_VERSION},
          base_role_hash = ${hashInstructionText(restoredRole)},
          dismissed_version = ${CURRENT_NAVIGATOR_ROLE_VERSION},
          previous_role_backup = NULL,
          updated_at = ${now}
      WHERE leader_id = ${leader.id}
    `;
    const isPrimary = yield* resolveIsPrimary(leader.id);
    const instructionUpdate = yield* inspectLeader(updatedLeader, { isPrimary });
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
