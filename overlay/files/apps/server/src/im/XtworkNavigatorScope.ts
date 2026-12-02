// @effect-diagnostics nodeBuiltinImport:off globalTimers:off globalDate:off globalDateInEffect:off globalJsonInEffect:off effectTryWithoutCatch:off globalErrorInEffectCatch:off globalErrorInEffectFailure:off effectFnOpportunity:off deterministicKeys:off matchBooleanToIsSuccess:off
import {
  OrchestratorMcpFailure,
  type ModelSelection,
  type OrchestrationV2ServerCommand,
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
  isProtectedXtworkThread,
} from "./XtworkImService.ts";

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
  return null;
}

export interface NavigatorTargetThread {
  readonly threadId: string;
  readonly projectId?: string | null | undefined;
  readonly parentThreadId?: string | null | undefined;
  readonly rootThreadId?: string | null | undefined;
}

export interface NavigatorCallerLineage {
  readonly parentThreadId?: string | null | undefined;
  readonly rootThreadId?: string | null | undefined;
}

export function isScopedXtworkNavigatorCaller(
  callerThreadId: string | undefined,
  callerLineage?: NavigatorCallerLineage | null,
): boolean {
  const candidates = [
    callerThreadId,
    callerLineage?.parentThreadId ?? undefined,
    callerLineage?.rootThreadId ?? undefined,
  ];
  for (const tid of candidates) {
    if (!tid) continue;
    if (
      isLeaderDesktopThread(tid) ||
      isCrewThreadId(tid) ||
      getXtworkCrewRunByThread(tid) !== undefined ||
      findXtworkLeaderByCrewThread(tid) !== undefined
    ) {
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
  readonly awarenessScope: AwarenessScope;
  readonly resolvedThreadId: string;
} {
  const candidates = [
    callerThreadId,
    callerLineage?.parentThreadId ?? undefined,
    callerLineage?.rootThreadId ?? undefined,
  ];
  for (const candidate of candidates) {
    if (!candidate) continue;
    if (!isProtectedXtworkThread(candidate) && isLeaderDesktopThread(candidate)) {
      const leader = findXtworkLeaderByDesktopThread(candidate);
      if (leader && leader.status === "active" && leader.pinnedThreadId === candidate) {
        return {
          leaderId: leader.id,
          awarenessScope: leader.awarenessScope,
          resolvedThreadId: candidate,
        };
      }
      return {
        leaderId: "",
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
          awarenessScope: leader.awarenessScope,
          resolvedThreadId: leader.pinnedThreadId ?? candidate,
        };
      }
      return {
        leaderId: "",
        awarenessScope: EMPTY_AWARENESS_SCOPE,
        resolvedThreadId: candidate,
      };
    }
    const crewOwner = findXtworkLeaderByCrewThread(candidate);
    if (crewOwner) {
      return {
        leaderId: crewOwner.status === "active" ? crewOwner.id : "",
        awarenessScope: crewOwner.status === "active" ? crewOwner.awarenessScope : EMPTY_AWARENESS_SCOPE,
        resolvedThreadId: crewOwner.status === "active" ? (crewOwner.pinnedThreadId ?? candidate) : candidate,
      };
    }
    if (isCrewThreadId(candidate)) {
      return {
        leaderId: "",
        awarenessScope: EMPTY_AWARENESS_SCOPE,
        resolvedThreadId: candidate,
      };
    }
  }
  return {
    leaderId: "",
    awarenessScope: EMPTY_AWARENESS_SCOPE,
    resolvedThreadId: callerThreadId,
  };
}

export function evaluateNavigatorThreadAccess(
  callerThreadId: string | undefined,
  target: NavigatorTargetThread,
  callerLineage?: NavigatorCallerLineage | null,
): { readonly allowed: boolean; readonly reason?: string } {
  if (!isScopedXtworkNavigatorCaller(callerThreadId, callerLineage)) {
    return { allowed: true };
  }
  const desktopThreadId = callerThreadId ?? callerLineage?.parentThreadId ?? callerLineage?.rootThreadId ?? "";
  const { leaderId, awarenessScope } = resolveDesktopNavigatorContext(desktopThreadId, callerLineage);
  if (!leaderId) {
    return { allowed: false, reason: "Navigator identity is inactive, unpinned, or unavailable." };
  }
  const isProtected = isProtectedXtworkThread(target.threadId);
  const protectedCtx = isProtected ? getXtworkProtectedContext(target.threadId) : undefined;
  const replyAudience: ReplyAudience = protectedCtx?.replyAudience ?? (isProtected ? "group" : "local_only");
  const isLeaderDesktop = !isProtected && isLeaderDesktopThread(target.threadId);
  const targetOwnerLeaderId = isProtected
    ? (protectedCtx?.leaderId ?? "__unassigned__")
    : isLeaderDesktop
      ? (findXtworkLeaderByDesktopThread(target.threadId)?.id ??
        extractLeaderIdFromDesktopThread(target.threadId))
      : null;

  return evaluateThreadAccess({
    caller: { ...desktopContext, leaderId: leaderId || "__unpinned__" },
    callerLeaderId: leaderId || "__unpinned__",
    callerThreadId: desktopThreadId,
    awarenessScope,
    action: "history_read",
    target: {
      threadId: target.threadId,
      projectId: target.projectId ?? null,
      isProtected,
      isLeaderDesktop,
      replyAudience,
      leaderId: targetOwnerLeaderId,
      connectionId: protectedCtx?.connectionId ?? null,
      chatId: protectedCtx?.chatId ?? null,
      parentThreadId: target.parentThreadId ?? null,
      rootThreadId: target.rootThreadId ?? null,
    },
  });
}

export function assertNavigatorThreadAccess(
  callerThreadId: string | undefined,
  target: NavigatorTargetThread,
  callerLineage?: NavigatorCallerLineage | null,
): Effect.Effect<void, OrchestratorMcpFailure> {
  const decision = evaluateNavigatorThreadAccess(callerThreadId, target, callerLineage);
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
  const desktopThreadId = callerThreadId ?? callerLineage?.parentThreadId ?? callerLineage?.rootThreadId ?? "";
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
