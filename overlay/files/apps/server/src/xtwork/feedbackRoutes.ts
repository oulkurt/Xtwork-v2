import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
} from "@t3tools/contracts";
import {
  isFeedbackCategory,
  type FeedbackImageUploadInput,
  type FeedbackSubmitRequest,
} from "@t3tools/shared/xtworkFeedback";
import * as ByteSize from "effect/ByteSize";
import * as Effect from "effect/Effect";
import { Headers, HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { EnvironmentAuth, parseBearerToken } from "../auth/EnvironmentAuth.ts";
import { redactSensitiveText } from "./feedbackRedactor.ts";
import {
  FeedbackServiceError,
  XtworkFeedback,
  layer,
  makeService,
  type CreateFeedbackDraftInput,
  type FeedbackService,
  type MakeFeedbackServiceOptions,
} from "./feedbackService.ts";

export {
  FeedbackServiceError,
  XtworkFeedback,
  layer,
  makeService,
  type CreateFeedbackDraftInput,
  type FeedbackService,
  type MakeFeedbackServiceOptions,
};

const ROUTE_PREFIX = "/api/xtwork/feedback/";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function parsePositiveInt(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isInteger(value) && value > 0) {
    return value;
  }
  if (typeof value === "string" && /^\d+$/u.test(value.trim())) {
    const parsed = Number.parseInt(value.trim(), 10);
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
  }
  return undefined;
}

function parseBooleanQuery(value: string | null, defaultValue: boolean): boolean {
  if (value === null) return defaultValue;
  const lower = value.trim().toLowerCase();
  if (lower === "false" || lower === "0" || lower === "no") return false;
  if (lower === "true" || lower === "1" || lower === "yes") return true;
  return defaultValue;
}

function parseImageInputs(value: unknown): ReadonlyArray<FeedbackImageUploadInput> | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) return [];
  const parsed: Array<FeedbackImageUploadInput> = [];
  for (const entry of value) {
    if (!isRecord(entry)) {
      parsed.push({ filename: "", mimeType: "", dataUrl: "" });
      continue;
    }
    parsed.push({
      filename: typeof entry.filename === "string" ? entry.filename : "",
      mimeType: typeof entry.mimeType === "string" ? entry.mimeType : "",
      dataUrl: typeof entry.dataUrl === "string" ? entry.dataUrl : "",
    });
  }
  return parsed;
}

const jsonResponse = (value: unknown, status = 200) =>
  HttpServerResponse.jsonUnsafe(value ?? {}, {
    status,
    headers: { "cache-control": "no-store" },
  });

const errorResponse = (error: string, status: number, extra?: Record<string, unknown>) =>
  jsonResponse({ error: redactSensitiveText(error).text, ...(extra ?? {}) }, status);

const serviceErrorResponse = (error: FeedbackServiceError) =>
  errorResponse(error.message, error.status, {
    ...(error.code !== undefined ? { code: error.code } : {}),
    ...(error.fallbackIssueUrl !== undefined ? { fallbackIssueUrl: error.fallbackIssueUrl } : {}),
  });

export const serveFeedback = Effect.fnUntraced(function* (service: FeedbackService) {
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
  if (
    !session.value.scopes.includes(
      writing ? AuthOrchestrationOperateScope : AuthOrchestrationReadScope,
    ) ||
    (writing && session.value.subject !== "desktop-bootstrap")
  ) {
    return errorResponse("当前会话没有意见反馈管理权限。", 403);
  }

  const url = new URL(request.url, "http://localhost");
  const action = url.pathname.startsWith(ROUTE_PREFIX)
    ? url.pathname.slice(ROUTE_PREFIX.length)
    : "";

  if (method === "GET") {
    if (action === "bootstrap") {
      const snapshot = yield* service.getBootstrap();
      return jsonResponse(snapshot);
    }

    if (action === "board") {
      const forceRefresh = parseBooleanQuery(
        url.searchParams.get("forceRefresh") ?? url.searchParams.get("refresh"),
        false,
      );
      const board = yield* service.getBoard({ forceRefresh });
      return jsonResponse(board);
    }

    if (action.startsWith("item/") || action.startsWith("items/")) {
      const rawNumber = action.startsWith("items/")
        ? action.slice("items/".length)
        : action.slice("item/".length);
      const itemNumber = parsePositiveInt(rawNumber);
      if (itemNumber === undefined) {
        return errorResponse("无效的反馈编号。", 400);
      }
      return yield* service.getItem(itemNumber).pipe(
        Effect.match({
          onSuccess: (item) => jsonResponse(item),
          onFailure: serviceErrorResponse,
        }),
      );
    }

    if (action === "session-preview") {
      const threadId = asNonEmptyString(url.searchParams.get("threadId"));
      if (!threadId) {
        return errorResponse("缺少会话 ID。", 400);
      }
      const includeConversationText = parseBooleanQuery(
        url.searchParams.get("includeConversationText"),
        true,
      );
      return yield* service.previewSession({ threadId, includeConversationText }).pipe(
        Effect.match({
          onSuccess: (preview) => jsonResponse(preview),
          onFailure: serviceErrorResponse,
        }),
      );
    }

    if (action.startsWith("draft/") || action.startsWith("drafts/")) {
      const wrapped = action.startsWith("drafts/");
      const draftId = asNonEmptyString(
        wrapped ? action.slice("drafts/".length) : action.slice("draft/".length),
      );
      if (!draftId) {
        return errorResponse("缺少草稿 ID。", 400);
      }
      const draft = yield* service.getDraft(draftId);
      if (!draft) {
        return errorResponse("找不到指定的反馈草稿。", 404);
      }
      return jsonResponse(wrapped ? { draft } : draft);
    }

    return errorResponse("找不到意见反馈接口。", 404);
  }

  if (method === "DELETE") {
    if (action.startsWith("draft/") || action.startsWith("drafts/")) {
      const draftId = asNonEmptyString(
        action.startsWith("drafts/")
          ? action.slice("drafts/".length)
          : action.slice("draft/".length),
      );
      if (!draftId) {
        return errorResponse("缺少草稿 ID。", 400);
      }
      const deleted = yield* service.deleteDraft(draftId);
      if (!deleted) {
        return errorResponse("找不到指定的反馈草稿。", 404);
      }
      return jsonResponse({ deleted: true, draftId });
    }
    return errorResponse("找不到意见反馈操作。", 404);
  }

  if (method === "POST") {
    const maxBodySize = action === "submit" ? ByteSize.mebibytes(24) : ByteSize.kibibytes(256);
    const rawBody = yield* request.json.pipe(
      Effect.provideService(HttpServerRequest.MaxBodySize, maxBodySize),
      Effect.option,
    );
    const body = Option.isSome(rawBody) && isRecord(rawBody.value) ? rawBody.value : {};

    if (action === "diagnostic/preview") {
      const threadId = asNonEmptyString(body.threadId);
      if (!threadId) {
        return errorResponse("缺少会话 ID。", 400);
      }
      const includeConversationText =
        typeof body.includeConversationText === "boolean" ? body.includeConversationText : true;
      return yield* service.previewSession({ threadId, includeConversationText }).pipe(
        Effect.match({
          onSuccess: (preview) => jsonResponse(preview),
          onFailure: serviceErrorResponse,
        }),
      );
    }

    if (action === "profile") {
      const nickname = typeof body.nickname === "string" ? body.nickname : "";
      return yield* service.updateNickname(nickname).pipe(
        Effect.match({
          onSuccess: (identity) => jsonResponse(identity),
          onFailure: serviceErrorResponse,
        }),
      );
    }

    if (action === "submit") {
      if (!isFeedbackCategory(body.category)) {
        return errorResponse("不支持的反馈分类。", 400);
      }
      if (body.images !== undefined && !Array.isArray(body.images)) {
        return errorResponse("图片参数格式不正确。", 400);
      }
      const images = parseImageInputs(body.images);
      const nickname = typeof body.nickname === "string" ? body.nickname : undefined;
      const threadId = asNonEmptyString(body.threadId);
      const draftId = asNonEmptyString(body.draftId);
      const appVersion = asNonEmptyString(body.appVersion);
      const platform = asNonEmptyString(body.platform);
      const submitInput: FeedbackSubmitRequest = {
        category: body.category,
        title: typeof body.title === "string" ? body.title : "",
        body: typeof body.body === "string" ? body.body : "",
        ...(nickname !== undefined ? { nickname } : {}),
        ...(images !== undefined ? { images } : {}),
        ...(threadId !== undefined ? { threadId } : {}),
        ...(typeof body.attachSession === "boolean" ? { attachSession: body.attachSession } : {}),
        ...(typeof body.includeConversationText === "boolean"
          ? { includeConversationText: body.includeConversationText }
          : {}),
        ...(draftId !== undefined ? { draftId } : {}),
        ...(appVersion !== undefined ? { appVersion } : {}),
        ...(platform !== undefined ? { platform } : {}),
      };
      return yield* service.submitFeedback(submitInput).pipe(
        Effect.match({
          onSuccess: (result) => jsonResponse(result),
          onFailure: serviceErrorResponse,
        }),
      );
    }

    if (action === "reply") {
      const itemNumber = parsePositiveInt(body.number);
      if (itemNumber === undefined) {
        return errorResponse("无效的反馈编号。", 400);
      }
      const replyBody = typeof body.body === "string" ? body.body : "";
      return yield* service.replyToFeedback({ number: itemNumber, body: replyBody }).pipe(
        Effect.match({
          onSuccess: (result) => jsonResponse(result),
          onFailure: serviceErrorResponse,
        }),
      );
    }

    if (action === "signoff") {
      const itemNumber = parsePositiveInt(body.number);
      if (itemNumber === undefined) {
        return errorResponse("无效的反馈编号。", 400);
      }
      const signedBy = asNonEmptyString(body.signedBy);
      return yield* service
        .signoffFeedback({
          number: itemNumber,
          ...(signedBy !== undefined ? { signedBy } : {}),
        })
        .pipe(
          Effect.match({
            onSuccess: (result) => jsonResponse(result),
            onFailure: serviceErrorResponse,
          }),
        );
    }
  }

  return errorResponse("找不到意见反馈操作。", 404);
});

export const route = Layer.unwrap(
  Effect.map(XtworkFeedback, (service) =>
    Layer.mergeAll(
      HttpRouter.add("GET", "/api/xtwork/feedback/*", serveFeedback(service)),
      HttpRouter.add("POST", "/api/xtwork/feedback/*", serveFeedback(service)),
      HttpRouter.add("DELETE", "/api/xtwork/feedback/*", serveFeedback(service)),
    ),
  ),
);
