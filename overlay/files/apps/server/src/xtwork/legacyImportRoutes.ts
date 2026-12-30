import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  ThreadId,
} from "@t3tools/contracts";
import * as ByteSize from "effect/ByteSize";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { Headers, HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import { EnvironmentAuth, parseBearerToken } from "../auth/EnvironmentAuth.ts";

type EnvironmentAuthService = EnvironmentAuth["Service"];
import { isRecord } from "../mcp/XtworkPluginHost.ts";
import {
  layer as importerLayer,
  validateProjectOverridesInput,
  XtworkLegacyConversationImporter,
  type LegacyConversationImporterShape,
  type LegacyImportError,
  type LegacyProjectOverride,
} from "./legacyConversationImporter.ts";

const decodeJson = Schema.decodeUnknownEffect(Schema.Json);
const decodeJsonText = Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown));

const jsonResponse = (payload: unknown, status = 200) =>
  HttpServerResponse.jsonUnsafe(payload, {
    status,
    headers: { "cache-control": "no-store" },
  });

const errorResponse = (message: string, status: number, code?: string) =>
  jsonResponse({ error: message, ...(code ? { code } : {}) }, status);

const authorize = Effect.fn("XtworkLegacyImport.authorize")(function* (
  auth: EnvironmentAuthService,
  writing: boolean,
) {
  const request = yield* HttpServerRequest.HttpServerRequest;
  if (parseBearerToken(request) === null) {
    return { ok: false as const, response: errorResponse("请先登录后操作旧版数据导入。", 401) };
  }
  const bearerRequest = request.modify({ headers: Headers.remove(request.headers, "cookie") });
  const session = yield* auth.authenticateHttpRequest(bearerRequest).pipe(Effect.option);
  if (Option.isNone(session)) {
    return { ok: false as const, response: errorResponse("请先登录后操作旧版数据导入。", 401) };
  }
  if (
    session.value.subject !== "desktop-bootstrap" ||
    !session.value.scopes.includes(
      writing ? AuthOrchestrationOperateScope : AuthOrchestrationReadScope,
    )
  ) {
    return {
      ok: false as const,
      response: errorResponse("旧版数据导入仅限已认证的本机桌面客户端访问。", 403),
    };
  }
  return { ok: true as const, request };
});

const readOptionalJsonObject = Effect.fn("XtworkLegacyImport.readOptionalJsonObject")(function* (
  request: HttpServerRequest.HttpServerRequest,
  maxKiB = 64,
) {
  const text = yield* request.text.pipe(
    Effect.provideService(HttpServerRequest.MaxBodySize, ByteSize.kibibytes(maxKiB)),
    Effect.option,
  );
  if (Option.isNone(text)) return Option.none<Record<string, unknown>>();
  const trimmed = text.value.trim();
  if (!trimmed) return Option.some<Record<string, unknown>>({});
  const parsed = yield* decodeJsonText(trimmed).pipe(Effect.option);
  return Option.filter(parsed, isRecord);
});

const readJsonObject = Effect.fn("XtworkLegacyImport.readJsonObject")(function* (
  request: HttpServerRequest.HttpServerRequest,
  maxKiB = 128,
) {
  const decoded = yield* request.json.pipe(
    Effect.provideService(HttpServerRequest.MaxBodySize, ByteSize.kibibytes(maxKiB)),
    Effect.flatMap(decodeJson),
    Effect.option,
  );
  if (Option.isNone(decoded) || !isRecord(decoded.value)) {
    return Option.none<Record<string, unknown>>();
  }
  return Option.some(decoded.value);
});

function optionalString(obj: Record<string, unknown>, key: string): string | undefined {
  return typeof obj[key] === "string" && obj[key].trim().length > 0 ? obj[key].trim() : undefined;
}

function optionalBoolean(obj: Record<string, unknown>, key: string): boolean | undefined {
  return typeof obj[key] === "boolean" ? obj[key] : undefined;
}

function parseStrictRetrySessionKeys(obj: Record<string, unknown>):
  | { readonly ok: true; readonly value: ReadonlyArray<string> | undefined }
  | { readonly ok: false; readonly error: string } {
  if (!("retrySessionKeys" in obj) || obj.retrySessionKeys === undefined) {
    return { ok: true, value: undefined };
  }
  if (!Array.isArray(obj.retrySessionKeys) || obj.retrySessionKeys.length === 0) {
    return { ok: false, error: "重试会话列表为空或格式无效，请重新预览后再试。" };
  }
  const normalized: string[] = [];
  for (const item of obj.retrySessionKeys) {
    if (typeof item !== "string" || item.trim().length === 0) {
      return { ok: false, error: "重试会话列表包含无效项，请重新预览后再试。" };
    }
    normalized.push(item.trim());
  }
  return { ok: true, value: normalized };
}

function parseStrictProjectOverrides(obj: Record<string, unknown>):
  | { readonly ok: true; readonly value: ReadonlyArray<LegacyProjectOverride> | undefined }
  | { readonly ok: false; readonly error: string } {
  if (!("projectOverrides" in obj) || obj.projectOverrides === undefined) {
    return { ok: true, value: undefined };
  }
  const validated = validateProjectOverridesInput(
    obj.projectOverrides as ReadonlyArray<LegacyProjectOverride>,
  );
  if (!validated.ok) {
    return { ok: false, error: validated.error };
  }
  return { ok: true, value: Array.from(validated.byWorkspaceId.values()) };
}

function mapImportError(error: LegacyImportError) {
  switch (error._tag) {
    case "LegacyImportBusyError":
      return errorResponse(error.message, 409, "import_in_progress");
    case "LegacyImportPreviewDriftedError":
      return errorResponse(error.message, 409, "preview_drifted");
    case "LegacyImportValidationError":
      return errorResponse(error.message, 400, "invalid_source");
    case "LegacyImportProjectTargetError":
      return errorResponse(error.message, 400, "invalid_project_target");
    case "LegacyImportTargetUnavailableError":
      return errorResponse(error.message, 409, "target_workspace_unavailable");
    case "LegacyImportExecutionError":
      return errorResponse(error.message || "旧版对话导入失败，请稍后重试。", 500, "import_failed");
  }
}

const detectSourcesHandler = Effect.fn("XtworkLegacyImportRoutes.detectSources")(function* (
  authService: EnvironmentAuthService,
  importer: LegacyConversationImporterShape,
) {
  const auth = yield* authorize(authService, false);
  if (!auth.ok) return auth.response;
  const body = yield* readOptionalJsonObject(auth.request, 32);
  if (Option.isNone(body)) return errorResponse("无效的 JSON 请求体。", 400);
  return yield* importer
    .detectSources({
      includeDefaultPaths: optionalBoolean(body.value, "includeDefaultPaths"),
      customDir: optionalString(body.value, "customDir"),
      includeCalendarAndVault: optionalBoolean(body.value, "includeCalendarAndVault"),
    })
    .pipe(
      Effect.map((sources) => jsonResponse({ sources })),
      Effect.catch((error) => Effect.succeed(mapImportError(error))),
    );
});

const previewSourceHandler = Effect.fn("XtworkLegacyImportRoutes.previewSource")(function* (
  authService: EnvironmentAuthService,
  importer: LegacyConversationImporterShape,
) {
  const auth = yield* authorize(authService, false);
  if (!auth.ok) return auth.response;
  const body = yield* readJsonObject(auth.request, 128);
  if (Option.isNone(body)) return errorResponse("无效的 JSON 请求体。", 400);
  const sourceDir = optionalString(body.value, "sourceDir");
  if (!sourceDir) return errorResponse("缺少 sourceDir 参数。", 400);
  const overridesParsed = parseStrictProjectOverrides(body.value);
  if (!overridesParsed.ok) {
    return errorResponse(overridesParsed.error, 400, "invalid_project_target");
  }
  return yield* importer
    .previewSource({
      sourceDir,
      label: optionalString(body.value, "label"),
      includeChat: optionalBoolean(body.value, "includeChat"),
      includeAgent: optionalBoolean(body.value, "includeAgent"),
      includeArchived: optionalBoolean(body.value, "includeArchived"),
      projectOverrides: overridesParsed.value,
    })
    .pipe(
      Effect.map((preview) => jsonResponse(preview)),
      Effect.catch((error) => Effect.succeed(mapImportError(error))),
    );
});

const executeImportHandler = Effect.fn("XtworkLegacyImportRoutes.executeImport")(function* (
  authService: EnvironmentAuthService,
  importer: LegacyConversationImporterShape,
) {
  const auth = yield* authorize(authService, true);
  if (!auth.ok) return auth.response;
  const body = yield* readJsonObject(auth.request, 256);
  if (Option.isNone(body)) return errorResponse("无效的 JSON 请求体。", 400);
  const sourceDir = optionalString(body.value, "sourceDir");
  if (!sourceDir) return errorResponse("缺少 sourceDir 参数。", 400);
  const expectedPreviewFingerprint = optionalString(body.value, "expectedPreviewFingerprint");
  if (!expectedPreviewFingerprint) {
    return errorResponse("请先预览并确认本次导入范围后再执行导入。", 400, "missing_preview_fingerprint");
  }
  const retryParsed = parseStrictRetrySessionKeys(body.value);
  if (!retryParsed.ok) {
    return errorResponse(retryParsed.error, 400, "invalid_retry_keys");
  }
  const overridesParsed = parseStrictProjectOverrides(body.value);
  if (!overridesParsed.ok) {
    return errorResponse(overridesParsed.error, 400, "invalid_project_target");
  }
  return yield* importer
    .executeImport({
      sourceDir,
      label: optionalString(body.value, "label"),
      includeChat: optionalBoolean(body.value, "includeChat"),
      includeAgent: optionalBoolean(body.value, "includeAgent"),
      includeArchived: optionalBoolean(body.value, "includeArchived"),
      projectOverrides: overridesParsed.value,
      expectedPreviewFingerprint,
      retrySessionKeys: retryParsed.value,
    })
    .pipe(
      Effect.map((result) => jsonResponse(result)),
      Effect.catch((error) => Effect.succeed(mapImportError(error))),
    );
});

const threadPolicyHandler = Effect.fn("XtworkLegacyImportRoutes.threadPolicy")(function* (
  authService: EnvironmentAuthService,
  importer: LegacyConversationImporterShape,
) {
  const auth = yield* authorize(authService, false);
  if (!auth.ok) return auth.response;
  const body = yield* readJsonObject(auth.request, 32);
  if (Option.isNone(body)) return errorResponse("无效的 JSON 请求体。", 400);
  const threadId = optionalString(body.value, "threadId");
  if (!threadId) return errorResponse("缺少 threadId 参数。", 400);
  return yield* importer.readThreadContinuationPolicy(ThreadId.make(threadId)).pipe(
    Effect.map((policy) => jsonResponse(policy)),
    Effect.catch((error) => Effect.succeed(mapImportError(error))),
  );
});

export const layer = importerLayer;

export const route = Layer.unwrap(
  Effect.gen(function* () {
    const authService = yield* EnvironmentAuth;
    const importer = yield* XtworkLegacyConversationImporter;
    return Layer.mergeAll(
      HttpRouter.add(
        "POST",
        "/api/xtwork/legacy-import/sources",
        detectSourcesHandler(authService, importer),
      ),
      HttpRouter.add(
        "POST",
        "/api/xtwork/legacy-import/preview",
        previewSourceHandler(authService, importer),
      ),
      HttpRouter.add(
        "POST",
        "/api/xtwork/legacy-import/execute",
        executeImportHandler(authService, importer),
      ),
      HttpRouter.add(
        "POST",
        "/api/xtwork/legacy-import/thread-policy",
        threadPolicyHandler(authService, importer),
      ),
    );
  }),
);
