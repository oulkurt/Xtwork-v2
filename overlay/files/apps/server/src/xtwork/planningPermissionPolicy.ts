export type PlanningPermissionMode = "auto" | "smart" | "supervised" | "plan";

export type PlanningTriggerSource = "user" | "automation" | "delegation" | undefined;

const PLANNING_DELETION_TOOLS = new Set([
  "calendar__delete",
  "calendar__delete_group",
  "calendar__delete_tag",
  "calendar__delete_reminder",
  "mcp__planning__delete_todo",
  "mcp__planning__delete_calendar_event",
  "mcp__planning__delete_group",
  "mcp__planning__delete_tag",
  "mcp__planning__delete_reminder",
]);

const FULLY_AUTOMATIC_PLANNING_DELETION_TOOLS = new Set([
  "calendar__delete",
  "mcp__planning__delete_todo",
  "mcp__planning__delete_calendar_event",
]);

export type PlanningDeletionPermissionDecision =
  | "not-planning-deletion"
  | "allow"
  | "require-single-approval"
  | "deny-unattended"
  | "defer-to-plan-mode";

export function resolvePlanningDeletionPermission(
  toolName: string,
  permissionMode: PlanningPermissionMode,
  triggeredBy: PlanningTriggerSource,
): PlanningDeletionPermissionDecision {
  if (!PLANNING_DELETION_TOOLS.has(toolName)) {
    return "not-planning-deletion";
  }
  if (triggeredBy === "automation" || triggeredBy === "delegation") {
    return "deny-unattended";
  }
  if (permissionMode === "plan") {
    return "defer-to-plan-mode";
  }
  return FULLY_AUTOMATIC_PLANNING_DELETION_TOOLS.has(toolName)
    ? "allow"
    : "require-single-approval";
}

export function assertPlanningDeleteAllowed(triggeredBy: PlanningTriggerSource): void {
  if (triggeredBy === "automation" || triggeredBy === "delegation") {
    throw new Error("定时任务和协作子 Agent 不能删除本地规划数据，请由用户主会话发起并确认。");
  }
}

export function assertExternalPlanningWriteAllowed(
  triggeredBy: PlanningTriggerSource,
  isExternal: boolean,
): void {
  if (isExternal && (triggeredBy === "automation" || triggeredBy === "delegation")) {
    throw new Error("定时任务和协作子 Agent 不能修改已连接的系统项目；请由用户主会话说明变更并确认。");
  }
}
