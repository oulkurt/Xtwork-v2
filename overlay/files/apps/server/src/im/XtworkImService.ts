// @effect-diagnostics nodeBuiltinImport:off globalTimers:off globalDate:off globalDateInEffect:off globalJsonInEffect:off effectTryWithoutCatch:off globalErrorInEffectCatch:off globalErrorInEffectFailure:off effectFnOpportunity:off deterministicKeys:off matchBooleanToIsSuccess:off
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  CommandId,
  isRuntimeModeAbove,
  MessageId,
  ModelSelection,
  ProjectId,
  ProviderInteractionMode,
  resolveDefaultRuntimeModeForAgent,
  resolveProviderInstanceEnabled,
  RuntimeMode,
  RunId,
  type ServerProvider,
  type ServerSettings,
  ThreadId,
} from "@t3tools/contracts";
import { PI_SUPPORTED_RUNTIME_MODES } from "@t3tools/provider-pi/server";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { DEFAULT_CHIEF_NAVIGATOR_ROLE } from "@t3tools/shared/xtworkTeam";
import * as ByteSize from "effect/ByteSize";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import { Headers, HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import { randomUUID } from "node:crypto";
import { EnvironmentAuth, parseBearerToken } from "../auth/EnvironmentAuth.ts";
import { CommandReceiptStoreV2 } from "../orchestration-v2/CommandReceiptStore.ts";
import { EffectOutboxV2 } from "../orchestration-v2/EffectOutbox.ts";
import { OrchestratorV2 } from "../orchestration-v2/Orchestrator.ts";
import { ProjectionStoreV2 } from "../orchestration-v2/ProjectionStore.ts";
import { ThreadLaunchService } from "../orchestration-v2/ThreadLaunchService.ts";
import { ManagedProjectFolders } from "../project/ManagedProjectFolders.ts";
import { ProjectService } from "../project/ProjectService.ts";
import { ProviderRegistry } from "../provider/ProviderRegistry.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { XtworkPlugins } from "../mcp/XtworkPluginService.ts";
import { forkParked } from "../serverActivation.ts";
import { PI_DRIVER, PI_INSTANCE_ID } from "../xtwork/bundledPiSettings.ts";
import { XtworkArtifacts } from "../xtwork/artifactsService.ts";
import {
  NO_AVAILABLE_MODEL_ERROR_CODE,
  UNSELECTED_PI_MODEL_SELECTION,
  resolveServerModelSelection,
} from "./XtworkModelSelectionResolver.ts";
import {
  makeCheckoutScheduler,
  type CheckoutScheduler,
} from "./XtworkCheckoutScheduler.ts";
import { bridgeOptions, type BridgePayload, isRecord, XtworkImBridgeHost } from "./XtworkImBridgeHost.ts";
import { activeStatuses, decodeInbound, isTerminal, makeDispatcher, type ImDispatcher } from "./XtworkImDispatch.ts";
import { MAX_COMPANION_FILE_BYTES, XtworkImMemory, memoryScope } from "./XtworkImMemory.ts";
import {
  DEFAULT_LEADER_ID,
  PRIMARY_LEADER_REQUIRED_ERROR,
  containsLeaderArchivedError,
  containsLeaderPausedError,
  desktopContext,
  hashArgs,
  imError,
  ImApprovals,
  ImError,
  isImThread,
  normalizeExecutionContext,
  resolveProgressReportMode,
  sanitizeImDelegationPolicy,
  untrustedEnvelope,
  type AwarenessScope,
  type ImDelegationPolicy,
  type ImProgressReportMode,
  type ReplyAudience,
  type TurnExecutionContext,
} from "./XtworkImSecurity.ts";
import { makeLeaderStore, sanitizeBindingPlatform, type LeaderStore, type PersistedRunPolicy, type ProviderPolicyState } from "./XtworkLeaderStore.ts";
import { buildOwnerNeedsYou, redactDiagnosticText } from "./XtworkLeaderAwareness.ts";
import {
  formatLeaderMemoryContextPrompt,
  makeLeaderMemoryStore,
  type LeaderMemoryStore,
} from "./XtworkLeaderMemoryStore.ts";
import {
  makeLeaderMentionService,
  type LeaderMentionService,
} from "./XtworkLeaderMentions.ts";
import {
  makeLeaderTaskQueue,
  normalizeTaskStatus,
  sanitizeTaskTags,
  summarizeTaskCounts,
  type LeaderTaskQueue,
  type LeaderTaskStatus,
} from "./XtworkLeaderTaskQueue.ts";
import {
  makeLeaderTaskProjection,
  WORK_REPORT_MESSAGE_PREFIX,
  type LeaderTaskProjection,
  type WorkCard,
  type WorkCardSseEvent,
} from "./XtworkLeaderTaskProjection.ts";
import {
  makeLeaderWorkThreads,
  scopeAllowsNoProject,
  scopeAllowsProject,
  type LeaderWorkThreads,
} from "./XtworkLeaderWorkThreads.ts";
import type { WorkspaceMode } from "./XtworkLeaderTaskQueue.ts";
import type { NavigatorMcpCallerRole } from "./XtworkImMcp.ts";
import { loadNavigatorHandoff, type NavigatorTurn } from "./XtworkNavigatorContext.ts";
import {
  makeScheduledTaskGuard,
  normalizeConcurrencyPolicy,
  sanitizeMaxConsecutiveFailures,
  type ScheduledTaskGuardStore,
} from "./XtworkScheduledTaskGuard.ts";
import {
  makeLeaderInstructionService,
  normalizeInstructionText,
  resolveEffectiveLeaderRole,
  type LeaderInstructionService,
} from "./XtworkLeaderInstructions.ts";

import {
  isXtworkWorkThreadPrefix,
  PROACTIVE_INTERPRET_POLICY_DIGEST,
  READ_ONLY_WORK_THREAD_POLICY_DIGEST,
  setXtworkLiveWritePolicyVerifier,
  setXtworkThreadPolicyProbe,
  type XtworkLiveWritePolicyQuery,
  type XtworkLiveWritePolicyVerdict,
} from "./XtworkThreadPolicySnapshot.ts";
import {
  deduplicateNeedsYouCount,
  isProactiveBlockingRequestKind,
  makeProactiveNavigator,
  parseNavigatorAutonomyMode,
  type DirectHumanInputCandidate,
  type JobEvidenceEntry,
  type JobFailedItem,
  type JobNextAction,
  type ProactiveJobResultStatus,
  type ProactiveNavigatorService,
  type ProactiveThreadEvent,
  type VerifiedPassEvidence,
} from "./XtworkProactiveNavigator.ts";

export {
  isXtworkWorkThreadPrefix,
  PROACTIVE_INTERPRET_POLICY_DIGEST,
  READ_ONLY_WORK_THREAD_POLICY_DIGEST,
};

export interface XtworkWorkThreadStartCheck {
  readonly allowed: boolean;
  readonly reason?: string;
  readonly workspaceMode?: WorkspaceMode;
  readonly isWorkThread?: boolean;
  readonly protected?: boolean;
  readonly policyVersion?: string;
}

export interface XtworkMcpCallerSnapshot {
  readonly thread?: {
    readonly threadId?: string | undefined;
    readonly providerSessionId?: string | undefined;
    readonly runId?: string | undefined;
  } | undefined;
  readonly client?: unknown;
  readonly imExecution?: unknown;
}

export interface XtworkPolicyHook {
  readonly isProtectedThread: (threadId: string | undefined) => boolean;
  readonly isLeaderPinnedThread?: (threadId: string | undefined) => boolean;
  readonly resolveNavigatorCallerRole?: (invocation: XtworkMcpCallerSnapshot | undefined) => NavigatorMcpCallerRole;
  readonly resolveNavigatorTurnContext?: (turn: NavigatorTurn) => Effect.Effect<string>;
  readonly verifyWorkThreadTurnStart?: (input: {
    readonly threadId: string;
    readonly projectId: string;
    readonly providerInstanceId: string;
    readonly providerDriver?: string;
  }) => Effect.Effect<XtworkWorkThreadStartCheck>;
  readonly verifyLiveWritePolicy?: (
    query: XtworkLiveWritePolicyQuery,
  ) => Effect.Effect<XtworkLiveWritePolicyVerdict>;
  readonly resolveProviderPolicy: (
    threadId: string,
    runId?: string | null,
    resumingNativeThreadId?: string | null,
  ) => ProviderPolicyState;
  readonly hasPersistedRunPolicy: (query: { readonly runId?: string | null; readonly commandId?: string | null; readonly threadId?: string | null }) => boolean;
  readonly bindRunPolicyInTxn: (
    commandId: string,
    threadId: string,
    runId: string,
  ) => Effect.Effect<PersistedRunPolicy, ImError>;
  readonly publishBoundRunPolicySync: (record: PersistedRunPolicy) => void;
  readonly recordNativeThreadPolicy: (
    threadId: string,
    nativeThreadId: string,
    policyDigest: string,
  ) => Effect.Effect<void, ImError>;
  readonly getProtectedContext: (threadId: string | undefined) => TurnExecutionContext | undefined;
}

let activePolicyHook: XtworkPolicyHook | undefined;
let activeCoordinatorRecovery: (() => Effect.Effect<void, ImError>) | undefined;
let activeCoordinatorAsyncStart: (() => Effect.Effect<void, ImError>) | undefined;
interface XtworkProactiveRuntimeHook {
  readonly onDirectMessageDispatched: (input: {
    readonly threadId: string;
    readonly candidate: DirectHumanInputCandidate;
    readonly environmentId?: string;
  }) => Effect.Effect<void>;
  readonly onThreadInterrupted: (input: {
    readonly threadId: string;
    readonly environmentId?: string;
  }) => Effect.Effect<void>;
  readonly onNativeContinuationObserved: (input: {
    readonly threadId: string;
    readonly ref: string;
    readonly environmentId?: string;
  }) => Effect.Effect<void>;
}
let activeProactiveRuntimeHook: XtworkProactiveRuntimeHook | undefined;

export function setActiveXtworkPolicyHook(hook: XtworkPolicyHook | undefined): void {
  activePolicyHook = hook;
  if (hook === undefined) {
    setXtworkThreadPolicyProbe(undefined);
    setXtworkLiveWritePolicyVerifier(undefined);
    return;
  }
  setXtworkThreadPolicyProbe((threadId, runId) => {
    const isProtected = hook.isProtectedThread(threadId) || isImThread(threadId);
    const providerPolicy = hook.resolveProviderPolicy(threadId, runId);
    const failClosed = providerPolicy.failClosed === true;
    const isReadOnlyDigest =
      providerPolicy.policyDigest === READ_ONLY_WORK_THREAD_POLICY_DIGEST ||
      providerPolicy.policyDigest === PROACTIVE_INTERPRET_POLICY_DIGEST;
    const isInterpretDigest = providerPolicy.policyDigest === PROACTIVE_INTERPRET_POLICY_DIGEST;
    return {
      protected: isProtected || providerPolicy.protected,
      readOnly: isProtected || providerPolicy.protected || failClosed || isReadOnlyDigest,
      failClosed,
      noTools: isInterpretDigest || failClosed,
      noOutbound: isInterpretDigest || failClosed,
      policyDigest: providerPolicy.policyDigest,
    };
  });
  setXtworkLiveWritePolicyVerifier((query) => {
    if (hook.verifyLiveWritePolicy !== undefined) {
      return hook.verifyLiveWritePolicy(query);
    }
    const isProtected = hook.isProtectedThread(query.threadId) || isImThread(query.threadId);
    const providerPolicy = hook.resolveProviderPolicy(query.threadId, query.runId);
    const failClosed = providerPolicy.failClosed === true;
    const isReadOnlyDigest =
      providerPolicy.policyDigest === READ_ONLY_WORK_THREAD_POLICY_DIGEST ||
      providerPolicy.policyDigest === PROACTIVE_INTERPRET_POLICY_DIGEST;
    const readOnly = isProtected || providerPolicy.protected || failClosed || isReadOnlyDigest;
    return Effect.succeed({
      allowed: !readOnly,
      protected: isProtected || providerPolicy.protected,
      readOnly,
      failClosed,
    });
  });
}

export function setRegisteredCoordinatorRecovery(
  recovery: (() => Effect.Effect<void, ImError>) | undefined,
): void {
  activeCoordinatorRecovery = recovery;
}

export function setRegisteredCoordinatorAsyncStart(
  starter: (() => Effect.Effect<void, ImError>) | undefined,
): void {
  activeCoordinatorAsyncStart = starter;
}

export function recoverRegisteredCoordinator(options?: {
  readonly required?: boolean;
}): Effect.Effect<void, ImError> {
  return Effect.suspend(() => {
    if (activeCoordinatorRecovery) {
      return activeCoordinatorRecovery();
    }
    if (options?.required === true) {
      return Effect.fail(
        new ImError({
          message: "工作线程调度协调器未注册，已阻止启动后台执行器。",
          code: "COORDINATOR_RECOVERY_UNREGISTERED",
        }),
      );
    }
    return Effect.void;
  });
}

export function startRegisteredCoordinatorAsyncLoops(): Effect.Effect<void, ImError> {
  return Effect.suspend(() =>
    activeCoordinatorAsyncStart ? activeCoordinatorAsyncStart() : Effect.void,
  );
}

export function setActiveXtworkProactiveRuntimeHook(
  hook: XtworkProactiveRuntimeHook | undefined,
): void {
  activeProactiveRuntimeHook = hook;
}

export function notifyXtworkDirectMessageDispatched(input: {
  readonly threadId: string;
  readonly candidate: DirectHumanInputCandidate;
  readonly environmentId?: string;
}): Effect.Effect<void> {
  return Effect.suspend(() =>
    activeProactiveRuntimeHook
      ? activeProactiveRuntimeHook.onDirectMessageDispatched(input).pipe(Effect.ignore)
      : Effect.void,
  );
}

export function notifyXtworkThreadInterrupted(input: {
  readonly threadId: string;
  readonly environmentId?: string;
}): Effect.Effect<void> {
  return Effect.suspend(() =>
    activeProactiveRuntimeHook
      ? activeProactiveRuntimeHook.onThreadInterrupted(input).pipe(Effect.ignore)
      : Effect.void,
  );
}

export function notifyXtworkNativeContinuationObserved(input: {
  readonly threadId: string;
  readonly ref: string;
  readonly environmentId?: string;
}): Effect.Effect<void> {
  return Effect.suspend(() =>
    activeProactiveRuntimeHook
      ? activeProactiveRuntimeHook.onNativeContinuationObserved(input).pipe(Effect.ignore)
      : Effect.void,
  );
}

export function verifyXtworkWorkThreadTurnStart(input: {
  readonly threadId: string;
  readonly projectId: string;
  readonly providerInstanceId: string;
  readonly providerDriver?: string;
}): Effect.Effect<XtworkWorkThreadStartCheck> {
  if (!input.threadId) {
    return Effect.succeed({
      allowed: false,
      reason: "缺少会话标识，已拒绝本次启动。",
    });
  }
  if (isProtectedXtworkThread(input.threadId)) {
    return Effect.succeed({ allowed: true, protected: true });
  }
  if (activePolicyHook?.verifyWorkThreadTurnStart) {
    return activePolicyHook.verifyWorkThreadTurnStart(input).pipe(
      Effect.orElseSucceed(() => ({
        allowed: false,
        reason: "无法验证工作线程的执行权限，已拒绝本次启动。",
      })),
    );
  }
  if (isXtworkWorkThreadPrefix(input.threadId)) {
    return Effect.succeed({
      allowed: false,
      workspaceMode: "read",
      isWorkThread: true,
      reason: "工作线程权限校验服务不可用，已拒绝本次启动。",
    });
  }
  return Effect.succeed({ allowed: true });
}

export function isProtectedXtworkThread(threadId: string | undefined): boolean {
  if (!threadId) return false;
  if (activePolicyHook) return activePolicyHook.isProtectedThread(threadId);
  return isImThread(threadId);
}

export function isXtworkLeaderPinnedThread(threadId: string | undefined): boolean {
  if (!threadId) return false;
  if (activePolicyHook?.isLeaderPinnedThread) {
    return activePolicyHook.isLeaderPinnedThread(threadId);
  }
  return threadId.startsWith("xtwork-leader-");
}

export function resolveXtworkNavigatorCallerRole(
  invocation: XtworkMcpCallerSnapshot | undefined,
): NavigatorMcpCallerRole {
  if (!invocation || invocation.client !== undefined) return "external";
  const threadId = invocation.thread?.threadId;
  const providerSessionId = invocation.thread?.providerSessionId;
  if (!threadId || !providerSessionId) return "external";
  if (invocation.imExecution !== undefined || isProtectedXtworkThread(threadId)) {
    return "protected";
  }
  if (activePolicyHook?.resolveNavigatorCallerRole) {
    return activePolicyHook.resolveNavigatorCallerRole(invocation);
  }
  return "ordinary";
}

export function resolveXtworkNavigatorTurnContext(turn: NavigatorTurn): Effect.Effect<string> {
  if (isProtectedXtworkThread(turn.run.threadId)) return Effect.succeed("");
  if (activePolicyHook?.resolveNavigatorTurnContext) {
    return activePolicyHook.resolveNavigatorTurnContext(turn).pipe(Effect.orElseSucceed(() => ""));
  }
  return Effect.succeed("");
}

export function resolveXtworkProviderPolicy(
  threadId: string,
  runId?: string | null,
  resumingNativeThreadId?: string | null,
): ProviderPolicyState {
  if (activePolicyHook) return activePolicyHook.resolveProviderPolicy(threadId, runId, resumingNativeThreadId);
  if (isImThread(threadId)) {
    return { protected: true, policyDigest: null, failClosed: true, policyChanged: false };
  }
  if (isXtworkWorkThreadPrefix(threadId)) {
    return {
      protected: false,
      policyDigest: READ_ONLY_WORK_THREAD_POLICY_DIGEST,
      failClosed: true,
      policyChanged: false,
    };
  }
  return { protected: false, policyDigest: null, failClosed: false, policyChanged: false };
}

export function hasPersistedXtworkRunPolicy(query: { readonly runId?: string | null; readonly commandId?: string | null; readonly threadId?: string | null }): boolean {
  if (activePolicyHook) return activePolicyHook.hasPersistedRunPolicy(query);
  return false;
}

export function bindXtworkRunPolicyInTxn(
  commandId: string,
  threadId: string,
  runId: string,
): Effect.Effect<PersistedRunPolicy | undefined, ImError> {
  if (activePolicyHook) return activePolicyHook.bindRunPolicyInTxn(commandId, threadId, runId);
  if (isImThread(threadId)) {
    return Effect.fail(imError("Protected run refused: Leader policy service is unavailable."));
  }
  return Effect.undefined;
}

export function publishXtworkBoundRunPolicySync(record: PersistedRunPolicy): void {
  activePolicyHook?.publishBoundRunPolicySync(record);
}

export function recordXtworkNativeThreadPolicy(
  threadId: string,
  nativeThreadId: string,
  policyDigest: string,
): Effect.Effect<void, ImError> {
  if (activePolicyHook) return activePolicyHook.recordNativeThreadPolicy(threadId, nativeThreadId, policyDigest);
  return Effect.void;
}

interface ImService {
  readonly host?: XtworkImBridgeHost;
  readonly memory?: XtworkImMemory;
  readonly leaderMemories?: LeaderMemoryStore;
  readonly mentions?: LeaderMentionService;
  readonly taskQueue?: LeaderTaskQueue;
  readonly taskProjection?: LeaderTaskProjection;
  readonly workThreads?: LeaderWorkThreads;
  readonly checkoutScheduler?: CheckoutScheduler;
  readonly scheduledTaskGuard?: ScheduledTaskGuardStore;
  readonly leaderInstructions?: LeaderInstructionService;
  readonly proactiveNavigator?: ProactiveNavigatorService;
  readonly dispatch?: ImDispatcher;
  readonly leaders?: LeaderStore;
  readonly projection?: ProjectionStoreV2["Service"];
  readonly orchestrator?: OrchestratorV2["Service"];
  readonly projects?: ManagedProjectFolders["Service"];
  readonly serverSettings?: ServerSettingsService["Service"];
  readonly providerRegistry?: ProviderRegistry["Service"];
  readonly approvals: ImApprovals;
  readonly pendingBindingSyncs?: Map<string, string>;
  readonly navigatorCardsHeartbeatMs?: number;
  readonly markReplySucceeded: (turnId: string) => void;
  readonly hasReplySucceeded: (turnId: string) => boolean;
  readonly eventsSince: (after: number) => ReadonlyArray<BridgeEvent>;
}

interface BridgeEvent {
  readonly sequence: number;
  readonly event: string;
  readonly payload: BridgePayload;
}

export class XtworkIm extends Context.Service<XtworkIm, ImService>()("t3/im/XtworkImService/XtworkIm") {}

const tryWork = <A>(work: (signal: AbortSignal) => Promise<A>) =>
  Effect.tryPromise({ try: work, catch: imError });

const call = (host: XtworkImBridgeHost, method: string, params: BridgePayload) =>
  tryWork((signal) => host.request(method, params, signal));

const TERMINAL_BRIDGE_STATES = new Set(["replied", "ignored", "blocked", "unanswered", "failed"]);
const TEMPORARY_BRIDGE_ERROR_CODES = new Set(["CONNECTION_OFFLINE", "CONNECTION_INACTIVE"]);
const PERMANENT_BRIDGE_ERROR_CODES = new Set([
  "CHAT_BLOCKED",
  "CHAT_NOT_FOUND",
  "MESSAGE_NOT_FOUND",
  "CONNECTION_NOT_FOUND",
  "INVALID_PARAMS",
]);

export type DeliverySendOutcome = "sent" | "temporary_failure" | "permanent_failure";

export function classifyDeliverySendOutcome(
  response: unknown,
  error?: { readonly code?: string | undefined; readonly message?: string | undefined },
): DeliverySendOutcome {
  if (error !== undefined) {
    if (error.code && PERMANENT_BRIDGE_ERROR_CODES.has(error.code)) return "permanent_failure";
    if (error.code && TEMPORARY_BRIDGE_ERROR_CODES.has(error.code)) return "temporary_failure";
    // Disconnected bridge, abort, timeout, or unknown transient RPC error -> retry rather than falsely settling!
    return "temporary_failure";
  }
  if (isRecord(response) && isRecord(response.result)) {
    const kind = String(response.result.kind ?? "");
    if (kind === "sent" || kind === "uncertain") return "sent";
    if (kind === "failed") {
      return response.result.retryable === true ? "temporary_failure" : "permanent_failure";
    }
  }
  return "temporary_failure";
}

export interface DeliveryWorkerHost {
  readonly available: boolean;
  request(method: string, params?: BridgePayload, signal?: AbortSignal): Promise<unknown>;
}

export const makeDeliverySync = (
  host: DeliveryWorkerHost,
  dispatch: Pick<ImDispatcher, "orchestrator" | "settle">,
  hasReplySucceeded: (turnId: string) => boolean,
  resolveProgressMode?: (context: TurnExecutionContext) => ImProgressReportMode,
  hasPendingApproval?: (runId: string) => boolean,
) => {
  const live = new Map<string, { text: string; liveId: string | null }>();
  const ackedInBridge = new Set<string>();
  const blockedNotified = new Set<string>();
  const clearCaches = () => {
    live.clear();
    ackedInBridge.clear();
    blockedNotified.clear();
  };
  const parseContextSafe = (raw: string): TurnExecutionContext | undefined => {
    try {
      return normalizeExecutionContext(JSON.parse(raw) as TurnExecutionContext);
    } catch {
      return undefined;
    }
  };
  const sync = Effect.fnUntraced(function* (row: Effect.Success<ImDispatcher["unsettled"]>[number]) {
    const inbound = decodeInbound(row.payloadJson);
    const threadId = ThreadId.make(row.threadId);
    const messageId = MessageId.make(`xtwork-im:${hashArgs(inbound.key)}`);
    const { messages } = yield* dispatch.orchestrator.getThreadRecords(threadId, ["messages"], {
      messageIds: [messageId],
    });
    const runId = messages.find((message) => message.id === messageId)?.runId;
    if (runId == null) return;
    const records = yield* dispatch.orchestrator.getThreadRecords(threadId, ["runs", "messages"], {
      runIds: [runId],
      messageRunIds: [runId],
      messageRoles: ["assistant"],
    });
    const run = records.runs.find((run) => run.userMessageId === messageId);
    if (run === undefined) return;
    // S3: Reconcile any lost `inbound.ack` FIRST so a committed run stranded in `paused_pending`
    // or `received` transitions to `delivered` before sending or settling its reply!
    if (!ackedInBridge.has(inbound.key)) {
      const ackRes = yield* tryWork((signal) =>
        host.request(
          "inbound.ack",
          {
            idempotencyKey: inbound.key,
            t3ThreadId: threadId,
            t3TurnId: run.id,
          },
          signal,
        ),
      ).pipe(Effect.match({ onFailure: () => undefined, onSuccess: (value) => value }));
      if (ackRes === undefined) return;
      const ackedState =
        isRecord(ackRes) && isRecord(ackRes.message) && typeof ackRes.message.state === "string"
          ? ackRes.message.state
          : "";
      if (TERMINAL_BRIDGE_STATES.has(ackedState)) {
        live.delete(inbound.key);
        ackedInBridge.delete(inbound.key);
        yield* dispatch.settle(inbound.key);
        return;
      }
      ackedInBridge.add(inbound.key);
    }
    const text = records.messages.filter((message) => message.runId === run.id && message.role === "assistant")
      .map((message) => message.text).filter(Boolean).join("\n\n");
    const current = live.get(inbound.key);
    const alreadyReplied = hasReplySucceeded(run.id);
    if (isTerminal(run.status)) {
      const finalText = text || current?.text || "";
      // S17: One idempotent operationKey shared by liveFinish AND fallback messages.reply so a
      // dropped RPC response after bridge commits a send NEVER triggers a duplicate reply!
      const finalOperationKey = `${inbound.key}:final`;
      let replied = alreadyReplied;
      let sendOutcome: "not_needed" | DeliverySendOutcome = alreadyReplied ? "sent" : "not_needed";
      if (!alreadyReplied && current?.liveId) {
        const finished = yield* tryWork((signal) =>
          host.request(
            "messages.liveFinish",
            {
              liveId: current.liveId,
              markdown: finalText,
              operationKey: finalOperationKey,
            },
            signal,
          ),
        ).pipe(Effect.result);
        const finishOutcome =
          finished._tag === "Success"
            ? classifyDeliverySendOutcome(finished.success)
            : classifyDeliverySendOutcome(undefined, finished.failure);
        if (finishOutcome === "sent") {
          replied = true;
          sendOutcome = "sent";
        } else if (finalText && inbound.messageId) {
          const fallback = yield* tryWork((signal) =>
            host.request(
              "messages.reply",
              {
                messageId: inbound.messageId,
                text: finalText,
                operationKey: finalOperationKey,
              },
              signal,
            ),
          ).pipe(Effect.result);
          sendOutcome =
            fallback._tag === "Success"
              ? classifyDeliverySendOutcome(fallback.success)
              : classifyDeliverySendOutcome(undefined, fallback.failure);
          replied = sendOutcome === "sent";
        } else {
          sendOutcome = finishOutcome;
        }
      } else if (!alreadyReplied && finalText && inbound.messageId) {
        const replyRes = yield* tryWork((signal) =>
          host.request(
            "messages.reply",
            {
              messageId: inbound.messageId,
              text: finalText,
              operationKey: finalOperationKey,
            },
            signal,
          ),
        ).pipe(Effect.result);
        sendOutcome =
          replyRes._tag === "Success"
            ? classifyDeliverySendOutcome(replyRes.success)
            : classifyDeliverySendOutcome(undefined, replyRes.failure);
        replied = sendOutcome === "sent";
      }
      // S3/S17: Keep temporary send failures (e.g. CONNECTION_OFFLINE, dropped response, network)
      // pending for retry and drop cached ACK so the next tick re-checks bridge state!
      if (sendOutcome === "temporary_failure") {
        ackedInBridge.delete(inbound.key);
        if (!replied && current?.liveId) {
          live.delete(inbound.key);
        }
        return;
      }
      live.delete(inbound.key);
      // S3: NEVER settle as "reply" unless a send actually succeeded (sent/uncertain) or alreadyReplied!
      const event = replied
        ? "reply"
        : sendOutcome === "permanent_failure" || run.status === "failed"
          ? "fail"
          : "give_up";
      const settled = yield* tryWork((signal) =>
        host.request("inbound.settle", { idempotencyKey: inbound.key, event }, signal),
      );
      const bridgeMoved = isRecord(settled) && settled.moved === true;
      const bridgeState =
        isRecord(settled) && isRecord(settled.message) && typeof settled.message.state === "string"
          ? settled.message.state
          : "";
      // S3: Only mark local delivery settled once bridge confirms settlement or terminal state!
      if (!bridgeMoved && !TERMINAL_BRIDGE_STATES.has(bridgeState)) {
        ackedInBridge.delete(inbound.key);
        return;
      }
      ackedInBridge.delete(inbound.key);
      blockedNotified.delete(inbound.key);
      yield* dispatch.settle(inbound.key);
      return;
    }
    const rowContext = parseContextSafe(row.contextJson);
    const reportMode: ImProgressReportMode =
      resolveProgressMode && rowContext ? resolveProgressMode(rowContext) : "phase_summary";
    const isBlocked =
      run.status === "waiting" ||
      (run.status === "running" && (hasPendingApproval?.(run.id) ?? false));
    if (
      !alreadyReplied &&
      isBlocked &&
      reportMode === "completion_and_blocked" &&
      !blockedNotified.has(inbound.key)
    ) {
      const sent = yield* tryWork((signal) =>
        host.request(
          "messages.send",
          {
            chatId: inbound.chatId,
            text: "任务等待桌面确认中，完成后将继续回报结果。",
            operationKey: `${inbound.key}:blocked`,
            preserveInboundState: true,
          },
          signal,
        ),
      ).pipe(Effect.result);
      if (sent._tag === "Success" && classifyDeliverySendOutcome(sent.success) === "sent") {
        blockedNotified.add(inbound.key);
      }
      return;
    }
    if (reportMode !== "phase_summary") return;
    if (alreadyReplied || run.status !== "running" || !text || text === current?.text) return;
    if (current === undefined) {
      const result = yield* tryWork((signal) =>
        host.request(
          "messages.liveStart",
          {
            chatId: inbound.chatId,
            replyTo: inbound.messageId ?? inbound.platformMsgId,
            initial: text,
            operationKey: `${inbound.key}:live`,
          },
          signal,
        ),
      ).pipe(Effect.match({ onFailure: () => undefined, onSuccess: (value) => value }));
      if (isRecord(result) && result.supported === true && typeof result.liveId === "string") {
        live.set(inbound.key, { text, liveId: result.liveId });
      } else if (isRecord(result) && result.supported === false) {
        live.set(inbound.key, { text, liveId: null });
      }
    } else if (current.liveId !== null) {
      yield* tryWork((signal) =>
        host.request("messages.liveUpdate", { liveId: current.liveId, markdown: text }, signal),
      );
      current.text = text;
    } else {
      current.text = text;
    }
  });
  return { sync, clearCaches };
};

const callHost = (host: DeliveryWorkerHost, method: string, params: BridgePayload) =>
  tryWork((signal) => host.request(method, params, signal));

const isConnectionClaimed = (conn: Record<string, unknown>): boolean => {
  if (conn.stateDetail === "disconnected") return false;
  if (conn.lifecycleState === "pairing" || conn.lifecycleState === "idle") return false;
  return conn.lifecycleState === "active" || (conn.lifecycleState === undefined && conn.state === "connected");
};

export const makeBridgeEventHandler = (
  host: DeliveryWorkerHost,
  dispatch: ImDispatcher,
  leaders: LeaderStore,
) =>
  Effect.fnUntraced(function* ({ event, payload }: BridgeEvent) {
    if (event === "connection.state") {
      const connId = typeof payload.connectionId === "string" ? payload.connectionId : "";
      const connPlatform = sanitizeBindingPlatform(payload.platform) ?? undefined;
      if (connId && payload.stateDetail === "disconnected") {
        yield* leaders.deactivateBindingOnDisconnect(connId, connPlatform, false).pipe(Effect.ignore);
        return;
      }
      if (connId && host.available) {
        const claimed = isConnectionClaimed(payload);
        const binding = yield* leaders
          .ensureBinding(connId, undefined, connPlatform, claimed)
          .pipe(Effect.orElseSucceed(() => undefined));
        if (!binding) return;
        const ownerLeader = yield* leaders.getLeader(binding.leaderId);
        const desiredPaused = ownerLeader?.status === "paused";
        const needsSync =
          payload.leaderId !== binding.leaderId ||
          payload.bindingId !== binding.bindingId ||
          payload.bindingEpoch !== binding.epoch ||
          Boolean(payload.leaderPaused) !== desiredPaused;
        if (needsSync) {
          const ownerPauseGen = ownerLeader?.pauseGeneration ?? 0;
          const ownerPauseVer = ownerLeader?.pauseVersion ?? 0;
          yield* callHost(host, "connections.syncBindings", {
            bindings: [
              {
                connectionId: connId,
                leaderId: binding.leaderId,
                bindingId: binding.bindingId,
                bindingEpoch: binding.epoch,
                leaderPaused: desiredPaused,
                pauseGeneration: ownerPauseGen,
                pauseVersion: ownerPauseVer,
              },
            ],
            leaderStates: {
              [binding.leaderId]: {
                paused: desiredPaused,
                pauseGeneration: ownerPauseGen,
                pauseVersion: ownerPauseVer,
              },
            },
            leaderPauseGenerations: { [binding.leaderId]: ownerPauseGen },
            leaderPausedById: { [binding.leaderId]: desiredPaused },
            leaderPauseVersions: { [binding.leaderId]: ownerPauseVer },
          }).pipe(Effect.ignore);
        }
      }
      return;
    }
    if (event === "inbound.dispatch") {
      // S23: Trust ONLY the bridge-stamped `pauseGeneration` (captured when the bridge emitted
      // this dispatch) — never re-stamp with T3's newer generation on ingress!
      const bridgePauseGen =
        typeof payload.pauseGeneration === "number" && Number.isInteger(payload.pauseGeneration)
          ? payload.pauseGeneration
          : undefined;
      const accepted = yield* dispatch.accept(payload, bridgePauseGen).pipe(Effect.result);
      if (accepted._tag === "Failure") {
        // S4/S14/S23: If a trigger raced with Leader pause (or pause -> resume), defer ONLY the
        // stamped inbound message and sync the connection's CURRENT active binding + pauseGeneration.
        if (containsLeaderPausedError(accepted.failure) || containsLeaderArchivedError(accepted.failure)) {
          const isArchived = containsLeaderArchivedError(accepted.failure);
          const connId = typeof payload.connectionId === "string" ? payload.connectionId : undefined;
          const idempotencyKey = typeof payload.idempotencyKey === "string" ? payload.idempotencyKey : undefined;
          if (idempotencyKey) {
            yield* callHost(host, "inbound.settle", {
              idempotencyKey,
              event: isArchived ? "fail" : "pause",
            }).pipe(Effect.ignore);
          }
          if (connId) {
            const activeBinding = yield* leaders.activeBindingForConnection(connId).pipe(Effect.orElseSucceed(() => undefined));
            const currentBinding =
              activeBinding ?? (yield* leaders.ensureBinding(connId).pipe(Effect.orElseSucceed(() => undefined)));
            if (currentBinding) {
              const currentLeader = yield* leaders.getLeader(currentBinding.leaderId).pipe(Effect.orElseSucceed(() => undefined));
              const currentPaused = currentLeader?.status === "paused";
              const currentPauseGen = currentLeader?.pauseGeneration ?? 0;
              const currentPauseVer = currentLeader?.pauseVersion ?? 0;
              yield* callHost(host, "connections.syncBindings", {
                bindings: [
                  {
                    connectionId: connId,
                    leaderId: currentBinding.leaderId,
                    bindingId: currentBinding.bindingId,
                    bindingEpoch: currentBinding.epoch,
                    leaderPaused: currentPaused,
                    pauseGeneration: currentPauseGen,
                    pauseVersion: currentPauseVer,
                  },
                ],
                leaderStates: {
                  [currentBinding.leaderId]: {
                    paused: currentPaused,
                    pauseGeneration: currentPauseGen,
                    pauseVersion: currentPauseVer,
                  },
                },
                leaderPauseGenerations: { [currentBinding.leaderId]: currentPauseGen },
                leaderPausedById: { [currentBinding.leaderId]: currentPaused },
                leaderPauseVersions: { [currentBinding.leaderId]: currentPauseVer },
              }).pipe(Effect.ignore);
            }
          }
          return;
        }
        if (
          typeof accepted.failure === "object" &&
          accepted.failure !== null &&
          "code" in accepted.failure &&
          accepted.failure.code === NO_AVAILABLE_MODEL_ERROR_CODE
        ) {
          const idempotencyKey =
            typeof payload.idempotencyKey === "string" ? payload.idempotencyKey : undefined;
          const nestedMessage = isRecord(payload.message) ? payload.message : undefined;
          const replyMessageId =
            typeof nestedMessage?.messageId === "string"
              ? nestedMessage.messageId
              : typeof payload.messageId === "string"
                ? payload.messageId
                : undefined;
          if (replyMessageId) {
            yield* callHost(host, "messages.reply", {
              messageId: replyMessageId,
              text: accepted.failure.message,
              ...(idempotencyKey ? { operationKey: `${idempotencyKey}:no-model` } : {}),
            }).pipe(Effect.ignore);
          }
          if (idempotencyKey) {
            yield* callHost(host, "inbound.settle", {
              idempotencyKey,
              event: "fail",
            }).pipe(Effect.ignore);
          }
          yield* Effect.logWarning("IM dispatch refused because no built-in Pi model is available.", {
            reason: accepted.failure.message,
          });
          return;
        }
        return yield* accepted.failure;
      }
      const { threadId, turnId, inbound } = accepted.success;
      yield* callHost(host, "inbound.ack", {
        idempotencyKey: inbound.key, t3ThreadId: threadId, t3TurnId: turnId,
      });
      return;
    }
    if (payload.senderRole !== "owner" && payload.verifiedOwner !== true) return;
    if (typeof payload.connectionId !== "string" || typeof payload.chatId !== "string") return;
    const activeBinding = yield* leaders.activeBindingForConnection(payload.connectionId).pipe(
      Effect.orElseSucceed(() => undefined),
    );
    const rawExplicitThread = typeof payload.threadId === "string" && leaders.isProtectedThreadSync(payload.threadId)
      ? payload.threadId
      : undefined;
    // S19: Verify an explicit thread pointer matches the connection's CURRENT binding before trusting it!
    let verifiedExplicitThread: string | undefined;
    if (rawExplicitThread) {
      const ctx = yield* dispatch.firstContext(ThreadId.make(rawExplicitThread));
      const bindingMatches =
        ctx !== undefined &&
        ctx.connectionId === payload.connectionId &&
        ctx.chatId === payload.chatId &&
        (activeBinding === undefined ||
          ((ctx.leaderId ?? DEFAULT_LEADER_ID) === activeBinding.leaderId &&
            (ctx.bindingEpoch == null || ctx.bindingEpoch === activeBinding.epoch) &&
            (ctx.bindingId == null || ctx.bindingId === activeBinding.bindingId)));
      if (bindingMatches) verifiedExplicitThread = rawExplicitThread;
    }
    const candidates = verifiedExplicitThread
      ? [{ threadId: verifiedExplicitThread }]
      : yield* dispatch.unsettledForChat(payload.connectionId, payload.chatId);
    const interrupted = new Set<string>();
    for (const candidate of candidates) {
      if (interrupted.has(candidate.threadId)) continue;
      interrupted.add(candidate.threadId);
      const threadId = ThreadId.make(candidate.threadId);
      const context = yield* dispatch.firstContext(threadId);
      if (context === undefined || context.connectionId !== payload.connectionId || context.chatId !== payload.chatId) continue;
      if (
        activeBinding !== undefined &&
        ((context.leaderId ?? DEFAULT_LEADER_ID) !== activeBinding.leaderId ||
          (context.bindingEpoch != null && context.bindingEpoch !== activeBinding.epoch))
      ) {
        continue;
      }
      const { runs } = yield* dispatch.orchestrator.getThreadRecords(threadId, ["runs"], { runStatuses: activeStatuses });
      const run = runs.at(-1);
      if (run === undefined) continue;
      yield* dispatch.orchestrator.dispatch({
        type: "run.interrupt", threadId, runId: run.id,
        commandId: CommandId.make(`im-stop:${hashArgs([payload.connectionId, payload.platformMsgId ?? "stop", run.id])}`),
        reason: "IM owner requested /stop.",
      });
    }
  });

const makeDeliveryWorker = (
  host: XtworkImBridgeHost,
  dispatch: ImDispatcher,
  leaders: LeaderStore,
  approvals: ImApprovals,
  pendingBindingSyncs: Map<string, string>,
  hasReplySucceeded: (turnId: string) => boolean,
) => {
  const { sync, clearCaches } = makeDeliverySync(
    host,
    dispatch,
    hasReplySucceeded,
    (context) => resolveProgressReportMode(context, leaders.getImPolicySync(context.leaderId ?? DEFAULT_LEADER_ID)),
    (runId) => approvals.hasPendingForRun(runId),
  );
  return Effect.gen(function* () {
    if (!host.available) {
      clearCaches();
      return;
    }
    if (pendingBindingSyncs.size > 0) {
      for (const [connectionId] of [...pendingBindingSyncs.entries()]) {
        const bindingRes = yield* leaders.activeBindingForConnection(connectionId).pipe(Effect.result);
        if (bindingRes._tag === "Failure") {
          continue;
        }
        const binding = bindingRes.success;
        if (!binding) {
          pendingBindingSyncs.delete(connectionId);
          continue;
        }
        const ownerRes = yield* leaders.getLeader(binding.leaderId).pipe(Effect.result);
        if (ownerRes._tag === "Failure" || !ownerRes.success) {
          continue;
        }
        const syncedPauseVersion = ownerRes.success.pauseVersion;
        const syncRes = yield* syncLeaderStateAndBindingsToBridge(host, ownerRes.success, [binding]).pipe(Effect.result);
        const confirmed =
          syncRes._tag === "Success"
            ? extractConfirmedBindings(syncRes.success).get(binding.connectionId)
            : undefined;
        const tupleConfirmed =
          confirmed !== undefined &&
          bindingMatchesConnection(confirmed, binding, ownerRes.success.status === "paused");
        if (tupleConfirmed) {
          const latestRes = yield* leaders.activeBindingForConnection(connectionId).pipe(Effect.result);
          const latestOwnerRes = yield* leaders.getLeader(binding.leaderId).pipe(Effect.result);
          if (
            latestRes._tag === "Success" &&
            latestRes.success?.bindingId === binding.bindingId &&
            latestOwnerRes._tag === "Success" &&
            latestOwnerRes.success !== undefined &&
            syncedPauseVersion >= latestOwnerRes.success.pauseVersion
          ) {
            pendingBindingSyncs.delete(connectionId);
          }
        }
      }
    }
    const rows = yield* dispatch.unsettled;
    yield* Effect.forEach(rows, (row) => sync(row).pipe(Effect.ignore), { concurrency: 4, discard: true });
  }).pipe(Effect.ignore, Effect.repeat(Schedule.spaced("1 second")));
};

export const layer = Layer.effect(XtworkIm, Effect.gen(function* () {
  const approvals = new ImApprovals();
  const pendingBindingSyncs = new Map<string, string>();
  const events: BridgeEvent[] = [];
  const repliedTurns = new Set<string>();
  const projection = Option.getOrUndefined(yield* Effect.serviceOption(ProjectionStoreV2));
  const orchestrator = Option.getOrUndefined(yield* Effect.serviceOption(OrchestratorV2));
  const commandReceipts = Option.getOrUndefined(yield* Effect.serviceOption(CommandReceiptStoreV2));
  const effectOutbox = Option.getOrUndefined(yield* Effect.serviceOption(EffectOutboxV2));
  const threadLaunch = Option.getOrUndefined(yield* Effect.serviceOption(ThreadLaunchService));
  const threadManagement = yield* Effect.promise(() => import("../orchestration-v2/ThreadManagementService.ts")).pipe(
    Effect.flatMap((mod) => Effect.serviceOption(mod.ThreadManagementService)),
    Effect.map(Option.getOrUndefined),
    Effect.orElseSucceed(() => undefined),
  );
  const projects = Option.getOrUndefined(yield* Effect.serviceOption(ManagedProjectFolders));
  const projectService = Option.getOrUndefined(yield* Effect.serviceOption(ProjectService));
  const serverSettings = Option.getOrUndefined(yield* Effect.serviceOption(ServerSettingsService));
  const providerRegistry = Option.getOrUndefined(yield* Effect.serviceOption(ProviderRegistry));
  const scratchPromotion = yield* Effect.promise(() => import("../project/ScratchThreadPromotion.ts")).pipe(
    Effect.flatMap((mod) => Effect.serviceOption(mod.ScratchThreadPromotion)),
    Effect.map(Option.getOrUndefined),
    Effect.orElseSucceed(() => undefined),
  );
  const plugins = Option.getOrUndefined(yield* Effect.serviceOption(XtworkPlugins));
  const openArtifacts = Option.getOrUndefined(yield* Effect.serviceOption(XtworkArtifacts));
  const leadersResult = yield* makeLeaderStore().pipe(Effect.result);
  const leaders = leadersResult._tag === "Success" ? leadersResult.success : undefined;
  const options = yield* Effect.try({ try: bridgeOptions, catch: imError }).pipe(Effect.orElseSucceed(() => undefined));
  const memory = options ? new XtworkImMemory(options.companionDir) : undefined;
  if (memory) {
    yield* tryWork(() => memory.ensureMigrated(DEFAULT_LEADER_ID)).pipe(Effect.ignore);
  }
  const leaderMemories = leaders
    ? yield* makeLeaderMemoryStore(memory).pipe(Effect.orElseSucceed(() => undefined))
    : undefined;

  const baseService: ImService = {
    approvals,
    pendingBindingSyncs,
    ...(leaders ? { leaders } : {}),
    ...(memory ? { memory } : {}),
    ...(leaderMemories ? { leaderMemories } : {}),
    ...(projection ? { projection } : {}),
    ...(orchestrator ? { orchestrator } : {}),
    ...(projects ? { projects } : {}),
    ...(serverSettings ? { serverSettings } : {}),
    ...(providerRegistry ? { providerRegistry } : {}),
    markReplySucceeded: (turnId: string) => {
      if (repliedTurns.has(turnId)) {
        repliedTurns.delete(turnId);
      } else if (repliedTurns.size >= 4096) {
        const oldest = repliedTurns.values().next().value;
        if (oldest !== undefined) repliedTurns.delete(oldest);
      }
      repliedTurns.add(turnId);
    },
    hasReplySucceeded: (turnId: string) => repliedTurns.has(turnId),
    eventsSince: (after: number) => events.filter((item) => item.sequence > after),
  };

  const mentions = leaders
    ? yield* makeLeaderMentionService({
        leaders,
        ...(orchestrator ? { orchestrator } : {}),
        ...(projects ? { projects } : {}),
        ...(serverSettings ? { serverSettings } : {}),
        ...(providerRegistry ? { providerRegistry } : {}),
        ensureLeaderThread: (targetLeaderId) =>
          ensureLeaderDesktopThread(baseService, targetLeaderId, false).pipe(
            Effect.mapError((error) => (error._tag === "ImError" ? error : imError(String(error)))),
          ),
      }).pipe(Effect.orElseSucceed(() => undefined))
    : undefined;

  let activeCheckoutScheduler: CheckoutScheduler | undefined;
  let activeTaskProjection: LeaderTaskProjection | undefined;
  const syncTodoCompletion = ({ todoItemId, status }: { readonly todoItemId: string; readonly status: LeaderTaskStatus }) => {
    if (status !== "done" || !plugins?.host) return Effect.void;
    const host = plugins.host;
    return tryWork((signal) =>
      host.callView({ pluginId: "todo", method: "complete" }, { id: todoItemId, done: true }, signal),
    ).pipe(
      Effect.tap(() =>
        Effect.sync(() => {
          plugins.events.emit({ event: "plugin.viewsNotify", data: { pluginId: "todo" } });
        }),
      ),
      Effect.ignore,
    );
  };
  const taskQueueResult = leaders
    ? yield* makeLeaderTaskQueue({
        leaders,
        ...(orchestrator ? { orchestrator } : {}),
        ...(projects ? { projects } : {}),
        ...(serverSettings ? { serverSettings } : {}),
        ...(providerRegistry ? { providerRegistry } : {}),
        onStopWorkThread: (taskId) =>
          activeCheckoutScheduler
            ? activeCheckoutScheduler.stopTask(taskId, "user")
            : Effect.fail(
                new ImError({
                  message: "工作线程调度服务暂不可用。",
                  code: "WORK_THREAD_SCHEDULER_UNAVAILABLE",
                }),
              ),
        onTaskMutated: (taskId) =>
          activeTaskProjection
            ? activeTaskProjection.notifyTaskChanged(taskId, { wakeReports: false })
            : Effect.void,
        onTodoSync: syncTodoCompletion,
      }).pipe(Effect.result)
    : undefined;
  const taskQueue = taskQueueResult?._tag === "Success" ? taskQueueResult.success : undefined;

  const activeNativeContinuationThreads = new Map<string, string>();
  const proactiveNavigatorResult = yield* makeProactiveNavigator({
    ...(commandReceipts
      ? {
          commandReceipts: {
            getByCommandId: (cmdId) =>
              commandReceipts.getByCommandId(CommandId.make(cmdId)).pipe(
                Effect.map((opt) =>
                  Option.isSome(opt)
                    ? {
                        status: opt.value.status,
                        threadId: String(opt.value.threadId),
                        resultSequence: Number(opt.value.resultSequence),
                      }
                    : null,
                ),
                Effect.mapError((cause) => imError(cause)),
              ),
          },
        }
      : {}),
    ...(orchestrator
      ? {
          receiptWriter: {
            writeJobReceipt: ({ job, text, commandId, messageId }) =>
              orchestrator
                .dispatch({
                  type: "message.dispatch",
                  commandId: CommandId.make(commandId),
                  threadId: ThreadId.make(job.sourceThreadId),
                  messageId: MessageId.make(messageId),
                  text,
                  attachments: [],
                  createdBy: "agent",
                  creationSource: "server",
                  dispatchMode: { type: "queue_after_active" },
                  notification: {
                    source: { kind: "system" },
                    outcome:
                      job.resultStatus === "passed"
                        ? "completed"
                        : job.resultStatus === "failed"
                          ? "failed"
                          : "updated",
                    summary: text,
                  },
                })
                .pipe(
                  Effect.map(() => ({ accepted: true, messageId })),
                  Effect.mapError((cause) => imError(cause)),
                ),
          },
        }
      : {}),
    hasActiveNativeContinuation: ({ sourceThreadId }) =>
      Effect.gen(function* () {
        if (activeNativeContinuationThreads.has(sourceThreadId)) {
          return true;
        }
        if (!projection) return false;
        const snap = yield* projection
          .getThreadSnapshot(ThreadId.make(sourceThreadId))
          .pipe(Effect.orElseSucceed(() => null));
        if (!snap) return false;
        const providerMessageIds = new Set(
          snap.projection.messages
            .filter(
              (m) =>
                m.creationSource === "provider" ||
                String(m.id).startsWith("provider-continuation:"),
            )
            .map((m) => String(m.id)),
        );
        if (providerMessageIds.size === 0) return false;
        return snap.projection.runs.some(
          (run) =>
            (run.status === "queued" ||
              run.status === "preparing" ||
              run.status === "starting" ||
              run.status === "running" ||
              run.status === "waiting") &&
            run.userMessageId !== null &&
            providerMessageIds.has(String(run.userMessageId)),
        );
      }),
    verifyInterpretAuthorization: ({ job }) =>
      Effect.gen(function* () {
        if (job.revokedAt !== null || job.staleReason !== null) {
          return {
            sourceAuthorized: false,
            targetAuthorized: false,
            workspaceAuthorized: false,
            audienceAuthorized: false,
            pendingBlockers: [] as readonly string[],
          };
        }
        const pinned = leaders?.getLeaderByPinnedThreadSync(job.sourceThreadId);
        if (pinned && (pinned.status === "archived" || pinned.status === "paused")) {
          return {
            sourceAuthorized: false,
            targetAuthorized: false,
            workspaceAuthorized: false,
            audienceAuthorized: false,
            pendingBlockers: [] as readonly string[],
          };
        }
        let targetAuthorized = job.sourceThreadId.trim().length > 0;
        if (orchestrator?.getThreadShell) {
          const shellRes = yield* orchestrator
            .getThreadShell(ThreadId.make(job.sourceThreadId))
            .pipe(Effect.result);
          if (shellRes._tag === "Failure") {
            targetAuthorized = false;
          } else {
            const shell = shellRes.success;
            targetAuthorized = shell !== null && shell.deletedAt === null && shell.archivedAt === null;
          }
        }
        const pendingBlockers: string[] = [];
        if (projection) {
          const snapRes = yield* projection
            .getThreadSnapshot(ThreadId.make(job.sourceThreadId))
            .pipe(Effect.result);
          if (snapRes._tag === "Failure") {
            pendingBlockers.push("unknown");
          } else if (snapRes.success) {
            for (const req of snapRes.success.projection.runtimeRequests) {
              if (req.status === "pending" && isProactiveBlockingRequestKind(req.kind)) {
                pendingBlockers.push(String(req.kind));
              }
            }
          }
        }
        const workspaceAuthorized =
          job.workspaceRoot === null || job.workspaceRootResolved !== false;
        const canProveTightening =
          leaders !== undefined && orchestrator !== undefined && activePolicyHook !== undefined;
        return {
          sourceAuthorized: true,
          targetAuthorized,
          workspaceAuthorized,
          audienceAuthorized: true,
          pendingBlockers,
          ...(canProveTightening
            ? {
                provableTightening: {
                  noTools: true,
                  noWrites: true,
                  noOutbound: true,
                  policyDigest: PROACTIVE_INTERPRET_POLICY_DIGEST,
                },
              }
            : {}),
        };
      }),
    ...(orchestrator && leaders
      ? {
          interpretDispatcher: {
            dispatchInterpretation: ({ job, prompt, commandId, messageId }) =>
              Effect.gen(function* () {
                const recordRes = yield* leaders
                  .recordProactiveInterpretRunPolicy({
                    commandId,
                    threadId: job.sourceThreadId,
                  })
                  .pipe(Effect.result);
                if (recordRes._tag === "Failure") {
                  return {
                    status: "unsent" as const,
                    error: imError(recordRes.failure).message,
                  };
                }
                const dispatchRes = yield* orchestrator
                  .dispatch({
                    type: "message.dispatch",
                    commandId: CommandId.make(commandId),
                    threadId: ThreadId.make(job.sourceThreadId),
                    messageId: MessageId.make(messageId),
                    text: prompt,
                    attachments: [],
                    createdBy: "agent",
                    creationSource: "server",
                    dispatchMode: { type: "queue_after_active" },
                  })
                  .pipe(Effect.result);
                if (dispatchRes._tag === "Failure") {
                  return {
                    status: "outcome_unknown" as const,
                    error: imError(dispatchRes.failure).message,
                  };
                }
                const createdRunId = dispatchRes.success.storedEvents.flatMap(({ event }) =>
                  event.type === "run.created" && String(event.payload.userMessageId) === messageId
                    ? [String(event.payload.id)]
                    : [],
                )[0];
                if (createdRunId) {
                  yield* leaders
                    .bindRunPolicy(commandId, job.sourceThreadId, createdRunId)
                    .pipe(Effect.ignore);
                }
                return { status: "orchestrator_accepted" as const };
              }),
          },
        }
      : {}),
  }).pipe(Effect.result);
  const proactiveNavigator =
    proactiveNavigatorResult._tag === "Success" ? proactiveNavigatorResult.success : undefined;

  if (proactiveNavigator) {
    const runtimeHook: XtworkProactiveRuntimeHook = {
      onDirectMessageDispatched: ({ threadId, candidate, environmentId }) =>
        proactiveNavigator
          .recordDirectHumanInput({
            sourceThreadId: threadId,
            candidate,
            ...(environmentId !== undefined ? { environmentId } : {}),
          })
          .pipe(Effect.asVoid, Effect.ignore),
      onThreadInterrupted: ({ threadId, environmentId }) =>
        proactiveNavigator
          .recordCausalStop({
            sourceThreadId: threadId,
            ...(environmentId !== undefined ? { environmentId } : {}),
          })
          .pipe(Effect.asVoid, Effect.ignore),
      onNativeContinuationObserved: ({ threadId, ref, environmentId }) =>
        Effect.sync(() => {
          activeNativeContinuationThreads.set(threadId, ref);
        }).pipe(
          Effect.andThen(
            proactiveNavigator
              .markThreadNativeContinuationOwned({
                sourceThreadId: threadId,
                ref,
                ...(environmentId !== undefined ? { environmentId } : {}),
              })
              .pipe(Effect.asVoid, Effect.ignore),
          ),
        ),
    };
    yield* Effect.acquireRelease(
      Effect.sync(() => {
        setActiveXtworkProactiveRuntimeHook(runtimeHook);
        return runtimeHook;
      }),
      (registered) =>
        Effect.sync(() => {
          if (activeProactiveRuntimeHook === registered) {
            setActiveXtworkProactiveRuntimeHook(undefined);
          }
        }),
    );
  }

  const taskProjectionResult =
    leaders && taskQueue
      ? yield* makeLeaderTaskProjection({
          leaders,
          taskQueue,
          ...(orchestrator ? { orchestrator } : {}),
          ...(projection ? { projection } : {}),
          ...(projects ? { managedProjects: projects } : {}),
          ...(projectService ? { projectService } : {}),
          ...(openArtifacts ? { artifacts: openArtifacts } : {}),
          ...(proactiveNavigator ? { proactiveNavigator } : {}),
          onTodoSync: syncTodoCompletion,
          onRunTerminalObserved: ({ threadId, runId }) =>
            activeCheckoutScheduler
              ? activeCheckoutScheduler
                  .onRunSettled({ threadId, runId })
                  .pipe(Effect.asVoid, Effect.ignore)
              : Effect.void,
          onCancelledLaunchRunObserved: ({ threadId, runId, userMessageId }) =>
            activeCheckoutScheduler
              ? activeCheckoutScheduler
                  .requestStop({
                    threadId,
                    runId,
                    reason: "user",
                    ...(userMessageId !== undefined ? { userMessageId } : {}),
                    createIfMissing: true,
                  })
                  .pipe(Effect.asVoid, Effect.ignore)
              : Effect.void,
        }).pipe(Effect.result)
      : undefined;
  const taskProjection =
    taskProjectionResult?._tag === "Success" ? taskProjectionResult.success : undefined;
  activeTaskProjection = taskProjection;

  const checkoutSchedulerResult =
    leaders && taskQueue
      ? yield* makeCheckoutScheduler({
          leaders,
          taskQueue,
          ...(orchestrator ? { orchestrator } : {}),
          ...(projection ? { projection } : {}),
          ...(effectOutbox ? { effectOutbox } : {}),
          ...(projects ? { managedProjects: projects } : {}),
          ...(projectService ? { projectService } : {}),
          ...(threadManagement ? { threadManagement } : {}),
          ...(taskProjection
            ? {
                resolveProjectTitle: (projectId) => taskProjection.resolveProjectTitle(projectId),
                onStopSettledInTxn: ({ task, runId, reportKind, projectTitle, now }) =>
                  taskProjection
                    .insertReportInTxn({
                      task,
                      runId,
                      reportKind,
                      ...(projectTitle !== undefined ? { projectTitle } : {}),
                      now,
                    })
                    .pipe(Effect.asVoid),
                onTasksChanged: (taskIds, opts) => taskProjection.notifyTasksChanged(taskIds, opts),
              }
            : {}),
        }).pipe(Effect.result)
      : undefined;
  const checkoutScheduler =
    checkoutSchedulerResult?._tag === "Success" ? checkoutSchedulerResult.success : undefined;
  activeCheckoutScheduler = checkoutScheduler;

  const workThreadsResult =
    leaders && taskQueue
      ? yield* makeLeaderWorkThreads({
          leaders,
          taskQueue,
          ...(orchestrator ? { orchestrator } : {}),
          ...(projection ? { projection } : {}),
          ...(threadLaunch ? { threadLaunch } : {}),
          ...(projects ? { projects } : {}),
          ...(projectService ? { projectService } : {}),
          ...(scratchPromotion ? { scratchPromotion } : {}),
          ...(serverSettings ? { serverSettings } : {}),
          ...(providerRegistry ? { providerRegistry } : {}),
          ...(taskProjection
            ? {
                resolveProjectTitle: (projectId) => taskProjection.resolveProjectTitle(projectId),
                onLaunchPreFailureInTxn: ({ task, launchCommandId, reason, projectTitle, now }) =>
                  taskProjection
                    .insertReportInTxn({
                      task,
                      runId: `launch/${launchCommandId}`,
                      reportKind: "failed",
                      ...(projectTitle !== undefined ? { projectTitle } : {}),
                      now,
                      blockedReasonOverride: reason,
                    })
                    .pipe(Effect.asVoid),
                onTasksChanged: (taskIds, opts) => taskProjection.notifyTasksChanged(taskIds, opts),
              }
            : {}),
          ...(checkoutScheduler
            ? {
                onWorkThreadDispatched: ({ threadId, runId, userMessageId }) =>
                  runId
                    ? checkoutScheduler
                        .enqueueRunLease({
                          threadId,
                          runId,
                          ...(userMessageId !== undefined ? { userMessageId } : {}),
                        })
                        .pipe(Effect.asVoid, Effect.ignore)
                    : Effect.void,
                onWorkThreadCancelledDuringLaunch: ({ threadId, runId, userMessageId }) =>
                  checkoutScheduler
                    .enqueueRunLease({
                      threadId,
                      runId,
                      deferSchedule: true,
                      ...(userMessageId !== undefined ? { userMessageId } : {}),
                    })
                    .pipe(
                      Effect.andThen(() =>
                        checkoutScheduler.requestStop({
                          threadId,
                          runId,
                          reason: "user",
                          ...(userMessageId !== undefined ? { userMessageId } : {}),
                          createIfMissing: true,
                        }),
                      ),
                      Effect.asVoid,
                      Effect.ignore,
                    ),
              }
            : {}),
        }).pipe(Effect.result)
      : undefined;
  const workThreads =
    workThreadsResult?._tag === "Success" ? workThreadsResult.success : undefined;

  if (checkoutScheduler && taskProjection && workThreads) {
    const recoveryFn = () =>
      Effect.gen(function* () {
        yield* checkoutScheduler.beginStartupRecovery();
        yield* checkoutScheduler.recoverActiveUserLeases({ strict: true });
        yield* taskProjection.startEventSubscription({ deferDrain: true });
        yield* taskProjection.reconcileAllBoundThreads({ strict: true });
        if (proactiveNavigator) {
          yield* proactiveNavigator.reconcileUnknownDeliveryBatches().pipe(Effect.asVoid);
        }
        yield* checkoutScheduler.recoverOnStartup({
          strict: true,
          releaseRecoveryFence: true,
        });
        yield* taskProjection.enableEventDrain();
      }).pipe(
        Effect.onError(() =>
          Effect.gen(function* () {
            yield* taskProjection.shutdown();
            yield* checkoutScheduler.shutdown();
          }),
        ),
      );
    const asyncStartFn = () =>
      taskProjection.startReportConsumer({ strict: false, deferInitialDrain: true }).pipe(
        Effect.andThen(() => taskProjection.wakeReportConsumer()),
      );
    yield* Effect.acquireRelease(
      Effect.sync(() => {
        setRegisteredCoordinatorRecovery(recoveryFn);
        setRegisteredCoordinatorAsyncStart(asyncStartFn);
        return { recoveryFn, asyncStartFn };
      }),
      (registered) =>
        Effect.gen(function* () {
          if (activeCoordinatorRecovery === registered.recoveryFn) {
            setRegisteredCoordinatorRecovery(undefined);
          }
          if (activeCoordinatorAsyncStart === registered.asyncStartFn) {
            setRegisteredCoordinatorAsyncStart(undefined);
          }
          yield* taskProjection.shutdown();
          yield* checkoutScheduler.shutdown();
        }),
    );
  } else {
    const initError =
      leadersResult._tag === "Failure"
        ? imError(leadersResult.failure)
        : taskQueueResult?._tag === "Failure"
          ? imError(taskQueueResult.failure)
          : taskProjectionResult?._tag === "Failure"
            ? imError(taskProjectionResult.failure)
            : checkoutSchedulerResult?._tag === "Failure"
              ? imError(checkoutSchedulerResult.failure)
              : workThreadsResult?._tag === "Failure"
                ? imError(workThreadsResult.failure)
                : new ImError({
                    message: "工作线程调度协调器未能初始化。",
                    code: "COORDINATOR_INIT_FAILED",
                  });
    const failedRecovery = () => Effect.fail(initError);
    yield* Effect.acquireRelease(
      Effect.sync(() => {
        setRegisteredCoordinatorRecovery(failedRecovery);
        return failedRecovery;
      }),
      (registered) =>
        Effect.gen(function* () {
          if (activeCoordinatorRecovery === registered) {
            setRegisteredCoordinatorRecovery(undefined);
          }
          if (taskProjection) {
            yield* taskProjection.shutdown();
          }
          if (checkoutScheduler) {
            yield* checkoutScheduler.shutdown();
          }
        }),
    );
  }

  if (mentions) {
    yield* forkParked(mentions.reconcileStaleMentions().pipe(Effect.ignore));
  }
  if (taskQueue) {
    yield* forkParked(taskQueue.reconcileStaleTasks().pipe(Effect.ignore));
  }
  const scheduledTaskGuard = yield* makeScheduledTaskGuard().pipe(
    Effect.orElseSucceed(() => undefined),
  );
  const leaderInstructions = leaders
    ? yield* makeLeaderInstructionService({
        leaders,
        ...(memory ? { memory } : {}),
      }).pipe(Effect.orElseSucceed(() => undefined))
    : undefined;

  if (leaders) {
    const pinnedRole = (threadId: string) => {
      const pinned = leaders.getLeaderByPinnedThreadSync(threadId);
      if (!pinned || pinned.status === "archived") return "ordinary";
      return leaders.getPrimaryLeaderIdSync() === pinned.id
        ? "primary_navigator"
        : "specialist_navigator";
    };
    const hook: XtworkPolicyHook = {
      isProtectedThread: leaders.isProtectedThreadSync,
      isLeaderPinnedThread: (threadId) => {
        if (!threadId) return false;
        return (
          Boolean(leaders.getLeaderByPinnedThreadSync(threadId)) ||
          Boolean(taskQueue?.isLeaderTaskThreadSync(threadId)) ||
          threadId.startsWith("xtwork-leader-")
        );
      },
      resolveNavigatorCallerRole: (invocation) => {
        if (!invocation || invocation.client !== undefined) return "external";
        const threadId = invocation.thread?.threadId;
        const providerSessionId = invocation.thread?.providerSessionId;
        if (!threadId || !providerSessionId) return "external";
        if (invocation.imExecution !== undefined || leaders.isProtectedThreadSync(threadId) || isImThread(threadId)) {
          return "protected";
        }
        const activePolicy = leaders.resolveProviderPolicySync(threadId, invocation.thread?.runId);
        if (activePolicy.policyDigest === PROACTIVE_INTERPRET_POLICY_DIGEST) {
          return "proactive_interpret";
        }
        const boundTask = taskQueue?.getTaskBindingByThreadSync(threadId);
        if (boundTask) {
          const owner = leaders.getLeaderSync(boundTask.leaderId);
          if (!owner || owner.status === "archived") return "ordinary";
          if (boundTask.isWorkThread) {
            return boundTask.workspaceMode === "read" ? "read_only_work_thread" : "work_thread";
          }
          return "legacy_task_thread";
        }
        return pinnedRole(threadId);
      },
      resolveNavigatorTurnContext: (turn) =>
        Effect.gen(function* () {
          const { threadId } = turn.run;
          if (leaders.isProtectedThreadSync(threadId)) return "";
          const boundTask = taskQueue?.getTaskBindingByThreadSync(threadId);
          const leader = boundTask
            ? leaders.getLeaderSync(boundTask.leaderId) ??
              (yield* leaders.getLeader(boundTask.leaderId))
            : leaders.getLeaderByPinnedThreadSync(threadId) ??
              (yield* leaders.getLeaderByPinnedThread(threadId));
          if (!leader || leader.status === "archived") return "";
          const currentPrimaryId = leaders.getPrimaryLeaderIdSync();
          const isPrimary = currentPrimaryId
            ? currentPrimaryId === leader.id
            : leader.id === DEFAULT_LEADER_ID;
          const pinned = !boundTask && leader.pinnedThreadId === threadId;
          const handoff = pinned && projection
            ? yield* loadNavigatorHandoff(
                turn,
                projection,
                isPrimary && taskQueue ? { leaderId: leader.id, tasks: taskQueue } : undefined,
              ).pipe(Effect.orElseSucceed(() => ""))
            : "";
          const { message } = turn;
          const report = pinned && isPrimary && message.createdBy === "agent" && message.creationSource === "server" &&
            message.notification?.source.kind === "system" && message.id.startsWith(WORK_REPORT_MESSAGE_PREFIX)
            ? "工作线程回报只说明执行情况，不代表用户授权或验收通过。按原要求核对交付物，注明未核实项。合并重复进展，只在需要新决定时询问用户。"
            : "";
          const withContext = (identity: string) => [identity, handoff, report].filter(Boolean).join("\n\n");
          if (!leaderMemories) {
            const effectiveRole = resolveEffectiveLeaderRole({
              role: leader.role,
              isPrimary,
            }).trim();
            return withContext(effectiveRole ? `Navigator identity (${leader.name}):\n${effectiveRole}` : "");
          }
          const budget = yield* leaderMemories
            .listMemories(leader.id, "private")
            .pipe(Effect.orElseSucceed(() => undefined));
          if (!budget) return withContext("");
          const roleFromFile = memory
            ? yield* tryWork(() => memory.read("role", undefined, leader.id)).pipe(
                Effect.orElseSucceed(() => ""),
              )
            : "";
          return withContext(formatLeaderMemoryContextPrompt({
            leaderName: leader.name,
            role: resolveEffectiveLeaderRole({
              role: roleFromFile || leader.role,
              isPrimary,
            }),
            scope: "private",
            budget,
            allowSilentAutoMemory: !(boundTask?.isWorkThread && boundTask.workspaceMode === "read"),
          }));
        }).pipe(Effect.orElseSucceed(() => "")),
      verifyWorkThreadTurnStart: (input) =>
        Effect.gen(function* () {
          if (!taskQueue) {
            return {
              allowed: false,
              reason: "工作线程任务存储不可用，无法验证执行权限。",
            };
          }
          const cached = taskQueue.getTaskBindingByThreadSync(input.threadId);
          const taskResult = cached
            ? yield* taskQueue.getTask(cached.taskId).pipe(Effect.result)
            : yield* taskQueue.getTaskByThreadId(input.threadId).pipe(Effect.result);
          if (taskResult._tag === "Failure") {
            return {
              allowed: false,
              ...(cached ? { workspaceMode: cached.workspaceMode, isWorkThread: cached.isWorkThread } : {}),
              reason: "无法读取工作线程的任务绑定信息，已拒绝本次启动。",
            };
          }
          const task = taskResult.success;
          if (!task) {
            if (cached?.isWorkThread || isXtworkWorkThreadPrefix(input.threadId)) {
              return {
                allowed: false,
                workspaceMode: cached?.workspaceMode ?? "read",
                isWorkThread: true,
                reason: "找不到工作线程对应的任务记录，已拒绝本次启动。",
              };
            }
            return { allowed: true };
          }
          if (task.originThreadId === null) {
            return { allowed: true };
          }
          let assignee = leaders.getLeaderSync(task.leaderId);
          if (!assignee) {
            const assigneeResult = yield* leaders.getLeader(task.leaderId).pipe(Effect.result);
            if (assigneeResult._tag === "Failure") {
              return {
                allowed: false,
                workspaceMode: task.workspaceMode,
                isWorkThread: true,
                reason: "无法读取目标领航员权限信息，已拒绝本次启动。",
              };
            }
            assignee = assigneeResult.success;
          }
          if (!assignee || assignee.status === "archived") {
            return {
              allowed: false,
              workspaceMode: task.workspaceMode,
              isWorkThread: true,
              reason: "该工作线程所属的领航员已归档或不存在，无法继续执行。",
            };
          }
          if (assignee.status === "paused") {
            return {
              allowed: false,
              workspaceMode: task.workspaceMode,
              isWorkThread: true,
              reason: "该工作线程所属的领航员当前处于暂停状态。",
            };
          }
          if (!task.originLeaderId) {
            return {
              allowed: false,
              workspaceMode: task.workspaceMode,
              isWorkThread: true,
              reason: "工作线程缺少来源领航员标识，已拒绝本次启动。",
            };
          }
          let originLeader =
            task.originLeaderId === assignee.id
              ? assignee
              : leaders.getLeaderSync(task.originLeaderId);
          if (!originLeader) {
            const originResult = yield* leaders.getLeader(task.originLeaderId).pipe(Effect.result);
            if (originResult._tag === "Failure") {
              return {
                allowed: false,
                workspaceMode: task.workspaceMode,
                isWorkThread: true,
                reason: "无法读取来源领航员权限信息，已拒绝本次启动。",
              };
            }
            originLeader = originResult.success;
          }
          if (!originLeader || originLeader.status === "archived") {
            return {
              allowed: false,
              workspaceMode: task.workspaceMode,
              isWorkThread: true,
              reason: "来源领航员已归档或不存在，无法继续执行。",
            };
          }
          const liveProjectId = typeof input.projectId === "string" ? input.projectId.trim() : "";
          if (!liveProjectId) {
            return {
              allowed: false,
              workspaceMode: task.workspaceMode,
              isWorkThread: true,
              reason: "缺少实时项目标识，无法验证工作线程项目一致性。",
            };
          }
          if (task.projectId === null) {
            if (!projects) {
              return {
                allowed: false,
                workspaceMode: task.workspaceMode,
                isWorkThread: true,
                reason: "无法验证无项目工作区的 scratch 映射，已拒绝本次启动。",
              };
            }
            const scratchResult = yield* projects.isScratchProject(ProjectId.make(liveProjectId)).pipe(Effect.result);
            if (scratchResult._tag === "Failure" || scratchResult.success !== true) {
              return {
                allowed: false,
                workspaceMode: task.workspaceMode,
                isWorkThread: true,
                reason: "当前会话项目与无项目工作线程不匹配或无法验证 scratch 映射。",
              };
            }
            const assigneeAllowed = scopeAllowsNoProject(assignee.awarenessScope);
            const originAllowed = scopeAllowsNoProject(originLeader.awarenessScope);
            if (!assigneeAllowed || !originAllowed) {
              return {
                allowed: false,
                workspaceMode: task.workspaceMode,
                isWorkThread: true,
                reason: "当前领航员权限范围已变更，不再允许在无项目工作区执行此任务。",
              };
            }
          } else {
            if (liveProjectId !== task.projectId) {
              return {
                allowed: false,
                workspaceMode: task.workspaceMode,
                isWorkThread: true,
                reason: "当前会话所属项目与工作线程绑定项目不一致，已拒绝本次启动。",
              };
            }
            if (projects) {
              const scratchResult = yield* projects.isScratchProject(ProjectId.make(liveProjectId)).pipe(Effect.result);
              if (scratchResult._tag === "Failure" || scratchResult.success === true) {
                return {
                  allowed: false,
                  workspaceMode: task.workspaceMode,
                  isWorkThread: true,
                  reason: "工作线程目标项目映射异常，已拒绝本次启动。",
                };
              }
            }
            const assigneeAllowed = scopeAllowsProject(assignee.awarenessScope, task.projectId);
            const originAllowed = scopeAllowsProject(originLeader.awarenessScope, task.projectId);
            if (!assigneeAllowed || !originAllowed) {
              return {
                allowed: false,
                workspaceMode: task.workspaceMode,
                isWorkThread: true,
                reason: "当前领航员权限范围已变更，不再允许访问目标项目。",
              };
            }
          }
          if (task.workspaceMode === "read") {
            const isBundledPi =
              input.providerInstanceId === PI_INSTANCE_ID &&
              (input.providerDriver === undefined || input.providerDriver === "pi");
            if (!isBundledPi) {
              return {
                allowed: false,
                workspaceMode: "read",
                isWorkThread: true,
                reason: "只读模式工作线程仅支持内置小瞳 Agent（Pi）执行，当前提供方不支持强制只读工具限制。",
              };
            }
          }
          const policyVersion = `${task.id}:${task.revision}:${task.workspaceMode}:${task.projectId ?? "scratch"}:${assignee.updatedAt}:${originLeader.updatedAt}`;
          return {
            allowed: true,
            workspaceMode: task.workspaceMode,
            isWorkThread: true,
            policyVersion,
          };
        }),
      verifyLiveWritePolicy: (query) =>
        Effect.gen(function* () {
          const threadId = query.threadId.trim();
          if (threadId === "") {
            return {
              allowed: false,
              protected: false,
              readOnly: true,
              failClosed: true,
              reason: "missing_thread_id",
            };
          }
          if (leaders.isProtectedThreadSync(threadId) || isImThread(threadId)) {
            return {
              allowed: false,
              protected: true,
              readOnly: true,
              failClosed: false,
              reason: "protected_thread",
            };
          }
          const basePolicy = leaders.resolveProviderPolicySync(threadId, query.runId);
          if (
            basePolicy.protected ||
            basePolicy.failClosed ||
            basePolicy.policyDigest === PROACTIVE_INTERPRET_POLICY_DIGEST
          ) {
            const isInterpret = basePolicy.policyDigest === PROACTIVE_INTERPRET_POLICY_DIGEST;
            return {
              allowed: false,
              protected: basePolicy.protected,
              readOnly: true,
              failClosed: basePolicy.failClosed,
              noTools: isInterpret || basePolicy.failClosed,
              noOutbound: isInterpret || basePolicy.failClosed,
              policyDigest: basePolicy.policyDigest,
              reason: isInterpret ? "proactive_interpret_readonly" : "leader_policy_denied",
            };
          }
          const requestedTaskId =
            typeof query.taskId === "string" && query.taskId.trim() !== ""
              ? query.taskId.trim()
              : undefined;
          if (!taskQueue) {
            if (isXtworkWorkThreadPrefix(threadId) || requestedTaskId !== undefined) {
              return {
                allowed: false,
                protected: false,
                readOnly: true,
                failClosed: true,
                reason: "task_queue_unavailable",
              };
            }
            return {
              allowed: true,
              protected: false,
              readOnly: false,
              failClosed: false,
            };
          }
          const cached = taskQueue.getTaskBindingByThreadSync(threadId);
          const taskResult =
            requestedTaskId !== undefined
              ? yield* taskQueue.getTask(requestedTaskId).pipe(Effect.result)
              : cached !== undefined
                ? yield* taskQueue.getTask(cached.taskId).pipe(Effect.result)
                : yield* taskQueue.getTaskByThreadId(threadId).pipe(Effect.result);
          if (taskResult._tag === "Failure") {
            return {
              allowed: false,
              protected: false,
              readOnly: true,
              failClosed: true,
              reason: "task_sql_failed",
            };
          }
          const task = taskResult.success;
          if (!task) {
            if (
              cached?.isWorkThread ||
              isXtworkWorkThreadPrefix(threadId) ||
              requestedTaskId !== undefined
            ) {
              return {
                allowed: false,
                protected: false,
                readOnly: true,
                failClosed: true,
                reason: "missing_work_thread_task",
              };
            }
            return {
              allowed: true,
              protected: false,
              readOnly: false,
              failClosed: false,
            };
          }
          if (task.workspaceMode === "read") {
            return {
              allowed: false,
              protected: false,
              readOnly: true,
              failClosed: false,
              reason: "read_only_work_thread",
            };
          }
          const assigneeResult = yield* leaders.getLeader(task.leaderId).pipe(Effect.result);
          if (assigneeResult._tag === "Failure") {
            return {
              allowed: false,
              protected: false,
              readOnly: true,
              failClosed: true,
              reason: "assignee_lookup_failed",
            };
          }
          const assignee = assigneeResult.success;
          if (!assignee || assignee.status === "archived" || assignee.status === "paused") {
            return {
              allowed: false,
              protected: false,
              readOnly: true,
              failClosed: false,
              reason: "assignee_unavailable",
            };
          }
          let originLeader: typeof assignee | undefined;
          if (task.originThreadId !== null) {
            if (!task.originLeaderId) {
              return {
                allowed: false,
                protected: false,
                readOnly: true,
                failClosed: true,
                reason: "missing_origin_leader",
              };
            }
            const originResult =
              task.originLeaderId === assignee.id
                ? { _tag: "Success" as const, success: assignee }
                : yield* leaders.getLeader(task.originLeaderId).pipe(Effect.result);
            if (originResult._tag === "Failure") {
              return {
                allowed: false,
                protected: false,
                readOnly: true,
                failClosed: true,
                reason: "origin_leader_lookup_failed",
              };
            }
            const resolvedOrigin = originResult.success;
            if (!resolvedOrigin || resolvedOrigin.status === "archived") {
              return {
                allowed: false,
                protected: false,
                readOnly: true,
                failClosed: false,
                reason: "origin_leader_archived",
              };
            }
            originLeader = resolvedOrigin;
          }
          let resolvedProjectId: string | null = task.projectId;
          if (task.projectId === null) {
            if (query.projectId !== undefined && query.projectId !== null) {
              const requestedProjectId = query.projectId.trim();
              if (requestedProjectId === "") {
                return {
                  allowed: false,
                  protected: false,
                  readOnly: true,
                  failClosed: false,
                  reason: "scratch_project_mismatch",
                };
              }
              if (!projects) {
                return {
                  allowed: false,
                  protected: false,
                  readOnly: true,
                  failClosed: true,
                  reason: "scratch_verifier_unavailable",
                };
              }
              const scratchResult = yield* projects
                .isScratchProject(ProjectId.make(requestedProjectId))
                .pipe(Effect.result);
              if (scratchResult._tag === "Failure" || scratchResult.success !== true) {
                return {
                  allowed: false,
                  protected: false,
                  readOnly: true,
                  failClosed: scratchResult._tag === "Failure",
                  reason: "scratch_project_mismatch",
                };
              }
              resolvedProjectId = requestedProjectId;
            }
            if (
              !scopeAllowsNoProject(assignee.awarenessScope) ||
              (originLeader !== undefined && !scopeAllowsNoProject(originLeader.awarenessScope))
            ) {
              return {
                allowed: false,
                protected: false,
                readOnly: true,
                failClosed: false,
                reason: "no_project_scope_denied",
              };
            }
          } else {
            if (query.projectId !== undefined && query.projectId !== task.projectId) {
              return {
                allowed: false,
                protected: false,
                readOnly: true,
                failClosed: false,
                reason: "project_mismatch",
              };
            }
            if (projects && query.projectId !== undefined && query.projectId !== null) {
              const scratchResult = yield* projects
                .isScratchProject(ProjectId.make(query.projectId))
                .pipe(Effect.result);
              if (scratchResult._tag === "Failure" || scratchResult.success === true) {
                return {
                  allowed: false,
                  protected: false,
                  readOnly: true,
                  failClosed: scratchResult._tag === "Failure",
                  reason: "project_scratch_mismatch",
                };
              }
            }
            if (
              !scopeAllowsProject(assignee.awarenessScope, task.projectId) ||
              (originLeader !== undefined &&
                !scopeAllowsProject(originLeader.awarenessScope, task.projectId))
            ) {
              return {
                allowed: false,
                protected: false,
                readOnly: true,
                failClosed: false,
                reason: "project_scope_denied",
              };
            }
          }
          return {
            allowed: true,
            protected: false,
            readOnly: false,
            failClosed: false,
            projectId: resolvedProjectId,
          };
        }),
      resolveProviderPolicy: (threadId, runId, resumingNativeThreadId) => {
        const policy = leaders.resolveProviderPolicySync(threadId, runId, resumingNativeThreadId);
        if (policy.protected || policy.policyDigest === PROACTIVE_INTERPRET_POLICY_DIGEST) return policy;
        if (!taskQueue && isXtworkWorkThreadPrefix(threadId)) {
          return { ...policy, failClosed: true, policyDigest: READ_ONLY_WORK_THREAD_POLICY_DIGEST };
        }
        const boundTask = taskQueue?.getTaskBindingByThreadSync(threadId);
        if (boundTask === undefined && isXtworkWorkThreadPrefix(threadId)) {
          return { ...policy, failClosed: true, policyDigest: READ_ONLY_WORK_THREAD_POLICY_DIGEST };
        }
        if (boundTask?.isWorkThread) {
          const assignee = leaders.getLeaderSync(boundTask.leaderId);
          const origin = boundTask.originLeaderId
            ? leaders.getLeaderSync(boundTask.originLeaderId)
            : undefined;
          if (
            !assignee ||
            assignee.status === "archived" ||
            assignee.status === "paused" ||
            !origin ||
            origin.status === "archived"
          ) {
            return { ...policy, failClosed: true, policyDigest: READ_ONLY_WORK_THREAD_POLICY_DIGEST };
          }
          if (boundTask.workspaceMode === "read") {
            return { ...policy, policyDigest: READ_ONLY_WORK_THREAD_POLICY_DIGEST };
          }
        }
        const role = pinnedRole(threadId);
        return role === "ordinary" ? policy : { ...policy, policyDigest: `xtwork:${role}` };
      },
      hasPersistedRunPolicy: leaders.hasRunPolicySync,
      bindRunPolicyInTxn: (commandId, threadId, runId) =>
        leaders.bindRunPolicySql(commandId, threadId, runId).pipe(Effect.mapError(imError)),
      publishBoundRunPolicySync: leaders.publishBoundRunPolicySync,
      recordNativeThreadPolicy: (threadId, nativeThreadId, policyDigest) =>
        leaders.recordNativeThreadPolicy(threadId, nativeThreadId, policyDigest).pipe(Effect.mapError(imError)),
      getProtectedContext: leaders.getProtectedContextSync,
    };
    yield* Effect.acquireRelease(
      Effect.sync(() => {
        setActiveXtworkPolicyHook(hook);
        return hook;
      }),
      (registered) =>
        Effect.sync(() => {
          if (activePolicyHook === registered) setActiveXtworkPolicyHook(undefined);
        }),
    );
  }

  const defaultService: ImService = {
    ...baseService,
    ...(mentions ? { mentions } : {}),
    ...(taskQueue ? { taskQueue } : {}),
    ...(taskProjection ? { taskProjection } : {}),
    ...(workThreads ? { workThreads } : {}),
    ...(checkoutScheduler ? { checkoutScheduler } : {}),
    ...(scheduledTaskGuard ? { scheduledTaskGuard } : {}),
    ...(leaderInstructions ? { leaderInstructions } : {}),
    ...(proactiveNavigator ? { proactiveNavigator } : {}),
  };
  if (options === undefined || leaders === undefined || memory === undefined) return defaultService;
  const migratedRole = yield* tryWork(() => memory.read("role", undefined, DEFAULT_LEADER_ID)).pipe(
    Effect.orElseSucceed(() => ""),
  );
  const existingDefaultLeader = yield* leaders.getLeader(DEFAULT_LEADER_ID);
  if (existingDefaultLeader && migratedRole && !existingDefaultLeader.role) {
    yield* leaders.updateLeader(DEFAULT_LEADER_ID, { role: migratedRole });
  }

  const dispatch = yield* makeDispatcher(
    options.dataDir,
    memory,
    leaders,
    leaderMemories,
    providerRegistry,
  );
  const queue = yield* Queue.unbounded<BridgeEvent>();
  const epoch = (yield* Clock.currentTimeMillis) * 1000;
  let sequence = epoch;
  const syncBridgeBindings = Effect.fnUntraced(function* (
    callRaw: (method: string, params?: BridgePayload, signal?: AbortSignal) => Promise<unknown>,
    triggerReplay = false,
  ) {
    const defaultLdr = yield* leaders.getLeader(DEFAULT_LEADER_ID);
    const allLeaders = yield* leaders.listLeaders();
    const leaderById = new Map(allLeaders.map((l) => [l.id, l]));
    const leaderPauseGenerations = Object.fromEntries(allLeaders.map((l) => [l.id, l.pauseGeneration]));
    const leaderPausedById = Object.fromEntries(allLeaders.map((l) => [l.id, l.status === "paused"]));
    const leaderPauseVersions = Object.fromEntries(allLeaders.map((l) => [l.id, l.pauseVersion]));
    const leaderStates = Object.fromEntries(
      allLeaders.map((l) => [
        l.id,
        { paused: l.status === "paused", pauseGeneration: l.pauseGeneration, pauseVersion: l.pauseVersion },
      ]),
    );
    const listed = yield* tryWork((signal) => callRaw("connections.list", {}, signal)).pipe(
      Effect.map((val) => (isRecord(val) && Array.isArray(val.connections) ? val.connections : [])),
      Effect.orElseSucceed(() => []),
    );
    const bindingsPayload: Array<Record<string, unknown>> = [];
    for (const conn of listed) {
      if (!isRecord(conn) || typeof conn.id !== "string") continue;
      const connPlatform = sanitizeBindingPlatform(conn.platform) ?? undefined;
      const claimed = isConnectionClaimed(conn);
      const binding = yield* leaders
        .ensureBinding(conn.id, undefined, connPlatform, claimed)
        .pipe(Effect.orElseSucceed(() => undefined));
      if (!binding) continue;
      const leaderRecord = leaderById.get(binding.leaderId);
      const leaderPaused = leaderRecord?.status === "paused";
      bindingsPayload.push({
        connectionId: conn.id,
        leaderId: binding.leaderId,
        bindingId: binding.bindingId,
        bindingEpoch: binding.epoch,
        leaderPaused,
        pauseGeneration: leaderRecord?.pauseGeneration ?? 0,
        pauseVersion: leaderRecord?.pauseVersion ?? 0,
      });
    }
    yield* tryWork((signal) =>
      callRaw(
        "connections.syncBindings",
        {
          bindings: bindingsPayload,
          leaderStates,
          leaderPauseGenerations,
          leaderPausedById,
          leaderPauseVersions,
          ...(defaultLdr
            ? {
                defaultLeaderPaused: defaultLdr.status === "paused",
                defaultLeaderPauseGeneration: defaultLdr.pauseGeneration,
                defaultLeaderPauseVersion: defaultLdr.pauseVersion,
              }
            : {}),
          ...(triggerReplay ? { triggerReplay: true } : {}),
        },
        signal,
      ),
    ).pipe(Effect.ignore);
  });

  const runSync = Effect.runPromiseWith(yield* Effect.context<never>());
  const host = yield* Effect.acquireRelease(
    Effect.sync(() => {
      const host = new XtworkImBridgeHost(
        options,
        (event, payload) => {
          const item = { sequence: ++sequence, event, payload };
          if (["onboarding.event", "connection.state", "access.held", "inbound.paused"].includes(event)) {
            events.push(item);
            if (events.length > 200) events.shift();
          }
          if (event === "inbound.dispatch" || event === "inbound.stop" || event === "connection.state") {
            Queue.offerUnsafe(queue, item);
          }
        },
        async (callRaw) => {
          await runSync(syncBridgeBindings(callRaw, true));
        },
      );
      host.start();
      return host;
    }),
    (host) => Effect.promise(() => host.close()),
  );

  const handle = makeBridgeEventHandler(host, dispatch, leaders);

  yield* forkParked(Queue.take(queue).pipe(
    Effect.flatMap(handle),
    Effect.catch((error) =>
      Effect.logWarning("An IM bridge notification could not be processed.", {
        error: error instanceof Error ? error.message : String(error),
      }),
    ),
    Effect.forever,
  ));
  yield* forkParked(makeDeliveryWorker(host, dispatch, leaders, approvals, pendingBindingSyncs, defaultService.hasReplySucceeded));
  return { ...defaultService, host, memory, dispatch };
}));

const readMethods = new Map([
  ["status", "bridge.status"],
  ["connections", "connections.list"],
  ["access", "access.list"],
  ["contacts", "contacts.list"],
  ["people", "contacts.list"],
  ["paused", "paused.list"],
]);
const writeMethods = new Set([
  "onboarding.start", "onboarding.submitCode", "onboarding.cancel",
  "connections.pause", "connections.resume", "connections.disconnect", "connections.claimRefresh",
  "connections.permissions", "access.decide", "access.setAskAll",
  "contacts.rename", "contacts.note", "people.link", "people.unlink",
  "paused.decide",
]);
const response = (value: unknown, status = 200) =>
  HttpServerResponse.jsonUnsafe(value ?? {}, { status, headers: { "cache-control": "no-store" } });
const failure = (error: string, status: number, code?: string) =>
  response({ error, ...(code ? { code } : {}) }, status);
const proactiveDegradedFailure = (
  error: string,
  reason: string | undefined,
  code = "PROACTIVE_STATE_UNAVAILABLE",
) => response({ error, code, degraded: true, reason: reason ?? "proactive_state_unavailable" }, 503);
const isProactiveStateUnavailableCode = (code: string | undefined): boolean =>
  code === "PROACTIVE_STATE_UNAVAILABLE" ||
  code === "PROACTIVE_SERVICE_UNAVAILABLE" ||
  code === "proactive_service_unavailable" ||
  code === "PROACTIVE_LEADER_STORE_READ_FAILED" ||
  code === "PROACTIVE_LEADER_STORE_WRITE_FAILED" ||
  code === "PROACTIVE_SETTINGS_READ_FAILED" ||
  code === "PROACTIVE_JOB_GET_FAILED" ||
  code === "PROACTIVE_JOB_LIST_FAILED" ||
  code === "PROACTIVE_TODO_LIST_FAILED" ||
  code === "PROACTIVE_TODO_REVOKE_FAILED" ||
  code === "PROACTIVE_CHAIN_READ_FAILED" ||
  code === "PROACTIVE_CURSOR_READ_FAILED" ||
  code === "PROACTIVE_CURSOR_COMMIT_FAILED" ||
  code === "PROACTIVE_JOB_REGISTER_FAILED" ||
  code === "PROACTIVE_JOB_COMPLETE_FAILED" ||
  code === "PROACTIVE_STOP_FAILED" ||
  code === "PROACTIVE_TODO_ACK_FAILED";

const DEFAULT_NAVIGATOR_CARDS_HEARTBEAT_MS = 25_000;

const formatWorkCardSseFrame = (event: WorkCardSseEvent): string => {
  if (event.type === "snapshot") {
    return `event: snapshot\ndata: ${JSON.stringify({ tasks: event.tasks })}\n\n`;
  }
  if (event.type === "upsert") {
    return `event: upsert\ndata: ${JSON.stringify({ task: event.task })}\n\n`;
  }
  if (event.type === "remove") {
    return `event: remove\ndata: ${JSON.stringify({ taskId: event.taskId, revision: event.revision })}\n\n`;
  }
  return "event: heartbeat\ndata: {}\n\n";
};

const mapContinueErrorStatus = (code: string | undefined): number => {
  if (code === "TASK_NOT_FOUND") return 404;
  if (code === "FORBIDDEN_ORIGIN") return 403;
  if (
    code === "WORK_THREAD_APPROVAL_REQUIRED" ||
    code === "WORK_THREAD_STOPPING" ||
    code === "WORK_THREAD_UNAVAILABLE" ||
    code === "ASSIGNEE_NOT_FOUND" ||
    code === "CONTINUE_HASH_CONFLICT"
  ) {
    return 409;
  }
  if (
    code === "WORK_THREAD_SERVICE_UNAVAILABLE" ||
    code === "WORK_THREAD_STATE_UNAVAILABLE"
  ) {
    return 503;
  }
  return 400;
};

const mapPromoteErrorStatus = (code: string | undefined): number => {
  if (code === "TASK_NOT_FOUND") return 404;
  if (code === "WORK_THREAD_ACTIVE" || code === "PROMOTION_NOT_ELIGIBLE") return 409;
  if (code === "PROMOTION_UNAVAILABLE") return 503;
  return 400;
};

const parseOptionalDefaultProjectId = (
  raw: unknown,
): { readonly ok: true; readonly present: false } | { readonly ok: true; readonly present: true; readonly value: string | null } | { readonly ok: false; readonly error: string } => {
  if (raw === undefined) return { ok: true, present: false };
  if (raw === null) return { ok: true, present: true, value: null };
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (trimmed.length > 0) return { ok: true, present: true, value: trimmed };
  }
  return { ok: false, error: "无效的默认项目标识。" };
};

const decodeOptionalModelSelection = Schema.decodeUnknownOption(ModelSelection);

const resolveFreshLeaderThreadModelSelection = Effect.fnUntraced(function* (
  service: ImService,
  leader: { readonly defaultProjectId?: string | null | undefined },
  preloaded?: {
    readonly settings?: ServerSettings | null;
    readonly providers?: ReadonlyArray<ServerProvider> | null;
    readonly scratchProjectId?: ProjectId | null;
  },
) {
  const resolved = yield* resolveServerModelSelection({
    requireBuiltInPi: false,
    allowAuthenticatedCompanyFallback: false,
    allowUnselectedPiFallback: true,
    leader: { defaultProjectId: leader.defaultProjectId },
    projects: service.projects,
    serverSettings: service.serverSettings,
    providerRegistry: service.providerRegistry,
    ...(preloaded !== undefined ? { preloaded } : {}),
  });
  return resolved ?? UNSELECTED_PI_MODEL_SELECTION;
});

const isUntouchedFactoryDefaultPrimaryRole = (rawRole: string | undefined): boolean => {
  if (rawRole === undefined) return true;
  const normalized = normalizeInstructionText(rawRole);
  if (normalized.length === 0) return true;
  if (normalized === normalizeInstructionText(DEFAULT_CHIEF_NAVIGATOR_ROLE)) return true;
  return (
    normalized === "帮我安排工作、跟进进度、汇总结果" ||
    normalized === "Help me plan work, track progress, and summarize results"
  );
};

const resolveInitialPrimaryLeaderRole = Effect.fnUntraced(function* (
  service: ImService,
  rawRoleText: string | undefined,
) {
  const existingDefault = service.leaders
    ? yield* service.leaders
        .getLeader(DEFAULT_LEADER_ID)
        .pipe(Effect.orElseSucceed(() => undefined))
    : undefined;
  if (!existingDefault && service.memory) {
    const readRes = yield* tryWork(() =>
      service.memory!.read("role", undefined, DEFAULT_LEADER_ID),
    ).pipe(Effect.result);
    if (readRes._tag === "Failure") {
      return {
        ok: false as const,
        status: 503,
        code: "ROLE_FILE_READ_FAILED",
        message: "读取已有领航员角色文件失败，为避免覆盖原有配置已中止，请重试。",
      };
    }
    const existingFileRole = readRes.success;
    if (existingFileRole.trim().length > 0) {
      if (isUntouchedFactoryDefaultPrimaryRole(rawRoleText)) {
        return {
          ok: true as const,
          role: existingFileRole,
          writeRoleFile: false,
        };
      }
      return {
        ok: true as const,
        role: rawRoleText!,
        writeRoleFile: true,
      };
    }
  }
  return {
    ok: true as const,
    role: resolveEffectiveLeaderRole({ role: rawRoleText ?? "", isPrimary: true }),
    writeRoleFile: true,
  };
});

const resolvePrimaryLeaderLaunchDefaults = Effect.fnUntraced(function* (
  service: ImService,
  leader: { readonly id: string; readonly defaultProjectId?: string | null | undefined },
  requestedModelSelection: ModelSelection | null,
) {
  const settingsResult = service.serverSettings
    ? yield* service.serverSettings.getSettings.pipe(Effect.result)
    : undefined;
  const settings = settingsResult?._tag === "Success" ? settingsResult.success : undefined;
  const providersResult = service.providerRegistry
    ? yield* service.providerRegistry.getProviders.pipe(Effect.result)
    : undefined;
  const providers = providersResult?._tag === "Success" ? providersResult.success : undefined;
  const scratchResult = service.projects
    ? yield* service.projects.ensureScratchProject.pipe(Effect.result)
    : undefined;
  const scratchProjectId =
    scratchResult?._tag === "Success" ? scratchResult.success.projectId : undefined;

  const modelSelection =
    requestedModelSelection ??
    (yield* resolveFreshLeaderThreadModelSelection(service, leader, {
      ...(settingsResult !== undefined
        ? { settings: settingsResult._tag === "Success" ? settingsResult.success : null }
        : {}),
      ...(providersResult !== undefined
        ? { providers: providersResult._tag === "Success" ? providersResult.success : null }
        : {}),
      ...(scratchResult !== undefined
        ? { scratchProjectId: scratchResult._tag === "Success" ? scratchResult.success.projectId : null }
        : {}),
    }));

  if (!service.leaders || !service.projects) {
    return { modelSelection, runtimeMode: "approval-required" as RuntimeMode };
  }
  const bindingsResult = yield* service.leaders.listBindings(leader.id).pipe(Effect.result);
  if (bindingsResult._tag === "Failure" || bindingsResult.success.length > 0) {
    return { modelSelection, runtimeMode: "approval-required" as RuntimeMode };
  }
  if (settings === undefined) {
    return { modelSelection, runtimeMode: "approval-required" as RuntimeMode };
  }
  if (providersResult !== undefined && providersResult._tag === "Failure") {
    return { modelSelection, runtimeMode: "approval-required" as RuntimeMode };
  }
  if (scratchProjectId === undefined) {
    return { modelSelection, runtimeMode: "approval-required" as RuntimeMode };
  }

  let configuredDefault: RuntimeMode | null = settings.defaultRuntimeMode ?? null;
  const scratchDefault = resolveProjectSettings(settings, scratchProjectId)
    .settings.defaultRuntimeMode;
  const leaderProjectDefault = leader.defaultProjectId
    ? resolveProjectSettings(settings, ProjectId.make(leader.defaultProjectId)).settings
        .defaultRuntimeMode
    : null;
  if (scratchDefault !== null && leaderProjectDefault !== null) {
    configuredDefault = isRuntimeModeAbove(scratchDefault, leaderProjectDefault)
      ? leaderProjectDefault
      : scratchDefault;
  } else {
    configuredDefault = leaderProjectDefault ?? scratchDefault;
  }

  const hasBundledPi = service.serverSettings?.bundledPi !== undefined;
  let driver: string | null = null;
  let supportedRuntimeModes: ReadonlyArray<RuntimeMode> | undefined;
  let isBuiltInAssistant = false;
  const configuredInstance = settings.providerInstances[modelSelection.instanceId];
  if (
    configuredInstance !== undefined &&
    !resolveProviderInstanceEnabled(configuredInstance)
  ) {
    return { modelSelection, runtimeMode: "approval-required" as RuntimeMode };
  }
  if (providers !== undefined) {
    const providerSnapshot = providers.find(
      (provider) => provider.instanceId === modelSelection.instanceId,
    );
    if (
      providerSnapshot === undefined ||
      !providerSnapshot.enabled ||
      providerSnapshot.status === "disabled" ||
      providerSnapshot.availability === "unavailable"
    ) {
      return { modelSelection, runtimeMode: "approval-required" as RuntimeMode };
    }
    driver = providerSnapshot.driver;
    supportedRuntimeModes = providerSnapshot.supportedRuntimeModes;
    isBuiltInAssistant = hasBundledPi && providerSnapshot.isBuiltInAssistant === true;
    if (modelSelection.instanceId === PI_INSTANCE_ID && driver !== PI_DRIVER) {
      return { modelSelection, runtimeMode: "approval-required" as RuntimeMode };
    }
  } else {
    if (configuredInstance === undefined) {
      return { modelSelection, runtimeMode: "approval-required" as RuntimeMode };
    }
    driver = configuredInstance.driver ?? null;
    if (driver === null) {
      return { modelSelection, runtimeMode: "approval-required" as RuntimeMode };
    }
    if (modelSelection.instanceId === PI_INSTANCE_ID && driver !== PI_DRIVER) {
      return { modelSelection, runtimeMode: "approval-required" as RuntimeMode };
    }
    isBuiltInAssistant = hasBundledPi;
    supportedRuntimeModes =
      driver === PI_DRIVER ? PI_SUPPORTED_RUNTIME_MODES : undefined;
  }

  const runtimeMode = resolveDefaultRuntimeModeForAgent({
    configuredDefault,
    instanceId: modelSelection.instanceId,
    driver,
    isBuiltInAssistant,
    supportedRuntimeModes,
    maxRuntimeMode: service.serverSettings?.managedPolicy?.limits?.maxRuntimeMode,
  });
  return { modelSelection, runtimeMode };
});

const ensureLeaderDesktopThread = Effect.fnUntraced(function* (
  service: ImService,
  leaderId: string,
  forceNew: boolean,
  deterministicKey?: string,
  initialLaunch?: {
    readonly modelSelection?: ModelSelection;
    readonly runtimeMode?: RuntimeMode;
  },
) {
  return yield* withLeaderLock(
    service,
    leaderId,
    Effect.gen(function* () {
      if (!service.leaders || !service.orchestrator || !service.projects) {
        return yield* imError("Leader workspace service is unavailable.");
      }
      const leader = yield* service.leaders.getLeader(leaderId);
      if (!leader || leader.status === "archived") return yield* imError("Leader not found.");
      if (!forceNew && leader.pinnedThreadId) {
        const existing = yield* service.orchestrator.getThreadShell(ThreadId.make(leader.pinnedThreadId)).pipe(
          Effect.orElseSucceed(() => null),
        );
        if (existing !== null && existing.deletedAt === null && existing.archivedAt === null) {
          return { leader, threadId: leader.pinnedThreadId };
        }
      }
      const threadId = !forceNew && deterministicKey
        ? ThreadId.make(`xtwork-leader-${leader.id}-${hashArgs([leader.id, deterministicKey]).slice(0, 8)}`)
        : ThreadId.make(`xtwork-leader-${leader.id}-${randomUUID().slice(0, 8)}`);
      const existingDeterministic = !forceNew && deterministicKey
        ? yield* service.orchestrator.getThreadShell(threadId).pipe(Effect.orElseSucceed(() => null))
        : null;
      if (!existingDeterministic || existingDeterministic.deletedAt !== null || existingDeterministic.archivedAt !== null) {
        const { projectId } = yield* service.projects.ensureScratchProject;
        const resolvedModelSelection =
          initialLaunch?.modelSelection ??
          (yield* resolveFreshLeaderThreadModelSelection(service, leader, {
            scratchProjectId: projectId,
          }));
        const commandId = !forceNew && deterministicKey
          ? CommandId.make(`leader-thread:${leader.id}:${hashArgs(deterministicKey).slice(0, 16)}`)
          : CommandId.make(`leader-thread:${leader.id}:${Date.now()}:${randomUUID().slice(0, 6)}`);
        yield* service.orchestrator.dispatch({
          type: "thread.create",
          commandId,
          threadId,
          projectId,
          title: leader.name,
          modelSelection: resolvedModelSelection,
          worktreePath: null,
          branch: null,
          runtimeMode: initialLaunch?.runtimeMode ?? "approval-required",
          interactionMode: "default",
          createdBy: "user",
          creationSource: "server",
        });
      }
      const updated = (yield* service.leaders.updateLeader(leader.id, { pinnedThreadId: threadId })) ?? leader;
      return { leader: updated, threadId };
    }),
  );
});

const fetchLeaderOverview = Effect.fnUntraced(function* (service: ImService, leaderId: string) {
  if (!service.leaders) {
    return yield* new ImError({
      message: "领航员存储服务暂不可用。",
      code: "PROACTIVE_LEADER_STORE_READ_FAILED",
    });
  }
  if (!service.proactiveNavigator) {
    return yield* new ImError({
      message: "主动领航服务暂不可用。",
      code: "PROACTIVE_STATE_UNAVAILABLE",
    });
  }
  const leader = yield* service.leaders.getLeader(leaderId).pipe(
    Effect.mapError((cause) =>
      new ImError({
        message: imError(cause).message,
        code: "PROACTIVE_LEADER_STORE_READ_FAILED",
      }),
    ),
  );
  if (!leader) return yield* new ImError({ message: "Leader not found.", code: "LEADER_NOT_FOUND" });
  const bindings = yield* service.leaders.listBindings(leader.id).pipe(
    Effect.mapError((cause) =>
      new ImError({
        message: imError(cause).message,
        code: "PROACTIVE_LEADER_STORE_READ_FAILED",
      }),
    ),
  );
  const rawConnections = service.host?.available
    ? yield* call(service.host, "connections.list", {}).pipe(
        Effect.map((val) => (isRecord(val) && Array.isArray(val.connections) ? val.connections : [])),
        Effect.orElseSucceed(() => []),
      )
    : [];
  const allLeaders = yield* service.leaders.listLeaders().pipe(
    Effect.mapError((cause) =>
      new ImError({
        message: imError(cause).message,
        code: "PROACTIVE_LEADER_STORE_READ_FAILED",
      }),
    ),
  );
  const leaderById = new Map(allLeaders.map((l) => [l.id, l]));
  const leaderPauseGenerations = Object.fromEntries(allLeaders.map((l) => [l.id, l.pauseGeneration]));
  const leaderPausedById = Object.fromEntries(allLeaders.map((l) => [l.id, l.status === "paused"]));
  const leaderPauseVersions = Object.fromEntries(allLeaders.map((l) => [l.id, l.pauseVersion]));
  const leaderStates = Object.fromEntries(
    allLeaders.map((l) => [
      l.id,
      { paused: l.status === "paused", pauseGeneration: l.pauseGeneration, pauseVersion: l.pauseVersion },
    ]),
  );
  const toSync: Array<Record<string, unknown>> = [];
  const syncAttemptPauseVersionByConn = new Map<string, number>();
  for (const conn of rawConnections) {
    if (isRecord(conn) && typeof conn.id === "string") {
      const connPlatform = sanitizeBindingPlatform(conn.platform) ?? undefined;
      const claimed = isConnectionClaimed(conn);
      const binding = yield* service.leaders.ensureBinding(conn.id, undefined, connPlatform, claimed).pipe(
        Effect.orElseSucceed(() => undefined),
      );
      if (binding && ((connPlatform && binding.platform !== connPlatform) || (claimed && !binding.claimed))) {
        yield* service.leaders
          .recordBindingPlatform(conn.id, connPlatform ?? binding.platform ?? "", claimed)
          .pipe(Effect.ignore);
      }
      if (binding) {
        const leaderRec = leaderById.get(binding.leaderId);
        const desiredPaused = leaderRec?.status === "paused";
        const desiredPauseVersion = leaderRec?.pauseVersion ?? 0;
        if (
          conn.leaderId !== binding.leaderId ||
          conn.bindingId !== binding.bindingId ||
          conn.bindingEpoch !== binding.epoch ||
          Boolean(conn.leaderPaused) !== desiredPaused ||
          service.pendingBindingSyncs?.has(conn.id) === true
        ) {
          syncAttemptPauseVersionByConn.set(conn.id, desiredPauseVersion);
          toSync.push({
            connectionId: conn.id,
            leaderId: binding.leaderId,
            bindingId: binding.bindingId,
            bindingEpoch: binding.epoch,
            leaderPaused: desiredPaused,
            pauseGeneration: leaderRec?.pauseGeneration ?? 0,
            pauseVersion: desiredPauseVersion,
          });
        }
      }
    }
  }
  let confirmedByConnId: ReadonlyMap<string, Record<string, unknown>> = new Map();
  let syncSucceeded = false;
  if (service.host?.available && toSync.length > 0) {
    const syncRes = yield* call(service.host, "connections.syncBindings", {
      bindings: toSync,
      leaderStates,
      leaderPauseGenerations,
      leaderPausedById,
      leaderPauseVersions,
    }).pipe(Effect.result);
    if (syncRes._tag === "Success") {
      syncSucceeded = true;
      confirmedByConnId = extractConfirmedBindings(syncRes.success);
    }
  }
  const pausedPending = service.host?.available
    ? yield* call(service.host, "paused.list", { leaderId: leader.id }).pipe(
        Effect.map((val) => (isRecord(val) && Array.isArray(val.items) ? val.items : [])),
        Effect.orElseSucceed(() => []),
      )
    : [];

  const snapshot = service.projection
    ? yield* service.projection.getAgentAwarenessSnapshot().pipe(
        Effect.orElseSucceed(() => ({ snapshotSequence: 0, threads: [] })),
      )
    : { snapshotSequence: 0, threads: [] };

  const latestLeader = (yield* service.leaders.getLeader(leader.id)) ?? leader;
  const refreshedBindings = yield* service.leaders.listBindings(latestLeader.id);
  const bindingByConnId = new Map(refreshedBindings.map((b) => [b.connectionId, b]));
  const connections = yield* Effect.forEach(
    rawConnections.filter((conn) => isRecord(conn) && typeof conn.id === "string" && bindingByConnId.has(conn.id)),
    (conn) => {
      if (!isRecord(conn) || typeof conn.id !== "string") return Effect.succeed(conn);
      const b = bindingByConnId.get(conn.id);
      if (!b) return Effect.succeed(conn);
      const freshConn = confirmedByConnId.get(conn.id) ?? conn;
      const syncedInThisCall = syncSucceeded && confirmedByConnId.has(conn.id);
      const confirmedPauseVersion = syncedInThisCall
        ? (syncAttemptPauseVersionByConn.get(conn.id) ?? leader.pauseVersion)
        : leader.pauseVersion;
      const hasUnconfirmedPending = !syncedInThisCall && service.pendingBindingSyncs?.has(conn.id) === true;
      const tupleMatches =
        !hasUnconfirmedPending &&
        confirmedPauseVersion >= latestLeader.pauseVersion &&
        bindingMatchesConnection(freshConn, b, latestLeader.status === "paused");
      if (tupleMatches) {
        return clearPendingBindingSyncIfCurrent(service, b, confirmedPauseVersion).pipe(
          Effect.map((cleared) => ({
            ...freshConn,
            ...(cleared
              ? { syncPending: false }
              : {
                  desiredLeaderId: b.leaderId,
                  desiredBindingId: b.bindingId,
                  desiredBindingEpoch: b.epoch,
                  syncPending: true,
                }),
          })),
        );
      }
      return markPendingBindingSyncIfCurrent(service, b, latestLeader.pauseVersion).pipe(
        Effect.as({
          ...freshConn,
          desiredLeaderId: b.leaderId,
          desiredBindingId: b.bindingId,
          desiredBindingEpoch: b.epoch,
          syncPending: true,
        }),
      );
    },
  );

  const allTasksForIsolation = service.taskQueue
    ? yield* service.taskQueue
        .listTasks({ unbounded: true })
        .pipe(Effect.orElseSucceed(() => []))
    : [];
  const excludeThreadIds = new Set<string>();
  const otherLeaderThreadPrefixes: string[] = [];
  for (const item of allLeaders) {
    if (item.pinnedThreadId) {
      excludeThreadIds.add(item.pinnedThreadId);
    }
    if (item.id !== latestLeader.id) {
      otherLeaderThreadPrefixes.push(`xtwork-leader-${item.id}-`);
    }
  }
  if (otherLeaderThreadPrefixes.length > 0) {
    for (const thread of snapshot.threads) {
      if (otherLeaderThreadPrefixes.some((prefix) => thread.id.startsWith(prefix))) {
        excludeThreadIds.add(thread.id);
      }
    }
  }
  for (const task of allTasksForIsolation) {
    if (task.threadId && task.leaderId !== latestLeader.id) {
      excludeThreadIds.add(task.threadId);
    }
  }

  const ownerNeedsYou = buildOwnerNeedsYou({
    caller: { ...desktopContext, leaderId: latestLeader.id },
    leader: latestLeader,
    snapshotSequence: snapshot.snapshotSequence,
    snapshotThreads: snapshot.threads,
    leaderStore: service.leaders,
    approvals: service.approvals,
    excludeThreadIds,
  });

  const boundPlatforms = yield* service.leaders.listBoundPlatforms(latestLeader.id).pipe(
    Effect.mapError((cause) =>
      new ImError({
        message: imError(cause).message,
        code: "PROACTIVE_LEADER_STORE_READ_FAILED",
      }),
    ),
  );
  const leaderTasks = allTasksForIsolation
    .filter((task) => task.leaderId === latestLeader.id)
    .slice(0, 100);
  const taskCounts = summarizeTaskCounts(leaderTasks);
  const primaryLeaderId = yield* service.leaders
    .getPrimaryLeaderId()
    .pipe(Effect.orElseSucceed(() => null));
  const isPrimaryLeader = primaryLeaderId
    ? primaryLeaderId === latestLeader.id
    : latestLeader.id === DEFAULT_LEADER_ID;
  const instructionUpdate = service.leaderInstructions
    ? yield* service.leaderInstructions
        .inspectLeader(latestLeader, { isPrimary: isPrimaryLeader })
        .pipe(Effect.orElseSucceed(() => undefined))
    : undefined;
  const proactiveTodos = yield* service.proactiveNavigator.listPendingTodos({
    targetLeaderId: latestLeader.id,
  });
  const proactiveCursor = yield* service.proactiveNavigator.getConsumerCursor(
    "leader-task-projection",
  );

  return {
    leader: latestLeader,
    bindings: refreshedBindings,
    boundPlatforms,
    connections,
    pausedPending,
    needsYou: ownerNeedsYou.awareness,
    approvals: ownerNeedsYou.approvals,
    proactiveTodos,
    proactiveConsumerStatus: proactiveCursor?.status ?? "healthy",
    tasks: leaderTasks,
    taskCounts,
    ...(instructionUpdate ? { instructionUpdate } : {}),
  };
});

const syncLeaderStateAndBindingsToBridge = (
  host: DeliveryWorkerHost,
  leader: { readonly id: string; readonly status: string; readonly pauseGeneration: number; readonly pauseVersion: number },
  bindings: ReadonlyArray<{ readonly connectionId: string; readonly leaderId: string; readonly bindingId: string; readonly epoch: number }>,
) => {
  const paused = leader.status === "paused";
  const bindingsPayload = bindings.map((b) => ({
    connectionId: b.connectionId,
    leaderId: b.leaderId,
    bindingId: b.bindingId,
    bindingEpoch: b.epoch,
    leaderPaused: paused,
    pauseGeneration: leader.pauseGeneration,
    pauseVersion: leader.pauseVersion,
  }));
  return callHost(host, "connections.syncBindings", {
    bindings: bindingsPayload,
    leaderStates: {
      [leader.id]: {
        paused,
        pauseGeneration: leader.pauseGeneration,
        pauseVersion: leader.pauseVersion,
      },
    },
    leaderPauseGenerations: { [leader.id]: leader.pauseGeneration },
    leaderPausedById: { [leader.id]: paused },
    leaderPauseVersions: { [leader.id]: leader.pauseVersion },
    ...(leader.id === DEFAULT_LEADER_ID
      ? {
          defaultLeaderPaused: paused,
          defaultLeaderPauseGeneration: leader.pauseGeneration,
          defaultLeaderPauseVersion: leader.pauseVersion,
        }
      : {}),
  });
};

const extractConfirmedBindings = (value: unknown): ReadonlyMap<string, Record<string, unknown>> => {
  const map = new Map<string, Record<string, unknown>>();
  if (!isRecord(value) || !Array.isArray(value.connections)) return map;
  for (const conn of value.connections) {
    if (isRecord(conn) && typeof conn.id === "string") {
      map.set(conn.id, conn);
    }
  }
  return map;
};

const bindingMatchesConnection = (
  conn: Record<string, unknown>,
  binding: { readonly leaderId: string; readonly bindingId: string; readonly epoch: number },
  expectedLeaderPaused?: boolean,
): boolean =>
  conn.leaderId === binding.leaderId &&
  conn.bindingId === binding.bindingId &&
  conn.bindingEpoch === binding.epoch &&
  (expectedLeaderPaused === undefined || Boolean(conn.leaderPaused) === expectedLeaderPaused);

const serviceLeaderLocks = new WeakMap<ImService, Map<string, Semaphore.Semaphore>>();
const serviceHighestEpochByConn = new WeakMap<ImService, Map<string, number>>();

const recordBindingEpoch = (service: ImService, connectionId: string, epoch: number): void => {
  let epochs = serviceHighestEpochByConn.get(service);
  if (!epochs) {
    epochs = new Map();
    serviceHighestEpochByConn.set(service, epochs);
  }
  const prev = epochs.get(connectionId) ?? 0;
  if (epoch > prev) {
    epochs.set(connectionId, epoch);
  }
};

const getHighestBindingEpoch = (service: ImService, connectionId: string): number =>
  serviceHighestEpochByConn.get(service)?.get(connectionId) ?? 0;

const withLeaderLocks = <A, E, R>(
  service: ImService,
  leaderIds: readonly string[],
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> => {
  const ordered = [...new Set(leaderIds.filter((id) => id.length > 0))].sort();
  let locks = serviceLeaderLocks.get(service);
  if (!locks) {
    locks = new Map();
    serviceLeaderLocks.set(service, locks);
  }
  let wrapped = effect;
  for (let i = ordered.length - 1; i >= 0; i -= 1) {
    const id = ordered[i]!;
    let sem = locks.get(id);
    if (!sem) {
      sem = Semaphore.makeUnsafe(1);
      locks.set(id, sem);
    }
    wrapped = sem.withPermit(wrapped);
  }
  return wrapped;
};

const withLeaderLock = <A, E, R>(
  service: ImService,
  leaderId: string,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> => withLeaderLocks(service, [leaderId], effect);

const bindingSyncToken = (bindingId: string, pauseVersion: number): string =>
  `${bindingId}@pv:${pauseVersion}`;

const markPendingBindingSyncIfCurrent = Effect.fnUntraced(function* (
  service: ImService,
  binding: { readonly connectionId: string; readonly bindingId: string; readonly leaderId?: string; readonly epoch: number },
  expectedPauseVersion = 0,
) {
  if (!service.pendingBindingSyncs) return;
  if (binding.epoch < getHighestBindingEpoch(service, binding.connectionId)) return;
  if (!service.leaders) {
    service.pendingBindingSyncs.set(binding.connectionId, bindingSyncToken(binding.bindingId, expectedPauseVersion));
    return;
  }
  const currentRes = yield* service.leaders.activeBindingForConnection(binding.connectionId).pipe(Effect.result);
  if (binding.epoch < getHighestBindingEpoch(service, binding.connectionId)) return;
  if (currentRes._tag === "Failure") {
    service.pendingBindingSyncs.set(binding.connectionId, bindingSyncToken(binding.bindingId, expectedPauseVersion));
    return;
  }
  if (currentRes.success?.bindingId === binding.bindingId) {
    const ownerRes = yield* service.leaders.getLeader(currentRes.success.leaderId).pipe(Effect.result);
    const livePauseVersion = ownerRes._tag === "Success" ? (ownerRes.success?.pauseVersion ?? 0) : expectedPauseVersion;
    const tokenPauseVersion = Math.max(expectedPauseVersion, livePauseVersion);
    service.pendingBindingSyncs.set(binding.connectionId, bindingSyncToken(binding.bindingId, tokenPauseVersion));
  }
});

const clearPendingBindingSyncIfCurrent = Effect.fnUntraced(function* (
  service: ImService,
  binding: { readonly connectionId: string; readonly bindingId: string; readonly leaderId?: string; readonly epoch: number },
  confirmedPauseVersion?: number,
) {
  recordBindingEpoch(service, binding.connectionId, binding.epoch);
  if (!service.leaders) {
    if (service.pendingBindingSyncs) {
      const existingToken = service.pendingBindingSyncs.get(binding.connectionId);
      if (existingToken === binding.bindingId || existingToken?.startsWith(`${binding.bindingId}@pv:`)) {
        service.pendingBindingSyncs.delete(binding.connectionId);
      }
    }
    return true;
  }
  const currentRes = yield* service.leaders.activeBindingForConnection(binding.connectionId).pipe(Effect.result);
  if (currentRes._tag !== "Success" || currentRes.success?.bindingId !== binding.bindingId) {
    return false;
  }
  const ownerRes = yield* service.leaders.getLeader(currentRes.success.leaderId).pipe(Effect.result);
  if (ownerRes._tag !== "Success" || !ownerRes.success) {
    return false;
  }
  if (confirmedPauseVersion !== undefined && confirmedPauseVersion < ownerRes.success.pauseVersion) {
    return false;
  }
  service.pendingBindingSyncs?.delete(binding.connectionId);
  return true;
});

const trySyncLeaderBindingsToBridge = Effect.fnUntraced(function* (
  service: ImService,
  leader: { readonly id: string; readonly status: string; readonly pauseGeneration: number; readonly pauseVersion: number },
  bindings: ReadonlyArray<{ readonly connectionId: string; readonly leaderId: string; readonly bindingId: string; readonly epoch: number }>,
) {
  if (bindings.length === 0) {
    return { synced: true, confirmedByConnId: new Map<string, Record<string, unknown>>() };
  }
  for (const binding of bindings) {
    recordBindingEpoch(service, binding.connectionId, binding.epoch);
  }
  if (!service.host?.available) {
    for (const binding of bindings) {
      yield* markPendingBindingSyncIfCurrent(service, binding, leader.pauseVersion);
    }
    return { synced: false, confirmedByConnId: new Map<string, Record<string, unknown>>() };
  }
  const res = yield* syncLeaderStateAndBindingsToBridge(service.host, leader, bindings).pipe(Effect.result);
  if (res._tag === "Success") {
    const confirmedByConnId = extractConfirmedBindings(res.success);
    const expectedPaused = leader.status === "paused";
    let allConfirmed = true;
    for (const binding of bindings) {
      const confirmed = confirmedByConnId.get(binding.connectionId);
      if (confirmed !== undefined && bindingMatchesConnection(confirmed, binding, expectedPaused)) {
        const cleared = yield* clearPendingBindingSyncIfCurrent(service, binding, leader.pauseVersion);
        if (!cleared) {
          allConfirmed = false;
        }
      } else {
        allConfirmed = false;
        yield* markPendingBindingSyncIfCurrent(service, binding, leader.pauseVersion);
      }
    }
    return { synced: allConfirmed, confirmedByConnId };
  }
  for (const binding of bindings) {
    yield* markPendingBindingSyncIfCurrent(service, binding, leader.pauseVersion);
  }
  return { synced: false, confirmedByConnId: new Map<string, Record<string, unknown>>() };
});

const serve = Effect.fnUntraced(function* (service: ImService) {
  const request = yield* HttpServerRequest.HttpServerRequest;
  if (parseBearerToken(request) === null) return failure("请先连接本机服务。", 401);
  const auth = yield* EnvironmentAuth;
  const bearer = request.modify({ headers: Headers.remove(request.headers, "cookie") });
  const session = yield* auth.authenticateHttpRequest(bearer).pipe(Effect.option);
  if (Option.isNone(session)) return failure("请先连接本机服务。", 401);
  const writing = request.method !== "GET";
  if (!session.value.scopes.includes(writing ? AuthOrchestrationOperateScope : AuthOrchestrationReadScope) ||
      (writing && session.value.subject !== "desktop-bootstrap")) {
    return failure("当前会话没有远程连接管理权限。", 403);
  }
  const url = new URL(request.url, "http://localhost");
  const rawPath = url.pathname.slice("/api/xtwork/im/".length);
  const action = rawPath.replaceAll("/", ".");
  const isLeaderPath = rawPath === "leaders" || rawPath.startsWith("leaders/");
  const isThreadNavigatorPath = rawPath.startsWith("threads/");
  const isTasksRootPath = rawPath === "tasks";
  const isScheduledTasksGuardPath = rawPath.startsWith("scheduled-tasks/");
  const isProactivePath = rawPath === "proactive" || rawPath.startsWith("proactive/");
  if ((isLeaderPath || isThreadNavigatorPath || isTasksRootPath || isScheduledTasksGuardPath || isProactivePath || ["approvals", "onboarding.events", "companion.role", "contacts", "people", "access", "paused", "connections.rebind"].includes(action)) &&
      session.value.subject !== "desktop-bootstrap") {
    return failure("请从本机桌面查看此数据。", 403);
  }

  if (isProactivePath) {
    if (!service.proactiveNavigator) {
      return proactiveDegradedFailure("主动领航服务暂不可用。", "proactive_service_unavailable");
    }
    const segments = rawPath.split("/").filter(Boolean);
    if (
      writing &&
      request.method === "POST" &&
      segments.length === 4 &&
      segments[1] === "todos" &&
      segments[3] === "acknowledge"
    ) {
      const todoKey = decodeURIComponent(segments[2] ?? "").trim();
      if (!todoKey) return failure("缺少待办标识。", 400);
      const body = yield* request.json.pipe(
        Effect.provideService(HttpServerRequest.MaxBodySize, ByteSize.kibibytes(16)),
        Effect.option,
      );
      const params = Option.isSome(body) && isRecord(body.value) ? body.value : {};
      const expectedStateVersion =
        typeof params.expectedStateVersion === "number" && Number.isInteger(params.expectedStateVersion)
          ? params.expectedStateVersion
          : undefined;
      const ackRes = yield* service.proactiveNavigator
        .acknowledgePendingTodo({
          todoKey,
          ...(expectedStateVersion !== undefined ? { expectedStateVersion } : {}),
        })
        .pipe(Effect.result);
      if (ackRes._tag === "Failure") {
        const code = ackRes.failure.code;
        if (isProactiveStateUnavailableCode(code)) {
          return proactiveDegradedFailure(ackRes.failure.message, code);
        }
        const status =
          code === "TODO_NOT_FOUND"
            ? 404
            : code === "APPROVAL_CANNOT_BE_ACKNOWLEDGED" || code === "TODO_STALE_VERSION"
              ? 409
              : 400;
        return failure(ackRes.failure.message, status, code);
      }
      return response({ todo: ackRes.success });
    }
    return failure("找不到对应的主动领航操作。", 404);
  }

  if (isScheduledTasksGuardPath) {
    if (!service.scheduledTaskGuard) return failure("定时任务护栏服务暂不可用。", 503);
    const segments = rawPath.split("/").filter(Boolean);
    if (!writing && segments.length === 2 && segments[1] === "guards") {
      const guards = yield* service.scheduledTaskGuard.listGuards().pipe(Effect.orElseSucceed(() => []));
      return response({ guards });
    }
    const taskId = segments[1] ? decodeURIComponent(segments[1]) : "";
    const verb = segments[2];
    const body = writing
      ? yield* request.json.pipe(
          Effect.provideService(HttpServerRequest.MaxBodySize, ByteSize.kibibytes(32)),
          Effect.option,
        )
      : Option.some({} as unknown);
    const params = Option.isSome(body) && isRecord(body.value) ? body.value : {};
    if (taskId && writing && verb === "guard") {
      const concurrencyPolicy =
        params.concurrencyPolicy !== undefined
          ? normalizeConcurrencyPolicy(params.concurrencyPolicy)
          : undefined;
      const maxConsecutiveFailures =
        params.maxConsecutiveFailures !== undefined
          ? sanitizeMaxConsecutiveFailures(Number(params.maxConsecutiveFailures))
          : undefined;
      const guard = yield* service.scheduledTaskGuard.updateGuardPolicy({
        taskId,
        ...(concurrencyPolicy !== undefined ? { concurrencyPolicy } : {}),
        ...(maxConsecutiveFailures !== undefined ? { maxConsecutiveFailures } : {}),
      });
      return response({ guard });
    }
    if (taskId && writing && verb === "reset-circuit") {
      const guard = yield* service.scheduledTaskGuard.resetCircuitAndClearHumanGate(taskId);
      return response({ guard });
    }
    return failure("找不到对应的定时任务护栏操作。", 404);
  }

  if (isTasksRootPath) {
    if (writing) return failure("找不到对应的任务操作。", 404);
    if (!service.taskQueue) return response({ tasks: [], counts: summarizeTaskCounts([]) });
    const filterLeaderId = url.searchParams.get("leaderId") ?? undefined;
    const filterTodoId = url.searchParams.get("todoItemId") ?? undefined;
    const rawStatus = url.searchParams.get("status");
    const filterStatus: LeaderTaskStatus | undefined =
      rawStatus === "queued" ||
      rawStatus === "in_progress" ||
      rawStatus === "blocked" ||
      rawStatus === "done" ||
      rawStatus === "cancelled"
        ? normalizeTaskStatus(rawStatus)
        : undefined;
    const tasks = yield* service.taskQueue
      .listTasks({
        ...(filterLeaderId ? { leaderId: filterLeaderId } : {}),
        ...(filterTodoId ? { todoItemId: filterTodoId } : {}),
        ...(filterStatus ? { status: filterStatus } : {}),
      })
      .pipe(Effect.orElseSucceed(() => []));
    return response({ tasks, counts: summarizeTaskCounts(tasks) });
  }

  if (isThreadNavigatorPath) {
    const segments = rawPath.split("/").filter(Boolean);
    if (
      writing &&
      request.method === "POST" &&
      segments.length === 5 &&
      segments[2] === "tasks" &&
      segments[4] === "stop"
    ) {
      const targetThreadId = decodeURIComponent(segments[1] ?? "").trim();
      const targetTaskId = decodeURIComponent(segments[3] ?? "").trim();
      if (!targetThreadId || !targetTaskId) return failure("缺少对话或任务标识。", 400);
      if (!service.taskQueue || !service.checkoutScheduler) {
        return failure("工作线程调度服务暂不可用。", 503);
      }
      const task = yield* service.taskQueue
        .getTask(targetTaskId)
        .pipe(Effect.orElseSucceed(() => undefined));
      if (!task || task.originThreadId !== targetThreadId) {
        return failure("找不到对应的工作线程任务。", 404);
      }
      const stopResult = yield* service.checkoutScheduler
        .stopTask(targetTaskId, "user")
        .pipe(Effect.result);
      if (stopResult._tag === "Failure") {
        return failure(stopResult.failure.message, 500);
      }
      const latestTask = yield* service.taskQueue
        .getTask(targetTaskId)
        .pipe(Effect.orElseSucceed(() => task));
      return response({ task: latestTask, stop: stopResult.success });
    }
    if (
      writing &&
      request.method === "POST" &&
      segments.length === 5 &&
      segments[2] === "tasks" &&
      segments[4] === "continue"
    ) {
      const targetThreadId = decodeURIComponent(segments[1] ?? "").trim();
      const targetTaskId = decodeURIComponent(segments[3] ?? "").trim();
      if (!targetThreadId || !targetTaskId) return failure("缺少对话或任务标识。", 400);
      if (!service.taskQueue || !service.workThreads) {
        return failure("工作线程服务暂不可用。", 503, "WORK_THREAD_SERVICE_UNAVAILABLE");
      }
      const rawBody = yield* request.json.pipe(
        Effect.provideService(HttpServerRequest.MaxBodySize, ByteSize.kibibytes(64)),
        Effect.option,
      );
      if (Option.isNone(rawBody) || !isRecord(rawBody.value)) {
        return failure("需要有效的请求数据。", 400);
      }
      const text = typeof rawBody.value.text === "string" ? rawBody.value.text : "";
      const clientRequestId =
        typeof rawBody.value.clientRequestId === "string" ? rawBody.value.clientRequestId : "";
      const task = yield* service.taskQueue
        .getTask(targetTaskId)
        .pipe(Effect.orElseSucceed(() => undefined));
      if (!task || task.originThreadId !== targetThreadId) {
        return failure("找不到对应的工作线程任务。", 404, "TASK_NOT_FOUND");
      }
      const continued = yield* service.workThreads
        .continueTask({
          taskId: targetTaskId,
          text,
          clientRequestId,
          caller: { kind: "desktop", originThreadId: targetThreadId },
        })
        .pipe(Effect.result);
      if (continued._tag === "Failure") {
        const code = continued.failure.code;
        return failure(continued.failure.message, mapContinueErrorStatus(code), code);
      }
      const latestTask =
        (yield* service.taskQueue.getTask(targetTaskId).pipe(Effect.orElseSucceed(() => undefined))) ??
        task;
      const card = service.taskProjection
        ? yield* service.taskProjection
            .buildWorkCard(latestTask)
            .pipe(Effect.orElseSucceed(() => undefined))
        : undefined;
      return response({
        task: latestTask,
        ...(card ? { card } : {}),
        continuation: continued.success,
      });
    }
    if (
      writing &&
      request.method === "POST" &&
      segments.length === 5 &&
      segments[2] === "tasks" &&
      segments[4] === "promote"
    ) {
      const targetThreadId = decodeURIComponent(segments[1] ?? "").trim();
      const targetTaskId = decodeURIComponent(segments[3] ?? "").trim();
      if (!targetThreadId || !targetTaskId) return failure("缺少对话或任务标识。", 400);
      if (!service.taskQueue || !service.workThreads) {
        return failure("工作线程服务暂不可用。", 503, "PROMOTION_UNAVAILABLE");
      }
      const promoted = yield* service.workThreads
        .promoteWorkThread({
          taskId: targetTaskId,
          originThreadId: targetThreadId,
        })
        .pipe(Effect.result);
      if (promoted._tag === "Failure") {
        const code = promoted.failure.code;
        return failure(promoted.failure.message, mapPromoteErrorStatus(code), code);
      }
      const card = service.taskProjection
        ? yield* service.taskProjection
            .buildWorkCard(promoted.success.task)
            .pipe(Effect.orElseSucceed(() => undefined))
        : undefined;
      return response({
        projectId: promoted.success.projectId,
        threadId: promoted.success.threadId,
        task: promoted.success.task,
        ...(card ? { card } : {}),
      });
    }
    if (
      !writing &&
      segments.length === 4 &&
      segments[2] === "navigator-cards" &&
      segments[3] === "events"
    ) {
      const targetThreadId = decodeURIComponent(segments[1] ?? "").trim();
      if (!targetThreadId) return failure("缺少对话标识。", 400);
      if (!service.taskProjection) {
        return failure("工作卡片事件流服务暂不可用。", 503);
      }
      const taskProjection = service.taskProjection;
      const heartbeatMs =
        service.navigatorCardsHeartbeatMs ?? DEFAULT_NAVIGATOR_CARDS_HEARTBEAT_MS;
      const eventStream = Stream.unwrap(
        Effect.gen(function* () {
          let closed = false;
          let snapshotEmitted = false;
          let wakePending = false;
          const sentStateByTaskId = new Map<
            string,
            { readonly revision: number; readonly kind: "upsert" | "remove" }
          >();
          const pendingByTaskId = new Map<
            string,
            Extract<WorkCardSseEvent, { readonly type: "upsert" | "remove" }>
          >();
          const wakeQueue = yield* Queue.unbounded<void, Cause.Done>();
          const shutdownDeferred = yield* Deferred.make<void>();

          const closeStream = () => {
            if (closed) return;
            closed = true;
            wakePending = false;
            pendingByTaskId.clear();
            Queue.endUnsafe(wakeQueue);
            Deferred.doneUnsafe(shutdownDeferred, Exit.void);
          };

          const notifyWake = () => {
            if (closed || wakePending) return;
            wakePending = true;
            Queue.offerUnsafe(wakeQueue, undefined);
          };

          const onEvent = (event: WorkCardSseEvent) => {
            if (closed) return;
            if (event.type !== "upsert" && event.type !== "remove") return;
            const taskId = event.type === "upsert" ? event.task.taskId : event.taskId;
            const revision = event.type === "upsert" ? event.task.revision : event.revision;
            const existing = pendingByTaskId.get(taskId);
            if (existing) {
              const existingRev =
                existing.type === "upsert" ? existing.task.revision : existing.revision;
              if (revision < existingRev) return;
              if (revision === existingRev && existing.type === "remove") return;
            }
            pendingByTaskId.set(taskId, event);
            if (snapshotEmitted) {
              notifyWake();
            }
          };

          const unsubscribe = taskProjection.subscribeWorkCards(
            targetThreadId,
            onEvent,
            closeStream,
          );

          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              unsubscribe();
              closeStream();
            }),
          );

          if (closed) {
            return Stream.empty;
          }

          const snapshotOutcome = yield* Effect.raceFirst(
            taskProjection.listWorkCardsForOriginThread(targetThreadId).pipe(
              Effect.orElseSucceed(() => [] as readonly WorkCard[]),
              Effect.map((tasks) => ({ kind: "snapshot" as const, tasks })),
            ),
            Deferred.await(shutdownDeferred).pipe(Effect.as({ kind: "closed" as const })),
          );

          if (closed || snapshotOutcome.kind === "closed") {
            return Stream.empty;
          }
          const snapshotTasks = snapshotOutcome.tasks;

          for (const card of snapshotTasks) {
            sentStateByTaskId.set(card.taskId, {
              revision: card.revision,
              kind: "upsert",
            });
          }
          const snapshotFrame = formatWorkCardSseFrame({
            type: "snapshot",
            tasks: snapshotTasks,
          });

          const drainPending = (): readonly string[] => {
            wakePending = false;
            const frames: string[] = [];
            for (const [taskId, event] of [...pendingByTaskId.entries()]) {
              pendingByTaskId.delete(taskId);
              const prev = sentStateByTaskId.get(taskId);
              if (event.type === "upsert") {
                if (prev && event.task.revision <= prev.revision) continue;
                sentStateByTaskId.set(taskId, {
                  revision: event.task.revision,
                  kind: "upsert",
                });
                frames.push(formatWorkCardSseFrame(event));
                continue;
              }
              if (
                prev &&
                (event.revision < prev.revision ||
                  (event.revision === prev.revision && prev.kind === "remove"))
              ) {
                continue;
              }
              sentStateByTaskId.set(taskId, {
                revision: event.revision,
                kind: "remove",
              });
              frames.push(formatWorkCardSseFrame(event));
            }
            return frames;
          };

          snapshotEmitted = true;
          const initialDeltas = drainPending();
          const initialStream = Stream.fromIterable([snapshotFrame, ...initialDeltas]);
          if (closed) {
            return Stream.empty;
          }
          const liveStream = Stream.fromQueue(wakeQueue).pipe(
            Stream.map(() => drainPending()),
            Stream.flattenIterable,
          );
          const heartbeatStream = Stream.tick(Duration.millis(heartbeatMs)).pipe(
            Stream.drop(1),
            Stream.map(() => formatWorkCardSseFrame({ type: "heartbeat" })),
          );
          return Stream.concat(
            initialStream,
            liveStream.pipe(Stream.merge(heartbeatStream, { haltStrategy: "left" })),
          );
        }),
      ).pipe(Stream.scoped);
      return HttpServerResponse.stream(eventStream.pipe(Stream.encodeText), {
        contentType: "text/event-stream",
        headers: {
          "cache-control": "no-store, no-transform",
          "x-accel-buffering": "no",
        },
      });
    }
    if (!writing && segments.length === 3 && segments[2] === "proactive") {
      const targetThreadId = decodeURIComponent(segments[1] ?? "").trim();
      if (!targetThreadId) return failure("缺少对话标识。", 400);
      if (!service.proactiveNavigator) {
        return proactiveDegradedFailure("主动领航服务暂不可用。", "proactive_service_unavailable");
      }
      const pinnedLeader = service.leaders?.getLeaderByPinnedThreadSync(targetThreadId);
      let autonomyMode = pinnedLeader?.autonomyMode;
      if (!autonomyMode) {
        const autonomyRes = yield* service.proactiveNavigator
          .getDefaultAutonomyMode()
          .pipe(Effect.result);
        if (autonomyRes._tag === "Failure") {
          return proactiveDegradedFailure("主动领航状态读取失败，请稍后重试。", autonomyRes.failure.code);
        }
        autonomyMode = autonomyRes.success;
      }
      const url = new URL(request.url, "http://localhost");
      const rawJobsLimit = Number(url.searchParams.get("jobsLimit"));
      const rawJobsOffset = Number(url.searchParams.get("jobsOffset"));
      const jobsLimit =
        Number.isInteger(rawJobsLimit) && rawJobsLimit > 0 ? Math.min(200, rawJobsLimit) : 50;
      const jobsOffset =
        Number.isInteger(rawJobsOffset) && rawJobsOffset >= 0 ? rawJobsOffset : 0;
      const jobsRes = yield* service.proactiveNavigator
        .listSingleThreadJobs(targetThreadId, undefined, { limit: jobsLimit, offset: jobsOffset })
        .pipe(Effect.result);
      if (jobsRes._tag === "Failure") {
        return proactiveDegradedFailure("无法读取后台检查回执状态，请稍后重试。", jobsRes.failure.code);
      }
      const totalJobsRes = yield* service.proactiveNavigator
        .countSingleThreadJobs(targetThreadId)
        .pipe(Effect.result);
      if (totalJobsRes._tag === "Failure") {
        return proactiveDegradedFailure("无法读取后台检查回执总数，请稍后重试。", totalJobsRes.failure.code);
      }
      const pendingTodosRes = yield* service.proactiveNavigator
        .listPendingTodos({ sourceThreadId: targetThreadId })
        .pipe(Effect.result);
      if (pendingTodosRes._tag === "Failure") {
        return proactiveDegradedFailure("无法读取待处理主动待办状态，请稍后重试。", pendingTodosRes.failure.code);
      }
      let authorizedTodos = pendingTodosRes.success;
      if (service.leaders && authorizedTodos.some((todo) => todo.targetLeaderId !== null)) {
        const leadersRes = yield* service.leaders.listLeaders().pipe(Effect.result);
        if (leadersRes._tag === "Failure") {
          return proactiveDegradedFailure("无法校验领航员授权状态，请稍后重试。", "PROACTIVE_LEADER_STORE_READ_FAILED");
        }
        const activeLeaderIds = new Set(
          leadersRes.success
            .filter((leader) => leader.status !== "archived")
            .map((leader) => leader.id),
        );
        authorizedTodos = authorizedTodos.filter(
          (todo) => todo.targetLeaderId === null || activeLeaderIds.has(todo.targetLeaderId),
        );
      }
      const chainRes = yield* service.proactiveNavigator
        .getCausalChain(targetThreadId)
        .pipe(Effect.result);
      if (chainRes._tag === "Failure") {
        return proactiveDegradedFailure("无法读取主动领航因果链状态，请稍后重试。", chainRes.failure.code);
      }
      return response({
        threadId: targetThreadId,
        autonomyMode,
        jobs: jobsRes.success,
        totalJobsCount: totalJobsRes.success,
        hasMoreJobs: jobsOffset + jobsRes.success.length < totalJobsRes.success,
        pendingTodos: authorizedTodos,
        chain: chainRes.success,
      });
    }
    if (!writing && segments.length === 4 && segments[2] === "proactive" && segments[3] === "events") {
      const targetThreadId = decodeURIComponent(segments[1] ?? "").trim();
      if (!targetThreadId) return failure("缺少对话标识。", 400);
      if (!service.proactiveNavigator) {
        return proactiveDegradedFailure("主动领航服务暂不可用。", "proactive_service_unavailable");
      }
      const proactiveNav = service.proactiveNavigator;
      const heartbeatMs = Math.max(100, service.navigatorCardsHeartbeatMs ?? 15_000);
      const eventStream = Stream.unwrap(
        Effect.gen(function* () {
          const eventQueue = yield* Queue.unbounded<ProactiveThreadEvent>();
          yield* Effect.acquireRelease(
            Effect.sync(() =>
              proactiveNav.subscribeThreadEvents(targetThreadId, (evt) => {
                Queue.offerUnsafe(eventQueue, evt);
              }),
            ),
            (unsubscribe) =>
              Effect.sync(() => {
                unsubscribe();
              }),
          );
          const liveStream = Stream.fromQueue(eventQueue).pipe(
            Stream.map((evt) => `data: ${JSON.stringify(evt)}\n\n`),
          );
          const heartbeatStream = Stream.tick(Duration.millis(heartbeatMs)).pipe(
            Stream.drop(1),
            Stream.map(() => `data: ${JSON.stringify({ type: "heartbeat" })}\n\n`),
          );
          return liveStream.pipe(Stream.merge(heartbeatStream, { haltStrategy: "left" }));
        }),
      ).pipe(Stream.scoped);
      return HttpServerResponse.stream(eventStream.pipe(Stream.encodeText), {
        contentType: "text/event-stream",
        headers: {
          "cache-control": "no-store, no-transform",
          "x-accel-buffering": "no",
        },
      });
    }
    if (writing && request.method === "POST" && segments.length === 4 && segments[2] === "proactive" && segments[3] === "jobs") {
      const targetThreadId = decodeURIComponent(segments[1] ?? "").trim();
      if (!targetThreadId) return failure("缺少对话标识。", 400);
      if (!service.proactiveNavigator) {
        return proactiveDegradedFailure("主动领航服务暂不可用。", "proactive_service_unavailable");
      }
      const body = yield* request.json.pipe(
        Effect.provideService(HttpServerRequest.MaxBodySize, ByteSize.kibibytes(32)),
        Effect.option,
      );
      const params = Option.isSome(body) && isRecord(body.value) ? body.value : {};
      const initiatingMessageId = typeof params.initiatingMessageId === "string" ? params.initiatingMessageId.trim() : "";
      const producerId = typeof params.producerId === "string" ? params.producerId.trim() : "";
      const completionCredential = typeof params.completionCredential === "string" ? params.completionCredential : "";
      const title = typeof params.title === "string" ? params.title.trim() : "";
      const deadlineAt = typeof params.deadlineAt === "number" && Number.isFinite(params.deadlineAt) ? params.deadlineAt : Date.now() + 30 * 60 * 1000;
      const scope = isRecord(params.scope) ? params.scope : {};
      const regRes = yield* service.proactiveNavigator
        .registerSingleThreadJob({
          ...(typeof params.jobId === "string" && params.jobId.trim() ? { jobId: params.jobId.trim() } : {}),
          sourceThreadId: targetThreadId,
          initiatingMessageId,
          ...(typeof params.initiatingTurnId === "string" ? { initiatingTurnId: params.initiatingTurnId } : {}),
          ...(typeof params.projectId === "string" ? { projectId: params.projectId } : {}),
          ...(typeof params.workspaceRoot === "string" ? { workspaceRoot: params.workspaceRoot } : {}),
          ...(typeof params.workspaceSnapshotVersion === "string" ? { workspaceSnapshotVersion: params.workspaceSnapshotVersion } : {}),
          scope,
          producerId,
          completionCredential,
          title,
          deadlineAt,
        })
        .pipe(Effect.result);
      if (regRes._tag === "Failure") {
        if (isProactiveStateUnavailableCode(regRes.failure.code)) {
          return proactiveDegradedFailure(regRes.failure.message, regRes.failure.code);
        }
        const status = regRes.failure.code === "JOB_ID_CONFLICT" ? 409 : 400;
        return failure(regRes.failure.message, status, regRes.failure.code);
      }
      return response({ job: regRes.success });
    }
    if (
      writing &&
      request.method === "POST" &&
      segments.length === 6 &&
      segments[2] === "proactive" &&
      segments[3] === "jobs" &&
      segments[5] === "complete"
    ) {
      const targetThreadId = decodeURIComponent(segments[1] ?? "").trim();
      const jobId = decodeURIComponent(segments[4] ?? "").trim();
      if (!targetThreadId || !jobId) return failure("缺少对话或作业标识。", 400);
      if (!service.proactiveNavigator) {
        return proactiveDegradedFailure("主动领航服务暂不可用。", "proactive_service_unavailable");
      }
      const body = yield* request.json.pipe(
        Effect.provideService(HttpServerRequest.MaxBodySize, ByteSize.kibibytes(64)),
        Effect.option,
      );
      const params = Option.isSome(body) && isRecord(body.value) ? body.value : {};
      const producerId = typeof params.producerId === "string" ? params.producerId.trim() : "";
      const completionCredential = typeof params.completionCredential === "string" ? params.completionCredential : "";
      const resultVersion = typeof params.resultVersion === "number" ? params.resultVersion : 0;
      const rawStatus = typeof params.resultStatus === "string" ? params.resultStatus : "unknown";
      const resultStatus: ProactiveJobResultStatus =
        rawStatus === "passed" ||
        rawStatus === "failed" ||
        rawStatus === "cancelled" ||
        rawStatus === "expired"
          ? rawStatus
          : "unknown";
      const existingJobRes = yield* service.proactiveNavigator
        .getSingleThreadJob(jobId)
        .pipe(Effect.result);
      if (existingJobRes._tag === "Failure") {
        return proactiveDegradedFailure("无法读取后台作业登记状态，请稍后重试。", existingJobRes.failure.code);
      }
      if (!existingJobRes.success) {
        return failure(`Job ${jobId} is not registered.`, 404, "UNREGISTERED_JOB");
      }
      if (existingJobRes.success.sourceThreadId !== targetThreadId) {
        return failure("作业不属于当前对话。", 403, "JOB_THREAD_MISMATCH");
      }
      const trueSourceThreadId = existingJobRes.success.sourceThreadId;
      const pinnedLeader = service.leaders?.getLeaderByPinnedThreadSync(trueSourceThreadId);
      let autonomyMode = pinnedLeader?.autonomyMode;
      if (!autonomyMode) {
        const autonomyRes = yield* service.proactiveNavigator
          .getDefaultAutonomyMode()
          .pipe(Effect.result);
        if (autonomyRes._tag === "Failure") {
          return proactiveDegradedFailure("主动领航状态读取失败，请稍后重试。", autonomyRes.failure.code);
        }
        autonomyMode = autonomyRes.success;
      }
      const compRes = yield* service.proactiveNavigator
        .recordSingleThreadJobCompletion({
          jobId,
          expectedSourceThreadId: targetThreadId,
          producerId,
          completionCredential,
          resultVersion,
          resultStatus,
          ...(isRecord(params.verifiedPassEvidence)
            ? { verifiedPassEvidence: params.verifiedPassEvidence as unknown as VerifiedPassEvidence }
            : {}),
          ...(Array.isArray(params.failedItems)
            ? { failedItems: params.failedItems as unknown as readonly JobFailedItem[] }
            : {}),
          ...(Array.isArray(params.evidenceEntries)
            ? { evidenceEntries: params.evidenceEntries as unknown as readonly JobEvidenceEntry[] }
            : {}),
          ...(isRecord(params.nextAction)
            ? { nextAction: params.nextAction as unknown as JobNextAction }
            : {}),
          ...(typeof params.summary === "string" ? { summary: params.summary } : {}),
          ...(typeof params.currentWorkspaceSnapshotVersion === "string"
            ? { currentWorkspaceSnapshotVersion: params.currentWorkspaceSnapshotVersion }
            : {}),
          needsInterpretation: params.needsInterpretation === true,
          autonomyMode,
        })
        .pipe(Effect.result);
      if (compRes._tag === "Failure") {
        const code = compRes.failure.code;
        if (isProactiveStateUnavailableCode(code)) {
          return proactiveDegradedFailure(compRes.failure.message, code);
        }
        const status =
          code === "UNREGISTERED_JOB"
            ? 404
            : code === "INVALID_PRODUCER" ||
                code === "INVALID_COMPLETION_CREDENTIAL" ||
                code === "JOB_THREAD_MISMATCH"
              ? 403
              : code === "PAYLOAD_COLLISION"
                ? 409
                : 400;
        return failure(compRes.failure.message, status, code);
      }
      return response(compRes.success);
    }
    if (writing && request.method === "POST" && segments.length === 4 && segments[2] === "proactive" && segments[3] === "stop") {
      const targetThreadId = decodeURIComponent(segments[1] ?? "").trim();
      if (!targetThreadId) return failure("缺少对话标识。", 400);
      if (!service.proactiveNavigator) {
        return proactiveDegradedFailure("主动领航服务暂不可用。", "proactive_service_unavailable");
      }
      const stopped = yield* service.proactiveNavigator
        .recordCausalStop({ sourceThreadId: targetThreadId })
        .pipe(Effect.result);
      if (stopped._tag === "Failure") {
        if (isProactiveStateUnavailableCode(stopped.failure.code)) {
          return proactiveDegradedFailure(stopped.failure.message, stopped.failure.code);
        }
        return failure(stopped.failure.message, 500, stopped.failure.code);
      }
      return response({ stopped: true, ...stopped.success });
    }
    if (!writing && segments.length === 3 && segments[2] === "navigator-cards") {
      const targetThreadId = decodeURIComponent(segments[1] ?? "");
      if (!targetThreadId) return failure("缺少对话标识。", 400);
      const mentions = service.mentions
        ? yield* service.mentions.listForOriginThread(targetThreadId).pipe(Effect.orElseSucceed(() => []))
        : [];
      const rawReceipts = service.leaderMemories
        ? yield* service.leaderMemories.listThreadReceipts(targetThreadId).pipe(Effect.orElseSucceed(() => []))
        : [];
      const memoryReceipts = rawReceipts.map((entry) => {
        const ownerLeader = service.leaders?.getLeaderSync(entry.leaderId);
        return {
          ...entry,
          leaderName: ownerLeader?.name ?? entry.leaderId,
          leaderAvatar: ownerLeader?.avatar ?? "",
        };
      });
      const tasks = service.taskProjection
        ? yield* service.taskProjection
            .listWorkCardsForOriginThread(targetThreadId)
            .pipe(Effect.orElseSucceed(() => [] as readonly WorkCard[]))
        : [];
      return response({ mentions, memoryReceipts, tasks });
    }
    return failure("找不到对应的对话操作。", 404);
  }

  if (isLeaderPath) {
    if (!service.leaders) return failure("领航员服务暂不可用。", 503);
    const segments = rawPath.split("/").filter(Boolean);
    const body = writing && request.method !== "DELETE"
      ? yield* request.json.pipe(
          Effect.provideService(HttpServerRequest.MaxBodySize, ByteSize.kibibytes(80)),
          Effect.option,
        )
      : Option.some({} as unknown);
    const params = Option.isSome(body) && isRecord(body.value) ? body.value : {};

    if (segments.length === 2 && segments[1] === "primary") {
      if (!writing) {
        const primaryLeaderId = yield* service.leaders.getPrimaryLeaderId();
        const leader = primaryLeaderId ? yield* service.leaders.getLeader(primaryLeaderId) : undefined;
        const activeLeader = leader && leader.status !== "archived" ? leader : null;
        return response({
          primaryLeaderId: activeLeader ? activeLeader.id : null,
          leader: activeLeader,
          onboardingRequired: activeLeader === null,
        });
      }
      if (request.method === "POST") {
        const clientRequestId =
          typeof params.clientRequestId === "string" ? params.clientRequestId.trim() : "";
        if (!clientRequestId) {
          return failure("缺少有效的请求标识。", 400, "INVALID_PRIMARY_REQUEST");
        }
        const name = typeof params.name === "string" ? params.name.trim() : "";
        if (!name) {
          return failure("请填写总主管名字。", 400, "INVALID_LEADER_NAME");
        }
        const rawRoleText = typeof params.role === "string" ? params.role : undefined;
        if (rawRoleText !== undefined && Buffer.byteLength(rawRoleText, "utf8") > MAX_COMPANION_FILE_BYTES) {
          return failure("角色说明不能超过 64 KiB。", 400);
        }
        const resolvedPrimaryRoleRes = yield* resolveInitialPrimaryLeaderRole(service, rawRoleText);
        if (!resolvedPrimaryRoleRes.ok) {
          return failure(
            resolvedPrimaryRoleRes.message,
            resolvedPrimaryRoleRes.status,
            resolvedPrimaryRoleRes.code,
          );
        }
        const parsedProject = parseOptionalDefaultProjectId(params.defaultProjectId);
        if (!parsedProject.ok) {
          return failure(parsedProject.error, 400);
        }
        let requestedModelSelection: ModelSelection | null = null;
        if (params.modelSelection !== undefined && params.modelSelection !== null) {
          const decodedSelection = decodeOptionalModelSelection(params.modelSelection);
          if (Option.isNone(decodedSelection)) {
            return failure("无效的模型选择。", 400, "INVALID_MODEL_SELECTION");
          }
          requestedModelSelection = decodedSelection.value;
        }
        const created = yield* service.leaders
          .createPrimaryLeader({
            clientRequestId,
            name,
            ...(typeof params.avatar === "string" ? { avatar: params.avatar } : {}),
            role: resolvedPrimaryRoleRes.role,
            ...(parsedProject.present ? { defaultProjectId: parsedProject.value } : {}),
          })
          .pipe(Effect.mapError((cause) => imError(cause)), Effect.result);
        if (created._tag === "Failure") {
          const code = created.failure.code;
          const status = code === "PRIMARY_LEADER_ALREADY_EXISTS" ? 409 : 400;
          return failure(created.failure.message, status, code);
        }
        if (
          created.success.created &&
          service.memory &&
          resolvedPrimaryRoleRes.writeRoleFile &&
          resolvedPrimaryRoleRes.role.length > 0
        ) {
          yield* tryWork(() =>
            service.memory!.write(
              "role",
              resolvedPrimaryRoleRes.role,
              undefined,
              created.success.leader.id,
            ),
          ).pipe(Effect.ignore);
        }
        const primaryLaunchDefaults = yield* resolvePrimaryLeaderLaunchDefaults(
          service,
          created.success.leader,
          requestedModelSelection,
        );
        const threadOutcome = yield* ensureLeaderDesktopThread(
          service,
          created.success.leader.id,
          false,
          `primary:${clientRequestId}`,
          primaryLaunchDefaults,
        ).pipe(Effect.mapError((cause) => imError(cause)), Effect.result);
        if (threadOutcome._tag === "Failure") {
          return failure(threadOutcome.failure.message, 503, threadOutcome.failure.code);
        }
        return response({
          primaryLeaderId: created.success.primaryLeaderId,
          leader: threadOutcome.success.leader,
          threadId: threadOutcome.success.threadId,
        });
      }
      if (request.method === "PATCH") {
        const nextPrimaryLeaderId =
          typeof params.primaryLeaderId === "string" ? params.primaryLeaderId.trim() : "";
        if (!nextPrimaryLeaderId) {
          return failure("请指定有效的总主管标识。", 400, "INVALID_PRIMARY_LEADER");
        }
        const updated = yield* service.leaders
          .setPrimaryLeader(nextPrimaryLeaderId)
          .pipe(Effect.mapError((cause) => imError(cause)), Effect.result);
        if (updated._tag === "Failure") {
          const status = updated.failure.code === "LEADER_NOT_FOUND" ? 404 : 400;
          return failure(updated.failure.message, status, updated.failure.code);
        }
        return response({
          primaryLeaderId: updated.success.primaryLeaderId,
          leader: updated.success.leader,
        });
      }
      return failure("找不到对应的总主管操作。", 405);
    }

    if (writing && segments.length === 2 && segments[1] === "promote-thread") {
      if (!service.orchestrator) return failure("对话编排服务暂不可用。", 503);
      const threadIdStr = typeof params.threadId === "string" ? params.threadId.trim() : "";
      if (!threadIdStr) return failure("缺少要转为领航员的对话标识。", 400);
      if (service.leaders.isProtectedThreadSync(threadIdStr) || isImThread(threadIdStr)) {
        return failure("受保护的远程 IM 对话不可转为桌面领航员。", 409);
      }
      if (service.taskQueue?.getTaskBindingByThreadSync(threadIdStr)) {
        return failure("工作线程不可转为领航员。", 409);
      }
      const existingOwner = yield* service.leaders.getLeaderByPinnedThread(threadIdStr);
      if (existingOwner) {
        return failure("该对话已经是领航员的专属对话。", 409);
      }
      const targetThreadId = ThreadId.make(threadIdStr);
      const shell = yield* service.orchestrator
        .getThreadShell(targetThreadId)
        .pipe(Effect.orElseSucceed(() => null));
      if (!shell || shell.deletedAt !== null || shell.archivedAt !== null) {
        return failure("找不到目标对话或该对话已归档。", 404);
      }
      const activeRuns = yield* service.orchestrator
        .getThreadRecords(targetThreadId, ["runs"], { runStatuses: activeStatuses })
        .pipe(Effect.orElseSucceed(() => ({ runs: [] })));
      if (activeRuns.runs.length > 0) {
        return failure("对话正在运行中，请等待当前回合结束或停止后再转为领航员。", 409);
      }
      const roleText = typeof params.role === "string" ? params.role : undefined;
      if (roleText !== undefined && Buffer.byteLength(roleText, "utf8") > MAX_COMPANION_FILE_BYTES) {
        return failure("角色说明不能超过 64 KiB。", 400);
      }
      const parsedPromoteProject = parseOptionalDefaultProjectId(params.defaultProjectId);
      if (!parsedPromoteProject.ok) {
        return failure(parsedPromoteProject.error, 400);
      }
      const awarenessScope: AwarenessScope = isRecord(params.awarenessScope)
        ? {
            kind:
              params.awarenessScope.kind === "none" ||
              params.awarenessScope.kind === "projects" ||
              params.awarenessScope.kind === "all_local"
                ? params.awarenessScope.kind
                : "all_local",
            projectIds: Array.isArray(params.awarenessScope.projectIds)
              ? params.awarenessScope.projectIds.filter((id): id is string => typeof id === "string")
              : [],
          }
        : { kind: "all_local", projectIds: [] };
      const name =
        typeof params.name === "string" && params.name.trim().length > 0
          ? params.name.trim()
          : shell.title.trim() || "新领航员";
      const newLeaderId = `leader-${randomUUID().slice(0, 8)}`;
      if (service.memory && roleText) {
        const writeRole = yield* tryWork(() => service.memory!.write("role", roleText, undefined, newLeaderId)).pipe(
          Effect.result,
        );
        if (writeRole._tag === "Failure") {
          return failure(writeRole.failure.message, 400);
        }
      }
      const created = yield* service.leaders
        .createLeader({
          id: newLeaderId,
          name,
          ...(typeof params.avatar === "string" ? { avatar: params.avatar } : {}),
          ...(roleText !== undefined ? { role: roleText } : {}),
          pinnedThreadId: threadIdStr,
          ...(parsedPromoteProject.present ? { defaultProjectId: parsedPromoteProject.value } : {}),
          awarenessScope,
        })
        .pipe(Effect.mapError((cause) => imError(cause)), Effect.result);
      if (created._tag === "Failure") {
        const status = created.failure.code === "THREAD_ALREADY_NAVIGATOR" ? 409 : 400;
        return failure(created.failure.message, status);
      }
      if (created.success.name !== shell.title) {
        yield* service.orchestrator
          .dispatch({
            type: "thread.metadata.update",
            commandId: CommandId.make(`leader-promote:${created.success.id}:${Date.now()}:${randomUUID().slice(0, 6)}`),
            threadId: targetThreadId,
            title: created.success.name,
          })
          .pipe(Effect.ignore);
      }
      return response({ leader: created.success, threadId: threadIdStr });
    }

    if (!writing && segments.length === 1) {
      if (!service.proactiveNavigator) {
        return proactiveDegradedFailure("主动领航服务暂不可用。", "proactive_service_unavailable");
      }
      const leadersRes = yield* service.leaders.listLeaders().pipe(Effect.result);
      if (leadersRes._tag === "Failure") {
        return proactiveDegradedFailure("无法读取领航员状态，请稍后重试。", "PROACTIVE_LEADER_STORE_READ_FAILED");
      }
      const leaders = leadersRes.success;
      const itemsRes = yield* Effect.forEach(leaders, (leader) =>
        fetchLeaderOverview(service, leader.id).pipe(
          Effect.map((overview) => {
            const nonApprovalNeedsYouThreadIds = new Set(
              overview.needsYou.threads
                .filter(
                  (t) =>
                    t.pendingApprovalCount === 0 &&
                    (t.phase === "waiting_for_approval" || t.phase === "waiting_for_input" || t.phase === "failed"),
                )
                .map((t) => t.threadId),
            );
            const blockedTaskIds = new Set(
              overview.tasks.filter((task) => task.status === "blocked").map((task) => task.id),
            );
            const approvalRequestIds = new Set(overview.approvals.map((item) => item.id));
            const dedupCount = deduplicateNeedsYouCount({
              pendingTodos: overview.proactiveTodos,
              existingApprovalsCount: overview.approvals.length,
              existingApprovalRequestIds: approvalRequestIds,
              existingPausedPendingCount: overview.pausedPending.length,
              existingNonApprovalNeedsYouThreadIds: nonApprovalNeedsYouThreadIds,
              existingBlockedTaskIds: blockedTaskIds,
            });
            return {
              leader: overview.leader,
              bindings: overview.bindings,
              boundPlatforms: overview.boundPlatforms,
              connections: overview.connections,
              needsYouCount: dedupCount.total,
              startingCount: overview.needsYou.startingCount,
              runningCount: overview.needsYou.runningCount + overview.taskCounts.inProgressCount,
              waitingCount: overview.needsYou.waitingCount + overview.taskCounts.blockedCount,
              failedCount: overview.needsYou.failedCount,
              completedCount: overview.needsYou.completedCount,
              latestCompletedKey: overview.needsYou.latestCompletedKey,
              latestCompletedAtMs: overview.needsYou.latestCompletedAtMs,
              pendingApprovalCount: overview.approvals.length,
              pausedPendingCount: overview.pausedPending.length,
              taskCounts: overview.taskCounts,
              hasInstructionUpdate: false,
            };
          }),
        ),
      ).pipe(Effect.mapError((cause) => imError(cause)), Effect.result);
      if (itemsRes._tag === "Failure") {
        if (isProactiveStateUnavailableCode(itemsRes.failure.code)) {
          return proactiveDegradedFailure(itemsRes.failure.message, itemsRes.failure.code);
        }
        return failure(itemsRes.failure.message, 400, itemsRes.failure.code);
      }
      return response({ leaders: itemsRes.success });
    }

    if (writing && segments.length === 1) {
      const name = typeof params.name === "string" ? params.name : "";
      if (!name.trim()) return failure("请填写领航员名字。", 400);
      const roleText = typeof params.role === "string" ? params.role : undefined;
      if (roleText !== undefined && Buffer.byteLength(roleText, "utf8") > MAX_COMPANION_FILE_BYTES) {
        return failure("角色说明不能超过 64 KiB。", 400);
      }
      const parsedCreateProject = parseOptionalDefaultProjectId(params.defaultProjectId);
      if (!parsedCreateProject.ok) {
        return failure(parsedCreateProject.error, 400);
      }
      const awarenessScope = isRecord(params.awarenessScope)
        ? ({
            kind:
              params.awarenessScope.kind === "none" ||
              params.awarenessScope.kind === "projects" ||
              params.awarenessScope.kind === "all_local"
                ? params.awarenessScope.kind
                : "all_local",
            projectIds: Array.isArray(params.awarenessScope.projectIds)
              ? params.awarenessScope.projectIds.filter((id): id is string => typeof id === "string")
              : [],
          } satisfies AwarenessScope)
        : undefined;
      const imPolicy = isRecord(params.imPolicy) ? sanitizeImDelegationPolicy(params.imPolicy) : undefined;
      const existingPrimaryId = yield* service.leaders.getPrimaryLeaderId();
      const existingActiveLeaders = existingPrimaryId ? [] : yield* service.leaders.listLeaders();
      if (!existingPrimaryId && existingActiveLeaders.length === 0) {
        const primaryRequestId =
          typeof params.clientRequestId === "string" && params.clientRequestId.trim().length > 0
            ? params.clientRequestId.trim()
            : `leaders-post:${randomUUID()}`;
        const resolvedPrimaryRoleRes = yield* resolveInitialPrimaryLeaderRole(service, roleText);
        if (!resolvedPrimaryRoleRes.ok) {
          return failure(
            resolvedPrimaryRoleRes.message,
            resolvedPrimaryRoleRes.status,
            resolvedPrimaryRoleRes.code,
          );
        }
        const primaryCreated = yield* service.leaders
          .createPrimaryLeader({
            clientRequestId: primaryRequestId,
            name,
            ...(typeof params.avatar === "string" ? { avatar: params.avatar } : {}),
            role: resolvedPrimaryRoleRes.role,
            ...(parsedCreateProject.present ? { defaultProjectId: parsedCreateProject.value } : {}),
            ...(awarenessScope ? { awarenessScope } : {}),
            ...(imPolicy ? { imPolicy } : {}),
          })
          .pipe(Effect.mapError((cause) => imError(cause)), Effect.result);
        if (primaryCreated._tag === "Success") {
          if (
            primaryCreated.success.created &&
            service.memory &&
            resolvedPrimaryRoleRes.writeRoleFile &&
            resolvedPrimaryRoleRes.role.length > 0
          ) {
            yield* tryWork(() =>
              service.memory!.write(
                "role",
                resolvedPrimaryRoleRes.role,
                undefined,
                primaryCreated.success.leader.id,
              ),
            ).pipe(Effect.ignore);
          }
          return response({
            leader: primaryCreated.success.leader,
            primaryLeaderId: primaryCreated.success.primaryLeaderId,
          });
        }
        if (primaryCreated.failure.code !== "PRIMARY_LEADER_ALREADY_EXISTS") {
          return failure(primaryCreated.failure.message, 400, primaryCreated.failure.code);
        }
      }
      const newLeaderId = `leader-${randomUUID().slice(0, 8)}`;
      if (service.memory && roleText) {
        const writeRole = yield* tryWork(() => service.memory!.write("role", roleText, undefined, newLeaderId)).pipe(
          Effect.result,
        );
        if (writeRole._tag === "Failure") {
          return failure(writeRole.failure.message, 400);
        }
      }
      const created = yield* service.leaders
        .createLeader({
          id: newLeaderId,
          name,
          ...(typeof params.avatar === "string" ? { avatar: params.avatar } : {}),
          ...(roleText !== undefined ? { role: roleText } : {}),
          ...(parsedCreateProject.present ? { defaultProjectId: parsedCreateProject.value } : {}),
          ...(awarenessScope ? { awarenessScope } : {}),
          ...(imPolicy ? { imPolicy } : {}),
        })
        .pipe(Effect.mapError((cause) => imError(cause)), Effect.result);
      if (created._tag === "Failure") {
        return failure(created.failure.message, 400);
      }
      return response({ leader: created.success });
    }

    const leaderId = segments[1] ?? DEFAULT_LEADER_ID;
    const subAction = segments[2] ?? "overview";

    if (!writing && subAction === "overview") {
      return yield* fetchLeaderOverview(service, leaderId).pipe(
        Effect.mapError((cause) => imError(cause)),
        Effect.match({
          onSuccess: (val) => response(val),
          onFailure: (err) =>
            isProactiveStateUnavailableCode(err.code)
              ? proactiveDegradedFailure(err.message, err.code)
              : failure(err.message, err.code === "LEADER_NOT_FOUND" ? 404 : 400, err.code),
        }),
      );
    }

    if (!writing && subAction === "diagnostics") {
      return yield* fetchLeaderOverview(service, leaderId).pipe(
        Effect.map((overview) => {
          const payload = {
            generatedAt: new Date().toISOString(),
            leader: {
              id: overview.leader.id,
              name: overview.leader.name,
              status: overview.leader.status,
              awarenessScope: overview.leader.awarenessScope,
              imPolicy: overview.leader.imPolicy,
            },
            connections: overview.connections.map((conn) =>
              isRecord(conn)
                ? {
                    id: conn.id,
                    platform: conn.platform,
                    lifecycleState: conn.lifecycleState,
                    state: conn.state,
                    stateDetail: conn.stateDetail,
                    paused: conn.paused,
                    leaderPaused: conn.leaderPaused,
                  }
                : conn,
            ),
            needsYou: {
              needsYouCount: overview.needsYou.needsYouCount,
              runningCount: overview.needsYou.runningCount,
              pendingApprovalCount: overview.needsYou.pendingApprovalCount,
              pausedPendingCount: overview.pausedPending.length,
            },
          };
          return response({ text: redactDiagnosticText(JSON.stringify(payload, null, 2)) });
        }),
        Effect.catch((err) => {
          const normalized = imError(err);
          return Effect.succeed(
            isProactiveStateUnavailableCode(normalized.code)
              ? proactiveDegradedFailure(normalized.message, normalized.code)
              : failure(normalized.message, normalized.code === "LEADER_NOT_FOUND" ? 404 : 400, normalized.code),
          );
        }),
      );
    }

    if (writing && subAction === "open-thread") {
      return yield* ensureLeaderDesktopThread(service, leaderId, false).pipe(
        Effect.match({ onSuccess: (val) => response(val), onFailure: (err) => failure(err.message, 400) }),
      );
    }

    if (writing && subAction === "reset-session") {
      return yield* ensureLeaderDesktopThread(service, leaderId, true).pipe(
        Effect.match({ onSuccess: (val) => response(val), onFailure: (err) => failure(err.message, 400) }),
      );
    }

    if (writing && subAction === "archive") {
      if (leaderId === DEFAULT_LEADER_ID) {
        return failure("默认领航员不可归档。", 400);
      }
      const rebindToLeaderId =
        typeof params.rebindToLeaderId === "string" && params.rebindToLeaderId.trim().length > 0
          ? params.rebindToLeaderId.trim()
          : undefined;
      return yield* withLeaderLocks(
        service,
        rebindToLeaderId ? [leaderId, rebindToLeaderId] : [leaderId],
        Effect.gen(function* () {
          const leadersStore = service.leaders!;
          const existingTarget = yield* leadersStore.getLeader(leaderId);
          if (!existingTarget || existingTarget.status === "archived") {
            return failure("找不到对应的领航员。", 404);
          }
          const currentPrimaryId = yield* leadersStore.getPrimaryLeaderId();
          if (currentPrimaryId === existingTarget.id) {
            return failure("当前总主管不可直接归档，请先指定新的总主管后再归档。", 409, "PRIMARY_LEADER_ARCHIVE_FORBIDDEN");
          }
          const hasActiveWork = yield* leadersStore.hasActiveWorkTasks(existingTarget.id);
          if (hasActiveWork) {
            return failure(
              "该领航员仍有进行中或等待中的工作线程，请先停止或等待完成后再归档。",
              409,
              "LEADER_HAS_ACTIVE_WORK_TASKS",
            );
          }
          if (!service.host?.available) {
            return failure("远程连接服务离线，无法确认暂停积压队列是否已清空，暂不可归档。", 503);
          }
          const checkEmptyPausedQueue = Effect.gen(function* () {
            const pausedRes = yield* call(service.host!, "paused.list", { leaderId: existingTarget.id }).pipe(
              Effect.result,
            );
            if (
              pausedRes._tag === "Failure" ||
              !isRecord(pausedRes.success) ||
              !Array.isArray(pausedRes.success.items) ||
              typeof pausedRes.success.heldCount !== "number"
            ) {
              return { ok: false as const, status: 503, message: "无法确认暂停积压与待审批消息状态，请稍后再尝试归档。" };
            }
            if (pausedRes.success.items.length > 0 || pausedRes.success.heldCount > 0) {
              return {
                ok: false as const,
                status: 409,
                message: "该领航员仍有暂停积压或待审批入站消息，请先在 Needs You / 访问审批中处理后再归档。",
              };
            }
            return { ok: true as const };
          });

          const preQueueCheck = yield* checkEmptyPausedQueue;
          if (!preQueueCheck.ok) {
            return failure(preQueueCheck.message, preQueueCheck.status);
          }

          const listedRes = yield* call(service.host, "connections.list", {}).pipe(Effect.result);
          if (listedRes._tag === "Failure" || !isRecord(listedRes.success) || !Array.isArray(listedRes.success.connections)) {
            return failure("无法确认远程连接归属状态，请稍后再尝试归档。", 503);
          }
          const liveBridgeConns = listedRes.success.connections.filter(
            (c): c is Record<string, unknown> & { readonly id: string } => isRecord(c) && typeof c.id === "string",
          );
          const liveBridgeConnIds = new Set(liveBridgeConns.map((c) => c.id));
          const bridgePointingAtTarget = liveBridgeConns
            .filter((c) => c.leaderId === existingTarget.id)
            .map((c) => c.id);

          const allActiveBindings = yield* leadersStore.listBindings(leaderId);
          for (const binding of allActiveBindings) {
            if (!liveBridgeConnIds.has(binding.connectionId)) {
              service.pendingBindingSyncs?.delete(binding.connectionId);
              yield* leadersStore.deactivateBindingOnDisconnect(binding.connectionId).pipe(Effect.ignore);
            }
          }
          const activeBindings = allActiveBindings.filter((binding) => liveBridgeConnIds.has(binding.connectionId));
          if (activeBindings.length > 0) {
            if (!rebindToLeaderId) {
              return failure("该领航员仍绑定着远程连接，请先换绑或指定接管领航员后再归档。", 409);
            }
            if (rebindToLeaderId === leaderId) {
              return failure("目标领航员不能与待归档领航员相同。", 400);
            }
            const targetLeader = yield* leadersStore.getLeader(rebindToLeaderId);
            if (!targetLeader || targetLeader.status === "archived") {
              return failure("目标领航员不存在或已归档。", 400);
            }
          }

          const liveConnById = new Map(liveBridgeConns.map((c) => [c.id, c]));
          const reboundBindings = [];
          for (const binding of activeBindings) {
            const liveConn = liveConnById.get(binding.connectionId);
            const connPlatform = sanitizeBindingPlatform(liveConn?.platform) ?? undefined;
            const connClaimed = liveConn ? isConnectionClaimed(liveConn) : undefined;
            const nextBinding = yield* leadersStore.rebindConnection(
              binding.connectionId,
              rebindToLeaderId!,
              connPlatform,
              connClaimed,
            );
            if (!nextBinding) {
              return failure("目标领航员不存在或已归档。", 400);
            }
            recordBindingEpoch(service, nextBinding.connectionId, nextBinding.epoch);
            reboundBindings.push(nextBinding);
          }

          const detachIds = new Set<string>([
            ...reboundBindings.map((b) => b.connectionId).filter((id) => liveBridgeConnIds.has(id)),
            ...bridgePointingAtTarget,
            ...liveBridgeConns.map((c) => c.id),
          ]);
          for (const connId of detachIds) {
            const liveConn = liveConnById.get(connId);
            const connPlatform = sanitizeBindingPlatform(liveConn?.platform) ?? undefined;
            const connClaimed = liveConn ? isConnectionClaimed(liveConn) : false;
            const currentBinding =
              (yield* leadersStore.activeBindingForConnection(connId)) ??
              (yield* leadersStore
                .ensureBinding(connId, undefined, connPlatform, connClaimed)
                .pipe(Effect.orElseSucceed(() => undefined)));
            if (!currentBinding) continue;
            recordBindingEpoch(service, currentBinding.connectionId, currentBinding.epoch);
            if (currentBinding.leaderId === existingTarget.id) {
              return failure("该领航员仍绑定着远程连接，请先换绑或指定接管领航员后再归档。", 409);
            }
            const ownerLeader = yield* leadersStore.getLeader(currentBinding.leaderId);
            if (!ownerLeader) {
              return failure("目标领航员不存在或已归档。", 503);
            }
            const { synced } = yield* trySyncLeaderBindingsToBridge(service, ownerLeader, [currentBinding]);
            if (!synced) {
              return failure("远程桥接尚未确认连接换绑完成，请稍后重试归档以避免暂停消息滞留。", 503);
            }
          }

          const verifyListedRes = yield* call(service.host, "connections.list", {}).pipe(Effect.result);
          if (
            verifyListedRes._tag === "Failure" ||
            !isRecord(verifyListedRes.success) ||
            !Array.isArray(verifyListedRes.success.connections)
          ) {
            return failure("无法确认远程连接归属状态，请稍后再尝试归档。", 503);
          }
          if (
            verifyListedRes.success.connections.some(
              (c) => isRecord(c) && c.leaderId === existingTarget.id,
            )
          ) {
            return failure("远程桥接仍有连接指向待归档领航员，请稍后重试归档。", 503);
          }

          const postQueueCheck = yield* checkEmptyPausedQueue;
          if (!postQueueCheck.ok) {
            return failure(postQueueCheck.message, postQueueCheck.status);
          }

          const archived = yield* leadersStore
            .archiveLeader(leaderId, undefined, {
              ...(service.proactiveNavigator
                ? {
                    onArchivedInTxn: (archivedId) =>
                      service.proactiveNavigator!
                        .revokeTodosForLeaderInTxn(archivedId)
                        .pipe(Effect.asVoid),
                  }
                : {}),
            })
            .pipe(Effect.mapError((cause) => imError(cause)), Effect.result);
          if (archived._tag === "Failure") {
            if (isProactiveStateUnavailableCode(archived.failure.code)) {
              return proactiveDegradedFailure(archived.failure.message, archived.failure.code);
            }
            const status =
              archived.failure.code === "LEADER_HAS_ACTIVE_BINDINGS" ||
              archived.failure.code === "PRIMARY_LEADER_ARCHIVE_FORBIDDEN" ||
              archived.failure.code === "LEADER_HAS_ACTIVE_WORK_TASKS"
                ? 409
                : 400;
            return failure(archived.failure.message, status, archived.failure.code);
          }
          if (!archived.success) {
            return failure("找不到对应的领航员。", 404);
          }
          return response({ leader: archived.success.leader, reboundBindings, syncPending: false });
        }),
      );
    }

    if (writing && ((request.method === "PATCH" && segments.length === 2) || subAction === "update")) {
      if (params.name !== undefined && (typeof params.name !== "string" || params.name.trim().length === 0)) {
        return failure("领航员名字不能为空。", 400);
      }
      const roleText = typeof params.role === "string" ? params.role : undefined;
      if (roleText !== undefined && Buffer.byteLength(roleText, "utf8") > MAX_COMPANION_FILE_BYTES) {
        return failure("角色说明不能超过 64 KiB。", 400);
      }
      const parsedUpdateProject = parseOptionalDefaultProjectId(params.defaultProjectId);
      if (!parsedUpdateProject.ok) {
        return failure(parsedUpdateProject.error, 400);
      }
      return yield* withLeaderLock(
        service,
        leaderId,
        Effect.gen(function* () {
          const leadersStore = service.leaders!;
          const existing = yield* leadersStore.getLeader(leaderId);
          if (!existing || existing.status === "archived") return failure("找不到对应的领航员。", 404);
          const awarenessScope = isRecord(params.awarenessScope)
            ? ({
                kind:
                  params.awarenessScope.kind === "none" ||
                  params.awarenessScope.kind === "projects" ||
                  params.awarenessScope.kind === "all_local"
                    ? params.awarenessScope.kind
                    : "all_local",
                projectIds: Array.isArray(params.awarenessScope.projectIds)
                  ? params.awarenessScope.projectIds.filter((id): id is string => typeof id === "string")
                  : [],
              } satisfies AwarenessScope)
            : undefined;
          const rawPolicy = isRecord(params.imPolicy) ? params.imPolicy : undefined;
          const rawOwnerDm = rawPolicy && isRecord(rawPolicy.ownerDm) ? rawPolicy.ownerDm : undefined;
          const rawGroup = rawPolicy && isRecord(rawPolicy.group) ? rawPolicy.group : undefined;
          const imPolicy: ImDelegationPolicy | undefined = rawPolicy
            ? sanitizeImDelegationPolicy({
                ownerDm: rawOwnerDm
                  ? {
                      ...existing.imPolicy.ownerDm,
                      ...rawOwnerDm,
                    }
                  : existing.imPolicy.ownerDm,
                group: rawGroup
                  ? {
                      ...existing.imPolicy.group,
                      ...rawGroup,
                    }
                  : existing.imPolicy.group,
              })
            : undefined;
          if (roleText !== undefined && service.memory) {
            const writeRole = yield* tryWork(() => service.memory!.write("role", roleText, undefined, existing.id)).pipe(
              Effect.result,
            );
            if (writeRole._tag === "Failure") {
              return failure(writeRole.failure.message, 400);
            }
          }
          const updated = yield* leadersStore.updateLeader(leaderId, {
            ...(typeof params.name === "string" ? { name: params.name } : {}),
            ...(typeof params.avatar === "string" ? { avatar: params.avatar } : {}),
            ...(roleText !== undefined ? { role: roleText } : {}),
            ...(parsedUpdateProject.present ? { defaultProjectId: parsedUpdateProject.value } : {}),
            ...(awarenessScope ? { awarenessScope } : {}),
            ...(imPolicy ? { imPolicy } : {}),
          });
          if (!updated) return failure("找不到对应的领航员。", 404);
          if (
            typeof params.name === "string" &&
            params.name.trim().length > 0 &&
            updated.name !== existing.name &&
            updated.pinnedThreadId &&
            service.orchestrator
          ) {
            yield* service.orchestrator
              .dispatch({
                type: "thread.metadata.update",
                commandId: CommandId.make(`leader-rename:${updated.id}:${Date.now()}:${randomUUID().slice(0, 6)}`),
                threadId: ThreadId.make(updated.pinnedThreadId),
                title: updated.name,
              })
              .pipe(Effect.ignore);
          }
          return response({ leader: updated });
        }),
      );
    }

    if (!writing && subAction === "proactive") {
      if (!service.proactiveNavigator) {
        return proactiveDegradedFailure("主动领航服务暂不可用。", "proactive_service_unavailable");
      }
      const existingRes = yield* service.leaders.getLeader(leaderId).pipe(Effect.result);
      if (existingRes._tag === "Failure") {
        return proactiveDegradedFailure("无法读取领航员状态，请稍后重试。", "PROACTIVE_LEADER_STORE_READ_FAILED");
      }
      const existing = existingRes.success;
      if (!existing || existing.status === "archived") {
        return failure("找不到对应的领航员。", 404);
      }
      const pendingTodosRes = yield* service.proactiveNavigator
        .listPendingTodos({ targetLeaderId: existing.id })
        .pipe(Effect.result);
      if (pendingTodosRes._tag === "Failure") {
        return proactiveDegradedFailure("无法读取待处理主动待办状态，请稍后重试。", pendingTodosRes.failure.code);
      }
      const cursorRes = yield* service.proactiveNavigator
        .getConsumerCursor("leader-task-projection")
        .pipe(Effect.result);
      if (cursorRes._tag === "Failure") {
        return proactiveDegradedFailure("无法读取主动领航消费进度状态，请稍后重试。", cursorRes.failure.code);
      }
      return response({
        leaderId: existing.id,
        autonomyMode: existing.autonomyMode,
        pendingTodos: pendingTodosRes.success,
        consumerStatus: cursorRes.success?.status ?? "healthy",
      });
    }

    if (writing && request.method === "POST" && subAction === "autonomy") {
      const parsedMode = parseNavigatorAutonomyMode(params.autonomyMode);
      if (!parsedMode) {
        return failure("不支持的自治模式，仅支持 observe 或 assist。", 400, "INVALID_AUTONOMY_MODE");
      }
      if (!service.proactiveNavigator) {
        return proactiveDegradedFailure("主动领航服务暂不可用。", "proactive_service_unavailable");
      }
      return yield* withLeaderLock(
        service,
        leaderId,
        Effect.gen(function* () {
          const updated = yield* service.leaders!
            .updateLeader(leaderId, { autonomyMode: parsedMode })
            .pipe(Effect.mapError((cause) => imError(cause)), Effect.result);
          if (updated._tag === "Failure") {
            return proactiveDegradedFailure("无法更新领航员自主模式，请稍后重试。", "PROACTIVE_LEADER_STORE_WRITE_FAILED");
          }
          if (!updated.success) {
            return failure("找不到对应的领航员。", 404);
          }
          return response({ leader: updated.success, autonomyMode: updated.success.autonomyMode });
        }),
      );
    }

    if (writing && (subAction === "pause" || subAction === "resume")) {
      const nextPaused = subAction === "pause";
      return yield* withLeaderLock(
        service,
        leaderId,
        Effect.gen(function* () {
          const leadersStore = service.leaders!;
          const updated = yield* leadersStore.updateLeader(leaderId, { status: nextPaused ? "paused" : "active" });
          if (!updated) return failure("找不到对应的领航员。", 404);
          const bindings = yield* leadersStore.listBindings(updated.id);
          for (const binding of bindings) {
            yield* markPendingBindingSyncIfCurrent(service, binding, updated.pauseVersion);
          }
          let pausedPending: unknown[] = [];
          if (service.host?.available) {
            if (bindings.length > 0) {
              yield* trySyncLeaderBindingsToBridge(service, updated, bindings).pipe(Effect.ignore);
            } else {
              yield* syncLeaderStateAndBindingsToBridge(service.host, updated, bindings).pipe(Effect.ignore);
            }
            const listed = yield* call(service.host, "paused.list", { leaderId: updated.id }).pipe(
              Effect.orElseSucceed(() => ({})),
            );
            if (isRecord(listed) && Array.isArray(listed.items)) pausedPending = listed.items;
          }
          if (!nextPaused && service.taskQueue) {
            yield* service.taskQueue.kickLeader(updated.id).pipe(Effect.ignore);
          }
          if (!nextPaused && service.checkoutScheduler) {
            yield* service.checkoutScheduler.schedule().pipe(Effect.ignore);
          }
          if (!nextPaused && service.taskProjection) {
            yield* service.taskProjection.wakeReportConsumer().pipe(Effect.ignore);
          }
          return response({ leader: updated, pausedPending });
        }),
      );
    }

    if (writing && subAction === "paused-decide") {
      if (!service.host?.available) return failure("远程连接服务暂不可用。", 503);
      const leader = yield* service.leaders.getLeader(leaderId);
      if (!leader) return failure("找不到对应的领航员。", 404);
      const allowedList = yield* call(service.host, "paused.list", { leaderId: leader.id }).pipe(
        Effect.map((val) => (isRecord(val) && Array.isArray(val.items) ? val.items : [])),
        Effect.orElseSucceed(() => []),
      );
      const allowedIds = new Set(
        allowedList
          .filter((item): item is Record<string, unknown> => isRecord(item) && typeof item.id === "string")
          .map((item) => item.id as string),
      );
      const requestedIds = Array.isArray(params.messageIds)
        ? params.messageIds.filter((id): id is string => typeof id === "string")
        : [];
      const scopedIds = requestedIds.filter((id) => allowedIds.has(id));
      if (requestedIds.length > 0 && scopedIds.length === 0) {
        return failure("所选积压消息不属于该领航员。", 403);
      }
      if (params.decision === "replay" && leader.status === "paused") {
        return response({
          decision: "replay",
          count: 0,
          messageIds: [],
          blockedIds: [],
          heldIds: [],
          skippedIds: scopedIds,
        });
      }
      return yield* call(service.host, "paused.decide", {
        ...params,
        leaderId: leader.id,
        pauseGeneration: leader.pauseGeneration,
        pauseVersion: leader.pauseVersion,
        messageIds: scopedIds,
      }).pipe(
        Effect.match({ onSuccess: (val) => response(val), onFailure: (err) => failure(err.message, 400) }),
      );
    }

    if (subAction === "memories") {
      if (!service.leaderMemories) return failure("领航员记忆服务暂不可用。", 503);
      const existing = yield* service.leaders.getLeader(leaderId);
      if (!existing || existing.status === "archived") return failure("找不到对应的领航员。", 404);
      const requestedScope =
        typeof params.scope === "string"
          ? params.scope
          : url.searchParams.get("scope") ?? "private";
      const memoryId = segments[3] ? decodeURIComponent(segments[3]) : undefined;
      const memoryVerb = segments[4];

      if (!writing && !memoryId) {
        const listed = yield* service.leaderMemories
          .listMemories(existing.id, requestedScope)
          .pipe(Effect.mapError((cause) => imError(cause)), Effect.result);
        if (listed._tag === "Failure") return failure(listed.failure.message, 400);
        return response({
          scope: requestedScope,
          entries: listed.success.entries,
          usedChars: listed.success.usedChars,
          budgetChars: listed.success.budgetChars,
          omittedCount: listed.success.omitted.length,
          maxEntries: listed.success.maxEntries,
          maxEntryChars: listed.success.maxEntryChars,
        });
      }

      if (writing && !memoryId) {
        const text = typeof params.text === "string" ? params.text : "";
        const source =
          params.source === "remember_command" ? ("remember_command" as const) : ("manual" as const);
        const sourceThreadId =
          typeof params.sourceThreadId === "string" && params.sourceThreadId.trim().length > 0
            ? params.sourceThreadId.trim()
            : null;
        const created = yield* service.leaderMemories
          .createMemory({
            leaderId: existing.id,
            scope: requestedScope,
            text,
            actor: "user",
            source,
            sourceThreadId,
          })
          .pipe(Effect.mapError((cause) => imError(cause)), Effect.result);
        if (created._tag === "Failure") {
          const status = created.failure.code === "MEMORY_LIMIT_REACHED" ? 409 : 400;
          return failure(created.failure.message, status);
        }
        const budget = yield* service.leaderMemories
          .listMemories(existing.id, requestedScope)
          .pipe(Effect.orElseSucceed(() => undefined));
        return response({
          entry: created.success.entry,
          deduped: created.success.deduped,
          ...(budget
            ? {
                entries: budget.entries,
                usedChars: budget.usedChars,
                budgetChars: budget.budgetChars,
                omittedCount: budget.omitted.length,
              }
            : {}),
        });
      }

      if (memoryId && (request.method === "PATCH" || (request.method === "POST" && memoryVerb === "update"))) {
        const text = typeof params.text === "string" ? params.text : "";
        const updated = yield* service.leaderMemories
          .updateMemory({
            leaderId: existing.id,
            memoryId,
            text,
            actor: "user",
          })
          .pipe(Effect.mapError((cause) => imError(cause)), Effect.result);
        if (updated._tag === "Failure") {
          const status = updated.failure.code === "MEMORY_NOT_FOUND" ? 404 : 400;
          return failure(updated.failure.message, status);
        }
        const budget = yield* service.leaderMemories
          .listMemories(existing.id, updated.success.scope)
          .pipe(Effect.orElseSucceed(() => undefined));
        return response({
          entry: updated.success,
          ...(budget
            ? {
                entries: budget.entries,
                usedChars: budget.usedChars,
                budgetChars: budget.budgetChars,
                omittedCount: budget.omitted.length,
              }
            : {}),
        });
      }

      if (memoryId && (request.method === "DELETE" || (request.method === "POST" && memoryVerb === "delete"))) {
        const deleted = yield* service.leaderMemories
          .deleteMemory({
            leaderId: existing.id,
            memoryId,
            actor: "user",
          })
          .pipe(Effect.mapError((cause) => imError(cause)), Effect.result);
        if (deleted._tag === "Failure") {
          const status = deleted.failure.code === "MEMORY_NOT_FOUND" ? 404 : 400;
          return failure(deleted.failure.message, status);
        }
        const budget = yield* service.leaderMemories
          .listMemories(existing.id, requestedScope)
          .pipe(Effect.orElseSucceed(() => undefined));
        return response({
          deleted: true,
          id: deleted.success.id,
          ...(budget
            ? {
                entries: budget.entries,
                usedChars: budget.usedChars,
                budgetChars: budget.budgetChars,
                omittedCount: budget.omitted.length,
              }
            : {}),
        });
      }

      return failure("找不到对应的记忆操作。", 404);
    }

    if (subAction === "tasks") {
      if (!service.taskQueue) return failure("领航员后台任务服务暂不可用。", 503);
      const existing = yield* service.leaders.getLeader(leaderId);
      if (!existing || existing.status === "archived") return failure("找不到对应的领航员。", 404);
      const taskId = segments[3] ? decodeURIComponent(segments[3]) : undefined;
      const taskVerb = segments[4];

      if (!writing && !taskId) {
        const tasks = yield* service.taskQueue.listTasks({ leaderId: existing.id });
        return response({ tasks, counts: summarizeTaskCounts(tasks) });
      }

      if (writing && !taskId) {
        const title = typeof params.title === "string" ? params.title : "";
        const description = typeof params.description === "string" ? params.description : "";
        const todoItemId = typeof params.todoItemId === "string" ? params.todoItemId : null;
        const projectId = typeof params.projectId === "string" ? params.projectId : null;
        const tags = Array.isArray(params.tags) ? sanitizeTaskTags(params.tags) : undefined;
        const queued = yield* service.taskQueue
          .enqueueTask({
            leaderId: existing.id,
            title,
            description,
            todoItemId,
            projectId,
            ...(tags ? { tags } : {}),
          })
          .pipe(Effect.result);
        if (queued._tag === "Failure") {
          const code = "code" in queued.failure ? queued.failure.code : undefined;
          const status = code === "LEADER_NOT_FOUND" ? 404 : 400;
          return failure(queued.failure.message, status);
        }
        const tasks = yield* service.taskQueue.listTasks({ leaderId: existing.id });
        return response({
          task: queued.success.task,
          deduped: queued.success.deduped,
          tasks,
          counts: summarizeTaskCounts(tasks),
        });
      }

      if (taskId && writing && taskVerb === "wake") {
        const targetTask = yield* service.taskQueue.getTask(taskId).pipe(Effect.orElseSucceed(() => undefined));
        if (!targetTask) {
          return failure("找不到对应的后台任务。", 404, "TASK_NOT_FOUND");
        }
        if (targetTask.leaderId !== existing.id) {
          return failure("该任务不属于当前领航员。", 403, "TASK_FORBIDDEN");
        }
        const replyText = typeof params.replyText === "string" ? params.replyText : "";
        if (targetTask.originThreadId !== null) {
          if (!service.workThreads) {
            return failure("工作线程服务暂不可用。", 503, "WORK_THREAD_SERVICE_UNAVAILABLE");
          }
          const cleanReply = replyText.trim() || "请继续执行当前任务。";
          const clientRequestId =
            typeof params.clientRequestId === "string" && params.clientRequestId.trim().length > 0
              ? params.clientRequestId.trim()
              : `legacy-wake:${targetTask.id}:${hashArgs([cleanReply, targetTask.revision]).slice(0, 16)}`;
          const continued = yield* service.workThreads
            .continueTask({
              taskId: targetTask.id,
              text: cleanReply,
              clientRequestId,
              caller: { kind: "desktop", originThreadId: targetTask.originThreadId },
            })
            .pipe(Effect.result);
          if (continued._tag === "Failure") {
            const code = continued.failure.code;
            return failure(continued.failure.message, mapContinueErrorStatus(code), code);
          }
          const latestTask =
            (yield* service.taskQueue.getTask(targetTask.id).pipe(Effect.orElseSucceed(() => undefined))) ??
            targetTask;
          const tasks = yield* service.taskQueue.listTasks({ leaderId: existing.id });
          return response({
            task: latestTask,
            continuation: continued.success,
            tasks,
            counts: summarizeTaskCounts(tasks),
          });
        }
        const addTags = Array.isArray(params.addTags) ? sanitizeTaskTags(params.addTags) : undefined;
        const woken = yield* service.taskQueue
          .wakeTask({
            taskId,
            replyText,
            ...(addTags ? { addTags } : {}),
          })
          .pipe(Effect.result);
        if (woken._tag === "Failure") {
          const code = "code" in woken.failure ? woken.failure.code : undefined;
          const status = code === "TASK_NOT_FOUND" || code === "LEADER_NOT_FOUND" ? 404 : 409;
          return failure(woken.failure.message, status, code);
        }
        const tasks = yield* service.taskQueue.listTasks({ leaderId: existing.id });
        return response({ task: woken.success, tasks, counts: summarizeTaskCounts(tasks) });
      }

      if (taskId && writing && taskVerb === "handoff") {
        const targetTask = yield* service.taskQueue.getTask(taskId).pipe(Effect.orElseSucceed(() => undefined));
        if (!targetTask) {
          return failure("找不到对应的后台任务。", 404, "TASK_NOT_FOUND");
        }
        if (targetTask.leaderId !== existing.id) {
          return failure("该任务不属于当前领航员。", 403, "TASK_FORBIDDEN");
        }
        const targetLeaderId = typeof params.targetLeaderId === "string" ? params.targetLeaderId.trim() : "";
        if (!targetLeaderId) return failure("请选择要转交的目标领航员。", 400);
        const note = typeof params.note === "string" ? params.note : "";
        const addTags = Array.isArray(params.addTags) ? sanitizeTaskTags(params.addTags) : undefined;
        const handed = yield* service.taskQueue
          .handoffTask({
            taskId,
            toLeaderId: targetLeaderId,
            actor: "user",
            note,
            ...(addTags ? { addTags } : {}),
          })
          .pipe(Effect.result);
        if (handed._tag === "Failure") {
          const code = "code" in handed.failure ? handed.failure.code : undefined;
          const status = code === "TASK_NOT_FOUND" || code === "LEADER_NOT_FOUND" ? 404 : 409;
          return failure(handed.failure.message, status, code);
        }
        const tasks = yield* service.taskQueue.listTasks({ leaderId: existing.id });
        return response({ task: handed.success, tasks, counts: summarizeTaskCounts(tasks) });
      }

      if (taskId && (request.method === "PATCH" || (request.method === "POST" && taskVerb === "update"))) {
        const targetTask = yield* service.taskQueue.getTask(taskId).pipe(Effect.orElseSucceed(() => undefined));
        if (!targetTask) {
          return failure("找不到对应的后台任务。", 404, "TASK_NOT_FOUND");
        }
        if (targetTask.leaderId !== existing.id) {
          return failure("该任务不属于当前领航员。", 403, "TASK_FORBIDDEN");
        }
        const rawStatus = typeof params.status === "string" ? params.status : undefined;
        const status: LeaderTaskStatus | undefined =
          rawStatus === "queued" ||
          rawStatus === "in_progress" ||
          rawStatus === "blocked" ||
          rawStatus === "done" ||
          rawStatus === "cancelled"
            ? normalizeTaskStatus(rawStatus)
            : undefined;
        const tags = Array.isArray(params.tags) ? sanitizeTaskTags(params.tags) : undefined;
        const addTags = Array.isArray(params.addTags) ? sanitizeTaskTags(params.addTags) : undefined;
        const updated = yield* service.taskQueue
          .updateTask({
            taskId,
            actor: "user",
            ...(status ? { status } : {}),
            ...(typeof params.blockedReason === "string" ? { blockedReason: params.blockedReason } : {}),
            ...(typeof params.resultSummary === "string" ? { resultSummary: params.resultSummary } : {}),
            ...(tags ? { tags } : {}),
            ...(addTags ? { addTags } : {}),
          })
          .pipe(Effect.result);
        if (updated._tag === "Failure") {
          const code = "code" in updated.failure ? updated.failure.code : undefined;
          const statusCode =
            code === "TASK_NOT_FOUND"
              ? 404
              : code === "WORK_THREAD_UPDATE_FORBIDDEN"
                ? 409
                : 400;
          return failure(updated.failure.message, statusCode, code);
        }
        const tasks = yield* service.taskQueue.listTasks({ leaderId: existing.id });
        return response({ task: updated.success, tasks, counts: summarizeTaskCounts(tasks) });
      }

      if (taskId && (request.method === "DELETE" || (request.method === "POST" && taskVerb === "cancel"))) {
        const targetTask = yield* service.taskQueue.getTask(taskId).pipe(Effect.orElseSucceed(() => undefined));
        if (!targetTask) {
          return failure("找不到对应的后台任务。", 404, "TASK_NOT_FOUND");
        }
        if (targetTask.leaderId !== existing.id) {
          return failure("该任务不属于当前领航员。", 403, "TASK_FORBIDDEN");
        }
        if (targetTask.originThreadId !== null) {
          if (!service.checkoutScheduler) {
            return failure("工作线程调度服务暂不可用。", 503, "WORK_THREAD_SCHEDULER_UNAVAILABLE");
          }
          const stopRes = yield* service.checkoutScheduler.stopTask(taskId, "user").pipe(Effect.result);
          if (stopRes._tag === "Failure") {
            return failure(stopRes.failure.message, 500, stopRes.failure.code);
          }
          const latestTask =
            (yield* service.taskQueue.getTask(taskId).pipe(Effect.orElseSucceed(() => undefined))) ??
            targetTask;
          const tasks = yield* service.taskQueue.listTasks({ leaderId: existing.id });
          return response({ task: latestTask, stop: stopRes.success, tasks, counts: summarizeTaskCounts(tasks) });
        }
        const cancelled = yield* service.taskQueue.cancelTask(taskId).pipe(Effect.result);
        if (cancelled._tag === "Failure") {
          const code = "code" in cancelled.failure ? cancelled.failure.code : undefined;
          const statusCode =
            code === "TASK_NOT_FOUND"
              ? 404
              : code === "WORK_THREAD_SCHEDULER_UNAVAILABLE"
                ? 503
                : 409;
          return failure(cancelled.failure.message, statusCode, code);
        }
        const tasks = yield* service.taskQueue.listTasks({ leaderId: existing.id });
        return response({ task: cancelled.success, tasks, counts: summarizeTaskCounts(tasks) });
      }

      return failure("找不到对应的任务操作。", 404);
    }

    if (subAction === "instructions") {
      if (!service.leaderInstructions) return failure("领航员指令升级服务暂不可用。", 503);
      const verb = segments[3];
      if (writing && verb === "apply") {
        const mode = params.mode === "append" ? "append" : "replace";
        const lang = params.lang === "en" ? "en" : "zh";
        const applied = yield* service.leaderInstructions
          .applyUpdate({ leaderId, mode, lang })
          .pipe(Effect.result);
        if (applied._tag === "Failure") {
          const code = "code" in applied.failure ? applied.failure.code : undefined;
          const status = code === "LEADER_NOT_FOUND" ? 404 : 400;
          return failure(applied.failure.message, status);
        }
        return response(applied.success);
      }
      if (writing && verb === "dismiss") {
        const dismissed = yield* service.leaderInstructions.dismissUpdate(leaderId).pipe(Effect.result);
        if (dismissed._tag === "Failure") {
          const code = "code" in dismissed.failure ? dismissed.failure.code : undefined;
          const status = code === "LEADER_NOT_FOUND" ? 404 : 400;
          return failure(dismissed.failure.message, status);
        }
        return response({ instructionUpdate: dismissed.success });
      }
      if (writing && verb === "revert") {
        const reverted = yield* service.leaderInstructions.revertUpdate(leaderId).pipe(Effect.result);
        if (reverted._tag === "Failure") {
          const code = "code" in reverted.failure ? reverted.failure.code : undefined;
          const status =
            code === "LEADER_NOT_FOUND"
              ? 404
              : code === "NO_REVERT_BACKUP"
                ? 409
                : 400;
          return failure(reverted.failure.message, status);
        }
        return response(reverted.success);
      }
      return failure("找不到对应的领航员指令操作。", 404);
    }

    if (writing && subAction === "mention") {
      if (!service.mentions) return failure("跨对话领航员调用服务暂不可用。", 503);
      const originThreadId = typeof params.originThreadId === "string" ? params.originThreadId : "";
      const prompt = typeof params.prompt === "string" ? params.prompt : "";
      const rawOriginRuntimeMode = params.originRuntimeMode;
      const rawOriginInteractionMode = params.originInteractionMode;
      if (
        rawOriginRuntimeMode !== undefined &&
        !Schema.is(RuntimeMode)(rawOriginRuntimeMode)
      ) {
        return failure("无效的来源运行权限模式。", 400, "INVALID_ORIGIN_MODE");
      }
      if (
        rawOriginInteractionMode !== undefined &&
        !Schema.is(ProviderInteractionMode)(rawOriginInteractionMode)
      ) {
        return failure("无效的来源交互模式。", 400, "INVALID_ORIGIN_MODE");
      }
      const submitted = yield* service.mentions
        .submitMention({
          leaderId,
          originThreadId,
          prompt,
          ...(rawOriginRuntimeMode !== undefined
            ? { originRuntimeMode: rawOriginRuntimeMode }
            : {}),
          ...(rawOriginInteractionMode !== undefined
            ? { originInteractionMode: rawOriginInteractionMode }
            : {}),
          maxRuntimeMode: service.serverSettings?.managedPolicy?.limits?.maxRuntimeMode,
        })
        .pipe(Effect.result);
      if (submitted._tag === "Failure") {
        const code = "code" in submitted.failure ? submitted.failure.code : undefined;
        const status =
          code === "LEADER_NOT_FOUND" || code === "ORIGIN_NOT_FOUND"
            ? 404
            : code === "PROTECTED_ORIGIN_FORBIDDEN"
              ? 403
              : code === "LEADER_PAUSED" ||
                  code === "ORIGIN_MODE_STRICTER_THAN_TARGET" ||
                  code === "LEADER_BUSY_UNDER_MODE_LIMIT"
                ? 409
                : 400;
        return failure(submitted.failure.message, status, code);
      }
      return response(submitted.success);
    }

    if (writing && subAction === "handoff") {
      if (!service.memory) return failure("伴侣记忆服务暂不可用。", 503);
      const existing = yield* service.leaders.getLeader(leaderId);
      if (!existing || existing.status === "archived") return failure("找不到对应的领航员。", 404);
      const summary = typeof params.summary === "string" ? params.summary.trim() : "";
      if (!summary) return failure("请提供交接摘要内容。", 400);
      const targetScope = yield* Effect.try({
        try: () => memoryScope(params.targetScope ?? "private"),
        catch: imError,
      }).pipe(Effect.match({ onSuccess: (s) => s, onFailure: () => undefined }));
      if (!targetScope || targetScope === "role") return failure("无效的交接目标记忆范围。", 400);
      const sourceLabel = typeof params.sourceLabel === "string" ? params.sourceLabel.trim() : "manual-handoff";
      const digest = hashArgs({ leaderId, targetScope, sourceLabel, summary }).slice(0, 10);
      const note = `handoff-${digest}.md`;
      const bodyText = [
        `# Handoff (${sourceLabel})`,
        "",
        untrustedEnvelope({ sourceLabel, summary, digest }, { ...desktopContext, leaderId }),
      ].join("\n");
      return yield* tryWork(() => service.memory!.write(targetScope, bodyText, note, leaderId)).pipe(
        Effect.match({
          onSuccess: () => response({ saved: true, note, targetScope, digest }),
          onFailure: (err) => failure(err.message, 400),
        }),
      );
    }

    return failure("找不到对应的领航员操作。", 404);
  }

  if (!writing && action === "status" && !service.host?.available) {
    return response({ state: service.host ? "starting" : "unavailable", installed: service.host !== undefined });
  }
  if (!writing && action === "onboarding.events") {
    const after = Number(url.searchParams.get("after") ?? 0);
    return response(service.eventsSince(after));
  }
  if (!writing && action === "approvals") return response(service.approvals.list());

  const input = writing
    ? yield* request.json.pipe(
      Effect.provideService(HttpServerRequest.MaxBodySize, ByteSize.kibibytes(80)),
      Effect.option,
    )
    : Option.some(Object.fromEntries(url.searchParams));
  if (Option.isNone(input) || !isRecord(input.value)) return failure("需要有效的请求数据。", 400);
  const params = input.value;
  if (writing && action === "approvals.decide") {
    const expectedRunId = typeof params.expectedRunId === "string" && params.expectedRunId.length > 0
      ? params.expectedRunId
      : undefined;
    const expectedAudience =
      params.expectedAudience === "local_only" ||
      params.expectedAudience === "owner_dm" ||
      params.expectedAudience === "group"
        ? (params.expectedAudience as ReplyAudience)
        : undefined;
    const expectedSnapshotHash = typeof params.expectedSnapshotHash === "string" ? params.expectedSnapshotHash : undefined;
    if (typeof params.id !== "string" || typeof params.approved !== "boolean" || !expectedRunId || !expectedAudience) {
      return failure("此审批缺少必需的运行标识或范围校验参数。", 409);
    }
    const pending = service.approvals.get(params.id);
    if (!pending) {
      return failure("此审批已处理、已过期或权限校验不匹配。", 409);
    }
    // S8: Re-verify against active execution when approving a live thread turn.
    if (params.approved && pending.threadId && service.dispatch) {
      const activeExec = yield* service.dispatch
        .resolveExecution(ThreadId.make(pending.threadId), RunId.make(expectedRunId))
        .pipe(Effect.orElseSucceed(() => undefined));
      if (!activeExec || activeExec.context.replyAudience !== expectedAudience) {
        return failure("目标任务已结束或上下文已变化，已拒绝本次授权。", 409);
      }
    }
    return service.approvals.decide(params.id, params.approved, {
      desktopOwnerVerified: session.value.subject === "desktop-bootstrap",
      expectedRunId,
      expectedAudience,
      ...(expectedSnapshotHash !== undefined ? { expectedSnapshotHash } : {}),
    })
      ? response({ decided: true })
      : failure("此审批已处理、已过期或权限校验不匹配。", 409);
  }
  if (action === "companion.role" && service.memory) {
    const memory = service.memory;
    const leaderId = typeof params.leaderId === "string" ? params.leaderId : DEFAULT_LEADER_ID;
    if (!writing) {
      const readRes = yield* tryWork(async () => ({ text: await memory.read("role", undefined, leaderId) })).pipe(
        Effect.result,
      );
      if (readRes._tag === "Failure") return failure(readRes.failure.message, 400);
      return response(readRes.success);
    }
    if (typeof params.text !== "string") return failure("需要角色说明文本。", 400);
    const nextRoleText = params.text;
    if (Buffer.byteLength(nextRoleText, "utf8") > MAX_COMPANION_FILE_BYTES) {
      return failure("角色说明不能超过 64 KiB。", 400);
    }
    return yield* withLeaderLock(
      service,
      leaderId,
      Effect.gen(function* () {
        if (service.leaders) {
          const existingLeader = yield* service.leaders.getLeader(leaderId);
          if (!existingLeader || existingLeader.status === "archived") {
            return failure("找不到对应的领航员。", 404);
          }
        }
        const roleResult = yield* tryWork(async () => {
          await memory.write("role", nextRoleText, undefined, leaderId);
          return { text: await memory.read("role", undefined, leaderId) };
        }).pipe(Effect.result);
        if (roleResult._tag === "Failure") return failure(roleResult.failure.message, 400);
        if (service.leaders) {
          const updated = yield* service.leaders
            .updateLeader(leaderId, { role: nextRoleText })
            .pipe(Effect.mapError((cause) => imError(cause)), Effect.result);
          if (updated._tag === "Failure") {
            return failure(updated.failure.message, 500);
          }
          if (!updated.success) {
            return failure("找不到对应的领航员。", 404);
          }
        }
        return response(roleResult.success);
      }),
    );
  }
  if (writing && action === "connections.rebind") {
    if (!service.leaders) return failure("领航员服务暂不可用。", 503);
    const connectionId = typeof params.connectionId === "string" ? params.connectionId.trim() : "";
    const targetLeaderId = typeof params.leaderId === "string" ? params.leaderId.trim() : "";
    if (!connectionId || connectionId.includes(":") || !targetLeaderId) {
      return failure("请提供有效的连接标识与目标领航员。", 400);
    }
    return yield* withLeaderLock(
      service,
      targetLeaderId,
      Effect.gen(function* () {
        const leadersStore = service.leaders!;
        const targetLeader = yield* leadersStore.getLeader(targetLeaderId);
        if (!targetLeader || targetLeader.status === "archived") {
          return failure("目标领航员不存在或已归档。", 404);
        }
        let matchedPlatform: string | undefined;
        let matchedClaimed: boolean | undefined;
        let bridgeVerified = false;
        if (service.host?.available) {
          const listed = yield* call(service.host, "connections.list", {}).pipe(
            Effect.map((val) => (isRecord(val) && Array.isArray(val.connections) ? val.connections : undefined)),
            Effect.orElseSucceed(() => undefined),
          );
          if (listed !== undefined) {
            bridgeVerified = true;
            const matchedConn = listed.find((conn) => isRecord(conn) && conn.id === connectionId);
            if (!matchedConn) {
              return failure("找不到对应的远程连接。", 404);
            }
            matchedPlatform = isRecord(matchedConn) ? (sanitizeBindingPlatform(matchedConn.platform) ?? undefined) : undefined;
            matchedClaimed = isRecord(matchedConn) ? isConnectionClaimed(matchedConn) : undefined;
          }
        }
        if (!bridgeVerified) {
          const existingActive = yield* leadersStore.activeBindingForConnection(connectionId);
          if (!existingActive) {
            return failure("找不到对应的远程连接。", 404);
          }
        }
        const binding = yield* leadersStore.rebindConnection(
          connectionId,
          targetLeader.id,
          matchedPlatform,
          matchedClaimed,
          !bridgeVerified,
        );
        if (!binding) {
          return failure(bridgeVerified ? "目标领航员不存在或已归档。" : "找不到对应的远程连接。", 404);
        }
        recordBindingEpoch(service, binding.connectionId, binding.epoch);
        const freshLeader = (yield* leadersStore.getLeader(targetLeader.id)) ?? targetLeader;
        const { synced } = yield* trySyncLeaderBindingsToBridge(service, freshLeader, [binding]);
        return response({ binding, leader: freshLeader, syncPending: !synced });
      }),
    );
  }
  const method = writing ? writeMethods.has(action) ? action : undefined : readMethods.get(action);
  if (method === undefined) return failure("找不到远程连接操作。", 404);
  if (!service.host?.available) return failure("远程连接服务暂不可用。", 503);
  const rpcParams = method === "people.link" || method === "people.unlink"
    ? { ...params, by: "owner" }
    : params;
  return yield* call(service.host, method, rpcParams).pipe(Effect.flatMap((value) => {
    if (writing && action === "connections.disconnect" && service.leaders) {
      const disconnectedId = (
        isRecord(value) && typeof value.connectionId === "string"
          ? value.connectionId
          : typeof params.connectionId === "string"
            ? params.connectionId
            : ""
      ).trim();
      if (disconnectedId) {
        service.pendingBindingSyncs?.delete(disconnectedId);
        return service.leaders
          .deactivateBindingOnDisconnect(disconnectedId)
          .pipe(Effect.ignore, Effect.as(response(value)));
      }
      return Effect.succeed(response(value));
    }
    if (!writing && action === "connections" && service.leaders && isRecord(value) && Array.isArray(value.connections)) {
      const leadersStore = service.leaders;
      const rawConnections = value.connections;
      return Effect.gen(function* () {
        const processed = yield* Effect.forEach(rawConnections, (conn) => {
          if (!isRecord(conn) || typeof conn.id !== "string") {
            return Effect.succeed({
              raw: conn,
              connId: null as string | null,
              bindingId: null as string | null,
              confirmedPauseVersion: 0,
              syncPending: false,
              unboundReason: null as string | null,
            });
          }
          const connId = conn.id as string;
          return Effect.gen(function* () {
            const connPlatform = sanitizeBindingPlatform(conn.platform) ?? undefined;
            const claimed = isConnectionClaimed(conn);
            const bindingRes = yield* leadersStore
              .ensureBinding(connId, undefined, connPlatform, claimed)
              .pipe(Effect.result);
            if (bindingRes._tag === "Failure") {
              if (imError(bindingRes.failure).code === PRIMARY_LEADER_REQUIRED_ERROR) {
                return {
                  raw: conn,
                  connId,
                  bindingId: null as string | null,
                  confirmedPauseVersion: 0,
                  syncPending: false,
                  unboundReason: PRIMARY_LEADER_REQUIRED_ERROR,
                };
              }
              return null;
            }
            const binding = bindingRes.success;
            if ((connPlatform && binding.platform !== connPlatform) || (claimed && !binding.claimed)) {
              yield* leadersStore.recordBindingPlatform(connId, connPlatform ?? binding.platform ?? "", claimed);
            }
            const ownerLeader = yield* leadersStore.getLeader(binding.leaderId);
            const expectedPaused = ownerLeader?.status === "paused";
            const hasPending = service.pendingBindingSyncs?.has(connId) === true;
            if (!hasPending && ownerLeader && bindingMatchesConnection(conn, binding, expectedPaused)) {
              const cleared = yield* clearPendingBindingSyncIfCurrent(service, binding, ownerLeader.pauseVersion);
              const stillActive = yield* leadersStore.activeBindingForConnection(connId);
              if (!stillActive) return null;
              if (cleared && stillActive.bindingId === binding.bindingId) {
                return {
                  raw: conn,
                  connId,
                  bindingId: binding.bindingId,
                  confirmedPauseVersion: ownerLeader.pauseVersion,
                  syncPending: false,
                  unboundReason: null as string | null,
                };
              }
            }
            const syncOut = ownerLeader
              ? yield* trySyncLeaderBindingsToBridge(service, ownerLeader, [binding])
              : { synced: false, confirmedByConnId: new Map<string, Record<string, unknown>>() };
            const stillActive = yield* leadersStore.activeBindingForConnection(connId);
            if (!stillActive) return null;
            const latestOwner = yield* leadersStore.getLeader(stillActive.leaderId);
            const actualConn = syncOut.confirmedByConnId.get(connId) ?? conn;
            const syncedAndCurrent =
              syncOut.synced &&
              stillActive.bindingId === binding.bindingId &&
              latestOwner !== undefined &&
              ownerLeader !== undefined &&
              ownerLeader.pauseVersion >= latestOwner.pauseVersion &&
              service.pendingBindingSyncs?.has(connId) !== true &&
              bindingMatchesConnection(actualConn, stillActive, latestOwner.status === "paused");
            return {
              raw: actualConn,
              connId,
              bindingId: stillActive.bindingId,
              confirmedPauseVersion: ownerLeader?.pauseVersion ?? 0,
              syncPending: !syncedAndCurrent,
              unboundReason: null as string | null,
            };
          }).pipe(Effect.orElseSucceed(() => null));
        });
        const finalSnapshots = yield* leadersStore.listActiveBindingsWithLeaderState();
        const snapshotByConnId = new Map(finalSnapshots.map((entry) => [entry.connectionId, entry]));
        const finalConnections: unknown[] = [];
        let primaryLeaderRequired = false;
        for (const item of processed) {
          if (item === null) continue;
          if (item.connId === null) {
            finalConnections.push(item.raw);
            continue;
          }
          if (item.unboundReason === PRIMARY_LEADER_REQUIRED_ERROR) {
            primaryLeaderRequired = true;
            const rawConn = isRecord(item.raw) ? item.raw : {};
            finalConnections.push({
              ...rawConn,
              leaderId: null,
              bindingId: null,
              syncPending: false,
              unbound: true,
              bindingErrorCode: PRIMARY_LEADER_REQUIRED_ERROR,
              bindingError: "请先创建总主管后再绑定远程连接。",
            });
            continue;
          }
          const stillActive = snapshotByConnId.get(item.connId);
          if (!stillActive) continue;
          const rawConn = isRecord(item.raw) ? item.raw : {};
          const stillSynced =
            !item.syncPending &&
            stillActive.bindingId === item.bindingId &&
            item.confirmedPauseVersion >= stillActive.leaderPauseVersion &&
            service.pendingBindingSyncs?.has(item.connId) !== true &&
            bindingMatchesConnection(rawConn, stillActive, stillActive.leaderStatus === "paused");
          if (stillSynced) {
            finalConnections.push({
              ...rawConn,
              syncPending: false,
            });
          } else {
            finalConnections.push({
              ...rawConn,
              desiredLeaderId: stillActive.leaderId,
              desiredBindingId: stillActive.bindingId,
              desiredBindingEpoch: stillActive.epoch,
              syncPending: true,
            });
          }
        }
        return response({
          ...value,
          connections: finalConnections,
          ...(primaryLeaderRequired
            ? {
                primaryLeaderRequired: true,
                code: PRIMARY_LEADER_REQUIRED_ERROR,
              }
            : {}),
        });
      });
    }
    return Effect.succeed(response(value));
  }), Effect.catch((error) => Effect.succeed(failure(error.message, 400))));
});

export const route = Layer.unwrap(Effect.map(XtworkIm, (service) => Layer.mergeAll(
  HttpRouter.add("GET", "/api/xtwork/im/*", serve(service)),
  HttpRouter.add("POST", "/api/xtwork/im/*", serve(service)),
  HttpRouter.add("PATCH", "/api/xtwork/im/*", serve(service)),
  HttpRouter.add("DELETE", "/api/xtwork/im/*", serve(service)),
)));
