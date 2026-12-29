// @effect-diagnostics globalDateInEffect:off
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
} from "@t3tools/contracts";
// @effect-diagnostics globalDateInEffect:off
import { isOpenArtifactType, type ArtifactStorageConfig } from "@t3tools/shared/xtworkArtifacts";
import * as ByteSize from "effect/ByteSize";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
// @effect-diagnostics globalDateInEffect:off
import { Headers, HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
// @effect-diagnostics globalDateInEffect:off
import { EnvironmentAuth, parseBearerToken } from "../auth/EnvironmentAuth.ts";
// @effect-diagnostics globalDateInEffect:off
import {
  ArtifactsServiceError,
  XtworkArtifacts,
  layer,
  makeService,
  type ArtifactsService,
  type MakeArtifactsServiceOptions,
} from "./artifactsService.ts";
// @effect-diagnostics globalDateInEffect:off
import { finalizeTurnWithEnforcer } from "./artifactsEnforcer.ts";

export {
  ArtifactsServiceError,
  XtworkArtifacts,
  layer,
  makeService,
  type ArtifactsService,
  type MakeArtifactsServiceOptions,
};

const ROUTE_PREFIX = "/api/xtwork/artifacts/";
const HEARTBEAT_INTERVAL = Duration.seconds(25);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

const jsonResponse = (value: unknown, status = 200) =>
  HttpServerResponse.jsonUnsafe(value ?? {}, {
    status,
    headers: { "cache-control": "no-store" },
  });

const errorResponse = (error: string, status: number, extra?: Record<string, unknown>) =>
  jsonResponse({ error, ...(extra ?? {}) }, status);

const serviceErrorResponse = (error: ArtifactsServiceError) =>
  errorResponse(error.message, error.status, {
    ...(error.code !== undefined ? { code: error.code } : {}),
  });

function makeArtifactsEventsResponse(service: ArtifactsService) {
  const buffered: string[] = [": connected\n\n"];
  let pushChunk: ((chunk: string) => void) | null = null;
  const unsubscribe = service.subscribeEvents((event) => {
    const chunk = `data: ${JSON.stringify(event)}\n\n`;
    if (pushChunk !== null) {
      pushChunk(chunk);
    } else if (buffered.length < 256) {
      buffered.push(chunk);
    }
  });
  const eventStream = Stream.callback<string>(
    (queue) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          pushChunk = (chunk) => {
            Queue.offerUnsafe(queue, chunk);
          };
          while (buffered.length > 0) {
            const next = buffered.shift();
            if (next !== undefined) pushChunk(next);
          }
          return () => {
            pushChunk = null;
            unsubscribe();
          };
        }),
        (cleanup) => Effect.sync(cleanup),
      ),
    { bufferSize: 256, strategy: "sliding" },
  );
  const heartbeat = Stream.tick(HEARTBEAT_INTERVAL).pipe(
    Stream.drop(1),
    Stream.map(() => ": ping\n\n"),
  );
  return HttpServerResponse.stream(
    eventStream.pipe(Stream.merge(heartbeat, { haltStrategy: "left" }), Stream.encodeText),
    {
      contentType: "text/event-stream",
      headers: {
        "cache-control": "no-cache",
        "x-accel-buffering": "no",
      },
    },
  );
}

export const serveArtifacts = Effect.fnUntraced(function* (service: ArtifactsService) {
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
      return errorResponse("当前会话没有产物管理权限。", 403);
    }
  } else if (!session.value.scopes.includes(AuthOrchestrationReadScope)) {
    return errorResponse("当前会话没有产物读取权限。", 403);
  }

  const url = new URL(request.url, "http://localhost");
  const action = url.pathname.startsWith(ROUTE_PREFIX)
    ? url.pathname.slice(ROUTE_PREFIX.length)
    : "";

  if (method === "GET") {
    if (action === "list") {
      const threadId = asNonEmptyString(url.searchParams.get("threadId") ?? undefined);
      const runId = asNonEmptyString(url.searchParams.get("runId") ?? undefined);
      const projectId = asNonEmptyString(url.searchParams.get("projectId") ?? undefined);
      const artifacts = yield* service.listArtifacts({
        ...(threadId !== undefined ? { threadId } : {}),
        ...(runId !== undefined ? { runId } : {}),
        ...(projectId !== undefined ? { projectId } : {}),
      });
      return jsonResponse({ artifacts });
    }

    if (action === "settings") {
      const projectId = asNonEmptyString(url.searchParams.get("projectId") ?? undefined);
      const workspaceRoot = asNonEmptyString(url.searchParams.get("workspaceRoot") ?? undefined);
      const scratchCwd = asNonEmptyString(url.searchParams.get("scratchCwd") ?? undefined);
      const status = yield* service.getSettingsStatus({
        ...(projectId !== undefined ? { projectId } : {}),
        ...(workspaceRoot !== undefined ? { workspaceRoot } : {}),
        ...(scratchCwd !== undefined ? { scratchCwd } : {}),
      });
      return jsonResponse(status);
    }

    if (action === "events") {
      return makeArtifactsEventsResponse(service);
    }

    if (action.startsWith("item/")) {
      const artifactId = asNonEmptyString(decodeURIComponent(action.slice("item/".length)));
      if (!artifactId) {
        return errorResponse("缺少产物 ID。", 400);
      }
      const artifact = yield* service.getArtifact(artifactId);
      if (artifact === undefined) {
        return errorResponse("找不到指定的产物。", 404);
      }
      const viewUrl = yield* service.getViewUrl(artifactId);
      return jsonResponse({ artifact, viewUrl });
    }

    return errorResponse("找不到产物接口。", 404);
  }

  if (method === "POST") {
    const rawBody = yield* request.json.pipe(
      Effect.provideService(HttpServerRequest.MaxBodySize, ByteSize.mebibytes(24)),
      Effect.option,
    );
    const body = Option.isSome(rawBody) && isRecord(rawBody.value) ? rawBody.value : {};

    if (action === "settings") {
      const patch: {
        customRootDir?: string;
        projectOverrides?: Record<string, string>;
        enforcementMode?: ArtifactStorageConfig["enforcementMode"];
        hideHtmlRenderTool?: boolean;
      } = {};
      if (body.customRootDir !== undefined) {
        if (typeof body.customRootDir !== "string") {
          return errorResponse("customRootDir 必须是字符串。", 400);
        }
        patch.customRootDir = body.customRootDir;
      }
      if (body.projectOverrides !== undefined) {
        if (!isRecord(body.projectOverrides)) {
          return errorResponse("projectOverrides 必须是对象。", 400);
        }
        patch.projectOverrides = Object.fromEntries(
          Object.entries(body.projectOverrides).filter(
            (entry): entry is [string, string] => typeof entry[1] === "string",
          ),
        );
      }
      if (body.enforcementMode !== undefined) {
        if (body.enforcementMode !== "balanced" && body.enforcementMode !== "strict") {
          return errorResponse("enforcementMode 必须是 balanced 或 strict。", 400);
        }
        patch.enforcementMode = body.enforcementMode;
      }
      if (body.hideHtmlRenderTool !== undefined) {
        if (typeof body.hideHtmlRenderTool !== "boolean") {
          return errorResponse("hideHtmlRenderTool 必须是布尔值。", 400);
        }
        patch.hideHtmlRenderTool = body.hideHtmlRenderTool;
      }
      return yield* service.updateSettings(patch).pipe(
        Effect.match({
          onSuccess: (status) => jsonResponse(status),
          onFailure: serviceErrorResponse,
        }),
      );
    }

    if (action === "open") {
      const artifactId = asNonEmptyString(body.artifactId);
      const artifactUrl = asNonEmptyString(body.artifactUrl);
      const threadId = asNonEmptyString(body.threadId);
      if (artifactId === undefined && artifactUrl === undefined) {
        return errorResponse("缺少产物标识。", 400);
      }
      return yield* service
        .openArtifact({
          ...(artifactId !== undefined ? { artifactId } : {}),
          ...(artifactUrl !== undefined ? { artifactUrl } : {}),
          ...(threadId !== undefined ? { threadId } : {}),
        })
        .pipe(
          Effect.match({
            onSuccess: (result) => jsonResponse({ opened: result.opened, viewUrl: result.viewUrl }),
            onFailure: serviceErrorResponse,
          }),
        );
    }

    if (action === "wrap") {
      const threadId = asNonEmptyString(body.threadId);
      const workspace = asNonEmptyString(body.workspace);
      const text = typeof body.text === "string" ? body.text : "";
      if (threadId === undefined || workspace === undefined) {
        return errorResponse("缺少 threadId 或 workspace。", 400);
      }
      if (text.trim() === "" && !Array.isArray(body.writtenFiles)) {
        return errorResponse("缺少待封装的文本内容。", 400);
      }
      const runId = asNonEmptyString(body.runId) ?? `wrap-${Date.now()}`;
      const writtenFiles = Array.isArray(body.writtenFiles)
        ? body.writtenFiles.filter((entry): entry is string => typeof entry === "string")
        : [];
      const typeHint = asNonEmptyString(body.artifactType);
      const projectId = asNonEmptyString(body.projectId);
      const result = yield* finalizeTurnWithEnforcer(service, {
        threadId,
        workspace,
        runId,
        text,
        ...(projectId !== undefined ? { projectId } : {}),
        writtenFiles,
        isDiscussionSummary: body.isDiscussionSummary === true,
        explicitArtifactRequest:
          body.explicitArtifactRequest === true ||
          (typeHint !== undefined && isOpenArtifactType(typeHint)),
        isGitSourceOnly: body.isGitSourceOnly === true,
      }).pipe(
        Effect.match({
          onSuccess: (value) => value,
          onFailure: () => null,
        }),
      );
      if (result === null) {
        return errorResponse("产物封装失败。", 500);
      }
      const artifact = result.artifactsCreated[0];
      if (artifact === undefined) {
        return jsonResponse({ artifact: null, classification: result.classification });
      }
      return jsonResponse({ artifact, classification: result.classification });
    }

    if (action.startsWith("item/") && action.endsWith("/export")) {
      const artifactId = asNonEmptyString(
        decodeURIComponent(action.slice("item/".length, action.length - "/export".length)),
      );
      if (!artifactId) {
        return errorResponse("缺少产物 ID。", 400);
      }
      const format = asNonEmptyString(body.format);
      if (format === undefined) {
        return errorResponse("缺少导出格式。", 400);
      }
      return yield* service.exportArtifact(artifactId, format).pipe(
        Effect.match({
          onSuccess: (result) =>
            jsonResponse({
              ok: result.isError !== true,
              content: result.content,
              ...(result.structuredContent !== undefined
                ? { structuredContent: result.structuredContent }
                : {}),
            }),
          onFailure: serviceErrorResponse,
        }),
      );
    }

    return errorResponse("找不到产物操作。", 404);
  }

  return errorResponse("找不到产物操作。", 404);
});

export const route = Layer.unwrap(
  Effect.map(XtworkArtifacts, (service) =>
    Layer.mergeAll(
      HttpRouter.add("GET", "/api/xtwork/artifacts/*", serveArtifacts(service)),
      HttpRouter.add("POST", "/api/xtwork/artifacts/*", serveArtifacts(service)),
    ),
  ),
);
