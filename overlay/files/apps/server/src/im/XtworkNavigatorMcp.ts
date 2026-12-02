// @effect-diagnostics nodeBuiltinImport:off globalTimers:off globalDate:off globalDateInEffect:off globalJsonInEffect:off effectTryWithoutCatch:off globalErrorInEffectCatch:off globalErrorInEffectFailure:off effectFnOpportunity:off deterministicKeys:off matchBooleanToIsSuccess:off
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { McpSchema, McpServer, Tool } from "effect/ai";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import { isPluginToolName } from "../mcp/XtworkPluginHost.ts";
import type { CrewScheduler } from "./XtworkCrewScheduler.ts";
import { isRecord, type BridgePayload } from "./XtworkImBridgeHost.ts";
import {
  isLeaderDesktopThread,
  type CapabilityTier,
  type TriggerOrigin,
} from "./XtworkImSecurity.ts";
import {
  findXtworkLeaderByDesktopThread,
  getXtworkRunPolicy,
  isProtectedXtworkThread,
  resolveXtworkRunTriggerOrigin,
} from "./XtworkImService.ts";
import type { LeaderStore } from "./XtworkLeaderStore.ts";
import {
  normalizeMemoryGuardPathKey,
  syncLeaderSoulFilesAndDb,
  type XtworkNavigatorHome,
} from "./XtworkNavigatorHome.ts";
import type { InquiryStatus, NavigatorInquiriesStore } from "./XtworkNavigatorInquiries.ts";
import { sanitizeItemPriority, sanitizeItemStatus, type NavigatorItemsStore } from "./XtworkNavigatorItems.ts";
import type { NavigatorPatrolService } from "./XtworkNavigatorPatrol.ts";
import {
  evaluateNavigatorWriteAccess,
  isScopedXtworkNavigatorCaller,
  type NavigatorCallerLineage,
} from "./XtworkNavigatorScope.ts";
import { listNavigatorTemplates } from "./XtworkNavigatorTemplates.ts";
import { sanitizeSquadHandoffAction, type SquadRecord, type SquadStore } from "./XtworkSquadStore.ts";

export const BARE_LAUNCH_TOOLS_HIDDEN_FOR_NAVIGATOR: ReadonlySet<string> = new Set([
  "t3_thread_launch",
  "create_threads",
]);

const READONLY_GENERAL_MCP_TOOLS: ReadonlySet<string> = new Set([
  "tool_search",
  "orchestrator_capabilities",
  "t3_project_list",
  "t3_project_read",
  "t3_thread_list",
  "t3_thread_read",
  "t3_thread_search",
  "t3_thread_wait",
  "list_scheduled_tasks",
  "t3_environment_read",
  "t3_environment_links",
  "t3_theme_read",
  "t3_worktree_status",
  "t3_worktree_list",
  "t3_preview_list",
  "preview_status",
  "preview_wait_for",
  "device_list",
  "device_screenshot",
  "html_preview",
  "list_issues",
  "read_issue",
  "list_thread_issues",
  "list_thread_pull_requests",
  "read_pull_request_guide",
  "pull_request_read",
  "pull_request_list",
  "ci_logs",
  "app__current_time",
]);

function isManagedPluginTool(tool: string): boolean {
  return (
    isPluginToolName(tool) &&
    tool !== "app__current_time" &&
    !tool.startsWith("im__") &&
    !tool.startsWith("navigator__")
  );
}

function isGeneralToolReadOnlyOrPlugin(tool: string): boolean {
  return READONLY_GENERAL_MCP_TOOLS.has(tool) || isManagedPluginTool(tool);
}

export function isNavigatorToolName(tool: string): boolean {
  return tool.startsWith("navigator__");
}

export function navigatorToolAllowed(
  threadId: string | undefined,
  tool: string,
  isProtected: boolean,
  navigatorReady: boolean,
  activePinned = true,
): boolean {
  if (isProtected || !isLeaderDesktopThread(threadId)) {
    return !isNavigatorToolName(tool);
  }
  if (!navigatorReady || !activePinned) {
    return !isNavigatorToolName(tool) && !BARE_LAUNCH_TOOLS_HIDDEN_FOR_NAVIGATOR.has(tool);
  }
  return !BARE_LAUNCH_TOOLS_HIDDEN_FOR_NAVIGATOR.has(tool);
}

export interface NavigatorControlPlaneRuntime {
  readonly leaders: LeaderStore;
  readonly items: NavigatorItemsStore;
  readonly inquiries: NavigatorInquiriesStore;
  readonly home: XtworkNavigatorHome;
  readonly crewScheduler: CrewScheduler;
  readonly patrols: NavigatorPatrolService;
  readonly squads?: SquadStore;
}

let activeControlPlaneRuntime: NavigatorControlPlaneRuntime | undefined;

export function setActiveNavigatorControlPlaneRuntime(
  runtime: NavigatorControlPlaneRuntime | undefined,
): void {
  activeControlPlaneRuntime = runtime;
}

export function getActiveNavigatorControlPlaneRuntime(): NavigatorControlPlaneRuntime | undefined {
  return activeControlPlaneRuntime;
}

const MAX_AUTO_ITEM_FLAGS_PER_RUN = 3;
const autoItemFlagsByRun = new Map<string, number>();

const schemas = {
  navigator__items_list: {
    description: "List tracked Navigator items and their done_means criteria.",
    readOnly: true,
    properties: {
      includeClosed: { type: "boolean" },
      status: { type: "string", enum: ["open", "in_progress", "waiting_user", "snoozed", "done", "cancelled"] },
      limit: { type: "number" },
    },
    required: [] as const,
  },
  navigator__items_get: {
    description: "Read one Navigator item with links and event history.",
    readOnly: true,
    properties: {
      itemId: { type: "string" },
      afterSeq: { type: "number" },
    },
    required: ["itemId"] as const,
  },
  navigator__item_create: {
    description: "Create a persistent Navigator item with mandatory done_means criteria.",
    readOnly: false,
    properties: {
      title: { type: "string" },
      doneMeans: { type: "string" },
      description: { type: "string" },
      priority: { type: "string", enum: ["low", "normal", "high", "urgent"] },
      status: { type: "string", enum: ["open", "in_progress", "waiting_user"] },
    },
    required: ["title", "doneMeans"] as const,
  },
  navigator__item_update: {
    description: "Update a Navigator item using optimistic expectedVersion CAS.",
    readOnly: false,
    properties: {
      itemId: { type: "string" },
      expectedVersion: { type: "number" },
      status: { type: "string", enum: ["open", "in_progress", "waiting_user", "done", "cancelled"] },
      title: { type: "string" },
      description: { type: "string" },
      doneMeans: { type: "string" },
      priority: { type: "string", enum: ["low", "normal", "high", "urgent"] },
      note: { type: "string" },
    },
    required: ["itemId", "expectedVersion"] as const,
  },
  navigator__item_snooze: {
    description: "Snooze an item until an exact future ISO timestamp or epoch milliseconds.",
    readOnly: false,
    properties: {
      itemId: { type: "string" },
      expectedVersion: { type: "number" },
      until: { type: "string" },
      reason: { type: "string" },
    },
    required: ["itemId", "expectedVersion", "until"] as const,
  },
  navigator__item_link: {
    description: "Link an item to a thread, PR, issue, or Crew run.",
    readOnly: false,
    properties: {
      itemId: { type: "string" },
      expectedVersion: { type: "number" },
      linkKind: { type: "string" },
      targetId: { type: "string" },
      label: { type: "string" },
    },
    required: ["itemId", "expectedVersion", "linkKind", "targetId"] as const,
  },
  navigator__item_flag: {
    description: "Escalate a finding or anomaly from an auto or desktop turn into Needs You via transactional outbox.",
    readOnly: false,
    properties: {
      itemId: { type: "string" },
      title: { type: "string" },
      doneMeans: { type: "string" },
      summary: { type: "string" },
    },
    required: ["summary"] as const,
  },
  navigator__home_read: {
    description: "Read a file inside this Navigator's unified home directory (NAVIGATOR.md, SOUL.md, CREW.md, private memory, or skills).",
    readOnly: true,
    properties: {
      kind: { type: "string", enum: ["navigator_manifest", "soul", "crew", "memory", "skill"] },
      name: { type: "string" },
    },
    required: ["kind"] as const,
  },
  navigator__home_write: {
    description: "Write SOUL.md, CREW.md, memory (with dual-threshold degradation guard), or a skill file. NAVIGATOR.md is read-only.",
    readOnly: false,
    properties: {
      kind: { type: "string", enum: ["soul", "crew", "memory", "skill"] },
      name: { type: "string" },
      content: { type: "string" },
      expectedSha256: { type: "string" },
    },
    required: ["kind", "content"] as const,
  },
  navigator__inquiries_list: {
    description: "List pending and decided structured inquiry cards in Needs You.",
    readOnly: true,
    properties: {
      status: { type: "string", enum: ["pending", "accepted", "rejected", "cancelled"] },
      limit: { type: "number" },
    },
    required: [] as const,
  },
  navigator__ask: {
    description: "Present a structured multiple-choice decision card (--ask) in Needs You.",
    readOnly: false,
    properties: {
      title: { type: "string" },
      question: { type: "string" },
      options: {
        type: "array",
        items: {
          type: "object",
          properties: {
            id: { type: "string" },
            label: { type: "string" },
            description: { type: "string" },
            recommended: { type: "boolean" },
          },
          required: ["id", "label"],
        },
      },
      multiSelect: { type: "boolean" },
      allowCustomText: { type: "boolean" },
      itemId: { type: "string" },
    },
    required: ["title", "question", "options"] as const,
  },
  navigator__offer: {
    description: "Present a structured proposal card (--offer) in Needs You with rationale and done_means.",
    readOnly: false,
    properties: {
      title: { type: "string" },
      actionType: { type: "string", enum: ["create_item", "update_item", "dispatch_crew", "apply_template", "custom"] },
      rationale: { type: "string" },
      doneMeans: { type: "string" },
      fields: { type: "object" },
      itemId: { type: "string" },
    },
    required: ["title", "rationale"] as const,
  },
  navigator__propose_peer: {
    description: "Submit a prefilled confirmation card in Needs You to create one peer Navigator (max 1 proposal per run).",
    readOnly: false,
    properties: {
      name: { type: "string" },
      avatar: { type: "string" },
      role: { type: "string" },
      templateId: { type: "string" },
      projectIds: { type: "array", items: { type: "string" } },
      dispatchProjectIds: { type: "array", items: { type: "string" } },
      capabilityTier: { type: "string", enum: ["observe", "propose", "scoped_dispatch", "full_crew"] },
    },
    required: ["name"] as const,
  },
  navigator__dispatch_crew: {
    description: "Schedule or request confirmation for a bounded Crew worker run in an authorized project.",
    readOnly: false,
    properties: {
      projectId: { type: "string" },
      title: { type: "string" },
      prompt: { type: "string" },
      itemId: { type: "string" },
      clientRequestId: { type: "string" },
    },
    required: ["projectId", "title", "prompt"] as const,
  },
  navigator__crew_status: {
    description: "Inspect live 2-slot Crew budget and active or queued Crew runs.",
    readOnly: true,
    properties: {
      limit: { type: "number" },
    },
    required: [] as const,
  },
  navigator__crew_cancel: {
    description: "Cancel a queued or running Crew run owned by this Navigator.",
    readOnly: false,
    properties: {
      crewId: { type: "string" },
      reason: { type: "string" },
    },
    required: ["crewId"] as const,
  },
  navigator__patrols_list: {
    description: "List read-only patrols configured for this Navigator.",
    readOnly: true,
    properties: {},
    required: [] as const,
  },
  navigator__patrol_trigger: {
    description: "Trigger a deterministic precheck run for a patrol owned by this Navigator.",
    readOnly: false,
    properties: {
      patrolId: { type: "string" },
      force: { type: "boolean" },
    },
    required: ["patrolId"] as const,
  },
  navigator__templates_list: {
    description: "List the 7 built-in Navigator scenario templates.",
    readOnly: true,
    properties: {},
    required: [] as const,
  },
  navigator__squads_list: {
    description: "List orthogonal Squad routing groups that this Navigator belongs to.",
    readOnly: true,
    properties: {},
    required: [] as const,
  },
  navigator__squad_get: {
    description: "Read Squad topology, member stop watermarks, frozen items, and recent handoffs.",
    readOnly: true,
    properties: {
      squadId: { type: "string" },
    },
    required: ["squadId"] as const,
  },
  navigator__squad_handoff: {
    description: "Send a bounded hop-1 handoff to another Navigator in the same Squad (escalates to Needs You if crossing privilege tiers or project boundaries).",
    readOnly: false,
    properties: {
      squadId: { type: "string" },
      toLeaderId: { type: "string" },
      title: { type: "string" },
      message: { type: "string" },
      requestedAction: { type: "string", enum: ["consult", "review", "dispatch"] },
      itemId: { type: "string" },
      projectId: { type: "string" },
      parentHandoffId: { type: "string" },
    },
    required: ["squadId", "toLeaderId", "title", "message"] as const,
  },
  navigator__squad_stop_member: {
    description: "Stop one Squad member at the current sequence watermark without cancelling sibling members.",
    readOnly: false,
    properties: {
      squadId: { type: "string" },
      targetLeaderId: { type: "string" },
      reason: { type: "string" },
    },
    required: ["squadId", "targetLeaderId"] as const,
  },
  navigator__squad_freeze_item: {
    description: "Freeze or unfreeze an item within a Squad so stale handoffs cannot continue on it.",
    readOnly: false,
    properties: {
      squadId: { type: "string" },
      itemId: { type: "string" },
      frozen: { type: "boolean" },
    },
    required: ["squadId", "itemId", "frozen"] as const,
  },
} as const;

export type NavigatorToolName = keyof typeof schemas;

const AUTO_ALLOWED_TOOLS = new Set<string>([
  ...Object.entries(schemas)
    .filter(([, def]) => def.readOnly)
    .map(([name]) => name),
  "navigator__item_flag",
]);

export function isNavigatorToolAllowedForTier(
  tool: string,
  tier: CapabilityTier,
): boolean {
  const def = schemas[tool as NavigatorToolName];
  if (!def) return false;
  if (tier === "observe") {
    return def.readOnly === true;
  }
  return true;
}

function resolveNavigatorToolPolicy(input: {
  readonly threadId: string | undefined;
  readonly runId?: string | null | undefined;
  readonly tool: string;
  readonly isProtected: boolean;
  readonly callerLineage?: NavigatorCallerLineage | null | undefined;
}): { readonly allowed: boolean; readonly leaderId?: string; readonly triggerOrigin?: TriggerOrigin; readonly reason?: string } {
  const isScopedForkOrCrew =
    !input.isProtected &&
    !isLeaderDesktopThread(input.threadId) &&
    isScopedXtworkNavigatorCaller(input.threadId, input.callerLineage);
  if (isScopedForkOrCrew) {
    if (isNavigatorToolName(input.tool)) {
      return { allowed: false, reason: "Navigator tools are only available inside desktop Navigator threads." };
    }
    if (BARE_LAUNCH_TOOLS_HIDDEN_FOR_NAVIGATOR.has(input.tool)) {
      return { allowed: false, reason: "Bare root thread launch tools are hidden for scoped Navigator sessions." };
    }
    if (!isGeneralToolReadOnlyOrPlugin(input.tool)) {
      const writeDecision = evaluateNavigatorWriteAccess(
        input.threadId,
        input.callerLineage,
        input.runId,
      );
      if (!writeDecision.allowed) {
        return { allowed: false, ...(writeDecision.reason ? { reason: writeDecision.reason } : {}) };
      }
    }
    return { allowed: true };
  }
  if (input.isProtected || !isLeaderDesktopThread(input.threadId)) {
    return isNavigatorToolName(input.tool)
      ? { allowed: false, reason: "Navigator tools are only available inside desktop Navigator threads." }
      : { allowed: true };
  }
  const runtime = getActiveNavigatorControlPlaneRuntime();
  if (!runtime || !input.threadId) {
    if (isNavigatorToolName(input.tool) || BARE_LAUNCH_TOOLS_HIDDEN_FOR_NAVIGATOR.has(input.tool)) {
      return { allowed: false, reason: "Navigator control plane is unavailable." };
    }
    if (!isGeneralToolReadOnlyOrPlugin(input.tool)) {
      const writeDecision = evaluateNavigatorWriteAccess(
        input.threadId,
        input.callerLineage,
        input.runId,
      );
      if (!writeDecision.allowed) {
        return { allowed: false, ...(writeDecision.reason ? { reason: writeDecision.reason } : {}) };
      }
    }
    return { allowed: true };
  }
  const leader =
    findXtworkLeaderByDesktopThread(input.threadId) ??
    runtime.leaders.findLeaderByDesktopThreadSync(input.threadId);
  const activePinned = Boolean(
    leader && leader.status === "active" && leader.pinnedThreadId === input.threadId,
  );
  if (!activePinned || !leader) {
    if (isNavigatorToolName(input.tool) || BARE_LAUNCH_TOOLS_HIDDEN_FOR_NAVIGATOR.has(input.tool)) {
      return { allowed: false, reason: "Navigator tools require an active pinned Navigator thread." };
    }
    if (!isGeneralToolReadOnlyOrPlugin(input.tool)) {
      return { allowed: false, reason: "Navigator thread is inactive or unpinned; mutating tools are disabled." };
    }
    return { allowed: true };
  }
  const triggerOrigin =
    resolveXtworkRunTriggerOrigin(input.threadId, input.runId) ??
    (input.runId !== undefined && input.runId !== null ? "auto" : "desktop_user");
  if (!isNavigatorToolName(input.tool)) {
    if (BARE_LAUNCH_TOOLS_HIDDEN_FOR_NAVIGATOR.has(input.tool)) {
      return { allowed: false, reason: "Bare root thread launch tools are hidden for desktop Navigator threads." };
    }
    if (
      (leader.capabilityTier === "observe" || triggerOrigin === "auto") &&
      !isGeneralToolReadOnlyOrPlugin(input.tool)
    ) {
      return {
        allowed: false,
        reason:
          leader.capabilityTier === "observe"
            ? "Navigator is in read-only observe tier; mutating tools are disabled."
            : "Autonomous Navigator turns are read-only; mutating tools are disabled.",
      };
    }
    return { allowed: true, leaderId: leader.id, triggerOrigin };
  }
  if (!(input.tool in schemas)) {
    return { allowed: false, reason: `Unknown Navigator tool: ${input.tool}` };
  }
  if (triggerOrigin === "im_inbound") {
    return { allowed: false, reason: "Navigator control-plane tools are strictly forbidden during IM turns." };
  }
  if (leader.capabilityTier === "observe" && schemas[input.tool as NavigatorToolName].readOnly !== true) {
    return { allowed: false, reason: "Navigator is in observe tier and only read-only Navigator tools are permitted." };
  }
  if (triggerOrigin === "auto" && !AUTO_ALLOWED_TOOLS.has(input.tool)) {
    return { allowed: false, reason: "Autonomous turns are read-only and may only call read tools or navigator__item_flag." };
  }
  if (!isNavigatorToolAllowedForTier(input.tool, leader.capabilityTier)) {
    return { allowed: false, reason: `Navigator tool "${input.tool}" is not allowed at capability tier "${leader.capabilityTier}".` };
  }
  return { allowed: true, leaderId: leader.id, triggerOrigin };
}

export function isNavigatorToolVisible(input: {
  readonly threadId: string | undefined;
  readonly runId?: string | null | undefined;
  readonly tool: string;
  readonly isProtected: boolean;
  readonly callerLineage?: NavigatorCallerLineage | null | undefined;
}): boolean {
  return resolveNavigatorToolPolicy(input).allowed;
}

function filterVisibleSquadHandoffs(squad: SquadRecord, callerLeaderId: string): SquadRecord {
  return {
    ...squad,
    handoffs: squad.handoffs.filter(
      (h) =>
        h.fromLeaderId === callerLeaderId ||
        (h.toLeaderId === callerLeaderId &&
          h.targetThreadId !== null &&
          h.targetRunId !== null &&
          h.approvalGrant !== "none" &&
          h.state !== "pending_approval" &&
          h.state !== "rejected" &&
          h.state !== "queued" &&
          h.state !== "launching"),
    ),
  };
}

function toolResult(value: unknown, isError = false) {
  return new McpSchema.CallToolResult({
    isError,
    content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value) }],
    ...(isRecord(value) ? { structuredContent: value } : {}),
  });
}

function parseSnoozeUntilMs(raw: unknown): number {
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (/^\d+$/u.test(trimmed)) return Number(trimmed);
    const parsed = Date.parse(trimmed);
    if (Number.isFinite(parsed)) return parsed;
  }
  return Number.NaN;
}

export const runNavigatorTool = Effect.fn("XtworkNavigatorMcp.runNavigatorTool")(function* (
  runtime: NavigatorControlPlaneRuntime,
  caller: {
    readonly threadId: string;
    readonly runId?: string | null | undefined;
    readonly triggerOrigin: TriggerOrigin;
    readonly leaderId: string;
  },
  name: NavigatorToolName,
  args: BridgePayload,
) {
  if (isProtectedXtworkThread(caller.threadId) || caller.triggerOrigin === "im_inbound") {
    return toolResult("Navigator control-plane tools are strictly forbidden during IM turns.", true);
  }
  if (!isLeaderDesktopThread(caller.threadId)) {
    return toolResult("Navigator tools are only available inside desktop Navigator threads (xtwork-leader-*).", true);
  }
  const leader = yield* runtime.leaders.getLeader(caller.leaderId);
  if (!leader || leader.status !== "active" || leader.pinnedThreadId !== caller.threadId) {
    return toolResult("Navigator was not found, is paused/archived, or thread is not the pinned session.", true);
  }
  if (leader.capabilityTier === "observe" && schemas[name].readOnly !== true) {
    return toolResult("Navigator is in observe tier and only read-only tools are permitted.", true);
  }
  if (caller.triggerOrigin === "auto" && !AUTO_ALLOWED_TOOLS.has(name)) {
    return toolResult("Autonomous turns are read-only and may only call read tools or navigator__item_flag.", true);
  }
  if (!isNavigatorToolAllowedForTier(name, leader.capabilityTier)) {
    return toolResult(`Navigator tool "${name}" is not allowed at capability tier "${leader.capabilityTier}".`, true);
  }

  switch (name) {
    case "navigator__items_list": {
      const status = typeof args.status === "string" ? sanitizeItemStatus(args.status) : undefined;
      const items = yield* runtime.items.listItems({
        leaderId: leader.id,
        ...(status ? { statuses: [status] } : {}),
        includeClosed: args.includeClosed === true,
        limit: typeof args.limit === "number" ? args.limit : 50,
      });
      return toolResult({ items });
    }
    case "navigator__items_get": {
      const itemId = typeof args.itemId === "string" ? args.itemId : "";
      const item = yield* runtime.items.getItem(itemId);
      if (!item || item.leaderId !== leader.id) return toolResult("Item not found.", true);
      const events = yield* runtime.items.getItemEvents(item.id, {
        afterSeq: typeof args.afterSeq === "number" ? args.afterSeq : 0,
      });
      return toolResult({ item, events });
    }
    case "navigator__item_create": {
      const title = typeof args.title === "string" ? args.title : "";
      const doneMeans = typeof args.doneMeans === "string" ? args.doneMeans : "";
      const created = yield* runtime.items
        .createItem({
          leaderId: leader.id,
          title,
          doneMeans,
          ...(typeof args.description === "string" ? { description: args.description } : {}),
          ...(typeof args.priority === "string" ? { priority: sanitizeItemPriority(args.priority) } : {}),
          ...(typeof args.status === "string" ? { status: sanitizeItemStatus(args.status) } : {}),
          actorKind: "navigator",
          actorRunId: caller.runId ?? null,
          sourceOrigin: caller.triggerOrigin,
        })
        .pipe(Effect.result);
      return created._tag === "Success"
        ? toolResult({ item: created.success.item, event: created.success.event })
        : toolResult(created.failure.message, true);
    }
    case "navigator__item_update": {
      const itemId = typeof args.itemId === "string" ? args.itemId : "";
      if (
        typeof args.expectedVersion !== "number" ||
        !Number.isSafeInteger(args.expectedVersion) ||
        args.expectedVersion < 1
      ) {
        return toolResult("expectedVersion must be a positive integer.", true);
      }
      const expectedVersion = args.expectedVersion;
      const outcome = yield* runtime.items.updateItem({
        itemId,
        leaderId: leader.id,
        expectedVersion,
        patch: {
          ...(typeof args.title === "string" ? { title: args.title } : {}),
          ...(typeof args.description === "string" ? { description: args.description } : {}),
          ...(typeof args.doneMeans === "string" ? { doneMeans: args.doneMeans } : {}),
          ...(typeof args.status === "string" ? { status: sanitizeItemStatus(args.status) } : {}),
          ...(typeof args.priority === "string" ? { priority: sanitizeItemPriority(args.priority) } : {}),
        },
        ...(typeof args.note === "string" ? { note: args.note } : {}),
        actorKind: "navigator",
        actorRunId: caller.runId ?? null,
      });
      return outcome.ok
        ? toolResult({ item: outcome.item, event: outcome.event })
        : toolResult(JSON.stringify(outcome), true);
    }
    case "navigator__item_snooze": {
      const itemId = typeof args.itemId === "string" ? args.itemId : "";
      if (
        typeof args.expectedVersion !== "number" ||
        !Number.isSafeInteger(args.expectedVersion) ||
        args.expectedVersion < 1
      ) {
        return toolResult("expectedVersion must be a positive integer.", true);
      }
      const expectedVersion = args.expectedVersion;
      const snoozedUntil = parseSnoozeUntilMs(args.until);
      const outcome = yield* runtime.items.snoozeItem({
        itemId,
        leaderId: leader.id,
        expectedVersion,
        snoozedUntil,
        ...(typeof args.reason === "string" ? { reason: args.reason } : {}),
        actorKind: "navigator",
        actorRunId: caller.runId ?? null,
      });
      return outcome.ok
        ? toolResult({ item: outcome.item, event: outcome.event })
        : toolResult(JSON.stringify(outcome), true);
    }
    case "navigator__item_link": {
      const itemId = typeof args.itemId === "string" ? args.itemId : "";
      const linkKind = typeof args.linkKind === "string" ? args.linkKind : "";
      const targetId = typeof args.targetId === "string" ? args.targetId : "";
      if (
        typeof args.expectedVersion !== "number" ||
        !Number.isSafeInteger(args.expectedVersion) ||
        args.expectedVersion < 1
      ) {
        return toolResult("expectedVersion must be a positive integer.", true);
      }
      const expectedVersion = args.expectedVersion;
      const updated = yield* runtime.items
        .addItemLink({
          itemId,
          leaderId: leader.id,
          expectedVersion,
          linkKind,
          targetId,
          ...(typeof args.label === "string" ? { label: args.label } : {}),
          actorKind: "navigator",
          actorRunId: caller.runId ?? null,
        })
        .pipe(Effect.result);
      return updated._tag === "Success"
        ? toolResult({ item: updated.success })
        : toolResult(updated.failure.message, true);
    }
    case "navigator__item_flag": {
      const runKey = caller.runId ?? `${caller.threadId}:no-run`;
      const used = autoItemFlagsByRun.get(runKey) ?? 0;
      const isAutoOrigin = caller.triggerOrigin === "auto";
      if (isAutoOrigin && used >= MAX_AUTO_ITEM_FLAGS_PER_RUN) {
        return toolResult("Autonomous turn reached the maximum of 3 item flags per turn.", true);
      }
      const summary = typeof args.summary === "string" ? args.summary.trim() : "";
      if (!summary) return toolResult("Summary is required.", true);
      const runPolicy = caller.runId ? getXtworkRunPolicy(caller.runId) : undefined;
      const patrolId =
        runPolicy?.commandId.startsWith("patrol-wake:")
          ? runPolicy.commandId.slice("patrol-wake:".length).split(":")[0] || undefined
          : undefined;
      const actorKind = patrolId
        ? ("patrol" as const)
        : isAutoOrigin
          ? ("auto" as const)
          : ("navigator" as const);
      if (isAutoOrigin) {
        autoItemFlagsByRun.set(runKey, used + 1);
      }
      const releaseAutoFlagSlot = () => {
        if (!isAutoOrigin) return;
        const current = autoItemFlagsByRun.get(runKey) ?? 1;
        if (current <= 1) {
          autoItemFlagsByRun.delete(runKey);
        } else {
          autoItemFlagsByRun.set(runKey, current - 1);
        }
      };
      const flaggedRes = yield* runtime.items
        .appendFlagEvent({
          leaderId: leader.id,
          ...(typeof args.itemId === "string" && args.itemId ? { itemId: args.itemId } : {}),
          ...(typeof args.title === "string" && args.title ? { title: args.title } : {}),
          ...(typeof args.doneMeans === "string" && args.doneMeans ? { doneMeans: args.doneMeans } : {}),
          summary,
          actorKind,
          actorRunId: caller.runId ?? null,
          ...(patrolId ? { sourcePatrolId: patrolId } : {}),
          mail: "owed",
        })
        .pipe(
          Effect.onExit((exit) =>
            Exit.isSuccess(exit) && exit.value ? Effect.void : Effect.sync(releaseAutoFlagSlot),
          ),
          Effect.result,
        );
      if (flaggedRes._tag === "Failure" || !flaggedRes.success) {
        return flaggedRes._tag === "Failure"
          ? toolResult(flaggedRes.failure.message, true)
          : toolResult("Target item was not found.", true);
      }
      return toolResult({ item: flaggedRes.success.item, event: flaggedRes.success.event });
    }
    case "navigator__home_read": {
      const kind = args.kind;
      if (
        kind !== "navigator_manifest" &&
        kind !== "soul" &&
        kind !== "crew" &&
        kind !== "memory" &&
        kind !== "skill"
      ) {
        return toolResult("Invalid home file kind.", true);
      }
      const res = yield* Effect.tryPromise(() =>
        runtime.home.readFile({
          leaderId: leader.id,
          kind,
          scope: "private",
          ...(typeof args.name === "string" && args.name ? { name: args.name } : {}),
          triggerOrigin: caller.triggerOrigin,
        }),
      ).pipe(Effect.result);
      return res._tag === "Success"
        ? toolResult(res.success)
        : toolResult(res.failure instanceof Error ? res.failure.message : "Failed to read file.", true);
    }
    case "navigator__home_write": {
      const kind = args.kind;
      if (typeof args.content !== "string") {
        return toolResult("content must be a string.", true);
      }
      const content = args.content;
      if (kind !== "soul" && kind !== "crew" && kind !== "memory" && kind !== "skill") {
        return toolResult("Invalid or read-only home file kind.", true);
      }
      if (kind === "memory") {
        const note = typeof args.name === "string" && args.name.trim() ? args.name.trim() : undefined;
        const checked = yield* Effect.tryPromise(() =>
          runtime.home.writeMemoryChecked({
            leaderId: leader.id,
            scope: "private",
            ...(note ? { note } : {}),
            nextText: content,
            ...(typeof args.expectedSha256 === "string" ? { expectedSha256: args.expectedSha256 } : {}),
          }),
        ).pipe(Effect.result);
        if (checked._tag === "Failure") {
          return toolResult(checked.failure instanceof Error ? checked.failure.message : "Memory write failed.", true);
        }
        if (checked.success.status === "conflict") {
          return toolResult(JSON.stringify(checked.success), true);
        }
        if (checked.success.status === "needs_approval") {
          const { report, relativePath } = checked.success;
          const inquiry = yield* runtime.inquiries.createInquiry({
            leaderId: leader.id,
            threadId: caller.threadId,
            runId: caller.runId ?? null,
            kind: "memory_guard",
            title: `记忆大删减确认：${relativePath}`,
            summary: `字符变化 ${report.previousChars} -> ${report.nextChars}（删减 ${(report.shrinkRatio * 100).toFixed(0)}%），标题减少 ${report.headingDrop} 个。`,
            payload: {
              scope: "private",
              ...(note ? { note } : {}),
              relativePath,
              previousSha256: report.previousSha256,
              nextSha256: report.nextSha256,
              proposedText: content,
              shrinkRatio: report.shrinkRatio,
              previousChars: report.previousChars,
              nextChars: report.nextChars,
              previousHeadings: report.previousHeadings,
              nextHeadings: report.nextHeadings,
              diffPreview: report.diffPreview,
            },
            idempotencyKey: `memory_guard:${leader.id}:${normalizeMemoryGuardPathKey(relativePath)}:${report.previousSha256}:${report.nextSha256}`,
          });
          return toolResult({
            status: "pending_approval",
            inquiryId: inquiry.id,
            report,
          });
        }
        return toolResult(checked.success);
      }
      if (kind === "soul") {
        const synced = yield* Effect.tryPromise(() =>
          syncLeaderSoulFilesAndDb({
            home: runtime.home,
            leaders: runtime.leaders,
            leaderId: leader.id,
            content,
          }),
        ).pipe(Effect.result);
        if (synced._tag === "Failure") {
          return toolResult(
            synced.failure instanceof Error ? synced.failure.message : "Failed to update soul/role.",
            true,
          );
        }
        if (!synced.success.ok) {
          return toolResult(synced.success.message, true);
        }
        return toolResult({ sha256: synced.success.sha256, relativePath: synced.success.relativePath });
      }
      const written = yield* Effect.tryPromise(() =>
        runtime.home.writeStaticFile({
          leaderId: leader.id,
          kind,
          ...(typeof args.name === "string" && args.name ? { name: args.name } : {}),
          content,
        }),
      ).pipe(Effect.result);
      if (written._tag === "Failure") {
        return toolResult(written.failure instanceof Error ? written.failure.message : "Failed to write file.", true);
      }
      return toolResult(written.success);
    }
    case "navigator__inquiries_list": {
      const status: readonly InquiryStatus[] | undefined =
        args.status === "pending" ||
        args.status === "accepted" ||
        args.status === "rejected" ||
        args.status === "cancelled"
          ? [args.status]
          : undefined;
      const inquiries = yield* runtime.inquiries.listInquiries({
        leaderId: leader.id,
        ...(status ? { statuses: status } : {}),
        limit: typeof args.limit === "number" ? args.limit : 50,
      });
      return toolResult({ inquiries });
    }
    case "navigator__ask": {
      const title = typeof args.title === "string" ? args.title : "请做决定";
      const inquiry = yield* runtime.inquiries
        .createInquiry({
          leaderId: leader.id,
          threadId: caller.threadId,
          runId: caller.runId ?? null,
          kind: "ask",
          title,
          summary: typeof args.question === "string" ? args.question : "",
          payload: {
            question: args.question,
            options: args.options,
            multiSelect: args.multiSelect === true,
            allowCustomText: args.allowCustomText !== false,
          },
          ...(typeof args.itemId === "string" ? { itemId: args.itemId } : {}),
        })
        .pipe(Effect.result);
      return inquiry._tag === "Success"
        ? toolResult({ inquiry: inquiry.success })
        : toolResult(inquiry.failure.message, true);
    }
    case "navigator__offer": {
      const title = typeof args.title === "string" ? args.title : "提议操作";
      const rawFields = isRecord(args.fields) ? { ...args.fields } : {};
      let offerItemId = typeof args.itemId === "string" && args.itemId.trim() ? args.itemId.trim() : undefined;
      if (args.actionType === "update_item") {
        const targetItemId =
          typeof rawFields.itemId === "string" && rawFields.itemId.trim()
            ? rawFields.itemId.trim()
            : offerItemId ?? "";
        if (!targetItemId) {
          return toolResult("update_item offer requires itemId.", true);
        }
        const item = yield* runtime.items.getItem(targetItemId);
        if (!item || item.leaderId !== leader.id) {
          return toolResult("Item not found.", true);
        }
        offerItemId = offerItemId ?? targetItemId;
        rawFields.itemId = targetItemId;
        if (rawFields.expectedVersion !== undefined) {
          if (
            typeof rawFields.expectedVersion !== "number" ||
            !Number.isSafeInteger(rawFields.expectedVersion) ||
            rawFields.expectedVersion !== item.version
          ) {
            return toolResult(
              `Item version conflict: expected version ${item.version}, got ${String(rawFields.expectedVersion)}.`,
              true,
            );
          }
        }
        rawFields.expectedVersion = item.version;
      }
      const inquiry = yield* runtime.inquiries
        .createInquiry({
          leaderId: leader.id,
          threadId: caller.threadId,
          runId: caller.runId ?? null,
          kind: "offer",
          title,
          summary: typeof args.rationale === "string" ? args.rationale : "",
          payload: {
            actionType: args.actionType ?? "custom",
            rationale: args.rationale,
            ...(typeof args.doneMeans === "string" ? { doneMeans: args.doneMeans } : {}),
            fields: rawFields,
          },
          ...(offerItemId !== undefined ? { itemId: offerItemId } : {}),
        })
        .pipe(Effect.result);
      return inquiry._tag === "Success"
        ? toolResult({ inquiry: inquiry.success })
        : toolResult(inquiry.failure.message, true);
    }
    case "navigator__propose_peer": {
      const nameVal = typeof args.name === "string" ? args.name.trim() : "";
      const projectIds = Array.isArray(args.projectIds)
        ? args.projectIds.filter((id): id is string => typeof id === "string" && id.trim().length > 0)
        : [];
      const dispatchProjectIds = Array.isArray(args.dispatchProjectIds)
        ? args.dispatchProjectIds.filter((id): id is string => typeof id === "string" && id.trim().length > 0)
        : [];
      const capabilityTier: CapabilityTier =
        args.capabilityTier === "observe" ||
        args.capabilityTier === "propose" ||
        args.capabilityTier === "scoped_dispatch" ||
        args.capabilityTier === "full_crew"
          ? args.capabilityTier
          : "propose";
      const inquiry = yield* runtime.inquiries
        .createInquiry({
          leaderId: leader.id,
          threadId: caller.threadId,
          runId: caller.runId ?? null,
          kind: "peer_create",
          title: `提议新建领航员：${nameVal || "新领航员"}`,
          summary: typeof args.role === "string" ? args.role : "等待桌面确认建员参数",
          payload: {
            name: nameVal,
            ...(typeof args.avatar === "string" ? { avatar: args.avatar } : {}),
            role: typeof args.role === "string" ? args.role : "",
            ...(typeof args.templateId === "string" ? { templateId: args.templateId } : {}),
            awarenessScope:
              projectIds.length > 0
                ? { kind: "projects", projectIds }
                : { kind: "none", projectIds: [] },
            dispatchProjectIds,
            capabilityTier,
          },
        })
        .pipe(Effect.result);
      return inquiry._tag === "Success"
        ? toolResult({ inquiry: inquiry.success })
        : toolResult(inquiry.failure.message, true);
    }
    case "navigator__dispatch_crew": {
      const projectId = typeof args.projectId === "string" ? args.projectId : "";
      const title = typeof args.title === "string" ? args.title : "";
      const prompt = typeof args.prompt === "string" ? args.prompt : "";
      const clientRequestId =
        typeof args.clientRequestId === "string" && args.clientRequestId.trim()
          ? args.clientRequestId.trim()
          : `${caller.threadId}:${caller.runId ?? "manual"}:${projectId}:${title}`;
      const dispatched = yield* runtime.crewScheduler
        .requestCrewDispatch({
          leaderId: leader.id,
          projectId,
          title,
          prompt,
          ...(typeof args.itemId === "string" ? { itemId: args.itemId } : {}),
          parentThreadId: caller.threadId,
          parentRunId: caller.runId ?? null,
          clientRequestId,
          callerOrigin: caller.triggerOrigin,
        })
        .pipe(Effect.result);
      return dispatched._tag === "Success"
        ? toolResult(dispatched.success)
        : toolResult(dispatched.failure instanceof Error ? dispatched.failure.message : "Crew dispatch failed.", true);
    }
    case "navigator__crew_status": {
      const budget = yield* runtime.crewScheduler.getSlotBudget();
      const crews = yield* runtime.crewScheduler.listCrews({
        leaderId: leader.id,
        limit: typeof args.limit === "number" ? args.limit : 25,
      });
      return toolResult({ budget, crews });
    }
    case "navigator__crew_cancel": {
      const crewId = typeof args.crewId === "string" ? args.crewId : "";
      const cancelled = yield* runtime.crewScheduler
        .cancelCrew({
          crewId,
          leaderId: leader.id,
          ...(typeof args.reason === "string" ? { reason: args.reason } : {}),
        })
        .pipe(Effect.result);
      return cancelled._tag === "Success"
        ? toolResult({ crew: cancelled.success })
        : toolResult(cancelled.failure instanceof Error ? cancelled.failure.message : "Cancel failed.", true);
    }
    case "navigator__patrols_list": {
      const patrols = yield* runtime.patrols.listPatrols(leader.id);
      return toolResult({ patrols });
    }
    case "navigator__patrol_trigger": {
      const patrolId = typeof args.patrolId === "string" ? args.patrolId : "";
      const run = yield* runtime.patrols
        .runPatrolNow(patrolId, leader.id, { force: args.force === true })
        .pipe(Effect.result);
      return run._tag === "Success"
        ? toolResult({ run: run.success })
        : toolResult(run.failure instanceof Error ? run.failure.message : "Patrol trigger failed.", true);
    }
    case "navigator__templates_list": {
      return toolResult({ templates: listNavigatorTemplates() });
    }
    case "navigator__squads_list": {
      if (!runtime.squads) return toolResult({ squads: [] });
      const squads = yield* runtime.squads.listSquads({ leaderId: leader.id });
      return toolResult({ squads: squads.map((sq) => filterVisibleSquadHandoffs(sq, leader.id)) });
    }
    case "navigator__squad_get": {
      if (!runtime.squads) return toolResult("Squad routing service is unavailable.", true);
      const squadId = typeof args.squadId === "string" ? args.squadId : "";
      const squad = yield* runtime.squads.getSquad(squadId);
      if (!squad || !squad.members.some((m) => m.leaderId === leader.id)) {
        return toolResult("Squad not found for this Navigator.", true);
      }
      return toolResult({ squad: filterVisibleSquadHandoffs(squad, leader.id) });
    }
    case "navigator__squad_handoff": {
      if (!runtime.squads) return toolResult("Squad routing service is unavailable.", true);
      const squadId = typeof args.squadId === "string" ? args.squadId : "";
      const toLeaderId = typeof args.toLeaderId === "string" ? args.toLeaderId : "";
      const title = typeof args.title === "string" ? args.title : "";
      const message = typeof args.message === "string" ? args.message : "";
      const handedOff = yield* runtime.squads
        .requestHandoff({
          squadId,
          fromLeaderId: leader.id,
          toLeaderId,
          title,
          message,
          requestedAction: sanitizeSquadHandoffAction(args.requestedAction),
          ...(typeof args.itemId === "string" ? { itemId: args.itemId } : {}),
          ...(typeof args.projectId === "string" ? { projectId: args.projectId } : {}),
          ...(typeof args.parentHandoffId === "string" ? { parentHandoffId: args.parentHandoffId } : {}),
          callerOrigin: caller.triggerOrigin,
        })
        .pipe(Effect.result);
      return handedOff._tag === "Success"
        ? toolResult(handedOff.success)
        : toolResult(
            handedOff.failure instanceof Error ? handedOff.failure.message : "Squad handoff failed.",
            true,
          );
    }
    case "navigator__squad_stop_member": {
      if (!runtime.squads) return toolResult("Squad routing service is unavailable.", true);
      const squadId = typeof args.squadId === "string" ? args.squadId : "";
      const targetLeaderId = typeof args.targetLeaderId === "string" ? args.targetLeaderId : "";
      const squad = yield* runtime.squads.getSquad(squadId);
      if (!squad || (squad.hubLeaderId !== leader.id && targetLeaderId !== leader.id)) {
        return toolResult("Only the Squad hub Navigator or the member itself may stop a Squad member.", true);
      }
      const stopped = yield* runtime.squads
        .stopMember({
          squadId,
          leaderId: targetLeaderId,
          ...(typeof args.reason === "string" ? { reason: args.reason } : {}),
        })
        .pipe(Effect.result);
      return stopped._tag === "Success"
        ? toolResult({ squad: filterVisibleSquadHandoffs(stopped.success, leader.id) })
        : toolResult(stopped.failure instanceof Error ? stopped.failure.message : "Failed to stop Squad member.", true);
    }
    case "navigator__squad_freeze_item": {
      if (!runtime.squads) return toolResult("Squad routing service is unavailable.", true);
      const squadId = typeof args.squadId === "string" ? args.squadId : "";
      const itemId = typeof args.itemId === "string" ? args.itemId : "";
      const frozen = args.frozen !== false;
      const squad = yield* runtime.squads.getSquad(squadId);
      if (!squad || !squad.members.some((m) => m.leaderId === leader.id)) {
        return toolResult("Squad not found for this Navigator.", true);
      }
      const updated = yield* runtime.squads
        .setItemFrozen({ squadId, itemId, frozen })
        .pipe(Effect.result);
      return updated._tag === "Success"
        ? toolResult({ squad: filterVisibleSquadHandoffs(updated.success, leader.id) })
        : toolResult(updated.failure instanceof Error ? updated.failure.message : "Failed to update frozen item.", true);
    }
  }
});

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    for (const [toolName, def] of Object.entries(schemas) as Array<
      [NavigatorToolName, (typeof schemas)[NavigatorToolName]]
    >) {
      yield* server.addTool({
        tool: new McpSchema.Tool({
          name: toolName,
          title: toolName,
          description: def.description,
          inputSchema: {
            type: "object",
            properties: def.properties as Record<string, unknown>,
            required: [...def.required],
            additionalProperties: false,
          },
          ...(def.readOnly ? { annotations: { readOnlyHint: true } } : {}),
        }),
        annotations: def.readOnly
          ? Context.add(Context.empty(), Tool.Readonly, true)
          : Context.empty(),
        handle: (input) =>
          Effect.withFiber((fiber) => {
            const invocation = Option.getOrUndefined(
              Context.getOption(fiber.context, McpInvocationContext.McpInvocationContext),
            );
            const threadId = invocation?.thread?.threadId;
            const runId = invocation?.thread?.runId;
            if (!threadId) {
              return Effect.succeed(toolResult("Navigator tools require an active Navigator desktop thread.", true));
            }
            const runtime = getActiveNavigatorControlPlaneRuntime();
            if (!runtime) {
              return Effect.succeed(toolResult("Navigator control plane is unavailable.", true));
            }
            const policy = resolveNavigatorToolPolicy({
              threadId,
              runId,
              tool: toolName,
              isProtected: isProtectedXtworkThread(threadId),
            });
            if (!policy.allowed || !policy.leaderId || !policy.triggerOrigin) {
              return Effect.succeed(
                toolResult(
                  policy.reason ?? "Navigator tools require an active pinned Navigator thread.",
                  true,
                ),
              );
            }
            return runNavigatorTool(
              runtime,
              {
                threadId,
                ...(runId !== undefined ? { runId } : {}),
                triggerOrigin: policy.triggerOrigin,
                leaderId: policy.leaderId,
              },
              toolName,
              isRecord(input) ? input : {},
            ).pipe(
              Effect.catch((err) =>
                Effect.succeed(
                  toolResult(err instanceof Error ? err.message : "Navigator tool execution failed.", true),
                ),
              ),
            );
          }),
      });
    }
  }),
);
