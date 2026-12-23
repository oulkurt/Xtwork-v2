import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  buildPrefilledGithubIssueUrl,
  computeBoardCounts,
  computeContributorBuckets,
  DEFAULT_FEEDBACK_API_URL,
  DEFAULT_FEEDBACK_REPOSITORY,
  isFeedbackCategory,
  isValidDiagnosticId,
  MAX_FEEDBACK_BODY_LENGTH,
  MAX_FEEDBACK_IMAGE_BYTES,
  MAX_FEEDBACK_IMAGES,
  MAX_FEEDBACK_TITLE_LENGTH,
  parseFeedbackBoardSnapshot,
  parseFeedbackItem,
  type FeedbackBoardSnapshot,
  type FeedbackBootstrapResponse,
  type FeedbackCategory,
  type FeedbackDraft,
  type FeedbackDraftSource,
  type FeedbackIdentityState,
  type FeedbackImageUploadInput,
  type FeedbackItem,
  type FeedbackRecentThread,
  type FeedbackSubmitRequest,
  type FeedbackSubmitResponse,
  type SessionDiagnosticPreview,
} from "@t3tools/shared/xtworkFeedback";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import packageJson from "../../package.json" with { type: "json" };
import * as ServerConfig from "../config.ts";
import { redactSensitiveText } from "./feedbackRedactor.ts";
import {
  exportRedactedSessionBundle,
  listRecentThreadsForFeedback,
} from "./feedbackSessionExporter.ts";
import { XtworkModelChannels, type ModelChannelsService } from "./modelChannelsRoutes.ts";

const DEFAULT_APP_VERSION = normalizeNonEmpty(packageJson.version) ?? "0.0.0";
const DEFAULT_FALLBACK_DISPLAY_NAME = "小瞳用户";
const MAX_DRAFTS = 30;
const MAX_LOCAL_SUBMISSIONS = 100;
const MAX_NICKNAME_LENGTH = 40;
const BOARD_TIMEOUT = Duration.seconds(8);
const WRITE_TIMEOUT = Duration.seconds(15);
const INSTALL_ID_PATTERN = /^[0-9a-f]{32}$/u;
const IMAGE_DATA_URL_PATTERN = /^data:(image\/(?:png|jpeg|webp|gif));base64,([A-Za-z0-9+/=\s]+)$/iu;
const BASE64_STRICT_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/u;
const OFFLINE_BOARD_WARNING =
  "当前无法连接反馈中转服务，已切换至本机离线视图。部署 feedback-worker 或配置 XTWORK_FEEDBACK_API_URL 后即可同步团队意见箱。";

const defaultNodePlatformLayer = Layer.merge(NodeFileSystem.layer, NodePath.layer);

export class FeedbackServiceError extends Schema.TaggedError<
  FeedbackServiceError,
  { readonly brand: unique symbol }
>()(
  "FeedbackServiceError",
  {
    status: Schema.Number,
    message: Schema.String,
    code: Schema.optionalKey(Schema.String),
    fallbackIssueUrl: Schema.optionalKey(Schema.String),
  },
) {}

export interface CreateFeedbackDraftInput {
  readonly category: FeedbackCategory;
  readonly title: string;
  readonly body: string;
  readonly threadId?: string;
  readonly errorSummary?: string;
  readonly attachSession?: boolean;
  readonly includeConversationText?: boolean;
  readonly source?: FeedbackDraftSource;
}

export interface FeedbackService {
  readonly getIdentity: () => Effect.Effect<FeedbackIdentityState>;
  readonly updateNickname: (
    nickname: string,
  ) => Effect.Effect<FeedbackIdentityState, FeedbackServiceError>;
  readonly getBoard: (options?: {
    readonly forceRefresh?: boolean;
  }) => Effect.Effect<FeedbackBoardSnapshot>;
  readonly getItem: (number: number) => Effect.Effect<FeedbackItem, FeedbackServiceError>;
  readonly previewSession: (input: {
    readonly threadId: string;
    readonly includeConversationText: boolean;
  }) => Effect.Effect<SessionDiagnosticPreview, FeedbackServiceError>;
  readonly submitFeedback: (
    input: FeedbackSubmitRequest,
  ) => Effect.Effect<FeedbackSubmitResponse, FeedbackServiceError>;
  readonly replyToFeedback: (input: {
    readonly number: number;
    readonly body: string;
  }) => Effect.Effect<Record<string, unknown>, FeedbackServiceError>;
  readonly signoffFeedback: (input: {
    readonly number: number;
    readonly signedBy?: string;
  }) => Effect.Effect<Record<string, unknown>, FeedbackServiceError>;
  readonly listRecentThreads: () => Effect.Effect<ReadonlyArray<FeedbackRecentThread>>;
  readonly getBootstrap: () => Effect.Effect<FeedbackBootstrapResponse>;
  readonly createDraft: (
    input: CreateFeedbackDraftInput,
  ) => Effect.Effect<FeedbackDraft, FeedbackServiceError>;
  readonly getDraft: (draftId: string) => Effect.Effect<FeedbackDraft | undefined>;
  readonly listDrafts: () => Effect.Effect<ReadonlyArray<FeedbackDraft>>;
  readonly deleteDraft: (draftId: string) => Effect.Effect<boolean>;
}

export class XtworkFeedback extends Context.Service<
  XtworkFeedback,
  FeedbackService
>()("t3/xtwork/feedbackService/XtworkFeedback") {}

export interface MakeFeedbackServiceOptions {
  readonly stateDir?: string;
  readonly baseDir?: string;
  readonly logsDir?: string;
  readonly endpointUrl?: string;
  readonly repository?: string;
  readonly appVersion?: string;
  readonly platform?: string;
  readonly brandConfigPath?: string;
  readonly sql?: SqlClient.SqlClient;
  readonly httpClient?: HttpClient.HttpClient;
  readonly modelChannels?: ModelChannelsService;
}

interface StoredFeedbackProfile {
  readonly installId: string;
  readonly nickname: string;
  readonly localSubmissions: ReadonlyArray<FeedbackItem>;
  readonly updatedAt: string;
}

interface BrandConfigValues {
  readonly feedbackApiUrl?: string;
  readonly feedbackRepository?: string;
  readonly version?: string;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeNonEmpty(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function normalizeEndpointUrl(value: unknown): string | undefined {
  const trimmed = normalizeNonEmpty(value);
  if (!trimmed) return undefined;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return undefined;
    return trimmed.replace(/\/+$/u, "");
  } catch {
    return undefined;
  }
}

function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (const byte of bytes) {
    out += byte.toString(16).padStart(2, "0");
  }
  return out;
}

function parseJsonSafe(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function stringifyPretty(value: unknown): string {
  return JSON.stringify(value, null, 2);
}

function parseBrandConfig(raw: string): BrandConfigValues | undefined {
  const parsed = parseJsonSafe(raw);
  if (!isPlainRecord(parsed)) return undefined;
  const feedbackApiUrl = normalizeEndpointUrl(parsed.feedbackApiUrl);
  const feedbackRepository = normalizeNonEmpty(parsed.feedbackRepository);
  const version = normalizeNonEmpty(parsed.version);
  return {
    ...(feedbackApiUrl !== undefined ? { feedbackApiUrl } : {}),
    ...(feedbackRepository !== undefined ? { feedbackRepository } : {}),
    ...(version !== undefined ? { version } : {}),
  };
}

function parseStoredProfile(raw: string): StoredFeedbackProfile | null {
  const parsed = parseJsonSafe(raw);
  if (!isPlainRecord(parsed)) return null;
  if (typeof parsed.installId !== "string" || !INSTALL_ID_PATTERN.test(parsed.installId)) {
    return null;
  }
  const nickname =
    typeof parsed.nickname === "string" ? parsed.nickname.trim().slice(0, MAX_NICKNAME_LENGTH) : "";
  const updatedAt = typeof parsed.updatedAt === "string" ? parsed.updatedAt : "";
  const localSubmissions: Array<FeedbackItem> = [];
  if (Array.isArray(parsed.localSubmissions)) {
    for (const entry of parsed.localSubmissions) {
      const item = parseFeedbackItem(entry);
      if (item) localSubmissions.push(item);
    }
  }
  return {
    installId: parsed.installId,
    nickname,
    localSubmissions: localSubmissions.slice(0, MAX_LOCAL_SUBMISSIONS),
    updatedAt,
  };
}

function estimateBase64Bytes(base64Raw: string): number | null {
  const cleaned = base64Raw.replace(/\s+/gu, "");
  if (cleaned.length === 0 || cleaned.length % 4 !== 0) return null;
  if (!BASE64_STRICT_PATTERN.test(cleaned)) return null;
  let padding = 0;
  if (cleaned.endsWith("==")) padding = 2;
  else if (cleaned.endsWith("=")) padding = 1;
  return Math.floor((cleaned.length * 3) / 4) - padding;
}

function validateImages(
  images: ReadonlyArray<FeedbackImageUploadInput> | undefined,
):
  | { readonly ok: true; readonly images: ReadonlyArray<FeedbackImageUploadInput> }
  | { readonly ok: false; readonly message: string } {
  if (images === undefined) {
    return { ok: true, images: [] };
  }
  if (!Array.isArray(images)) {
    return { ok: false, message: "图片参数格式不正确。" };
  }
  if (images.length > MAX_FEEDBACK_IMAGES) {
    return { ok: false, message: `最多只能上传 ${MAX_FEEDBACK_IMAGES} 张图片。` };
  }
  const validated: Array<FeedbackImageUploadInput> = [];
  for (const image of images) {
    if (!isPlainRecord(image)) {
      return { ok: false, message: "图片项格式不正确。" };
    }
    const filename = normalizeNonEmpty(image.filename);
    const mimeType = normalizeNonEmpty(image.mimeType)?.toLowerCase();
    const dataUrl = typeof image.dataUrl === "string" ? image.dataUrl.trim() : "";
    if (!filename || !mimeType || !dataUrl) {
      return { ok: false, message: "图片缺少必要字段。" };
    }
    const match = IMAGE_DATA_URL_PATTERN.exec(dataUrl);
    if (!match) {
      return { ok: false, message: "仅支持 PNG、JPEG、WebP 或 GIF 格式的 base64 图片。" };
    }
    const urlMimeType = match[1]?.toLowerCase() ?? "";
    const base64Body = match[2] ?? "";
    if (urlMimeType !== mimeType) {
      return { ok: false, message: "图片 MIME 类型与 data URL 不一致。" };
    }
    const decodedBytes = estimateBase64Bytes(base64Body);
    if (decodedBytes === null || decodedBytes <= 0 || decodedBytes > MAX_FEEDBACK_IMAGE_BYTES) {
      return { ok: false, message: "单张图片大小不能超过 4 MiB。" };
    }
    validated.push({
      filename: filename.slice(0, 128),
      mimeType: urlMimeType,
      dataUrl,
    });
  }
  return { ok: true, images: validated };
}

function extractRemoteErrorMessage(body: unknown, fallback: string): string {
  if (isPlainRecord(body)) {
    const msg = normalizeNonEmpty(body.error) ?? normalizeNonEmpty(body.message);
    if (msg) return redactSensitiveText(msg).text;
  }
  return fallback;
}

function upsertLocalSubmission(
  existing: ReadonlyArray<FeedbackItem>,
  nextItem: FeedbackItem,
): ReadonlyArray<FeedbackItem> {
  const normalized: FeedbackItem = {
    ...nextItem,
    isMine: true,
    author: {
      ...nextItem.author,
      isCurrentUser: true,
    },
  };
  const filtered = existing.filter((entry) => entry.number !== normalized.number);
  return [normalized, ...filtered].slice(0, MAX_LOCAL_SUBMISSIONS);
}

const readBrandConfig = Effect.fnUntraced(function* (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  cwd: string,
  explicitPath: string | undefined,
) {
  const candidates = [
    ...(explicitPath ? [explicitPath] : []),
    path.join(cwd, "overlay", "brand", "brand.json"),
    path.join(cwd, "brand.json"),
  ];
  for (const candidate of candidates) {
    const raw = yield* fs.readFileString(candidate).pipe(Effect.option);
    if (Option.isSome(raw)) {
      const parsed = parseBrandConfig(raw.value);
      if (parsed) return parsed;
    }
  }
  return undefined;
});

const makeServiceWithPlatform = Effect.fnUntraced(function* (
  options?: MakeFeedbackServiceOptions,
): Effect.fn.Return<FeedbackService, never, FileSystem.FileSystem | Path.Path> {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const env = yield* HostProcess.Environment;
  const hostPlatform = yield* HostProcess.Platform;
  const cwd = yield* HostProcess.WorkingDirectory;
  const configOpt = yield* Effect.serviceOption(ServerConfig.ServerConfig);
  const sqlOpt = yield* Effect.serviceOption(SqlClient.SqlClient);
  const modelChannelsOpt = yield* Effect.serviceOption(XtworkModelChannels);
  const httpClientOpt = yield* Effect.serviceOption(HttpClient.HttpClient);
  const randomOpt = yield* Effect.serviceOption(SecureRandom.SecureRandom);

  const serverConfig = Option.getOrUndefined(configOpt);
  const sql = options?.sql ?? Option.getOrUndefined(sqlOpt);
  const modelChannels = options?.modelChannels ?? Option.getOrUndefined(modelChannelsOpt);
  const resolvedHttpClient = options?.httpClient ?? Option.getOrUndefined(httpClientOpt);

  const baseDir = options?.baseDir ?? serverConfig?.baseDir ?? cwd;
  const stateDir = options?.stateDir ?? serverConfig?.stateDir ?? path.join(baseDir, "userdata");
  const logsDir = options?.logsDir ?? serverConfig?.logsDir ?? path.join(stateDir, "logs");
  const platform = options?.platform ?? hostPlatform;

  const brand = yield* readBrandConfig(
    fs,
    path,
    cwd,
    options?.brandConfigPath ?? normalizeNonEmpty(env.XTWORK_BRAND_CONFIG),
  );

  const endpointUrl =
    normalizeEndpointUrl(options?.endpointUrl) ??
    normalizeEndpointUrl(env.XTWORK_FEEDBACK_API_URL) ??
    brand?.feedbackApiUrl ??
    DEFAULT_FEEDBACK_API_URL;

  const repository =
    normalizeNonEmpty(options?.repository) ??
    normalizeNonEmpty(env.XTWORK_FEEDBACK_REPOSITORY) ??
    brand?.feedbackRepository ??
    DEFAULT_FEEDBACK_REPOSITORY;

  const appVersion =
    normalizeNonEmpty(options?.appVersion) ??
    brand?.version ??
    normalizeNonEmpty(env.APP_VERSION) ??
    DEFAULT_APP_VERSION;

  const profilePath = path.join(stateDir, "feedback-profile.json");
  const profileLock = yield* Semaphore.make(1);
  const drafts = new Map<string, FeedbackDraft>();

  const nextRandomHex = Effect.fnUntraced(function* (byteLength: number) {
    const bytes = Option.isSome(randomOpt)
      ? yield* randomOpt.value.randomBytes(byteLength)
      : yield* Effect.sync(() => SecureRandom.randomBytesUnsafe(byteLength));
    return bytesToHex(bytes);
  });

  const persistProfileUnsafe = Effect.fnUntraced(function* (next: StoredFeedbackProfile) {
    yield* fs.makeDirectory(stateDir, { recursive: true });
    const suffix = yield* nextRandomHex(8);
    const tmpPath = path.join(stateDir, `feedback-profile.${suffix}.tmp`);
    yield* fs.writeFileString(tmpPath, stringifyPretty(next));
    yield* fs.rename(tmpPath, profilePath);
  });

  const loadInitialProfile = Effect.fnUntraced(function* () {
    const existingRaw = yield* fs.readFileString(profilePath).pipe(Effect.option);
    if (Option.isSome(existingRaw)) {
      const parsed = parseStoredProfile(existingRaw.value);
      if (parsed) return parsed;
    }
    const installId = yield* nextRandomHex(16);
    const nowIso = DateTime.formatIso(yield* DateTime.now);
    const fresh: StoredFeedbackProfile = {
      installId,
      nickname: "",
      localSubmissions: [],
      updatedAt: nowIso,
    };
    yield* persistProfileUnsafe(fresh).pipe(Effect.ignore);
    return fresh;
  });

  let profile: StoredFeedbackProfile = yield* loadInitialProfile();

  const saveProfile = Effect.fnUntraced(function* (
    updater: (current: StoredFeedbackProfile, nowIso: string) => StoredFeedbackProfile,
  ) {
    return yield* profileLock.withPermits(1)(
      Effect.gen(function* () {
        const nowIso = DateTime.formatIso(yield* DateTime.now);
        const next = updater(profile, nowIso);
        yield* persistProfileUnsafe(next);
        profile = next;
        return profile;
      }),
    );
  });

  const resolveCompanyMemberName = (): string | undefined => {
    if (!modelChannels?.manager.isCompanyAccessEligible()) return undefined;
    const authState = modelChannels.manager.companyAuth.getState();
    if (authState.phase !== "signed-in") return undefined;
    return normalizeNonEmpty(authState.member?.name);
  };

  const buildIdentityState = (): FeedbackIdentityState => {
    const companyMemberName = resolveCompanyMemberName();
    const effectiveName = companyMemberName ?? (profile.nickname || DEFAULT_FALLBACK_DISPLAY_NAME);
    return {
      installId: profile.installId,
      nickname: profile.nickname,
      ...(companyMemberName !== undefined ? { companyMemberName } : {}),
      effectiveName,
      endpointUrl,
      repository,
    };
  };

  const executeHttp = Effect.fnUntraced(function* (
    request: HttpClientRequest.HttpClientRequest,
    timeout: Duration.Duration,
  ) {
    const runWithClient = (client: HttpClient.HttpClient) =>
      client.execute(request).pipe(
        Effect.flatMap((response) =>
          response.text.pipe(
            Effect.orElseSucceed(() => ""),
            Effect.map((text) => ({
              status: response.status,
              text,
              json: text.trim().length > 0 ? parseJsonSafe(text) : null,
            })),
          ),
        ),
        Effect.timeout(timeout),
      );

    if (resolvedHttpClient) {
      return yield* runWithClient(resolvedHttpClient).pipe(Effect.result);
    }
    return yield* HttpClient.HttpClient.pipe(
      Effect.flatMap(runWithClient),
      Effect.provide(FetchHttpClient.layer),
      Effect.result,
    );
  });

  const getIdentity = Effect.fnUntraced(function* () {
    return buildIdentityState();
  });

  const updateNickname = Effect.fnUntraced(function* (nickname: string) {
    const trimmed = nickname.trim();
    if (trimmed.length === 0 || trimmed.length > MAX_NICKNAME_LENGTH) {
      return yield* new FeedbackServiceError({
        status: 400,
        message: `昵称长度需在 1 到 ${MAX_NICKNAME_LENGTH} 个字符之间。`,
        code: "INVALID_NICKNAME",
      });
    }
    yield* saveProfile((current, nowIso) => ({
      ...current,
      nickname: trimmed,
      updatedAt: nowIso,
    })).pipe(
      Effect.mapError(
        () =>
          new FeedbackServiceError({
            status: 500,
            message: "保存反馈昵称失败。",
          }),
      ),
    );
    return buildIdentityState();
  });

  const buildLocalFallbackBoard = Effect.fnUntraced(function* () {
    const nowMs = yield* Clock.currentTimeMillis;
    const nowIso = DateTime.formatIso(DateTime.makeUnsafe(nowMs));
    const items = profile.localSubmissions;
    return {
      source: "local-fallback",
      endpointUrl,
      repository,
      items,
      counts: computeBoardCounts(items),
      contributors: computeContributorBuckets(items, nowMs),
      changelog: [],
      syncedAt: nowIso,
      warning: OFFLINE_BOARD_WARNING,
    } satisfies FeedbackBoardSnapshot;
  });

  const getBoard = Effect.fnUntraced(function* (boardOptions?: {
    readonly forceRefresh?: boolean;
  }) {
    const boardUrl =
      boardOptions?.forceRefresh === true
        ? `${endpointUrl}/v1/feedback?refresh=1`
        : `${endpointUrl}/v1/feedback`;
    let request = HttpClientRequest.get(boardUrl).pipe(
      HttpClientRequest.setHeader("x-xtwork-install-id", profile.installId),
    );
    if (boardOptions?.forceRefresh === true) {
      request = HttpClientRequest.setHeader(request, "cache-control", "no-cache");
    }

    const result = yield* executeHttp(request, BOARD_TIMEOUT);
    if (result._tag === "Success" && result.success.status >= 200 && result.success.status < 300) {
      const parsed = parseFeedbackBoardSnapshot(result.success.json, { endpointUrl, repository });
      if (parsed) {
        return parsed;
      }
    }
    return yield* buildLocalFallbackBoard();
  });

  const getItem = Effect.fnUntraced(function* (number: number) {
    if (!Number.isInteger(number) || number <= 0) {
      return yield* new FeedbackServiceError({
        status: 400,
        message: "无效的反馈编号。",
      });
    }
    const request = HttpClientRequest.get(`${endpointUrl}/v1/feedback/${number}`).pipe(
      HttpClientRequest.setHeader("x-xtwork-install-id", profile.installId),
    );
    const result = yield* executeHttp(request, BOARD_TIMEOUT);
    if (result._tag === "Success") {
      if (result.success.status >= 200 && result.success.status < 300) {
        const raw = isPlainRecord(result.success.json) && "item" in result.success.json
          ? result.success.json.item
          : result.success.json;
        const parsed = parseFeedbackItem(raw);
        if (parsed) return parsed;
      } else if (result.success.status === 404) {
        const local = profile.localSubmissions.find((entry) => entry.number === number);
        if (local) return local;
        return yield* new FeedbackServiceError({
          status: 404,
          message: `找不到编号为 #${number} 的反馈。`,
        });
      }
    }
    const local = profile.localSubmissions.find((entry) => entry.number === number);
    if (local) return local;
    return yield* new FeedbackServiceError({
      status: 503,
      message: "当前无法连接反馈中转服务，无法加载该反馈详情。",
      code: "FEEDBACK_REMOTE_UNAVAILABLE",
    });
  });

  const previewSession = Effect.fnUntraced(function* (input: {
    readonly threadId: string;
    readonly includeConversationText: boolean;
  }) {
    if (!sql) {
      return yield* new FeedbackServiceError({
        status: 503,
        message: "本地会话数据库不可用，无法导出诊断预览。",
      });
    }
    const exported = yield* exportRedactedSessionBundle({
      sql,
      baseDir,
      logsDir,
      threadId: input.threadId,
      includeConversationText: input.includeConversationText,
      appVersion,
    }).pipe(
      Effect.mapError((error) => {
        const msg = redactSensitiveText(error.message).text;
        const status = msg.includes("无效")
          ? 400
          : msg.includes("找不到")
            ? 404
            : msg.includes("8 MiB")
              ? 413
              : 500;
        return new FeedbackServiceError({ status, message: msg });
      }),
    );
    return exported.preview;
  });

  const submitFeedback = Effect.fnUntraced(function* (input: FeedbackSubmitRequest) {
    if (!isFeedbackCategory(input.category)) {
      return yield* new FeedbackServiceError({
        status: 400,
        message: "不支持的反馈分类。",
      });
    }
    const trimmedTitle = typeof input.title === "string" ? input.title.trim() : "";
    if (trimmedTitle.length === 0 || trimmedTitle.length > MAX_FEEDBACK_TITLE_LENGTH) {
      return yield* new FeedbackServiceError({
        status: 400,
        message: `标题长度需在 1 到 ${MAX_FEEDBACK_TITLE_LENGTH} 个字符之间。`,
      });
    }
    const trimmedBody = typeof input.body === "string" ? input.body.trim() : "";
    if (trimmedBody.length === 0 || trimmedBody.length > MAX_FEEDBACK_BODY_LENGTH) {
      return yield* new FeedbackServiceError({
        status: 400,
        message: `反馈内容长度需在 1 到 ${MAX_FEEDBACK_BODY_LENGTH} 个字符之间。`,
      });
    }

    const imageValidation = validateImages(input.images);
    if (!imageValidation.ok) {
      return yield* new FeedbackServiceError({
        status: 400,
        message: imageValidation.message,
      });
    }

    const companyMemberName = resolveCompanyMemberName();
    const isCompanyMember = companyMemberName !== undefined;
    const requestedNickname = normalizeNonEmpty(input.nickname);
    if (!isCompanyMember && requestedNickname !== undefined) {
      yield* updateNickname(requestedNickname);
    }

    const authorName =
      companyMemberName ??
      (profile.nickname || requestedNickname || DEFAULT_FALLBACK_DISPLAY_NAME);
    const resolvedAppVersion = normalizeNonEmpty(input.appVersion) ?? appVersion;
    const resolvedPlatform = normalizeNonEmpty(input.platform) ?? platform;
    const fallbackIssueUrl = buildPrefilledGithubIssueUrl({
      repository,
      category: input.category,
      title: trimmedTitle,
      body: trimmedBody,
      appVersion: resolvedAppVersion,
    });

    let diagnosticId: string | undefined;
    let diagnosticBytes: number | undefined;
    const requestedThreadId = normalizeNonEmpty(input.threadId);
    if (input.attachSession === true && requestedThreadId !== undefined) {
      if (!sql) {
        return yield* new FeedbackServiceError({
          status: 503,
          message: "本地会话数据库不可用，无法导出诊断包。",
          fallbackIssueUrl,
        });
      }
      const bundle = yield* exportRedactedSessionBundle({
        sql,
        baseDir,
        logsDir,
        threadId: requestedThreadId,
        includeConversationText: input.includeConversationText === true,
        appVersion: resolvedAppVersion,
      }).pipe(
        Effect.mapError((error) => {
          const msg = redactSensitiveText(error.message).text;
          const status = msg.includes("无效")
            ? 400
            : msg.includes("找不到")
              ? 404
              : msg.includes("8 MiB")
                ? 413
                : 500;
          return new FeedbackServiceError({ status, message: msg, fallbackIssueUrl });
        }),
      );

      const diagRequest = HttpClientRequest.post(`${endpointUrl}/v1/diagnostics`).pipe(
        HttpClientRequest.setHeader("x-xtwork-install-id", profile.installId),
        HttpClientRequest.bodyUint8Array(bundle.gzippedBytes, "application/gzip"),
      );
      const diagResult = yield* executeHttp(diagRequest, WRITE_TIMEOUT);
      if (
        diagResult._tag !== "Success" ||
        diagResult.success.status >= 500
      ) {
        return yield* new FeedbackServiceError({
          status: 503,
          message: "当前无法连接反馈中转服务，诊断包上传失败。请稍后重试或通过 GitHub Issue 提交。",
          code: "FEEDBACK_REMOTE_UNAVAILABLE",
          fallbackIssueUrl,
        });
      }
      if (diagResult.success.status < 200 || diagResult.success.status >= 300) {
        return yield* new FeedbackServiceError({
          status: diagResult.success.status,
          message: extractRemoteErrorMessage(diagResult.success.json, "上传脱敏诊断包失败。"),
          fallbackIssueUrl,
        });
      }
      const diagJson = diagResult.success.json;
      const parsedId = isPlainRecord(diagJson) ? diagJson.diagnosticId : undefined;
      if (!isValidDiagnosticId(parsedId)) {
        return yield* new FeedbackServiceError({
          status: 503,
          message: "反馈中转服务返回的诊断包标识无效。",
          code: "FEEDBACK_REMOTE_INVALID_RESPONSE",
          fallbackIssueUrl,
        });
      }
      diagnosticId = parsedId;
      diagnosticBytes =
        isPlainRecord(diagJson) && typeof diagJson.bytes === "number"
          ? diagJson.bytes
          : bundle.gzippedBytes.byteLength;
    }

    const submitPayload = {
      category: input.category,
      title: trimmedTitle,
      body: trimmedBody,
      authorName,
      isCompanyMember,
      images: imageValidation.images,
      ...(diagnosticId !== undefined ? { diagnosticId } : {}),
      appVersion: resolvedAppVersion,
      platform: resolvedPlatform,
    };

    const submitRequest = HttpClientRequest.post(`${endpointUrl}/v1/feedback`).pipe(
      HttpClientRequest.setHeader("x-xtwork-install-id", profile.installId),
      HttpClientRequest.bodyJsonUnsafe(submitPayload),
    );
    const submitResult = yield* executeHttp(submitRequest, WRITE_TIMEOUT);
    if (submitResult._tag !== "Success" || submitResult.success.status >= 500) {
      return yield* new FeedbackServiceError({
        status: 503,
        message: "当前无法连接反馈中转服务，反馈尚未提交。请稍后重试或通过 GitHub Issue 提交。",
        code: "FEEDBACK_REMOTE_UNAVAILABLE",
        fallbackIssueUrl,
      });
    }
    if (submitResult.success.status < 200 || submitResult.success.status >= 300) {
      return yield* new FeedbackServiceError({
        status: submitResult.success.status,
        message: extractRemoteErrorMessage(submitResult.success.json, "提交反馈失败。"),
        fallbackIssueUrl,
      });
    }

    const rawItem =
      isPlainRecord(submitResult.success.json) && "item" in submitResult.success.json
        ? submitResult.success.json.item
        : submitResult.success.json;
    const parsedItem = parseFeedbackItem(rawItem);
    if (!parsedItem) {
      return yield* new FeedbackServiceError({
        status: 503,
        message: "反馈中转服务返回的数据格式无效。",
        code: "FEEDBACK_REMOTE_INVALID_RESPONSE",
        fallbackIssueUrl,
      });
    }

    yield* saveProfile((current, nowIso) => ({
      ...current,
      localSubmissions: upsertLocalSubmission(current.localSubmissions, parsedItem),
      updatedAt: nowIso,
    })).pipe(Effect.ignore);

    const draftId = normalizeNonEmpty(input.draftId);
    if (draftId !== undefined) {
      drafts.delete(draftId);
    }

    return {
      item: parsedItem,
      ...(diagnosticId !== undefined ? { diagnosticId } : {}),
      ...(diagnosticBytes !== undefined ? { diagnosticBytes } : {}),
    } satisfies FeedbackSubmitResponse;
  });

  const replyToFeedback = Effect.fnUntraced(function* (input: {
    readonly number: number;
    readonly body: string;
  }) {
    if (!Number.isInteger(input.number) || input.number <= 0) {
      return yield* new FeedbackServiceError({
        status: 400,
        message: "无效的反馈编号。",
      });
    }
    const trimmedBody = typeof input.body === "string" ? input.body.trim() : "";
    if (trimmedBody.length === 0 || trimmedBody.length > MAX_FEEDBACK_BODY_LENGTH) {
      return yield* new FeedbackServiceError({
        status: 400,
        message: `回复内容长度需在 1 到 ${MAX_FEEDBACK_BODY_LENGTH} 个字符之间。`,
      });
    }
    const identity = buildIdentityState();
    const request = HttpClientRequest.post(`${endpointUrl}/v1/feedback/${input.number}/replies`).pipe(
      HttpClientRequest.setHeader("x-xtwork-install-id", profile.installId),
      HttpClientRequest.bodyJsonUnsafe({
        body: trimmedBody,
        authorName: identity.effectiveName,
        isCompanyMember: identity.companyMemberName !== undefined,
      }),
    );
    const result = yield* executeHttp(request, WRITE_TIMEOUT);
    if (result._tag !== "Success" || result.success.status >= 500) {
      return yield* new FeedbackServiceError({
        status: 503,
        message: "当前无法连接反馈中转服务，回复发送失败。",
        code: "FEEDBACK_REMOTE_UNAVAILABLE",
      });
    }
    if (result.success.status < 200 || result.success.status >= 300) {
      return yield* new FeedbackServiceError({
        status: result.success.status,
        message: extractRemoteErrorMessage(result.success.json, "发送回复失败。"),
      });
    }
    return isPlainRecord(result.success.json) ? result.success.json : { ok: true };
  });

  const signoffFeedback = Effect.fnUntraced(function* (input: {
    readonly number: number;
    readonly signedBy?: string;
  }) {
    if (!Number.isInteger(input.number) || input.number <= 0) {
      return yield* new FeedbackServiceError({
        status: 400,
        message: "无效的反馈编号。",
      });
    }
    const identity = buildIdentityState();
    const signedBy = normalizeNonEmpty(input.signedBy) ?? identity.effectiveName;
    const request = HttpClientRequest.post(`${endpointUrl}/v1/feedback/${input.number}/signoff`).pipe(
      HttpClientRequest.setHeader("x-xtwork-install-id", profile.installId),
      HttpClientRequest.bodyJsonUnsafe({
        signedBy,
        version: appVersion,
      }),
    );
    const result = yield* executeHttp(request, WRITE_TIMEOUT);
    if (result._tag !== "Success" || result.success.status >= 500) {
      return yield* new FeedbackServiceError({
        status: 503,
        message: "当前无法连接反馈中转服务，验收签收失败。",
        code: "FEEDBACK_REMOTE_UNAVAILABLE",
      });
    }
    if (result.success.status < 200 || result.success.status >= 300) {
      return yield* new FeedbackServiceError({
        status: result.success.status,
        message: extractRemoteErrorMessage(result.success.json, "验收签收失败。"),
      });
    }
    return isPlainRecord(result.success.json) ? result.success.json : { ok: true };
  });

  const listRecentThreads = Effect.fnUntraced(function* () {
    if (!sql) return [] as ReadonlyArray<FeedbackRecentThread>;
    return yield* listRecentThreadsForFeedback(sql);
  });

  const createDraft = Effect.fnUntraced(function* (input: CreateFeedbackDraftInput) {
    if (!isFeedbackCategory(input.category)) {
      return yield* new FeedbackServiceError({
        status: 400,
        message: "不支持的反馈分类。",
      });
    }
    const trimmedTitle = typeof input.title === "string" ? input.title.trim() : "";
    if (trimmedTitle.length === 0 || trimmedTitle.length > MAX_FEEDBACK_TITLE_LENGTH) {
      return yield* new FeedbackServiceError({
        status: 400,
        message: `草稿标题长度需在 1 到 ${MAX_FEEDBACK_TITLE_LENGTH} 个字符之间。`,
      });
    }
    const trimmedBody = typeof input.body === "string" ? input.body.trim() : "";
    if (trimmedBody.length === 0 || trimmedBody.length > MAX_FEEDBACK_BODY_LENGTH) {
      return yield* new FeedbackServiceError({
        status: 400,
        message: `草稿内容长度需在 1 到 ${MAX_FEEDBACK_BODY_LENGTH} 个字符之间。`,
      });
    }
    const hexId = yield* nextRandomHex(8);
    const draftId = `draft_${hexId}`;
    const createdAt = DateTime.formatIso(yield* DateTime.now);
    const threadId = normalizeNonEmpty(input.threadId);
    const rawErrorSummary = normalizeNonEmpty(input.errorSummary);
    const errorSummary =
      rawErrorSummary !== undefined
        ? normalizeNonEmpty(redactSensitiveText(rawErrorSummary).text)
        : undefined;
    const attachSession = input.attachSession ?? input.category === "bug";
    const includeConversationText = input.includeConversationText ?? false;
    const source: FeedbackDraftSource = input.source ?? "manual";

    const draft: FeedbackDraft = {
      draftId,
      category: input.category,
      title: trimmedTitle,
      body: trimmedBody,
      ...(threadId !== undefined ? { threadId } : {}),
      ...(errorSummary !== undefined ? { errorSummary } : {}),
      attachSession,
      includeConversationText,
      createdAt,
      source,
    };

    drafts.set(draftId, draft);
    while (drafts.size > MAX_DRAFTS) {
      const oldestKey = drafts.keys().next().value;
      if (oldestKey === undefined) break;
      drafts.delete(oldestKey);
    }

    return draft;
  });

  const getDraft = Effect.fnUntraced(function* (draftId: string) {
    return drafts.get(draftId);
  });

  const listDrafts = Effect.fnUntraced(function* () {
    return [...drafts.values()].reverse();
  });

  const deleteDraft = Effect.fnUntraced(function* (draftId: string) {
    return drafts.delete(draftId);
  });

  const getBootstrap = Effect.fnUntraced(function* () {
    const [identity, board, recentThreads, currentDrafts] = yield* Effect.all([
      getIdentity(),
      getBoard(),
      listRecentThreads(),
      listDrafts(),
    ]);
    return {
      identity,
      board,
      recentThreads,
      drafts: currentDrafts,
    } satisfies FeedbackBootstrapResponse;
  });

  return {
    getIdentity,
    updateNickname,
    getBoard,
    getItem,
    previewSession,
    submitFeedback,
    replyToFeedback,
    signoffFeedback,
    listRecentThreads,
    getBootstrap,
    createDraft,
    getDraft,
    listDrafts,
    deleteDraft,
  } satisfies FeedbackService;
});

export const makeService = Effect.fnUntraced(function* (options?: MakeFeedbackServiceOptions) {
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

export const layer = Layer.effect(XtworkFeedback, makeService());
