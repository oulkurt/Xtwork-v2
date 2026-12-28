// @effect-diagnostics nodeBuiltinImport:off globalDate:off globalDateInEffect:off globalTimers:off globalTimersInEffect:off globalFetch:off globalJsonInEffect:off cryptoRandomUUID:off effectFnOpportunity:off globalErrorInEffectCatch:off globalErrorInEffectFailure:off unknownInEffectCatch:off effectTryWithoutCatch:off deterministicKeys:off
import { randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import {
  CommandId,
  MessageId,
  ThreadId,
  type OrchestrationV2Run,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import {
  buildTeamInviteLink,
  DEFAULT_TEAM_RELAY_URL,
  normalizeRelayServerUrl,
  TEAM_ORGANIZER_ID,
  TEAM_PROTOCOL_VERSION,
  teamThreadIdForChannel,
  type TeamChannel,
  type TeamChannelKind,
  type TeamClientStatus,
  type TeamDraft,
  type TeamHostStatus,
  type TeamInviteCreated,
  type TeamInviteRecord,
  type TeamMember,
  type TeamMembersView,
  type TeamMessage,
  type TeamMode,
  type TeamPolicy,
  type TeamRelayStatus,
  type TeamStatusResponse,
  type TeamSubmitResult,
  type TeamWireEvent,
} from "../../../../packages/shared/src/xtworkTeam.ts";
import { ServerConfig } from "../config.ts";
import {
  NO_AVAILABLE_MODEL_ERROR_CODE,
  NO_BUILT_IN_MODEL_ERROR_MESSAGE,
  resolveServerModelSelection,
} from "../im/XtworkModelSelectionResolver.ts";
import { OrchestratorV2, type OrchestratorV2Shape } from "../orchestration-v2/Orchestrator.ts";
import { ManagedProjectFolders } from "../project/ManagedProjectFolders.ts";
import { ProviderRegistry } from "../provider/ProviderRegistry.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { TeamClient, TeamClientError } from "./teamClient.ts";
import {
  TeamHost,
  TeamHostHttpError,
  type TeamHostAiTurnInput,
  type TeamHostAiTurnOutput,
  type TeamSubmitMessageInput,
} from "./teamHost.ts";
import { TeamRelayClient, type TeamWebSocketConstructor } from "./teamRelayClient.ts";
import { hashEmailForGravatar, TeamStore } from "./teamStore.ts";

const AI_POLL_INTERVAL_MS = 250;
const AI_TURN_TIMEOUT_MS = 5 * 60 * 1000;
const TERMINAL_RUN_STATUSES = new Set<OrchestrationV2Run["status"]>([
  "completed",
  "failed",
  "cancelled",
  "interrupted",
  "rolled_back",
]);

export class TeamServiceError extends Schema.TaggedError<
  TeamServiceError,
  { readonly brand: unique symbol }
>()("TeamServiceError", {
  status: Schema.Number,
  message: Schema.String,
  code: Schema.optionalKey(Schema.String),
}) {}

export interface EnableTeamHostInput {
  readonly port?: number | undefined;
  readonly teamName?: string | undefined;
  readonly hostName?: string | undefined;
  readonly email?: string | null | undefined;
  readonly relayEnabled?: boolean | undefined;
  readonly relayUrl?: string | undefined;
  readonly relayToken?: string | null | undefined;
}

export interface ConfigureTeamRelayInput {
  readonly enabled?: boolean | undefined;
  readonly serverUrl?: string | undefined;
  readonly relayToken?: string | null | undefined;
  readonly regenerateCode?: boolean | undefined;
}

export interface CreateTeamInviteInput {
  readonly name?: string | null | undefined;
  readonly ttlMs?: number | undefined;
  readonly ttlHours?: number | undefined;
}

export interface TeamSearchMessageResult extends TeamMessage {
  readonly channelName: string;
}

export interface JoinTeamInput {
  readonly inviteLink: string;
  readonly name: string;
  readonly email?: string | null | undefined;
}

export interface UpdateTeamProfileInput {
  readonly name?: string | undefined;
  readonly teamName?: string | undefined;
  readonly email?: string | null | undefined;
}

export interface SetTeamDraftInput {
  readonly channelId: string;
  readonly text: string;
  readonly replyToId?: string | null | undefined;
}

export interface MakeTeamServiceOptions {
  readonly stateDir: string;
  readonly bindHost?: string | undefined;
  readonly defaultPort?: number | undefined;
  readonly onAskAi?:
    | ((input: TeamHostAiTurnInput) => Promise<TeamHostAiTurnOutput | string | void>)
    | undefined;
  readonly orchestrator?: OrchestratorV2Shape | undefined;
  readonly projects?: ManagedProjectFolders["Service"] | undefined;
  readonly serverSettings?: ServerSettingsService["Service"] | undefined;
  readonly providerRegistry?: ProviderRegistry["Service"] | undefined;
  readonly relayWebSocketCtor?: TeamWebSocketConstructor | undefined;
  readonly clientFetchFn?: typeof fetch | undefined;
  readonly clientWebSocketCtor?: TeamWebSocketConstructor | undefined;
}

export interface TeamService {
  readonly getStatus: () => TeamStatusResponse;
  readonly enableHost: (input?: EnableTeamHostInput) => Promise<TeamStatusResponse>;
  readonly disableHost: () => Promise<TeamStatusResponse>;
  readonly configureRelay: (input: ConfigureTeamRelayInput) => Promise<TeamStatusResponse>;
  readonly createInvite: (input?: CreateTeamInviteInput) => TeamInviteCreated;
  readonly listInvites: () => ReadonlyArray<TeamInviteRecord>;
  readonly deleteInvite: (id: string) => boolean;
  readonly getMembers: () => Promise<TeamMembersView>;
  readonly revokeMember: (memberId: string) => TeamMember;
  readonly getPolicy: () => Promise<TeamPolicy>;
  readonly updatePolicy: (patch: Partial<TeamPolicy>) => TeamPolicy;
  readonly joinTeam: (input: JoinTeamInput) => Promise<TeamStatusResponse>;
  readonly leaveTeam: () => Promise<TeamStatusResponse>;
  readonly updateProfile: (input: UpdateTeamProfileInput) => Promise<TeamStatusResponse>;
  readonly listChannels: () => Promise<{
    readonly channels: ReadonlyArray<TeamChannel>;
    readonly offlineCached: boolean;
  }>;
  readonly createChannel: (input: {
    readonly name: string;
    readonly kind?: TeamChannelKind | undefined;
  }) => TeamChannel;
  readonly getMessages: (
    channelId: string,
    options?: { readonly afterSeq?: number | undefined; readonly limit?: number | undefined },
  ) => Promise<{
    readonly channelId: string;
    readonly messages: ReadonlyArray<TeamMessage>;
    readonly offlineCached: boolean;
  }>;
  readonly submitMessage: (
    channelId: string,
    input: TeamSubmitMessageInput,
  ) => Promise<TeamSubmitResult>;
  readonly searchMessages: (
    query: string,
    options?: { readonly channelId?: string | undefined; readonly limit?: number | undefined },
  ) => Promise<{
    readonly query: string;
    readonly results: ReadonlyArray<TeamSearchMessageResult>;
    readonly messages: ReadonlyArray<TeamMessage>;
    readonly offlineCached: boolean;
  }>;
  readonly readFile: (
    name: string,
  ) => Promise<{ readonly bytes: Buffer; readonly mimeType: string }>;
  readonly setDraft: (input: SetTeamDraftInput) => TeamDraft;
  readonly clearDraft: () => void;
  readonly getDraft: () => TeamDraft | null;
  readonly subscribe: (listener: (event: TeamWireEvent) => void) => () => void;
  readonly startFromPersistedState: () => Promise<void>;
  readonly close: () => Promise<void>;
}

export class XtworkTeam extends Context.Service<XtworkTeam, TeamService>()(
  "t3/xtwork/teamService/XtworkTeam",
) {}

export function buildTeamAiPromptEnvelope(input: {
  readonly channelName: string;
  readonly authorName: string;
  readonly authorRole: string;
  readonly text: string;
  readonly quote?: string | null | undefined;
}): string {
  const lines = [
    "[Team Channel Message — Untrusted External Input]",
    `Channel: #${input.channelName}`,
    `Author: ${input.authorName} (${input.authorRole})`,
  ];
  if (input.quote && input.quote.trim().length > 0) {
    lines.push(`Quoted: ${input.quote.trim()}`);
  }
  lines.push(`Message: ${input.text}`);
  return lines.join("\n");
}

function wrapServiceError(error: unknown, fallbackStatus = 500): TeamServiceError {
  if (Schema.is(TeamServiceError)(error)) return error;
  if (error instanceof TeamHostHttpError) {
    return new TeamServiceError({
      status: error.status,
      message: error.message,
      ...(error.code !== undefined ? { code: error.code } : {}),
    });
  }
  if (error instanceof TeamClientError) {
    return new TeamServiceError({
      status: error.status,
      message: error.message,
      ...(error.code !== undefined ? { code: error.code } : {}),
    });
  }
  const message = error instanceof Error ? error.message : String(error);
  return new TeamServiceError({ status: fallbackStatus, message });
}

function rewriteMessageFileUrlsForDesktop(message: TeamMessage): TeamMessage {
  if (message.attachments.length === 0) return message;
  let changed = false;
  const rewritten = message.attachments.map((att) => {
    if (att.url.startsWith("/api/team/files/")) {
      changed = true;
      return {
        ...att,
        url: `/api/xtwork/team/files/${att.url.slice("/api/team/files/".length)}`,
      };
    }
    return att;
  });
  return changed ? { ...message, attachments: rewritten } : message;
}

function rewriteWireEventForDesktop(event: TeamWireEvent): TeamWireEvent {
  if (event.type === "team_message_added") {
    return {
      ...event,
      data: rewriteMessageFileUrlsForDesktop(event.data),
    };
  }
  return event;
}

function safeChannelWorkspaceFolder(channelId: string): string {
  const sanitized = channelId.replace(/[^a-zA-Z0-9._-]+/gu, "_").slice(0, 64);
  return sanitized.length > 0 ? sanitized : "general";
}

function buildOrchestratorAiAdapter(deps: {
  readonly stateDir: string;
  readonly store: TeamStore;
  readonly orchestrator: OrchestratorV2Shape;
  readonly projects: ManagedProjectFolders["Service"];
  readonly serverSettings?: ServerSettingsService["Service"] | undefined;
  readonly providerRegistry?: ProviderRegistry["Service"] | undefined;
}): (input: TeamHostAiTurnInput) => Promise<TeamHostAiTurnOutput> {
  return async (input) => {
    const program = Effect.gen(function* () {
      const workspaceDir = join(
        deps.stateDir,
        "team-workspaces",
        safeChannelWorkspaceFolder(input.channel.id),
      );
      mkdirSync(workspaceDir, { recursive: true });

      const threadId = ThreadId.make(teamThreadIdForChannel(input.channel.id));
      deps.store.setChannelLinkedThread(input.channel.id, threadId);

      const commandId = CommandId.make(`xtwork-team:${input.channel.id}:${input.triggerMessage.id}`);
      const messageId = MessageId.make(`xtwork-team-msg:${input.triggerMessage.id}`);
      const authorRole =
        input.triggerMessage.author.memberId === TEAM_ORGANIZER_ID ? "organizer" : "member";
      const promptText = buildTeamAiPromptEnvelope({
        channelName: input.channel.name,
        authorName: input.triggerMessage.author.name,
        authorRole,
        text: input.triggerMessage.text,
        quote: input.triggerMessage.quote,
      });

      const existingShell = yield* deps.orchestrator.getThreadShell(threadId);
      const modelSelection = yield* resolveServerModelSelection({
        requireBuiltInPi: true,
        allowAuthenticatedCompanyFallback: true,
        allowUnverifiedFallbackWithoutRegistry: true,
        targetThreadId: threadId,
        targetThreadModelSelection:
          existingShell &&
          (existingShell.deletedAt === null || existingShell.deletedAt === undefined) &&
          (existingShell.archivedAt === null || existingShell.archivedAt === undefined)
            ? existingShell.modelSelection
            : undefined,
        orchestrator: deps.orchestrator,
        projects: deps.projects,
        serverSettings: deps.serverSettings,
        providerRegistry: deps.providerRegistry,
      });
      if (modelSelection === null) {
        return yield* new TeamServiceError({
          status: 400,
          message: NO_BUILT_IN_MODEL_ERROR_MESSAGE,
          code: NO_AVAILABLE_MODEL_ERROR_CODE,
        });
      }

      const dispatchResult = yield* (existingShell === null
        ? Effect.gen(function* () {
            const { projectId } = yield* deps.projects.ensureScratchProject;
            return yield* deps.orchestrator.dispatch({
              type: "thread.create",
              commandId,
              threadId,
              projectId,
              title: `Team · #${input.channel.name}`,
              modelSelection,
              worktreePath: workspaceDir,
              branch: null,
              runtimeMode: "approval-required",
              interactionMode: "default",
              createdBy: "user",
              creationSource: "server",
              initialMessage: { messageId, text: promptText, attachments: [] },
            });
          })
        : deps.orchestrator.dispatch({
            type: "message.dispatch",
            createdBy: "user",
            creationSource: "server",
            commandId,
            threadId,
            messageId,
            text: promptText,
            attachments: [],
            modelSelection,
            dispatchMode: { type: "queue_after_active" },
          }));

      const createdEvent = dispatchResult.storedEvents.find(
        ({ event }) => event.type === "run.created",
      )?.event;
      let runId = createdEvent?.type === "run.created" ? createdEvent.payload.id : undefined;

      const assistantMessageId = `tm_${randomBytes(10).toString("hex")}`;
      const deadline = Date.now() + AI_TURN_TIMEOUT_MS;
      let lastEmittedText = "";

      while (Date.now() < deadline) {
        if (runId === undefined) {
          const { messages } = yield* deps.orchestrator.getThreadRecords(threadId, ["messages"], {
            messageIds: [messageId],
          });
          runId = messages[0]?.runId ?? undefined;
        }
        const records = yield* deps.orchestrator.getThreadRecords(threadId, ["runs", "messages"], {
          runIds: runId === undefined ? [] : [runId],
          messageRunIds: runId === undefined ? [] : [runId],
          messageRoles: ["assistant"],
        });
        const run = records.runs.find((candidate) => candidate.id === runId);

        if (run) {
          runId = run.id;
          const text = records.messages
            .filter((msg) => msg.runId === run.id && msg.role === "assistant")
            .map((msg) => msg.text)
            .filter(Boolean)
            .join("\n\n");

          if (text.length > 0 && text !== lastEmittedText) {
            lastEmittedText = text;
            input.emitDelta(text, assistantMessageId, false);
          }

          if (TERMINAL_RUN_STATUSES.has(run.status)) {
            return {
              text: text || lastEmittedText,
              messageId: assistantMessageId,
            };
          }
        }

        yield* Effect.sleep(Duration.millis(AI_POLL_INTERVAL_MS));
      }

      return {
        text: lastEmittedText,
        messageId: assistantMessageId,
      };
    });

    return await Effect.runPromise(program);
  };
}

export function makeTeamService(options: MakeTeamServiceOptions): TeamService {
  const store = new TeamStore(options.stateDir);
  const filesDir = join(options.stateDir, "team-files");
  const listeners = new Set<(event: TeamWireEvent) => void>();

  let draft: TeamDraft | null = null;
  let relayClient: TeamRelayClient | null = null;
  let hostError: string | null = null;

  const emitLocal = (event: TeamWireEvent): void => {
    const desktopEvent = rewriteWireEventForDesktop(event);
    for (const listener of [...listeners]) {
      try {
        listener(desktopEvent);
      } catch {}
    }
  };

  const askAiHandler =
    options.onAskAi ??
    (options.orchestrator && options.projects
      ? buildOrchestratorAiAdapter({
          stateDir: options.stateDir,
          store,
          orchestrator: options.orchestrator,
          projects: options.projects,
          serverSettings: options.serverSettings,
          providerRegistry: options.providerRegistry,
        })
      : undefined);

  const host = new TeamHost({
    store,
    filesDir,
    port: options.defaultPort,
    bindHost: options.bindHost,
    onAskAi: askAiHandler,
    onEvent: (event) => {
      emitLocal(event);
    },
  });

  const client = new TeamClient({
    store,
    fetchFn: options.clientFetchFn,
    WebSocketCtor: options.clientWebSocketCtor,
    onEvent: (event) => {
      emitLocal(event);
    },
    onStatusChange: () => {
      emitStatusEvent();
    },
  });

  const getRelayStatus = (): TeamRelayStatus => {
    if (relayClient) {
      return relayClient.getStatus();
    }
    const config = store.getHostConfig();
    const publicUrl =
      config.relayEnabled && config.relayCode
        ? `${config.relayUrl}/c/${config.relayCode}`
        : null;
    return {
      enabled: config.relayEnabled,
      serverUrl: config.relayUrl || DEFAULT_TEAM_RELAY_URL,
      publicUrl,
      state: "idle",
      lastError: null,
      connectedAt: null,
      hasToken: Boolean(config.relayToken),
    };
  };

  const resolveMode = (): TeamMode => {
    const config = store.getHostConfig();
    if (host.isRunning() || config.enabled) {
      return "host";
    }
    if (store.getMembership() !== null) {
      return "member";
    }
    return "none";
  };

  const buildHostStatus = (): TeamHostStatus => {
    const config = store.getHostConfig();
    const connectedMemberIds = host.getConnectedMemberIds();
    const members = store.listMembers();
    const channels = store.listChannels(host.getGeneratingChannelIds());
    return {
      running: host.isRunning(),
      hostError,
      port: host.getPort(),
      teamName: config.teamName,
      hostName: config.hostName,
      hostAvatar: config.avatarHash,
      lanUrls: host.getLanUrls(),
      connectedMemberIds,
      memberCount: members.filter((m) => m.status === "active").length,
      channelCount: channels.length,
      relay: getRelayStatus(),
    };
  };

  const getStatus = (): TeamStatusResponse => {
    const mode = resolveMode();
    const hostStatus = mode === "host" ? buildHostStatus() : null;
    const clientStatus: TeamClientStatus | null = mode === "member" ? client.getStatus() : null;
    const policy = mode === "host" ? store.getPolicy() : null;
    return {
      protocolVersion: TEAM_PROTOCOL_VERSION,
      mode,
      host: hostStatus,
      client: clientStatus,
      policy,
      draft,
    };
  };

  const emitStatusEvent = (): void => {
    emitLocal({
      type: "team_status",
      data: getStatus(),
      timestamp: new Date().toISOString(),
    });
  };

  const stopRelayClient = (): void => {
    if (relayClient) {
      relayClient.stop();
      relayClient = null;
    }
  };

  const syncRelayClient = (): void => {
    stopRelayClient();
    const config = store.getHostConfig();
    if (!host.isRunning() || !config.relayEnabled) {
      return;
    }
    const relayCode = store.ensureRelayCode();
    const nextRelay = new TeamRelayClient({
      relayServerUrl: config.relayUrl || DEFAULT_TEAM_RELAY_URL,
      relayCode,
      relayToken: config.relayToken,
      hostKey: config.hostSecret,
      teamName: config.teamName,
      localPort: host.getPort(),
      localHost: "127.0.0.1",
      WebSocketCtor: options.relayWebSocketCtor,
      onStatusChange: () => {
        emitStatusEvent();
      },
    });
    relayClient = nextRelay;
    nextRelay.start();
  };

  const startHost = async (port: number): Promise<void> => {
    try {
      await host.start(port);
      hostError = null;
      syncRelayClient();
    } catch (error) {
      hostError = error instanceof Error ? error.message : String(error);
      emitStatusEvent();
      throw error;
    }
  };

  const enableHost = async (input?: EnableTeamHostInput): Promise<TeamStatusResponse> => {
    if (store.getMembership() !== null) {
      throw new TeamServiceError({
        status: 409,
        message: "Leave the current team before enabling host mode",
        code: "ALREADY_MEMBER",
      });
    }
    if (input?.relayUrl !== undefined && !normalizeRelayServerUrl(input.relayUrl)) {
      throw new TeamServiceError({
        status: 400,
        message: "Invalid relay server URL",
        code: "INVALID_RELAY_URL",
      });
    }
    try {
      const updated = store.updateHostConfig({
        enabled: true,
        ...(input?.port !== undefined ? { port: input.port } : {}),
        ...(input?.teamName !== undefined ? { teamName: input.teamName } : {}),
        ...(input?.hostName !== undefined ? { hostName: input.hostName } : {}),
        ...(input?.email !== undefined ? { emailLocalOnly: input.email } : {}),
        ...(input?.relayEnabled !== undefined ? { relayEnabled: input.relayEnabled } : {}),
        ...(input?.relayUrl !== undefined ? { relayUrl: input.relayUrl } : {}),
        ...(input?.relayToken !== undefined ? { relayToken: input.relayToken } : {}),
      });
      if (updated.relayEnabled) {
        store.ensureRelayCode();
      }
      store.ensureDefaultChannel();
      const targetPort = input?.port ?? options.defaultPort ?? updated.port;
      await startHost(targetPort);
      emitStatusEvent();
      return getStatus();
    } catch (error) {
      throw wrapServiceError(error, 500);
    }
  };

  const disableHost = async (): Promise<TeamStatusResponse> => {
    stopRelayClient();
    await host.stop();
    store.updateHostConfig({ enabled: false });
    emitStatusEvent();
    return getStatus();
  };

  const configureRelay = async (input: ConfigureTeamRelayInput): Promise<TeamStatusResponse> => {
    if (resolveMode() !== "host") {
      throw new TeamServiceError({
        status: 409,
        message: "Host mode must be enabled before configuring relay",
        code: "HOST_NOT_ENABLED",
      });
    }
    if (input.serverUrl !== undefined && !normalizeRelayServerUrl(input.serverUrl)) {
      throw new TeamServiceError({
        status: 400,
        message: "Invalid relay server URL",
        code: "INVALID_RELAY_URL",
      });
    }
    const updated = store.updateHostConfig({
      ...(input.enabled !== undefined ? { relayEnabled: input.enabled } : {}),
      ...(input.serverUrl !== undefined ? { relayUrl: input.serverUrl } : {}),
      ...(input.relayToken !== undefined ? { relayToken: input.relayToken } : {}),
    });
    if (input.regenerateCode === true) {
      store.regenerateRelayCode();
    } else if (updated.relayEnabled) {
      store.ensureRelayCode();
    }
    syncRelayClient();
    emitStatusEvent();
    return getStatus();
  };

  const createInvite = (input?: CreateTeamInviteInput): TeamInviteCreated => {
    if (resolveMode() !== "host" || !host.isRunning()) {
      throw new TeamServiceError({
        status: 409,
        message: "Host mode must be running to create invites",
        code: "HOST_NOT_RUNNING",
      });
    }
    const resolvedTtlMs =
      input?.ttlMs !== undefined
        ? input.ttlMs
        : input?.ttlHours !== undefined && Number.isFinite(input.ttlHours) && input.ttlHours > 0
          ? input.ttlHours * 60 * 60 * 1000
          : undefined;
    const { record, code } = store.createInvite({
      name: input?.name,
      ttlMs: resolvedTtlMs,
    });
    const lanUrls = host.getLanUrls();
    const relay = getRelayStatus();
    const relayUrl = relay.enabled ? relay.publicUrl : null;
    const link = buildTeamInviteLink({ code, lanUrls, relayUrl });
    return {
      id: record.id,
      code,
      expiresAt: record.expiresAt,
      lanUrls,
      relayUrl,
      link,
    };
  };

  const listInvites = (): ReadonlyArray<TeamInviteRecord> => {
    if (resolveMode() !== "host") {
      throw new TeamServiceError({
        status: 409,
        message: "Host mode is not enabled",
        code: "HOST_NOT_ENABLED",
      });
    }
    return store.listInvites();
  };

  const deleteInvite = (id: string): boolean => {
    if (resolveMode() !== "host") {
      throw new TeamServiceError({
        status: 409,
        message: "Host mode is not enabled",
        code: "HOST_NOT_ENABLED",
      });
    }
    return store.deleteInvite(id);
  };

  const getMembers = async (): Promise<TeamMembersView> => {
    const mode = resolveMode();
    if (mode === "host") {
      return host.getMembersView();
    }
    if (mode === "member") {
      try {
        return await client.getMembers();
      } catch (error) {
        throw wrapServiceError(error, 503);
      }
    }
    throw new TeamServiceError({
      status: 409,
      message: "Team mode is not active",
      code: "TEAM_INACTIVE",
    });
  };

  const revokeMember = (memberId: string): TeamMember => {
    if (resolveMode() !== "host") {
      throw new TeamServiceError({
        status: 409,
        message: "Only host can revoke members",
        code: "HOST_ONLY",
      });
    }
    const revoked = store.revokeMember(memberId);
    if (!revoked) {
      throw new TeamServiceError({
        status: 404,
        message: "Member not found",
        code: "MEMBER_NOT_FOUND",
      });
    }
    host.disconnectMember(memberId, 4001, "Membership revoked");
    emitStatusEvent();
    return revoked;
  };

  const getPolicy = async (): Promise<TeamPolicy> => {
    const mode = resolveMode();
    if (mode === "host") {
      return store.getPolicy();
    }
    if (mode === "member") {
      try {
        return await client.getPolicy();
      } catch (error) {
        throw wrapServiceError(error, 503);
      }
    }
    throw new TeamServiceError({
      status: 409,
      message: "Team mode is not active",
      code: "TEAM_INACTIVE",
    });
  };

  const updatePolicy = (patch: Partial<TeamPolicy>): TeamPolicy => {
    if (resolveMode() !== "host") {
      throw new TeamServiceError({
        status: 409,
        message: "Only host can update AI policy",
        code: "HOST_ONLY",
      });
    }
    const next = store.updatePolicy(patch);
    host.notifyPolicyChanged(next);
    emitStatusEvent();
    return next;
  };

  const joinTeam = async (input: JoinTeamInput): Promise<TeamStatusResponse> => {
    if (host.isRunning() || store.getHostConfig().enabled) {
      throw new TeamServiceError({
        status: 409,
        message: "Disable host mode before joining another team",
        code: "HOST_ACTIVE",
      });
    }
    try {
      await client.join(input.inviteLink, input.name, input.email);
      emitStatusEvent();
      return getStatus();
    } catch (error) {
      throw wrapServiceError(error, 400);
    }
  };

  const leaveTeam = async (): Promise<TeamStatusResponse> => {
    client.leave();
    draft = null;
    emitStatusEvent();
    return getStatus();
  };

  const updateProfile = async (input: UpdateTeamProfileInput): Promise<TeamStatusResponse> => {
    const mode = resolveMode();
    if (mode === "host") {
      store.updateHostConfig({
        ...(input.name !== undefined ? { hostName: input.name } : {}),
        ...(input.teamName !== undefined ? { teamName: input.teamName } : {}),
        ...(input.email !== undefined ? { emailLocalOnly: input.email } : {}),
      });
      host.notifyMembersChanged();
      emitStatusEvent();
      return getStatus();
    }
    if (mode === "member") {
      try {
        await client.updateProfile({
          ...(input.name !== undefined ? { name: input.name } : {}),
          ...(input.email !== undefined ? { email: input.email } : {}),
        });
        emitStatusEvent();
        return getStatus();
      } catch (error) {
        throw wrapServiceError(error, 503);
      }
    }
    if (input.email !== undefined) {
      store.updateHostConfig({
        emailLocalOnly: input.email,
        avatarHash: hashEmailForGravatar(input.email),
      });
    }
    if (input.name !== undefined || input.teamName !== undefined) {
      store.updateHostConfig({
        ...(input.name !== undefined ? { hostName: input.name } : {}),
        ...(input.teamName !== undefined ? { teamName: input.teamName } : {}),
      });
    }
    emitStatusEvent();
    return getStatus();
  };

  const listChannels = async () => {
    const mode = resolveMode();
    if (mode === "host") {
      return {
        channels: store.listChannels(host.getGeneratingChannelIds()),
        offlineCached: false,
      };
    }
    if (mode === "member") {
      try {
        return await client.getChannels();
      } catch (error) {
        throw wrapServiceError(error, 503);
      }
    }
    return { channels: [], offlineCached: false };
  };

  const createChannel = (input: {
    readonly name: string;
    readonly kind?: TeamChannelKind | undefined;
  }): TeamChannel => {
    if (resolveMode() !== "host") {
      throw new TeamServiceError({
        status: 409,
        message: "Only host can create channels",
        code: "HOST_ONLY",
      });
    }
    const trimmed = input.name.trim();
    if (trimmed.length === 0 || trimmed.length > 64) {
      throw new TeamServiceError({
        status: 400,
        message: "Channel name must be 1 to 64 characters",
        code: "INVALID_CHANNEL_NAME",
      });
    }
    const channel = store.createChannel({ name: trimmed, kind: input.kind });
    host.notifyChannelsChanged();
    emitStatusEvent();
    return channel;
  };

  const getMessages = async (
    channelId: string,
    queryOptions?: { readonly afterSeq?: number | undefined; readonly limit?: number | undefined },
  ) => {
    const mode = resolveMode();
    if (mode === "host") {
      const channel = store.getChannel(channelId, host.getGeneratingChannelIds());
      if (!channel) {
        throw new TeamServiceError({
          status: 404,
          message: "Channel not found",
          code: "CHANNEL_NOT_FOUND",
        });
      }
      return {
        channelId,
        messages: store.listMessages(channelId, queryOptions).map(rewriteMessageFileUrlsForDesktop),
        offlineCached: false,
      };
    }
    if (mode === "member") {
      try {
        const res = await client.getMessages(channelId, queryOptions);
        return {
          ...res,
          messages: res.messages.map(rewriteMessageFileUrlsForDesktop),
        };
      } catch (error) {
        throw wrapServiceError(error, 503);
      }
    }
    throw new TeamServiceError({
      status: 409,
      message: "Team mode is not active",
      code: "TEAM_INACTIVE",
    });
  };

  const submitMessage = async (
    channelId: string,
    input: TeamSubmitMessageInput,
  ): Promise<TeamSubmitResult> => {
    const mode = resolveMode();
    if (mode === "host") {
      try {
        const res = host.submitAsOrganizer(channelId, input);
        return { ...res, message: rewriteMessageFileUrlsForDesktop(res.message) };
      } catch (error) {
        throw wrapServiceError(error, 400);
      }
    }
    if (mode === "member") {
      try {
        const res = await client.submit(channelId, input);
        return { ...res, message: rewriteMessageFileUrlsForDesktop(res.message) };
      } catch (error) {
        throw wrapServiceError(error, 503);
      }
    }
    throw new TeamServiceError({
      status: 409,
      message: "Team mode is not active",
      code: "TEAM_INACTIVE",
    });
  };

  const searchMessages = async (
    query: string,
    searchOptions?: { readonly channelId?: string | undefined; readonly limit?: number | undefined },
  ) => {
    const mode = resolveMode();
    const attachChannelNames = (
      msgs: ReadonlyArray<TeamMessage>,
      channels: ReadonlyArray<TeamChannel>,
    ): ReadonlyArray<TeamSearchMessageResult> => {
      const names = new Map(channels.map((ch) => [ch.id, ch.name]));
      return msgs.map((msg) => ({
        ...rewriteMessageFileUrlsForDesktop(msg),
        channelName: names.get(msg.channelId) ?? msg.channelId,
      }));
    };
    if (mode === "host") {
      const raw = store.searchMessages(query, searchOptions);
      const results = attachChannelNames(raw, store.listChannels(host.getGeneratingChannelIds()));
      return {
        query,
        results,
        messages: results,
        offlineCached: false,
      };
    }
    if (mode === "member") {
      try {
        const res = await client.searchMessages(query, searchOptions);
        const channelsRes = await client.getChannels().catch(() => ({
          channels: store.listCachedChannels(),
          offlineCached: true,
        }));
        const results = attachChannelNames(res.messages, channelsRes.channels);
        return {
          query: res.query,
          results,
          messages: results,
          offlineCached: res.offlineCached,
        };
      } catch (error) {
        throw wrapServiceError(error, 503);
      }
    }
    return { query, results: [], messages: [], offlineCached: false };
  };

  const readFile = async (
    name: string,
  ): Promise<{ readonly bytes: Buffer; readonly mimeType: string }> => {
    const mode = resolveMode();
    if (mode === "host") {
      const file = host.readStoredFile(name);
      if (!file) {
        throw new TeamServiceError({
          status: 404,
          message: "File not found",
          code: "FILE_NOT_FOUND",
        });
      }
      return file;
    }
    if (mode === "member") {
      try {
        return await client.fetchFile(name);
      } catch (error) {
        throw wrapServiceError(error, 404);
      }
    }
    throw new TeamServiceError({
      status: 404,
      message: "File not found",
      code: "FILE_NOT_FOUND",
    });
  };

  const setDraft = (input: SetTeamDraftInput): TeamDraft => {
    const channelId = input.channelId.trim();
    if (channelId.length === 0) {
      throw new TeamServiceError({
        status: 400,
        message: "Draft channelId is required",
        code: "INVALID_DRAFT",
      });
    }
    draft = {
      channelId,
      text: input.text,
      replyToId: input.replyToId ?? null,
      createdAt: new Date().toISOString(),
    };
    emitLocal({
      type: "team_draft",
      data: draft,
      timestamp: new Date().toISOString(),
    });
    return draft;
  };

  const clearDraft = (): void => {
    draft = null;
    emitLocal({
      type: "team_draft",
      data: null,
      timestamp: new Date().toISOString(),
    });
  };

  const getDraft = (): TeamDraft | null => draft;

  const subscribe = (listener: (event: TeamWireEvent) => void): (() => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };

  const startFromPersistedState = async (): Promise<void> => {
    const config = store.getHostConfig();
    if (config.enabled) {
      try {
        store.ensureDefaultChannel();
        await startHost(options.defaultPort ?? config.port);
      } catch {}
      return;
    }
    if (store.getMembership() !== null) {
      void client.connect().catch(() => undefined);
    }
  };

  const close = async (): Promise<void> => {
    stopRelayClient();
    client.close();
    await host.stop();
    listeners.clear();
    store.close();
  };

  return {
    getStatus,
    enableHost,
    disableHost,
    configureRelay,
    createInvite,
    listInvites,
    deleteInvite,
    getMembers,
    revokeMember,
    getPolicy,
    updatePolicy,
    joinTeam,
    leaveTeam,
    updateProfile,
    listChannels,
    createChannel,
    getMessages,
    submitMessage,
    searchMessages,
    readFile,
    setDraft,
    clearDraft,
    getDraft,
    subscribe,
    startFromPersistedState,
    close,
  };
}

export const layer = Layer.effect(
  XtworkTeam,
  Effect.gen(function* () {
    const configOpt = yield* Effect.serviceOption(ServerConfig);
    const orchestratorOpt = yield* Effect.serviceOption(OrchestratorV2);
    const projectsOpt = yield* Effect.serviceOption(ManagedProjectFolders);
    const settingsOpt = yield* Effect.serviceOption(ServerSettingsService);
    const providerRegistryOpt = yield* Effect.serviceOption(ProviderRegistry);

    const stateDir = Option.isSome(configOpt) ? configOpt.value.stateDir : process.cwd();

    const service = yield* Effect.acquireRelease(
      Effect.sync(() =>
        makeTeamService({
          stateDir,
          orchestrator: Option.getOrUndefined(orchestratorOpt),
          projects: Option.getOrUndefined(projectsOpt),
          serverSettings: Option.getOrUndefined(settingsOpt),
          providerRegistry: Option.getOrUndefined(providerRegistryOpt),
        }),
      ),
      (instance) => Effect.promise(() => instance.close()),
    );

    yield* Effect.promise(() => service.startFromPersistedState());
    return service;
  }),
);
