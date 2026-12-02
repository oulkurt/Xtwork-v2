// @effect-diagnostics nodeBuiltinImport:off globalTimers:off globalDate:off globalDateInEffect:off globalJsonInEffect:off effectTryWithoutCatch:off globalErrorInEffectCatch:off globalErrorInEffectFailure:off effectFnOpportunity:off deterministicKeys:off matchBooleanToIsSuccess:off
import {
  OrchestratorMcpFailure,
  ThreadId,
  type ModelSelection,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type { ServerSettingsService } from "../serverSettings.ts";
import { PI_INSTANCE_ID } from "../xtwork/bundledPiSettings.ts";
import { MODEL_PROVIDER, STANDARD_MODEL } from "../xtwork/gateway.ts";
import {
  desktopContext,
  evaluateThreadAccess,
  extractLeaderIdFromDesktopThread,
  isCrewThreadId,
  isLeaderDesktopThread,
  type AwarenessScope,
  type ReplyAudience,
  type TriggerOrigin,
} from "./XtworkImSecurity.ts";
import {
  findXtworkLeaderByCrewThread,
  findXtworkLeaderByDesktopThread,
  getXtworkCrewRunByThread,
  getXtworkProtectedContext,
  getXtworkRunPolicy,
  hasActiveXtworkPolicyHook,
  isProtectedXtworkThread,
  resolveXtworkRunTriggerOrigin,
} from "./XtworkImService.ts";
import type { LeaderRecord } from "./XtworkLeaderStore.ts";

const FALLBACK_MODEL_SELECTION: ModelSelection = {
  instanceId: PI_INSTANCE_ID,
  model: `${MODEL_PROVIDER}/${STANDARD_MODEL}`,
};

const EMPTY_AWARENESS_SCOPE: AwarenessScope = Object.freeze({
  kind: "none",
  projectIds: [],
});

export function resolveDefaultXiaotongModelSelection(
  settings?: ServerSettingsService["Service"],
): Effect.Effect<ModelSelection> {
  if (!settings) {
    return Effect.succeed(FALLBACK_MODEL_SELECTION);
  }
  const bundledSlug = settings.bundledPi?.getDefaultModelSlug?.()?.trim();
  if (bundledSlug && bundledSlug.length > 0) {
    return Effect.succeed({
      instanceId: PI_INSTANCE_ID,
      model: bundledSlug,
    });
  }
  return settings.getSettings.pipe(
    Effect.map((current): ModelSelection => {
      const configured = current?.defaultModelSelection;
      if (
        configured != null &&
        configured.instanceId === PI_INSTANCE_ID &&
        typeof configured.model === "string" &&
        configured.model.trim().length > 0
      ) {
        return configured;
      }
      return FALLBACK_MODEL_SELECTION;
    }),
    Effect.orElseSucceed(() => FALLBACK_MODEL_SELECTION),
  );
}

export function deriveDesktopNavigatorTriggerOrigin(
  command: OrchestrationV2ServerCommand,
): TriggerOrigin | null {
  if (command.type === "message.dispatch") {
    const isDirectUserPrompt =
      command.createdBy === "user" &&
      (command.creationSource === "web" || command.creationSource === "mobile") &&
      command.scheduledTaskId === undefined &&
      command.delegatedCompletion === undefined &&
      command.restartContinuationOfRunId === undefined &&
      command.usageLimitContinuationOfRunId === undefined &&
      command.idleCompaction === undefined &&
      command.senderThreadId === undefined &&
      command.linkedSender === undefined &&
      command.guestMessageId === undefined &&
      command.notification === undefined;
    return isDirectUserPrompt ? "desktop_user" : "auto";
  }
  if (command.type === "thread.create" && command.initialMessage !== undefined) {
    const isDirectUserPrompt =
      command.createdBy === "user" &&
      (command.creationSource === "web" || command.creationSource === "mobile") &&
      command.initialMessage.senderThreadId === undefined;
    return isDirectUserPrompt ? "desktop_user" : "auto";
  }
  if (command.type === "thread.metadata.update" && command.continuation !== undefined) {
    return "auto";
  }
  return null;
}

export interface NavigatorTargetThread {
  readonly threadId: string;
  readonly projectId?: string | null | undefined;
  readonly forkedFromThreadId?: string | null | undefined;
  readonly parentThreadId?: string | null | undefined;
  readonly rootThreadId?: string | null | undefined;
  readonly ancestorThreadIds?: ReadonlyArray<string> | undefined;
}

export interface NavigatorCallerLineage {
  readonly forkedFromThreadId?: string | null | undefined;
  readonly parentThreadId?: string | null | undefined;
  readonly rootThreadId?: string | null | undefined;
  readonly ancestorThreadIds?: ReadonlyArray<string> | undefined;
}

export function extractForkedFromThreadId(
  forkedFrom: OrchestrationV2ThreadShell["forkedFrom"] | null | undefined,
): string | null {
  return forkedFrom?.type === "run" ? (forkedFrom.threadId as string) : null;
}

export function isKnownScopedXtworkThreadId(id: string): boolean {
  return (
    isProtectedXtworkThread(id) ||
    isLeaderDesktopThread(id) ||
    isCrewThreadId(id) ||
    getXtworkCrewRunByThread(id) !== undefined ||
    findXtworkLeaderByCrewThread(id) !== undefined
  );
}

export interface SnapshotAncestryNode {
  readonly id: string;
  readonly projectId?: string | null | undefined;
  readonly lineage?: OrchestrationV2ThreadShell["lineage"] | null | undefined;
  readonly forkedFrom?: OrchestrationV2ThreadShell["forkedFrom"] | null | undefined;
  readonly ancestorThreadIds?: ReadonlyArray<string> | undefined;
}

export function resolveSnapshotThreadAncestors(
  thread: SnapshotAncestryNode,
  threadsById: ReadonlyMap<string, SnapshotAncestryNode>,
): {
  readonly forkedFromThreadId: string | null;
  readonly parentThreadId: string | null;
  readonly rootThreadId: string | null;
  readonly ancestorThreadIds: ReadonlyArray<string>;
} {
  const directForked = extractForkedFromThreadId(thread.forkedFrom);
  const parentThreadId = thread.lineage?.parentThreadId ?? null;
  const rootThreadId = thread.lineage?.rootThreadId ?? null;
  if (thread.ancestorThreadIds !== undefined) {
    return {
      forkedFromThreadId: directForked,
      parentThreadId,
      rootThreadId,
      ancestorThreadIds: thread.ancestorThreadIds,
    };
  }
  const visited = new Set<string>([thread.id]);
  const queue: Array<string> = [];
  const ancestors: Array<string> = [];
  for (const nextId of [directForked, parentThreadId, rootThreadId]) {
    if (!nextId || nextId === thread.id) continue;
    if (!ancestors.includes(nextId)) {
      ancestors.push(nextId);
    }
    if (!visited.has(nextId)) {
      visited.add(nextId);
      queue.push(nextId);
    }
  }
  let hops = 0;
  while (queue.length > 0 && hops < 16) {
    const currentId = queue.shift()!;
    hops += 1;
    const node = threadsById.get(currentId);
    if (!node) {
      if (
        !isKnownScopedXtworkThreadId(currentId) &&
        !ancestors.includes("__unresolved_ancestor__")
      ) {
        ancestors.push("__unresolved_ancestor__");
      }
      continue;
    }
    const forkedId = extractForkedFromThreadId(node.forkedFrom);
    for (const nextId of [forkedId, node.lineage?.parentThreadId, node.lineage?.rootThreadId]) {
      if (!nextId || nextId === node.id) continue;
      if (!ancestors.includes(nextId)) {
        ancestors.push(nextId);
      }
      if (!visited.has(nextId)) {
        visited.add(nextId);
        queue.push(nextId);
      }
    }
  }
  if (queue.length > 0 && !ancestors.includes("__unresolved_ancestor__")) {
    ancestors.push("__unresolved_ancestor__");
  }
  return {
    forkedFromThreadId: directForked,
    parentThreadId,
    rootThreadId,
    ancestorThreadIds: ancestors as ReadonlyArray<string>,
  };
}

export function collectThreadAncestorIds<E>(
  getShell:
    | ((threadId: ThreadId) => Effect.Effect<OrchestrationV2ThreadShell | null, E>)
    | undefined,
  startThreadId: string | undefined,
  seed?: {
    readonly forkedFromThreadId?: string | null | undefined;
    readonly parentThreadId?: string | null | undefined;
    readonly rootThreadId?: string | null | undefined;
  },
) {
  return Effect.gen(function* () {
    const seedForked = seed?.forkedFromThreadId ?? null;
    if (!getShell || !startThreadId) {
      return {
        forkedFromThreadId: seedForked as string | null,
        ancestorThreadIds: [] as ReadonlyArray<string>,
      };
    }
    const visited = new Set<string>([startThreadId]);
    const queue: Array<string> = [];
    const ancestors: Array<string> = [];
    const rootShellRes = yield* Effect.result(getShell(ThreadId.make(startThreadId)));
    if (rootShellRes._tag === "Failure") {
      ancestors.push("__unresolved_ancestor__");
      return {
        forkedFromThreadId: seedForked as string | null,
        ancestorThreadIds: ancestors as ReadonlyArray<string>,
      };
    }
    const rootShell = rootShellRes.success;
    const directForked =
      (rootShell !== null ? extractForkedFromThreadId(rootShell.forkedFrom) : null) ?? seedForked;
    const rootParent = rootShell?.lineage?.parentThreadId ?? seed?.parentThreadId ?? null;
    const rootRoot = rootShell?.lineage?.rootThreadId ?? seed?.rootThreadId ?? null;
    for (const nextId of [directForked, rootParent, rootRoot]) {
      if (!nextId || nextId === startThreadId) continue;
      if (!ancestors.includes(nextId)) {
        ancestors.push(nextId);
      }
      if (!visited.has(nextId)) {
        visited.add(nextId);
        queue.push(nextId);
      }
    }
    let hops = 0;
    while (queue.length > 0 && hops < 16) {
      const currentId = queue.shift()!;
      hops += 1;
      const shellRes = yield* Effect.result(getShell(ThreadId.make(currentId)));
      if (shellRes._tag === "Failure") {
        if (!ancestors.includes("__unresolved_ancestor__")) {
          ancestors.push("__unresolved_ancestor__");
        }
        continue;
      }
      if (shellRes.success === null) {
        if (
          !isKnownScopedXtworkThreadId(currentId) &&
          !ancestors.includes("__unresolved_ancestor__")
        ) {
          ancestors.push("__unresolved_ancestor__");
        }
        continue;
      }
      const shell = shellRes.success;
      const forkedId = extractForkedFromThreadId(shell.forkedFrom);
      for (const nextId of [forkedId, shell.lineage?.parentThreadId, shell.lineage?.rootThreadId]) {
        if (!nextId || nextId === currentId) continue;
        if (!ancestors.includes(nextId)) {
          ancestors.push(nextId);
        }
        if (!visited.has(nextId)) {
          visited.add(nextId);
          queue.push(nextId);
        }
      }
    }
    if (queue.length > 0 && !ancestors.includes("__unresolved_ancestor__")) {
      ancestors.push("__unresolved_ancestor__");
    }
    return {
      forkedFromThreadId: directForked,
      ancestorThreadIds: ancestors as ReadonlyArray<string>,
    };
  });
}

export function buildNavigatorCallerLineage<E>(
  getShell:
    | ((threadId: ThreadId) => Effect.Effect<OrchestrationV2ThreadShell | null, E>)
    | undefined,
  callerThreadId: string | undefined,
  caller: Pick<OrchestrationV2ThreadShell, "lineage" | "forkedFrom"> | null | undefined,
) {
  return Effect.gen(function* () {
    if (!callerThreadId) return undefined;
    const directForked = extractForkedFromThreadId(caller?.forkedFrom);
    const needsWalk =
      caller === null ||
      caller === undefined ||
      directForked !== null ||
      (caller.lineage?.parentThreadId !== null && caller.lineage?.parentThreadId !== undefined) ||
      (caller.lineage?.rootThreadId !== null &&
        caller.lineage?.rootThreadId !== undefined &&
        caller.lineage?.rootThreadId !== callerThreadId);
    const collected = needsWalk
      ? yield* collectThreadAncestorIds(getShell, callerThreadId, {
          forkedFromThreadId: directForked,
          parentThreadId: caller?.lineage?.parentThreadId ?? null,
          rootThreadId: caller?.lineage?.rootThreadId ?? null,
        })
      : { forkedFromThreadId: directForked, ancestorThreadIds: [] as ReadonlyArray<string> };
    return {
      forkedFromThreadId: directForked ?? collected.forkedFromThreadId,
      parentThreadId: caller?.lineage?.parentThreadId,
      rootThreadId: caller?.lineage?.rootThreadId,
      ancestorThreadIds: collected.ancestorThreadIds,
    } satisfies NavigatorCallerLineage;
  });
}

export function buildNavigatorTargetThread<E>(
  getShell:
    | ((threadId: ThreadId) => Effect.Effect<OrchestrationV2ThreadShell | null, E>)
    | undefined,
  target: {
    readonly id: string;
    readonly projectId?: string | null | undefined;
    readonly lineage?: OrchestrationV2ThreadShell["lineage"] | null | undefined;
    readonly forkedFrom?: OrchestrationV2ThreadShell["forkedFrom"] | null | undefined;
    readonly checkAncestors?: boolean | undefined;
  },
) {
  return Effect.gen(function* () {
    const directForked = extractForkedFromThreadId(target.forkedFrom);
    const needsWalk =
      target.checkAncestors === true ||
      directForked !== null ||
      (target.lineage?.parentThreadId !== null && target.lineage?.parentThreadId !== undefined) ||
      (target.lineage?.rootThreadId !== null &&
        target.lineage?.rootThreadId !== undefined &&
        target.lineage?.rootThreadId !== target.id);
    const collected = needsWalk
      ? yield* collectThreadAncestorIds(getShell, target.id, {
          forkedFromThreadId: directForked,
          parentThreadId: target.lineage?.parentThreadId ?? null,
          rootThreadId: target.lineage?.rootThreadId ?? null,
        })
      : { forkedFromThreadId: directForked, ancestorThreadIds: [] as ReadonlyArray<string> };
    return {
      threadId: target.id,
      projectId: target.projectId,
      forkedFromThreadId: directForked ?? collected.forkedFromThreadId,
      parentThreadId: target.lineage?.parentThreadId,
      rootThreadId: target.lineage?.rootThreadId,
      ancestorThreadIds: collected.ancestorThreadIds,
    } satisfies NavigatorTargetThread;
  });
}

export function isExplicitlyScopedXtworkCaller(
  callerThreadId: string | undefined,
  callerLineage?: NavigatorCallerLineage | null,
): boolean {
  const candidates = [
    callerThreadId,
    callerLineage?.forkedFromThreadId ?? undefined,
    callerLineage?.parentThreadId ?? undefined,
    callerLineage?.rootThreadId ?? undefined,
    ...(callerLineage?.ancestorThreadIds ?? []),
  ];
  for (const tid of candidates) {
    if (!tid || tid === "__unresolved_ancestor__") continue;
    if (isKnownScopedXtworkThreadId(tid)) {
      return true;
    }
  }
  return false;
}

export function isScopedXtworkNavigatorCaller(
  callerThreadId: string | undefined,
  callerLineage?: NavigatorCallerLineage | null,
): boolean {
  const candidates = [
    callerThreadId,
    callerLineage?.forkedFromThreadId ?? undefined,
    callerLineage?.parentThreadId ?? undefined,
    callerLineage?.rootThreadId ?? undefined,
    ...(callerLineage?.ancestorThreadIds ?? []),
  ];
  for (const tid of candidates) {
    if (!tid) continue;
    if (tid === "__unresolved_ancestor__" || isKnownScopedXtworkThreadId(tid)) {
      return true;
    }
  }
  return false;
}

function resolveDesktopNavigatorContext(
  callerThreadId: string,
  callerLineage?: NavigatorCallerLineage | null,
): {
  readonly leaderId: string;
  readonly leader: LeaderRecord | undefined;
  readonly awarenessScope: AwarenessScope;
  readonly resolvedThreadId: string;
} {
  const candidates = [
    callerThreadId,
    callerLineage?.forkedFromThreadId ?? undefined,
    callerLineage?.parentThreadId ?? undefined,
    callerLineage?.rootThreadId ?? undefined,
    ...(callerLineage?.ancestorThreadIds ?? []),
  ];
  if (candidates.includes("__unresolved_ancestor__")) {
    return {
      leaderId: "",
      leader: undefined,
      awarenessScope: EMPTY_AWARENESS_SCOPE,
      resolvedThreadId: callerThreadId,
    };
  }
  for (const candidate of candidates) {
    if (!candidate) continue;
    if (!isProtectedXtworkThread(candidate) && isLeaderDesktopThread(candidate)) {
      const leader = findXtworkLeaderByDesktopThread(candidate);
      if (leader && leader.status === "active" && leader.pinnedThreadId === candidate) {
        return {
          leaderId: leader.id,
          leader,
          awarenessScope: leader.awarenessScope,
          resolvedThreadId: candidate,
        };
      }
      return {
        leaderId: "",
        leader: undefined,
        awarenessScope: EMPTY_AWARENESS_SCOPE,
        resolvedThreadId: candidate,
      };
    }
    const crewEntry = getXtworkCrewRunByThread(candidate);
    if (crewEntry) {
      const crewActive = crewEntry.crew.state === "launching" || crewEntry.crew.state === "running";
      const leader = crewEntry.leader;
      if (crewActive && leader && leader.status === "active") {
        return {
          leaderId: leader.id,
          leader,
          awarenessScope: leader.awarenessScope,
          resolvedThreadId: leader.pinnedThreadId ?? candidate,
        };
      }
      return {
        leaderId: "",
        leader: undefined,
        awarenessScope: EMPTY_AWARENESS_SCOPE,
        resolvedThreadId: candidate,
      };
    }
    const crewOwner = findXtworkLeaderByCrewThread(candidate);
    if (crewOwner) {
      return {
        leaderId: crewOwner.status === "active" ? crewOwner.id : "",
        leader: crewOwner.status === "active" ? crewOwner : undefined,
        awarenessScope: crewOwner.status === "active" ? crewOwner.awarenessScope : EMPTY_AWARENESS_SCOPE,
        resolvedThreadId: crewOwner.status === "active" ? (crewOwner.pinnedThreadId ?? candidate) : candidate,
      };
    }
    if (isCrewThreadId(candidate)) {
      return {
        leaderId: "",
        leader: undefined,
        awarenessScope: EMPTY_AWARENESS_SCOPE,
        resolvedThreadId: candidate,
      };
    }
  }
  return {
    leaderId: "",
    leader: undefined,
    awarenessScope: EMPTY_AWARENESS_SCOPE,
    resolvedThreadId: callerThreadId,
  };
}

export interface ProtectedThreadLookup {
  readonly isProtectedThreadSync: (threadId: string) => boolean;
  readonly getProtectedContextSync: (threadId: string) =>
    | {
        readonly leaderId?: string | null | undefined;
        readonly replyAudience?: ReplyAudience | undefined;
        readonly connectionId?: string | null | undefined;
        readonly chatId?: string | null | undefined;
      }
    | undefined;
}

export function classifyNavigatorTargetOwnership(
  target: NavigatorTargetThread,
  protectedLookup?: ProtectedThreadLookup,
): {
  readonly isProtected: boolean;
  readonly isLeaderDesktop: boolean;
  readonly replyAudience: ReplyAudience;
  readonly ownerLeaderId: string | null;
  readonly connectionId: string | null;
  readonly chatId: string | null;
} {
  const candidates = [
    target.threadId,
    target.forkedFromThreadId,
    target.parentThreadId,
    target.rootThreadId,
    ...(target.ancestorThreadIds ?? []),
  ].filter((value): value is string => typeof value === "string" && value.length > 0);

  if (candidates.includes("__unresolved_ancestor__")) {
    return {
      isProtected: false,
      isLeaderDesktop: true,
      replyAudience: "local_only",
      ownerLeaderId: "__unassigned__",
      connectionId: null,
      chatId: null,
    };
  }

  for (const id of candidates) {
    if (isProtectedXtworkThread(id) || protectedLookup?.isProtectedThreadSync(id) === true) {
      const protectedCtx =
        getXtworkProtectedContext(id) ?? protectedLookup?.getProtectedContextSync(id);
      return {
        isProtected: true,
        isLeaderDesktop: false,
        replyAudience: protectedCtx?.replyAudience ?? "group",
        ownerLeaderId: protectedCtx?.leaderId ?? "__unassigned__",
        connectionId: protectedCtx?.connectionId ?? null,
        chatId: protectedCtx?.chatId ?? null,
      };
    }
  }
  for (const id of candidates) {
    if (isLeaderDesktopThread(id)) {
      return {
        isProtected: false,
        isLeaderDesktop: true,
        replyAudience: "local_only",
        ownerLeaderId:
          findXtworkLeaderByDesktopThread(id)?.id ??
          extractLeaderIdFromDesktopThread(id) ??
          "__unassigned__",
        connectionId: null,
        chatId: null,
      };
    }
    const crewEntry = getXtworkCrewRunByThread(id);
    const crewLeader = findXtworkLeaderByCrewThread(id);
    if (isCrewThreadId(id) || crewEntry !== undefined || crewLeader !== undefined) {
      return {
        isProtected: false,
        isLeaderDesktop: true,
        replyAudience: "local_only",
        ownerLeaderId: crewEntry?.crew.leaderId ?? crewLeader?.id ?? "__unassigned__",
        connectionId: null,
        chatId: null,
      };
    }
  }
  return {
    isProtected: false,
    isLeaderDesktop: false,
    replyAudience: "local_only",
    ownerLeaderId: null,
    connectionId: null,
    chatId: null,
  };
}

export function evaluateNavigatorWriteAccess(
  callerThreadId: string | undefined,
  callerLineage?: NavigatorCallerLineage | null,
  callerRunId?: string | null,
): { readonly allowed: boolean; readonly reason?: string } {
  if (!isScopedXtworkNavigatorCaller(callerThreadId, callerLineage)) {
    return { allowed: true };
  }
  const desktopThreadId =
    callerThreadId ??
    callerLineage?.forkedFromThreadId ??
    callerLineage?.parentThreadId ??
    callerLineage?.rootThreadId ??
    callerLineage?.ancestorThreadIds?.[0] ??
    "";
  const { leaderId, leader } = resolveDesktopNavigatorContext(desktopThreadId, callerLineage);
  if (!leaderId || !leader) {
    return { allowed: false, reason: "Navigator identity is inactive, unpinned, or unavailable." };
  }
  if (leader.capabilityTier === "observe") {
    return {
      allowed: false,
      reason: "Navigator is in read-only observe tier; mutating actions are disabled.",
    };
  }
  const exactPolicy = callerRunId ? getXtworkRunPolicy(callerRunId) : undefined;
  const triggerOrigin: TriggerOrigin | null =
    exactPolicy && (!callerThreadId || exactPolicy.threadId === callerThreadId)
      ? exactPolicy.triggerOrigin
      : callerThreadId
        ? resolveXtworkRunTriggerOrigin(callerThreadId, callerRunId)
        : null;
  if (
    triggerOrigin === "auto" ||
    (triggerOrigin === null && Boolean(callerRunId) && hasActiveXtworkPolicyHook())
  ) {
    return {
      allowed: false,
      reason: "Autonomous Navigator turns are strictly read-only; mutating actions are disabled.",
    };
  }
  return { allowed: true };
}

export function assertNavigatorWriteAllowed(
  callerThreadId: string | undefined,
  callerLineage?: NavigatorCallerLineage | null,
  callerRunId?: string | null,
): Effect.Effect<void, OrchestratorMcpFailure> {
  const decision = evaluateNavigatorWriteAccess(callerThreadId, callerLineage, callerRunId);
  if (decision.allowed) return Effect.void;
  return Effect.fail(
    new OrchestratorMcpFailure({
      code: "capability_denied",
      message: decision.reason ?? "Mutating MCP actions are disabled for this Navigator session.",
    }),
  );
}

export function evaluateNavigatorThreadAccess(
  callerThreadId: string | undefined,
  target: NavigatorTargetThread,
  callerLineage?: NavigatorCallerLineage | null,
  action: "history_read" | "write" = "history_read",
  callerRunId?: string | null,
): { readonly allowed: boolean; readonly reason?: string } {
  if (!isScopedXtworkNavigatorCaller(callerThreadId, callerLineage)) {
    return { allowed: true };
  }
  if (action === "write") {
    const writeDecision = evaluateNavigatorWriteAccess(callerThreadId, callerLineage, callerRunId);
    if (!writeDecision.allowed) {
      return writeDecision;
    }
  }
  const desktopThreadId =
    callerThreadId ??
    callerLineage?.forkedFromThreadId ??
    callerLineage?.parentThreadId ??
    callerLineage?.rootThreadId ??
    callerLineage?.ancestorThreadIds?.[0] ??
    "";
  const { leaderId, awarenessScope } = resolveDesktopNavigatorContext(desktopThreadId, callerLineage);
  if (!leaderId) {
    return { allowed: false, reason: "Navigator identity is inactive, unpinned, or unavailable." };
  }
  const ownership = classifyNavigatorTargetOwnership(target);

  return evaluateThreadAccess({
    caller: { ...desktopContext, leaderId: leaderId || "__unpinned__" },
    callerLeaderId: leaderId || "__unpinned__",
    callerThreadId: desktopThreadId,
    awarenessScope,
    action: "history_read",
    target: {
      threadId: target.threadId,
      projectId: target.projectId ?? null,
      isProtected: ownership.isProtected,
      isLeaderDesktop: ownership.isLeaderDesktop,
      replyAudience: ownership.replyAudience,
      leaderId: ownership.ownerLeaderId,
      connectionId: ownership.connectionId,
      chatId: ownership.chatId,
      parentThreadId: target.parentThreadId ?? target.forkedFromThreadId ?? null,
      rootThreadId: target.rootThreadId ?? null,
    },
  });
}

export function assertNavigatorThreadAccess(
  callerThreadId: string | undefined,
  target: NavigatorTargetThread,
  callerLineage?: NavigatorCallerLineage | null,
  action: "history_read" | "write" = "history_read",
  callerRunId?: string | null,
): Effect.Effect<void, OrchestratorMcpFailure> {
  const decision = evaluateNavigatorThreadAccess(
    callerThreadId,
    target,
    callerLineage,
    action,
    callerRunId,
  );
  if (decision.allowed) return Effect.void;
  return Effect.fail(
    new OrchestratorMcpFailure({
      code: "capability_denied",
      message: decision.reason ?? "Target thread is outside this Navigator's authorized awareness scope.",
    }),
  );
}

export function isNavigatorProjectAllowed(
  callerThreadId: string | undefined,
  projectId: string,
  callerLineage?: NavigatorCallerLineage | null,
): boolean {
  if (!isScopedXtworkNavigatorCaller(callerThreadId, callerLineage)) {
    return true;
  }
  const desktopThreadId =
    callerThreadId ??
    callerLineage?.forkedFromThreadId ??
    callerLineage?.parentThreadId ??
    callerLineage?.rootThreadId ??
    callerLineage?.ancestorThreadIds?.[0] ??
    "";
  const { leaderId, awarenessScope } = resolveDesktopNavigatorContext(desktopThreadId, callerLineage);
  if (!leaderId) return false;
  if (awarenessScope.kind === "all_local") return true;
  if (awarenessScope.kind === "projects") {
    return awarenessScope.projectIds.includes(projectId);
  }
  return false;
}

export function assertNavigatorProjectAccess(
  callerThreadId: string | undefined,
  projectId: string,
  callerLineage?: NavigatorCallerLineage | null,
): Effect.Effect<void, OrchestratorMcpFailure> {
  if (isNavigatorProjectAllowed(callerThreadId, projectId, callerLineage)) return Effect.void;
  return Effect.fail(
    new OrchestratorMcpFailure({
      code: "capability_denied",
      message: "Project is outside this Navigator's authorized awareness scope.",
    }),
  );
}
