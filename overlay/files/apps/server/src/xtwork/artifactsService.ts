// @effect-diagnostics globalDate:off globalDateInEffect:off runEffectInsideEffect:off
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  DEFAULT_ARTIFACT_STORAGE_CONFIG,
  OPEN_ARTIFACTS_BUILTIN_TYPES,
  extractArtifactIdFromUrl,
  isOpenArtifactType,
  isValidArtifactUrl,
  normalizeArtifactStorageConfig,
  type ArtifactDoctorReport,
  type ArtifactEvent,
  type ArtifactRecord,
  type ArtifactStartSessionRequest,
  type ArtifactStartSessionResponse,
  type ArtifactStorageConfig,
  type ArtifactStorageStatus,
  type ArtifactValidationStatus,
  type OpenArtifactType,
} from "@t3tools/shared/xtworkArtifacts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  createHarness,
  localSkill,
  type Harness,
  type HarnessOptions,
  type MediaOptions,
  type SampleOptions,
  type StartSessionRequest,
  type ToolDefinition,
  type WakeDeliverParams,
} from "../vendor/open-artifacts/harness-kit.mjs";
import { runArtifactsDoctor, type DaemonHealthProbeResult } from "./artifactsDoctor.ts";
import {
  createArtifactsMediaBridge,
  createArtifactsSampleBridge,
  createGatewayModelTargetResolver,
  createGatewaySessionModelsResolver,
  createSessionModelsBridge,
  createStartSessionBridge,
  type ArtifactsMediaBackends,
  type ArtifactsMediaBridgeOptions,
  type ArtifactsSampleBridgeOptions,
  type DispatchStartSessionFn,
  type GatewayBridgeSource,
  type ResolveSampleTargetFn,
  type ResolveSessionModelsFn,
  type SampleRunnerFn,
} from "./artifactsHostBridge.ts";
import {
  inspectXtworkThreadWritePolicy,
  verifyXtworkLiveWritePolicy,
} from "../im/XtworkThreadPolicySnapshot.ts";
import {
  hasNonOwnerWakeHeader,
  makeDurableOwnerWakeReceiver,
  normalizeExplicitOwnerWakeRequests,
  type DurableOwnerWakeReceiver,
  type MakeDurableOwnerWakeReceiverOptions,
  type OwnerWakeDispatchResult,
  type OwnerWakeInput,
  type OwnerWakeOwnershipCheckInput,
  type OwnerWakeOwnershipVerdict,
  type OwnerWakeRequestItem,
  type OwnerWakeRequestRecord,
} from "./artifactsOwnerWake.ts";
import {
  resolveArtifactStorageRoot,
  validateArtifactStorageRootPath,
  type RealpathSyncFn,
  type WindowsDriveProber,
} from "./artifactsStorage.ts";
import { XtworkModelChannels } from "./modelChannelsRoutes.ts";

export {
  makeDurableOwnerWakeReceiver,
  type DurableOwnerWakeReceiver,
  type MakeDurableOwnerWakeReceiverOptions,
  type OwnerWakeDispatchResult,
  type OwnerWakeInput,
  type OwnerWakeOwnershipCheckInput,
  type OwnerWakeOwnershipVerdict,
  type OwnerWakeRequestItem,
  type OwnerWakeRequestRecord,
};

const defaultNodePlatformLayer = Layer.merge(NodeFileSystem.layer, NodePath.layer);

export class ArtifactsServiceError extends Schema.TaggedError<
  ArtifactsServiceError,
  { readonly brand: unique symbol }
>()(
  "ArtifactsServiceError",
  {
    status: Schema.Number,
    message: Schema.String,
    code: Schema.optionalKey(Schema.String),
  },
) {}

export interface UntrustedWakeInput {
  readonly threadId: string | null;
  readonly workspace: string | null;
  readonly artifactId: string;
  readonly artifactUrl: string;
  readonly text: string;
  readonly sourceKind: string;
  readonly fromKind: string;
}

export type UntrustedWakeResult =
  | void
  | boolean
  | "delivered"
  | "queued"
  | "failed"
  | {
      readonly status?: "delivered" | "queued" | "failed";
    };

export interface LiveWriteAuthorizationInput {
  readonly threadId: string;
  readonly runId?: string | null | undefined;
  readonly attemptId?: string | null | undefined;
  readonly workspace?: string | null | undefined;
  readonly projectId?: string | null | undefined;
  readonly taskId?: string | null | undefined;
}

export interface LiveWriteAuthorizationVerdict {
  readonly allowed: boolean;
  readonly reason?: string;
}

export interface ArtifactRunConstraint {
  readonly threadId: string;
  readonly runId: string;
  readonly attemptId?: string | null;
  readonly workspace: string;
  readonly projectId: string | null;
  readonly readOnly: boolean;
  readonly protected: boolean;
  readonly policyVersion: string;
  readonly verified: boolean;
  readonly recordedAt: number;
}

export interface ArtifactWriteAuthorizationQuery {
  readonly threadId: string;
  readonly runId?: string | null | undefined;
  readonly attemptId?: string | null | undefined;
  readonly workspace?: string | null | undefined;
  readonly projectId?: string | null | undefined;
  readonly taskId?: string | null | undefined;
  readonly readOnly?: boolean | undefined;
  readonly requireVerifiedRunConstraint?: boolean | undefined;
  readonly requireAttachedSession?: boolean | undefined;
}

export interface AttachSessionInput {
  readonly threadId: string;
  readonly workspace: string;
  readonly title?: string;
  readonly readOnly?: boolean;
  readonly protected?: boolean;
  readonly projectId?: string | null;
  readonly scratchCwd?: string | null;
  readonly runId?: string | null;
  readonly attemptId?: string | null;
  readonly policyVersion?: string | null;
}

export interface ArtifactToolCaller {
  readonly threadId: string;
  readonly workspace: string;
  readonly runId?: string;
  readonly attemptId?: string;
  readonly messageId?: string;
  readonly projectId?: string | null;
  readonly taskId?: string | null;
  readonly readOnly?: boolean;
  readonly requireVerifiedRunConstraint?: boolean;
  readonly requireAttachedSession?: boolean;
}

export interface ArtifactToolResult {
  readonly content: ReadonlyArray<{
    readonly type: string;
    readonly text?: string;
    readonly data?: string;
    readonly mimeType?: string;
  }>;
  readonly isError?: boolean;
  readonly structuredContent?: Record<string, unknown>;
}

export interface ArtifactSnapshotPayload {
  readonly artifactId: string;
  readonly artifactUrl: string;
  readonly artifactType: OpenArtifactType;
  readonly title: string;
  readonly validationStatus: ArtifactValidationStatus;
  readonly html: string;
  readonly data: Record<string, unknown>;
  readonly generatedAt: number;
}

const READ_ONLY_TOOL_ACTIONS: Readonly<Record<string, ReadonlySet<string>>> = {
  Artifact: new Set(["list", "read", "history", "open"]),
  ArtifactData: new Set(["get", "list", "query"]),
  ArtifactComments: new Set(["read"]),
};

export type { ArtifactRecord };

export interface ArtifactsService {
  readonly attachSession: (input: AttachSessionInput) => Effect.Effect<void, ArtifactsServiceError>;
  readonly recordRunConstraint: (
    input: Omit<ArtifactRunConstraint, "recordedAt">,
  ) => ArtifactRunConstraint;
  readonly getRunConstraint: (
    threadId: string,
    runId: string,
  ) => ArtifactRunConstraint | undefined;
  readonly getActiveRunId: (threadId: string) => string | undefined;
  readonly isRunWriteAllowed: (query: ArtifactWriteAuthorizationQuery) => boolean;
  readonly verifyRunWriteAllowed: (
    query: ArtifactWriteAuthorizationQuery,
  ) => Effect.Effect<boolean>;
  readonly markSessionIdle: (input: {
    readonly threadId: string;
    readonly workspace: string;
    readonly runId?: string;
  }) => Effect.Effect<void, ArtifactsServiceError>;
  readonly detachSession: (input: {
    readonly threadId: string;
    readonly workspace?: string;
  }) => Effect.Effect<void, ArtifactsServiceError>;
  readonly isSessionAttached: (threadId: string) => boolean;
  readonly getAttachedWorkspace: (threadId: string) => string | undefined;
  readonly getAttachedProjectId: (threadId: string) => string | null | undefined;
  readonly buildTurnInstructions: (input: {
    readonly threadId: string;
    readonly workspace: string;
    readonly projectId?: string | null;
    readonly scratchCwd?: string | null;
    readonly isDiscussionSummary?: boolean;
    readonly readOnly?: boolean;
    readonly runId?: string;
  }) => Effect.Effect<string>;
  readonly callTool: (
    name: string,
    args: Record<string, unknown>,
    caller: ArtifactToolCaller,
  ) => Effect.Effect<ArtifactToolResult, ArtifactsServiceError>;
  readonly reportWrites: (
    paths: readonly string[],
    caller: {
      readonly threadId: string;
      readonly workspace: string;
      readonly runId?: string;
      readonly attemptId?: string;
      readonly projectId?: string | null;
      readonly taskId?: string | null;
      readonly readOnly?: boolean;
      readonly requireVerifiedRunConstraint?: boolean;
      readonly requireAttachedSession?: boolean;
    },
  ) => Effect.Effect<void, ArtifactsServiceError>;
  readonly listArtifacts: (filter?: {
    readonly threadId?: string;
    readonly runId?: string;
    readonly projectId?: string;
    readonly teamChannelId?: string;
    readonly leaderTaskId?: string;
    readonly discussionGroupId?: string;
  }) => Effect.Effect<ReadonlyArray<ArtifactRecord>>;
  readonly getArtifact: (artifactId: string) => Effect.Effect<ArtifactRecord | undefined>;
  readonly getViewUrl: (artifactId: string) => Effect.Effect<string | null>;
  readonly getArtifactSnapshot: (
    artifactId: string,
  ) => Effect.Effect<ArtifactSnapshotPayload, ArtifactsServiceError>;
  readonly exportArtifact: (
    artifactId: string,
    format: string,
  ) => Effect.Effect<ArtifactToolResult, ArtifactsServiceError>;
  readonly openArtifact: (input: {
    readonly artifactId?: string;
    readonly artifactUrl?: string;
    readonly threadId?: string | null;
  }) => Effect.Effect<{ readonly opened: boolean; readonly viewUrl: string | null }, ArtifactsServiceError>;
  readonly recordArtifact: (record: ArtifactRecord) => Effect.Effect<void, ArtifactsServiceError>;
  readonly persistThreadProjectReassignment: (input: {
    readonly threadId: string;
    readonly fromProjectId?: string | null | undefined;
    readonly toProjectId: string | null;
  }) => Effect.Effect<ReadonlyArray<ArtifactRecord>, ArtifactsServiceError>;
  readonly syncReassignedThreadProject: (input: {
    readonly threadId: string;
    readonly fromProjectId?: string | null | undefined;
    readonly toProjectId: string | null;
    readonly toWorkspaceRoot?: string | null | undefined;
    readonly persistedRecords?: ReadonlyArray<ArtifactRecord> | undefined;
  }) => Effect.Effect<{ readonly updatedCount: number }>;
  readonly reassignThreadProject: (input: {
    readonly threadId: string;
    readonly fromProjectId?: string | null | undefined;
    readonly toProjectId: string | null;
    readonly toWorkspaceRoot?: string | null | undefined;
  }) => Effect.Effect<{ readonly updatedCount: number }, ArtifactsServiceError>;
  readonly listToolDefinitions: () => Effect.Effect<ReadonlyArray<ToolDefinition>>;
  readonly getSettingsStatus: (options?: {
    readonly projectId?: string | null;
    readonly workspaceRoot?: string | null;
    readonly scratchCwd?: string | null;
  }) => Effect.Effect<ArtifactStorageStatus>;
  readonly updateSettings: (
    patch: Partial<ArtifactStorageConfig>,
  ) => Effect.Effect<ArtifactStorageStatus, ArtifactsServiceError>;
  readonly getConfigSync: () => ArtifactStorageConfig;
  readonly getPrivateHomeDir: () => string;
  readonly subscribeEvents: (listener: (event: ArtifactEvent) => void) => () => void;
  readonly isConnected: () => boolean;
  readonly runDoctor: () => Effect.Effect<ArtifactDoctorReport>;
  readonly startSessionForArtifact: (
    input: ArtifactStartSessionRequest,
  ) => Effect.Effect<ArtifactStartSessionResponse, ArtifactsServiceError>;
  readonly listInstalledTemplates: () => Effect.Effect<ReadonlyArray<Record<string, unknown>>>;
  readonly createFromTemplate: (input: {
    readonly template: string;
    readonly title?: string;
    readonly folder?: string;
    readonly language?: string;
    readonly state?: Record<string, unknown>;
  }) => Effect.Effect<
    {
      readonly id: string;
      readonly url: string;
      readonly title: string;
      readonly viewUrl: string;
      readonly prompt: string;
      readonly request: string;
    },
    ArtifactsServiceError
  >;
  readonly dispose: () => Effect.Effect<void>;
}

export class XtworkArtifacts extends Context.Service<
  XtworkArtifacts,
  ArtifactsService
>()("t3/xtwork/artifactsService/XtworkArtifacts") {}

export interface MakeArtifactsServiceOptions {
  readonly stateDir?: string;
  readonly baseDir?: string;
  readonly serverOrigin?: string;
  readonly runtimeDir?: string | null;
  readonly homeDir?: string;
  readonly platform?: string;
  readonly dataDir?: string;
  readonly documentsDir?: string | null;
  readonly probeDrives?: WindowsDriveProber;
  readonly realpathSync?: RealpathSyncFn;
  readonly sql?: SqlClient.SqlClient;
  readonly harnessFactory?: (options: Record<string, unknown>) => Promise<Harness>;
  readonly dispatchOwnerWake?: (
    input: OwnerWakeInput,
  ) => OwnerWakeDispatchResult | Promise<OwnerWakeDispatchResult>;
  readonly verifyOwnerWakeOwnership?: (
    input: OwnerWakeOwnershipCheckInput,
  ) => OwnerWakeOwnershipVerdict | Promise<OwnerWakeOwnershipVerdict>;
  readonly verifyLiveWriteAuthorization?: (
    input: LiveWriteAuthorizationInput,
  ) => Effect.Effect<LiveWriteAuthorizationVerdict> | Promise<LiveWriteAuthorizationVerdict> | LiveWriteAuthorizationVerdict;
  readonly onArtifactInvalidated?: (
    artifactId: string,
    reason: string,
  ) => void | Promise<void>;
  readonly notifyUntrustedWake?: (
    input: UntrustedWakeInput,
  ) => UntrustedWakeResult | Promise<UntrustedWakeResult>;
  readonly autoStart?: boolean;
  readonly sample?: SampleOptions;
  readonly sampleRunner?: SampleRunnerFn;
  readonly resolveModelTarget?: ResolveSampleTargetFn;
  readonly sampleBridgeOptions?: Omit<
    ArtifactsSampleBridgeOptions,
    "sampleRunner" | "resolveModelTarget"
  >;
  readonly media?: MediaOptions;
  readonly mediaBackends?: ArtifactsMediaBackends;
  readonly mediaBridgeOptions?: Omit<ArtifactsMediaBridgeOptions, "backends">;
  readonly dispatchStartSession?: DispatchStartSessionFn;
  readonly startSession?: HarnessOptions["startSession"];
  readonly resolveSessionModels?: ResolveSessionModelsFn;
  readonly sessionModels?: HarnessOptions["sessionModels"];
  readonly pluginIsolationEnv?: Readonly<Record<string, string | undefined>>;
  readonly probeDaemonStatus?: () => Promise<DaemonHealthProbeResult>;
  readonly daemonProbeTimeoutMs?: number;
}

interface ArtifactRow {
  readonly artifact_id: string;
  readonly artifact_url: string;
  readonly artifact_type: string;
  readonly title: string;
  readonly root_path: string;
  readonly workspace_root: string;
  readonly project_id: string | null;
  readonly thread_id: string;
  readonly run_id: string | null;
  readonly message_id: string | null;
  readonly team_channel_id: string | null;
  readonly team_message_id: string | null;
  readonly leader_task_id: string | null;
  readonly discussion_group_id: string | null;
  readonly source_mode: string;
  readonly validation_status: string;
  readonly validation_summary: string | null;
  readonly view_url: string | null;
  readonly thumbnail_url: string | null;
  readonly created_at: number;
  readonly updated_at: number;
  readonly deleted_at: number | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeNonEmpty(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function stringifyPrettySafe(value: unknown): string | null {
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return null;
  }
}

function stringifyPretty(value: unknown): string {
  return JSON.stringify(value, null, 2);
}

function parseJsonSafe(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function escapeHtmlEntities(value: string): string {
  return value
    .replace(/&/gu, "&amp;")
    .replace(/</gu, "&lt;")
    .replace(/>/gu, "&gt;")
    .replace(/"/gu, "&quot;")
    .replace(/'/gu, "&#39;");
}

function rowToRecord(row: ArtifactRow): ArtifactRecord | undefined {
  if (!isOpenArtifactType(row.artifact_type)) return undefined;
  return {
    artifactId: row.artifact_id,
    artifactUrl: row.artifact_url,
    artifactType: row.artifact_type,
    title: row.title,
    rootPath: row.root_path,
    workspaceRoot: row.workspace_root,
    projectId: row.project_id,
    threadId: row.thread_id,
    runId: row.run_id,
    messageId: row.message_id,
    teamChannelId: row.team_channel_id,
    teamMessageId: row.team_message_id,
    leaderTaskId: row.leader_task_id,
    discussionGroupId: row.discussion_group_id,
    sourceMode:
      row.source_mode === "auto_wrapped" || row.source_mode === "auto_adopted"
        ? row.source_mode
        : "native_tool",
    validationStatus: isValidationStatus(row.validation_status) ? row.validation_status : "pending",
    validationSummary: row.validation_summary,
    viewUrl: row.view_url,
    thumbnailUrl: row.thumbnail_url,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function isValidationStatus(value: unknown): value is ArtifactValidationStatus {
  return (
    value === "pending" ||
    value === "passed" ||
    value === "warning" ||
    value === "failed" ||
    value === "not_applicable"
  );
}

function artifactIdFromUrl(url: string): string | undefined {
  if (!isValidArtifactUrl(url)) return undefined;
  return extractArtifactIdFromUrl(url) ?? undefined;
}

export function extractArtifactIdentity(result: ArtifactToolResult | null) {
  if (result === null || result.isError || result.structuredContent?.error) return null;
  const fromUrl = (value: unknown) => {
    const url = normalizeNonEmpty(value);
    if (url === undefined) return null;
    const id = extractArtifactIdFromUrl(url);
    return id === null ? null : { artifactId: id, artifactUrl: url };
  };
  const fromRecord = (value: Record<string, unknown>) => {
    const nested = isRecord(value.artifact) ? value.artifact : undefined;
    return fromUrl(value.url ?? value.artifactUrl) ?? fromUrl(nested?.url ?? nested?.artifactUrl);
  };
  if (result.structuredContent) {
    const identity = fromRecord(result.structuredContent);
    if (identity !== null) return identity;
  }
  for (const part of result.content) {
    if (typeof part.text !== "string") continue;
    const parsed = parseJsonSafe(part.text);
    if (isRecord(parsed) && (parsed.error || parsed.isError)) return null;
    const identity = isRecord(parsed)
      ? fromRecord(parsed)
      : fromUrl(/open-artifacts:\/\/artifact\/[A-Za-z0-9_-]+/u.exec(part.text)?.[0]);
    if (identity !== null) return identity;
  }
  return null;
}

const CREATE_TABLE_SQL = `CREATE TABLE IF NOT EXISTS xtwork_artifacts (
  artifact_id TEXT PRIMARY KEY,
  artifact_url TEXT NOT NULL UNIQUE,
  artifact_type TEXT NOT NULL,
  title TEXT NOT NULL,
  root_path TEXT NOT NULL,
  workspace_root TEXT NOT NULL,
  project_id TEXT,
  thread_id TEXT NOT NULL,
  run_id TEXT,
  message_id TEXT,
  team_channel_id TEXT,
  team_message_id TEXT,
  leader_task_id TEXT,
  discussion_group_id TEXT,
  source_mode TEXT NOT NULL,
  validation_status TEXT NOT NULL DEFAULT 'pending',
  validation_summary TEXT,
  view_url TEXT,
  thumbnail_url TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  deleted_at INTEGER
)`;

const makeServiceWithPlatform = Effect.fnUntraced(function* (
  options?: MakeArtifactsServiceOptions,
): Effect.fn.Return<ArtifactsService, ArtifactsServiceError, FileSystem.FileSystem | Path.Path> {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const hostPlatform = yield* HostProcess.Platform;
  const hostEnv = yield* HostProcess.Environment;
  const cwd = yield* HostProcess.WorkingDirectory;
  const configOpt = yield* Effect.serviceOption(ServerConfig.ServerConfig);
  const sqlOpt = yield* Effect.serviceOption(SqlClient.SqlClient);
  const serverSettingsOpt = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);
  const modelChannelsOpt = yield* Effect.serviceOption(XtworkModelChannels);

  const serverConfig = Option.getOrUndefined(configOpt);
  const sql = options?.sql ?? Option.getOrUndefined(sqlOpt);
  const serverSettings = Option.getOrUndefined(serverSettingsOpt);
  const modelChannels = Option.getOrUndefined(modelChannelsOpt);

  const baseDir = options?.baseDir ?? serverConfig?.baseDir ?? cwd;
  const stateDir = options?.stateDir ?? serverConfig?.stateDir ?? path.join(baseDir, "userdata");
  const platform = options?.platform ?? hostPlatform;
  const privateHomeDir = options?.homeDir ?? path.join(stateDir, "open-artifacts");
  const dataDir = options?.dataDir ?? stateDir;
  const serverOrigin =
    normalizeNonEmpty(options?.serverOrigin) ??
    `http://127.0.0.1:${serverConfig?.port ?? 3773}`;

  yield* fs.makeDirectory(privateHomeDir, { recursive: true }).pipe(
    Effect.mapError(
      () =>
        new ArtifactsServiceError({
          status: 500,
          message: "无法创建 Open Artifacts 私有主目录。",
          code: "ARTIFACTS_HOME_UNAVAILABLE",
        }),
    ),
  );

  const settingsPath = path.join(privateHomeDir, "xtwork-settings.json");
  const settingsLock = yield* Semaphore.make(1);

  const loadInitialConfig = Effect.fnUntraced(function* () {
    const raw = yield* fs.readFileString(settingsPath).pipe(Effect.option);
    if (Option.isSome(raw)) {
      const parsed = parseJsonSafe(raw.value);
      return normalizeArtifactStorageConfig(parsed);
    }
    return DEFAULT_ARTIFACT_STORAGE_CONFIG;
  });

  let config: ArtifactStorageConfig = yield* loadInitialConfig();

  const persistConfig = Effect.fnUntraced(function* (next: ArtifactStorageConfig) {
    const tmpPath = `${settingsPath}.${process.pid}.tmp`;
    yield* fs.writeFileString(tmpPath, stringifyPretty(next));
    yield* fs.rename(tmpPath, settingsPath);
  });

  const listeners = new Set<(event: ArtifactEvent) => void>();
  const emitEvent = (event: ArtifactEvent): void => {
    for (const listener of [...listeners]) {
      try {
        listener(event);
      } catch {
        void 0;
      }
    }
  };

  const memoryStore = new Map<string, ArtifactRecord>();

  if (sql !== undefined) {
    yield* sql.unsafe(CREATE_TABLE_SQL).pipe(
      Effect.tapError((error) =>
        Effect.logWarning("xtwork_artifacts table creation failed, using memory store", error),
      ),
      Effect.option,
    );
    yield* sql`CREATE INDEX IF NOT EXISTS idx_xtwork_artifacts_thread ON xtwork_artifacts(thread_id, updated_at DESC)`.pipe(
      Effect.option,
    );
    yield* sql`CREATE INDEX IF NOT EXISTS idx_xtwork_artifacts_team ON xtwork_artifacts(team_channel_id, updated_at DESC)`.pipe(
      Effect.option,
    );
    yield* sql`CREATE INDEX IF NOT EXISTS idx_xtwork_artifacts_task ON xtwork_artifacts(leader_task_id)`.pipe(
      Effect.option,
    );
  }

  const sqlAvailable = sql !== undefined;

  const upsertRow = Effect.fnUntraced(function* (record: ArtifactRecord) {
    if (!sqlAvailable || sql === undefined) return;
    yield* sql`INSERT INTO xtwork_artifacts (
      artifact_id, artifact_url, artifact_type, title, root_path, workspace_root,
      project_id, thread_id, run_id, message_id, team_channel_id, team_message_id,
      leader_task_id, discussion_group_id, source_mode, validation_status, validation_summary,
      view_url, thumbnail_url, created_at, updated_at, deleted_at
    ) VALUES (
      ${record.artifactId}, ${record.artifactUrl}, ${record.artifactType}, ${record.title},
      ${record.rootPath}, ${record.workspaceRoot}, ${record.projectId ?? null}, ${record.threadId},
      ${record.runId ?? null}, ${record.messageId ?? null}, ${record.teamChannelId ?? null},
      ${record.teamMessageId ?? null}, ${record.leaderTaskId ?? null},
      ${record.discussionGroupId ?? null}, ${record.sourceMode}, ${record.validationStatus},
      ${record.validationSummary ?? null}, ${record.viewUrl ?? null}, ${record.thumbnailUrl ?? null},
      ${record.createdAt}, ${record.updatedAt}, ${null}
    )
    ON CONFLICT(artifact_id) DO UPDATE SET
      artifact_url = excluded.artifact_url,
      artifact_type = excluded.artifact_type,
      title = excluded.title,
      root_path = excluded.root_path,
      workspace_root = excluded.workspace_root,
      project_id = excluded.project_id,
      thread_id = excluded.thread_id,
      run_id = excluded.run_id,
      message_id = excluded.message_id,
      team_channel_id = excluded.team_channel_id,
      team_message_id = excluded.team_message_id,
      leader_task_id = excluded.leader_task_id,
      discussion_group_id = excluded.discussion_group_id,
      source_mode = excluded.source_mode,
      validation_status = excluded.validation_status,
      validation_summary = excluded.validation_summary,
      view_url = excluded.view_url,
      thumbnail_url = excluded.thumbnail_url,
      updated_at = excluded.updated_at,
      deleted_at = NULL`.pipe(
      Effect.mapError(
        () =>
          new ArtifactsServiceError({
            status: 500,
            message: "写入产物索引数据库失败。",
            code: "ARTIFACTS_INDEX_WRITE_FAILED",
          }),
      ),
    );
  });

  const selectRows = Effect.fnUntraced(function* (filter?: {
    readonly threadId?: string;
    readonly runId?: string;
    readonly projectId?: string;
    readonly teamChannelId?: string;
    readonly leaderTaskId?: string;
    readonly discussionGroupId?: string;
  }) {
    const matchesFilter = (record: ArtifactRecord): boolean => {
      if (filter?.threadId !== undefined && record.threadId !== filter.threadId) return false;
      if (filter?.runId !== undefined && record.runId !== filter.runId) return false;
      if (filter?.projectId !== undefined && record.projectId !== filter.projectId) return false;
      if (filter?.teamChannelId !== undefined && record.teamChannelId !== filter.teamChannelId) return false;
      if (filter?.leaderTaskId !== undefined && record.leaderTaskId !== filter.leaderTaskId) return false;
      if (filter?.discussionGroupId !== undefined && record.discussionGroupId !== filter.discussionGroupId)
        return false;
      return true;
    };
    if (!sqlAvailable || sql === undefined) {
      return [...memoryStore.values()].filter(matchesFilter);
    }
    const rows = yield* sql<ArtifactRow>`SELECT * FROM xtwork_artifacts WHERE deleted_at IS NULL`.pipe(
      Effect.orElseSucceed(() => [] as ReadonlyArray<ArtifactRow>),
    );
    const records: ArtifactRecord[] = [];
    for (const row of rows) {
      const record = rowToRecord(row);
      if (record === undefined) continue;
      if (!matchesFilter(record)) continue;
      records.push(record);
    }
    return records;
  });

  const MAX_TRACKED_RUN_CONSTRAINTS = 2048;

  const normalizeWorkspaceCompareKey = (value: string | null | undefined): string => {
    if (typeof value !== "string") return "";
    const trimmed = value.trim().replace(/\\/gu, "/").replace(/\/+$/u, "");
    return platform === "win32" ? trimmed.toLowerCase() : trimmed;
  };

  const sessions = new Map<
    string,
    {
      readonly workspace: string;
      readonly readOnly: boolean;
      readonly protected: boolean;
      readonly verified: boolean;
      readonly projectId: string | null;
      readonly hasExplicitProjectId: boolean;
      readonly title?: string | undefined;
      readonly runId?: string | undefined;
      readonly attemptId?: string | undefined;
      readonly policyVersion?: string | undefined;
    }
  >();

  const runConstraints = new Map<string, ArtifactRunConstraint>();
  const activeRunByThread = new Map<
    string,
    { readonly runId: string; readonly attemptId: string | null }
  >();

  const runConstraintKey = (threadId: string, runId: string): string => `${threadId}\0${runId}`;

  const invalidateThreadRunConstraints = (threadId: string, preserveRunId?: string): void => {
    for (const [key, entry] of runConstraints.entries()) {
      if (entry.threadId !== threadId) continue;
      if (preserveRunId !== undefined && entry.runId === preserveRunId) continue;
      runConstraints.set(key, {
        ...entry,
        readOnly: true,
        verified: false,
      });
    }
  };

  const recordRunConstraint = (
    input: Omit<ArtifactRunConstraint, "recordedAt">,
  ): ArtifactRunConstraint => {
    const threadId = input.threadId.trim();
    const runId = input.runId.trim();
    const key = runConstraintKey(threadId, runId);
    const live = inspectXtworkThreadWritePolicy(threadId, runId);
    const nextProtected = input.protected === true || live.protected;
    const nextReadOnly = input.readOnly === true || nextProtected || live.readOnly || live.failClosed;
    const nextVerified = input.verified === true && !live.failClosed;
    const priorActive = activeRunByThread.get(threadId);
    if (priorActive !== undefined && priorActive.runId !== runId) {
      invalidateThreadRunConstraints(threadId, runId);
    }
    const existing = runConstraints.get(key);
    const nextAttemptId = normalizeNonEmpty(input.attemptId) ?? existing?.attemptId ?? null;
    const merged: ArtifactRunConstraint =
      existing === undefined
        ? {
            threadId,
            runId,
            attemptId: nextAttemptId,
            workspace: input.workspace,
            projectId: input.projectId ?? null,
            readOnly: nextReadOnly,
            protected: nextProtected,
            policyVersion: input.policyVersion,
            verified: nextVerified,
            recordedAt: Date.now(),
          }
        : {
            threadId,
            runId,
            attemptId: nextAttemptId,
            workspace: input.workspace || existing.workspace,
            projectId: input.projectId ?? existing.projectId,
            readOnly: existing.readOnly || nextReadOnly,
            protected: existing.protected || nextProtected,
            policyVersion: input.policyVersion || existing.policyVersion,
            verified: existing.verified && nextVerified,
            recordedAt: Date.now(),
          };
    if (runConstraints.has(key)) {
      runConstraints.delete(key);
    } else if (runConstraints.size >= MAX_TRACKED_RUN_CONSTRAINTS) {
      const oldestKey = runConstraints.keys().next().value;
      if (oldestKey !== undefined) runConstraints.delete(oldestKey);
    }
    runConstraints.set(key, merged);
    activeRunByThread.set(threadId, { runId, attemptId: nextAttemptId });
    return merged;
  };

  const getRunConstraint = (threadId: string, runId: string): ArtifactRunConstraint | undefined => {
    const normalizedThread = normalizeNonEmpty(threadId);
    const normalizedRun = normalizeNonEmpty(runId);
    if (normalizedThread === undefined || normalizedRun === undefined) return undefined;
    return runConstraints.get(runConstraintKey(normalizedThread, normalizedRun));
  };

  const getActiveRunId = (threadId: string): string | undefined => {
    const normalizedThread = normalizeNonEmpty(threadId);
    if (normalizedThread === undefined) return undefined;
    return activeRunByThread.get(normalizedThread)?.runId ?? sessions.get(normalizedThread)?.runId;
  };

  const isRunWriteAllowed = (query: ArtifactWriteAuthorizationQuery): boolean => {
    const threadId = normalizeNonEmpty(query.threadId);
    if (threadId === undefined) return false;
    if (query.readOnly === true) return false;
    const runId = normalizeNonEmpty(query.runId);
    const attemptId = normalizeNonEmpty(query.attemptId);
    const live = inspectXtworkThreadWritePolicy(threadId, runId);
    if (live.protected || live.readOnly || live.failClosed) return false;

    const activeRun = activeRunByThread.get(threadId);
    if (activeRun !== undefined) {
      if (runId !== undefined && activeRun.runId !== runId) {
        return false;
      }
      if (
        attemptId !== undefined &&
        activeRun.attemptId !== null &&
        activeRun.attemptId !== attemptId
      ) {
        return false;
      }
    }

    const queryWorkspace = normalizeWorkspaceCompareKey(query.workspace);
    const sessionEntry = sessions.get(threadId);
    if (query.requireAttachedSession === true && sessionEntry === undefined) {
      return false;
    }
    if (sessionEntry !== undefined) {
      if (sessionEntry.readOnly || sessionEntry.protected || !sessionEntry.verified) {
        return false;
      }
      if (runId !== undefined && sessionEntry.runId !== undefined && sessionEntry.runId !== runId) {
        return false;
      }
      if (
        attemptId !== undefined &&
        sessionEntry.attemptId !== undefined &&
        sessionEntry.attemptId !== attemptId
      ) {
        return false;
      }
      const sessionWorkspace = normalizeWorkspaceCompareKey(sessionEntry.workspace);
      if (queryWorkspace !== "" && sessionWorkspace !== "" && queryWorkspace !== sessionWorkspace) {
        return false;
      }
      if (
        query.requireAttachedSession === true &&
        (queryWorkspace === "" || sessionWorkspace === "" || queryWorkspace !== sessionWorkspace)
      ) {
        return false;
      }
      if (
        query.projectId !== undefined &&
        sessionEntry.hasExplicitProjectId &&
        query.projectId !== sessionEntry.projectId
      ) {
        return false;
      }
    }

    const constraint = runId !== undefined ? runConstraints.get(runConstraintKey(threadId, runId)) : undefined;
    if (query.requireVerifiedRunConstraint === true && constraint === undefined) {
      return false;
    }
    if (constraint !== undefined) {
      if (constraint.readOnly || constraint.protected || !constraint.verified) {
        return false;
      }
      if (
        attemptId !== undefined &&
        constraint.attemptId !== null &&
        constraint.attemptId !== undefined &&
        constraint.attemptId !== attemptId
      ) {
        return false;
      }
      const constraintWorkspace = normalizeWorkspaceCompareKey(constraint.workspace);
      if (queryWorkspace !== "" && constraintWorkspace !== "" && queryWorkspace !== constraintWorkspace) {
        return false;
      }
      if (
        query.projectId !== undefined &&
        constraint.projectId !== null &&
        query.projectId !== constraint.projectId
      ) {
        return false;
      }
      if (sessionEntry !== undefined) {
        if (sessionEntry.runId !== undefined && sessionEntry.runId !== constraint.runId) {
          return false;
        }
        const sessionWorkspace = normalizeWorkspaceCompareKey(sessionEntry.workspace);
        if (sessionWorkspace !== "" && constraintWorkspace !== "" && sessionWorkspace !== constraintWorkspace) {
          return false;
        }
        if (
          sessionEntry.hasExplicitProjectId &&
          constraint.projectId !== null &&
          constraint.projectId !== sessionEntry.projectId
        ) {
          return false;
        }
      }
    }
    return true;
  };

  const verifyRunWriteAllowed = Effect.fnUntraced(function* (
    query: ArtifactWriteAuthorizationQuery,
  ) {
    if (!isRunWriteAllowed(query)) return false;
    const threadId = normalizeNonEmpty(query.threadId);
    if (threadId === undefined) return false;
    const runId = normalizeNonEmpty(query.runId);
    const attemptId = normalizeNonEmpty(query.attemptId);
    const constraint = runId !== undefined ? runConstraints.get(runConstraintKey(threadId, runId)) : undefined;
    const sessionEntry = sessions.get(threadId);
    const effectiveWorkspace =
      normalizeNonEmpty(query.workspace) ??
      normalizeNonEmpty(constraint?.workspace) ??
      normalizeNonEmpty(sessionEntry?.workspace) ??
      null;
    const effectiveProjectId =
      query.projectId !== undefined
        ? query.projectId
        : constraint !== undefined
          ? constraint.projectId
          : sessionEntry !== undefined && sessionEntry.hasExplicitProjectId
            ? sessionEntry.projectId
            : undefined;

    const liveVerdict = yield* verifyXtworkLiveWritePolicy({
      threadId,
      ...(runId !== undefined ? { runId } : {}),
      ...(attemptId !== undefined ? { attemptId } : {}),
      ...(effectiveWorkspace !== null ? { workspace: effectiveWorkspace } : {}),
      ...(effectiveProjectId !== undefined ? { projectId: effectiveProjectId } : {}),
      ...(query.taskId !== undefined ? { taskId: query.taskId } : {}),
    });
    if (
      !liveVerdict.allowed ||
      liveVerdict.protected ||
      liveVerdict.readOnly ||
      liveVerdict.failClosed
    ) {
      return false;
    }
    if (
      liveVerdict.projectId !== undefined &&
      effectiveProjectId !== undefined &&
      effectiveProjectId !== null &&
      liveVerdict.projectId !== effectiveProjectId
    ) {
      return false;
    }

    if (options?.verifyLiveWriteAuthorization !== undefined) {
      const authInput: LiveWriteAuthorizationInput = {
        threadId,
        ...(runId !== undefined ? { runId } : {}),
        ...(attemptId !== undefined ? { attemptId } : {}),
        ...(effectiveWorkspace !== null ? { workspace: effectiveWorkspace } : {}),
        ...(effectiveProjectId !== undefined ? { projectId: effectiveProjectId } : {}),
        ...(query.taskId !== undefined ? { taskId: query.taskId } : {}),
      };
      const hostVerdict = yield* Effect.suspend(() => {
        const raw = options.verifyLiveWriteAuthorization!(authInput);
        if (Effect.isEffect(raw)) {
          return raw;
        }
        return Effect.tryPromise({
          try: () => Promise.resolve(raw),
          catch: () => ({ allowed: false as const, reason: "live_auth_failed" }),
        });
      }).pipe(
        Effect.catchCause(() =>
          Effect.succeed({ allowed: false as const, reason: "live_auth_failed" }),
        ),
      );
      if (!hostVerdict || hostVerdict.allowed !== true) {
        return false;
      }
    }

    return isRunWriteAllowed(query);
  });

  const resolveRootSync = (input: {
    readonly projectId?: string | null | undefined;
    readonly workspaceRoot?: string | null | undefined;
    readonly scratchCwd?: string | null | undefined;
  }) =>
    resolveArtifactStorageRoot({
      platform,
      config,
      projectId: input.projectId,
      workspaceRoot: input.workspaceRoot,
      scratchCwd: input.scratchCwd,
      documentsDir: options?.documentsDir ?? undefined,
      dataDir,
      probeDrives: options?.probeDrives,
      realpathSync: options?.realpathSync,
    });

  const notifyArtifactInvalidated = Effect.fnUntraced(function* (artifactId: string, reason: string) {
    if (options?.onArtifactInvalidated === undefined) return;
    yield* Effect.tryPromise({
      try: () => Promise.resolve(options.onArtifactInvalidated!(artifactId, reason)),
      catch: () => undefined,
    }).pipe(Effect.ignore);
  });

  const hasOwnershipChanged = (existing: ArtifactRecord | undefined, next: ArtifactRecord): boolean => {
    if (existing === undefined) return false;
    if (existing.threadId !== next.threadId) return true;
    if ((existing.projectId ?? null) !== (next.projectId ?? null)) return true;
    const prevWs = normalizeWorkspaceCompareKey(existing.workspaceRoot);
    const nextWs = normalizeWorkspaceCompareKey(next.workspaceRoot);
    return prevWs !== "" && nextWs !== "" && prevWs !== nextWs;
  };

  const persistUpsert = Effect.fnUntraced(function* (record: ArtifactRecord) {
    memoryStore.set(record.artifactId, record);
    yield* upsertRow(record);
  });

  const removeArtifactRecord = Effect.fnUntraced(function* (artifactId: string) {
    memoryStore.delete(artifactId);
    if (sqlAvailable && sql !== undefined) {
      const nowMs = Date.now();
      yield* sql`UPDATE xtwork_artifacts SET deleted_at = ${nowMs} WHERE artifact_id = ${artifactId}`.pipe(
        Effect.orElseSucceed(() => undefined),
      );
    }
    yield* notifyArtifactInvalidated(artifactId, "artifact_removed");
  });

  const lookupArtifact = Effect.fnUntraced(function* (artifactId: string) {
    const memoryHit = memoryStore.get(artifactId);
    if (memoryHit !== undefined) return memoryHit;
    if (!sqlAvailable || sql === undefined) return undefined;
    const rows = yield* sql<ArtifactRow>`SELECT * FROM xtwork_artifacts WHERE artifact_id = ${artifactId} AND deleted_at IS NULL LIMIT 1`.pipe(
      Effect.orElseSucceed(() => [] as ReadonlyArray<ArtifactRow>),
    );
    const row = rows[0];
    if (row === undefined) return undefined;
    return rowToRecord(row);
  });

  const lookupArtifactStrict = Effect.fnUntraced(function* (artifactId: string) {
    if (sqlAvailable && sql !== undefined) {
      const rows = yield* sql<ArtifactRow>`SELECT * FROM xtwork_artifacts WHERE artifact_id = ${artifactId} AND deleted_at IS NULL LIMIT 1`;
      const row = rows[0];
      if (row !== undefined) return rowToRecord(row);
      memoryStore.delete(artifactId);
      return undefined;
    }
    return memoryStore.get(artifactId);
  });

  const ownerWakeHandler = options?.dispatchOwnerWake;
  const verifyOwnerWakeOwnership = options?.verifyOwnerWakeOwnership;
  const notifyUntrustedWake = options?.notifyUntrustedWake;

  const handleWake = async (params: WakeDeliverParams) => {
    const source = params.source;
    const sourceRecord = isRecord(source) ? source : {};
    const rawFromKind = typeof source?.from?.kind === "string" ? source.from.kind : "";
    const sourceKind = typeof source?.kind === "string" ? source.kind : "";
    const rawText = typeof params.text === "string" ? params.text : "";
    const artifactUrl = typeof params.artifact === "string" ? params.artifact.trim() : "";
    const artifactId =
      normalizeNonEmpty(sourceRecord.artifactId) ??
      (artifactUrl !== "" ? artifactIdFromUrl(artifactUrl) : undefined) ??
      "";
    const incomingThreadId = normalizeNonEmpty(params.session) ?? null;
    const incomingWorkspace = normalizeNonEmpty(params.workspace) ?? null;
    const base = {
      threadId: incomingThreadId,
      workspace: incomingWorkspace,
      artifactId,
      artifactUrl,
      text: rawText,
    };

    const nonOwnerHeader = hasNonOwnerWakeHeader(rawText);
    const isVerifiedOwner =
      rawFromKind === "owner" && sourceKind === "open-artifacts.event" && !nonOwnerHeader;

    if (!isVerifiedOwner) {
      if (notifyUntrustedWake === undefined) {
        return "failed" as const;
      }
      const untrustedFromKind = nonOwnerHeader && rawFromKind === "owner" ? "collaborator" : rawFromKind;
      try {
        const notifyOutcome = await notifyUntrustedWake({
          ...base,
          sourceKind,
          fromKind: untrustedFromKind,
        });
        if (notifyOutcome === false || notifyOutcome === "failed") {
          return "failed" as const;
        }
        if (notifyOutcome === "delivered" || notifyOutcome === true) {
          return "delivered" as const;
        }
        if (notifyOutcome === "queued") {
          return "queued" as const;
        }
        if (isRecord(notifyOutcome)) {
          if (notifyOutcome.status === "delivered") {
            return "delivered" as const;
          }
          if (notifyOutcome.status === "queued") {
            return "queued" as const;
          }
          return "failed" as const;
        }
        return "queued" as const;
      } catch {
        return "failed" as const;
      }
    }

    if (ownerWakeHandler === undefined) {
      return "failed" as const;
    }
    if (artifactId === "") {
      return "failed" as const;
    }
    if (artifactUrl !== "" && (!isValidArtifactUrl(artifactUrl) || artifactIdFromUrl(artifactUrl) !== artifactId)) {
      return "failed" as const;
    }

    let artifactRecord: ArtifactRecord | undefined;
    try {
      artifactRecord = await Effect.runPromise(lookupArtifactStrict(artifactId));
    } catch {
      return "failed" as const;
    }
    if (artifactRecord === undefined) {
      return "failed" as const;
    }
    if (artifactUrl !== "" && artifactRecord.artifactUrl !== artifactUrl) {
      return "failed" as const;
    }

    const ownedThreadId = normalizeNonEmpty(artifactRecord.threadId);
    if (ownedThreadId === undefined) {
      return "failed" as const;
    }
    if (incomingThreadId !== null && incomingThreadId !== ownedThreadId) {
      return "failed" as const;
    }

    const ownedWorkspace = normalizeNonEmpty(artifactRecord.workspaceRoot) ?? null;
    if (
      incomingWorkspace !== null &&
      ownedWorkspace !== null &&
      normalizeWorkspaceCompareKey(incomingWorkspace) !== normalizeWorkspaceCompareKey(ownedWorkspace)
    ) {
      return "failed" as const;
    }

    const livePolicy = inspectXtworkThreadWritePolicy(ownedThreadId);
    if (livePolicy.protected || livePolicy.readOnly || livePolicy.failClosed) {
      return "failed" as const;
    }

    const trackedSession = sessions.get(ownedThreadId);
    if (trackedSession !== undefined) {
      if (trackedSession.readOnly || trackedSession.protected) {
        return "failed" as const;
      }
      if (
        artifactRecord.projectId !== null &&
        artifactRecord.projectId !== undefined &&
        trackedSession.projectId !== null &&
        trackedSession.projectId !== artifactRecord.projectId
      ) {
        return "failed" as const;
      }
      if (
        ownedWorkspace !== null &&
        normalizeWorkspaceCompareKey(trackedSession.workspace) !== normalizeWorkspaceCompareKey(ownedWorkspace)
      ) {
        return "failed" as const;
      }
    }

    const normalizedRequests = normalizeExplicitOwnerWakeRequests({
      artifactId,
      threadId: ownedThreadId,
      text: rawText,
      source,
    });
    if (normalizedRequests.length === 0) {
      return "failed" as const;
    }

    if (verifyOwnerWakeOwnership !== undefined) {
      try {
        const verdict = await verifyOwnerWakeOwnership({
          artifact: artifactRecord,
          threadId: ownedThreadId,
          workspace: incomingWorkspace ?? ownedWorkspace,
          projectId: artifactRecord.projectId ?? null,
        });
        if (!verdict || verdict.valid !== true) {
          return "failed" as const;
        }
      } catch {
        return "failed" as const;
      }
    }

    const firstRequest = normalizedRequests[0];
    try {
      const outcome = await ownerWakeHandler({
        threadId: ownedThreadId,
        workspace: incomingWorkspace ?? ownedWorkspace,
        artifactId,
        artifactUrl: artifactRecord.artifactUrl,
        projectId: artifactRecord.projectId ?? null,
        text: rawText,
        ...(firstRequest !== undefined ? { userText: firstRequest.userText } : {}),
        ...(firstRequest?.selectionSnapshot !== undefined
          ? { selectionSnapshot: firstRequest.selectionSnapshot }
          : {}),
        ...(firstRequest?.attachments !== undefined ? { attachments: firstRequest.attachments } : {}),
        ...(Array.isArray(source?.requests) ? { requests: source.requests } : {}),
        normalizedRequests,
      });
      if (!isRecord(outcome) || outcome.accepted !== true) {
        return "failed" as const;
      }
      if (outcome.status === "delivered") {
        return "delivered" as const;
      }
      if (outcome.status === "resumed") {
        return "resumed" as const;
      }
      if (outcome.status === "queued") {
        return "queued" as const;
      }
      return "failed" as const;
    } catch {
      return "failed" as const;
    }
  };

  const handleOpen = (request: {
    readonly session: string | null;
    readonly url: string;
    readonly viewUrl: string;
    readonly title?: string;
  }): boolean => {
    const artifactId = artifactIdFromUrl(request.url) ?? request.url;
    void Promise.resolve(
      Effect.runPromise(
        Effect.gen(function* () {
          const existing = yield* lookupArtifact(artifactId);
          emitEvent({
            type: "artifact_open_requested",
            threadId: request.session,
            artifactId,
            artifactUrl: request.url,
            viewUrl: request.viewUrl,
            title: request.title ?? existing?.title ?? artifactId,
            artifactType: existing?.artifactType ?? "page",
          });
        }),
      ),
    ).catch(() => undefined);
    return true;
  };

  const harnessFactory =
    options?.harnessFactory ??
    ((harnessOptions: Record<string, unknown>) =>
      createHarness(harnessOptions as unknown as Parameters<typeof createHarness>[0]));

  const skillInfo = (() => {
    try {
      return localSkill({
        agentName: "小瞳",
        builtins: OPEN_ARTIFACTS_BUILTIN_TYPES,
        cards: true,
        form: "entry",
      });
    } catch {
      return { prompt: undefined, content: undefined, etag: undefined };
    }
  })();

  const gatewaySource: GatewayBridgeSource | null =
    serverSettings?.bundledPi !== undefined || modelChannels !== undefined
      ? {
          getGatewayPort: () => serverSettings?.bundledPi?.port,
          getGatewayToken: () => serverSettings?.bundledPi?.gatewayToken,
          getChannelsSnapshot: () => {
            if (modelChannels === undefined) return null;
            const state = modelChannels.manager.getState();
            return {
              channels: state.channels,
              defaultModelSlug: state.defaultModelSlug,
            };
          },
        }
      : null;

  const resolvedModelTargetFn =
    options?.resolveModelTarget ??
    (gatewaySource !== null ? createGatewayModelTargetResolver(gatewaySource) : undefined);

  const sampleBridge =
    options?.sample ??
    createArtifactsSampleBridge({
      ...(options?.sampleBridgeOptions ?? {}),
      ...(options?.sampleRunner !== undefined ? { sampleRunner: options.sampleRunner } : {}),
      ...(resolvedModelTargetFn !== undefined ? { resolveModelTarget: resolvedModelTargetFn } : {}),
    });

  const mediaBridge =
    options?.media ??
    createArtifactsMediaBridge({
      ...(options?.mediaBridgeOptions ?? {}),
      ...(options?.mediaBackends !== undefined ? { backends: options.mediaBackends } : {}),
    });

  const startSessionBridge =
    options?.startSession ??
    createStartSessionBridge({
      ...(options?.dispatchStartSession !== undefined
        ? { dispatchStartSession: options.dispatchStartSession }
        : {}),
      fallbackStartSession: async (request: StartSessionRequest) => {
        const existing = await Effect.runPromise(lookupArtifact(request.artifact.id));
        if (existing === undefined) return false;
        return {
          ...(existing.threadId ? { session: existing.threadId } : {}),
          ...(existing.workspaceRoot ? { workspace: existing.workspaceRoot } : {}),
        };
      },
    });

  const resolvedSessionModelsFn =
    options?.resolveSessionModels ??
    (gatewaySource !== null ? createGatewaySessionModelsResolver(gatewaySource) : undefined);

  const sessionModelsBridge =
    options?.sessionModels ??
    createSessionModelsBridge({
      ...(resolvedSessionModelsFn !== undefined
        ? { resolveSessionModels: resolvedSessionModelsFn }
        : {}),
    });

  const daemonEnv: Readonly<Record<string, string | undefined>> = {
    OPEN_ARTIFACTS_STATISTICS: "off",
    OPEN_ARTIFACTS_DOWNLOADS: "folder",
  };

  const harness = yield* Effect.tryPromise({
    try: () =>
      harnessFactory({
        harness: "xtwork",
        agentName: "小瞳",
        commands: ["artifact", "open-artifacts"],
        home: privateHomeDir,
        host: {
          title: "小瞳 Work",
          types: {
            builtins: [...OPEN_ARTIFACTS_BUILTIN_TYPES],
            thirdParty: "scriptless",
            local: false,
          },
          marketplaces: { default: [], userAdded: false },
        },
        ...(options?.runtimeDir
          ? { runtime: { dir: options.runtimeDir, version: "0.40.4", update: "bundled" } }
          : {}),
        daemon: {
          endWithApp: process.platform === "win32",
          env: daemonEnv,
        },
        embed: { origins: [serverOrigin], mode: "frame", remote: "deny" },
        caps: { wake: { resume: true }, tools: "native", library: "cards" },
        autoStart: options?.autoStart,
        wake: handleWake,
        open: handleOpen,
        sample: sampleBridge,
        media: mediaBridge,
        startSession: startSessionBridge,
        sessionModels: sessionModelsBridge,
      }),
    catch: () =>
      new ArtifactsServiceError({
        status: 503,
        message: "Open Artifacts 服务初始化失败。",
        code: "ARTIFACTS_HARNESS_INIT_FAILED",
      }),
  });

  harness.on("artifact", (report) => {
    void Promise.resolve(
      Effect.runPromise(
        Effect.gen(function* () {
          const harnessArtifact = report.artifact;
          const artifactId = harnessArtifact.id;
          if (report.change === "removed") {
            const existing = yield* lookupArtifact(artifactId);
            yield* removeArtifactRecord(artifactId);
            emitEvent({
              type: "artifact_removed",
              artifactId,
              threadId: report.session ?? existing?.threadId ?? "",
            });
            return;
          }
          if (!isOpenArtifactType(harnessArtifact.type)) return;
          const existing = yield* lookupArtifact(artifactId);
          const trackedSession = report.session ? sessions.get(report.session) : undefined;
          const nowMs = Date.now();
          const record: ArtifactRecord = {
            artifactId,
            artifactUrl: harnessArtifact.url,
            artifactType: harnessArtifact.type as OpenArtifactType,
            title: harnessArtifact.title || existing?.title || artifactId,
            rootPath: existing?.rootPath ?? "",
            workspaceRoot: report.workspace ?? trackedSession?.workspace ?? existing?.workspaceRoot ?? "",
            projectId: existing?.projectId ?? trackedSession?.projectId ?? null,
            threadId: report.session ?? existing?.threadId ?? "",
            runId: existing?.runId ?? null,
            messageId: existing?.messageId ?? null,
            teamChannelId: existing?.teamChannelId ?? null,
            teamMessageId: existing?.teamMessageId ?? null,
            leaderTaskId: existing?.leaderTaskId ?? null,
            discussionGroupId: existing?.discussionGroupId ?? null,
            sourceMode: existing?.sourceMode ?? "native_tool",
            validationStatus: existing?.validationStatus ?? "pending",
            validationSummary: existing?.validationSummary ?? null,
            viewUrl: harnessArtifact.viewUrl ?? existing?.viewUrl ?? null,
            thumbnailUrl: harnessArtifact.thumbnail ?? existing?.thumbnailUrl ?? null,
            createdAt: existing?.createdAt ?? nowMs,
            updatedAt: nowMs,
          };
          if (hasOwnershipChanged(existing, record)) {
            yield* notifyArtifactInvalidated(artifactId, "ownership_changed");
          }
          yield* persistUpsert(record).pipe(Effect.ignore);
          emitEvent({ type: "artifact_upserted", artifact: record });
        }),
      ),
    ).catch(() => undefined);
  });

  const attachSession = Effect.fnUntraced(function* (input: AttachSessionInput) {
    const threadId = normalizeNonEmpty(input.threadId);
    if (threadId === undefined) {
      return yield* new ArtifactsServiceError({ status: 400, message: "缺少会话 ID。" });
    }
    const runId = normalizeNonEmpty(input.runId);
    const attemptId = normalizeNonEmpty(input.attemptId);
    const live = inspectXtworkThreadWritePolicy(threadId, runId);
    let isProtected = input.protected === true || live.protected;
    let readOnly = input.readOnly === true || isProtected || live.readOnly || live.failClosed;
    const policyVersion = normalizeNonEmpty(input.policyVersion) ?? live.policyDigest ?? "default";
    if (runId !== undefined) {
      const bound = recordRunConstraint({
        threadId,
        runId,
        attemptId: attemptId ?? null,
        workspace: input.workspace,
        projectId: input.projectId ?? null,
        readOnly,
        protected: isProtected,
        policyVersion,
        verified: !live.failClosed,
      });
      readOnly = bound.readOnly;
      isProtected = bound.protected;
    }
    const previous = sessions.get(threadId);
    if (previous !== undefined && previous.workspace !== input.workspace) {
      yield* Effect.tryPromise({
        try: () => harness.detach({ session: threadId, workspace: previous.workspace }),
        catch: () => undefined,
      }).pipe(Effect.ignore);
      sessions.delete(threadId);
    }
    yield* Effect.tryPromise({
      try: () =>
        harness.attach({
          session: threadId,
          workspace: input.workspace,
          ...(input.title !== undefined ? { title: input.title } : {}),
          status: "running",
          role: "agent",
          ...(readOnly ? { may: { create: false, modify: false, remove: false } } : {}),
        }),
      catch: () =>
        new ArtifactsServiceError({
          status: 503,
          message: "Open Artifacts 会话挂载失败。",
          code: "ARTIFACTS_ATTACH_FAILED",
        }),
    }).pipe(
      Effect.tapError(() =>
        Effect.gen(function* () {
          sessions.delete(threadId);
          yield* Effect.tryPromise({
            try: () => harness.detach({ session: threadId, workspace: input.workspace }),
            catch: () => undefined,
          }).pipe(Effect.ignore);
        }),
      ),
    );
    sessions.set(threadId, {
      workspace: input.workspace,
      readOnly,
      protected: isProtected,
      verified: !live.failClosed,
      projectId: input.projectId ?? null,
      hasExplicitProjectId: input.projectId !== undefined,
      title: input.title,
      ...(runId !== undefined ? { runId } : {}),
      ...(attemptId !== undefined ? { attemptId } : {}),
      policyVersion,
    });
  });

  const markSessionIdle = Effect.fnUntraced(function* (input: {
    readonly threadId: string;
    readonly workspace: string;
    readonly runId?: string;
  }) {
    if (input.runId !== undefined) {
      const activeRun = activeRunByThread.get(input.threadId);
      if (activeRun !== undefined && activeRun.runId !== input.runId) {
        return;
      }
      const tracked = sessions.get(input.threadId);
      if (tracked === undefined) {
        return;
      }
      if (tracked.runId !== undefined && tracked.runId !== input.runId) {
        return;
      }
    }
    yield* Effect.tryPromise({
      try: () => harness.status({ session: input.threadId, workspace: input.workspace }, "idle"),
      catch: () =>
        new ArtifactsServiceError({
          status: 503,
          message: "Open Artifacts 会话状态更新失败。",
          code: "ARTIFACTS_STATUS_FAILED",
        }),
    });
  });

  const detachSession = Effect.fnUntraced(function* (input: {
    readonly threadId: string;
    readonly workspace?: string;
  }) {
    const threadId = normalizeNonEmpty(input.threadId);
    if (threadId === undefined) return;
    const tracked = sessions.get(threadId);
    const workspace = normalizeNonEmpty(input.workspace) ?? tracked?.workspace;
    if (workspace === undefined) {
      sessions.delete(threadId);
      activeRunByThread.delete(threadId);
      invalidateThreadRunConstraints(threadId);
      return;
    }
    yield* Effect.tryPromise({
      try: () => harness.detach({ session: threadId, workspace }),
      catch: () =>
        new ArtifactsServiceError({
          status: 503,
          message: "Open Artifacts 会话卸载失败。",
          code: "ARTIFACTS_DETACH_FAILED",
        }),
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          sessions.delete(threadId);
          activeRunByThread.delete(threadId);
          invalidateThreadRunConstraints(threadId);
        }),
      ),
    );
  });

  const isSessionAttached = (threadId: string): boolean => sessions.has(threadId);

  const getAttachedWorkspace = (threadId: string): string | undefined =>
    sessions.get(threadId)?.workspace;

  const getAttachedProjectId = (threadId: string): string | null | undefined =>
    sessions.get(threadId)?.projectId;

  const buildTurnInstructions = Effect.fnUntraced(function* (input: {
    readonly threadId: string;
    readonly workspace: string;
    readonly projectId?: string | null;
    readonly scratchCwd?: string | null;
    readonly isDiscussionSummary?: boolean;
    readonly readOnly?: boolean;
    readonly runId?: string;
  }) {
    if (
      input.readOnly === true ||
      !isRunWriteAllowed({
        threadId: input.threadId,
        runId: input.runId,
        workspace: input.workspace || input.scratchCwd,
        projectId: input.projectId,
      })
    ) {
      return "";
    }
    const resolution = resolveRootSync({
      projectId: input.projectId,
      workspaceRoot: input.workspace,
      scratchCwd: input.scratchCwd,
    });
    const threshold =
      config.enforcementMode === "strict"
        ? "400 字且含任意标题/表格/5 项以上列表/Mermaid 图"
        : "1200 字且含多级标题/表格/Mermaid 图";
    const lines = [
      "<open_artifacts_policy>",
      "本环境已统一接入 Open Artifacts（小瞳 Work 私有化实例）。所有可审阅、可编辑、可汇报的成果与讨论总结必须产出为 Open Artifacts 作品，禁止以散装文件或超长纯文本敷衍交付。",
      `- 强制模式：${config.enforcementMode}（阈值：${threshold}）`,
      `- 产物落盘根目录：${resolution.effectiveRoot}`,
      `- 可用类型：${OPEN_ARTIFACTS_BUILTIN_TYPES.join(", ")}`,
      "- 必须调用 Artifact / ArtifactData / ArtifactComments 工具创建与维护作品；讨论总结、方案对比、排期表、汇报 PPT、设计稿、架构图、数据看板一律走 Open Artifacts。",
      "- 团队/多模型/子任务汇总、领航员工作线程报告属于强制类 A，必须产出 docs（或匹配类型）作品。",
      "- 禁止直接写入散装 .html/.pptx/.docx/.xlsx 报告文件作为最终交付；写盘的作品文件必须位于已注册 Artifact 目录内。",
      ...(input.isDiscussionSummary === true
        ? ["- 当前回合为讨论汇总场景：本轮必须产出至少一个 Open Artifacts 作品。"]
        : []),
    ];
    if (typeof skillInfo.prompt === "string" && skillInfo.prompt.trim() !== "") {
      lines.push("", "<skill>", skillInfo.prompt.trim(), "</skill>");
    }
    lines.push("</open_artifacts_policy>");
    return lines.join("\n");
  });

  const resolveCallerWorkspace = (caller: ArtifactToolCaller): string => {
    const explicit = normalizeNonEmpty(caller.workspace);
    if (explicit !== undefined) return explicit;
    return sessions.get(caller.threadId)?.workspace ?? "";
  };

  const callTool = Effect.fnUntraced(function* (
    name: string,
    args: Record<string, unknown>,
    caller: ArtifactToolCaller,
  ) {
    if (name !== "Artifact" && name !== "ArtifactData" && name !== "ArtifactComments") {
      return yield* new ArtifactsServiceError({
        status: 400,
        message: `不支持的 Open Artifacts 工具：${name}`,
        code: "ARTIFACTS_UNKNOWN_TOOL",
      });
    }
    const action = typeof args.action === "string" ? args.action.trim().toLowerCase() : "";
    const allowedActions = READ_ONLY_TOOL_ACTIONS[name];
    const isReadOnlyAction = allowedActions !== undefined && action !== "" && allowedActions.has(action);
    if (!isReadOnlyAction) {
      const writeAllowed = yield* verifyRunWriteAllowed(caller);
      if (!writeAllowed) {
        return yield* new ArtifactsServiceError({
          status: 403,
          message: "当前会话为只读模式，无法写入 Open Artifacts 作品。",
          code: "ARTIFACTS_READ_ONLY",
        });
      }
    }
    const workspace = resolveCallerWorkspace(caller);
    const result = yield* Effect.tryPromise({
      try: () => harness.call(name, args, { session: caller.threadId, workspace }),
      catch: () =>
        new ArtifactsServiceError({
          status: 503,
          message: `Open Artifacts 工具调用失败：${name}`,
          code: "ARTIFACTS_TOOL_CALL_FAILED",
        }),
    });
    const structuredContent = result.structuredContent ?? (Array.isArray(result.content) ? undefined : result);
    const shaped: ArtifactToolResult = {
      content: Array.isArray(result.content) ? result.content : [],
      isError: result.isError === true || result.error !== undefined || result.ok === false,
      ...(structuredContent !== undefined ? { structuredContent } : {}),
    };

    if (name === "Artifact" && (args.action === "publish" || args.action === "adopt")) {
      const identity = extractArtifactIdentity(shaped);
      if (identity !== null) {
        const existing = yield* lookupArtifact(identity.artifactId);
        const stillAllowed = yield* verifyRunWriteAllowed(caller);
        if (!stillAllowed) {
          return yield* new ArtifactsServiceError({
            status: 403,
            message: "当前会话为只读模式，无法写入 Open Artifacts 作品。",
            code: "ARTIFACTS_READ_ONLY",
          });
        }
        const nowMs = Date.now();
        const typeFromArgs = isOpenArtifactType(args.type) ? args.type : undefined;
        const typeUrl = normalizeNonEmpty(result.type_url) ?? normalizeNonEmpty(args.type_url) ?? "";
        const typeFromUrl = (() => {
          const match = /^open-artifacts:\/\/type\/([a-z-]+)/u.exec(typeUrl);
          return match !== null && isOpenArtifactType(match[1]) ? match[1] : undefined;
        })();
        const artifactType: OpenArtifactType =
          existing?.artifactType ?? typeFromArgs ?? typeFromUrl ?? "docs";
        const record: ArtifactRecord = {
          artifactId: identity.artifactId,
          artifactUrl: identity.artifactUrl,
          artifactType,
          title:
            normalizeNonEmpty(args.title) ?? existing?.title ?? identity.artifactId,
          rootPath: validateArtifactStorageRootPath(normalizeNonEmpty(result.root) ?? "", {
            platform, realpathSync: options?.realpathSync,
          }) ?? existing?.rootPath ?? "",
          workspaceRoot: workspace || existing?.workspaceRoot || "",
          projectId: caller.projectId ?? existing?.projectId ?? null,
          threadId: caller.threadId,
          runId: caller.runId ?? existing?.runId ?? null,
          messageId: caller.messageId ?? existing?.messageId ?? null,
          teamChannelId: existing?.teamChannelId ?? null,
          teamMessageId: existing?.teamMessageId ?? null,
          leaderTaskId: existing?.leaderTaskId ?? null,
          discussionGroupId: existing?.discussionGroupId ?? null,
          sourceMode: existing?.sourceMode ?? "native_tool",
          validationStatus: existing?.validationStatus ?? "pending",
          validationSummary: existing?.validationSummary ?? null,
          viewUrl: normalizeNonEmpty(result.view_url) ?? existing?.viewUrl ?? null,
          thumbnailUrl: existing?.thumbnailUrl ?? null,
          createdAt: existing?.createdAt ?? nowMs,
          updatedAt: nowMs,
        };
        yield* persistUpsert(record);
        emitEvent({ type: "artifact_upserted", artifact: record });
      }
    }
    return shaped;
  });

  const reportWrites = Effect.fnUntraced(function* (
    paths: readonly string[],
    caller: {
      readonly threadId: string;
      readonly workspace: string;
      readonly runId?: string;
      readonly attemptId?: string;
      readonly projectId?: string | null;
      readonly taskId?: string | null;
      readonly readOnly?: boolean;
      readonly requireVerifiedRunConstraint?: boolean;
      readonly requireAttachedSession?: boolean;
    },
  ) {
    const writeAllowed = yield* verifyRunWriteAllowed(caller);
    if (!writeAllowed) {
      return yield* new ArtifactsServiceError({
        status: 403,
        message: "当前会话为只读模式，无法上报 Open Artifacts 写入。",
        code: "ARTIFACTS_READ_ONLY",
      });
    }
    const workspace = normalizeNonEmpty(caller.workspace) ?? sessions.get(caller.threadId)?.workspace ?? "";
    yield* Effect.tryPromise({
      try: () => harness.wrote([...paths], { session: caller.threadId, workspace }),
      catch: () =>
        new ArtifactsServiceError({
          status: 503,
          message: "Open Artifacts 写入上报失败。",
          code: "ARTIFACTS_WROTE_FAILED",
        }),
    });
  });

  const listArtifacts = Effect.fnUntraced(function* (filter?: {
    readonly threadId?: string;
    readonly runId?: string;
    readonly projectId?: string;
    readonly teamChannelId?: string;
    readonly leaderTaskId?: string;
    readonly discussionGroupId?: string;
  }) {
    const records = yield* selectRows(filter);
    return [...records].sort((a, b) => b.updatedAt - a.updatedAt);
  });

  const getArtifact = Effect.fnUntraced(function* (artifactId: string) {
    return yield* lookupArtifact(artifactId);
  });

  const getViewUrl = Effect.fnUntraced(function* (artifactId: string) {
    const record = yield* lookupArtifact(artifactId);
    if (record === undefined) return null;
    const resolved = yield* Effect.promise(
      () => harness.viewUrl(record.artifactUrl).catch(() => null),
    );
    return resolved ?? record.viewUrl ?? null;
  });

  const getArtifactSnapshot = Effect.fnUntraced(function* (artifactId: string) {
    const record = yield* lookupArtifact(artifactId);
    if (record === undefined) {
      return yield* new ArtifactsServiceError({
        status: 404,
        message: "找不到指定的产物。",
        code: "ARTIFACTS_NOT_FOUND",
      });
    }
    const workspace = sessions.get(record.threadId)?.workspace ?? record.workspaceRoot;
    const readResult = yield* Effect.tryPromise({
      try: () =>
        harness.call(
          "Artifact",
          { action: "read", url: record.artifactUrl },
          { session: record.threadId, workspace },
        ),
      catch: () => undefined,
    }).pipe(Effect.orElseSucceed(() => undefined));

    const contentParts: string[] = [];
    if (readResult !== undefined && readResult.isError !== true) {
      for (const part of Array.isArray(readResult.content) ? readResult.content : []) {
        if (typeof part?.text === "string" && part.text.trim() !== "") {
          contentParts.push(part.text);
        }
      }
      if (contentParts.length === 0 && isRecord(readResult.structuredContent)) {
        const formatted = stringifyPrettySafe(readResult.structuredContent);
        if (formatted !== null) {
          contentParts.push(formatted);
        }
      }
    }
    const content = contentParts
      .join("\n\n")
      .slice(0, 200_000)
      .replace(/https?:\/\/(?:127\.0\.0\.1|localhost|0\.0\.0\.0|\[::1\])(?::\d+)?(?:\/[^\s"'<>]*)?/giu, "[local-url-redacted]");
    const generatedAt = Date.now();
    const escapedTitle = escapeHtmlEntities(record.title);
    const escapedType = escapeHtmlEntities(record.artifactType);
    const escapedContent = escapeHtmlEntities(content);
    const html = [
      "<!doctype html>",
      '<html lang="zh-CN"><head><meta charset="utf-8"/>',
      '<meta name="viewport" content="width=device-width, initial-scale=1"/>',
      `<title>${escapedTitle}</title>`,
      "<style>",
      "body{margin:0;padding:32px 24px;font-family:system-ui,-apple-system,sans-serif;background:#f8f8f6;color:#1c1c1a}",
      "main{max-width:860px;margin:0 auto;background:#fff;border:1px solid #e2e0da;border-radius:12px;padding:24px 28px}",
      "h1{font-size:20px;margin:0 0 4px}",
      ".meta{font-size:12px;color:#6b6a66;margin-bottom:16px}",
      "pre{white-space:pre-wrap;word-break:break-word;font-size:13px;line-height:1.7;margin:0;font-family:ui-monospace,monospace}",
      "</style></head><body><main>",
      `<h1>${escapedTitle}</h1>`,
      `<div class="meta">${escapedType} · 只读快照</div>`,
      `<pre>${escapedContent}</pre>`,
      "</main></body></html>",
    ].join("");
    const data: Record<string, unknown> = {
      artifactId: record.artifactId,
      artifactUrl: record.artifactUrl,
      artifactType: record.artifactType,
      title: record.title,
      validationStatus: record.validationStatus,
      sourceMode: record.sourceMode,
      updatedAt: record.updatedAt,
      content,
    };
    return {
      artifactId: record.artifactId,
      artifactUrl: record.artifactUrl,
      artifactType: record.artifactType,
      title: record.title,
      validationStatus: record.validationStatus,
      html,
      data,
      generatedAt,
    } satisfies ArtifactSnapshotPayload;
  });

  const exportArtifact = Effect.fnUntraced(function* (artifactId: string, format: string) {
    const record = yield* lookupArtifact(artifactId);
    if (record === undefined) {
      return yield* new ArtifactsServiceError({
        status: 404,
        message: "找不到指定的产物。",
        code: "ARTIFACTS_NOT_FOUND",
      });
    }
    const trimmedFormat = normalizeNonEmpty(format);
    if (trimmedFormat === undefined) {
      return yield* new ArtifactsServiceError({ status: 400, message: "缺少导出格式。" });
    }
    const workspace = sessions.get(record.threadId)?.workspace ?? record.workspaceRoot;
    const result = yield* Effect.tryPromise({
      try: () =>
        harness.call(
          "Artifact",
          { action: "export", url: record.artifactUrl, format: trimmedFormat },
          { session: record.threadId, workspace },
        ),
      catch: () =>
        new ArtifactsServiceError({
          status: 503,
          message: "Open Artifacts 导出失败。",
          code: "ARTIFACTS_EXPORT_FAILED",
        }),
    });
    return {
      content: Array.isArray(result.content) ? result.content : [],
      ...(result.isError !== undefined ? { isError: result.isError } : {}),
      ...(result.structuredContent !== undefined
        ? { structuredContent: result.structuredContent }
        : {}),
    } satisfies ArtifactToolResult;
  });

  const openArtifact = Effect.fnUntraced(function* (input: {
    readonly artifactId?: string;
    readonly artifactUrl?: string;
    readonly threadId?: string | null;
  }) {
    const rawInputUrl = input.artifactUrl;
    if (rawInputUrl !== undefined && !isValidArtifactUrl(rawInputUrl)) {
      return yield* new ArtifactsServiceError({
        status: 400,
        message: "无效的产物链接：仅支持 open-artifacts://artifact/<id>。",
        code: "ARTIFACTS_INVALID_URL",
      });
    }
    let artifactUrl = normalizeNonEmpty(rawInputUrl);
    let record: ArtifactRecord | undefined;
    const requestedId = normalizeNonEmpty(input.artifactId);
    if (requestedId !== undefined) {
      record = yield* lookupArtifact(requestedId);
      if (record === undefined) {
        return yield* new ArtifactsServiceError({
          status: 404,
          message: "找不到指定的产物。",
          code: "ARTIFACTS_NOT_FOUND",
        });
      }
      artifactUrl = record.artifactUrl;
    }
    if (artifactUrl === undefined) {
      return yield* new ArtifactsServiceError({ status: 400, message: "缺少产物标识。" });
    }
    if (!isValidArtifactUrl(artifactUrl)) {
      return yield* new ArtifactsServiceError({
        status: 400,
        message: "无效的产物链接：仅支持 open-artifacts://artifact/<id>。",
        code: "ARTIFACTS_INVALID_URL",
      });
    }
    const canonicalUrl = artifactUrl.trim();
    const resolvedId = requestedId ?? extractArtifactIdFromUrl(canonicalUrl);
    if (resolvedId === null) {
      return yield* new ArtifactsServiceError({
        status: 400,
        message: "无效的产物链接：仅支持 open-artifacts://artifact/<id>。",
        code: "ARTIFACTS_INVALID_URL",
      });
    }
    if (record === undefined) {
      record = yield* lookupArtifact(resolvedId);
    }
    const workspace =
      record !== undefined
        ? sessions.get(record.threadId)?.workspace ?? record.workspaceRoot
        : "";
    const opened = yield* Effect.tryPromise({
      try: () =>
        harness.open(canonicalUrl, {
          session: input.threadId ?? record?.threadId ?? null,
          workspace,
        }),
      catch: () =>
        new ArtifactsServiceError({
          status: 503,
          message: "Open Artifacts 打开失败。",
          code: "ARTIFACTS_OPEN_FAILED",
        }),
    });
    const lookedUp = yield* Effect.promise(() => harness.viewUrl(canonicalUrl).catch(() => null));
    const viewUrl = normalizeNonEmpty(opened.view_url) ?? lookedUp ?? record?.viewUrl ?? null;
    emitEvent({
      type: "artifact_open_requested",
      threadId: input.threadId ?? record?.threadId ?? null,
      artifactId: resolvedId,
      artifactUrl: canonicalUrl,
      viewUrl: viewUrl ?? "",
      title: record?.title ?? resolvedId,
      artifactType: record?.artifactType ?? "page",
    });
    return { opened: opened.opened, viewUrl };
  });

  const recordArtifact = Effect.fnUntraced(function* (record: ArtifactRecord) {
    if (!isOpenArtifactType(record.artifactType)) {
      return yield* new ArtifactsServiceError({
        status: 400,
        message: "未知的产物类型。",
        code: "ARTIFACTS_INVALID_TYPE",
      });
    }
    const runId = normalizeNonEmpty(record.runId);
    const workspace = normalizeNonEmpty(record.workspaceRoot);
    const authQuery: ArtifactWriteAuthorizationQuery = {
      threadId: record.threadId,
      ...(runId !== undefined ? { runId } : {}),
      ...(workspace !== undefined ? { workspace } : {}),
      ...(record.projectId !== null ? { projectId: record.projectId } : {}),
      ...(record.leaderTaskId !== null && record.leaderTaskId !== undefined
        ? { taskId: record.leaderTaskId }
        : {}),
    };
    const writeAllowed = yield* verifyRunWriteAllowed(authQuery);
    if (!writeAllowed) {
      return yield* new ArtifactsServiceError({
        status: 403,
        message: "当前会话为只读模式或运行已过期，无法写入 Open Artifacts 产物记录。",
        code: "ARTIFACTS_READ_ONLY",
      });
    }
    const existing = yield* lookupArtifact(record.artifactId);
    if (!isRunWriteAllowed(authQuery)) {
      return yield* new ArtifactsServiceError({
        status: 403,
        message: "当前会话为只读模式或运行已过期，无法写入 Open Artifacts 产物记录。",
        code: "ARTIFACTS_READ_ONLY",
      });
    }
    yield* persistUpsert(record);
    if (hasOwnershipChanged(existing, record)) {
      yield* notifyArtifactInvalidated(record.artifactId, "ownership_changed");
    }
    emitEvent({ type: "artifact_upserted", artifact: record });
  });

  const matchesReassignedProject = (
    projectId: string | null,
    fromProjectId: string | null | undefined,
  ): boolean => {
    if (fromProjectId === undefined) return true;
    if (projectId === null) return true;
    return projectId === fromProjectId;
  };

  const persistThreadProjectReassignment = Effect.fnUntraced(function* (input: {
    readonly threadId: string;
    readonly fromProjectId?: string | null | undefined;
    readonly toProjectId: string | null;
  }) {
    const threadId = normalizeNonEmpty(input.threadId);
    if (threadId === undefined) {
      return [] as ReadonlyArray<ArtifactRecord>;
    }
    const filterFromProject = input.fromProjectId !== undefined;
    const expectedFromProjectId = input.fromProjectId ?? null;
    const persistedRecords: ArtifactRecord[] = [];

    if (sqlAvailable && sql !== undefined) {
      const existingRows = yield* sql<ArtifactRow>`
        SELECT * FROM xtwork_artifacts
        WHERE thread_id = ${threadId} AND deleted_at IS NULL
      `.pipe(
        Effect.mapError(
          () =>
            new ArtifactsServiceError({
              status: 500,
              message: "读取会话产物记录失败。",
              code: "ARTIFACTS_INDEX_READ_FAILED",
            }),
        ),
      );
      if (filterFromProject) {
        if (expectedFromProjectId === null) {
          yield* sql`
            UPDATE xtwork_artifacts
            SET project_id = ${input.toProjectId}
            WHERE thread_id = ${threadId}
              AND project_id IS NULL
              AND deleted_at IS NULL
          `.pipe(
            Effect.mapError(
              () =>
                new ArtifactsServiceError({
                  status: 500,
                  message: "更新产物项目归属失败。",
                  code: "ARTIFACTS_INDEX_WRITE_FAILED",
                }),
            ),
          );
        } else {
          yield* sql`
            UPDATE xtwork_artifacts
            SET project_id = ${input.toProjectId}
            WHERE thread_id = ${threadId}
              AND (project_id = ${expectedFromProjectId} OR project_id IS NULL)
              AND deleted_at IS NULL
          `.pipe(
            Effect.mapError(
              () =>
                new ArtifactsServiceError({
                  status: 500,
                  message: "更新产物项目归属失败。",
                  code: "ARTIFACTS_INDEX_WRITE_FAILED",
                }),
            ),
          );
        }
      } else {
        yield* sql`
          UPDATE xtwork_artifacts
          SET project_id = ${input.toProjectId}
          WHERE thread_id = ${threadId}
            AND deleted_at IS NULL
        `.pipe(
          Effect.mapError(
            () =>
              new ArtifactsServiceError({
                status: 500,
                message: "更新产物项目归属失败。",
                code: "ARTIFACTS_INDEX_WRITE_FAILED",
              }),
          ),
        );
      }

      for (const row of existingRows) {
        const record = rowToRecord(row);
        if (
          record === undefined ||
          !matchesReassignedProject(record.projectId ?? null, input.fromProjectId)
        ) {
          continue;
        }
        persistedRecords.push({
          ...record,
          projectId: input.toProjectId,
        });
      }
    }

    return persistedRecords as ReadonlyArray<ArtifactRecord>;
  });

  const syncReassignedThreadProject = Effect.fnUntraced(function* (input: {
    readonly threadId: string;
    readonly fromProjectId?: string | null | undefined;
    readonly toProjectId: string | null;
    readonly toWorkspaceRoot?: string | null | undefined;
    readonly persistedRecords?: ReadonlyArray<ArtifactRecord> | undefined;
  }) {
    const threadId = normalizeNonEmpty(input.threadId);
    if (threadId === undefined) {
      return { updatedCount: 0 };
    }
    const nextWorkspaceRoot = normalizeNonEmpty(input.toWorkspaceRoot);
    const updatedById = new Map<string, ArtifactRecord>();

    for (const persisted of input.persistedRecords ?? []) {
      const nextRecord: ArtifactRecord = {
        ...persisted,
        projectId: input.toProjectId,
      };
      memoryStore.set(nextRecord.artifactId, nextRecord);
      updatedById.set(nextRecord.artifactId, nextRecord);
    }

    for (const record of memoryStore.values()) {
      if (
        record.threadId !== threadId ||
        !matchesReassignedProject(record.projectId ?? null, input.fromProjectId)
      ) {
        continue;
      }
      const nextRecord: ArtifactRecord = {
        ...record,
        projectId: input.toProjectId,
      };
      memoryStore.set(nextRecord.artifactId, nextRecord);
      updatedById.set(nextRecord.artifactId, nextRecord);
    }

    invalidateThreadRunConstraints(threadId);
    activeRunByThread.delete(threadId);

    const tracked = sessions.get(threadId);
    if (tracked !== undefined) {
      const targetWorkspace = nextWorkspaceRoot ?? tracked.workspace;
      if (targetWorkspace !== tracked.workspace) {
        yield* Effect.tryPromise({
          try: () => harness.detach({ session: threadId, workspace: tracked.workspace }),
          catch: () => undefined,
        }).pipe(Effect.ignore);
        sessions.delete(threadId);
        const reattached = yield* Effect.tryPromise({
          try: () =>
            harness.attach({
              session: threadId,
              workspace: targetWorkspace,
              ...(tracked.title !== undefined ? { title: tracked.title } : {}),
              status: "idle",
              role: "agent",
              ...(tracked.readOnly ? { may: { create: false, modify: false, remove: false } } : {}),
            }),
          catch: () =>
            new ArtifactsServiceError({
              status: 503,
              message: "Open Artifacts 会话重挂失败。",
              code: "ARTIFACTS_ATTACH_FAILED",
            }),
        }).pipe(
          Effect.as(true),
          Effect.orElseSucceed(() => false),
        );
        if (reattached) {
          sessions.set(threadId, {
            workspace: targetWorkspace,
            readOnly: tracked.readOnly,
            protected: tracked.protected,
            verified: tracked.verified,
            projectId: input.toProjectId,
            hasExplicitProjectId: true,
            title: tracked.title,
            ...(tracked.policyVersion !== undefined ? { policyVersion: tracked.policyVersion } : {}),
          });
        } else {
          yield* Effect.tryPromise({
            try: () => harness.detach({ session: threadId, workspace: targetWorkspace }),
            catch: () => undefined,
          }).pipe(Effect.ignore);
        }
      } else {
        sessions.set(threadId, {
          workspace: targetWorkspace,
          readOnly: tracked.readOnly,
          protected: tracked.protected,
          verified: tracked.verified,
          projectId: input.toProjectId,
          hasExplicitProjectId: true,
          title: tracked.title,
          ...(tracked.policyVersion !== undefined ? { policyVersion: tracked.policyVersion } : {}),
        });
      }
    }

    for (const updated of updatedById.values()) {
      yield* notifyArtifactInvalidated(updated.artifactId, "ownership_changed");
      emitEvent({ type: "artifact_upserted", artifact: updated });
    }
    return { updatedCount: updatedById.size };
  });

  const reassignThreadProject = Effect.fnUntraced(function* (input: {
    readonly threadId: string;
    readonly fromProjectId?: string | null | undefined;
    readonly toProjectId: string | null;
    readonly toWorkspaceRoot?: string | null | undefined;
  }) {
    const persistedRecords = yield* persistThreadProjectReassignment({
      threadId: input.threadId,
      fromProjectId: input.fromProjectId,
      toProjectId: input.toProjectId,
    });
    return yield* syncReassignedThreadProject({
      threadId: input.threadId,
      fromProjectId: input.fromProjectId,
      toProjectId: input.toProjectId,
      toWorkspaceRoot: input.toWorkspaceRoot,
      persistedRecords,
    });
  });

  const listToolDefinitions = Effect.fnUntraced(function* () {
    return yield* Effect.promise(() => harness.tools().catch(() => [] as ToolDefinition[]));
  });

  const getSettingsStatus = Effect.fnUntraced(function* (statusOptions?: {
    readonly projectId?: string | null;
    readonly workspaceRoot?: string | null;
    readonly scratchCwd?: string | null;
  }) {
    const resolution = resolveRootSync({
      projectId: statusOptions?.projectId,
      workspaceRoot: statusOptions?.workspaceRoot,
      scratchCwd: statusOptions?.scratchCwd,
    });
    return {
      config,
      resolvedDefaultRoot: resolution.resolvedDefaultRoot,
      effectiveRoot: resolution.effectiveRoot,
      platform,
      nonCDriveUsed: resolution.nonCDriveUsed,
      detectedNonCDrives: resolution.detectedNonCDrives,
      privateHomeDir,
      daemonConnected: harness.connected,
      builtinTypes: OPEN_ARTIFACTS_BUILTIN_TYPES,
    } satisfies ArtifactStorageStatus;
  });

  const updateSettings = Effect.fnUntraced(function* (patch: Partial<ArtifactStorageConfig>) {
    const nextRaw: Record<string, unknown> = {
      customRootDir: config.customRootDir,
      projectOverrides: { ...config.projectOverrides },
      enforcementMode: config.enforcementMode,
      hideHtmlRenderTool: config.hideHtmlRenderTool,
    };
    if (patch.customRootDir !== undefined) {
      nextRaw.customRootDir = patch.customRootDir;
    }
    if (patch.projectOverrides !== undefined) {
      nextRaw.projectOverrides = patch.projectOverrides;
    }
    if (patch.enforcementMode !== undefined) {
      nextRaw.enforcementMode = patch.enforcementMode;
    }
    if (patch.hideHtmlRenderTool !== undefined) {
      nextRaw.hideHtmlRenderTool = patch.hideHtmlRenderTool;
    }
    const normalized = normalizeArtifactStorageConfig(nextRaw);

    const validatePath = (candidate: string): string | null =>
      validateArtifactStorageRootPath(candidate, {
        platform,
        realpathSync: options?.realpathSync,
      });

    if (normalized.customRootDir.trim() !== "" && validatePath(normalized.customRootDir) === null) {
      return yield* new ArtifactsServiceError({
        status: 400,
        message: "自定义产物根目录无效：必须是绝对路径，不能包含 .. 穿越、空字节，且不能指向系统目录。",
        code: "ARTIFACTS_INVALID_PATH",
      });
    }
    for (const [projectId, overridePath] of Object.entries(normalized.projectOverrides)) {
      if (validatePath(overridePath) === null) {
        return yield* new ArtifactsServiceError({
          status: 400,
          message: `项目 ${projectId} 的产物目录无效。`,
          code: "ARTIFACTS_INVALID_PATH",
        });
      }
    }

    yield* settingsLock.withPermits(1)(
      Effect.gen(function* () {
        yield* persistConfig(normalized).pipe(
          Effect.mapError(
            () =>
              new ArtifactsServiceError({
                status: 500,
                message: "保存产物设置失败。",
                code: "ARTIFACTS_SETTINGS_WRITE_FAILED",
              }),
          ),
        );
        config = normalized;
      }),
    );

    const status = yield* getSettingsStatus();
    emitEvent({ type: "settings_updated", status });
    return status;
  });

  const getConfigSync = (): ArtifactStorageConfig => config;

  const getPrivateHomeDir = (): string => privateHomeDir;

  const subscribeEvents = (listener: (event: ArtifactEvent) => void): (() => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };

  const isConnected = (): boolean => harness.connected;

  const runDoctor = Effect.fnUntraced(function* () {
    const status = yield* getSettingsStatus();
    const tools = yield* listToolDefinitions();
    const probeDaemonStatus =
      options?.probeDaemonStatus ??
      (async (): Promise<DaemonHealthProbeResult> => {
        if (!harness.connected) {
          return { connected: false, version: null };
        }
        const raw = await harness.runtime.status().catch(() => null);
        const version =
          isRecord(raw) && typeof raw.running === "string" && raw.running.trim() !== ""
            ? raw.running.trim()
            : isRecord(raw) && typeof raw.version === "string" && raw.version.trim() !== ""
              ? raw.version.trim()
              : null;
        return { connected: harness.connected, version };
      });
    return yield* Effect.promise(() =>
      runArtifactsDoctor({
        harness: "xtwork",
        runtimeDir: options?.runtimeDir ?? null,
        privateHomeDir,
        daemonEnv,
        pluginIsolationEnv: options?.pluginIsolationEnv ?? {
          OPEN_ARTIFACTS_PLUGIN: hostEnv.OPEN_ARTIFACTS_PLUGIN ?? "off",
        },
        storageRoot: status.effectiveRoot,
        platform: status.platform,
        nonCDriveUsed: status.nonCDriveUsed,
        activeSessionsCount: sessions.size,
        toolDefinitions: tools,
        probeDaemonStatus,
        ...(options?.daemonProbeTimeoutMs !== undefined
          ? { daemonProbeTimeoutMs: options.daemonProbeTimeoutMs }
          : {}),
        ...(options?.realpathSync !== undefined ? { realpathSync: options.realpathSync } : {}),
      }),
    );
  });

  const startSessionForArtifact = Effect.fnUntraced(function* (
    input: ArtifactStartSessionRequest,
  ) {
    if (input.artifactUrl !== undefined && !isValidArtifactUrl(input.artifactUrl)) {
      return yield* new ArtifactsServiceError({
        status: 400,
        message: "无效的产物链接：仅支持 open-artifacts://artifact/<id>。",
        code: "ARTIFACTS_INVALID_URL",
      });
    }
    const requestedId = normalizeNonEmpty(input.artifactId);
    const urlId =
      input.artifactUrl !== undefined ? extractArtifactIdFromUrl(input.artifactUrl) : null;
    if (requestedId === undefined && urlId === null) {
      return yield* new ArtifactsServiceError({
        status: 400,
        message: "缺少产物标识。",
        code: "ARTIFACTS_INVALID_URL",
      });
    }
    if (requestedId !== undefined && urlId !== null && requestedId !== urlId) {
      return yield* new ArtifactsServiceError({
        status: 400,
        message: "产物 ID 与产物链接不一致。",
        code: "ARTIFACTS_INVALID_URL",
      });
    }
    const resolvedId = requestedId ?? urlId ?? "";
    const record = yield* lookupArtifact(resolvedId);
    if (record === undefined) {
      return yield* new ArtifactsServiceError({
        status: 404,
        message: "找不到指定的产物。",
        code: "ARTIFACTS_NOT_FOUND",
      });
    }
    const model = normalizeNonEmpty(input.model);
    const effort = normalizeNonEmpty(input.effort);
    const requestedWorkspace = normalizeNonEmpty(input.workspace);
    const request: StartSessionRequest = {
      text: normalizeNonEmpty(input.prompt) ?? `继续协作产物 ${record.artifactUrl}`,
      artifact: {
        id: record.artifactId,
        url: record.artifactUrl,
        title: record.title,
        type: record.artifactType,
        root: record.rootPath,
      },
      ...(model !== undefined ? { model } : {}),
      ...(effort !== undefined ? { effort } : {}),
    };
    const answer = yield* Effect.promise(() =>
      Promise.resolve(startSessionBridge(request)).catch(() => false as const),
    );
    if (answer === false) {
      return {
        started: false,
        threadId: null,
        workspace: requestedWorkspace ?? (record.workspaceRoot || null),
        artifactId: record.artifactId,
        artifactUrl: record.artifactUrl,
      } satisfies ArtifactStartSessionResponse;
    }
    const session =
      isRecord(answer) ? normalizeNonEmpty(answer.session) : undefined;
    const workspace =
      isRecord(answer) ? normalizeNonEmpty(answer.workspace) : undefined;
    return {
      started: true,
      threadId: session ?? (record.threadId || null),
      workspace: workspace ?? requestedWorkspace ?? (record.workspaceRoot || null),
      artifactId: record.artifactId,
      artifactUrl: record.artifactUrl,
    } satisfies ArtifactStartSessionResponse;
  });

  const listInstalledTemplates = Effect.fnUntraced(function* () {
    return yield* Effect.promise(() =>
      harness.templates.installed().catch(() => [] as Array<Record<string, unknown>>),
    );
  });

  const createFromTemplate = Effect.fnUntraced(function* (input: {
    readonly template: string;
    readonly title?: string;
    readonly folder?: string;
    readonly language?: string;
    readonly state?: Record<string, unknown>;
  }) {
    const template = normalizeNonEmpty(input.template);
    if (template === undefined) {
      return yield* new ArtifactsServiceError({
        status: 400,
        message: "缺少模板 ID。",
        code: "ARTIFACTS_TEMPLATE_INVALID",
      });
    }
    return yield* Effect.tryPromise({
      try: () =>
        harness.templates.create({
          template,
          ...(input.title !== undefined ? { title: input.title } : {}),
          ...(input.folder !== undefined ? { folder: input.folder } : {}),
          ...(input.language !== undefined ? { language: input.language } : {}),
          ...(input.state !== undefined ? { state: input.state } : {}),
        }),
      catch: () =>
        new ArtifactsServiceError({
          status: 502,
          message: "从模板创建产物失败。",
          code: "ARTIFACTS_TEMPLATE_CREATE_FAILED",
        }),
    });
  });

  const dispose = Effect.fnUntraced(function* () {
    yield* Effect.sync(() => {
      harness.close();
    });
  });

  return {
    attachSession,
    recordRunConstraint,
    getRunConstraint,
    getActiveRunId,
    isRunWriteAllowed,
    verifyRunWriteAllowed,
    markSessionIdle,
    detachSession,
    isSessionAttached,
    getAttachedWorkspace,
    getAttachedProjectId,
    buildTurnInstructions,
    callTool,
    reportWrites,
    listArtifacts,
    getArtifact,
    getViewUrl,
    getArtifactSnapshot,
    exportArtifact,
    openArtifact,
    recordArtifact,
    persistThreadProjectReassignment,
    syncReassignedThreadProject,
    reassignThreadProject,
    listToolDefinitions,
    getSettingsStatus,
    updateSettings,
    getConfigSync,
    getPrivateHomeDir,
    subscribeEvents,
    isConnected,
    runDoctor,
    startSessionForArtifact,
    listInstalledTemplates,
    createFromTemplate,
    dispose,
  } satisfies ArtifactsService;
});

export const makeService = Effect.fnUntraced(function* (options?: MakeArtifactsServiceOptions) {
  const fsOpt = yield* Effect.serviceOption(FileSystem.FileSystem);
  const pathOpt = yield* Effect.serviceOption(Path.Path);
  if (Option.isSome(fsOpt) && Option.isSome(pathOpt)) {
    return yield* makeServiceWithPlatform(options).pipe(
      Effect.provideService(FileSystem.FileSystem, fsOpt.value),
      Effect.provideService(Path.Path, pathOpt.value),
    );
  }
  return yield* makeServiceWithPlatform(options).pipe(Effect.provide(defaultNodePlatformLayer));
});

export const layer = Layer.effect(XtworkArtifacts, makeService());
