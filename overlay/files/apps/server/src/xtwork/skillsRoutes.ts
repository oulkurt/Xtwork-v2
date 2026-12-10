// @effect-diagnostics globalJsonInEffect:off
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
} from "@t3tools/contracts";
import {
  isExternalSkillFolderKey,
  type ExternalSkillFolderKey,
  type XtworkSkillExtractionConfig,
} from "@t3tools/shared/xtworkSkills";
import * as ByteSize from "effect/ByteSize";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import { Headers, HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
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

export const serveSkills = Effect.fnUntraced(function* (service: SkillsService) {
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
      return jsonResponse(snapshot);
    }

    if (suffix === "events") {
      return makeSseResponse(service);
    }

    if (suffix === "suggestions") {
      const threadId = url.searchParams.get("threadId")?.trim() || undefined;
      const suggestions = yield* service.listSuggestions(threadId);
      return jsonResponse({
        suggestion: suggestions[0] ?? null,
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

export const layer = skillExtractionLayer.pipe(Layer.provideMerge(skillsServiceLayer));

export const route = Layer.unwrap(
  Effect.gen(function* () {
    const service = yield* XtworkSkills;
    yield* Effect.serviceOption(XtworkSkillExtraction);
    return Layer.mergeAll(
      HttpRouter.add("GET", "/api/xtwork/skills", serveSkills(service)),
      HttpRouter.add("POST", "/api/xtwork/skills", serveSkills(service)),
      HttpRouter.add("GET", "/api/xtwork/skills/*", serveSkills(service)),
      HttpRouter.add("POST", "/api/xtwork/skills/*", serveSkills(service)),
      HttpRouter.add("PUT", "/api/xtwork/skills/*", serveSkills(service)),
      HttpRouter.add("DELETE", "/api/xtwork/skills/*", serveSkills(service)),
    );
  }),
);
