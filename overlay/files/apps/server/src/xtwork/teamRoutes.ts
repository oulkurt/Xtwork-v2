// @effect-diagnostics nodeBuiltinImport:off globalDateInEffect:off globalJsonInEffect:off effectFnOpportunity:off globalErrorInEffectCatch:off globalErrorInEffectFailure:off unknownInEffectCatch:off deterministicKeys:off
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
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import {
  isArtifactCollabMode,
  TEAM_HEARTBEAT_INTERVAL_MS,
  type TeamChannelKind,
} from "../../../../packages/shared/src/xtworkTeam.ts";
import { EnvironmentAuth, parseBearerToken } from "../auth/EnvironmentAuth.ts";
import { parseSubmitBody, TeamHostHttpError } from "./teamHost.ts";
import {
  layer,
  makeTeamService,
  TeamServiceError,
  XtworkTeam,
  type MakeTeamServiceOptions,
  type TeamService,
} from "./teamService.ts";

export {
  layer,
  makeTeamService,
  TeamServiceError,
  XtworkTeam,
  type MakeTeamServiceOptions,
  type TeamService,
};

const ROUTE_PREFIX = "/api/xtwork/team/";
const HEARTBEAT_DURATION = Duration.millis(TEAM_HEARTBEAT_INTERVAL_MS);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function parseIntParam(raw: string | null): number | undefined {
  if (raw === null || raw.trim() === "") return undefined;
  const parsed = Number.parseInt(raw.trim(), 10);
  return Number.isSafeInteger(parsed) ? parsed : undefined;
}

const jsonResponse = (value: unknown, status = 200) =>
  HttpServerResponse.jsonUnsafe(value ?? {}, {
    status,
    headers: { "cache-control": "no-store" },
  });

const errorResponse = (error: string, status: number, code?: string) =>
  jsonResponse({ error, ...(code !== undefined ? { code } : {}) }, status);

const toTeamServiceError = (error: unknown): TeamServiceError => {
  if (Schema.is(TeamServiceError)(error)) return error;
  if (error instanceof TeamHostHttpError) return new TeamServiceError({ status: error.status, message: error.message });
  const message = error instanceof Error ? error.message : String(error);
  return new TeamServiceError({ status: 500, message });
};

const toErrorResponse = (error: TeamServiceError) =>
  errorResponse(error.message, error.status, error.code);

const runPromiseRoute = <A>(
  thunk: () => Promise<A>,
  mapSuccess: (value: A) => HttpServerResponse.HttpServerResponse,
) =>
  Effect.tryPromise({
    try: thunk,
    catch: toTeamServiceError,
  }).pipe(
    Effect.match({
      onSuccess: mapSuccess,
      onFailure: toErrorResponse,
    }),
  );

const runSyncRoute = <A>(
  thunk: () => A,
  mapSuccess: (value: A) => HttpServerResponse.HttpServerResponse,
) =>
  Effect.try({
    try: thunk,
    catch: toTeamServiceError,
  }).pipe(
    Effect.match({
      onSuccess: mapSuccess,
      onFailure: toErrorResponse,
    }),
  );

export const serveTeam = Effect.fnUntraced(function* (service: TeamService) {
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
  if (writing) {
    if (
      session.value.subject !== "desktop-bootstrap" ||
      !session.value.scopes.includes(AuthOrchestrationOperateScope)
    ) {
      return errorResponse("当前会话没有团队协作管理权限。", 403);
    }
  } else if (!session.value.scopes.includes(AuthOrchestrationReadScope)) {
    return errorResponse("当前会话没有团队协作读取权限。", 403);
  }

  const url = new URL(request.url, "http://localhost");
  const action = url.pathname.startsWith(ROUTE_PREFIX)
    ? url.pathname.slice(ROUTE_PREFIX.length)
    : "";

  if (method === "GET") {
    if (action === "status") {
      return jsonResponse(service.getStatus());
    }

    if (action === "events") {
      const eventStream = Stream.callback<string>(
        (queue) =>
          Effect.acquireRelease(
            Effect.sync(() => {
              const unsubscribe = service.subscribe((event) => {
                Queue.offerUnsafe(queue, `event: team\ndata: ${JSON.stringify(event)}\n\n`);
              });
              Queue.offerUnsafe(queue, ": connected\n\n");
              Queue.offerUnsafe(
                queue,
                `event: team\ndata: ${JSON.stringify({
                  type: "team_status",
                  data: service.getStatus(),
                  timestamp: new Date().toISOString(),
                })}\n\n`,
              );
              return unsubscribe;
            }),
            (unsubscribe) => Effect.sync(unsubscribe),
          ),
        { bufferSize: 256, strategy: "sliding" },
      );
      const heartbeat = Stream.tick(HEARTBEAT_DURATION).pipe(Stream.map(() => ": ping\n\n"));
      return HttpServerResponse.stream(
        eventStream.pipe(Stream.merge(heartbeat, { haltStrategy: "left" }), Stream.encodeText),
        {
          contentType: "text/event-stream",
          headers: {
            "cache-control": "no-store, no-transform",
            "x-accel-buffering": "no",
          },
        },
      );
    }

    if (action === "shareable-threads") {
      return yield* runPromiseRoute(() => service.listShareableThreads(), (threads) => jsonResponse({ threads }));
    }

    if (action === "audit") {
      const limit = parseIntParam(url.searchParams.get("limit"));
      return yield* runSyncRoute(() => service.listAuditEntries(limit), (entries) => jsonResponse({ entries }));
    }

    if (action === "drafts") {
      return jsonResponse({ draft: service.getDraft(url.searchParams.get("channelId") ?? undefined) });
    }

    if (action === "host/invites") {
      return yield* runSyncRoute(
        () => service.listInvites(),
        (invites) => jsonResponse({ invites }),
      );
    }

    if (action === "members") {
      return yield* runPromiseRoute(
        () => service.getMembers(),
        (membersView) => jsonResponse(membersView),
      );
    }

    if (action === "policy") {
      return yield* runPromiseRoute(
        () => service.getPolicy(),
        (policy) => jsonResponse({ policy }),
      );
    }

    if (action === "channels") {
      return yield* runPromiseRoute(
        () => service.listChannels(),
        (result) => jsonResponse(result),
      );
    }

    const messagesMatch = /^channels\/([^/]+)\/messages$/u.exec(action);
    if (messagesMatch) {
      const channelId = decodeURIComponent(messagesMatch[1] ?? "");
      const beforeSeq = parseIntParam(url.searchParams.get("beforeSeq"));
      const afterSeq = parseIntParam(url.searchParams.get("afterSeq"));
      const limit = parseIntParam(url.searchParams.get("limit"));
      return yield* runPromiseRoute(
        () => service.getMessages(channelId, { afterSeq, beforeSeq, limit }),
        (result) => jsonResponse(result),
      );
    }

    if (action === "search") {
      const q = (url.searchParams.get("q") ?? "").trim();
      const channelId = url.searchParams.get("channelId")?.trim() || undefined;
      const limit = parseIntParam(url.searchParams.get("limit"));
      return yield* runPromiseRoute(
        () => service.searchMessages(q, { channelId, limit }),
        (result) => jsonResponse(result),
      );
    }

    const artifactSnapshotMatch = /^artifacts\/([^/]+)\/snapshot$/u.exec(action);
    if (artifactSnapshotMatch) {
      const artifactId = decodeURIComponent(artifactSnapshotMatch[1] ?? "");
      const rawFormat = (url.searchParams.get("format") ?? "html").trim().toLowerCase();
      if (rawFormat !== "html" && rawFormat !== "json") {
        return errorResponse("无效的快照格式。", 400, "INVALID_FORMAT");
      }
      const channelId = url.searchParams.get("channelId")?.trim() || undefined;
      return yield* runPromiseRoute(
        () =>
          service.readArtifactSnapshot(artifactId, {
            format: rawFormat,
            ...(channelId !== undefined ? { channelId } : {}),
          }),
        (snapshot) => {
          const body = new TextEncoder().encode(snapshot.body);
          const isHtml = snapshot.contentType.toLowerCase().includes("text/html");
          return HttpServerResponse.uint8Array(body, {
            status: 200,
            headers: {
              "content-type": snapshot.contentType,
              "cache-control": "private, no-store",
              "x-content-type-options": "nosniff",
              "content-security-policy": isHtml
                ? "default-src 'none'; style-src 'unsafe-inline'; img-src data: blob:; sandbox"
                : "default-src 'none'; sandbox",
            },
          });
        },
      );
    }

    const artifactExportGetMatch = /^artifacts\/([^/]+)\/export$/u.exec(action);
    if (artifactExportGetMatch) {
      const artifactId = decodeURIComponent(artifactExportGetMatch[1] ?? "");
      const format = (url.searchParams.get("format") ?? "").trim().toLowerCase();
      if (!/^[a-z0-9]{1,12}$/u.test(format)) {
        return errorResponse("无效的导出格式。", 400, "INVALID_FORMAT");
      }
      const channelId = url.searchParams.get("channelId")?.trim() || undefined;
      return yield* runPromiseRoute(
        () =>
          service.exportArtifact(artifactId, format, {
            ...(channelId !== undefined ? { channelId } : {}),
          }),
        (exported) => {
          const headers: Record<string, string> = {
            "content-type": exported.contentType,
            "cache-control": "private, no-store",
            "x-content-type-options": "nosniff",
            "content-security-policy": "default-src 'none'; sandbox",
          };
          if (exported.filename !== null) {
            const safeName = exported.filename.replaceAll(/[^a-zA-Z0-9._-]/gu, "_").slice(0, 128) || `artifact.${format}`;
            headers["content-disposition"] = `attachment; filename="${safeName}"`;
          }
          return HttpServerResponse.uint8Array(new Uint8Array(exported.bytes), {
            status: 200,
            headers,
          });
        },
      );
    }

    const fileMatch = /^files\/([^/]+)$/u.exec(action);
    if (fileMatch) {
      const fileName = decodeURIComponent(fileMatch[1] ?? "");
      return yield* runPromiseRoute(
        () => service.readFile(fileName),
        (file) =>
          HttpServerResponse.uint8Array(new Uint8Array(file.bytes), {
            status: 200,
            headers: {
              "content-type": file.mimeType,
              "cache-control": "private, no-store",
              "x-content-type-options": "nosniff",
              "content-security-policy": "default-src 'none'; sandbox",
            },
          }),
      );
    }

    return errorResponse("找不到团队协作接口。", 404);
  }

  if (method === "DELETE") {
    const inviteMatch = /^host\/invites\/([^/]+)$/u.exec(action);
    if (inviteMatch) {
      const inviteId = decodeURIComponent(inviteMatch[1] ?? "");
      return yield* runSyncRoute(
        () => service.deleteInvite(inviteId),
        (deleted) =>
          deleted
            ? jsonResponse({ revoked: true, deleted: true, id: inviteId })
            : errorResponse("找不到指定的邀请。", 404),
      );
    }

    if (action === "drafts") {
      service.clearDraft(url.searchParams.get("channelId") ?? undefined);
      return jsonResponse({ cleared: true });
    }

    return errorResponse("找不到团队协作操作。", 404);
  }

  if (method === "POST" || method === "PATCH") {
    const isSubmit = /^channels\/[^/]+\/submit$/u.test(action);
    const maxBodySize = isSubmit ? ByteSize.mebibytes(72) : ByteSize.kibibytes(256);
    const rawBody = yield* request.json.pipe(
      Effect.provideService(HttpServerRequest.MaxBodySize, maxBodySize),
      Effect.option,
    );
    const body = Option.isSome(rawBody) && isRecord(rawBody.value) ? rawBody.value : {};

    if (method === "PATCH") {
      const match = /^channels\/([^/]+)$/u.exec(action);
      if (!match) return errorResponse("找不到团队协作操作。", 404);
      const name = asNonEmptyString(body.name);
      if (!name) return errorResponse("缺少频道名称。", 400);
      return yield* runSyncRoute(
        () => service.renameChannel(decodeURIComponent(match[1]!), name),
        (channel) => jsonResponse({ channel }),
      );
    }

    if (action === "host/enable") {
      const port = body.port;
      if (port !== undefined && typeof port !== "number") return errorResponse("无效的端口号。", 400, "INVALID_PORT");
      const teamName = asNonEmptyString(body.teamName);
      const hostName = asNonEmptyString(body.hostName);
      const email =
        body.email === null
          ? null
          : typeof body.email === "string"
            ? body.email
            : undefined;
      const relayEnabled = typeof body.relayEnabled === "boolean" ? body.relayEnabled : undefined;
      const relayUrl = asNonEmptyString(body.relayUrl);
      const relayToken =
        body.relayToken === null
          ? null
          : typeof body.relayToken === "string"
            ? body.relayToken
            : undefined;
      return yield* runPromiseRoute(
        () =>
          service.enableHost({
            ...(port !== undefined ? { port } : {}),
            ...(teamName !== undefined ? { teamName } : {}),
            ...(hostName !== undefined ? { hostName } : {}),
            ...(email !== undefined ? { email } : {}),
            ...(relayEnabled !== undefined ? { relayEnabled } : {}),
            ...(relayUrl !== undefined ? { relayUrl } : {}),
            ...(relayToken !== undefined ? { relayToken } : {}),
          }),
        (status) => jsonResponse(status),
      );
    }

    if (action === "host/disable") {
      return yield* runPromiseRoute(
        () => service.disableHost(),
        (status) => jsonResponse(status),
      );
    }

    if (action === "host/relay") {
      const enabled = typeof body.enabled === "boolean" ? body.enabled : undefined;
      const serverUrl = asNonEmptyString(body.serverUrl);
      const relayToken =
        body.relayToken === null
          ? null
          : typeof body.relayToken === "string"
            ? body.relayToken
            : undefined;
      const regenerateCode = body.regenerateCode === true;
      return yield* runPromiseRoute(
        () =>
          service.configureRelay({
            ...(enabled !== undefined ? { enabled } : {}),
            ...(serverUrl !== undefined ? { serverUrl } : {}),
            ...(relayToken !== undefined ? { relayToken } : {}),
            ...(regenerateCode ? { regenerateCode: true } : {}),
          }),
        (status) => jsonResponse(status),
      );
    }

    if (action === "host/invites") {
      const name = asNonEmptyString(body.name) ?? null;
      const ttlMs = typeof body.ttlMs === "number" && Number.isFinite(body.ttlMs) ? body.ttlMs : undefined;
      const ttlHours =
        typeof body.ttlHours === "number" && Number.isFinite(body.ttlHours) ? body.ttlHours : undefined;
      return yield* runSyncRoute(
        () => service.createInvite({ name, ttlMs, ttlHours }),
        (created) => jsonResponse(created),
      );
    }

    const revokeMatch = /^members\/([^/]+)\/revoke$/u.exec(action);
    if (revokeMatch) {
      const memberId = decodeURIComponent(revokeMatch[1] ?? "");
      return yield* runSyncRoute(
        () => service.revokeMember(memberId),
        (member) => jsonResponse({ revoked: true, member }),
      );
    }

    if (action === "policy") {
      if (Option.isNone(rawBody) || !isRecord(rawBody.value)) return errorResponse("无效的团队策略。", 400);
      return yield* runSyncRoute(
        () => service.updatePolicy(body),
        (policy) => jsonResponse({ policy }),
      );
    }

    if (action === "join") {
      const inviteLink = asNonEmptyString(body.inviteLink) ?? asNonEmptyString(body.link);
      const name = asNonEmptyString(body.name);
      if (!inviteLink || !name) {
        return errorResponse("缺少邀请链接或显示名称。", 400);
      }
      const email =
        body.email === null
          ? null
          : typeof body.email === "string"
            ? body.email
            : undefined;
      return yield* runPromiseRoute(
        () => service.joinTeam({ inviteLink, name, ...(email !== undefined ? { email } : {}) }),
        (status) => jsonResponse(status),
      );
    }

    if (action === "leave") {
      return yield* runPromiseRoute(
        () => service.leaveTeam(),
        (status) => jsonResponse(status),
      );
    }

    if (action === "profile") {
      const name = asNonEmptyString(body.name);
      const teamName = asNonEmptyString(body.teamName);
      const email =
        body.email === null
          ? null
          : typeof body.email === "string"
            ? body.email
            : undefined;
      return yield* runPromiseRoute(
        () =>
          service.updateProfile({
            ...(name !== undefined ? { name } : {}),
            ...(teamName !== undefined ? { teamName } : {}),
            ...(email !== undefined ? { email } : {}),
          }),
        (status) => jsonResponse(status),
      );
    }

    if (action === "channels") {
      const name = asNonEmptyString(body.name);
      if (!name) {
        return errorResponse("缺少频道名称。", 400);
      }
      const kind: TeamChannelKind | undefined =
        body.kind === "thread" ? "thread" : body.kind === "channel" ? "channel" : undefined;
      return yield* runSyncRoute(
        () => service.createChannel({ name, kind }),
        (channel) => jsonResponse({ channel }),
      );
    }

    if (action === "channels/share") {
      const threadId = asNonEmptyString(body.threadId);
      if (!threadId) return errorResponse("缺少会话 ID。", 400);
      const name = asNonEmptyString(body.name);
      if (body.name !== undefined && !name) return errorResponse("无效的频道名称。", 400);
      return yield* runPromiseRoute(
        () => service.shareThreadAsChannel({ threadId, name }),
        (channel) => jsonResponse({ channel }),
      );
    }

    const operation = /^channels\/([^/]+)\/(archive|unarchive|unshare|stop)$/u.exec(action);
    if (operation) {
      const channelId = decodeURIComponent(operation[1]!);
      if (operation[2] === "stop") {
        return yield* runPromiseRoute(() => service.stopChannelGeneration(channelId), (stopped) => jsonResponse({ stopped }));
      }
      if (operation[2] === "unshare") {
        return yield* runSyncRoute(() => service.unshareThreadChannel(channelId), (unshared) => jsonResponse({ unshared }));
      }
      return yield* runSyncRoute(
        () => service.setChannelArchived(channelId, operation[2] === "archive"),
        (channel) => jsonResponse({ channel }),
      );
    }

    const submitMatch = /^channels\/([^/]+)\/submit$/u.exec(action);
    if (submitMatch) {
      const channelId = decodeURIComponent(submitMatch[1] ?? "");
      return yield* runPromiseRoute(
        () => service.submitMessage(channelId, parseSubmitBody(body)),
        (result) => jsonResponse(result),
      );
    }

    const collabModeMatch = /^channels\/([^/]+)\/collab-mode$/u.exec(action);
    if (collabModeMatch) {
      const channelId = decodeURIComponent(collabModeMatch[1] ?? "");
      const collabMode = body.mode;
      if (!isArtifactCollabMode(collabMode)) {
        return errorResponse("无效的协同编辑权限。", 400, "INVALID_COLLAB_MODE");
      }
      return yield* runSyncRoute(
        () => service.setChannelArtifactCollabMode(channelId, collabMode),
        (channel) => jsonResponse({ channel }),
      );
    }

    const collabSessionMatch = /^artifacts\/([^/]+)\/collab-session$/u.exec(action);
    if (collabSessionMatch) {
      const artifactId = decodeURIComponent(collabSessionMatch[1] ?? "");
      const channelId = asNonEmptyString(body.channelId) ?? url.searchParams.get("channelId")?.trim() ?? undefined;
      return yield* runPromiseRoute(
        () =>
          service.openArtifactCollabSession(artifactId, {
            ...(channelId !== undefined ? { channelId } : {}),
          }),
        (info) => jsonResponse(info),
      );
    }

    const artifactExportPostMatch = /^artifacts\/([^/]+)\/export$/u.exec(action);
    if (artifactExportPostMatch && method === "POST") {
      const artifactId = decodeURIComponent(artifactExportPostMatch[1] ?? "");
      const format = (asNonEmptyString(body.format) ?? url.searchParams.get("format")?.trim() ?? "").toLowerCase();
      if (!/^[a-z0-9]{1,12}$/u.test(format)) {
        return errorResponse("无效的导出格式。", 400, "INVALID_FORMAT");
      }
      const channelId = asNonEmptyString(body.channelId) ?? url.searchParams.get("channelId")?.trim() ?? undefined;
      return yield* runPromiseRoute(
        () =>
          service.exportArtifact(artifactId, format, {
            ...(channelId !== undefined ? { channelId } : {}),
          }),
        (exported) => {
          const headers: Record<string, string> = {
            "content-type": exported.contentType,
            "cache-control": "private, no-store",
            "x-content-type-options": "nosniff",
            "content-security-policy": "default-src 'none'; sandbox",
          };
          if (exported.filename !== null) {
            const safeName = exported.filename.replaceAll(/[^a-zA-Z0-9._-]/gu, "_").slice(0, 128) || `artifact.${format}`;
            headers["content-disposition"] = `attachment; filename="${safeName}"`;
          }
          return HttpServerResponse.uint8Array(new Uint8Array(exported.bytes), {
            status: 200,
            headers,
          });
        },
      );
    }

    if (action === "drafts") {
      const channelId = asNonEmptyString(body.channelId);
      if (!channelId) {
        return errorResponse("缺少草稿频道 ID。", 400);
      }
      const text = typeof body.text === "string" ? body.text : "";
      const replyToId = typeof body.replyToId === "string" ? body.replyToId : null;
      return yield* runSyncRoute(
        () => service.setDraft({ channelId, text, replyToId }),
        (draft) => jsonResponse({ draft }),
      );
    }
  }

  return errorResponse("找不到团队协作操作。", 404);
});

export const route = Layer.unwrap(
  Effect.map(XtworkTeam, (service) =>
    Layer.mergeAll(
      HttpRouter.add("GET", "/api/xtwork/team/*", serveTeam(service)),
      HttpRouter.add("POST", "/api/xtwork/team/*", serveTeam(service)),
      HttpRouter.add("PATCH", "/api/xtwork/team/*", serveTeam(service)),
      HttpRouter.add("DELETE", "/api/xtwork/team/*", serveTeam(service)),
    ),
  ),
);
