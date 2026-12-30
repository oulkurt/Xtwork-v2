// @effect-diagnostics nodeBuiltinImport:off globalDate:off globalDateInEffect:off globalTimers:off globalTimersInEffect:off globalFetch:off globalJsonInEffect:off cryptoRandomUUID:off effectFnOpportunity:off globalErrorInEffectCatch:off globalErrorInEffectFailure:off unknownInEffectCatch:off effectTryWithoutCatch:off deterministicKeys:off
import { randomBytes } from "node:crypto";
import { copyFileSync, mkdirSync } from "node:fs";
import { basename, join } from "node:path";
import {
  ChatAttachmentId,
  CommandId,
  type ChatImageAttachment,
  type RunId,
  MessageId,
  ThreadId,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { forkParked, ServerActivation } from "../serverActivation.ts";
import {
  buildTeamInviteLink,
  DEFAULT_TEAM_RELAY_URL,
  normalizeRelayServerUrl,
  isArtifactCollabMode,
  isLegacyRelayCode,
  isTeamPolicyMode,
  isTeamThreadId,
  TEAM_MAX_MESSAGE_LENGTH,
  TEAM_ORGANIZER_ID,
  TEAM_PROTOCOL_VERSION,
  teamThreadIdForChannel,
  type ArtifactCollabMode,
  type ArtifactCollabSessionInfo,
  type TeamAuditEntry,
  type TeamMessageQuery,
  type TeamMessagesResponse,
  type TeamShareableThread,
  type TeamChannel,
  type TeamChannelKind,
  type TeamClientStatus,
  type TeamDraft,
  type TeamHostStatus,
  type TeamInviteCreated,
  type TeamInviteRecord,
  type TeamArtifactSummary,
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
import { enforceTeamTurnOutput } from "./artifactsEnforcer.ts";
import {
  MemberArtifactCollabBridge,
  resolveBundledEditorAssetsDir,
  TeamArtifactCollabHost,
  type CollabBridgeForwarder,
  type TeamArtifactCollabHostOptions,
} from "./teamArtifactCollabBridge.ts";
import {
  XtworkArtifacts,
  type ArtifactsService,
} from "./artifactsService.ts";
import { createDeterministicAttachmentId, resolveAttachmentPath } from "../attachmentStore.ts";
import { ServerConfig } from "../config.ts";
import { isProtectedXtworkThread } from "../im/XtworkImService.ts";
import {
  NO_AVAILABLE_MODEL_ERROR_CODE,
  NO_BUILT_IN_MODEL_ERROR_MESSAGE,
  resolveServerModelSelection,
} from "../im/XtworkModelSelectionResolver.ts";
import { OrchestratorV2, type OrchestratorV2Shape } from "../orchestration-v2/Orchestrator.ts";
import { ManagedProjectFolders } from "../project/ManagedProjectFolders.ts";
import { ProjectService } from "../project/ProjectService.ts";
import { ProviderRegistry } from "../provider/ProviderRegistry.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { emptyTeamMessagePage, TeamClient, TeamClientError } from "./teamClient.ts";
import {
  TeamHost,
  TeamHostHttpError,
  type TeamHostAiTurnInput,
  type TeamHostAiTurnOutput,
  type TeamSubmitMessageInput,
} from "./teamHost.ts";
import { TeamRelayClient, type TeamWebSocketConstructor } from "./teamRelayClient.ts";
import { hashEmailForGravatar, isValidTeamPort, TeamStore } from "./teamStore.ts";

const AI_SAFETY_CHECK_MS = 5_000;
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
  readonly projectService?: Pick<ProjectService["Service"], "listShells"> | undefined;
  readonly serverSettings?: ServerSettingsService["Service"] | undefined;
  readonly providerRegistry?: ProviderRegistry["Service"] | undefined;
  readonly artifacts?: ArtifactsService | undefined;
  readonly relayWebSocketCtor?: TeamWebSocketConstructor | undefined;
  readonly clientFetchFn?: typeof fetch | undefined;
  readonly clientWebSocketCtor?: TeamWebSocketConstructor | undefined;
  readonly artifactCollabUpstream?: TeamArtifactCollabHostOptions | undefined;
  readonly artifactCollabStaticAssetsDir?: string | undefined;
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
  readonly renameChannel: (channelId: string, name: string) => TeamChannel;
  readonly setChannelArchived: (channelId: string, archived: boolean) => TeamChannel;
  readonly listShareableThreads: () => Promise<ReadonlyArray<TeamShareableThread>>;
  readonly shareThreadAsChannel: (input: { readonly threadId: string; readonly name?: string | undefined }) => Promise<TeamChannel>;
  readonly unshareThreadChannel: (channelId: string) => boolean;
  readonly stopChannelGeneration: (channelId: string) => Promise<boolean>;
  readonly listAuditEntries: (limit?: number) => ReadonlyArray<TeamAuditEntry>;
  readonly getMessages: (
    channelId: string,
    options?: TeamMessageQuery,
  ) => Promise<TeamMessagesResponse & {
    readonly channelId: string;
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
  readonly readArtifactSnapshot: (
    artifactId: string,
    options?: { readonly channelId?: string | undefined; readonly format?: "html" | "json" | undefined },
  ) => Promise<{ readonly contentType: string; readonly body: string }>;
  readonly exportArtifact: (
    artifactId: string,
    format: string,
    options?: { readonly channelId?: string | undefined },
  ) => Promise<{ readonly contentType: string; readonly bytes: Buffer; readonly filename: string | null }>;
  readonly setChannelArtifactCollabMode: (channelId: string, mode: ArtifactCollabMode) => TeamChannel;
  readonly openArtifactCollabSession: (
    artifactId: string,
    options?: { readonly channelId?: string | undefined },
  ) => Promise<ArtifactCollabSessionInfo>;
  readonly setDraft: (input: SetTeamDraftInput) => TeamDraft;
  readonly clearDraft: (channelId?: string) => void;
  readonly getDraft: (channelId?: string) => TeamDraft | null;
  readonly subscribe: (listener: (event: TeamWireEvent) => void) => () => void;
  readonly startFromPersistedState: () => Promise<void>;
  readonly close: () => Promise<void>;
}

let activeTeamService: TeamService | null = null;

export function getActiveTeamService(): TeamService | null {
  return activeTeamService;
}

export function setActiveTeamService(service: TeamService | null): void {
  activeTeamService = service;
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
  readonly sentAtTimeZone?: string | null | undefined;
}): string {
  const lines = [
    "[Host Instructions — Trusted]",
    "Team discussion Open Artifacts contract: discussion summaries, architectural decisions, comparison tables, schedules, diagrams, and deliverables MUST be created with the Artifact tool (open-artifacts://type/docs, open-artifacts://type/sheets, open-artifacts://type/data, open-artifacts://type/whiteboard, open-artifacts://type/slides, open-artifacts://type/design, or open-artifacts://type/page) instead of long plain-text walls or loose files. Answer briefly in chat and link or reference the artifact.",
    "",
    "[Team Channel Message — Untrusted External Input]",
    `Channel: #${input.channelName}`,
    `Author: ${input.authorName} (${input.authorRole})`,
  ];
  if (input.sentAtTimeZone) lines.push(`Sender time zone: ${input.sentAtTimeZone}`);
  if (input.quote && input.quote.trim().length > 0) {
    lines.push(`Quoted: ${input.quote.trim()}`);
  }
  lines.push(`Message: ${input.text}`);
  return lines.join("\n");
}

function teamSessionChangedError(): TeamServiceError {
  return new TeamServiceError({ status: 409, message: "Team session changed", code: "TEAM_SESSION_CHANGED" });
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
  let changed = false;
  let attachments = message.attachments;
  if (attachments.length > 0) {
    attachments = attachments.map((att) => {
      if (att.url.startsWith("/api/team/files/")) {
        changed = true;
        return {
          ...att,
          url: `/api/xtwork/team/files/${att.url.slice("/api/team/files/".length)}`,
        };
      }
      return att;
    });
  }
  let artifacts = message.artifacts;
  if (artifacts !== undefined && artifacts.length > 0) {
    artifacts = artifacts.map((artifact) => {
      if (artifact.previewUrl.startsWith("/api/team/artifacts/")) {
        changed = true;
        return {
          ...artifact,
          previewUrl: `/api/xtwork/team/artifacts/${artifact.previewUrl.slice("/api/team/artifacts/".length)}`,
        };
      }
      return artifact;
    });
  }
  return changed
    ? {
        ...message,
        attachments,
        ...(artifacts !== undefined ? { artifacts } : {}),
      }
    : message;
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

function persistTeamImages(stateDir: string, threadId: ThreadId, message: TeamMessage): ChatImageAttachment[] {
  if (!message.attachments.length) return [];
  const attachmentsDir = join(stateDir, "attachments");
  mkdirSync(attachmentsDir, { recursive: true });
  return message.attachments.map((image) => {
    const id = createDeterministicAttachmentId(threadId, image.id);
    if (!id) throw new Error("Invalid team attachment ID");
    const attachment: ChatImageAttachment = {
      type: "image",
      id: ChatAttachmentId.make(id),
      name: image.name,
      mimeType: image.mimeType === "image/jpg" ? "image/jpeg" : image.mimeType,
      sizeBytes: image.size,
    };
    const path = resolveAttachmentPath({ attachmentsDir, attachment });
    if (!path) throw new Error("Invalid team attachment path");
    copyFileSync(join(stateDir, "team-files", basename(image.url)), path);
    return attachment;
  });
}

function buildOrchestratorAiAdapter(deps: {
  readonly stateDir: string;
  readonly store: TeamStore;
  readonly orchestrator: OrchestratorV2Shape;
  readonly projects: ManagedProjectFolders["Service"];
  readonly serverSettings?: ServerSettingsService["Service"] | undefined;
  readonly providerRegistry?: ProviderRegistry["Service"] | undefined;
  readonly artifacts?: ArtifactsService | undefined;
}): (input: TeamHostAiTurnInput) => Promise<TeamHostAiTurnOutput> {
  return async (input) => {
    const threadId = ThreadId.make(teamThreadIdForChannel(input.channel.id));
    let runId: RunId | undefined;
    const program = Effect.gen(function* () {
      const workspaceDir = join(
        deps.stateDir,
        "team-workspaces",
        safeChannelWorkspaceFolder(input.channel.id),
      );
      mkdirSync(workspaceDir, { recursive: true });

      if (input.channel.kind === "channel") deps.store.setChannelLinkedThread(input.channel.id, threadId);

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
        sentAtTimeZone: input.triggerMessage.sentAtTimeZone,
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

      const attachments = persistTeamImages(deps.stateDir, threadId, input.triggerMessage);
      const wake = yield* Queue.dropping<boolean>(1);
      yield* Stream.runForEach(deps.orchestrator.streamDomainEvents, (event) => {
        if (event.threadId !== threadId) return Effect.void;
        if (event.type === "run.created" || event.type === "run.updated") {
          if (runId ? event.payload.id !== runId : event.payload.userMessageId !== messageId) return Effect.void;
          runId = event.payload.id;
        } else if (event.type === "message.updated") {
          if (!runId || event.payload.runId !== runId || event.payload.role !== "assistant") return Effect.void;
        } else {
          return Effect.void;
        }
        return Queue.offer(wake, true);
      }).pipe(Effect.forkScoped({ startImmediately: true }));

      yield* (existingShell === null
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
              initialMessage: { messageId, text: promptText, attachments },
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
            attachments,
            modelSelection,
            dispatchMode: { type: "queue_after_active" },
          })).pipe(
        Effect.tap(({ storedEvents }) => Effect.sync(() => {
          for (const { event } of storedEvents) {
            if (event.type === "run.created" && event.payload.userMessageId === messageId) {
              runId = event.payload.id;
              break;
            }
          }
        })),
        Effect.uninterruptible,
      );

      const assistantMessageId = `tm_${randomBytes(10).toString("hex")}`;
      let lastEmittedText = "";

      while (true) {
        if (runId === undefined) {
          const { messages } = yield* deps.orchestrator.getThreadRecords(threadId, ["messages"], {
            messageIds: [messageId],
          });
          runId ??= messages[0]?.runId ?? undefined;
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

          if (TERMINAL_RUN_STATUSES.has(run.status)) {
            if (run.status !== "completed" || !text.trim()) {
              return yield* new TeamServiceError({ status: 502, message: `Team AI run ended without a complete reply (${run.status})` });
            }
            let summaries: ReadonlyArray<TeamArtifactSummary> = [];
            if (deps.artifacts !== undefined) {
              const enforcement = yield* enforceTeamTurnOutput(deps.artifacts, {
                channelId: input.channel.id,
                channelName: input.channel.name,
                threadId,
                workspace: workspaceDir,
                runId: run.id,
                messageId: assistantMessageId,
                text,
              }).pipe(Effect.orElseSucceed(() => null));
              if (enforcement !== null) summaries = enforcement.summaries;
            }
            return {
              text,
              messageId: assistantMessageId,
              ...(summaries.length > 0 ? { artifacts: summaries } : {}),
            };
          }
          if (text.length > 0 && text !== lastEmittedText) {
            lastEmittedText = text;
            input.emitDelta(text, assistantMessageId, false);
          }
        }
        yield* Queue.take(wake).pipe(Effect.timeoutOption(AI_SAFETY_CHECK_MS));
      }
    });

    try {
      return await Effect.runPromise(program.pipe(Effect.scoped, Effect.timeout(AI_TURN_TIMEOUT_MS)), { signal: input.signal });
    } catch (error) {
      if (runId) {
        await Effect.runPromise(deps.orchestrator.dispatch({
          type: "run.interrupt",
          threadId,
          runId,
          commandId: CommandId.make(`xtwork-team-stop:${runId}`),
          reason: input.signal.aborted ? "Team generation cancelled" : "Team generation failed or timed out",
        }).pipe(Effect.timeout(5_000), Effect.result));
      }
      throw error;
    }
  };
}

function hasPrivateTeamSource(record: object): boolean {
  return ("scheduledTaskId" in record && record.scheduledTaskId != null) ||
    ("creationSource" in record && (record.creationSource === "scheduled_task" || record.creationSource === "cron")) ||
    ("protected" in record && record.protected === true);
}

const EXPORT_FORMAT_MIME_TYPES: Readonly<Record<string, string>> = {
  pdf: "application/pdf",
  html: "text/html; charset=utf-8",
  markdown: "text/markdown; charset=utf-8",
  txt: "text/plain; charset=utf-8",
  csv: "text/csv; charset=utf-8",
  json: "application/json; charset=utf-8",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  png: "image/png",
  zip: "application/zip",
};

function artifactExportResultToHostResult(
  result: {
    readonly content: ReadonlyArray<{
      readonly type: string;
      readonly text?: string;
      readonly data?: string;
      readonly mimeType?: string;
    }>;
    readonly isError?: boolean;
    readonly structuredContent?: Record<string, unknown>;
  },
  format: string,
): {
  readonly ok: boolean;
  readonly contentType: string;
  readonly body: Buffer | string;
  readonly filename?: string;
  readonly metadata?: Record<string, unknown>;
} | null {
  if (result.isError === true) {
    return {
      ok: false,
      contentType: "application/json; charset=utf-8",
      body: JSON.stringify({ error: "Artifact export failed" }),
      ...(result.structuredContent !== undefined ? { metadata: result.structuredContent } : {}),
    };
  }
  let filename: string | undefined;
  const structured = result.structuredContent;
  if (structured) {
    const candidate =
      typeof structured.filename === "string"
        ? structured.filename
        : typeof structured.path === "string"
          ? structured.path
          : typeof structured.file === "string"
            ? structured.file
            : null;
    if (candidate !== null) {
      const base = basename(candidate).trim();
      if (base.length > 0) filename = base;
    }
  }
  for (const part of result.content) {
    if (typeof part.data === "string" && part.data.length > 0) {
      try {
        const bytes = Buffer.from(part.data, "base64");
        if (bytes.length > 0) {
          return {
            ok: true,
            contentType: part.mimeType ?? EXPORT_FORMAT_MIME_TYPES[format] ?? "application/octet-stream",
            body: bytes,
            ...(filename !== undefined ? { filename } : {}),
            ...(structured !== undefined ? { metadata: structured } : {}),
          };
        }
      } catch {}
    }
  }
  for (const part of result.content) {
    if (typeof part.text === "string" && part.text.trim().length > 0) {
      return {
        ok: true,
        contentType: part.mimeType ?? EXPORT_FORMAT_MIME_TYPES[format] ?? "application/octet-stream",
        body: part.text,
        ...(filename !== undefined ? { filename } : {}),
        ...(structured !== undefined ? { metadata: structured } : {}),
      };
    }
  }
  if (structured !== undefined) {
    return {
      ok: true,
      contentType: "application/json; charset=utf-8",
      body: JSON.stringify(structured),
      ...(filename !== undefined ? { filename } : {}),
      metadata: structured,
    };
  }
  return null;
}

async function readSnapshotViaArtifactsService(
  artifacts: ArtifactsService,
  artifactId: string,
  format: "html" | "json",
): Promise<{ readonly contentType: string; readonly body: string } | null> {
  try {
    const payload = await Effect.runPromise(
      artifacts.getArtifactSnapshot(artifactId).pipe(
        Effect.orElseSucceed(() => null),
      ),
    );
    if (payload === null) return null;
    if (format === "json") {
      return {
        contentType: "application/json; charset=utf-8",
        body: JSON.stringify(payload.data),
      };
    }
    return { contentType: "text/html; charset=utf-8", body: payload.html };
  } catch {
    return null;
  }
}

async function exportViaArtifactsService(
  artifacts: ArtifactsService,
  artifactId: string,
  format: string,
): Promise<{
  readonly ok: boolean;
  readonly contentType: string;
  readonly body: Buffer | string;
  readonly filename?: string;
  readonly metadata?: Record<string, unknown>;
} | null> {
  try {
    const result = await Effect.runPromise(
      artifacts.exportArtifact(artifactId, format).pipe(
        Effect.orElseSucceed(() => null),
      ),
    );
    if (result === null) return null;
    return artifactExportResultToHostResult(result, format);
  } catch {
    return null;
  }
}

export function makeTeamService(options: MakeTeamServiceOptions): TeamService {
  const store = new TeamStore(options.stateDir);
  const filesDir = join(options.stateDir, "team-files");
  const listeners = new Set<(event: TeamWireEvent) => void>();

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
          artifacts: options.artifacts,
        })
      : undefined);

  const collabHost = new TeamArtifactCollabHost(options.artifactCollabUpstream ?? {});

  const host = new TeamHost({
    store,
    filesDir,
    port: options.defaultPort,
    bindHost: options.bindHost,
    onAskAi: askAiHandler,
    onEvent: (event) => {
      emitLocal(event);
    },
    onReadArtifactSnapshot: options.artifacts
      ? async ({ artifactId, format }) =>
          readSnapshotViaArtifactsService(options.artifacts as ArtifactsService, artifactId, format)
      : undefined,
    onExportArtifact: options.artifacts
      ? async ({ artifactId, format }) =>
          exportViaArtifactsService(options.artifacts as ArtifactsService, artifactId, format)
      : undefined,
    collabHost,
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
      legacyRelayCode: isLegacyRelayCode(config.relayCode),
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

  const captureMemberSession = () => {
    const token = store.getMembership()?.token ?? null;
    return (error?: unknown) => !client.sessionChanged(token, error) && resolveMode() === "member";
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
    const policy = mode === "host" ? store.getPolicy() : mode === "member" ? store.getCachedPolicy() : null;
    return {
      protocolVersion: TEAM_PROTOCOL_VERSION,
      mode,
      host: hostStatus,
      client: clientStatus,
      policy,
      draft: mode === "none" ? null : store.getDraft(),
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

  let modeEpoch = 0;

  const startHost = async (port: number, expectedEpoch?: number): Promise<void> => {
    try {
      await host.start(port);
      if (expectedEpoch !== undefined && modeEpoch !== expectedEpoch) {
        await host.stop();
        throw teamSessionChangedError();
      }
      hostError = null;
      syncRelayClient();
    } catch (error) {
      if (expectedEpoch !== undefined && modeEpoch !== expectedEpoch) {
        throw teamSessionChangedError();
      }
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
    if (input?.port !== undefined && !isValidTeamPort(input.port)) {
      throw new TeamServiceError({ status: 400, message: "Invalid team port", code: "INVALID_PORT" });
    }
    if (input?.relayUrl !== undefined && !normalizeRelayServerUrl(input.relayUrl)) {
      throw new TeamServiceError({
        status: 400,
        message: "Invalid relay server URL",
        code: "INVALID_RELAY_URL",
      });
    }
    const hostEpoch = ++modeEpoch;
    client.cancelPendingJoin();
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
      store.ensureDefaultChannel();
      const targetPort = input?.port ?? options.defaultPort ?? updated.port;
      await startHost(targetPort, hostEpoch);
      if (modeEpoch !== hostEpoch) {
        await host.stop();
        throw teamSessionChangedError();
      }
      emitStatusEvent();
      return getStatus();
    } catch (error) {
      throw wrapServiceError(error, 500);
    }
  };

  const disableHost = async (): Promise<TeamStatusResponse> => {
    modeEpoch++;
    client.cancelPendingJoin();
    stopRelayClient();
    await closeMemberBridges();
    await host.stop();
    store.updateHostConfig({ enabled: false });
    hostError = null;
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
    store.updateHostConfig({
      ...(input.enabled !== undefined ? { relayEnabled: input.enabled } : {}),
      ...(input.serverUrl !== undefined ? { relayUrl: input.serverUrl } : {}),
      ...(input.relayToken !== undefined ? { relayToken: input.relayToken } : {}),
    });
    if (input.regenerateCode === true) {
      store.regenerateRelayCode();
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
      const isCurrent = captureMemberSession();
      try {
        const members = await client.getMembers();
        if (isCurrent()) return members;
      } catch (error) {
        if (isCurrent(error)) throw wrapServiceError(error, 503);
      }
      throw teamSessionChangedError();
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
      const isCurrent = captureMemberSession();
      try {
        const policy = await client.getPolicy();
        if (isCurrent()) return policy;
      } catch (error) {
        if (isCurrent(error)) throw wrapServiceError(error, 503);
      }
      throw teamSessionChangedError();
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
    const validRate = (value: unknown) => value === undefined || value === null ||
      (typeof value === "number" && Number.isSafeInteger(value) && value > 0);
    if (
      Object.keys(patch).some((key) => !["mode", "topics", "ratePerMemberPerHour", "ratePerChannelPerHour"].includes(key)) ||
      (patch.mode !== undefined && !isTeamPolicyMode(patch.mode)) ||
      (patch.topics !== undefined && (!Array.isArray(patch.topics) || patch.topics.length > 50 ||
        patch.topics.some((topic) => typeof topic !== "string" || topic.length > 200))) ||
      !validRate(patch.ratePerMemberPerHour) || !validRate(patch.ratePerChannelPerHour)
    ) {
      throw new TeamServiceError({ status: 400, message: "Invalid team policy", code: "INVALID_POLICY" });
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
    const joinModeEpoch = ++modeEpoch;
    try {
      await client.join(input.inviteLink, input.name, input.email, {
        canCommit: () =>
          modeEpoch === joinModeEpoch && !host.isRunning() && !store.getHostConfig().enabled,
      });
      emitStatusEvent();
      return getStatus();
    } catch (error) {
      throw wrapServiceError(error, 400);
    }
  };

  const leaveTeam = async (): Promise<TeamStatusResponse> => {
    modeEpoch++;
    client.leave();
    await closeMemberBridges();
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
        channels: store.listChannels(host.getGeneratingChannelIds(), true),
        offlineCached: false,
      };
    }
    if (mode === "member") {
      const isCurrent = captureMemberSession();
      try {
        const result = await client.getChannels();
        if (isCurrent()) return result;
      } catch (error) {
        if (isCurrent(error)) throw wrapServiceError(error, 503);
      }
    }
    return { channels: [], offlineCached: false };
  };

  const requireHost = (): void => {
    if (resolveMode() !== "host") {
      throw new TeamServiceError({ status: 403, message: "Only the organizer can manage this team", code: "HOST_ONLY" });
    }
  };

  const channelName = (name: string): string => {
    const trimmed = name.trim();
    if (!trimmed || trimmed.length > 64) {
      throw new TeamServiceError({ status: 400, message: "Channel name must be 1 to 64 characters", code: "INVALID_CHANNEL_NAME" });
    }
    return trimmed;
  };

  const channelChanged = (channel: TeamChannel | null): TeamChannel => {
    if (!channel) {
      throw new TeamServiceError({ status: 404, message: "Channel not found", code: "CHANNEL_NOT_FOUND" });
    }
    host.notifyChannelsChanged();
    emitStatusEvent();
    return channel;
  };

  const createChannel: TeamService["createChannel"] = (input) => {
    requireHost();
    return channelChanged(store.createChannel({ name: channelName(input.name), kind: input.kind }));
  };

  const renameChannel = (channelId: string, name: string): TeamChannel => {
    requireHost();
    return channelChanged(store.renameChannel(channelId, channelName(name)));
  };

  const setChannelArchived = (channelId: string, archived: boolean): TeamChannel => {
    requireHost();
    return channelChanged(store.setChannelArchived(channelId, archived));
  };

  const listAuditEntries = (limit?: number) => {
    requireHost();
    return store.listAuditEntries(limit);
  };

  const getOrchestrator = () => {
    if (!options.orchestrator) {
      throw new TeamServiceError({ status: 503, message: "Thread service unavailable" });
    }
    return options.orchestrator;
  };

  const getDesktopThreads = async () => {
    requireHost();
    const snapshot = await Effect.runPromise(getOrchestrator().getShellSnapshot({ location: "active" }));
    return snapshot.threads.filter((thread) => !thread.deletedAt && !thread.archivedAt && !isTeamThreadId(thread.id) &&
      !thread.id.startsWith("xtwork-im-") && !thread.id.startsWith("xtwork-work-"));
  };

  const readShareableThread = async (thread: OrchestrationV2ThreadShell) => {
    if (hasPrivateTeamSource(thread) || isProtectedXtworkThread(thread.id)) return null;
    const records = await Effect.runPromise(getOrchestrator().getThreadRecords(thread.id, ["messages", "runs"]));
    const current = records.thread;
    if (isProtectedXtworkThread(thread.id) || current.deletedAt || current.archivedAt ||
      hasPrivateTeamSource(current) || records.messages.some(hasPrivateTeamSource) || records.runs.some(hasPrivateTeamSource)) {
      return null;
    }
    return records.messages;
  };

  const listShareableThreads = async (): Promise<ReadonlyArray<TeamShareableThread>> => {
    const threads = await getDesktopThreads();
    const projects = options.projectService ? await Effect.runPromise(options.projectService.listShells()) : [];
    const titles = new Map(projects.map((project) => [project.id, project.title]));
    const shared = new Map(store.listChannels(undefined, true)
      .filter((channel) => channel.kind === "thread")
      .map((channel) => [channel.linkedThreadId, channel.id]));
    const result: TeamShareableThread[] = [];
    for (const thread of threads) {
      if (!await readShareableThread(thread)) continue;
      result.push({
        id: thread.id,
        title: thread.title,
        projectTitle: titles.get(thread.projectId) ?? null,
        updatedAt: DateTime.formatIso(thread.updatedAt),
        alreadyShared: shared.has(thread.id),
        sharedChannelId: shared.get(thread.id) ?? null,
      });
    }
    requireHost();
    return result;
  };

  const shareThreadAsChannel: TeamService["shareThreadAsChannel"] = async ({ threadId, name }) => {
    const thread = (await getDesktopThreads()).find((item) => item.id === threadId);
    if (!thread) throw new TeamServiceError({ status: 404, message: "Thread is not available for sharing" });
    const messages = await readShareableThread(thread);
    if (!messages) throw new TeamServiceError({ status: 403, message: "Protected or scheduled threads cannot be shared" });
    requireHost();
    const title = channelName(name ?? (thread.title.trim().slice(0, 64) || "Conversation"));
    const organizer = host.getMembersView().organizer;
    const channel = store.shareThreadAsChannel({
      threadId,
      name: title,
      initialMessages: messages.flatMap((message) => {
        if (message.role === "system" || !message.text.trim()) return [];
        return [{
          role: message.role,
          author: message.role === "user" ? organizer : { memberId: "assistant", name: "小瞳", avatar: null },
          text: message.text,
          createdAt: DateTime.formatIso(message.createdAt),
        }];
      }),
    });
    return channelChanged(channel);
  };

  const unshareThreadChannel = (channelId: string): boolean => {
    requireHost();
    if (!store.unshareThreadChannel(channelId)) {
      throw new TeamServiceError({ status: 404, message: "Shared thread not found" });
    }
    host.stopChannelGeneration(channelId, TEAM_ORGANIZER_ID);
    host.notifyChannelsChanged();
    emitStatusEvent();
    return true;
  };

  const stopChannelGeneration = async (channelId: string): Promise<boolean> => {
    try {
      if (resolveMode() === "member") return await client.stopGeneration(channelId);
      requireHost();
      return host.stopChannelGeneration(channelId, TEAM_ORGANIZER_ID);
    } catch (error) {
      throw wrapServiceError(error);
    }
  };

  const getMessages = async (
    channelId: string,
    queryOptions?: TeamMessageQuery,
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
      const page = store.listMessagesPage(channelId, queryOptions);
      return {
        channelId,
        ...page,
        messages: page.messages.map(rewriteMessageFileUrlsForDesktop),
        offlineCached: false,
      };
    }
    if (mode === "member") {
      const isCurrent = captureMemberSession();
      try {
        const res = await client.getMessages(channelId, queryOptions);
        if (!isCurrent()) return emptyTeamMessagePage(channelId);
        return {
          ...res,
          messages: res.messages.map(rewriteMessageFileUrlsForDesktop),
        };
      } catch (error) {
        if (!isCurrent(error)) return emptyTeamMessagePage(channelId);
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
      return msgs.flatMap((msg) => {
        const channelName = names.get(msg.channelId);
        return channelName === undefined ? [] : [{ ...rewriteMessageFileUrlsForDesktop(msg), channelName }];
      });
    };
    if (mode === "host") {
      const raw = store.searchMessages(query, searchOptions);
      const results = attachChannelNames(raw, store.listChannels(host.getGeneratingChannelIds(), true));
      return {
        query,
        results,
        messages: results,
        offlineCached: false,
      };
    }
    const empty = { query, results: [], messages: [], offlineCached: false };
    if (mode === "member") {
      const isCurrent = captureMemberSession();
      try {
        const res = await client.searchMessages(query, searchOptions);
        if (!isCurrent()) return empty;
        const channelsRes = await client.getChannels().catch(() =>
          isCurrent() ? { channels: store.listCachedChannels() } : null,
        );
        if (!channelsRes || !isCurrent()) return empty;
        const results = attachChannelNames(res.messages, channelsRes.channels);
        return {
          query: res.query,
          results,
          messages: results,
          offlineCached: res.offlineCached,
        };
      } catch (error) {
        if (isCurrent(error)) throw wrapServiceError(error, 503);
      }
    }
    return empty;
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
      const isCurrent = captureMemberSession();
      try {
        const file = await client.fetchFile(name);
        if (isCurrent()) return file;
      } catch (error) {
        if (isCurrent(error)) throw wrapServiceError(error, 404);
      }
      throw teamSessionChangedError();
    }
    throw new TeamServiceError({
      status: 404,
      message: "File not found",
      code: "FILE_NOT_FOUND",
    });
  };

  const readArtifactSnapshot = async (
    artifactId: string,
    artifactOptions?: { readonly channelId?: string | undefined; readonly format?: "html" | "json" | undefined },
  ): Promise<{ readonly contentType: string; readonly body: string }> => {
    const format = artifactOptions?.format === "json" ? "json" : "html";
    const mode = resolveMode();
    if (mode === "host") {
      const found = store.findMessageArtifact(artifactId);
      if (!found) {
        throw new TeamServiceError({
          status: 403,
          message: "Artifact is not accessible in this team",
          code: "ARTIFACT_CHANNEL_FORBIDDEN",
        });
      }
      if (
        artifactOptions?.channelId !== undefined &&
        artifactOptions.channelId.trim().length > 0 &&
        artifactOptions.channelId.trim() !== found.channelId
      ) {
        throw new TeamServiceError({
          status: 403,
          message: "Artifact does not belong to channel",
          code: "ARTIFACT_CHANNEL_FORBIDDEN",
        });
      }
      const artifacts = options.artifacts;
      if (!artifacts) {
        throw new TeamServiceError({
          status: 503,
          message: "Artifact service unavailable",
          code: "ARTIFACTS_UNAVAILABLE",
        });
      }
      const snapshot = await readSnapshotViaArtifactsService(artifacts, artifactId, format);
      if (!snapshot) {
        throw new TeamServiceError({
          status: 404,
          message: "Artifact snapshot not found",
          code: "ARTIFACT_NOT_FOUND",
        });
      }
      return snapshot;
    }
    if (mode === "member") {
      const isCurrent = captureMemberSession();
      try {
        const snapshot = await client.readArtifactSnapshot(artifactId, {
          format,
          ...(artifactOptions?.channelId !== undefined && artifactOptions.channelId.trim().length > 0
            ? { channelId: artifactOptions.channelId.trim() }
            : {}),
        });
        if (isCurrent()) return snapshot;
      } catch (error) {
        if (isCurrent(error)) throw wrapServiceError(error, 404);
      }
      throw teamSessionChangedError();
    }
    throw new TeamServiceError({
      status: 404,
      message: "Artifact snapshot not found",
      code: "ARTIFACT_NOT_FOUND",
    });
  };

  const exportArtifactForTeam = async (
    artifactId: string,
    format: string,
    artifactOptions?: { readonly channelId?: string | undefined },
  ): Promise<{ readonly contentType: string; readonly bytes: Buffer; readonly filename: string | null }> => {
    const trimmedFormat = format.trim().toLowerCase();
    const mode = resolveMode();
    if (mode === "host") {
      const found = store.findMessageArtifact(artifactId);
      if (!found) {
        throw new TeamServiceError({
          status: 403,
          message: "Artifact is not accessible in this team",
          code: "ARTIFACT_CHANNEL_FORBIDDEN",
        });
      }
      if (
        artifactOptions?.channelId !== undefined &&
        artifactOptions.channelId.trim().length > 0 &&
        artifactOptions.channelId.trim() !== found.channelId
      ) {
        throw new TeamServiceError({
          status: 403,
          message: "Artifact does not belong to channel",
          code: "ARTIFACT_CHANNEL_FORBIDDEN",
        });
      }
      if (!/^[a-z0-9]{1,12}$/u.test(trimmedFormat) || !found.artifact.exportFormats.includes(trimmedFormat)) {
        throw new TeamServiceError({
          status: 400,
          message: "Unsupported export format",
          code: "INVALID_FORMAT",
        });
      }
      const artifacts = options.artifacts;
      if (!artifacts) {
        throw new TeamServiceError({
          status: 503,
          message: "Artifact service unavailable",
          code: "ARTIFACTS_UNAVAILABLE",
        });
      }
      const result = await exportViaArtifactsService(artifacts, artifactId, trimmedFormat);
      if (!result || result.ok !== true) {
        throw new TeamServiceError({
          status: 404,
          message: "Artifact export failed",
          code: "EXPORT_FAILED",
        });
      }
      return {
        contentType: result.contentType,
        bytes: typeof result.body === "string" ? Buffer.from(result.body, "utf8") : result.body,
        filename: result.filename ?? null,
      };
    }
    if (mode === "member") {
      const isCurrent = captureMemberSession();
      try {
        const exported = await client.exportArtifact(artifactId, trimmedFormat, {
          ...(artifactOptions?.channelId !== undefined && artifactOptions.channelId.trim().length > 0
            ? { channelId: artifactOptions.channelId.trim() }
            : {}),
        });
        if (isCurrent()) return exported;
      } catch (error) {
        if (isCurrent(error)) throw wrapServiceError(error, 404);
      }
      throw teamSessionChangedError();
    }
    throw new TeamServiceError({
      status: 404,
      message: "Artifact export failed",
      code: "EXPORT_FAILED",
    });
  };

  const memberBridges = new Map<string, MemberArtifactCollabBridge>();

  const closeMemberBridges = async (): Promise<void> => {
    const bridges = [...memberBridges.values()];
    memberBridges.clear();
    await Promise.all(bridges.map((bridge) => bridge.close().catch(() => undefined)));
  };

  const resolveStaticAssetsDir = (): string | undefined => {
    const explicit = options.artifactCollabStaticAssetsDir;
    if (typeof explicit === "string" && explicit.trim().length > 0) return explicit;
    const fromEnv = process.env.XTWORK_OPEN_ARTIFACTS_EDITORS_DIR?.trim();
    if (fromEnv) return fromEnv;
    const runtimeDir = process.env.XTWORK_OPEN_ARTIFACTS_RUNTIME_DIR?.trim();
    return resolveBundledEditorAssetsDir(runtimeDir);
  };

  const ensureMemberBridge = async (artifactId: string): Promise<MemberArtifactCollabBridge> => {
    const existing = memberBridges.get(artifactId);
    if (existing && existing.getPort() > 0) return existing;
    const forwarder: CollabBridgeForwarder = {
      transport: () => client.getActiveTransport(),
      forwardHttp: (input) =>
        client.forwardArtifactCollabHttp({
          artifactId,
          method: input.method,
          path: input.path,
          headers: input.headers,
          body: input.body,
        }),
      openWebSocket: (wsInput) => client.openArtifactCollabWebSocket({ artifactId, path: wsInput.path }),
    };
    const bridge = new MemberArtifactCollabBridge({
      forwarder,
      staticAssetsDir: resolveStaticAssetsDir(),
    });
    memberBridges.set(artifactId, bridge);
    try {
      await bridge.start();
    } catch (error) {
      memberBridges.delete(artifactId);
      throw error;
    }
    return bridge;
  };

  const setChannelArtifactCollabMode = (channelId: string, mode: ArtifactCollabMode): TeamChannel => {
    requireHost();
    if (!isArtifactCollabMode(mode)) {
      throw new TeamServiceError({
        status: 400,
        message: "Invalid artifact collaboration mode",
        code: "INVALID_COLLAB_MODE",
      });
    }
    const channel = host.setChannelArtifactCollabMode(channelId, mode);
    emitStatusEvent();
    return channel;
  };

  const openArtifactCollabSession = async (
    artifactId: string,
    sessionOptions?: { readonly channelId?: string | undefined },
  ): Promise<ArtifactCollabSessionInfo> => {
    const mode = resolveMode();
    if (mode === "host") {
      const found = store.findMessageArtifact(artifactId);
      if (!found) {
        throw new TeamServiceError({
          status: 403,
          message: "Artifact is not accessible in this team",
          code: "ARTIFACT_CHANNEL_FORBIDDEN",
        });
      }
      if (
        sessionOptions?.channelId !== undefined &&
        sessionOptions.channelId.trim().length > 0 &&
        sessionOptions.channelId.trim() !== found.channelId
      ) {
        throw new TeamServiceError({
          status: 403,
          message: "Artifact does not belong to channel",
          code: "ARTIFACT_CHANNEL_FORBIDDEN",
        });
      }
      const channel = store.getChannel(found.channelId, host.getGeneratingChannelIds());
      const collabMode: ArtifactCollabMode = channel?.artifactCollabMode ?? "commenter";
      let viewUrl: string | null = null;
      const artifacts = options.artifacts;
      if (artifacts && found.artifact.artifactType !== "page") {
        viewUrl = await Effect.runPromise(
          artifacts.getViewUrl(artifactId).pipe(Effect.orElseSucceed(() => null)),
        );
      }
      const snapshotPath = `/api/xtwork/team/artifacts/${encodeURIComponent(artifactId)}/snapshot`;
      if (found.artifact.artifactType === "page") {
        return {
          artifactId,
          artifactUrl: found.artifact.artifactUrl,
          artifactType: found.artifact.artifactType,
          title: found.artifact.title,
          channelId: found.channelId,
          mode: collabMode,
          role: "viewer",
          collaborative: false,
          transport: "local",
          bridgeUrl: null,
          snapshotUrl: snapshotPath,
          maxUploadBytes: 20 * 1024 * 1024,
          pageReadOnlySandbox: true,
          reason: "page_readonly_sandbox",
        };
      }
      return {
        artifactId,
        artifactUrl: found.artifact.artifactUrl,
        artifactType: found.artifact.artifactType,
        title: found.artifact.title,
        channelId: found.channelId,
        mode: collabMode,
        role: "owner",
        collaborative: true,
        transport: "local",
        bridgeUrl: viewUrl,
        snapshotUrl: snapshotPath,
        maxUploadBytes: 20 * 1024 * 1024,
        pageReadOnlySandbox: false,
      };
    }
    if (mode === "member") {
      const isCurrent = captureMemberSession();
      try {
        const info = await client.getArtifactCollabSession(artifactId, {
          ...(sessionOptions?.channelId !== undefined && sessionOptions.channelId.trim().length > 0
            ? { channelId: sessionOptions.channelId.trim() }
            : {}),
        });
        if (!isCurrent()) throw teamSessionChangedError();
        if (!info.collaborative || info.artifactType === "page") {
          return { ...info, bridgeUrl: null, pageReadOnlySandbox: info.artifactType === "page" };
        }
        const bridge = await ensureMemberBridge(artifactId);
        if (!isCurrent()) throw teamSessionChangedError();
        const baseUrl = bridge.baseUrl();
        if (!baseUrl) {
          throw new TeamServiceError({
            status: 503,
            message: "Artifact collaboration bridge failed to start",
            code: "COLLAB_BRIDGE_UNAVAILABLE",
          });
        }
        const bridgeUrl = `${baseUrl}/${encodeURIComponent(info.artifactType)}/${encodeURIComponent(artifactId)}/`;
        return {
          ...info,
          snapshotUrl: `/api/xtwork/team/artifacts/${encodeURIComponent(artifactId)}/snapshot`,
          bridgeUrl,
        };
      } catch (error) {
        if (isCurrent(error)) throw wrapServiceError(error, 503);
        throw teamSessionChangedError();
      }
    }
    throw new TeamServiceError({
      status: 409,
      message: "Team mode is not active",
      code: "TEAM_INACTIVE",
    });
  };

  const setDraft = (input: SetTeamDraftInput): TeamDraft => {
    const channelId = input.channelId.trim();
    const mode = resolveMode();
    if (mode === "member" && client.getStatus().state === "error") {
      throw new TeamServiceError({ status: 401, message: "Membership revoked", code: "REVOKED" });
    }
    const channel = mode === "host"
      ? store.getChannel(channelId)
      : mode === "member" ? store.listCachedChannels().find((item) => item.id === channelId) : null;
    if (!channel || channel.archivedAt || input.text.length > TEAM_MAX_MESSAGE_LENGTH) {
      throw new TeamServiceError({
        status: 400,
        message: "Invalid draft channel or message length",
        code: "INVALID_DRAFT",
      });
    }
    if (input.replyToId && !store.getMessageInChannel(channelId, input.replyToId, mode === "member")) {
      throw new TeamServiceError({ status: 400, message: "Invalid draft reply target", code: "INVALID_REPLY" });
    }
    const draft = {
      channelId,
      text: input.text,
      replyToId: input.replyToId ?? null,
      createdAt: new Date().toISOString(),
    };
    store.saveDraft(draft);
    emitLocal({
      type: "team_draft",
      data: draft,
      timestamp: new Date().toISOString(),
    });
    return draft;
  };

  const clearDraft = (channelId?: string): void => {
    store.clearDraft(channelId);
    emitLocal({
      type: "team_draft",
      data: store.getDraft(),
      timestamp: new Date().toISOString(),
    });
  };

  const getDraft = (channelId?: string): TeamDraft | null => store.getDraft(channelId);

  const subscribe = (listener: (event: TeamWireEvent) => void): (() => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };

  const startFromPersistedState = async (): Promise<void> => {
    const config = store.getHostConfig();
    if (config.enabled) {
      const startupEpoch = modeEpoch;
      await startHost(options.defaultPort ?? config.port, startupEpoch).catch(() => undefined);
      return;
    }
    if (store.getMembership() !== null) {
      void client.connect().catch(() => undefined);
    }
  };

  const close = async (): Promise<void> => {
    modeEpoch++;
    if (getActiveTeamService() === service) setActiveTeamService(null);
    stopRelayClient();
    client.close();
    await closeMemberBridges();
    await host.stop();
    listeners.clear();
    store.close();
  };

  const service: TeamService = {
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
    renameChannel,
    setChannelArchived,
    listShareableThreads,
    shareThreadAsChannel,
    unshareThreadChannel,
    stopChannelGeneration,
    listAuditEntries,
    getMessages,
    submitMessage,
    searchMessages,
    readFile,
    readArtifactSnapshot,
    exportArtifact: exportArtifactForTeam,
    setChannelArtifactCollabMode,
    openArtifactCollabSession,
    setDraft,
    clearDraft,
    getDraft,
    subscribe,
    startFromPersistedState,
    close,
  };
  return service;
}

export const layer = Layer.effect(
  XtworkTeam,
  Effect.gen(function* () {
    const configOpt = yield* Effect.serviceOption(ServerConfig);
    const orchestratorOpt = yield* Effect.serviceOption(OrchestratorV2);
    const projectsOpt = yield* Effect.serviceOption(ManagedProjectFolders);
    const projectServiceOpt = yield* Effect.serviceOption(ProjectService);
    const settingsOpt = yield* Effect.serviceOption(ServerSettingsService);
    const providerRegistryOpt = yield* Effect.serviceOption(ProviderRegistry);
    const artifactsOpt = yield* Effect.serviceOption(XtworkArtifacts);

    const stateDir = Option.isSome(configOpt) ? configOpt.value.stateDir : process.cwd();

    const service = yield* Effect.acquireRelease(
      Effect.sync(() =>
        makeTeamService({
          stateDir,
          orchestrator: Option.getOrUndefined(orchestratorOpt),
          projects: Option.getOrUndefined(projectsOpt),
          projectService: Option.getOrUndefined(projectServiceOpt),
          serverSettings: Option.getOrUndefined(settingsOpt),
          providerRegistry: Option.getOrUndefined(providerRegistryOpt),
          artifacts: Option.getOrUndefined(artifactsOpt),
        }),
      ),
      (instance) => Effect.promise(() => instance.close()),
    );

    const activation = yield* ServerActivation;
    if (activation !== undefined) {
      yield* forkParked(
        Effect.promise(() => service.startFromPersistedState()).pipe(Effect.ignore),
      );
    } else {
      yield* Effect.promise(() => service.startFromPersistedState());
    }
    setActiveTeamService(service);
    return service;
  }),
);
