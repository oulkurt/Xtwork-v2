// @effect-diagnostics nodeBuiltinImport:off globalTimers:off globalDate:off globalDateInEffect:off globalJsonInEffect:off effectTryWithoutCatch:off globalErrorInEffectCatch:off globalErrorInEffectFailure:off effectFnOpportunity:off deterministicKeys:off matchBooleanToIsSuccess:off
import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope, CommandId, RunId, ThreadId } from "@t3tools/contracts";
import * as ByteSize from "effect/ByteSize";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import { Headers, HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { EnvironmentAuth, parseBearerToken } from "../auth/EnvironmentAuth.ts";
import { ServerConfig } from "../config.ts";
import type { XtworkPluginApprovals } from "../mcp/XtworkPluginApprovals.ts";
import { XtworkPlugins } from "../mcp/XtworkPluginService.ts";
import { OrchestratorV2 } from "../orchestration-v2/Orchestrator.ts";
import { ProjectStoreV2 } from "../orchestration-v2/ProjectStore.ts";
import { ProjectionStoreV2 } from "../orchestration-v2/ProjectionStore.ts";
import { ManagedProjectFolders } from "../project/ManagedProjectFolders.ts";
import { forkParked } from "../serverActivation.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { makeSlotArbiter, DEFAULT_CREW_BUDGET, type CrewSlotBudgetView } from "./XtworkSlotArbiter.ts";
import {
  makeCrewScheduler,
  setActiveCrewHookController,
  type CrewRunRecord,
  type CrewScheduler,
} from "./XtworkCrewScheduler.ts";
import { bridgeOptions, type BridgePayload, isRecord, XtworkImBridgeHost } from "./XtworkImBridgeHost.ts";
import { activeStatuses, decodeInbound, isTerminal, makeDispatcher, type ImDispatcher } from "./XtworkImDispatch.ts";
import { MAX_COMPANION_FILE_BYTES, XtworkImMemory, memoryScope } from "./XtworkImMemory.ts";
import {
  DEFAULT_LEADER_ID,
  containsLeaderArchivedError,
  containsLeaderPausedError,
  desktopContext,
  extractLeaderIdFromDesktopThread,
  hashArgs,
  imError,
  ImApprovals,
  isImThread,
  normalizeExecutionContext,
  parseAwarenessScopeStrict,
  parseCapabilityTierStrict,
  parseDispatchProjectIdsStrict,
  parsePluginToolPolicyStrict,
  resolveProgressReportMode,
  sanitizeImDelegationPolicy,
  untrustedEnvelope,
  type CapabilityTier,
  type ImDelegationPolicy,
  type ImError,
  type ImProgressReportMode,
  type NavigatorPluginToolPolicy,
  type ReplyAudience,
  type TriggerOrigin,
  type TurnExecutionContext,
} from "./XtworkImSecurity.ts";
import {
  makeLeaderStore,
  sanitizeBindingPlatform,
  type LeaderBindingRecord,
  type LeaderRecord,
  type LeaderStore,
  type PersistedRunPolicy,
  type ProviderPolicyState,
} from "./XtworkLeaderStore.ts";
import { buildOwnerNeedsYou, redactDiagnosticText } from "./XtworkLeaderAwareness.ts";
import {
  XtworkNavigatorHome,
  normalizeMemoryGuardPathKey,
  reconcilePendingRoleSync,
  setActiveNavigatorHomeContextHook,
  syncLeaderSoulFilesAndDb,
  truncateCodePoints,
} from "./XtworkNavigatorHome.ts";
import {
  buildNavigatorTargetThread,
  type NavigatorTargetThread,
} from "./XtworkNavigatorScope.ts";
import {
  makeNavigatorInquiriesStore,
  type AskInquiryPayload,
  type CrewDispatchInquiryPayload,
  type InquiryKind,
  type InquiryStatus,
  type MemoryGuardInquiryPayload,
  type NavigatorInquiriesStore,
  type NavigatorInquiryRecord,
  type OfferInquiryPayload,
  type PeerCreateInquiryPayload,
  type SquadHandoffInquiryPayload,
} from "./XtworkNavigatorInquiries.ts";
import {
  makeNavigatorItemsStore,
  sanitizeItemPriority,
  sanitizeItemStatus,
  type ItemPriority,
  type ItemStatus,
  type NavigatorItemsStore,
  type NavigatorItemsSummary,
} from "./XtworkNavigatorItems.ts";
import { setActiveNavigatorControlPlaneRuntime } from "./XtworkNavigatorMcp.ts";
import {
  makeNavigatorPatrolService,
  sanitizePatrolKind,
  type NavigatorPatrolService,
  type PatrolRecord,
  type PatrolRunRecord,
  type PatrolSummaryView,
} from "./XtworkNavigatorPatrol.ts";
import { resolveDefaultXiaotongModelSelection } from "./XtworkNavigatorScope.ts";
import { getNavigatorTemplate, listNavigatorTemplates } from "./XtworkNavigatorTemplates.ts";
import {
  makeSquadStore,
  sanitizeSquadHandoffAction,
  sanitizeSquadTopology,
  type SquadStore,
} from "./XtworkSquadStore.ts";

export interface XtworkPolicyHook {
  readonly isProtectedThread: (threadId: string | undefined) => boolean;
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
  readonly findLeaderByDesktopThread?: (threadId: string) => LeaderRecord | undefined;
  readonly findLeaderByCrewThread?: (threadId: string) => LeaderRecord | undefined;
  readonly getCrewRunByThread?: (
    threadId: string,
  ) => { readonly crew: CrewRunRecord; readonly leader: LeaderRecord | undefined } | undefined;
  readonly findLeaderById?: (leaderId: string) => LeaderRecord | undefined;
  readonly getRunPolicy?: (runId: string) => PersistedRunPolicy | undefined;
  readonly resolveRunTriggerOrigin?: (threadId: string, runId?: string | null) => TriggerOrigin | null;
  readonly persistDesktopRunPolicy?: (input: {
    readonly commandId: string;
    readonly threadId: string;
    readonly triggerOrigin: TriggerOrigin;
  }) => Effect.Effect<PersistedRunPolicy, ImError>;
}

let activePolicyHook: XtworkPolicyHook | undefined;
let policyStoreInitFailed = false;
const activeLaunchCommitGuards = new Map<
  string,
  (info: { readonly threadId: string; readonly runId: string }) => Effect.Effect<void, ImError>
>();

export function registerLaunchCommitGuard(
  commandId: string,
  guard: (info: { readonly threadId: string; readonly runId: string }) => Effect.Effect<void, ImError>,
): void {
  activeLaunchCommitGuards.set(commandId, guard);
}

export function unregisterLaunchCommitGuard(commandId: string): void {
  activeLaunchCommitGuards.delete(commandId);
}

export function hasActiveLaunchCommitGuard(commandId: string): boolean {
  return activeLaunchCommitGuards.has(commandId);
}

export function setActiveXtworkPolicyHook(hook: XtworkPolicyHook | undefined): void {
  activePolicyHook = hook;
}

export function hasActiveXtworkPolicyHook(): boolean {
  return activePolicyHook !== undefined || policyStoreInitFailed;
}

export function isProtectedXtworkThread(threadId: string | undefined): boolean {
  if (!threadId) return false;
  if (activePolicyHook) return activePolicyHook.isProtectedThread(threadId);
  if (policyStoreInitFailed) return true;
  return isImThread(threadId);
}

export function getXtworkProtectedContext(threadId: string | undefined): TurnExecutionContext | undefined {
  if (!threadId) return undefined;
  return activePolicyHook?.getProtectedContext(threadId);
}

export function findXtworkLeaderByDesktopThread(threadId: string): LeaderRecord | undefined {
  return activePolicyHook?.findLeaderByDesktopThread?.(threadId);
}

export function findXtworkLeaderByCrewThread(threadId: string): LeaderRecord | undefined {
  return activePolicyHook?.findLeaderByCrewThread?.(threadId);
}

export function getXtworkCrewRunByThread(
  threadId: string,
): { readonly crew: CrewRunRecord; readonly leader: LeaderRecord | undefined } | undefined {
  return activePolicyHook?.getCrewRunByThread?.(threadId);
}

export function findXtworkLeaderById(leaderId: string): LeaderRecord | undefined {
  return activePolicyHook?.findLeaderById?.(leaderId);
}

export function getXtworkRunPolicy(runId: string): PersistedRunPolicy | undefined {
  return activePolicyHook?.getRunPolicy?.(runId);
}

export function resolveXtworkRunTriggerOrigin(threadId: string, runId?: string | null): TriggerOrigin | null {
  if (activePolicyHook?.resolveRunTriggerOrigin) {
    return activePolicyHook.resolveRunTriggerOrigin(threadId, runId);
  }
  return isProtectedXtworkThread(threadId) ? "im_inbound" : null;
}

export function persistXtworkDesktopRunPolicy(input: {
  readonly commandId: string;
  readonly threadId: string;
  readonly triggerOrigin: TriggerOrigin;
}): Effect.Effect<PersistedRunPolicy | undefined, ImError> {
  if (activePolicyHook?.persistDesktopRunPolicy) {
    return activePolicyHook.persistDesktopRunPolicy(input);
  }
  return Effect.undefined;
}

export function resolveXtworkProviderPolicy(
  threadId: string,
  runId?: string | null,
  resumingNativeThreadId?: string | null,
): ProviderPolicyState {
  if (activePolicyHook) return activePolicyHook.resolveProviderPolicy(threadId, runId, resumingNativeThreadId);
  if (isImThread(threadId) || policyStoreInitFailed) {
    return { protected: true, policyDigest: null, failClosed: true, policyChanged: false };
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
  return Effect.gen(function* () {
    const launchGuard = activeLaunchCommitGuards.get(commandId);
    if (launchGuard) {
      yield* launchGuard({ threadId, runId });
    }
    if (activePolicyHook) {
      return yield* activePolicyHook.bindRunPolicyInTxn(commandId, threadId, runId);
    }
    if (isImThread(threadId) || policyStoreInitFailed) {
      return yield* imError("Protected run refused: Leader policy service is unavailable.");
    }
    return undefined;
  });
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
  readonly sql?: SqlClient.SqlClient;
  readonly memory?: XtworkImMemory;
  readonly home?: XtworkNavigatorHome;
  readonly items?: NavigatorItemsStore;
  readonly inquiries?: NavigatorInquiriesStore;
  readonly crewScheduler?: CrewScheduler;
  readonly patrols?: NavigatorPatrolService;
  readonly squads?: SquadStore;
  readonly dispatch?: ImDispatcher;
  readonly leaders?: LeaderStore;
  readonly projection?: ProjectionStoreV2["Service"];
  readonly projectStore?: ProjectStoreV2["Service"];
  readonly orchestrator?: OrchestratorV2["Service"];
  readonly projects?: ManagedProjectFolders["Service"];
  readonly settings?: ServerSettingsService["Service"];
  readonly pluginApprovals?: Pick<XtworkPluginApprovals, "list">;
  readonly approvals: ImApprovals;
  readonly pendingBindingSyncs?: Map<string, string>;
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
    const messageId = `xtwork-im:${hashArgs(inbound.key)}`;
    const records = yield* dispatch.orchestrator.getThreadRecords(threadId, ["runs", "messages"]);
    const run = records.runs.find((run) => run.userMessageId === messageId);
    if (run === undefined) return;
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
      if (sendOutcome === "temporary_failure") {
        ackedInBridge.delete(inbound.key);
        if (!replied && current?.liveId) {
          live.delete(inbound.key);
        }
        return;
      }
      live.delete(inbound.key);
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
          .ensureBinding(connId, DEFAULT_LEADER_ID, connPlatform, claimed)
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
      const bridgePauseGen =
        typeof payload.pauseGeneration === "number" && Number.isInteger(payload.pauseGeneration)
          ? payload.pauseGeneration
          : undefined;
      const accepted = yield* dispatch.accept(payload, bridgePauseGen).pipe(Effect.result);
      if (accepted._tag === "Failure") {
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
              activeBinding ?? (yield* leaders.ensureBinding(connId, DEFAULT_LEADER_ID).pipe(Effect.orElseSucceed(() => undefined)));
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

export const syncBridgeBindingsOnce = Effect.fnUntraced(function* (
  leaders: LeaderStore,
  callRaw: (method: string, params?: BridgePayload, signal?: AbortSignal) => Promise<unknown>,
  triggerReplay = false,
  strictOnError = false,
) {
  const defaultLdr = yield* leaders.ensureDefaultLeader();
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
  const listedRes = yield* tryWork((signal) => callRaw("connections.list", {}, signal)).pipe(Effect.result);
  const listedOk =
    listedRes._tag === "Success" &&
    isRecord(listedRes.success) &&
    Array.isArray(listedRes.success.connections);
  if (strictOnError && !listedOk) {
    return yield* imError("IM bridge connections listing failed during startup.");
  }
  const listed = listedOk ? (listedRes.success.connections as unknown[]) : [];
  const bindingsPayload: Array<Record<string, unknown>> = [];
  for (const conn of listed) {
    if (!isRecord(conn) || typeof conn.id !== "string") continue;
    const connPlatform = sanitizeBindingPlatform(conn.platform) ?? undefined;
    const claimed = isConnectionClaimed(conn);
    const bindingRes = yield* leaders
      .ensureBinding(conn.id, DEFAULT_LEADER_ID, connPlatform, claimed)
      .pipe(Effect.result);
    if (bindingRes._tag === "Failure") {
      if (strictOnError) {
        return yield* imError("IM bridge binding persistence failed during startup.");
      }
      continue;
    }
    const binding = bindingRes.success;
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
  const syncRes = yield* tryWork((signal) =>
    callRaw(
      "connections.syncBindings",
      {
        bindings: bindingsPayload,
        leaderStates,
        leaderPauseGenerations,
        leaderPausedById,
        leaderPauseVersions,
        defaultLeaderPaused: defaultLdr.status === "paused",
        defaultLeaderPauseGeneration: defaultLdr.pauseGeneration,
        defaultLeaderPauseVersion: defaultLdr.pauseVersion,
        ...(triggerReplay && listedOk ? { triggerReplay: true } : {}),
      },
      signal,
    ),
  ).pipe(Effect.result);
  const syncedOk = syncRes._tag === "Success";
  if (strictOnError && !syncedOk) {
    return yield* imError("IM bridge binding synchronization failed during startup.");
  }
  return { listedOk, syncedOk, syncedCount: bindingsPayload.length };
});

const readCompanionEnvDir = () => process.env.XTWORK_COMPANION_DIR;

export const reconcileAndBootstrapLeaderRoles = Effect.fnUntraced(function* (input: {
  readonly home: XtworkNavigatorHome;
  readonly leaders: LeaderStore;
}) {
  const { home, leaders } = input;
  const ensuredDefaultLeader = yield* leaders.ensureDefaultLeader();
  const existingLeaders = yield* leaders.listLeaders().pipe(Effect.orElseSucceed(() => [ensuredDefaultLeader]));
  let defaultLeaderRoleSyncOk = true;
  for (const existingLeader of existingLeaders) {
    yield* tryWork(() => home.reconcilePendingMirrorSyncs(existingLeader.id)).pipe(Effect.ignore);
    const roleRecRes = yield* tryWork(() =>
      reconcilePendingRoleSync({ home, leaders, leaderId: existingLeader.id }),
    ).pipe(Effect.result);
    if (roleRecRes._tag === "Failure" && existingLeader.id === ensuredDefaultLeader.id) {
      defaultLeaderRoleSyncOk = false;
    }
  }
  const defaultLeader = (yield* leaders.getLeader(ensuredDefaultLeader.id)) ?? ensuredDefaultLeader;
  const hasPendingDefaultJournal = yield* tryWork(() =>
    home.hasPendingRoleSyncJournal(defaultLeader.id),
  ).pipe(Effect.orElseSucceed(() => true));
  const defaultTpl = getNavigatorTemplate("chief_of_staff");
  if (defaultLeaderRoleSyncOk && !hasPendingDefaultJournal) {
    const inspected = yield* tryWork(() => home.inspectSoulFiles(defaultLeader.id)).pipe(Effect.result);
    if (inspected._tag === "Success") {
      const { soulExists, soulContent, roleExists, roleContent } = inspected.success;
      if (!defaultLeader.role) {
        if (soulExists || roleExists) {
          const canonical = soulExists ? (soulContent ?? "") : (roleContent ?? "");
          if (canonical.length > 0 && Buffer.byteLength(canonical, "utf8") <= MAX_COMPANION_FILE_BYTES) {
            yield* tryWork(() =>
              syncLeaderSoulFilesAndDb({
                home,
                leaders,
                leaderId: defaultLeader.id,
                content: canonical,
                mode: "import",
              }),
            ).pipe(Effect.ignore);
          } else if (canonical.length > 0) {
            const mirrored = yield* tryWork(() =>
              home.restoreSoulFiles(defaultLeader.id, {
                soulExists: true,
                soulContent: canonical,
                roleExists: true,
                roleContent: canonical,
              }),
            ).pipe(Effect.result);
            if (mirrored._tag === "Success") {
              yield* leaders.updateLeader(defaultLeader.id, { role: canonical }).pipe(Effect.ignore);
            }
          } else if (!soulExists || !roleExists || soulContent !== "" || roleContent !== "") {
            yield* tryWork(() =>
              home.restoreSoulFiles(defaultLeader.id, {
                soulExists: true,
                soulContent: "",
                roleExists: true,
                roleContent: "",
              }),
            ).pipe(Effect.ignore);
          }
        } else if (defaultTpl) {
          yield* tryWork(() =>
            syncLeaderSoulFilesAndDb({
              home,
              leaders,
              leaderId: defaultLeader.id,
              content: defaultTpl.soulMarkdown,
            }),
          ).pipe(Effect.ignore);
        }
      } else if (!soulExists || !roleExists) {
        if (Buffer.byteLength(defaultLeader.role, "utf8") <= MAX_COMPANION_FILE_BYTES) {
          yield* tryWork(() =>
            syncLeaderSoulFilesAndDb({
              home,
              leaders,
              leaderId: defaultLeader.id,
              content: defaultLeader.role,
            }),
          ).pipe(Effect.ignore);
        } else {
          yield* tryWork(() =>
            home.restoreSoulFiles(defaultLeader.id, {
              soulExists: true,
              soulContent: defaultLeader.role,
              roleExists: true,
              roleContent: defaultLeader.role,
            }),
          ).pipe(Effect.ignore);
        }
      }
    }
  }
  const syncedDefaultLeader = (yield* leaders.getLeader(defaultLeader.id)) ?? defaultLeader;
  yield* tryWork(() => home.syncNavigatorManifest(syncedDefaultLeader)).pipe(Effect.ignore);
  if (defaultTpl) {
    const existingCrew = yield* tryWork(() =>
      home.readFile({ leaderId: syncedDefaultLeader.id, kind: "crew" }),
    ).pipe(Effect.orElseSucceed(() => ({ content: "", exists: true })));
    if (!existingCrew.exists) {
      yield* tryWork(() =>
        home.writeStaticFile({
          leaderId: syncedDefaultLeader.id,
          kind: "crew",
          content: defaultTpl.crewGuidelinesMarkdown,
        }),
      ).pipe(Effect.ignore);
    }
  }
});

export const layer = Layer.effect(XtworkIm, Effect.gen(function* () {
  const approvals = new ImApprovals();
  const pendingBindingSyncs = new Map<string, string>();
  const events: BridgeEvent[] = [];
  const repliedTurns = new Set<string>();
  const sqlClient = Option.getOrUndefined(yield* Effect.serviceOption(SqlClient.SqlClient));
  const projection = Option.getOrUndefined(yield* Effect.serviceOption(ProjectionStoreV2));
  const projectStore = Option.getOrUndefined(yield* Effect.serviceOption(ProjectStoreV2));
  const orchestrator = Option.getOrUndefined(yield* Effect.serviceOption(OrchestratorV2));
  const projects = Option.getOrUndefined(yield* Effect.serviceOption(ManagedProjectFolders));
  const settings = Option.getOrUndefined(yield* Effect.serviceOption(ServerSettingsService));
  const serverConfig = Option.getOrUndefined(yield* Effect.serviceOption(ServerConfig));
  const leadersResult = yield* makeLeaderStore().pipe(Effect.result);
  const leaders = leadersResult._tag === "Success" ? leadersResult.success : undefined;
  let crewSchedulerRef: CrewScheduler | undefined;

  if (leadersResult._tag === "Failure") {
    yield* Effect.acquireRelease(
      Effect.sync(() => {
        policyStoreInitFailed = true;
        return true;
      }),
      () =>
        Effect.sync(() => {
          policyStoreInitFailed = false;
        }),
    );
  }

  if (leaders) {
    const hook: XtworkPolicyHook = {
      isProtectedThread: leaders.isProtectedThreadSync,
      resolveProviderPolicy: leaders.resolveProviderPolicySync,
      hasPersistedRunPolicy: leaders.hasRunPolicySync,
      bindRunPolicyInTxn: (commandId, threadId, runId) =>
        leaders.bindRunPolicySql(commandId, threadId, runId).pipe(Effect.mapError(imError)),
      publishBoundRunPolicySync: leaders.publishBoundRunPolicySync,
      recordNativeThreadPolicy: (threadId, nativeThreadId, policyDigest) =>
        leaders.recordNativeThreadPolicy(threadId, nativeThreadId, policyDigest).pipe(Effect.mapError(imError)),
      getProtectedContext: leaders.getProtectedContextSync,
      findLeaderByDesktopThread: leaders.findLeaderByDesktopThreadSync,
      findLeaderByCrewThread: (threadId) => {
        const crewRun = crewSchedulerRef?.getCrewByThreadIdSync(threadId);
        if (!crewRun || (crewRun.state !== "launching" && crewRun.state !== "running")) {
          return undefined;
        }
        return leaders.findLeaderByIdSync(crewRun.leaderId);
      },
      getCrewRunByThread: (threadId) => {
        const crewRun = crewSchedulerRef?.getCrewByThreadIdSync(threadId);
        if (!crewRun) return undefined;
        return {
          crew: crewRun,
          leader: leaders.findLeaderByIdSync(crewRun.leaderId),
        };
      },
      findLeaderById: leaders.findLeaderByIdSync,
      getRunPolicy: leaders.getRunPolicySync,
      resolveRunTriggerOrigin: leaders.resolveRunTriggerOriginSync,
      persistDesktopRunPolicy: ({ commandId, threadId, triggerOrigin }) => {
        const crewRun = crewSchedulerRef?.getCrewByThreadIdSync(threadId);
        const leader = crewRun
          ? leaders.findLeaderByIdSync(crewRun.leaderId)
          : leaders.findLeaderByDesktopThreadSync(threadId);
        const leaderId =
          leader?.id ??
          crewRun?.leaderId ??
          extractLeaderIdFromDesktopThread(threadId) ??
          DEFAULT_LEADER_ID;
        return leaders
          .persistPolicyBeforeLaunch({
            commandId,
            threadId,
            context: { ...desktopContext, leaderId, triggerOrigin },
          })
          .pipe(Effect.mapError(imError));
      },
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

  const options = yield* Effect.try({ try: bridgeOptions, catch: imError }).pipe(Effect.orElseSucceed(() => undefined));
  const companionRoot =
    options?.companionDir ??
    readCompanionEnvDir() ??
    (serverConfig ? join(serverConfig.stateDir, "companion") : undefined);

  const memory = companionRoot ? new XtworkImMemory(companionRoot) : undefined;
  const home = companionRoot ? new XtworkNavigatorHome(companionRoot) : undefined;
  if (memory) {
    yield* tryWork(() => memory.ensureMigrated(DEFAULT_LEADER_ID));
  }
  const items = leaders ? yield* makeNavigatorItemsStore().pipe(Effect.orElseSucceed(() => undefined)) : undefined;
  const inquiries = leaders ? yield* makeNavigatorInquiriesStore().pipe(Effect.orElseSucceed(() => undefined)) : undefined;
  const slotArbiter = leaders ? yield* makeSlotArbiter().pipe(Effect.orElseSucceed(() => undefined)) : undefined;
  const crewScheduler =
    leaders && items && inquiries && slotArbiter
      ? yield* makeCrewScheduler({
          leaders,
          items,
          inquiries,
          slotArbiter,
          ...(projection ? { projection } : {}),
          ...(projectStore ? { projectStore } : {}),
          ...(orchestrator ? { orchestrator } : {}),
          ...(settings ? { settings } : {}),
          resolveTriggerOrigin: resolveXtworkRunTriggerOrigin,
        }).pipe(Effect.orElseSucceed(() => undefined))
      : undefined;
  crewSchedulerRef = crewScheduler;
  const patrols =
    leaders && items
      ? yield* makeNavigatorPatrolService({
          leaders,
          items,
          ...(projection ? { projection } : {}),
          ...(projectStore ? { projectStore } : {}),
          ...(orchestrator ? { orchestrator } : {}),
          ...(settings ? { settings } : {}),
        }).pipe(Effect.orElseSucceed(() => undefined))
      : undefined;
  const squads =
    leaders && items && inquiries && crewScheduler && slotArbiter
      ? yield* makeSquadStore({
          leaders,
          items,
          inquiries,
          crewScheduler,
          slotArbiter,
          ...(projection ? { projection } : {}),
          ...(projectStore ? { projectStore } : {}),
          ...(orchestrator ? { orchestrator } : {}),
          ...(projects ? { projects } : {}),
          ...(settings ? { settings } : {}),
        }).pipe(Effect.orElseSucceed(() => undefined))
      : undefined;

  if (inquiries && home) {
    yield* inquiries.reconcilePendingHomeWriteJournals(home).pipe(Effect.ignore);
  }
  if (leaders && home) {
    yield* reconcileAndBootstrapLeaderRoles({ home, leaders });
  }

  if (leaders && items && inquiries && home && crewScheduler && patrols) {
    const controlPlaneRuntime = {
      leaders,
      items,
      inquiries,
      home,
      crewScheduler,
      patrols,
      ...(squads ? { squads } : {}),
    };
    yield* Effect.acquireRelease(
      Effect.sync(() => {
        setActiveNavigatorControlPlaneRuntime(controlPlaneRuntime);
        return controlPlaneRuntime;
      }),
      () => Effect.sync(() => setActiveNavigatorControlPlaneRuntime(undefined)),
    );
    const crewHooks = {
      checkDelegationAllowed: crewScheduler.checkDelegationAllowed,
      withAutoDelegation: crewScheduler.withAutoDelegation,
      getCrewByThreadId: (threadId: string) =>
        crewScheduler.getCrewByThreadId(threadId).pipe(Effect.orElseSucceed(() => undefined)),
    };
    yield* Effect.acquireRelease(
      Effect.sync(() => {
        setActiveCrewHookController(crewHooks);
        return crewHooks;
      }),
      () => Effect.sync(() => setActiveCrewHookController(undefined)),
    );
    const homeHook = {
      loadPromptContext: (input: {
        readonly threadId: string;
        readonly runId?: string | null | undefined;
        readonly userMessageId?: string | null | undefined;
      }) =>
        Effect.gen(function* () {
          if (isProtectedXtworkThread(input.threadId)) return "";
          const crewRun = yield* crewScheduler.getCrewByThreadId(input.threadId);
          if (crewRun) {
            if (crewRun.state !== "launching" && crewRun.state !== "running") return "";
            const crewLeader = yield* leaders.getLeader(crewRun.leaderId);
            if (!crewLeader || crewLeader.status !== "active") return "";
            const crewManual = yield* tryWork(() =>
              home.readFile({ leaderId: crewLeader.id, kind: "crew", triggerOrigin: "desktop_user" }),
            ).pipe(Effect.orElseSucceed(() => ({ content: "" })));
            const linkedItem = crewRun.itemId
              ? yield* items
                  .getItem(crewRun.itemId)
                  .pipe(Effect.map((item) => (item && item.leaderId === crewRun.leaderId ? item : undefined)))
              : undefined;
            return [
              `<navigator_crew_context crewId="${crewRun.crewId}" leaderId="${crewLeader.id}" maxAutoDelegations="${crewScheduler.budget.maxAutoDelegationsPerCrew}">`,
              crewManual.content ? `<crew_manual>\n${truncateCodePoints(crewManual.content, 3000)}\n</crew_manual>` : "",
              linkedItem ? `<linked_item id="${linkedItem.id}" doneMeans="${linkedItem.doneMeans}">${linkedItem.title}</linked_item>` : "",
              `</navigator_crew_context>`,
            ]
              .filter(Boolean)
              .join("\n");
          }
          const desktopLeader = leaders.findLeaderByDesktopThreadSync(input.threadId);
          if (
            !desktopLeader ||
            desktopLeader.status !== "active" ||
            desktopLeader.pinnedThreadId !== input.threadId
          ) {
            return "";
          }
          const triggerOrigin =
            resolveXtworkRunTriggerOrigin(input.threadId, input.runId) ??
            (input.runId ? "auto" : "desktop_user");
          const [openItems, owedEvents, pendingInqs, slotBudget, squadsSummaryText] = yield* Effect.all([
            items.listItems({ leaderId: desktopLeader.id, includeClosed: false, limit: 12 }),
            items.listOwedMailEvents(desktopLeader.id).pipe(Effect.orElseSucceed(() => [])),
            inquiries.listInquiries({ leaderId: desktopLeader.id, statuses: ["pending"], limit: 20 }),
            crewScheduler.getSlotBudget(),
            squads
              ? squads.buildPromptSummaryForLeader(desktopLeader.id).pipe(Effect.orElseSucceed(() => ""))
              : Effect.succeed(""),
          ]);
          const itemLines = openItems.map(
            (item) =>
              `- [${item.status}|v${item.version}] ${item.title} (id=${item.id}; done_means=${item.doneMeans})`,
          );
          if (owedEvents.length > 0) {
            itemLines.push(
              `Pending updates (${owedEvents.length}): ` +
                owedEvents
                  .slice(0, 6)
                  .map((evt) => `${evt.itemId}:${evt.action}`)
                  .join(", "),
            );
          }
          const itemsSummaryText = itemLines.join("\n");
          const crewSummaryText = `Global Crew slots: ${slotBudget.activeGlobal}/${slotBudget.maxGlobal}; queued: ${slotBudget.queuedCount}`;
          return yield* Effect.tryPromise(() =>
            home.buildDesktopPromptContext({
              leader: desktopLeader,
              triggerOrigin,
              itemsSummaryText,
              crewSummaryText,
              ...(squadsSummaryText ? { squadsSummaryText } : {}),
              pendingInquiriesCount: pendingInqs.length,
            }),
          ).pipe(Effect.orElseSucceed(() => ""));
        }).pipe(Effect.orElseSucceed(() => "")),
    };
    yield* Effect.acquireRelease(
      Effect.sync(() => {
        setActiveNavigatorHomeContextHook(homeHook);
        return homeHook;
      }),
      () => Effect.sync(() => setActiveNavigatorHomeContextHook(undefined)),
    );

    yield* forkParked(
      Effect.gen(function* () {
        yield* crewScheduler.reconcileCrewRuns().pipe(Effect.ignore);
        yield* crewScheduler.flushPendingDigests().pipe(Effect.ignore);
        if (squads) {
          yield* squads.reconcileHandoffs().pipe(Effect.ignore);
        }
      }).pipe(Effect.repeat(Schedule.spaced("5 seconds"))),
    );
    yield* forkParked(
      Effect.gen(function* () {
        yield* items.wakeDueSnoozedItems().pipe(Effect.ignore);
        yield* patrols.runDuePatrols().pipe(Effect.ignore);
      }).pipe(Effect.repeat(Schedule.spaced("60 seconds"))),
    );
  }

  const defaultService: ImService = {
    approvals,
    pendingBindingSyncs,
    ...(sqlClient ? { sql: sqlClient } : {}),
    ...(memory ? { memory } : {}),
    ...(home ? { home } : {}),
    ...(items ? { items } : {}),
    ...(inquiries ? { inquiries } : {}),
    ...(crewScheduler ? { crewScheduler } : {}),
    ...(patrols ? { patrols } : {}),
    ...(squads ? { squads } : {}),
    ...(leaders ? { leaders } : {}),
    ...(projection ? { projection } : {}),
    ...(projectStore ? { projectStore } : {}),
    ...(orchestrator ? { orchestrator } : {}),
    ...(projects ? { projects } : {}),
    ...(settings ? { settings } : {}),
    markReplySucceeded: (turnId: string) => { repliedTurns.add(turnId); },
    hasReplySucceeded: (turnId: string) => repliedTurns.has(turnId),
    eventsSince: (after: number) => events.filter((item) => item.sequence > after),
  };
  if (options === undefined || leaders === undefined || memory === undefined) return defaultService;

  const dispatch = yield* makeDispatcher(options.dataDir, memory, leaders);
  const queue = yield* Queue.unbounded<BridgeEvent>();
  const epoch = (yield* Clock.currentTimeMillis) * 1000;
  let sequence = epoch;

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
          await runSync(syncBridgeBindingsOnce(leaders, callRaw, true, true));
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
    Effect.catch(() => Effect.logWarning("An IM bridge notification could not be processed.")),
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
const failure = (error: string, status: number) => response({ error }, status);

const loadProjectTitleById = (projectStore?: ProjectStoreV2["Service"]) =>
  projectStore
    ? projectStore.listShells().pipe(
        Effect.map((shells) => new Map<string, string>(shells.map((shell) => [shell.id, shell.title]))),
        Effect.orElseSucceed(() => new Map<string, string>()),
      )
    : Effect.succeed(new Map<string, string>());

const ensureLeaderDesktopThread = Effect.fnUntraced(function* (
  service: ImService,
  leaderId: string,
  forceNew: boolean,
) {
  if (!service.leaders || !service.orchestrator || !service.projects) {
    return yield* imError("Leader workspace service is unavailable.");
  }
  const leader = yield* service.leaders.getLeader(leaderId);
  if (!leader || leader.status === "archived") return yield* imError("Leader not found.");
  let previousActiveThreadId: ThreadId | undefined;
  if (leader.pinnedThreadId) {
    const existing = yield* service.orchestrator.getThreadShell(ThreadId.make(leader.pinnedThreadId));
    if (existing !== null && existing.deletedAt === null && existing.archivedAt === null) {
      if (!forceNew) {
        return { leader, threadId: leader.pinnedThreadId };
      }
      previousActiveThreadId = ThreadId.make(leader.pinnedThreadId);
    }
  }
  const { projectId } = yield* service.projects.ensureScratchProject;
  const modelSelection = yield* resolveDefaultXiaotongModelSelection(service.settings);
  const threadId = ThreadId.make(`xtwork-leader-${leader.id}-${randomUUID().slice(0, 8)}`);
  const commandId = CommandId.make(`leader-thread:${leader.id}:${Date.now()}:${randomUUID().slice(0, 6)}`);
  yield* service.orchestrator.dispatch({
    type: "thread.create",
    commandId,
    threadId,
    projectId,
    title: leader.name,
    modelSelection,
    worktreePath: null,
    branch: null,
    runtimeMode: "approval-required",
    interactionMode: "default",
    createdBy: "user",
    creationSource: "server",
  });
  if (forceNew && previousActiveThreadId !== undefined) {
    const archiveRes = yield* service.orchestrator
      .dispatch({
        type: "thread.archive",
        commandId: CommandId.make(`leader-archive:${leader.id}:${Date.now()}:${randomUUID().slice(0, 6)}`),
        threadId: previousActiveThreadId,
      })
      .pipe(Effect.result);
    if (archiveRes._tag === "Failure") {
      yield* service.orchestrator
        .dispatch({
          type: "thread.archive",
          commandId: CommandId.make(`leader-rollback:${leader.id}:${Date.now()}:${randomUUID().slice(0, 6)}`),
          threadId,
        })
        .pipe(Effect.ignore);
      return yield* archiveRes.failure;
    }
  }
  const updated = (yield* service.leaders.updateLeader(leader.id, { pinnedThreadId: threadId })) ?? leader;
  return { leader: updated, threadId };
});

interface ConnectionSyncState {
  readonly rawConnections: readonly unknown[];
  readonly confirmedByConnId: ReadonlyMap<string, Record<string, unknown>>;
  readonly syncSucceeded: boolean;
  readonly syncAttemptPauseVersionByConn: ReadonlyMap<string, number>;
}

const syncConnectionsWithLeaders = Effect.fnUntraced(function* (
  service: ImService,
  allLeaders: readonly LeaderRecord[],
): Effect.fn.Return<ConnectionSyncState> {
  const leadersStore = service.leaders!;
  const rawConnections = service.host?.available
    ? yield* call(service.host, "connections.list", {}).pipe(
        Effect.map((val) => (isRecord(val) && Array.isArray(val.connections) ? val.connections : [])),
        Effect.orElseSucceed(() => []),
      )
    : [];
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
  const existingBindingByConn = new Map(
    (yield* leadersStore.listBindings().pipe(Effect.orElseSucceed(() => [] as LeaderBindingRecord[]))).map((b) => [
      b.connectionId,
      b,
    ]),
  );
  const toSync: Array<Record<string, unknown>> = [];
  const syncAttemptPauseVersionByConn = new Map<string, number>();
  for (const conn of rawConnections) {
    if (isRecord(conn) && typeof conn.id === "string") {
      const connPlatform = sanitizeBindingPlatform(conn.platform) ?? undefined;
      const claimed = isConnectionClaimed(conn);
      let binding = existingBindingByConn.get(conn.id);
      if (!binding) {
        binding = yield* leadersStore.ensureBinding(conn.id, DEFAULT_LEADER_ID, connPlatform, claimed).pipe(
          Effect.orElseSucceed(() => undefined),
        );
        if (binding) {
          existingBindingByConn.set(conn.id, binding);
        }
      }
      if (binding && ((connPlatform && binding.platform !== connPlatform) || (claimed && !binding.claimed))) {
        yield* leadersStore
          .recordBindingPlatform(conn.id, connPlatform ?? binding.platform ?? "", claimed)
          .pipe(Effect.ignore);
        binding = {
          ...binding,
          ...(connPlatform ? { platform: connPlatform } : {}),
          ...(claimed ? { claimed: true } : {}),
        };
        existingBindingByConn.set(conn.id, binding);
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
  return { rawConnections, confirmedByConnId, syncSucceeded, syncAttemptPauseVersionByConn };
});

const resolveLeaderConnections = (
  service: ImService,
  leader: LeaderRecord,
  latestLeader: LeaderRecord,
  refreshedBindings: readonly LeaderBindingRecord[],
  syncState: ConnectionSyncState,
) => {
  const bindingByConnId = new Map(refreshedBindings.map((b) => [b.connectionId, b]));
  return Effect.forEach(
    syncState.rawConnections.filter((conn) => isRecord(conn) && typeof conn.id === "string" && bindingByConnId.has(conn.id)),
    (conn) => {
      if (!isRecord(conn) || typeof conn.id !== "string") return Effect.succeed(conn);
      const b = bindingByConnId.get(conn.id);
      if (!b) return Effect.succeed(conn);
      const freshConn = syncState.confirmedByConnId.get(conn.id) ?? conn;
      const syncedInThisCall = syncState.syncSucceeded && syncState.confirmedByConnId.has(conn.id);
      const confirmedPauseVersion = syncedInThisCall
        ? (syncState.syncAttemptPauseVersionByConn.get(conn.id) ?? leader.pauseVersion)
        : leader.pauseVersion;
      const hasUnconfirmedPending = !syncedInThisCall && service.pendingBindingSyncs?.has(conn.id) === true;
      const tupleMatches =
        !hasUnconfirmedPending &&
        confirmedPauseVersion >= latestLeader.pauseVersion &&
        bindingMatchesConnection(freshConn, b, latestLeader.status === "paused");
      if (tupleMatches) {
        return clearPendingBindingSyncIfCurrent(service, b, confirmedPauseVersion, {
          activeBinding: b,
          ownerLeader: latestLeader,
        }).pipe(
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
      return markPendingBindingSyncIfCurrent(service, b, latestLeader.pauseVersion, {
        activeBinding: b,
        ownerLeader: latestLeader,
      }).pipe(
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
};

const EMPTY_ITEMS_SUMMARY: NavigatorItemsSummary = {
  openCount: 0,
  inProgressCount: 0,
  waitingUserCount: 0,
  snoozedCount: 0,
  doneCount: 0,
  cancelledCount: 0,
  owedMailCount: 0,
};

const EMPTY_CREW_BUDGET: CrewSlotBudgetView = {
  maxGlobal: DEFAULT_CREW_BUDGET.maxGlobalConcurrentCrew,
  maxPerProject: DEFAULT_CREW_BUDGET.maxPerProjectConcurrentCrew,
  activeGlobal: 0,
  activeByProject: {},
  activeCrewIds: [],
  queuedCount: 0,
};

const EMPTY_PATROL_SUMMARY: PatrolSummaryView = {
  totalCount: 0,
  enabledCount: 0,
  lastOutcome: null,
  tokensAvoidedTotal: 0,
};

const resolveUnlistedPluginApprovalTargets = Effect.fnUntraced(function* (
  service: ImService,
  pluginApprovals: Pick<XtworkPluginApprovals, "list"> | undefined,
  snapshotThreads: ReadonlyArray<{ readonly id: string }>,
): Effect.fn.Return<ReadonlyMap<string, NavigatorTargetThread>> {
  const map = new Map<string, NavigatorTargetThread>();
  const getShell = service.orchestrator
    ? (tid: ThreadId) =>
        service.orchestrator!.getThreadShell(tid).pipe(Effect.mapError((cause) => imError(cause)))
    : service.projection
      ? (tid: ThreadId) =>
          service.projection!.getThreadShell(tid).pipe(Effect.mapError((cause) => imError(cause)))
      : undefined;
  if (!pluginApprovals || !getShell) return map;
  const snapshotIds = new Set(snapshotThreads.map((t) => String(t.id)));
  const missingIds = [
    ...new Set(
      pluginApprovals
        .list()
        .map((item) => item.threadId)
        .filter((tid) => !snapshotIds.has(tid)),
    ),
  ];
  for (const tid of missingIds) {
    const shellRes = yield* getShell(ThreadId.make(tid)).pipe(Effect.result);
    if (shellRes._tag === "Failure") {
      map.set(tid, { threadId: tid, ancestorThreadIds: ["__unresolved_ancestor__"] });
      continue;
    }
    const shell = shellRes.success;
    const target = yield* buildNavigatorTargetThread(
      getShell,
      shell ?? { id: tid, checkAncestors: true },
    ).pipe(
      Effect.orElseSucceed(() => ({
        threadId: tid,
        ancestorThreadIds: ["__unresolved_ancestor__"],
      })),
    );
    map.set(tid, target);
  }
  return map;
});

const fetchLeaderOverview = Effect.fnUntraced(function* (
  service: ImService,
  leaderId: string,
  pluginApprovals?: Pick<XtworkPluginApprovals, "list">,
) {
  if (!service.leaders) return yield* imError("Leader service is unavailable.");
  const leader =
    (yield* service.leaders.getLeader(leaderId)) ??
    (leaderId === DEFAULT_LEADER_ID ? yield* service.leaders.ensureDefaultLeader() : undefined);
  if (!leader) return yield* imError("Leader not found.");
  const allLeaders = yield* service.leaders.listLeaders();
  const syncState = yield* syncConnectionsWithLeaders(service, allLeaders);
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
  const unlistedPluginApprovalTargets = yield* resolveUnlistedPluginApprovalTargets(
    service,
    pluginApprovals,
    snapshot.threads,
  );
  const projectTitleById = yield* loadProjectTitleById(service.projectStore);

  const latestLeader = (yield* service.leaders.getLeader(leader.id)) ?? leader;
  const refreshedBindings = yield* service.leaders.listBindings(latestLeader.id);
  const connections = yield* resolveLeaderConnections(service, leader, latestLeader, refreshedBindings, syncState);

  const ownerNeedsYou = buildOwnerNeedsYou({
    caller: { ...desktopContext, leaderId: latestLeader.id },
    leader: latestLeader,
    snapshotSequence: snapshot.snapshotSequence,
    snapshotThreads: snapshot.threads,
    projectTitleById,
    leaderStore: service.leaders,
    approvals: service.approvals,
    pluginApprovals,
    unlistedPluginApprovalTargets,
  });

  const boundPlatforms = yield* service.leaders.listBoundPlatforms(latestLeader.id);
  const [inquiries, itemsSummary, crewBudget, patrolsSummary] = yield* Effect.all([
    service.inquiries
      ? service.inquiries
          .listInquiries({ leaderId: latestLeader.id, statuses: ["pending"], limit: 50 })
          .pipe(Effect.orElseSucceed(() => [] as NavigatorInquiryRecord[]))
      : Effect.succeed([] as NavigatorInquiryRecord[]),
    service.items
      ? service.items.summarizeLeader(latestLeader.id).pipe(Effect.orElseSucceed(() => EMPTY_ITEMS_SUMMARY))
      : Effect.succeed(EMPTY_ITEMS_SUMMARY),
    service.crewScheduler
      ? service.crewScheduler.getSlotBudget().pipe(Effect.orElseSucceed(() => EMPTY_CREW_BUDGET))
      : Effect.succeed(EMPTY_CREW_BUDGET),
    service.patrols
      ? service.patrols.summarizeLeader(latestLeader.id).pipe(Effect.orElseSucceed(() => EMPTY_PATROL_SUMMARY))
      : Effect.succeed(EMPTY_PATROL_SUMMARY),
  ]);

  return {
    leader: latestLeader,
    bindings: refreshedBindings,
    boundPlatforms,
    connections,
    pausedPending,
    needsYou: ownerNeedsYou.awareness,
    approvals: ownerNeedsYou.approvals,
    pluginApprovals: ownerNeedsYou.pluginApprovals,
    inquiries,
    itemsSummary,
    crewBudget,
    patrolsSummary,
  };
});

const fetchAllLeaderOverviews = Effect.fnUntraced(function* (
  service: ImService,
  leaders: readonly LeaderRecord[],
  pluginApprovals?: Pick<XtworkPluginApprovals, "list">,
) {
  const leadersStore = service.leaders!;
  const syncState = yield* syncConnectionsWithLeaders(service, leaders);
  const allPaused = service.host?.available
    ? yield* call(service.host, "paused.list", {}).pipe(
        Effect.map((val) => (isRecord(val) && Array.isArray(val.items) ? val.items : [])),
        Effect.orElseSucceed(() => []),
      )
    : [];
  const pausedByLeaderId = new Map<string, unknown[]>();
  for (const item of allPaused) {
    const ownerId =
      isRecord(item) && typeof item.leaderId === "string" && item.leaderId.length > 0
        ? item.leaderId
        : DEFAULT_LEADER_ID;
    const bucket = pausedByLeaderId.get(ownerId) ?? [];
    bucket.push(item);
    pausedByLeaderId.set(ownerId, bucket);
  }
  const snapshot = service.projection
    ? yield* service.projection.getAgentAwarenessSnapshot().pipe(
        Effect.orElseSucceed(() => ({ snapshotSequence: 0, threads: [] })),
      )
    : { snapshotSequence: 0, threads: [] };
  const unlistedPluginApprovalTargets = yield* resolveUnlistedPluginApprovalTargets(
    service,
    pluginApprovals,
    snapshot.threads,
  );
  const projectTitleById = yield* loadProjectTitleById(service.projectStore);
  const latestLeaders = yield* leadersStore.listLeaders();
  const latestLeaderById = new Map(latestLeaders.map((item) => [item.id, item]));
  const allBindings = yield* leadersStore.listBindings();
  const bindingsByLeaderId = new Map<string, LeaderBindingRecord[]>();
  for (const binding of allBindings) {
    const bucket = bindingsByLeaderId.get(binding.leaderId) ?? [];
    bucket.push(binding);
    bindingsByLeaderId.set(binding.leaderId, bucket);
  }
  const boundPlatformsByLeader = yield* leadersStore.listAllBoundPlatformsByLeader();
  const [allPendingInquiries, itemsSummaryByLeader, crewBudget, patrolsSummaryByLeader] = yield* Effect.all([
    service.inquiries
      ? service.inquiries
          .listInquiries({ statuses: ["pending"], limit: 200 })
          .pipe(Effect.orElseSucceed(() => [] as NavigatorInquiryRecord[]))
      : Effect.succeed([] as NavigatorInquiryRecord[]),
    service.items
      ? service.items
          .summarizeAllLeaders()
          .pipe(Effect.orElseSucceed(() => new Map<string, NavigatorItemsSummary>()))
      : Effect.succeed(new Map<string, NavigatorItemsSummary>()),
    service.crewScheduler
      ? service.crewScheduler.getSlotBudget().pipe(Effect.orElseSucceed(() => EMPTY_CREW_BUDGET))
      : Effect.succeed(EMPTY_CREW_BUDGET),
    service.patrols
      ? service.patrols
          .summarizeAllLeaders()
          .pipe(Effect.orElseSucceed(() => new Map<string, PatrolSummaryView>()))
      : Effect.succeed(new Map<string, PatrolSummaryView>()),
  ]);
  const inquiriesByLeaderId = new Map<string, NavigatorInquiryRecord[]>();
  for (const inq of allPendingInquiries) {
    const bucket = inquiriesByLeaderId.get(inq.leaderId) ?? [];
    bucket.push(inq);
    inquiriesByLeaderId.set(inq.leaderId, bucket);
  }

  return yield* Effect.forEach(leaders, (leader) =>
    Effect.gen(function* () {
      const latestLeader = latestLeaderById.get(leader.id) ?? leader;
      const refreshedBindings = bindingsByLeaderId.get(latestLeader.id) ?? [];
      const connections = yield* resolveLeaderConnections(service, leader, latestLeader, refreshedBindings, syncState);
      const pausedPending = pausedByLeaderId.get(latestLeader.id) ?? [];
      const ownerNeedsYou = buildOwnerNeedsYou({
        caller: { ...desktopContext, leaderId: latestLeader.id },
        leader: latestLeader,
        snapshotSequence: snapshot.snapshotSequence,
        snapshotThreads: snapshot.threads,
        projectTitleById,
        leaderStore: leadersStore,
        approvals: service.approvals,
        pluginApprovals,
        unlistedPluginApprovalTargets,
      });
      const boundPlatforms = boundPlatformsByLeader.get(latestLeader.id) ?? [];
      return {
        leader: latestLeader,
        bindings: refreshedBindings,
        boundPlatforms,
        connections,
        pausedPending,
        needsYou: ownerNeedsYou.awareness,
        approvals: ownerNeedsYou.approvals,
        pluginApprovals: ownerNeedsYou.pluginApprovals,
        inquiries: inquiriesByLeaderId.get(latestLeader.id) ?? [],
        itemsSummary: itemsSummaryByLeader.get(latestLeader.id) ?? EMPTY_ITEMS_SUMMARY,
        crewBudget,
        patrolsSummary: patrolsSummaryByLeader.get(latestLeader.id) ?? EMPTY_PATROL_SUMMARY,
      };
    }),
  );
});

const createLeaderRecordsInTx = Effect.fnUntraced(function* (
  service: ImService,
  input: {
    readonly id?: string;
    readonly name: string;
    readonly avatar?: string;
    readonly role?: string;
    readonly awarenessScope?: { readonly kind: "all_local" | "projects" | "none"; readonly projectIds: readonly string[] };
    readonly dispatchProjectIds?: readonly string[];
    readonly capabilityTier?: CapabilityTier;
    readonly pluginToolPolicy?: NavigatorPluginToolPolicy;
    readonly templateId?: string;
    readonly enableDefaultPatrols?: boolean;
    readonly imPolicy?: ImDelegationPolicy;
    readonly lang?: string;
  },
  options?: { readonly skipCacheUpdate?: boolean },
) {
  const leadersStore = service.leaders!;
  const template = input.templateId ? getNavigatorTemplate(input.templateId) : undefined;
  const isEn = input.lang === "en";
  const effectiveRoleText =
    input.role !== undefined
      ? input.role
      : template
        ? isEn
          ? template.soulMarkdownEn
          : template.soulMarkdown
        : undefined;
  const leaderId = input.id ?? `leader-${randomUUID().slice(0, 8)}`;
  const created = yield* leadersStore
    .createLeader(
      {
        id: leaderId,
        name: input.name,
        ...(input.avatar !== undefined
          ? { avatar: input.avatar }
          : template
            ? { avatar: template.avatar }
            : {}),
        ...(effectiveRoleText !== undefined ? { role: effectiveRoleText } : {}),
        ...(input.awarenessScope ? { awarenessScope: input.awarenessScope } : {}),
        ...(input.dispatchProjectIds ? { dispatchProjectIds: input.dispatchProjectIds } : {}),
        capabilityTier: input.capabilityTier ?? template?.defaultCapabilityTier ?? "propose",
        ...(input.pluginToolPolicy ? { pluginToolPolicy: input.pluginToolPolicy } : {}),
        ...(template ? { templateId: template.id } : {}),
        ...(input.imPolicy ? { imPolicy: input.imPolicy } : {}),
      },
      options,
    )
    .pipe(Effect.mapError((cause) => imError(cause)));

  const seededPatrols: PatrolRecord[] = [];
  if (template && input.enableDefaultPatrols !== false && service.patrols) {
    for (const preset of template.defaultPatrols) {
      const patrol = yield* service.patrols
        .createPatrol({
          leaderId: created.id,
          name: isEn ? preset.nameEn : preset.name,
          kind: preset.kind,
          enabled: true,
          intervalMinutes: preset.intervalMinutes,
          projectIds: created.dispatchProjectIds,
          config: preset.config,
        })
        .pipe(Effect.orElseSucceed(() => undefined));
      if (patrol) seededPatrols.push(patrol);
    }
  }
  return { leader: created, patrols: seededPatrols, effectiveRoleText, template, isEn };
});

const seedLeaderHomeFiles = Effect.fnUntraced(function* (
  service: ImService,
  seeded: {
    readonly leader: LeaderRecord;
    readonly patrols: readonly PatrolRecord[];
    readonly effectiveRoleText: string | undefined;
    readonly template: ReturnType<typeof getNavigatorTemplate>;
    readonly isEn: boolean;
  },
  options?: { readonly skipRoleWrite?: boolean },
) {
  if (!options?.skipRoleWrite && service.memory && seeded.effectiveRoleText) {
    yield* tryWork(() =>
      service.memory!.write("role", seeded.effectiveRoleText!, undefined, seeded.leader.id),
    ).pipe(Effect.ignore);
  }
  if (service.home) {
    if (seeded.effectiveRoleText) {
      yield* tryWork(() =>
        service.home!.writeStaticFile({
          leaderId: seeded.leader.id,
          kind: "soul",
          content: seeded.effectiveRoleText!,
        }),
      ).pipe(Effect.ignore);
    }
    const tpl = seeded.template;
    if (tpl) {
      yield* tryWork(() =>
        service.home!.writeStaticFile({
          leaderId: seeded.leader.id,
          kind: "crew",
          content: seeded.isEn ? tpl.crewGuidelinesMarkdownEn : tpl.crewGuidelinesMarkdown,
        }),
      ).pipe(Effect.ignore);
    }
    const projectTitles = yield* loadProjectTitleById(service.projectStore);
    yield* tryWork(() =>
      service.home!.syncNavigatorManifest(seeded.leader, {
        projectTitles,
        enabledPatrolCount: seeded.patrols.filter((p) => p.enabled).length,
      }),
    ).pipe(Effect.ignore);
  }
});

const createAndSeedLeader = Effect.fnUntraced(function* (
  service: ImService,
  input: Parameters<typeof createLeaderRecordsInTx>[1],
) {
  const leaderId = input.id ?? `leader-${randomUUID().slice(0, 8)}`;
  const isEn = input.lang === "en";
  const template = input.templateId ? getNavigatorTemplate(input.templateId) : undefined;
  const effectiveRoleText =
    input.role !== undefined
      ? input.role
      : template
        ? isEn
          ? template.soulMarkdownEn
          : template.soulMarkdown
        : undefined;
  if (service.memory && effectiveRoleText) {
    yield* tryWork(() => service.memory!.write("role", effectiveRoleText, undefined, leaderId));
  }
  const seeded = yield* createLeaderRecordsInTx(service, { ...input, id: leaderId });
  yield* seedLeaderHomeFiles(service, seeded, { skipRoleWrite: true });
  return { leader: seeded.leader, patrols: seeded.patrols };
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
  preloaded?: { readonly activeBinding?: LeaderBindingRecord; readonly ownerLeader?: LeaderRecord },
) {
  if (!service.pendingBindingSyncs) return;
  if (binding.epoch < getHighestBindingEpoch(service, binding.connectionId)) return;
  if (!service.leaders) {
    service.pendingBindingSyncs.set(binding.connectionId, bindingSyncToken(binding.bindingId, expectedPauseVersion));
    return;
  }
  const currentRes =
    preloaded?.activeBinding && preloaded.activeBinding.connectionId === binding.connectionId
      ? ({ _tag: "Success" as const, success: preloaded.activeBinding })
      : yield* service.leaders.activeBindingForConnection(binding.connectionId).pipe(Effect.result);
  if (binding.epoch < getHighestBindingEpoch(service, binding.connectionId)) return;
  if (currentRes._tag === "Failure") {
    service.pendingBindingSyncs.set(binding.connectionId, bindingSyncToken(binding.bindingId, expectedPauseVersion));
    return;
  }
  if (currentRes.success?.bindingId === binding.bindingId) {
    const ownerRes =
      preloaded?.ownerLeader && preloaded.ownerLeader.id === currentRes.success.leaderId
        ? ({ _tag: "Success" as const, success: preloaded.ownerLeader })
        : yield* service.leaders.getLeader(currentRes.success.leaderId).pipe(Effect.result);
    const livePauseVersion = ownerRes._tag === "Success" ? (ownerRes.success?.pauseVersion ?? 0) : expectedPauseVersion;
    const tokenPauseVersion = Math.max(expectedPauseVersion, livePauseVersion);
    service.pendingBindingSyncs.set(binding.connectionId, bindingSyncToken(binding.bindingId, tokenPauseVersion));
  }
});

const clearPendingBindingSyncIfCurrent = Effect.fnUntraced(function* (
  service: ImService,
  binding: { readonly connectionId: string; readonly bindingId: string; readonly leaderId?: string; readonly epoch: number },
  confirmedPauseVersion?: number,
  preloaded?: { readonly activeBinding?: LeaderBindingRecord; readonly ownerLeader?: LeaderRecord },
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
  const currentBinding = preloaded?.activeBinding
    ? preloaded.activeBinding
    : yield* service.leaders.activeBindingForConnection(binding.connectionId).pipe(Effect.orElseSucceed(() => undefined));
  if (!currentBinding || currentBinding.bindingId !== binding.bindingId) {
    return false;
  }
  const ownerLeader = preloaded?.ownerLeader
    ? preloaded.ownerLeader
    : yield* service.leaders.getLeader(currentBinding.leaderId).pipe(Effect.orElseSucceed(() => undefined));
  if (!ownerLeader) {
    return false;
  }
  if (confirmedPauseVersion !== undefined && confirmedPauseVersion < ownerLeader.pauseVersion) {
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
  const isSquadPath = rawPath === "squads" || rawPath.startsWith("squads/");
  if (
    (isLeaderPath ||
      isSquadPath ||
      action === "navigator.catalog" ||
      ["approvals", "onboarding.events", "companion.role", "contacts", "people", "access", "paused", "connections.rebind"].includes(
        action,
      )) &&
    session.value.subject !== "desktop-bootstrap"
  ) {
    return failure("请从本机桌面查看此数据。", 403);
  }

  const pluginService = Option.getOrUndefined(yield* Effect.serviceOption(XtworkPlugins));

  if (!writing && action === "navigator.catalog") {
    const pluginHost = pluginService?.host;
    const snapshots = pluginHost
      ? yield* tryWork((signal) => pluginHost.listPlugins(signal)).pipe(Effect.orElseSucceed(() => []))
      : [];
    const pluginTools: Array<{
      readonly pluginId: string;
      readonly pluginName: string;
      readonly name: string;
      readonly title: string;
      readonly description: string;
      readonly readOnly: boolean;
      readonly confirm: boolean;
    }> = [];
    for (const snap of snapshots) {
      if (!snap.enabled) continue;
      if (snap.toolDetails && snap.toolDetails.length > 0) {
        for (const detail of snap.toolDetails) {
          pluginTools.push({
            pluginId: snap.pluginId,
            pluginName: snap.name,
            name: detail.name,
            title: detail.title,
            description: detail.description,
            readOnly: detail.readOnly === true,
            confirm: detail.confirm === true,
          });
        }
      } else {
        for (const toolName of snap.tools) {
          pluginTools.push({
            pluginId: snap.pluginId,
            pluginName: snap.name,
            name: toolName,
            title: toolName,
            description: "",
            readOnly: toolName.endsWith("__list") || toolName.endsWith("__search") || toolName.endsWith("__read"),
            confirm: false,
          });
        }
      }
    }
    return response({
      templates: listNavigatorTemplates(),
      pluginTools,
    });
  }

  if (isLeaderPath) {
    if (!service.leaders) return failure("领航员服务暂不可用。", 503);
    const pluginApprovals = service.pluginApprovals ?? pluginService?.approvals;
    const segments = rawPath.split("/").filter(Boolean);
    const body = writing
      ? yield* request.json.pipe(
          Effect.provideService(HttpServerRequest.MaxBodySize, ByteSize.kibibytes(80)),
          Effect.option,
        )
      : Option.some({} as unknown);
    const params = Option.isSome(body) && isRecord(body.value) ? body.value : {};

    if (!writing && segments.length === 1) {
      yield* service.leaders.ensureDefaultLeader();
      const leaders = yield* service.leaders.listLeaders();
      const overviews = yield* fetchAllLeaderOverviews(service, leaders, pluginApprovals);
      const items = overviews.map((overview) => {
        const nonApprovalNeedsYou = overview.needsYou.threads.filter(
          (t) =>
            t.pendingApprovalCount === 0 &&
            (t.phase === "waiting_for_approval" || t.phase === "waiting_for_input" || t.phase === "failed"),
        ).length;
        const pendingApprovalCount = overview.approvals.length + overview.pluginApprovals.length;
        const pendingInquiryCount = overview.inquiries.length;
        return {
          leader: overview.leader,
          bindings: overview.bindings,
          boundPlatforms: overview.boundPlatforms,
          connections: overview.connections,
          needsYouCount:
            pendingApprovalCount +
            overview.pausedPending.length +
            nonApprovalNeedsYou +
            pendingInquiryCount +
            overview.itemsSummary.owedMailCount,
          startingCount: overview.needsYou.startingCount,
          runningCount: overview.needsYou.runningCount,
          waitingCount: overview.needsYou.waitingCount,
          failedCount: overview.needsYou.failedCount,
          completedCount: overview.needsYou.completedCount,
          latestCompletedKey: overview.needsYou.latestCompletedKey,
          latestCompletedAtMs: overview.needsYou.latestCompletedAtMs,
          pendingApprovalCount,
          pausedPendingCount: overview.pausedPending.length,
          pendingInquiryCount,
          itemsSummary: overview.itemsSummary,
          crewBudget: overview.crewBudget,
          patrolsSummary: overview.patrolsSummary,
        };
      });
      return response({ leaders: items });
    }

    if (writing && segments.length === 1) {
      const name = typeof params.name === "string" ? params.name : "";
      if (!name.trim()) return failure("请填写领航员名字。", 400);
      const roleText = typeof params.role === "string" ? params.role : undefined;
      if (roleText !== undefined && Buffer.byteLength(roleText, "utf8") > MAX_COMPANION_FILE_BYTES) {
        return failure("角色说明不能超过 64 KiB。", 400);
      }
      const parsedScope =
        params.awarenessScope !== undefined ? parseAwarenessScopeStrict(params.awarenessScope) : undefined;
      if (parsedScope !== undefined && !parsedScope.ok) {
        return failure(parsedScope.error, 400);
      }
      const parsedDispatchProjects =
        params.dispatchProjectIds !== undefined ? parseDispatchProjectIdsStrict(params.dispatchProjectIds) : undefined;
      if (parsedDispatchProjects !== undefined && !parsedDispatchProjects.ok) {
        return failure(parsedDispatchProjects.error, 400);
      }
      const parsedTier =
        params.capabilityTier !== undefined ? parseCapabilityTierStrict(params.capabilityTier) : undefined;
      if (parsedTier !== undefined && !parsedTier.ok) {
        return failure(parsedTier.error, 400);
      }
      const parsedPluginPolicy =
        params.pluginToolPolicy !== undefined ? parsePluginToolPolicyStrict(params.pluginToolPolicy) : undefined;
      if (parsedPluginPolicy !== undefined && !parsedPluginPolicy.ok) {
        return failure(parsedPluginPolicy.error, 400);
      }
      const templateId =
        typeof params.templateId === "string" && params.templateId.trim().length > 0
          ? params.templateId.trim()
          : undefined;
      if (templateId && !getNavigatorTemplate(templateId)) {
        return failure("找不到对应的场景模板。", 400);
      }
      const imPolicy = isRecord(params.imPolicy) ? sanitizeImDelegationPolicy(params.imPolicy) : undefined;
      const created = yield* createAndSeedLeader(service, {
        name,
        ...(typeof params.avatar === "string" ? { avatar: params.avatar } : {}),
        ...(roleText !== undefined ? { role: roleText } : {}),
        ...(parsedScope?.ok ? { awarenessScope: parsedScope.value } : {}),
        ...(parsedDispatchProjects?.ok ? { dispatchProjectIds: parsedDispatchProjects.value } : {}),
        ...(parsedTier?.ok ? { capabilityTier: parsedTier.value } : {}),
        ...(parsedPluginPolicy?.ok ? { pluginToolPolicy: parsedPluginPolicy.value } : {}),
        ...(templateId ? { templateId } : {}),
        ...(typeof params.enableDefaultPatrols === "boolean"
          ? { enableDefaultPatrols: params.enableDefaultPatrols }
          : {}),
        ...(typeof params.lang === "string" ? { lang: params.lang } : {}),
        ...(imPolicy ? { imPolicy } : {}),
      }).pipe(Effect.result);
      if (created._tag === "Failure") {
        return failure(created.failure.message, 400);
      }
      return response(created.success);
    }

    const leaderId = segments[1] ?? DEFAULT_LEADER_ID;
    const subAction = segments[2] ?? "overview";

    if (!writing && subAction === "overview") {
      return yield* fetchLeaderOverview(service, leaderId, pluginApprovals).pipe(
        Effect.match({ onSuccess: (val) => response(val), onFailure: (err) => failure(err.message, 400) }),
      );
    }

    if (!writing && subAction === "diagnostics") {
      return yield* fetchLeaderOverview(service, leaderId, pluginApprovals).pipe(
        Effect.map((overview) => {
          const payload = {
            generatedAt: new Date().toISOString(),
            leader: {
              id: overview.leader.id,
              name: overview.leader.name,
              status: overview.leader.status,
              awarenessScope: overview.leader.awarenessScope,
              dispatchProjectIds: overview.leader.dispatchProjectIds,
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
              pendingApprovalCount: overview.approvals.length + overview.pluginApprovals.length,
              pausedPendingCount: overview.pausedPending.length,
            },
          };
          return response({ text: redactDiagnosticText(JSON.stringify(payload, null, 2)) });
        }),
        Effect.catch((err) => Effect.succeed(failure(err.message, 400))),
      );
    }

    if (writing && subAction === "open-thread") {
      return yield* withLeaderLock(
        service,
        leaderId,
        ensureLeaderDesktopThread(service, leaderId, false),
      ).pipe(
        Effect.match({ onSuccess: (val) => response(val), onFailure: (err) => failure(err.message, 400) }),
      );
    }

    if (writing && subAction === "reset-session") {
      return yield* withLeaderLock(
        service,
        leaderId,
        ensureLeaderDesktopThread(service, leaderId, true),
      ).pipe(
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
          if (service.crewScheduler) {
            const crewCheck = yield* service.crewScheduler.prepareArchiveForLeader(leaderId);
            if (crewCheck.blocked) {
              return failure(crewCheck.reason, 409);
            }
          }
          if (service.squads) {
            const squadCheck = yield* service.squads.prepareArchiveForLeader(leaderId);
            if (squadCheck.blocked) {
              return failure(squadCheck.reason, 409);
            }
          }
          const currentBindings = yield* leadersStore.listBindings(leaderId);
          if (!service.host) {
            if (currentBindings.length > 0) {
              return failure("远程连接服务离线，无法确认暂停积压队列是否已清空，暂不可归档。", 503);
            }
            const archived = yield* leadersStore
              .archiveLeader(leaderId)
              .pipe(Effect.mapError((cause) => imError(cause)), Effect.result);
            if (archived._tag === "Failure") {
              const status = archived.failure.code === "LEADER_HAS_ACTIVE_BINDINGS" ? 409 : 400;
              return failure(archived.failure.message, status);
            }
            if (!archived.success) {
              return failure("找不到对应的领航员。", 404);
            }
            if (service.inquiries) {
              yield* service.inquiries.cancelPendingForLeader(leaderId).pipe(Effect.ignore);
            }
            if (service.patrols) {
              yield* service.patrols.disablePatrolsForLeader(leaderId).pipe(Effect.ignore);
            }
            if (service.crewScheduler) {
              yield* service.crewScheduler.cleanupArchivedLeader?.(leaderId).pipe(Effect.ignore) ?? Effect.void;
            }
            if (service.squads) {
              yield* service.squads.cleanupArchivedLeader(leaderId).pipe(Effect.ignore);
            }
            return response({ leader: archived.success.leader, reboundBindings: [], syncPending: false });
          }
          if (!service.host.available) {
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
                .ensureBinding(connId, DEFAULT_LEADER_ID, connPlatform, connClaimed)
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
            .archiveLeader(leaderId)
            .pipe(Effect.mapError((cause) => imError(cause)), Effect.result);
          if (archived._tag === "Failure") {
            const status = archived.failure.code === "LEADER_HAS_ACTIVE_BINDINGS" ? 409 : 400;
            return failure(archived.failure.message, status);
          }
          if (!archived.success) {
            return failure("找不到对应的领航员。", 404);
          }
          if (service.inquiries) {
            yield* service.inquiries.cancelPendingForLeader(leaderId).pipe(Effect.ignore);
          }
          if (service.patrols) {
            yield* service.patrols.disablePatrolsForLeader(leaderId).pipe(Effect.ignore);
          }
          if (service.crewScheduler) {
            yield* service.crewScheduler.cleanupArchivedLeader?.(leaderId).pipe(Effect.ignore) ?? Effect.void;
          }
          if (service.squads) {
            yield* service.squads.cleanupArchivedLeader(leaderId).pipe(Effect.ignore);
          }
          return response({ leader: archived.success.leader, reboundBindings, syncPending: false });
        }),
      );
    }

    if (writing && subAction === "update") {
      if (params.name !== undefined && (typeof params.name !== "string" || params.name.trim().length === 0)) {
        return failure("领航员名字不能为空。", 400);
      }
      const roleText = typeof params.role === "string" ? params.role : undefined;
      if (roleText !== undefined && Buffer.byteLength(roleText, "utf8") > MAX_COMPANION_FILE_BYTES) {
        return failure("角色说明不能超过 64 KiB。", 400);
      }
      const parsedScope =
        params.awarenessScope !== undefined ? parseAwarenessScopeStrict(params.awarenessScope) : undefined;
      if (parsedScope !== undefined && !parsedScope.ok) {
        return failure(parsedScope.error, 400);
      }
      const parsedDispatchProjects =
        params.dispatchProjectIds !== undefined ? parseDispatchProjectIdsStrict(params.dispatchProjectIds) : undefined;
      if (parsedDispatchProjects !== undefined && !parsedDispatchProjects.ok) {
        return failure(parsedDispatchProjects.error, 400);
      }
      const parsedTier =
        params.capabilityTier !== undefined ? parseCapabilityTierStrict(params.capabilityTier) : undefined;
      if (parsedTier !== undefined && !parsedTier.ok) {
        return failure(parsedTier.error, 400);
      }
      const parsedPluginPolicy =
        params.pluginToolPolicy !== undefined ? parsePluginToolPolicyStrict(params.pluginToolPolicy) : undefined;
      if (parsedPluginPolicy !== undefined && !parsedPluginPolicy.ok) {
        return failure(parsedPluginPolicy.error, 400);
      }
      const nextTemplateId =
        typeof params.templateId === "string" && params.templateId.trim().length > 0
          ? params.templateId.trim()
          : undefined;
      if (nextTemplateId && !getNavigatorTemplate(nextTemplateId)) {
        return failure("找不到对应的场景模板。", 400);
      }
      return yield* withLeaderLock(
        service,
        leaderId,
        Effect.gen(function* () {
          const leadersStore = service.leaders!;
          const existing = yield* leadersStore.getLeader(leaderId);
          if (!existing || existing.status === "archived") return failure("找不到对应的领航员。", 404);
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
          const basePatch = {
            ...(typeof params.name === "string" ? { name: params.name } : {}),
            ...(typeof params.avatar === "string" ? { avatar: params.avatar } : {}),
            ...(parsedScope?.ok ? { awarenessScope: parsedScope.value } : {}),
            ...(parsedDispatchProjects?.ok ? { dispatchProjectIds: parsedDispatchProjects.value } : {}),
            ...(parsedTier?.ok ? { capabilityTier: parsedTier.value } : {}),
            ...(parsedPluginPolicy?.ok ? { pluginToolPolicy: parsedPluginPolicy.value } : {}),
            ...(nextTemplateId !== undefined ? { templateId: nextTemplateId } : {}),
            ...(imPolicy ? { imPolicy } : {}),
          };
          let updated: LeaderRecord | undefined;
          if (roleText !== undefined && service.home) {
            const synced = yield* tryWork(() =>
              syncLeaderSoulFilesAndDb({
                home: service.home!,
                leaders: leadersStore,
                leaderId,
                content: roleText,
                extraPatch: basePatch,
              }),
            ).pipe(Effect.result);
            if (synced._tag === "Failure") {
              return failure(synced.failure.message, 400);
            }
            if (!synced.success.ok) {
              return failure(synced.success.message, synced.success.reason === "not_found" ? 404 : 500);
            }
            updated = synced.success.leader ?? (yield* leadersStore.getLeader(leaderId));
          } else {
            if (roleText !== undefined && service.memory) {
              const writeRole = yield* tryWork(() =>
                service.memory!.write("role", roleText, undefined, existing.id),
              ).pipe(Effect.result);
              if (writeRole._tag === "Failure") {
                return failure(writeRole.failure.message, 400);
              }
            }
            updated = yield* leadersStore.updateLeader(leaderId, {
              ...basePatch,
              ...(roleText !== undefined ? { role: roleText } : {}),
            });
          }
          if (!updated) return failure("找不到对应的领航员。", 404);
          if (service.home) {
            const projectTitles = yield* loadProjectTitleById(service.projectStore);
            yield* tryWork(() => service.home!.syncNavigatorManifest(updated, { projectTitles })).pipe(
              Effect.ignore,
            );
          }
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

    if (subAction === "items") {
      if (!service.items) return failure("事项跟踪服务暂不可用。", 503);
      const targetLeader = yield* service.leaders.getLeader(leaderId);
      if (!targetLeader || targetLeader.status === "archived") {
        return failure("找不到对应的领航员。", 404);
      }
      const itemId = segments[3];
      const itemAction = segments[4];
      if (!writing && !itemId) {
        const rawStatus = url.searchParams.get("status");
        const includeClosed = url.searchParams.get("includeClosed") === "true";
        const rawLimit = Number(url.searchParams.get("limit") ?? 100);
        const statuses: readonly ItemStatus[] | undefined =
          rawStatus &&
          ["open", "in_progress", "waiting_user", "snoozed", "done", "cancelled"].includes(rawStatus)
            ? [rawStatus as ItemStatus]
            : undefined;
        const [itemsList, summary, owedMailEvents] = yield* Effect.all([
          service.items.listItems({
            leaderId,
            ...(statuses ? { statuses } : {}),
            includeClosed,
            limit: Number.isFinite(rawLimit) ? rawLimit : 100,
          }),
          service.items.summarizeLeader(leaderId),
          service.items.listOwedMailEvents(leaderId),
        ]);
        return response({ items: itemsList, summary, owedMailEvents });
      }
      if (writing && itemId === "ack-mail" && !itemAction) {
        const owedEvents = yield* service.items.listOwedMailEvents(leaderId);
        const owedById = new Map(owedEvents.map((evt) => [evt.eventId, evt]));
        const targetIds = Array.isArray(params.eventIds)
          ? params.eventIds.filter((id): id is string => typeof id === "string" && owedById.has(id))
          : params.all === true
            ? owedEvents.map((evt) => evt.eventId)
            : [];
        if (Array.isArray(params.eventIds) && params.eventIds.length === 0 && targetIds.length === 0) {
          return response({
            acknowledgedCount: 0,
            summary: yield* service.items.summarizeLeader(leaderId),
            owedMailEvents: owedEvents,
          });
        }
        if (targetIds.length === 0 && !Array.isArray(params.eventIds) && params.all !== true) {
          return failure("请提供有效的 eventIds 或设置 all: true。", 400);
        }
        const maxSeqByItemId = new Map<string, number>();
        for (const id of targetIds) {
          const evt = owedById.get(id);
          if (!evt) continue;
          const prev = maxSeqByItemId.get(evt.itemId) ?? 0;
          if (evt.seq > prev) {
            maxSeqByItemId.set(evt.itemId, evt.seq);
          }
        }
        const itemsStore = service.items;
        const ackEffect = Effect.gen(function* () {
          const marked = yield* itemsStore.markMailSent(targetIds);
          if (maxSeqByItemId.size > 0) {
            yield* itemsStore.acknowledgeExternalEventsForItems(leaderId, maxSeqByItemId);
          }
          return marked;
        });
        const ackRes = yield* (service.sql ? service.sql.withTransaction(ackEffect) : ackEffect).pipe(Effect.result);
        if (ackRes._tag === "Failure") {
          return failure(
            ackRes.failure instanceof Error ? ackRes.failure.message : "确认未读事项通知失败。",
            500,
          );
        }
        const acknowledgedCount = ackRes.success;
        const [summary, remainingOwed] = yield* Effect.all([
          service.items.summarizeLeader(leaderId),
          service.items.listOwedMailEvents(leaderId),
        ]);
        return response({
          acknowledgedCount,
          summary,
          owedMailEvents: remainingOwed,
        });
      }
      if (!writing && itemId && !itemAction) {
        const item = yield* service.items.getItem(itemId);
        if (!item || item.leaderId !== leaderId) {
          return failure("找不到对应的事项。", 404);
        }
        const afterSeq = Number(url.searchParams.get("afterSeq") ?? 0);
        const events = yield* service.items.getItemEvents(itemId, {
          afterSeq: Number.isFinite(afterSeq) ? afterSeq : 0,
        });
        return response({ item, events });
      }
      if (writing && !itemId) {
        const title = typeof params.title === "string" ? params.title : "";
        const doneMeans = typeof params.doneMeans === "string" ? params.doneMeans : "";
        const priority: ItemPriority = sanitizeItemPriority(params.priority, "normal");
        const status: ItemStatus = sanitizeItemStatus(params.status, "open");
        const snoozedUntil =
          typeof params.snoozedUntil === "number" && Number.isFinite(params.snoozedUntil)
            ? Math.round(params.snoozedUntil)
            : null;
        return yield* service.items
          .createItem({
            leaderId,
            title,
            ...(typeof params.description === "string" ? { description: params.description } : {}),
            doneMeans,
            priority,
            status,
            snoozedUntil,
            actorKind: "owner",
            sourceOrigin: "desktop_user",
          })
          .pipe(
            Effect.match({
              onSuccess: (created) => response(created),
              onFailure: (err) => failure(err.message, 400),
            }),
          );
      }
      if (writing && itemId && itemAction === "update") {
        if (
          typeof params.expectedVersion !== "number" ||
          !Number.isSafeInteger(params.expectedVersion) ||
          params.expectedVersion < 1
        ) {
          return failure("更新事项必须提供有效的整数 expectedVersion。", 400);
        }
        const patchStatus =
          params.status !== undefined
            ? ["open", "in_progress", "waiting_user", "snoozed", "done", "cancelled"].includes(
                String(params.status),
              )
              ? (String(params.status) as ItemStatus)
              : null
            : undefined;
        if (patchStatus === null) {
          return failure("无效的事项状态。", 400);
        }
        const patchPriority =
          params.priority !== undefined
            ? ["low", "normal", "high", "urgent"].includes(String(params.priority))
              ? (String(params.priority) as ItemPriority)
              : null
            : undefined;
        if (patchPriority === null) {
          return failure("无效的事项优先级。", 400);
        }
        const outcome = yield* service.items.updateItem({
          itemId,
          leaderId,
          expectedVersion: params.expectedVersion,
          patch: {
            ...(typeof params.title === "string" ? { title: params.title } : {}),
            ...(typeof params.description === "string" ? { description: params.description } : {}),
            ...(typeof params.doneMeans === "string" ? { doneMeans: params.doneMeans } : {}),
            ...(patchStatus !== undefined ? { status: patchStatus } : {}),
            ...(patchPriority !== undefined ? { priority: patchPriority } : {}),
            ...(params.snoozedUntil === null
              ? { snoozedUntil: null }
              : typeof params.snoozedUntil === "number" && Number.isFinite(params.snoozedUntil)
                ? { snoozedUntil: Math.round(params.snoozedUntil) }
                : {}),
          },
          ...(typeof params.note === "string" ? { note: params.note } : {}),
          actorKind: "owner",
        });
        if (!outcome.ok) {
          const statusCode =
            outcome.code === "not_found"
              ? 404
              : outcome.code === "version_conflict" ||
                  outcome.code === "owner_cancelled_locked" ||
                  outcome.code === "invalid_transition" ||
                  outcome.code === "invalid_snooze" ||
                  outcome.code === "invalid_snooze_until"
                ? 409
                : 400;
          return failure(outcome.message, statusCode);
        }
        return response({ item: outcome.item, event: outcome.event });
      }
      if (writing && itemId && itemAction === "snooze") {
        if (
          typeof params.expectedVersion !== "number" ||
          !Number.isSafeInteger(params.expectedVersion) ||
          params.expectedVersion < 1 ||
          typeof params.snoozedUntil !== "number" ||
          !Number.isFinite(params.snoozedUntil)
        ) {
          return failure("延后事项需要提供有效的整数 expectedVersion 与 snoozedUntil。", 400);
        }
        const outcome = yield* service.items.snoozeItem({
          itemId,
          leaderId,
          expectedVersion: params.expectedVersion,
          snoozedUntil: Math.round(params.snoozedUntil),
          ...(typeof params.reason === "string"
            ? { reason: params.reason }
            : typeof params.note === "string"
              ? { reason: params.note }
              : {}),
          actorKind: "owner",
        });
        if (!outcome.ok) {
          const statusCode =
            outcome.code === "not_found"
              ? 404
              : outcome.code === "version_conflict" ||
                  outcome.code === "owner_cancelled_locked" ||
                  outcome.code === "invalid_transition" ||
                  outcome.code === "invalid_snooze" ||
                  outcome.code === "invalid_snooze_until"
                ? 409
                : 400;
          return failure(outcome.message, statusCode);
        }
        return response({ item: outcome.item, event: outcome.event });
      }
      if (writing && itemId && itemAction === "link") {
        const linkKind = typeof params.linkKind === "string" ? params.linkKind : "";
        const targetId = typeof params.targetId === "string" ? params.targetId : "";
        if (
          typeof params.expectedVersion !== "number" ||
          !Number.isSafeInteger(params.expectedVersion) ||
          params.expectedVersion < 1
        ) {
          return failure("关联事项必须提供有效的整数 expectedVersion。", 400);
        }
        const expectedVersion = params.expectedVersion;
        return yield* service.items
          .addItemLink({
            itemId,
            leaderId,
            expectedVersion,
            linkKind,
            targetId,
            ...(typeof params.label === "string" ? { label: params.label } : {}),
            actorKind: "owner",
          })
          .pipe(
            Effect.match({
              onSuccess: (item) => response({ item }),
              onFailure: (err) => failure(err.message, err.message.includes("版本冲突") ? 409 : 400),
            }),
          );
      }
      return failure("找不到对应的事项操作。", 404);
    }

    if (subAction === "inquiries") {
      if (!service.inquiries) return failure("征询服务暂不可用。", 503);
      const targetLeader = yield* service.leaders.getLeader(leaderId);
      if (!targetLeader || targetLeader.status === "archived") {
        return failure("找不到对应的领航员。", 404);
      }
      const inquiryId = segments[3];
      const inquiryAction = segments[4];
      if (!writing && !inquiryId) {
        const rawStatus = url.searchParams.get("status");
        const rawKind = url.searchParams.get("kind");
        const rawLimit = Number(url.searchParams.get("limit") ?? 100);
        const statuses: readonly InquiryStatus[] | undefined =
          rawStatus && ["pending", "accepted", "rejected", "cancelled"].includes(rawStatus)
            ? [rawStatus as InquiryStatus]
            : undefined;
        const kinds: readonly InquiryKind[] | undefined =
          rawKind &&
          ["ask", "offer", "peer_create", "crew_dispatch", "memory_guard", "squad_handoff"].includes(rawKind)
            ? [rawKind as InquiryKind]
            : undefined;
        const list = yield* service.inquiries.listInquiries({
          leaderId,
          ...(statuses ? { statuses } : {}),
          ...(kinds ? { kinds } : {}),
          limit: Number.isFinite(rawLimit) ? rawLimit : 100,
        });
        return response({ inquiries: list });
      }
      if (writing && inquiryId && inquiryAction === "decide") {
        const expectedPayloadHash =
          typeof params.expectedPayloadHash === "string" ? params.expectedPayloadHash.trim() : "";
        const decision =
          params.decision === "accepted" || params.decision === "rejected" ? params.decision : undefined;
        if (!expectedPayloadHash || !decision) {
          return failure("请提供有效的 expectedPayloadHash 与 decision。", 400);
        }
        return yield* withLeaderLock(
          service,
          leaderId,
          Effect.gen(function* () {
            const inquiriesStore = service.inquiries!;
            const existing = yield* inquiriesStore.getInquiry(inquiryId);
            if (!existing || existing.leaderId !== leaderId) {
              return failure("找不到对应的征询卡片。", 404);
            }
            if (existing.status !== "pending") {
              return failure("该征询卡片已锁定决策，不可重复提交。", 409);
            }
            if (existing.payloadHash !== expectedPayloadHash) {
              return failure("征询卡片内容快照已过期或不一致。", 409);
            }
            const resultObj = isRecord(params.result) ? params.result : {};
            const routeFail = (status: number, message: string) => ({
              _tag: "RouteFail" as const,
              status,
              message,
            });
            type RouteFail = ReturnType<typeof routeFail>;
            const runInTx = <A, E>(eff: Effect.Effect<A, E>): Effect.Effect<A, E | ImError> =>
              service.sql
                ? service.sql.withTransaction(eff).pipe(
                    Effect.mapError((err: unknown) =>
                      err && typeof err === "object" && "_tag" in err && err._tag === "RouteFail"
                        ? (err as unknown as E)
                        : err instanceof Error && err.name === "ImError"
                          ? (err as unknown as E)
                          : (imError(err) as unknown as E),
                    ),
                  )
                : eff;

            const appendInquiryItemEvent = (inquiryRecord: NavigatorInquiryRecord) =>
              inquiryRecord.itemId && service.items
                ? service.items
                    .appendFlagEvent({
                      leaderId,
                      itemId: inquiryRecord.itemId,
                      summary: `${inquiryRecord.title}: ${decision}`,
                      action: "inquiry_decided",
                      actorKind: "owner",
                      mail: "owed",
                      preserveStatus: true,
                    })
                    .pipe(Effect.asVoid)
                : Effect.void;

            if (existing.kind === "peer_create" && decision === "accepted") {
              const payload = existing.payload as PeerCreateInquiryPayload;
              const edits = isRecord(params.edits) ? params.edits : {};
              const nextName =
                typeof edits.name === "string" && edits.name.trim() ? edits.name.trim() : payload.name;
              if (!nextName) return failure("领航员名字不能为空。", 400);
              const nextRole = typeof edits.role === "string" ? edits.role : payload.role;
              if (Buffer.byteLength(nextRole, "utf8") > MAX_COMPANION_FILE_BYTES) {
                return failure("角色说明不能超过 64 KiB。", 400);
              }
              const parsedScope =
                edits.awarenessScope !== undefined
                  ? parseAwarenessScopeStrict(edits.awarenessScope)
                  : { ok: true as const, value: payload.awarenessScope };
              if (!parsedScope.ok) return failure(parsedScope.error, 400);
              const parsedDispatch =
                edits.dispatchProjectIds !== undefined
                  ? parseDispatchProjectIdsStrict(edits.dispatchProjectIds)
                  : { ok: true as const, value: payload.dispatchProjectIds };
              if (!parsedDispatch.ok) return failure(parsedDispatch.error, 400);
              const parsedTier =
                edits.capabilityTier !== undefined
                  ? parseCapabilityTierStrict(edits.capabilityTier)
                  : { ok: true as const, value: payload.capabilityTier };
              if (!parsedTier.ok) return failure(parsedTier.error, 400);
              const parsedPluginPolicy =
                edits.pluginToolPolicy !== undefined
                  ? parsePluginToolPolicyStrict(edits.pluginToolPolicy)
                  : payload.pluginToolPolicy
                    ? { ok: true as const, value: payload.pluginToolPolicy }
                    : undefined;
              if (parsedPluginPolicy && !parsedPluginPolicy.ok) {
                return failure(parsedPluginPolicy.error, 400);
              }
              const nextTemplateId =
                typeof edits.templateId === "string" && edits.templateId.trim()
                  ? edits.templateId.trim()
                  : payload.templateId;
              if (nextTemplateId && !getNavigatorTemplate(nextTemplateId)) {
                return failure("找不到对应的场景模板。", 400);
              }

              const txRes = yield* runInTx(
                Effect.gen(function* () {
                  const decided = yield* inquiriesStore.decideInquiry({
                    id: inquiryId,
                    leaderId,
                    expectedPayloadHash,
                    decision: "accepted",
                    result: { ...resultObj, ...edits },
                  });
                  if (!decided.ok) {
                    return yield* Effect.fail(routeFail(decided.code === "not_found" ? 404 : 409, decided.message));
                  }
                  const seeded = yield* createLeaderRecordsInTx(
                    service,
                    {
                      name: nextName,
                      ...(typeof edits.avatar === "string"
                        ? { avatar: edits.avatar }
                        : payload.avatar
                          ? { avatar: payload.avatar }
                          : {}),
                      role: nextRole,
                      awarenessScope: parsedScope.value,
                      dispatchProjectIds: parsedDispatch.value,
                      capabilityTier: parsedTier.value,
                      ...(parsedPluginPolicy?.ok ? { pluginToolPolicy: parsedPluginPolicy.value } : {}),
                      ...(nextTemplateId ? { templateId: nextTemplateId } : {}),
                      ...(typeof params.lang === "string" ? { lang: params.lang } : {}),
                    },
                    { skipCacheUpdate: true },
                  ).pipe(Effect.mapError((err) => routeFail(400, err.message)));
                  yield* appendInquiryItemEvent(decided.inquiry).pipe(
                    Effect.mapError((err) => routeFail(400, err instanceof Error ? err.message : String(err))),
                  );
                  return { inquiry: decided.inquiry, seeded };
                }),
              ).pipe(Effect.result);
              if (txRes._tag === "Failure") {
                const err = txRes.failure;
                if (err && typeof err === "object" && "_tag" in err && err._tag === "RouteFail") {
                  return failure((err as RouteFail).message, (err as RouteFail).status);
                }
                return failure(err instanceof Error ? err.message : "确认创建同级领航员失败。", 400);
              }
              yield* service.leaders!.refreshLeaderCache(txRes.success.seeded.leader.id).pipe(Effect.ignore);
              yield* seedLeaderHomeFiles(service, txRes.success.seeded);
              return response({
                inquiry: txRes.success.inquiry,
                createdLeader: txRes.success.seeded.leader,
                patrols: txRes.success.seeded.patrols,
              });
            }

            if (existing.kind === "memory_guard" && decision === "accepted") {
              if (!service.home) return failure("领航员档案服务暂不可用。", 503);
              const payload = existing.payload as MemoryGuardInquiryPayload;
              return yield* Effect.context<never>().pipe(
                Effect.flatMap((effectContext) => {
                  const runInCurrentEffect = Effect.runPromiseWith(effectContext);
                  return tryWork(() =>
                    service.home!.withMemoryFileLock(
                      {
                        leaderId,
                        scope: payload.scope,
                        ...(payload.note ? { note: payload.note } : {}),
                      },
                      () =>
                        runInCurrentEffect(
                          Effect.gen(function* () {
                            const snapshotRes = yield* tryWork(() =>
                              service.home!.inspectMemoryFiles({
                                leaderId,
                                scope: payload.scope,
                                ...(payload.note ? { note: payload.note } : {}),
                                skipLock: true,
                              }),
                            ).pipe(Effect.result);
                            if (snapshotRes._tag === "Failure") {
                              return failure(snapshotRes.failure.message, 400);
                            }
                            const snapshot = snapshotRes.success;
                            if (snapshot.effectiveSha256 !== payload.previousSha256) {
                              return failure("记忆文件在等待确认期间已被修改，当前提案快照已失效。", 409);
                            }
                            const journalRes = yield* inquiriesStore
                              .recordHomeWriteJournal({
                                inquiryId,
                                leaderId,
                                scope: payload.scope,
                                ...(payload.note ? { note: payload.note } : {}),
                                prevContent: snapshot.effectiveContent,
                                prevSha256: payload.previousSha256,
                                nextSha256: payload.nextSha256,
                                prevPrimaryExists: snapshot.primaryExists,
                                prevPrimaryContent: snapshot.primaryContent,
                                prevFallbackExists: snapshot.fallbackExists,
                                prevFallbackContent: snapshot.fallbackContent,
                              })
                              .pipe(Effect.result);
                            if (journalRes._tag === "Failure") {
                              return failure("记录记忆写入保护日志失败，已拒绝覆盖写入。", 500);
                            }
                            let writeAttempted = false;
                            let returnedPreWriteConflict = false;
                            const txRes = yield* runInTx(
                              Effect.gen(function* () {
                                const decided = yield* inquiriesStore.decideInquiry({
                                  id: inquiryId,
                                  leaderId,
                                  expectedPayloadHash,
                                  decision: "accepted",
                                  result: resultObj,
                                });
                                if (!decided.ok) {
                                  return yield* Effect.fail(
                                    routeFail(decided.code === "not_found" ? 404 : 409, decided.message),
                                  );
                                }
                                yield* appendInquiryItemEvent(decided.inquiry).pipe(
                                  Effect.mapError((err) =>
                                    routeFail(400, err instanceof Error ? err.message : String(err)),
                                  ),
                                );
                                writeAttempted = true;
                                const writeRes = yield* tryWork(() =>
                                  service.home!.writeMemoryChecked({
                                    leaderId,
                                    scope: payload.scope,
                                    ...(payload.note ? { note: payload.note } : {}),
                                    nextText: payload.proposedText,
                                    expectedSha256: payload.previousSha256,
                                    bypassDegradationCheck: true,
                                    skipLock: true,
                                  }),
                                ).pipe(Effect.mapError((err) => routeFail(400, err.message)));
                                if (writeRes.status !== "written") {
                                  returnedPreWriteConflict = true;
                                  return yield* Effect.fail(
                                    routeFail(409, "记忆文件在等待确认期间已被修改，当前提案快照已失效。"),
                                  );
                                }
                                yield* inquiriesStore
                                  .deleteHomeWriteJournal(inquiryId)
                                  .pipe(Effect.mapError(() => routeFail(500, "清理记忆写入日志失败。")));
                                return { inquiry: decided.inquiry, writeResult: writeRes };
                              }),
                            ).pipe(Effect.result);
                            if (txRes._tag === "Failure") {
                              const shouldRestoreFiles = writeAttempted && !returnedPreWriteConflict;
                              let rollbackSucceeded = !shouldRestoreFiles;
                              if (shouldRestoreFiles) {
                                const restored = yield* tryWork(() =>
                                  service.home!.restoreMemoryFiles({
                                    leaderId,
                                    scope: payload.scope,
                                    ...(payload.note ? { note: payload.note } : {}),
                                    expectedNextSha256: payload.nextSha256,
                                    primaryExists: snapshot.primaryExists,
                                    primaryContent: snapshot.primaryContent,
                                    fallbackExists: snapshot.fallbackExists,
                                    fallbackContent: snapshot.fallbackContent,
                                    skipLock: true,
                                  }),
                                ).pipe(Effect.result);
                                rollbackSucceeded =
                                  restored._tag === "Success" && restored.success.restored;
                              }
                              if (rollbackSucceeded) {
                                yield* inquiriesStore
                                  .deleteHomeWriteJournal(inquiryId)
                                  .pipe(Effect.ignore);
                              }
                              const err = txRes.failure;
                              if (
                                err &&
                                typeof err === "object" &&
                                "_tag" in err &&
                                err._tag === "RouteFail"
                              ) {
                                return failure((err as RouteFail).message, (err as RouteFail).status);
                              }
                              return failure(
                                err instanceof Error ? err.message : "确认记忆更新失败。",
                                400,
                              );
                            }
                            return response({
                              inquiry: txRes.success.inquiry,
                              writeResult: txRes.success.writeResult,
                            });
                          }),
                        ),
                    ),
                  );
                }),
                Effect.catch((err) => Effect.succeed(failure(err.message, 500))),
              );
            }

            if (existing.kind === "crew_dispatch" && !service.crewScheduler) {
              return failure("Crew 调度服务暂不可用。", 503);
            }

            if (existing.kind === "crew_dispatch" && service.crewScheduler) {
              const payload = existing.payload as CrewDispatchInquiryPayload;
              const txRes = yield* runInTx(
                Effect.gen(function* () {
                  const decided = yield* inquiriesStore.decideInquiry({
                    id: inquiryId,
                    leaderId,
                    expectedPayloadHash,
                    decision,
                    result: resultObj,
                  });
                  if (!decided.ok) {
                    const status =
                      decided.code === "not_found"
                        ? 404
                        : decided.code === "already_decided" || decided.code === "hash_mismatch"
                          ? 409
                          : 400;
                    return yield* Effect.fail(routeFail(status, decided.message));
                  }
                  const crew =
                    decision === "accepted"
                      ? yield* service.crewScheduler!
                          .approvePendingCrew({
                            crewId: payload.crewId,
                            leaderId,
                            addProjectToWhitelist: resultObj.addProjectToWhitelist === true,
                            deferLaunch: true,
                            skipCacheUpdate: true,
                          })
                          .pipe(Effect.mapError((err) => routeFail(400, err.message)))
                      : yield* service.crewScheduler!
                          .rejectPendingCrew({
                            crewId: payload.crewId,
                            leaderId,
                            reason: "Owner 拒绝了派单请求",
                            skipCacheUpdate: true,
                          })
                          .pipe(Effect.mapError((err) => routeFail(400, err.message)));
                  yield* appendInquiryItemEvent(decided.inquiry).pipe(
                    Effect.mapError((err) => routeFail(400, err instanceof Error ? err.message : String(err))),
                  );
                  return { inquiry: decided.inquiry, crew };
                }),
              ).pipe(Effect.result);
              if (txRes._tag === "Failure") {
                const err = txRes.failure;
                if (err && typeof err === "object" && "_tag" in err && err._tag === "RouteFail") {
                  return failure((err as RouteFail).message, (err as RouteFail).status);
                }
                return failure(err instanceof Error ? err.message : "处理 Crew 派单请求失败。", 400);
              }
              let finalCrew = txRes.success.crew;
              yield* service.crewScheduler.refreshCrewCache?.(payload.crewId).pipe(Effect.ignore);
              if (decision === "accepted") {
                yield* service.leaders!.refreshLeaderCache(leaderId).pipe(Effect.ignore);
                yield* service.crewScheduler.reconcileCrewRuns().pipe(Effect.ignore);
              }
              finalCrew =
                (yield* service.crewScheduler.getCrewById?.(payload.crewId).pipe(Effect.orElseSucceed(() => undefined))) ??
                finalCrew;
              return response({
                inquiry: txRes.success.inquiry,
                ...(finalCrew ? { crew: finalCrew } : {}),
              });
            }

            if (existing.kind === "squad_handoff" && !service.squads) {
              return failure("Squad 协作服务暂不可用。", 503);
            }

            if (existing.kind === "squad_handoff" && service.squads) {
              const payload = existing.payload as SquadHandoffInquiryPayload;
              let squadConflictMessage: string | undefined;
              const txRes = yield* runInTx(
                Effect.gen(function* () {
                  const decided = yield* inquiriesStore.decideInquiry({
                    id: inquiryId,
                    leaderId,
                    expectedPayloadHash,
                    decision,
                    result: resultObj,
                  });
                  if (!decided.ok) {
                    const status =
                      decided.code === "not_found"
                        ? 404
                        : decided.code === "already_decided" || decided.code === "hash_mismatch"
                          ? 409
                          : 400;
                    return yield* Effect.fail(routeFail(status, decided.message));
                  }
                  const handoff =
                    decision === "accepted"
                      ? yield* service.squads!
                          .approvePendingHandoff({
                            handoffId: payload.handoffId,
                            leaderId,
                            deferLaunch: true,
                          })
                          .pipe(
                            Effect.mapError((err) => {
                              const code =
                                err && typeof err === "object" && "code" in err
                                  ? String((err as { readonly code?: unknown }).code ?? "")
                                  : "";
                              const status = code ? 409 : 400;
                              if (code === "ESCALATION_DRIFT" || code === "MEMBER_STOPPED") {
                                squadConflictMessage =
                                  err instanceof Error ? err.message : "批准 Squad 交接失败。";
                              }
                              return routeFail(
                                status,
                                err instanceof Error ? err.message : "批准 Squad 交接失败。",
                              );
                            }),
                          )
                      : yield* service.squads!
                          .rejectPendingHandoff({
                            handoffId: payload.handoffId,
                            leaderId,
                            reason: "Owner 拒绝了跨权交接",
                          })
                          .pipe(
                            Effect.mapError((err) =>
                              routeFail(400, err instanceof Error ? err.message : "拒绝 Squad 交接失败。"),
                            ),
                          );
                  yield* appendInquiryItemEvent(decided.inquiry).pipe(
                    Effect.mapError((err) => routeFail(400, err instanceof Error ? err.message : String(err))),
                  );
                  return { inquiry: decided.inquiry, handoff };
                }),
              ).pipe(Effect.result);
              if (txRes._tag === "Failure") {
                if (squadConflictMessage !== undefined && decision === "accepted") {
                  const cancelTxRes = yield* runInTx(
                    Effect.gen(function* () {
                      yield* service.squads!.cancelHandoff(payload.handoffId, squadConflictMessage, {
                        skipReconcile: true,
                      });
                      yield* inquiriesStore.cancelInquiryById(inquiryId);
                    }),
                  ).pipe(Effect.result);
                  if (cancelTxRes._tag === "Failure") {
                    return failure("同步取消冲突的小队交接失败，请稍后重试。", 500);
                  }
                  yield* service.squads!.reconcileHandoffs().pipe(Effect.ignore);
                }
                const err = txRes.failure;
                if (err && typeof err === "object" && "_tag" in err && err._tag === "RouteFail") {
                  return failure((err as RouteFail).message, (err as RouteFail).status);
                }
                return failure(err instanceof Error ? err.message : "处理 Squad 交接确认失败。", 400);
              }
              let finalHandoff = txRes.success.handoff;
              if (decision === "accepted") {
                yield* service.squads.reconcileHandoffs().pipe(Effect.ignore);
                finalHandoff =
                  (yield* service.squads.getHandoff(payload.handoffId).pipe(Effect.orElseSucceed(() => undefined))) ??
                  finalHandoff;
              }
              return response({
                inquiry: txRes.success.inquiry,
                ...(finalHandoff ? { handoff: finalHandoff } : {}),
              });
            }

            if (existing.kind === "offer" && decision === "accepted") {
              const payload = existing.payload as OfferInquiryPayload;
              const fields = isRecord(payload.fields) ? payload.fields : {};
              const txRes = yield* runInTx(
                Effect.gen(function* () {
                  const decided = yield* inquiriesStore.decideInquiry({
                    id: inquiryId,
                    leaderId,
                    expectedPayloadHash,
                    decision: "accepted",
                    result: resultObj,
                  });
                  if (!decided.ok) {
                    const status =
                      decided.code === "not_found"
                        ? 404
                        : decided.code === "already_decided" || decided.code === "hash_mismatch"
                          ? 409
                          : 400;
                    return yield* Effect.fail(routeFail(status, decided.message));
                  }
                  let offerResult: Record<string, unknown> = {
                    executed: true,
                    actionType: payload.actionType,
                  };
                  let shouldReconcileCrew = false;
                  let dispatchCrewId: string | undefined;
                  let updatedLeaderForManifest: LeaderRecord | undefined;

                  if (payload.actionType === "create_item") {
                    if (!service.items) {
                      return yield* Effect.fail(routeFail(503, "事项跟踪服务暂不可用。"));
                    }
                    const title =
                      typeof fields.title === "string" && fields.title.trim()
                        ? fields.title.trim()
                        : existing.title;
                    const doneMeans =
                      typeof fields.doneMeans === "string" && fields.doneMeans.trim()
                        ? fields.doneMeans.trim()
                        : payload.doneMeans ?? payload.rationale;
                    const createdItem = yield* service.items
                      .createItem({
                        leaderId,
                        title,
                        ...(typeof fields.description === "string"
                          ? { description: fields.description }
                          : existing.summary
                            ? { description: existing.summary }
                            : {}),
                        doneMeans,
                        priority: sanitizeItemPriority(fields.priority, "normal"),
                        status: sanitizeItemStatus(fields.status, "open"),
                        actorKind: "owner",
                        sourceOrigin: "offer_inquiry",
                      })
                      .pipe(Effect.mapError((err) => routeFail(400, err.message)));
                    offerResult = { ...offerResult, item: createdItem };
                  } else if (payload.actionType === "update_item") {
                    if (!service.items) {
                      return yield* Effect.fail(routeFail(503, "事项跟踪服务暂不可用。"));
                    }
                    const targetItemId =
                      typeof fields.itemId === "string" && fields.itemId.trim()
                        ? fields.itemId.trim()
                        : existing.itemId ?? "";
                    if (!targetItemId) {
                      return yield* Effect.fail(routeFail(400, "更新事项提案缺少 itemId。"));
                    }
                    const currentItem = yield* service.items.getItem(targetItemId).pipe(
                      Effect.mapError((err) => routeFail(400, err instanceof Error ? err.message : String(err))),
                    );
                    if (!currentItem || currentItem.leaderId !== leaderId) {
                      return yield* Effect.fail(routeFail(404, "找不到对应的事项。"));
                    }
                    if (
                      typeof fields.expectedVersion !== "number" ||
                      !Number.isSafeInteger(fields.expectedVersion) ||
                      fields.expectedVersion < 1
                    ) {
                      return yield* Effect.fail(
                        routeFail(400, "更新事项提案缺少有效整数版本号 expectedVersion，拒绝覆盖当前事项。"),
                      );
                    }
                    const expectedVersion = fields.expectedVersion;
                    const outcome = yield* service.items
                      .updateItem({
                        itemId: targetItemId,
                        leaderId,
                        expectedVersion,
                        patch: {
                          ...(typeof fields.title === "string" ? { title: fields.title } : {}),
                          ...(typeof fields.description === "string" ? { description: fields.description } : {}),
                          ...(typeof fields.doneMeans === "string" ? { doneMeans: fields.doneMeans } : {}),
                          ...(fields.status !== undefined
                            ? { status: sanitizeItemStatus(fields.status, currentItem.status) }
                            : {}),
                          ...(fields.priority !== undefined
                            ? { priority: sanitizeItemPriority(fields.priority, currentItem.priority) }
                            : {}),
                          ...(fields.snoozedUntil === null
                            ? { snoozedUntil: null }
                            : typeof fields.snoozedUntil === "number" && Number.isFinite(fields.snoozedUntil)
                              ? { snoozedUntil: Math.round(fields.snoozedUntil) }
                              : {}),
                        },
                        ...(typeof fields.note === "string" ? { note: fields.note } : {}),
                        actorKind: "owner",
                      })
                      .pipe(Effect.mapError((err) => routeFail(400, err instanceof Error ? err.message : String(err))));
                    if (!outcome.ok) {
                      const statusCode =
                        outcome.code === "not_found"
                          ? 404
                          : outcome.code === "version_conflict" || outcome.code === "owner_cancelled_locked"
                            ? 409
                            : 400;
                      return yield* Effect.fail(routeFail(statusCode, outcome.message));
                    }
                    offerResult = { ...offerResult, item: outcome.item, event: outcome.event };
                  } else if (payload.actionType === "apply_template") {
                    const tplId = typeof fields.templateId === "string" ? fields.templateId.trim() : "";
                    const tpl = getNavigatorTemplate(tplId);
                    if (!tpl) {
                      return yield* Effect.fail(routeFail(400, "找不到对应的场景模板。"));
                    }
                    const parsedScope =
                      fields.awarenessScope !== undefined
                        ? parseAwarenessScopeStrict(fields.awarenessScope)
                        : undefined;
                    if (parsedScope !== undefined && !parsedScope.ok) {
                      return yield* Effect.fail(routeFail(400, parsedScope.error));
                    }
                    const parsedDispatch =
                      fields.dispatchProjectIds !== undefined
                        ? parseDispatchProjectIdsStrict(fields.dispatchProjectIds)
                        : undefined;
                    if (parsedDispatch !== undefined && !parsedDispatch.ok) {
                      return yield* Effect.fail(routeFail(400, parsedDispatch.error));
                    }
                    const parsedTier =
                      fields.capabilityTier !== undefined
                        ? parseCapabilityTierStrict(fields.capabilityTier)
                        : { ok: true as const, value: tpl.defaultCapabilityTier };
                    if (!parsedTier.ok) {
                      return yield* Effect.fail(routeFail(400, parsedTier.error));
                    }
                    const parsedPlugin =
                      fields.pluginToolPolicy !== undefined
                        ? parsePluginToolPolicyStrict(fields.pluginToolPolicy)
                        : undefined;
                    if (parsedPlugin !== undefined && !parsedPlugin.ok) {
                      return yield* Effect.fail(routeFail(400, parsedPlugin.error));
                    }
                    const updatedLeader = yield* service.leaders!
                      .updateLeader(
                        leaderId,
                        {
                          templateId: tpl.id,
                          capabilityTier: parsedTier.value,
                          ...(parsedScope?.ok ? { awarenessScope: parsedScope.value } : {}),
                          ...(parsedDispatch?.ok ? { dispatchProjectIds: parsedDispatch.value } : {}),
                          ...(parsedPlugin?.ok ? { pluginToolPolicy: parsedPlugin.value } : {}),
                        },
                        { skipCacheUpdate: true },
                      )
                      .pipe(Effect.mapError((err) => routeFail(400, err instanceof Error ? err.message : String(err))));
                    if (!updatedLeader) {
                      return yield* Effect.fail(routeFail(404, "找不到对应的领航员。"));
                    }
                    updatedLeaderForManifest = updatedLeader;
                    offerResult = { ...offerResult, leader: updatedLeader };
                  } else if (payload.actionType === "dispatch_crew") {
                    if (!service.crewScheduler) {
                      return yield* Effect.fail(routeFail(503, "Crew 调度服务暂不可用。"));
                    }
                    const projectId = typeof fields.projectId === "string" ? fields.projectId.trim() : "";
                    const title =
                      typeof fields.title === "string" && fields.title.trim()
                        ? fields.title.trim()
                        : existing.title;
                    const prompt = typeof fields.prompt === "string" ? fields.prompt.trim() : "";
                    const itemId =
                      typeof fields.itemId === "string" && fields.itemId.trim()
                        ? fields.itemId.trim()
                        : existing.itemId ?? undefined;
                    if (!projectId || !prompt) {
                      return yield* Effect.fail(routeFail(400, "Crew 派单提案缺少 projectId 或 prompt。"));
                    }
                    const dispatched = yield* service.crewScheduler
                      .requestCrewDispatch({
                        leaderId,
                        projectId,
                        title,
                        prompt,
                        ...(itemId ? { itemId } : {}),
                        ...(typeof fields.clientRequestId === "string" && fields.clientRequestId.trim()
                          ? { clientRequestId: fields.clientRequestId.trim() }
                          : { clientRequestId: `offer:${existing.id}` }),
                        triggerOrigin: "desktop_user",
                        bypassWhitelist: true,
                        deferLaunch: true,
                        skipCacheUpdate: true,
                      })
                      .pipe(Effect.mapError((err) => routeFail(400, err.message)));
                    shouldReconcileCrew = true;
                    dispatchCrewId = dispatched.crew.crewId;
                    offerResult = { ...offerResult, crew: dispatched.crew };
                  }

                  yield* appendInquiryItemEvent(decided.inquiry).pipe(
                    Effect.mapError((err) => routeFail(400, err instanceof Error ? err.message : String(err))),
                  );
                  return {
                    inquiry: decided.inquiry,
                    offerResult,
                    shouldReconcileCrew,
                    dispatchCrewId,
                    updatedLeaderForManifest,
                  };
                }),
              ).pipe(Effect.result);
              if (txRes._tag === "Failure") {
                const err = txRes.failure;
                if (err && typeof err === "object" && "_tag" in err && err._tag === "RouteFail") {
                  return failure((err as RouteFail).message, (err as RouteFail).status);
                }
                return failure(err instanceof Error ? err.message : "执行征询提案失败。", 400);
              }
              let finalOfferResult = txRes.success.offerResult;
              if (txRes.success.updatedLeaderForManifest) {
                const refreshedLeader =
                  (yield* service.leaders!.refreshLeaderCache(leaderId).pipe(Effect.orElseSucceed(() => undefined))) ??
                  txRes.success.updatedLeaderForManifest;
                finalOfferResult = { ...finalOfferResult, leader: refreshedLeader };
                if (service.home) {
                  const projectTitles = yield* loadProjectTitleById(service.projectStore);
                  yield* tryWork(() =>
                    service.home!.syncNavigatorManifest(refreshedLeader, {
                      projectTitles,
                    }),
                  ).pipe(Effect.ignore);
                }
              }
              if (txRes.success.dispatchCrewId && service.crewScheduler) {
                yield* service.crewScheduler.refreshCrewCache?.(txRes.success.dispatchCrewId).pipe(Effect.ignore);
              }
              if (txRes.success.shouldReconcileCrew && service.crewScheduler) {
                yield* service.crewScheduler.reconcileCrewRuns().pipe(Effect.ignore);
                if (txRes.success.dispatchCrewId) {
                  const latestCrew = yield* service.crewScheduler
                    .getCrewById?.(txRes.success.dispatchCrewId)
                    .pipe(Effect.orElseSucceed(() => undefined));
                  if (latestCrew) {
                    finalOfferResult = { ...finalOfferResult, crew: latestCrew };
                  }
                }
              }
              return response({
                inquiry: txRes.success.inquiry,
                offerResult: finalOfferResult,
              });
            }

            const txRes = yield* runInTx(
              Effect.gen(function* () {
                const decided = yield* inquiriesStore.decideInquiry({
                  id: inquiryId,
                  leaderId,
                  expectedPayloadHash,
                  decision,
                  result: resultObj,
                });
                if (!decided.ok) {
                  const status =
                    decided.code === "not_found"
                      ? 404
                      : decided.code === "already_decided" || decided.code === "hash_mismatch"
                        ? 409
                        : 400;
                  return yield* Effect.fail(routeFail(status, decided.message));
                }
                yield* appendInquiryItemEvent(decided.inquiry).pipe(
                  Effect.mapError((err) => routeFail(400, err instanceof Error ? err.message : String(err))),
                );
                return decided.inquiry;
              }),
            ).pipe(Effect.result);
            if (txRes._tag === "Failure") {
              const err = txRes.failure;
              if (err && typeof err === "object" && "_tag" in err && err._tag === "RouteFail") {
                return failure((err as RouteFail).message, (err as RouteFail).status);
              }
              return failure(err instanceof Error ? err.message : "提交征询决策失败。", 400);
            }
            return response({ inquiry: txRes.success });
          }),
        );
      }
      return failure("找不到对应的征询操作。", 404);
    }

    if (subAction === "crews") {
      if (!service.crewScheduler) return failure("Crew 调度服务暂不可用。", 503);
      const targetLeader = yield* service.leaders.getLeader(leaderId);
      if (!targetLeader || targetLeader.status === "archived") {
        return failure("找不到对应的领航员。", 404);
      }
      const crewSub = segments[3];
      const crewAction = segments[4];
      if (!writing && !crewSub) {
        yield* service.crewScheduler.reconcileCrewRuns().pipe(Effect.ignore);
        const rawLimit = Number(url.searchParams.get("limit") ?? 50);
        const [crews, budget] = yield* Effect.all([
          service.crewScheduler.listCrews({
            leaderId,
            limit: Number.isFinite(rawLimit) ? rawLimit : 50,
          }),
          service.crewScheduler.getSlotBudget(),
        ]);
        return response({ crews, budget });
      }
      if (writing && crewSub === "dispatch") {
        const projectId = typeof params.projectId === "string" ? params.projectId : "";
        const title = typeof params.title === "string" ? params.title : "";
        const prompt = typeof params.prompt === "string" ? params.prompt : "";
        const clientRequestId =
          typeof params.clientRequestId === "string" && params.clientRequestId.trim()
            ? params.clientRequestId.trim()
            : `desktop:${leaderId}:${Date.now()}:${randomUUID().slice(0, 6)}`;
        return yield* service.crewScheduler
          .requestCrewDispatch({
            leaderId,
            projectId,
            title,
            prompt,
            ...(typeof params.itemId === "string" ? { itemId: params.itemId } : {}),
            parentThreadId: targetLeader.pinnedThreadId ?? `xtwork-leader-${leaderId}`,
            clientRequestId,
            callerOrigin: "desktop_user",
          })
          .pipe(
            Effect.match({
              onSuccess: (res) => response(res),
              onFailure: (err) => failure(err.message, 400),
            }),
          );
      }
      if (writing && crewSub && crewAction === "cancel") {
        return yield* service.crewScheduler
          .cancelCrew({
            crewId: crewSub,
            leaderId,
            ...(typeof params.reason === "string" ? { reason: params.reason } : {}),
          })
          .pipe(
            Effect.match({
              onSuccess: (crew) => response({ crew }),
              onFailure: (err) => failure(err.message, 400),
            }),
          );
      }
      return failure("找不到对应的 Crew 操作。", 404);
    }

    if (subAction === "home") {
      if (!service.home) return failure("领航员档案服务暂不可用。", 503);
      const targetLeader = yield* service.leaders.getLeader(leaderId);
      if (!targetLeader || targetLeader.status === "archived") {
        return failure("找不到对应的领航员。", 404);
      }
      const homeAction = segments[3];
      if (!writing && !homeAction) {
        const [projectTitles, patrolsSummary] = yield* Effect.all([
          loadProjectTitleById(service.projectStore),
          service.patrols
            ? service.patrols.summarizeLeader(leaderId).pipe(Effect.orElseSucceed(() => EMPTY_PATROL_SUMMARY))
            : Effect.succeed(EMPTY_PATROL_SUMMARY),
        ]);
        yield* tryWork(() =>
          service.home!.syncNavigatorManifest(targetLeader, {
            projectTitles,
            enabledPatrolCount: patrolsSummary.enabledCount,
          }),
        ).pipe(Effect.ignore);
        return yield* tryWork(() => service.home!.getHomeSnapshot(targetLeader)).pipe(
          Effect.match({
            onSuccess: (snapshot) => response({ home: snapshot }),
            onFailure: (err) => failure(err.message, 400),
          }),
        );
      }
      if (writing && homeAction === "write") {
        const kind = typeof params.kind === "string" ? params.kind : "";
        if (kind === "navigator_manifest") {
          return failure("NAVIGATOR.md 为只读系统清单，不可覆盖写入。", 403);
        }
        const content = typeof params.content === "string" ? params.content : undefined;
        if (content === undefined) {
          return failure("请提供写入内容。", 400);
        }
        if (Buffer.byteLength(content, "utf8") > MAX_COMPANION_FILE_BYTES) {
          return failure("档案内容不能超过 64 KiB。", 400);
        }
        if (kind === "memory") {
          const scope = yield* Effect.try({
            try: () => memoryScope(params.scope ?? "private"),
            catch: imError,
          }).pipe(Effect.match({ onSuccess: (s) => s, onFailure: () => undefined }));
          if (!scope || scope === "role") return failure("无效的记忆范围。", 400);
          const note =
            typeof params.name === "string" && params.name.trim() ? params.name.trim() : undefined;
          const expectedSha256 =
            typeof params.expectedSha256 === "string" ? params.expectedSha256 : undefined;
          return yield* withLeaderLock(
            service,
            leaderId,
            Effect.gen(function* () {
              const writeRes = yield* tryWork(() =>
                service.home!.writeMemoryChecked({
                  leaderId,
                  scope,
                  ...(note ? { note } : {}),
                  nextText: content,
                  ...(expectedSha256 !== undefined ? { expectedSha256 } : {}),
                  bypassDegradationCheck: false,
                }),
              ).pipe(Effect.result);
              if (writeRes._tag === "Failure") {
                return failure(writeRes.failure.message, 400);
              }
              if (writeRes.success.status === "conflict") {
                return failure("记忆文件已被并发修改，请刷新后再保存。", 409);
              }
              if (writeRes.success.status === "needs_approval") {
                if (!service.inquiries) {
                  return failure("征询服务暂不可用，无法提交大幅重写确认。", 503);
                }
                const inquiry = yield* service.inquiries
                  .createInquiry({
                    leaderId,
                    threadId: targetLeader.pinnedThreadId ?? `leader-${leaderId}-home`,
                    kind: "memory_guard",
                    title: `Confirm memory rewrite: ${writeRes.success.relativePath}`,
                    summary: `Shrink ${(writeRes.success.report.shrinkRatio * 100).toFixed(0)}%, heading drop ${writeRes.success.report.headingDrop}`,
                    payload: {
                      scope,
                      ...(note ? { note } : {}),
                      relativePath: writeRes.success.relativePath,
                      proposedText: content,
                      previousSha256: writeRes.success.report.previousSha256,
                      nextSha256: writeRes.success.report.nextSha256,
                      shrinkRatio: writeRes.success.report.shrinkRatio,
                      previousChars: writeRes.success.report.previousChars,
                      nextChars: writeRes.success.report.nextChars,
                      previousHeadings: writeRes.success.report.previousHeadings,
                      nextHeadings: writeRes.success.report.nextHeadings,
                      diffPreview: writeRes.success.report.diffPreview,
                    },
                    idempotencyKey: `memory_guard:${leaderId}:${normalizeMemoryGuardPathKey(writeRes.success.relativePath)}:${writeRes.success.report.previousSha256}:${writeRes.success.report.nextSha256}`,
                  })
                  .pipe(Effect.result);
                if (inquiry._tag === "Failure") {
                  return failure(inquiry.failure.message, 400);
                }
                return response(
                  {
                    error: "记忆重写幅度过大，已生成 Owner 确认卡片（memory_guard）。",
                    code: "memory_guard_required",
                    status: "needs_approval",
                    relativePath: writeRes.success.relativePath,
                    inquiry: inquiry.success,
                    report: writeRes.success.report,
                  },
                  409,
                );
              }
              return response(writeRes.success);
            }),
          );
        }
        if (kind === "soul") {
          const syncedRes = yield* tryWork(() =>
            syncLeaderSoulFilesAndDb({
              home: service.home!,
              ...(service.leaders ? { leaders: service.leaders } : {}),
              leaderId,
              content,
            }),
          ).pipe(Effect.result);
          if (syncedRes._tag === "Failure") {
            return failure(syncedRes.failure.message, 400);
          }
          if (!syncedRes.success.ok) {
            return failure(
              syncedRes.success.message,
              syncedRes.success.reason === "not_found" ? 404 : 500,
            );
          }
          return response({
            sha256: syncedRes.success.sha256,
            relativePath: syncedRes.success.relativePath,
          });
        }
        if (kind === "crew" || kind === "skill") {
          return yield* withLeaderLock(
            service,
            leaderId,
            Effect.gen(function* () {
              const writeRes = yield* tryWork(() =>
                service.home!.writeStaticFile({
                  leaderId,
                  kind,
                  ...(typeof params.name === "string" && params.name.trim()
                    ? { name: params.name.trim() }
                    : {}),
                  content,
                }),
              ).pipe(Effect.result);
              if (writeRes._tag === "Failure") {
                return failure(writeRes.failure.message, 400);
              }
              return response(writeRes.success);
            }),
          );
        }
        return failure("不支持的档案文件类型。", 400);
      }
      return failure("找不到对应的档案操作。", 404);
    }

    if (subAction === "patrols") {
      if (!service.patrols) return failure("定时巡检服务暂不可用。", 503);
      const targetLeader = yield* service.leaders.getLeader(leaderId);
      if (!targetLeader || targetLeader.status === "archived") {
        return failure("找不到对应的领航员。", 404);
      }
      const patrolId = segments[3];
      const patrolAction = segments[4];
      if (!writing && !patrolId) {
        const [patrolsList, summary] = yield* Effect.all([
          service.patrols.listPatrols(leaderId),
          service.patrols.summarizeLeader(leaderId),
        ]);
        const runsEntries = yield* Effect.forEach(patrolsList, (patrol) =>
          service.patrols!
            .listPatrolRuns(patrol.id, 10)
            .pipe(Effect.map((runs) => [patrol.id, runs] as const)),
        );
        const runsByPatrolId: Record<string, readonly PatrolRunRecord[]> = Object.fromEntries(runsEntries);
        return response({ patrols: patrolsList, runsByPatrolId, summary });
      }
      if (writing && !patrolId) {
        const kind = sanitizePatrolKind(params.kind);
        if (!kind) return failure("不支持的巡检类型。", 400);
        const name = typeof params.name === "string" ? params.name : "";
        const projectIds = Array.isArray(params.projectIds)
          ? params.projectIds.filter((id): id is string => typeof id === "string" && id.trim().length > 0)
          : undefined;
        return yield* service.patrols
          .createPatrol({
            leaderId,
            name,
            kind,
            ...(typeof params.enabled === "boolean" ? { enabled: params.enabled } : {}),
            ...(typeof params.intervalMinutes === "number" ? { intervalMinutes: params.intervalMinutes } : {}),
            ...(projectIds !== undefined ? { projectIds } : {}),
            ...(isRecord(params.config) ? { config: params.config } : {}),
          })
          .pipe(
            Effect.match({
              onSuccess: (patrol) => response({ patrol }),
              onFailure: (err) => failure(err.message, 400),
            }),
          );
      }
      if (writing && patrolId && patrolAction === "update") {
        const projectIds = Array.isArray(params.projectIds)
          ? params.projectIds.filter((id): id is string => typeof id === "string" && id.trim().length > 0)
          : undefined;
        const updated = yield* service.patrols.updatePatrol(patrolId, leaderId, {
          ...(typeof params.name === "string" ? { name: params.name } : {}),
          ...(typeof params.enabled === "boolean" ? { enabled: params.enabled } : {}),
          ...(typeof params.intervalMinutes === "number" ? { intervalMinutes: params.intervalMinutes } : {}),
          ...(projectIds !== undefined ? { projectIds } : {}),
          ...(isRecord(params.config) ? { config: params.config } : {}),
        });
        if (!updated) return failure("找不到对应的巡检任务。", 404);
        return response({ patrol: updated });
      }
      if (writing && patrolId && patrolAction === "delete") {
        const deleted = yield* service.patrols.deletePatrol(patrolId, leaderId);
        if (!deleted) return failure("找不到对应的巡检任务。", 404);
        return response({ deleted: true });
      }
      if (writing && patrolId && patrolAction === "run") {
        const runRes = yield* service.patrols
          .runPatrolNow(patrolId, leaderId, { force: params.force === true })
          .pipe(Effect.result);
        if (runRes._tag === "Failure") {
          return failure(runRes.failure.message, 404);
        }
        const patrol = yield* service.patrols.getPatrol(patrolId);
        return response({ run: runRes.success, ...(patrol ? { patrol } : {}) });
      }
      return failure("找不到对应的巡检操作。", 404);
    }

    return failure("找不到对应的领航员操作。", 404);
  }

  if (isSquadPath) {
    if (!service.squads) return failure("Squad 路由服务暂不可用。", 503);
    const squadsStore = service.squads;
    const segments = rawPath.split("/").filter(Boolean);
    const body = writing
      ? yield* request.json.pipe(
          Effect.provideService(HttpServerRequest.MaxBodySize, ByteSize.kibibytes(80)),
          Effect.option,
        )
      : Option.some({} as unknown);
    const params = Option.isSome(body) && isRecord(body.value) ? body.value : {};
    const statusForSquadErr = (err: unknown) => {
      const code = isRecord(err) && typeof err.code === "string" ? err.code : "";
      if (code === "NOT_FOUND") return 404;
      if (code === "FORBIDDEN_ORIGIN") return 403;
      if (
        code === "ACTIVE_HANDOFF" ||
        code === "HUB_ONLY_TOPOLOGY" ||
        code === "MAX_HOPS_EXCEEDED" ||
        code === "ITEM_FROZEN" ||
        code === "MEMBER_STOPPED" ||
        code === "INVALID_STATE"
      ) {
        return 409;
      }
      return 400;
    };
    const squadFail = (err: unknown) =>
      failure(err instanceof Error ? err.message : "Squad 操作失败。", statusForSquadErr(err));

    if (!writing && segments.length === 1) {
      const leaderIdFilter = url.searchParams.get("leaderId")?.trim() || undefined;
      const includeArchived = url.searchParams.get("includeArchived") === "true";
      const list = yield* squadsStore.listSquads({
        ...(leaderIdFilter ? { leaderId: leaderIdFilter } : {}),
        includeArchived,
      });
      const budget = service.crewScheduler
        ? yield* service.crewScheduler.getSlotBudget()
        : DEFAULT_CREW_BUDGET;
      return response({ squads: list, budget });
    }

    if (writing && segments.length === 1) {
      const memberLeaderIds = Array.isArray(params.memberLeaderIds)
        ? params.memberLeaderIds.filter((id): id is string => typeof id === "string")
        : [];
      const memberRoles: Record<string, string> = {};
      if (isRecord(params.memberRoles)) {
        for (const [k, v] of Object.entries(params.memberRoles)) {
          if (typeof v === "string") memberRoles[k] = v;
        }
      }
      const topology =
        params.topology !== undefined ? sanitizeSquadTopology(params.topology) ?? undefined : undefined;
      if (params.topology !== undefined && !topology) {
        return failure("无效的 Squad 协作拓扑（仅支持 hub_only 或 bounded_handoff）。", 400);
      }
      const created = yield* squadsStore
        .createSquad({
          ...(typeof params.id === "string" && params.id.trim() ? { id: params.id.trim() } : {}),
          name: typeof params.name === "string" ? params.name : "",
          ...(typeof params.description === "string" ? { description: params.description } : {}),
          ...(topology ? { topology } : {}),
          ...(typeof params.hubLeaderId === "string" && params.hubLeaderId.trim()
            ? { hubLeaderId: params.hubLeaderId.trim() }
            : {}),
          memberLeaderIds,
          memberRoles,
        })
        .pipe(Effect.result);
      return created._tag === "Success" ? response({ squad: created.success }) : squadFail(created.failure);
    }

    const squadId = segments[1] ?? "";
    const subAction = segments[2];

    if (!writing && !subAction) {
      const squad = yield* squadsStore.getSquad(squadId);
      if (!squad) return failure("找不到对应的 Squad 小队。", 404);
      return response({ squad });
    }

    if (writing && subAction === "update") {
      const topology =
        params.topology !== undefined ? sanitizeSquadTopology(params.topology) ?? undefined : undefined;
      if (params.topology !== undefined && !topology) {
        return failure("无效的 Squad 协作拓扑（仅支持 hub_only 或 bounded_handoff）。", 400);
      }
      const updated = yield* squadsStore
        .updateSquad(squadId, {
          ...(typeof params.name === "string" ? { name: params.name } : {}),
          ...(typeof params.description === "string" ? { description: params.description } : {}),
          ...(topology ? { topology } : {}),
          ...(typeof params.hubLeaderId === "string" ? { hubLeaderId: params.hubLeaderId } : {}),
        })
        .pipe(Effect.result);
      return updated._tag === "Success" ? response({ squad: updated.success }) : squadFail(updated.failure);
    }

    if (writing && subAction === "archive") {
      const archived = yield* squadsStore.archiveSquad(squadId).pipe(Effect.result);
      return archived._tag === "Success" ? response({ squad: archived.success }) : squadFail(archived.failure);
    }

    if (writing && subAction === "members") {
      const memberLeaderId = segments[3];
      const memberAction = segments[4];
      if (!memberLeaderId) {
        const leaderId = typeof params.leaderId === "string" ? params.leaderId : "";
        const updated = yield* squadsStore
          .upsertMember(squadId, {
            leaderId,
            ...(typeof params.roleLabel === "string" ? { roleLabel: params.roleLabel } : {}),
            ...(typeof params.resume === "boolean" ? { resume: params.resume } : {}),
          })
          .pipe(Effect.result);
        return updated._tag === "Success" ? response({ squad: updated.success }) : squadFail(updated.failure);
      }
      if (memberAction === "remove") {
        const updated = yield* squadsStore.removeMember(squadId, memberLeaderId).pipe(Effect.result);
        return updated._tag === "Success" ? response({ squad: updated.success }) : squadFail(updated.failure);
      }
      if (memberAction === "stop") {
        const stopped = yield* squadsStore
          .stopMember({
            squadId,
            leaderId: memberLeaderId,
            ...(typeof params.reason === "string" ? { reason: params.reason } : {}),
          })
          .pipe(Effect.result);
        return stopped._tag === "Success" ? response({ squad: stopped.success }) : squadFail(stopped.failure);
      }
      if (memberAction === "resume") {
        const resumed = yield* squadsStore.resumeMember(squadId, memberLeaderId).pipe(Effect.result);
        return resumed._tag === "Success" ? response({ squad: resumed.success }) : squadFail(resumed.failure);
      }
      return failure("找不到对应的 Squad 成员操作。", 404);
    }

    if (writing && subAction === "freeze-item") {
      const itemId = typeof params.itemId === "string" ? params.itemId : "";
      const updated = yield* squadsStore
        .setItemFrozen({
          squadId,
          itemId,
          frozen: params.frozen !== false,
          ...(typeof params.leaderId === "string" && params.leaderId.trim()
            ? { leaderId: params.leaderId.trim() }
            : {}),
        })
        .pipe(Effect.result);
      return updated._tag === "Success" ? response({ squad: updated.success }) : squadFail(updated.failure);
    }

    if (writing && subAction === "handoffs") {
      const handoffId = segments[3];
      const handoffAction = segments[4];
      if (!handoffId) {
        const existingSquad = yield* squadsStore.getSquad(squadId);
        if (!existingSquad) return failure("找不到对应的 Squad 小队。", 404);
        const fromLeaderId =
          typeof params.fromLeaderId === "string" && params.fromLeaderId.trim()
            ? params.fromLeaderId.trim()
            : existingSquad.hubLeaderId;
        const toLeaderId = typeof params.toLeaderId === "string" ? params.toLeaderId : "";
        const handoff = yield* squadsStore
          .requestHandoff({
            squadId,
            fromLeaderId,
            toLeaderId,
            title: typeof params.title === "string" ? params.title : "",
            message: typeof params.message === "string" ? params.message : "",
            requestedAction: sanitizeSquadHandoffAction(params.requestedAction),
            ...(typeof params.itemId === "string" ? { itemId: params.itemId } : {}),
            ...(typeof params.projectId === "string" ? { projectId: params.projectId } : {}),
            ...(typeof params.parentHandoffId === "string" ? { parentHandoffId: params.parentHandoffId } : {}),
            callerOrigin: "desktop_user",
          })
          .pipe(Effect.result);
        return handoff._tag === "Success" ? response(handoff.success) : squadFail(handoff.failure);
      }
      if (handoffAction === "cancel") {
        const cancelled = yield* squadsStore
          .cancelHandoff(handoffId, typeof params.reason === "string" ? params.reason : undefined)
          .pipe(Effect.result);
        return cancelled._tag === "Success"
          ? response({ handoff: cancelled.success })
          : squadFail(cancelled.failure);
      }
      return failure("找不到对应的 Squad 交接操作。", 404);
    }

    return failure("找不到对应的 Squad 操作。", 404);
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
    if (service.home) {
      if (service.leaders) {
        const existingLeader = yield* service.leaders.getLeader(leaderId);
        if (!existingLeader || existingLeader.status === "archived") {
          return failure("找不到对应的领航员。", 404);
        }
      }
      const syncedRes = yield* tryWork(() =>
        syncLeaderSoulFilesAndDb({
          home: service.home!,
          ...(service.leaders ? { leaders: service.leaders } : {}),
          leaderId,
          content: nextRoleText,
        }),
      ).pipe(Effect.result);
      if (syncedRes._tag === "Failure") return failure(syncedRes.failure.message, 400);
      if (!syncedRes.success.ok) {
        return failure(
          syncedRes.success.message,
          syncedRes.success.reason === "not_found" ? 404 : 500,
        );
      }
      return response({ text: nextRoleText });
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
            return Effect.succeed({ raw: conn, connId: null as string | null, bindingId: null as string | null, confirmedPauseVersion: 0, syncPending: false });
          }
          const connId = conn.id as string;
          return Effect.gen(function* () {
            const connPlatform = sanitizeBindingPlatform(conn.platform) ?? undefined;
            const claimed = isConnectionClaimed(conn);
            const binding = yield* leadersStore
              .ensureBinding(connId, DEFAULT_LEADER_ID, connPlatform, claimed)
              .pipe(Effect.orElseSucceed(() => undefined));
            if (!binding) return null;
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
            };
          }).pipe(Effect.orElseSucceed(() => null));
        });
        const finalSnapshots = yield* leadersStore.listActiveBindingsWithLeaderState();
        const snapshotByConnId = new Map(finalSnapshots.map((entry) => [entry.connectionId, entry]));
        const finalConnections: unknown[] = [];
        for (const item of processed) {
          if (item === null) continue;
          if (item.connId === null) {
            finalConnections.push(item.raw);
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
        return response({ ...value, connections: finalConnections });
      });
    }
    return Effect.succeed(response(value));
  }), Effect.catch((error) => Effect.succeed(failure(error.message, 400))));
});

export const route = Layer.unwrap(Effect.map(XtworkIm, (service) => Layer.mergeAll(
  HttpRouter.add("GET", "/api/xtwork/im/*", serve(service)),
  HttpRouter.add("POST", "/api/xtwork/im/*", serve(service)),
)));
