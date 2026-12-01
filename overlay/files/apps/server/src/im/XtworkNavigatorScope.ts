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
  DEFAULT_LEADER_ID,
  desktopContext,
  evaluateThreadAccess,
  extractLeaderIdFromDesktopThread,
  isLeaderDesktopThread,
  type AwarenessScope,
  type ReplyAudience,
  type TriggerOrigin,
} from "./XtworkImSecurity.ts";
import {
  findXtworkLeaderByDesktopThread,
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

function resolveDesktopNavigatorContext(callerThreadId: string): {
  readonly leaderId: string;
  readonly awarenessScope: AwarenessScope;
} {
  const leader = findXtworkLeaderByDesktopThread(callerThreadId);
  if (leader && leader.status !== "archived") {
    return {
      leaderId: leader.id,
      awarenessScope: leader.awarenessScope,
    };
  }
  return {
    leaderId: extractLeaderIdFromDesktopThread(callerThreadId) ?? DEFAULT_LEADER_ID,
    awarenessScope: EMPTY_AWARENESS_SCOPE,
  };
}

export function evaluateNavigatorThreadAccess(
  callerThreadId: string | undefined,
  target: NavigatorTargetThread,
): { readonly allowed: boolean; readonly reason?: string } {
  if (!isLeaderDesktopThread(callerThreadId)) {
    return { allowed: true };
  }
  const desktopThreadId = callerThreadId!;
  const { leaderId, awarenessScope } = resolveDesktopNavigatorContext(desktopThreadId);
  const isProtected = isProtectedXtworkThread(target.threadId);
  const protectedCtx = isProtected ? getXtworkProtectedContext(target.threadId) : undefined;
  const replyAudience: ReplyAudience = protectedCtx?.replyAudience ?? (isProtected ? "group" : "local_only");
  const isLeaderDesktop = !isProtected && isLeaderDesktopThread(target.threadId);
  const targetOwnerLeaderId = isProtected
    ? (protectedCtx?.leaderId ?? DEFAULT_LEADER_ID)
    : isLeaderDesktop
      ? (findXtworkLeaderByDesktopThread(target.threadId)?.id ??
        extractLeaderIdFromDesktopThread(target.threadId))
      : null;

  return evaluateThreadAccess({
    caller: { ...desktopContext, leaderId },
    callerLeaderId: leaderId,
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
): Effect.Effect<void, OrchestratorMcpFailure> {
  const decision = evaluateNavigatorThreadAccess(callerThreadId, target);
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
): boolean {
  if (!isLeaderDesktopThread(callerThreadId)) {
    return true;
  }
  const { awarenessScope } = resolveDesktopNavigatorContext(callerThreadId!);
  if (awarenessScope.kind === "all_local") return true;
  if (awarenessScope.kind === "projects") {
    return awarenessScope.projectIds.includes(projectId);
  }
  return false;
}

export function assertNavigatorProjectAccess(
  callerThreadId: string | undefined,
  projectId: string,
): Effect.Effect<void, OrchestratorMcpFailure> {
  if (isNavigatorProjectAllowed(callerThreadId, projectId)) return Effect.void;
  return Effect.fail(
    new OrchestratorMcpFailure({
      code: "capability_denied",
      message: "Project is outside this Navigator's authorized awareness scope.",
    }),
  );
}
