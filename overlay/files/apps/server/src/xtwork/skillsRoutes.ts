import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
} from "@t3tools/contracts";
import {
  isExternalSkillFolderKey,
  type ExternalSkillFolderKey,
  type SkillImportConflictPolicy,
  type SkillImportSourceKind,
  type SkillsCatalogSnapshot,
  type XtworkSkillExtractionConfig,
} from "@t3tools/shared/xtworkSkills";
import * as ByteSize from "effect/ByteSize";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import { Headers, HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { EnvironmentAuth, parseBearerToken } from "../auth/EnvironmentAuth.ts";
import {
  SkillExtractionError,
  XtworkSkillExtraction,
  layer as skillExtractionLayer,
  makeSkillExtractionService,
  type MakeSkillExtractionServiceOptions,
  type SkillExtractionService,
} from "./skillExtractionService.ts";
import {
  MAX_ARCHIVE_COMPRESSED_BYTES,
  type SkillImportExecuteInput,
  type SkillImportSourceRequest,
  type UploadedArchiveInput,
} from "./skillImportCore.ts";
import {
  SkillsServiceError,
  XtworkSkills,
  layer as skillsServiceLayer,
  makeSkillsService,
  type MakeSkillsServiceOptions,
  type SkillsService,
  type UpdateSkillsConfigPatch,
} from "./skillsService.ts";

export {
  SkillExtractionError,
  SkillsServiceError,
  XtworkSkillExtraction,
  XtworkSkills,
  makeSkillExtractionService,
  makeSkillsService,
  type MakeSkillExtractionServiceOptions,
  type MakeSkillsServiceOptions,
  type SkillExtractionService,
  type SkillsService,
  type UpdateSkillsConfigPatch,
};

const ROUTE_BASE = "/api/xtwork/skills";
const HEARTBEAT_INTERVAL = Duration.seconds(25);
const MAX_BODY_SIZE = ByteSize.mebibytes(2);
const DEFAULT_MAX_IMPORT_BODY_BYTES = 70 * 1024 * 1024;
const VALID_IMPORT_SOURCE_KINDS = new Set<SkillImportSourceKind>([
  "directory",
  "directories",
  "archive",
  "legacy",
]);
const VALID_CONFLICT_POLICIES = new Set<SkillImportConflictPolicy>([
  "skip",
  "overwrite",
  "rename",
]);

const decodeJsonText = Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown));

export interface ServeSkillsOptions {
  readonly maxImportBodyBytes?: number;
}

const readBoundedJsonObject = Effect.fnUntraced(function* (
  request: HttpServerRequest.HttpServerRequest,
  maxBytes: number,
) {
  const contentLengthHeader = request.headers["content-length"];
  if (typeof contentLengthHeader === "string") {
    const declared = Number.parseInt(contentLengthHeader, 10);
    if (Number.isFinite(declared) && declared > maxBytes) {
      return {
        ok: false as const,
        status: 413,
        code: "PAYLOAD_TOO_LARGE",
        message: "请求体超过大小限制。",
      };
    }
  }

  let totalBytes = 0;
  const chunks: Uint8Array[] = [];
  let exceeded = false;

  const streamRead = yield* Stream.runForEach(request.stream, (chunk) => {
    totalBytes += chunk.byteLength;
    if (totalBytes > maxBytes) {
      exceeded = true;
      return Effect.fail("PAYLOAD_TOO_LARGE" as const);
    }
    chunks.push(chunk);
    return Effect.void;
  }).pipe(
    Effect.as("ok" as const),
    Effect.orElseSucceed(() => "err" as const),
  );

  if (exceeded) {
    return {
      ok: false as const,
      status: 413,
      code: "PAYLOAD_TOO_LARGE",
      message: "请求体超过大小限制。",
    };
  }
  if (streamRead === "err") {
    return {
      ok: false as const,
      status: 400,
      code: "INVALID_JSON",
      message: "读取请求体失败。",
    };
  }

  const combined = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }

  const text = new TextDecoder("utf-8").decode(combined);
  const parsedOpt = yield* decodeJsonText(text).pipe(Effect.option);
  if (Option.isNone(parsedOpt) || !isRecord(parsedOpt.value)) {
    return {
      ok: false as const,
      status: 400,
      code: "INVALID_JSON",
      message: "请求体必须为有效 JSON 对象。",
    };
  }
  return { ok: true as const, value: parsedOpt.value };
});

function parseStringArrayField(
  raw: unknown,
  fieldName: string,
  maxItems: number,
  preserveRaw = false,
):
  | { readonly ok: true; readonly value: readonly string[] | undefined }
  | { readonly ok: false; readonly message: string } {
  if (raw === undefined) return { ok: true, value: undefined };
  if (!Array.isArray(raw)) {
    return { ok: false, message: `${fieldName} 必须为字符串数组。` };
  }
  if (raw.length > maxItems) {
    return { ok: false, message: `${fieldName} 数量超过上限（最多 ${maxItems} 项）。` };
  }
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string" || item.trim().length === 0) {
      return { ok: false, message: `${fieldName} 包含无效字符串项。` };
    }
    out.push(preserveRaw ? item : item.trim());
  }
  return { ok: true, value: out };
}

function parseImportSourceRequest(
  body: Record<string, unknown>,
):
  | { readonly ok: true; readonly request: SkillImportSourceRequest }
  | { readonly ok: false; readonly status: number; readonly message: string; readonly code?: string } {
  const sourceKindRaw = body.sourceKind;
  if (
    typeof sourceKindRaw !== "string" ||
    !VALID_IMPORT_SOURCE_KINDS.has(sourceKindRaw as SkillImportSourceKind)
  ) {
    return { ok: false, status: 400, message: "无效的导入来源类型 sourceKind。" };
  }
  const sourceKind = sourceKindRaw as SkillImportSourceKind;

  let conflictPolicy: SkillImportConflictPolicy | undefined;
  if (body.conflictPolicy !== undefined) {
    if (
      typeof body.conflictPolicy !== "string" ||
      !VALID_CONFLICT_POLICIES.has(body.conflictPolicy as SkillImportConflictPolicy)
    ) {
      return { ok: false, status: 400, message: "无效的冲突处理策略 conflictPolicy。" };
    }
    conflictPolicy = body.conflictPolicy as SkillImportConflictPolicy;
  }

  let preserveLegacyDisabledState: boolean | undefined;
  if (body.preserveLegacyDisabledState !== undefined) {
    if (typeof body.preserveLegacyDisabledState !== "boolean") {
      return { ok: false, status: 400, message: "preserveLegacyDisabledState 必须为布尔值。" };
    }
    preserveLegacyDisabledState = body.preserveLegacyDisabledState;
  }

  const directoryPath =
    typeof body.directoryPath === "string" && body.directoryPath.trim().length > 0
      ? body.directoryPath
      : undefined;
  const legacySourceDir =
    typeof body.legacySourceDir === "string" && body.legacySourceDir.trim().length > 0
      ? body.legacySourceDir
      : undefined;

  const directoryPathsParsed = parseStringArrayField(
    body.directoryPaths,
    "directoryPaths",
    200,
    true,
  );
  if (!directoryPathsParsed.ok) {
    return { ok: false, status: 400, message: directoryPathsParsed.message };
  }
  const archivePathsParsed = parseStringArrayField(body.archivePaths, "archivePaths", 50, true);
  if (!archivePathsParsed.ok) {
    return { ok: false, status: 400, message: archivePathsParsed.message };
  }

  let archives: UploadedArchiveInput[] | undefined;
  if (body.archives !== undefined) {
    if (!Array.isArray(body.archives)) {
      return { ok: false, status: 400, message: "archives 必须为数组。" };
    }
    if (body.archives.length > 20) {
      return { ok: false, status: 400, message: "单次最多上传 20 个归档包。" };
    }
    archives = [];
    for (const item of body.archives) {
      if (!isRecord(item) || typeof item.name !== "string" || typeof item.contentBase64 !== "string") {
        return { ok: false, status: 400, message: "归档包上传项格式无效。" };
      }
      const trimmedName = item.name.trim();
      if (trimmedName.length === 0) {
        return { ok: false, status: 400, message: "归档包文件名不能为空。" };
      }
      const bytes = Buffer.from(item.contentBase64, "base64");
      if (bytes.byteLength > MAX_ARCHIVE_COMPRESSED_BYTES) {
        return {
          ok: false,
          status: 413,
          code: "ZIP_BOMB_LIMIT",
          message: `归档包「${trimmedName}」超过 50 MB 大小上限。`,
        };
      }
      archives.push({ name: trimmedName, bytes });
    }
  }

  return {
    ok: true,
    request: {
      sourceKind,
      ...(directoryPath !== undefined ? { directoryPath } : {}),
      ...(directoryPathsParsed.value !== undefined ? { directoryPaths: directoryPathsParsed.value } : {}),
      ...(archivePathsParsed.value !== undefined ? { archivePaths: archivePathsParsed.value } : {}),
      ...(archives !== undefined ? { archives } : {}),
      ...(legacySourceDir !== undefined ? { legacySourceDir } : {}),
      ...(conflictPolicy !== undefined ? { conflictPolicy } : {}),
      ...(preserveLegacyDisabledState !== undefined ? { preserveLegacyDisabledState } : {}),
    },
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function decodeSegment(raw: string): string | null {
  try {
    const decoded = decodeURIComponent(raw).trim();
    return decoded.length > 0 ? decoded : null;
  } catch {
    return null;
  }
}

const jsonResponse = (value: unknown, status = 200) =>
  HttpServerResponse.jsonUnsafe(value ?? {}, {
    status,
    headers: { "cache-control": "no-store" },
  });

const errorResponse = (error: string, status: number, code?: string) =>
  jsonResponse({ error, ...(code !== undefined ? { code } : {}) }, status);

const serviceErrorResponse = (error: SkillsServiceError) =>
  errorResponse(error.message, error.status, error.code);

function redactSnapshotForCaller(
  snapshot: SkillsCatalogSnapshot,
  includeDiagnostics: boolean,
): SkillsCatalogSnapshot {
  if (includeDiagnostics) {
    return snapshot;
  }
  const { diagnostics: _omitted, ...rest } = snapshot;
  return rest;
}

function parseConfigPatch(
  body: Record<string, unknown>,
):
  | { readonly ok: true; readonly patch: UpdateSkillsConfigPatch }
  | { readonly ok: false; readonly message: string } {
  let folders: Partial<Record<ExternalSkillFolderKey, boolean>> | undefined;
  if (body.folders !== undefined) {
    if (!isRecord(body.folders)) {
      return { ok: false, message: "folders 参数必须为对象。" };
    }
    const nextFolders: Partial<Record<ExternalSkillFolderKey, boolean>> = {};
    for (const [key, value] of Object.entries(body.folders)) {
      if (!isExternalSkillFolderKey(key)) {
        return { ok: false, message: `未知的外部技能目录标识：${key}` };
      }
      if (typeof value !== "boolean") {
        return { ok: false, message: `目录开关 ${key} 必须为布尔值。` };
      }
      nextFolders[key] = value;
    }
    folders = nextFolders;
  }

  let extraction: Partial<XtworkSkillExtractionConfig> | undefined;
  if (body.extraction !== undefined) {
    if (!isRecord(body.extraction)) {
      return { ok: false, message: "extraction 参数必须为对象。" };
    }
    const nextExtraction: {
      enabled?: boolean;
      minToolCalls?: number;
      autoSave?: boolean;
    } = {};
    if (body.extraction.enabled !== undefined) {
      if (typeof body.extraction.enabled !== "boolean") {
        return { ok: false, message: "extraction.enabled 必须为布尔值。" };
      }
      nextExtraction.enabled = body.extraction.enabled;
    }
    if (body.extraction.minToolCalls !== undefined) {
      if (
        typeof body.extraction.minToolCalls !== "number" ||
        !Number.isFinite(body.extraction.minToolCalls)
      ) {
        return { ok: false, message: "extraction.minToolCalls 必须为有效数字。" };
      }
      nextExtraction.minToolCalls = body.extraction.minToolCalls;
    }
    if (body.extraction.autoSave !== undefined) {
      if (typeof body.extraction.autoSave !== "boolean") {
        return { ok: false, message: "extraction.autoSave 必须为布尔值。" };
      }
      nextExtraction.autoSave = body.extraction.autoSave;
    }
    extraction = nextExtraction;
  }

  return {
    ok: true,
    patch: {
      ...(folders !== undefined ? { folders } : {}),
      ...(extraction !== undefined ? { extraction } : {}),
    },
  };
}

function makeSseResponse(service: SkillsService) {
  const eventFrames = Stream.unwrap(
    Effect.map(service.openEventSubscription(), (subscription) =>
      Stream.concat(
        Stream.make(": connected\n\n"),
        Stream.fromEffectRepeat(PubSub.take(subscription)).pipe(
          Stream.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`),
        ),
      ),
    ),
  );
  const heartbeat = Stream.tick(HEARTBEAT_INTERVAL).pipe(
    Stream.drop(1),
    Stream.map(() => ": ping\n\n"),
  );
  const combined = eventFrames.pipe(
    Stream.merge(heartbeat, { haltStrategy: "left" }),
    Stream.encodeText,
  );
  return HttpServerResponse.stream(combined, {
    contentType: "text/event-stream",
    headers: {
      "cache-control": "no-store, no-transform",
      "x-accel-buffering": "no",
    },
  });
}

export const serveSkillsWithOptions = Effect.fnUntraced(function* (
  service: SkillsService,
  options?: ServeSkillsOptions,
) {
  const maxImportBodyBytes = options?.maxImportBodyBytes ?? DEFAULT_MAX_IMPORT_BODY_BYTES;
  const request = yield* HttpServerRequest.HttpServerRequest;
  if (parseBearerToken(request) === null) {
    return errorResponse("请先连接本机服务。", 401);
  }
  const auth = yield* EnvironmentAuth;
  const bearerOnly = request.modify({ headers: Headers.remove(request.headers, "cookie") });
  const session = yield* auth.authenticateHttpRequest(bearerOnly).pipe(Effect.option);
  if (Option.isNone(session)) {
    return errorResponse("请先连接本机服务。", 401);
  }

  const method = request.method;
  const writing = method !== "GET";
  const isLocalDesktopOperator =
    session.value.subject === "desktop-bootstrap" &&
    session.value.scopes.includes(AuthOrchestrationOperateScope);

  if (writing) {
    if (!isLocalDesktopOperator) {
      return errorResponse("当前会话没有技能管理写入权限。", 403);
    }
  } else if (!session.value.scopes.includes(AuthOrchestrationReadScope)) {
    return errorResponse("当前会话没有技能读取权限。", 403);
  }

  const url = new URL(request.url, "http://localhost");
  const pathname = url.pathname.replace(/\/+$/, "");
  const suffix = pathname === ROUTE_BASE
    ? ""
    : pathname.startsWith(`${ROUTE_BASE}/`)
      ? pathname.slice(ROUTE_BASE.length + 1)
      : null;

  if (suffix === null) {
    return errorResponse("找不到技能管理接口。", 404);
  }

  if (method === "GET") {
    if (suffix === "") {
      const snapshot = yield* service.getSnapshot();
      return jsonResponse(redactSnapshotForCaller(snapshot, isLocalDesktopOperator));
    }

    if (suffix === "events") {
      return makeSseResponse(service);
    }

    if (suffix === "diagnostics") {
      if (!isLocalDesktopOperator) {
        return errorResponse("当前会话没有技能诊断访问权限。", 403);
      }
      const diagnostics = yield* service.getDiagnostics();
      return jsonResponse({ diagnostics });
    }

    if (suffix === "suggestions") {
      const threadId = url.searchParams.get("threadId")?.trim() || undefined;
      const suggestions = yield* service.listSuggestions(threadId);
      const suggestion =
        threadId !== undefined
          ? yield* service.getLatestSuggestionForThread(threadId)
          : (suggestions.find((item) => item.status === "pending") ?? suggestions[0] ?? null);
      return jsonResponse({
        suggestion,
        suggestions,
      });
    }

    const skillId = decodeSegment(suffix);
    if (skillId === null) {
      return errorResponse("无效的技能标识。", 400);
    }
    return yield* service.getSkillDetail(skillId).pipe(
      Effect.match({
        onSuccess: (skill) => jsonResponse({ skill }),
        onFailure: serviceErrorResponse,
      }),
    );
  }

  if (method === "PUT") {
    const rawBody = yield* request.json.pipe(
      Effect.provideService(HttpServerRequest.MaxBodySize, MAX_BODY_SIZE),
      Effect.option,
    );
    if (Option.isNone(rawBody) || !isRecord(rawBody.value)) {
      return errorResponse("请求体必须为有效 JSON 对象。", 400);
    }
    const body = rawBody.value;

    if (suffix === "config") {
      const parsed = parseConfigPatch(body);
      if (!parsed.ok) {
        return errorResponse(parsed.message, 400);
      }
      return yield* service.updateConfig(parsed.patch).pipe(
        Effect.match({
          onSuccess: (snapshot) => jsonResponse(snapshot),
          onFailure: serviceErrorResponse,
        }),
      );
    }

    const skillId = decodeSegment(suffix);
    if (skillId === null) {
      return errorResponse("无效的技能标识。", 400);
    }
    if (typeof body.enabled !== "boolean") {
      return errorResponse("缺少布尔字段 enabled。", 400);
    }
    return yield* service.setSkillEnabled(skillId, body.enabled).pipe(
      Effect.match({
        onSuccess: (snapshot) => jsonResponse(snapshot),
        onFailure: serviceErrorResponse,
      }),
    );
  }

  if (method === "POST") {
    if (suffix === "refresh") {
      return yield* service.refresh("manual").pipe(
        Effect.match({
          onSuccess: (snapshot) => jsonResponse({ snapshot }),
          onFailure: serviceErrorResponse,
        }),
      );
    }

    if (suffix === "open-folder") {
      return yield* service.openPersonalFolder().pipe(
        Effect.match({
          onSuccess: (result) => jsonResponse(result),
          onFailure: serviceErrorResponse,
        }),
      );
    }

    if (suffix === "import/preview") {
      const bodyResult = yield* readBoundedJsonObject(request, maxImportBodyBytes);
      if (!bodyResult.ok) {
        return errorResponse(bodyResult.message, bodyResult.status, bodyResult.code);
      }
      const parsed = parseImportSourceRequest(bodyResult.value);
      if (!parsed.ok) {
        return errorResponse(parsed.message, parsed.status, parsed.code);
      }
      return yield* service.previewImport(parsed.request).pipe(
        Effect.match({
          onSuccess: (preview) => jsonResponse(preview),
          onFailure: serviceErrorResponse,
        }),
      );
    }

    if (suffix === "import/execute") {
      const bodyResult = yield* readBoundedJsonObject(request, maxImportBodyBytes);
      if (!bodyResult.ok) {
        return errorResponse(bodyResult.message, bodyResult.status, bodyResult.code);
      }
      const parsed = parseImportSourceRequest(bodyResult.value);
      if (!parsed.ok) {
        return errorResponse(parsed.message, parsed.status, parsed.code);
      }
      const expectedPreviewFingerprint =
        typeof bodyResult.value.expectedPreviewFingerprint === "string"
          ? bodyResult.value.expectedPreviewFingerprint.trim()
          : "";
      if (expectedPreviewFingerprint.length === 0) {
        return errorResponse("请先预览并确认本次技能导入后再执行。", 400, "MISSING_PREVIEW_FINGERPRINT");
      }
      const selectedParsed = parseStringArrayField(
        bodyResult.value.selectedCandidateIds,
        "selectedCandidateIds",
        2000,
      );
      if (!selectedParsed.ok) {
        return errorResponse(selectedParsed.message, 400);
      }
      const executeInput: SkillImportExecuteInput = {
        ...parsed.request,
        expectedPreviewFingerprint,
        ...(selectedParsed.value !== undefined
          ? { selectedCandidateIds: selectedParsed.value }
          : {}),
      };
      return yield* service.executeImport(executeInput).pipe(
        Effect.match({
          onSuccess: (report) => jsonResponse(report),
          onFailure: serviceErrorResponse,
        }),
      );
    }

    if (suffix.startsWith("suggestions/")) {
      const rest = suffix.slice("suggestions/".length);
      if (rest.endsWith("/accept")) {
        const rawId = rest.slice(0, -"/accept".length);
        const suggestionId = decodeSegment(rawId);
        if (suggestionId === null) {
          return errorResponse("无效的建议标识。", 400);
        }
        const rawBody = yield* request.json.pipe(
          Effect.provideService(HttpServerRequest.MaxBodySize, MAX_BODY_SIZE),
          Effect.option,
        );
        const body = Option.isSome(rawBody) && isRecord(rawBody.value) ? rawBody.value : {};
        if (body.content !== undefined && typeof body.content !== "string") {
          return errorResponse("content 字段必须为字符串。", 400);
        }
        return yield* service.acceptSuggestion(suggestionId, body.content).pipe(
          Effect.match({
            onSuccess: (result) => jsonResponse(result),
            onFailure: serviceErrorResponse,
          }),
        );
      }

      if (rest.endsWith("/dismiss")) {
        const rawId = rest.slice(0, -"/dismiss".length);
        const suggestionId = decodeSegment(rawId);
        if (suggestionId === null) {
          return errorResponse("无效的建议标识。", 400);
        }
        return yield* service.dismissSuggestion(suggestionId).pipe(
          Effect.match({
            onSuccess: (result) => jsonResponse(result),
            onFailure: serviceErrorResponse,
          }),
        );
      }

      return errorResponse("找不到技能建议操作。", 404);
    }

    if (suffix === "") {
      const rawBody = yield* request.json.pipe(
        Effect.provideService(HttpServerRequest.MaxBodySize, MAX_BODY_SIZE),
        Effect.option,
      );
      if (Option.isNone(rawBody) || !isRecord(rawBody.value)) {
        return errorResponse("请求体必须为有效 JSON 对象。", 400);
      }
      const name = typeof rawBody.value.name === "string" ? rawBody.value.name : "";
      const content = typeof rawBody.value.content === "string" ? rawBody.value.content : "";
      if (name.trim().length === 0 || content.trim().length === 0) {
        return errorResponse("缺少技能名称 name 或内容 content。", 400);
      }
      return yield* service.createPersonalSkill({ name, content }).pipe(
        Effect.match({
          onSuccess: (result) => jsonResponse(result),
          onFailure: serviceErrorResponse,
        }),
      );
    }

    return errorResponse("找不到技能操作。", 404);
  }

  if (method === "DELETE") {
    const skillId = decodeSegment(suffix);
    if (skillId === null) {
      return errorResponse("无效的技能标识。", 400);
    }
    return yield* service.deleteSkill(skillId).pipe(
      Effect.match({
        onSuccess: (result) => jsonResponse(result),
        onFailure: serviceErrorResponse,
      }),
    );
  }

  return errorResponse("不支持的请求方法。", 405);
});

export const serveSkills = (service: SkillsService) =>
  serveSkillsWithOptions(service, undefined);

export const layer = skillExtractionLayer.pipe(Layer.provideMerge(skillsServiceLayer));

export const route = Layer.unwrap(
  Effect.gen(function* () {
    const service = yield* XtworkSkills;
    yield* Effect.serviceOption(XtworkSkillExtraction);
    return Layer.mergeAll(
      HttpRouter.add("GET", "/api/xtwork/skills/*", serveSkills(service)),
      HttpRouter.add("POST", "/api/xtwork/skills/*", serveSkills(service)),
      HttpRouter.add("PUT", "/api/xtwork/skills/*", serveSkills(service)),
      HttpRouter.add("DELETE", "/api/xtwork/skills/*", serveSkills(service)),
    );
  }),
);
