// @effect-diagnostics globalDate:off effectTryWithoutCatch:off
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
} from "@t3tools/contracts";
import * as ByteSize from "effect/ByteSize";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import { Headers, HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import type { XtworkMcpStreamEvent } from "@t3tools/shared/xtworkMcp";
import { EnvironmentAuth, parseBearerToken } from "../auth/EnvironmentAuth.ts";
import { requestUrl } from "../requestUrl.ts";
import { renderOAuthCallbackHtml } from "./mcpOAuth.ts";
import {
  McpServiceError,
  XtworkMcpService,
  layer as mcpServiceLayer,
  makeMcpService,
  type MakeMcpServiceOptions,
  type McpServiceShape,
} from "./mcpService.ts";

export {
  McpServiceError,
  XtworkMcpService,
  makeMcpService,
  type MakeMcpServiceOptions,
  type McpServiceShape,
};

const ROUTE_BASE = "/api/xtwork/mcp";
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

const serviceErrorResponse = (error: unknown) =>
  Schema.is(McpServiceError)(error)
    ? errorResponse(error.message, error.status, error.code)
    : errorResponse(error instanceof Error ? error.message : String(error), 500);

const oauthCallbackHtmlResponse = (html: string, status = 200) =>
  HttpServerResponse.text(html, {
    status,
    contentType: "text/html; charset=utf-8",
    headers: { "cache-control": "no-store" },
  });

function makeSseResponse(service: McpServiceShape) {
  const eventFrames = Stream.unwrap(
    Effect.map(
      Effect.zip(service.openEventSubscription(), service.getSnapshot()),
      ([subscription, snapshot]) => {
        const initialEvent: XtworkMcpStreamEvent = {
          type: "snapshot_updated",
          timestamp: new Date().toISOString(),
          snapshot,
        };
        return Stream.concat(
          Stream.make(": connected\n\n"),
          Stream.concat(
            Stream.make(`event: ${initialEvent.type}\ndata: ${JSON.stringify(initialEvent)}\n\n`),
            Stream.fromEffectRepeat(PubSub.take(subscription)).pipe(
              Stream.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`),
            ),
          ),
        );
      },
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

export const serveMcp = Effect.fnUntraced(function* (service: McpServiceShape) {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const url = new URL(request.url, "http://localhost");
  const pathname = url.pathname.replace(/\/+$/, "");
  const suffix = pathname === ROUTE_BASE
    ? ""
    : pathname.startsWith(`${ROUTE_BASE}/`)
      ? pathname.slice(ROUTE_BASE.length + 1)
      : null;

  if (suffix === null) {
    return errorResponse("找不到 MCP 管理接口。", 404);
  }

  const method = request.method;

  if (suffix === "oauth/callback" && method === "GET") {
    const result = yield* service.handleOAuthCallback({
      state: url.searchParams.get("state") ?? undefined,
      code: url.searchParams.get("code") ?? undefined,
      error: url.searchParams.get("error") ?? undefined,
      errorDescription: url.searchParams.get("error_description") ?? undefined,
    });
    if (result.error === "Missing state parameter" || result.error === "Unknown authorization request") {
      return oauthCallbackHtmlResponse(renderOAuthCallbackHtml(false, result.error), 400);
    }
    if (!result.ok) {
      return oauthCallbackHtmlResponse(
        renderOAuthCallbackHtml(false, result.error ?? "Authorization failed"),
      );
    }
    return oauthCallbackHtmlResponse(
      renderOAuthCallbackHtml(true, "Authorization successful! You can close this window."),
    );
  }

  if (parseBearerToken(request) === null) {
    return errorResponse("请先连接本机服务。", 401);
  }
  const auth = yield* EnvironmentAuth;
  const bearerOnly = request.modify({ headers: Headers.remove(request.headers, "cookie") });
  const session = yield* auth.authenticateHttpRequest(bearerOnly).pipe(Effect.option);
  if (Option.isNone(session)) {
    return errorResponse("请先连接本机服务。", 401);
  }

  const writing = method !== "GET";
  const isLocalDesktopOperator =
    session.value.subject === "desktop-bootstrap" &&
    session.value.scopes.includes(AuthOrchestrationOperateScope);

  if (writing) {
    if (!isLocalDesktopOperator) {
      return errorResponse("当前会话没有 MCP 服务器管理写入权限。", 403);
    }
  } else if (!session.value.scopes.includes(AuthOrchestrationReadScope)) {
    return errorResponse("当前会话没有 MCP 服务器读取权限。", 403);
  }

  const readBody = Effect.fnUntraced(function* () {
    const rawBody = yield* request.json.pipe(
      Effect.provideService(HttpServerRequest.MaxBodySize, MAX_BODY_SIZE),
      Effect.option,
    );
    if (Option.isNone(rawBody)) return undefined;
    return rawBody.value;
  });

  if (method === "GET") {
    if (suffix === "") {
      const snapshot = yield* service.getSnapshot();
      return jsonResponse(snapshot);
    }

    if (suffix === "events") {
      return makeSseResponse(service);
    }

    if (suffix === "marketplace") {
      const forceRefresh = url.searchParams.get("refresh") === "1" || url.searchParams.get("refresh") === "true";
      const snapshot = yield* service.getMarketplace(forceRefresh);
      return jsonResponse(snapshot);
    }

    if (suffix === "local-configs") {
      if (!isLocalDesktopOperator) {
        return errorResponse("当前会话没有读取本机 MCP 配置的权限。", 403);
      }
      return yield* service.detectLocalConfigs().pipe(
        Effect.match({
          onSuccess: (detected) => jsonResponse(detected),
          onFailure: serviceErrorResponse,
        }),
      );
    }

    if (suffix === "export") {
      const exported = yield* service.exportConfigJson();
      return jsonResponse(exported);
    }

    if (suffix.startsWith("servers/")) {
      const rest = suffix.slice("servers/".length);
      const segments = rest.split("/").filter((segment) => segment.length > 0);
      const serverId = segments[0] !== undefined ? decodeSegment(segments[0]) : null;
      if (serverId === null) {
        return errorResponse("无效的 MCP 服务器标识。", 400);
      }
      if (segments.length === 1) {
        return yield* service.getServer(serverId).pipe(
          Effect.match({
            onSuccess: (server) => jsonResponse(server),
            onFailure: serviceErrorResponse,
          }),
        );
      }
      if (segments.length === 3 && segments[1] === "oauth" && segments[2] === "status") {
        return yield* service.getOAuthStatus(serverId).pipe(
          Effect.match({
            onSuccess: (state) => jsonResponse(state),
            onFailure: serviceErrorResponse,
          }),
        );
      }
      return errorResponse("找不到 MCP 服务器接口。", 404);
    }

    return errorResponse("找不到 MCP 管理接口。", 404);
  }

  const bodyValue = yield* readBody();
  const body = isRecord(bodyValue) ? bodyValue : {};

  if (method === "POST" && suffix === "servers") {
    if (!isRecord(bodyValue)) {
      return errorResponse("请求体必须为有效 JSON 对象。", 400);
    }
    return yield* service.createServer(body).pipe(
      Effect.match({
        onSuccess: (result) => jsonResponse(result, 201),
        onFailure: serviceErrorResponse,
      }),
    );
  }

  if (method === "POST" && suffix === "servers/import") {
    if (!isRecord(bodyValue)) {
      return errorResponse("请求体必须为有效 JSON 对象。", 400);
    }
    const localSelections = Array.isArray(body.localSelections)
      ? body.localSelections.flatMap((entry) => {
          if (!isRecord(entry)) return [];
          if (typeof entry.source !== "string" || typeof entry.name !== "string") return [];
          return [{ source: entry.source, name: entry.name }];
        })
      : undefined;
    return yield* service.importServers({
      servers: Array.isArray(body.servers) ? body.servers : undefined,
      json: typeof body.json === "string" ? body.json : typeof body.config === "string" ? body.config : undefined,
      overwrite: body.overwrite === true,
      ...(localSelections !== undefined ? { localSelections } : {}),
    }).pipe(
      Effect.match({
        onSuccess: (result) => jsonResponse(result),
        onFailure: serviceErrorResponse,
      }),
    );
  }

  if (method === "POST" && suffix === "refresh") {
    const snapshot = yield* service.refreshAll();
    return jsonResponse(snapshot);
  }

  if (suffix.startsWith("servers/")) {
    const rest = suffix.slice("servers/".length);
    const segments = rest.split("/").filter((segment) => segment.length > 0);
    const serverId = segments[0] !== undefined ? decodeSegment(segments[0]) : null;
    if (serverId === null) {
      return errorResponse("无效的 MCP 服务器标识。", 400);
    }

    if (method === "PUT" && segments.length === 1) {
      if (!isRecord(bodyValue)) {
        return errorResponse("请求体必须为有效 JSON 对象。", 400);
      }
      return yield* service.updateServer(serverId, body).pipe(
        Effect.match({
          onSuccess: (result) => jsonResponse(result),
          onFailure: serviceErrorResponse,
        }),
      );
    }

    if (method === "DELETE" && segments.length === 1) {
      return yield* service.deleteServer(serverId).pipe(
        Effect.match({
          onSuccess: (result) => jsonResponse(result),
          onFailure: serviceErrorResponse,
        }),
      );
    }

    if (method === "POST" && segments.length === 2 && segments[1] === "reconnect") {
      return yield* service.reconnectServer(serverId).pipe(
        Effect.match({
          onSuccess: (result) => jsonResponse(result),
          onFailure: serviceErrorResponse,
        }),
      );
    }

    if (method === "PATCH" && segments.length === 2 && segments[1] === "tools") {
      if (!isRecord(bodyValue) || typeof body.toolName !== "string" || body.toolName.length === 0) {
        return errorResponse("缺少字符串字段 toolName。", 400);
      }
      if (typeof body.enabled !== "boolean") {
        return errorResponse("缺少布尔字段 enabled。", 400);
      }
      return yield* service.toggleTool(serverId, body.toolName, body.enabled).pipe(
        Effect.match({
          onSuccess: (result) => jsonResponse(result),
          onFailure: serviceErrorResponse,
        }),
      );
    }

    if (method === "POST" && segments.length === 3 && segments[1] === "resources" && segments[2] === "read") {
      if (!isRecord(bodyValue) || typeof body.uri !== "string" || body.uri.length === 0) {
        return errorResponse("缺少字符串字段 uri。", 400);
      }
      return yield* service.readResource(serverId, body.uri).pipe(
        Effect.match({
          onSuccess: (result) => jsonResponse(result),
          onFailure: serviceErrorResponse,
        }),
      );
    }

    if (method === "POST" && segments.length === 3 && segments[1] === "oauth" && segments[2] === "start") {
      const baseUrl = Option.getOrUndefined(requestUrl(request));
      const callbackBaseUrl = baseUrl !== undefined ? baseUrl.origin : "http://localhost";
      const serverUrl = isRecord(bodyValue) && typeof body.serverUrl === "string" && body.serverUrl.length > 0
        ? body.serverUrl
        : undefined;
      return yield* service.startOAuth(serverId, callbackBaseUrl, serverUrl).pipe(
        Effect.match({
          onSuccess: (result) =>
            jsonResponse({
              status: result.status,
              ...(result.status === "redirect" ? { authUrl: result.authUrl } : {}),
              ...(result.status === "error" ? { error: result.error } : {}),
              oauth: result.oauth,
            }),
          onFailure: serviceErrorResponse,
        }),
      );
    }

    if (method === "POST" && segments.length === 3 && segments[1] === "oauth" && segments[2] === "cancel") {
      return yield* service.cancelOAuth(serverId).pipe(
        Effect.match({
          onSuccess: (result) => jsonResponse(result),
          onFailure: serviceErrorResponse,
        }),
      );
    }

    if (method === "DELETE" && segments.length === 2 && segments[1] === "oauth") {
      return yield* service.revokeOAuth(serverId).pipe(
        Effect.match({
          onSuccess: (result) => jsonResponse(result),
          onFailure: serviceErrorResponse,
        }),
      );
    }

    return errorResponse("找不到 MCP 服务器操作。", 404);
  }

  return errorResponse("找不到 MCP 管理操作。", 404);
});

export const layer = mcpServiceLayer;

export const route = Layer.unwrap(
  Effect.map(XtworkMcpService, (service) =>
    Layer.mergeAll(
      HttpRouter.add("GET", ROUTE_BASE, serveMcp(service)),
      HttpRouter.add("GET", `${ROUTE_BASE}/*`, serveMcp(service)),
      HttpRouter.add("POST", `${ROUTE_BASE}/*`, serveMcp(service)),
      HttpRouter.add("PUT", `${ROUTE_BASE}/*`, serveMcp(service)),
      HttpRouter.add("PATCH", `${ROUTE_BASE}/*`, serveMcp(service)),
      HttpRouter.add("DELETE", `${ROUTE_BASE}/*`, serveMcp(service)),
    ),
  ),
);
