import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { HttpClient, HttpClientResponse, HttpServerRequest } from "effect/http";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import { EnvironmentAuth } from "../auth/EnvironmentAuth.ts";
import { makeService, serveFeedback, type FeedbackService } from "./feedbackRoutes.ts";
import type { ModelChannelsService } from "./modelChannelsRoutes.ts";

const testLayer = Layer.mergeAll(
  NodeServices.layer,
  NodeSqliteClient.layer({ filename: ":memory:" }),
);

const makeFakeAuth = (subject: string, scopes: ReadonlyArray<string>) =>
  Layer.succeed(EnvironmentAuth, {
    authenticateHttpRequest: () =>
      Effect.succeed({
        sessionId: "sess-fb-1",
        subject,
        scopes,
        method: "bearer-session-token",
        role: "owner",
        client: {},
        expiresAt: "2026-12-31T23:59:59.000Z",
      }),
  } as unknown as Context.Service.Shape<typeof EnvironmentAuth>);

const invokeRoute = Effect.fnUntraced(function* (
  service: FeedbackService,
  options: {
    readonly method: "GET" | "POST" | "DELETE";
    readonly path: string;
    readonly token?: string;
    readonly cookie?: string;
    readonly body?: unknown;
    readonly subject?: string;
    readonly scopes?: ReadonlyArray<string>;
  },
) {
  const headers: Record<string, string> = {};
  if (options.token) headers.authorization = `Bearer ${options.token}`;
  if (options.cookie) headers.cookie = options.cookie;
  if (options.body !== undefined) headers["content-type"] = "application/json";
  const webReq = new Request(`http://127.0.0.1:3773${options.path}`, {
    method: options.method,
    headers,
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
  });
  const serverReq = HttpServerRequest.fromWeb(webReq);
  const authLayer = makeFakeAuth(
    options.subject ?? "desktop-bootstrap",
    options.scopes ?? [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
  );
  const res = yield* serveFeedback(service).pipe(
    Effect.provideService(HttpServerRequest.HttpServerRequest, serverReq),
    Effect.provide(authLayer),
  );
  const body =
    res.body._tag === "Uint8Array"
      ? (JSON.parse(new TextDecoder().decode(res.body.body)) as Record<string, unknown>)
      : {};
  return { status: res.status, headers: res.headers, body };
});

const createThreadFixture = Effect.fnUntraced(function* (sql: SqlClient.SqlClient) {
  yield* sql`
    CREATE TABLE IF NOT EXISTS orchestration_v2_projection_threads (
      thread_id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      title TEXT NOT NULL,
      default_provider TEXT NOT NULL,
      runtime_mode TEXT NOT NULL,
      interaction_mode TEXT NOT NULL,
      active_provider_thread_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      archived_at TEXT,
      deleted_at TEXT,
      payload_json TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS orchestration_v2_projection_messages (
      message_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      run_id TEXT,
      node_id TEXT,
      role TEXT NOT NULL,
      streaming INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      payload_json TEXT NOT NULL
    )
  `;
  yield* sql`
    INSERT OR REPLACE INTO orchestration_v2_projection_threads VALUES
    ('thread-fb-1', 'proj-1', 'UI Freeze in /Users/mizu/code', 'pi', 'auto', 'default', NULL, '2026-10-01T00:00:00Z', '2026-10-01T01:00:00Z', NULL, NULL, '{}')
  `;
  yield* sql`
    INSERT OR REPLACE INTO orchestration_v2_projection_messages VALUES
    ('msg-1', 'thread-fb-1', NULL, NULL, 'user', 0, '2026-10-01T01:00:00Z', '2026-10-01T01:00:00Z', '{"text":"PRIVATE_SESSION_SECRET_PAYLOAD sk-ant-secret1234567890"}')
  `;
});

const sampleItem = {
  number: 42,
  title: "提交测试标题",
  body: "详细描述内容",
  category: "bug",
  status: "proposed",
  createdAt: "2026-10-01T01:00:00.000Z",
  updatedAt: "2026-10-01T01:00:00.000Z",
  author: {
    displayName: "张三",
    avatarColor: "#1d4ed8",
    isCompanyMember: false,
    isCurrentUser: true,
  },
  images: [],
  replyCount: 0,
  diagnosticId: "diag_abc123456789",
  isMine: true,
};

const tinyPngDataUrl =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aF9sAAAAASUVORK5CYII=";

it.layer(testLayer)("feedbackRoutes", (it) => {
  it.effect("enforces Bearer auth (401), read scope, and desktop-bootstrap write authorization (403)", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "xtwork-fb-auth-" });
      const offlineClient = HttpClient.make((request) =>
        Effect.succeed(HttpClientResponse.fromWeb(request, new Response("offline", { status: 503 }))),
      );
      const service = yield* makeService({
        stateDir: dir,
        baseDir: dir,
        logsDir: dir,
        endpointUrl: "https://feedback.example.test",
        httpClient: offlineClient,
      });

      const unauth = yield* invokeRoute(service, {
        method: "GET",
        path: "/api/xtwork/feedback/bootstrap",
        cookie: "session=ignored",
      });
      expect(unauth.status).toBe(401);
      expect(unauth.headers["cache-control"]).toBe("no-store");

      const forbiddenRead = yield* invokeRoute(service, {
        method: "GET",
        path: "/api/xtwork/feedback/board",
        token: "valid",
        scopes: [],
      });
      expect(forbiddenRead.status).toBe(403);

      const nonDesktopWrite = yield* invokeRoute(service, {
        method: "POST",
        path: "/api/xtwork/feedback/profile",
        token: "valid",
        subject: "remote-browser",
        body: { nickname: "Alice" },
      });
      expect(nonDesktopWrite.status).toBe(403);

      const nonDesktopDelete = yield* invokeRoute(service, {
        method: "DELETE",
        path: "/api/xtwork/feedback/drafts/draft_1234",
        token: "valid",
        subject: "remote-browser",
      });
      expect(nonDesktopDelete.status).toBe(403);

      const readOk = yield* invokeRoute(service, {
        method: "GET",
        path: "/api/xtwork/feedback/bootstrap",
        token: "valid",
        subject: "remote-viewer",
        scopes: [AuthOrchestrationReadScope],
      });
      expect(readOk.status).toBe(200);
      expect(readOk.headers["cache-control"]).toBe("no-store");
      expect((readOk.body.board as { source: string }).source).toBe("local-fallback");
      expect((readOk.body.identity as { installId: string }).installId).toBe("");
      expect(readOk.body.recentThreads).toEqual([]);
      expect(readOk.body.drafts).toEqual([]);

      const removedSessionPreview = yield* invokeRoute(service, {
        method: "GET",
        path: "/api/xtwork/feedback/session-preview?threadId=thread-fb-1",
        token: "valid",
      });
      expect(removedSessionPreview.status).toBe(404);
    }).pipe(Effect.scoped),
  );

  it.effect("gates diagnostic preview and drafts behind desktop-bootstrap + operate scope and scrubs remote bootstrap", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const fs = yield* FileSystem.FileSystem;
      yield* createThreadFixture(sql);
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "xtwork-fb-remote-scrub-" });
      const offlineClient = HttpClient.make((request) =>
        Effect.succeed(HttpClientResponse.fromWeb(request, new Response("offline", { status: 503 }))),
      );
      const service = yield* makeService({
        stateDir: dir,
        baseDir: dir,
        logsDir: dir,
        endpointUrl: "https://feedback.example.test",
        sql,
        httpClient: offlineClient,
      });

      const draft = yield* service.createDraft({
        category: "bug",
        title: "Sensitive local draft",
        body: "Draft details",
        threadId: "thread-fb-1",
      });

      const remotePreview = yield* invokeRoute(service, {
        method: "POST",
        path: "/api/xtwork/feedback/diagnostic/preview",
        token: "valid",
        subject: "remote-viewer",
        scopes: [AuthOrchestrationReadScope],
        body: { threadId: "thread-fb-1", includeConversationText: false },
      });
      expect(remotePreview.status).toBe(403);

      const remoteDraft = yield* invokeRoute(service, {
        method: "GET",
        path: `/api/xtwork/feedback/drafts/${draft.draftId}`,
        token: "valid",
        subject: "remote-viewer",
        scopes: [AuthOrchestrationReadScope],
      });
      expect(remoteDraft.status).toBe(403);

      const remoteBootstrap = yield* invokeRoute(service, {
        method: "GET",
        path: "/api/xtwork/feedback/bootstrap",
        token: "valid",
        subject: "remote-viewer",
        scopes: [AuthOrchestrationReadScope],
      });
      expect(remoteBootstrap.status).toBe(200);
      expect((remoteBootstrap.body.identity as { installId: string }).installId).toBe("");
      expect(remoteBootstrap.body.recentThreads).toEqual([]);
      expect(remoteBootstrap.body.drafts).toEqual([]);

      const desktopBootstrap = yield* invokeRoute(service, {
        method: "GET",
        path: "/api/xtwork/feedback/bootstrap",
        token: "desktop",
      });
      expect(desktopBootstrap.status).toBe(200);
      expect((desktopBootstrap.body.identity as { installId: string }).installId).toMatch(
        /^[0-9a-f]{32}$/u,
      );
      expect((desktopBootstrap.body.recentThreads as ReadonlyArray<unknown>).length).toBe(1);
      expect((desktopBootstrap.body.drafts as ReadonlyArray<unknown>).length).toBe(1);
    }).pipe(Effect.scoped),
  );

  it.effect("persists installId and nickname across restarts and respects company member identity", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "xtwork-fb-profile-" });
      const offlineClient = HttpClient.make((request) =>
        Effect.succeed(HttpClientResponse.fromWeb(request, new Response("offline", { status: 503 }))),
      );

      const firstService = yield* makeService({
        stateDir: dir,
        baseDir: dir,
        logsDir: dir,
        endpointUrl: "https://feedback.example.test",
        httpClient: offlineClient,
      });

      const invalidNick = yield* invokeRoute(firstService, {
        method: "POST",
        path: "/api/xtwork/feedback/profile",
        token: "desktop",
        body: { nickname: "   " },
      });
      expect(invalidNick.status).toBe(400);

      const saved = yield* invokeRoute(firstService, {
        method: "POST",
        path: "/api/xtwork/feedback/profile",
        token: "desktop",
        body: { nickname: "阿明" },
      });
      expect(saved.status).toBe(200);
      const savedIdentity = saved.body.identity as {
        nickname: string;
        effectiveName: string;
        installId: string;
      };
      expect(savedIdentity.nickname).toBe("阿明");
      expect(savedIdentity.effectiveName).toBe("阿明");
      expect(savedIdentity.installId).toMatch(/^[0-9a-f]{32}$/u);

      const companyChannels = {
        manager: {
          companyAuth: {
            getState: () => ({
              revision: 1,
              phase: "signed-in",
              member: { subject: "sub-1", name: "王小明", userId: 7, username: "wangxm" },
            }),
          },
        },
        reconcileNow: () => Effect.void,
      } as unknown as ModelChannelsService;

      const reloadedService = yield* makeService({
        stateDir: dir,
        baseDir: dir,
        logsDir: dir,
        endpointUrl: "https://feedback.example.test",
        httpClient: offlineClient,
        modelChannels: companyChannels,
      });

      const bootstrap = yield* invokeRoute(reloadedService, {
        method: "GET",
        path: "/api/xtwork/feedback/bootstrap",
        token: "desktop",
      });
      expect(bootstrap.status).toBe(200);
      const identity = bootstrap.body.identity as {
        installId: string;
        nickname: string;
        companyMemberName?: string;
        effectiveName: string;
      };
      expect(identity.installId).toBe(savedIdentity.installId);
      expect(identity.nickname).toBe("阿明");
      expect(identity.companyMemberName).toBe("王小明");
      expect(identity.effectiveName).toBe("王小明");
    }).pipe(Effect.scoped),
  );

  it.effect("uploads diagnostics separately from feedback body, manages drafts, forwards reply/signoff, and returns 503 honestly when offline", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* createThreadFixture(sql);
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "xtwork-fb-submit-" });
      const logsDir = path.join(dir, "logs");
      yield* fs.makeDirectory(logsDir, { recursive: true });

      const calls: Array<{
        readonly method: string;
        readonly url: string;
        readonly installId: string | undefined;
        readonly contentType: string | undefined;
        readonly bodyText?: string;
        readonly bodyBytes?: number;
      }> = [];

      let remoteOnline = true;
      const mockClient = HttpClient.make((request) =>
        Effect.gen(function* () {
          const installId = request.headers["x-xtwork-install-id"];
          const contentType = request.headers["content-type"];
          let bodyText: string | undefined;
          let bodyBytes: number | undefined;
          if (request.body._tag === "Uint8Array") {
            bodyBytes = request.body.body.byteLength;
            if ((contentType ?? "").includes("json")) {
              bodyText = new TextDecoder().decode(request.body.body);
            }
          }
          calls.push({
            method: request.method,
            url: request.url,
            installId,
            contentType,
            ...(bodyText !== undefined ? { bodyText } : {}),
            ...(bodyBytes !== undefined ? { bodyBytes } : {}),
          });

          if (!remoteOnline) {
            return HttpClientResponse.fromWeb(
              request,
              new Response(JSON.stringify({ error: "upstream down" }), { status: 503 }),
            );
          }

          if (request.method === "POST" && request.url.endsWith("/v1/diagnostics")) {
            return HttpClientResponse.fromWeb(
              request,
              new Response(
                JSON.stringify({ diagnosticId: "diag_abc123456789", bytes: bodyBytes ?? 128 }),
                { status: 200, headers: { "content-type": "application/json" } },
              ),
            );
          }
          if (request.method === "POST" && request.url.endsWith("/v1/feedback")) {
            return HttpClientResponse.fromWeb(
              request,
              new Response(JSON.stringify({ item: sampleItem }), {
                status: 201,
                headers: { "content-type": "application/json" },
              }),
            );
          }
          if (request.method === "GET" && request.url.startsWith("https://feedback.example.test/v1/feedback?")) {
            return HttpClientResponse.fromWeb(
              request,
              new Response(
                JSON.stringify({
                  source: "remote",
                  endpointUrl: "https://feedback.example.test",
                  repository: "oulkurt/Xtwork-v2-feedback",
                  items: [sampleItem],
                  counts: { proposed: 1, accepted: 0, resolved: 0, declined: 0 },
                  contributors: {
                    week: { resolvedTotal: 0, contributorTotal: 1, leaders: [] },
                    month: { resolvedTotal: 0, contributorTotal: 1, leaders: [] },
                    all: { resolvedTotal: 0, contributorTotal: 1, leaders: [] },
                  },
                  changelog: [],
                  syncedAt: "2026-10-01T01:00:00.000Z",
                }),
                { status: 200, headers: { "content-type": "application/json" } },
              ),
            );
          }
          if (request.method === "GET" && request.url.endsWith("/v1/feedback/42")) {
            return HttpClientResponse.fromWeb(
              request,
              new Response(JSON.stringify(sampleItem), {
                status: 200,
                headers: { "content-type": "application/json" },
              }),
            );
          }
          if (request.method === "POST" && request.url.endsWith("/v1/feedback/42/replies")) {
            return HttpClientResponse.fromWeb(
              request,
              new Response(JSON.stringify({ ok: true, replyId: "r-1" }), {
                status: 200,
                headers: { "content-type": "application/json" },
              }),
            );
          }
          if (request.method === "POST" && request.url.endsWith("/v1/feedback/42/signoff")) {
            return HttpClientResponse.fromWeb(
              request,
              new Response(JSON.stringify({ ok: true, signed: true }), {
                status: 200,
                headers: { "content-type": "application/json" },
              }),
            );
          }
          return HttpClientResponse.fromWeb(request, new Response("not found", { status: 404 }));
        }),
      );

      const service = yield* makeService({
        stateDir: dir,
        baseDir: dir,
        logsDir,
        endpointUrl: "https://feedback.example.test",
        repository: "oulkurt/Xtwork-v2-feedback",
        sql,
        httpClient: mockClient,
      });

      const draft = yield* service.createDraft({
        category: "bug",
        title: "UI 卡顿",
        body: "复现步骤",
        threadId: "thread-fb-1",
        source: "agent",
      });

      const boardRefreshed = yield* invokeRoute(service, {
        method: "GET",
        path: "/api/xtwork/feedback/board?refresh=1",
        token: "desktop",
      });
      expect(boardRefreshed.status).toBe(200);
      expect(calls.some((call) => call.url === "https://feedback.example.test/v1/feedback?refresh=1")).toBe(
        true,
      );

      const legacyDraftRemoved = yield* invokeRoute(service, {
        method: "GET",
        path: `/api/xtwork/feedback/draft/${draft.draftId}`,
        token: "desktop",
      });
      expect(legacyDraftRemoved.status).toBe(404);

      const gotDraftPlural = yield* invokeRoute(service, {
        method: "GET",
        path: `/api/xtwork/feedback/drafts/${draft.draftId}`,
        token: "desktop",
      });
      expect(gotDraftPlural.status).toBe(200);
      expect((gotDraftPlural.body.draft as { draftId?: string } | undefined)?.draftId).toBe(
        draft.draftId,
      );

      const removedPreview = yield* invokeRoute(service, {
        method: "GET",
        path: "/api/xtwork/feedback/session-preview?threadId=thread-fb-1&includeConversationText=false",
        token: "desktop",
      });
      expect(removedPreview.status).toBe(404);

      const postPreview = yield* invokeRoute(service, {
        method: "POST",
        path: "/api/xtwork/feedback/diagnostic/preview",
        token: "desktop",
        body: { threadId: "thread-fb-1", includeConversationText: false },
      });
      expect(postPreview.status).toBe(200);
      expect(postPreview.body.includeConversationText).toBe(false);
      expect(JSON.stringify(postPreview.body)).not.toContain("PRIVATE_SESSION_SECRET_PAYLOAD");

      const badImages = yield* invokeRoute(service, {
        method: "POST",
        path: "/api/xtwork/feedback/submit",
        token: "desktop",
        body: {
          category: "bug",
          title: "Bad image",
          body: "Should fail",
          images: [
            { filename: "bad.svg", mimeType: "image/svg+xml", dataUrl: "data:image/svg+xml;base64,PHN2Zz4=" },
          ],
        },
      });
      expect(badImages.status).toBe(400);

      const submitted = yield* invokeRoute(service, {
        method: "POST",
        path: "/api/xtwork/feedback/submit",
        token: "desktop",
        body: {
          category: "bug",
          title: "提交测试标题",
          body: "详细描述内容",
          nickname: "张三",
          threadId: "thread-fb-1",
          attachSession: true,
          includeConversationText: true,
          draftId: draft.draftId,
          images: [{ filename: "shot.png", mimeType: "image/png", dataUrl: tinyPngDataUrl }],
        },
      });
      expect(submitted.status).toBe(200);
      expect(submitted.body.diagnosticId).toBe("diag_abc123456789");

      const diagCall = calls.find((c) => c.url.endsWith("/v1/diagnostics"));
      const feedbackCall = calls.find((c) => c.url.endsWith("/v1/feedback"));
      expect(diagCall?.contentType).toBe("application/gzip");
      expect(diagCall?.installId).toMatch(/^[0-9a-f]{32}$/u);
      expect(feedbackCall?.bodyText).toContain("diag_abc123456789");
      expect(feedbackCall?.bodyText).not.toContain("PRIVATE_SESSION_SECRET_PAYLOAD");
      expect(feedbackCall?.bodyText).not.toContain("sk-ant-secret1234567890");

      const deletedDraftLookup = yield* invokeRoute(service, {
        method: "GET",
        path: `/api/xtwork/feedback/drafts/${draft.draftId}`,
        token: "desktop",
      });
      expect(deletedDraftLookup.status).toBe(404);

      const replyRes = yield* invokeRoute(service, {
        method: "POST",
        path: "/api/xtwork/feedback/reply",
        token: "desktop",
        body: { number: 42, body: "补充信息" },
      });
      expect(replyRes.status).toBe(200);
      expect(replyRes.body.replyId).toBe("r-1");

      const signoffRes = yield* invokeRoute(service, {
        method: "POST",
        path: "/api/xtwork/feedback/signoff",
        token: "desktop",
        body: { number: 42 },
      });
      expect(signoffRes.status).toBe(200);
      expect(signoffRes.body.signed).toBe(true);

      const secondDraft = yield* service.createDraft({
        category: "feature",
        title: "待删除草稿复数路径",
        body: "测试删除复数路径",
      });
      const legacyDeleteRemoved = yield* invokeRoute(service, {
        method: "DELETE",
        path: `/api/xtwork/feedback/draft/${secondDraft.draftId}`,
        token: "desktop",
      });
      expect(legacyDeleteRemoved.status).toBe(404);

      const delPluralRes = yield* invokeRoute(service, {
        method: "DELETE",
        path: `/api/xtwork/feedback/drafts/${secondDraft.draftId}`,
        token: "desktop",
      });
      expect(delPluralRes.status).toBe(200);
      expect(delPluralRes.body.deleted).toBe(true);

      remoteOnline = false;
      const offlineSubmit = yield* invokeRoute(service, {
        method: "POST",
        path: "/api/xtwork/feedback/submit",
        token: "desktop",
        body: {
          category: "improvement",
          title: "离线提交",
          body: "应返回 503",
        },
      });
      expect(offlineSubmit.status).toBe(503);
      expect(String(offlineSubmit.body.fallbackIssueUrl)).toContain(
        "https://github.com/oulkurt/Xtwork-v2-feedback/issues/new",
      );

      const legacyItemRemoved = yield* invokeRoute(service, {
        method: "GET",
        path: "/api/xtwork/feedback/item/42",
        token: "desktop",
      });
      expect(legacyItemRemoved.status).toBe(404);

      const offlineItemPlural = yield* invokeRoute(service, {
        method: "GET",
        path: "/api/xtwork/feedback/items/42",
        token: "desktop",
      });
      expect(offlineItemPlural.status).toBe(200);
      expect((offlineItemPlural.body.item as { number: number }).number).toBe(42);
    }).pipe(Effect.scoped),
  );
});
